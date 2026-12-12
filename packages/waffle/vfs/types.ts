import { objectFreeze } from "../proc/intrinsics/core.js"
export type BytePath = string | Uint8Array
export type InodeId = bigint
export type MountId = string
export type VolumeId = string
export type FileIdentity = string
/**
 * Live kernel context, staged context, or the active fork child of a parent context, whose
 * retained cwd resolves relative executable paths. `context` and `forkParentContext` are filesystem
 * context keys, never process ids. A parent has at most one active fork child: the child borrows
 * the parent's only lane, which refuses a second fork while in child mode.
 */
export type ExecutableCwdContext =
  | { readonly context: number }
  | { readonly contextKey: bigint }
  | { readonly forkParentContext: number }
/** @public A package entry exports it because public signatures name it. */
export type ContentVersion = string
/** @public A package entry exports it because public signatures name it. */
export type MetadataVersion = string
/** @public A package entry exports it because public signatures name it. */
export type NamespaceVersion = string

export const NAME_MAX = 255
export const PATH_MAX = 4096
export const SYMLOOP_MAX = 40
export const BLOCK_SIZE = 4096
export const DEFAULT_READ_FILE_MAX_BYTES = 1024 * 1024
export const MAX_READ_FILE_MAX_BYTES = 64 * 1024 * 1024
export const DEFAULT_TMPFS_MAX_BYTES = 8 * 1024 * 1024
export const MAX_DIR_PAGE_ENTRIES = 256
/** Maximum supported file size/offset where 4 KiB page index conversion stays exact in JS. */
export const MAX_FILE_SIZE = 0x1f_ffff_ffff_f000n

export type NodeKind = "file" | "directory" | "symlink" | "socket" | "fifo" | "device"

export interface InodeVersion {
  readonly file: FileIdentity
  readonly content: ContentVersion
  readonly metadata: MetadataVersion
}

export interface EntryVersion extends InodeVersion {
  readonly entry: NamespaceVersion
}

export interface InodeStat {
  readonly kind: NodeKind
  readonly dev: bigint
  readonly ino: InodeId
  readonly nlink: bigint
  readonly size: bigint
  readonly blocks: bigint
  readonly mode: number
  readonly uid: number
  readonly gid: number
  readonly atimeNs: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  /** A character device's number in musl's `dev_t` layout; absent for every other inode. */
  readonly rdev?: bigint
  readonly inodeSealed?: boolean
  readonly treeSealed?: boolean
  readonly version: InodeVersion
}

export interface PathStat extends InodeStat {
  readonly version: EntryVersion
}

export interface DirectoryEntry {
  readonly name: Uint8Array
  readonly ino: InodeId
  readonly kind: NodeKind
}

export interface DirectoryCursor {
  readonly handleId?: number
  readonly afterName?: Uint8Array
}

export interface DirectoryPage {
  readonly entries: readonly DirectoryEntry[]
  readonly nextCursor: DirectoryCursor | undefined
  readonly done: boolean
}

export interface CommitReceipt {
  readonly kind: "durable"
  readonly volume: VolumeId
  readonly commit: bigint
  readonly throughMutation: bigint
}

/** @public A package entry exports it because public signatures name it. */
export interface VolatileBarrier {
  readonly kind: "volatile"
  readonly throughMutation: bigint
}

export type SyncResult = CommitReceipt | VolatileBarrier

export interface MountFlags {
  readonly readOnly: boolean
  readonly noexec: boolean
  readonly nodev: boolean
}

export type MountType = "tmpfs" | "diskfs" | "procfs" | "devfs" | "host" | "bind"

/** The filesystem drivers a mount can name and a driver reports as its `kind`. */
export const DriverKind = objectFreeze({
  TMPFS: "tmpfs",
  DISKFS: "diskfs",
  PROCFS: "procfs",
  DEVFS: "devfs",
  HOST: "host",
} as const)

/** Where the root filesystem keeps its data. */
export const StorageBackend = objectFreeze({
  OPFS: "opfs",
  INDEXEDDB: "indexeddb",
  MEMORY: "memory",
} as const)

export interface MountInfo {
  readonly id: MountId
  readonly at: Uint8Array
  readonly type: MountType
  readonly readOnly: boolean
  readonly volume?: VolumeId
}

export interface CallerContext {
  /**
   * The caller's filesystem context key, never a process id. The owner task a context runs
   * for lives on its kernel record (`taskPid`), for `/proc` and POSIX lock ownership only.
   */
  readonly contextKey: number
  readonly uid: number
  readonly gid: number
  readonly umask: number
  readonly groups?: readonly number[]
  readonly signal?: AbortSignal
}

export const DEFAULT_GUEST_UID = 1000
export const DEFAULT_GUEST_GID = 1000

export const ROOT_CALLER: CallerContext = Object.freeze({
  contextKey: 1,
  uid: 0,
  gid: 0,
  umask: 0o022,
})

export interface OpenOptions {
  readonly access: "read" | "write" | "readwrite" | "search"
  readonly create?: boolean
  readonly exclusive?: boolean
  readonly truncate?: boolean
  readonly append?: boolean
  readonly sync?: boolean
  readonly noFollow?: boolean
  readonly directory?: boolean
  readonly mode?: number
  /**
   * The caller opens a FIFO end through the kernel's FIFO table: a FIFO target then opens as the
   * node's retained inode, and `VfsOpenFile.fifo` says so. Without it every FIFO target is refused.
   */
  readonly fifo?: boolean
}

export interface LockRequest {
  readonly style: "flock" | "posix" | "ofd"
  readonly type: "shared" | "exclusive" | "unlock"
  readonly whence?: "set" | "current" | "end"
  readonly start?: bigint
  readonly length?: bigint
  readonly wait?: boolean
  readonly signal?: AbortSignal
}

export interface LockConflict {
  readonly type: "shared" | "exclusive"
  readonly pid: number
  readonly start: bigint
  readonly length: bigint
}

/** What a root capability binds to: the directory entry it was named by, or the inode itself. */
export const RootBinding = objectFreeze({ ENTRY: "entry", INODE: "inode" } as const)

export interface RootOptions {
  readonly binding?: "entry" | "inode"
  readonly absoluteSymlinks?: "in-root" | "reject"
  /**
   * `"reject"` refuses to traverse any symlink, wherever it sits in a path, with `ELOOP`, like
   * Linux `RESOLVE_NO_SYMLINKS`. Calls that act on a final link itself (`stat` with
   * `follow: false`, `readlink`, `unlink`, `rename`) still work. Overrides `absoluteSymlinks`.
   */
  readonly symlinks?: "reject"
}

/**
 * How a rooted walk treats symlinks: `"in-root"` follows every link and resolves absolute targets
 * from the root, `"reject"` refuses absolute targets with `EACCES`, and `"reject-all"` refuses every
 * link with `ELOOP` (`RootOptions.symlinks: "reject"`).
 */
export type RootSymlinkPolicy = "in-root" | "reject" | "reject-all"

/**
 * `recursive: true` removes a file, a symlink or a whole directory tree, like `rm -rf`, without
 * following any symlink: a link in the tree is removed, not its target, and a link earlier in the
 * path fails with `ELOOP`. It returns `false` for a missing entry and refuses with `EBUSY`, before
 * removing anything, a tree with a mount anywhere inside it.
 */
export type UnlinkOptions =
  | { readonly ifVersion?: EntryVersion; readonly recursive?: false }
  | { readonly recursive: true; readonly ifVersion?: never }

export interface WatchChange {
  readonly kind: "create" | "remove" | "modify" | "metadata" | "rename"
  readonly entryKind: NodeKind
  readonly path: Uint8Array
  readonly from?: Uint8Array
  readonly file: FileIdentity
}

/** What happened to one watched entry. */
export const WatchChangeKind = objectFreeze({
  CREATE: "create",
  REMOVE: "remove",
  MODIFY: "modify",
  METADATA: "metadata",
  RENAME: "rename",
} as const satisfies Record<string, WatchChange["kind"]>)

export type WatchBatch =
  | {
      readonly kind: "changes"
      readonly mutation: bigint
      readonly changes: readonly WatchChange[]
    }
  | { readonly kind: "durable"; readonly receipt: CommitReceipt }
  | { readonly kind: "gap"; readonly reason: "overflow" | "reopened" | "replaced" }

export interface RootedCommonOperations {
  readonly volume: VolumeId
  stat(path: BytePath, options?: { readonly follow?: boolean }): Promise<PathStat>
  readFile(
    path: BytePath,
    options?: { readonly maxBytes?: number },
  ): Promise<{ readonly bytes: Uint8Array; readonly version: EntryVersion }>
  mkdir(
    path: BytePath,
    options?: { readonly mode?: number; readonly recursive?: boolean },
  ): Promise<void>
  link(existing: BytePath, destination: BytePath): Promise<void>
  symlink(target: BytePath, destination: BytePath): Promise<void>
  readlink(path: BytePath): Promise<Uint8Array>
  chmod(
    path: BytePath,
    mode: number,
    options?: { readonly ifVersion?: EntryVersion },
  ): Promise<EntryVersion>
  setTimes(
    path: BytePath,
    times: { readonly atimeNs?: bigint; readonly mtimeNs?: bigint },
    options?: { readonly follow?: boolean },
  ): Promise<void>
  rename(
    from: BytePath,
    to: BytePath,
    options?: { readonly noReplace?: boolean; readonly exchange?: boolean },
  ): Promise<void>
  unlink(path: BytePath, options?: UnlinkOptions): Promise<boolean>
  rmdir(path: BytePath): Promise<void>
  readdir(
    path: BytePath,
    options?: { readonly pageEntries?: number },
  ): AsyncIterable<readonly DirectoryEntry[]>
  watch(options?: {
    readonly recursive?: boolean
    readonly signal?: AbortSignal
  }): AsyncIterable<WatchBatch>
  sync(): Promise<SyncResult>
  close(): Promise<void>
}

export const EXEC_LEASE_PREFIX_BYTES = 260

export interface ContentRoot {
  readonly inode: InodeId
  readonly fileIdentity: FileIdentity
  readonly contentVersion: ContentVersion
  readonly metadataVersion: MetadataVersion
  readonly size: bigint
  readonly revisionToken: bigint
  /** Optional driver-persisted SHA-256 hex digest verified for this exact `contentVersion`. */
  readonly verifiedDigest?: string
  /**
   * `false` when `fileIdentity` and `contentVersion` do not prove this revision's bytes, so a
   * result keyed on them must not be reused for another capture. Absent means `true`.
   */
  readonly reusable?: boolean
}

export interface VfsExecutableProbe {
  /** The file lives on a host directory, whose writes can bypass the binding store. */
  readonly hostMount?: boolean
  readonly path: string
  readonly fileIdentity: FileIdentity
  readonly contentVersion: ContentVersion
  readonly metadataVersion: MetadataVersion
  readonly entryVersion: NamespaceVersion
  readonly size: bigint
  readonly verifiedDigest?: string
  /** As `ContentRoot.reusable`. */
  readonly reusable?: boolean
  readonly prefix: Uint8Array
}

export interface VfsExecutableLease extends VfsExecutableProbe {
  readAll(maxBytes: number): Promise<Uint8Array<ArrayBuffer>>
  release(): Promise<void>
}

/** How a new open file description may use its inode, fixed at the open. */
export interface DescriptionAccess {
  readonly read: boolean
  readonly write: boolean
  /** `O_APPEND` at the open; `fcntl(F_SETFL)` can change the description's flag later. */
  readonly append: boolean
}

export interface ParentLink {
  readonly parent: InodeId
  readonly name: Uint8Array
}

export interface InodeRecord {
  readonly ino: InodeId
  readonly dev: bigint
  readonly kind: NodeKind
  readonly mode: number
  readonly uid: number
  readonly gid: number
  readonly nlink: bigint
  readonly size: bigint
  readonly blocks: bigint
  readonly atimeNs: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  readonly fileIdentity: FileIdentity
  readonly contentVersion: ContentVersion
  readonly metadataVersion: MetadataVersion
  readonly dirRevision: bigint
  readonly inodeSealed: boolean
  readonly treeSealed: boolean
  /** Refuse write access even for root, independently of the mount and permission bits. */
  readonly readOnly?: boolean
  readonly magicLink?: boolean
  readonly deviceId?: string
  /** A character device's number in musl's `dev_t` layout; absent for every other inode. */
  readonly rdev?: bigint
}

export interface LookupResult {
  readonly inode: InodeRecord
  readonly entryVersion: NamespaceVersion
}

export interface ReadlinkResult {
  readonly target: Uint8Array
  readonly magicLink: boolean
}

export type PreparedMutation =
  | {
      readonly kind: "create"
      readonly parent: InodeId
      readonly name: Uint8Array
      readonly nodeKind: "file" | "directory" | "fifo" | "socket"
      readonly mode: number
      readonly uid: number
      readonly gid: number
      readonly exclusive: boolean
      readonly expectParentRevision?: bigint
    }
  | {
      readonly kind: "symlink"
      readonly parent: InodeId
      readonly name: Uint8Array
      readonly target: Uint8Array
      readonly uid: number
      readonly gid: number
      readonly expectParentRevision?: bigint
    }
  | {
      readonly kind: "link"
      readonly parent: InodeId
      readonly name: Uint8Array
      readonly targetIno: InodeId
      readonly expectParentRevision?: bigint
    }
  | {
      readonly kind: "unlink"
      readonly parent: InodeId
      readonly name: Uint8Array
      readonly expectEntry?: EntryVersion
      readonly expectTargetIno?: InodeId
    }
  | {
      readonly kind: "rmdir"
      readonly parent: InodeId
      readonly name: Uint8Array
      readonly expectTargetIno?: InodeId
    }
  | {
      readonly kind: "rename"
      readonly fromParent: InodeId
      readonly fromName: Uint8Array
      readonly toParent: InodeId
      readonly toName: Uint8Array
      readonly noReplace: boolean
      readonly exchange: boolean
      readonly expectSrcIno?: InodeId
      readonly expectDstIno?: InodeId | null
    }
  | {
      readonly kind: "write"
      readonly inode: InodeId
      readonly offset: bigint
      readonly bytes: Uint8Array
      readonly append: boolean
      /** A streamed synchronous write may only continue if this prefix survives. */
      readonly afterWrite?: Promise<CommitReceipt>
    }
  | {
      readonly kind: "truncate"
      readonly inode: InodeId
      readonly size: bigint
    }
  | {
      readonly kind: "chmod"
      readonly inode: InodeId
      readonly mode: number
      readonly expectMetadata?: MetadataVersion
      readonly expectContent?: ContentVersion
    }
  | {
      readonly kind: "setTimes"
      readonly inode: InodeId
      readonly atimeNs?: bigint
      readonly mtimeNs?: bigint
    }
  | {
      readonly kind: "replaceSymlink"
      readonly parent: InodeId
      readonly name: Uint8Array
      readonly target: Uint8Array
      readonly uid: number
      readonly gid: number
      readonly exclusive: boolean
      readonly expectEntry?: EntryVersion
      readonly expectTargetIno?: InodeId | null
    }

/** The `kind` of every `PreparedMutation` a filesystem driver applies. */
export const MutationKind = objectFreeze({
  CREATE: "create",
  SYMLINK: "symlink",
  LINK: "link",
  UNLINK: "unlink",
  RMDIR: "rmdir",
  RENAME: "rename",
  WRITE: "write",
  TRUNCATE: "truncate",
  CHMOD: "chmod",
  SET_TIMES: "setTimes",
  REPLACE_SYMLINK: "replaceSymlink",
} as const satisfies Record<string, PreparedMutation["kind"]>)

export interface AppliedMutation {
  readonly mutationSeq: bigint
  /** In-process outcome of the diskfs epoch that received this write. */
  readonly writeWatermark?: Promise<CommitReceipt>
  readonly inode?: InodeRecord
  readonly entryVersion?: NamespaceVersion
  readonly bytesWritten?: number
  readonly newOffset?: bigint
  readonly removed?: boolean
  readonly replacedInode?: InodeRecord
  readonly exchangedInode?: InodeRecord
  readonly noMutation?: boolean
}

/**
 * Canonical driver boundary (Spec Section 3.2).
 * VFS owns traversal, credentials, mounts, OFDs, locks and watch routing;
 * drivers own inode/directory storage and backing I/O.
 * Drivers are leaves: the engine calls them inside its own serialized mutations and open paths,
 * so no driver method may call back into the VFS.
 */
export interface FilesystemDriver {
  readonly kind: "tmpfs" | "diskfs" | "procfs" | "devfs" | "host"
  readonly volumeId: VolumeId
  readonly devId: bigint
  readonly rootInode: InodeId
  readonly readOnlyDriver: boolean

  lookup(
    context: CallerContext,
    directory: InodeId,
    name: Uint8Array,
  ): Promise<LookupResult | undefined>
  getattr(context: CallerContext, inode: InodeId): Promise<InodeRecord>
  readlink(context: CallerContext, inode: InodeId): Promise<ReadlinkResult>
  readPages(
    revision: ContentRoot,
    startPage: bigint,
    pageCount: number,
  ): Promise<readonly Uint8Array[]>
  readRange(
    context: CallerContext,
    inode: InodeId,
    offset: bigint,
    into: Uint8Array,
  ): Promise<number>
  /**
   * Up to `limit` entries of a directory, in a total order over names that the driver fixes (tmpfs
   * compares name bytes; diskfs compares length, then bytes). A page starts strictly after
   * `cursor.afterName` in that order, or at the first entry when it is absent. Across one listing,
   * every entry present for its whole duration is returned exactly once. An entry added, removed
   * or renamed while the listing runs may or may not appear, so a snapshot and a live read both
   * conform.
   */
  readDirectory(
    context: CallerContext,
    inode: InodeId,
    cursor: DirectoryCursor,
    limit: number,
  ): Promise<DirectoryPage>
  closeDirectoryCursor?(cursor: DirectoryCursor): void
  /**
   * Up to `limit` entries of a directory, in no set order, read live: no cursor, no snapshot and no
   * budget charge. Only for a caller that holds the namespace mutation lock and removes what it
   * reads (recursive unlink), so a full volume can still free space.
   */
  peekDirectory?(inode: InodeId, limit: number): readonly DirectoryEntry[]
  apply(context: CallerContext, transaction: PreparedMutation): Promise<AppliedMutation>
  sync(throughMutation: bigint, writeWatermark?: Promise<CommitReceipt>): Promise<SyncResult>

  /** Pin an immutable content snapshot for openRevision / executable leases. */
  captureRevision(context: CallerContext, inode: InodeId): Promise<ContentRoot>
  releaseRevision(revision: ContentRoot): void

  /**
   * A new open file description of `inode`, of any kind, awaited before the VFS builds it; a
   * rejection or a synchronous throw fails the open. `access` is the description's access as of
   * the open. An `O_CREAT` open awaits it inside the engine's namespace mutation.
   * Descriptions shared by `dup`, fork, spawn or descriptor passing call neither hook, and reads or
   * writes made outside a description (rooted `readFile`, archive maps) never pass through it.
   */
  openDescription?(context: CallerContext, inode: InodeId, access: DescriptionAccess): Promise<void>
  /**
   * The final close of a description `openDescription` admitted, with the same `access`. As
   * Linux's `->release()`, its outcome is ignored: an error it throws is dropped, neither `close`
   * nor an operation still in flight fails, and the release always completes. It may be async;
   * the VFS does not await it and drops its rejection too. The VFS has no channel for driver
   * errors, so a driver that must report close-time failures does so itself.
   */
  closeDescription?(inode: InodeId, access: DescriptionAccess): void | Promise<void>

  /** Pin an inode. A walk supplies its record, which can be visible only to that caller. */
  retainOpen(inode: InodeId, record?: InodeRecord): void
  /** Atomically retain an open reference unless the inode is actively being reclaimed. */
  tryRetainOpen?(inode: InodeId): boolean
  releaseOpen(inode: InodeId): void

  /** Parent-link queries for dot-dot climbing and bounded recursive watch alias fanout. */
  getDirectoryParent(inode: InodeId): Promise<ParentLink | undefined>
  /** The parent a removed directory had, while it is still open, so `..` climbs there as on
   * Linux. `getDirectoryParent` stays undefined for it: the directory is detached. */
  getRemovedDirectoryParent?(inode: InodeId): InodeId | undefined
  getParentLinks(
    inode: InodeId,
    limit?: number,
  ): Promise<{
    readonly links: readonly ParentLink[]
    readonly truncated: boolean
  }>

  /**
   * The whole content of a file the driver generates as it is read, such as a `/proc` file. An
   * open file description renders it on a read at offset 0 or when it holds no copy, and serves
   * every other read from that copy until its last close; a reader that seeks back to 0 sees a new
   * render. Unlike Linux's `seq_file`, a seek or `pread` to another offset does not render again,
   * so every non-zero offset of one open file reads the same render. One framed read serves all
   * its chunks from one render. Such a file may report size 0, as Linux's `/proc` files do, so
   * whole-file reads take the render and read to end of file rather than trusting the size. A
   * driver without it serves each read from `readRange`.
   */
  renderFile?(context: CallerContext, inode: InodeId): Promise<Uint8Array>

  /**
   * One control write to a generated file. The driver consumes the frames as a single value.
   * Every writable file of this driver is a control file. It has no stored length or write position.
   */
  writeControl?(
    writer: CallerContext,
    inode: InodeId,
    source: Uint8Array | (() => Promise<Uint8Array | undefined>),
  ): Promise<number>

  /**
   * Whether `inode` is a sequence the driver renders with no end to seek from, like a Linux
   * `seq_file`: `lseek` with `SEEK_END` fails `EINVAL`, as `seq_lseek` refuses it. Every other
   * file seeks from its reported size. Only a driver that also has `renderFile` has it, and it
   * answers from the inode alone, with no I/O.
   */
  isSequenceFile?(inode: InodeId): boolean

  /** Optional device resource write hook (for /dev/null, /dev/zero, /dev/ptmx). */
  writeDevice?(context: CallerContext, inode: InodeId, bytes: Uint8Array): Promise<number>

  /** Optional rollback notification hook for namespace-wide linearized walks. */
  onRollback?(listener: () => void): () => void

  release(): Promise<void>
}

/**
 * Normalize redundant interior `/` and `.` segments for host write-queue and executable-binding
 * keys without lexically cancelling `..` (which POSIX resolves after following symlinks) and
 * without erasing a terminal directory requirement (`/` or `/.`).
 */
export function normalizeHostPathKey(path: string): string {
  const raw = path.startsWith("/") ? path : `/${path}`
  const rawParts = raw.split("/")
  const lastRaw = rawParts[rawParts.length - 1] ?? ""
  const trailingDir = lastRaw === "" || lastRaw === "."
  const segments: string[] = []
  for (const segment of rawParts) {
    if (segment === "" || segment === ".") continue
    segments.push(segment)
  }
  if (segments.length === 0) return "/"
  const normalized = `/${segments.join("/")}`
  return trailingDir ? `${normalized}/` : normalized
}
