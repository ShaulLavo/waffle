import { encodeBytePath } from "../bytes.js";
import { DiskfsDriver } from "../diskfs/engine.js";
import type { FileStageHandle } from "../diskfs/stages.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { VfsEngine } from "../engine.js";
import type { VfsOpenFile, VfsRevisionReader } from "../ofd.js";
import type { VfsRootedFilesystem } from "../rooted.js";
import { TmpfsBudget, TmpfsDriver } from "../tmpfs.js";
import {
  ROOT_CALLER,
  type BytePath,
  type DirectoryCursor,
  type DirectoryEntry,
  type EntryVersion,
  type FilesystemDriver,
  type InodeId,
  type MountId,
  type OpenOptions,
  type PathStat,
  type SyncResult,
  type VolumeId,
  type WatchBatch,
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

export interface PublicRootedInternals {
  readonly ownerId: symbol;
  readonly mountId: MountId;
  readonly volume: VolumeId;
  readonly inner: VfsRootedFilesystem;
  readonly engine: VfsEngine;
  readonly driver: FilesystemDriver;
  readonly receipts: Map<OperationId, OperationReceipt>;
  readonly getRootPath: () => BytePath;
}

interface FileStageInternals {
  readonly ownerId: symbol;
  readonly mountId: MountId;
  readonly volume: VolumeId;
  readonly mode: number;
  state: "writing" | "finished" | "sealed" | "consumed" | "aborted";
  readonly diskfsHandle: FileStageHandle | undefined;
  readonly diskfsDriver: DiskfsDriver | undefined;
  readonly chunks: Uint8Array[];
  totalBytes: number;
}

interface TreeStageInternals {
  readonly ownerId: symbol;
  readonly mountId: MountId;
  readonly volume: VolumeId;
  readonly stagingDriver: TmpfsDriver;
  readonly stagingEngine: VfsEngine;
  readonly stagingRoot: PublicRootedHandle;
  state: "open" | "sealed" | "aborted";
  activeOps: number;
}

interface SealedTreeInternals {
  readonly ownerId: symbol;
  readonly mountId: MountId;
  readonly volume: VolumeId;
  readonly identity: string;
  readonly snapshot: TmpfsDriver;
  state: "sealed" | "consumed" | "released";
}

const ROOTED_REGISTRY = new WeakMap<RootedFilesystem, PublicRootedInternals>();
const FILE_STAGE_REGISTRY = new WeakMap<FileStage, FileStageInternals>();
const TREE_STAGE_REGISTRY = new WeakMap<TreeStage, TreeStageInternals>();
const SEALED_TREE_REGISTRY = new WeakMap<SealedTree, SealedTreeInternals>();

const utf8Decoder = new TextDecoder();

function decodeBytePath(bytes: Uint8Array): string {
  return utf8Decoder.decode(bytes);
}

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

export function assertValidEntryCondition(options: {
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
  if (durability === "durable" && driver.kind !== "diskfs") {
    throw new VfsErrnoError(
      Errno.ENOTSUP,
      `Durability 'durable' is not supported on ${driver.kind} mounts`,
    );
  }
}

function wrapOpenFile(file: VfsOpenFile): OpenFile {
  return {
    stat: () => file.stat(),
    read: (into, opts) => file.read(into, opts),
    write: (bytes, opts) => file.write(bytes, opts),
    seek: (offset, whence) => file.seek(offset, whence),
    truncate: (size) => file.truncate(size),
    sync: () => file.sync(),
    lock: (req) => file.lock(req),
    duplicate: async () => wrapOpenFile(await file.duplicate()),
    close: () => file.close(),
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
  private readonly sealedTreeRoots = new Set<string>();

  constructor(
    ownerId: symbol,
    engine: VfsEngine,
    inner: VfsRootedFilesystem,
    driver: FilesystemDriver,
    receipts: Map<OperationId, OperationReceipt>,
    rootPath: BytePath,
  ) {
    this.volume = inner.volume;
    this.internals = {
      ownerId,
      mountId: inner.mountId,
      volume: inner.volume,
      inner,
      engine,
      driver,
      receipts,
      getRootPath: () => rootPath,
    };
    ROOTED_REGISTRY.set(this, this.internals);
  }

  stat(path: BytePath, options?: { readonly follow?: boolean }): Promise<PathStat> {
    return this.internals.inner.stat(path, options);
  }

  async open(path: BytePath, options: OpenOptions): Promise<OpenFile> {
    return wrapOpenFile(await this.internals.inner.open(path, options));
  }

  async openRevision(path: BytePath): Promise<RevisionReader> {
    return wrapRevisionReader(await this.internals.inner.openRevision(path));
  }

  readFile(
    path: BytePath,
    options?: { readonly maxBytes?: number },
  ): Promise<{ readonly bytes: Uint8Array; readonly version: EntryVersion }> {
    return this.internals.inner.readFile(path, options);
  }

  mkdir(
    path: BytePath,
    options?: { readonly mode?: number; readonly recursive?: boolean },
  ): Promise<void> {
    return this.internals.inner.mkdir(path, options);
  }

  link(existing: BytePath, destination: BytePath): Promise<void> {
    return this.internals.inner.link(existing, destination);
  }

  async linkFrom(
    source: RootedFilesystem,
    existing: BytePath,
    destination: BytePath,
  ): Promise<void> {
    const srcInternals = getOwnedRootedInternals(source, this.internals.ownerId);
    return this.internals.inner.linkFrom(srcInternals.inner, existing, destination);
  }

  symlink(target: BytePath, destination: BytePath): Promise<void> {
    return this.internals.inner.symlink(target, destination);
  }

  readlink(path: BytePath): Promise<Uint8Array> {
    return this.internals.inner.readlink(path);
  }

  chmod(
    path: BytePath,
    mode: number,
    options?: { readonly ifVersion?: EntryVersion },
  ): Promise<EntryVersion> {
    return this.internals.inner.chmod(path, mode, options);
  }

  setTimes(
    path: BytePath,
    times: { readonly atimeNs?: bigint; readonly mtimeNs?: bigint },
    options?: { readonly follow?: boolean },
  ): Promise<void> {
    return this.internals.inner.setTimes(path, times, options);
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
      state: "writing",
      diskfsHandle,
      diskfsDriver,
      chunks: [],
      totalBytes: 0,
    };

    const stage: FileStage = {
      async write(chunk: Uint8Array): Promise<void> {
        if (state.state !== "writing") {
          throw new VfsErrnoError(
            Errno.EINVAL,
            `Cannot write to FileStage in state ${state.state}`,
          );
        }
        if (state.diskfsDriver && state.diskfsHandle) {
          await state.diskfsDriver.appendFileStage(state.diskfsHandle, chunk);
        }
        state.chunks.push(chunk.slice());
        state.totalBytes += chunk.byteLength;
      },
      async finish(): Promise<void> {
        if (state.state !== "writing") {
          throw new VfsErrnoError(Errno.EINVAL, `Cannot finish FileStage in state ${state.state}`);
        }
        state.state = "finished";
      },
      async seal(): Promise<void> {
        if (state.state !== "finished") {
          throw new VfsErrnoError(
            Errno.EINVAL,
            `FileStage.seal() requires a finished stage (current: ${state.state})`,
          );
        }
        state.state = "sealed";
      },
      async abort(): Promise<void> {
        if (state.state === "consumed" || state.state === "aborted") return;
        state.state = "aborted";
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
    // Isolated private tmpfs staging engine (stays strictly outside public watches!)
    const { VfsEngine: EngineCtor } = await import("../engine.js");
    const stagingDriver = new TmpfsDriver({
      budget: new TmpfsBudget(16 * 1024 * 1024),
      rootMode: 0o755,
    });
    const stagingEngine = new EngineCtor();
    await stagingEngine.mount({ at: "/", driver: stagingDriver });
    const innerRoot = await stagingEngine.openRoot("/");
    const stagingRoot = new PublicRootedHandle(
      this.internals.ownerId,
      stagingEngine,
      innerRoot,
      stagingDriver,
      new Map(),
      "/",
    );

    const state: TreeStageInternals = {
      ownerId: this.internals.ownerId,
      mountId: this.internals.mountId,
      volume: this.volume,
      stagingDriver,
      stagingEngine,
      stagingRoot,
      state: "open",
      activeOps: 0,
    };

    const treeStage: TreeStage = {
      get root(): RootedFilesystem {
        return state.stagingRoot;
      },
      async seal(): Promise<SealedTree> {
        if (state.state !== "open") {
          throw new VfsErrnoError(Errno.EINVAL, `TreeStage cannot seal in state ${state.state}`);
        }
        state.state = "sealed";
        await state.stagingRoot.close();
        const identity = `sealed-tree-${nextTreeIdentitySeq++}`;
        const sealedInternals: SealedTreeInternals = {
          ownerId: state.ownerId,
          mountId: state.mountId,
          volume: state.volume,
          identity,
          snapshot: state.stagingDriver,
          state: "sealed",
        };
        const sealed: SealedTree = {
          identity,
          async release(): Promise<void> {
            if (sealedInternals.state === "released") return;
            sealedInternals.state = "released";
          },
        };
        SEALED_TREE_REGISTRY.set(sealed, sealedInternals);
        return sealed;
      },
      async abort(): Promise<void> {
        if (state.state !== "open") return;
        state.state = "aborted";
        await state.stagingRoot.close();
      },
    };
    TREE_STAGE_REGISTRY.set(treeStage, state);
    return treeStage;
  }

  async replaceFile<D extends Durability>(
    path: BytePath,
    stage: FileStage,
    options: PublishOptions<D>,
  ): Promise<Publication<D>> {
    assertValidOperationId(options.operation);
    assertValidEntryCondition(options);
    assertDurabilitySupported(this.internals.driver, options.durability);
    const stageState = this.assertOwnedFileStage(stage);
    if (stageState.state !== "finished" && stageState.state !== "sealed") {
      throw new VfsErrnoError(
        Errno.EINVAL,
        `replaceFile requires a finished or sealed FileStage (current: ${stageState.state})`,
      );
    }

    const followFinal = options.followFinalSymlink ?? false;
    const existing = await this.tryStatTarget(path, followFinal);
    this.validatePreconditions(existing, options);

    const sealedStage = stageState.state === "sealed";
    let version: EntryVersion;

    if (stageState.diskfsDriver && stageState.diskfsHandle && !followFinal) {
      const { parentIno, leafBytes } = await this.resolveParentAndLeaf(path);
      const committed = await stageState.diskfsDriver.commitFileStage(
        stageState.diskfsHandle,
        parentIno,
        leafBytes,
        {
          ...(options.exclusive !== undefined ? { exclusive: options.exclusive } : {}),
          ...(options.ifVersion !== undefined ? { expectEntry: options.ifVersion } : {}),
          opId: options.operation,
        },
      );
      version = committed.entryVersion;
      stageState.state = "consumed";
      stageState.chunks.length = 0;
      if (options.durability === "durable") {
        const receipt: DurableReceipt = {
          kind: "durable",
          volume: this.volume,
          commit: committed.receipt.commit,
          throughMutation: committed.receipt.throughMutation,
          effect: "published",
          operation: options.operation,
          version,
        };
        this.internals.receipts.set(options.operation, receipt);
        return {
          durability: "durable",
          version,
          mutation: committed.receipt.throughMutation,
          receipt,
        } as Publication<D>;
      }
      return {
        durability: "visible",
        version,
        mutation: committed.receipt.throughMutation,
      } as Publication<D>;
    }

    const payload = concatChunks(stageState.chunks, stageState.totalBytes);
    version = await this.replaceEntryWithFreshInode(
      path,
      payload,
      stageState.mode,
      options.exclusive === true,
      sealedStage,
    );
    stageState.state = "consumed";
    stageState.chunks.length = 0;
    if (stageState.diskfsDriver && stageState.diskfsHandle) {
      await stageState.diskfsDriver.abortFileStage(stageState.diskfsHandle);
    }

    return this.finalizePublication(options.operation, options.durability, version);
  }

  async replaceContent<D extends Durability>(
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
    if (stageState.state === "sealed") {
      throw new VfsErrnoError(Errno.EINVAL, "replaceContent rejects a sealed FileStage");
    }
    if (stageState.state !== "finished") {
      throw new VfsErrnoError(
        Errno.EINVAL,
        `replaceContent requires a finished FileStage (current: ${stageState.state})`,
      );
    }

    const existing = await this.internals.inner.stat(path, {
      follow: options.followFinalSymlink ?? true,
    });
    if (existing.kind !== "file") {
      throw new VfsErrnoError(Errno.EISDIR, "replaceContent requires an existing regular file");
    }
    this.validatePreconditions(existing, {
      ...(options.ifVersion !== undefined ? { ifVersion: options.ifVersion } : {}),
      ...(options.ifSize !== undefined ? { ifSize: options.ifSize } : {}),
      ...(options.ifSingleLink !== undefined ? { ifSingleLink: options.ifSingleLink } : {}),
    });

    const payload = concatChunks(stageState.chunks, stageState.totalBytes);
    const fd = await this.internals.inner.open(path, {
      access: "write",
      truncate: true,
      noFollow: !(options.followFinalSymlink ?? true),
    });
    try {
      if (payload.byteLength > 0) await fd.write(payload);
    } finally {
      await fd.close();
    }
    stageState.state = "consumed";
    stageState.chunks.length = 0;
    if (stageState.diskfsDriver && stageState.diskfsHandle) {
      await stageState.diskfsDriver.abortFileStage(stageState.diskfsHandle);
    }

    const updated = await this.internals.inner.stat(path, {
      follow: options.followFinalSymlink ?? true,
    });
    return this.finalizePublication(options.operation, options.durability, updated.version);
  }

  async replaceSymlink<D extends Durability>(
    path: BytePath,
    target: BytePath,
    options: SymlinkPublishOptions<D>,
  ): Promise<Publication<D>> {
    assertValidOperationId(options.operation);
    assertValidEntryCondition(options);
    assertDurabilitySupported(this.internals.driver, options.durability);
    const version = await this.internals.inner.replaceSymlink(path, target, {
      ...(options.ifVersion !== undefined ? { ifVersion: options.ifVersion } : {}),
      ...(options.exclusive !== undefined ? { exclusive: options.exclusive } : {}),
    });
    return this.finalizePublication(options.operation, options.durability, version);
  }

  async publishTree<D extends Durability>(
    path: BytePath,
    tree: SealedTree,
    options: TreePublishOptions<D>,
  ): Promise<Publication<D>> {
    assertValidOperationId(options.operation);
    if (options.exclusive !== true) {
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
    if (sealed.state !== "sealed") {
      throw new VfsErrnoError(Errno.EINVAL, `SealedTree cannot publish in state ${sealed.state}`);
    }

    const existing = await this.tryStatTarget(path, false);
    if (existing) {
      throw new VfsErrnoError(Errno.EEXIST, "publishTree destination already exists");
    }

    await this.internals.inner.mkdir(path, { mode: 0o755 });
    await copyTmpfsSubtreeIntoRooted(
      sealed.snapshot,
      sealed.snapshot.rootInode,
      this.internals.inner,
      path,
    );
    sealed.state = "consumed";

    const published = await this.internals.inner.stat(path, { follow: false });
    this.sealedTreeRoots.add(published.version.file);
    return this.finalizePublication(options.operation, options.durability, published.version);
  }

  async unpublishTree(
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
    const target = await this.internals.inner.stat(path, { follow: false });
    if (target.kind !== "directory") {
      throw new VfsErrnoError(Errno.ENOTDIR, "unpublishTree target must be a directory");
    }
    if (!entryVersionEquals(target.version, options.ifVersion)) {
      throw new VfsErrnoError(Errno.EAGAIN, "unpublishTree ifVersion mismatch");
    }
    if (!this.sealedTreeRoots.has(target.version.file)) {
      throw new VfsErrnoError(Errno.EPERM, "unpublishTree target is not a published sealed tree");
    }

    await removeSubtreeRecursive(this.internals.inner, path);
    this.sealedTreeRoots.delete(target.version.file);
    const syncRes = await this.internals.inner.sync();
    if (syncRes.kind !== "durable") {
      throw new VfsErrnoError(Errno.EIO, "unpublishTree failed to earn a durable commit");
    }
    const receipt: RetirementReceipt = {
      kind: "durable",
      volume: syncRes.volume,
      commit: syncRes.commit,
      throughMutation: syncRes.throughMutation,
      effect: "detached-tree",
      operation: options.operation,
      removed: target.version,
      retirement: `retire-${syncRes.commit}-${options.operation}`,
    };
    this.internals.receipts.set(options.operation, receipt);
    return receipt;
  }

  rename(
    from: BytePath,
    to: BytePath,
    options?: { readonly noReplace?: boolean; readonly exchange?: boolean },
  ): Promise<void> {
    return this.internals.inner.rename(from, to, options);
  }

  unlink(path: BytePath, options?: { readonly ifVersion?: EntryVersion }): Promise<boolean> {
    return this.internals.inner.unlink(path, options);
  }

  rmdir(path: BytePath): Promise<void> {
    return this.internals.inner.rmdir(path);
  }

  readdir(
    path: BytePath,
    options?: { readonly pageEntries?: number },
  ): AsyncIterable<readonly DirectoryEntry[]> {
    return this.internals.inner.readdir(path, options);
  }

  watch(options?: {
    readonly recursive?: boolean;
    readonly signal?: AbortSignal;
  }): AsyncIterable<WatchBatch> {
    return this.internals.inner.watch(options);
  }

  async reconcile(operation: OperationId): Promise<ReconcileResult> {
    assertValidOperationId(operation);
    // Remains volume-bound even if entry binding became stale!
    const stored = this.internals.receipts.get(operation);
    if (stored) {
      return { status: "committed", receipt: stored };
    }
    if (this.internals.driver instanceof DiskfsDriver) {
      const diskRec = await this.internals.driver.reconcile(operation, new Uint8Array(0));
      if (!diskRec) return { status: "not-committed" };
      return {
        status: "committed",
        receipt: {
          kind: "durable",
          volume: this.volume,
          commit: diskRec.commitSequence,
          throughMutation: diskRec.mutationSeq,
          effect: "published",
          operation,
          version: diskRec.entryVersion,
        },
      };
    }
    return { status: "not-committed" };
  }

  sync(): Promise<SyncResult> {
    return this.internals.inner.sync();
  }

  close(): Promise<void> {
    return this.internals.inner.close();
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

  private async tryStatTarget(path: BytePath, follow: boolean): Promise<PathStat | undefined> {
    try {
      return await this.internals.inner.stat(path, { follow });
    } catch (err) {
      if (err instanceof VfsErrnoError && err.errno === Errno.ENOENT) return undefined;
      throw err;
    }
  }

  private validatePreconditions(
    existing: PathStat | undefined,
    options: {
      readonly ifVersion?: EntryVersion;
      readonly exclusive?: boolean;
      readonly ifSize?: bigint;
      readonly ifSingleLink?: boolean;
    },
  ): void {
    if (options.exclusive === true && existing !== undefined) {
      throw new VfsErrnoError(Errno.EEXIST, "Target already exists (exclusive: true)");
    }
    if (options.ifVersion !== undefined) {
      if (!existing || !entryVersionEquals(existing.version, options.ifVersion)) {
        throw new VfsErrnoError(Errno.EAGAIN, "Target entry version mismatch (ifVersion)");
      }
    }
    if (options.ifSize !== undefined) {
      if (!existing || existing.size !== options.ifSize) {
        throw new VfsErrnoError(Errno.EAGAIN, "Target file size mismatch (ifSize)");
      }
    }
    if (options.ifSingleLink === true && existing !== undefined && existing.nlink > 1n) {
      throw new VfsErrnoError(Errno.EAGAIN, "Target has multiple hardlinks (ifSingleLink)");
    }
  }

  private async resolveParentAndLeaf(path: BytePath): Promise<{
    readonly parentPath: string;
    readonly parentIno: InodeId;
    readonly leafBytes: Uint8Array;
  }> {
    const raw = decodeBytePath(encodeBytePath(path));
    const trimmed = raw.replace(/\/+$/, "");
    const slash = trimmed.lastIndexOf("/");
    let parentPath = ".";
    if (slash === 0) parentPath = "/";
    else if (slash > 0) parentPath = trimmed.slice(0, slash);
    const leafName = slash < 0 ? trimmed : trimmed.slice(slash + 1);
    if (leafName.length === 0 || leafName === "." || leafName === "..") {
      throw new VfsErrnoError(Errno.EINVAL, "Target path must name a file entry");
    }
    const parentStat = await this.internals.inner.stat(parentPath, { follow: true });
    if (parentStat.kind !== "directory") {
      throw new VfsErrnoError(Errno.ENOTDIR, "Target parent is not a directory");
    }
    return { parentPath, parentIno: parentStat.ino, leafBytes: encodeBytePath(leafName) };
  }

  private async replaceEntryWithFreshInode(
    path: BytePath,
    payload: Uint8Array,
    mode: number,
    exclusive: boolean,
    sealed: boolean,
  ): Promise<EntryVersion> {
    const { parentPath } = await this.resolveParentAndLeaf(path);
    const tmpName = `.waffle-stage-${nextTreeIdentitySeq++}-${Date.now()}`;
    const tmpPath = parentPath === "." ? tmpName : `${parentPath.replace(/\/+$/, "")}/${tmpName}`;
    const fd = await this.internals.inner.open(tmpPath, {
      access: "write",
      create: true,
      exclusive: true,
      mode,
    });
    try {
      if (payload.byteLength > 0) await fd.write(payload);
    } finally {
      await fd.close();
    }
    try {
      if (sealed && this.internals.driver instanceof TmpfsDriver) {
        const tmpStat = await this.internals.inner.stat(tmpPath, { follow: false });
        this.internals.driver.restoreArchiveMetadata(tmpStat.ino, {
          mode: tmpStat.mode,
          uid: tmpStat.uid,
          gid: tmpStat.gid,
          atimeNs: tmpStat.atimeNs,
          mtimeNs: tmpStat.mtimeNs,
          ctimeNs: tmpStat.ctimeNs,
          inodeSeal: true,
          treeSeal: false,
        });
      }
      await this.internals.inner.rename(tmpPath, path, { noReplace: exclusive });
    } catch (err) {
      try {
        await this.internals.inner.unlink(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }
    const after = await this.internals.inner.stat(path, { follow: false });
    return after.version;
  }

  private async finalizePublication<D extends Durability>(
    operation: OperationId,
    durability: D,
    version: EntryVersion,
  ): Promise<Publication<D>> {
    if (durability === "visible") {
      const mutation =
        this.internals.driver instanceof TmpfsDriver
          ? (await this.internals.inner.sync()).throughMutation
          : BigInt(Date.now());
      return {
        durability: "visible",
        version,
        mutation,
      } as Publication<D>;
    }
    const syncRes = await this.internals.inner.sync();
    if (syncRes.kind !== "durable") {
      throw new VfsErrnoError(Errno.ENOTSUP, "Mount cannot provide a durable commit receipt");
    }
    const receipt: DurableReceipt = {
      kind: "durable",
      volume: syncRes.volume,
      commit: syncRes.commit,
      throughMutation: syncRes.throughMutation,
      effect: "published",
      operation,
      version,
    };
    this.internals.receipts.set(operation, receipt);
    return {
      durability: "durable",
      version,
      mutation: syncRes.throughMutation,
      receipt,
    } as Publication<D>;
  }
}

function entryVersionEquals(a: EntryVersion, b: EntryVersion): boolean {
  return (
    a.file === b.file && a.content === b.content && a.metadata === b.metadata && a.entry === b.entry
  );
}

function concatChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalBytes);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

async function copyTmpfsFileIntoRooted(
  source: TmpfsDriver,
  ino: InodeId,
  size: bigint,
  mode: number,
  target: VfsRootedFilesystem,
  childPath: string,
): Promise<void> {
  const data = new Uint8Array(Number(size));
  if (data.byteLength > 0) await source.readRange(ROOT_CALLER, ino, 0n, data);
  const fd = await target.open(childPath, {
    access: "write",
    create: true,
    exclusive: true,
    mode: mode & 0o7777,
  });
  try {
    if (data.byteLength > 0) await fd.write(data);
  } finally {
    await fd.close();
  }
}

async function copyTmpfsSubtreeIntoRooted(
  source: TmpfsDriver,
  sourceDirIno: InodeId,
  target: VfsRootedFilesystem,
  destPath: BytePath,
): Promise<void> {
  const destStr = decodeBytePath(encodeBytePath(destPath)).replace(/\/+$/, "");
  let cursor: DirectoryCursor = {};
  while (true) {
    const page = await source.readDirectory(ROOT_CALLER, sourceDirIno, cursor, 128);
    for (const entry of page.entries) {
      const childPath = `${destStr}/${decodeBytePath(entry.name)}`;
      const rec = await source.getattr(ROOT_CALLER, entry.ino);
      if (rec.kind === "directory") {
        await target.mkdir(childPath, { mode: rec.mode & 0o7777 });
        await copyTmpfsSubtreeIntoRooted(source, rec.ino, target, childPath);
      } else if (rec.kind === "symlink") {
        const link = await source.readlink(ROOT_CALLER, rec.ino);
        await target.symlink(link.target, childPath);
      } else if (rec.kind === "file") {
        await copyTmpfsFileIntoRooted(source, rec.ino, rec.size, rec.mode, target, childPath);
      }
    }
    if (page.done || !page.nextCursor) break;
    cursor = page.nextCursor;
  }
}

async function removeSubtreeRecursive(root: VfsRootedFilesystem, path: BytePath): Promise<void> {
  const base = decodeBytePath(encodeBytePath(path)).replace(/\/+$/, "");
  const children: DirectoryEntry[] = [];
  for await (const page of root.readdir(base)) {
    children.push(...page);
  }
  for (const child of children) {
    const childPath = `${base}/${decodeBytePath(child.name)}`;
    if (child.kind === "directory") {
      await removeSubtreeRecursive(root, childPath);
    } else {
      await root.unlink(childPath);
    }
  }
  await root.rmdir(base);
}
