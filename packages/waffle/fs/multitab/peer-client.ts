import type { ResolvedPath } from "../../core/index.js";
import { isCooperativePath } from "../../core/filesystem.js";
import { DurableWriteError, WRITE_FILE_DURABLE, durableWriteOwnerLost } from "../durable-write.js";
import { FilesystemError, unpack } from "../protocol.js";
import { FileSizeLimitError, isReadFileLimitExceeded } from "../read-file.js";
import type { HeldWatchBatch } from "../watch/watch-subscriptions.js";
import type { WatchBatch } from "../watch.js";
import {
  DIR_EPOCH_MAX,
  MAX_FRAME_BYTES,
  MAX_PENDING_SETTLEMENTS,
  MAX_STAGED_UPLOAD_BYTES,
  PONG_SETTLEMENT_LIMIT,
  describeReason,
  formatTerm,
  isReplayableRead,
  unsharedBytes,
  type ControlMessage,
  type PeerCreditLimit,
  type PeerMessage,
  type WirePinnedHandle,
  type WireResolveResult,
} from "./protocol.js";
import {
  FailoverReplayError,
  awaitUnlessCancelled,
  RetryOnHostReadyError,
  abortError,
  guardedResolve,
  isHeldWatchBatch,
  returnedPinTokens,
  watchOverflow,
  type GuardedInode,
  type LocalHandleEntry,
  type LocalWatchEntry,
  type QueuedPeerOp,
  type SettlementItem,
} from "./types.js";
import { MultiTabHostOps } from "./host-ops.js";

export abstract class MultiTabPeerClient extends MultiTabHostOps {
  // ---------------------------------------------------------------------------
  // Peer-Side RPC Sending, Credits, Chunking, Heartbeats, & Failover
  // ---------------------------------------------------------------------------

  protected totalPendingSettlements(): number {
    return (
      this.peerPendingUnpins.size +
      this.peerPendingWatchAcks.size +
      this.peerPendingWatchCloses.size +
      this.peerPendingUploadAborts.size
    );
  }

  /** Single settlement insertion point enforcing retired-session discard & MAX_PENDING_SETTLEMENTS (1024) cap (§4.3). */
  protected enqueueSettlement(sessionId: string, item: SettlementItem): void {
    // Retired-session discard: Host already reclaimed all pins/watches/batches of retired sessions!
    if (sessionId !== this.peerSessionId || !this.peerAttached || !this.peerHostTerm) return;

    // Already tracked? Still re-send immediately without growing size.
    const alreadyPresent =
      (item.kind === "unpin" && this.peerPendingUnpins.has(item.pinToken)) ||
      (item.kind === "watch-ack" && this.peerPendingWatchAcks.has(item.ackId)) ||
      (item.kind === "watch-close" && this.peerPendingWatchCloses.has(item.hostWatchId)) ||
      (item.kind === "chunk-abort" && this.peerPendingUploadAborts.has(item.uploadId));

    if (!alreadyPresent && this.totalPendingSettlements() >= MAX_PENDING_SETTLEMENTS) {
      // Pre-insertion cap: trigger session reset instead of exceeding 1024!
      this.triggerPeerSessionReset("settlement-cap");
      return;
    }

    const termStr = formatTerm(this.peerHostTerm);
    if (item.kind === "unpin") {
      this.peerPendingUnpins.add(item.pinToken);
      this.postToPeerChannel({
        kind: "unpin",
        hostTerm: termStr,
        sessionId,
        pinToken: item.pinToken,
      });
    } else if (item.kind === "watch-ack") {
      this.peerPendingWatchAcks.set(item.ackId, item.accepted);
      this.postToPeerChannel({
        kind: "watch-ack",
        hostTerm: termStr,
        sessionId,
        ackId: item.ackId,
        accepted: item.accepted,
      });
    } else if (item.kind === "watch-close") {
      if (!alreadyPresent)
        this.peerPendingWatchCloses.set(item.hostWatchId, Promise.withResolvers<void>());
      this.postToPeerChannel({
        kind: "watch-close",
        hostTerm: termStr,
        sessionId,
        hostWatchId: item.hostWatchId,
      });
    } else {
      this.peerPendingUploadAborts.add(item.uploadId);
      this.postToPeerChannel({
        kind: "chunk-abort",
        hostTerm: termStr,
        sessionId,
        uploadId: item.uploadId,
      });
    }
  }

  protected postToPeerChannel(message: PeerMessage): boolean {
    if (!this.peerChannel) return false;
    if (this.hooks.onPeerSend?.(this.selfId, message) === false) return true;
    try {
      this.peerChannel.postMessage(message);
      return true;
    } catch {
      this.triggerPeerSessionReset("postMessage-error");
      return false;
    }
  }

  protected applyPeerCreditLimit(limit: PeerCreditLimit): void {
    const nextFrames = Math.max(this.peerGrantedFrames, limit.frames);
    const nextBytes = Math.max(this.peerGrantedBytes, limit.bytes);
    const deltaFrames = nextFrames - this.peerGrantedFrames;
    const deltaBytes = nextBytes - this.peerGrantedBytes;
    if (deltaFrames > 0 || deltaBytes > 0) {
      this.peerGrantedFrames = nextFrames;
      this.peerGrantedBytes = nextBytes;
      this.peerAvailableFrames += deltaFrames;
      this.peerAvailableBytes += deltaBytes;
      this.wakePeerCreditWaiters();
    }
  }

  protected returnPeerCredits(frames: number, bytes: number): void {
    this.peerAvailableFrames = Math.min(this.peerGrantedFrames, this.peerAvailableFrames + frames);
    this.peerAvailableBytes = Math.min(this.peerGrantedBytes, this.peerAvailableBytes + bytes);
    this.wakePeerCreditWaiters();
  }

  protected wakePeerCreditWaiters(): void {
    if (!this.peerCreditWaiters.length) return;
    const waiters = this.peerCreditWaiters.splice(0);
    for (const wake of waiters) wake();
  }

  protected refundPeerCredits(sessionId: string, frames: number, bytes: number): void {
    if (this.peerSessionId !== sessionId) return;
    this.peerAvailableFrames += frames;
    this.peerAvailableBytes += bytes;
    this.wakePeerCreditWaiters();
  }

  protected abortPeerUpload(sessionId: string, _term: bigint, uploadId: string): void {
    this.enqueueSettlement(sessionId, { kind: "chunk-abort", uploadId });
  }

  protected async reservePeerCredits(
    sessionId: string,
    frames: number,
    bytes: number,
    cancelled?: () => boolean,
  ): Promise<void> {
    if (cancelled?.()) throw abortError();
    while (
      this.peerSessionId === sessionId &&
      this.peerAttached &&
      !this.disposing &&
      !this.ownershipLost &&
      !this.terminalFailure &&
      !this.peerObservedHostFailed &&
      !cancelled?.() &&
      (this.peerAvailableFrames < frames || this.peerAvailableBytes < bytes)
    ) {
      let waiter!: () => void;
      const ready = new Promise<void>((resolve) => {
        waiter = resolve;
        this.peerCreditWaiters.push(resolve);
      });
      try {
        await awaitUnlessCancelled(ready, cancelled);
      } finally {
        const idx = this.peerCreditWaiters.indexOf(waiter);
        if (idx >= 0) this.peerCreditWaiters.splice(idx, 1);
      }
    }
    if (cancelled?.()) throw abortError();
    if (this.disposing || this.ownershipLost) {
      throw new FilesystemError(11, "filesystem is closing");
    }
    if (this.peerObservedHostFailed || this.terminalFailure) {
      throw new FilesystemError(
        29,
        this.peerObservedHostFailed ?? describeReason(this.terminalFailure?.reason),
      );
    }
    if (this.peerSessionId !== sessionId || !this.peerAttached) {
      // Unsent operation while waiting for credits -> safe to replay after session reset/failover!
      throw new FailoverReplayError();
    }
    this.peerAvailableFrames -= frames;
    this.peerAvailableBytes -= bytes;
  }

  protected sendPeerHeartbeat(): void {
    if (!this.peerChannel || !this.peerAttached || !this.peerSessionId || !this.peerHostTerm)
      return;
    const pingId = this.peerNextPingId++;
    // Tag all currently in-flight sent RPCs with sentBeforePingId (FIFO lost-frame detection!)
    for (const rpc of this.peerInFlightRpcs.values()) {
      if (rpc.sent && rpc.sentBeforePingId === undefined) {
        rpc.sentBeforePingId = pingId;
      }
    }
    const pendingUnpins = Array.from(this.peerPendingUnpins).slice(0, PONG_SETTLEMENT_LIMIT);
    const pendingWatchAcks = Array.from(this.peerPendingWatchAcks.entries()).slice(
      0,
      PONG_SETTLEMENT_LIMIT,
    );
    const pendingWatchCloses = Array.from(this.peerPendingWatchCloses.keys()).slice(
      0,
      PONG_SETTLEMENT_LIMIT,
    );
    const pendingUploadAborts = Array.from(this.peerPendingUploadAborts).slice(
      0,
      PONG_SETTLEMENT_LIMIT,
    );
    this.postToPeerChannel({
      kind: "ping",
      hostTerm: formatTerm(this.peerHostTerm),
      sessionId: this.peerSessionId,
      pingId,
      latestAckedWakeSeq: this.peerLatestSeenWakeSeq,
      ...(pendingUnpins.length ? { pendingUnpins } : {}),
      ...(pendingWatchAcks.length ? { pendingWatchAcks } : {}),
      ...(pendingWatchCloses.length ? { pendingWatchCloses } : {}),
      ...(pendingUploadAborts.length ? { pendingUploadAborts } : {}),
    });
  }

  protected onPeerMessage(msg: PeerMessage): void {
    if (
      !this.peerAttached ||
      msg.sessionId !== this.peerSessionId ||
      this.peerHostTerm === undefined ||
      msg.hostTerm !== formatTerm(this.peerHostTerm)
    )
      return;

    this.peerLastHostActivityAt = Date.now();

    switch (msg.kind) {
      case "attached":
      case "credit-limit":
        this.applyPeerCreditLimit(msg.creditLimit);
        return;
      case "watch-wake":
        if (msg.wakeSeq > this.peerLatestSeenWakeSeq) {
          this.peerLatestSeenWakeSeq = msg.wakeSeq;
          this.wakeWatchWord();
        }
        this.postToPeerChannel({
          kind: "watch-wake-ack",
          hostTerm: msg.hostTerm,
          sessionId: msg.sessionId,
          wakeSeq: this.peerLatestSeenWakeSeq,
        });
        return;
      case "settled":
        this.applyPeerSettledLists(msg.unpins, msg.watchAcks, msg.watchCloses, msg.uploadAborts);
        return;
      case "pong":
        this.onPeerPong(msg);
        return;
      case "res":
        this.onPeerRes(msg);
        return;
    }
  }

  protected applyPeerSettledLists(
    unpins?: readonly number[],
    watchAcks?: readonly number[],
    watchCloses?: readonly number[],
    uploadAborts?: readonly string[],
  ): void {
    for (const token of unpins ?? []) this.peerPendingUnpins.delete(token);
    for (const ackId of watchAcks ?? []) this.peerPendingWatchAcks.delete(ackId);
    for (const watchId of watchCloses ?? []) {
      this.peerPendingWatchCloses.get(watchId)?.resolve();
      this.peerPendingWatchCloses.delete(watchId);
    }
    for (const uploadId of uploadAborts ?? []) this.peerPendingUploadAborts.delete(uploadId);
  }

  protected onPeerPong(msg: Extract<PeerMessage, { kind: "pong" }>): void {
    this.applyPeerCreditLimit(msg.creditLimit);
    this.applyPeerSettledLists(
      msg.settledUnpins,
      msg.settledWatchAcks,
      msg.settledWatchCloses,
      msg.settledUploadAborts,
    );

    if (msg.latestWakeSeq > this.peerLatestSeenWakeSeq) {
      this.peerLatestSeenWakeSeq = msg.latestWakeSeq;
      this.wakeWatchWord();
      this.postToPeerChannel({
        kind: "watch-wake-ack",
        hostTerm: msg.hostTerm,
        sessionId: msg.sessionId,
        wakeSeq: this.peerLatestSeenWakeSeq,
      });
    }

    if (msg.hostState === "failed") {
      this.handleObservedHostFailed({ message: "host storage terminally failed" });
      return;
    }
    if (msg.hostState === "ready") {
      this.drainPeerRetryQueue();
    }

    const active = new Set(msg.activeReqIds);
    for (const rpc of this.peerInFlightRpcs.values()) {
      if (
        rpc.sentBeforePingId !== undefined &&
        rpc.sentBeforePingId <= msg.pingId &&
        !active.has(rpc.reqId)
      ) {
        this.triggerPeerSessionReset("lost-frame");
        return;
      }
    }
  }

  protected onPeerRes(msg: Extract<PeerMessage, { kind: "res" }>): void {
    this.returnPeerCredits(msg.creditFrames ?? 1, msg.creditBytes ?? 0);
    const rpc = this.peerInFlightRpcs.get(msg.reqId);
    if (!rpc) {
      this.cleanupLatePeerReply(msg);
      return;
    }
    this.peerInFlightRpcs.delete(msg.reqId);
    if (msg.retry) {
      rpc.reject(new RetryOnHostReadyError());
      return;
    }
    if (!msg.ok) {
      const code = msg.errno ?? 29;
      if (rpc.op === WRITE_FILE_DURABLE && code === 11) {
        rpc.reject(new DurableWriteError("OWNER_LOST"));
        return;
      }
      if (rpc.isWatchRead && code === 29) {
        this.wakeWatchWord();
        this.resolveWatchOverflow(rpc.localWatchId, rpc.resolve);
        return;
      }
      rpc.reject(new FilesystemError(code, msg.message));
      return;
    }
    if (guardedResolve(rpc.op, rpc.localArgs))
      this.deliveredResolvePins.set(msg, returnedPinTokens(msg.value));
    rpc.resolve(msg);
  }

  protected cleanupLatePeerReply(msg: Extract<PeerMessage, { kind: "res" }>): void {
    if (!msg.ok || !this.peerSessionId) return;
    if (msg.ackId !== undefined) {
      this.enqueueSettlement(this.peerSessionId, {
        kind: "watch-ack",
        ackId: msg.ackId,
        accepted: false,
      });
    }
    const v = msg.value as Record<string, unknown> | undefined;
    if (v && typeof v === "object") {
      if (typeof v.pinToken === "number") {
        this.enqueueSettlement(this.peerSessionId, { kind: "unpin", pinToken: v.pinToken });
      }
      const parent = v.parent as WirePinnedHandle | undefined;
      if (parent && typeof parent.pinToken === "number") {
        this.enqueueSettlement(this.peerSessionId, { kind: "unpin", pinToken: parent.pinToken });
      }
      const node = v.node as WirePinnedHandle | undefined;
      if (node && typeof node.pinToken === "number") {
        this.enqueueSettlement(this.peerSessionId, { kind: "unpin", pinToken: node.pinToken });
      }
    }
  }

  protected executeOnPeer(
    operation: string,
    args: any[],
    data: Uint8Array,
    responseCookieTag?: bigint,
    cancelled?: () => boolean,
  ): Promise<unknown> {
    if (cancelled?.()) return Promise.reject(new FilesystemError(11, "operation cancelled"));
    if (this.disposing || this.ownershipLost) return Promise.reject(new FilesystemError(11));
    if (this.terminalFailure || this.peerObservedHostFailed) {
      return Promise.reject(
        new FilesystemError(
          29,
          this.peerObservedHostFailed ?? describeReason(this.terminalFailure?.reason),
        ),
      );
    }

    if (
      this.role === "failover" ||
      this.role === "waiting" ||
      !this.peerAttached ||
      this.peerRebinding
    ) {
      return this.enqueuePeerOp(
        this.peerFailoverQueue,
        operation,
        args,
        data,
        responseCookieTag,
        cancelled,
      );
    }

    let effectiveCookieTag = responseCookieTag;
    try {
      effectiveCookieTag = this.revalidateCookieForPeerForward(operation, args, responseCookieTag);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.dispatchPeerOperation(operation, args, data, effectiveCookieTag, cancelled);
  }

  protected revalidateCookieForPeerForward(
    operation: string,
    args: unknown[],
    responseCookieTag?: bigint,
  ): bigint | undefined {
    if (operation !== "readdirPage" || responseCookieTag === undefined) return responseCookieTag;
    if (responseCookieTag === this.dirEpoch) return responseCookieTag;
    const cookie = args[1];
    if (typeof cookie === "bigint" && cookie >= 3n) {
      throw new FilesystemError(8, "stale directory cookie across failover");
    }
    if (this.dirEpoch >= DIR_EPOCH_MAX) {
      throw new FilesystemError(61, "directory epoch exhausted");
    }
    return this.dirEpoch;
  }

  protected async dispatchPeerOperation(
    operation: string,
    args: any[],
    data: Uint8Array,
    responseCookieTag?: bigint,
    cancelled?: () => boolean,
  ): Promise<unknown> {
    if (cancelled?.()) throw new FilesystemError(11, "operation cancelled");
    const sessionId = this.peerSessionId;
    const term = this.peerHostTerm;
    if (!sessionId || term === undefined || !this.peerAttached) {
      return this.executeOnPeer(operation, args, data, responseCookieTag, cancelled);
    }

    const remoteArgs = this.translateArgsToPeer(operation, args, term, sessionId);
    if (!remoteArgs) throw new FilesystemError(8);

    let uploadId: string | undefined;
    let finalValue: unknown;
    let deliveredPins: Set<number> | undefined;
    try {
      const uploaded = await this.uploadPeerDataIfChunked(sessionId, term, data, cancelled);
      uploadId = uploaded.uploadId;
      const res = await this.sendPeerReq(
        sessionId,
        term,
        operation,
        remoteArgs,
        args,
        uploaded.inlineData,
        uploadId,
        data.byteLength > MAX_FRAME_BYTES ? data.byteLength : undefined,
        responseCookieTag,
        false,
        undefined,
        cancelled,
      );
      uploadId = undefined;
      deliveredPins = this.deliveredResolvePins.get(res);
      this.deliveredResolvePins.delete(res);
      finalValue = await this.decodePeerResponseValue(
        sessionId,
        term,
        res,
        isReplayableRead(operation, args),
      );
      if (guardedResolve(operation, args))
        return this.mapPeerGuardedLookup(term, sessionId, finalValue, deliveredPins);
    } catch (error) {
      if (uploadId) this.abortPeerUpload(sessionId, term, uploadId);
      if (
        operation === WRITE_FILE_DURABLE &&
        ((error instanceof DurableWriteError && error.code === "OWNER_LOST") ||
          this.ownershipLost ||
          this.peerSessionId !== sessionId ||
          this.peerHostTerm !== term ||
          !this.peerAttached)
      )
        return durableWriteOwnerLost;
      if (error instanceof RetryOnHostReadyError || error instanceof FailoverReplayError) {
        const queue =
          error instanceof RetryOnHostReadyError ? this.peerRetryQueue : this.peerFailoverQueue;
        return this.enqueuePeerOp(queue, operation, args, data, responseCookieTag, cancelled);
      }
      throw error;
    } finally {
      if (deliveredPins) {
        for (const pinToken of deliveredPins)
          this.enqueueSettlement(sessionId, { kind: "unpin", pinToken });
      }
    }

    if (operation === "readFile" && isReadFileLimitExceeded(finalValue)) {
      throw new FileSizeLimitError(String(args[0] ?? ""), Number(args[1] ?? 0));
    }
    return this.mapPeerReturnedHandles(operation, term, sessionId, finalValue);
  }

  protected mapPeerGuardedLookup(
    term: bigint,
    session: string,
    value: unknown,
    pins: Set<number> | undefined,
  ): unknown {
    if (typeof value === "number") return value;
    if (isCooperativePath(value) && value.kind !== "inode") return value;
    if (!value || typeof value !== "object" || !pins) throw new FilesystemError(58);
    const result = value as GuardedInode<WirePinnedHandle>;
    if (
      result.kind !== "inode" ||
      typeof result.name !== "string" ||
      typeof result.trailingSlash !== "boolean" ||
      typeof result.terminalDot !== "boolean"
    )
      throw new FilesystemError(58);
    return this.mapGuardedInode(result, (wire) => {
      if (
        !wire ||
        !pins.has(wire.pinToken) ||
        typeof wire.fileId !== "bigint" ||
        !Number.isSafeInteger(wire.remoteHandle) ||
        wire.remoteHandle < 0
      )
        throw new FilesystemError(28);
      const existing = this.byFileId.get(wire.fileId);
      if (
        existing &&
        (existing.remoteTerm !== term ||
          existing.remoteSessionId !== session ||
          existing.stale ||
          existing.pinToken === undefined)
      )
        throw new FilesystemError(8);
      const entry = this.ensureLocalHandle(
        wire.fileId,
        wire.remoteHandle,
        term,
        session,
        wire.pinToken,
        wire.unlinked,
      );
      pins.delete(wire.pinToken);
      return entry;
    });
  }

  protected enqueuePeerOp(
    queue: QueuedPeerOp[],
    op: string,
    args: any[],
    data: Uint8Array,
    responseCookieTag?: bigint,
    cancelled?: () => boolean,
  ): Promise<unknown> {
    if (cancelled?.()) return Promise.reject(new FilesystemError(11, "operation cancelled"));
    if (this.disposing || this.ownershipLost) {
      return Promise.reject(new FilesystemError(11, "filesystem is closing"));
    }
    if (this.peerObservedHostFailed || this.terminalFailure) {
      return Promise.reject(
        new FilesystemError(
          29,
          this.peerObservedHostFailed ?? describeReason(this.terminalFailure?.reason),
        ),
      );
    }
    return new Promise((resolve, reject) => {
      queue.push({
        op,
        args,
        data: data.byteLength ? unsharedBytes(data) : undefined,
        responseCookieTag,
        cancelled,
        resolve,
        reject,
      });
    });
  }

  protected async uploadPeerDataIfChunked(
    sessionId: string,
    term: bigint,
    data: Uint8Array,
    cancelled?: () => boolean,
  ): Promise<{ uploadId?: string; inlineData?: Uint8Array<ArrayBuffer> }> {
    if (cancelled?.()) throw abortError();
    if (data.byteLength <= MAX_FRAME_BYTES) {
      return data.byteLength > 0 ? { inlineData: unsharedBytes(data) } : {};
    }
    if (data.byteLength > MAX_STAGED_UPLOAD_BYTES) {
      throw new FilesystemError(22, "payload exceeds 32 MiB upload cap");
    }
    const uploadId = `up-${this.peerNextUploadId++}`;
    const totalBytes = data.byteLength;
    let staged = false;
    try {
      for (let offset = 0; offset < totalBytes; offset += MAX_FRAME_BYTES) {
        if (cancelled?.()) throw abortError();
        const end = Math.min(totalBytes, offset + MAX_FRAME_BYTES);
        staged = true;
        await this.sendPeerChunkPut(
          sessionId,
          term,
          uploadId,
          offset,
          totalBytes,
          unsharedBytes(data.subarray(offset, end)),
          cancelled,
        );
      }
      if (cancelled?.()) throw abortError();
      return { uploadId };
    } catch (error) {
      if (staged) this.abortPeerUpload(sessionId, term, uploadId);
      throw error;
    }
  }

  protected async decodePeerResponseValue(
    sessionId: string,
    term: bigint,
    res: Extract<PeerMessage, { kind: "res" }>,
    replayOnSessionBreak = false,
  ): Promise<unknown> {
    if (res.chunkedId && res.totalBytes !== undefined && res.firstChunk) {
      const assembled = await this.fetchPeerChunkedDownload(
        sessionId,
        term,
        res.chunkedId,
        res.totalBytes,
        res.firstChunk,
        replayOnSessionBreak,
      );
      return res.packed ? unpack(assembled) : assembled;
    }
    if (res.packed && res.data) return unpack(res.data);
    if (res.binary && res.data) return res.data;
    return res.value;
  }

  protected mapPeerReturnedHandles(
    operation: string,
    term: bigint,
    sessionId: string,
    finalValue: unknown,
  ): unknown {
    if (
      (operation === "preopen" || operation === "create") &&
      finalValue &&
      typeof finalValue === "object" &&
      "pinToken" in finalValue
    ) {
      const wire = finalValue as WirePinnedHandle;
      const entry = this.ensureLocalHandle(
        wire.fileId,
        wire.remoteHandle,
        term,
        sessionId,
        wire.pinToken,
        wire.unlinked,
      );
      entry.provisional++;
      return entry.localHandle;
    }

    if (operation === "resolve" && finalValue && typeof finalValue === "object") {
      const wire = finalValue as WireResolveResult;
      const mapped: ResolvedPath = {
        name: wire.name,
        trailingSlash: wire.trailingSlash,
        terminalDot: wire.terminalDot,
        parent: undefined,
        node: undefined,
      };
      const seen = new Set<LocalHandleEntry>();
      if (wire.parent) {
        const pEntry = this.ensureLocalHandle(
          wire.parent.fileId,
          wire.parent.remoteHandle,
          term,
          sessionId,
          wire.parent.pinToken,
          wire.parent.unlinked,
        );
        mapped.parent = pEntry.localHandle;
        seen.add(pEntry);
      }
      if (wire.node) {
        const nEntry = this.ensureLocalHandle(
          wire.node.fileId,
          wire.node.remoteHandle,
          term,
          sessionId,
          wire.node.pinToken,
          wire.node.unlinked,
        );
        mapped.node = nEntry.localHandle;
        seen.add(nEntry);
      }
      for (const entry of seen) entry.provisional++;
      return mapped;
    }

    return finalValue;
  }

  protected async sendPeerChunkPut(
    sessionId: string,
    term: bigint,
    uploadId: string,
    offset: number,
    totalBytes: number,
    chunk: Uint8Array<ArrayBuffer>,
    cancelled?: () => boolean,
  ): Promise<void> {
    await this.reservePeerCredits(sessionId, 1, chunk.byteLength, cancelled);
    if (cancelled?.()) {
      this.refundPeerCredits(sessionId, 1, chunk.byteLength);
      throw abortError();
    }
    const reqId = this.peerNextReqId++;
    const ack = new Promise<void>((resolve, reject) => {
      this.peerInFlightRpcs.set(reqId, {
        reqId,
        op: "chunk-put",
        localArgs: [],
        payloadBytes: chunk.byteLength,
        sent: true,
        resolve: () => resolve(),
        reject,
      });
      this.postToPeerChannel({
        kind: "chunk-put",
        hostTerm: formatTerm(term),
        sessionId,
        reqId,
        uploadId,
        offset,
        totalBytes,
        chunk,
      });
    });
    void ack.catch(() => {});
    await awaitUnlessCancelled(ack, cancelled);
  }

  protected async fetchPeerChunkedDownload(
    sessionId: string,
    term: bigint,
    downloadId: string,
    totalBytes: number,
    firstChunk: Uint8Array,
    replayOnSessionBreak = false,
  ): Promise<Uint8Array> {
    const out = new Uint8Array(totalBytes);
    out.set(firstChunk, 0);
    let offset = firstChunk.byteLength;
    while (offset < totalBytes) {
      await this.reservePeerCredits(sessionId, 1, 0);
      const reqId = this.peerNextReqId++;
      const res = await new Promise<Extract<PeerMessage, { kind: "res" }>>((resolve, reject) => {
        this.peerInFlightRpcs.set(reqId, {
          reqId,
          op: "chunk-get",
          localArgs: [],
          payloadBytes: 0,
          sent: true,
          replayOnSessionBreak,
          resolve,
          reject,
        });
        this.postToPeerChannel({
          kind: "chunk-get",
          hostTerm: formatTerm(term),
          sessionId,
          reqId,
          downloadId,
          offset,
          length: Math.min(MAX_FRAME_BYTES, totalBytes - offset),
        });
      });
      if (!res.data || !res.data.byteLength) throw new FilesystemError(29, "truncated chunk-get");
      out.set(res.data, offset);
      offset += res.data.byteLength;
    }
    return out;
  }

  protected async sendPeerReq(
    sessionId: string,
    term: bigint,
    op: string,
    args: unknown[],
    localArgs: unknown[] = args,
    data?: Uint8Array<ArrayBuffer>,
    uploadId?: string,
    totalBytes?: number,
    responseCookieTag?: bigint,
    isWatchRead = false,
    localWatchId?: number,
    cancelled?: () => boolean,
  ): Promise<Extract<PeerMessage, { kind: "res" }>> {
    const payloadBytes = data?.byteLength ?? 0;
    await this.reservePeerCredits(sessionId, 1, payloadBytes, cancelled);
    if (cancelled?.()) {
      this.refundPeerCredits(sessionId, 1, payloadBytes);
      throw abortError();
    }
    const reqId = this.peerNextReqId++;
    return new Promise<Extract<PeerMessage, { kind: "res" }>>((resolve, reject) => {
      this.peerInFlightRpcs.set(reqId, {
        reqId,
        op,
        localArgs,
        data,
        payloadBytes,
        responseCookieTag,
        sent: true,
        isWatchRead,
        localWatchId,
        resolve,
        reject,
      });
      this.postToPeerChannel({
        kind: "req",
        hostTerm: formatTerm(term),
        sessionId,
        reqId,
        op,
        args,
        ...(data ? { data } : {}),
        ...(uploadId ? { uploadId, totalBytes } : {}),
        ...(responseCookieTag !== undefined
          ? { responseCookieTag: formatTerm(responseCookieTag) }
          : {}),
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Peer Watch Open & Read (Rev 24 §8.3)
  // ---------------------------------------------------------------------------

  protected async openPeerWatch(
    owner: number,
    entry: LocalHandleEntry,
    recursive: boolean,
    cancelled: () => boolean,
  ): Promise<number> {
    if (cancelled()) throw new FilesystemError(11);
    const sessionId = this.peerSessionId;
    const term = this.peerHostTerm;
    if (
      !sessionId ||
      term === undefined ||
      !this.peerAttached ||
      entry.remoteHandle === undefined ||
      entry.remoteTerm !== term
    ) {
      throw new FilesystemError(29, "peer not connected for watchOpen");
    }
    let res: Extract<PeerMessage, { kind: "res" }>;
    try {
      res = await this.sendPeerReq(sessionId, term, "watchOpen", [entry.remoteHandle, recursive]);
    } catch (error) {
      if (error instanceof FailoverReplayError) {
        throw new FilesystemError(29, "peer session changed during watchOpen");
      }
      throw error;
    }
    const hostWatchId = res.value as number;
    if (cancelled() || this.disposing || this.peerSessionId !== sessionId) {
      // Late watchOpen reply after local cancellation -> enqueue watchClose!
      this.enqueueSettlement(sessionId, { kind: "watch-close", hostWatchId });
      throw new FilesystemError(11);
    }
    const localWatchId = this.nextLocalWatchId++;
    this.localWatches.set(localWatchId, {
      localWatchId,
      localOwner: owner,
      fileId: entry.fileId,
      recursive,
      hostTerm: term,
      hostWatchId,
      closed: false,
    });
    return localWatchId;
  }

  protected async readPeerWatch(
    watch: LocalWatchEntry,
    cancelled: () => boolean,
  ): Promise<HeldWatchBatch> {
    if (cancelled()) throw new FilesystemError(11);
    if (watch.interrupted) {
      return { batch: watchOverflow(watch.interrupted), release() {}, rollback() {} };
    }
    const sessionId = this.peerSessionId;
    const term = this.peerHostTerm;
    if (
      !sessionId ||
      term === undefined ||
      !this.peerAttached ||
      watch.hostTerm !== term ||
      watch.hostWatchId === undefined
    ) {
      watch.interrupted = true;
      return { batch: watchOverflow(watch.interrupted), release() {}, rollback() {} };
    }

    let res: Extract<PeerMessage, { kind: "res" }> | HeldWatchBatch;
    try {
      res = await this.sendPeerReq(
        sessionId,
        term,
        "watchRead",
        [watch.hostWatchId],
        [watch.hostWatchId],
        undefined,
        undefined,
        undefined,
        undefined,
        true,
        watch.localWatchId,
      );
    } catch (error) {
      // Never propagate EIO for an active watch when Host failed / crashed / reset (§8.3.4)!
      if (
        error instanceof FailoverReplayError ||
        (error instanceof FilesystemError && (error.errno === 29 || error.errno === 11))
      ) {
        if (!cancelled() && !this.disposing) {
          watch.interrupted = true;
          this.wakeWatchWord();
          return { batch: watchOverflow(watch.interrupted), release() {}, rollback() {} };
        }
      }
      throw error;
    }

    // If handleObservedHostFailed / onPeerMessage resolved directly with an overflow HeldWatchBatch:
    if (isHeldWatchBatch(res)) return res;

    const ackId = res.ackId;
    let settled = false;
    const sendAck = (accepted: boolean) => {
      if (settled || ackId === undefined) return;
      settled = true;
      this.enqueueSettlement(sessionId, { kind: "watch-ack", ackId, accepted });
    };

    if (cancelled() || watch.closed || this.peerSessionId !== sessionId) {
      sendAck(false);
      throw new FilesystemError(11);
    }

    let batch: WatchBatch;
    if (res.chunkedId && res.totalBytes !== undefined && res.firstChunk) {
      try {
        const assembled = await this.fetchPeerChunkedDownload(
          sessionId,
          term,
          res.chunkedId,
          res.totalBytes,
          res.firstChunk,
        );
        if (cancelled() || watch.closed || this.peerSessionId !== sessionId) {
          sendAck(false);
          throw new FilesystemError(11);
        }
        batch = unpack(assembled) as WatchBatch;
      } catch (error) {
        sendAck(false);
        if (watch.interrupted) {
          return { batch: watchOverflow(watch.interrupted), release() {}, rollback() {} };
        }
        throw error;
      }
    } else {
      batch = res.value as WatchBatch;
    }

    return {
      batch,
      ...(ackId === undefined ? {} : { needsSettlement: true }),
      release: () => sendAck(true),
      rollback: () => sendAck(false),
    };
  }

  // ---------------------------------------------------------------------------
  // Peer Session Reset, Rebind, & Failover Loop (Rev 24 §4.3, §5.4, §8.1–8.3)
  // ---------------------------------------------------------------------------

  protected resetPeerSessionForFailover(): void {
    this.stopPeerTimers();
    this.advanceDirEpoch();
    this.peerPendingUnpins.clear();
    this.peerPendingWatchAcks.clear();
    this.peerPendingUploadAborts.clear();
    this.settleInFlightOnSessionBreak();
    this.markLocalWatchesOverflow();
    this.detachHandlesForRemount();
    this.closePeerChannelOnly();
    this.role = "failover";
  }

  protected triggerPeerSessionReset(_reason: string): void {
    if (this.role !== "peer" || this.disposing || this.ownershipLost || this.terminalFailure) {
      return;
    }
    const hostReadySnapshot: Extract<ControlMessage, { kind: "host-ready" }> | undefined =
      this.peerHostAttemptId &&
      this.peerHostClientId &&
      this.peerHostTerm !== undefined &&
      this.cohortWorkspaceId
        ? {
            kind: "host-ready",
            attemptId: this.peerHostAttemptId,
            clientId: this.peerHostClientId,
            hostTerm: formatTerm(this.peerHostTerm),
            workspaceId: this.cohortWorkspaceId,
            storageEpoch: this.cohortLastAcceptedEpoch ?? 0,
            lastExclusiveEpoch: 0,
          }
        : undefined;

    this.beginPeerFailover("session-reset", hostReadySnapshot);
  }

  protected startTrackedFailoverLoop(
    directHostReady?: Extract<ControlMessage, { kind: "host-ready" }>,
  ): void {
    if (this.disposing || this.ownershipLost || this.terminalFailure) return;
    if (directHostReady) this.pendingDirectHostReady = directHostReady;
    if (this.peerFailoverInFlight) return;
    const loop = this.trackBackgroundTask(
      this.runFailoverLoop().finally(() => {
        if (this.peerFailoverInFlight === loop) this.peerFailoverInFlight = undefined;
        if (
          this.pendingDirectHostReady &&
          this.role === "failover" &&
          !this.disposing &&
          !this.ownershipLost &&
          !this.terminalFailure
        ) {
          this.startTrackedFailoverLoop();
        }
      }),
    );
    this.peerFailoverInFlight = loop;
  }

  protected beginPeerFailover(
    _reason: string,
    directHostReady?: Extract<ControlMessage, { kind: "host-ready" }>,
  ): void {
    if (this.disposing || this.ownershipLost || this.terminalFailure) return;

    this.resetPeerSessionForFailover();
    this.startTrackedFailoverLoop(directHostReady);
  }

  /** Enforce Rev 24 §8.2 strict replay classification on crash/freeze/session reset! */
  protected settleInFlightOnSessionBreak(): void {
    for (const [reqId, rpc] of Array.from(this.peerInFlightRpcs)) {
      this.peerInFlightRpcs.delete(reqId);
      if (rpc.op === WRITE_FILE_DURABLE) {
        rpc.reject(new DurableWriteError("OWNER_LOST"));
        continue;
      }
      if (rpc.isWatchRead) {
        this.resolveWatchOverflow(rpc.localWatchId, rpc.resolve);
        continue;
      }
      if (rpc.op === "chunk-get" && rpc.replayOnSessionBreak) {
        rpc.reject(new FailoverReplayError());
        continue;
      }
      if (rpc.op === "chunk-put" || rpc.op === "chunk-get" || rpc.op === "__rebind") {
        rpc.reject(new FilesystemError(29, "peer session reset during transfer"));
        continue;
      }
      if (rpc.op === "readdirPage" && rpc.responseCookieTag !== undefined) {
        const cookie = rpc.localArgs[1];
        if (typeof cookie === "bigint" && cookie >= 3n) {
          rpc.reject(new FilesystemError(8, "stale directory cookie across session break"));
          continue;
        }
      }
      if (isReplayableRead(rpc.op, rpc.localArgs)) {
        rpc.reject(new FailoverReplayError());
      } else {
        // Already-sent mutation (including preopen!) -> EIO, NEVER silently replay!
        rpc.reject(new FilesystemError(29, "ambiguous mutation outcome across failover"));
      }
    }
    this.wakePeerCreditWaiters();
  }

  protected isFailoverLoopDone(): boolean {
    return (
      (this.role === "host" || (this.role === "peer" && this.peerAttached)) &&
      !this.pendingDirectHostReady
    );
  }

  protected async runFailoverStep(signal: AbortSignal): Promise<void> {
    const direct = this.pendingDirectHostReady;
    this.pendingDirectHostReady = undefined;
    if (direct) {
      await this.tryAttachToHostReady(direct, signal);
      return;
    }
    await this.runRecoveryProbeAndDispatch(signal);
  }

  protected async runFailoverLoop(): Promise<void> {
    const signal = this.disposeAbort.signal;
    try {
      while (!signal.aborted && !this.disposing && !this.ownershipLost && !this.terminalFailure) {
        await this.runFailoverStep(signal);
        if (this.isFailoverLoopDone()) return;
      }
    } catch (error) {
      if (!this.disposing && !this.ownershipLost && !this.terminalFailure) {
        this.failAllPeerWork(error);
      }
    } finally {
      this.notifyFailoverReadyWaiters();
    }
  }

  protected async rebindPeerHandles(term: bigint, sessionId: string): Promise<void> {
    const entries = Array.from(this.byLocalHandle.values()).filter((e) => !e.stale);
    if (!entries.length) return;
    this.peerRebinding = true;
    try {
      const fileIds = entries.map((e) => e.fileId);
      const res = await this.sendPeerReq(sessionId, term, "__rebind", [fileIds]);
      const bound = res.value as (WirePinnedHandle | null)[];
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        const wire = bound[i];
        if (!wire) {
          entry.stale = true;
          entry.remoteHandle = undefined;
          entry.pinToken = undefined;
          continue;
        }
        if (entry.releasedDuringRebind || !this.byLocalHandle.has(entry.localHandle)) {
          // Released locally during async rebind -> unpin immediately (§8.1)!
          this.enqueueSettlement(sessionId, { kind: "unpin", pinToken: wire.pinToken });
          continue;
        }
        entry.remoteHandle = wire.remoteHandle;
        entry.remoteTerm = term;
        entry.remoteSessionId = sessionId;
        entry.pinToken = wire.pinToken;
        entry.unlinked = !!wire.unlinked;
        this.unlinkEvents++;
        entry.stale = false;
      }
    } finally {
      this.peerRebinding = false;
    }
  }

  protected rebindLocalHandlesOnHost(term: bigint): void {
    const persistent = this.persistent!;
    this.unlinkEvents++;
    for (const entry of this.byLocalHandle.values()) {
      const node = persistent.nodeByFileId(entry.fileId);
      if (!node) {
        entry.stale = true;
        entry.remoteHandle = undefined;
        continue;
      }
      const remoteHandle = persistent.fs.handleForNode(node);
      persistent.retain(remoteHandle);
      entry.remoteHandle = remoteHandle;
      entry.remoteTerm = term;
      entry.remoteSessionId = undefined;
      entry.pinToken = undefined;
      entry.unlinked = persistent.shared.isUnlinked(remoteHandle);
      entry.stale = false;
    }
  }

  protected isStaleQueuedCookie(op: QueuedPeerOp): boolean {
    if (op.op !== "readdirPage" || op.responseCookieTag === undefined) return false;
    const cookie = op.args[1];
    return typeof cookie === "bigint" && cookie >= 3n && op.responseCookieTag !== this.dirEpoch;
  }

  protected dispatchQueuedOps(
    ops: readonly QueuedPeerOp[],
    dispatchImmediate: (op: QueuedPeerOp) => Promise<unknown>,
  ): void {
    for (const op of ops) {
      if (op.cancelled?.()) {
        op.reject(new FilesystemError(11, "operation cancelled"));
        continue;
      }
      if (this.isStaleQueuedCookie(op)) {
        op.reject(new FilesystemError(8, "stale directory cookie"));
        continue;
      }
      dispatchImmediate(op).then(op.resolve, op.reject);
    }
  }

  protected drainPeerQueue(queue: QueuedPeerOp[]): void {
    if (!queue.length || !this.peerAttached || this.peerRebinding) return;
    this.dispatchQueuedOps(queue.splice(0), (op) =>
      this.dispatchPeerOperation(
        op.op,
        op.args,
        op.data ?? new Uint8Array(),
        op.op === "readdirPage" ? this.dirEpoch : op.responseCookieTag,
        op.cancelled,
      ),
    );
  }

  protected drainPeerRetryQueue(): void {
    this.drainPeerQueue(this.peerRetryQueue);
  }

  protected drainPeerRetryAndFailoverQueues(): void {
    if (!this.peerAttached || this.peerRebinding) return;
    const all = this.peerRetryQueue.splice(0).concat(this.peerFailoverQueue.splice(0));
    if (all.length) {
      this.dispatchQueuedOps(all, (op) =>
        this.dispatchPeerOperation(
          op.op,
          op.args,
          op.data ?? new Uint8Array(),
          op.op === "readdirPage" ? this.dirEpoch : op.responseCookieTag,
          op.cancelled,
        ),
      );
    }
    this.notifyFailoverReadyWaiters();
  }

  protected drainQueuedPeerOpsOnNewHost(): void {
    const all = this.peerRetryQueue.splice(0).concat(this.peerFailoverQueue.splice(0));
    this.dispatchQueuedOps(all, (op) =>
      this.executeLocalOnHost(
        op.op,
        op.args,
        op.data ?? new Uint8Array(),
        op.op === "readdirPage" ? this.dirEpoch : undefined,
        op.cancelled,
      ),
    );
    this.notifyFailoverReadyWaiters();
  }

  protected failAllPeerWork(error: unknown): void {
    for (const [reqId, rpc] of Array.from(this.peerInFlightRpcs)) {
      this.peerInFlightRpcs.delete(reqId);
      rpc.reject(error);
    }
    for (const op of this.peerRetryQueue.splice(0)) op.reject(error);
    for (const op of this.peerFailoverQueue.splice(0)) op.reject(error);
    this.wakePeerCreditWaiters();
    this.notifyFailoverReadyWaiters();
  }

  protected abstract tryAttachToHostReady(
    ready: Extract<ControlMessage, { kind: "host-ready" }>,
    signal: AbortSignal,
  ): Promise<boolean>;
  protected abstract runRecoveryProbeAndDispatch(signal: AbortSignal): Promise<void>;
  protected abstract resolveWatchOverflow(
    localWatchId: number | undefined,
    resolve: (value: any) => void,
  ): void;
  protected abstract handleObservedHostFailed(
    msg: Extract<ControlMessage, { kind: "host-failed" }> | { message?: string },
  ): void;
}
