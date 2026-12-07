import { MessageChannelConstructor } from "../proc/intrinsics/host.js";
import { RECHECK_MS } from "../core/lifetime.js";
import { ExitDeadline } from "./exit-deadline.js";
import { createSocketKernelBridge } from "../vfs/worker/socket-bridge.js";
import { FilesystemError, type FileHandle } from "../core/filesystem.js";
import { decodePathBytes } from "../core/path-bytes.js";
import { allocateSharedControl } from "../memory/control.js";
import {
  bytes,
  type BufferCharge,
  type Headroom,
  type RuntimeReservations,
} from "../memory/reservations.js";
import { Errno, isVfsErrnoError } from "../vfs/errno.js";
import type { LastRefDrop } from "../vfs/kernel/ofd.js";
import type {
  FilesystemRuntimeOptions,
  MountManager,
  MountSpec,
  OperationId,
  ReconcileResult,
  RootedFilesystem,
  RuntimeViewGrants,
  WorkspaceReleaseHandler,
} from "../vfs/public/types.js";
import {
  VFS_LANE_BYTES,
  VFS_SLOT_TABLE_BYTES,
  allocateVfsIdentity,
  beginLaneAttach,
  createIdentityAllocator,
  createOwnerStatesBuffer,
  createProcessVfsIdentity,
  createSpawnedVfsIdentity,
  createSiblingVfsIdentity,
  fsErrno,
  getVfsDescriptor,
  initializeLane,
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
  type RuntimeStartupObserver,
  type SlotTableAllocator,
  type VfsConnection,
  type VfsDescriptor,
  type VfsIdentity,
  type WriteFileOptions,
} from "../vfs/runtime-bridge.js";
import type { BytePath, FileIdentity, RootOptions, SyncResult, VolumeId } from "../vfs/types.js";
import { consentToRelease, releaseTimeout, timeoutOption } from "../vfs/ownership/takeover.js";
import { VfsOwnerLostError } from "../vfs/transport/lane-layout.js";
import { createPageOpfsIo, type PageOpfsIo } from "../vfs/worker/opfs-io-host.js";
import { VfsWorkerHostClient, type LaneAdmission } from "../vfs/worker/host-client.js";
import {
  ReplySendError,
  type Entry,
  type FileMatchResult,
  type HostResolvedExecutable,
  type KernelWorkerMountConfig,
} from "../vfs/worker/protocol.js";
import type { OperationBinding } from "./operations/protocol.js";
import { RollbackError } from "./rollback-error.js";
import type { SpawnLane, SpawnedFilesystem, StagedSuccessor } from "./process-broker/contracts.js";
import { createModuleWorker, type WorkerSource } from "./worker/source.js";
import {
  FilesystemStartupStopError,
  abandonedStartupError,
  absolutePath,
  attemptStop,
  createSocketScopeClient,
  createWatchHandle,
  initProcessCwdOnHost,
  listFilesOnHost,
  machineIdFor,
  mkdirpOnHost,
  movePathOnHost,
  normalizeError,
  openDirectoryHandleOnHost,
  readFileOnHost,
  removePathOnHost,
  reportFailure,
  resolveExecutableOnHost,
  resolvePathOnHost,
  resolveStorageKind,
  statFileOnHost,
  stopAfterFailure,
  type PathStat,
  type StorageKind,
} from "../vfs/worker/shared-fs-helpers.js";
export { FilesystemStartupStopError };
import {
  chmodOnHost,
  matchFileContentOnHost,
  replaceFileIfMatchesOnHost,
  writeFileDurableOnHost,
  writeFileOnHost,
} from "../vfs/worker/write-file-options.js";

export type { PathStat, StorageKind } from "../vfs/worker/shared-fs-helpers.js";

export interface StatOptions {
  readonly follow?: boolean;
}

export interface DirectoryHandleLease {
  readonly handle: FileHandle;
  release(): void;
}

/** @public Lifecycle status reported by the shared filesystem state observer. */
export type SharedFilesystemStatus = "opening" | "waiting" | "ready" | "failed" | "disposed";

export interface SharedFilesystemState {
  readonly status: SharedFilesystemStatus;
  readonly error?: Error;
  readonly lockGrantedAt?: number;
}

/**
 * Called with each new state. The filesystem does not wait for a returned promise, and a
 * rejection from it is the observer's own to report.
 */
export type SharedFilesystemStateObserver = (
  state: SharedFilesystemState,
) => void | PromiseLike<void>;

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

export type ResolvedEntry = { readonly path: string } & (
  | { readonly kind: "file" | "dir" | "socket" }
  | { readonly kind: "symlink"; readonly target: string }
);

export type { Entry, EntryMetadata } from "../vfs/worker/protocol.js";

export interface RemoveCondition {
  readonly ifContent: Uint8Array;
}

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

interface ChargedLane {
  readonly charge: BufferCharge;
  /** Strong pin while the kernel may still map this lane; avoids premature GC receipts. */
  pinned?: SharedArrayBuffer;
  /** Guest Worker may still map this backing until `releaseLanes` proves or abandons exit. */
  deferred?: boolean;
}

/** A process's charged lanes, context slot table, and the kernel's release of its pid. */
interface ChargedLanes {
  readonly lanes: Map<number, ChargedLane>;
  slotTable?: ChargedLane;
  kernel?: Promise<void>;
  kernelReleased?: boolean;
  /** Survives disposal so a late positive exit proof still lifts the guest hold on exposed backings. */
  exposed?: boolean;
}

// A kernel without exit proof may still map the runtime's lanes after native termination.
const unprovenKernelStops = new Set<SharedFilesystem>();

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

/** Volatile, world-writable sticky `/tmp`: never persisted, even on a persistent root. */
const TMP_MOUNT: KernelWorkerMountConfig = {
  at: "/tmp",
  type: "tmpfs",
  rootMode: 0o1777,
  createMountPoint: true,
};

const DEFAULT_SUPPORT_MOUNTS: readonly KernelWorkerMountConfig[] = [
  TMP_MOUNT,
  { at: "/run", type: "tmpfs", rootMode: 0o755, createMountPoint: true },
  { at: "/proc", type: "procfs", createMountPoint: true },
  { at: "/dev", type: "devfs", createMountPoint: true },
];

/**
 * The kernel mount list: the named storage root plus the default layout, or the caller's
 * explicit Spec §12 mount list, whose diskfs volumes are catalog-issued workspace ids.
 */
function kernelMounts(
  options: SharedFilesystemOptions,
  storage: "opfs" | "indexeddb" | "memory",
  workspace: string,
  opfsIo: PageOpfsIo["mount"] | undefined,
): readonly KernelWorkerMountConfig[] {
  if (options.mounts) return options.mounts.map(kernelMount);
  const root: KernelWorkerMountConfig =
    storage === "memory"
      ? { at: "/", type: "tmpfs", rootMode: 0o755, maxBytes: 512 * 1024 * 1024 }
      : { at: "/", type: "diskfs", workspace, backend: storage, ...opfsIo };
  return [root].concat(DEFAULT_SUPPORT_MOUNTS);
}

function kernelMount(spec: MountSpec): KernelWorkerMountConfig {
  const at = typeof spec.at === "string" ? spec.at : decodePathBytes(spec.at);
  return { ...spec, at, ...(spec.type === "diskfs" ? { catalog: true } : {}) };
}

/**
 * The page's answer to a kernel release request. A request delivered after the kernel's deadline
 * declines without calling the handler, and the handler gets only the time the kernel has left;
 * its signal also aborts when `ended` does, once disposal ends the kernel's parked waits.
 */
function answerRelease(
  handler: WorkspaceReleaseHandler,
  workspace: string,
  expiresAt: number,
  ended: AbortSignal,
): Promise<"release" | "decline"> {
  const remainingMs = expiresAt - Date.now();
  if (remainingMs <= 0) return Promise.resolve("decline");
  return consentToRelease(handler, workspace, remainingMs, ended).then(
    () => "release" as const,
    () => "decline" as const,
  );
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
  /** Run once the kernel Worker is stopped: the process owner's proof that its records died. */
  private readonly stopListeners = new Set<() => void>();
  /** The process owner's authority lanes, woken on loss; each stays until its fence proves it gone. */
  private readonly authorityLanes = new Map<number, AuthorityLane>();
  onOwnershipLost?: () => void;
  onStateChange?: SharedFilesystemStateObserver;

  private readonly allocator = createIdentityAllocator();
  private readonly ownerStates = createOwnerStatesBuffer();
  private readonly rootRevocation = allocateSharedControl(4);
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
  /** Guest doorbells of staged successor lanes, already attached, until `connect` takes them. */
  private readonly stagedPorts = new Map<number, MessagePort>();
  /** Thread lanes per process, keyed by lane id (callers pass copies, never the original). */
  private readonly siblingLanes = new Map<number, Map<number, VfsIdentity>>();
  /** Admitted host operations; `drain` joins them and sealing refuses new ones. */
  private readonly admitted = new Set<Promise<unknown>>();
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
   * Ledger lane charge handles by the VFS pid whose Workers they were posted to, pinning each
   * buffer only while the kernel may still map it so finalization stays the backstop once the
   * kernel lets go, with the kernel's release of that pid once one was asked for. `releaseLanes`
   * returns them once those Workers have physically stopped and the kernel let go.
   */
  private readonly chargedLanes = new Map<number, ChargedLanes>();
  private disposalShutdown?:
    | { readonly failed: false }
    | { readonly failed: true; readonly error: unknown };
  private kernelStopFailed = false;
  /**
   * VFS pids whose lanes left the runtime through a public handle. Their lanes, and an exec
   * successor's, keep their charges until their own receipts.
   */
  private readonly exposedPids = new Set<number>();
  /**
   * One-way: the runtime handed its process service to embedder code, which can reach any
   * lane. From then on every lane, live or later, keeps its charge until its receipt.
   */
  private lanesHandedOut = false;
  /**
   * Pids with a lane posted to an embedder's kernel Worker, which keeps what it is posted: those
   * lanes are never refunded or reused. Unlike exposure, an exec successor does not inherit it; its
   * own lane joins once that lane is posted.
   */
  private readonly postedPids = new Set<number>();
  /**
   * The embedder supplied the kernel Worker through the runtime's `workers.fs`: every lane posted
   * to it leaves the runtime. A `worker` source alone does not say so; tests serve our own kernel.
   */
  private readonly embedderKernel: boolean;
  private _state: SharedFilesystemState = Object.freeze({ status: "opening" });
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
  private readonly shutdownTimeoutMs: number;
  /** Disposal began: from then on, the kernel must keep answering what waits on it. */
  private shuttingDown = false;
  /** Armed while a request waits on the kernel during disposal; each answer restarts it. */
  private shutdownDeadline: ReturnType<typeof setTimeout> | undefined;
  /**
   * Disposal itself failed the kernel as lost: it ran past its deadline, or it could not be asked
   * to end its parked waits. Disposal reports this, since the final sync may never have run.
   */
  private shutdownLoss: VfsOwnerLostError | undefined;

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
    this.shutdownTimeoutMs = timeoutOption(
      "shutdownTimeoutMs",
      options.shutdownTimeoutMs,
      DEFAULT_SHUTDOWN_TIMEOUT_MS,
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
    this.machineId = machineIdFor(options.machineId, storage);
    this.embedderKernel = embedderKernel;
    this.onStateChange = options.onStateChange;
    this.descriptor = getVfsDescriptor(storage);
    const workspace = options.name ?? "waffle-workspace";
    // Allocate the root lane before any Worker exists, so a failed allocation owns no Worker.
    this.rootIdentity = this.mintIdentity();
    // Only a named OPFS root opens at startup; a catalog workspace's row names its backend.
    const opfsIo =
      storage === "opfs" && !options.mounts ? deriveOpfsWorker(options.worker) : undefined;
    this.opfsIo = opfsIo;
    const mounts = kernelMounts(options, storage, workspace, opfsIo?.mount);
    let worker: Worker;
    try {
      worker = createModuleWorker(options.worker ?? defaultFilesystemWorker);
    } catch (error) {
      // The kernel Worker would have owned the OPFS I/O Worker and its ports.
      opfsIo?.mount.opfsPort.close();
      opfsIo?.mount.opfsControl.close();
      stopAfterFailure(error, () => opfsIo?.stop(false));
      throw error;
    }
    this.kernelWorker = worker;
    const { client, ready } = this.startupStep(() =>
      VfsWorkerHostClient.createForOwner(
        {
          mounts,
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
      client.onReleaseRequest = (workspace, expiresAt, ended) =>
        answerRelease(releaseHandler, workspace, expiresAt, ended);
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
    this.startupStep(() => onStartupStage?.("opening"), abortStartup);
    const abandoned = Promise.withResolvers<never>();
    this.abandonStartup = abandoned.reject;
    const failed = (err: unknown): never => {
      const abandonment = this.abandonment;
      const mapped = abandonment
        ? abandonedStartupError(abandonment.reason)
        : normalizeError(err, this.vfs.implementation);
      this.fatal = mapped;
      const published = this._state.status !== "disposed";
      if (published) this._state = Object.freeze({ status: "failed", error: mapped });
      // A disposal in flight is awaiting the kernel's answer; it stops the Workers itself.
      if (!this.disposed) this.failStartup(client, err, mapped);
      // Observers run once the state and the fence are final: one may reenter, even dispose.
      if (published) reportFailure(() => this.notifyState());
      reportFailure(() => onStartupStage?.("failed", mapped));
      throw mapped;
    };
    this.readyPromise = Promise.race([ready, abandoned.promise]).then(({ rootBackend }) => {
      if (opfsIo && rootBackend !== "opfs") attemptStop(opfsIo.stop);
      if (rootBackend) this.descriptor = getVfsDescriptor(rootBackend);
      // An ownership signal that abandoned the startup just after the kernel answered still wins.
      if (this.abandonment) failed(this.abandonment.reason);
      if (this.disposed) return;
      // Only persistent workspaces take the cross-tab writer lock.
      this.transitionState(
        this.vfs.persistent
          ? { status: "ready", lockGrantedAt: performance.now() }
          : { status: "ready" },
      );
      onStartupStage?.("ready");
    }, failed);
    this.readyPromise.catch(() => {});
    // Only `ready()` rejects with the signal's own reason, whatever value it is. Everything inside
    // the filesystem awaits `readyPromise`, whose rejection is always the startup's Error.
    this.publicReady = this.readyPromise.catch((err: unknown) => {
      throw this.abandonment ? this.abandonment.reason : err;
    });
    this.publicReady.catch(() => {});
    if (ownershipSignal)
      this.startupStep(() => this.abandonStartupOn(ownershipSignal), abortStartup);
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
      if (this._state.status !== "opening" || this.shuttingDown || this.disposal) return;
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
    return identity;
  }

  private mintBackings():
    | {
        readonly allocateLane: LaneAllocator;
        readonly allocateSlotTable: SlotTableAllocator;
        readonly releaseLaneOnRollback: (sab: SharedArrayBuffer) => void;
      }
    | undefined {
    const reservations = this.reservations;
    if (!reservations) return undefined;
    let laneFromSpare = false;
    return {
      allocateLane: () => {
        const spare = this.spareLanes.pop();
        if (spare) {
          laneFromSpare = true;
          return spare;
        }
        laneFromSpare = false;
        return reservations.buffer("filesystem-root", {
          kind: "fixed-buffer",
          length: bytes(VFS_LANE_BYTES),
        });
      },
      allocateSlotTable: () =>
        this.spareSlotTables.pop() ??
        reservations.buffer("filesystem-slot-table", {
          kind: "fixed-buffer",
          length: bytes(VFS_SLOT_TABLE_BYTES),
        }),
      releaseLaneOnRollback: (sab) => {
        if (laneFromSpare && !this.disposed && this.spareLanes.length < SPARE_LANES) {
          new Uint8Array(sab).fill(0);
          this.spareLanes.push(sab);
          return;
        }
        reservations.release("filesystem-root", sab);
      },
    };
  }

  private mintIdentity(): VfsIdentity {
    const backings = this.mintBackings();
    return allocateVfsIdentity({
      allocator: this.allocator,
      ownerEpoch: this.ownerEpoch,
      rootRevocation: this.rootRevocation,
      ownerStates: this.ownerStates,
      caller: { uid: 1000, gid: 1000, umask: 0o022 },
      ...backings,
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
    const slotTableCharge = chargeSlotTable
      ? this.reservations?.charge("filesystem-slot-table", identity.slotTable)
      : undefined;
    if (!charge && !slotTableCharge) return identity;
    const charged: ChargedLanes = this.chargedLanes.get(identity.pid) ?? { lanes: new Map() };
    this.pruneDetachedLanes(charged);
    if (charge) charged.lanes.set(identity.laneId, { charge });
    if (slotTableCharge && !charged.slotTable) charged.slotTable = { charge: slotTableCharge };
    this.chargedLanes.set(identity.pid, charged);
    if (this.lanesHandedOut || this.exposedPids.has(identity.pid) || charged.exposed) {
      charged.exposed = true;
      charge?.expose();
      slotTableCharge?.expose();
    }
    return identity;
  }

  private laneCanRefund(pid: number): boolean {
    return (
      !this.lanesHandedOut &&
      !this.exposedPids.has(pid) &&
      !this.postedPids.has(pid) &&
      !this.chargedLanes.get(pid)?.exposed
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
  private unpinLane(pid: number, laneId: number, guestStopped = false): void {
    const charged = this.chargedLanes.get(pid);
    if (!charged) return;
    const entry = charged.lanes.get(laneId);
    if (entry) {
      entry.pinned = undefined;
      if (guestStopped && entry.deferred) {
        entry.deferred = false;
        entry.charge.undefer();
      }
      if (guestStopped && !this.laneCanRefund(pid)) charged.lanes.delete(laneId);
    }
    if (charged.lanes.size === 0 && !charged.slotTable && !charged.kernel) {
      this.chargedLanes.delete(pid);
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
    const charged = this.chargedLanes.get(identity.pid);
    const entry = charged?.lanes.get(identity.laneId);
    if (entry) entry.pinned = identity.sab;
    if (charged?.slotTable) charged.slotTable.pinned = identity.slotTable;
    if (!this.embedderKernel) return;
    if (charged) charged.exposed = true;
    this.reservations?.expose(identity.sab);
    this.reservations?.expose(identity.slotTable);
    this.postedPids.add(identity.pid);
  }

  /** The runtime handed its process service out: no lane is refunded before its receipt. */
  handOutLanes(): void {
    if (this.lanesHandedOut) return;
    this.lanesHandedOut = true;
    for (const pid of this.chargedLanes.keys()) this.exposeProcess(pid);
    for (const lane of this.authorityLanes.values()) this.reservations?.expose(lane.sab);
  }

  /**
   * `pid`'s lanes were handed beyond the runtime, such as through the process service's
   * `transportFor` or `networkPathScope`: they, its later lanes and an exec successor's are
   * never refunded before their receipts.
   */
  exposeProcess(pid: number): void {
    this.exposedPids.add(pid);
    const charged = this.chargedLanes.get(pid);
    if (!charged) return;
    charged.exposed = true;
    for (const lane of charged.lanes.values()) lane.charge.expose();
    charged.slotTable?.charge.expose();
  }

  /**
   * Record the kernel's release of `pid`'s lanes. Only its success, or a proven kernel stop,
   * shows the kernel no longer maps them: a lost kernel's error proves nothing.
   */
  private kernelReleasing<T>(pid: number, pending: Promise<T>): Promise<T> {
    const charged = this.chargedLanes.get(pid);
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
   * of waiting for a finalization callback that may never run: when its release of the pid
   * succeeds, or once it is proven stopped. Otherwise the lanes keep their charges until
   * disposal or their receipts. The root lane lives as long as the runtime; disposal returns it.
   */
  private deferLane(entry: ChargedLane | undefined): void {
    if (!entry) return;
    entry.deferred = true;
    entry.charge.defer();
  }

  releaseLanes(identity: Pick<VfsIdentity, "pid">, unmapped = true): void {
    if (identity.pid === this.rootIdentity.pid) return;
    const charged = this.chargedLanes.get(identity.pid);
    this.chargedLanes.delete(identity.pid);
    const exposed = this.exposedPids.delete(identity.pid);
    const posted = this.postedPids.delete(identity.pid);
    if (!unmapped) {
      // Unproven exit: keep lanes and slot table in debt across disposal and wrapper collection.
      for (const lane of charged?.lanes.values() ?? []) lane.charge.unproven();
      charged?.slotTable?.charge.unproven();
      return;
    }
    if (!charged) return;
    if (this.lanesHandedOut || exposed || posted || charged.exposed) {
      // Guest exit is proven, but an external wrapper may still exist: lift the guest hold so
      // collection (or immediate refund if already collected) retires it without registering a
      // kernel-retirement reaction.
      for (const lane of charged.lanes.values()) lane.charge.undefer();
      charged.slotTable?.charge.undefer();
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
  connect(identity: VfsIdentity, _headroom: Headroom | null = null): VfsConnection {
    if (this.disposed || isVfsIdentityRevoked(identity)) {
      throw new FilesystemError(11, "Filesystem is revoked or disposed");
    }
    if (identity.pid !== this.rootIdentity.pid) {
      const charged = this.chargedLanes.get(identity.pid);
      this.deferLane(charged?.lanes.get(identity.laneId));
      this.deferLane(charged?.slotTable);
    }
    const staged = this.stagedPorts.get(identity.laneId);
    if (staged) {
      this.stagedPorts.delete(identity.laneId);
      return { ...identity, port: staged, attachGeneration: laneTargetGeneration(identity.sab) };
    }
    const channel = new MessageChannelConstructor();
    const attachGeneration = beginLaneAttach(identity.sab);
    this.lanes.set(identity.laneId, identity);
    if (this.ownershipLost) wakeVfsLaneLost(identity);
    this.postingLane(identity);
    void this.host
      .attachGuestLane(
        identity.laneId,
        identity.pid,
        identity.sab,
        channel.port1,
        identity.caller,
        attachGeneration,
        identity.slotTable,
      )
      .catch((error: unknown) => {
        if (laneTargetGeneration(identity.sab) !== attachGeneration) return;
        revokeVfsIdentity(identity);
        if (
          !this.disposed &&
          !this.kernelHalted &&
          !this.ownershipLost &&
          !(error instanceof VfsOwnerLostError)
        ) {
          this.lanes.delete(identity.laneId);
          this.unpinLane(identity.pid, identity.laneId);
        }
      });
    return { ...identity, port: channel.port2, attachGeneration };
  }

  setTtyTable(pid: number, buffer: SharedArrayBuffer | null): void {
    if (this.disposed) return;
    void this.host.setTtyTable(pid, buffer).catch(() => {});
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
  ): Promise<StagedSuccessor> {
    if (this.disposed || isVfsIdentityRevoked(source)) {
      throw new FilesystemError(11, "Filesystem is revoked or disposed");
    }
    const backings = this.mintBackings();
    const identity = this.chargeLane(
      createProcessVfsIdentity(
        source,
        backings?.allocateLane,
        backings?.allocateSlotTable,
        backings?.releaseLaneOnRollback,
      ),
    );
    // Exec admits a new transport, but under the same pid and over the same process directory,
    // which an embedder that held the source can still reach: exposure carries over.
    if (this.exposedPids.has(source.pid)) this.exposeProcess(identity.pid);
    const channel = new MessageChannelConstructor();
    this.lanes.set(identity.laneId, identity);
    this.stagedPorts.set(identity.laneId, channel.port2);
    let attaching = false;
    const rollback = async () => {
      revokeVfsIdentity(identity);
      // A lane no image connected to is reachable only from here and the kernel's released view.
      const unclaimed = this.stagedPorts.has(identity.laneId);
      this.dropStagedPort(identity.laneId);
      if (!attaching) channel.port1.close();
      // Tracked like a reap, so `drain` joins it; the lane stays ours until the kernel confirms.
      await this.released(
        this.track(this.kernelReleasing(identity.pid, this.host.exitProcess(identity.pid))),
      );
      this.lanes.delete(identity.laneId);
      if (unclaimed) this.spareLane(identity);
    };
    try {
      const kernelFds = keptFds.length
        ? await this.host.spawnFds(source.pid, identity.pid, keptFds, keptIncarnations)
        : [];
      attaching = true;
      const attachGeneration = beginLaneAttach(identity.sab);
      this.postingLane(identity);
      await this.host.attachSpawnedLane(
        identity.laneId,
        identity.pid,
        identity.sab,
        channel.port1,
        keptFds.length ? "adopt" : "create",
        source.pid,
        source.caller,
        attachGeneration,
        identity.slotTable,
        undefined,
        cwd,
      );
      if (this.ownershipLost) wakeVfsLaneLost(identity);
      const publish = () => void this.track(this.host.publishProcess(identity.pid)).catch(() => {});
      return { identity, kernelFds, publish, rollback };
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
   * Page receipt of a spawned child: mint its identity around the VFS pid the process owner
   * issued, with a lane from this page's reservation, and attach it. `cloned` adopts the
   * record SPAWN_FDS left pending; otherwise the kernel creates it from `parentCaller`. A
   * failure releases the lane and exits the pid before it rejects, or rejects with
   * `RollbackError` when that exit failed.
   */
  async attachSpawned(template: VfsIdentity, child: SpawnedFilesystem): Promise<StagedSuccessor> {
    let identity: VfsIdentity;
    try {
      if (this.disposed || isVfsTemplateRevoked(template))
        throw new FilesystemError(11, "Filesystem is revoked or disposed");
      const backings = this.mintBackings();
      identity = this.chargeLane(
        createSpawnedVfsIdentity(
          template,
          child.pid,
          child.parentCaller,
          backings?.allocateLane,
          backings?.allocateSlotTable,
          backings?.releaseLaneOnRollback,
        ),
      );
    } catch (error) {
      await this.exitSpawned(child.pid, child.retiresChildContextKey).catch((cleanup: unknown) => {
        throw new RollbackError(error, cleanup);
      });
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
      if (!attaching) channel.port1.close();
      await this.exitSpawned(identity.pid, child.retiresChildContextKey);
      this.lanes.delete(identity.laneId);
      if (unclaimed && spare) this.spareLane(identity);
    };
    try {
      attaching = true;
      const attachGeneration = beginLaneAttach(identity.sab);
      this.postingLane(identity);
      await this.host.attachSpawnedLane(
        identity.laneId,
        identity.pid,
        identity.sab,
        channel.port1,
        child.cloned ? "adopt" : "create",
        child.parentPid,
        child.parentCaller,
        attachGeneration,
        identity.slotTable,
        child.retiresChildContextKey,
        child.cwd,
      );
      if (this.ownershipLost) wakeVfsLaneLost(identity);
      const publish = () => void this.track(this.host.publishProcess(identity.pid)).catch(() => {});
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

  /** Exit a spawned pid the page took over; tracked like a reap, so `drain` joins it. */
  exitSpawned(pid: number, retiresChildContextKey?: bigint): Promise<void> {
    if (this.kernelHalted) return Promise.resolve();
    return this.released(
      this.track(this.kernelReleasing(pid, this.host.exitProcess(pid, retiresChildContextKey))),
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
    if (this.sealed) throw new FilesystemError(11, "Filesystem is disposed");
    const laneId = Atomics.add(new Int32Array(this.allocator), 0, 1);
    const sab = initializeLane(this.allocateAuthorityLane, this.ownerEpoch);
    const unlisten = this.onKernelStopped(stopped);
    const lane: AuthorityLane = { laneId, sab, ownerDone: false, kernelDone: false };
    const postedToEmbedder = this.embedderKernel && this.host.accepting;
    lane.admission = this.track(this.host.attachAuthorityLane(laneId, sab)).then((admission) => {
      if (admission === "admitted") return admission;
      wakeVfsLaneLost({ sab });
      if (admission === "lost") return admission;
      if (unlisten()) runStopListener(stopped);
      lane.kernelDone = true;
      this.retireAuthorityLane(lane);
      return admission;
    });
    this.authorityLanes.set(laneId, lane);
    // An embedder's kernel or owner Worker may keep it: only its receipt can return the charge.
    if (this.lanesHandedOut || postedToEmbedder) this.reservations?.expose(sab);
    if (this.ownershipLost) wakeVfsLaneLost({ sab });
    return { laneId, sab, ownerEpoch: this.ownerEpoch };
  }

  /**
   * Seal the lane in the kernel once the owner is stopping, even if its terminate threw: a
   * live owner's later requests go unserved. Join its in-flight request and reap the records it
   * left pending. Only the kernel's acknowledgement, refusal, or proven Worker exit counts as
   * proof: a fence it never answered resolves `false` and leaves the lane to the kernel Worker's
   * proven exit. At most once.
   */
  async fenceSpawnLane(laneId: number): Promise<boolean> {
    const lane = this.authorityLanes.get(laneId);
    if (!lane) return this.kernelStopped;
    if (lane.kernelDone || this.kernelStopped) return true;
    return (lane.fence ??= this.runSpawnLaneFence(lane));
  }

  private async runSpawnLaneFence(lane: AuthorityLane): Promise<boolean> {
    const admission = await lane.admission;
    if (lane.kernelDone || this.kernelStopped) return true;
    if (admission !== "admitted") return false;
    try {
      await this.track(this.host.fenceSpawnLane(lane.laneId));
    } catch {
      // Unproven: the kernel may still hold the lane's records until its Worker's exit is proven.
      return lane.kernelDone || this.kernelStopped;
    }
    lane.kernelDone = true;
    this.retireAuthorityLane(lane);
    return true;
  }

  /**
   * The owner can no longer map the lane: its Worker's exit is proven, or after the kernel's
   * stop it dropped its view (`kernel-released`).
   */
  releaseSpawnLane(laneId: number): void {
    const lane = this.authorityLanes.get(laneId);
    if (!lane) return;
    lane.ownerDone = true;
    this.retireAuthorityLane(lane);
  }

  /**
   * The one retirement rule for an authority lane. Its entry, with the page's reference to the
   * buffer and so its charge, goes exactly when both sides let go of it:
   * - the owner: `kernel-released`, or its proven exit (`releaseSpawnLane`);
   * - the kernel: its refusal, its fence acknowledgement, or its proven exit.
   * Either order converges here, and the charge returns, after the runtime's disposal too. After
   * the kernel's acknowledgement its dispatcher may still hold the detached view in an idle
   * doorbell wait, which only reads it, for a bounded time: the detach wakes it, and its recheck
   * ends it within 250 ms. The ledger counts that backing until the engine collects it.
   */
  private retireAuthorityLane(lane: AuthorityLane): void {
    if (!lane.ownerDone || !lane.kernelDone) return;
    this.authorityLanes.delete(lane.laneId);
    this.releaseAuthorityLane?.(lane.sab);
  }

  /** Returns whether the listener was still registered, so it ran here or will run at stop. */
  private onKernelStopped(listener: () => void): () => boolean {
    if (this.kernelStopped) {
      runStopListener(listener);
      return () => false;
    }
    this.stopListeners.add(listener);
    return () => this.stopListeners.delete(listener);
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
    if (!this.laneCanRefund(identity.pid)) {
      this.releaseLanes(identity);
      return;
    }
    // No Worker ever held an unclaimed lane, so one the pool cannot keep returns at once.
    if (this.spareLanes.length >= SPARE_LANES && this.spareSlotTables.length >= SPARE_LANES) {
      this.releaseLanes(identity);
      return;
    }
    // A spare belongs to the next identity that takes it; this pid had no other lane.
    const charged = this.chargedLanes.get(identity.pid);
    this.chargedLanes.delete(identity.pid);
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

  connectObserved(
    identity: VfsIdentity,
    headroom: Headroom | null = null,
    _operations?: OperationBinding,
  ): VfsConnection {
    return this.connect(identity, headroom);
  }

  connectSibling(identity: VfsIdentity, _headroom: Headroom | null = null): VfsConnection {
    if (this.disposed || isVfsIdentityRevoked(identity)) {
      throw new FilesystemError(11, "Filesystem is revoked or disposed");
    }
    const sibling = this.chargeLane(createSiblingVfsIdentity(identity, this.allocateLane), false);
    if (sibling.pid !== this.rootIdentity.pid) {
      const charged = this.chargedLanes.get(sibling.pid);
      this.deferLane(charged?.lanes.get(sibling.laneId));
      this.deferLane(charged?.slotTable);
    }
    let lanes = this.siblingLanes.get(identity.pid);
    if (!lanes) {
      lanes = new Map();
      this.siblingLanes.set(identity.pid, lanes);
    }
    lanes.set(sibling.laneId, sibling);
    if (this.ownershipLost) wakeVfsLaneLost(sibling);
    const channel = new MessageChannelConstructor();
    const attachGeneration = beginLaneAttach(sibling.sab);
    this.postingLane(sibling);
    void this.host
      .attachGuestLane(
        sibling.laneId,
        sibling.pid,
        sibling.sab,
        channel.port1,
        sibling.caller,
        attachGeneration,
        sibling.slotTable,
      )
      .catch((error: unknown) => {
        if (laneTargetGeneration(sibling.sab) !== attachGeneration) return;
        this.forgetSibling(sibling);
        wakeVfsLaneLost(sibling);
        if (
          !this.disposed &&
          !this.kernelHalted &&
          !this.ownershipLost &&
          !(error instanceof VfsOwnerLostError)
        ) {
          this.unpinLane(sibling.pid, sibling.laneId);
        }
      });
    return { ...sibling, port: channel.port2, attachGeneration };
  }

  detachSibling(sibling: VfsIdentity): void {
    const lane = this.forgetSibling(sibling) ?? sibling;
    wakeVfsLaneLost(lane);
    const detach = this.track(this.host.detachGuestLane(lane.laneId, { releasePin: true }));
    void detach.then(
      () => this.unpinLane(lane.pid, lane.laneId, true),
      () => {},
    );
  }

  /** Forget one thread lane by id; returns the retained identity, if it was still tracked. */
  private forgetSibling(sibling: Pick<VfsIdentity, "pid" | "laneId">): VfsIdentity | undefined {
    const lanes = this.siblingLanes.get(sibling.pid);
    const retained = lanes?.get(sibling.laneId);
    lanes?.delete(sibling.laneId);
    if (lanes?.size === 0) this.siblingLanes.delete(sibling.pid);
    return retained;
  }

  /** Remove and wake every thread lane of `pid`. */
  private takeSiblings(pid: number): VfsIdentity[] {
    const lanes = this.siblingLanes.get(pid);
    this.siblingLanes.delete(pid);
    const taken = Array.from(lanes?.values() ?? []);
    for (const sibling of taken) wakeVfsLaneLost(sibling);
    return taken;
  }

  fork(): VfsConnection {
    return this.connect(this.createIdentity());
  }

  revoke(identity: VfsIdentity): void {
    revokeVfsIdentity(identity);
    for (const sibling of this.siblingLanes.get(identity.pid)?.values() ?? []) {
      wakeVfsLaneLost(sibling);
    }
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
    this.takeSiblings(identity.pid);
    this.lanes.delete(identity.laneId);
    this.dropStagedPort(identity.laneId);
    const exit = this.kernelReleasing(identity.pid, this.host.exitProcess(identity.pid));
    const tracked = this.track(exit);
    void tracked.catch(() => {});
    if (this.ownershipLost || this._state.status !== "ready" || this.kernelHalted)
      return Promise.resolve();
    return this.released(tracked);
  }

  /**
   * Revoke, join admitted filesystem sections, then release the kernel lane and process. A
   * kernel that never started or is gone has nothing to release; any other failure rejects.
   */
  async quiesce(identity: VfsIdentity): Promise<void> {
    const siblings = this.takeSiblings(identity.pid);
    await waitForVfsQuiescence(identity);
    this.lanes.delete(identity.laneId);
    this.dropStagedPort(identity.laneId);
    if (this.ownershipLost || this._state.status !== "ready") return;
    const detach = async () => {
      await Promise.all(
        Array.from(siblings, (sibling) =>
          this.host.detachGuestLane(sibling.laneId, { releasePin: true }),
        ),
      );
      await this.host.detachGuestLane(identity.laneId, { releasePin: true });
      await this.host.exitProcess(identity.pid);
    };
    await this.released(this.kernelReleasing(identity.pid, detach()));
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
    Atomics.store(new Int32Array(this.rootRevocation), 0, 1);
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
    this.exposedPids.clear();
    this.postedPids.clear();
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
      throw this.unstoppedAfterLoss(stop);
    } finally {
      // A disposal that stopped waiting on the kernel leaves no one to settle its startup.
      this.abandonStartup(new Error("Filesystem was disposed before its startup settled"));
      this.transitionState({ status: "disposed" });
    }
    if (outcome.failed) throw outcome.error;
    // A kernel disposal failed may have answered nothing: its loss is the result.
    if (this.shutdownLoss) throw this.shutdownLoss;
  }

  /** Once the kernel Worker has stopped, the disposed facade keeps no guest lanes or staged ports. */
  private clearLanes(): void {
    for (const port of this.stagedPorts.values()) port.close();
    this.stagedPorts.clear();
    this.lanes.clear();
    this.siblingLanes.clear();
  }

  /**
   * Disposal began. First the kernel is asked to end every wait that only another owner, a change
   * or the page could end: workspace and file lock waits, a startup's included, watch reads and an
   * undecided takeover consent. After that,
   * everything that waits on the kernel is its own bounded work: requests already in flight, lane
   * releases, the drain, and the shutdown with its final sync. `shutdownTimeoutMs` then bounds how
   * long the kernel may go without answering while any request waits on it; every answer restarts
   * it, and nothing runs it while no request waits, so guest code, such as an open filesystem
   * section, a consumer's stop or an `onDispose` hook, never spends it. A kernel still silent at
   * the deadline, or one that cannot even be asked to end its waits, is failed as lost: every wait
   * on it rejects with that loss, its lanes wake, its Workers are stopped, and disposal reports it,
   * since its final sync may never have run.
   */
  beginShutdown(): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    const host = this.host as VfsWorkerHostClient | undefined;
    if (!host || this.skipKernelShutdown || this.ownershipLost) return;
    host.onKernelWait = (awaiting, answered) => {
      if (answered) this.clearShutdownDeadline();
      if (awaiting > 0) this.armShutdownDeadline();
    };
    if (host.awaiting > 0) this.armShutdownDeadline();
    try {
      void host.endParkedWaits().catch(() => {});
    } catch (lost) {
      this.shutdownLoss = lost as VfsOwnerLostError;
    }
  }

  private armShutdownDeadline(): void {
    if (this.shutdownDeadline !== undefined || this.skipKernelShutdown || this.ownershipLost)
      return;
    this.shutdownDeadline = setTimeout(() => {
      this.shutdownDeadline = undefined;
      this.shutdownLoss = new VfsOwnerLostError(
        `VFS kernel answered nothing for ${this.shutdownTimeoutMs} ms while disposal waited on it, ` +
          "so the page stops it; writes it had not synced may be lost",
      );
      this.host.fail(this.shutdownLoss);
    }, this.shutdownTimeoutMs);
  }

  /** A stop that failed after disposal failed the kernel reports that loss beside its own failure. */
  private unstoppedAfterLoss(stop: unknown): unknown {
    if (!this.shutdownLoss) return stop;
    return new AggregateError(
      [this.shutdownLoss, stop],
      "VFS kernel was failed as lost during disposal and could not be stopped; the page stays reserved",
    );
  }

  private clearShutdownDeadline(): void {
    clearTimeout(this.shutdownDeadline);
    this.shutdownDeadline = undefined;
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
    return this.vfs.persistent && this._state.status === "opening" && !this.skipKernelShutdown;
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
    this.clearShutdownDeadline();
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
    this.kernelExit = proof.then(() => this.finishKernelStop());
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
    this.chargedLanes.delete(this.rootIdentity.pid);
    for (const charged of this.chargedLanes.values()) {
      for (const lane of charged.lanes.values()) lane.pinned = undefined;
      if (charged.slotTable) charged.slotTable.pinned = undefined;
    }
    unprovenKernelStops.delete(this);
    this.kernelExited();
    this.exitDeadline.settled();
  }

  /** The kernel's exit is proven: no record an authority lane cloned is live any more. */
  private kernelExited(): void {
    const listeners = Array.from(this.stopListeners);
    this.stopListeners.clear();
    for (const listener of listeners) runStopListener(listener);
    for (const lane of Array.from(this.authorityLanes.values())) {
      lane.kernelDone = true;
      this.retireAuthorityLane(lane);
    }
  }

  /**
   * The kernel was terminated: it answers no request any more, even while its exit is unproven.
   * Only `kernelStopped` lets backing go.
   */
  private get kernelHalted(): boolean {
    return this.kernelStopped || this.kernelExit !== undefined;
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
    Atomics.store(new Int32Array(this.rootRevocation), 0, 1);
    wakeVfsLaneLost(this.rootIdentity);
    for (const lane of this.lanes.values()) wakeVfsLaneLost(lane);
    for (const lanes of this.siblingLanes.values()) {
      for (const sibling of lanes.values()) wakeVfsLaneLost(sibling);
    }
    for (const lane of this.authorityLanes.values()) wakeVfsLaneLost(lane);
    this.stopWatches();
    attemptStop(() => this.stopWorkers());
    if (!this.disposed) this.transitionState({ status: "failed", error });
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

  /**
   * Write and commit durably. Resolves only with a real durable commit receipt; a volatile
   * mount such as tmpfs cannot earn one, so the write rejects with `DurableWriteError`.
   */
  writeFileDurable(
    path: string,
    content: Uint8Array | string,
    options?: WriteFileOptions,
  ): Promise<DurableWriteReceipt> {
    return this.admit(() =>
      writeFileDurableOnHost(this.host, this.readyPromise, path, content, options),
    );
  }

  flush(_path?: string): Promise<void> {
    return this.admit(async () => {
      await this.readyPromise;
      await this.host.sync();
    });
  }

  /** Every mount's commit or volatile barrier (Spec §12 `filesystem.sync`). */
  sync(): Promise<readonly SyncResult[]> {
    return this.admit(async () => {
      await this.readyPromise;
      return this.host.sync();
    });
  }

  /** A root capability served by the kernel Worker (Spec §12 `filesystem.root`). */
  root(path: BytePath, options?: RootOptions): Promise<RootedFilesystem> {
    return this.admit(async () => {
      await this.readyPromise;
      return this.host.root(path, options);
    });
  }

  reconcile(volume: VolumeId, operation: OperationId): Promise<ReconcileResult> {
    return this.admit(async () => {
      await this.readyPromise;
      return this.host.reconcile(volume, operation);
    });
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
    return this.admit(async () => {
      await this.readyPromise;
      return this.host.lookup(absolutePath(path));
    });
  }

  /** Walk the path in the kernel; lexical `..` cancellation is not resolution. */
  resolvePath(path: string): Promise<ResolvedEntry | undefined> {
    return this.admit(() => resolvePathOnHost(this.host, this.readyPromise, path));
  }

  /** Internal VFS-owned executable lookup for `ExecutableRegistry`. Never exposed publicly. */
  resolveExecutable(path: string): Promise<HostResolvedExecutable | undefined> {
    return this.admit(() => resolveExecutableOnHost(this.host, this.readyPromise, path));
  }

  /** Internal read-only no-follow `ROOT_CALLER` marker/alias matcher for `installPrograms`. */
  matchFileContent(
    path: string,
    expected: Uint8Array,
    options?: { readonly ifIdentities?: readonly FileIdentity[] },
  ): Promise<FileMatchResult> {
    return this.admit(() =>
      matchFileContentOnHost(this.host, this.readyPromise, path, expected, options?.ifIdentities),
    );
  }

  /** Internal identity-bound conditional replace-only write for `installPrograms`. */
  replaceFileIfMatches(
    path: string,
    bytes: Uint8Array,
    options: { readonly ifContent: Uint8Array; readonly ifIdentity?: FileIdentity },
  ): Promise<FileIdentity | undefined> {
    return this.admit(() =>
      replaceFileIfMatchesOnHost(
        this.host,
        this.readyPromise,
        path,
        bytes,
        options.ifContent,
        options.ifIdentity,
      ),
    );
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

  async writeFile(
    path: string,
    content: Uint8Array | string,
    options?: WriteFileOptions,
  ): Promise<void> {
    await this.admit(() => writeFileOnHost(this.host, this.readyPromise, path, content, options));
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

  async attachSocketScope(
    guest: VfsIdentity,
    directory: number,
  ): Promise<{
    readonly client: { asyncCall(op: string, args: unknown[]): Promise<unknown>; dispose(): void };
    readonly root: FileHandle;
    readonly rootIno: number;
  }> {
    await this.readyPromise;
    if (this.disposed || isVfsIdentityRevoked(guest)) throw new FilesystemError(11);
    if (guest.allocator !== this.allocator) throw new FilesystemError(76);
    let opened: { readonly scopeId: number; readonly rootIno: number };
    try {
      opened = await this.host.openSocketScope(guest.pid, directory, guest.caller);
    } catch (err) {
      if (this.disposed || isVfsIdentityRevoked(guest)) throw new FilesystemError(11);
      if (isVfsErrnoError(err) && err.errno === Errno.EPERM) throw new FilesystemError(76);
      if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) throw new FilesystemError(44);
      throw err;
    }
    return {
      root: opened.scopeId,
      rootIno: opened.rootIno,
      client: createSocketScopeClient(this.host, opened.scopeId),
    };
  }

  /** Subscribe to immediate `refs: 1 -> 0` descriptor close notifications from the fs kernel. */
  onLastFdClosed(listener: (drop: LastRefDrop) => void): () => void {
    return this.host.onLastFdClosed(listener);
  }

  /** Subscribe to post-unpin `onLastRef` teardown notifications from the fs kernel. */
  onLastRefDrop(listener: (drop: LastRefDrop) => void): () => void {
    return this.host.onLastRefDrop(listener);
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

interface AuthorityLane {
  readonly laneId: number;
  readonly sab: SharedArrayBuffer;
  admission?: Promise<LaneAdmission>;
  /** The single in-flight or settled fence request for this lane. */
  fence?: Promise<boolean>;
  /** The owner let go: it was terminated, or it dropped its view. */
  ownerDone: boolean;
  /** The kernel let go: it refused the lane, acknowledged its fence, or its exit was proven. */
  kernelDone: boolean;
}

/** A stop listener's throw must not stop the rest of the stop handling. */
function runStopListener(listener: () => void): void {
  try {
    listener();
  } catch {
    // The listener's owner reports its own failure.
  }
}
