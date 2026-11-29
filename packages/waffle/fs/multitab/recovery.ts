import { FilesystemError } from "../protocol.js";
import type { StorageBackend } from "../storage.js";
import {
  aliveLockName,
  describeReason,
  formatTerm,
  isPeerMessage,
  parseAttachClaimAttemptId,
  parseTerm,
  peerChannelName,
  recoverLockName,
  type ControlMessage,
  type PeerCreditLimit,
} from "./protocol.js";
import {
  abortError,
  acquireHeldLock,
  delay,
  hasAttachClaim,
  isAbortLike,
  linkAbortSignals,
  watchLockRelease,
  type HeldLock,
  type QueuedPeerOp,
} from "./types.js";
import { MultiTabPeerClient } from "./peer-client.js";

export abstract class MultiTabRecovery extends MultiTabPeerClient {
  // ---------------------------------------------------------------------------
  // Peer Startup, Attach Retry Loop, & Broker Inspection (Rev 24 §5.2 & §5.4)
  // ---------------------------------------------------------------------------

  protected async runPeerOrObserverStartup(signal: AbortSignal): Promise<void> {
    this.role = "waiting";
    await this.discoverOrRecover(signal);
  }

  protected async tryNonStealHostOpen(signal: AbortSignal): Promise<"mounted" | "busy"> {
    const attemptId = this.beginFreshAttempt();
    await this.acquireAttemptLocks(attemptId, "open", signal);
    this.phase = "opening";
    this.broadcastControl({
      kind: "host-status",
      attemptId,
      clientId: this.selfLockClientId,
      phase: "opening",
    });
    if (this.options.implementation !== "indexeddb") {
      await this.openOpfsWithHostReadyCancel(attemptId, signal);
      return "mounted";
    }
    let storage: StorageBackend;
    try {
      storage = await this.openStorageFn("indexeddb", this.options.name, {
        whenBusy: "ifAvailable",
        epochOwner: "attach",
        signal,
        onStartupStage: this.options.onStartupStage,
        onOwnershipLost: () => this.onStorageOwnershipLost(attemptId),
      });
    } catch (error) {
      if (this.isBusyError(error)) {
        await this.releaseAttemptAndElectionLocks();
        return "busy";
      }
      throw error;
    }
    await this.activateMountedHost(
      attemptId,
      storage,
      signal,
      this.cohortWorkspaceId !== undefined,
    );
    return "mounted";
  }

  protected async inspectBrokerAfterBusy(signal: AbortSignal): Promise<void> {
    while (!signal.aborted && !this.disposing) {
      const snap = await this.locks.query();
      const storageHolder = snap.held?.find((l) => l.name === this.storageLockName)?.clientId;
      const maintExclusive = this.hasExclusiveMaintenanceLock(snap);

      if (storageHolder === undefined && !maintExclusive) {
        // Prior owner exited right between ifAvailable and locks.query() -> retry non-steal open!
        const outcome = await this.tryNonStealHostOpen(signal);
        if (outcome === "mounted") return;
        await delay(Math.min(25, this.timings.waitPollMs), signal);
        continue;
      }

      const holderClaim = hasAttachClaim(snap, this.scope, storageHolder);
      if (storageHolder !== undefined && holderClaim && !maintExclusive) {
        await this.discoverOrRecover(signal);
        return;
      }

      // Non-attach legacy/idle owner or exclusive maintenance -> cancellable waiting loop!
      if (await this.enterRecoveryWaitingState(signal)) return;
    }
    throw abortError();
  }

  protected hasExclusiveMaintenanceLock(snap: LockManagerSnapshot): boolean {
    if (this.options.implementation !== "indexeddb") return false;
    return (
      !!snap.held?.some((l) => l.name === this.maintLockName && l.mode === "exclusive") ||
      !!snap.pending?.some((l) => l.name === this.maintLockName && l.mode === "exclusive")
    );
  }

  protected async enterRecoveryWaitingState(signal: AbortSignal): Promise<boolean> {
    this.role = "waiting";
    this.phase = "waiting-storage";
    this.notifyState("waiting");
    const woke = await this.waitForHostReadyOrPoll(this.timings.waitPollMs, signal);
    if (!woke) return false;
    return this.tryAttachToHostReady(woke, signal);
  }

  protected waitForControlMatch<T>(
    ms: number,
    signal: AbortSignal,
    match: (msg: ControlMessage) => T | undefined,
    onStart?: () => void,
  ): Promise<T | undefined> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(abortError());
        return;
      }
      const cleanup = () => {
        clearTimeout(timer);
        this.controlListeners.delete(onMsg);
        signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(abortError());
      };
      const onMsg = (msg: ControlMessage) => {
        const matched = match(msg);
        if (matched !== undefined) {
          cleanup();
          resolve(matched);
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve(undefined);
      }, ms);
      this.controlListeners.add(onMsg);
      signal.addEventListener("abort", onAbort, { once: true });
      onStart?.();
    });
  }

  protected waitForHostReadyOrPoll(
    ms: number,
    signal: AbortSignal,
  ): Promise<Extract<ControlMessage, { kind: "host-ready" }> | undefined> {
    return this.waitForControlMatch(ms, signal, (msg) =>
      msg.kind === "host-ready" && msg.clientId !== this.selfLockClientId ? msg : undefined,
    );
  }

  protected async discoverOrRecover(signal: AbortSignal): Promise<void> {
    while (!signal.aborted && !this.disposing) {
      const received = await this.waitForControlMatch(
        this.timings.confirmGraceMs,
        signal,
        (msg) => {
          if (
            msg.kind === "host-ready" ||
            msg.kind === "host-failed" ||
            msg.kind === "host-status"
          ) {
            return msg.clientId !== this.selfLockClientId ? msg : undefined;
          }
          return undefined;
        },
        () => this.broadcastControl({ kind: "discover", fromPeerId: this.selfId }),
      );

      if (received?.kind === "host-ready") {
        const attached = await this.tryAttachToHostReady(received, signal);
        if (attached) return;
        await this.runRecoveryProbeAndDispatch(signal);
        if (this.role === "host" || (this.role === "peer" && this.peerAttached)) return;
        continue;
      }

      if (received?.kind === "host-failed") {
        this.handleObservedHostFailed(received);
        await delay(this.timings.waitPollMs, signal);
        continue;
      }

      if (received?.kind === "host-status") {
        if (received.phase === "waiting-storage") this.notifyState("waiting");
        const candidateAlive = await this.monitorCandidateStatus(received, signal);
        if (candidateAlive === "attached") return;
        await this.runRecoveryProbeAndDispatch(signal);
        if (this.role === "host" || (this.role === "peer" && this.peerAttached)) return;
        continue;
      }

      await this.runRecoveryProbeAndDispatch(signal);
      if (this.role === "host" || (this.role === "peer" && this.peerAttached)) return;
    }
    throw abortError();
  }

  protected async monitorCandidateStatus(
    status: Extract<ControlMessage, { kind: "host-status" }>,
    signal: AbortSignal,
  ): Promise<"attached" | "gone" | "silent"> {
    let lastHeardAt = Date.now();
    let readyMsg: Extract<ControlMessage, { kind: "host-ready" }> | undefined;
    let aliveReleased = false;
    const watchAbort = new AbortController();
    const linked = linkAbortSignals(signal, watchAbort.signal);

    watchLockRelease(this.locks, aliveLockName(this.scope, status.attemptId), linked.signal, () => {
      aliveReleased = true;
    });

    const onMsg = (msg: ControlMessage) => {
      if (msg.kind === "host-ready" && msg.clientId !== this.selfLockClientId) {
        readyMsg = msg;
      } else if (
        msg.kind === "host-status" &&
        msg.attemptId === status.attemptId &&
        msg.clientId === status.clientId
      ) {
        lastHeardAt = Date.now();
      } else if (msg.kind === "host-failed" && msg.clientId === status.clientId) {
        this.handleObservedHostFailed(msg);
      }
    };
    this.controlListeners.add(onMsg);

    try {
      while (!linked.signal.aborted) {
        if (readyMsg) {
          return (await this.tryAttachToHostReady(readyMsg, signal)) ? "attached" : "silent";
        }
        if (aliveReleased) return "gone";
        if (Date.now() - lastHeardAt >= this.timings.heartbeatTimeoutMs) return "silent";
        await delay(
          Math.min(this.timings.heartbeatIntervalMs, this.timings.confirmGraceMs),
          linked.signal,
        );
        if (readyMsg) continue;
        this.broadcastControl({ kind: "discover", fromPeerId: this.selfId });
      }
    } finally {
      watchAbort.abort();
      this.controlListeners.delete(onMsg);
      linked.cleanup();
    }
    return "silent";
  }

  protected async attachToHostReady(
    ready: Extract<ControlMessage, { kind: "host-ready" }>,
    signal: AbortSignal,
  ): Promise<void> {
    const ok = await this.tryAttachToHostReady(ready, signal);
    if (!ok) {
      await this.runRecoveryProbeAndDispatch(signal);
    }
  }

  /** Idempotent attach retry loop every attachRetryMs up to heartbeatTimeoutMs (Rev 24 §4.2 & §5.2). */
  protected async tryAttachToHostReady(
    ready: Extract<ControlMessage, { kind: "host-ready" }>,
    signal: AbortSignal,
  ): Promise<boolean> {
    const term = parseTerm(ready.hostTerm);
    if (term === undefined) return false;

    // Validate cohort epoch BEFORE attaching!
    const validation = this.validateCohortEpoch(ready.workspaceId, ready.lastExclusiveEpoch);
    if (validation === "workspace-replaced") {
      const err = new FilesystemError(11, "workspace was deleted and replaced");
      this.failTabWithFatal(err, true);
      throw err;
    }
    if (validation === "external-takeover") {
      this.triggerExternalOwnershipLost();
      throw new FilesystemError(11, "workspace taken over by exclusive owner");
    }

    const sessionId = crypto.randomUUID();
    this.closePeerChannelOnly();
    const channel = this.createChannel(peerChannelName(this.scope, term, this.selfId));
    this.peerChannel = channel;
    this.peerHostAttemptId = ready.attemptId;
    this.peerHostClientId = ready.clientId;
    this.peerHostTerm = term;
    this.peerSessionId = sessionId;
    this.peerAttached = false;
    this.peerGrantedFrames = 0;
    this.peerGrantedBytes = 0;
    this.peerAvailableFrames = 0;
    this.peerAvailableBytes = 0;
    this.peerLatestSeenWakeSeq = 0;
    this.peerPendingUnpins.clear();
    this.peerPendingWatchAcks.clear();
    this.peerPendingWatchCloses.clear();
    this.peerPendingUploadAborts.clear();

    const attachedGate = Promise.withResolvers<PeerCreditLimit | "failed" | "rejected">();
    let newerHostReady = false;

    const onControl = (msg: ControlMessage) => {
      if (msg.kind === "host-ready" && msg.clientId !== this.selfLockClientId) {
        const msgTerm = parseTerm(msg.hostTerm);
        if (msgTerm !== undefined && msgTerm > term) {
          newerHostReady = true;
          attachedGate.resolve("rejected");
        }
      } else if (msg.kind === "host-failed" && msg.attemptId === ready.attemptId) {
        this.handleObservedHostFailed(msg);
        attachedGate.resolve("failed");
      }
    };
    this.controlListeners.add(onControl);

    channel.onmessage = (event) => {
      if (!isPeerMessage(event.data)) return;
      const msg = event.data;
      if (msg.sessionId !== sessionId || msg.hostTerm !== ready.hostTerm) return;
      if (!this.peerAttached) {
        if (msg.kind === "attached") {
          attachedGate.resolve(msg.creditLimit);
          return;
        }
        if (msg.kind === "attach-rejected") {
          attachedGate.resolve("rejected");
          return;
        }
        // Ignore early credit-limit frames arriving before attached (§4.2)!
        return;
      }
      this.onPeerMessage(msg);
    };
    channel.onmessageerror = () => {
      if (!this.peerAttached) attachedGate.resolve("rejected");
      else this.triggerPeerSessionReset("messageerror");
    };

    const startedAt = Date.now();
    let retryTimer: ReturnType<typeof setInterval> | undefined;
    const onAbort = () => attachedGate.resolve("rejected");
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      const sendAttach = () => {
        this.broadcastControl({
          kind: "attach",
          peerId: this.selfId,
          sessionId,
          hostTerm: ready.hostTerm,
          targetAttemptId: ready.attemptId,
        });
      };
      sendAttach();
      retryTimer = setInterval(() => {
        if (Date.now() - startedAt >= this.timings.heartbeatTimeoutMs) {
          attachedGate.resolve("rejected");
          return;
        }
        sendAttach();
      }, this.timings.attachRetryMs);

      const outcome = await attachedGate.promise;
      if (signal.aborted || this.disposing) throw abortError();
      if (outcome === "failed" || outcome === "rejected" || newerHostReady) {
        if (this.peerSessionId === sessionId) this.closePeerChannelOnly();
        return false;
      }

      // Attached! Commit cohort state, grant initial credits, install liveness + heartbeat!
      const isNewTerm = this.hostTerm !== term;
      this.hostTerm = term;
      this.commitCohortEpoch(ready.workspaceId, ready.storageEpoch);
      this.peerObservedHostFailed = undefined;
      this.peerAttached = true;
      this.applyPeerCreditLimit(outcome);
      this.peerLastHostActivityAt = Date.now();
      this.role = "peer";
      this.phase = "ready";

      if (isNewTerm) {
        this.mountGeneration++;
        this.advanceDirEpoch();
        this.markLocalWatchesOverflow();
      }

      this.installPeerHostWatchers(ready.attemptId, term);
      this.notifyState("ready");

      // Rebind live handles by fileId on the new Host/session, then drain retry & failover queues!
      try {
        await this.rebindPeerHandles(term, sessionId);
      } catch (error) {
        if (signal.aborted || this.disposing || this.ownershipLost) throw error;
        if (this.peerSessionId !== sessionId) return false;
        this.stopPeerTimers();
        this.closePeerChannelOnly();
        this.peerAttached = false;
        this.role = "failover";
        return false;
      }
      if (this.peerSessionId !== sessionId || !this.peerAttached) return false;
      this.drainPeerRetryAndFailoverQueues();
      return true;
    } finally {
      if (retryTimer) clearInterval(retryTimer);
      this.controlListeners.delete(onControl);
      signal.removeEventListener("abort", onAbort);
    }
  }

  protected installPeerHostWatchers(attemptId: string, term: bigint): void {
    this.stopPeerTimers();
    this.peerHostAliveAbort = new AbortController();
    watchLockRelease(
      this.locks,
      aliveLockName(this.scope, attemptId),
      this.peerHostAliveAbort.signal,
      () => {
        if (this.role === "peer" && this.peerHostTerm === term && !this.disposing) {
          this.beginPeerFailover("host-alive-released");
        }
      },
    );
    this.peerHeartbeatTimer = setInterval(() => {
      if (this.role !== "peer" || !this.peerAttached || this.disposing) return;
      if (Date.now() - this.peerLastHostActivityAt >= this.timings.heartbeatTimeoutMs) {
        this.beginPeerFailover("heartbeat-timeout");
        return;
      }
      this.sendPeerHeartbeat();
    }, this.timings.heartbeatIntervalMs);
  }

  protected stopPeerTimers(): void {
    if (this.peerHeartbeatTimer) {
      clearInterval(this.peerHeartbeatTimer);
      this.peerHeartbeatTimer = undefined;
    }
    this.peerHostAliveAbort?.abort();
    this.peerHostAliveAbort = undefined;
  }

  // ---------------------------------------------------------------------------
  // Recovery Probe & Dispatch (Rev 24 §5.4)
  // ---------------------------------------------------------------------------

  protected async runRecoveryProbeAndDispatch(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.disposing) throw abortError();

    // Step 1: Authoritative Broker Inspection & Targeted Confirmation Probe (ZERO locks held!)
    const initialSnap = await this.locks.query();
    const initialStorageHolder = initialSnap.held?.find(
      (l) => l.name === this.storageLockName,
    )?.clientId;
    const initialTargetClaim = hasAttachClaim(initialSnap, this.scope, initialStorageHolder);
    const initialTargetAttemptId = initialTargetClaim?.name
      ? parseAttachClaimAttemptId(this.scope, initialTargetClaim.name)
      : undefined;

    const probe = this.createRecoveryProbeMonitor(initialStorageHolder, initialTargetAttemptId);
    this.controlListeners.add(probe.onControl);

    try {
      if (await this.runInitialRecoveryProbe(probe, signal)) return;

      // Step 2: Re-read broker snapshot (keeping targetResponded active!)
      const snap = await this.locks.query();
      if (probe.responded()) {
        if (probe.failed()) {
          this.handleObservedHostFailed(probe.failed()!);
          return;
        }
        await this.inspectBrokerAfterBusy(signal);
        return;
      }

      const storageHolder = snap.held?.find((l) => l.name === this.storageLockName)?.clientId;
      const targetClaim = hasAttachClaim(snap, this.scope, storageHolder);
      const targetAttemptId = targetClaim?.name
        ? parseAttachClaimAttemptId(this.scope, targetClaim.name)
        : undefined;
      const maintExclusive = this.hasExclusiveMaintenanceLock(snap);
      const externalPending = !!snap.pending?.some((l) => l.name === this.storageLockName);

      // Case 1: Storage is FREE! NEVER steal electionLock or storageLock!
      if (storageHolder === undefined && !maintExclusive) {
        const outcome = await this.tryNonStealHostOpen(signal);
        if (outcome === "busy") await this.inspectBrokerAfterBusy(signal);
        return;
      }

      // Case 2: maintExclusive OR !storageIsAttach (healthy legacy/idle writer) -> DO NOT STEAL!
      if (
        maintExclusive ||
        !storageHolder ||
        !targetClaim ||
        !targetAttemptId ||
        storageHolder === this.selfLockClientId
      ) {
        await this.enterRecoveryWaitingState(signal);
        return;
      }

      // Case 3: storageHolder changed (or appeared after being absent/non-attach) between
      // Step 1 probe and Step 2 -> re-probe the new holder first!
      if (
        !initialTargetClaim ||
        storageHolder !== initialStorageHolder ||
        targetClaim.name !== initialTargetClaim.name
      ) {
        return;
      }

      // Case 3a: OPFS -> cooperative-step-down, then cancellable wait if hard-frozen!
      if (this.options.implementation === "opfs-memory") {
        await this.runRecoveryOpfsStepDown(targetAttemptId, signal);
        return;
      }

      // Case 3b: IndexedDB verified steal!
      if (externalPending) {
        await this.enterRecoveryWaitingState(signal);
        return;
      }

      await this.runRecoveryIndexedDBSteal(
        storageHolder,
        targetClaim,
        targetAttemptId,
        probe,
        signal,
      );
    } finally {
      this.controlListeners.delete(probe.onControl);
    }
  }

  protected createRecoveryProbeMonitor(
    initialStorageHolder: string | undefined,
    initialTargetAttemptId: string | undefined,
  ): {
    readonly preStealAbort: AbortController;
    readonly onControl: (msg: ControlMessage) => void;
    responded: () => boolean;
    ready: () => Extract<ControlMessage, { kind: "host-ready" }> | undefined;
    failed: () => Extract<ControlMessage, { kind: "host-failed" }> | undefined;
  } {
    let targetResponded = false;
    let discoveredReady: Extract<ControlMessage, { kind: "host-ready" }> | undefined;
    let discoveredFailed: Extract<ControlMessage, { kind: "host-failed" }> | undefined;
    const preStealAbort = new AbortController();

    const markTargetAlive = () => {
      targetResponded = true;
      if (!preStealAbort.signal.aborted) preStealAbort.abort();
    };

    const onControl = (msg: ControlMessage) => {
      if (msg.kind === "host-ready" && msg.clientId !== this.selfLockClientId) {
        discoveredReady = msg;
        markTargetAlive();
      } else if (
        msg.kind === "host-status" &&
        msg.clientId !== this.selfLockClientId &&
        initialStorageHolder !== undefined &&
        msg.clientId === initialStorageHolder &&
        (initialTargetAttemptId === undefined || msg.attemptId === initialTargetAttemptId)
      ) {
        markTargetAlive();
      } else if (
        msg.kind === "host-failed" &&
        msg.clientId !== this.selfLockClientId &&
        (initialStorageHolder === undefined ||
          msg.clientId === initialStorageHolder ||
          (this.peerHostTerm !== undefined && msg.hostTerm === formatTerm(this.peerHostTerm)))
      ) {
        discoveredFailed = msg;
        markTargetAlive();
      }
    };

    return {
      preStealAbort,
      onControl,
      responded: () => targetResponded,
      ready: () => discoveredReady,
      failed: () => discoveredFailed,
    };
  }

  protected async runInitialRecoveryProbe(
    probe: ReturnType<MultiTabRecovery["createRecoveryProbeMonitor"]>,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (this.peerChannel && this.peerAttached && this.peerSessionId && this.peerHostTerm) {
      this.sendPeerHeartbeat();
    }
    this.broadcastControl({ kind: "discover", fromPeerId: this.selfId });

    const probeWait = linkAbortSignals(signal, probe.preStealAbort.signal);
    try {
      await delay(this.timings.confirmGraceMs, probeWait.signal);
    } catch {
      if (signal.aborted || this.disposing) throw abortError();
    } finally {
      probeWait.cleanup();
    }

    const failed = probe.failed();
    if (failed) {
      this.handleObservedHostFailed(failed);
      await delay(this.timings.waitPollMs, signal);
      return true;
    }

    const ready = probe.ready();
    if (ready) {
      if (
        this.role === "peer" &&
        this.peerAttached &&
        this.peerHostTerm !== undefined &&
        formatTerm(this.peerHostTerm) === ready.hostTerm
      ) {
        this.peerLastHostActivityAt = Date.now();
        return true;
      }
      await this.tryAttachToHostReady(ready, signal);
      return true;
    }

    if (probe.responded()) {
      await delay(this.timings.waitPollMs, signal);
      return true;
    }
    return false;
  }

  protected async runRecoveryOpfsStepDown(
    targetAttemptId: string,
    signal: AbortSignal,
  ): Promise<void> {
    this.broadcastControl({
      kind: "cooperative-step-down",
      targetAttemptId,
      targetTerm: formatTerm(this.peerHostTerm ?? this.hostTerm),
    });
    const releaseGate = Promise.withResolvers<boolean>();
    const watchAbort = new AbortController();
    const linked = linkAbortSignals(signal, watchAbort.signal);
    watchLockRelease(this.locks, aliveLockName(this.scope, targetAttemptId), linked.signal, () =>
      releaseGate.resolve(true),
    );
    const timer = setTimeout(() => releaseGate.resolve(false), this.timings.confirmGraceMs);
    let released = false;
    try {
      released = await releaseGate.promise;
    } finally {
      clearTimeout(timer);
      watchAbort.abort();
      linked.cleanup();
    }
    if (signal.aborted || this.disposing) throw abortError();
    if (released) {
      await this.inspectBrokerAfterBusy(signal);
      return;
    }
    await this.enterRecoveryWaitingState(signal);
  }

  protected async runRecoveryIndexedDBSteal(
    storageHolder: string,
    targetClaim: LockInfo,
    targetAttemptId: string,
    probe: ReturnType<MultiTabRecovery["createRecoveryProbeMonitor"]>,
    signal: AbortSignal,
  ): Promise<void> {
    const meta = await this.readRecoveryEpochMetadata(probe, signal);
    if (!meta) return;

    const observedEpoch = meta.epoch;
    const observedLastExclusive = meta.lastExclusiveEpoch;

    if (
      this.cohortWorkspaceId !== undefined &&
      this.cohortLastAcceptedEpoch !== undefined &&
      observedLastExclusive > this.cohortLastAcceptedEpoch
    ) {
      this.broadcastControl({
        kind: "external-takeover",
        attemptId: targetAttemptId,
        hostTerm: formatTerm(this.hostTerm),
        workspaceId: this.cohortWorkspaceId,
        lastExclusiveEpoch: observedLastExclusive,
        affectedEpoch: this.cohortLastAcceptedEpoch,
      });
      this.triggerExternalOwnershipLost();
      throw new FilesystemError(11, "workspace taken over by exclusive owner");
    }

    let recoverLock = await this.acquireRecoveryCoordinationLock(signal);
    if (!recoverLock) {
      await delay(this.timings.waitPollMs, signal);
      return;
    }

    const releaseRecoverLock = async () => {
      const lock = recoverLock;
      recoverLock = undefined;
      if (lock) await lock.release();
    };
    const recoverTimer = setTimeout(() => {
      void releaseRecoverLock();
      if (!signal.aborted && !this.disposing && !this.ownershipLost && this.role !== "host") {
        this.role = "waiting";
        this.phase = "waiting-storage";
        this.notifyState("waiting");
      }
    }, this.timings.recoverTimeoutMs);

    const attemptId = this.beginFreshAttempt();
    const stealMode = `steal:${encodeURIComponent(storageHolder)}:${observedEpoch}`;
    const preStealLinked = linkAbortSignals(signal, probe.preStealAbort.signal);

    try {
      await this.hooks.beforeRecoverySteal?.();
      if (probe.responded()) {
        await releaseRecoverLock();
        await this.inspectBrokerAfterBusy(signal);
        return;
      }

      await this.acquireAttemptLocks(attemptId, stealMode, preStealLinked.signal);
      this.phase = "opening";
      this.broadcastControl({
        kind: "host-status",
        attemptId,
        clientId: this.selfLockClientId,
        phase: "opening",
      });

      const storage = await this.openIndexedDBStealTarget(
        attemptId,
        observedEpoch,
        storageHolder,
        targetClaim,
        probe,
        preStealLinked.signal,
        signal,
        releaseRecoverLock,
      );
      if (!storage) return;

      clearTimeout(recoverTimer);
      await releaseRecoverLock();
      await this.activateMountedHost(attemptId, storage, signal, true);
    } finally {
      clearTimeout(recoverTimer);
      preStealLinked.cleanup();
      await releaseRecoverLock();
    }
  }

  protected async acquireRecoveryCoordinationLock(
    signal: AbortSignal,
  ): Promise<HeldLock | undefined> {
    const lockName = recoverLockName(this.scope);
    const immediate = await acquireHeldLock(this.locks, lockName, {
      mode: "exclusive",
      ifAvailable: true,
    });
    if (immediate) {
      this.recoverContentionStartedAt = undefined;
      this.recoverContentionHolder = undefined;
      return immediate;
    }

    const snap = await this.locks.query();
    const holder = snap.held?.find((l) => l.name === lockName)?.clientId;
    if (!holder || holder === this.selfLockClientId) {
      this.recoverContentionStartedAt = undefined;
      this.recoverContentionHolder = undefined;
      return undefined;
    }

    const now = performance.now();
    if (this.recoverContentionHolder !== holder || this.recoverContentionStartedAt === undefined) {
      this.recoverContentionHolder = holder;
      this.recoverContentionStartedAt = now;
      return undefined;
    }

    if (now - this.recoverContentionStartedAt < this.timings.recoverTimeoutMs) {
      return undefined;
    }

    // Frozen contender held recoverLock past recoverTimeoutMs -> steal recoverLock (Rev 24 §5.4)!
    if (signal.aborted || this.disposing) throw abortError();
    this.recoverContentionStartedAt = undefined;
    this.recoverContentionHolder = undefined;
    return acquireHeldLock(this.locks, lockName, {
      mode: "exclusive",
      steal: true,
    });
  }

  protected async readRecoveryEpochMetadata(
    probe: ReturnType<MultiTabRecovery["createRecoveryProbeMonitor"]>,
    signal: AbortSignal,
  ): Promise<{ epoch: number; lastExclusiveEpoch: number } | undefined> {
    await this.hooks.beforeRecoveryReadonlyCheck?.();
    if (probe.responded()) {
      await this.inspectBrokerAfterBusy(signal);
      return undefined;
    }
    const readonlyLinked = linkAbortSignals(signal, probe.preStealAbort.signal);
    try {
      const meta = await this.boundedReadEpochMetadata(
        this.timings.confirmGraceMs,
        readonlyLinked.signal,
      );
      if (probe.responded()) {
        await this.inspectBrokerAfterBusy(signal);
        return undefined;
      }
      if (!meta) {
        this.role = "waiting";
        this.phase = "waiting-storage";
        this.notifyState("waiting");
        await delay(this.timings.waitPollMs, signal);
        return undefined;
      }
      return meta;
    } catch (_error) {
      if (signal.aborted || this.disposing) throw abortError();
      if (probe.responded()) {
        await this.inspectBrokerAfterBusy(signal);
        return undefined;
      }
      this.role = "waiting";
      this.phase = "waiting-storage";
      this.notifyState("waiting");
      await delay(this.timings.waitPollMs, signal);
      return undefined;
    } finally {
      readonlyLinked.cleanup();
    }
  }

  protected async openIndexedDBStealTarget(
    attemptId: string,
    observedEpoch: number,
    storageHolder: string,
    targetClaim: LockInfo,
    probe: ReturnType<MultiTabRecovery["createRecoveryProbeMonitor"]>,
    preStealSignal: AbortSignal,
    signal: AbortSignal,
    releaseRecoverLock: () => Promise<void>,
  ): Promise<StorageBackend | undefined> {
    try {
      return await this.openStorageFn("indexeddb", this.options.name, {
        whenBusy: "takeover",
        expectedEpoch: observedEpoch,
        epochOwner: "attach",
        preStealSignal,
        signal,
        onStartupStage: this.options.onStartupStage,
        onOwnershipLost: () => this.onStorageOwnershipLost(attemptId),
        verifyStealTarget: (arbSnap) =>
          this.verifyIndexedDBStealTarget(arbSnap, storageHolder, targetClaim, probe, signal),
      });
    } catch (error) {
      await this.releaseAttemptAndElectionLocks();
      await releaseRecoverLock();
      if (signal.aborted || this.disposing) throw abortError();
      const errName = error && typeof error === "object" ? Reflect.get(error, "name") : "";
      if (
        probe.responded() ||
        errName === "StealTargetMismatchError" ||
        errName === "ExpectedEpochMismatchError" ||
        isAbortLike(error)
      ) {
        await this.inspectBrokerAfterBusy(signal);
        return undefined;
      }
      throw error;
    }
  }

  protected verifyIndexedDBStealTarget(
    arbSnap: LockManagerSnapshot,
    storageHolder: string,
    targetClaim: LockInfo,
    probe: ReturnType<MultiTabRecovery["createRecoveryProbeMonitor"]>,
    signal: AbortSignal,
  ): boolean {
    if (probe.responded() || signal.aborted || this.disposing) return false;
    const currentHolder = arbSnap.held?.find((l) => l.name === this.storageLockName)?.clientId;
    if (currentHolder !== storageHolder) return false;
    const exactClaim = arbSnap.held?.some(
      (l) => l.name === targetClaim.name && l.clientId === storageHolder,
    );
    if (!exactClaim) return false;
    if (this.hasExclusiveMaintenanceLock(arbSnap)) return false;
    if (arbSnap.pending?.some((l) => l.name === this.storageLockName)) return false;
    return true;
  }

  protected async boundedReadEpochMetadata(
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ epoch: number; lastExclusiveEpoch: number } | undefined> {
    const controller = new AbortController();
    const linked = linkAbortSignals(signal, controller.signal);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await this.readEpochMetadataFn(this.options.name, linked.signal);
    } finally {
      clearTimeout(timer);
      linked.cleanup();
    }
  }

  // ---------------------------------------------------------------------------
  // Cohort Validation (Rev 24 §4)
  // ---------------------------------------------------------------------------

  protected validateCohortEpoch(
    workspaceId: string,
    lastExclusiveEpoch: number,
  ): "ok" | "workspace-replaced" | "external-takeover" {
    if (this.cohortWorkspaceId === undefined) return "ok";
    if (workspaceId !== this.cohortWorkspaceId) return "workspace-replaced";
    if (
      this.cohortLastAcceptedEpoch !== undefined &&
      lastExclusiveEpoch > this.cohortLastAcceptedEpoch
    )
      return "external-takeover";
    return "ok";
  }

  protected commitCohortEpoch(workspaceId: string, storageEpoch: number): void {
    this.cohortWorkspaceId = workspaceId;
    this.cohortLastAcceptedEpoch = Math.max(this.cohortLastAcceptedEpoch ?? 0, storageEpoch);
    this.syncMachineId();
  }

  // ---------------------------------------------------------------------------
  // Control Channel Message Handling
  // ---------------------------------------------------------------------------

  protected broadcastControl(message: ControlMessage): void {
    if (this.hooks.onControlSend?.(message) === false) return;
    try {
      this.controlChannel.postMessage(message);
    } catch {
      /* channel closed */
    }
  }

  protected onControlMessage(msg: ControlMessage): void {
    for (const listener of Array.from(this.controlListeners)) {
      listener(msg);
    }

    if (this.terminalFailure && this.currentAttemptId) {
      if (msg.kind === "discover" || msg.kind === "attach") {
        this.broadcastControl({
          kind: "host-failed",
          attemptId: this.currentAttemptId,
          clientId: this.selfLockClientId,
          hostTerm: formatTerm(this.hostTerm),
          workspaceId: this.cohortWorkspaceId ?? "",
          message: describeReason(this.terminalFailure.reason),
        });
      }
      return;
    }

    switch (msg.kind) {
      case "discover":
        this.onControlDiscover();
        return;
      case "attach":
        this.onControlAttach(msg);
        return;
      case "host-ready":
        this.onControlHostReady(msg);
        return;
      case "host-draining":
        if (this.isCurrentPeerHostTerm(msg.hostTerm)) this.peerLastHostActivityAt = Date.now();
        return;
      case "host-stepping-down":
        if (this.isCurrentPeerHostTerm(msg.hostTerm) && !this.disposing) {
          this.beginPeerFailover("host-stepping-down");
        }
        return;
      case "host-failed":
        if (msg.clientId === this.selfLockClientId) return;
        if (
          this.role === "peer" &&
          ((this.peerHostAttemptId && msg.attemptId === this.peerHostAttemptId) ||
            this.isCurrentPeerHostTerm(msg.hostTerm))
        ) {
          this.handleObservedHostFailed(msg);
        }
        return;
      case "cooperative-step-down":
        this.onControlCooperativeStepDown(msg);
        return;
      case "external-takeover":
        this.onControlExternalTakeover(msg);
        return;
      case "workspace-replaced":
        if (
          !this.disposing &&
          this.cohortWorkspaceId &&
          this.cohortWorkspaceId === msg.expectedWorkspaceId
        ) {
          this.failTabWithFatal(
            new FilesystemError(11, "workspace was deleted and replaced"),
            true,
          );
        }
        return;
    }
  }

  protected isCurrentPeerHostTerm(hostTerm: string): boolean {
    return (
      this.role === "peer" &&
      this.peerHostTerm !== undefined &&
      hostTerm === formatTerm(this.peerHostTerm)
    );
  }

  protected onControlDiscover(): void {
    if (this.role === "host" && !this.ownershipLost) {
      if (this.steppingDown || this.disposing || this.phase === "retiring") {
        this.broadcastControl({
          kind: "host-status",
          attemptId: this.currentAttemptId!,
          clientId: this.selfLockClientId,
          phase: "retiring",
          hostTerm: formatTerm(this.hostTerm),
        });
      } else if (this.phase === "ready" && this.persistent) {
        this.broadcastControl({
          kind: "host-ready",
          attemptId: this.currentAttemptId!,
          clientId: this.selfLockClientId,
          hostTerm: formatTerm(this.hostTerm),
          workspaceId: this.persistent.workspaceId,
          storageEpoch: this.hostStorageEpoch,
          lastExclusiveEpoch: this.hostLastExclusiveEpoch,
        });
      }
      return;
    }
    if (
      (this.phase === "opening" || this.phase === "waiting-storage") &&
      this.currentAttemptId &&
      !this.disposing
    ) {
      this.broadcastControl({
        kind: "host-status",
        attemptId: this.currentAttemptId,
        clientId: this.selfLockClientId,
        phase: this.phase,
      });
    }
  }

  protected onControlAttach(msg: Extract<ControlMessage, { kind: "attach" }>): void {
    if (this.role !== "host" || this.ownershipLost || this.disposing) return;
    if (msg.peerId === this.selfId) return;
    if (this.steppingDown || this.phase === "retiring") {
      this.broadcastControl({
        kind: "host-status",
        attemptId: this.currentAttemptId!,
        clientId: this.selfLockClientId,
        phase: "retiring",
        hostTerm: formatTerm(this.hostTerm),
      });
      return;
    }
    if (this.phase !== "ready" || msg.hostTerm !== formatTerm(this.hostTerm)) return;
    if (msg.targetAttemptId && msg.targetAttemptId !== this.currentAttemptId) return;
    this.handleHostAttachRequest(msg.peerId, msg.sessionId);
  }

  protected onControlHostReady(msg: Extract<ControlMessage, { kind: "host-ready" }>): void {
    if (msg.clientId === this.selfLockClientId) return;
    const msgTerm = parseTerm(msg.hostTerm);
    if (msgTerm === undefined) return;
    if (
      this.role === "peer" &&
      this.peerAttached &&
      this.peerHostTerm === msgTerm &&
      this.peerHostAttemptId === msg.attemptId
    ) {
      this.peerLastHostActivityAt = Date.now();
      this.drainPeerRetryQueue();
      return;
    }
    if (
      this.role === "host" &&
      this.cohortWorkspaceId === msg.workspaceId &&
      msgTerm > this.hostTerm
    ) {
      void this.handleFenceLoss(msg);
      return;
    }
    if (
      this.role === "peer" &&
      this.peerHostTerm !== undefined &&
      msgTerm > this.peerHostTerm &&
      !this.disposing
    ) {
      this.beginPeerFailover("newer-host-ready", msg);
    }
  }

  protected onControlCooperativeStepDown(
    msg: Extract<ControlMessage, { kind: "cooperative-step-down" }>,
  ): void {
    if (
      this.role === "host" &&
      this.options.implementation === "opfs-memory" &&
      !this.ownershipLost &&
      !this.disposing &&
      !this.terminalFailure &&
      msg.targetAttemptId === this.currentAttemptId
    ) {
      void this.runHostStepDown("cooperative");
    }
  }

  protected onControlExternalTakeover(
    msg: Extract<ControlMessage, { kind: "external-takeover" }>,
  ): void {
    if (this.disposing || this.ownershipLost) return;
    if (this.cohortWorkspaceId !== msg.workspaceId) return;
    if (this.cohortLastAcceptedEpoch === undefined) return;
    const applies =
      (msg.lastExclusiveEpoch > 0 && this.cohortLastAcceptedEpoch < msg.lastExclusiveEpoch) ||
      (msg.lastExclusiveEpoch === 0 && this.cohortLastAcceptedEpoch <= msg.affectedEpoch);
    if (!applies) return;
    if (this.role === "host") {
      void this.trackBackgroundTask(
        this.retireHostAfterTakeover().then(() => this.triggerExternalOwnershipLost()),
      );
    } else {
      this.triggerExternalOwnershipLost();
    }
  }

  protected markWatchOverflowById(localWatchId: number | undefined): void {
    if (localWatchId === undefined) return;
    const watch = this.localWatches.get(localWatchId);
    if (watch) watch.overflowed = true;
  }

  protected resolveWatchOverflow(
    localWatchId: number | undefined,
    resolve: (value: any) => void,
  ): void {
    this.markWatchOverflowById(localWatchId);
    resolve({ batch: { kind: "overflow", events: [] }, release() {}, rollback() {} });
  }

  protected handleObservedHostFailed(
    msg: Extract<ControlMessage, { kind: "host-failed" }> | { message?: string },
  ): void {
    const reason = msg.message || "host storage terminally failed";
    this.peerObservedHostFailed = reason;
    for (const [reqId, rpc] of Array.from(this.peerInFlightRpcs)) {
      this.peerInFlightRpcs.delete(reqId);
      if (rpc.isWatchRead) {
        this.resolveWatchOverflow(rpc.localWatchId, rpc.resolve);
      } else {
        rpc.reject(new FilesystemError(29, reason));
      }
    }
    const drainQueue = (queue: QueuedPeerOp[]) => {
      for (const op of queue.splice(0)) {
        if (op.isWatchRead) {
          this.resolveWatchOverflow(op.localWatchId, op.resolve);
        } else {
          op.reject(new FilesystemError(29, reason));
        }
      }
    };
    drainQueue(this.peerRetryQueue);
    drainQueue(this.peerFailoverQueue);
    this.wakePeerCreditWaiters();
    this.notifyFailoverReadyWaiters();
    this.markLocalWatchesOverflow();
  }

  protected abstract openOpfsWithHostReadyCancel(
    attemptId: string,
    signal: AbortSignal,
  ): Promise<void>;
  protected abstract activateMountedHost(
    attemptId: string,
    storage: StorageBackend,
    signal: AbortSignal,
    isPromotion?: boolean,
  ): Promise<void>;
  protected abstract onStorageOwnershipLost(attemptId: string): void;
  protected abstract handleFenceLoss(
    observedHostReady?: Extract<ControlMessage, { kind: "host-ready" }>,
  ): Promise<void>;
  protected abstract retireHostAfterTakeover(): Promise<void>;
  protected abstract triggerExternalOwnershipLost(): void;
}
