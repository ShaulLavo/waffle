import type {
  BytePath,
  CommitReceipt,
  EntryVersion,
  InodeStat,
  InodeVersion,
  LockRequest,
  MountInfo,
  OpenOptions,
  RootOptions,
  RootedCommonOperations,
  SyncResult,
  VolumeId,
} from "../types.js";

export type { CommitReceipt };
/** @public Named by the generated declaration-acceptance fixture in tests/vfs-public-types.test.ts. */
export type { EntryVersion };

export type WorkspaceId = string;
export type OperationId = string;
export type Durability = "visible" | "durable";

export interface DurableReceipt extends CommitReceipt {
  readonly effect: "published";
  readonly operation: OperationId;
  readonly version: EntryVersion;
}

export interface RetirementReceipt extends CommitReceipt {
  readonly effect: "detached-tree";
  readonly operation: OperationId;
  readonly removed: EntryVersion;
  readonly retirement: string;
}

export type OperationReceipt = DurableReceipt | RetirementReceipt;

export type ReconcileResult =
  | { readonly status: "committed"; readonly receipt: OperationReceipt }
  | { readonly status: "not-committed" }
  | { readonly status: "unknown"; readonly reason: "expired" | "unavailable" };

export type MountSpec = { readonly createMountPoint?: boolean } & (
  | {
      readonly at: BytePath;
      readonly type: "tmpfs";
      readonly maxBytes?: number;
      readonly rootMode?: number;
      readonly allowSharedMapping?: boolean;
    }
  | {
      readonly at: BytePath;
      readonly type: "diskfs";
      readonly workspace: WorkspaceId;
      readonly readOnly?: boolean;
      readonly noexec?: boolean;
      readonly nodev?: boolean;
    }
  | { readonly at: BytePath; readonly type: "procfs" }
  | { readonly at: BytePath; readonly type: "devfs" }
);

interface FilesystemBudget {
  readonly cleanBytes: number;
  readonly dirtyBytes: number;
  readonly metadataBytes: number;
  readonly scratchBytes: number;
  readonly transportBytes: number;
  readonly controlBytes: number;
  readonly tmpfsBytes: number;
}

interface WorkspaceOwnershipOptions {
  readonly onBusy?: "error" | "wait";
  readonly reloadGraceMs?: number;
  readonly signal?: AbortSignal;
}

export interface FilesystemRuntimeOptions {
  readonly mounts?: readonly MountSpec[];
  /** Only `tmpfsBytes`, the aggregate memory every tmpfs mount shares, is enforced. */
  readonly filesystemBudget?: Partial<Pick<FilesystemBudget, "tmpfsBytes">>;
  readonly workspaceOwnership?: WorkspaceOwnershipOptions;
}

export interface OpenFile {
  stat(): Promise<InodeStat>;
  read(into: Uint8Array, options?: { readonly offset?: bigint }): Promise<number>;
  write(bytes: Uint8Array, options?: { readonly offset?: bigint }): Promise<number>;
  seek(offset: bigint, whence: "start" | "current" | "end"): Promise<bigint>;
  truncate(size: bigint): Promise<void>;
  sync(): Promise<SyncResult>;
  lock(request: LockRequest): Promise<void>;
  duplicate(): Promise<OpenFile>;
  close(): Promise<void>;
}

export interface RevisionReader {
  readonly version: InodeVersion;
  readonly size: bigint;
  read(into: Uint8Array, offset: bigint): Promise<number>;
  close(): Promise<void>;
}

export interface FileStage {
  write(chunk: Uint8Array): Promise<void>;
  finish(): Promise<void>;
  seal(): Promise<void>;
  abort(): Promise<void>;
}

export interface TreeStage {
  readonly root: RootedFilesystem;
  seal(): Promise<SealedTree>;
  abort(): Promise<void>;
}

export interface SealedTree {
  readonly identity: string;
  release(): Promise<void>;
}

type EntryCondition =
  | { readonly ifVersion: EntryVersion; readonly exclusive?: never }
  | { readonly exclusive: true; readonly ifVersion?: never }
  | { readonly ifVersion?: never; readonly exclusive?: false };

export type PublishOptions<D extends Durability> = EntryCondition & {
  readonly operation: OperationId;
  readonly ifSize?: bigint;
  readonly ifSingleLink?: boolean;
  readonly followFinalSymlink?: boolean;
  readonly durability: D;
};

export type ReplaceContentOptions<D extends Durability> = {
  readonly operation: OperationId;
  readonly ifVersion?: EntryVersion;
  readonly exclusive?: never;
  readonly ifSize?: bigint;
  readonly ifSingleLink?: boolean;
  readonly followFinalSymlink?: boolean;
  readonly durability: D;
};

export type SymlinkPublishOptions<D extends Durability> = EntryCondition & {
  readonly operation: OperationId;
  readonly durability: D;
};

export interface TreePublishOptions<D extends Durability> {
  readonly operation: OperationId;
  readonly exclusive: true;
  readonly durability: D;
}

interface PublicationMap {
  readonly visible: {
    readonly durability: "visible";
    readonly version: EntryVersion;
    readonly mutation: bigint;
  };
  readonly durable: {
    readonly durability: "durable";
    readonly version: EntryVersion;
    readonly mutation: bigint;
    readonly receipt: DurableReceipt;
  };
}

export type Publication<D extends Durability = Durability> = PublicationMap[D];

export interface RootedFilesystem extends RootedCommonOperations {
  open(path: BytePath, options: OpenOptions): Promise<OpenFile>;
  openRevision(path: BytePath): Promise<RevisionReader>;
  linkFrom(source: RootedFilesystem, existing: BytePath, destination: BytePath): Promise<void>;
  stageFile(options?: { readonly mode?: number }): Promise<FileStage>;
  stageTree(): Promise<TreeStage>;
  replaceFile<D extends Durability>(
    path: BytePath,
    stage: FileStage,
    options: PublishOptions<D>,
  ): Promise<Publication<D>>;
  replaceContent<D extends Durability>(
    path: BytePath,
    stage: FileStage,
    options: ReplaceContentOptions<D>,
  ): Promise<Publication<D>>;
  replaceSymlink<D extends Durability>(
    path: BytePath,
    target: BytePath,
    options: SymlinkPublishOptions<D>,
  ): Promise<Publication<D>>;
  publishTree<D extends Durability>(
    path: BytePath,
    tree: SealedTree,
    options: TreePublishOptions<D>,
  ): Promise<Publication<D>>;
  unpublishTree(
    path: BytePath,
    options: {
      readonly operation: OperationId;
      readonly ifVersion: EntryVersion;
      readonly durability: "durable";
    },
  ): Promise<RetirementReceipt>;
  reconcile(operation: OperationId): Promise<ReconcileResult>;
}

export interface Filesystem {
  root(path: BytePath, options?: RootOptions): Promise<RootedFilesystem>;
  sync(): Promise<readonly SyncResult[]>;
  reconcile(volume: VolumeId, operation: OperationId): Promise<ReconcileResult>;
}

export interface MountManager {
  list(): readonly MountInfo[];
  mount(spec: MountSpec): Promise<MountInfo>;
  bind(
    source: RootedFilesystem,
    at: BytePath,
    options: { readonly readOnly: boolean },
  ): Promise<MountInfo>;
  unmount(id: string, options?: { readonly detach?: boolean }): Promise<void>;
}

/** Opaque subsystem-owned capability markers retained from existing non-FS contracts. */
interface TerminalCapability {
  readonly id: string;
}

interface SurfaceCapability {
  readonly id: string;
}

interface TerminalView {
  readonly id: string;
}

interface SurfaceView {
  readonly id: string;
}

export interface RuntimeViewGrants {
  readonly filesystem?: { readonly root: RootedFilesystem; readonly writable: boolean };
  readonly terminals?: readonly TerminalCapability[];
  readonly surfaces?: readonly SurfaceCapability[];
}

export interface RuntimeView {
  readonly filesystem?: RootedFilesystem;
  readonly terminals: readonly TerminalView[];
  readonly surfaces: readonly SurfaceView[];
  disconnect(): void;
}

export interface VfsRuntime {
  readonly filesystem: Filesystem;
  readonly mounts: MountManager;
  createViewPort(grants: RuntimeViewGrants): MessagePort;
  dispose(): Promise<void>;
}

export interface WorkspaceInfo {
  readonly id: WorkspaceId;
  readonly name: string;
  readonly backend: "opfs" | "indexeddb";
  readonly format: "waffle-diskfs-v1";
  readonly retention: "best-effort" | "persistent" | "unknown";
}

export interface WorkspaceSession {
  readonly filesystem: RootedFilesystem;
  readonly info: WorkspaceInfo;
  readonly volume: VolumeId;
  reconcile(operation: OperationId): Promise<ReconcileResult>;
  close(): Promise<void>;
}

export interface ArchiveLimits {
  readonly maxEntries: number;
  readonly maxLogicalBytes: bigint;
  readonly maxStoredBytes: bigint;
}

export type WorkspaceRemovalResult =
  | { readonly status: "deleted" }
  | {
      readonly status: "queued";
      /** Resolves once the browser finishes deleting storage and Waffle releases the workspace lock. */
      readonly settled: Promise<void>;
    };

export interface WorkspacesApi {
  create(options: { readonly name: string }): Promise<WorkspaceInfo>;
  list(): Promise<readonly WorkspaceInfo[]>;
  inspect(id: WorkspaceId): Promise<WorkspaceInfo>;
  open(
    id: WorkspaceId,
    options?: {
      readonly writable?: boolean;
      readonly onBusy?: "error" | "wait";
      readonly signal?: AbortSignal;
    },
  ): Promise<WorkspaceSession>;
  requestTakeover(
    id: WorkspaceId,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<
    | { readonly status: "released"; readonly lastCommit: CommitReceipt }
    | { readonly status: "busy"; readonly reason: "unresponsive" | "flush-failed" }
  >;
  remove(
    id: WorkspaceId,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<WorkspaceRemovalResult>;
  export(
    id: WorkspaceId,
    options?: { readonly signal?: AbortSignal; readonly limits?: Partial<ArchiveLimits> },
  ): ReadableStream<Uint8Array>;
  import(
    source: ReadableStream<Uint8Array>,
    options: {
      readonly name: string;
      readonly signal?: AbortSignal;
      readonly limits?: Partial<ArchiveLimits>;
    },
  ): Promise<WorkspaceInfo>;
}
