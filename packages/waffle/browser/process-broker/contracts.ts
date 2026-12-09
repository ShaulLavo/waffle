import type {
  VfsConnection as FilesystemConnection,
  VfsIdentity as FilesystemIdentity,
} from "../../vfs/runtime-bridge.js";
import type { MemoryGroupMemberRequest } from "../../group/protocol.js";
import type {
  MemberLease,
  MemoryGroupHandle,
  MemoryGroupPolicyOptions,
} from "../../group/state.js";
import type { MemoryDeclaration } from "../../memory/declarations.js";
import type { Headroom, RuntimeReservations } from "../../memory/reservations.js";
import type { CommandCapabilities } from "../../proc/command-runner.js";
import type { ProcessIdentityAllocator } from "../../proc/identity.js";
import type { ProcessAdmissionObserver } from "../../proc/admission.js";
import type { ProcessObservationTransfer } from "../../proc/observation.js";
import type { ExecutableRegistry } from "../../proc/registry.js";
import type { ProcessTable } from "../../proc/table.js";
import type {
  ChildExitEvent,
  CommandProcessContext,
  ProcessContext,
  ProcessHandle,
} from "../../proc/types.js";
import type { preview1Launch } from "../../programs/preview1.js";
import type { WorkerSource } from "../worker/source.js";
import type { SignalDelegation } from "../../programs/index.js";
import type { ThreadLaunchOptions } from "../../thread/runtime-protocol.js";
import type { GraphicsGrant } from "../display/protocol.js";
import type { NetConnect } from "../net/outbound.js";
import type { KernelSocketRouter } from "../net/socket-router.js";
import type { OperationBinding } from "../operations/protocol.js";
import type { Preview1Network } from "../preview1-network-types.js";
import type { RuntimeHostIdentity } from "../process-context.js";
import type { ProcessStartRecord } from "../process-start.js";
import type { RuntimeWorkerRequest } from "../worker.js";
import type { StopDrain } from "./worker-image.js";
import type { ProcessOwnerChannel } from "./process-owner.js";
import type { WorkerProcessMessage, WorkerProcessTransport } from "../../proc/worker-client.js";
import type { NativeReturnFollowers, NativeStopHandle } from "./native-consumers.js";

/** An exec successor's filesystem, staged during exec admission before the commit. */
export interface StagedSuccessor {
  readonly identity: FilesystemIdentity;
  /** The successor's kernel fd for each kept source kernel fd, in request order. */
  readonly kernelFds: readonly number[];
  /** Live retained cwd when staged by reference (`string` = canonical path, `null` = unlinked). */
  readonly stagedCwd?: string | null;
  /** Exec committed: the successor's record becomes visible. */
  publish(): void;
  /**
   * Exec or spawn failed before its commit: exit the staged record and drop its lane. A lane no
   * Worker claimed joins the spare pool unless `spare` is false.
   */
  rollback(spare?: boolean): Promise<void>;
}
/** What the page knows of a spawned child's filesystem when the process owner hands it over. */
export interface SpawnedFilesystem {
  /** The VFS pid the owner drew from the shared allocator. */
  readonly pid: number;
  /** SPAWN_FDS or STAGE_CONTEXT created the record, so the attach adopts it. */
  readonly cloned: boolean;
  readonly parentPid: number;
  readonly parentCaller: FilesystemIdentity["caller"];
  /** Optional Phase 1 fork child context key to retire idempotently before hydrating or refusing. */
  readonly retiresChildContextKey?: bigint;
  /** Initial working directory to apply in the kernel unless already set by staged actions. */
  readonly cwd?: string;
}
/** Per-Worker 4-byte park word hold shared with the VFS kernel Worker for wakeups and I13 release. */
interface OwnerImageExtra {
  readonly parkLane?: SharedArrayBuffer;
  readonly onAccepted?: () => void;
  readonly onSettled?: (proven: boolean) => void;
}
export interface ParkKernelHold {
  readonly sab: SharedArrayBuffer;
  /** Kernel proved it no longer maps `sab` (refusal, detach, process exit, or proven kernel stop). */
  release(): void;
  /** Kernel exit proof failed permanently while `sab` was still retained; hold as debt. */
  unproven(): void;
  /** `sab` reached an embedder-controlled Worker or exposed handle; keep charge until receipt. */
  expose(): void;
}
/** The process owner's authority lane on the filesystem kernel. */
export interface SpawnLane {
  readonly laneId: number;
  readonly sab: SharedArrayBuffer;
  /** The kernel epoch the lane serves; a cleared epoch word means the kernel is lost. */
  readonly ownerEpoch: number;
  /** Coalesced request/reply kick port paired with the kernel's authority lane attachment. */
  readonly port: MessagePort;
}
export interface ProcessFilesystem {
  fork?(): FilesystemConnection;
  /**
   * Mint an exec successor's identity, clone the kept kernel fds into its staged record and
   * attach its lane. A rejection has already undone every step, or rejects with
   * `RollbackError` when that undo failed.
   */
  stageSuccessor?(
    source: FilesystemIdentity,
    keptFds: readonly number[],
    cwd?: string,
    keptIncarnations?: readonly number[],
    park?: ParkKernelHold,
  ): Promise<StagedSuccessor>;
  /**
   * Initialize an adopted root process's kernel working directory before its guest runs.
   * Returns transactional commit/rollback callbacks so failed adoption restores the exact retained
   * directory inode or discards a speculative process record.
   */
  initProcessCwd?(
    identity: FilesystemIdentity,
    cwd: string,
  ): Promise<{ readonly commit: () => Promise<void>; readonly rollback: () => Promise<void> }>;
  /** Bind or clear the shared `TtyTable` for an adopted root's `/dev/pts/N` lookups. */
  setTtyTable?(pid: number, buffer: SharedArrayBuffer | null): void;
  /**
   * Page receipt: attach a spawned child's lane. A rejection has exited the pid, or rejects
   * with `RollbackError` when that exit failed.
   */
  attachSpawned?(
    template: FilesystemIdentity,
    child: SpawnedFilesystem,
    park?: ParkKernelHold,
  ): Promise<StagedSuccessor>;
  /** Exit a spawned pid that never attached (retiring any linked fork child context idempotently). */
  exitSpawned?(pid: number, retiresChildContextKey?: bigint): Promise<void>;
  /**
   * `pid`'s lanes may have left the runtime: they keep their charges until their receipts.
   * Required with `releaseLanes`; the broker refuses a filesystem that refunds without it.
   */
  exposeProcess?(pid: number): void;
  /**
   * Open the process owner's authority lane, admitted asynchronously. `stopped` runs once the
   * kernel Worker is stopped, or at once if it already is, or when admission is refused: from
   * then on no record the lane cloned can still be live.
   */
  openSpawnLane?(stopped: () => void): SpawnLane;
  /**
   * Seal the authority lane, join its in-flight request and reap what it left pending.
   * Resolves `true` only once the kernel affirmatively acknowledged the fence, refused the lane,
   * or stopped; resolves `false` when the fence went unproven.
   */
  fenceSpawnLane?(laneId: number): Promise<boolean>;
  /** The process owner can no longer map the authority lane. */
  releaseSpawnLane?(laneId: number): void;
  /** Subscribe to mixed-poll watch-wake notifications for guest lanes. */
  onWatchWake?(listener: (laneId: number) => void): () => void;
  /** Subscribe to Page-side VFS owner loss notifications (fired after `OWNER_LOST` is published). */
  onOwnerLost?(listener: () => void): () => void;
  /** Resolve the VFS pid owning an attached guest lane id, if still live. */
  pidForLane?(laneId: number): number | undefined;
  connect(
    identity: FilesystemIdentity,
    headroom?: Headroom | null,
    operations?: OperationBinding,
    park?: ParkKernelHold,
  ): FilesystemConnection;
  connectSibling?(
    identity: FilesystemIdentity,
    headroom?: Headroom | null,
    park?: ParkKernelHold,
  ): FilesystemConnection;
  detachSibling?(sibling: FilesystemIdentity): void;
  revoke(identity: FilesystemIdentity): void;
  reap(identity: FilesystemIdentity): void | Promise<void>;
  quiesce(identity: FilesystemIdentity): Promise<void>;
  /**
   * Every Worker that held the process's lanes has physically stopped. Called once per process,
   * after its fence and its ticket's physical stop. With `unmapped` false (an unproven exit, or a
   * memory group member whose stop is no exit proof) the lanes are only forgotten, and keep their
   * charges until their receipts.
   */
  releaseLanes?(identity: Pick<FilesystemIdentity, "pid">, unmapped: boolean): void;
  sweep?(): void;
}
export interface ProcessController {
  readonly signalDelegation?: SignalDelegation;
  filesystem?: FilesystemIdentity;
  acknowledged?(): boolean;
  launch?(context: ProcessContext): ProcessHandle | Promise<ProcessHandle>;
  startFailed?(error: unknown, active: () => boolean): void | Promise<void>;
  canConfirmExit?(): boolean;
  quiesce?(): void | Promise<void>;
  exited?(event: ChildExitEvent): void;
  revoke?(): void;
  /** Physical consumer cleanup, after its filesystem admission fence. */
  stop?(): void | Promise<void>;
  wake?(): void;
  /** Release adapter ancestry after this root and its descendants no longer need it. */
  retired?(): void;
}
export interface BrowserProcessBrokerOptions {
  readonly reservations: RuntimeReservations;
  /**
   * True while no embedder code could have reached a process directory through the public
   * process service. A retired command root's directory and transfer buffer return only then.
   */
  processesPrivate?: () => boolean;
  hostIdentity?: RuntimeHostIdentity | null;
  filesystem: ProcessFilesystem;
  /** Injectable lazy supervisor module loader; pipe-only roots never invoke it. */
  activate?: () => Promise<typeof import("../../proc/index.js")>;
  identities: ProcessIdentityAllocator;
  registry: ExecutableRegistry;
  table: ProcessTable;
  launch(context: ProcessContext): ProcessHandle | Promise<ProcessHandle>;
  launchCommand?(
    context: CommandProcessContext,
    capabilities: CommandCapabilities,
  ): ProcessHandle | Promise<ProcessHandle>;
  onError?(error: unknown): void;
  /** Opt-in metadata only; observers must not reenter process control. Exceptions are ignored. */
  onProcessAdmission?: ProcessAdmissionObserver;
  observeOperations?: boolean;
  notificationWorker?: WorkerSource;
  /** The process-owner Worker; the default resolves the package's own entry. */
  processOwnerWorker?: WorkerSource;
  /** Memory group policy (W1-W3). Groups are created only by a launch that asks for one. */
  memoryGroups?: MemoryGroupPolicyOptions;
  /** Fails closed on new process admission once program rollback/uninstall leaves dirty state. */
  assertProgramsCoherent?(): void;
  /** Lazily activate `runtime.network()` and return its `KernelSocketRouter` on socket use. */
  activateSocketRouter?(): Promise<KernelSocketRouter | undefined>;
  /** Return the active `KernelSocketRouter` without triggering network activation. */
  currentSocketRouter?(): KernelSocketRouter | undefined;
}
/** "new" leads a fresh group; "inherit" joins the parent's group; a handle joins that group. */
export type MemoryGroupLaunch = "new" | "inherit" | MemoryGroupHandle;
/** An external root's group membership. Settle it only after the root's agent physically stopped. */
export interface RootMemoryGroupMember {
  readonly group: MemoryGroupHandle;
  /** Broker-owned request field for the root worker; transfer `transfer` with it. */
  readonly request: MemoryGroupMemberRequest;
  readonly transfer: readonly Transferable[];
  /**
   * Call in finally after this root's native terminate attempt, before awaiting its end, with
   * what that `terminate()` returned. On Node its fulfilment is the only report that lets the
   * group prove the root's thread exited and reuse its memory.
   */
  terminating(terminated?: unknown): void;
  /** The embedder proved its root worker physically stopped. Idempotent. */
  stopped(): void;
}
export interface RuntimeRootOptions {
  readonly memory: readonly MemoryDeclaration[] | "group";
  readonly signalDelegation?: SignalDelegation;
  filesystem?: FilesystemIdentity;
  acknowledged?(): boolean;
  /** Takes every terminal byte of this root's processes, in order. Exclusive with tryOutput. */
  output?(fd: 1 | 2, data: Uint8Array): void;
  /**
   * Bounded terminal destination. Return the exact accepted prefix length, 0 to data.length.
   * The rest stays in its writer's bounded buffer and that writer waits, like a full TTY.
   * Call ProcessService.outputDrained(rootPid) when room returns. Exclusive with output.
   */
  tryOutput?(fd: 1 | 2, data: Uint8Array): number;
  quiesce?(): void | Promise<void>;
  stop?(): void | Promise<void>;
  wake?(): void;
  retired?(): void;
}
export interface WorkerLaunchOptions<T extends RuntimeWorkerRequest = RuntimeWorkerRequest> {
  /** Module entry stays inert until its first request. A fresh worker is created on demand. */
  worker: WorkerSource;
  readonly [preview1Launch]?: true;
  notificationWorker?: WorkerSource;
  /** Explicit internal proof profile. Source admission is still mandatory. */
  threaded?: ThreadLaunchOptions;
  /** Ownership moves to the broker, including all failed launch and termination paths. */
  network?: Preview1Network;
  /** Optional Page-only outbound TCP connector policy (never serialized to guest Workers). */
  networkConnect?: NetConnect;
  graphics?: GraphicsGrant;
  request: Omit<
    T,
    | "filesystem"
    | "runtimeProcess"
    | "startupStderr"
    | "hostIdentity"
    | "notifications"
    | "memoryObservation"
    | "observation"
    | "terminalOutput"
    | "memoryGroup"
    | "controlGrant"
    | "network"
    | "socketLane"
    | "parkLane"
    | "graphics"
  >;
  /** Join a memory group. Admission is reserved before the Worker is constructed. */
  memoryGroup?: MemoryGroupLaunch;
  /** Trusted adapter-created memories in addition to the module declarations. */
  memories?: readonly MemoryDeclaration[];
  cleanup?(): void;
  onMessage?(message: unknown, context: ProcessContext): void;
  wake?(): void;
  executableName?(name: string): string;
}
/** Latest sampled linear-memory bytes, retained until successful physical cleanup. */
export interface WorkerMemoryObservation {
  readonly pid: number;
  readonly parentPid: number;
  readonly rootPid: number;
  readonly job: number;
  readonly directory: string;
  /** null until actual memory becomes visible; may be stale between host boundaries. */
  readonly bytes: number | null;
}

export interface PendingLaunch {
  readonly observation: ProcessObservationTransfer;
  readonly start: ProcessStartRecord;
  acquiring: boolean;
  readonly acquired: Promise<void>;
  readonly settled: Promise<void>;
}

export interface RuntimeLaunch {
  active: boolean;
  pending?: PendingLaunch;
}

export interface ImageLaunch {
  readonly pending?: {
    readonly start: ProcessStartRecord;
    readonly acquired: Promise<void>;
    readonly settled: Promise<void>;
    readonly acquiring: boolean;
  };
}

export interface ImageControllerBindings {
  readonly controller?: ProcessController;
  readonly controllerQuiet: boolean;
  readonly revokeController?: () => void;
  readonly capturedControllerStop?: () => void | Promise<void>;
  readonly controllerNativeStop?: NativeStopHandle;
  readonly controllerNativeReturn?: NativeReturnFollowers;
  readonly fence?: Promise<void>;
  readonly controllerStopping?: {
    readonly pending: Promise<void>;
    readonly controllerStop: boolean;
  };
}

export interface ImageHost {
  suspended(): boolean;
  /** Register this image with the process owner; undefined when its root has no owner. */
  processOwnerImage(
    transport: WorkerProcessTransport,
    filesystem: FilesystemIdentity,
    extra?: OwnerImageExtra,
  ): { readonly key: number; readonly channel: ProcessOwnerChannel } | undefined;
  retireProcessOwnerImage(key: number): void;
  /** The launched image's Worker stop settled (terminate returned); close its attachment join. */
  processOwnerImageStopSettled(key: number): void;
  /** A launched image's exit proof settled (`true`: unmapped, `false`: unproven). */
  processOwnerImageStopped(key: number, unmapped: boolean): void;
  processOwnerGroupMemberStopped(key: number): void;
  /** What its Worker's terminate waits for on the image's attachment port. */
  processOwnerImageDrain(key: number, fenced: () => boolean): StopDrain;
  launchState(context: ProcessContext): ImageLaunch;
  nativeReturn(pid: number): (() => void) | undefined;
  takeController(pid: number): ImageControllerBindings;
  forgetController(pid: number): void;
  neverConstructed(error: object, pid: number): void;
  admitGroupMember(
    pid: number,
    transport: WorkerProcessTransport,
    join: MemoryGroupLaunch,
    ticket: Headroom | null,
  ): MemberLease;
  acknowledgeReplacement(pid: number, generation: number): Promise<void> | undefined;
  checkGroupIntents(pid: number, directory: string, buffer: SharedArrayBuffer): void;
  collect(pid: number): void;
  closeObservation(pid: number): void;
  failObservation(pid: number, error: unknown): void;
  finalizeProcess(pid: number): Promise<void>;
  retireController(pid: number, controller: ProcessController | undefined): void;
  quiesceProcess(pid: number): void | Promise<void>;
  signalStop(pid: number): void;
  watch(): void;
  report(error: unknown): void;
  runtimeMessage(message: WorkerProcessMessage, pid: number): Promise<void>;
  rejectRuntimeMessage(message: WorkerProcessMessage, pid: number): void;
  revokeExecAccess(pid: number, directory: string, generation: number): void;
}
