import type {
  BytePath,
  CommitReceipt,
  EntryVersion,
  InodeStat,
  InodeVersion,
  LockRequest,
  MountInfo,
  OpenOptions,
  RootedCommonOperations,
  SyncResult,
  VolumeId,
} from "../types.js"

export type { CommitReceipt }
/** @public Named by the generated declaration-acceptance fixture in tests/vfs-public-types.test.ts. */
export type { EntryVersion }

export type WorkspaceId = string
export type OperationId = string
export type Durability = "visible" | "durable"

export interface DurableReceipt extends CommitReceipt {
  readonly effect: "published"
  readonly operation: OperationId
  readonly version: EntryVersion
}

export interface RetirementReceipt extends CommitReceipt {
  readonly effect: "detached-tree"
  readonly operation: OperationId
  readonly removed: EntryVersion
  readonly retirement: string
}

export type OperationReceipt = DurableReceipt | RetirementReceipt

export type ReconcileResult =
  | { readonly status: "committed"; readonly receipt: OperationReceipt }
  | { readonly status: "not-committed" }
  | { readonly status: "unknown"; readonly reason: "expired" | "unavailable" }

export type MountSpec = { readonly createMountPoint?: boolean } & (
  | {
      readonly at: BytePath
      readonly type: "tmpfs"
      readonly maxBytes?: number
      readonly rootMode?: number
      readonly noexec?: boolean
    }
  | {
      readonly at: BytePath
      readonly type: "diskfs"
      readonly workspace: WorkspaceId
      readonly readOnly?: boolean
      readonly noexec?: boolean
      readonly nodev?: boolean
    }
  | { readonly at: BytePath; readonly type: "procfs" }
  | { readonly at: BytePath; readonly type: "devfs" }
)

interface FilesystemBudget {
  readonly cleanBytes: number
  readonly dirtyBytes: number
  readonly metadataBytes: number
  readonly scratchBytes: number
  readonly transportBytes: number
  readonly controlBytes: number
  readonly tmpfsBytes: number
}

/** What an owner is asked before another owner takes its workspace over. */
export interface WorkspaceReleaseRequest {
  readonly workspace: WorkspaceId
  /** Aborts when the owner ran out of `releaseTimeoutMs`: the takeover is declined by then. */
  readonly signal: AbortSignal
}

/**
 * Consent to `workspaces.requestTakeover`, asked while the workspace is still fully open: run a
 * checkpoint, then answer `"release"` to let it go or `"decline"` to keep it. A throw, a
 * rejection, or no answer within `releaseTimeoutMs` declines too.
 */
export type WorkspaceReleaseHandler = (
  request: WorkspaceReleaseRequest,
) => "release" | "decline" | Promise<"release" | "decline">

export interface WorkspaceReleaseOptions {
  /** Without it, a takeover request releases the workspace at once. */
  readonly onReleaseRequest?: WorkspaceReleaseHandler
  /** How long `onReleaseRequest` may take before it counts as a decline (default 1,000 ms). */
  readonly releaseTimeoutMs?: number
}

interface WorkspaceOwnershipOptions extends WorkspaceReleaseOptions {
  readonly onBusy?: "error" | "wait"
  readonly reloadGraceMs?: number
  readonly signal?: AbortSignal
}

export interface FilesystemRuntimeOptions {
  readonly mounts?: readonly MountSpec[]
  /** Only `tmpfsBytes`, the aggregate memory every tmpfs mount shares, is enforced. */
  readonly filesystemBudget?: Partial<Pick<FilesystemBudget, "tmpfsBytes">>
  readonly workspaceOwnership?: WorkspaceOwnershipOptions
}

export interface OpenFile {
  stat(): Promise<InodeStat>
  read(into: Uint8Array, options?: { readonly offset?: bigint }): Promise<number>
  write(bytes: Uint8Array, options?: { readonly offset?: bigint }): Promise<number>
  seek(offset: bigint, whence: "start" | "current" | "end"): Promise<bigint>
  truncate(size: bigint): Promise<void>
  sync(): Promise<SyncResult>
  lock(request: LockRequest): Promise<void>
  duplicate(): Promise<OpenFile>
  close(): Promise<void>
}

/**
 * One file's bytes as they were when the reader was opened. Memory and IndexedDB/OPFS storage keep
 * those bytes while the reader is open. A filesystem that cannot, such as a host directory mount,
 * fails `read` with `ESTALE` once the file changes; open a new reader to read the new bytes.
 */
export interface RevisionReader {
  readonly version: InodeVersion
  readonly size: bigint
  /** Copy bytes from `offset`; fails with `ESTALE` when the filesystem no longer has this revision. */
  read(into: Uint8Array, offset: bigint): Promise<number>
  close(): Promise<void>
}

export interface FileStage {
  write(chunk: Uint8Array): Promise<void>
  finish(): Promise<void>
  seal(): Promise<void>
  abort(): Promise<void>
}

export interface TreeStage {
  readonly root: RootedFilesystem
  seal(): Promise<SealedTree>
  abort(): Promise<void>
}

export interface SealedTree {
  readonly identity: string
  release(): Promise<void>
}

/** @public A package entry exports it because public signatures name it. */
export type EntryCondition =
  | { readonly ifVersion: EntryVersion; readonly exclusive?: never }
  | { readonly exclusive: true; readonly ifVersion?: never }
  | { readonly ifVersion?: never; readonly exclusive?: false }

export type PublishOptions<D extends Durability> = EntryCondition & {
  readonly operation: OperationId
  readonly ifSize?: bigint
  readonly ifSingleLink?: boolean
  readonly followFinalSymlink?: boolean
  readonly durability: D
}

export type ReplaceContentOptions<D extends Durability> = {
  readonly operation: OperationId
  readonly ifVersion?: EntryVersion
  readonly exclusive?: never
  readonly ifSize?: bigint
  readonly ifSingleLink?: boolean
  readonly followFinalSymlink?: boolean
  readonly durability: D
}

export type SymlinkPublishOptions<D extends Durability> = EntryCondition & {
  readonly operation: OperationId
  readonly durability: D
}

export interface TreePublishOptions<D extends Durability> {
  readonly operation: OperationId
  readonly exclusive: true
  readonly durability: D
}

export type Publication<D extends Durability = Durability> = {
  readonly visible: {
    readonly durability: "visible"
    readonly version: EntryVersion
    readonly mutation: bigint
  }
  readonly durable: {
    readonly durability: "durable"
    readonly version: EntryVersion
    readonly mutation: bigint
    readonly receipt: DurableReceipt
  }
}[D]

export interface RootedFilesystem extends RootedCommonOperations {
  open(path: BytePath, options: OpenOptions): Promise<OpenFile>
  openRevision(path: BytePath): Promise<RevisionReader>
  linkFrom(source: RootedFilesystem, existing: BytePath, destination: BytePath): Promise<void>
  stageFile(options?: { readonly mode?: number }): Promise<FileStage>
  stageTree(): Promise<TreeStage>
  replaceFile<D extends Durability>(
    path: BytePath,
    stage: FileStage,
    options: PublishOptions<D>,
  ): Promise<Publication<D>>
  replaceContent<D extends Durability>(
    path: BytePath,
    stage: FileStage,
    options: ReplaceContentOptions<D>,
  ): Promise<Publication<D>>
  replaceSymlink<D extends Durability>(
    path: BytePath,
    target: BytePath,
    options: SymlinkPublishOptions<D>,
  ): Promise<Publication<D>>
  publishTree<D extends Durability>(
    path: BytePath,
    tree: SealedTree,
    options: TreePublishOptions<D>,
  ): Promise<Publication<D>>
  unpublishTree(
    path: BytePath,
    options: {
      readonly operation: OperationId
      readonly ifVersion: EntryVersion
      readonly durability: "durable"
    },
  ): Promise<RetirementReceipt>
  reconcile(operation: OperationId): Promise<ReconcileResult>
}

export interface MountManager {
  /** Snapshot of the kernel's mount table. Throws the latched error after owner loss. */
  list(): readonly MountInfo[]
  mount(spec: MountSpec): Promise<MountInfo>
  bind(
    source: RootedFilesystem,
    at: BytePath,
    options: { readonly readOnly: boolean },
  ): Promise<MountInfo>
  unmount(id: string, options?: { readonly detach?: boolean }): Promise<void>
}

// Opaque subsystem-owned capability markers retained from existing non-FS contracts.
/** @public A package entry exports it because public signatures name it. */
export interface TerminalCapability {
  readonly id: string
}

/** @public A package entry exports it because public signatures name it. */
export interface SurfaceCapability {
  readonly id: string
}

/** @public A package entry exports it because public signatures name it. */
export interface TerminalView {
  readonly id: string
}

/** @public A package entry exports it because public signatures name it. */
export interface SurfaceView {
  readonly id: string
}

export interface RuntimeViewGrants {
  readonly filesystem?: { readonly root: RootedFilesystem; readonly writable: boolean }
  readonly terminals?: readonly TerminalCapability[]
  readonly surfaces?: readonly SurfaceCapability[]
}

export interface RuntimeView {
  readonly filesystem?: RootedFilesystem
  readonly terminals: readonly TerminalView[]
  readonly surfaces: readonly SurfaceView[]
  disconnect(): void
}

/**
 * @public Re-exported from `@waffle-os/runtime/workspaces` so apps can type metadata values.
 * A value JSON can carry exactly: no `undefined`, functions, non-finite numbers or class instances.
 */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }

/**
 * App-defined data stored on a workspace's catalog row, so a page can show it from `list()`
 * without opening the workspace. At most `MAX_WORKSPACE_METADATA_BYTES` of UTF-8 JSON.
 */
export type WorkspaceMetadata = { readonly [key: string]: JsonValue }

export interface WorkspaceInfo {
  readonly id: WorkspaceId
  readonly name: string
  readonly backend: "opfs" | "indexeddb"
  readonly format: "waffle-diskfs-v1"
  readonly retention: "best-effort" | "persistent" | "unknown"
  readonly metadata: WorkspaceMetadata
  /** Starts at 1 when the workspace is created and grows by one with every metadata write. */
  readonly metadataVersion: number
}

/** How `list()` and `inspect()` read. */
export interface WorkspaceReadOptions {
  /**
   * Also report `openElsewhere`. This asks `navigator.locks.query()`, which in Chromium evicts
   * every page of the origin that holds a Web Lock from the back/forward cache. Without it a read
   * touches only the catalog.
   */
  readonly liveness?: boolean
}

/** A catalog row as `list()` and `inspect()` report it. */
export interface WorkspaceListing extends WorkspaceInfo {
  /**
   * Present when the read asked for `liveness`. Another owner held the workspace when `list()` or
   * `inspect()` read it: a runtime or session in some page, tab or worker of this origin, other
   * than a session or export this API object holds itself. A snapshot for display only: the owner
   * may let go at once, and a true value says nothing about whether it would answer a takeover.
   * `open()` and its `EBUSY` decide ownership.
   */
  readonly openElsewhere?: boolean
}

export interface WorkspaceSession {
  readonly filesystem: RootedFilesystem
  readonly info: WorkspaceInfo
  readonly volume: VolumeId
  reconcile(operation: OperationId): Promise<ReconcileResult>
  close(): Promise<void>
}

export interface ArchiveLimits {
  readonly maxEntries: number
  readonly maxLogicalBytes: bigint
  readonly maxStoredBytes: bigint
}

export type WorkspaceRemovalResult =
  | { readonly status: "deleted" }
  | {
      readonly status: "queued"
      /** Resolves once the browser finishes deleting storage and Waffle releases the workspace lock. */
      readonly settled: Promise<void>
    }

export interface WorkspacesApi {
  create(options: {
    readonly name: string
    readonly metadata?: WorkspaceMetadata
  }): Promise<WorkspaceInfo>
  list(options?: WorkspaceReadOptions): Promise<readonly WorkspaceListing[]>
  inspect(id: WorkspaceId, options?: WorkspaceReadOptions): Promise<WorkspaceListing>
  /**
   * Replace a workspace's metadata without opening it. Last write wins, unless `ifVersion` is
   * given: then the write fails `ESTALE` when another write landed first. Data JSON cannot carry
   * exactly fails `EINVAL`; more than `MAX_WORKSPACE_METADATA_BYTES` fails `EFBIG`.
   */
  setMetadata(
    id: WorkspaceId,
    metadata: WorkspaceMetadata,
    options?: { readonly ifVersion?: number },
  ): Promise<WorkspaceInfo>
  open(
    id: WorkspaceId,
    options?: WorkspaceReleaseOptions & {
      readonly writable?: boolean
      readonly onBusy?: "error" | "wait"
      readonly signal?: AbortSignal
    },
  ): Promise<WorkspaceSession>
  requestTakeover(
    id: WorkspaceId,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<
    | { readonly status: "released"; readonly lastCommit: CommitReceipt }
    | {
        readonly status: "busy"
        readonly reason: "unresponsive" | "flush-failed" | "declined"
      }
  >
  remove(
    id: WorkspaceId,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<WorkspaceRemovalResult>
  export(
    id: WorkspaceId,
    options?: { readonly signal?: AbortSignal; readonly limits?: Partial<ArchiveLimits> },
  ): ReadableStream<Uint8Array>
  import(
    source: ReadableStream<Uint8Array>,
    options: {
      readonly name: string
      readonly signal?: AbortSignal
      readonly limits?: Partial<ArchiveLimits>
    },
  ): Promise<WorkspaceInfo>
}
