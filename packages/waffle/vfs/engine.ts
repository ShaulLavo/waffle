import {
  encodeBytePath,
  isDot,
  isDotDot,
  joinPathComponents,
  parseBytePath,
  validateEntryName,
} from "./bytes.js";
import { DevfsDriver, type DevfsPtyHandle } from "./devfs.js";
import {
  captureMountAncestorAnchors,
  createSocketInodeInParent,
  reconstructCanonicalDirPath,
  stepMountDotDot,
} from "./engine-helpers.js";
import { Errno, VfsErrnoError, isVfsErrnoError } from "./errno.js";
import { VfsLockManager } from "./locks.js";
import {
  InodeWriteSerializer,
  createOpenFileHandle,
  toPathStat,
  type OfdHost,
  type SharedOfdState,
  type VfsOpenFile,
} from "./ofd.js";
import {
  ACCESS_EXEC,
  ACCESS_READ,
  ACCESS_WRITE,
  checkInodeAccess,
  computeCreationAttributes,
} from "./permissions.js";
import { ProcfsDriver } from "./procfs.js";
import {
  compactLinkChainTag,
  createRootedHandle,
  followPublishFinalSymlinks,
  openFusedRevisionStream,
  verifyAnchorChain,
  type FusedReadStream,
  type RootedHost,
  type RootedPublishContext,
  type RootedRegistration,
  type VfsRootedFilesystem,
} from "./rooted.js";
import { TmpfsBudget, TmpfsDriver } from "./tmpfs.js";
import {
  ROOT_CALLER,
  SYMLOOP_MAX,
  type BytePath,
  type CallerContext,
  type CapturedImageLease,
  type CommitReceipt,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type MountFlags,
  type MountId,
  type MountInfo,
  type MountType,
  type OpenOptions,
  type PathStat,
  type RootOptions,
  type SyncResult,
  type VolumeId,
} from "./types.js";
import { VfsWatchManager } from "./watch.js";

interface DriverAttachment {
  readonly fsId: string;
  readonly driver: FilesystemDriver;
  readonly coveredInodes: Map<InodeId, number>;
  refCount: number;
  released: boolean;
}

interface MountNode {
  readonly id: MountId;
  readonly type: MountType;
  readonly driverRef: DriverAttachment;
  readonly driver: FilesystemDriver;
  readonly rootInode: InodeId;
  readonly retainsRootInode: boolean;
  readonly flags: MountFlags;
  readonly mountPath: Uint8Array;
  readonly parentMount: MountNode | undefined;
  readonly coveredInode: InodeId | undefined;
  readonly children: Map<InodeId, MountNode>;
  detached: boolean;
  unmounting: boolean;
  refCount: number;
}

type UnifiedResolveResult =
  | {
      readonly kind: "existing";
      readonly mount: MountNode;
      readonly inode: InodeRecord;
      readonly entryVersion: string;
      readonly linkChainTag: string;
      readonly trailingSlash: boolean;
      readonly imageLease?: CapturedImageLease;
    }
  | {
      readonly kind: "missing";
      readonly mount: MountNode;
      readonly parent: InodeRecord;
      readonly leaf: Uint8Array;
      readonly linkChainTag: string;
      readonly trailingSlash: boolean;
    };

type ExistingTarget = Extract<UnifiedResolveResult, { readonly kind: "existing" }>;

interface ResolvePolicy {
  readonly caller: CallerContext;
  readonly startMount: MountNode;
  readonly startDir: InodeId;
  readonly rootMount: MountNode;
  readonly rootDir: InodeId;
  readonly followFinal: boolean;
  readonly allowMissingLeaf: boolean;
  readonly createMissingDirsMode?: number;
  readonly confineToMount: boolean;
  readonly allowMagicLinks: boolean;
  readonly absoluteSymlinks: "in-root" | "reject";
  readonly onMountVisit?: (driverKind: FilesystemDriver["kind"]) => void;
}

function accessMaskFor(access: OpenOptions["access"]): number {
  if (access === "read") return ACCESS_READ;
  if (access === "write") return ACCESS_WRITE;
  return ACCESS_READ | ACCESS_WRITE;
}

export interface MountDriverOptions {
  readonly at: BytePath;
  readonly driver: FilesystemDriver;
  readonly type?: MountType;
  readonly readOnly?: boolean;
  readonly noexec?: boolean;
  readonly nodev?: boolean;
  readonly createMountPoint?: boolean;
}

export interface VfsEngineOptions {
  readonly tmpfsBudget?: TmpfsBudget;
  readonly locks?: VfsLockManager;
  readonly watches?: VfsWatchManager;
}

/** Retained mount + directory inode handle backing process `cwd` across renames and unlinks. */
export interface RetainedDirRef {
  readonly mountId: MountId;
  readonly dirIno: InodeId;
}

/**
 * Authoritative single-owner VFS engine (Spec Sections 3, 4, 12).
 * Owns the mount tree, covered-dentry traversal, serialized namespace commits,
 * permission checks, OFDs, three-class advisory locks, rooted capabilities, and watches.
 */
export class VfsEngine {
  readonly tmpfsBudget: TmpfsBudget;
  readonly locks: VfsLockManager;
  readonly watches: VfsWatchManager;

  private readonly mounts = new Map<MountId, MountNode>();
  private readonly detachedMounts = new Map<MountId, MountNode>();
  private readonly driverAttachments = new Map<FilesystemDriver, DriverAttachment>();
  private readonly registeredRoots = new WeakMap<VfsRootedFilesystem, RootedRegistration>();
  private readonly entryBoundRoots = new Set<RootedRegistration>();
  private readonly namespaceListeners = new Set<() => void>();
  private readonly leaseRefs = new WeakMap<CapturedImageLease, number>();
  private readonly inodeWrites = new InodeWriteSerializer();
  private rootMount: MountNode | undefined;
  private nextMountSeq = 1;
  private nextFsSeq = 1;
  private nextOfdId = 1n;
  private mutationChain: Promise<void> = Promise.resolve();

  constructor(options: VfsEngineOptions = {}) {
    this.tmpfsBudget = options.tmpfsBudget ?? new TmpfsBudget();
    this.locks = options.locks ?? new VfsLockManager();
    this.watches = options.watches ?? new VfsWatchManager();
  }

  /** Subscribe to every namespace, mount, or file/metadata change for transport cache invalidation. */
  onNamespaceChange(listener: () => void): () => void {
    this.namespaceListeners.add(listener);
    return () => {
      this.namespaceListeners.delete(listener);
    };
  }

  private notifyNamespaceChange(): void {
    for (const listener of this.namespaceListeners) {
      listener();
    }
  }

  private async emitMutationAndInvalidate(
    event: Parameters<VfsWatchManager["emitMutation"]>[0],
  ): Promise<void> {
    this.notifyNamespaceChange();
    await this.watches.emitMutation(event);
  }

  /** Serialize every namespace/metadata mutation and watch watermark publication. */
  private runSerializedMutation<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.mutationChain.then(fn, fn);
    this.mutationChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** Mount a filesystem driver at `at` (root `/` must be mounted first). */
  async mount(
    options: MountDriverOptions,
    caller: CallerContext = ROOT_CALLER,
  ): Promise<MountInfo> {
    return this.runSerializedMutation(async () => {
      const rawPath = encodeBytePath(options.at);
      const parsed = parseBytePath(rawPath);
      if (!parsed.absolute) throw new VfsErrnoError(Errno.EINVAL, "Mount path must be absolute");
      const flags: MountFlags = {
        readOnly: Boolean(options.readOnly || options.driver.readOnlyDriver),
        noexec: Boolean(options.noexec),
        nodev: Boolean(options.nodev),
      };
      const mountType = options.type ?? options.driver.kind;
      if (parsed.components.length === 0) return this.mountRoot(options.driver, mountType, flags);
      const root = this.requireRootMount();
      const target = await this.resolveExisting(rawPath, {
        ...this.unconfinedPolicy(root, caller, true),
        ...(options.createMountPoint ? { createMissingDirsMode: 0o755 } : {}),
      });
      if (target.inode.kind !== "directory") {
        throw new VfsErrnoError(Errno.ENOTDIR, "Mount point must be a directory");
      }
      if (target.mount.children.has(target.inode.ino)) {
        throw new VfsErrnoError(Errno.EBUSY, "Directory already has a child mount");
      }
      return this.attachChildMount(
        target.mount,
        target.inode.ino,
        this.retainDriverAttachment(options.driver),
        options.driver.rootInode,
        false,
        mountType,
        flags,
        joinPathComponents(parsed.components, true),
      );
    });
  }

  /** Create a bind mount referencing an owner-issued directory capability (Spec Section 3.1). */
  async bindMount(
    source: VfsRootedFilesystem,
    at: BytePath,
    options: { readonly readOnly: boolean; readonly createMountPoint?: boolean },
    caller: CallerContext = ROOT_CALLER,
  ): Promise<MountInfo> {
    return this.runSerializedMutation(async () => {
      const reg = this.resolveRegisteredRoot(source);
      await reg.assertLive();
      const sourceMount = this.requireActiveMount(reg.mountId);
      const rawPath = encodeBytePath(at);
      const parsed = parseBytePath(rawPath);
      if (!parsed.absolute || parsed.components.length === 0) {
        throw new VfsErrnoError(Errno.EINVAL, "Bind mount target must be a non-root absolute path");
      }
      const root = this.requireRootMount();
      const target = await this.resolveExisting(rawPath, {
        ...this.unconfinedPolicy(root, caller, true),
        ...(options.createMountPoint ? { createMissingDirsMode: 0o755 } : {}),
      });
      if (target.inode.kind !== "directory") {
        throw new VfsErrnoError(Errno.ENOTDIR, "Bind mount target must be a directory");
      }
      if (target.mount.children.has(target.inode.ino)) {
        throw new VfsErrnoError(Errno.EBUSY, "Target directory already has a mount");
      }
      const flags: MountFlags = {
        readOnly: sourceMount.flags.readOnly || options.readOnly,
        noexec: sourceMount.flags.noexec,
        nodev: sourceMount.flags.nodev,
      };
      const driverRef = this.retainDriverAttachment(sourceMount.driver);
      sourceMount.driver.retainOpen(reg.rootInode);
      return this.attachChildMount(
        target.mount,
        target.inode.ino,
        driverRef,
        reg.rootInode,
        true,
        "bind",
        flags,
        joinPathComponents(parsed.components, true),
      );
    });
  }

  /** Unmount by mount ID. Rejects with EBUSY while referenced unless `detach: true`. */
  async unmount(
    id: MountId,
    options?: { readonly detach?: boolean; readonly beforeDriverRelease?: () => Promise<void> },
  ): Promise<void> {
    return this.runSerializedMutation(async () => {
      const node = this.mounts.get(id);
      if (!node) throw new VfsErrnoError(Errno.ENOENT, "Unknown mount id");
      if (node.children.size > 0) {
        throw new VfsErrnoError(Errno.EBUSY, "Mount has active child mounts");
      }
      if (node.refCount > 0 && !options?.detach) {
        throw new VfsErrnoError(Errno.EBUSY, "Mount is busy (active open files or capabilities)");
      }
      // Fence new references BEFORE awaiting flush so ordinary opens cannot pin the mount mid-flush;
      // if flush fails, reopen admission leaving the mount intact for retries!
      node.unmounting = true;
      if (node.refCount === 0 && options?.beforeDriverRelease) {
        try {
          await options.beforeDriverRelease();
        } catch (err) {
          node.unmounting = false;
          throw err;
        }
      }
      if (node.refCount > 0 && !options?.detach) {
        node.unmounting = false;
        throw new VfsErrnoError(Errno.EBUSY, "Mount became busy during unmount");
      }
      node.detached = true;
      if (node.parentMount && node.coveredInode !== undefined) {
        node.parentMount.children.delete(node.coveredInode);
        node.parentMount.refCount = Math.max(0, node.parentMount.refCount - 1);
        decrementCoveredCount(node.parentMount.driverRef.coveredInodes, node.coveredInode);
      }
      if (this.rootMount === node) this.rootMount = undefined;
      this.mounts.delete(id);
      this.notifyNamespaceChange();
      this.detachedMounts.set(id, node);
      this.watches.invalidateMount(id, "reopened");
      if (node.refCount > 0) return;
      this.detachedMounts.delete(id);
      await this.finalizeDetachedMount(node);
    });
  }

  listMounts(): readonly MountInfo[] {
    return Array.from(this.mounts.values(), (node) => this.toMountInfo(node));
  }

  /** Internal lookup of the backing driver for an active mount ID. */
  getDriverForMount(id: MountId): FilesystemDriver | undefined {
    return this.mounts.get(id)?.driver;
  }

  /** Boot standard ephemeral layout with reverse-order unwind on failure. */
  async mountDefaultEphemeral(options?: {
    readonly procfs?: ProcfsDriver;
    readonly devfs?: DevfsDriver;
  }): Promise<void> {
    const plan: MountDriverOptions[] = [
      { at: "/", driver: new TmpfsDriver({ budget: this.tmpfsBudget, rootMode: 0o755 }) },
      {
        at: "/tmp",
        driver: new TmpfsDriver({ budget: this.tmpfsBudget, rootMode: 0o1777 }),
        createMountPoint: true,
      },
      {
        at: "/run",
        driver: new TmpfsDriver({ budget: this.tmpfsBudget, rootMode: 0o755 }),
        createMountPoint: true,
      },
    ];
    if (options?.procfs) plan.push({ at: "/proc", driver: options.procfs, createMountPoint: true });
    if (options?.devfs) plan.push({ at: "/dev", driver: options.devfs, createMountPoint: true });
    const installed: MountId[] = [];
    try {
      for (const spec of plan) installed.push((await this.mount(spec)).id);
    } catch (err) {
      for (let i = installed.length - 1; i >= 0; i--) {
        await this.unmount(installed[i]!, { detach: true }).catch(() => {});
      }
      throw err;
    }
  }

  /** Capture a retained executable image lease for /proc/<pid>/exe (survives rename/unlink). */
  async captureImageLease(
    path: BytePath,
    caller: CallerContext = ROOT_CALLER,
  ): Promise<CapturedImageLease> {
    const root = this.requireRootMount();
    const target = await this.resolveExisting(
      encodeBytePath(path),
      this.unconfinedPolicy(root, caller, true),
    );
    if (target.inode.kind !== "file") throw new VfsErrnoError(Errno.EACCES, "Not a regular file");
    checkInodeAccess(caller, target.inode, ACCESS_EXEC, target.mount.flags);
    this.retainMountRef(target.mount.id);
    target.mount.driver.retainOpen(target.inode.ino);
    try {
      const revision = await target.mount.driver.captureRevision(caller, target.inode.ino);
      const lease: CapturedImageLease = {
        mountId: target.mount.id,
        driver: target.mount.driver,
        record: target.inode,
        revision,
        retainedInode: target.inode.ino,
      };
      this.leaseRefs.set(lease, 1);
      return lease;
    } catch (err) {
      target.mount.driver.releaseOpen(target.inode.ino);
      await this.releaseMountRef(target.mount.id);
      throw err;
    }
  }

  /** Release a previously captured executable image lease. */
  async releaseImageLease(lease: CapturedImageLease): Promise<void> {
    const refs = this.leaseRefs.get(lease) ?? 1;
    if (refs > 1) {
      this.leaseRefs.set(lease, refs - 1);
      return;
    }
    this.leaseRefs.delete(lease);
    lease.driver.releaseRevision(lease.revision);
    lease.driver.releaseOpen(lease.retainedInode);
    await this.releaseMountRef(lease.mountId);
  }

  /** Retain an additional reference to a live executable image lease (e.g. fork / /proc/pid/exe). */
  retainImageLease(lease: CapturedImageLease): void {
    const refs = this.leaseRefs.get(lease);
    if (refs === undefined || refs <= 0) {
      throw new VfsErrnoError(Errno.ENOENT, "Executable image lease is no longer active");
    }
    this.leaseRefs.set(lease, refs + 1);
  }

  /** Obtain a mount-confined RootedFilesystem capability (Spec Sections 4.1, 12). */
  async openRoot(
    path: BytePath,
    options: RootOptions = {},
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
  ): Promise<VfsRootedFilesystem> {
    const root = this.requireRootMount();
    const resolved = await this.resolveExisting(encodeBytePath(path), {
      ...this.unconfinedPolicy(root, caller, true, cwd),
      allowMagicLinks: false,
      absoluteSymlinks: options.absoluteSymlinks ?? "in-root",
    });
    if (resolved.inode.kind !== "directory") {
      throw new VfsErrnoError(Errno.ENOTDIR, "Root capability requires a directory");
    }
    const binding = options.binding ?? "entry";
    const anchors =
      binding === "entry"
        ? await captureMountAncestorAnchors(resolved.mount, resolved.inode.ino, caller)
        : undefined;
    this.retainMountRef(resolved.mount.id);
    resolved.mount.driver.retainOpen(resolved.inode.ino);
    const ownerToken = Symbol("vfs-root");
    const { handle, registration } = createRootedHandle(
      this.rootedHost(),
      this.toRootedMountView(resolved.mount),
      resolved.inode.ino,
      anchors,
      options.absoluteSymlinks ?? "in-root",
      caller,
      ownerToken,
    );
    this.registeredRoots.set(handle, registration);
    if (anchors) this.entryBoundRoots.add(registration);
    return handle;
  }

  /** Resolve and stat across mounts (ordinary guest VFS traversal, crosses mounts). */
  async statPath(
    path: BytePath,
    options: { readonly follow?: boolean; readonly caller?: CallerContext } = {},
  ): Promise<PathStat> {
    const root = this.requireRootMount();
    const caller = options.caller ?? ROOT_CALLER;
    const target = await this.resolveExisting(
      encodeBytePath(path),
      this.unconfinedPolicy(root, caller, options.follow ?? true),
    );
    return toPathStat(target.inode, target.entryVersion);
  }

  /** Resolve and stat across mounts while reporting whether all visited mounts are cacheable. */
  async statPathWithCacheability(
    path: BytePath,
    options: {
      readonly follow?: boolean;
      readonly caller?: CallerContext;
      readonly cwd?: RetainedDirRef;
    } = {},
  ): Promise<
    | { readonly kind: "stat"; readonly stat: PathStat; readonly cacheable: boolean }
    | { readonly kind: "enoent"; readonly cacheable: boolean }
  > {
    const root = this.requireRootMount();
    const caller = options.caller ?? ROOT_CALLER;
    let cacheable = true;
    const onMountVisit = (kind: FilesystemDriver["kind"]): void => {
      if (kind !== "tmpfs" && kind !== "diskfs") cacheable = false;
    };
    try {
      const target = await this.resolveExisting(encodeBytePath(path), {
        ...this.unconfinedPolicy(root, caller, options.follow ?? true, options.cwd),
        onMountVisit,
      });
      return { kind: "stat", stat: toPathStat(target.inode, target.entryVersion), cacheable };
    } catch (err) {
      if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) {
        return { kind: "enoent", cacheable };
      }
      throw err;
    }
  }

  /** Open a single-revision stream for fused readFile without whole-file owner buffers (§10.2). */
  async openFusedReadStream(
    path: BytePath,
    maxBytes: number,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
  ): Promise<FusedReadStream> {
    const root = this.requireRootMount();
    const target = await this.resolveExisting(
      encodeBytePath(path),
      this.unconfinedPolicy(root, caller, true, cwd),
    );
    this.retainMountRef(target.mount.id);
    return openFusedRevisionStream(
      this.toRootedMountView(target.mount),
      target,
      maxBytes,
      caller,
      () => this.releaseMountRef(target.mount.id),
    );
  }

  /** Read symlink target across mounts (ordinary guest VFS traversal). */
  async readlinkPath(
    path: BytePath,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
  ): Promise<Uint8Array> {
    const root = this.requireRootMount();
    const target = await this.resolveExisting(
      encodeBytePath(path),
      this.unconfinedPolicy(root, caller, false, cwd),
    );
    return (await target.mount.driver.readlink(caller, target.inode.ino)).target;
  }

  /** Resolve a pathname's parent directory across mounts and return a temporary rooted handle on it. */
  async openParentRootForPath(
    path: BytePath,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
  ): Promise<{
    readonly mountId: MountId;
    readonly parentRoot: VfsRootedFilesystem;
    readonly leaf: Uint8Array;
    readonly trailingSlash: boolean;
  }> {
    const root = this.requireRootMount();
    const res = await this.resolveParentAndLeaf(
      encodeBytePath(path),
      this.unconfinedPolicy(root, caller, false, cwd),
    );
    this.retainMountRef(res.mount.id);
    res.mount.driver.retainOpen(res.parent.ino);
    const ownerToken = Symbol("vfs-parent-root");
    const { handle, registration } = createRootedHandle(
      this.rootedHost(),
      this.toRootedMountView(res.mount),
      res.parent.ino,
      undefined,
      "in-root",
      caller,
      ownerToken,
    );
    this.registeredRoots.set(handle, registration);
    return {
      mountId: res.mount.id,
      parentRoot: handle,
      leaf: res.leaf,
      trailingSlash: res.trailingSlash,
    };
  }

  /** Open a file across mounts (ordinary guest VFS traversal, crosses mounts). */
  async openPath(
    path: BytePath,
    options: OpenOptions,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
  ): Promise<VfsOpenFile> {
    const root = this.requireRootMount();
    return this.openUnderPolicy(
      encodeBytePath(path),
      options,
      this.unconfinedPolicy(root, caller, !options.noFollow, cwd),
    );
  }

  /** Execute check on a pathname (enforces noexec and execute bits centrally, §3.1). */
  async checkExecutable(path: BytePath, caller: CallerContext = ROOT_CALLER): Promise<PathStat> {
    const root = this.requireRootMount();
    const target = await this.resolveExisting(
      encodeBytePath(path),
      this.unconfinedPolicy(root, caller, true),
    );
    if (target.inode.kind !== "file") throw new VfsErrnoError(Errno.EACCES, "Not a regular file");
    checkInodeAccess(caller, target.inode, ACCESS_EXEC, target.mount.flags);
    return toPathStat(target.inode, target.entryVersion);
  }

  /** Create a real `"socket"` inode at `rawPath` for AF_UNIX `bind()` (throws EADDRINUSE if exists). */
  async createSocketNode(
    rawPath: Uint8Array,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
  ): Promise<{ readonly fsId: string; readonly ino: InodeId }> {
    return this.runSerializedMutation(async () => {
      const res = await this.resolveParentAndLeaf(
        rawPath,
        this.unconfinedPolicy(this.requireRootMount(), caller, true, cwd),
      );
      return createSocketInodeInParent(
        res.mount,
        res.parent,
        res.leaf,
        res.trailingSlash,
        caller,
        (event) => this.emitMutationAndInvalidate(event),
      );
    });
  }

  /** Resolve a pathname to an existing `"socket"` inode identity `(fsId, ino)` for AF_UNIX `connect()`. */
  async resolveSocketNode(
    rawPath: Uint8Array,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
  ): Promise<{ readonly fsId: string; readonly ino: InodeId }> {
    const target = await this.resolveExisting(
      rawPath,
      this.unconfinedPolicy(this.requireRootMount(), caller, true, cwd),
    );
    if (target.inode.kind !== "socket") {
      throw new VfsErrnoError(Errno.ECONNREFUSED, "Target path is not a Unix domain socket");
    }
    checkInodeAccess(caller, target.inode, ACCESS_READ | ACCESS_WRITE, target.mount.flags);
    return { fsId: target.mount.driverRef.fsId, ino: target.inode.ino };
  }

  /** Retain a verified directory inode + mount reference for inode-bound process `cwd`. */
  async retainDirectory(
    rawPath: Uint8Array,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
  ): Promise<RetainedDirRef> {
    const target = await this.resolveExisting(
      rawPath,
      this.unconfinedPolicy(this.requireRootMount(), caller, true, cwd),
    );
    if (target.inode.kind !== "directory") {
      throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
    }
    checkInodeAccess(caller, target.inode, ACCESS_EXEC, target.mount.flags);
    this.retainMountRef(target.mount.id);
    target.mount.driver.retainOpen(target.inode.ino);
    return { mountId: target.mount.id, dirIno: target.inode.ino };
  }

  /** Synchronously retain an additional reference to an already-retained directory (e.g. fork). */
  cloneRetainedDirectory(ref: RetainedDirRef): RetainedDirRef {
    const mount = this.mounts.get(ref.mountId) ?? this.detachedMounts.get(ref.mountId);
    if (!mount) throw new VfsErrnoError(Errno.ENOENT, "Directory mount released");
    this.retainMountRef(mount.id);
    mount.driver.retainOpen(ref.dirIno);
    return { mountId: ref.mountId, dirIno: ref.dirIno };
  }

  /** Release a directory reference retained by `retainDirectory()` or `cloneRetainedDirectory()`. */
  async releaseRetainedDirectory(ref: RetainedDirRef): Promise<void> {
    const mount = this.mounts.get(ref.mountId) ?? this.detachedMounts.get(ref.mountId);
    if (!mount) return;
    mount.driver.releaseOpen(ref.dirIno);
    await this.releaseMountRef(ref.mountId);
  }

  /** Reconstruct the current canonical absolute path of a retained `cwd` directory (throws ENOENT if unlinked). */
  async reconstructRetainedDirPath(
    ref: RetainedDirRef,
    caller: CallerContext = ROOT_CALLER,
  ): Promise<Uint8Array> {
    const mount = this.mounts.get(ref.mountId);
    if (!mount || mount.detached) {
      throw new VfsErrnoError(Errno.ENOENT, "Working directory mount is no longer mounted");
    }
    const stat = await mount.driver.getattr(caller, ref.dirIno);
    if (stat.nlink === 0n) {
      throw new VfsErrnoError(Errno.ENOENT, "Working directory has been unlinked");
    }
    return reconstructCanonicalDirPath(mount, ref.dirIno);
  }

  /** Sync every mounted filesystem. */
  async syncAll(): Promise<readonly SyncResult[]> {
    const results: SyncResult[] = [];
    const seen = new Set<FilesystemDriver>();
    for (const mount of this.mounts.values()) {
      if (seen.has(mount.driver)) continue;
      seen.add(mount.driver);
      const res = await mount.driver.sync(BigInt(Number.MAX_SAFE_INTEGER));
      results.push(res);
      if (res.kind === "durable") await this.emitWatchDurable(mount.driver, res);
    }
    return results;
  }

  /** Notify durable commit receipt to watchers in strict publication order. */
  async notifyDurableCommit(volumeId: VolumeId, receipt: CommitReceipt): Promise<void> {
    const seen = new Set<FilesystemDriver>();
    for (const mount of this.mounts.values()) {
      if (mount.driver.volumeId !== volumeId || seen.has(mount.driver)) continue;
      seen.add(mount.driver);
      await this.emitWatchDurable(mount.driver, receipt);
    }
  }

  /** Execute an atomic rooted publish/retire operation inside the serialized mutation queue. */
  async runRootedPublish<T>(
    rooted: VfsRootedFilesystem,
    path: BytePath,
    options: { readonly followFinalSymlink: boolean; readonly requireParentWrite?: boolean },
    fn: (ctx: RootedPublishContext) => Promise<T>,
  ): Promise<T> {
    const reg = this.resolveRegisteredRoot(rooted);
    return this.runSerializedMutation(async () => {
      await reg.assertLive();
      const mount = this.requireActiveMount(reg.mountId);
      if (mount.flags.readOnly) throw new VfsErrnoError(Errno.EROFS, "Mount is read-only");
      const policy = this.confinedPolicy(
        mount,
        reg.rootInode,
        reg.caller,
        true,
        reg.absoluteSymlinks,
      );
      const initial = await this.resolveParentAndLeaf(encodeBytePath(path), policy);
      const target = options.followFinalSymlink
        ? await followPublishFinalSymlinks(
            { ...initial, driver: initial.mount.driver },
            reg.caller,
            policy.absoluteSymlinks,
            async (cur, nextPath) => {
              const res = await this.resolveParentAndLeaf(nextPath, {
                ...policy,
                startMount: cur.mount,
                startDir: cur.parent.ino,
              });
              return { ...res, driver: res.mount.driver };
            },
          )
        : initial;
      if (options.requireParentWrite !== false) {
        checkInodeAccess(reg.caller, target.parent, ACCESS_WRITE | ACCESS_EXEC, target.mount.flags);
      }
      const result = await fn({
        mountId: target.mount.id,
        driver: target.mount.driver,
        parent: target.parent,
        leaf: target.leaf,
        trailingSlash: target.trailingSlash,
        linkChainTag: compactLinkChainTag(target.linkChainTag),
        emitMutation: (kind, entryKind, inode, file, mutation, parentInode, name) =>
          this.emitMutationAndInvalidate({
            mountId: target.mount.id,
            driver: target.mount.driver,
            mutation,
            kind,
            entryKind,
            file,
            inode,
            parentInode,
            name,
          }),
      });
      await this.revalidateEntryBoundRoots(mount.driver);
      return result;
    });
  }

  private emitWatchDurable(driver: FilesystemDriver, receipt: CommitReceipt): Promise<void> {
    return this.runSerializedMutation(async () => {
      this.watches.emitDurableForDriver(driver, receipt);
    });
  }

  private resolveRegisteredRoot(handle: VfsRootedFilesystem): RootedRegistration {
    const reg = this.registeredRoots.get(handle);
    if (!reg) throw new VfsErrnoError(Errno.EINVAL, "Unrecognized rooted filesystem capability");
    return reg;
  }

  private async revalidateEntryBoundRoots(driver: FilesystemDriver): Promise<void> {
    if (this.entryBoundRoots.size === 0) return;
    for (const reg of Array.from(this.entryBoundRoots)) {
      if (reg.isClosed()) {
        this.entryBoundRoots.delete(reg);
        continue;
      }
      const mount = this.mounts.get(reg.mountId);
      if (!mount || mount.detached) {
        reg.markExpired();
        this.watches.expireOwner(reg.ownerToken, "replaced");
        this.entryBoundRoots.delete(reg);
        continue;
      }
      if (mount.driver !== driver || !reg.anchors) continue;
      try {
        await verifyAnchorChain(mount.driver, reg.anchors, reg.caller);
      } catch {
        reg.markExpired();
        this.watches.expireOwner(reg.ownerToken, "replaced");
        this.entryBoundRoots.delete(reg);
      }
    }
  }

  private ofdHost(): OfdHost {
    return {
      locks: this.locks,
      inodeWrites: this.inodeWrites,
      runSerializedMutation: (fn) => this.runSerializedMutation(fn),
      notifyNamespaceChange: () => this.notifyNamespaceChange(),
      emitWatchMutation: (event) => this.emitMutationAndInvalidate(event),
      emitWatchDurable: (driver, receipt) => this.emitWatchDurable(driver, receipt),
      releaseMountRef: (mountId) => this.releaseMountRef(mountId),
    };
  }

  private rootedHost(): RootedHost {
    return {
      watches: this.watches,
      runSerializedMutation: (fn) => this.runSerializedMutation(fn),
      emitWatchMutation: (event) => this.emitMutationAndInvalidate(event),
      emitWatchDurable: (driver, receipt) => this.emitWatchDurable(driver, receipt),
      revalidateEntryBoundRoots: (driver) => this.revalidateEntryBoundRoots(driver),
      resolveRegisteredRoot: (handle) => this.resolveRegisteredRoot(handle),
      resolveRooted: async (mountId, rootInode, rawPath, followFinal, absoluteSymlinks, caller) => {
        const mount = this.requireActiveMount(mountId);
        return this.resolveExisting(
          rawPath,
          this.confinedPolicy(mount, rootInode, caller, followFinal, absoluteSymlinks),
        );
      },
      resolveRootedParent: async (mountId, rootInode, rawPath, absoluteSymlinks, caller) => {
        const mount = this.requireActiveMount(mountId);
        const res = await this.resolveParentAndLeaf(
          rawPath,
          this.confinedPolicy(mount, rootInode, caller, true, absoluteSymlinks),
        );
        return {
          mountId: res.mount.id,
          parent: res.parent,
          leaf: res.leaf,
          trailingSlash: res.trailingSlash,
          linkChainTag: compactLinkChainTag(res.linkChainTag),
        };
      },
      openRooted: async (
        mountId,
        rootInode,
        rawPath,
        options,
        absoluteSymlinks,
        caller,
        assertLive,
      ) => {
        const mount = this.requireActiveMount(mountId);
        return this.openUnderPolicy(
          rawPath,
          options,
          this.confinedPolicy(mount, rootInode, caller, !options.noFollow, absoluteSymlinks),
          assertLive,
        );
      },
      mkdirRecursiveRooted: async (
        mountId,
        rootInode,
        rawPath,
        mode,
        absoluteSymlinks,
        caller,
        assertLive,
      ) => {
        await this.runSerializedMutation(async () => {
          await assertLive();
          const mount = this.requireActiveMount(mountId);
          await this.resolveExisting(rawPath, {
            ...this.confinedPolicy(mount, rootInode, caller, true, absoluteSymlinks),
            createMissingDirsMode: mode,
          });
        });
      },
      retainMountRef: (mountId) => this.retainMountRef(mountId),
      releaseMountRef: (mountId) => this.releaseMountRef(mountId),
    };
  }

  private unconfinedPolicy(
    root: MountNode,
    caller: CallerContext,
    followFinal: boolean,
    cwd?: RetainedDirRef,
  ): ResolvePolicy {
    let startMount = root;
    let startDir = root.rootInode;
    if (cwd) {
      const m = this.mounts.get(cwd.mountId) ?? this.detachedMounts.get(cwd.mountId);
      if (!m) throw new VfsErrnoError(Errno.ENOENT, "Working directory mount released");
      startMount = m;
      startDir = cwd.dirIno;
    }
    return {
      caller,
      startMount,
      startDir,
      rootMount: root,
      rootDir: root.rootInode,
      followFinal,
      allowMissingLeaf: false,
      confineToMount: false,
      allowMagicLinks: true,
      absoluteSymlinks: "in-root",
    };
  }

  private confinedPolicy(
    mount: MountNode,
    rootInode: InodeId,
    caller: CallerContext,
    followFinal: boolean,
    absoluteSymlinks: "in-root" | "reject",
  ): ResolvePolicy {
    return {
      caller,
      startMount: mount,
      startDir: rootInode,
      rootMount: mount,
      rootDir: rootInode,
      followFinal,
      allowMissingLeaf: false,
      confineToMount: true,
      allowMagicLinks: false,
      absoluteSymlinks,
    };
  }

  private retainDriverAttachment(driver: FilesystemDriver): DriverAttachment {
    let attachment = this.driverAttachments.get(driver);
    if (!attachment) {
      attachment = {
        fsId: `fs-${this.nextFsSeq++}`,
        driver,
        coveredInodes: new Map(),
        refCount: 0,
        released: false,
      };
      this.driverAttachments.set(driver, attachment);
    }
    attachment.refCount++;
    return attachment;
  }

  private async releaseDriverAttachment(attachment: DriverAttachment): Promise<void> {
    attachment.refCount = Math.max(0, attachment.refCount - 1);
    if (attachment.refCount > 0 || attachment.released) return;
    attachment.released = true;
    this.driverAttachments.delete(attachment.driver);
    await attachment.driver.release();
  }

  private mountRoot(driver: FilesystemDriver, type: MountType, flags: MountFlags): MountInfo {
    if (this.rootMount) throw new VfsErrnoError(Errno.EBUSY, "Root filesystem is already mounted");
    const id = `mnt-${this.nextMountSeq++}`;
    const driverRef = this.retainDriverAttachment(driver);
    const node: MountNode = {
      id,
      type,
      driverRef,
      driver,
      rootInode: driver.rootInode,
      retainsRootInode: false,
      flags,
      mountPath: new Uint8Array([0x2f]),
      parentMount: undefined,
      coveredInode: undefined,
      children: new Map(),
      detached: false,
      unmounting: false,
      refCount: 0,
    };
    this.rootMount = node;
    this.mounts.set(id, node);
    this.notifyNamespaceChange();
    return this.toMountInfo(node);
  }

  private attachChildMount(
    parentMount: MountNode,
    coveredInode: InodeId,
    driverRef: DriverAttachment,
    rootInode: InodeId,
    retainsRootInode: boolean,
    type: MountType,
    flags: MountFlags,
    mountPath: Uint8Array,
  ): MountInfo {
    const id = `mnt-${this.nextMountSeq++}`;
    const node: MountNode = {
      id,
      type,
      driverRef,
      driver: driverRef.driver,
      rootInode,
      retainsRootInode,
      flags,
      mountPath,
      parentMount,
      coveredInode,
      children: new Map(),
      detached: false,
      unmounting: false,
      refCount: 0,
    };
    parentMount.children.set(coveredInode, node);
    parentMount.refCount++;
    incrementCoveredCount(parentMount.driverRef.coveredInodes, coveredInode);
    this.mounts.set(id, node);
    this.notifyNamespaceChange();
    return this.toMountInfo(node);
  }

  private requireRootMount(): MountNode {
    if (!this.rootMount) throw new VfsErrnoError(Errno.ENOENT, "No root filesystem mounted");
    return this.rootMount;
  }

  private requireActiveMount(id: MountId): MountNode {
    const mount = this.mounts.get(id);
    if (!mount || mount.detached || mount.unmounting) {
      throw new VfsErrnoError(
        mount?.unmounting ? Errno.EBUSY : Errno.ESTALE,
        "Mount is no longer active",
      );
    }
    return mount;
  }

  private toRootedMountView(mount: MountNode) {
    return {
      id: mount.id,
      driver: mount.driver,
      flags: mount.flags,
      get detached() {
        return mount.detached;
      },
      isCoveredBackingDir: (ino: InodeId) => mount.driverRef.coveredInodes.has(ino),
      hasViewChildMount: (ino: InodeId) => mount.children.has(ino),
    };
  }

  private toMountInfo(node: MountNode): MountInfo {
    return {
      id: node.id,
      at: new Uint8Array(node.mountPath),
      type: node.type,
      readOnly: node.flags.readOnly,
      volume: node.driver.volumeId,
    };
  }

  private retainMountRef(mountId: MountId): void {
    const mount = this.mounts.get(mountId) ?? this.detachedMounts.get(mountId);
    if (!mount) throw new VfsErrnoError(Errno.ESTALE, "Mount is no longer active");
    if (mount.unmounting) throw new VfsErrnoError(Errno.EBUSY, "Mount is unmounting");
    mount.refCount++;
  }

  private async releaseMountRef(mountId: MountId): Promise<void> {
    const mount = this.mounts.get(mountId) ?? this.detachedMounts.get(mountId);
    if (!mount) return;
    mount.refCount = Math.max(0, mount.refCount - 1);
    if (!mount.detached || mount.refCount > 0) return;
    this.detachedMounts.delete(mountId);
    await this.finalizeDetachedMount(mount);
  }

  private async finalizeDetachedMount(mount: MountNode): Promise<void> {
    if (mount.retainsRootInode) {
      mount.driver.releaseOpen(mount.rootInode);
    }
    await this.releaseDriverAttachment(mount.driverRef);
  }

  private async resolveExisting(
    rawPath: Uint8Array,
    policy: ResolvePolicy,
  ): Promise<ExistingTarget> {
    const res = await this.resolveUnified(rawPath, { ...policy, allowMissingLeaf: false });
    if (res.kind === "missing") throw new VfsErrnoError(Errno.ENOENT, "Path does not exist");
    return res;
  }

  /**
   * Single canonical pathname walker shared by stat, open, O_CREAT, mutations, and mkdir -p.
   * Crosses stacked mounts cleanly and preserves accurate entry & symlink-chain bindings.
   */
  private async resolveUnified(
    rawPath: Uint8Array,
    policy: ResolvePolicy,
  ): Promise<UnifiedResolveResult> {
    const parsed = parseBytePath(rawPath);
    let curMount = parsed.absolute ? policy.rootMount : policy.startMount;
    policy.onMountVisit?.(curMount.driver.kind);
    let curInode = parsed.absolute ? policy.rootDir : policy.startDir;
    let curRecord = await curMount.driver.getattr(policy.caller, curInode);
    let curEntryVersion = await this.computeEntryVersionForDir(curMount, curInode, policy.caller);
    let curImageLease: CapturedImageLease | undefined;

    const queue: Uint8Array[] = Array.from(parsed.components);
    let requireFinalDir = parsed.trailingSlash;
    let symlinksFollowed = 0;
    let linkChainTag = "";

    while (queue.length > 0) {
      const comp = queue.shift()!;
      const isLast = queue.length === 0;
      if (curRecord.kind !== "directory") {
        throw new VfsErrnoError(Errno.ENOTDIR, "Path component parent is not a directory");
      }
      checkInodeAccess(policy.caller, curRecord, ACCESS_EXEC, curMount.flags);
      curImageLease = undefined;
      if (isDot(comp)) continue;
      if (isDotDot(comp)) {
        const climbed = await this.stepDotDot(curMount, curInode, policy);
        curMount = climbed.mount;
        policy.onMountVisit?.(curMount.driver.kind);
        curInode = climbed.inode;
        curRecord = await curMount.driver.getattr(policy.caller, curInode);
        curEntryVersion = await this.computeEntryVersionForDir(curMount, curInode, policy.caller);
        continue;
      }

      const found = await curMount.driver.lookup(policy.caller, curInode, comp);
      if (!found) {
        if (policy.createMissingDirsMode !== undefined) {
          const created = await this.createIntermediateDir(
            curMount,
            curRecord,
            comp,
            policy.createMissingDirsMode,
            policy.caller,
          );
          curInode = created.inode.ino;
          curRecord = created.inode;
          curEntryVersion = created.entryVersion;
          continue;
        }
        if (isLast && policy.allowMissingLeaf) {
          validateEntryName(comp);
          return {
            kind: "missing",
            mount: curMount,
            parent: curRecord,
            leaf: comp,
            linkChainTag,
            trailingSlash: requireFinalDir,
          };
        }
        throw new VfsErrnoError(Errno.ENOENT, "Path does not exist");
      }

      const shouldFollow =
        found.inode.kind === "symlink" && (!isLast || policy.followFinal || requireFinalDir);
      if (shouldFollow) {
        symlinksFollowed++;
        if (symlinksFollowed > SYMLOOP_MAX) {
          throw new VfsErrnoError(Errno.ELOOP, "Too many levels of symbolic links");
        }
        linkChainTag += `>${found.entryVersion}`;
        const stepped = await this.followSymlinkStep(
          curMount,
          curInode,
          found.inode.ino,
          isLast,
          queue,
          policy,
        );
        curMount = stepped.mount;
        policy.onMountVisit?.(curMount.driver.kind);
        curInode = stepped.inode;
        curRecord = stepped.record;
        curEntryVersion = stepped.entryVersion;
        curImageLease = stepped.imageLease;
        if (stepped.requireDir) requireFinalDir = true;
        continue;
      }

      const crossed = await this.crossMountedChildren(
        curMount,
        found.inode,
        found.entryVersion,
        policy,
      );
      if (policy.createMissingDirsMode !== undefined && crossed.inode.kind !== "directory") {
        throw new VfsErrnoError(Errno.EEXIST, "Component exists and is not a directory");
      }
      curMount = crossed.mount;
      curInode = crossed.inode.ino;
      curRecord = crossed.inode;
      curEntryVersion = crossed.entryVersion;
    }

    if (requireFinalDir && curRecord.kind !== "directory") {
      throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash requires a directory");
    }
    return {
      kind: "existing",
      mount: curMount,
      inode: curRecord,
      entryVersion: `${curEntryVersion}${compactLinkChainTag(linkChainTag)}`,
      linkChainTag,
      trailingSlash: requireFinalDir,
      ...(curImageLease ? { imageLease: curImageLease } : {}),
    };
  }

  private async createIntermediateDir(
    mount: MountNode,
    parent: InodeRecord,
    name: Uint8Array,
    mode: number,
    caller: CallerContext,
  ): Promise<{ readonly inode: InodeRecord; readonly entryVersion: string }> {
    validateEntryName(name);
    checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
    const attrs = computeCreationAttributes(caller, parent, mode, "directory");
    const applied = await mount.driver.apply(caller, {
      kind: "create",
      parent: parent.ino,
      name,
      nodeKind: "directory",
      mode: attrs.mode,
      uid: attrs.uid,
      gid: attrs.gid,
      exclusive: true,
      expectParentRevision: parent.dirRevision,
    });
    const created = applied.inode!;
    await this.emitMutationAndInvalidate({
      mountId: mount.id,
      driver: mount.driver,
      mutation: applied.mutationSeq,
      kind: "create",
      entryKind: "directory",
      file: created.fileIdentity,
      inode: created.ino,
      parentInode: parent.ino,
      name,
    });
    return { inode: created, entryVersion: applied.entryVersion! };
  }

  private async crossMountedChildren(
    mount: MountNode,
    inode: InodeRecord,
    entryVersion: string,
    policy: ResolvePolicy,
  ): Promise<{
    readonly mount: MountNode;
    readonly inode: InodeRecord;
    readonly entryVersion: string;
  }> {
    let curMount = mount;
    let curInode = inode;
    let curVersion = entryVersion;
    let hops = 0;
    while (curMount.children.has(curInode.ino)) {
      if (policy.confineToMount) {
        throw new VfsErrnoError(Errno.EXDEV, "Rooted filesystem cannot cross mount boundary");
      }
      hops++;
      if (hops > SYMLOOP_MAX) throw new VfsErrnoError(Errno.ELOOP, "Mount stack loop");
      curMount = curMount.children.get(curInode.ino)!;
      policy.onMountVisit?.(curMount.driver.kind);
      curInode = await curMount.driver.getattr(policy.caller, curMount.rootInode);
      curVersion = `mount:${curMount.id}:${curMount.rootInode.toString(16)}`;
    }
    return { mount: curMount, inode: curInode, entryVersion: curVersion };
  }

  private async computeEntryVersionForDir(
    mount: MountNode,
    inode: InodeId,
    caller: CallerContext,
  ): Promise<string> {
    if (inode === mount.rootInode) return `mount:${mount.id}:${inode.toString(16)}`;
    const parentLink = await mount.driver.getDirectoryParent(inode);
    if (!parentLink) return `dir:${mount.id}:${inode.toString(16)}`;
    const found = await mount.driver.lookup(caller, parentLink.parent, parentLink.name);
    if (found && found.inode.ino === inode) return found.entryVersion;
    return `dir:${mount.id}:${inode.toString(16)}`;
  }

  private async followSymlinkStep(
    curMount: MountNode,
    curDir: InodeId,
    symlinkIno: InodeId,
    isLast: boolean,
    queue: Uint8Array[],
    policy: ResolvePolicy,
  ): Promise<{
    readonly mount: MountNode;
    readonly inode: InodeId;
    readonly record: InodeRecord;
    readonly entryVersion: string;
    readonly requireDir: boolean;
    readonly imageLease?: CapturedImageLease;
  }> {
    const link = await curMount.driver.readlink(policy.caller, symlinkIno);
    if (link.magicLink) {
      if (!policy.allowMagicLinks) {
        throw new VfsErrnoError(Errno.EACCES, "Magic links are forbidden in rooted walks");
      }
      if (!link.imageLease) {
        throw new VfsErrnoError(Errno.ENOENT, "Magic link has no bound kernel resource");
      }
      const leaseMount =
        this.mounts.get(link.imageLease.mountId) ??
        this.detachedMounts.get(link.imageLease.mountId);
      if (!leaseMount) throw new VfsErrnoError(Errno.ENOENT, "Magic link image mount released");
      if (policy.confineToMount && leaseMount !== policy.rootMount) {
        throw new VfsErrnoError(Errno.EXDEV, "Magic link crosses mount boundary");
      }
      return {
        mount: leaseMount,
        inode: link.imageLease.retainedInode,
        record: link.imageLease.record,
        entryVersion: `lease:${link.imageLease.revision.contentVersion}`,
        requireDir: false,
        imageLease: link.imageLease,
      };
    }
    const linkParsed = parseBytePath(link.target);
    let nextMount = curMount;
    let nextInode = curDir;
    if (linkParsed.absolute) {
      if (policy.absoluteSymlinks === "reject") {
        throw new VfsErrnoError(Errno.EACCES, "Absolute symlinks are rejected by root policy");
      }
      nextMount = policy.rootMount;
      nextInode = policy.rootDir;
    }
    for (let i = linkParsed.components.length - 1; i >= 0; i--) {
      queue.unshift(linkParsed.components[i]!);
    }
    const record = await nextMount.driver.getattr(policy.caller, nextInode);
    const entryVersion = await this.computeEntryVersionForDir(nextMount, nextInode, policy.caller);
    return {
      mount: nextMount,
      inode: nextInode,
      record,
      entryVersion,
      requireDir: isLast && linkParsed.trailingSlash,
    };
  }

  private stepDotDot(
    mount: MountNode,
    inode: InodeId,
    policy: ResolvePolicy,
  ): Promise<{ readonly mount: MountNode; readonly inode: InodeId }> {
    return stepMountDotDot(mount, inode, policy.rootMount, policy.rootDir, policy.confineToMount);
  }

  private async resolveParentAndLeaf(
    rawPath: Uint8Array,
    policy: ResolvePolicy,
  ): Promise<{
    readonly mount: MountNode;
    readonly parent: InodeRecord;
    readonly leaf: Uint8Array;
    readonly trailingSlash: boolean;
    readonly linkChainTag: string;
  }> {
    const parsed = parseBytePath(rawPath);
    if (parsed.components.length === 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Operation requires a non-root entry path");
    }
    const leaf = parsed.components[parsed.components.length - 1]!;
    validateEntryName(leaf);
    const parentComps = parsed.components.slice(0, -1);
    let parentTarget: ExistingTarget;
    if (parentComps.length === 0) {
      const m = parsed.absolute ? policy.rootMount : policy.startMount;
      const dirIno = parsed.absolute ? policy.rootDir : policy.startDir;
      const rec = await m.driver.getattr(policy.caller, dirIno);
      parentTarget = {
        kind: "existing",
        mount: m,
        inode: rec,
        entryVersion: "",
        linkChainTag: "",
        trailingSlash: false,
      };
    } else {
      const parentBytes = joinPathComponents(parentComps, parsed.absolute);
      parentTarget = await this.resolveExisting(parentBytes, { ...policy, followFinal: true });
    }
    if (parentTarget.inode.kind !== "directory") {
      throw new VfsErrnoError(Errno.ENOTDIR, "Parent path is not a directory");
    }
    checkInodeAccess(policy.caller, parentTarget.inode, ACCESS_EXEC, parentTarget.mount.flags);
    return {
      mount: parentTarget.mount,
      parent: parentTarget.inode,
      leaf,
      trailingSlash: parsed.trailingSlash,
      linkChainTag: parentTarget.linkChainTag,
    };
  }

  private async openUnderPolicy(
    rawPath: Uint8Array,
    options: OpenOptions,
    policy: ResolvePolicy,
    assertLive?: () => Promise<void>,
  ): Promise<VfsOpenFile> {
    const opened = options.create
      ? await this.runSerializedMutation(() => this.openInner(rawPath, options, policy, assertLive))
      : await this.openInner(rawPath, options, policy, assertLive);
    if (!opened.pendingTruncate) return opened.file;
    const { mount, inode, caller } = opened.pendingTruncate;
    try {
      await this.inodeWrites.run(mount.driverRef.fsId, inode.ino, () =>
        this.runSerializedMutation(async () => {
          if (assertLive) await assertLive();
          const applied = await mount.driver.apply(caller, {
            kind: "truncate",
            inode: inode.ino,
            size: 0n,
          });
          await this.emitMutationAndInvalidate({
            mountId: mount.id,
            driver: mount.driver,
            mutation: applied.mutationSeq,
            kind: "modify",
            entryKind: "file",
            file: inode.fileIdentity,
            inode: inode.ino,
          });
        }),
      );
    } catch (err) {
      await opened.file.close().catch(() => {});
      throw err;
    }
    return opened.file;
  }

  private async openInner(
    rawPath: Uint8Array,
    options: OpenOptions,
    policy: ResolvePolicy,
    assertLive?: () => Promise<void>,
  ): Promise<{
    readonly file: VfsOpenFile;
    readonly pendingTruncate?: {
      readonly mount: MountNode;
      readonly inode: InodeRecord;
      readonly caller: CallerContext;
    };
  }> {
    // Revalidate rooted capability liveness inside the commit turn BEFORE any open or truncate.
    if (assertLive) await assertLive();
    const wantsWrite = options.access === "write" || options.access === "readwrite";
    const resolved = options.create
      ? await this.resolveOrCreateTarget(rawPath, options, policy, assertLive)
      : {
          target: await this.resolveExisting(rawPath, {
            ...policy,
            followFinal: !options.noFollow,
          }),
          createdNow: false,
        };
    const { target, createdNow } = resolved;

    if (target.inode.kind === "symlink") {
      throw new VfsErrnoError(Errno.ELOOP, "Cannot open symlink directly with noFollow");
    }
    if (target.inode.kind === "directory" && (wantsWrite || options.truncate)) {
      throw new VfsErrnoError(Errno.EISDIR, "Cannot open directory for writing");
    }
    // Reject writes/truncates on a captured executable image lease BEFORE applying any mutation!
    if (target.imageLease && (wantsWrite || options.truncate)) {
      throw new VfsErrnoError(Errno.ETXTBSY, "Cannot open process executable lease for writing");
    }

    const isDevice = target.inode.kind === "device";
    if (!createdNow) {
      const effectiveFlags = isDevice
        ? { ...target.mount.flags, readOnly: false }
        : target.mount.flags;
      checkInodeAccess(policy.caller, target.inode, accessMaskFor(options.access), effectiveFlags);
    }

    // Pin mount and inode refs BEFORE awaiting async device open or serialized O_TRUNC.
    this.retainMountRef(target.mount.id);
    target.mount.driver.retainOpen(target.inode.ino);
    let ptyHandle: DevfsPtyHandle | undefined;
    try {
      if (isDevice && target.mount.driver instanceof DevfsDriver) {
        ptyHandle = await target.mount.driver.openDeviceResource(policy.caller, target.inode.ino);
      }
    } catch (err) {
      target.mount.driver.releaseOpen(target.inode.ino);
      await this.releaseMountRef(target.mount.id);
      throw err;
    }

    let ofdImageRevision = undefined;
    let onReleaseImageLease: (() => Promise<void>) | undefined;
    if (target.imageLease) {
      const lease = target.imageLease;
      this.leaseRefs.set(lease, (this.leaseRefs.get(lease) ?? 1) + 1);
      ofdImageRevision = lease.revision;
      onReleaseImageLease = () => this.releaseImageLease(lease);
    }

    const shared: SharedOfdState = {
      id: this.nextOfdId++,
      mount: {
        id: target.mount.id,
        fsId: target.mount.driverRef.fsId,
        driver: target.mount.driver,
        flags: target.mount.flags,
      },
      inode: target.inode.ino,
      access: options.access,
      append: Boolean(options.append),
      syncOnWrite: Boolean(options.sync),
      ptyHandle,
      imageRevision: ofdImageRevision,
      ...(onReleaseImageLease ? { onReleaseImageLease } : {}),
      offset: 0n,
      refs: 1,
      inFlightOps: 0,
      closingFinal: false,
      ptyClosePromise: undefined,
      finalReleaseDone: false,
      cursorChain: Promise.resolve(),
    };
    const file = createOpenFileHandle(this.ofdHost(), shared, policy.caller);
    const needsTruncate = Boolean(
      options.truncate && wantsWrite && target.inode.kind === "file" && !createdNow,
    );
    return needsTruncate
      ? {
          file,
          pendingTruncate: { mount: target.mount, inode: target.inode, caller: policy.caller },
        }
      : { file };
  }

  private async resolveOrCreateTarget(
    rawPath: Uint8Array,
    options: OpenOptions,
    policy: ResolvePolicy,
    assertLive?: () => Promise<void>,
  ): Promise<{ readonly target: ExistingTarget; readonly createdNow: boolean }> {
    const followFinal = !options.noFollow && !options.exclusive;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (assertLive) await assertLive();
      const resolved = await this.resolveUnified(rawPath, {
        ...policy,
        followFinal,
        allowMissingLeaf: true,
      });
      if (resolved.kind === "existing") {
        if (options.exclusive) throw new VfsErrnoError(Errno.EEXIST, "File already exists");
        return { target: resolved, createdNow: false };
      }
      if (resolved.trailingSlash) {
        throw new VfsErrnoError(Errno.EISDIR, "Cannot create file with trailing slash");
      }
      checkInodeAccess(
        policy.caller,
        resolved.parent,
        ACCESS_WRITE | ACCESS_EXEC,
        resolved.mount.flags,
      );
      const attrs = computeCreationAttributes(
        policy.caller,
        resolved.parent,
        options.mode ?? 0o666,
        "file",
      );
      try {
        const applied = await resolved.mount.driver.apply(policy.caller, {
          kind: "create",
          parent: resolved.parent.ino,
          name: resolved.leaf,
          nodeKind: "file",
          mode: attrs.mode,
          uid: attrs.uid,
          gid: attrs.gid,
          exclusive: true,
          expectParentRevision: resolved.parent.dirRevision,
        });
        const created = applied.inode!;
        await this.emitMutationAndInvalidate({
          mountId: resolved.mount.id,
          driver: resolved.mount.driver,
          mutation: applied.mutationSeq,
          kind: "create",
          entryKind: created.kind,
          file: created.fileIdentity,
          inode: created.ino,
          parentInode: resolved.parent.ino,
          name: resolved.leaf,
        });
        const entryVersion = `${applied.entryVersion!}${compactLinkChainTag(resolved.linkChainTag)}`;
        return {
          target: {
            kind: "existing",
            mount: resolved.mount,
            inode: created,
            entryVersion,
            linkChainTag: resolved.linkChainTag,
            trailingSlash: false,
          },
          createdNow: true,
        };
      } catch (err) {
        if (
          !options.exclusive &&
          isVfsErrnoError(err) &&
          (err.errno === Errno.EEXIST || err.errno === Errno.ESTALE) &&
          attempt === 0
        ) {
          continue;
        }
        throw err;
      }
    }
    throw new VfsErrnoError(Errno.EEXIST, "Concurrent create contention");
  }
}

function incrementCoveredCount(map: Map<InodeId, number>, ino: InodeId): void {
  map.set(ino, (map.get(ino) ?? 0) + 1);
}

function decrementCoveredCount(map: Map<InodeId, number>, ino: InodeId): void {
  const next = (map.get(ino) ?? 1) - 1;
  if (next <= 0) map.delete(ino);
  else map.set(ino, next);
}
