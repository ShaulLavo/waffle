import type { FileHandle } from "../../core/index.js";
import type { FilesystemBackend } from "../backend.js";
import { readIndexedDBEpochMetadata } from "../indexeddb.js";
import { PersistentBackend } from "../persistent.js";
import { FilesystemError } from "../protocol.js";
import {
  CLIENT_MODE,
  CLIENT_MODE_NO_CLIENT_CACHE,
  CLIENT_MODE_NO_DIRECT_IO,
  CLIENT_MODE_NO_WATCH_DRAIN,
  machineIdFromWorkspace,
  writeSharedMachineId,
} from "../shared.js";
import { validateMachineId } from "../../core/devices.js";
import { HEADER_WORDS, WATCH_OFFSET } from "../storage/storage-geometry.js";
import { WatchRing } from "../watch/watch-ring.js";
import { WatchService } from "../watch/watch-service.js";
import type { HeldWatchBatch } from "../watch/watch-subscriptions.js";
import {
  DIR_EPOCH_MAX,
  MAX_HOST_FRAMES,
  MAX_HOST_WIRE_BYTES,
  type MultiTabReleaseError,
  controlChannelName,
  describeReason,
  formatTerm,
  isControlMessage,
  maintenanceLockNameFor,
  multitabScope,
  resolveMultiTabTimings,
  storageLockNameFor,
  validateAndStripDirCookie,
  wrapReleaseError,
  type BroadcastChannelLike,
  type ControlMessage,
  type LockManagerLike,
  type MultiTabTimings,
} from "./protocol.js";
import {
  BarrierGate,
  raceWithAbort,
  watchOverflow,
  type LeaseRenewalBudget,
  MUTATION_OPS,
  UNSUPPORTED_ATTACH_OPS,
  defaultOpenStorage,
  type HeldLock,
  type HostPeerSession,
  type LocalHandleEntry,
  type LocalWatchEntry,
  type MultiTabBackendOptions,
  type MultiTabTestHooks,
  type PeerCreditSlot,
  type PendingRpc,
  type QueuedPeerOp,
  type SettlementItem,
} from "./types.js";

export abstract class MultiTabCore implements FilesystemBackend {
  protected readonly scope: string;
  protected readonly storageLockName: string;
  protected readonly maintLockName: string;
  protected readonly timings: MultiTabTimings;
  protected readonly locks: LockManagerLike;
  protected readonly createChannel: (name: string) => BroadcastChannelLike;
  protected readonly openStorageFn: NonNullable<MultiTabBackendOptions["openStorage"]>;
  protected readonly readEpochMetadataFn: NonNullable<MultiTabBackendOptions["readEpochMetadata"]>;
  protected readonly hooks: MultiTabTestHooks;
  protected readonly selfId: string = crypto.randomUUID();

  protected selfLockClientId = "";
  protected peerAliveLock?: HeldLock;
  protected electionLock?: HeldLock;
  protected aliveLock?: HeldLock;
  protected attachClaimLock?: HeldLock;
  protected controlChannel: BroadcastChannelLike;

  // Shared root + tab-lifetime segment reuse
  protected sharedBuffer?: SharedArrayBuffer;
  protected sharedMaxBytes?: number;
  protected retainedSegments: SharedArrayBuffer[] = [];
  protected watchCells?: Int32Array;

  // Lifecycle & role state
  protected roleState: "init" | "host" | "peer" | "failover" | "waiting" | "failed" | "closed" =
    "init";
  protected get role() {
    return this.roleState;
  }
  protected set role(
    next: "init" | "host" | "peer" | "failover" | "waiting" | "failed" | "closed",
  ) {
    this.roleState = next;
    this.syncClientMode();
  }
  protected phase: "opening" | "waiting-storage" | "ready" | "retiring" | "failed" | "closed" =
    "opening";
  protected steppingDown = false;
  protected disposing = false;
  protected readonly disposeAbort = new AbortController();
  protected disposeHostTerm?: bigint;
  protected ownershipLost = false;
  protected externalOwnershipLostNotified = false;
  protected terminalFailure?: { readonly reason: unknown };
  protected disposedReleaseError?: MultiTabReleaseError;
  protected teardownPromise?: Promise<void>;
  protected fenceLossInFlight?: Promise<void>;
  protected closedConfirmed = false;

  // Cohort & term state
  protected cohortWorkspaceId?: string;
  protected cohortLastAcceptedEpoch?: number;
  protected currentAttemptId?: string;
  protected hostTerm = 0n;
  protected hostStorageEpoch = 0;
  protected hostLastExclusiveEpoch = 0;
  protected mountGeneration = 0;
  protected hostMutationSeq = 0;
  protected dirEpoch = 1n;

  // Host lease state (anchored before broker/storage verification)
  protected leaseClosed = false;
  protected leaseMonoDeadline = 0;
  protected leaseWallDeadline = 0;
  protected leaseTimer?: ReturnType<typeof setInterval>;
  protected leaseRenewInFlight?: Promise<boolean>;

  // Host authority state
  protected persistent?: PersistentBackend;
  /** Bumped when entries are rebound, and by the outgoing backend's count plus one when the
   * persistent backend changes, so unlinkGeneration() only ever moves forward. */
  protected unlinkEvents = 0;
  protected watchService?: WatchService;
  protected hostQueue: Promise<void> = Promise.resolve();
  protected readonly barrier = new BarrierGate();
  protected hostAdmittedCount = 0;
  protected hostAdmittedZeroWaiters: (() => void)[] = [];
  protected hostPeers = new Map<string, HostPeerSession>();
  protected hostCreditSlots = new Map<string, PeerCreditSlot>();
  protected hostAvailableFrames = MAX_HOST_FRAMES;
  protected hostAvailableWireBytes = MAX_HOST_WIRE_BYTES;
  protected hostUsedUploadBytes = 0;
  protected hostUsedDownloadBytes = 0;
  protected nextHostPeerOwner = 0x10000;
  protected nextPinToken = 1;
  protected nextWatchAckId = 1;
  protected nextDownloadId = 1;
  protected hostIdleTimer?: ReturnType<typeof setInterval>;

  // Peer authority state
  protected peerHostAttemptId?: string;
  protected peerHostClientId?: string;
  protected peerHostTerm?: bigint;
  protected peerSessionId?: string;
  protected peerChannel?: BroadcastChannelLike;
  protected peerHostAliveAbort?: AbortController;
  protected peerAttached = false;
  protected peerGrantedFrames = 0;
  protected peerGrantedBytes = 0;
  protected peerAvailableFrames = 0;
  protected peerAvailableBytes = 0;
  protected peerCreditWaiters: (() => void)[] = [];
  protected peerNextReqId = 1;
  protected peerNextPingId = 1;
  protected peerNextUploadId = 1;
  protected peerLastHostActivityAt = 0;
  protected peerHeartbeatTimer?: ReturnType<typeof setInterval>;
  protected peerLatestSeenWakeSeq = 0;
  protected peerInFlightRpcs = new Map<number, PendingRpc>();
  protected readonly deliveredResolvePins = new WeakMap<object, Set<number>>();
  protected peerRetryQueue: QueuedPeerOp[] = [];
  protected peerFailoverQueue: QueuedPeerOp[] = [];
  protected readonly failoverReadyWaiters = new Set<() => void>();
  protected peerPendingUnpins = new Set<number>();
  protected peerPendingWatchAcks = new Map<number, boolean>();
  protected peerPendingWatchCloses = new Map<
    number,
    ReturnType<typeof Promise.withResolvers<void>>
  >();
  protected peerPendingUploadAborts = new Set<string>();
  readonly supportsSockets = false;
  readonly supportsLocks = false;
  readonly asyncErrorsAreClientResults = true;
  protected peerFailoverInFlight?: Promise<void>;
  protected pendingDirectHostReady?: Extract<ControlMessage, { kind: "host-ready" }>;
  protected peerRebinding = false;
  protected peerObservedHostFailed?: string;
  protected activeBackgroundTasks = new Set<Promise<void>>();
  protected recoverContentionStartedAt?: number;
  protected recoverContentionHolder?: string;

  // Startup / control waiters
  protected controlListeners = new Set<(message: ControlMessage) => void>();
  protected waitingLoopAbort?: AbortController;

  // Local canonical handle & watch tables
  protected nextLocalHandle = 1;
  protected byLocalHandle = new Map<number, LocalHandleEntry>();
  protected byFileId = new Map<bigint, LocalHandleEntry>();
  protected nextLocalWatchId = 1;
  protected localWatches = new Map<number, LocalWatchEntry>();
  protected hostWatchToLocal = new Map<number, LocalWatchEntry>();

  protected constructor(protected readonly options: MultiTabBackendOptions) {
    this.scope = multitabScope(options.implementation, options.name);
    this.storageLockName = storageLockNameFor(options.implementation, options.name);
    this.maintLockName = maintenanceLockNameFor(options.name);
    this.timings = resolveMultiTabTimings(options.timings);
    this.locks = options.locks ?? (navigator.locks as LockManagerLike);
    this.createChannel = options.createChannel ?? ((name) => new BroadcastChannel(name));
    this.openStorageFn = options.openStorage ?? defaultOpenStorage;
    this.readEpochMetadataFn =
      options.readEpochMetadata ?? ((name, signal) => readIndexedDBEpochMetadata(name, { signal }));
    this.hooks = options.hooks ?? {};

    if (options.sharedRoot) {
      this.sharedBuffer = options.sharedRoot.shared;
      this.sharedMaxBytes = options.sharedRoot.maxBytes;
      if (options.sharedRoot.segments) this.retainedSegments = options.sharedRoot.segments.slice();
      this.configureSharedBuffer(options.sharedRoot.shared);
    }

    this.controlChannel = this.createChannel(controlChannelName(this.scope));
    this.controlChannel.onmessage = (event) => {
      if (isControlMessage(event.data)) this.onControlMessage(event.data);
    };
    this.controlChannel.onmessageerror = () => {
      // Malformed control frame; peer recovery/heartbeats handle missing control messages.
    };
  }

  // ---------------------------------------------------------------------------
  // Diagnostics & inspection helpers (useful for tests & resources())
  // ---------------------------------------------------------------------------

  get currentRole(): string {
    return this.role;
  }
  get currentPhase(): string {
    return this.phase;
  }
  get currentHostTerm(): bigint {
    return this.hostTerm;
  }
  get workspaceId(): string | undefined {
    return this.cohortWorkspaceId;
  }
  get lockClientId(): string {
    return this.selfLockClientId;
  }
  get attemptId(): string | undefined {
    return this.currentAttemptId;
  }
  get isTerminallyFailed(): boolean {
    return this.terminalFailure !== undefined;
  }
  protected currentTerminalFailure(): { readonly reason: unknown } | undefined {
    return this.terminalFailure;
  }
  get peerId(): string {
    return this.selfId;
  }
  get sessionId(): string | undefined {
    return this.peerSessionId;
  }

  /** Expose internal lease validity for tests/diagnostics. */
  isLeaseValid(): boolean {
    if (this.leaseClosed || this.ownershipLost || this.terminalFailure) return false;
    if (this.leaseMonoDeadline <= 0 || this.leaseWallDeadline <= 0) return false;
    return performance.now() < this.leaseMonoDeadline && Date.now() < this.leaseWallDeadline;
  }

  resources(): Record<string, number> {
    const base = this.persistent?.resources() ?? {};
    const multitabRole = ({ host: 1, peer: 2 } as const)[this.role as "host" | "peer"] ?? 0;
    return {
      ...base,
      multitabRole,
      multitabLocalHandles: this.byLocalHandle.size,
      multitabLocalWatches: this.localWatches.size,
      multitabHostPeers: this.hostPeers.size,
      multitabHostCreditSlots: this.hostCreditSlots.size,
      multitabHostAvailableFrames: this.hostAvailableFrames,
      multitabHostAvailableWireBytes: this.hostAvailableWireBytes,
      multitabHostUsedUploadBytes: this.hostUsedUploadBytes,
      multitabHostUsedDownloadBytes: this.hostUsedDownloadBytes,
      multitabPeerPendingSettlements: this.totalPendingSettlements(),
    };
  }

  // ---------------------------------------------------------------------------
  // FilesystemBackend interface
  // ---------------------------------------------------------------------------

  attachShared(buffer: SharedArrayBuffer): void {
    this.sharedBuffer = buffer;
    this.configureSharedBuffer(buffer);
    if (this.persistent) {
      this.persistent.attachShared(buffer, this.sharedMaxBytes, this.retainedSegments);
    }
    this.syncClientMode();
  }

  protected configureSharedBuffer(buffer: SharedArrayBuffer): void {
    const ring = new WatchRing(buffer, WATCH_OFFSET);
    this.watchCells = ring.cells;
    this.syncClientMode();
    this.syncMachineId();
  }

  protected resolveMachineId(): string | undefined {
    if (this.options.machineId !== undefined) return validateMachineId(this.options.machineId);
    if (this.cohortWorkspaceId !== undefined) return machineIdFromWorkspace(this.cohortWorkspaceId);
    return undefined;
  }

  protected syncMachineId(): void {
    const id = this.resolveMachineId();
    if (!id) return;
    if (this.persistent) {
      this.persistent.shared.setMachineId(id);
      return;
    }
    if (this.sharedBuffer) {
      const header = new Int32Array(this.sharedBuffer, 0, HEADER_WORDS);
      writeSharedMachineId(header, id);
    }
  }

  protected syncClientMode(): void {
    const mode =
      CLIENT_MODE_NO_DIRECT_IO |
      CLIENT_MODE_NO_CLIENT_CACHE |
      (this.roleState === "host" ? 0 : CLIENT_MODE_NO_WATCH_DRAIN);
    if (this.persistent) {
      this.persistent.shared.setClientMode(mode);
    } else if (this.sharedBuffer) {
      const header = new Int32Array(this.sharedBuffer, 0, HEADER_WORDS);
      Atomics.store(header, CLIENT_MODE, mode);
    }
  }

  protected wakeWatchWord(): void {
    if (!this.watchCells) return;
    Atomics.add(this.watchCells, 3, 1);
    Atomics.notify(this.watchCells, 3);
  }

  readVersion(): string {
    return `${this.mountGeneration}:${formatTerm(this.hostTerm)}:${this.hostMutationSeq}`;
  }

  dirtyChange(): number | undefined {
    if (this.role === "host" && this.persistent) {
      return this.persistent.shared.dirtyAdmission.change;
    }
    return undefined;
  }

  waitForDirtyCapacity(changed: number, cancelled: () => boolean): Promise<void> {
    if (this.role === "host" && this.persistent) {
      return this.persistent.waitForDirtyCapacity(changed, cancelled);
    }
    return Promise.resolve();
  }

  protected setPersistent(next: PersistentBackend | undefined): void {
    if (next === this.persistent) return;
    this.unlinkEvents += (this.persistent?.unlinkGeneration() ?? 0) + 1;
    this.persistent = next;
  }

  /** Exact for the host, whose unlinks all go through its persistent backend. Any other role
   * learns unlinks from the wire, so it reports NaN and every capability trim rescans. */
  unlinkGeneration(): number {
    if (this.role !== "host" || !this.persistent) return NaN;
    return this.unlinkEvents + this.persistent.unlinkGeneration();
  }

  isUnlinked(handle: FileHandle): boolean {
    const entry = this.byLocalHandle.get(handle);
    if (!entry) return false;
    if (this.role === "host" && this.persistent && entry.remoteHandle !== undefined) {
      return this.persistent.shared.isUnlinked(entry.remoteHandle);
    }
    return entry.unlinked;
  }

  retain(handle: FileHandle): void {
    const entry = this.byLocalHandle.get(handle);
    if (!entry) throw new FilesystemError(8);
    entry.serviceRefs++;
  }

  release(handle: FileHandle): void {
    const entry = this.byLocalHandle.get(handle);
    if (!entry) return;
    if (entry.serviceRefs > 0) entry.serviceRefs--;
    this.maybeReleaseLocalHandle(entry);
  }

  settleResult(operation: string, value: unknown): void {
    const handles = this.extractReturnedLocalHandles(operation, value);
    for (const handle of handles) {
      const entry = this.byLocalHandle.get(handle);
      if (!entry) continue;
      if (entry.provisional > 0) entry.provisional--;
      this.maybeReleaseLocalHandle(entry);
    }
  }

  isPreparedReadValid(): boolean {
    if (this.terminalFailure || this.ownershipLost) return false;
    if (this.role !== "host" || !this.persistent || this.persistent.isTerminallyFailed()) {
      return false;
    }
    if (this.steppingDown && (!this.disposing || this.hostTerm !== this.disposeHostTerm)) {
      return false;
    }
    return this.isLeaseValid();
  }

  prepareDescriptorRead(
    handle: FileHandle,
    offset: number,
    length: number,
    cancelled: () => boolean,
  ): Promise<Uint8Array> | undefined {
    if (!this.isPreparedReadValid()) return undefined;
    const admittedTerm = this.hostTerm;
    const entry = this.byLocalHandle.get(handle);
    if (!entry || entry.stale || entry.remoteHandle === undefined) return undefined;
    // A lease that lapsed only because renewal ran late keeps the read going; execute() renews
    // it before the bytes are used.
    return this.persistent!.prepareDescriptorRead(
      entry.remoteHandle,
      offset,
      length,
      () =>
        cancelled() ||
        this.hostTerm !== admittedTerm ||
        (!this.isPreparedReadValid() && !this.leaseOnlyLapsed(admittedTerm)),
    );
  }

  prepare(operation: string, args: any[], _data: Uint8Array): void | Promise<void> {
    if (this.role !== "host" || !this.persistent || !this.isLeaseValid()) return;
    if (UNSUPPORTED_ATTACH_OPS.has(operation)) return;
    // Mutations hydrate inside execute() under the barrier gate so flush/sync cannot bypass them.
    if (operation === "flush" || operation === "sync" || MUTATION_OPS.has(operation)) return;
    const translated = this.translateArgsToHost(operation, args);
    if (!translated) return;
    return this.persistent.prepare(operation, translated);
  }

  execute(
    operation: string,
    args: any[],
    data: Uint8Array,
    cancelled?: () => boolean,
  ): unknown | Promise<unknown> {
    if (UNSUPPORTED_ATTACH_OPS.has(operation)) {
      throw new FilesystemError(58, `${operation} is not supported in whenBusy: "attach"`);
    }
    if (this.terminalFailure)
      throw new FilesystemError(29, describeReason(this.terminalFailure.reason));
    const awaitingFenceLoss =
      !!this.fenceLossInFlight && !this.disposing && !this.externalOwnershipLostNotified;
    if (!awaitingFenceLoss) {
      this.assertLocalExecuteAdmissible();
    }
    if (operation === "flush" || operation === "sync") {
      return this.barrier.runBarrier(() => this.runLocalExecute(operation, args, data, cancelled));
    }
    if (MUTATION_OPS.has(operation)) {
      return this.barrier.runMutation(() => this.runLocalExecute(operation, args, data, cancelled));
    }
    if (awaitingFenceLoss) {
      return this.runLocalExecute(operation, args, data, cancelled);
    }
    return this.dispatchLocalRead(operation, args, data, cancelled);
  }

  protected assertLocalExecuteAdmissible(): void {
    if (this.ownershipLost) throw new FilesystemError(11, "filesystem ownership lost");
    if (this.disposing) {
      // Allow queued local Host work on disposeHostTerm ONLY while lease is valid.
      if (
        this.role !== "host" ||
        this.hostTerm !== this.disposeHostTerm ||
        !this.isLeaseValid() ||
        !this.persistent ||
        this.persistent.isTerminallyFailed()
      ) {
        throw new FilesystemError(11, "filesystem is disposing");
      }
    }
    if (
      this.role !== "host" &&
      this.role !== "peer" &&
      this.role !== "failover" &&
      this.role !== "waiting"
    ) {
      throw new FilesystemError(11, "filesystem backend is closed");
    }
  }

  protected dispatchLocalRead(
    operation: string,
    args: any[],
    data: Uint8Array,
    cancelled?: () => boolean,
  ): unknown | Promise<unknown> {
    // Validate & strip directory cookies at the receiving boundary BEFORE dispatch!
    let effectiveArgs = args;
    let responseCookieTag: bigint | undefined;
    if (operation === "readdirPage") {
      if (this.dirEpoch >= DIR_EPOCH_MAX) {
        throw new FilesystemError(61, "directory epoch exhausted");
      }
      const rawCookie = validateAndStripDirCookie(args[1] as bigint, this.dirEpoch);
      effectiveArgs = [args[0], rawCookie, args[2]];
      responseCookieTag = this.dirEpoch;
    }

    if (this.role === "host") {
      return this.executeLocalOnHost(operation, effectiveArgs, data, responseCookieTag, cancelled);
    }
    return this.executeOnPeer(operation, effectiveArgs, data, responseCookieTag, cancelled);
  }

  protected async runLocalExecute(
    operation: string,
    args: any[],
    data: Uint8Array,
    cancelled?: () => boolean,
  ): Promise<unknown> {
    if (cancelled?.()) throw new FilesystemError(11, "operation cancelled");
    if (this.fenceLossInFlight && !this.disposing && !this.externalOwnershipLostNotified) {
      await this.awaitPendingFenceLoss(cancelled);
    }
    if (cancelled?.()) throw new FilesystemError(11, "operation cancelled");
    if (this.terminalFailure)
      throw new FilesystemError(29, describeReason(this.terminalFailure.reason));
    this.assertLocalExecuteAdmissible();
    return this.dispatchLocalRead(operation, args, data, cancelled);
  }

  protected async awaitPendingFenceLoss(cancelled?: () => boolean): Promise<void> {
    const signal = this.disposeAbort.signal;
    while (
      this.fenceLossInFlight &&
      !this.disposing &&
      !signal.aborted &&
      !cancelled?.() &&
      !this.externalOwnershipLostNotified &&
      !this.terminalFailure
    ) {
      await raceWithAbort(this.fenceLossInFlight, signal, cancelled);
    }
  }

  protected needsFailoverWait(): boolean {
    return (
      this.role === "failover" ||
      this.role === "waiting" ||
      (this.role === "peer" && (!this.peerAttached || this.peerRebinding))
    );
  }

  protected notifyFailoverReadyWaiters(): void {
    for (const wake of Array.from(this.failoverReadyWaiters)) wake();
  }

  protected awaitNextFailoverWake(signal: AbortSignal, cancelled: () => boolean): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        signal.removeEventListener("abort", done);
        this.failoverReadyWaiters.delete(done);
        resolve();
      };
      this.failoverReadyWaiters.add(done);
      signal.addEventListener("abort", done, { once: true });
      const poll = setInterval(() => {
        if (cancelled()) done();
      }, 20);
    });
  }

  protected async waitForFailoverReady(cancelled: () => boolean): Promise<void> {
    const signal = this.disposeAbort.signal;
    while (
      this.needsFailoverWait() &&
      !cancelled() &&
      !this.disposing &&
      !signal.aborted &&
      !this.ownershipLost &&
      !this.terminalFailure &&
      !this.peerObservedHostFailed
    ) {
      await this.awaitNextFailoverWake(signal, cancelled);
    }
  }

  flush(target?: FileHandle | string): Promise<void> {
    return this.barrier.runBarrier(() => this.runLocalFlush(target));
  }

  protected async runLocalFlush(target?: FileHandle | string): Promise<void> {
    if (this.fenceLossInFlight && !this.disposing && !this.externalOwnershipLostNotified) {
      await this.awaitPendingFenceLoss();
    }
    if (this.terminalFailure)
      throw new FilesystemError(29, describeReason(this.terminalFailure.reason));
    if (this.ownershipLost) throw new FilesystemError(11, "filesystem ownership lost");
    if (this.disposing) {
      if (
        this.role !== "host" ||
        this.hostTerm !== this.disposeHostTerm ||
        !this.isLeaseValid() ||
        !this.persistent
      )
        throw new FilesystemError(11);
    }
    if (this.role === "host") {
      const admittedTerm = this.hostTerm;
      const budget: LeaseRenewalBudget = {};
      await this.assertHostAfterRenewal(admittedTerm, undefined, budget);
      let resolvedTarget: FileHandle | string | undefined = target;
      if (typeof target === "number") {
        const entry = this.byLocalHandle.get(target);
        if (!entry || entry.stale || entry.remoteHandle === undefined) throw new FilesystemError(8);
        resolvedTarget = entry.remoteHandle;
      }
      this.enterHostAdmitted();
      try {
        await this.hostQueue;
        await this.assertHostAfterRenewal(admittedTerm, undefined, budget);
        await this.persistent!.flush(resolvedTarget);
      } finally {
        this.leaveHostAdmitted();
      }
      return;
    }
    if (this.role === "peer" || this.role === "failover" || this.role === "waiting") {
      if (typeof target === "number") {
        await this.executeOnPeer("sync", [target], new Uint8Array());
      } else {
        await this.executeOnPeer("flush", target === undefined ? [] : [target], new Uint8Array());
      }
      return;
    }
    throw new FilesystemError(11);
  }

  // ---------------------------------------------------------------------------
  // Watch Hooks (FilesystemBackend)
  // ---------------------------------------------------------------------------

  watchOpen(
    owner: number,
    handle: FileHandle,
    recursive: boolean,
    cancelled: () => boolean,
  ): number | Promise<number> {
    if (this.terminalFailure || this.peerObservedHostFailed) {
      throw new FilesystemError(
        29,
        this.peerObservedHostFailed ?? describeReason(this.terminalFailure?.reason),
      );
    }
    if (this.fenceLossInFlight && !this.disposing && !this.externalOwnershipLostNotified) {
      return this.watchOpenAfterFenceLoss(owner, handle, recursive, cancelled);
    }
    if (this.ownershipLost || this.disposing) throw new FilesystemError(11);
    const entry = this.byLocalHandle.get(handle);
    if (!entry || entry.stale) throw new FilesystemError(8);
    if (this.role === "host") {
      const admittedTerm = this.hostTerm;
      if (!this.hostReadyForLocal(admittedTerm)) {
        return this.watchOpenAfterRenewal(owner, handle, recursive, cancelled, admittedTerm);
      }
      if (entry.remoteHandle === undefined) throw new FilesystemError(8);
      this.watchService ??= new WatchService(this.persistent!);
      const hostWatchId = this.watchService.open(owner, entry.remoteHandle, recursive, cancelled);
      const localWatchId = this.nextLocalWatchId++;
      const localEntry: LocalWatchEntry = {
        localWatchId,
        localOwner: owner,
        fileId: entry.fileId,
        recursive,
        hostTerm: admittedTerm,
        hostWatchId,
        closed: false,
      };
      this.localWatches.set(localWatchId, localEntry);
      this.hostWatchToLocal.set(hostWatchId, localEntry);
      return localWatchId;
    }
    if (this.needsFailoverWait()) {
      return this.watchOpenAfterFenceLoss(owner, handle, recursive, cancelled);
    }
    if (this.role === "peer") {
      return this.openPeerWatch(owner, entry, recursive, cancelled);
    }
    throw new FilesystemError(11);
  }

  protected async watchOpenAfterFenceLoss(
    owner: number,
    handle: FileHandle,
    recursive: boolean,
    cancelled: () => boolean,
  ): Promise<number> {
    await this.awaitPendingFenceLoss(cancelled);
    if (cancelled()) throw new FilesystemError(11);
    await this.waitForFailoverReady(cancelled);
    if (cancelled()) throw new FilesystemError(11);
    return this.watchOpen(owner, handle, recursive, cancelled);
  }

  watchRead(
    owner: number,
    localWatchId: number,
    cancelled: () => boolean,
  ): HeldWatchBatch | Promise<HeldWatchBatch> {
    const watch = this.localWatches.get(localWatchId);
    if (!watch || watch.closed || watch.localOwner !== owner) throw new FilesystemError(8);
    if (watch.interrupted || this.terminalFailure) {
      watch.interrupted = true;
      return {
        batch: watchOverflow(watch.interrupted),
        release() {},
        rollback() {},
      };
    }
    if (this.role === "host") {
      if (
        watch.hostTerm !== this.hostTerm ||
        watch.hostWatchId === undefined ||
        !this.watchService
      ) {
        watch.interrupted = true;
        return {
          batch: watchOverflow(watch.interrupted),
          release() {},
          rollback() {},
        };
      }
      if (!this.isLeaseValid()) {
        return this.watchReadHostAfterRenew(owner, watch, cancelled);
      }
      return this.watchService.readHeld(owner, watch.hostWatchId);
    }
    if (this.role === "peer" || this.role === "failover" || this.role === "waiting") {
      return this.readPeerWatch(watch, cancelled);
    }
    throw new FilesystemError(11);
  }

  /** A watch opened while the lease lapsed only late: renew, then open it as usual. */
  protected async watchOpenAfterRenewal(
    owner: number,
    handle: FileHandle,
    recursive: boolean,
    cancelled: () => boolean,
    admittedTerm: bigint,
  ): Promise<number> {
    await this.renewLapsedLease(admittedTerm, cancelled);
    return this.watchOpen(owner, handle, recursive, cancelled);
  }

  protected async watchReadHostAfterRenew(
    owner: number,
    watch: LocalWatchEntry,
    cancelled: () => boolean,
  ): Promise<HeldWatchBatch> {
    const overflow: HeldWatchBatch = {
      batch: { kind: "overflow", events: [] },
      release() {},
      rollback() {},
    };
    const budget: LeaseRenewalBudget = {};
    await this.renewWatchLeaseOnce(watch.hostTerm, cancelled);
    for (;;) {
      if (this.disposing || cancelled()) throw new FilesystemError(11);
      // Only a term that really ended makes the overflow permanent for this watch.
      const termEnded =
        watch.hostTerm !== this.hostTerm ||
        this.role !== "host" ||
        this.ownershipLost ||
        this.leaseClosed;
      if (watch.interrupted || termEnded || !this.watchService) {
        watch.interrupted = true;
        return { ...overflow, batch: watchOverflow(watch.interrupted) };
      }
      if (this.isLeaseValid()) return this.watchService.readHeld(owner, watch.hostWatchId!);
      if (!(await this.renewWatchLease(watch.hostTerm, cancelled, budget))) return overflow;
    }
  }

  /** The first renewal of a watch read or drain whose lease was not held when it arrived. */
  protected async renewWatchLeaseOnce(
    admittedTerm: bigint,
    cancelled: () => boolean,
  ): Promise<void> {
    if (this.disposing || cancelled()) throw new FilesystemError(11);
    if (this.leaseOnlyLapsed(admittedTerm)) return;
    await raceWithAbort(this.renewLeaseNow(), this.disposeAbort.signal, cancelled);
  }

  /**
   * Renews a lapse for a watch read or drain within one budget. False when the lapse is not
   * renewable or the renewal cannot finish in time: the caller reports one overflow, not a failure.
   */
  protected async renewWatchLease(
    admittedTerm: bigint,
    cancelled: () => boolean,
    budget: LeaseRenewalBudget,
  ): Promise<boolean> {
    if (!this.leaseOnlyLapsed(admittedTerm)) return false;
    try {
      await this.renewLapsedLease(admittedTerm, cancelled, budget);
      return true;
    } catch {
      if (this.disposing || cancelled()) throw new FilesystemError(11);
      return false;
    }
  }

  watchDrain(
    owner: number,
    cancelled: () => boolean,
  ):
    | import("../watch/watch-service.js").HeldWatchDrain
    | Promise<import("../watch/watch-service.js").HeldWatchDrain> {
    if (this.role === "host") {
      const admittedTerm = this.hostTerm;
      if (!this.isLeaseValid()) {
        return this.watchDrainHostAfterRenew(owner, admittedTerm, cancelled);
      }
      return this.drainHostWatches(owner);
    }
    throw new FilesystemError(58);
  }

  protected overflowOwnerWatches(
    owner: number,
    permanent: boolean,
  ): import("../watch/watch-service.js").HeldWatchDrain {
    const entries: import("../../core/filesystem.js").WatchDrainEntry[] = [];
    for (const watch of this.localWatches.values()) {
      if (watch.closed || watch.localOwner !== owner) continue;
      if (permanent || watch.hostTerm !== this.hostTerm) watch.interrupted = true;
      entries.push({ id: watch.localWatchId, batch: watchOverflow(watch.interrupted) });
    }
    return { entries, more: false, needsSettlement: false, release() {}, rollback() {} };
  }

  protected async watchDrainHostAfterRenew(
    owner: number,
    admittedTerm: bigint,
    cancelled: () => boolean,
  ): Promise<import("../watch/watch-service.js").HeldWatchDrain> {
    const budget: LeaseRenewalBudget = {};
    await this.renewWatchLeaseOnce(admittedTerm, cancelled);
    for (;;) {
      if (this.disposing || cancelled()) throw new FilesystemError(11);
      const termEnded =
        admittedTerm !== this.hostTerm ||
        this.role !== "host" ||
        this.ownershipLost ||
        this.leaseClosed ||
        !!this.terminalFailure ||
        !this.watchService;
      if (termEnded) return this.overflowOwnerWatches(owner, true);
      if (this.isLeaseValid()) return this.drainHostWatches(owner);
      if (!(await this.renewWatchLease(admittedTerm, cancelled, budget)))
        return this.overflowOwnerWatches(owner, false);
    }
  }

  protected drainHostWatches(owner: number): import("../watch/watch-service.js").HeldWatchDrain {
    if (this.terminalFailure || !this.watchService) {
      return this.overflowOwnerWatches(owner, true);
    }
    const entries: import("../../core/filesystem.js").WatchDrainEntry[] = [];
    const seen = new Set<number>();
    const held = this.watchService.drainHeld(owner);
    for (const entry of held.entries) {
      const local = this.hostWatchToLocal.get(entry.id);
      if (!local || local.closed || local.localOwner !== owner) continue;
      if (local.interrupted || local.hostTerm !== this.hostTerm) {
        local.interrupted = true;
        seen.add(local.localWatchId);
        entries.push({ id: local.localWatchId, batch: watchOverflow(local.interrupted) });
        continue;
      }
      seen.add(local.localWatchId);
      entries.push(
        "batch" in entry
          ? { id: local.localWatchId, batch: entry.batch }
          : { id: local.localWatchId, errno: entry.errno },
      );
    }
    // Only scan localWatches when a term change or explicit overflow may exist outside WatchService.
    if (this.hostWatchToLocal.size !== this.localWatches.size) {
      for (const watch of this.localWatches.values()) {
        if (watch.closed || watch.localOwner !== owner || seen.has(watch.localWatchId)) continue;
        if (
          watch.interrupted ||
          watch.hostTerm !== this.hostTerm ||
          watch.hostWatchId === undefined
        ) {
          watch.interrupted = true;
          entries.push({ id: watch.localWatchId, batch: watchOverflow(watch.interrupted) });
        }
      }
    }
    return {
      entries,
      more: held.more,
      needsSettlement: held.needsSettlement,
      release: held.release,
      rollback: held.rollback,
    };
  }

  watchClose(owner: number, localWatchId: number): void | Promise<void> {
    const watch = this.localWatches.get(localWatchId);
    if (!watch || watch.localOwner !== owner) return;
    watch.closed = true;
    this.localWatches.delete(localWatchId);
    if (watch.hostWatchId !== undefined && this.hostWatchToLocal.get(watch.hostWatchId) === watch) {
      this.hostWatchToLocal.delete(watch.hostWatchId);
    }
    if (
      this.role === "host" &&
      watch.hostTerm === this.hostTerm &&
      watch.hostWatchId !== undefined
    ) {
      this.watchService?.close(owner, watch.hostWatchId);
    } else if (
      this.role === "peer" &&
      watch.hostTerm === this.peerHostTerm &&
      watch.hostWatchId !== undefined &&
      this.peerSessionId
    ) {
      this.enqueueSettlement(this.peerSessionId, {
        kind: "watch-close",
        hostWatchId: watch.hostWatchId,
      });
      return this.peerPendingWatchCloses.get(watch.hostWatchId)?.promise;
    }
  }

  closeWatchOwner(owner: number): void {
    for (const [id, watch] of Array.from(this.localWatches)) {
      if (watch.localOwner !== owner) continue;
      this.watchClose(owner, id);
    }
    if (this.role === "host") {
      this.watchService?.closeOwner(owner);
    }
  }

  // ---------------------------------------------------------------------------
  // Latched Disposal & Shutdown (Rev 24 §5.3 & §7.5)
  // ---------------------------------------------------------------------------

  beginDispose(): void {
    if (this.disposing) return;
    this.disposing = true;
    this.disposeAbort.abort();
    this.waitingLoopAbort?.abort();

    // Terminal failure precedence (§7.5): preserve terminal state!
    if (this.terminalFailure) {
      this.wakeWatchWord();
      return;
    }

    if (this.role === "host" && !this.ownershipLost) {
      // Liveness advertisement depends ONLY on storage ownership (regardless of lease validity!)
      this.steppingDown = true;
      this.phase = "retiring";
      this.disposeHostTerm = this.hostTerm;
      return;
    }

    // Not owning healthy storage (peer, failover, waiting, opening, or ownershipLost):
    // immediately abort all queued/in-flight remote RPCs & failover waits with ECANCELED!
    this.failAllPeerWork(new FilesystemError(11, "filesystem is disposing"));
  }

  beginShutdown(): void {
    this.beginDispose();
    // Once FilesystemService.shutdown() begins, no new local work may be admitted either.
    this.disposeHostTerm = undefined;
  }

  close(): Promise<void> {
    this.beginShutdown();
    if (this.teardownPromise) return this.teardownPromise;
    this.teardownPromise = this.runTerminalDispose();
    return this.teardownPromise;
  }

  protected trackBackgroundTask(task: Promise<void>): Promise<void> {
    this.activeBackgroundTasks.add(task);
    const cleanup = () => {
      this.activeBackgroundTasks.delete(task);
    };
    task.then(cleanup, cleanup);
    return task;
  }

  protected async runTerminalDispose(): Promise<void> {
    this.stopHostTimers();
    this.stopPeerTimers();
    this.failAllPeerWork(new FilesystemError(11, "filesystem closed"));

    // Join any in-flight failover / promotion / session-reset / fence-loss / step-down work
    // BEFORE releasing attempt locks or reporting released:true!
    while (this.activeBackgroundTasks.size > 0) {
      await Promise.allSettled(Array.from(this.activeBackgroundTasks));
    }

    // Terminal failure already latched (including from a joined promotion rollback):
    // retain attach-claim + aliveLock + controlChannel and reject with released:false!
    if (this.terminalFailure) {
      this.persistent?.dispose();
      throw wrapReleaseError(this.terminalFailure.reason, false);
    }

    // Preserve recoverable checkpoint error from a joined step-down that confirmed release!
    if (this.disposedReleaseError) {
      throw this.disposedReleaseError;
    }

    if (this.closedConfirmed) {
      return;
    }

    if (this.role === "host" && this.persistent) {
      await this.runHostStepDown("dispose");
      return;
    }

    if (this.persistent) {
      const residual = this.persistent;
      this.setPersistent(undefined);
      this.watchService = undefined;
      await this.retireFailedMountBackend(residual);
    }

    if (await this.isStorageLockHeldBySelf()) {
      const reason = new Error("Storage lock remained held during disposal");
      this.enterTerminalStorageFailure(reason);
      throw wrapReleaseError(reason, false);
    }

    // Peer / waiting / failed / already-retired cleanup:
    await this.cleanupPeerAndControlChannels(true);
    await this.releaseAttemptAndElectionLocks();
    await this.releasePeerAliveLock();
    this.role = "closed";
    this.phase = "closed";
    this.closedConfirmed = true;
  }

  protected abstract enterHostAdmitted(): void;
  protected abstract leaveHostAdmitted(): void;
  protected abstract hostReadyForLocal(admittedTerm: bigint): boolean;
  protected abstract leaseOnlyLapsed(admittedTerm: bigint): boolean;
  protected abstract assertHostAfterRenewal(
    admittedTerm: bigint,
    cancelled: (() => boolean) | undefined,
    budget: LeaseRenewalBudget,
  ): Promise<void>;
  protected abstract renewLapsedLease(
    admittedTerm: bigint,
    cancelled?: () => boolean,
    budget?: LeaseRenewalBudget,
  ): Promise<void>;
  protected abstract executeLocalOnHost(
    operation: string,
    args: any[],
    data: Uint8Array,
    responseCookieTag?: bigint,
    cancelled?: () => boolean,
  ): Promise<unknown>;
  protected abstract maybeReleaseLocalHandle(entry: LocalHandleEntry): void;
  protected abstract extractReturnedLocalHandles(operation: string, value: unknown): number[];
  protected abstract translateArgsToHost(operation: string, args: any[]): any[] | undefined;
  protected abstract releaseAttemptAndElectionLocks(): Promise<void>;
  protected abstract releasePeerAliveLock(): Promise<void>;
  protected abstract cleanupPeerAndControlChannels(closeControl: boolean): Promise<void>;
  protected abstract totalPendingSettlements(): number;
  protected abstract enqueueSettlement(sessionId: string, item: SettlementItem): void;
  protected abstract executeOnPeer(
    operation: string,
    args: any[],
    data: Uint8Array,
    responseCookieTag?: bigint,
    cancelled?: () => boolean,
  ): Promise<unknown>;
  protected abstract openPeerWatch(
    owner: number,
    entry: LocalHandleEntry,
    recursive: boolean,
    cancelled: () => boolean,
  ): Promise<number>;
  protected abstract readPeerWatch(
    watch: LocalWatchEntry,
    cancelled: () => boolean,
  ): Promise<HeldWatchBatch>;
  protected abstract failAllPeerWork(error: unknown): void;
  protected abstract stopPeerTimers(): void;
  protected abstract onControlMessage(msg: ControlMessage): void;
  protected abstract isStorageLockHeldBySelf(): Promise<boolean>;
  protected abstract retireFailedMountBackend(backend: PersistentBackend): Promise<void>;
  protected abstract renewLeaseNow(expectedAttemptId?: string): Promise<boolean>;
  protected abstract stopHostTimers(): void;
  protected abstract enterTerminalStorageFailure(reason: unknown): void;
  protected abstract runHostStepDown(trigger: "dispose" | "cooperative"): Promise<void>;
}
