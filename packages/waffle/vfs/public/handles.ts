import { objectFreeze } from "../../proc/intrinsics/core.js";
import { encodeBytePath } from "../bytes.js";
import { DiskfsDriver } from "../diskfs/engine.js";
import type { SealedExternalLinkRef } from "../diskfs/public-ops.js";
import type { FileStageHandle } from "../diskfs/stages.js";
import { Errno, VfsErrnoError } from "../errno.js";
import { VfsEngine } from "../engine.js";
import type { VfsOpenFile, VfsRevisionReader } from "../ofd.js";
import { readBoundedBytes, validateReadFileMaxBytes, type VfsRootedFilesystem } from "../rooted.js";
import { TmpfsBudget, TmpfsDriver } from "../tmpfs.js";
import {
  WatchChangeKind,
  MutationKind,
  BLOCK_SIZE,
  ROOT_CALLER,
  type BytePath,
  type CommitReceipt,
  type DirectoryEntry,
  type EntryVersion,
  type FilesystemDriver,
  type InodeId,
  type MountId,
  type OpenOptions,
  type PathStat,
  type SyncResult,
  type UnlinkOptions,
  type VolumeId,
  type WatchBatch,
  DriverKind,
} from "../types.js";
import type {
  Durability,
  DurableReceipt,
  FileStage,
  OpenFile,
  OperationId,
  OperationReceipt,
  Publication,
  PublishOptions,
  ReconcileResult,
  ReplaceContentOptions,
  RetirementReceipt,
  RevisionReader,
  RootedFilesystem,
  SealedTree,
  SymlinkPublishOptions,
  TreePublishOptions,
  TreeStage,
} from "./types.js";
import { NodeKinds } from "../../core/node-kinds.js";
import { OpenAccess } from "../../core/open-access.js";

export interface PublicRootedInternals {
  readonly ownerId: symbol;
  readonly mountId: MountId;
  readonly volume: VolumeId;
  readonly inner: VfsRootedFilesystem;
  readonly engine: VfsEngine;
  readonly driver: FilesystemDriver;
  readonly receipts: Map<OperationId, OperationReceipt>;
  readonly isClosed: () => boolean;
  readonly onClose: (listener: () => void) => () => void;
}

interface FileStageInternals {
  readonly ownerId: symbol;
  readonly mountId: MountId;
  readonly volume: VolumeId;
  readonly mode: number;
  state: StageStateOf<"WRITING" | "FINISHED" | "SEALED" | "CONSUMED" | "ABORTED">;
  readonly diskfsHandle: FileStageHandle | undefined;
  readonly diskfsDriver: DiskfsDriver | undefined;
  readonly chunks: Uint8Array[];
  totalBytes: number;
}

interface TreeStageLinkContext {
  readonly parentOwnerId: symbol;
  readonly parentEngine: VfsEngine;
  readonly parentMountId: MountId;
  readonly parentDriver: FilesystemDriver;
  readonly stagingDriver: TmpfsDriver;
  readonly externalLinks: Map<InodeId, SealedExternalLinkRef>;
  readonly retainedInodes: InodeId[];
  readonly openIterators: Set<AsyncIterator<readonly DirectoryEntry[]>>;
  runStageOp<T>(fn: () => Promise<T>): Promise<T>;
}

interface TreeStageInternals {
  readonly ownerId: symbol;
  readonly mountId: MountId;
  readonly volume: VolumeId;
  readonly parentDriver: FilesystemDriver;
  readonly stagingDriver: TmpfsDriver;
  readonly stagingEngine: VfsEngine;
  readonly stagingRoot: PublicRootedHandle;
  readonly openFiles: Set<VfsOpenFile>;
  readonly openIterators: Set<AsyncIterator<readonly DirectoryEntry[]>>;
  readonly externalLinks: Map<InodeId, SealedExternalLinkRef>;
  readonly retainedInodes: InodeId[];
  opChain: Promise<void>;
  pinsReleased: boolean;
  state: StageStateOf<"OPEN" | "SEALING" | "SEALED" | "ABORTING" | "ABORTED">;
}

interface SealedTreeInternals {
  readonly ownerId: symbol;
  readonly mountId: MountId;
  readonly volume: VolumeId;
  readonly parentDriver: FilesystemDriver;
  readonly identity: string;
  readonly snapshot: TmpfsDriver;
  readonly externalLinks: ReadonlyMap<InodeId, SealedExternalLinkRef>;
  readonly releasePins: () => void;
  inFlightPublishes: number;
  releaseRequested: boolean;
  state: StageStateOf<"SEALED" | "CONSUMED" | "RELEASED">;
}

/**
 * Lifecycle words of the staged file, staged tree and sealed tree state machines. Each machine
 * uses its own subset; the table is frozen because guest code shares the Worker realm.
 */
const StageState = objectFreeze({
  OPEN: "open",
  WRITING: "writing",
  FINISHED: "finished",
  SEALING: "sealing",
  SEALED: "sealed",
  CONSUMED: "consumed",
  RELEASED: "released",
  ABORTING: "aborting",
  ABORTED: "aborted",
} as const);
type StageStateOf<K extends keyof typeof StageState> = (typeof StageState)[K];

const ROOTED_REGISTRY = new WeakMap<RootedFilesystem, PublicRootedInternals>();
const FILE_STAGE_REGISTRY = new WeakMap<FileStage, FileStageInternals>();
const TREE_STAGE_REGISTRY = new WeakMap<TreeStage, TreeStageInternals>();
const SEALED_TREE_REGISTRY = new WeakMap<SealedTree, SealedTreeInternals>();

let nextTreeIdentitySeq = 1n;

export function getOwnedRootedInternals(
  handle: RootedFilesystem,
  expectedOwner?: symbol,
): PublicRootedInternals {
  const internals = ROOTED_REGISTRY.get(handle);
  if (!internals || (expectedOwner !== undefined && internals.ownerId !== expectedOwner)) {
    throw new VfsErrnoError(Errno.EBADF, "Handle is not an owner-issued RootedFilesystem");
  }
  return internals;
}

function assertValidEntryCondition(options: {
  readonly ifVersion?: EntryVersion;
  readonly exclusive?: boolean;
}): void {
  if (options.ifVersion !== undefined && options.exclusive !== undefined) {
    throw new VfsErrnoError(
      Errno.EINVAL,
      "EntryCondition forbids combining ifVersion with exclusive",
    );
  }
}

function assertValidOperationId(operation: OperationId): void {
  if (typeof operation !== "string" || operation.length === 0 || operation.length > 256) {
    throw new VfsErrnoError(Errno.EINVAL, "operation must be a non-empty string (<= 256 chars)");
  }
}

function assertDurabilitySupported(driver: FilesystemDriver, durability: Durability): void {
  if (durability === "durable" && driver.kind !== DriverKind.DISKFS) {
    throw new VfsErrnoError(
      Errno.ENOTSUP,
      `Durability 'durable' is not supported on ${driver.kind} mounts`,
    );
  }
}

function unwrapExpectEntry(
  ifVersion: EntryVersion | undefined,
  linkChainTag: string,
): EntryVersion | undefined {
  if (!ifVersion) return undefined;
  if (!linkChainTag) return ifVersion;
  if (!ifVersion.entry.endsWith(linkChainTag)) {
    throw new VfsErrnoError(Errno.ESTALE, "Target symlink chain changed (ifVersion)");
  }
  return {
    ...ifVersion,
    entry: ifVersion.entry.slice(0, -linkChainTag.length),
  };
}

function wrapEntryVersion(version: EntryVersion, linkChainTag: string): EntryVersion {
  if (!linkChainTag) return version;
  return { ...version, entry: `${version.entry}${linkChainTag}` };
}

function wrapOpenFile(file: VfsOpenFile, tracked?: Set<VfsOpenFile>): OpenFile {
  if (tracked) tracked.add(file);
  return {
    stat: () => file.stat(),
    read: (into, opts) => file.read(into, opts),
    write: (bytes, opts) => file.write(bytes, opts),
    seek: (offset, whence) => file.seek(offset, whence),
    truncate: (size) => file.truncate(size),
    sync: () => file.sync(),
    lock: (req) => file.lock(req),
    duplicate: async () => wrapOpenFile(await file.duplicate(), tracked),
    close: async () => {
      tracked?.delete(file);
      await file.close();
    },
  };
}

function wrapRevisionReader(reader: VfsRevisionReader): RevisionReader {
  return {
    get version() {
      return reader.version;
    },
    get size() {
      return reader.size;
    },
    read: (into, offset) => reader.read(into, offset),
    close: () => reader.close(),
  };
}

export class PublicRootedHandle implements RootedFilesystem {
  readonly volume: VolumeId;
  private readonly internals: PublicRootedInternals;
  private readonly closeListeners = new Set<() => void>();
  private readonly trackedOpenFiles: Set<VfsOpenFile> | undefined;
  private readonly treeStageLinkContext: TreeStageLinkContext | undefined;
  private closed = false;

  constructor(
    ownerId: symbol,
    engine: VfsEngine,
    inner: VfsRootedFilesystem,
    driver: FilesystemDriver,
    receipts: Map<OperationId, OperationReceipt>,
    _rootPath?: BytePath,
    trackedOpenFiles?: Set<VfsOpenFile>,
    treeStageLinkContext?: TreeStageLinkContext,
  ) {
    this.volume = inner.volume;
    this.trackedOpenFiles = trackedOpenFiles;
    this.treeStageLinkContext = treeStageLinkContext;
    this.internals = {
      ownerId,
      mountId: inner.mountId,
      volume: inner.volume,
      inner,
      engine,
      driver,
      receipts,
      isClosed: () => this.closed,
      onClose: (listener: () => void) => {
        if (this.closed) {
          listener();
          return () => {};
        }
        this.closeListeners.add(listener);
        return () => {
          this.closeListeners.delete(listener);
        };
      },
    };
    ROOTED_REGISTRY.set(this, this.internals);
  }

  private runInStageIfActive<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.treeStageLinkContext) return fn();
    return this.treeStageLinkContext.runStageOp(fn);
  }

  private async resolveExternalLink(
    path: BytePath,
    follow = true,
  ): Promise<{ readonly st: PathStat; readonly ext?: SealedExternalLinkRef }> {
    const st = await this.internals.inner.stat(path, { follow });
    const ext = this.treeStageLinkContext?.externalLinks.get(st.ino);
    return ext ? { st, ext } : { st };
  }

  stat(path: BytePath, options?: { readonly follow?: boolean }): Promise<PathStat> {
    return this.runInStageIfActive(async () => {
      const { st, ext } = await this.resolveExternalLink(path, options?.follow ?? true);
      if (!ext || !this.treeStageLinkContext) return st;
      const live = await this.treeStageLinkContext.parentDriver.getattr(ROOT_CALLER, ext.targetIno);
      return buildExternalPathStat(live, st.version.entry);
    });
  }

  open(path: BytePath, options: OpenOptions): Promise<OpenFile> {
    return this.runInStageIfActive(async () =>
      wrapOpenFile(await this.internals.inner.open(path, options), this.trackedOpenFiles),
    );
  }

  openRevision(path: BytePath): Promise<RevisionReader> {
    return this.runInStageIfActive(async () => {
      const { ext } = await this.resolveExternalLink(path, true);
      if (!ext || !this.treeStageLinkContext) {
        return wrapRevisionReader(await this.internals.inner.openRevision(path));
      }
      return openExternalRevisionReader(this.treeStageLinkContext.parentDriver, ext.targetIno);
    });
  }

  readFile(
    path: BytePath,
    options?: { readonly maxBytes?: number },
  ): Promise<{ readonly bytes: Uint8Array; readonly version: EntryVersion }> {
    return this.runInStageIfActive(async () => {
      const { st, ext } = await this.resolveExternalLink(path, true);
      if (!ext || !this.treeStageLinkContext) {
        return this.internals.inner.readFile(path, options);
      }
      return readExternalLinkedFile(
        this.treeStageLinkContext.parentDriver,
        ext.targetIno,
        st.version.entry,
        options?.maxBytes,
      );
    });
  }

  mkdir(
    path: BytePath,
    options?: { readonly mode?: number; readonly recursive?: boolean },
  ): Promise<void> {
    return this.runInStageIfActive(() => this.internals.inner.mkdir(path, options));
  }

  link(existing: BytePath, destination: BytePath): Promise<void> {
    return this.runInStageIfActive(() => this.internals.inner.link(existing, destination));
  }

  async linkFrom(
    source: RootedFilesystem,
    existing: BytePath,
    destination: BytePath,
  ): Promise<void> {
    const srcInternals = getOwnedRootedInternals(source, this.internals.ownerId);
    if (
      srcInternals.engine === this.internals.engine &&
      srcInternals.mountId === this.internals.mountId
    ) {
      return this.runInStageIfActive(() =>
        this.internals.inner.linkFrom(srcInternals.inner, existing, destination),
      );
    }
    const stageCtx = this.treeStageLinkContext;
    if (
      stageCtx &&
      srcInternals.engine === stageCtx.parentEngine &&
      srcInternals.mountId === stageCtx.parentMountId
    ) {
      await this.linkSealedIntoTreeStage(stageCtx, srcInternals, existing, destination);
      return;
    }
    throw new VfsErrnoError(Errno.EXDEV, "Cross-mount hardlink is not supported");
  }

  private linkSealedIntoTreeStage(
    stageCtx: TreeStageLinkContext,
    srcInternals: PublicRootedInternals,
    existing: BytePath,
    destination: BytePath,
  ): Promise<void> {
    return stageCtx.runStageOp(() =>
      this.linkSealedIntoTreeStageSerialized(stageCtx, srcInternals, existing, destination),
    );
  }

  private async linkSealedIntoTreeStageSerialized(
    stageCtx: TreeStageLinkContext,
    srcInternals: PublicRootedInternals,
    existing: BytePath,
    destination: BytePath,
  ): Promise<void> {
    const stat = await srcInternals.inner.stat(existing, { follow: false });
    if (stat.kind !== NodeKinds.FILE) {
      throw new VfsErrnoError(Errno.EPERM, "TreeStage linkFrom requires a sealed regular file");
    }
    if (!stat.inodeSealed) {
      throw new VfsErrnoError(Errno.EPERM, "TreeStage linkFrom rejects unsealed external aliases");
    }
    stageCtx.parentDriver.retainOpen(stat.ino);
    let committed = false;
    let placeholderCreated = false;
    try {
      const live = await stageCtx.parentDriver.getattr(ROOT_CALLER, stat.ino);
      if (live.fileIdentity !== stat.version.file || !live.inodeSealed) {
        throw new VfsErrnoError(Errno.ESTALE, "Sealed store inode changed during linkFrom");
      }
      const placeholder = await this.internals.inner.open(destination, {
        access: OpenAccess.WRITE,
        create: true,
        exclusive: true,
        mode: stat.mode & 0o7777,
      });
      placeholderCreated = true;
      const placeholderIno = placeholder.inode;
      await placeholder.close();
      stageCtx.stagingDriver.sealInode(placeholderIno);
      stageCtx.externalLinks.set(placeholderIno, {
        targetIno: stat.ino,
        fileIdentity: stat.version.file,
      });
      stageCtx.retainedInodes.push(stat.ino);
      committed = true;
    } finally {
      if (!committed) {
        await this.rollbackExternalPlaceholder(stageCtx, destination, stat.ino, placeholderCreated);
      }
    }
  }

  private async rollbackExternalPlaceholder(
    stageCtx: TreeStageLinkContext,
    destination: BytePath,
    targetIno: InodeId,
    placeholderCreated: boolean,
  ): Promise<void> {
    if (placeholderCreated) await this.internals.inner.unlink(destination).catch(() => {});
    stageCtx.parentDriver.releaseOpen(targetIno);
  }

  symlink(target: BytePath, destination: BytePath): Promise<void> {
    return this.runInStageIfActive(() => this.internals.inner.symlink(target, destination));
  }

  readlink(path: BytePath): Promise<Uint8Array> {
    return this.runInStageIfActive(() => this.internals.inner.readlink(path));
  }

  chmod(
    path: BytePath,
    mode: number,
    options?: { readonly ifVersion?: EntryVersion },
  ): Promise<EntryVersion> {
    return this.runInStageIfActive(() => this.internals.inner.chmod(path, mode, options));
  }

  setTimes(
    path: BytePath,
    times: { readonly atimeNs?: bigint; readonly mtimeNs?: bigint },
    options?: { readonly follow?: boolean },
  ): Promise<void> {
    return this.runInStageIfActive(() => this.internals.inner.setTimes(path, times, options));
  }

  async stageFile(options?: { readonly mode?: number }): Promise<FileStage> {
    const mode = options?.mode ?? 0o644;
    let diskfsHandle: FileStageHandle | undefined;
    let diskfsDriver: DiskfsDriver | undefined;
    if (this.internals.driver instanceof DiskfsDriver) {
      diskfsDriver = this.internals.driver;
      diskfsHandle = await diskfsDriver.openFileStage({ mode });
    }
    const state: FileStageInternals = {
      ownerId: this.internals.ownerId,
      mountId: this.internals.mountId,
      volume: this.volume,
      mode,
      state: StageState.WRITING,
      diskfsHandle,
      diskfsDriver,
      chunks: [],
      totalBytes: 0,
    };

    const stage: FileStage = {
      async write(chunk: Uint8Array): Promise<void> {
        if (state.state !== StageState.WRITING) {
          throw new VfsErrnoError(
            Errno.EINVAL,
            `Cannot write to FileStage in state ${state.state}`,
          );
        }
        if (state.diskfsDriver && state.diskfsHandle) {
          // Stream directly to diskfs stage blocks without buffering copies in RAM
          await state.diskfsDriver.appendFileStage(state.diskfsHandle, chunk);
          state.totalBytes += chunk.byteLength;
          return;
        }
        state.chunks.push(chunk.slice());
        state.totalBytes += chunk.byteLength;
      },
      async finish(): Promise<void> {
        if (state.state !== StageState.WRITING) {
          throw new VfsErrnoError(Errno.EINVAL, `Cannot finish FileStage in state ${state.state}`);
        }
        state.state = StageState.FINISHED;
      },
      async seal(): Promise<void> {
        if (state.state !== StageState.FINISHED) {
          throw new VfsErrnoError(
            Errno.EINVAL,
            `FileStage.seal() requires a finished stage (current: ${state.state})`,
          );
        }
        state.state = StageState.SEALED;
      },
      async abort(): Promise<void> {
        if (state.state === StageState.CONSUMED || state.state === StageState.ABORTED) return;
        state.state = StageState.ABORTED;
        state.chunks.length = 0;
        if (state.diskfsDriver && state.diskfsHandle) {
          await state.diskfsDriver.abortFileStage(state.diskfsHandle);
        }
      },
    };
    FILE_STAGE_REGISTRY.set(stage, state);
    return stage;
  }

  async stageTree(): Promise<TreeStage> {
    const stagingDriver = new TmpfsDriver({
      budget: new TmpfsBudget(16 * 1024 * 1024),
      rootMode: 0o755,
    });
    const stagingEngine = new VfsEngine();
    await stagingEngine.mount({ at: "/", driver: stagingDriver });
    const innerRoot = await stagingEngine.openRoot("/");
    const openFiles = new Set<VfsOpenFile>();
    const openIterators = new Set<AsyncIterator<readonly DirectoryEntry[]>>();
    const externalLinks = new Map<InodeId, SealedExternalLinkRef>();
    const retainedInodes: InodeId[] = [];
    const parentDriver = this.internals.driver;
    const state: TreeStageInternals = {
      ownerId: this.internals.ownerId,
      mountId: this.internals.mountId,
      volume: this.volume,
      parentDriver,
      stagingDriver,
      stagingEngine,
      stagingRoot: undefined as unknown as PublicRootedHandle,
      openFiles,
      openIterators,
      externalLinks,
      retainedInodes,
      opChain: Promise.resolve(),
      pinsReleased: false,
      state: StageState.OPEN,
    };
    // Serialize ALL stage reads, mutations, seal, and abort strictly FIFO:
    // admission is checked synchronously before enqueueing so ops admitted prior to seal()/abort()
    // always run to completion before waitForStageDrain() resolves.
    const runStageOp = <T>(fn: () => Promise<T>): Promise<T> => {
      if (state.state !== StageState.OPEN) {
        return Promise.reject(new VfsErrnoError(Errno.EBADF, "TreeStage is no longer open"));
      }
      const next = state.opChain.then(fn);
      state.opChain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };
    const waitForStageDrain = (): Promise<void> => state.opChain;
    const releasePins = (): void => {
      if (state.pinsReleased) return;
      state.pinsReleased = true;
      for (const ino of state.retainedInodes) {
        state.parentDriver.releaseOpen(ino);
      }
      state.retainedInodes.length = 0;
    };
    const stagingRoot = new PublicRootedHandle(
      this.internals.ownerId,
      stagingEngine,
      innerRoot,
      stagingDriver,
      new Map(),
      "/",
      openFiles,
      {
        parentOwnerId: this.internals.ownerId,
        parentEngine: this.internals.engine,
        parentMountId: this.internals.mountId,
        parentDriver,
        stagingDriver,
        externalLinks,
        retainedInodes,
        openIterators,
        runStageOp,
      },
    );
    (state as { stagingRoot: PublicRootedHandle }).stagingRoot = stagingRoot;

    const treeStage: TreeStage = {
      get root(): RootedFilesystem {
        return state.stagingRoot;
      },
      async seal(): Promise<SealedTree> {
        if (state.state !== StageState.OPEN) {
          throw new VfsErrnoError(Errno.EINVAL, `TreeStage cannot seal in state ${state.state}`);
        }
        state.state = StageState.SEALING;
        await waitForStageDrain();
        // Close all pre-opened FDs and directory cursors, seal every staging inode, and close the staging root
        await closeTrackedIterators(state.openIterators);
        await closeTrackedOpenFiles(state.openFiles);
        state.stagingDriver.sealAllInodes();
        await state.stagingRoot.close();
        state.state = StageState.SEALED;
        const identity = `sealed-tree-${nextTreeIdentitySeq++}`;
        const sealedInternals: SealedTreeInternals = {
          ownerId: state.ownerId,
          mountId: state.mountId,
          volume: state.volume,
          parentDriver: state.parentDriver,
          identity,
          snapshot: state.stagingDriver,
          externalLinks: state.externalLinks,
          releasePins,
          inFlightPublishes: 0,
          releaseRequested: false,
          state: StageState.SEALED,
        };
        const sealed: SealedTree = {
          identity,
          async release(): Promise<void> {
            if (sealedInternals.state === StageState.RELEASED) return;
            sealedInternals.releaseRequested = true;
            if (sealedInternals.inFlightPublishes > 0) return;
            if (sealedInternals.state !== StageState.CONSUMED)
              sealedInternals.state = StageState.RELEASED;
            sealedInternals.releasePins();
          },
        };
        SEALED_TREE_REGISTRY.set(sealed, sealedInternals);
        return sealed;
      },
      async abort(): Promise<void> {
        if (state.state !== StageState.OPEN) return;
        state.state = StageState.ABORTING;
        await waitForStageDrain();
        await closeTrackedIterators(state.openIterators);
        await closeTrackedOpenFiles(state.openFiles);
        await state.stagingRoot.close();
        state.state = StageState.ABORTED;
        releasePins();
      },
    };
    TREE_STAGE_REGISTRY.set(treeStage, state);
    return treeStage;
  }

  replaceFile<D extends Durability>(
    path: BytePath,
    stage: FileStage,
    options: PublishOptions<D>,
  ): Promise<Publication<D>> {
    return this.runInStageIfActive(() => this.replaceFileSerialized(path, stage, options));
  }

  private async replaceFileSerialized<D extends Durability>(
    path: BytePath,
    stage: FileStage,
    options: PublishOptions<D>,
  ): Promise<Publication<D>> {
    assertValidOperationId(options.operation);
    assertValidEntryCondition(options);
    assertDurabilitySupported(this.internals.driver, options.durability);
    const stageState = this.assertOwnedFileStage(stage);
    if (stageState.state !== StageState.FINISHED && stageState.state !== StageState.SEALED) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        `replaceFile requires a finished or sealed FileStage (current: ${stageState.state})`,
      );
    }

    const sealedStage = stageState.state === StageState.SEALED;
    const followFinal = options.followFinalSymlink ?? false;
    let durableCommit: CommitReceipt | undefined;

    const result = await this.internals.engine.runRootedPublish(
      this.internals.inner,
      path,
      { followFinalSymlink: followFinal },
      async (ctx) => {
        if (ctx.trailingSlash) {
          throw new VfsErrnoError(Errno.EINVAL, "replaceFile target cannot have trailing slash");
        }
        // Re-check stage state INSIDE the serialized mutation lock so concurrent replaceFile/replaceContent cannot double-consume!
        if (stageState.state !== StageState.FINISHED && stageState.state !== StageState.SEALED) {
          throw new VfsErrnoError(
            Errno.EINVAL,
            `replaceFile requires a finished or sealed FileStage (current: ${stageState.state})`,
          );
        }
        const expectEntry = unwrapExpectEntry(options.ifVersion, ctx.linkChainTag);
        if (stageState.diskfsDriver && stageState.diskfsHandle) {
          const committed = await stageState.diskfsDriver.commitFileStage(
            stageState.diskfsHandle,
            ctx.parent.ino,
            ctx.leaf,
            {
              ...(options.exclusive !== undefined ? { exclusive: options.exclusive } : {}),
              ...(expectEntry !== undefined ? { expectEntry } : {}),
              ...(options.ifSize !== undefined ? { ifSize: options.ifSize } : {}),
              ...(options.ifSingleLink !== undefined ? { ifSingleLink: options.ifSingleLink } : {}),
              ...(sealedStage ? { sealed: true } : {}),
              ...(ctx.linkChainTag ? { linkChainTag: ctx.linkChainTag } : {}),
              opId: options.operation,
              durable: options.durability === "durable",
            },
          );
          stageState.state = StageState.CONSUMED;
          const version = committed.entryVersion;
          if (!committed.replayed) {
            await ctx.emitMutation(
              WatchChangeKind.CREATE,
              "file",
              committed.targetIno,
              version.file,
              committed.mutationSeq,
              ctx.parent.ino,
              ctx.leaf,
            );
            if (options.durability === "durable") durableCommit = committed.receipt;
          }
          return this.buildPublication(
            options.operation,
            options.durability,
            version,
            committed.mutationSeq,
            options.durability === "durable" ? committed.receipt : undefined,
            committed.replayed,
          );
        }
        if (!(ctx.driver instanceof TmpfsDriver)) {
          throw new VfsErrnoError(Errno.ENOTSUP, `replaceFile not supported on ${ctx.driver.kind}`);
        }
        const payload = concatChunks(stageState.chunks, stageState.totalBytes);
        const published = ctx.driver.publishStagedFile(ctx.parent.ino, ctx.leaf, payload, {
          mode: stageState.mode,
          ...(options.exclusive !== undefined ? { exclusive: options.exclusive } : {}),
          ...(expectEntry !== undefined ? { expectEntry } : {}),
          ...(options.ifSize !== undefined ? { ifSize: options.ifSize } : {}),
          ...(options.ifSingleLink !== undefined ? { ifSingleLink: options.ifSingleLink } : {}),
          ...(sealedStage ? { sealed: true } : {}),
        });
        stageState.state = StageState.CONSUMED;
        stageState.chunks.length = 0;
        const version = wrapEntryVersion(published.entryVersion, ctx.linkChainTag);
        await ctx.emitMutation(
          WatchChangeKind.CREATE,
          "file",
          published.inode.ino,
          version.file,
          published.mutationSeq,
          ctx.parent.ino,
          ctx.leaf,
        );
        return this.buildPublication(
          options.operation,
          options.durability,
          version,
          published.mutationSeq,
          undefined,
        );
      },
    );

    if (durableCommit) {
      await this.internals.engine.notifyDurableCommit(this.volume, durableCommit);
    }
    return result;
  }

  replaceContent<D extends Durability>(
    path: BytePath,
    stage: FileStage,
    options: ReplaceContentOptions<D>,
  ): Promise<Publication<D>> {
    return this.runInStageIfActive(() => this.replaceContentSerialized(path, stage, options));
  }

  private async replaceContentSerialized<D extends Durability>(
    path: BytePath,
    stage: FileStage,
    options: ReplaceContentOptions<D>,
  ): Promise<Publication<D>> {
    assertValidOperationId(options.operation);
    if ((options as { exclusive?: unknown }).exclusive !== undefined) {
      throw new VfsErrnoError(Errno.EINVAL, "replaceContent does not accept exclusive");
    }
    assertDurabilitySupported(this.internals.driver, options.durability);
    const stageState = this.assertOwnedFileStage(stage);
    if (stageState.state === StageState.SEALED) {
      throw new VfsErrnoError(Errno.EINVAL, "replaceContent rejects a sealed FileStage");
    }
    if (stageState.state !== StageState.FINISHED) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        `replaceContent requires a finished FileStage (current: ${stageState.state})`,
      );
    }

    const followFinal = options.followFinalSymlink ?? true;
    let durableCommit: CommitReceipt | undefined;

    const result = await this.internals.engine.runRootedPublish(
      this.internals.inner,
      path,
      { followFinalSymlink: followFinal, requireParentWrite: false },
      async (ctx) => {
        if (ctx.trailingSlash) {
          throw new VfsErrnoError(Errno.EINVAL, "replaceContent target cannot have trailing slash");
        }
        // Re-check stage state INSIDE the serialized mutation lock so concurrent publications cannot double-consume!
        if (stageState.state !== StageState.FINISHED) {
          throw new VfsErrnoError(
            Errno.EINVAL,
            `replaceContent requires a finished FileStage (current: ${stageState.state})`,
          );
        }
        const expectEntry = unwrapExpectEntry(options.ifVersion, ctx.linkChainTag);
        if (stageState.diskfsDriver && stageState.diskfsHandle) {
          const updated = await stageState.diskfsDriver.replaceContentFromStage(
            stageState.diskfsHandle,
            ctx.parent.ino,
            ctx.leaf,
            {
              ...(expectEntry !== undefined ? { expectEntry } : {}),
              ...(options.ifSize !== undefined ? { ifSize: options.ifSize } : {}),
              ...(options.ifSingleLink !== undefined ? { ifSingleLink: options.ifSingleLink } : {}),
              ...(ctx.linkChainTag ? { linkChainTag: ctx.linkChainTag } : {}),
              opId: options.operation,
              durable: options.durability === "durable",
            },
          );
          stageState.state = StageState.CONSUMED;
          const version = updated.entryVersion;
          if (!updated.replayed) {
            await ctx.emitMutation(
              WatchChangeKind.MODIFY,
              "file",
              updated.targetIno,
              version.file,
              updated.mutationSeq,
              ctx.parent.ino,
              ctx.leaf,
            );
          }
          if (options.durability === "durable" && updated.durableCommitted) {
            durableCommit = updated.durableWatermark ?? updated.receipt;
          }
          return this.buildPublication(
            options.operation,
            options.durability,
            version,
            updated.mutationSeq,
            options.durability === "durable" ? updated.receipt : undefined,
            updated.replayed,
          );
        }
        if (!(ctx.driver instanceof TmpfsDriver)) {
          throw new VfsErrnoError(
            Errno.ENOTSUP,
            `replaceContent not supported on ${ctx.driver.kind}`,
          );
        }
        const payload = concatChunks(stageState.chunks, stageState.totalBytes);
        const updated = ctx.driver.replaceFileContent(ctx.parent.ino, ctx.leaf, payload, {
          ...(expectEntry !== undefined ? { expectEntry } : {}),
          ...(options.ifSize !== undefined ? { ifSize: options.ifSize } : {}),
          ...(options.ifSingleLink !== undefined ? { ifSingleLink: options.ifSingleLink } : {}),
        });
        stageState.state = StageState.CONSUMED;
        stageState.chunks.length = 0;
        const version = wrapEntryVersion(updated.entryVersion, ctx.linkChainTag);
        await ctx.emitMutation(
          WatchChangeKind.MODIFY,
          "file",
          updated.inode.ino,
          version.file,
          updated.mutationSeq,
          ctx.parent.ino,
          ctx.leaf,
        );
        return this.buildPublication(
          options.operation,
          options.durability,
          version,
          updated.mutationSeq,
          undefined,
        );
      },
    );

    if (durableCommit) {
      await this.internals.engine.notifyDurableCommit(this.volume, durableCommit);
    }
    return result;
  }

  replaceSymlink<D extends Durability>(
    path: BytePath,
    target: BytePath,
    options: SymlinkPublishOptions<D>,
  ): Promise<Publication<D>> {
    return this.runInStageIfActive(() => this.replaceSymlinkSerialized(path, target, options));
  }

  private async replaceSymlinkSerialized<D extends Durability>(
    path: BytePath,
    target: BytePath,
    options: SymlinkPublishOptions<D>,
  ): Promise<Publication<D>> {
    assertValidOperationId(options.operation);
    assertValidEntryCondition(options);
    assertDurabilitySupported(this.internals.driver, options.durability);

    const targetBytes = encodeBytePath(target);
    let durableCommit: CommitReceipt | undefined;

    const result = await this.internals.engine.runRootedPublish(
      this.internals.inner,
      path,
      { followFinalSymlink: false },
      async (ctx) => {
        if (ctx.trailingSlash) {
          throw new VfsErrnoError(Errno.ENOTDIR, "Symlink destination cannot have trailing slash");
        }
        const expectEntry = unwrapExpectEntry(options.ifVersion, ctx.linkChainTag);
        if (ctx.driver instanceof DiskfsDriver) {
          const updated = await ctx.driver.replaceSymlinkWithReceipt(
            ctx.parent.ino,
            ctx.leaf,
            targetBytes,
            {
              ...(options.exclusive !== undefined ? { exclusive: options.exclusive } : {}),
              ...(expectEntry !== undefined ? { expectEntry } : {}),
              ...(ctx.linkChainTag ? { linkChainTag: ctx.linkChainTag } : {}),
              opId: options.operation,
              durable: options.durability === "durable",
            },
          );
          const version = updated.entryVersion;
          if (!updated.replayed) {
            await ctx.emitMutation(
              WatchChangeKind.CREATE,
              "symlink",
              updated.targetIno,
              version.file,
              updated.mutationSeq,
              ctx.parent.ino,
              ctx.leaf,
            );
          }
          if (options.durability === "durable" && updated.durableCommitted) {
            durableCommit = updated.durableWatermark ?? updated.receipt;
          }
          return this.buildPublication(
            options.operation,
            options.durability,
            version,
            updated.mutationSeq,
            options.durability === "durable" ? updated.receipt : undefined,
            updated.replayed,
          );
        }
        const applied = await ctx.driver.apply(ROOT_CALLER, {
          kind: MutationKind.REPLACE_SYMLINK,
          parent: ctx.parent.ino,
          name: ctx.leaf,
          target: targetBytes,
          uid: 0,
          gid: 0,
          exclusive: options.exclusive === true,
          ...(expectEntry !== undefined ? { expectEntry } : {}),
        });
        const inode = applied.inode!;
        const version = wrapEntryVersion(
          {
            file: inode.fileIdentity,
            entry: applied.entryVersion!,
            content: inode.contentVersion,
            metadata: inode.metadataVersion,
          },
          ctx.linkChainTag,
        );
        await ctx.emitMutation(
          WatchChangeKind.CREATE,
          "symlink",
          inode.ino,
          version.file,
          applied.mutationSeq,
          ctx.parent.ino,
          ctx.leaf,
        );
        return this.buildPublication(
          options.operation,
          options.durability,
          version,
          applied.mutationSeq,
          undefined,
        );
      },
    );

    if (durableCommit) {
      await this.internals.engine.notifyDurableCommit(this.volume, durableCommit);
    }
    return result;
  }

  publishTree<D extends Durability>(
    path: BytePath,
    tree: SealedTree,
    options: TreePublishOptions<D>,
  ): Promise<Publication<D>> {
    return this.runInStageIfActive(() => this.publishTreeSerialized(path, tree, options));
  }

  private async publishTreeSerialized<D extends Durability>(
    path: BytePath,
    tree: SealedTree,
    options: TreePublishOptions<D>,
  ): Promise<Publication<D>> {
    assertValidOperationId(options.operation);
    // Untyped runtime input: only the literal `true` requests an exclusive publication.
    const exclusive: unknown = options.exclusive;
    if (exclusive !== true) {
      throw new VfsErrnoError(Errno.EINVAL, "publishTree requires exclusive: true");
    }
    assertDurabilitySupported(this.internals.driver, options.durability);
    const sealed = SEALED_TREE_REGISTRY.get(tree);
    if (
      !sealed ||
      sealed.ownerId !== this.internals.ownerId ||
      sealed.mountId !== this.internals.mountId
    ) {
      throw new VfsErrnoError(Errno.EXDEV, "SealedTree does not belong to this mount");
    }
    if (sealed.state !== StageState.SEALED || sealed.releaseRequested) {
      throw new VfsErrnoError(Errno.EINVAL, `SealedTree cannot publish in state ${sealed.state}`);
    }

    sealed.inFlightPublishes++;
    let durableCommit: CommitReceipt | undefined;
    let result: Publication<D>;
    try {
      result = await this.internals.engine.runRootedPublish(
        this.internals.inner,
        path,
        { followFinalSymlink: false },
        (ctx) =>
          this.executeSealedTreePublish(ctx, sealed, options, (commit) => {
            durableCommit = commit;
          }),
      );
    } finally {
      finishSealedTreePublish(sealed);
    }

    if (durableCommit) {
      await this.internals.engine.notifyDurableCommit(this.volume, durableCommit);
    }
    return result;
  }

  private async executeSealedTreePublish<D extends Durability>(
    ctx: Parameters<Parameters<VfsEngine["runRootedPublish"]>[3]>[0],
    sealed: SealedTreeInternals,
    options: TreePublishOptions<D>,
    onDurableCommit: (commit: CommitReceipt | undefined) => void,
  ): Promise<Publication<D>> {
    if (sealed.state !== StageState.SEALED) {
      throw new VfsErrnoError(Errno.EINVAL, `SealedTree cannot publish in state ${sealed.state}`);
    }
    if (ctx.driver instanceof DiskfsDriver) {
      const pub = await ctx.driver.publishSealedTree(ctx.parent.ino, ctx.leaf, sealed.snapshot, {
        exclusive: true,
        ...(ctx.linkChainTag ? { linkChainTag: ctx.linkChainTag } : {}),
        opId: options.operation,
        durable: options.durability === "durable",
        ...(sealed.externalLinks.size > 0 ? { externalLinks: sealed.externalLinks } : {}),
      });
      sealed.state = StageState.CONSUMED;
      await ctx.emitMutation(
        WatchChangeKind.CREATE,
        "directory",
        pub.targetIno,
        pub.entryVersion.file,
        pub.mutationSeq,
        ctx.parent.ino,
        ctx.leaf,
      );
      const durableCommit = options.durability === "durable" ? pub.receipt : undefined;
      onDurableCommit(durableCommit);
      return this.buildPublication(
        options.operation,
        options.durability,
        pub.entryVersion,
        pub.mutationSeq,
        durableCommit,
      );
    }
    if (!(ctx.driver instanceof TmpfsDriver)) {
      throw new VfsErrnoError(Errno.ENOTSUP, `publishTree not supported on ${ctx.driver.kind}`);
    }
    const pub = ctx.driver.publishSealedTree(
      ctx.parent.ino,
      ctx.leaf,
      sealed.snapshot,
      true,
      sealed.externalLinks.size > 0 ? sealed.externalLinks : undefined,
    );
    sealed.state = StageState.CONSUMED;
    const version = wrapEntryVersion(pub.entryVersion, ctx.linkChainTag);
    await ctx.emitMutation(
      WatchChangeKind.CREATE,
      "directory",
      pub.inode.ino,
      version.file,
      pub.mutationSeq,
      ctx.parent.ino,
      ctx.leaf,
    );
    return this.buildPublication(
      options.operation,
      options.durability,
      version,
      pub.mutationSeq,
      undefined,
    );
  }

  unpublishTree(
    path: BytePath,
    options: {
      readonly operation: OperationId;
      readonly ifVersion: EntryVersion;
      readonly durability: "durable";
    },
  ): Promise<RetirementReceipt> {
    return this.runInStageIfActive(() => this.unpublishTreeSerialized(path, options));
  }

  private async unpublishTreeSerialized(
    path: BytePath,
    options: {
      readonly operation: OperationId;
      readonly ifVersion: EntryVersion;
      readonly durability: "durable";
    },
  ): Promise<RetirementReceipt> {
    assertValidOperationId(options.operation);
    if (options.durability !== "durable") {
      throw new VfsErrnoError(Errno.EINVAL, "unpublishTree requires durability: 'durable'");
    }
    assertDurabilitySupported(this.internals.driver, "durable");

    let durableCommit: CommitReceipt | undefined;
    const receipt = await this.internals.engine.runRootedPublish(
      this.internals.inner,
      path,
      { followFinalSymlink: false },
      async (ctx) => {
        if (!(ctx.driver instanceof DiskfsDriver)) {
          throw new VfsErrnoError(Errno.ENOTSUP, "unpublishTree requires a durable diskfs mount");
        }
        const expectEntry = unwrapExpectEntry(options.ifVersion, ctx.linkChainTag)!;
        const retired = await ctx.driver.unpublishSealedTree(ctx.parent.ino, ctx.leaf, {
          expectEntry,
          ...(ctx.linkChainTag ? { linkChainTag: ctx.linkChainTag } : {}),
          opId: options.operation,
        });
        durableCommit = retired.receipt;
        await ctx.emitMutation(
          WatchChangeKind.REMOVE,
          "directory",
          retired.targetIno,
          options.ifVersion.file,
          retired.mutationSeq,
          ctx.parent.ino,
          ctx.leaf,
        );
        const rec: RetirementReceipt = {
          kind: "durable",
          volume: retired.receipt.volume,
          commit: retired.receipt.commit,
          throughMutation: retired.receipt.throughMutation,
          effect: "detached-tree",
          operation: options.operation,
          removed: options.ifVersion,
          retirement: `retire-${retired.receipt.commit}-${options.operation}`,
        };
        this.internals.receipts.set(options.operation, rec);
        return rec;
      },
    );

    if (durableCommit) {
      await this.internals.engine.notifyDurableCommit(this.volume, durableCommit);
    }
    return receipt;
  }

  rename(
    from: BytePath,
    to: BytePath,
    options?: { readonly noReplace?: boolean; readonly exchange?: boolean },
  ): Promise<void> {
    return this.runInStageIfActive(() => this.internals.inner.rename(from, to, options));
  }

  unlink(path: BytePath, options?: UnlinkOptions): Promise<boolean> {
    return this.runInStageIfActive(() => this.internals.inner.unlink(path, options));
  }

  rmdir(path: BytePath): Promise<void> {
    return this.runInStageIfActive(() => this.internals.inner.rmdir(path));
  }

  readdir(
    path: BytePath,
    options?: { readonly pageEntries?: number },
  ): AsyncIterable<readonly DirectoryEntry[]> {
    if (!this.treeStageLinkContext) return this.internals.inner.readdir(path, options);
    const { runStageOp, openIterators } = this.treeStageLinkContext;
    return createSerializedReaddirIterable(
      runStageOp,
      openIterators,
      this.internals.inner,
      path,
      options,
    );
  }

  watch(options?: {
    readonly recursive?: boolean;
    readonly signal?: AbortSignal;
  }): AsyncIterable<WatchBatch> {
    return this.internals.inner.watch(options);
  }

  async reconcile(operation: OperationId): Promise<ReconcileResult> {
    assertValidOperationId(operation);
    const stored = this.internals.receipts.get(operation);
    if (stored) {
      return { status: "committed", receipt: stored };
    }
    return reconcileOperationOnDriver(this.volume, this.internals.driver, operation);
  }

  sync(): Promise<SyncResult> {
    return this.internals.inner.sync();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const listener of Array.from(this.closeListeners)) {
      listener();
    }
    this.closeListeners.clear();
    if (this.trackedOpenFiles) {
      await closeTrackedOpenFiles(this.trackedOpenFiles);
    }
    await this.internals.inner.close();
  }

  private assertOwnedFileStage(stage: FileStage): FileStageInternals {
    const state = FILE_STAGE_REGISTRY.get(stage);
    if (
      !state ||
      state.ownerId !== this.internals.ownerId ||
      state.mountId !== this.internals.mountId
    ) {
      throw new VfsErrnoError(Errno.EXDEV, "FileStage does not belong to this mount");
    }
    return state;
  }

  private buildPublication<D extends Durability>(
    operation: OperationId,
    durability: D,
    version: EntryVersion,
    mutationSeq: bigint,
    commitReceipt: CommitReceipt | undefined,
    replayed = false,
  ): Publication<D> {
    if (durability === "visible") {
      return {
        durability: "visible",
        version,
        mutation: mutationSeq,
      } as Publication<D>;
    }
    if (!commitReceipt || commitReceipt.kind !== "durable") {
      throw new VfsErrnoError(Errno.EIO, "Durable publication failed to earn a durable commit");
    }
    const existing = replayed ? this.internals.receipts.get(operation) : undefined;
    const receipt: DurableReceipt =
      existing && existing.effect === "published"
        ? existing
        : {
            kind: "durable",
            volume: commitReceipt.volume,
            commit: commitReceipt.commit,
            throughMutation: commitReceipt.throughMutation,
            effect: "published",
            operation,
            version,
          };
    if (!existing) {
      this.internals.receipts.set(operation, receipt);
    }
    return {
      durability: "durable",
      version: receipt.version,
      mutation: receipt.throughMutation,
      receipt,
    } as Publication<D>;
  }
}

function createSerializedReaddirIterator(
  runOp: <T>(fn: () => Promise<T>) => Promise<T>,
  openIterators: Set<AsyncIterator<readonly DirectoryEntry[]>>,
  inner: VfsRootedFilesystem,
  path: BytePath,
  options?: { readonly pageEntries?: number },
): AsyncIterator<readonly DirectoryEntry[]> {
  let innerIter: AsyncIterator<readonly DirectoryEntry[]> | undefined;
  let closed = false;
  const detachAndCloseInner = async (): Promise<void> => {
    if (!innerIter) return;
    const it = innerIter;
    innerIter = undefined;
    openIterators.delete(it);
    await it.return?.().catch(() => {});
  };
  const pullOnePage = async (): Promise<IteratorResult<readonly DirectoryEntry[]>> => {
    if (closed) return { value: undefined, done: true };
    if (!innerIter) {
      innerIter = inner.readdir(path, options)[Symbol.asyncIterator]();
      openIterators.add(innerIter);
    }
    let step: IteratorResult<readonly DirectoryEntry[]>;
    try {
      step = await innerIter.next();
    } catch (err) {
      closed = true;
      await detachAndCloseInner();
      throw err;
    }
    if (step.done || closed) {
      closed = true;
      await detachAndCloseInner();
      return { value: undefined, done: true };
    }
    return step;
  };
  const closeIter = async (): Promise<IteratorResult<readonly DirectoryEntry[]>> => {
    closed = true;
    await detachAndCloseInner();
    return { value: undefined, done: true };
  };
  return {
    next(): Promise<IteratorResult<readonly DirectoryEntry[]>> {
      if (closed) return Promise.resolve({ value: undefined, done: true });
      return runOp(pullOnePage);
    },
    return: closeIter,
    async throw(err?: unknown): Promise<IteratorResult<readonly DirectoryEntry[]>> {
      await closeIter();
      throw err;
    },
  };
}

function createSerializedReaddirIterable(
  runOp: <T>(fn: () => Promise<T>) => Promise<T>,
  openIterators: Set<AsyncIterator<readonly DirectoryEntry[]>>,
  inner: VfsRootedFilesystem,
  path: BytePath,
  options?: { readonly pageEntries?: number },
): AsyncIterable<readonly DirectoryEntry[]> {
  return {
    [Symbol.asyncIterator]: () =>
      createSerializedReaddirIterator(runOp, openIterators, inner, path, options),
  };
}

async function closeTrackedIterators(
  openIterators: Set<AsyncIterator<readonly DirectoryEntry[]>>,
): Promise<void> {
  for (const iter of Array.from(openIterators)) {
    openIterators.delete(iter);
    await iter.return?.().catch(() => {});
  }
}

function finishSealedTreePublish(sealed: SealedTreeInternals): void {
  sealed.inFlightPublishes--;
  if (sealed.inFlightPublishes > 0) return;
  if (sealed.state !== StageState.CONSUMED && !sealed.releaseRequested) return;
  if (sealed.state !== StageState.CONSUMED) sealed.state = StageState.RELEASED;
  sealed.releasePins();
}

async function closeTrackedOpenFiles(openFiles: Set<VfsOpenFile>): Promise<void> {
  for (const fd of Array.from(openFiles)) {
    openFiles.delete(fd);
    await fd.close().catch(() => {});
  }
}

/** Query durable operation receipt directly against a specific volume's driver (immune to stacked mounts). */
export async function reconcileOperationOnDriver(
  volume: VolumeId,
  driver: FilesystemDriver,
  operation: OperationId,
): Promise<ReconcileResult> {
  assertValidOperationId(operation);
  if (!(driver instanceof DiskfsDriver) || driver.isReleased) {
    return { status: "unknown", reason: "unavailable" };
  }
  const diskRec = await driver.reconcile(operation, new Uint8Array(0));
  if (!diskRec) return { status: "not-committed" };
  if (diskRec.effect === "detached-tree") {
    const retirement: RetirementReceipt = {
      kind: "durable",
      volume,
      commit: diskRec.commitSequence,
      throughMutation: diskRec.mutationSeq,
      effect: "detached-tree",
      operation,
      removed: diskRec.entryVersion,
      retirement: `retire-${diskRec.commitSequence}-${operation}`,
    };
    return { status: "committed", receipt: retirement };
  }
  const published: DurableReceipt = {
    kind: "durable",
    volume,
    commit: diskRec.commitSequence,
    throughMutation: diskRec.mutationSeq,
    effect: "published",
    operation,
    version: diskRec.entryVersion,
  };
  return { status: "committed", receipt: published };
}

function buildExternalPathStat(
  live: Awaited<ReturnType<FilesystemDriver["getattr"]>>,
  entryVersion: string,
): PathStat {
  return {
    ino: live.ino,
    dev: live.dev,
    kind: live.kind,
    mode: live.mode,
    uid: live.uid,
    gid: live.gid,
    nlink: live.nlink,
    size: live.size,
    blocks: live.blocks,
    atimeNs: live.atimeNs,
    mtimeNs: live.mtimeNs,
    ctimeNs: live.ctimeNs,
    ...(live.rdev === undefined ? {} : { rdev: live.rdev }),
    inodeSealed: live.inodeSealed,
    treeSealed: live.treeSealed,
    version: {
      file: live.fileIdentity,
      entry: entryVersion,
      content: live.contentVersion,
      metadata: live.metadataVersion,
    },
  };
}

async function openExternalRevisionReader(
  driver: FilesystemDriver,
  targetIno: InodeId,
): Promise<RevisionReader> {
  // Retain an independent open pin for this reader so TreeStage abort/release cannot reclaim targetIno early.
  driver.retainOpen(targetIno);
  let rev: Awaited<ReturnType<FilesystemDriver["captureRevision"]>>;
  let live: Awaited<ReturnType<FilesystemDriver["getattr"]>>;
  try {
    live = await driver.getattr(ROOT_CALLER, targetIno);
    rev = await driver.captureRevision(ROOT_CALLER, targetIno);
  } catch (err) {
    driver.releaseOpen(targetIno);
    throw err;
  }
  let closed = false;
  return {
    version: {
      file: live.fileIdentity,
      content: rev.contentVersion,
      metadata: rev.metadataVersion,
    },
    size: rev.size,
    async read(into: Uint8Array, offset: bigint): Promise<number> {
      if (closed) throw new VfsErrnoError(Errno.EBADF, "RevisionReader is closed");
      if (offset < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative read offset");
      if (offset >= rev.size || into.byteLength === 0) return 0;
      const rem = rev.size - offset;
      const avail = Number(rem < BigInt(into.byteLength) ? rem : BigInt(into.byteLength));
      const blockBig = BigInt(BLOCK_SIZE);
      const startPage = offset / blockBig;
      const pageOff = Number(offset % blockBig);
      const pageCount = Math.ceil((pageOff + avail) / BLOCK_SIZE);
      const pages = await driver.readPages(rev, startPage, pageCount);
      let written = 0;
      for (let i = 0; i < pages.length && written < avail; i++) {
        const page = pages[i]!;
        const sliceStart = i === 0 ? pageOff : 0;
        const take = Math.min(avail - written, page.byteLength - sliceStart);
        into.set(page.subarray(sliceStart, sliceStart + take), written);
        written += take;
      }
      return written;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      driver.releaseRevision(rev);
      driver.releaseOpen(targetIno);
    },
  };
}

async function readExternalLinkedFile(
  driver: FilesystemDriver,
  targetIno: InodeId,
  entryVersion: string,
  requestedMaxBytes?: number,
): Promise<{ readonly bytes: Uint8Array; readonly version: EntryVersion }> {
  const maxBytes = validateReadFileMaxBytes(requestedMaxBytes);
  const reader = await openExternalRevisionReader(driver, targetIno);
  try {
    const bytes = await readBoundedBytes(
      reader.size,
      maxBytes,
      (buf) => reader.read(buf, 0n),
      "Linked file exceeds maxBytes",
    );
    return {
      bytes,
      version: {
        file: reader.version.file,
        entry: entryVersion,
        content: reader.version.content,
        metadata: reader.version.metadata,
      },
    };
  } finally {
    await reader.close();
  }
}

function concatChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  const out = new Uint8Array(totalBytes);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}
