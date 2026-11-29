import { PersistentBackend } from "./persistent.js";
import { DEFAULT_SHARED_MAX_BYTES, FilesystemError } from "./protocol.js";
import {
  CLIENT_MODE_NO_CLIENT_CACHE,
  CLIENT_MODE_NO_DIRECT_IO,
  CLIENT_MODE_NO_WATCH_DRAIN,
} from "./shared.js";
import type { StorageBackend } from "./storage.js";
import { WatchService } from "./watch/watch-service.js";
import {
  aliveLockName,
  aliveLockPrefix,
  describeReason,
  electionLockName,
  formatTerm,
  peerAliveLockName,
  wrapReleaseError,
  type ControlMessage,
} from "./multitab/protocol.js";
import {
  abortError,
  acquireHeldLock,
  delay,
  hasAttachClaim,
  isAbortLike,
  linkAbortSignals,
  watchLockRelease,
  type MultiTabBackendOptions,
} from "./multitab/types.js";
import { MultiTabRecovery } from "./multitab/recovery.js";

export type {
  MultiTabBackendOptions,
  MultiTabOpenStorageOptions,
  MultiTabTestHooks,
} from "./multitab/types.js";

export class MultiTabBackend extends MultiTabRecovery {
  private constructor(options: MultiTabBackendOptions) {
    super(options);
  }

  static async open(options: MultiTabBackendOptions): Promise<MultiTabBackend> {
    const backend = new MultiTabBackend(options);
    try {
      await backend.start(options.signal);
      return backend;
    } catch (error) {
      if (backend.terminalFailure) {
        // Retain attempt locks & surface explicit released:false!
        throw wrapReleaseError(backend.terminalFailure.reason, false);
      }
      const released = await backend.cleanupStartupFailure();
      if (!released) throw wrapReleaseError(error, false);
      if (error instanceof Error && "released" in error) throw error;
      throw wrapReleaseError(error, true);
    }
  }

  // ---------------------------------------------------------------------------
  // Startup & Ordinary Election (Rev 24 §5.2)
  // ---------------------------------------------------------------------------

  protected async start(startupSignal?: AbortSignal): Promise<void> {
    const linked = linkAbortSignals(startupSignal, this.disposeAbort.signal);
    try {
      // 1. Acquire peerAliveLock(selfId) and capture selfLockClientId from broker.
      this.peerAliveLock = await acquireHeldLock(
        this.locks,
        peerAliveLockName(this.scope, this.selfId),
        { mode: "exclusive", signal: linked.signal },
      );
      const snap = await this.locks.query();
      this.selfLockClientId =
        snap.held?.find((l) => l.name === peerAliveLockName(this.scope, this.selfId))?.clientId ??
        this.selfId;

      if (linked.signal.aborted) throw abortError();

      // 2. Try advisory electionLock (ifAvailable ONLY — NEVER steal: true!).
      this.electionLock = await acquireHeldLock(this.locks, electionLockName(this.scope), {
        mode: "exclusive",
        ifAvailable: true,
      });

      if (this.electionLock) {
        await this.runCandidateStartup(linked.signal);
      } else {
        await this.runPeerOrObserverStartup(linked.signal);
      }
    } finally {
      linked.cleanup();
    }
  }

  protected async runCandidateStartup(signal: AbortSignal): Promise<void> {
    const attemptId = this.beginFreshAttempt();
    await this.acquireAttemptLocks(attemptId, "open", signal);
    this.phase = "opening";
    this.broadcastControl({
      kind: "host-status",
      attemptId,
      clientId: this.selfLockClientId,
      phase: "opening",
    });

    if (this.options.implementation === "indexeddb") {
      await this.runIndexedDBNonQueuingOpen(attemptId, signal);
    } else {
      await this.openOpfsWithHostReadyCancel(attemptId, signal);
    }
  }

  protected async runIndexedDBNonQueuingOpen(
    attemptId: string,
    signal: AbortSignal,
  ): Promise<void> {
    let storage: StorageBackend | undefined;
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
        // Storage is held — immediately release attempt & advisory locks (NEVER queue on storageLock!)
        await this.releaseAttemptAndElectionLocks();
        await this.inspectBrokerAfterBusy(signal);
        return;
      }
      throw error;
    }

    await this.activateMountedHost(attemptId, storage, signal);
  }

  /** Shared OPFS open helper used by BOTH §5.2 startup and §5.4 Case 1 recovery. */
  protected async openOpfsWithHostReadyCancel(
    attemptId: string,
    signal: AbortSignal,
  ): Promise<void> {
    let discoveredHostReady: Extract<ControlMessage, { kind: "host-ready" }> | undefined;
    const opfsAbort = new AbortController();
    const linked = linkAbortSignals(signal, opfsAbort.signal);

    // 1. Arm host-ready listener BEFORE requesting storage!
    const onControl = (msg: ControlMessage) => {
      if (msg.kind === "host-ready" && msg.clientId !== this.selfLockClientId) {
        discoveredHostReady = msg;
        if (!opfsAbort.signal.aborted) opfsAbort.abort();
      }
    };
    this.controlListeners.add(onControl);

    let discoverTimer: ReturnType<typeof setInterval> | undefined;
    const startDiscoverPolling = () => {
      if (discoverTimer) return;
      this.broadcastControl({ kind: "discover", fromPeerId: this.selfId });
      discoverTimer = setInterval(() => {
        if (linked.signal.aborted) return;
        this.broadcastControl({ kind: "discover", fromPeerId: this.selfId });
      }, this.timings.waitPollMs);
    };

    let storage: StorageBackend | undefined;
    let openError: { failed: true; reason: unknown } | undefined;
    try {
      startDiscoverPolling();
      storage = await this.openStorageFn("opfs-memory", this.options.name, {
        whenBusy: "wait",
        signal: linked.signal,
        onStartupStage: this.options.onStartupStage,
        onWaiting: () => {
          this.phase = "waiting-storage";
          this.broadcastControl({
            kind: "host-status",
            attemptId,
            clientId: this.selfLockClientId,
            phase: "waiting-storage",
          });
          this.notifyState("waiting");
          this.broadcastControl({ kind: "discover", fromPeerId: this.selfId });
        },
      });
    } catch (error) {
      openError = { failed: true, reason: error };
    } finally {
      if (discoverTimer) clearInterval(discoverTimer);
      this.controlListeners.delete(onControl);
      linked.cleanup();
    }

    // If storage actually opened right as host-ready or abort raced: close it cleanly first!
    if (storage && (discoveredHostReady || signal.aborted)) {
      let closeErr: { failed: true; reason: unknown } | undefined;
      try {
        await storage.close();
      } catch (error) {
        closeErr = { failed: true, reason: error };
      }
      if (closeErr || storage.isTerminallyFailed?.() || (await this.isStorageLockHeldBySelf())) {
        // Pre-ready native handle close failure: RETAIN attempt locks & propagate released:false!
        const reason = closeErr ? closeErr.reason : storage.terminalFailureReason?.();
        this.terminalFailure = { reason };
        this.phase = "failed";
        this.role = "failed";
        throw wrapReleaseError(reason, false);
      }
      storage = undefined;
      await this.releaseAttemptAndElectionLocks();
      if (signal.aborted) throw wrapReleaseError(abortError(), true);
      if (discoveredHostReady) {
        await this.attachToHostReady(discoveredHostReady, signal);
        return;
      }
      await this.inspectBrokerAfterBusy(signal);
      return;
    }

    if (openError) {
      const reason = openError.reason;
      // Distinguish terminal native handle close failure vs clean abort!
      if (!isAbortLike(reason)) {
        const heldStill = await this.isStorageLockHeldBySelf();
        if (heldStill) {
          this.terminalFailure = { reason };
          this.phase = "failed";
          this.role = "failed";
          throw wrapReleaseError(reason, false);
        }
        if (!discoveredHostReady) throw reason;
      }

      // Clean abort: verify broker has cleared any transient grant/request for selfClientId!
      const cleared = await this.waitForStorageLockBrokerClear();
      if (!cleared) {
        const failReason = new Error("OPFS storage lock remained held after startup abort");
        this.terminalFailure = { reason: failReason };
        this.phase = "failed";
        this.role = "failed";
        throw wrapReleaseError(failReason, false);
      }

      await this.releaseAttemptAndElectionLocks();
      if (signal.aborted) throw wrapReleaseError(abortError(), true);
      if (discoveredHostReady) {
        await this.attachToHostReady(discoveredHostReady, signal);
        return;
      }
      await this.inspectBrokerAfterBusy(signal);
      return;
    }

    // Storage acquired cleanly!
    await this.activateMountedHost(
      attemptId,
      storage!,
      signal,
      this.cohortWorkspaceId !== undefined,
    );
  }

  protected async waitForStorageLockBrokerClear(): Promise<boolean> {
    for (let attempt = 0; attempt < 200; attempt++) {
      const snap = await this.locks.query();
      const stillHeld = snap.held?.some(
        (l) => l.name === this.storageLockName && l.clientId === this.selfLockClientId,
      );
      const stillPending = snap.pending?.some(
        (l) => l.name === this.storageLockName && l.clientId === this.selfLockClientId,
      );
      await this.hooks.afterOpfsAbortBrokerCheck?.(attempt);
      if (!stillHeld && !stillPending) return true;
      // Do NOT abort this wait on dispose() — we must confirm broker release before reporting released:true!
      await delay(10);
    }
    return false;
  }

  protected async isStorageLockHeldBySelf(): Promise<boolean> {
    try {
      const snap = await this.locks.query();
      return !!snap.held?.some(
        (l) => l.name === this.storageLockName && l.clientId === this.selfLockClientId,
      );
    } catch {
      return true;
    }
  }

  // ---------------------------------------------------------------------------
  // Unified Host Activation Sequence (Rev 24 §4, §5.1, §5.2, §5.4)
  // ---------------------------------------------------------------------------

  protected activateMountedHost(
    attemptId: string,
    storage: StorageBackend,
    signal: AbortSignal,
    isPromotion = false,
  ): Promise<void> {
    return this.trackBackgroundTask(
      this.executeActivateMountedHost(attemptId, storage, signal, isPromotion),
    );
  }

  protected async executeActivateMountedHost(
    attemptId: string,
    storage: StorageBackend,
    signal: AbortSignal,
    isPromotion = false,
  ): Promise<void> {
    let backend: PersistentBackend | undefined;
    try {
      backend = await PersistentBackend.open(storage, {
        startupRoot: this.options.startupRoot,
        sharedRoot: this.sharedBuffer
          ? {
              shared: this.sharedBuffer,
              maxBytes: this.sharedMaxBytes ?? DEFAULT_SHARED_MAX_BYTES,
              segments: this.retainedSegments,
            }
          : undefined,
        machineId: this.options.machineId,
        signal,
      });

      // Install synchronous terminal storage failure hook BEFORE any flush/work!
      backend.setTerminalFailureListener((reason) => {
        if (this.persistent === backend) {
          this.enterTerminalStorageFailure(reason);
        }
      });

      if (this.sharedBuffer) {
        backend.shared.setClientMode(
          CLIENT_MODE_NO_DIRECT_IO | CLIENT_MODE_NO_CLIENT_CACHE | CLIENT_MODE_NO_WATCH_DRAIN,
        );
      }

      // Brand-new workspace: flush initial root BEFORE first host-ready so workspaceId + root FileIdentity are durable.
      if (!backend.hasLoadedIndex) {
        await backend.flush();
      }

      if (signal.aborted || this.disposing) throw abortError();
      if (this.ownershipLost) throw new FilesystemError(11, "ownership lost before activation");
      if (backend.isTerminallyFailed()) {
        this.enterTerminalStorageFailure(backend.terminalFailureReason());
        throw wrapReleaseError(backend.terminalFailureReason(), false);
      }

      const storageEpoch =
        "currentEpoch" in storage && typeof storage.currentEpoch === "number"
          ? storage.currentEpoch
          : 0;
      const lastExclusiveEpoch =
        "lastExclusiveEpoch" in storage && typeof storage.lastExclusiveEpoch === "number"
          ? storage.lastExclusiveEpoch
          : 0;

      // Pure cohort validation BEFORE mutating cohort state!
      const validation = this.validateCohortEpoch(backend.workspaceId, lastExclusiveEpoch);
      if (validation === "workspace-replaced") {
        this.broadcastControl({
          kind: "workspace-replaced",
          workspaceId: backend.workspaceId,
          expectedWorkspaceId: this.cohortWorkspaceId!,
        });
        await backend.retireFenced({ throwOnStorageCloseError: true });
        await this.releaseAttemptAndElectionLocks();
        const err = new FilesystemError(11, "workspace was deleted and replaced");
        this.failTabWithFatal(err, true);
        throw err;
      }
      if (validation === "external-takeover") {
        this.broadcastControl({
          kind: "external-takeover",
          attemptId,
          hostTerm: formatTerm(backend.initialReservationEra),
          workspaceId: this.cohortWorkspaceId!,
          lastExclusiveEpoch,
          affectedEpoch: this.cohortLastAcceptedEpoch ?? 0,
        });
        await backend.retireFenced({ throwOnStorageCloseError: true });
        await this.releaseAttemptAndElectionLocks();
        this.triggerExternalOwnershipLost();
        throw new FilesystemError(11, "workspace taken over by exclusive owner");
      }

      // Mount fixed hostTerm & bind PersistentBackend
      this.setPersistent(backend);
      this.watchService = new WatchService(backend);
      this.hostTerm = backend.initialReservationEra;
      this.hostStorageEpoch = storageEpoch;
      this.hostLastExclusiveEpoch = lastExclusiveEpoch;
      this.mountGeneration++;
      this.advanceDirEpoch();

      // Rebind own handles on promotion BEFORE activating
      if (isPromotion) {
        this.rebindLocalHandlesOnHost(this.hostTerm);
      }

      // Broker-Level Cutover Barrier (exclusive-only alive:* check!)
      await this.runCutoverBarrier(attemptId, signal);

      // Initial broker-anchored lease renewal (retry while same attempt owns healthy storage!)
      await this.ensureInitialHostLease(attemptId, backend, signal);

      // ONE synchronous final readiness step (ZERO awaits in between!):
      if (
        !this.isLeaseValid() ||
        this.ownershipLost ||
        this.disposing ||
        signal.aborted ||
        backend.isTerminallyFailed()
      ) {
        throw abortError();
      }
      this.commitCohortEpoch(backend.workspaceId, storageEpoch);
      this.peerObservedHostFailed = undefined;
      this.role = "host";
      this.phase = "ready";
      this.steppingDown = false;
      if (isPromotion) this.markLocalWatchesOverflow();
      this.startHostTimers();
      this.broadcastControl({
        kind: "host-ready",
        attemptId,
        clientId: this.selfLockClientId,
        hostTerm: formatTerm(this.hostTerm),
        workspaceId: backend.workspaceId,
        storageEpoch,
        lastExclusiveEpoch,
      });
      this.notifyState("ready");

      // Drain any ops that were queued during failover onto ourselves now that we're Host!
      if (isPromotion) this.drainQueuedPeerOpsOnNewHost();
    } catch (error) {
      await this.rollbackFailedHostMount(backend, storage);
      throw error;
    }
  }

  protected async ensureInitialHostLease(
    attemptId: string,
    backend: PersistentBackend,
    signal: AbortSignal,
  ): Promise<void> {
    while (!this.isLeaseValid()) {
      if (signal.aborted || this.disposing || this.ownershipLost || this.leaseClosed)
        throw abortError();
      if (backend.isTerminallyFailed()) {
        this.enterTerminalStorageFailure(backend.terminalFailureReason());
        throw wrapReleaseError(backend.terminalFailureReason(), false);
      }
      const ok = await this.renewLeaseNow(attemptId);
      if (ok && this.isLeaseValid()) break;
      if (this.ownershipLost || this.terminalFailure || this.disposing || signal.aborted)
        throw abortError();
    }
  }

  protected async rollbackFailedHostMount(
    backend: PersistentBackend | undefined,
    storage: StorageBackend,
  ): Promise<void> {
    if (this.terminalFailure) {
      backend?.dispose();
      throw wrapReleaseError(this.terminalFailure.reason, false);
    }
    if (backend) {
      this.setPersistent(undefined);
      this.watchService = undefined;
      await this.retireFailedMountBackend(backend);
    } else {
      await this.closeFailedMountStorage(storage);
    }
    await this.releaseAttemptAndElectionLocks();
  }

  protected async retireFailedMountBackend(backend: PersistentBackend): Promise<void> {
    try {
      await backend.retireFenced({ throwOnStorageCloseError: true });
    } catch (closeErr) {
      if (backend.isTerminallyFailed() || (await this.isStorageLockHeldBySelf())) {
        this.terminalFailure = { reason: closeErr };
        this.phase = "failed";
        this.role = "failed";
        throw wrapReleaseError(closeErr, false);
      }
    }
    if (this.sharedBuffer) {
      this.captureRetainedSegments(backend);
      backend.shared.resetForRemount(this.retainedSegments);
    }
  }

  protected async closeFailedMountStorage(storage: StorageBackend): Promise<void> {
    try {
      await storage.close();
    } catch (closeErr) {
      if (storage.isTerminallyFailed?.() || (await this.isStorageLockHeldBySelf())) {
        this.terminalFailure = { reason: closeErr };
        this.phase = "failed";
        this.role = "failed";
        throw wrapReleaseError(closeErr, false);
      }
    }
  }

  /** Exclusive-only broker cutover barrier (Rev 24 §5.1.2). */
  protected async runCutoverBarrier(attemptId: string, signal: AbortSignal): Promise<void> {
    await this.hooks.beforeCutoverBarrier?.(attemptId);
    const snap = await this.locks.query();
    const prefix = aliveLockPrefix(this.scope);
    const selfAlive = aliveLockName(this.scope, attemptId);
    const otherExclusiveAlive = (snap.held ?? []).filter(
      (l): l is LockInfo & { name: string } =>
        l.mode === "exclusive" &&
        typeof l.name === "string" &&
        l.name.startsWith(prefix) &&
        l.name !== selfAlive,
    );
    if (!otherExclusiveAlive.length) return; // 0 ms wait when no other exclusive alive:* exists!

    const waitMs = this.timings.leaseDurationMs + this.timings.leaseClockSafetyMs;
    const barrierAbort = new AbortController();
    const linked = linkAbortSignals(signal, this.disposeAbort.signal, barrierAbort.signal);
    try {
      const remaining = new Set(otherExclusiveAlive.map((l) => l.name));
      const allReleased = Promise.withResolvers<void>();
      for (const lockName of remaining) {
        watchLockRelease(this.locks, lockName, linked.signal, () => {
          remaining.delete(lockName);
          if (!remaining.size) allReleased.resolve();
        });
      }
      await Promise.race([allReleased.promise, delay(waitMs, linked.signal)]);
    } finally {
      barrierAbort.abort();
      linked.cleanup();
    }
  }

  // ---------------------------------------------------------------------------
  // Broker-Anchored Host Lease Renewal (Rev 24 §5.1.1)
  // ---------------------------------------------------------------------------

  protected async confirmBrokerAndStorage(attemptId: string): Promise<boolean> {
    if (this.ownershipLost || this.leaseClosed || this.currentAttemptId !== attemptId) return false;
    if (!this.persistent || this.persistent.isTerminallyFailed()) return false;
    const snap = await this.locks.query();
    const hasStorage = !!snap.held?.some(
      (l) => l.name === this.storageLockName && l.clientId === this.selfLockClientId,
    );
    const claimName = this.attachClaimLock?.name;
    const hasClaim =
      !!claimName &&
      !!snap.held?.some((l) => l.name === claimName && l.clientId === this.selfLockClientId);
    if (!hasStorage || !hasClaim) return false;
    // After the lock query: verifyStorageEpoch may answer from an open commit's epoch read.
    return this.persistent.verifyStorageEpoch();
  }

  async renewLeaseNow(expectedAttemptId = this.currentAttemptId): Promise<boolean> {
    if (!expectedAttemptId) return false;
    if (this.leaseRenewInFlight) return this.leaseRenewInFlight;
    const attemptId = expectedAttemptId;
    const run = this.executeLeaseRenewal(attemptId);
    this.leaseRenewInFlight = run;
    return run.finally(() => {
      if (this.leaseRenewInFlight === run) this.leaseRenewInFlight = undefined;
    });
  }

  protected async executeLeaseRenewal(attemptId: string): Promise<boolean> {
    try {
      await this.hooks.beforeLeaseCheck?.(attemptId);
      const startMono = performance.now();
      const startWall = Date.now();
      const ok = await this.confirmBrokerAndStorage(attemptId);
      await this.hooks.afterLeaseCheck?.(attemptId);

      if (this.leaseClosed || this.currentAttemptId !== attemptId) {
        // Terminal Step 6 clear (or remount) already ran; NEVER restore deadlines!
        return false;
      }
      if (this.persistent?.isTerminallyFailed()) {
        this.enterTerminalStorageFailure(this.persistent.terminalFailureReason());
        return false;
      }
      if (!ok || this.ownershipLost) {
        await this.handleFenceLoss();
        return false;
      }
      const nextMono = startMono + this.timings.leaseDurationMs;
      const nextWall = startWall + this.timings.leaseDurationMs;
      if (nextMono > this.leaseMonoDeadline) {
        this.leaseMonoDeadline = nextMono;
        this.leaseWallDeadline = nextWall;
      }
      return this.isLeaseValid();
    } catch (_error) {
      if (this.persistent?.isTerminallyFailed()) {
        this.enterTerminalStorageFailure(this.persistent.terminalFailureReason());
      } else if (!this.leaseClosed && this.currentAttemptId === attemptId && this.ownershipLost) {
        await this.handleFenceLoss();
      }
      return false;
    }
  }

  protected startHostTimers(): void {
    this.stopHostTimers();
    this.leaseTimer = setInterval(() => {
      if (this.role !== "host" || this.leaseClosed || this.terminalFailure) return;
      void this.renewLeaseNow();
    }, this.timings.leaseRenewMs);
    this.hostIdleTimer = setInterval(
      () => {
        if (this.role !== "host" || this.terminalFailure) return;
        const now = Date.now();
        for (const [peerId, session] of Array.from(this.hostPeers)) {
          if (now - session.lastActivityAt >= this.timings.attachIdleTimeoutMs) {
            this.detachHostPeer(peerId);
          }
        }
      },
      Math.max(50, Math.floor(this.timings.heartbeatTimeoutMs / 2)),
    );
  }

  protected stopHostTimers(): void {
    if (this.leaseTimer) {
      clearInterval(this.leaseTimer);
      this.leaseTimer = undefined;
    }
    if (this.hostIdleTimer) {
      clearInterval(this.hostIdleTimer);
      this.hostIdleTimer = undefined;
    }
  }

  // ---------------------------------------------------------------------------
  // Terminal Storage Failure Gate (Rev 24 §5.1 & §5.3)
  // ---------------------------------------------------------------------------

  protected enterTerminalStorageFailure(reason: unknown): void {
    if (this.terminalFailure) return;
    this.terminalFailure = { reason };
    this.steppingDown = true;
    this.phase = "failed";
    this.role = "failed";
    this.leaseClosed = true;
    this.leaseMonoDeadline = 0;
    this.leaseWallDeadline = 0;
    this.stopHostTimers();
    this.persistent?.dispose();

    const msg = describeReason(reason);
    // Broadcast host-failed to all tabs (AND keep answering discover/attach with host-failed!)
    this.broadcastControl({
      kind: "host-failed",
      attemptId: this.currentAttemptId ?? "",
      clientId: this.selfLockClientId,
      hostTerm: formatTerm(this.hostTerm),
      workspaceId: this.cohortWorkspaceId ?? this.persistent?.workspaceId ?? "",
      message: msg,
    });

    // Reject any active remote peer RPCs with EIO (never acknowledging new writes!).
    for (const session of this.hostPeers.values()) {
      for (const reqId of Array.from(session.activeReqs)) {
        this.sendPeerFrame(session.peerId, session.channel, {
          kind: "res",
          hostTerm: formatTerm(session.hostTerm),
          sessionId: session.sessionId,
          reqId,
          ok: false,
          errno: 29,
          message: msg,
        });
      }
    }

    // Wake Host-local watchers (page + guest) via watch word
    this.markLocalWatchesOverflow();

    // If NOT disposing, notify page immediately with explicit released:false.
    // If disposing, latch terminalFailure so installFilesystemWorker's { dispose: true }
    // handler posts the ONE { type: "filesystem-disposed", error, released: false }!
    if (!this.disposing) {
      this.options.onFatalError?.(wrapReleaseError(reason, false), false);
    }
  }

  // ---------------------------------------------------------------------------
  // Graceful Host Close & Cooperative OPFS Step-Down (Rev 24 §5.3)
  // ---------------------------------------------------------------------------

  protected stepDownInFlight?: Promise<void>;

  protected runHostStepDown(trigger: "dispose" | "cooperative"): Promise<void> {
    if (trigger === "dispose" && this.stepDownInFlight) {
      // Single teardown coordinator: join in-flight cooperative step-down which yields to dispose!
      return this.stepDownInFlight.then(async () => {
        if (!this.closedConfirmed && !this.terminalFailure) {
          await this.runHostStepDown("dispose");
        } else if (this.terminalFailure) {
          throw wrapReleaseError(this.terminalFailure.reason, false);
        }
      });
    }
    if (this.stepDownInFlight) return this.stepDownInFlight;
    const run = this.trackBackgroundTask(
      this.executeHostStepDown(trigger).finally(() => {
        if (this.stepDownInFlight === run) this.stepDownInFlight = undefined;
      }),
    );
    this.stepDownInFlight = run;
    return run;
  }

  protected async executeHostStepDown(trigger: "dispose" | "cooperative"): Promise<void> {
    const attemptId = this.currentAttemptId;
    const term = this.hostTerm;
    const persistent = this.persistent;
    if (!persistent || !attemptId) return;

    this.steppingDown = true;
    this.phase = "retiring";
    await this.waitForHostAdmittedZero();
    await this.hostQueue;

    if (this.failIfHostTerminal(persistent, trigger)) return;

    const closeFailure = await this.flushHostStepDown(trigger, attemptId, persistent);
    if (this.failIfHostTerminal(persistent, trigger, closeFailure?.reason)) return;

    if (
      trigger === "cooperative" &&
      closeFailure?.failed &&
      !this.ownershipLost &&
      !this.disposing
    ) {
      const handled = await this.tryRestoreAfterCooperativeFlushFailure(attemptId, persistent);
      if (handled) return;
    }

    await this.broadcastDrainAndStepDown(attemptId, term, closeFailure);
    await this.closeHostStorageAndFinalize(trigger, persistent, closeFailure);
  }

  protected failIfHostTerminal(
    persistent: PersistentBackend,
    trigger: "dispose" | "cooperative",
    fallbackReason?: unknown,
  ): boolean {
    const terminal = this.currentTerminalFailure();
    if (!terminal && !persistent.isTerminallyFailed()) return false;
    const reason = terminal?.reason ?? persistent.terminalFailureReason() ?? fallbackReason;
    this.enterTerminalStorageFailure(reason);
    if (trigger === "dispose" || this.disposing) throw wrapReleaseError(reason, false);
    return true;
  }

  protected async flushHostStepDown(
    trigger: "dispose" | "cooperative",
    attemptId: string,
    persistent: PersistentBackend,
  ): Promise<{ readonly failed: true; readonly reason: unknown } | undefined> {
    if (this.ownershipLost) return undefined;
    if (trigger === "cooperative") await this.hooks.beforeCooperativeFlush?.(attemptId);
    try {
      await persistent.flush();
      return undefined;
    } catch (reason) {
      return { failed: true, reason };
    }
  }

  protected async tryRestoreAfterCooperativeFlushFailure(
    attemptId: string,
    persistent: PersistentBackend,
  ): Promise<boolean> {
    let renewAttempt = 0;
    while (
      !this.disposing &&
      !this.ownershipLost &&
      !this.leaseClosed &&
      this.currentAttemptId === attemptId &&
      !persistent.isTerminallyFailed() &&
      !this.isLeaseValid()
    ) {
      renewAttempt++;
      await this.hooks.beforeCooperativeRestoreRenewal?.(attemptId, renewAttempt);
      const ok = await this.renewLeaseNow(attemptId);
      if (ok && this.isLeaseValid()) break;
      if (this.disposing || this.ownershipLost || this.leaseClosed || this.currentTerminalFailure())
        break;
    }
    const terminal = this.currentTerminalFailure();
    if (terminal || persistent.isTerminallyFailed()) {
      this.enterTerminalStorageFailure(terminal?.reason ?? persistent.terminalFailureReason());
      return true;
    }
    if (this.ownershipLost) return true;
    if (
      this.disposing ||
      this.leaseClosed ||
      this.currentAttemptId !== attemptId ||
      !this.isLeaseValid()
    )
      return false;

    this.steppingDown = false;
    this.phase = "ready";
    this.broadcastControl({
      kind: "host-ready",
      attemptId,
      clientId: this.selfLockClientId,
      hostTerm: formatTerm(this.hostTerm),
      workspaceId: persistent.workspaceId,
      storageEpoch: this.hostStorageEpoch,
      lastExclusiveEpoch: this.hostLastExclusiveEpoch,
    });
    return true;
  }

  protected async broadcastDrainAndStepDown(
    attemptId: string,
    term: bigint,
    closeFailure: { readonly failed: true; readonly reason: unknown } | undefined,
  ): Promise<void> {
    if (this.currentTerminalFailure()) return;
    const anyPeerWatches = Array.from(this.hostPeers.values()).some((p) => p.watchIds.size > 0);
    this.broadcastControl({ kind: "host-draining", attemptId, hostTerm: formatTerm(term) });
    if (!closeFailure?.failed && !this.ownershipLost && this.isLeaseValid() && anyPeerWatches) {
      await delay(this.timings.drainGraceMs);
    }
    if (!this.currentTerminalFailure()) {
      this.broadcastControl({ kind: "host-stepping-down", attemptId, hostTerm: formatTerm(term) });
    }
  }

  protected async closeHostStorageAndFinalize(
    trigger: "dispose" | "cooperative",
    persistent: PersistentBackend,
    initialFailure: { readonly failed: true; readonly reason: unknown } | undefined,
  ): Promise<void> {
    this.leaseClosed = true;
    this.leaseMonoDeadline = 0;
    this.leaseWallDeadline = 0;
    this.stopHostTimers();
    this.closeAllHostPeerSessions();

    let closeFailure = initialFailure;
    let storageCloseFailure: { readonly failed: true; readonly reason: unknown } | undefined;
    if (!this.ownershipLost && !closeFailure?.failed) {
      try {
        await persistent.close();
      } catch (reason) {
        closeFailure = { failed: true, reason };
      }
    }
    if (this.ownershipLost || closeFailure?.failed) {
      try {
        await persistent.retireFenced({ throwOnStorageCloseError: true });
      } catch (reason) {
        storageCloseFailure = { failed: true, reason };
      }
    }

    const storageReleased =
      !storageCloseFailure &&
      !persistent.isTerminallyFailed() &&
      !(await this.isStorageLockHeldBySelf());

    if (!storageReleased) {
      const reason =
        storageCloseFailure?.reason ??
        persistent.terminalFailureReason() ??
        closeFailure?.reason ??
        new Error("Storage lock remained held after close");
      this.enterTerminalStorageFailure(reason);
      if (trigger === "dispose" || this.disposing) throw wrapReleaseError(reason, false);
      return;
    }

    this.captureRetainedSegments(persistent);
    this.setPersistent(undefined);
    this.watchService = undefined;
    if (this.sharedBuffer) persistent.shared.resetForRemount(this.retainedSegments);
    await this.releaseAttemptAndElectionLocks();

    if (trigger === "dispose" || this.disposing) {
      await this.cleanupPeerAndControlChannels(true);
      await this.releasePeerAliveLock();
      this.role = "closed";
      this.phase = "closed";
      this.closedConfirmed = true;
      if (closeFailure?.failed) {
        const err = wrapReleaseError(closeFailure.reason, true);
        this.disposedReleaseError ??= err;
        throw err;
      }
      return;
    }

    this.advanceDirEpoch();
    this.markLocalWatchesOverflow();
    this.detachHandlesForRemount();
    this.role = "failover";
    this.phase = "opening";
    this.startTrackedFailoverLoop();
  }

  // ---------------------------------------------------------------------------
  // Thawed Former Host Demotion vs External Legacy Takeover (Rev 24 §5.5)
  // ---------------------------------------------------------------------------

  protected onStorageOwnershipLost(attemptId: string): void {
    if (this.currentAttemptId !== attemptId || this.role !== "host") return;
    void this.handleFenceLoss();
  }

  protected handleFenceLoss(
    observedHostReady?: Extract<ControlMessage, { kind: "host-ready" }>,
  ): Promise<void> {
    if (this.fenceLossInFlight) return this.fenceLossInFlight;
    // 1. IMMEDIATE, SYNCHRONOUS fence!
    this.ownershipLost = true;
    this.leaseClosed = true;
    this.leaseMonoDeadline = 0;
    this.leaseWallDeadline = 0;
    this.steppingDown = true;
    this.stopHostTimers();

    const run = this.trackBackgroundTask(
      this.executeFenceLoss(observedHostReady).finally(() => {
        if (this.fenceLossInFlight === run) this.fenceLossInFlight = undefined;
      }),
    );
    this.fenceLossInFlight = run;
    return run;
  }

  protected async executeFenceLoss(
    observedHostReady?: Extract<ControlMessage, { kind: "host-ready" }>,
  ): Promise<void> {
    const attemptId = this.currentAttemptId ?? "";
    const ownTerm = this.hostTerm;
    const ownEpoch = this.hostStorageEpoch;
    const workspaceId = this.cohortWorkspaceId ?? this.persistent?.workspaceId ?? "";

    // 2. If disposing is latched: fail pending work with ECANCELED, retireFenced, release locks!
    if (this.disposing) {
      this.closeAllHostPeerSessions();
      if (this.persistent) {
        const persistent = this.persistent;
        this.setPersistent(undefined);
        this.watchService = undefined;
        await persistent.retireFenced().catch(() => {});
        this.captureRetainedSegments(persistent);
        if (this.sharedBuffer) persistent.shared.resetForRemount(this.retainedSegments);
      }
      await this.releaseAttemptAndElectionLocks();
      return;
    }

    // 3. Strict Priority + Watermark Handoff Resolution (BEFORE declaring external takeover!)
    const snap = await this.locks.query();
    const storageHolder = snap.held?.find((l) => l.name === this.storageLockName)?.clientId;
    const holderAttachClaim = hasAttachClaim(snap, this.scope, storageHolder);

    // Check 1: Positively observed live non-attach storageHolder!
    if (
      storageHolder !== undefined &&
      storageHolder !== this.selfLockClientId &&
      !holderAttachClaim
    ) {
      this.broadcastControl({
        kind: "external-takeover",
        attemptId,
        hostTerm: formatTerm(ownTerm),
        workspaceId,
        lastExclusiveEpoch: 0,
        affectedEpoch: ownEpoch,
      });
      await this.retireHostAfterTakeover();
      this.triggerExternalOwnershipLost();
      return;
    }

    // Check 2: Durable monotonic lastExclusiveEpoch watermark!
    let lastExclusive = observedHostReady?.lastExclusiveEpoch ?? 0;
    if (this.options.implementation === "indexeddb" && lastExclusive <= ownEpoch) {
      try {
        const meta = await this.boundedReadEpochMetadata(this.timings.confirmGraceMs);
        if (meta) lastExclusive = Math.max(lastExclusive, meta.lastExclusiveEpoch);
      } catch {
        /* ignore timeout */
      }
    }
    if (lastExclusive > ownEpoch) {
      this.broadcastControl({
        kind: "external-takeover",
        attemptId,
        hostTerm: formatTerm(ownTerm),
        workspaceId,
        lastExclusiveEpoch: lastExclusive,
        affectedEpoch: ownEpoch,
      });
      await this.retireHostAfterTakeover();
      this.triggerExternalOwnershipLost();
      return;
    }

    // Verified multi-tab attach failover -> demote cleanly to Peer!
    this.closeAllHostPeerSessions();
    if (this.persistent) {
      const persistent = this.persistent;
      this.setPersistent(undefined);
      this.watchService = undefined;
      await persistent.retireFenced().catch(() => {});
      this.captureRetainedSegments(persistent);
      if (this.sharedBuffer) persistent.shared.resetForRemount(this.retainedSegments);
    }
    await this.releaseAttemptAndElectionLocks();

    this.ownershipLost = false;
    this.steppingDown = false;
    this.advanceDirEpoch();
    this.markLocalWatchesOverflow();
    this.detachHandlesForRemount();
    this.role = "failover";
    this.phase = "opening";

    if (!this.disposing) {
      this.startTrackedFailoverLoop(observedHostReady);
    }
  }

  protected async retireHostAfterTakeover(): Promise<void> {
    this.closeAllHostPeerSessions();
    if (this.persistent) {
      const persistent = this.persistent;
      this.setPersistent(undefined);
      this.watchService = undefined;
      await persistent.retireFenced().catch(() => {});
      this.captureRetainedSegments(persistent);
      if (this.sharedBuffer) persistent.shared.resetForRemount(this.retainedSegments);
    }
    await this.releaseAttemptAndElectionLocks();
  }

  protected triggerExternalOwnershipLost(): void {
    if (this.externalOwnershipLostNotified) return;
    this.externalOwnershipLostNotified = true;
    this.ownershipLost = true;
    this.role = "failed";
    this.phase = "failed";
    this.stopHostTimers();
    this.stopPeerTimers();
    this.failAllPeerWork(new FilesystemError(11, "workspace taken over"));
    this.markLocalWatchesOverflow();
    this.options.onOwnershipLost?.();
  }
}
