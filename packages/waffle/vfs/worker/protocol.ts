import type { WorkerLifetimeReply } from "../../core/worker-exit-lock.js";
import type { LastRefDrop } from "../kernel/ofd.js";
import type {
  BytePath,
  CallerContext,
  ContentVersion,
  ExecutableCwdContext,
  FileIdentity,
  MetadataVersion,
  MountInfo,
  NamespaceVersion,
  RootOptions,
} from "../types.js";
import type { MountSpec } from "../public/types.js";
import { Errno, VfsErrnoError } from "../errno.js";

export const REPLY_SEND_FAILED = "REPLY_SEND_FAILED";

export class ReplySendError extends VfsErrnoError {
  /** The request itself succeeded in the kernel; only its reply was lost. */
  readonly succeeded: boolean;

  constructor(message: string, succeeded: boolean) {
    super(Errno.EIO, message);
    this.succeeded = succeeded;
  }
}

export class UnsupportedFormatError extends Error {
  override readonly name = "UnsupportedFormatError";
  readonly code = "UNSUPPORTED_FORMAT" as const;

  constructor(message = "Workspace uses an unsupported legacy storage format") {
    super(message);
  }
}

export interface KernelWorkerMountConfig {
  readonly at: string;
  readonly type: "tmpfs" | "diskfs" | "procfs" | "devfs";
  readonly workspace?: string;
  /** An issued id from the workspace catalog: refused unless the catalog lists it. */
  readonly catalog?: boolean;
  /** Backend of a named volume outside the catalog; a catalog row names its own. */
  readonly backend?: "opfs" | "indexeddb";
  readonly readOnly?: boolean;
  readonly maxBytes?: number;
  readonly rootMode?: number;
  readonly createMountPoint?: boolean;
  readonly noexec?: boolean;
  readonly nodev?: boolean;
  readonly opfsPort?: MessagePort;
  /**
   * Loss reports from the page and retirement requests for the Worker behind `opfsPort`.
   * Only a disk opened over `opfsPort` uses it.
   */
  readonly opfsControl?: MessagePort;
}

export interface KernelWorkerInitConfig {
  readonly mounts: readonly KernelWorkerMountConfig[];
  /** Shared devfs mount boot timestamp (ns) so page-stamped TTY tables match devfs. */
  readonly devfsBootTimeNs?: bigint;
  readonly onBusy?: "error" | "wait";
  /**
   * With `onBusy: "error"`, how long a busy workspace lock is awaited before failing, so a
   * reloading page's previous owner can finish releasing it.
   */
  readonly reloadGraceMs?: number;
  /** Aggregate tmpfs memory budget in bytes (default 512 MiB). */
  readonly tmpfsBytes?: number;
  /**
   * Set when the page answers release requests: how long a takeover waits for its answer before
   * counting the silence as a decline. Without it, a takeover releases at once.
   */
  readonly releaseTimeoutMs?: number;
}

/** A kernel object the page reaches only through its table handle (Spec §12 proxies). */
export interface RemoteObjectRef {
  readonly handle: number;
  /** The object's data members (`volume`, `version`, `size`, `identity`, `root`). */
  readonly props: Readonly<Record<string, RemoteValue>>;
  /** An async iterator (`readdir`, `watch`), driven with `next` and `return`. */
  readonly iterator: boolean;
}

/** One value crossing the kernel boundary: plain data, a kernel object, or read bytes. */
export type RemoteValue =
  | { readonly kind: "value"; readonly value: unknown }
  | { readonly kind: "remote"; readonly ref: RemoteObjectRef }
  | { readonly kind: "read"; readonly bytes: Uint8Array };

/** Marks an argument that names a page-held proxy, resolved back to its kernel object. */
export interface RemoteHandleArg {
  readonly remoteHandle: number;
}

/** Replaces a caller-owned read buffer: the kernel reads into its own buffer of this length. */
export interface RemoteReadArg {
  readonly remoteReadLength: number;
}

export interface AdmittedGuestLane {
  readonly laneId: number;
  readonly pid: number;
  readonly sab: SharedArrayBuffer;
  readonly doorbellPort: MessagePort;
  readonly ownerEpoch: number;
  readonly caller: CallerContext;
}

/**
 * The kernel Worker's exit lock (exit-lock.ts): `holdExitLock` is answered with an `exit-lock`
 * notification once the Worker holds `name` for its life; `releaseExitLock` lets it go when the
 * page disposes a Worker it keeps. Both name the lock, as every reply does, so a page sharing a
 * Worker with an earlier client acts only on its own lock.
 */
/** The loss the page reports when the kernel Worker's exit lock is gone: exited or taken. */
export const KERNEL_EXITED = "VFS Kernel Worker exited";

export type KernelExitLockMessage =
  | { readonly type: "holdExitLock"; readonly name: string }
  | { readonly type: "releaseExitLock"; readonly name: string };

export interface SocketInstallSpec {
  readonly endpointId: number;
  readonly cloexec: boolean;
  readonly nonBlock: boolean;
  readonly rights: bigint;
  readonly label?: string;
}

export interface InstalledSocketFd {
  readonly fd: number;
  readonly slotIncarnation: number;
}

export interface ReservedSocketSlot {
  readonly reservationId: number;
  readonly fd: number;
}

/** Result of context-authenticated POSIX AF_UNIX pathname bind (before Page listener commit). */
export interface PosixBoundSocketPath {
  readonly rootIno: number;
  readonly mountKey: number;
  readonly ino: number;
  readonly rollbackId: number;
}

/** Result of context-authenticated POSIX AF_UNIX pathname connect resolution. */
export interface PosixSocketKey {
  readonly rootIno: number;
  readonly mountKey: number;
  readonly ino: number;
}

export interface ProcessContextRef {
  readonly contextKey: bigint;
  readonly contextIncarnation: bigint;
}

export type KernelWorkerRequest =
  | { readonly id: number; readonly type: "init"; readonly config: KernelWorkerInitConfig }
  | {
      readonly id: number;
      readonly type: "admitLane";
      readonly pid: number;
      readonly caller?: CallerContext;
    }
  | {
      readonly id: number;
      readonly type: "attachLane";
      readonly laneId: number;
      readonly pid: number;
      readonly sab: SharedArrayBuffer;
      readonly doorbellPort: MessagePort;
      readonly caller?: CallerContext;
      readonly generation?: number;
      readonly slotTable?: SharedArrayBuffer;
      readonly park?: SharedArrayBuffer;
      readonly retiresChildContextKey?: bigint;
    }
  | {
      readonly id: number;
      readonly type: "initProcessCwd";
      readonly pid: number;
      readonly caller?: CallerContext;
      readonly cwd: string;
    }
  | {
      readonly id: number;
      readonly type: "commitProcessCwd";
      readonly txId: number;
    }
  | {
      readonly id: number;
      readonly type: "rollbackProcessCwd";
      readonly txId: number;
    }
  | {
      readonly id: number;
      readonly type: "detachLane";
      readonly laneId: number;
      readonly releasePin?: boolean;
    }
  | {
      readonly id: number;
      readonly type: "setTtyTable";
      readonly pid: number;
      readonly buffer: SharedArrayBuffer | null;
    }
  | {
      readonly id: number;
      readonly type: "exitProcess";
      readonly pid: number;
      readonly retiresChildContextKey?: bigint;
    }
  /** Clone `fds` of live `parentPid` into a new staged record pending under the sending port. */
  | {
      readonly id: number;
      readonly type: "spawnFds";
      readonly parentPid: number;
      readonly childPid: number;
      readonly fds: readonly number[];
      readonly expectedIncarnations?: readonly number[];
    }
  /** Attach a spawned lane: `adopt` a pending record, or `create` one for a pid never used. */
  | {
      readonly id: number;
      readonly type: "attachSpawnedLane";
      readonly laneId: number;
      readonly pid: number;
      readonly sab: SharedArrayBuffer;
      readonly doorbellPort: MessagePort;
      readonly mode: "adopt" | "create";
      readonly parentPid: number;
      readonly parentCaller: CallerContext;
      readonly generation?: number;
      readonly slotTable?: SharedArrayBuffer;
      readonly park?: SharedArrayBuffer;
      readonly retiresChildContextKey?: bigint;
      readonly cwd?: string;
    }
  | { readonly id: number; readonly type: "publishProcess"; readonly pid: number }
  /** Admit the process owner's authority lane; its id tags the records it clones. */
  | {
      readonly id: number;
      readonly type: "attachAuthorityLane";
      readonly laneId: number;
      readonly sab: SharedArrayBuffer;
      readonly doorbellPort?: MessagePort;
    }
  /** Seal an authority lane, join its in-flight request, then reap its pending records. */
  | { readonly id: number; readonly type: "fenceSpawnLane"; readonly laneId: number }
  | { readonly id: number; readonly type: "stat"; readonly path: string; readonly follow?: boolean }
  | {
      readonly id: number;
      readonly type: "readFile";
      readonly path: string;
      readonly maxBytes?: number;
    }
  | {
      readonly id: number;
      readonly type: "writeFile";
      readonly path: string;
      readonly bytes: Uint8Array;
      readonly durable?: boolean;
      readonly exclusive?: boolean;
      readonly mode?: number;
      readonly ifContent?: Uint8Array;
      readonly ifIdentity?: FileIdentity;
      readonly ifContentVersion?: ContentVersion;
    }
  | { readonly id: number; readonly type: "chmod"; readonly path: string; readonly mode: number }
  | {
      readonly id: number;
      readonly type: "mkdir";
      readonly path: string;
      readonly recursive?: boolean;
      readonly mode?: number;
    }
  | { readonly id: number; readonly type: "unlink"; readonly path: string }
  | { readonly id: number; readonly type: "rmdir"; readonly path: string }
  | {
      readonly id: number;
      readonly type: "remove";
      readonly path: string;
      readonly recursive?: boolean;
      readonly ifContent?: Uint8Array;
      readonly ifIdentity?: FileIdentity;
      readonly ifContentVersion?: ContentVersion;
    }
  | { readonly id: number; readonly type: "rename"; readonly from: string; readonly to: string }
  | { readonly id: number; readonly type: "lookup"; readonly path: string }
  | { readonly id: number; readonly type: "listFiles"; readonly path: string }
  | { readonly id: number; readonly type: "readlink"; readonly path: string }
  | { readonly id: number; readonly type: "resolvePath"; readonly path: string }
  | {
      readonly id: number;
      readonly type: "acquireExecutableLease";
      readonly path: string;
      readonly cwd?: ExecutableCwdContext;
    }
  | {
      readonly id: number;
      readonly type: "readExecutableLease";
      readonly leaseId: number;
      readonly maxBytes: number;
    }
  | {
      readonly id: number;
      readonly type: "releaseExecutableLease";
      readonly leaseId: number;
    }
  | {
      readonly id: number;
      readonly type: "probeExecutable";
      readonly path: string;
      readonly cwd?: ExecutableCwdContext;
    }
  | {
      readonly id: number;
      readonly type: "statFileIdentity";
      readonly path: string;
    }
  | {
      readonly id: number;
      readonly type: "matchFileContent";
      readonly path: string;
      readonly expected: Uint8Array;
      readonly ifRevisions?: readonly {
        readonly fileIdentity: FileIdentity;
        readonly contentVersion?: ContentVersion;
      }[];
    }
  | {
      readonly id: number;
      readonly type: "symlink";
      readonly target: string;
      readonly path: string;
    }
  | {
      readonly id: number;
      readonly type: "watchOpen";
      readonly path: string;
      readonly recursive?: boolean;
    }
  | { readonly id: number; readonly type: "watchClose"; readonly watchId: number }
  | { readonly id: number; readonly type: "bindSocketPath"; readonly path: string }
  | { readonly id: number; readonly type: "connectSocketPath"; readonly path: string }
  | {
      readonly id: number;
      readonly type: "unbindSocketPath";
      readonly path: string;
      readonly expectedIno?: number;
    }
  | { readonly id: number; readonly type: "openDirHandle"; readonly path: string }
  | { readonly id: number; readonly type: "closeDirHandle"; readonly handle: number }
  | {
      readonly id: number;
      readonly type: "openSocketScope";
      readonly pid: number;
      readonly dirHandle: number;
      readonly caller: CallerContext;
    }
  | {
      readonly id: number;
      readonly type: "scopeBindSocket";
      readonly scopeId: number;
      readonly path: string;
    }
  | {
      readonly id: number;
      readonly type: "scopeConnectSocket";
      readonly scopeId: number;
      readonly path: string;
    }
  | {
      readonly id: number;
      readonly type: "scopeUnbindSocket";
      readonly scopeId: number;
      readonly bindingId: number;
      readonly unlink: boolean;
    }
  | { readonly id: number; readonly type: "closeSocketScope"; readonly scopeId: number }
  | { readonly id: number; readonly type: "getProcessContext"; readonly pid: number }
  | {
      readonly id: number;
      readonly type: "installSocketFds";
      readonly contextKey: bigint;
      readonly contextIncarnation: bigint;
      readonly ownerToken: number;
      readonly endpoints: readonly SocketInstallSpec[];
    }
  | {
      readonly id: number;
      readonly type: "reserveSocketSlot";
      readonly contextKey: bigint;
      readonly contextIncarnation: bigint;
      readonly ownerToken: number;
    }
  | {
      readonly id: number;
      readonly type: "commitSocketSlot";
      readonly reservationId: number;
      readonly endpointId: number;
      readonly cloexec: boolean;
      readonly nonBlock: boolean;
      readonly rights: bigint;
      readonly label?: string;
    }
  | { readonly id: number; readonly type: "cancelSocketSlot"; readonly reservationId: number }
  | {
      readonly id: number;
      readonly type: "cancelWorkerSocketReservations";
      readonly ownerToken: number;
    }
  | {
      readonly id: number;
      readonly type: "bindProcessSocketPath";
      readonly contextKey: bigint;
      readonly contextIncarnation: bigint;
      readonly path: string;
    }
  | { readonly id: number; readonly type: "commitSocketPath"; readonly rollbackId: number }
  | { readonly id: number; readonly type: "rollbackSocketPath"; readonly rollbackId: number }
  | {
      readonly id: number;
      readonly type: "connectProcessSocketPath";
      readonly contextKey: bigint;
      readonly contextIncarnation: bigint;
      readonly path: string;
    }
  | {
      readonly id: number;
      readonly type: "registerPinTable";
      readonly tableId: number;
      readonly sab: SharedArrayBuffer;
    }
  | { readonly id: number; readonly type: "unregisterPinTable"; readonly tableId: number }
  | { readonly id: number; readonly type: "sync" }
  | { readonly id: number; readonly type: "drain" }
  | {
      readonly id: number;
      readonly type: "rootOpen";
      readonly path: BytePath;
      readonly options?: RootOptions;
    }
  | {
      readonly id: number;
      readonly type: "objectCall";
      readonly handle: number;
      readonly method: string;
      readonly args: readonly unknown[];
    }
  | { readonly id: number; readonly type: "objectRelease"; readonly handle: number }
  | { readonly id: number; readonly type: "mountList" }
  | {
      readonly id: number;
      readonly type: "reconcile";
      readonly volume: string;
      readonly operation: string;
    }
  | { readonly id: number; readonly type: "mountAdd"; readonly spec: MountSpec }
  | {
      readonly id: number;
      readonly type: "mountBind";
      readonly source: number;
      readonly at: BytePath;
      readonly readOnly: boolean;
    }
  | {
      readonly id: number;
      readonly type: "mountRemove";
      readonly mountId: string;
      readonly detach?: boolean;
    }
  | {
      readonly id: number;
      readonly type: "viewPort";
      readonly port: MessagePort;
      readonly root?: number;
      readonly writable: boolean;
      readonly terminals: readonly { readonly id: string }[];
      readonly surfaces: readonly { readonly id: string }[];
    }
  /**
   * Never joined: ends every wait that only another owner or a change could end, workspace lock
   * waits and parked watch reads, then answers. Disposal sends it first.
   */
  | { readonly id: number; readonly type: "endParkedWaits" }
  | { readonly id: number; readonly type: "dispose" };

/**
 * `init`'s answer. `rootBackend`: where the diskfs root at `/` is stored, which the catalog may
 * choose over the requested storage; absent without a diskfs root. Unless it is `"opfs"`, the
 * kernel closed the page's OPFS port, and the page retires its OPFS I/O Worker.
 */
export interface KernelWorkerInitResult {
  readonly value: { readonly rootBackend?: "opfs" | "indexeddb" };
  readonly mounts: readonly MountInfo[];
}

export interface HostWatchNotification {
  readonly type: "watch-event";
  readonly watchId: number;
  readonly kind: "events" | "overflow" | "closed";
  readonly events: readonly {
    readonly type: "change" | "rename";
    readonly name: string | null;
  }[];
}

/**
 * The kernel lost its authority (a storage Worker died, or another owner took the workspace
 * over). The page fences the runtime as for a kernel Worker crash.
 */
interface HostOwnerLostNotification {
  readonly type: "owner-lost";
  readonly message: string;
  /** Set when the loss is the named exit lock being taken from the Worker. */
  readonly exitLock?: string;
}

/** The Worker holds exit lock `name` for its life, or (`held: false`) could not take it. */
interface HostExitLockNotification {
  readonly type: "exit-lock";
  readonly name: string;
  readonly held: boolean;
}

/**
 * Another owner asked to take `workspace` over. The page answers `"release"` or `"decline"` on
 * `reply` once its release handler settles; the kernel closes no disk before then. `reply` is
 * this attempt's own port, closed once the kernel decides, so a late answer reaches nobody. The
 * kernel declines at `expiresAt` (epoch ms): the page skips a request it receives later and gives
 * its handler only the time left.
 */
interface HostReleaseRequestNotification {
  readonly type: "release-request";
  readonly workspace: string;
  readonly expiresAt: number;
  readonly reply: MessagePort;
}

interface HostLastFdClosedNotification {
  readonly type: "last-fd-closed";
  readonly drop: LastRefDrop;
}

interface HostLastRefDropNotification {
  readonly type: "last-ref-drop";
  readonly drop: LastRefDrop;
}

/** Watch notification for a lane parked on `directory.wake` with `WORD_WATCH_KICK_ARMED`. */
interface HostWatchWakeNotification {
  readonly type: "watch-wake";
  readonly laneId: number;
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
  | HostWatchWakeNotification;

/** Posts one notification to the page, moving `transfer` with it. */
export type KernelEventSink = (msg: KernelWorkerNotification, transfer?: Transferable[]) => void;

export type KernelWorkerResponse =
  | {
      readonly id: number;
      readonly ok: true;
      readonly result?: unknown;
      /** Another part or a terminal reply follows under this request ID. */
      readonly more?: true;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly errno?: number;
      readonly code?: string;
      /** The requested unmount removed a mount before reporting its error. */
      readonly mountTableChanged?: true;
      /** With `REPLY_SEND_FAILED`: the request succeeded, and only its reply was lost. */
      readonly succeeded?: true;
      readonly message: string;
    };

/** Canonical name of an absolute path, walked without following its final symlink. */
export type HostResolvedPath = { readonly path: string } & (
  | { readonly kind: "file" | "dir" | "socket" }
  | { readonly kind: "symlink"; readonly target: string }
);

/** Unpinned executable probe result evaluated for the guest principal (`1000:1000`). */
export interface HostExecutableProbe {
  readonly path: string;
  readonly fileIdentity: FileIdentity;
  readonly contentVersion: ContentVersion;
  readonly metadataVersion: MetadataVersion;
  readonly entryVersion: NamespaceVersion;
  readonly size: number;
  readonly verifiedDigest?: string;
  readonly prefix: Uint8Array;
}

/** Pinned executable lease reply held in the VFS kernel until released. */
export interface HostAcquiredExecutableLease extends HostExecutableProbe {
  readonly leaseId: number;
}

export interface HostFileIdentityRevision {
  readonly fileIdentity: FileIdentity;
  readonly contentVersion: ContentVersion;
}

export interface HostWriteFileResult {
  readonly durable: boolean;
  readonly file?: FileIdentity;
  readonly contentVersion?: ContentVersion;
}

export type FileMatchResult =
  | {
      readonly matched: true;
      readonly file: FileIdentity;
      readonly contentVersion: ContentVersion;
    }
  | { readonly matched: false };

interface EntryStat {
  ino: number;
  mtime: number;
  ctime: number;
}

type LeafEntry = EntryStat &
  ({ kind: "file" } | { kind: "socket" } | { kind: "symlink"; target: string });

export type EntryMetadata = LeafEntry | (EntryStat & { kind: "dir" });
export type Entry = LeafEntry | (EntryStat & { kind: "dir"; children: Map<string, EntryMetadata> });
