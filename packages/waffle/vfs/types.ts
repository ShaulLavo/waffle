export type BytePath = string | Uint8Array;
export type InodeId = bigint;
export type MountId = string;
export type VolumeId = string;
export type FileIdentity = string;
export type ContentVersion = string;
export type MetadataVersion = string;
export type NamespaceVersion = string;

export const NAME_MAX = 255;
export const PATH_MAX = 4096;
export const SYMLOOP_MAX = 40;
export const BLOCK_SIZE = 4096;
export const DEFAULT_READ_FILE_MAX_BYTES = 1024 * 1024;
export const MAX_READ_FILE_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_TMPFS_MAX_BYTES = 8 * 1024 * 1024;
export const MAX_DIR_PAGE_ENTRIES = 256;
/** Maximum supported file size/offset where 4 KiB page index conversion stays exact in JS. */
export const MAX_FILE_SIZE = 0x1f_ffff_ffff_f000n;

export type NodeKind = "file" | "directory" | "symlink" | "socket" | "fifo" | "device";

export interface InodeVersion {
  readonly file: FileIdentity;
  readonly content: ContentVersion;
  readonly metadata: MetadataVersion;
}

export interface EntryVersion extends InodeVersion {
  readonly entry: NamespaceVersion;
}

export interface InodeStat {
  readonly kind: NodeKind;
  readonly dev: bigint;
  readonly ino: InodeId;
  readonly nlink: bigint;
  readonly size: bigint;
  readonly blocks: bigint;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly atimeNs: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly inodeSealed?: boolean;
  readonly treeSealed?: boolean;
  readonly version: InodeVersion;
}

export interface PathStat extends InodeStat {
  readonly version: EntryVersion;
}

export interface DirectoryEntry {
  readonly name: Uint8Array;
  readonly ino: InodeId;
  readonly kind: NodeKind;
}

export interface DirectoryCursor {
  readonly handleId?: number;
  readonly afterName?: Uint8Array;
}

export interface DirectoryPage {
  readonly entries: readonly DirectoryEntry[];
  readonly nextCursor: DirectoryCursor | undefined;
  readonly done: boolean;
}

export interface CommitReceipt {
  readonly kind: "durable";
  readonly volume: VolumeId;
  readonly commit: bigint;
  readonly throughMutation: bigint;
}

interface VolatileBarrier {
  readonly kind: "volatile";
  readonly throughMutation: bigint;
}

export type SyncResult = CommitReceipt | VolatileBarrier;

export interface MountFlags {
  readonly readOnly: boolean;
  readonly noexec: boolean;
  readonly nodev: boolean;
}

export type MountType = "tmpfs" | "diskfs" | "procfs" | "devfs" | "bind";

export interface MountInfo {
  readonly id: MountId;
  readonly at: Uint8Array;
  readonly type: MountType;
  readonly readOnly: boolean;
  readonly volume?: VolumeId;
}

export interface CallerContext {
  readonly pid: number;
  readonly uid: number;
  readonly gid: number;
  readonly umask: number;
  readonly groups?: readonly number[];
  readonly signal?: AbortSignal;
}

export const DEFAULT_GUEST_UID = 1000;
export const DEFAULT_GUEST_GID = 1000;

export const ROOT_CALLER: CallerContext = Object.freeze({
  pid: 1,
  uid: 0,
  gid: 0,
  umask: 0o022,
});

export interface OpenOptions {
  readonly access: "read" | "write" | "readwrite";
  readonly create?: boolean;
  readonly exclusive?: boolean;
  readonly truncate?: boolean;
  readonly append?: boolean;
  readonly sync?: boolean;
  readonly noFollow?: boolean;
  readonly directory?: boolean;
  readonly mode?: number;
}

export interface LockRequest {
  readonly style: "flock" | "posix" | "ofd";
  readonly type: "shared" | "exclusive" | "unlock";
  readonly start?: bigint;
  readonly length?: bigint;
  readonly wait?: boolean;
  readonly signal?: AbortSignal;
}

export interface LockConflict {
  readonly type: "shared" | "exclusive";
  readonly pid: number;
  readonly start: bigint;
  readonly length: bigint;
}

export interface RootOptions {
  readonly binding?: "entry" | "inode";
  readonly absoluteSymlinks?: "in-root" | "reject";
  /**
   * `"reject"` refuses to traverse any symlink, wherever it sits in a path, with `ELOOP`, like
   * Linux `RESOLVE_NO_SYMLINKS`. Calls that act on a final link itself (`stat` with
   * `follow: false`, `readlink`, `unlink`, `rename`) still work. Overrides `absoluteSymlinks`.
   */
  readonly symlinks?: "reject";
}

/**
 * How a rooted walk treats symlinks: `"in-root"` follows every link and resolves absolute targets
 * from the root, `"reject"` refuses absolute targets with `EACCES`, and `"reject-all"` refuses every
 * link with `ELOOP` (`RootOptions.symlinks: "reject"`).
 */
export type RootSymlinkPolicy = "in-root" | "reject" | "reject-all";

/**
 * `recursive: true` removes a file, a symlink or a whole directory tree, like `rm -rf`, without
 * following any symlink: a link in the tree is removed, not its target, and a link earlier in the
 * path fails with `ELOOP`. It returns `false` for a missing entry and refuses with `EBUSY`, before
 * removing anything, a tree with a mount anywhere inside it.
 */
export type UnlinkOptions =
  | { readonly ifVersion?: EntryVersion; readonly recursive?: false }
  | { readonly recursive: true; readonly ifVersion?: never };

export interface WatchChange {
  readonly kind: "create" | "remove" | "modify" | "metadata" | "rename";
  readonly entryKind: NodeKind;
  readonly path: Uint8Array;
  readonly from?: Uint8Array;
  readonly file: FileIdentity;
}

export type WatchBatch =
  | {
      readonly kind: "changes";
      readonly mutation: bigint;
      readonly changes: readonly WatchChange[];
    }
  | { readonly kind: "durable"; readonly receipt: CommitReceipt }
  | { readonly kind: "gap"; readonly reason: "overflow" | "reopened" | "replaced" };

export interface RootedCommonOperations {
  readonly volume: VolumeId;
  stat(path: BytePath, options?: { readonly follow?: boolean }): Promise<PathStat>;
  readFile(
    path: BytePath,
    options?: { readonly maxBytes?: number },
  ): Promise<{ readonly bytes: Uint8Array; readonly version: EntryVersion }>;
  mkdir(
    path: BytePath,
    options?: { readonly mode?: number; readonly recursive?: boolean },
  ): Promise<void>;
  link(existing: BytePath, destination: BytePath): Promise<void>;
  symlink(target: BytePath, destination: BytePath): Promise<void>;
  readlink(path: BytePath): Promise<Uint8Array>;
  chmod(
    path: BytePath,
    mode: number,
    options?: { readonly ifVersion?: EntryVersion },
  ): Promise<EntryVersion>;
  setTimes(
    path: BytePath,
    times: { readonly atimeNs?: bigint; readonly mtimeNs?: bigint },
    options?: { readonly follow?: boolean },
  ): Promise<void>;
  rename(
    from: BytePath,
    to: BytePath,
    options?: { readonly noReplace?: boolean; readonly exchange?: boolean },
  ): Promise<void>;
  unlink(path: BytePath, options?: UnlinkOptions): Promise<boolean>;
  rmdir(path: BytePath): Promise<void>;
  readdir(
    path: BytePath,
    options?: { readonly pageEntries?: number },
  ): AsyncIterable<readonly DirectoryEntry[]>;
  watch(options?: {
    readonly recursive?: boolean;
    readonly signal?: AbortSignal;
  }): AsyncIterable<WatchBatch>;
  sync(): Promise<SyncResult>;
  close(): Promise<void>;
}

export interface ContentRoot {
  readonly inode: InodeId;
  readonly contentVersion: ContentVersion;
  readonly metadataVersion: MetadataVersion;
  readonly size: bigint;
  readonly revisionToken: bigint;
  /** Optional driver-persisted SHA-256 hex digest verified for this exact `contentVersion`. */
  readonly verifiedDigest?: string;
}

export interface ParentLink {
  readonly parent: InodeId;
  readonly name: Uint8Array;
}

export interface InodeRecord {
  readonly ino: InodeId;
  readonly dev: bigint;
  readonly kind: NodeKind;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly nlink: bigint;
  readonly size: bigint;
  readonly blocks: bigint;
  readonly atimeNs: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly fileIdentity: FileIdentity;
  readonly contentVersion: ContentVersion;
  readonly metadataVersion: MetadataVersion;
  readonly dirRevision: bigint;
  readonly inodeSealed: boolean;
  readonly treeSealed: boolean;
  readonly magicLink?: boolean;
  readonly deviceId?: string;
}

export interface LookupResult {
  readonly inode: InodeRecord;
  readonly entryVersion: NamespaceVersion;
}

export interface CapturedImageLease {
  readonly mountId: MountId;
  readonly driver: FilesystemDriver;
  readonly record: InodeRecord;
  readonly revision: ContentRoot;
  readonly retainedInode: InodeId;
  readonly entryVersion?: NamespaceVersion;
}

export interface ReadlinkResult {
  readonly target: Uint8Array;
  readonly magicLink: boolean;
  readonly imageLease?: CapturedImageLease;
  /** Atomically retain and return the live executable lease when following a magic link. */
  readonly acquireImageLease?: () => CapturedImageLease | undefined;
}

export type PreparedMutation =
  | {
      readonly kind: "create";
      readonly parent: InodeId;
      readonly name: Uint8Array;
      readonly nodeKind: "file" | "directory" | "fifo" | "socket";
      readonly mode: number;
      readonly uid: number;
      readonly gid: number;
      readonly exclusive: boolean;
      readonly expectParentRevision?: bigint;
    }
  | {
      readonly kind: "symlink";
      readonly parent: InodeId;
      readonly name: Uint8Array;
      readonly target: Uint8Array;
      readonly uid: number;
      readonly gid: number;
      readonly expectParentRevision?: bigint;
    }
  | {
      readonly kind: "link";
      readonly parent: InodeId;
      readonly name: Uint8Array;
      readonly targetIno: InodeId;
      readonly expectParentRevision?: bigint;
    }
  | {
      readonly kind: "unlink";
      readonly parent: InodeId;
      readonly name: Uint8Array;
      readonly expectEntry?: EntryVersion;
      readonly expectTargetIno?: InodeId;
    }
  | {
      readonly kind: "rmdir";
      readonly parent: InodeId;
      readonly name: Uint8Array;
      readonly expectTargetIno?: InodeId;
    }
  | {
      readonly kind: "rename";
      readonly fromParent: InodeId;
      readonly fromName: Uint8Array;
      readonly toParent: InodeId;
      readonly toName: Uint8Array;
      readonly noReplace: boolean;
      readonly exchange: boolean;
      readonly expectSrcIno?: InodeId;
      readonly expectDstIno?: InodeId | null;
    }
  | {
      readonly kind: "write";
      readonly inode: InodeId;
      readonly offset: bigint;
      readonly bytes: Uint8Array;
      readonly append: boolean;
    }
  | {
      readonly kind: "truncate";
      readonly inode: InodeId;
      readonly size: bigint;
    }
  | {
      readonly kind: "chmod";
      readonly inode: InodeId;
      readonly mode: number;
      readonly expectMetadata?: MetadataVersion;
      readonly expectContent?: ContentVersion;
    }
  | {
      readonly kind: "setTimes";
      readonly inode: InodeId;
      readonly atimeNs?: bigint;
      readonly mtimeNs?: bigint;
    }
  | {
      readonly kind: "replaceSymlink";
      readonly parent: InodeId;
      readonly name: Uint8Array;
      readonly target: Uint8Array;
      readonly uid: number;
      readonly gid: number;
      readonly exclusive: boolean;
      readonly expectEntry?: EntryVersion;
      readonly expectTargetIno?: InodeId | null;
    };

export interface AppliedMutation {
  readonly mutationSeq: bigint;
  readonly inode?: InodeRecord;
  readonly entryVersion?: NamespaceVersion;
  readonly bytesWritten?: number;
  readonly newOffset?: bigint;
  readonly removed?: boolean;
  readonly replacedInode?: InodeRecord;
  readonly exchangedInode?: InodeRecord;
  readonly noMutation?: boolean;
}

export interface SharedMemoryBudgetHooks {
  reserve(bytes: number): void;
  release(bytes: number): void;
}

/** Canonical shared-memory backing promoted from `/run` tmpfs files for coherent Wayland `MAP_SHARED` (Spec §11.4). */
export interface SharedMemoryBacking {
  readonly size: bigint;
  read(into: Uint8Array, offset?: bigint): number;
  write(bytes: Uint8Array, offset?: bigint): number;
  truncate(nextSize: bigint): void;
  close(): void | Promise<void>;
}

export interface SharedMemoryPromotionRequest<T extends SharedMemoryBacking, R> {
  readonly maxBytes: number;
  readonly validateRange: (fileSize: bigint) => void;
  readonly createBacking: (initialBytes: Uint8Array, budget: SharedMemoryBudgetHooks) => T;
  readonly onReady: (backing: T) => R;
}

/**
 * Canonical driver boundary (Spec Section 3.2).
 * VFS owns traversal, credentials, mounts, OFDs, locks and watch routing;
 * drivers own inode/directory storage and backing I/O.
 */
export interface FilesystemDriver {
  readonly kind: "tmpfs" | "diskfs" | "procfs" | "devfs";
  readonly volumeId: VolumeId;
  readonly devId: bigint;
  readonly rootInode: InodeId;
  readonly readOnlyDriver: boolean;

  lookup(
    context: CallerContext,
    directory: InodeId,
    name: Uint8Array,
  ): Promise<LookupResult | undefined>;
  getattr(context: CallerContext, inode: InodeId): Promise<InodeRecord>;
  readlink(context: CallerContext, inode: InodeId): Promise<ReadlinkResult>;
  readPages(
    revision: ContentRoot,
    startPage: bigint,
    pageCount: number,
  ): Promise<readonly Uint8Array[]>;
  readRange(
    context: CallerContext,
    inode: InodeId,
    offset: bigint,
    into: Uint8Array,
  ): Promise<number>;
  readDirectory(
    context: CallerContext,
    inode: InodeId,
    cursor: DirectoryCursor,
    limit: number,
  ): Promise<DirectoryPage>;
  closeDirectoryCursor?(cursor: DirectoryCursor): void;
  /**
   * The first `limit` entries of a directory, in name order, read live: no cursor, no snapshot and
   * no budget charge. Only for a caller that holds the namespace mutation lock and removes what it
   * reads (recursive unlink), so a full volume can still free space.
   */
  readDirectoryHead?(inode: InodeId, limit: number): readonly DirectoryEntry[];
  apply(context: CallerContext, transaction: PreparedMutation): Promise<AppliedMutation>;
  sync(throughMutation: bigint): Promise<SyncResult>;

  /** Pin an immutable content snapshot for openRevision / executable leases. */
  captureRevision(context: CallerContext, inode: InodeId): Promise<ContentRoot>;
  releaseRevision(revision: ContentRoot): void;

  /** Retain/release open references so unlinked open files stay alive as orphans. */
  retainOpen(inode: InodeId): void;
  /** Atomically retain an open reference unless the inode is actively being reclaimed. */
  tryRetainOpen?(inode: InodeId): boolean;
  releaseOpen(inode: InodeId): void;

  /** Parent-link queries for dot-dot climbing and bounded recursive watch alias fanout. */
  getDirectoryParent(inode: InodeId): Promise<ParentLink | undefined>;
  /** The parent a removed directory had, while it is still open, so `..` climbs there as on
   * Linux. `getDirectoryParent` stays undefined for it: the directory is detached. */
  getRemovedDirectoryParent?(inode: InodeId): InodeId | undefined;
  getParentLinks(
    inode: InodeId,
    limit?: number,
  ): Promise<{
    readonly links: readonly ParentLink[];
    readonly truncated: boolean;
  }>;

  /** Optional device resource write hook (for /dev/null, /dev/zero, /dev/ptmx). */
  writeDevice?(context: CallerContext, inode: InodeId, bytes: Uint8Array): Promise<number>;

  /** Optional atomic promotion of an eligible `/run` tmpfs regular file to canonical shared memory (§11.4). */
  promoteToSharedBacking?<T extends SharedMemoryBacking, R>(
    inode: InodeId,
    request: SharedMemoryPromotionRequest<T, R>,
  ): R;

  release(): Promise<void>;
}
