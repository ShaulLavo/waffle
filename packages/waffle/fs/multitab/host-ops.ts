import type { ResolvedPath } from "../../core/index.js";
import { fileTimeMs, isCooperativePath, retainCooperativePath } from "../../core/filesystem.js";
import type { FileNode, Node } from "../memory.js";
import { PersistentBackend } from "../persistent.js";
import { FilesystemError, packedPathWireDelta } from "../protocol.js";
import { FileSizeLimitError, READ_FILE_LIMIT_EXCEEDED } from "../read-file.js";
import { ROOTED_READ_HEADER_BYTES } from "../rooted.js";
import {
  BoundedWireBuilder,
  MAX_CONCURRENT_DOWNLOADS_PER_PEER,
  MAX_FRAME_BYTES,
  MAX_STAGED_DOWNLOAD_BYTES,
  parseTerm,
  unsharedBytes,
  type PeerMessage,
  type WirePinnedHandle,
} from "./protocol.js";
import {
  LEASE_LAPSED,
  type LeaseRenewalBudget,
  MUTATION_OPS,
  guardedResolve,
  type GuardedLookup,
  type HostPeerSession,
  type PeerFileRead,
} from "./types.js";
import { MultiTabHostSessions } from "./host-sessions.js";

export abstract class MultiTabHostOps extends MultiTabHostSessions {
  protected async handleHostPeerReaddirPage(
    session: HostPeerSession,
    admittedTerm: bigint,
    msg: Extract<PeerMessage, { kind: "req" }>,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => void,
    budget: LeaseRenewalBudget,
  ): Promise<void> {
    const persistent = this.persistent!;
    const [remoteHandle, rawCookie, byteLength] = msg.args as [number, bigint, number];
    const tag = msg.responseCookieTag ? parseTerm(msg.responseCookieTag) : undefined;
    let bytes!: Uint8Array;
    let reserved = 0;
    await this.retryPeerAfterLeaseRenewal(session, admittedTerm, budget, () =>
      this.enqueueHostSerial(() => {
        this.assertPeerAttempt(session, admittedTerm);
        const remaining = Math.max(0, MAX_STAGED_DOWNLOAD_BYTES - this.hostUsedDownloadBytes);
        bytes = persistent.fs.readdirPage(
          remoteHandle,
          rawCookie,
          byteLength,
          tag,
          remaining,
          MAX_STAGED_DOWNLOAD_BYTES,
        );
        reserved = this.reserveStagedDownload(session, bytes.byteLength);
      }),
    );
    try {
      await this.hooks.beforeHostReplyPublish?.(msg.op, msg.reqId);
      await this.ensurePeerLeaseAndPublish(session, admittedTerm, budget, () => {
        const transferReserved = reserved;
        reserved = 0;
        this.replyWithBytes(session, bytes, transferReserved, true, false, reply);
      });
    } catch (error) {
      if (reserved > 0) {
        this.hostUsedDownloadBytes = Math.max(0, this.hostUsedDownloadBytes - reserved);
      }
      throw error;
    }
  }

  protected async handleHostPeerRead(
    session: HostPeerSession,
    admittedTerm: bigint,
    msg: Extract<PeerMessage, { kind: "req" }>,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => void,
    budget: LeaseRenewalBudget,
  ): Promise<void> {
    const persistent = this.persistent!;
    const [remoteHandle, length, offset] = msg.args as [number, number, number];
    for (;;) {
      await this.ensurePeerLease(session, admittedTerm, budget);
      const startVer = this.readVersion();
      const prep = persistent.prepareDescriptorRead(remoteHandle, offset, length, () =>
        this.peerAttemptStale(session, admittedTerm),
      );
      if (prep) {
        const accepted = await this.tryColdPeerRead(session, admittedTerm, budget, prep, startVer);
        if (accepted === undefined) continue;
        await this.hooks.beforeHostReplyPublish?.(msg.op, msg.reqId);
        await this.publishHostPeerReadBytes(session, admittedTerm, budget, accepted, reply);
        return;
      }
      let readBytes!: Uint8Array;
      await this.retryPeerAfterLeaseRenewal(session, admittedTerm, budget, () =>
        this.enqueueHostSerial(() => {
          this.assertPeerAttempt(session, admittedTerm);
          readBytes = persistent.execute(
            "read",
            [remoteHandle, length, offset],
            new Uint8Array(),
          ) as Uint8Array;
        }),
      );
      await this.hooks.beforeHostReplyPublish?.(msg.op, msg.reqId);
      await this.publishHostPeerReadBytes(session, admittedTerm, budget, readBytes, reply);
      return;
    }
  }

  protected async tryColdPeerRead(
    session: HostPeerSession,
    admittedTerm: bigint,
    budget: LeaseRenewalBudget,
    prep: Promise<Uint8Array>,
    startVer: string,
  ): Promise<Uint8Array | undefined> {
    try {
      return await this.revalidateColdReadBytes(prep, startVer, () =>
        this.assertPeerAttempt(session, admittedTerm),
      );
    } catch (error) {
      if (error !== LEASE_LAPSED) throw error;
      await this.ensurePeerLease(session, admittedTerm, budget);
      return undefined;
    }
  }

  protected publishHostPeerReadBytes(
    session: HostPeerSession,
    admittedTerm: bigint,
    budget: LeaseRenewalBudget,
    bytes: Uint8Array,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => void,
  ): Promise<void> {
    return this.ensurePeerLeaseAndPublish(session, admittedTerm, budget, () => {
      reply({ ok: true, data: unsharedBytes(bytes), binary: true });
    });
  }

  protected async revalidateColdReadBytes(
    prep: Promise<Uint8Array>,
    startVer: string,
    assertValid: () => void,
  ): Promise<Uint8Array | undefined> {
    const coldBytes = await prep;
    let accepted: Uint8Array | undefined;
    await this.enqueueHostSerial(() => {
      assertValid();
      if (this.readVersion() === startVer) {
        accepted = coldBytes;
      }
    });
    return accepted;
  }

  protected wrapHostPeerResult(
    session: HostPeerSession,
    persistent: PersistentBackend,
    op: string,
    result: unknown,
    mintedTokens: number[] = [],
  ): { wireValue: unknown; mintedTokens: number[] } {
    if (op === "preopen" || (op === "create" && typeof result === "number")) {
      const remoteHandle = result as number;
      const node = persistent.fs.nodeForHandle(remoteHandle);
      const fileId = persistent.ensureIdentity(node).id;
      const pinned = this.mintHostPeerPin(session, remoteHandle, fileId);
      mintedTokens.push(pinned.pinToken);
      return { wireValue: pinned, mintedTokens };
    }
    if (op === "resolve" && result && typeof result === "object") {
      if (isCooperativePath(result) && result.kind !== "inode")
        return { wireValue: result, mintedTokens };
      const res = result as ResolvedPath;
      const wire: {
        kind?: "inode";
        parent?: WirePinnedHandle;
        node?: WirePinnedHandle;
        name: string;
        trailingSlash: boolean;
        terminalDot: boolean;
      } = {
        name: res.name,
        trailingSlash: res.trailingSlash,
        terminalDot: res.terminalDot,
      };
      if (isCooperativePath(result)) wire.kind = "inode";
      if (res.parent !== undefined) {
        const pNode = persistent.fs.nodeForHandle(res.parent);
        const pPin = this.mintHostPeerPin(session, res.parent, persistent.ensureIdentity(pNode).id);
        mintedTokens.push(pPin.pinToken);
        wire.parent = pPin;
      }
      if (res.node !== undefined) {
        const nNode = persistent.fs.nodeForHandle(res.node);
        const nPin = this.mintHostPeerPin(session, res.node, persistent.ensureIdentity(nNode).id);
        mintedTokens.push(nPin.pinToken);
        wire.node = nPin;
      }
      return { wireValue: wire, mintedTokens };
    }
    return { wireValue: result, mintedTokens };
  }

  protected rollbackMintedPeerTokens(
    session: HostPeerSession,
    persistent: PersistentBackend,
    mintedTokens: readonly number[],
  ): void {
    for (const token of mintedTokens) {
      const h = session.pins.get(token);
      if (h === undefined) continue;
      session.pins.delete(token);
      persistent.release(h);
    }
  }

  protected async executeHostPeerGeneralLoop(
    session: HostPeerSession,
    admittedTerm: bigint,
    persistent: PersistentBackend,
    msg: Extract<PeerMessage, { kind: "req" }>,
    data: Uint8Array,
    budget: LeaseRenewalBudget,
    guarded?: GuardedLookup,
  ): Promise<unknown> {
    for (;;) {
      await this.ensurePeerLease(session, admittedTerm, budget);
      const preparing = persistent.prepare(msg.op, msg.args);
      if (preparing) await preparing;
      await this.ensurePeerLease(session, admittedTerm, budget);

      let result: unknown;
      let dirtyRetryChange: number | undefined;
      await this.retryPeerAfterLeaseRenewal(session, admittedTerm, budget, () =>
        this.enqueueHostSerial(() => {
          this.assertPeerAttempt(session, admittedTerm);
          const step = this.executePersistentOrDirtyRetry(persistent, msg.op, msg.args, data);
          if (step.retryChange !== undefined) {
            dirtyRetryChange = step.retryChange;
            return;
          }
          result = step.result;
          this.retainGuardedLookup(persistent, guarded, result);
        }),
      );

      if (dirtyRetryChange !== undefined) {
        await persistent.waitForDirtyCapacity(dirtyRetryChange, () =>
          this.peerAttemptStale(session, admittedTerm),
        );
        continue;
      }
      return result;
    }
  }

  protected async handleHostPeerGeneral(
    session: HostPeerSession,
    admittedTerm: bigint,
    msg: Extract<PeerMessage, { kind: "req" }>,
    data: Uint8Array,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => boolean,
    budget: LeaseRenewalBudget,
  ): Promise<void> {
    const persistent = this.persistent!;
    if (guardedResolve(msg.op, msg.args))
      return this.publishGuardedPeerLookup(
        session,
        admittedTerm,
        persistent,
        msg,
        data,
        reply,
        budget,
      );
    const result = MUTATION_OPS.has(msg.op)
      ? await this.barrier.runMutation(() =>
          this.executeHostPeerGeneralLoop(session, admittedTerm, persistent, msg, data, budget),
        )
      : await this.executeHostPeerGeneralLoop(session, admittedTerm, persistent, msg, data, budget);

    const { wireValue, mintedTokens } = this.wrapHostPeerResult(
      session,
      persistent,
      msg.op,
      result,
    );

    await this.hooks.beforeHostReplyPublish?.(msg.op, msg.reqId);
    try {
      await this.ensurePeerLeaseAndPublish(session, admittedTerm, budget, () => {
        if (wireValue instanceof Uint8Array) {
          reply({ ok: true, data: unsharedBytes(wireValue), binary: true });
        } else {
          reply({ ok: true, value: wireValue });
        }
      });
    } catch (error) {
      this.rollbackMintedPeerTokens(session, persistent, mintedTokens);
      throw error;
    }
  }

  protected async publishGuardedPeerLookup(
    session: HostPeerSession,
    term: bigint,
    persistent: PersistentBackend,
    msg: Extract<PeerMessage, { kind: "req" }>,
    data: Uint8Array,
    reply: (value: { ok: true; value: unknown }) => boolean,
    budget: LeaseRenewalBudget,
  ): Promise<void> {
    const guarded: GuardedLookup = {};
    const pins: number[] = [];
    let sent = false;
    try {
      const result = await this.executeHostPeerGeneralLoop(
        session,
        term,
        persistent,
        msg,
        data,
        budget,
        guarded,
      );
      const { wireValue } = this.wrapHostPeerResult(session, persistent, msg.op, result, pins);
      await this.hooks.beforeHostReplyPublish?.(msg.op, msg.reqId);
      await this.ensurePeerLeaseAndPublish(session, term, budget, () => {
        sent = reply({ ok: true, value: wireValue });
        if (!sent) throw new FilesystemError(29, "guarded lookup reply was not sent");
      });
    } finally {
      if (!sent) this.rollbackMintedPeerTokens(session, persistent, pins);
      guarded.lease?.release();
    }
  }

  protected retainGuardedLookup(
    persistent: PersistentBackend,
    lookup: GuardedLookup | undefined,
    result: unknown,
  ): void {
    if (!lookup || typeof result === "number") return;
    if (!isCooperativePath(result)) throw new FilesystemError(58);
    lookup.lease?.release();
    lookup.lease = retainCooperativePath(persistent, result);
  }

  protected executePersistentOrDirtyRetry(
    persistent: PersistentBackend,
    op: string,
    args: any[],
    data: Uint8Array,
    responseCookieTag?: bigint,
  ): { result?: unknown; retryChange?: number } {
    try {
      const result =
        op === "readdirPage"
          ? persistent.fs.readdirPage(
              args[0] as number,
              args[1] as bigint,
              args[2] as number,
              responseCookieTag,
            )
          : persistent.execute(op, args, data);
      if (MUTATION_OPS.has(op)) {
        this.hostMutationSeq++;
        this.notifyAllPeerWatchers();
      }
      return { result };
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        Reflect.get(error, "name") === "DirtyCapacityError" &&
        Reflect.get(error, "permanent") === false
      ) {
        return { retryChange: persistent.shared.dirtyAdmission.change };
      }
      throw error;
    }
  }

  protected adjustPeerDownloadBudget(
    session: HostPeerSession,
    currentReserved: number,
    neededSize: number,
    shrinkIfSmall: boolean,
  ): number {
    if (neededSize > MAX_STAGED_DOWNLOAD_BYTES) {
      throw new FilesystemError(22, "readFile exceeds 32 MiB cap");
    }
    if (neededSize <= MAX_FRAME_BYTES) {
      if (shrinkIfSmall && currentReserved > 0) {
        this.hostUsedDownloadBytes = Math.max(0, this.hostUsedDownloadBytes - currentReserved);
        return 0;
      }
      return currentReserved;
    }
    if (neededSize <= currentReserved) return currentReserved;
    const delta = neededSize - currentReserved;
    if (
      (currentReserved === 0 && session.downloads.size >= MAX_CONCURRENT_DOWNLOADS_PER_PEER) ||
      this.hostUsedDownloadBytes + delta > MAX_STAGED_DOWNLOAD_BYTES
    ) {
      throw new FilesystemError(6, "staged download pool exhausted");
    }
    this.hostUsedDownloadBytes += delta;
    return neededSize;
  }

  /** Identity-bound pre-hydration readFile admission (Rev 24 §4.4). */
  protected async handleHostPeerReadFile(
    session: HostPeerSession,
    admittedTerm: bigint,
    target: PeerFileRead,
    reqId: number,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => void,
    budget: LeaseRenewalBudget,
  ): Promise<void> {
    const persistent = this.persistent!;
    for (;;) {
      await this.ensurePeerLease(session, admittedTerm, budget);
      const attempt = { handle: undefined as number | undefined, reservedBytes: 0, fileId: 0n };
      const releaseAttempt = () => {
        if (attempt.reservedBytes > 0) {
          this.hostUsedDownloadBytes = Math.max(
            0,
            this.hostUsedDownloadBytes - attempt.reservedBytes,
          );
          attempt.reservedBytes = 0;
        }
        if (attempt.handle !== undefined) {
          persistent.release(attempt.handle);
          attempt.handle = undefined;
        }
      };

      try {
        const admitted = await this.admitPeerReadFile(
          persistent,
          session,
          admittedTerm,
          target,
          attempt,
          budget,
        );
        if (!admitted) {
          await this.hooks.beforeHostReplyPublish?.(target.operation, reqId);
          await this.publishHostPeerMissingFile(session, admittedTerm, budget, reply);
          return;
        }

        await this.hooks.beforeReadFileHydrate?.(target.path, attempt.fileId);
        const stillSame = await this.revalidatePeerReadFileBeforeHydrate(
          persistent,
          session,
          admittedTerm,
          target,
          attempt,
          budget,
        );
        if (!stillSame) {
          releaseAttempt();
          continue;
        }

        await persistent.ensureLoadedHandle(attempt.handle!);
        await this.hooks.afterReadFilePrepare?.(target.path, attempt.fileId);

        const outcome = await this.readHydratedPeerFile(
          persistent,
          session,
          admittedTerm,
          target,
          attempt,
          budget,
        );
        if (outcome.kind === "restart") {
          releaseAttempt();
          continue;
        }
        if (outcome.kind === "missing") {
          releaseAttempt();
          await this.hooks.beforeHostReplyPublish?.(target.operation, reqId);
          await this.publishHostPeerMissingFile(session, admittedTerm, budget, reply);
          return;
        }

        persistent.release(attempt.handle!);
        attempt.handle = undefined;
        await this.hooks.beforeHostReplyPublish?.(target.operation, reqId);
        await this.publishHostPeerStagedBytes(
          session,
          admittedTerm,
          budget,
          attempt,
          outcome.bytes,
          reply,
        );
        return;
      } catch (error) {
        releaseAttempt();
        if (error instanceof FileSizeLimitError) {
          await this.hooks.beforeHostReplyPublish?.(target.operation, reqId);
          await this.ensurePeerLeaseAndPublish(session, admittedTerm, budget, () => {
            reply({ ok: true, value: READ_FILE_LIMIT_EXCEEDED });
          });
          return;
        }
        throw error;
      }
    }
  }

  private lookupPeerFile(
    persistent: PersistentBackend,
    target: PeerFileRead,
  ): FileNode | undefined {
    if (target.operation === "readFile") {
      const node = persistent.resolveNodePublic(target.path);
      return node?.kind === "file" ? node : undefined;
    }
    const handle = persistent.rootedFile(target.binding, target.path, target.follow);
    if (handle === undefined) return;
    const node = persistent.fs.nodeForHandle(handle);
    if (node.kind !== "file") throw new FilesystemError(31);
    return node;
  }

  private peerReadSize(target: PeerFileRead, size: number): number {
    return target.operation === "rootedReadFile" ? size + ROOTED_READ_HEADER_BYTES : size;
  }

  private assertPeerReadLimit(target: PeerFileRead, size: number): void {
    if (
      target.operation === "readFile" &&
      target.maxBytes !== undefined &&
      size > target.maxBytes
    ) {
      throw new FileSizeLimitError(target.path, target.maxBytes);
    }
  }

  protected publishHostPeerMissingFile(
    session: HostPeerSession,
    admittedTerm: bigint,
    budget: LeaseRenewalBudget,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => void,
  ): Promise<void> {
    return this.ensurePeerLeaseAndPublish(session, admittedTerm, budget, () => {
      reply({ ok: true, value: undefined });
    });
  }

  protected publishHostPeerStagedBytes(
    session: HostPeerSession,
    admittedTerm: bigint,
    budget: LeaseRenewalBudget,
    attempt: { reservedBytes: number },
    bytes: Uint8Array,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => void,
  ): Promise<void> {
    return this.ensurePeerLeaseAndPublish(session, admittedTerm, budget, () => {
      const transferReserved = attempt.reservedBytes;
      attempt.reservedBytes = 0;
      this.replyWithBytes(session, bytes, transferReserved, true, false, reply);
    });
  }

  protected async admitPeerReadFile(
    persistent: PersistentBackend,
    session: HostPeerSession,
    admittedTerm: bigint,
    target: PeerFileRead,
    attempt: { handle: number | undefined; reservedBytes: number; fileId: bigint },
    budget: LeaseRenewalBudget,
  ): Promise<boolean> {
    let found = false;
    await this.retryPeerAfterLeaseRenewal(session, admittedTerm, budget, () =>
      this.enqueueHostSerial(() => {
        this.assertPeerAttempt(session, admittedTerm);
        const node = this.lookupPeerFile(persistent, target);
        if (!node) return;
        const h = persistent.fs.handleForNode(node);
        if (target.operation === "rootedReadFile") persistent.evictCleanWhenCrowded(h);
        persistent.retain(h);
        attempt.handle = h;
        attempt.fileId = persistent.ensureIdentity(node).id;
        const estimatedSize = persistent.shared.info(h)?.size ?? node.size ?? node.data.byteLength;
        this.assertPeerReadLimit(target, estimatedSize);
        attempt.reservedBytes = this.adjustPeerDownloadBudget(
          session,
          0,
          this.peerReadSize(target, estimatedSize),
          false,
        );
        found = true;
      }),
    );
    return found;
  }

  protected async revalidatePeerReadFileBeforeHydrate(
    persistent: PersistentBackend,
    session: HostPeerSession,
    admittedTerm: bigint,
    target: PeerFileRead,
    attempt: { handle: number | undefined; reservedBytes: number; fileId: bigint },
    budget: LeaseRenewalBudget,
  ): Promise<boolean> {
    let valid = false;
    await this.retryPeerAfterLeaseRenewal(session, admittedTerm, budget, () =>
      this.enqueueHostSerial(() => {
        this.assertPeerAttempt(session, admittedTerm);
        const current = this.lookupPeerFile(persistent, target);
        if (!current) return;
        if (persistent.ensureIdentity(current).id !== attempt.fileId) return;
        const currentSize =
          persistent.shared.info(attempt.handle!)?.size ?? current.size ?? current.data.byteLength;
        this.assertPeerReadLimit(target, currentSize);
        attempt.reservedBytes = this.adjustPeerDownloadBudget(
          session,
          attempt.reservedBytes,
          this.peerReadSize(target, currentSize),
          false,
        );
        valid = true;
      }),
    );
    return valid;
  }

  protected async readHydratedPeerFile(
    persistent: PersistentBackend,
    session: HostPeerSession,
    admittedTerm: bigint,
    target: PeerFileRead,
    attempt: { handle: number | undefined; reservedBytes: number; fileId: bigint },
    budget: LeaseRenewalBudget,
  ): Promise<{ kind: "restart" } | { kind: "missing" } | { kind: "bytes"; bytes: Uint8Array }> {
    let outcome: { kind: "restart" } | { kind: "missing" } | { kind: "bytes"; bytes: Uint8Array } =
      {
        kind: "missing",
      };
    await this.retryPeerAfterLeaseRenewal(session, admittedTerm, budget, () =>
      this.enqueueHostSerial(() => {
        this.assertPeerAttempt(session, admittedTerm);
        outcome = persistent.shared.mutate(undefined, undefined, () =>
          this.copyHydratedPeerFile(persistent, session, target, attempt),
        );
      }),
    );
    return outcome;
  }

  private copyHydratedPeerFile(
    persistent: PersistentBackend,
    session: HostPeerSession,
    target: PeerFileRead,
    attempt: { handle: number | undefined; reservedBytes: number; fileId: bigint },
  ): { kind: "restart" } | { kind: "missing" } | { kind: "bytes"; bytes: Uint8Array } {
    const current = this.lookupPeerFile(persistent, target);
    if (!current) return { kind: "missing" };
    if (persistent.ensureIdentity(current).id !== attempt.fileId) return { kind: "restart" };
    const actualSize = persistent.shared.info(attempt.handle!)!.size;
    this.assertPeerReadLimit(target, actualSize);
    attempt.reservedBytes = this.adjustPeerDownloadBudget(
      session,
      attempt.reservedBytes,
      this.peerReadSize(target, actualSize),
      true,
    );
    if (target.operation === "rootedReadFile") {
      return { kind: "bytes", bytes: persistent.readVersionedFile(attempt.handle!) };
    }
    const out = new Uint8Array(actualSize);
    const bytes = out.subarray(0, persistent.shared.read(attempt.handle!, [out], 0));
    return { kind: "bytes", bytes };
  }

  /** Bounded incremental actual wire-encoding traversal for readdir / lookup / listFiles (§4.4). */
  protected async handleHostPeerBoundedWireRead(
    session: HostPeerSession,
    admittedTerm: bigint,
    op: "readdir" | "lookup" | "listFiles",
    args: unknown[],
    reqId: number,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => void,
    budget: LeaseRenewalBudget,
  ): Promise<void> {
    const persistent = this.persistent!;
    let built!: { bytes: Uint8Array<ArrayBuffer>; reservedBytes: number };

    await this.retryPeerAfterLeaseRenewal(session, admittedTerm, budget, () =>
      this.enqueueHostSerial(() => {
        this.assertPeerAttempt(session, admittedTerm);
        const builder = new BoundedWireBuilder(
          MAX_STAGED_DOWNLOAD_BYTES,
          (delta) => {
            if (this.hostUsedDownloadBytes + delta > MAX_STAGED_DOWNLOAD_BYTES) return false;
            this.hostUsedDownloadBytes += delta;
            return true;
          },
          (all) => {
            this.hostUsedDownloadBytes = Math.max(0, this.hostUsedDownloadBytes - all);
          },
        );
        try {
          this.encodeBoundedWireOp(persistent, builder, op, args);
          built = builder.finish();
        } catch (error) {
          builder.abort();
          throw error;
        }
      }),
    );

    let remainingReserved = built.reservedBytes;
    try {
      await this.hooks.beforeHostReplyPublish?.(op, reqId);
      await this.ensurePeerLeaseAndPublish(session, admittedTerm, budget, () => {
        const reserved = remainingReserved;
        remainingReserved = 0;
        this.publishBoundedWireRead(session, built.bytes, reserved, reply);
      });
    } catch (error) {
      if (remainingReserved > 0) {
        this.hostUsedDownloadBytes = Math.max(0, this.hostUsedDownloadBytes - remainingReserved);
      }
      throw error;
    }
  }

  protected publishBoundedWireRead(
    session: HostPeerSession,
    bytes: Uint8Array<ArrayBuffer>,
    reserved: number,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => void,
  ): void {
    if (bytes.byteLength <= MAX_FRAME_BYTES) {
      if (reserved > 0) {
        this.hostUsedDownloadBytes = Math.max(0, this.hostUsedDownloadBytes - reserved);
      }
      reply({ ok: true, data: unsharedBytes(bytes), packed: true });
      return;
    }
    if (session.downloads.size >= MAX_CONCURRENT_DOWNLOADS_PER_PEER) {
      if (reserved > 0) {
        this.hostUsedDownloadBytes = Math.max(0, this.hostUsedDownloadBytes - reserved);
      }
      throw new FilesystemError(6, "staged download pool exhausted");
    }
    this.replyWithBytes(session, bytes, reserved, false, true, reply);
  }

  protected encodeBoundedWireOp(
    persistent: PersistentBackend,
    builder: BoundedWireBuilder,
    op: "readdir" | "lookup" | "listFiles",
    args: unknown[],
  ): void {
    if (op === "readdir") {
      builder.appendText("[");
      let first = true;
      persistent.fs.forEachDirEntry(args[0] as number, (entry) => {
        if (!first) builder.appendText(",");
        first = false;
        builder.appendPacked(entry);
      });
      builder.appendText("]");
      return;
    }
    if (op === "listFiles") {
      const remaining = Math.max(0, MAX_STAGED_DOWNLOAD_BYTES - this.hostUsedDownloadBytes);
      let actualWire = 2; // "[]"
      let rawCount = 0;
      let first = true;
      const files = persistent.fs.collectBoundedFilePaths(
        (args[0] as string | undefined) ?? "/",
        (path) => {
          // Charge actual packed UTF-8 + raw-tail wire bytes as each path is visited (Rev 24 §4.4).
          const delta = packedPathWireDelta(path, rawCount);
          rawCount += delta.rawAdded;
          actualWire += delta.bytes + (first ? 0 : 1);
          first = false;
          if (actualWire > MAX_STAGED_DOWNLOAD_BYTES) {
            throw new FilesystemError(22, "wire response exceeds 32 MiB cap");
          }
          if (actualWire > MAX_FRAME_BYTES && actualWire > remaining) {
            throw new FilesystemError(6, "staged download pool exhausted");
          }
        },
      );
      this.appendBoundedArray(builder, files);
      return;
    }
    this.appendBoundedLookup(persistent, builder, args[0] as string);
  }

  protected appendBoundedArray(builder: BoundedWireBuilder, items: readonly unknown[]): void {
    builder.appendText("[");
    for (let i = 0; i < items.length; i++) {
      if (i > 0) builder.appendText(",");
      builder.appendPacked(items[i]);
    }
    builder.appendText("]");
  }

  protected appendBoundedLookup(
    persistent: PersistentBackend,
    builder: BoundedWireBuilder,
    path: string,
  ): void {
    const node = persistent.fs.lookup(path, false);
    if (!node) {
      builder.appendPacked(undefined);
      return;
    }
    const meta = (entry: Node) => {
      const times = persistent.shared.stat(persistent.fs.handleForNode(entry)) ?? entry;
      return {
        kind: entry.kind,
        ino: entry.ino,
        mtime: fileTimeMs(times.mtime),
        ctime: fileTimeMs(times.ctime),
        ...(entry.kind === "symlink" ? { target: entry.target } : {}),
      };
    };
    if (node.kind !== "dir") {
      builder.appendPacked(meta(node));
      return;
    }
    // Enforce the exact same directory read permission check as MemoryBackend.lookup!
    if (!(node.mode & 0o400)) throw new FilesystemError(2);
    const info = meta(node);
    builder.appendText(
      `{"kind":"dir","ino":${info.ino},"mtime":${info.mtime},"ctime":${info.ctime},"children":{"$map":[`,
    );
    let first = true;
    for (const [name, child] of node.children) {
      if (!first) builder.appendText(",");
      first = false;
      builder.appendText("[");
      builder.appendPacked(name);
      builder.appendText(",");
      builder.appendPacked(meta(child));
      builder.appendText("]");
    }
    builder.appendText("]}}");
  }

  protected stageHostDownload(
    session: HostPeerSession,
    bytes: Uint8Array,
    reservedBytes: number,
    watchAckId?: number,
  ): { downloadId: string; firstChunk: Uint8Array<ArrayBuffer> } | undefined {
    if (session.downloads.size >= MAX_CONCURRENT_DOWNLOADS_PER_PEER) return undefined;
    if (reservedBytes === 0) {
      if (this.hostUsedDownloadBytes + bytes.byteLength > MAX_STAGED_DOWNLOAD_BYTES)
        return undefined;
      this.hostUsedDownloadBytes += bytes.byteLength;
      reservedBytes = bytes.byteLength;
    }
    const downloadId = `dl-${this.nextDownloadId++}`;
    session.downloads.set(downloadId, {
      downloadId,
      bytes,
      reservedBytes,
      watchAckId,
    });
    const firstChunk = unsharedBytes(
      bytes.subarray(0, Math.min(bytes.byteLength, MAX_FRAME_BYTES)),
    );
    return { downloadId, firstChunk };
  }

  protected replyWithBytes(
    session: HostPeerSession,
    bytes: Uint8Array,
    reservedBytes: number,
    binary: boolean,
    packed: boolean,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => void,
  ): void {
    if (bytes.byteLength <= MAX_FRAME_BYTES) {
      if (reservedBytes > 0) {
        this.hostUsedDownloadBytes = Math.max(0, this.hostUsedDownloadBytes - reservedBytes);
      }
      reply({ ok: true, data: unsharedBytes(bytes), binary, packed });
      return;
    }
    const staged = this.stageHostDownload(session, bytes, reservedBytes);
    if (!staged) {
      if (reservedBytes > 0) {
        this.hostUsedDownloadBytes = Math.max(0, this.hostUsedDownloadBytes - reservedBytes);
      }
      throw new FilesystemError(6, "staged download pool exhausted");
    }
    reply({
      ok: true,
      binary,
      packed,
      chunkedId: staged.downloadId,
      totalBytes: bytes.byteLength,
      firstChunk: staged.firstChunk,
    });
  }

  protected mintHostPeerPin(
    session: HostPeerSession,
    remoteHandle: number,
    fileId: bigint,
  ): WirePinnedHandle {
    const persistent = this.persistent!;
    persistent.retain(remoteHandle);
    const pinToken = this.nextPinToken++;
    session.pins.set(pinToken, remoteHandle);
    return {
      remoteHandle,
      fileId,
      pinToken,
      unlinked: persistent.shared.isUnlinked(remoteHandle),
    };
  }
}
