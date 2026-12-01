import type { ResolvedPath } from "../../core/index.js";
import { isCooperativePath } from "../../core/filesystem.js";
import { PersistentBackend } from "../persistent.js";
import { FilesystemError } from "../protocol.js";
import {
  DIR_EPOCH_MAX,
  aliveLockName,
  attachClaimLockName,
  describeReason,
  formatTerm,
  type PeerMessage,
} from "./protocol.js";
import {
  LEASE_LAPSED,
  LEASE_RENEWAL_BUDGET_LEASES,
  awaitUnlessCancelled,
  raceWithAbort,
  type LeaseRenewalBudget,
  acquireHeldLock,
  delay,
  guardedResolve,
  type GuardedInode,
  type GuardedLookup,
  type LocalHandleEntry,
} from "./types.js";
import { MultiTabCore } from "./core.js";

export abstract class MultiTabHostLocal extends MultiTabCore {
  // ---------------------------------------------------------------------------
  // Host-Local Execution (Unified Serial Queue)
  // ---------------------------------------------------------------------------

  protected enqueueHostSerial<T>(fn: () => T | Promise<T>): Promise<T> {
    const next = this.hostQueue.then(fn);
    this.hostQueue = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  protected enterHostAdmitted(): void {
    this.hostAdmittedCount++;
  }

  protected leaveHostAdmitted(): void {
    this.hostAdmittedCount = Math.max(0, this.hostAdmittedCount - 1);
    if (this.hostAdmittedCount === 0 && this.hostAdmittedZeroWaiters.length) {
      const waiters = this.hostAdmittedZeroWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  }

  protected waitForHostAdmittedZero(): Promise<void> {
    if (this.hostAdmittedCount === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.hostAdmittedZeroWaiters.push(resolve);
    });
  }

  /**
   * Throws unless this tab is still the Host of the term and may run local work. Returns false
   * when the lease lapsed only because renewal ran late, so the caller renews and checks again.
   * It samples the lease once: a second sample could see a lapse the first did not and fail a
   * call that a renewal would have kept.
   */
  protected hostReadyForLocal(admittedTerm: bigint): boolean {
    if (this.terminalFailure || this.persistent?.isTerminallyFailed()) {
      throw new FilesystemError(29, describeReason(this.terminalFailure?.reason));
    }
    if (
      this.ownershipLost ||
      this.role !== "host" ||
      this.hostTerm !== admittedTerm ||
      !this.persistent
    ) {
      throw new FilesystemError(11, "host term ended");
    }
    if (this.steppingDown && (!this.disposing || this.disposeHostTerm !== admittedTerm)) {
      throw new FilesystemError(11, "host is stepping down");
    }
    if (this.isLeaseValid()) return true;
    if (this.lapseIsRenewable(admittedTerm)) return false;
    throw new FilesystemError(11, "host lease expired");
  }

  /**
   * The lease lapsed only because renewal ran late, for example behind a long task on this
   * worker. This tab is still the Host of this term, so a local operation renews and retries.
   */
  protected leaseOnlyLapsed(admittedTerm: bigint): boolean {
    return !this.isLeaseValid() && this.lapseIsRenewable(admittedTerm);
  }

  /** Whether a lapse of the lease would be renewable: everything leaseOnlyLapsed checks but time. */
  protected lapseIsRenewable(admittedTerm: bigint): boolean {
    return (
      !this.leaseClosed &&
      !this.ownershipLost &&
      !this.terminalFailure &&
      !this.persistent?.isTerminallyFailed() &&
      !!this.persistent &&
      this.role === "host" &&
      this.hostTerm === admittedTerm &&
      !this.steppingDown &&
      !this.disposing
    );
  }

  protected assertLocalAttempt(admittedTerm: bigint, cancelled?: () => boolean): void {
    if (cancelled?.()) throw new FilesystemError(11, "operation cancelled");
    if (!this.hostReadyForLocal(admittedTerm)) throw LEASE_LAPSED;
  }

  /** Abandon a local attempt's wait: cancelled, a new term, or a lease renewal cannot restore. */
  protected localAttemptStale(admittedTerm: bigint, cancelled?: () => boolean): boolean {
    if (cancelled?.() || this.hostTerm !== admittedTerm) return true;
    return !this.isLeaseValid() && !this.leaseOnlyLapsed(admittedTerm);
  }

  /** Runs a local attempt; a lapsed lease is renewed, then the whole attempt runs again. */
  protected async retryAfterLeaseRenewal<T>(
    admittedTerm: bigint,
    cancelled: (() => boolean) | undefined,
    budget: LeaseRenewalBudget,
    attempt: () => Promise<T>,
  ): Promise<T> {
    for (;;) {
      try {
        return await attempt();
      } catch (error) {
        if (error !== LEASE_LAPSED) throw error;
      }
      // A lost term or a step-down fails in the next attempt's hostReadyForLocal.
      await this.renewLapsedLease(admittedTerm, cancelled, budget);
    }
  }

  /**
   * Renews a lapsed lease until this tab holds it, then returns; throws once this tab is no
   * longer the Host of the term or the call's renewal budget runs out.
   */
  protected async assertHostAfterRenewal(
    admittedTerm: bigint,
    cancelled: (() => boolean) | undefined,
    budget: LeaseRenewalBudget,
  ): Promise<void> {
    while (!this.hostReadyForLocal(admittedTerm)) {
      await this.renewLapsedLease(admittedTerm, cancelled, budget);
    }
  }

  /**
   * Renews until the lease holds or this tab stops being the Host of the term. On a loaded
   * worker a renewal can confirm the locks yet finish past its own deadline, which proves
   * nothing about now, so it tries again one poll interval later. A renewal that keeps failing
   * that way, or keeps throwing, gives up once the call's budget passes.
   */
  protected async renewLapsedLease(
    admittedTerm: bigint,
    cancelled?: () => boolean,
    budget: LeaseRenewalBudget = {},
  ): Promise<void> {
    const fresh = budget.deadline === undefined;
    const deadline = (budget.deadline ??=
      performance.now() + this.timings.leaseDurationMs * LEASE_RENEWAL_BUDGET_LEASES);
    for (let attempt = 0; this.leaseOnlyLapsed(admittedTerm); attempt++) {
      if ((attempt > 0 || !fresh) && performance.now() >= deadline) {
        throw new FilesystemError(11, "host lease could not be renewed");
      }
      if (attempt > 0) await this.pauseBeforeRenewal(cancelled);
      await raceWithAbort(
        this.renewLeaseNow(this.currentAttemptId),
        this.disposeAbort.signal,
        cancelled,
      );
      if (cancelled?.()) throw new FilesystemError(11, "operation cancelled");
    }
  }

  protected async pauseBeforeRenewal(cancelled?: () => boolean): Promise<void> {
    await raceWithAbort(delay(this.timings.waitPollMs), this.disposeAbort.signal, cancelled);
    if (cancelled?.()) throw new FilesystemError(11, "operation cancelled");
  }

  /**
   * The lease was not held when a local Host call started: renew it, or forward the call when
   * this tab has become a Peer. Returns the forwarded result, or undefined to run the call here.
   */
  protected async renewBeforeLocalHostCall(
    admittedTerm: bigint,
    budget: LeaseRenewalBudget,
    operation: string,
    args: any[],
    data: Uint8Array,
    responseCookieTag?: bigint,
    cancelled?: () => boolean,
  ): Promise<{ result: unknown } | undefined> {
    if (this.disposing) throw new FilesystemError(11, "host lease expired during dispose");
    if (this.leaseOnlyLapsed(admittedTerm)) {
      await this.renewLapsedLease(admittedTerm, cancelled, budget);
    } else {
      await raceWithAbort(
        this.renewLeaseNow(this.currentAttemptId),
        this.disposeAbort.signal,
        cancelled,
      );
    }
    if (cancelled?.()) throw new FilesystemError(11, "operation cancelled");
    if (this.disposing) throw new FilesystemError(11, "filesystem is disposing");
    // A lease renewed with little time left can lapse again before this check; that lapse is
    // renewed below like any other, not treated as a lost term.
    if (!this.isLeaseValid() && !this.leaseOnlyLapsed(admittedTerm)) {
      await this.awaitPendingFenceLoss(cancelled);
      if (cancelled?.()) throw new FilesystemError(11, "operation cancelled");
      if (this.disposing) throw new FilesystemError(11, "filesystem is disposing");
      if (this.terminalFailure) {
        throw new FilesystemError(29, describeReason(this.terminalFailure.reason));
      }
      if (this.ownershipLost) throw new FilesystemError(11, "filesystem ownership lost");
      if (this.role === "peer" || this.role === "failover" || this.role === "waiting") {
        const nextCookieTag = this.revalidateCookieForPeerForward(
          operation,
          args,
          responseCookieTag,
        );
        return {
          result: await this.executeOnPeer(operation, args, data, nextCookieTag, cancelled),
        };
      }
      throw new FilesystemError(11, "host lease expired");
    }
    return undefined;
  }

  protected async executeLocalOnHost(
    operation: string,
    args: any[],
    data: Uint8Array,
    responseCookieTag?: bigint,
    cancelled?: () => boolean,
  ): Promise<unknown> {
    if (cancelled?.()) throw new FilesystemError(11, "operation cancelled");
    const admittedTerm = this.hostTerm;
    const budget: LeaseRenewalBudget = {};

    // If lease expired before execution: renew first (or fail ECANCELED if disposing!)
    if (!this.isLeaseValid()) {
      const forwarded = await this.renewBeforeLocalHostCall(
        admittedTerm,
        budget,
        operation,
        args,
        data,
        responseCookieTag,
        cancelled,
      );
      if (forwarded) return forwarded.result;
    }

    if (cancelled?.()) throw new FilesystemError(11, "operation cancelled");
    if (!this.hostReadyForLocal(admittedTerm)) {
      await this.assertHostAfterRenewal(admittedTerm, cancelled, budget);
      if (cancelled?.()) throw new FilesystemError(11, "operation cancelled");
    }
    const persistent = this.persistent!;
    const translated = this.translateArgsToHost(operation, args);
    if (!translated) throw new FilesystemError(8);

    const guarded: GuardedLookup | undefined = guardedResolve(operation, args) ? {} : undefined;
    this.enterHostAdmitted();
    try {
      if (operation === "flush" || operation === "sync") {
        const target =
          operation === "sync" ? (translated[0] as number) : (translated[0] as string | undefined);
        await this.hostQueue;
        if (cancelled?.()) throw new FilesystemError(11, "operation cancelled");
        await this.assertHostAfterRenewal(admittedTerm, cancelled, budget);
        await persistent.flush(target);
        return operation === "sync" ? 0 : undefined;
      }
      if (operation === "read") {
        return await this.retryAfterLeaseRenewal(admittedTerm, cancelled, budget, () =>
          this.executeLocalHostRead(persistent, admittedTerm, translated, cancelled),
        );
      }
      const result = await this.retryAfterLeaseRenewal(admittedTerm, cancelled, budget, () =>
        this.executeLocalHostGeneral(
          persistent,
          admittedTerm,
          operation,
          translated,
          data,
          responseCookieTag,
          cancelled,
          guarded,
        ),
      );
      if (guarded && isCooperativePath(result))
        return this.mapLocalGuardedLookup(persistent, admittedTerm, result);
      return this.mapLocalHostHandles(persistent, admittedTerm, operation, result);
    } finally {
      guarded?.lease?.release();
      this.leaveHostAdmitted();
    }
  }

  protected async executeLocalHostRead(
    persistent: PersistentBackend,
    admittedTerm: bigint,
    translated: any[],
    cancelled?: () => boolean,
  ): Promise<Uint8Array> {
    const [remoteHandle, length, offset] = translated as [number, number, number];
    const assertValid = () => this.assertLocalAttempt(admittedTerm, cancelled);
    for (;;) {
      assertValid();
      const startVer = this.readVersion();
      const prep = persistent.prepareDescriptorRead(remoteHandle, offset, length, () =>
        this.localAttemptStale(admittedTerm, cancelled),
      );
      if (prep) {
        const accepted = await this.revalidateColdReadBytes(prep, startVer, assertValid);
        if (accepted !== undefined) return accepted;
        continue;
      }
      let readBytes!: Uint8Array;
      await this.enqueueHostSerial(() => {
        assertValid();
        readBytes = persistent.execute(
          "read",
          [remoteHandle, length, offset],
          new Uint8Array(),
        ) as Uint8Array;
      });
      return readBytes;
    }
  }

  protected async executeLocalHostGeneral(
    persistent: PersistentBackend,
    admittedTerm: bigint,
    operation: string,
    translated: any[],
    data: Uint8Array,
    responseCookieTag?: bigint,
    cancelled?: () => boolean,
    guarded?: GuardedLookup,
  ): Promise<unknown> {
    const assertValid = () => this.assertLocalAttempt(admittedTerm, cancelled);
    for (;;) {
      assertValid();
      const preparedMutation =
        operation === "rootedReadFile" || operation === "readFile"
          ? this.hostMutationSeq
          : undefined;
      const preparing = persistent.prepare(operation, translated);
      if (preparing) await awaitUnlessCancelled(preparing, cancelled);
      assertValid();

      let result: unknown;
      let readInvalidated = false;
      let dirtyRetryChange: number | undefined;
      await this.enqueueHostSerial(() => {
        assertValid();
        if (preparedMutation !== undefined && this.hostMutationSeq !== preparedMutation) {
          readInvalidated = true;
          return;
        }
        const step = this.executePersistentOrDirtyRetry(
          persistent,
          operation,
          translated,
          data,
          responseCookieTag,
        );
        if (step.retryChange !== undefined) {
          dirtyRetryChange = step.retryChange;
          return;
        }
        result = step.result;
        this.retainGuardedLookup(persistent, guarded, result);
      });
      if (readInvalidated) continue;
      if (dirtyRetryChange !== undefined) {
        await persistent.waitForDirtyCapacity(dirtyRetryChange, () =>
          this.localAttemptStale(admittedTerm, cancelled),
        );
        continue;
      }
      return result;
    }
  }

  protected mapLocalGuardedLookup(
    persistent: PersistentBackend,
    term: bigint,
    result: import("../../core/filesystem.js").CooperativePath,
  ): unknown {
    if (result.kind !== "inode") return result;
    return this.mapGuardedInode(result, (handle) => {
      const node = persistent.fs.nodeForHandle(handle);
      const fileId = persistent.ensureIdentity(node).id;
      const existing = this.byFileId.get(fileId);
      if (existing && (existing.remoteTerm !== term || existing.remoteHandle !== handle))
        throw new FilesystemError(8);
      return this.ensureLocalHandle(
        fileId,
        handle,
        term,
        undefined,
        undefined,
        persistent.shared.isUnlinked(handle),
      );
    });
  }

  protected mapGuardedInode<Handle>(
    result: GuardedInode<Handle>,
    adopt: (handle: Handle) => LocalHandleEntry,
  ): GuardedInode<number> {
    const held = new Set<LocalHandleEntry>();
    const map = (handle: Handle | undefined) => {
      if (handle === undefined) return undefined;
      const entry = adopt(handle);
      if (!held.has(entry)) {
        held.add(entry);
        entry.provisional++;
      }
      return entry.localHandle;
    };
    try {
      return { ...result, parent: map(result.parent), node: map(result.node) };
    } catch (error) {
      for (const entry of held) {
        entry.provisional--;
        this.maybeReleaseLocalHandle(entry);
      }
      throw error;
    }
  }

  protected mapLocalHostHandles(
    persistent: PersistentBackend,
    admittedTerm: bigint,
    operation: string,
    result: unknown,
  ): unknown {
    if (operation === "preopen" || (operation === "create" && typeof result === "number")) {
      const remoteHandle = result as number;
      const node = persistent.fs.nodeForHandle(remoteHandle);
      const entry = this.ensureLocalHandle(
        persistent.ensureIdentity(node).id,
        remoteHandle,
        admittedTerm,
        undefined,
        undefined,
        persistent.shared.isUnlinked(remoteHandle),
      );
      entry.provisional++;
      return entry.localHandle;
    }

    if (operation === "resolve" && result && typeof result === "object") {
      const res = result as ResolvedPath;
      const mapped: ResolvedPath = { ...res, parent: undefined, node: undefined };
      const seen = new Set<LocalHandleEntry>();
      if (res.parent !== undefined) {
        const pNode = persistent.fs.nodeForHandle(res.parent);
        const pEntry = this.ensureLocalHandle(
          persistent.ensureIdentity(pNode).id,
          res.parent,
          admittedTerm,
          undefined,
          undefined,
          persistent.shared.isUnlinked(res.parent),
        );
        mapped.parent = pEntry.localHandle;
        seen.add(pEntry);
      }
      if (res.node !== undefined) {
        const nNode = persistent.fs.nodeForHandle(res.node);
        const nEntry = this.ensureLocalHandle(
          persistent.ensureIdentity(nNode).id,
          res.node,
          admittedTerm,
          undefined,
          undefined,
          persistent.shared.isUnlinked(res.node),
        );
        mapped.node = nEntry.localHandle;
        seen.add(nEntry);
      }
      for (const entry of seen) entry.provisional++;
      return mapped;
    }

    return result;
  }

  // ---------------------------------------------------------------------------
  // Handle, Watch, & Lock Bookkeeping Helpers
  // ---------------------------------------------------------------------------

  protected ensureLocalHandle(
    fileId: bigint,
    remoteHandle: number,
    remoteTerm: bigint,
    remoteSessionId: string | undefined,
    pinToken: number | undefined,
    unlinked?: boolean,
  ): LocalHandleEntry {
    if (unlinked) this.unlinkEvents++;
    const existing = this.byFileId.get(fileId);
    if (existing) {
      if (remoteSessionId !== undefined && pinToken !== undefined) {
        if (
          existing.remoteTerm === remoteTerm &&
          existing.remoteSessionId === remoteSessionId &&
          existing.pinToken !== undefined &&
          existing.pinToken !== pinToken
        ) {
          // Canonical handle already pinned for this (term, session) -> unpin redundant token!
          this.enqueueSettlement(remoteSessionId, { kind: "unpin", pinToken });
        } else {
          existing.remoteHandle = remoteHandle;
          existing.remoteTerm = remoteTerm;
          existing.remoteSessionId = remoteSessionId;
          existing.pinToken = pinToken;
          existing.stale = false;
        }
      } else if (this.role === "host" && this.persistent) {
        if (existing.remoteHandle === undefined || existing.remoteTerm !== remoteTerm) {
          this.persistent.retain(remoteHandle);
          existing.remoteHandle = remoteHandle;
          existing.remoteTerm = remoteTerm;
          existing.stale = false;
        }
      }
      if (unlinked !== undefined) existing.unlinked = unlinked;
      return existing;
    }

    const localHandle = this.nextLocalHandle++;
    if (remoteSessionId === undefined && this.role === "host" && this.persistent) {
      this.persistent.retain(remoteHandle);
    }
    const entry: LocalHandleEntry = {
      localHandle,
      fileId,
      remoteHandle,
      remoteTerm,
      remoteSessionId,
      pinToken,
      stale: false,
      unlinked: !!unlinked,
      serviceRefs: 0,
      provisional: 0,
    };
    this.byLocalHandle.set(localHandle, entry);
    this.byFileId.set(fileId, entry);
    return entry;
  }

  protected maybeReleaseLocalHandle(entry: LocalHandleEntry): void {
    if (entry.serviceRefs > 0 || entry.provisional > 0) return;
    if (!this.byLocalHandle.delete(entry.localHandle)) return;
    this.byFileId.delete(entry.fileId);
    if (this.peerRebinding) entry.releasedDuringRebind = true;

    if (
      this.role === "host" &&
      entry.remoteHandle !== undefined &&
      entry.remoteTerm === this.hostTerm
    ) {
      this.persistent?.release(entry.remoteHandle);
    } else if (
      this.role === "peer" &&
      entry.pinToken !== undefined &&
      entry.remoteSessionId !== undefined &&
      entry.remoteSessionId === this.peerSessionId
    ) {
      this.enqueueSettlement(entry.remoteSessionId, {
        kind: "unpin",
        pinToken: entry.pinToken,
      });
    }
  }

  protected detachHandlesForRemount(): void {
    this.unlinkEvents++;
    for (const entry of this.byLocalHandle.values()) {
      entry.remoteHandle = undefined;
      entry.remoteTerm = undefined;
      entry.remoteSessionId = undefined;
      entry.pinToken = undefined;
    }
  }

  protected extractReturnedLocalHandles(operation: string, value: unknown): number[] {
    if (operation === "preopen" && typeof value === "number") return [value];
    if (operation === "create" && typeof value === "number") return [value];
    if (operation === "resolve" && value && typeof value === "object") {
      const res = value as ResolvedPath;
      const out: number[] = [];
      if (typeof res.parent === "number") out.push(res.parent);
      if (typeof res.node === "number" && res.node !== res.parent) out.push(res.node);
      return out;
    }
    return [];
  }

  protected resolveLocalHandle(
    localHandle: number,
    expectedTerm: bigint,
    expectedSessionId?: string,
  ): number | undefined {
    const entry = this.byLocalHandle.get(localHandle);
    if (!entry || entry.stale || entry.remoteHandle === undefined) return undefined;
    if (entry.remoteTerm !== expectedTerm) return undefined;
    if (expectedSessionId !== undefined && entry.remoteSessionId !== expectedSessionId)
      return undefined;
    return entry.remoteHandle;
  }

  protected translateArgsToHost(operation: string, args: any[]): any[] | undefined {
    return this.translateArgs(operation, args, this.hostTerm, undefined);
  }

  protected translateArgsToPeer(
    operation: string,
    args: any[],
    term: bigint,
    sessionId: string,
  ): any[] | undefined {
    return this.translateArgs(operation, args, term, sessionId);
  }

  protected translateArgs(
    operation: string,
    args: any[],
    term: bigint,
    sessionId: string | undefined,
  ): any[] | undefined {
    const mapHandle = (h: number | undefined): number | undefined => {
      if (h === undefined) return undefined;
      return this.resolveLocalHandle(h, term, sessionId);
    };
    const mapResolved = (rp: ResolvedPath): ResolvedPath | undefined => {
      const parent = rp.parent !== undefined ? mapHandle(rp.parent) : undefined;
      if (rp.parent !== undefined && parent === undefined) return undefined;
      const node = rp.node !== undefined ? mapHandle(rp.node) : undefined;
      if (rp.node !== undefined && node === undefined) return undefined;
      return { ...rp, parent, node };
    };

    switch (operation) {
      case "sync":
      case "stat":
      case "readlink":
      case "permissions":
      case "setMode":
      case "read":
      case "write":
      case "append":
      case "grow":
      case "resize":
      case "setTimes":
      case "readdir":
      case "readdirPage":
      case "resolve":
      case "realpath":
      case "probe": {
        const remote = mapHandle(args[0]);
        if (remote === undefined) return undefined;
        return [remote, ...args.slice(1)];
      }
      case "create":
      case "symlink":
      case "removePath": {
        const rp = mapResolved(args[0]);
        if (!rp) return undefined;
        return [rp, ...args.slice(1)];
      }
      case "link":
      case "rename": {
        const from = mapResolved(args[0]);
        const to = mapResolved(args[1]);
        if (!from || !to) return undefined;
        return [from, to, ...args.slice(2)];
      }
      default:
        return args;
    }
  }

  protected advanceDirEpoch(): void {
    if (this.dirEpoch < DIR_EPOCH_MAX) this.dirEpoch++;
  }

  protected markLocalWatchesOverflow(): void {
    this.hostWatchToLocal.clear();
    for (const watch of this.localWatches.values()) {
      watch.interrupted = true;
    }
    this.wakeWatchWord();
  }

  protected beginFreshAttempt(): string {
    const attemptId = crypto.randomUUID();
    this.currentAttemptId = attemptId;
    this.leaseClosed = false;
    this.leaseMonoDeadline = 0;
    this.leaseWallDeadline = 0;
    this.ownershipLost = false;
    this.steppingDown = false;
    return attemptId;
  }

  /** Strict Acquire Order: 1. aliveLock(attemptId), 2. attach-claim(attemptId, mode). */
  protected async acquireAttemptLocks(
    attemptId: string,
    mode: string,
    signal: AbortSignal,
  ): Promise<void> {
    this.aliveLock = await acquireHeldLock(this.locks, aliveLockName(this.scope, attemptId), {
      mode: "exclusive",
      signal,
    });
    try {
      this.attachClaimLock = await acquireHeldLock(
        this.locks,
        attachClaimLockName(this.scope, attemptId, mode),
        { mode: "exclusive", signal },
      );
    } catch (error) {
      const alive = this.aliveLock;
      this.aliveLock = undefined;
      await alive?.release();
      throw error;
    }
  }

  /** Strict Release Order: 1. storageLock (already released), 2. attach-claim, 3. aliveLock, 4. electionLock. */
  protected async releaseAttemptAndElectionLocks(): Promise<void> {
    const claim = this.attachClaimLock;
    this.attachClaimLock = undefined;
    await claim?.release();

    const alive = this.aliveLock;
    this.aliveLock = undefined;
    await alive?.release();

    const election = this.electionLock;
    this.electionLock = undefined;
    await election?.release();
  }

  protected async releasePeerAliveLock(): Promise<void> {
    const lock = this.peerAliveLock;
    this.peerAliveLock = undefined;
    await lock?.release();
  }

  protected closePeerChannelOnly(): void {
    const ch = this.peerChannel;
    const sid = this.peerSessionId;
    const term = this.peerHostTerm;
    this.peerChannel = undefined;
    this.peerAttached = false;
    this.peerSessionId = undefined;
    for (const closed of this.peerPendingWatchCloses.values()) closed.resolve();
    this.peerPendingWatchCloses.clear();
    if (ch) {
      if (sid && term !== undefined) {
        try {
          ch.postMessage({
            kind: "detach",
            hostTerm: formatTerm(term),
            sessionId: sid,
          } satisfies PeerMessage);
        } catch {
          /* ignore */
        }
      }
      ch.onmessage = null;
      ch.onmessageerror = null;
      ch.close();
    }
  }

  protected async cleanupPeerAndControlChannels(closeControl: boolean): Promise<void> {
    this.closePeerChannelOnly();
    if (closeControl && !this.terminalFailure) {
      this.controlChannel.onmessage = null;
      this.controlChannel.onmessageerror = null;
      this.controlChannel.close();
    }
  }

  protected async cleanupStartupFailure(): Promise<boolean> {
    this.stopHostTimers();
    this.stopPeerTimers();
    if (this.terminalFailure) return false;
    const heldStill = await this.isStorageLockHeldBySelf();
    if (heldStill) return false;
    await this.cleanupPeerAndControlChannels(true);
    await this.releaseAttemptAndElectionLocks();
    await this.releasePeerAliveLock();
    return true;
  }

  protected captureRetainedSegments(backend: PersistentBackend): void {
    const segments = backend.sharedSegments();
    for (const seg of segments) {
      this.retainedSegments[seg.index - 1] = seg.buffer;
    }
  }

  protected isBusyError(error: unknown): boolean {
    return (
      !!error &&
      typeof error === "object" &&
      Reflect.get(error, "name") === "IndexedDBStorageBusyError"
    );
  }

  protected notifyState(status: "waiting" | "ready"): void {
    if (status === "waiting") this.options.onWaiting?.();
    this.options.onState?.(status);
  }

  protected failTabWithFatal(error: unknown, released: boolean): void {
    this.role = "failed";
    this.phase = "failed";
    this.stopHostTimers();
    this.stopPeerTimers();
    this.failAllPeerWork(error);
    this.markLocalWatchesOverflow();
    this.options.onFatalError?.(error, released);
  }
  protected abstract revalidateColdReadBytes(
    prep: Promise<Uint8Array>,
    startVer: string,
    assertValid: () => void,
  ): Promise<Uint8Array | undefined>;
  protected abstract retainGuardedLookup(
    persistent: PersistentBackend,
    lookup: GuardedLookup | undefined,
    result: unknown,
  ): void;
  protected abstract executePersistentOrDirtyRetry(
    persistent: PersistentBackend,
    op: string,
    args: any[],
    data: Uint8Array,
    responseCookieTag?: bigint,
  ): { result?: unknown; retryChange?: number };
  protected abstract revalidateCookieForPeerForward(
    operation: string,
    args: unknown[],
    responseCookieTag?: bigint,
  ): bigint | undefined;
}
