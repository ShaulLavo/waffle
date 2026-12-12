import type { CreatorLane } from "../transport/lane-layout.js"
import type { ExecSelection } from "../kernel/exec-successor.js"
import type { WorkerLifetimeReply } from "../../core/worker-exit-lock.js"
import type { LastRefDrop } from "../kernel/ofd.js"
import type {
  BytePath,
  CallerContext,
  ContentVersion,
  ExecutableCwdContext,
  FileIdentity,
  MountInfo,
  RootOptions,
  VfsExecutableProbe,
} from "../types.js"
import type { MountSpec } from "../public/types.js"
import type { WorkspaceBusy } from "../diskfs/workspace-lock.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { type WatchBatchKind } from "../../core/watch-batch-kind.js"
import { objectFreeze } from "../../proc/intrinsics/core.js"
import type { ImageRecord } from "../kernel/image-record.js"
import type { TaskBinding } from "../kernel/task-binding.js"

export const REPLY_SEND_FAILED = "REPLY_SEND_FAILED"

export class ReplySendError extends VfsErrnoError {
  /** The request itself succeeded in the kernel; only its reply was lost. */
  readonly succeeded: boolean

  constructor(message: string, succeeded: boolean) {
    super(Errno.EIO, message)
    this.succeeded = succeeded
  }
}

export class UnsupportedFormatError extends Error {
  override readonly name = "UnsupportedFormatError"
  readonly code = "UNSUPPORTED_FORMAT" as const

  constructor(message = "Workspace uses an unsupported legacy storage format") {
    super(message)
  }
}

export interface KernelWorkerMountConfig {
  readonly at: string
  readonly type: "tmpfs" | "diskfs" | "procfs" | "devfs"
  readonly workspace?: string
  /** An issued id from the workspace catalog: refused unless the catalog lists it. */
  readonly catalog?: boolean
  /** Backend of a named volume outside the catalog; a catalog row names its own. */
  readonly backend?: "opfs" | "indexeddb"
  readonly readOnly?: boolean
  readonly maxBytes?: number
  readonly rootMode?: number
  readonly createMountPoint?: boolean
  readonly noexec?: boolean
  readonly nodev?: boolean
  readonly opfsPort?: MessagePort
  /**
   * Loss reports from the page and retirement requests for the Worker behind `opfsPort`.
   * Only a disk opened over `opfsPort` uses it.
   */
  readonly opfsControl?: MessagePort
}

export interface KernelWorkerInitConfig {
  readonly mounts: readonly KernelWorkerMountConfig[]
  /** Shared devfs mount boot timestamp (ns) so page-stamped TTY tables match devfs. */
  readonly devfsBootTimeNs?: bigint
  readonly onBusy?: WorkspaceBusy
  /**
   * With `WorkspaceBusy.ERROR`, how long a busy workspace lock is awaited before failing, so a
   * reloading page's previous owner can finish releasing it.
   */
  readonly reloadGraceMs?: number
  /** Aggregate tmpfs memory budget in bytes (default 512 MiB). */
  readonly tmpfsBytes?: number
  /**
   * The page's shared-memory budget, which `/proc/meminfo` reports as `MemTotal`. Unset when the
   * platform declares no budget.
   */
  readonly memoryBytes?: number
  /**
   * Set when the page answers release requests: how long a takeover waits for its answer before
   * counting the silence as a decline. Without it, a takeover releases at once.
   */
  readonly releaseTimeoutMs?: number
}

/** Private to a filesystem that owns its kernel. Never sent on a guest lane. */
export interface OwnedKernelInit extends KernelWorkerInitConfig {
  readonly reservedBytes?: BigUint64Array<SharedArrayBuffer>
}

/** A kernel object the page reaches only through its table handle (Spec §12 proxies). */
export interface RemoteObjectRef {
  readonly handle: number
  /** The object's data members (`volume`, `version`, `size`, `identity`, `root`). */
  readonly props: Readonly<Record<string, RemoteValue>>
  /** An async iterator (`readdir`, `watch`), driven with `next` and `return`. */
  readonly iterator: boolean
}

/** Members of a kernel object whose results the page and the kernel Worker treat specially. */
export const RemoteMethod = objectFreeze({
  WATCH: "watch",
  READDIR: "readdir",
  READ: "read",
} as const)

/** The `kind` of a value crossing the kernel boundary. */
export const RemoteValueKind = objectFreeze({
  VALUE: "value",
  REMOTE: "remote",
  READ: "read",
} as const)

/** One value crossing the kernel boundary: plain data, a kernel object, or read bytes. */
export type RemoteValue =
  | { readonly kind: typeof RemoteValueKind.VALUE; readonly value: unknown }
  | { readonly kind: typeof RemoteValueKind.REMOTE; readonly ref: RemoteObjectRef }
  | { readonly kind: typeof RemoteValueKind.READ; readonly bytes: Uint8Array }

/** Marks an argument that names a page-held proxy, resolved back to its kernel object. */
export interface RemoteHandleArg {
  readonly remoteHandle: number
}

/** Replaces a caller-owned read buffer: the kernel reads into its own buffer of this length. */
export interface RemoteReadArg {
  readonly remoteReadLength: number
}

export interface AdmittedGuestLane {
  readonly laneId: number
  readonly context: number
  readonly sab: SharedArrayBuffer
  readonly doorbellPort: MessagePort
  readonly ownerEpoch: number
  readonly caller: CallerContext
}

/**
 * The kernel Worker's exit lock (exit-lock.ts): `holdExitLock` is answered with an `exit-lock`
 * notification once the Worker holds `name` for its life; `releaseExitLock` lets it go when the
 * page disposes a Worker it keeps. Both name the lock, as every reply does, so a page sharing a
 * Worker with an earlier client acts only on its own lock.
 */
/** The loss the page reports when the kernel Worker's exit lock is gone: exited or taken. */
export const KERNEL_EXITED = "VFS Kernel Worker exited"

export type KernelExitLockMessage =
  | { readonly type: "holdExitLock"; readonly name: string }
  | { readonly type: "releaseExitLock"; readonly name: string }

export interface SocketInstallSpec {
  readonly endpointId: number
  /** The endpoint is a datagram socket; the kernel publishes it in the slot's flags. */
  readonly datagram: boolean
  readonly cloexec: boolean
  readonly nonBlock: boolean
  readonly rights: bigint
  readonly label?: string
}

export interface InstalledSocketFd {
  readonly fd: number
  readonly slotIncarnation: number
}

export interface ReservedSocketSlot {
  readonly reservationId: number
  readonly fd: number
}

/** Result of context-authenticated POSIX AF_UNIX pathname bind (before Page listener commit). */
export interface PosixBoundSocketPath {
  readonly rootIno: number
  readonly mountKey: number
  readonly ino: number
  readonly rollbackId: number
}

/** Result of context-authenticated POSIX AF_UNIX pathname connect resolution. */
export interface PosixSocketKey {
  readonly rootIno: number
  readonly mountKey: number
  readonly ino: number
}

export interface ProcessContextRef {
  readonly contextKey: bigint
  readonly contextIncarnation: bigint
}

/** The `type` of every request the page sends the kernel Worker. */
export const KernelRequestType = objectFreeze({
  INIT: "init",
  ADMIT_LANE: "admitLane",
  ATTACH_LANE: "attachLane",
  INIT_PROCESS_CWD: "initProcessCwd",
  COMMIT_PROCESS_CWD: "commitProcessCwd",
  ROLLBACK_PROCESS_CWD: "rollbackProcessCwd",
  DETACH_LANE: "detachLane",
  SET_TTY_TABLE: "setTtyTable",
  SET_PROCESS_DIRECTORY: "setProcessDirectory",
  EXIT_PROCESS: "exitProcess",
  RETIRE_CONTEXT: "retireContext",
  RESERVE_EXEC: "reserveExec",
  POPULATE_EXEC: "populateExec",
  ATTACH_SPAWNED_LANE: "attachSpawnedLane",
  PUBLISH_PROCESS: "publishProcess",
  PUBLISH_IMAGE: "publishImage",
  ATTACH_AUTHORITY_LANE: "attachAuthorityLane",
  FENCE_SPAWN_LANE: "fenceSpawnLane",
  STAT: "stat",
  READ_FILE: "readFile",
  WRITE_FILE: "writeFile",
  CHMOD: "chmod",
  MKDIR: "mkdir",
  UNLINK: "unlink",
  RMDIR: "rmdir",
  REMOVE: "remove",
  RENAME: "rename",
  LOOKUP: "lookup",
  LIST_FILES: "listFiles",
  READLINK: "readlink",
  RESOLVE_PATH: "resolvePath",
  ACQUIRE_EXECUTABLE_LEASE: "acquireExecutableLease",
  READ_EXECUTABLE_LEASE: "readExecutableLease",
  RELEASE_EXECUTABLE_LEASE: "releaseExecutableLease",
  PROBE_EXECUTABLE: "probeExecutable",
  STAT_FILE_IDENTITY: "statFileIdentity",
  MATCH_FILE_CONTENT: "matchFileContent",
  SYMLINK: "symlink",
  WATCH_OPEN: "watchOpen",
  WATCH_CLOSE: "watchClose",
  BIND_SOCKET_PATH: "bindSocketPath",
  CONNECT_SOCKET_PATH: "connectSocketPath",
  UNBIND_SOCKET_PATH: "unbindSocketPath",
  OPEN_DIR_HANDLE: "openDirHandle",
  CLOSE_DIR_HANDLE: "closeDirHandle",
  OPEN_SOCKET_SCOPE: "openSocketScope",
  SCOPE_BIND_SOCKET: "scopeBindSocket",
  SCOPE_CONNECT_SOCKET: "scopeConnectSocket",
  SCOPE_UNBIND_SOCKET: "scopeUnbindSocket",
  CLOSE_SOCKET_SCOPE: "closeSocketScope",
  GET_PROCESS_CONTEXT: "getProcessContext",
  INSTALL_SOCKET_FDS: "installSocketFds",
  RESERVE_SOCKET_SLOT: "reserveSocketSlot",
  COMMIT_SOCKET_SLOT: "commitSocketSlot",
  CANCEL_SOCKET_SLOT: "cancelSocketSlot",
  CANCEL_WORKER_SOCKET_RESERVATIONS: "cancelWorkerSocketReservations",
  BIND_PROCESS_SOCKET_PATH: "bindProcessSocketPath",
  COMMIT_SOCKET_PATH: "commitSocketPath",
  ROLLBACK_SOCKET_PATH: "rollbackSocketPath",
  CONNECT_PROCESS_SOCKET_PATH: "connectProcessSocketPath",
  REGISTER_PIN_TABLE: "registerPinTable",
  UNREGISTER_PIN_TABLE: "unregisterPinTable",
  SYNC: "sync",
  DRAIN: "drain",
  ROOT_OPEN: "rootOpen",
  OBJECT_CALL: "objectCall",
  OBJECT_RELEASE: "objectRelease",
  MOUNT_LIST: "mountList",
  RECONCILE: "reconcile",
  MOUNT_ADD: "mountAdd",
  MOUNT_BIND: "mountBind",
  MOUNT_REMOVE: "mountRemove",
  VIEW_PORT: "viewPort",
  END_PARKED_WAITS: "endParkedWaits",
  SERVE_KERNEL_ENDPOINTS: "serveKernelEndpoints",
  ANSWER_PAGE_REQUEST: "answerPageRequest",
  DISPOSE: "dispose",
} as const)

export type KernelWorkerRequest =
  | {
      /** The page serves the pipes it attached: lanes may hand the kernel their rings from now. */
      readonly id: number
      readonly type: typeof KernelRequestType.SERVE_KERNEL_ENDPOINTS
    }
  | {
      /**
       * The page's one answer to the kernel's request `request` (a pipe ring's `REQUEST` or
       * `CREATE`, or a cursor's `REQUEST`). It comes as a request of its own, not on a one-shot
       * reply port: Firefox fails to deliver a `SharedArrayBuffer` posted on a port its sender
       * closes in the same task.
       */
      readonly id: number
      readonly type: typeof KernelRequestType.ANSWER_PAGE_REQUEST
      readonly request: number
      readonly value: unknown
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.INIT
      readonly config: KernelWorkerInitConfig
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.ADMIT_LANE
      readonly context: number
      readonly caller?: CallerContext
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.ATTACH_LANE
      readonly creator?: CreatorLane
      readonly laneId: number
      readonly context: number
      readonly sab: SharedArrayBuffer
      readonly doorbellPort: MessagePort
      readonly caller?: CallerContext
      readonly generation?: number
      readonly slotTable?: SharedArrayBuffer
      readonly park?: SharedArrayBuffer
      readonly retiresChildContextKey?: bigint
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.INIT_PROCESS_CWD
      readonly context: number
      readonly caller?: CallerContext
      readonly cwd: string
      /** The image of the program the root runs, applied when the adoption commits. */
      readonly image?: ImageRecord
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.COMMIT_PROCESS_CWD
      readonly txId: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.ROLLBACK_PROCESS_CWD
      readonly txId: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.DETACH_LANE
      readonly laneId: number
      readonly releasePin?: boolean
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.SET_TTY_TABLE
      readonly context: number
      readonly buffer: SharedArrayBuffer | null
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.RETIRE_CONTEXT
      readonly context: number
      readonly successor: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.EXIT_PROCESS
      readonly context: number
      readonly retiresChildContextKey?: bigint
    }
  /** The page reserves a same-task record, attaches its lane, then requests the snapshot. */
  | (ExecSelection & {
      readonly id: number
      readonly type: typeof KernelRequestType.RESERVE_EXEC
      readonly sourceContext: number
      readonly childContext: number
      readonly image?: ImageRecord
    })
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.POPULATE_EXEC
      readonly context: number
    }
  /**
   * Attach a spawned lane: `adopt` the pending record a spawn or exec staged, or `create` one for
   * a spawned child whose context has never been used.
   */
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.ATTACH_SPAWNED_LANE
      readonly laneId: number
      readonly context: number
      readonly sab: SharedArrayBuffer
      readonly doorbellPort: MessagePort
      readonly mode: "adopt" | "create"
      readonly sourceContext: number
      /** Only a newly created spawn record takes a task here. */
      readonly task?: TaskBinding
      /** The program a `create` record runs; absent, it keeps the source's. */
      readonly image?: ImageRecord
      readonly parentCaller: CallerContext
      readonly generation?: number
      readonly slotTable?: SharedArrayBuffer
      readonly park?: SharedArrayBuffer
      readonly retiresChildContextKey?: bigint
      readonly cwd?: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.PUBLISH_PROCESS
      readonly context: number
    }
  /** Map a process root's directory read-only for `/proc`, or drop it with `null`. */
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.SET_PROCESS_DIRECTORY
      readonly root: number
      readonly directory: SharedArrayBuffer | null
    }
  /** The page resolved a context's image: the argv it runs and the file it leased. */
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.PUBLISH_IMAGE
      readonly context: number
      readonly argv: readonly string[]
      readonly exePath?: string
    }
  /** Admit the process owner's authority lane; its id tags the records it clones. */
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.ATTACH_AUTHORITY_LANE
      readonly laneId: number
      readonly sab: SharedArrayBuffer
      readonly doorbellPort?: MessagePort
    }
  /** Seal an authority lane, join its in-flight request, then reap its pending records. */
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.FENCE_SPAWN_LANE
      readonly laneId: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.STAT
      readonly path: string
      readonly follow?: boolean
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.READ_FILE
      readonly path: string
      readonly maxBytes?: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.WRITE_FILE
      /** Create the installer marker and its parent directories only on supported mounts. */
      readonly programMarker?: true
      readonly path: string
      readonly bytes: Uint8Array
      readonly durable?: boolean
      readonly exclusive?: boolean
      readonly mode?: number
      readonly ifContent?: Uint8Array
      readonly ifIdentity?: FileIdentity
      readonly ifContentVersion?: ContentVersion
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.CHMOD
      readonly path: string
      readonly mode: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.MKDIR
      readonly path: string
      readonly recursive?: boolean
      readonly mode?: number
    }
  | { readonly id: number; readonly type: typeof KernelRequestType.UNLINK; readonly path: string }
  | { readonly id: number; readonly type: typeof KernelRequestType.RMDIR; readonly path: string }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.REMOVE
      readonly path: string
      readonly recursive?: boolean
      readonly ifContent?: Uint8Array
      readonly ifIdentity?: FileIdentity
      readonly ifContentVersion?: ContentVersion
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.RENAME
      readonly from: string
      readonly to: string
    }
  | { readonly id: number; readonly type: typeof KernelRequestType.LOOKUP; readonly path: string }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.LIST_FILES
      readonly path: string
    }
  | { readonly id: number; readonly type: typeof KernelRequestType.READLINK; readonly path: string }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.RESOLVE_PATH
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.ACQUIRE_EXECUTABLE_LEASE
      readonly path: string
      readonly cwd?: ExecutableCwdContext
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.READ_EXECUTABLE_LEASE
      readonly leaseId: number
      readonly maxBytes: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.RELEASE_EXECUTABLE_LEASE
      readonly leaseId: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.PROBE_EXECUTABLE
      readonly path: string
      readonly cwd?: ExecutableCwdContext
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.STAT_FILE_IDENTITY
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.MATCH_FILE_CONTENT
      readonly path: string
      readonly expected: Uint8Array
      readonly ifRevisions?: readonly {
        readonly fileIdentity: FileIdentity
        readonly contentVersion?: ContentVersion
      }[]
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.SYMLINK
      readonly target: string
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.WATCH_OPEN
      readonly path: string
      readonly recursive?: boolean
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.WATCH_CLOSE
      readonly watchId: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.BIND_SOCKET_PATH
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.CONNECT_SOCKET_PATH
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.UNBIND_SOCKET_PATH
      readonly path: string
      readonly expectedIno?: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.OPEN_DIR_HANDLE
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.CLOSE_DIR_HANDLE
      readonly handle: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.OPEN_SOCKET_SCOPE
      readonly context: number
      readonly dirHandle: number
      readonly caller: CallerContext
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.SCOPE_BIND_SOCKET
      readonly scopeId: number
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.SCOPE_CONNECT_SOCKET
      readonly scopeId: number
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.SCOPE_UNBIND_SOCKET
      readonly scopeId: number
      readonly bindingId: number
      readonly unlink: boolean
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.CLOSE_SOCKET_SCOPE
      readonly scopeId: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.GET_PROCESS_CONTEXT
      readonly context: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.INSTALL_SOCKET_FDS
      readonly contextKey: bigint
      readonly contextIncarnation: bigint
      readonly ownerToken: number
      readonly endpoints: readonly SocketInstallSpec[]
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.RESERVE_SOCKET_SLOT
      readonly contextKey: bigint
      readonly contextIncarnation: bigint
      readonly ownerToken: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.COMMIT_SOCKET_SLOT
      readonly reservationId: number
      readonly endpointId: number
      readonly datagram: boolean
      readonly cloexec: boolean
      readonly nonBlock: boolean
      readonly rights: bigint
      readonly label?: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.CANCEL_SOCKET_SLOT
      readonly reservationId: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.CANCEL_WORKER_SOCKET_RESERVATIONS
      readonly ownerToken: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.BIND_PROCESS_SOCKET_PATH
      readonly contextKey: bigint
      readonly contextIncarnation: bigint
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.COMMIT_SOCKET_PATH
      readonly rollbackId: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.ROLLBACK_SOCKET_PATH
      readonly rollbackId: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.CONNECT_PROCESS_SOCKET_PATH
      readonly contextKey: bigint
      readonly contextIncarnation: bigint
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.REGISTER_PIN_TABLE
      readonly tableId: number
      readonly sab: SharedArrayBuffer
      /** The router's one-word drop sequence the kernel publishes into (`SocketDropSequence`). */
      readonly drops: SharedArrayBuffer
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.UNREGISTER_PIN_TABLE
      readonly tableId: number
    }
  | { readonly id: number; readonly type: typeof KernelRequestType.SYNC }
  | { readonly id: number; readonly type: typeof KernelRequestType.DRAIN }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.ROOT_OPEN
      readonly path: BytePath
      readonly options?: RootOptions
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.OBJECT_CALL
      readonly handle: number
      readonly method: string
      readonly args: readonly unknown[]
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.OBJECT_RELEASE
      readonly handle: number
    }
  | { readonly id: number; readonly type: typeof KernelRequestType.MOUNT_LIST }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.RECONCILE
      readonly volume: string
      readonly operation: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.MOUNT_ADD
      readonly spec: MountSpec
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.MOUNT_BIND
      readonly source: number
      readonly at: BytePath
      readonly readOnly: boolean
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.MOUNT_REMOVE
      readonly mountId: string
      readonly detach?: boolean
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.VIEW_PORT
      readonly port: MessagePort
      readonly root?: number
      readonly writable: boolean
      readonly terminals: readonly { readonly id: string }[]
      readonly surfaces: readonly { readonly id: string }[]
    }
  /**
   * Never joined: ends every wait that only another owner or a change could end, workspace lock
   * waits and parked watch reads, then answers. Disposal sends it first.
   */
  | { readonly id: number; readonly type: typeof KernelRequestType.END_PARKED_WAITS }
  | { readonly id: number; readonly type: typeof KernelRequestType.DISPOSE }

/** The kernel requests whose `type` is one of `T`. */
export type KernelRequestOf<T extends KernelWorkerRequest["type"]> = Extract<
  KernelWorkerRequest,
  { readonly type: T }
>

/**
 * A guard for one owner's subset of kernel requests, so each owner's dispatch switch covers
 * exactly its own requests and the dispatcher narrows what remains by exclusion.
 */
export function kernelRequestGuard<T extends KernelWorkerRequest["type"]>(
  types: readonly T[],
): (req: KernelWorkerRequest) => req is KernelRequestOf<T> {
  const members: ReadonlySet<string> = new Set(types)
  return (req): req is KernelRequestOf<T> => members.has(req.type)
}

/**
 * `init`'s answer. `rootBackend`: where the diskfs root at `/` is stored, which the catalog may
 * choose over the requested storage; absent without a diskfs root. Unless it is `"opfs"`, the
 * kernel closed the page's OPFS port, and the page retires its OPFS I/O Worker.
 */
export interface KernelWorkerInitResult {
  readonly value: { readonly rootBackend?: "opfs" | "indexeddb" }
  readonly mounts: readonly MountInfo[]
}

export interface HostWatchNotification {
  readonly type: "watch-event"
  readonly watchId: number
  readonly kind: WatchBatchKind
  readonly events: readonly {
    readonly type: "change" | "rename"
    readonly name: string | null
  }[]
}

/**
 * The kernel lost its authority (a storage Worker died, or another owner took the workspace
 * over). The page fences the runtime as for a kernel Worker crash.
 */
interface HostOwnerLostNotification {
  readonly type: "owner-lost"
  readonly message: string
  /** Set when the loss is the named exit lock being taken from the Worker. */
  readonly exitLock?: string
}

/** The Worker holds exit lock `name` for its life, or (`held: false`) could not take it. */
interface HostExitLockNotification {
  readonly type: "exit-lock"
  readonly name: string
  readonly held: boolean
}

/**
 * Another owner asked to take `workspace` over. The page answers `"release"` or `"decline"` on
 * `reply` once its release handler settles; the kernel closes no disk before then. `reply` is
 * this attempt's own port, closed once the kernel decides, so a late answer reaches nobody. The
 * kernel declines at `expiresAt` (epoch ms): the page skips a request it receives later and gives
 * its handler only the time left.
 */
interface HostReleaseRequestNotification {
  readonly type: "release-request"
  readonly workspace: string
  readonly expiresAt: number
  readonly reply: MessagePort
}

interface HostLastFdClosedNotification {
  readonly type: "last-fd-closed"
  readonly drop: LastRefDrop
  /** The drop's number in `SocketDropSequence`, published before this event posts. */
  readonly sequence: number
}

interface HostLastRefDropNotification {
  readonly type: "last-ref-drop"
  readonly drop: LastRefDrop
  /** The drop's number in `SocketDropSequence`, published before this event posts. */
  readonly sequence: number
}

/** The notifications the kernel sends the page about the pipe rings it holds. */
export const PipeRingEventType = objectFreeze({
  REQUEST: "pipe-ring-request",
  RELEASED: "pipe-ring-released",
  FAULT: "pipe-ring-fault",
  CREATE: "pipe-ring-create",
} as const)
type PipeRingEventType = (typeof PipeRingEventType)[keyof typeof PipeRingEventType]

/**
 * The kernel needs the shared state of pipe `pipeId`, whose ring it holds for a lane, to relay a
 * transfer or release a reference. The page answers the `PipeSharedHandle`, once the pipe's notice
 * from the root of fs context `installer`, which installed the end, arrived, or `undefined` when it
 * no longer serves the pipe, as `ANSWER_PAGE_REQUEST` for `request`, and keeps the pipe's buffers
 * until `RELEASED` or the kernel's proven stop.
 */
interface HostPipeRingRequestNotification {
  readonly type: typeof PipeRingEventType.REQUEST
  readonly pipeId: string
  readonly installer: number
  readonly request: number
}

/** The kernel no longer maps pipe `pipeId`. */
interface HostPipeRingReleasedNotification {
  readonly type: typeof PipeRingEventType.RELEASED
  readonly pipeId: string
}

/**
 * The kernel needs a new FIFO pipe for an opener in fs context `opener`. The page creates it under
 * the kernel FIFO holder row of that context's root, charges it to the root's process directory,
 * and answers its `PipeSharedHandle`, or `undefined` when the root is not adopted, as
 * `ANSWER_PAGE_REQUEST` for `request`. The
 * kernel maps the pipe from then until `RELEASED`.
 */
interface HostPipeRingCreateNotification {
  readonly type: typeof PipeRingEventType.CREATE
  readonly opener: number
  readonly request: number
}

/** The kernel could not release a pipe ring reference it holds; the page reports it. */
interface HostPipeRingFaultNotification {
  readonly type: typeof PipeRingEventType.FAULT
  readonly message: string
}

/** The notifications the kernel sends the page about the synthetic-file cursors it relays. */
export const CursorEventType = objectFreeze({
  REQUEST: "cursor-request",
  RELEASED: "cursor-released",
} as const)
type CursorEventType = (typeof CursorEventType)[keyof typeof CursorEventType]

/**
 * The kernel needs cursor `cursor`'s cell to relay an operation on a synthetic file. The page
 * answers the cell once a lane has posted it, or `undefined` once nothing will, as
 * `ANSWER_PAGE_REQUEST` for `request`.
 */
interface HostCursorRequestNotification {
  readonly type: typeof CursorEventType.REQUEST
  readonly cursor: string
  /** The fs context that installed the description, whose lane posted the cell. */
  readonly installer: number
  readonly request: number
}

/** The description that installed cursor `cursor` is gone: the page drops the cell. */
interface HostCursorReleasedNotification {
  readonly type: typeof CursorEventType.RELEASED
  readonly cursor: string
}

/** The notifications the kernel sends the page about the terminal endpoints it holds. */
export const TerminalEventType = objectFreeze({
  RELEASED: "terminal-released",
} as const)
type TerminalEventType = (typeof TerminalEventType)[keyof typeof TerminalEventType]

/**
 * The process's last slot of terminal endpoint `endpointId` closed in a lane that did not release
 * its hold: the page has the process owner release the hold it keeps for the epoch of fs context
 * `installer`, whose lane installed the endpoint. Once that epoch ended, nothing is left to release.
 */
interface HostTerminalReleasedNotification {
  readonly type: typeof TerminalEventType.RELEASED
  readonly endpointId: number
  readonly installer: number
}

/** Watch notification for a lane parked on `directory.wake` with `WORD_WATCH_KICK_ARMED`. */
interface HostWatchWakeNotification {
  readonly type: "watch-wake"
  readonly laneId: number
}

/** Unsolicited kernel-to-page messages. */
export type KernelWorkerNotification =
  | WorkerLifetimeReply
  | HostWatchNotification
  | HostOwnerLostNotification
  | HostExitLockNotification
  | HostReleaseRequestNotification
  | HostLastFdClosedNotification
  | HostLastRefDropNotification
  | HostPipeRingRequestNotification
  | HostPipeRingReleasedNotification
  | HostPipeRingFaultNotification
  | HostPipeRingCreateNotification
  | HostCursorRequestNotification
  | HostCursorReleasedNotification
  | HostTerminalReleasedNotification
  | HostWatchWakeNotification

/** A notification about the pipe rings the kernel holds. */
export type PipeRingEvent = Extract<KernelWorkerNotification, { readonly type: PipeRingEventType }>

const PIPE_RING_EVENT_TYPES: ReadonlySet<string> = new Set(Object.values(PipeRingEventType))

export function isPipeRingEvent(data: KernelWorkerNotification): data is PipeRingEvent {
  return PIPE_RING_EVENT_TYPES.has(data.type)
}

/** A notification about the synthetic-file cursors the kernel relays. */
export type CursorEvent = Extract<KernelWorkerNotification, { readonly type: CursorEventType }>

const CURSOR_EVENT_TYPES: ReadonlySet<string> = new Set(Object.values(CursorEventType))

export function isCursorEvent(data: KernelWorkerNotification): data is CursorEvent {
  return CURSOR_EVENT_TYPES.has(data.type)
}

/** A notification about the terminal endpoints the kernel holds. */
export type TerminalEvent = Extract<KernelWorkerNotification, { readonly type: TerminalEventType }>

const TERMINAL_EVENT_TYPES: ReadonlySet<string> = new Set(Object.values(TerminalEventType))

export function isTerminalEvent(data: KernelWorkerNotification): data is TerminalEvent {
  return TERMINAL_EVENT_TYPES.has(data.type)
}

/** Posts one notification to the page, moving `transfer` with it. */
export type KernelEventSink = (msg: KernelWorkerNotification, transfer?: Transferable[]) => void

export type KernelWorkerResponse =
  | {
      readonly id: number
      readonly ok: true
      readonly result?: unknown
      /** Another part or a terminal reply follows under this request ID. */
      readonly more?: true
    }
  | {
      readonly id: number
      readonly ok: false
      readonly errno?: number
      readonly code?: string
      /** The requested unmount removed a mount before reporting its error. */
      readonly mountTableChanged?: true
      /** With `REPLY_SEND_FAILED`: the request succeeded, and only its reply was lost. */
      readonly succeeded?: true
      readonly message: string
    }

/** Canonical name of an absolute path, walked without following its final symlink. */
export type HostResolvedPath = { readonly path: string } & (
  | { readonly kind: "file" | "dir" | "socket" | "fifo" }
  | { readonly kind: "symlink"; readonly target: string }
)

/** Unpinned executable probe result evaluated for the guest principal (`1000:1000`). */
export interface HostExecutableProbe extends Omit<VfsExecutableProbe, "size"> {
  readonly size: number
}

/** Pinned executable lease reply held in the VFS kernel until released. */
export interface HostAcquiredExecutableLease extends HostExecutableProbe {
  readonly leaseId: number
}

export interface HostFileIdentityRevision {
  readonly fileIdentity: FileIdentity
  readonly contentVersion: ContentVersion
}

export interface HostWriteFileResult {
  readonly durable: boolean
  readonly file?: FileIdentity
  readonly contentVersion?: ContentVersion
}

export type FileMatchResult =
  | {
      readonly matched: true
      readonly file: FileIdentity
      readonly contentVersion: ContentVersion
    }
  | { readonly matched: false }

interface EntryStat {
  ino: number
  mtime: number
  ctime: number
}

type LeafEntry = EntryStat &
  ({ kind: "file" } | { kind: "socket" } | { kind: "fifo" } | { kind: "symlink"; target: string })

export type EntryMetadata = LeafEntry | (EntryStat & { kind: "dir" })
export type Entry = LeafEntry | (EntryStat & { kind: "dir"; children: Map<string, EntryMetadata> })
