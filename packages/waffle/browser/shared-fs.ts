import { MessageChannelConstructor } from "../proc/intrinsics/host.js";
import {
  type DirectoryHandleLease,
  type RemoveCondition,
  type ResolvedEntry,
  SharedFilesystemStatus,
  type StatOptions,
  type SharedFilesystemState,
  type SharedFilesystemStateObserver,
} from "./shared-fs-state.js";
import { stampTtyTableBootTimeOnce } from "../core/tty-table-boot.js";
import { RECHECK_MS } from "../core/lifetime.js";
import { ExitDeadline } from "./exit-deadline.js";
import { createSocketKernelBridge } from "../vfs/worker/socket-bridge.js";
import {
  AuthorityLanePool,
  isCleanAttachRefusal,
  SharedFsParkRegistry,
  ShutdownDeadlineTracker,
  SiblingLaneMap,
} from "../vfs/worker/park-registry.js";
import { FilesystemError, type FileHandle } from "../core/filesystem.js";
import {
  FilesystemBuffers,
  chargeContext,
  ledgerBackings,
  ownCells,
  type ChargedLane,
  type ChargedLanes,
} from "./shared-fs-lanes.js";
import { bytes, type RuntimeReservations } from "../memory/reservations.js";
import { REVOCATION_WORD, RevocationState } from "../core/shared-fs-cells.js";
import { Errno, isVfsErrnoError } from "../vfs/errno.js";
import type {
  FilesystemRuntimeOptions,
  MountManager,
  MountSpec,
  OperationId,
  ReconcileResult,
  RootedFilesystem,
  RuntimeViewGrants,
} from "../vfs/public/types.js";
import {
  VFS_LANE_BYTES,
  allocateVfsIdentity,
  beginLaneAttach,
  createIdentityAllocator,
  createOwnerStatesBuffer,
  createProcessVfsIdentity,
  createSpawnedVfsIdentity,
  createSiblingVfsIdentity,
  fsErrno,
  getVfsDescriptor,
  isVfsIdentityRevoked,
  isVfsTemplateRevoked,
  laneTargetGeneration,
  reapVfsIdentity,
  revokeVfsIdentity,
  waitForVfsQuiescence,
  wakeVfsLaneLost,
  type DurableWriteReceipt,
  type FilesystemWatchHandle,
  type FilesystemWatchOptions,
  type LaneAllocator,
  type ReadFileOptions,
  RuntimeStartupStage,
  type RuntimeStartupObserver,
  type VfsConnection,
  type VfsDescriptor,
  type VfsIdentity,
  type VfsIdentityBackings,
  type WriteFileOptions,
  VFS_CELL_BYTES,
} from "../vfs/runtime-bridge.js";
import {
  type BytePath,
  type ContentVersion,
  type ExecutableCwdContext,
  type FileIdentity,
  type RootOptions,
  type SyncResult,
  type VolumeId,
  StorageBackend,
} from "../vfs/types.js";
import { consentToRelease, releaseTimeout, timeoutOption } from "../vfs/ownership/takeover.js";
import { VfsOwnerLostError } from "../vfs/transport/lane-layout.js";
import { createPageOpfsIo, type PageOpfsIo } from "../vfs/worker/opfs-io-host.js";
import { VfsWorkerHostClient, type PipeRingServer } from "../vfs/worker/host-client.js";
import {
  ReplySendError,
  type Entry,
  type FileMatchResult,
  type HostAcquiredExecutableLease,
  type HostExecutableProbe,
  type HostFileIdentityRevision,
} from "../vfs/worker/protocol.js";
import { RollbackError } from "./rollback-error.js";
import type {
  ParkKernelHold,
  SpawnLane,
  SpawnedFilesystem,
  StagedSuccessor,
} from "./process-broker/contracts.js";
import { createModuleWorker, type WorkerSource } from "./worker/source.js";
import {
  HostPathWriteQueue,
  type ConditionalFileMatchOptions,
  type HostWriteObserver,
  type MatchFileContentOptions,
} from "../vfs/worker/host-write-queue.js";
import {
  FilesystemStartupStopError,
  abandonedStartupError,
  attachSocketScopeOnHost,
  attemptStop,
  createWatchHandle,
  initProcessCwdOnHost,
  kernelMounts,
  listFilesOnHost,
  lookupPathOnHost,
  mkdirpOnHost,
  movePathOnHost,
  normalizeError,
  openDirectoryHandleOnHost,
  readFileOnHost,
  removePathOnHost,
  reportFailure,
  resolvePathOnHost,
  resolveStorageKind,
  statFileOnHost,
  stopAfterFailure,
  type PathStat,
  type StorageKind,
} from "../vfs/worker/shared-fs-helpers.js";
export { FilesystemStartupStopError };
import { chmodOnHost } from "../vfs/worker/write-file-options.js";
import { rootMachineId } from "../core/synthetic-files.js";
import type { PipeSharedHandle } from "../proc/pipes.js";

export type { PathStat, StorageKind } from "../vfs/worker/shared-fs-helpers.js";

export {
  type DirectoryHandleLease,
  type RemoveCondition,
  type ResolvedEntry,
  SharedFilesystemStatus,
  type StatOptions,
  type SharedFilesystemState,
  type SharedFilesystemStateObserver,
} from "./shared-fs-state.js";

export interface SharedFilesystemOptions {
  /** Storage engine for `/`: `"opfs"`, `"indexeddb"`, `"memory"`, or `"auto"` (default `"memory"`). */
  readonly storage?: StorageKind;
  /** Persistent workspace identifier (used when `storage` is `"opfs"` or `"indexeddb"`). */
  readonly name?: string;
  /** Behavior when another live owner holds the persistent workspace lease. */
  readonly onBusy?: "error" | "wait";
  /**
   * Spec §12 workspace ownership: `onBusy` (overrides the flat option), `reloadGraceMs` to
   * await a reloading page's lease before failing busy, and `signal` to abandon startup.
   */
  readonly workspaceOwnership?: FilesystemRuntimeOptions["workspaceOwnership"];
  /** Custom worker source (URL, string, or factory) for the VFS Kernel Worker. */
  readonly worker?: WorkerSource;
  /** Optional explicit 32-char lowercase hex machine-id(5) served via `/etc/machine-id`. */
  readonly machineId?: string;
  /** Called whenever lifecycle state changes. */
  readonly onStateChange?: SharedFilesystemStateObserver;
  /**
   * Explicit Spec §12 mount list replacing the default layout; it must mount `/` first. Its
   * diskfs volumes are issued workspace IDs, each on the backend its catalog row records.
   */
  readonly mounts?: readonly MountSpec[];
  /** Aggregate memory budget shared by every tmpfs mount. */
  readonly filesystemBudget?: FilesystemRuntimeOptions["filesystemBudget"];
  /**
   * Once disposal has ended the kernel's parked waits (workspace and file locks, watch reads,
   * undecided takeover consent), how long the kernel may go
   * without answering while a request waits on it, final sync included, before its Worker is
   * stopped (default 10,000 ms, at most 2,147,483,647). Each answer restarts it; waits on guest
   * code never count. Writes the kernel had not synced may be lost.
   */
  readonly shutdownTimeoutMs?: number;
}

export type { Entry, EntryMetadata } from "../vfs/worker/protocol.js";

/** Rolled-back lanes kept for reuse; more would hold reservations nothing may ask for again. */
const SPARE_LANES = 4;
const textDecoder = new TextDecoder();

/** Docker's `stop` default: a graceful stop gets this long before the forced one. */
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

const defaultFilesystemWorker = (): Worker =>
  new Worker(new URL("./fs-worker.ts", import.meta.url), { type: "module", name: "waffle-fs" });

/**
 * How long a caller of `dispose()` waits for the kernel's exit proof once its stop is requested.
 * It bounds only that caller's wait, measured in elapsed time because it limits how long an
 * active page asks its caller to wait: the proof is still checked afterwards, a late proof
 * finishes the cleanup, and a later `dispose()` joins it again with a fresh bound.
 */
const KERNEL_EXIT_WAIT_MS = 3 * RECHECK_MS;

// A kernel without exit proof may still map the runtime's lanes after native termination.
const unprovenKernelStops = new Set<SharedFilesystem>();

/** `workers.fs` sources that start the runtime's own kernel from a bundle. */
const runtimeKernels = new WeakSet<URL | (() => Worker)>();

/**
 * Marks `source` as starting the runtime's own filesystem kernel rather than an embedder's
 * Worker, so the lanes the runtime posts there stay refundable. Test pages that serve the bundled
 * kernel use it; the package does not export it.
 */
export function runtimeKernelWorker<T extends URL | (() => Worker)>(source: T): T {
  runtimeKernels.add(source);
  return source;
}

/** A supplied `workers.fs` source is the embedder's kernel unless marked as the runtime's own. */
export function isEmbedderKernel(source: WorkerSource | undefined): boolean {
  if (source === undefined) return false;
  return typeof source === "string" || !runtimeKernels.has(source);
}

/**
 * Start the OPFS I/O Worker that matches the filesystem Worker. The default is its own entry,
 * written as `new Worker(new URL(...))` so a bundler emits it as JavaScript; a bundler drops a
 * URL hash, and copies a bare `new URL` verbatim, so neither can name the default.
 */
function startOpfsIoWorker(source: WorkerSource | undefined): Worker | undefined {
  if (source === undefined)
    return new Worker(new URL("./opfs-io-worker.ts", import.meta.url), {
      type: "module",
      name: "waffle-opfs-io",
    });
  if (typeof source === "function") return undefined;
  const url =
    typeof source === "string"
      ? new URL(source, globalThis.location?.href ?? import.meta.url)
      : new URL(source.href);
  url.hash = "#opfs-io";
  return new Worker(url, { type: "module", name: "waffle-opfs-io" });
}

function deriveOpfsWorker(source: WorkerSource | undefined): PageOpfsIo | undefined {
  const worker = startOpfsIoWorker(source);
  return worker ? createPageOpfsIo(worker) : undefined;
}

/**
 * Page-side async filesystem façade backed by the authoritative `VfsKernelWorker`.
 * Owns no filesystem tree on the main thread; every mutation and guest lane routes
 * through the single kernel owner worker.
 */
export class SharedFilesystem {
  /** The storage the root actually opened on, once `ready()` resolves. */
  get vfs(): VfsDescriptor {
    return this.descriptor;
  }
  private descriptor: VfsDescriptor;
  readonly host: VfsWorkerHostClient;
  readonly rootIdentity: VfsIdentity;
  readonly machineId: string | undefined;
  /** Spec §12 mount manager over the kernel Worker's namespace. */
  readonly mounts: MountManager;
  ownershipLost = false;
  /** The process owner's authority lanes, woken on loss; each stays until its fence proves it gone. */
  private readonly authorityLanes: AuthorityLanePool;
  onOwnershipLost?: () => void;
  onStateChange?: SharedFilesystemStateObserver;

  /** The identity counter, owner-state table and runtime revocation, charged like the lanes. */
  private readonly allocator: SharedArrayBuffer;
  private readonly ownerStates: SharedArrayBuffer;
  private readonly rootRevocation: SharedArrayBuffer;
  /** Their ledger charges. Every Worker given an identity maps all three. */
  private readonly filesystemBuffers: FilesystemBuffers;
  private readonly ownerEpoch = 1;
  private readonly readyPromise: Promise<void>;
  private readonly publicReady: Promise<void>;
  /** Settles a startup the kernel never answered, once disposal is done waiting on it. */
  private readonly abandonStartup: (reason: unknown) => void;
  /** Set only when the ownership signal itself abandoned the opening startup, with its reason. */
  private abandonment: { readonly reason: unknown } | undefined;
  /** The page's OPFS I/O Worker, kept only while the named root's disk uses it. */
  private readonly opfsIo: PageOpfsIo | undefined;
  private readonly kernelWorker: Worker;
  private readonly activeWatches = new Set<() => void>();
  /** Primary lanes attached through `connect` or `stageSuccessor`, keyed by lane id. */
  private readonly lanes = new Map<number, VfsIdentity>();
  /** Per-lane 4-byte park word holds and owner-loss listeners. */
  private readonly parks = new SharedFsParkRegistry();
  /** Guest doorbells of staged successor lanes, already attached, until `connect` takes them. */
  private readonly stagedPorts = new Map<number, MessagePort>();
  /** Thread lanes per process, keyed by lane id (callers pass copies, never the original). */
  private readonly siblingLanes = new SiblingLaneMap();
  /** Admitted host operations; `drain` joins them and sealing refuses new ones. */
  private readonly admitted = new Set<Promise<unknown>>();
  private readonly hostOps: HostPathWriteQueue;
  /**
   * Each pipe the kernel maps to relay or release a ring it holds, by pipe id. The page keeps its
   * buffers reachable, so their charges stay, until the kernel unmaps the pipe or its stop is
   * proven; an unproven stop keeps this whole filesystem, and so them, reachable.
   */
  private readonly kernelPipes = new Map<string, PipeSharedHandle>();
  private pipeRingServer: PipeRingServer | undefined;
  /**
   * Reserves each 68 KiB lane against the runtime's shared-memory ledger before it exists. The
   * reservation is held for as long as the page can reach the lane, so a retired lane that this
   * facade forgets returns its bytes, and a refused one never allocates. A standalone facade has
   * no ledger and lets the bridge allocate.
   */
  private readonly allocateLane: LaneAllocator | undefined;
  private readonly allocateAuthorityLane: LaneAllocator | undefined;
  private readonly releaseAuthorityLane: ((sab: SharedArrayBuffer) => void) | undefined;
  private readonly reservations: RuntimeReservations | undefined;
  /** Rolled-back successor lanes and slot tables, reused before the ledger is charged anew. */
  private readonly spareLanes: SharedArrayBuffer[] = [];
  private readonly spareSlotTables: SharedArrayBuffer[] = [];
  /**
   * Ledger lane charge handles by the context whose Workers they were posted to, pinning each
   * buffer only while the kernel may still map it so finalization stays the backstop once the
   * kernel lets go, with the kernel's release of that context once one was asked for. `releaseLanes`
   * returns them once those Workers have physically stopped and the kernel let go.
   */
  private readonly chargedLanes = new Map<number, ChargedLanes>();
  private disposalShutdown?:
    | { readonly failed: false }
    | { readonly failed: true; readonly error: unknown };
  private kernelStopFailed = false;
  /**
   * Contexts whose lanes left the runtime through a public handle. Their lanes, and an exec
   * successor's, keep their charges until their own receipts.
   */
  private readonly exposedContexts = new Set<number>();
  /**
   * One-way: the runtime handed its process service to embedder code, which can reach any
   * lane. From then on every lane, live or later, keeps its charge until its receipt.
   */
  private lanesHandedOut = false;
  /**
   * Contexts with a lane posted to an embedder's kernel Worker, which keeps what it is posted: those
   * lanes are never refunded or reused. Unlike exposure, an exec successor does not inherit it; its
   * own lane joins once that lane is posted.
   */
  private readonly postedContexts = new Set<number>();
  /**
   * The embedder supplied the kernel Worker through the runtime's `workers.fs`: every lane posted
   * to it leaves the runtime. A `worker` source alone does not say so; tests serve our own kernel.
   */
  private readonly embedderKernel: boolean;
  private _state: SharedFilesystemState = Object.freeze({ status: SharedFilesystemStatus.Opening });
  private disposed = false;
  private sealed = false;
  /** The kernel's exit is proven and the OPFS Worker has stopped. */
  private kernelStopped = false;
  /** The kernel's exit proof, once its native stop succeeded; it alone finishes the stop. */
  private kernelExit?: Promise<void>;
  /** In-flight OPFS I/O exit proof waiting to invoke `stopKernel()`; cleared on settlement. */
  private opfsStopAttempt?: Promise<void>;
  /** True once OPFS I/O exit proof rejected; keeps the kernel and its workspace lock alive (#911). */
  private opfsStopUnproven = false;
  /** Bounds each caller's wait on the kernel's exit proof; see `boundedByKernelExit`. */
  private readonly exitDeadline = new ExitDeadline(
    KERNEL_EXIT_WAIT_MS,
    "Kernel Worker exit is unproven",
  );
  private readonly kernelRetirement = Promise.withResolvers<void>();
  /**
   * The kernel refused startup. The host client is fenced with the startup error: nothing the
   * kernel was asked can still settle, and only its shutdown can be asked for. Not proof that
   * the kernel Worker stopped.
   */
  private startupFenced = false;
  private fatal: Error | undefined;
  private disposal: Promise<void> | undefined;
  private readonly shutdownTracker: ShutdownDeadlineTracker;
  /** Disposal began: from then on, the kernel must keep answering what waits on it. */
  private shuttingDown = false;
  private readonly devfsBootTimeNs = BigInt(Date.now()) * 1_000_000n;
  private readonly stampedTtyTables = new WeakSet<SharedArrayBuffer>();

  constructor(
    options: SharedFilesystemOptions = {},
    onStartupStage?: RuntimeStartupObserver,
    reservations?: RuntimeReservations,
    embedderKernel = false,
  ) {
    const storage = resolveStorageKind(options.storage, options.mounts);
    const ownership = options.workspaceOwnership;
    const onBusy = ownership?.onBusy ?? options.onBusy;
    const releaseHandler = ownership?.onReleaseRequest;
    const releaseTimeoutMs = releaseTimeout(ownership);
    this.shutdownTracker = new ShutdownDeadlineTracker(
      timeoutOption("shutdownTimeoutMs", options.shutdownTimeoutMs, DEFAULT_SHUTDOWN_TIMEOUT_MS),
    );
    // Read once, before any Worker exists: a getter that throws then owns nothing to stop.
    const ownershipSignal = ownership?.signal;
    this.reservations = reservations;
    this.allocateLane = reservations
      ? () =>
          this.spareLanes.pop() ??
          reservations.buffer("filesystem-root", {
            kind: "fixed-buffer",
            length: bytes(VFS_LANE_BYTES),
          })
      : undefined;
    // The process owner maps its authority lane like its other backings: an owner whose exit is
    // unproven keeps the charge past runtime disposal, until a late proof returns it.
    this.allocateAuthorityLane = reservations
      ? () =>
          reservations.buffer("control", { kind: "fixed-buffer", length: bytes(VFS_LANE_BYTES) })
      : undefined;
    this.releaseAuthorityLane = reservations
      ? (sab) => reservations.release("control", sab)
      : undefined;
    this.machineId = rootMachineId(options.machineId, storage !== StorageBackend.MEMORY);
    this.embedderKernel = embedderKernel;
    this.onStateChange = options.onStateChange;
    this.descriptor = getVfsDescriptor(storage);
    const workspace = options.name ?? "waffle-workspace";
    // Allocate every backing before any Worker exists, so a failed allocation owns no Worker,
    // and return what was charged: nothing received it.
    let opfsIo: PageOpfsIo | undefined;
    let mounts: ReturnType<typeof kernelMounts>;
    const buffers = new FilesystemBuffers(reservations);
    this.filesystemBuffers = buffers;
    try {
      this.allocator = createIdentityAllocator(buffers.allocator("control"));
      this.ownerStates = createOwnerStatesBuffer(buffers.allocator("owner-states"));
      this.rootRevocation = buffers.allocator("control")(VFS_CELL_BYTES);
      this.rootIdentity = this.mintIdentity();
      // Only a named OPFS root opens at startup; a catalog workspace's row names its backend.
      opfsIo =
        storage === StorageBackend.OPFS && !options.mounts
          ? deriveOpfsWorker(options.worker)
          : undefined;
      mounts = kernelMounts(options.mounts, storage, workspace, opfsIo?.mount);
    } catch (error) {
      buffers.releaseUnpublished();
      throw error;
    }
    this.opfsIo = opfsIo;
    let worker: Worker;
    try {
      worker = createModuleWorker(options.worker ?? defaultFilesystemWorker);
    } catch (error) {
      // The kernel Worker would have owned the OPFS I/O Worker and its ports.
      opfsIo?.mount.opfsPort.close();
      opfsIo?.mount.opfsControl.close();
      stopAfterFailure(error, () => opfsIo?.stop(false));
      buffers.releaseUnpublished();
      throw error;
    }
    this.kernelWorker = worker;
    const { client, ready } = this.startupStep(() =>
      VfsWorkerHostClient.createForOwner(
        {
          mounts,
          devfsBootTimeNs: this.devfsBootTimeNs,
          ...(options.filesystemBudget?.tmpfsBytes !== undefined
            ? { tmpfsBytes: options.filesystemBudget.tmpfsBytes }
            : {}),
          ...(onBusy !== undefined ? { onBusy } : {}),
          ...(ownership?.reloadGraceMs !== undefined
            ? { reloadGraceMs: ownership.reloadGraceMs }
            : {}),
          ...(releaseHandler ? { releaseTimeoutMs } : {}),
        },
        worker,
      ),
    );
    this.host = client;
    // A startup step that throws below stops the kernel, which settles `init` with nothing left
    // to observe it; otherwise `readyPromise` reports that outcome.
    ready.catch(() => {});
    if (releaseHandler) {
      client.onReleaseRequest = (workspace, expiresAt, ended) => {
        const remainingMs = expiresAt - Date.now();
        if (remainingMs <= 0) return Promise.resolve("decline");
        return consentToRelease(releaseHandler, workspace, remainingMs, ended).then(
          () => "release" as const,
          () => "decline" as const,
        );
      };
    }
    client.onFatal = (error) => this.failOwner(error);
    this.mounts = {
      list: () => client.mounts.list(),
      mount: (spec) => this.admit(() => client.mounts.mount(spec)),
      bind: (source, at, bindOptions) =>
        this.admit(() => client.mounts.bind(source, at, bindOptions)),
      unmount: (id, unmountOptions) => this.admit(() => client.mounts.unmount(id, unmountOptions)),
    };
    const abortStartup = () => {
      // Construction aborts: nothing will own this client's readiness or its exit watch.
      ready.catch(() => {});
      client.stopExitWatch();
    };
    this.startupStep(() => onStartupStage?.(RuntimeStartupStage.Opening), abortStartup);
    const abandoned = Promise.withResolvers<never>();
    this.abandonStartup = abandoned.reject;
    const failed = (err: unknown): never => {
      const abandonment = this.abandonment;
      const mapped = abandonment
        ? abandonedStartupError(abandonment.reason)
        : normalizeError(err, this.vfs.implementation);
      this.fatal = mapped;
      const published = this._state.status !== SharedFilesystemStatus.Disposed;
      if (published)
        this._state = Object.freeze({ status: SharedFilesystemStatus.Failed, error: mapped });
      // A disposal in flight is awaiting the kernel's answer; it stops the Workers itself.
      if (!this.disposed) this.failStartup(client, err, mapped);
      // Observers run once the state and the fence are final: one may reenter, even dispose.
      if (published) reportFailure(() => this.notifyState());
      reportFailure(() => onStartupStage?.(RuntimeStartupStage.Failed, mapped));
      throw mapped;
    };
    this.readyPromise = Promise.race([ready, abandoned.promise]).then(({ rootBackend }) => {
      if (opfsIo && rootBackend !== StorageBackend.OPFS) attemptStop(opfsIo.stop);
      if (rootBackend) this.descriptor = getVfsDescriptor(rootBackend);
      // An ownership signal that abandoned the startup just after the kernel answered still wins.
      if (this.abandonment) failed(this.abandonment.reason);
      if (this.disposed) return;
      // Only persistent workspaces take the cross-tab writer lock.
      this.transitionState(
        this.vfs.persistent
          ? { status: SharedFilesystemStatus.Ready, lockGrantedAt: performance.now() }
          : { status: SharedFilesystemStatus.Ready },
      );
      onStartupStage?.(RuntimeStartupStage.Ready);
    }, failed);
    this.readyPromise.catch(() => {});
    // Only `ready()` rejects with the signal's own reason, whatever value it is. Everything inside
    // the filesystem awaits `readyPromise`, whose rejection is always the startup's Error.
    this.publicReady = this.readyPromise.catch((err: unknown) => {
      throw this.abandonment ? this.abandonment.reason : err;
    });
    this.publicReady.catch(() => {});
    this.hostOps = new HostPathWriteQueue({
      host: this.host,
      readyPromise: this.readyPromise,
      admit: (work) => this.admit(work),
      isClosed: () => this.sealed || this.ownershipLost || this.disposed,
    });
    if (ownershipSignal)
      this.startupStep(() => this.abandonStartupOn(ownershipSignal), abortStartup);
    this.authorityLanes = new AuthorityLanePool({
      allocator: this.allocator,
      ownerEpoch: this.ownerEpoch,
      host: this.host,
      embedderKernel: this.embedderKernel,
      reservations: this.reservations,
      allocateAuthorityLane: this.allocateAuthorityLane,
      releaseAuthorityLane: this.releaseAuthorityLane,
      isSealed: () => this.sealed,
      isOwnershipLost: () => this.ownershipLost,
      isLanesHandedOut: () => this.lanesHandedOut,
      isKernelStopped: () => this.kernelStopped,
      track: (pending) => this.track(pending),
      onKernelStopped: (listener) => this.onKernelStopped(listener),
    });
  }

  /**
   * A kernel that started, but whose ready reply was lost, is disposed like a ready one: disposal
   * joins it, closes it through its OPFS I/O Worker, then stops the Workers. A kernel that refused
   * startup never answers the requests already posted to it, so they reject with the startup
   * error, and its Workers stop now. A kernel that cannot be stopped still gets its shutdown
   * request at disposal, so it releases its workspace locks.
   */
  private failStartup(client: VfsWorkerHostClient, cause: unknown, mapped: Error): void {
    if (cause instanceof ReplySendError && cause.succeeded) return;
    this.startupFenced = true;
    client.fence(mapped);
    attemptStop(() => this.stopWorkers());
  }

  /**
   * A startup step after the Workers exist: a throw runs `abort`, then stops them before it
   * escapes.
   */
  private startupStep<T>(step: () => T, abort?: () => void): T {
    try {
      return step();
    } catch (error) {
      abort?.();
      stopAfterFailure(error, () => this.stopWorkers());
      // Construction throws with no instance left to retire; report an unproven stop directly.
      if (!this.kernelStopped)
        throw new FilesystemStartupStopError(error, new Error("Kernel Worker exit is unproven"));
      throw error;
    }
  }

  /** An aborted startup disposes the filesystem, cancelling a waiting workspace lock. */
  private abandonStartupOn(signal: AbortSignal): void {
    const abandon = () => {
      // A disposal already under way, from the moment its shutdown began, abandoned the startup
      // itself: its outcome stands.
      if (
        this._state.status !== SharedFilesystemStatus.Opening ||
        this.shuttingDown ||
        this.disposal
      )
        return;
      // Settle the startup with the signal's reason now: the kernel's answer may still arrive first.
      this.abandonment = { reason: signal.reason };
      this.abandonStartup(signal.reason);
      void this.retire().catch(() => {});
    };
    if (signal.aborted) {
      queueMicrotask(abandon);
      return;
    }
    signal.addEventListener("abort", abandon, { once: true });
    const detach = () => signal.removeEventListener("abort", abandon);
    this.readyPromise.then(detach, detach);
  }

  get state(): SharedFilesystemState {
    return this._state;
  }

  /** Wait for readiness. Rejects on startup failure, or with `signal.reason` on abort. */
  ready(signal?: AbortSignal): Promise<void> {
    if (!signal) return this.publicReady;
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      void this.publicReady
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", abort));
    });
  }

  /**
   * A new process identity for the caller to hand to its own process. Its lane and slot table
   * leave the runtime with it, so disposal leaves their charges to finalization.
   */
  createIdentity(): VfsIdentity {
    const identity = this.mintIdentity();
    this.reservations?.expose(identity.sab);
    this.reservations?.expose(identity.slotTable);
    for (const cell of ownCells(identity)) this.reservations?.expose(cell);
    return identity;
  }

  /** Every new identity backing comes from this runtime's ledger; a standalone facade has none. */
  private mintBackings(): VfsIdentityBackings | undefined {
    if (!this.reservations) return undefined;
    return ledgerBackings(
      this.reservations,
      this.spareLanes,
      this.spareSlotTables,
      () => !this.disposed && this.spareLanes.length < SPARE_LANES,
    );
  }

  private mintIdentity(): VfsIdentity {
    const backings = this.mintBackings();
    return allocateVfsIdentity({
      allocator: this.allocator,
      ownerEpoch: this.ownerEpoch,
      rootRevocation: this.rootRevocation,
      ownerStates: this.ownerStates,
      caller: { uid: 1000, gid: 1000, umask: 0o022 },
      ...(backings ? { backings } : {}),
      ...(this.machineId !== undefined ? { machineId: this.machineId } : {}),
    });
  }

  /**
   * A process identity whose lane stays inside the runtime, for a root the runtime adopts
   * itself. Its process's physical stop returns the lane's charge; see `releaseLanes`.
   */
  createPrivateIdentity(): VfsIdentity {
    return this.chargeLane(this.mintIdentity());
  }

  /** Record a ledger lane (and optional context slot table) under the process holding it. */
  private chargeLane(identity: VfsIdentity, chargeSlotTable = true): VfsIdentity {
    const charge = this.reservations?.charge("filesystem-root", identity.sab);
    const context =
      chargeSlotTable && this.reservations ? chargeContext(this.reservations, identity) : undefined;
    const slotTableCharge = context?.charge;
    if (!charge && !slotTableCharge) return identity;
    const charged: ChargedLanes = this.chargedLanes.get(identity.contextKey) ?? {
      lanes: new Map(),
    };
    this.pruneDetachedLanes(charged);
    if (charge) charged.lanes.set(identity.laneId, { charge });
    if (context && !charged.slotTable) {
      charged.slotTable = { charge: context.charge };
      charged.cells = context.cells;
    }
    this.chargedLanes.set(identity.contextKey, charged);
    if (this.lanesHandedOut || this.exposedContexts.has(identity.contextKey) || charged.exposed) {
      charged.exposed = true;
      charge?.expose();
      slotTableCharge?.expose();
    }
    return identity;
  }

  private laneCanRefund(context: number): boolean {
    return (
      !this.lanesHandedOut &&
      !this.exposedContexts.has(context) &&
      !this.postedContexts.has(context) &&
      !this.chargedLanes.get(context)?.exposed
    );
  }

  private pruneDetachedLanes(charged: ChargedLanes): void {
    for (const [laneId, lane] of charged.lanes) {
      if (!lane.pinned && !lane.charge.charged) charged.lanes.delete(laneId);
    }
    if (charged.slotTable && !charged.slotTable.pinned && !charged.slotTable.charge.charged) {
      charged.slotTable = undefined;
    }
  }

  /**
   * The kernel confirmed `laneId` is unmapped (or never attached it). Clear its strong pin so
   * page wrappers can be collected; lift the guest-mapping hold only when the guest itself is
   * detached (`guestStopped`), never on a kernel attach refusal alone.
   */
  private unpinLane(context: number, laneId: number, guestStopped = false): void {
    const charged = this.chargedLanes.get(context);
    if (!charged) return;
    const entry = charged.lanes.get(laneId);
    if (entry) {
      entry.pinned = undefined;
      if (guestStopped && entry.deferred) {
        entry.deferred = false;
        entry.charge.undefer();
      }
      if (guestStopped && !this.laneCanRefund(context)) charged.lanes.delete(laneId);
    }
    if (charged.lanes.size === 0 && !charged.slotTable && !charged.kernel) {
      this.chargedLanes.delete(context);
    }
  }

  /**
   * `identity`'s lane is posted to the kernel Worker now. Pin the page wrapper while the kernel
   * may still map it, and for an embedder's own Worker mark it exposed so it never refunds or
   * reuses before its receipt. A lane that never reaches the kernel, such as a command root's,
   * an exec successor whose clone was refused, or one whose post the host refuses after disposal
   * or a kernel failure, stays unpinned and the runtime's own.
   * Callers post in the same synchronous step, so `accepting` is exact.
   */
  private postingLane(identity: VfsIdentity): void {
    if (!this.host.accepting) return;
    const charged = this.chargedLanes.get(identity.contextKey);
    const entry = charged?.lanes.get(identity.laneId);
    if (entry) entry.pinned = identity.sab;
    if (charged?.slotTable) charged.slotTable.pinned = identity.slotTable;
    if (!this.embedderKernel) return;
    if (charged) charged.exposed = true;
    this.reservations?.expose(identity.sab);
    this.reservations?.expose(identity.slotTable);
    this.postedContexts.add(identity.contextKey);
  }

  /** The runtime handed its process service out: no lane is refunded before its receipt. */
  handOutLanes(): void {
    if (this.lanesHandedOut) return;
    this.lanesHandedOut = true;
    for (const context of this.chargedLanes.keys()) this.exposeProcess(context);
    this.authorityLanes.exposeAll();
    this.parks.exposeAll();
  }

  /**
   * `context`'s lanes were handed beyond the runtime, such as through the process service's
   * `transportFor` or `networkPathScope`: they, its later lanes and an exec successor's are
   * never refunded before their receipts.
   */
  exposeProcess(context: number): void {
    this.exposedContexts.add(context);
    this.parks.exposeProcess(context);
    const charged = this.chargedLanes.get(context);
    if (!charged) return;
    charged.exposed = true;
    for (const lane of charged.lanes.values()) lane.charge.expose();
    charged.slotTable?.charge.expose();
  }

  private postingPark(
    context: number,
    laneId: number,
    park: ParkKernelHold | undefined,
  ): SharedArrayBuffer | undefined {
    const exposed = this.embedderKernel || this.lanesHandedOut || this.exposedContexts.has(context);
    return this.parks.postingPark(context, laneId, park, this.host.accepting, exposed).sab;
  }

  /**
   * Record the kernel's release of `context`'s lanes. Only its success, or a proven kernel stop,
   * shows the kernel no longer maps them: a lost kernel's error proves nothing.
   */
  private kernelReleasing<T>(context: number, pending: Promise<T>): Promise<T> {
    void pending.then(
      () => this.parks.releaseForContext(context),
      () => {},
    );
    const charged = this.chargedLanes.get(context);
    if (!charged || charged.kernel) return pending;
    charged.kernel = pending.then(() => {
      charged.kernelReleased = true;
      for (const lane of charged.lanes.values()) lane.pinned = undefined;
      if (charged.slotTable) charged.slotTable.pinned = undefined;
    });
    charged.kernel.catch(() => {});
    return pending;
  }

  private releaseChargeOnKernel(charged: ChargedLanes | undefined, refund: () => void): void {
    if (!charged) return;
    if (this.kernelStopped || charged.kernelReleased) return refund();
    const exited = () => this.kernelRetirement.promise.then(refund);
    if (charged.kernel) void charged.kernel.then(refund, exited);
    else void exited();
  }

  /**
   * Every Worker that held `identity`'s process lanes, primary and thread lanes alike, has
   * physically stopped. Return their charges once the kernel has also let go of them, instead
   * of waiting for a finalization callback that may never run: when its release of the context
   * succeeds, or once it is proven stopped. Otherwise the lanes keep their charges until
   * disposal or their receipts. The root lane lives as long as the runtime; disposal returns it.
   */
  private deferLane(entry: ChargedLane | undefined): void {
    if (!entry) return;
    entry.deferred = true;
    entry.charge.defer();
  }

  releaseLanes(identity: Pick<VfsIdentity, "contextKey">, unmapped = true): void {
    if (identity.contextKey === this.rootIdentity.contextKey) return;
    const charged = this.chargedLanes.get(identity.contextKey);
    this.chargedLanes.delete(identity.contextKey);
    const exposed = this.exposedContexts.delete(identity.contextKey);
    const posted = this.postedContexts.delete(identity.contextKey);
    if (!unmapped) {
      // Unproven exit: keep lanes and slot table in debt across disposal and wrapper collection,
      // and the filesystem-wide buffers too, which that Worker also maps.
      for (const lane of charged?.lanes.values() ?? []) lane.charge.unproven();
      charged?.slotTable?.charge.unproven();
      this.filesystemBuffers.unproven();
      return;
    }
    if (!charged) return;
    if (this.lanesHandedOut || exposed || posted || charged.exposed) {
      // Guest exit is proven, but an external wrapper may still exist: lift the guest hold so
      // collection (or immediate refund if already collected) retires it without registering a
      // kernel-retirement reaction.
      for (const lane of charged.lanes.values()) lane.charge.undefer();
      charged.slotTable?.charge.undefer();
      // An embedder kernel received the lane and slot table, never the cells: unless the
      // identity itself was handed out, which exposed them, they return now.
      for (const cell of charged.cells ?? []) cell.release();
      return;
    }
    this.releaseChargeOnKernel(charged, () => {
      for (const lane of charged.lanes.values()) lane.charge.release();
      charged.slotTable?.charge.release();
    });
  }

  /**
   * Connect a guest client to `identity`'s lane. Connecting the same identity again replaces
   * the previous connection: the kernel retires and interrupts the previous attachment, joins
   * its active request, and only then acknowledges the replacement so the new guest does not
   * publish before handoff completes. The caller must ensure the previous client is gone
   * first — closing its port alone does not cancel an async JS call sharing the same lane.
   */
  connect(identity: VfsIdentity, park?: ParkKernelHold): VfsConnection {
    if (this.disposed || isVfsIdentityRevoked(identity)) {
      park?.release();
      throw new FilesystemError(11, "Filesystem is revoked or disposed");
    }
    if (identity.contextKey !== this.rootIdentity.contextKey) {
      const charged = this.chargedLanes.get(identity.contextKey);
      this.deferLane(charged?.lanes.get(identity.laneId));
      this.deferLane(charged?.slotTable);
    }
    const staged = this.stagedPorts.get(identity.laneId);
    if (staged) {
      park?.release();
      this.stagedPorts.delete(identity.laneId);
      return { ...identity, port: staged, attachGeneration: laneTargetGeneration(identity.sab) };
    }
    const channel = new MessageChannelConstructor();
    const attachGeneration = beginLaneAttach(identity.sab);
    this.lanes.set(identity.laneId, identity);
    const { sab: parkSab, replaced: previousPark } = this.parks.postingPark(
      identity.contextKey,
      identity.laneId,
      park,
      this.host.accepting,
      this.embedderKernel || this.lanesHandedOut || this.exposedContexts.has(identity.contextKey),
    );
    if (this.ownershipLost) wakeVfsLaneLost(identity, this.parks.viewFor(identity.laneId));
    this.postingLane(identity);
    const attach = this.host.attachGuestLane(
      identity.laneId,
      identity.contextKey,
      identity.sab,
      channel.port1,
      identity.caller,
      attachGeneration,
      identity.slotTable,
      parkSab,
    );
    this.parks.bindGuestAttach(attach, identity.laneId, park, previousPark, (error) => {
      const releasable = this.canReleaseRefusedAttach(error);
      if (laneTargetGeneration(identity.sab) !== attachGeneration) return releasable;
      revokeVfsIdentity(identity);
      this.parks.wakeLane(identity.laneId);
      if (!releasable) return false;
      this.lanes.delete(identity.laneId);
      this.unpinLane(identity.contextKey, identity.laneId);
      return true;
    });
    return { ...identity, port: channel.port2, attachGeneration };
  }

  setTtyTable(context: number, buffer: SharedArrayBuffer | null): void {
    if (this.disposed) return;
    if (buffer && !this.stampedTtyTables.has(buffer)) {
      stampTtyTableBootTimeOnce(buffer, this.devfsBootTimeNs);
      this.stampedTtyTables.add(buffer);
    }
    void this.host.setTtyTable(context, buffer).catch(() => {});
  }

  initProcessCwd(
    identity: VfsIdentity,
    cwd: string,
  ): Promise<{ readonly commit: () => Promise<void>; readonly rollback: () => Promise<void> }> {
    if (this.disposed || isVfsIdentityRevoked(identity)) {
      return Promise.reject(new FilesystemError(11, "Filesystem is revoked or disposed"));
    }
    return initProcessCwdOnHost(this.host, identity, cwd, () => this.disposed);
  }

  /**
   * Exec admission: mint the successor's identity with a lane from this page's reservation,
   * clone the kept kernel fds into its staged record, and attach its lane. The lane belongs to
   * the page, not the source image. A failure undoes every step before it rejects.
   */
  async stageSuccessor(
    source: VfsIdentity,
    keptFds: readonly number[],
    cwd?: string,
    keptIncarnations?: readonly number[],
    park?: ParkKernelHold,
    targets?: readonly number[],
  ): Promise<StagedSuccessor> {
    if (this.disposed || isVfsIdentityRevoked(source)) {
      park?.release();
      throw new FilesystemError(11, "Filesystem is revoked or disposed");
    }
    const backings = this.mintBackings();
    let identity: VfsIdentity;
    try {
      identity = this.chargeLane(createProcessVfsIdentity(source, backings));
    } catch (error) {
      park?.release();
      throw error;
    }
    // Exec admits a new transport, but under the same pid and over the same process directory,
    // which an embedder that held the source can still reach: exposure carries over.
    if (this.exposedContexts.has(source.contextKey)) this.exposeProcess(identity.contextKey);
    const channel = new MessageChannelConstructor();
    this.lanes.set(identity.laneId, identity);
    this.stagedPorts.set(identity.laneId, channel.port2);
    let attaching = false;
    const rollback = async () => {
      revokeVfsIdentity(identity);
      // A lane no image connected to is reachable only from here and the kernel's released view.
      const unclaimed = this.stagedPorts.has(identity.laneId);
      this.dropStagedPort(identity.laneId);
      if (!attaching) {
        channel.port1.close();
        park?.release();
      }
      // Tracked like a reap, so `drain` joins it; the lane stays ours until the kernel confirms.
      await this.released(
        this.track(
          this.kernelReleasing(identity.contextKey, this.host.exitProcess(identity.contextKey)),
        ),
      );
      this.lanes.delete(identity.laneId);
      if (unclaimed) this.spareLane(identity);
    };
    try {
      const kernelFds = keptFds.length
        ? await this.host.spawnFds(
            source.contextKey,
            identity.contextKey,
            keptFds,
            keptIncarnations,
            targets,
          )
        : [];
      attaching = true;
      const attachGeneration = beginLaneAttach(identity.sab);
      const parkSab = this.postingPark(identity.contextKey, identity.laneId, park);
      this.postingLane(identity);
      const attached = await this.host.attachSpawnedLane(
        identity.laneId,
        identity.contextKey,
        identity.sab,
        channel.port1,
        keptFds.length ? "adopt" : "create",
        source.contextKey,
        source.caller,
        attachGeneration,
        identity.slotTable,
        undefined,
        cwd,
        parkSab,
      );
      if (this.ownershipLost) wakeVfsLaneLost(identity, this.parks.viewFor(identity.laneId));
      const publish = () =>
        void this.track(this.host.publishProcess(identity.contextKey)).catch(() => {});
      return {
        identity,
        kernelFds,
        ...(attached !== undefined ? { stagedCwd: attached.stagedCwd } : {}),
        publish,
        rollback,
      };
    } catch (error) {
      // The exec caller sees the kernel's errno, converted at this boundary.
      const refusal = isVfsErrnoError(error)
        ? new FilesystemError(fsErrno(error), error.message)
        : error;
      await rollback().catch((cleanup: unknown) => {
        throw new RollbackError(refusal, cleanup);
      });
      throw refusal;
    }
  }

  /**
   * Page receipt of a spawned child: mint its identity around the context the process owner
   * issued, with a lane from this page's reservation, and attach it. `cloned` adopts the
   * record SPAWN_FDS left pending; otherwise the kernel creates it from `parentCaller`. A
   * failure releases the lane and exits the context before it rejects, or rejects with
   * `RollbackError` when that exit failed.
   */
  async attachSpawned(
    template: VfsIdentity,
    child: SpawnedFilesystem,
    park?: ParkKernelHold,
  ): Promise<StagedSuccessor> {
    let identity: VfsIdentity;
    try {
      if (this.disposed || isVfsTemplateRevoked(template))
        throw new FilesystemError(11, "Filesystem is revoked or disposed");
      const backings = this.mintBackings();
      identity = this.chargeLane(
        createSpawnedVfsIdentity(template, child.contextKey, child.parentCaller, backings),
      );
    } catch (error) {
      park?.release();
      await this.exitSpawned(child.contextKey, child.retiresChildContextKey).catch(
        (cleanup: unknown) => {
          throw new RollbackError(error, cleanup);
        },
      );
      throw error;
    }
    const channel = new MessageChannelConstructor();
    this.lanes.set(identity.laneId, identity);
    this.stagedPorts.set(identity.laneId, channel.port2);
    let attaching = false;
    const rollback = async (spare = true) => {
      revokeVfsIdentity(identity);
      const unclaimed = this.stagedPorts.has(identity.laneId);
      this.dropStagedPort(identity.laneId);
      if (!attaching) {
        channel.port1.close();
        park?.release();
      }
      await this.exitSpawned(identity.contextKey, child.retiresChildContextKey);
      this.lanes.delete(identity.laneId);
      if (unclaimed && spare) this.spareLane(identity);
    };
    try {
      attaching = true;
      const attachGeneration = beginLaneAttach(identity.sab);
      const parkSab = this.postingPark(identity.contextKey, identity.laneId, park);
      this.postingLane(identity);
      await this.host.attachSpawnedLane(
        identity.laneId,
        identity.contextKey,
        identity.sab,
        channel.port1,
        child.cloned ? "adopt" : "create",
        child.parentContextKey,
        child.parentCaller,
        attachGeneration,
        identity.slotTable,
        child.retiresChildContextKey,
        child.cwd,
        parkSab,
        child.task,
      );
      if (this.ownershipLost) wakeVfsLaneLost(identity, this.parks.viewFor(identity.laneId));
      const publish = () =>
        void this.track(this.host.publishProcess(identity.contextKey)).catch(() => {});
      return { identity, kernelFds: [], publish, rollback };
    } catch (error) {
      const refusal = isVfsErrnoError(error)
        ? new FilesystemError(fsErrno(error), error.message)
        : error;
      await rollback().catch((cleanup: unknown) => {
        throw new RollbackError(refusal, cleanup);
      });
      throw refusal;
    }
  }

  /** Exit a spawned context the page took over; tracked like a reap, so `drain` joins it. */
  exitSpawned(context: number, retiresChildContextKey?: bigint): Promise<void> {
    if (this.kernelHalted) return Promise.resolve();
    return this.released(
      this.track(
        this.kernelReleasing(context, this.host.exitProcess(context, retiresChildContextKey)),
      ),
    );
  }

  /**
   * The process owner's authority lane. Its id comes from the runtime identity allocator, so no
   * guest lane can collide with it, and its 68 KiB are charged as owner control memory. It is
   * woken on loss and `stopped` is registered before the kernel admits it, so a loss at any point
   * reaches the owner. Only the kernel's own refusal, or proof the request was never sent, proves
   * it holds nothing under the lane's id: the lane is then woken as lost and `stopped` runs at
   * once. Otherwise `stopped` runs only once the kernel Worker's exit is proven. The lane retires
   * by the rule at `retireAuthorityLane`.
   */
  openSpawnLane(stopped: () => void): SpawnLane {
    return this.authorityLanes.open(stopped);
  }

  fenceSpawnLane(laneId: number): Promise<boolean> {
    return this.authorityLanes.fence(laneId);
  }

  releaseSpawnLane(laneId: number): void {
    this.authorityLanes.release(laneId);
  }

  /** Returns whether the listener was still registered, so it ran here or will run at stop. */
  private onKernelStopped(listener: () => void): () => boolean {
    return this.parks.onKernelStopped(this.kernelStopped, listener);
  }

  /**
   * Keep a rolled-back backing for the next one only when it was never posted to the kernel or
   * the kernel confirmed release / physically stopped. Otherwise hold its charge until witness
   * without zeroing or pooling a potentially still-mapped buffer (I13).
   */
  private recycleOrRelease(
    pool: SharedArrayBuffer[],
    sab: SharedArrayBuffer,
    posted: boolean,
    charged: ChargedLanes | undefined,
    refund: () => void,
  ): void {
    if (!posted) {
      if (pool.length < SPARE_LANES) {
        new Uint8Array(sab).fill(0);
        pool.push(sab);
        return;
      }
      refund();
      return;
    }
    if ((this.kernelStopped || Boolean(charged?.kernelReleased)) && pool.length < SPARE_LANES) {
      new Uint8Array(sab).fill(0);
      pool.push(sab);
      return;
    }
    this.releaseChargeOnKernel(charged, refund);
  }

  private spareLane(identity: VfsIdentity): void {
    // A rollback that settles after disposal began must not refill the emptied pool.
    if (!this.allocateLane || this.disposed) return;
    // An exposed lane may still be reachable from a handle outside the runtime: never reuse it.
    if (!this.laneCanRefund(identity.contextKey)) {
      this.releaseLanes(identity);
      return;
    }
    // No Worker ever held an unclaimed lane, so one the pool cannot keep returns at once.
    if (this.spareLanes.length >= SPARE_LANES && this.spareSlotTables.length >= SPARE_LANES) {
      this.releaseLanes(identity);
      return;
    }
    // A spare belongs to the next identity that takes it; this context had no other lane. Its cells
    // are never reused, and no image received them.
    for (const cell of ownCells(identity)) this.reservations?.release("filesystem-cell", cell);
    const charged = this.chargedLanes.get(identity.contextKey);
    this.chargedLanes.delete(identity.contextKey);
    const lanePosted = Boolean(charged?.lanes.get(identity.laneId)?.pinned);
    const slotTablePosted = Boolean(charged?.slotTable?.pinned);
    this.recycleOrRelease(this.spareLanes, identity.sab, lanePosted, charged, () => {
      for (const lane of charged?.lanes.values() ?? []) lane.charge.release();
    });
    this.recycleOrRelease(
      this.spareSlotTables,
      identity.slotTable,
      slotTablePosted,
      charged,
      () => {
        charged?.slotTable?.charge.release();
      },
    );
  }

  private dropStagedPort(laneId: number): void {
    this.stagedPorts.get(laneId)?.close();
    this.stagedPorts.delete(laneId);
  }

  connectSibling(identity: VfsIdentity, park?: ParkKernelHold): VfsConnection {
    if (this.disposed || isVfsIdentityRevoked(identity)) {
      park?.release();
      throw new FilesystemError(11, "Filesystem is revoked or disposed");
    }
    let sibling: VfsIdentity;
    try {
      sibling = this.chargeLane(createSiblingVfsIdentity(identity, this.allocateLane), false);
    } catch (error) {
      park?.release();
      throw error;
    }
    if (sibling.contextKey !== this.rootIdentity.contextKey) {
      const charged = this.chargedLanes.get(sibling.contextKey);
      this.deferLane(charged?.lanes.get(sibling.laneId));
      this.deferLane(charged?.slotTable);
    }
    this.siblingLanes.add(identity.contextKey, sibling);
    const channel = new MessageChannelConstructor();
    const attachGeneration = beginLaneAttach(sibling.sab);
    const parkSab = this.postingPark(sibling.contextKey, sibling.laneId, park);
    if (this.ownershipLost) wakeVfsLaneLost(sibling, this.parks.viewFor(sibling.laneId));
    this.postingLane(sibling);
    const attach = this.host.attachGuestLane(
      sibling.laneId,
      sibling.contextKey,
      sibling.sab,
      channel.port1,
      sibling.caller,
      attachGeneration,
      sibling.slotTable,
      parkSab,
    );
    this.parks.bindSiblingAttach(attach, sibling.laneId, park, (error) => {
      const releasable = this.canReleaseRefusedAttach(error);
      if (laneTargetGeneration(sibling.sab) !== attachGeneration) return releasable;
      this.siblingLanes.forget(sibling);
      wakeVfsLaneLost(sibling, this.parks.viewFor(sibling.laneId));
      if (!releasable) return false;
      this.unpinLane(sibling.contextKey, sibling.laneId);
      return true;
    });
    return { ...sibling, port: channel.port2, attachGeneration };
  }

  detachSibling(sibling: VfsIdentity): void {
    const lane = this.siblingLanes.forget(sibling) ?? sibling;
    wakeVfsLaneLost(lane, this.parks.viewFor(lane.laneId));
    const detach = this.track(this.host.detachGuestLane(lane.laneId, { releasePin: true }));
    void detach.then(
      () => {
        this.unpinLane(lane.contextKey, lane.laneId, true);
        this.parks.releaseForLane(lane.laneId);
      },
      () => {},
    );
  }

  fork(): VfsConnection {
    return this.connect(this.createIdentity());
  }

  revoke(identity: VfsIdentity): void {
    revokeVfsIdentity(identity);
    this.parks.wakeLane(identity.laneId);
    this.siblingLanes.wakeContext(identity.contextKey, this.parks);
    // Logical revocation fences RPCs without proving direct-plane I/O stopped (I1).
    void this.track(this.host.detachGuestLane(identity.laneId, { releasePin: false })).catch(
      () => {},
    );
  }

  reap(identity: VfsIdentity): void {
    void this.reapProcess(identity).catch(() => {});
  }

  /**
   * Reap `identity` and resolve once the kernel has released its process and lanes. A kernel
   * that never started or is gone has nothing to wait on, as in `quiesce`.
   */
  reapProcess(identity: VfsIdentity): Promise<void> {
    reapVfsIdentity(identity);
    this.parks.wakeLane(identity.laneId);
    this.siblingLanes.takeAll(identity.contextKey, this.parks);
    this.lanes.delete(identity.laneId);
    this.dropStagedPort(identity.laneId);
    const exit = this.kernelReleasing(
      identity.contextKey,
      this.host.exitProcess(identity.contextKey),
    );
    const tracked = this.track(exit);
    void tracked.catch(() => {});
    if (
      this.ownershipLost ||
      this._state.status !== SharedFilesystemStatus.Ready ||
      this.kernelHalted
    )
      return Promise.resolve();
    return this.released(tracked);
  }

  /**
   * Revoke, join admitted filesystem sections, then release the kernel lane and process. A
   * kernel that never started or is gone has nothing to release; any other failure rejects.
   */
  async quiesce(identity: VfsIdentity): Promise<void> {
    const siblings = this.siblingLanes.takeAll(identity.contextKey, this.parks);
    await waitForVfsQuiescence(identity);
    this.lanes.delete(identity.laneId);
    this.dropStagedPort(identity.laneId);
    if (this.ownershipLost || this._state.status !== SharedFilesystemStatus.Ready) return;
    const detach = async () => {
      await Promise.all(
        Array.from(siblings, (sibling) =>
          this.host.detachGuestLane(sibling.laneId, { releasePin: true }),
        ),
      );
      await this.host.detachGuestLane(identity.laneId, { releasePin: true });
      await this.host.exitProcess(identity.contextKey);
    };
    await this.released(this.kernelReleasing(identity.contextKey, detach()));
  }

  /** A release the lost or stopped kernel can no longer answer is already complete. */
  private async released(pending: Promise<void>): Promise<void> {
    try {
      await pending;
    } catch (error) {
      if (this.ownershipLost || error instanceof VfsOwnerLostError) return;
      if (isVfsErrnoError(error) && error.errno === Errno.EBADF) return;
      throw error;
    }
  }

  /**
   * Seal admission. Shutdown already ended every wait only disposal ends, such as a workspace lock
   * at startup or in an admitted `mounts.mount`, so the drain that follows never joins one.
   */
  beginRuntimeDispose(): void {
    this.cancelUnsentStartup();
    this.beginShutdown();
    this.sealed = true;
    Atomics.store(new Int32Array(this.rootRevocation), REVOCATION_WORD, RevocationState.REVOKED);
    this.stopWatches();
  }

  /** An owned kernel awaiting admission has received no backing and need not answer shutdown. */
  cancelUnsentStartup(): void {
    this.host.cancelUnsentStartup();
  }

  stopWatches(): void {
    for (const stop of Array.from(this.activeWatches)) stop();
    this.activeWatches.clear();
  }

  /**
   * The runtime around this filesystem failed before it existed: stop its Workers now, as a failed
   * startup does. One that cannot be stopped throws a `FilesystemStartupStopError` holding
   * `failure`, and the runtime keeps its charges and guard. No runtime disposal will follow, so
   * this starts the filesystem's own: a kernel that did not stop still gets its shutdown request,
   * releases its workspace locks, and once it answers or its shutdown deadline passes, the stop is
   * tried again.
   */
  abandon(failure: unknown): void {
    try {
      stopAfterFailure(failure, () => this.stopWorkers());
    } finally {
      void this.retire().catch(() => {});
    }
  }

  /** Dispose, reporting an unproven kernel exit once it is overdue. A later call joins again. */
  dispose(): Promise<void> {
    return this.boundedByKernelExit(this.retire());
  }

  /** The whole disposal, which waits as long as the kernel's exit proof can still come. */
  retire(): Promise<void> {
    if (this.disposal) return this.disposal;
    // Claim disposal before it calls out: a reentrant `dispose()`, such as from an abort that a
    // kernel request fired synchronously, joins this one instead of starting a second.
    const disposal = Promise.withResolvers<void>();
    this.disposal = disposal.promise;
    disposal.resolve(this.performDispose());
    return disposal.promise;
  }

  /**
   * `pending`, or a rejection once the kernel's exit has been unproven for `KERNEL_EXIT_WAIT_MS`
   * since the later of its stop request and the wait's first call. Charges, the page guard and
   * `pending` itself stay as they are: only the callers stop waiting. Calls share one promise
   * until that rejection; a call after it waits again with a fresh bound.
   */
  boundedByKernelExit<T>(pending: Promise<T>): Promise<T> {
    return this.exitDeadline.wait(pending);
  }

  private async performDispose(): Promise<void> {
    this.disposed = true;
    this.exposedContexts.clear();
    this.postedContexts.clear();
    // A kernel awaiting admission is not asked anything, so no deadline runs on it.
    this.cancelUnsentStartup();
    this.beginShutdown();
    const shutdown = async () => {
      this.beginRuntimeDispose();
      await this.kernelAnswer(this.disposeKernel());
    };
    const outcome =
      this.disposalShutdown ??
      (this.disposalShutdown = await shutdown().then(
        () => ({ failed: false as const }),
        (error: unknown) => ({ failed: true as const, error }),
      ));
    // The Workers stop whatever the kernel answered; a failed stop outranks the answer.
    try {
      await this.stopWorkers();
      this.clearLanes();
    } catch (stop) {
      if (this.kernelStopFailed) this.disposal = undefined;
      throw this.shutdownTracker.unstoppedAfterLoss(stop);
    } finally {
      // A disposal that stopped waiting on the kernel leaves no one to settle its startup.
      this.abandonStartup(new Error("Filesystem was disposed before its startup settled"));
      this.transitionState({ status: SharedFilesystemStatus.Disposed });
    }
    if (outcome.failed) throw outcome.error;
    // A kernel disposal failed may have answered nothing: its loss is the result.
    if (this.shutdownTracker.loss) throw this.shutdownTracker.loss;
  }

  /** Once the kernel Worker has stopped, the disposed facade keeps no guest lanes or staged ports. */
  private clearLanes(): void {
    for (const port of this.stagedPorts.values()) port.close();
    this.stagedPorts.clear();
    this.lanes.clear();
    this.siblingLanes.clear();
  }

  beginShutdown(): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    const host = this.host as VfsWorkerHostClient | undefined;
    if (!host || this.skipKernelShutdown || this.ownershipLost) return;
    const arm = () =>
      this.shutdownTracker.arm(!this.skipKernelShutdown && !this.ownershipLost, (loss) =>
        this.host.fail(loss),
      );
    host.onKernelWait = (awaiting, answered) => {
      if (answered) this.shutdownTracker.clear();
      if (awaiting > 0) arm();
    };
    if (host.awaiting > 0) arm();
    try {
      void host.endParkedWaits().catch(() => {});
    } catch (lost) {
      this.shutdownTracker.loss = lost as VfsOwnerLostError;
    }
  }

  private async disposeKernel(): Promise<void> {
    // Admitted operations wait for startup. A persistent startup still waiting on its
    // workspace lock is cancelled by the kernel's disposal first, or joining them never ends.
    const abandoned = this.startupPending() ? this.host.dispose() : undefined;
    await this.joinAdmitted();
    // A lost owner or a terminated kernel cannot be asked; a refused startup's live kernel can.
    if (abandoned) await abandoned;
    else if (!this.skipKernelShutdown && !this.ownershipLost) await this.host.dispose();
  }

  /**
   * Wait for the kernel, unless it waits on the page to confirm an OPFS Worker stop it asked
   * for and that threw. Retry that stop once then: a retry that throws again ends the wait,
   * because the kernel would never answer.
   */
  private async kernelAnswer(pending: Promise<void>): Promise<void> {
    const io = this.opfsIo;
    if (!io) return pending;
    pending.catch(() => {});
    const answered = await Promise.race([
      pending.then(() => true),
      io.retireFailed.then(() => false),
    ]);
    if (answered) return;
    void io.stop()?.catch(() => {});
    await pending;
  }

  private startupPending(): boolean {
    return (
      this.vfs.persistent &&
      this._state.status === SharedFilesystemStatus.Opening &&
      !this.skipKernelShutdown
    );
  }

  /**
   * The facade created the Workers, so it terminates them. Each is terminated once; a terminate
   * that throws is tried again on the next call.
   */
  private stopWorkers(): void | Promise<void> {
    if (this.kernelStopped) return;
    if (this.kernelExit) return this.kernelExit;
    if (this.opfsStopAttempt) return this.opfsStopAttempt;
    // A failed or unproven OPFS stop leaves the kernel, and the workspace lock it holds, alive
    // (#911): the I/O Worker may still hold the workspace's handles.
    const opfsExit = this.opfsIo?.stop();
    if (opfsExit) return this.awaitOpfsThenStopKernel(opfsExit);
    return this.stopKernel();
  }

  private awaitOpfsThenStopKernel(opfsExit: Promise<void>): Promise<void> {
    this.exitDeadline.start();
    const attempt = opfsExit.then(
      () => this.stopKernelAfterOpfs(),
      (error: unknown) => {
        this.opfsStopUnproven = true;
        this.exitDeadline.settled();
        throw error;
      },
    );
    this.opfsStopAttempt = attempt;
    const clear = () => {
      if (this.opfsStopAttempt === attempt) this.opfsStopAttempt = undefined;
    };
    attempt.then(clear, clear);
    return attempt;
  }

  private stopKernelAfterOpfs(): void | Promise<void> {
    try {
      return this.stopKernel();
    } catch (error) {
      this.exitDeadline.pause();
      throw error;
    }
  }

  private stopKernel(): void | Promise<void> {
    if (this.kernelStopped) return;
    if (this.kernelExit) return this.kernelExit;
    unprovenKernelStops.add(this);
    // A terminated kernel answers nothing more; its exit proof has its own bound.
    this.shutdownTracker.clear();
    const host: VfsWorkerHostClient | undefined = this.host;
    let proof: void | Promise<void>;
    try {
      proof = host ? host.stopOwnedWorker() : this.kernelWorker.terminate();
    } catch (error) {
      this.kernelStopFailed = true;
      throw error;
    }
    this.kernelStopFailed = false;
    // Its stop is this page's own doing, not a loss. No reply is awaited now: a request in flight,
    // such as an authority lane's admission, settles. Startup may have failed before a client.
    host?.stopped(this.fatal ?? new VfsOwnerLostError("filesystem kernel stopped"));
    if (!proof) {
      this.finishKernelStop();
      return;
    }
    this.kernelExit = this.parks.bindKernelExit(proof, () => this.finishKernelStop());
    const deadline = this.exitDeadline;
    deadline.start();
    const settled = () => deadline.settled();
    this.kernelExit.then(settled, settled);
    return this.kernelExit;
  }

  private finishKernelStop(): void {
    this.kernelStopped = true;
    this.kernelRetirement.resolve();
    this.spareLanes.length = 0;
    this.spareSlotTables.length = 0;
    // Keep non-root charge handles (unpinned) so a late guest exit proof can still refund them.
    this.chargedLanes.delete(this.rootIdentity.contextKey);
    for (const charged of this.chargedLanes.values()) {
      for (const lane of charged.lanes.values()) lane.pinned = undefined;
      if (charged.slotTable) charged.slotTable.pinned = undefined;
    }
    this.parks.releaseAll();
    // The stopped kernel maps nothing: each pipe it still mapped returns to its server.
    for (const pipeId of Array.from(this.kernelPipes.keys())) this.kernelUnmapped(pipeId);
    unprovenKernelStops.delete(this);
    this.kernelExited();
    this.exitDeadline.settled();
  }

  /** The kernel's exit is proven: no record an authority lane cloned is live any more. */
  private kernelExited(): void {
    this.parks.notifyKernelExited();
    this.authorityLanes?.onKernelExited();
  }

  /**
   * The kernel was terminated: it answers no request any more, even while its exit is unproven.
   * Only `kernelStopped` lets backing go.
   */
  private get kernelHalted(): boolean {
    return this.kernelStopped || this.kernelExit !== undefined;
  }
  private canReleaseRefusedAttach(error: unknown): boolean {
    return isCleanAttachRefusal(error, this.disposed || this.kernelHalted || this.ownershipLost);
  }

  /**
   * True when disposal must not send shutdown RPCs to the kernel: the kernel is already halted,
   * or OPFS I/O termination is awaiting/lacking exit proof (#911).
   */
  private get skipKernelShutdown(): boolean {
    return this.kernelHalted || this.opfsStopAttempt !== undefined || this.opfsStopUnproven;
  }

  /** Whether the kernel's exit is proven and the OPFS I/O Worker stopped. */
  get stopped(): boolean {
    return this.kernelStopped;
  }

  /** Whether the last kernel native terminate threw and disposal may retry stopping it. */
  get kernelStopFailure(): boolean {
    return this.kernelStopFailed;
  }

  /**
   * Terminal failure of the kernel Worker or its OPFS I/O Worker, or a workspace taken over by
   * another owner: latch it, wake every guest lane (primary and thread lanes), end host
   * watches and report the loss once.
   */
  private failOwner(error: Error): void {
    if (this.ownershipLost) return;
    this.ownershipLost = true;
    this.fatal ??= error;
    Atomics.store(new Int32Array(this.rootRevocation), REVOCATION_WORD, RevocationState.REVOKED);
    wakeVfsLaneLost(this.rootIdentity);
    for (const lane of this.lanes.values()) wakeVfsLaneLost(lane);
    this.siblingLanes.wakeAllLost();
    this.authorityLanes.wakeAllLost();
    this.parks.wakeAllAndNotifyLost();
    this.stopWatches();
    attemptStop(() => this.stopWorkers());
    if (!this.disposed) this.transitionState({ status: SharedFilesystemStatus.Failed, error });
    this.onOwnershipLost?.();
  }

  /** Run one host operation under admission: refused once sealed, joined by `drain`. */
  private admit<T>(operation: () => Promise<T>): Promise<T> {
    if (this.sealed) return Promise.reject(new FilesystemError(11, "Filesystem is disposed"));
    return this.track(operation());
  }

  private track<T>(pending: Promise<T>): Promise<T> {
    this.admitted.add(pending);
    const settle = () => this.admitted.delete(pending);
    pending.then(settle, settle);
    return pending;
  }

  private async joinAdmitted(): Promise<void> {
    while (this.admitted.size > 0) await Promise.allSettled(Array.from(this.admitted));
  }

  async readText(path: string, options: ReadFileOptions = {}): Promise<string | undefined> {
    const bytes = await this.readFile(path, options);
    return bytes === undefined ? undefined : textDecoder.decode(bytes);
  }

  /** Number of currently pinned executable leases held by this page facade. */
  get activeExecutableLeaseCount(): number {
    return this.hostOps.activeExecutableLeaseCount;
  }

  /** Internal observer for `ExecutableBindingStore` trusted host-write notifications. */
  setHostWriteObserver(observer: HostWriteObserver | undefined): void {
    this.hostOps.setHostWriteObserver(observer);
  }

  /** Internal inspection of an already-queued trusted host write at `path`. */
  inFlightHostWrite(
    path: string,
  ):
    | { readonly id: number; readonly promise: Promise<HostFileIdentityRevision | undefined> }
    | undefined {
    return this.hostOps.inFlightHostWrite(path);
  }

  /**
   * Write and commit durably. Resolves only with a real durable commit receipt; a volatile
   * mount such as tmpfs cannot earn one, so the write rejects with `DurableWriteError`.
   */
  writeFileDurable(
    path: string,
    content: Uint8Array | string,
    options?: WriteFileOptions,
  ): Promise<DurableWriteReceipt> {
    return this.hostOps.writeFileDurable(path, content, options);
  }

  flush(_path?: string): Promise<void> {
    return this.hostOps.flush();
  }

  /** Every mount's commit or volatile barrier (Spec §12 `filesystem.sync`). */
  sync(): Promise<readonly SyncResult[]> {
    return this.hostOps.sync();
  }

  /** A root capability served by the kernel Worker (Spec §12 `filesystem.root`). */
  root(path: BytePath, options?: RootOptions): Promise<RootedFilesystem> {
    return this.hostOps.root(path, options);
  }

  reconcile(volume: VolumeId, operation: OperationId): Promise<ReconcileResult> {
    return this.hostOps.reconcile(volume, operation);
  }

  /** Scoped RuntimeView port for an owner-issued root (Spec §12 `createViewPort`). */
  createViewPort(grants: RuntimeViewGrants): MessagePort {
    if (this.sealed || this.ownershipLost) {
      throw new FilesystemError(11, "Filesystem is revoked or disposed");
    }
    return this.host.createViewPort(grants);
  }

  /**
   * Barrier: startup, every admitted host operation, then the kernel's join of every admitted
   * host and guest request.
   */
  async drain(): Promise<void> {
    await this.readyPromise;
    await this.joinAdmitted();
    if (!this.ownershipLost) await this.host.drain();
  }

  /**
   * Runtime disposal's barrier. A startup failure or a readiness error was already reported by
   * `ready()`, and a lost owner by the state change, so neither is reported again. A kernel that
   * failed startup or was lost has nothing left to join; one still running is joined.
   */
  async drainForDisposal(): Promise<void> {
    await this.readyPromise.catch(() => {});
    await this.joinAdmitted();
    // A filesystem already disposing, as an aborted startup's does, drains in that disposal; the
    // runtime's `dispose()` joins it.
    if (this.startupFenced || this.ownershipLost || this.disposal) return;
    try {
      await this.host.drain();
    } catch (error) {
      if (!this.ownershipLost) throw error;
    }
  }

  stat(path: string, options: StatOptions = {}): Promise<PathStat | undefined> {
    return this.admit(() =>
      statFileOnHost(this.host, this.readyPromise, path, options.follow ?? true),
    );
  }

  lookup(path: string): Promise<Entry | undefined> {
    return this.admit(() => lookupPathOnHost(this.host, this.readyPromise, path));
  }

  /** Walk the path in the kernel; lexical `..` cancellation is not resolution. */
  resolvePath(path: string): Promise<ResolvedEntry | undefined> {
    return this.admit(() => resolvePathOnHost(this.host, this.readyPromise, path));
  }

  /** Internal VFS-owned executable lease acquisition for `ExecutableRegistry`. Never exposed publicly. */
  acquireExecutableLease(
    path: string,
    cwd?: ExecutableCwdContext,
    signal?: AbortSignal,
  ): Promise<HostAcquiredExecutableLease | undefined> {
    return this.hostOps.acquireExecutableLease(path, cwd, signal);
  }

  /** Internal VFS-owned executable lease full-payload read. Never exposed publicly. */
  readExecutableLease(leaseId: number, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
    return this.hostOps.readExecutableLease(leaseId, maxBytes);
  }

  /** Internal VFS-owned executable lease release (idempotent). Never exposed publicly. */
  releaseExecutableLease(leaseId: number): Promise<void> {
    return this.hostOps.releaseExecutableLease(leaseId);
  }

  /** Internal VFS-owned unpinned executable probe for `exec_access`. Never exposed publicly. */
  probeExecutable(
    path: string,
    cwd?: ExecutableCwdContext,
  ): Promise<HostExecutableProbe | undefined> {
    return this.hostOps.probeExecutable(path, cwd);
  }

  /** Internal per-path serialized file identity lookup for `registerProgram`. Never exposed publicly. */
  statFileIdentity(path: string): Promise<HostFileIdentityRevision | undefined> {
    return this.hostOps.statFileIdentity(path);
  }

  /** Internal exclusive file write returning exact `{ fileIdentity, contentVersion }` for `installPrograms`. */
  writeFileExclusiveReceipt(
    path: string,
    content: Uint8Array,
    mode: number,
  ): Promise<HostFileIdentityRevision> {
    return this.hostOps.writeFileExclusiveReceipt(path, content, mode);
  }

  /** Internal read-only no-follow `ROOT_CALLER` marker/alias matcher for `installPrograms`. */
  matchFileContent(
    path: string,
    expected: Uint8Array,
    options?: MatchFileContentOptions,
  ): Promise<FileMatchResult> {
    return this.hostOps.matchFileContent(path, expected, options);
  }

  /** Internal revision-bound conditional replace-only write for `installPrograms`. */
  replaceFileIfMatches(
    path: string,
    bytes: Uint8Array,
    options: ConditionalFileMatchOptions,
  ): Promise<{ readonly file: FileIdentity; readonly contentVersion: ContentVersion } | undefined> {
    return this.hostOps.replaceFileIfMatches(path, bytes, options);
  }

  /** Internal revision-bound conditional remove for `installPrograms` uninstall/rollback. */
  removeFileIfMatches(path: string, options: ConditionalFileMatchOptions): Promise<boolean> {
    return this.hostOps.removeFileIfMatches(path, options);
  }

  /** Change POSIX mode bits on `path`, following symlinks across the full page namespace. */
  chmod(path: string, mode: number): Promise<void> {
    return this.admit(() => chmodOnHost(this.host, this.readyPromise, path, mode));
  }

  readFile(path: string, options: ReadFileOptions = {}): Promise<Uint8Array | undefined> {
    return this.admit(() => readFileOnHost(this.host, this.readyPromise, path, options));
  }

  listFiles(path = "/"): Promise<string[]> {
    return this.admit(() => listFilesOnHost(this.host, this.readyPromise, path));
  }

  mkdirp(path: string): Promise<void> {
    return this.admit(() => mkdirpOnHost(this.host, this.readyPromise, path));
  }

  writeFile(path: string, content: Uint8Array | string, options?: WriteFileOptions): Promise<void> {
    return this.hostOps.writeFile(path, content, options);
  }

  remove(path: string, condition?: RemoveCondition): Promise<boolean> {
    return this.admit(() => removePathOnHost(this.host, this.readyPromise, path, condition));
  }

  move(from: string, to: string): Promise<void> {
    return this.admit(() => movePathOnHost(this.host, this.readyPromise, from, to));
  }

  directoryHandle(path: string): Promise<DirectoryHandleLease> {
    return this.admit(() => openDirectoryHandleOnHost(this.host, this.readyPromise, path));
  }

  watch(path: string, options: FilesystemWatchOptions = {}): FilesystemWatchHandle {
    return createWatchHandle(this.readyPromise, this.host, this.activeWatches, path, options);
  }

  attachSocketScope(
    guest: VfsIdentity,
    directory: number,
  ): Promise<{
    readonly client: { asyncCall(op: string, args: unknown[]): Promise<unknown>; dispose(): void };
    readonly root: FileHandle;
    readonly rootIno: number;
  }> {
    return attachSocketScopeOnHost(
      this.host,
      this.readyPromise,
      this.allocator,
      guest,
      directory,
      () => this.disposed,
    );
  }

  /** Subscribe to mixed-poll watch-wake notifications for guest lanes. */
  onWatchWake(listener: (laneId: number) => void): () => void {
    return this.host.onWatchWake(listener);
  }

  /** Subscribe to VFS owner loss notifications (fired after `OWNER_LOST` is published). */
  onOwnerLost(listener: () => void): () => void {
    return this.parks.onOwnerLost(this.ownershipLost, listener);
  }

  /** Resolve the context owning an attached guest lane id, if still tracked. */
  contextForLane(laneId: number): number | undefined {
    return (
      this.lanes.get(laneId)?.contextKey ??
      this.parks.contextFor(laneId) ??
      this.siblingLanes.contextFor(laneId)
    );
  }

  /**
   * Serve the pipes `resolve` names by id to the kernel: lanes then hand it the rings of the pipe
   * ends they install, so a lane that cannot map a ring reaches it through the kernel and the
   * process's last close of an end releases it whichever lane closes it.
   */
  servePipeRings(server: PipeRingServer): Promise<void> {
    this.pipeRingServer = server;
    return this.host.servePipeRings({
      map: (pipeId) => {
        const handle = this.kernelStopped ? undefined : server.map(pipeId);
        if (handle) this.kernelPipes.set(pipeId, handle);
        return handle;
      },
      unmap: (pipeId) => this.kernelUnmapped(pipeId),
      fault: (error) => server.fault(error),
    });
  }

  private kernelUnmapped(pipeId: string): void {
    if (this.kernelPipes.delete(pipeId)) this.pipeRingServer?.unmap(pipeId);
  }

  /** Pipes the kernel maps now. */
  get kernelPipeCount(): number {
    return this.kernelPipes.size;
  }

  /** Trusted fs-kernel RPC surface for the Page-owned `KernelSocketRouter`. */
  socketKernelBridge() {
    return createSocketKernelBridge(this.readyPromise, this.host, (l) => this.onKernelStopped(l));
  }

  private transitionState(next: SharedFilesystemState): void {
    this._state = Object.freeze(next);
    this.notifyState();
  }

  private notifyState(): void {
    const observed = this.onStateChange?.(this._state);
    if (observed) Promise.resolve(observed).catch(() => {});
  }
}
