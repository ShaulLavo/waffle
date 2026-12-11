import {
  encodeBytePath,
  isDot,
  isDotDot,
  joinPathComponents,
  parseBytePath,
  parseMountPath,
  validateEntryName,
  type ParsedBytePath,
} from "./bytes.js"
import {
  applySymlinkTarget,
  assertDirectoryCreatable,
  buildSharedOfdState,
  admitDriverDescription,
  computeEntryVersionForDir,
  createIntermediateDirectory,
  createSpecialInodeInParent,
  type SpecialNodeKind,
  validateResolvedSocketTarget,
  type SocketNodeIdentity,
  decrementCoveredCount,
  incrementCoveredCount,
  reconstructCanonicalDirPath,
  rejectMagicSymlink,
  resolveOrCreateOpenTarget,
  resolveParentAndLeafTarget,
  retainAndVerifyRootDirectory,
  revalidateEntryRootsForDriver,
  stepMountDotDot,
  traverseMountedChildren,
  validateOpenTarget,
  walkVirtualDirectory,
  type DescriptionAdmission,
  type DriverAttachment,
  type ExistingTarget,
  type MountNode,
  type OpenTruncation,
  type ResolvePolicy,
  type RetainedDirRef,
  type UnifiedResolveResult,
  type WasiEngineHost,
} from "./engine-helpers.js"
export type { RetainedDirRef, WasiEngineHost } from "./engine-helpers.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "./errno.js"
import { VfsLockManager } from "./locks.js"
import {
  InodeWriteSerializer,
  createOpenFileHandle,
  toPathStat,
  type OfdHost,
  type VfsOpenFile,
} from "./ofd.js"
import { ACCESS_EXEC, ACCESS_READ, ACCESS_WRITE, checkInodeAccess } from "./permissions.js"
import {
  acquireExecutableLeaseOp,
  chmodPathOp,
  DEFAULT_EXEC_CALLER,
  matchFileContentOp,
  probeExecutableOp,
  statFileIdentityOp,
  type AcquireExecutableOptions,
  type EngineHostOpsBridge,
  type FileIdentityRevision,
  type FileRevisionMatchFilter,
  type MatchedFileContent,
} from "./engine-host-ops.js"
export type {
  AcquireExecutableOptions,
  FileIdentityRevision,
  FileRevisionMatchFilter,
  MatchedFileContent,
} from "./engine-host-ops.js"
import {
  compactLinkChainTag,
  createRootedHandle,
  followPublishFinalSymlinks,
  openFusedRevisionStream,
  rootSymlinkPolicy,
  type FusedReadStream,
  type RootedHost,
  type RootedPublishContext,
  type RootedRegistration,
  type VfsRootedFilesystem,
} from "./rooted.js"
import { TmpfsBudget } from "./tmpfs.js"
import {
  WatchChangeKind,
  MutationKind,
  ROOT_CALLER,
  SYMLOOP_MAX,
  type BytePath,
  type CallerContext,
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
  type RootSymlinkPolicy,
  type SyncResult,
  type VfsExecutableLease,
  type VfsExecutableProbe,
  type VolumeId,
  DriverKind,
  RootBinding,
} from "./types.js"
import { VfsWatchManager } from "./watch.js"
import { retainWalkedInode, retryVanishedInode, useWalkedInode } from "./walk-retry.js"
import { NodeKinds } from "../core/node-kinds.js"

export interface MountDriverOptions {
  readonly at: BytePath
  readonly driver: FilesystemDriver
  readonly type?: MountType
  readonly readOnly?: boolean
  readonly noexec?: boolean
  readonly nodev?: boolean
  readonly createMountPoint?: boolean
}

// Allow the same time for a final storage sync as the default filesystem shutdown wait.
const UNMOUNT_COMMIT_TIMEOUT_MS = 10_000

/** Options for {@link VfsEngine.unmount}. */
interface UnmountOptions {
  /** Detach a referenced mount instead of failing with EBUSY. */
  readonly detach?: boolean
  /** Runs inside the mutation, after new references are fenced, when nothing references the mount. */
  readonly beforeDriverRelease?: () => Promise<void>
  /** Limit the time the final commit can hold the mutation queue. */
  readonly commitTimeoutMs?: number
}

/**
 * Diskfs keeps any outstanding I/O. A late completion cannot detach the mount, and
 * the next unmount syncs again to cover writes admitted since the timeout.
 */
async function commitBeforeDetach(
  commit: Promise<void>,
  timeoutMs = UNMOUNT_COMMIT_TIMEOUT_MS,
): Promise<void> {
  const expired = Promise.withResolvers<never>()
  const timer = setTimeout(
    () => expired.reject(new VfsErrnoError(Errno.EIO, "Unmount commit timed out. Mount retained")),
    timeoutMs,
  )
  try {
    await Promise.race([commit, expired.promise])
  } finally {
    clearTimeout(timer)
  }
}

export interface VfsEngineOptions {
  readonly tmpfsBudget?: TmpfsBudget
  readonly locks?: VfsLockManager
  readonly watches?: VfsWatchManager
}

/**
 * Authoritative single-owner VFS engine (Spec Sections 3, 4, 12).
 * Owns the mount tree, covered-dentry traversal, serialized namespace commits,
 * permission checks, OFDs, three-class advisory locks, rooted capabilities, and watches.
 */
export class VfsEngine {
  readonly tmpfsBudget: TmpfsBudget
  readonly locks: VfsLockManager
  readonly watches: VfsWatchManager

  private readonly mounts = new Map<MountId, MountNode>()
  private readonly detachedMounts = new Map<MountId, MountNode>()
  // Remember release for as long as a caller can supply the same driver again.
  private readonly driverAttachments = new WeakMap<FilesystemDriver, DriverAttachment>()
  private readonly registeredRoots = new WeakMap<VfsRootedFilesystem, RootedRegistration>()
  private readonly entryBoundRoots = new Set<RootedRegistration>()
  private readonly namespaceListeners = new Set<() => void>()
  private readonly inodeWrites = new InodeWriteSerializer()
  private rootMount: MountNode | undefined
  private nextMountSeq = 1
  private nextFsSeq = 1
  private nextOfdId = 1n
  private rollbackSeq = 0
  private mutationChain: Promise<void> = Promise.resolve()

  constructor(options: VfsEngineOptions = {}) {
    this.tmpfsBudget = options.tmpfsBudget ?? new TmpfsBudget()
    this.locks = options.locks ?? new VfsLockManager()
    this.watches = options.watches ?? new VfsWatchManager()
  }

  /** Subscribe to every namespace, mount, or file/metadata change for transport cache invalidation. */
  onNamespaceChange(listener: () => void): () => void {
    this.namespaceListeners.add(listener)
    return () => {
      this.namespaceListeners.delete(listener)
    }
  }

  private notifyNamespaceChange(): void {
    for (const listener of this.namespaceListeners) {
      try {
        listener()
      } catch {
        // Keep delivering invalidations after a listener fails.
      }
    }
  }

  private async emitMutationAndInvalidate(
    event: Parameters<VfsWatchManager["emitMutation"]>[0],
  ): Promise<void> {
    this.notifyNamespaceChange()
    await this.watches.emitMutation(event)
  }

  /** Serialize every namespace/metadata mutation and watch watermark publication. */
  private runSerializedMutation<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.mutationChain.then(fn, fn)
    this.mutationChain = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  /** Mount a filesystem driver at `at` (root `/` must be mounted first). */
  async mount(
    options: MountDriverOptions,
    caller: CallerContext = ROOT_CALLER,
    prepared?: ParsedBytePath,
  ): Promise<MountInfo> {
    return this.runSerializedMutation(async () => {
      const rawPath = encodeBytePath(options.at)
      const parsed = prepared ?? parseMountPath(rawPath)
      const flags: MountFlags = {
        readOnly: Boolean(options.readOnly) || Boolean(options.driver.readOnlyDriver),
        noexec: Boolean(options.noexec),
        nodev: Boolean(options.nodev),
      }
      const mountType = options.type ?? options.driver.kind
      if (parsed.components.length === 0) return this.mountRoot(options.driver, mountType, flags)
      const target = await this.resolveMountPoint(rawPath, parsed, options.createMountPoint, caller)
      return this.attachChildMount(
        target.mount,
        target.inode.ino,
        this.retainDriverAttachment(options.driver),
        options.driver.rootInode,
        false,
        mountType,
        flags,
        joinPathComponents(parsed.components, true),
      )
    })
  }

  async prepareMount(at: BytePath, createMountPoint: boolean): Promise<ParsedBytePath> {
    const rawPath = encodeBytePath(at)
    const parsed = parseMountPath(rawPath)
    await this.runSerializedMutation(async () => {
      if (parsed.components.length === 0) {
        if (this.rootMount)
          throw new VfsErrnoError(Errno.EBUSY, "Root filesystem is already mounted")
        return
      }
      const root = this.requireRootMount()
      const result = await this.resolveUnified(
        rawPath,
        {
          ...this.unconfinedPolicy(root, ROOT_CALLER, true),
          allowMissingLeaf: false,
          dryRunCreateDirs: createMountPoint,
          checkDirectoryComponents: createMountPoint,
        },
        parsed,
      )
      if (result.kind === "existing") this.assertMountPoint(result)
    })
    return parsed
  }

  private async resolveMountPoint(
    rawPath: Uint8Array,
    parsed: ParsedBytePath,
    createMountPoint: boolean | undefined,
    caller: CallerContext,
  ): Promise<ExistingTarget> {
    const root = this.requireRootMount()
    const target = await this.resolveExisting(
      rawPath,
      {
        ...this.unconfinedPolicy(root, caller, true),
        ...(createMountPoint ? { createMissingDirsMode: 0o755 } : {}),
      },
      parsed,
    )
    this.assertMountPoint(target)
    return target
  }

  private assertMountPoint(target: ExistingTarget): void {
    if (target.inode.kind !== NodeKinds.DIRECTORY)
      throw new VfsErrnoError(Errno.ENOTDIR, "Mount point must be a directory")
    if (target.mount.children.has(target.inode.ino))
      throw new VfsErrnoError(Errno.EBUSY, "Directory already has a child mount")
  }

  async createMountPoint(at: BytePath, parsed: ParsedBytePath): Promise<void> {
    if (parsed.components.length === 0) return
    await this.runSerializedMutation(async () => {
      const root = this.requireRootMount()
      const target = await this.resolveExisting(
        encodeBytePath(at),
        { ...this.unconfinedPolicy(root, ROOT_CALLER, true), createMissingDirsMode: 0o755 },
        parsed,
      )
      this.assertMountPoint(target)
    })
  }

  /** Create a bind mount referencing an owner-issued directory capability (Spec Section 3.1). */
  async bindMount(
    source: VfsRootedFilesystem,
    at: BytePath,
    options: { readonly readOnly: boolean; readonly createMountPoint?: boolean },
    caller: CallerContext = ROOT_CALLER,
  ): Promise<MountInfo> {
    return this.runSerializedMutation(async () => {
      const reg = this.resolveRegisteredRoot(source)
      await reg.assertLive()
      const sourceMount = this.requireActiveMount(reg.mountId)
      const rawPath = encodeBytePath(at)
      const parsed = parseBytePath(rawPath)
      if (!parsed.absolute || parsed.components.length === 0) {
        throw new VfsErrnoError(Errno.EINVAL, "Bind mount target must be a non-root absolute path")
      }
      const root = this.requireRootMount()
      const target = await this.resolveExisting(rawPath, {
        ...this.unconfinedPolicy(root, caller, true),
        ...(options.createMountPoint ? { createMissingDirsMode: 0o755 } : {}),
      })
      if (target.inode.kind !== NodeKinds.DIRECTORY) {
        throw new VfsErrnoError(Errno.ENOTDIR, "Bind mount target must be a directory")
      }
      if (target.mount.children.has(target.inode.ino)) {
        throw new VfsErrnoError(Errno.EBUSY, "Target directory already has a mount")
      }
      const flags: MountFlags = {
        readOnly: sourceMount.flags.readOnly || options.readOnly,
        noexec: sourceMount.flags.noexec,
        nodev: sourceMount.flags.nodev,
      }
      const driverRef = this.retainDriverAttachment(sourceMount.driver)
      sourceMount.driver.retainOpen(reg.rootInode)
      return this.attachChildMount(
        target.mount,
        target.inode.ino,
        driverRef,
        reg.rootInode,
        true,
        "bind",
        flags,
        joinPathComponents(parsed.components, true),
      )
    })
  }

  /**
   * Unmount by mount ID. Rejects with EBUSY while referenced unless `detach: true`.
   *
   * The mount leaves the namespace inside the serialized mutation; its driver is released after
   * it, as Linux's umount(2) drops the namespace lock before the final teardown and still waits
   * for that teardown to finish. Releasing waits for the driver's running calls, which for a host
   * directory can be host calls that never return, so it must not hold back every other mutation
   * in the engine. The returned promise still settles only once the driver is released.
   */
  async unmount(id: MountId, options?: UnmountOptions): Promise<void> {
    const detached = await this.detachMount(id, options)
    if (detached) await this.finalizeDetachedMount(detached)
  }

  /** Take mount `id` out of the namespace; returns it when nothing references it any more. */
  private detachMount(id: MountId, options?: UnmountOptions): Promise<MountNode | undefined> {
    return this.runSerializedMutation(async () => {
      const node = this.mounts.get(id)
      if (!node) throw new VfsErrnoError(Errno.ENOENT, "Unknown mount id")
      if (node.children.size > 0) {
        throw new VfsErrnoError(Errno.EBUSY, "Mount has active child mounts")
      }
      if (node.refCount > 0 && !options?.detach) {
        throw new VfsErrnoError(Errno.EBUSY, "Mount is busy (active open files or capabilities)")
      }
      // Fence new references until the store commits or we reopen the mount for retry.
      node.unmounting = true
      if (node.refCount === 0 && options?.beforeDriverRelease) {
        try {
          await commitBeforeDetach(options.beforeDriverRelease(), options.commitTimeoutMs)
        } catch (err) {
          node.unmounting = false
          throw err
        }
      }
      if (node.refCount > 0 && !options?.detach) {
        node.unmounting = false
        throw new VfsErrnoError(Errno.EBUSY, "Mount became busy during unmount")
      }
      node.detached = true
      if (node.parentMount && node.coveredInode !== undefined) {
        node.parentMount.children.delete(node.coveredInode)
        node.parentMount.refCount = Math.max(0, node.parentMount.refCount - 1)
        decrementCoveredCount(node.parentMount.driverRef.coveredInodes, node.coveredInode)
      }
      if (this.rootMount === node) this.rootMount = undefined
      this.mounts.delete(id)
      this.notifyNamespaceChange()
      this.detachedMounts.set(id, node)
      this.watches.invalidateMount(id, "reopened")
      if (node.refCount > 0) return undefined
      this.detachedMounts.delete(id)
      return node
    })
  }

  listMounts(): readonly MountInfo[] {
    return Array.from(this.mounts.values(), (node) => this.toMountInfo(node))
  }

  /** Internal lookup of the backing driver for an active mount ID. */
  getDriverForMount(id: MountId): FilesystemDriver | undefined {
    return this.mounts.get(id)?.driver
  }

  /** Obtain a mount-confined RootedFilesystem capability (Spec Sections 4.1, 12). */
  async openRoot(
    path: BytePath,
    options: RootOptions = {},
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
  ): Promise<VfsRootedFilesystem> {
    const root = this.requireRootMount()
    const resolved = await this.resolveExisting(encodeBytePath(path), {
      ...this.unconfinedPolicy(root, caller, true, cwd),
      allowMagicLinks: false,
      absoluteSymlinks: rootSymlinkPolicy(options),
    })
    return this.bindRoot(resolved, options, caller)
  }

  private async bindRoot(
    resolved: ExistingTarget,
    options: RootOptions,
    caller: CallerContext,
  ): Promise<VfsRootedFilesystem> {
    if (resolved.inode.kind !== NodeKinds.DIRECTORY) {
      throw new VfsErrnoError(Errno.ENOTDIR, "Root capability requires a directory")
    }
    const anchors = await retainAndVerifyRootDirectory({
      mount: resolved.mount,
      inode: resolved.inode.ino,
      binding: options.binding ?? "entry",
      caller,
      retainMountRef: (id) => this.retainMountRef(id),
      releaseMountRef: (id) => this.releaseMountRef(id),
    })
    const ownerToken = Symbol("vfs-root")
    const { handle, registration } = createRootedHandle(
      this.rootedHost(),
      this.toRootedMountView(resolved.mount),
      resolved.inode.ino,
      anchors,
      rootSymlinkPolicy(options),
      caller,
      ownerToken,
    )
    this.registeredRoots.set(handle, registration)
    if (anchors) this.entryBoundRoots.add(registration)
    return handle
  }

  /** Resolve a host lookup once, keeping the selected inode for any further reads. */
  lookupPath(path: Uint8Array) {
    return retryVanishedInode(() => this.lookupPathOnce(path))
  }

  private async lookupPathOnce(path: Uint8Array) {
    const caller = ROOT_CALLER
    const target = await this.resolveExisting(
      path,
      this.unconfinedPolicy(this.requireRootMount(), caller, false),
    )
    const { inode, mount } = target
    if (inode.kind === NodeKinds.DIRECTORY) {
      const root = await this.bindRoot(target, { binding: RootBinding.INODE }, caller)
      return { kind: NodeKinds.DIRECTORY, inode, mount, root } as const
    }
    if (inode.kind === NodeKinds.SYMLINK) {
      const link = await this.readResolvedLink(target, caller)
      return { kind: NodeKinds.SYMLINK, inode, link } as const
    }
    return { kind: "leaf", inode } as const
  }

  /** Resolve and stat across mounts (ordinary guest VFS traversal, crosses mounts). */
  async statPath(
    path: BytePath,
    options: { readonly follow?: boolean; readonly caller?: CallerContext } = {},
  ): Promise<PathStat> {
    const root = this.requireRootMount()
    const caller = options.caller ?? ROOT_CALLER
    const target = await this.resolveExisting(
      encodeBytePath(path),
      this.unconfinedPolicy(root, caller, options.follow ?? true),
    )
    return toPathStat(target.inode, target.entryVersion)
  }

  private hostOpsBridge(): EngineHostOpsBridge {
    return {
      requireRootMount: () => this.requireRootMount(),
      unconfinedPolicy: (r, c, f, cwd) => this.unconfinedPolicy(r, c, f, cwd),
      resolveExisting: (rawPath, policy) => this.resolveExisting(rawPath, policy),
      readResolvedLink: (target, caller) => this.readResolvedLink(target, caller),
      runSerializedMutation: (fn) => this.runSerializedMutation(fn),
      rollbackEpoch: () => this.rollbackSeq,
      emitMutationAndInvalidate: (ev) => this.emitMutationAndInvalidate(ev),
      retainMountRef: (id) => this.retainMountRef(id),
      releaseMountRef: (id) => this.releaseMountRef(id),
    }
  }

  /** Acquire a pinned executable revision lease under `caller` (default guest `1000:1000`). */
  acquireExecutableLease(
    path: BytePath,
    caller = DEFAULT_EXEC_CALLER,
    options?: AcquireExecutableOptions,
  ): Promise<VfsExecutableLease | undefined> {
    return acquireExecutableLeaseOp(this.hostOpsBridge(), path, caller, options)
  }

  /** Probe an executable path under `caller` without retaining an open lease. */
  probeExecutable(
    path: BytePath,
    caller = DEFAULT_EXEC_CALLER,
    options?: AcquireExecutableOptions,
  ): Promise<VfsExecutableProbe | undefined> {
    return probeExecutableOp(this.hostOpsBridge(), path, caller, options)
  }

  /** Linearized identity lookup for host binding without requiring `X_OK`. */
  statFileIdentity(path: BytePath): Promise<FileIdentityRevision | undefined> {
    return statFileIdentityOp(this.hostOpsBridge(), path)
  }

  /** Host `chmod` across the full page namespace under the serialized mutation lock. */
  chmodPath(path: BytePath, mode: number, caller: CallerContext = ROOT_CALLER): Promise<void> {
    return chmodPathOp(this.hostOpsBridge(), path, mode, caller)
  }

  /**
   * Read-only, bounded, no-follow `ROOT_CALLER` check that `path` is a regular file whose live
   * revision matches `expected` bytes (and optionally one of `ifRevisions`).
   */
  matchFileContent(
    path: BytePath,
    expected: Uint8Array,
    ifRevisions?: readonly FileRevisionMatchFilter[],
  ): Promise<MatchedFileContent> {
    return matchFileContentOp(this.hostOpsBridge(), path, expected, ifRevisions)
  }

  /** Resolve and stat across mounts while reporting whether all visited mounts are cacheable. */
  async statPathWithCacheability(
    path: BytePath,
    options: {
      readonly follow?: boolean
      readonly caller?: CallerContext
      readonly cwd?: RetainedDirRef
    } = {},
  ): Promise<
    | { readonly kind: "stat"; readonly stat: PathStat; readonly cacheable: boolean }
    | { readonly kind: "enoent"; readonly cacheable: boolean }
  > {
    const root = this.requireRootMount()
    const caller = options.caller ?? ROOT_CALLER
    let cacheable = true
    const onMountVisit = (kind: FilesystemDriver["kind"]): void => {
      if (kind !== DriverKind.TMPFS && kind !== DriverKind.DISKFS) cacheable = false
    }
    try {
      const target = await this.resolveExisting(encodeBytePath(path), {
        ...this.unconfinedPolicy(root, caller, options.follow ?? true, options.cwd),
        onMountVisit,
      })
      return { kind: "stat", stat: toPathStat(target.inode, target.entryVersion), cacheable }
    } catch (err) {
      if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) {
        return { kind: "enoent", cacheable }
      }
      throw err
    }
  }

  /** Open a single-revision stream for fused readFile without whole-file owner buffers (§10.2). */
  async openFusedReadStream(
    path: BytePath,
    maxBytes: number,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
  ): Promise<FusedReadStream> {
    const root = this.requireRootMount()
    return retryVanishedInode(async () => {
      const target = await this.resolveExisting(
        encodeBytePath(path),
        this.unconfinedPolicy(root, caller, true, cwd),
      )
      this.retainMountRef(target.mount.id)
      return openFusedRevisionStream(
        this.toRootedMountView(target.mount),
        target,
        maxBytes,
        caller,
        () => this.releaseMountRef(target.mount.id),
      )
    })
  }

  /** Read symlink target across mounts (ordinary guest VFS traversal). */
  async readlinkPath(
    path: BytePath,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
  ): Promise<Uint8Array> {
    const root = this.requireRootMount()
    return retryVanishedInode(async () => {
      const target = await this.resolveExisting(
        encodeBytePath(path),
        this.unconfinedPolicy(root, caller, false, cwd),
      )
      return this.readResolvedLink(target, caller)
    })
  }

  private async readResolvedLink({ mount, inode }: ExistingTarget, caller: CallerContext) {
    this.retainMountRef(mount.id)
    try {
      retainWalkedInode(mount.driver, inode.ino)
      try {
        return (await useWalkedInode(mount.driver.readlink(caller, inode.ino))).target
      } finally {
        mount.driver.releaseOpen(inode.ino)
      }
    } finally {
      await this.releaseMountRef(mount.id)
    }
  }

  private wrapParentRoot(
    res: {
      readonly mount: MountNode
      readonly parent: InodeRecord
      readonly leaf: Uint8Array
      readonly trailingSlash: boolean
    },
    caller: CallerContext,
    symlinkPolicy: RootSymlinkPolicy,
    label: string,
  ) {
    this.retainMountRef(res.mount.id)
    res.mount.driver.retainOpen(res.parent.ino)
    const { handle, registration } = createRootedHandle(
      this.rootedHost(),
      this.toRootedMountView(res.mount),
      res.parent.ino,
      undefined,
      symlinkPolicy,
      caller,
      Symbol(label),
    )
    this.registeredRoots.set(handle, registration)
    return {
      mountId: res.mount.id,
      parentRoot: handle,
      leaf: res.leaf,
      trailingSlash: res.trailingSlash,
    }
  }

  /** Resolve a pathname's parent directory across mounts and return a temporary rooted handle on it. */
  async openParentRootForPath(
    path: BytePath,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
  ) {
    const res = await this.resolveParentAndLeaf(
      encodeBytePath(path),
      this.unconfinedPolicy(this.requireRootMount(), caller, false, cwd),
    )
    return this.wrapParentRoot(res, caller, "in-root", "vfs-parent-root")
  }

  /** Open a file across mounts (ordinary guest VFS traversal, crosses mounts). */
  async openPath(
    path: BytePath,
    options: OpenOptions,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
  ): Promise<VfsOpenFile> {
    const root = this.requireRootMount()
    return this.openUnderPolicy(
      encodeBytePath(path),
      options,
      this.unconfinedPolicy(root, caller, !options.noFollow, cwd),
    )
  }

  /** Identity of the mounted filesystem root (`/`), or throws `ENOENT` if unmounted. */
  rootMountIdentity(): { readonly mountId: MountId; readonly rootIno: InodeId } {
    const root = this.requireRootMount()
    return { mountId: root.id, rootIno: root.rootInode }
  }

  private socketPolicy(caller: CallerContext, cwd: RetainedDirRef | undefined, confined: boolean) {
    return confined && cwd
      ? this.wasiOpsHost().policyFor(caller, true, cwd, false)
      : this.unconfinedPolicy(this.requireRootMount(), caller, true, cwd)
  }

  /**
   * Create a real `"socket"` inode at `rawPath` for AF_UNIX `bind()` (throws EADDRINUSE if exists).
   * Scope binds ask 0600 under umask (docs/unix-sockets.md); POSIX AF_UNIX bind asks 0777.
   */
  createSocketNode(
    rawPath: Uint8Array,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
    confined = false,
    requestedMode = 0o600,
  ): Promise<SocketNodeIdentity> {
    return this.createSpecialNode(NodeKinds.SOCKET, rawPath, caller, cwd, confined, requestedMode)
  }

  /** Create a FIFO inode at `rawPath` for POSIX `mkfifo` (throws EEXIST if the entry exists). */
  createFifoNode(
    rawPath: Uint8Array,
    caller: CallerContext,
    cwd: RetainedDirRef | undefined,
    confined: boolean,
    requestedMode: number,
  ): Promise<SocketNodeIdentity> {
    return this.createSpecialNode(NodeKinds.FIFO, rawPath, caller, cwd, confined, requestedMode)
  }

  private createSpecialNode(
    kind: SpecialNodeKind,
    rawPath: Uint8Array,
    caller: CallerContext,
    cwd: RetainedDirRef | undefined,
    confined: boolean,
    requestedMode: number,
  ): Promise<SocketNodeIdentity> {
    return this.runSerializedMutation(async () => {
      const res = await this.resolveParentAndLeaf(rawPath, this.socketPolicy(caller, cwd, confined))
      return createSpecialInodeInParent(
        kind,
        res.mount,
        res.parent,
        res.leaf,
        res.trailingSlash,
        caller,
        (event) => this.emitMutationAndInvalidate(event),
        requestedMode,
      )
    })
  }

  /** Resolve a pathname to an existing `"socket"` inode identity for AF_UNIX `connect()`. */
  async resolveSocketNode(
    rawPath: Uint8Array,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
    confined = false,
    accessMask = ACCESS_READ | ACCESS_WRITE,
  ): Promise<SocketNodeIdentity> {
    const target = await this.resolveExisting(rawPath, this.socketPolicy(caller, cwd, confined))
    return validateResolvedSocketTarget(target, caller, accessMask)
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
    )
    if (target.inode.kind !== NodeKinds.DIRECTORY) {
      throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory")
    }
    checkInodeAccess(caller, target.inode, ACCESS_EXEC, target.mount.flags)
    this.retainMountRef(target.mount.id)
    target.mount.driver.retainOpen(target.inode.ino)
    return { mountId: target.mount.id, dirIno: target.inode.ino }
  }

  /** Synchronously retain an additional reference to an already-retained directory (e.g. fork). */
  cloneRetainedDirectory(ref: RetainedDirRef): RetainedDirRef {
    const mount = this.mounts.get(ref.mountId) ?? this.detachedMounts.get(ref.mountId)
    if (!mount) throw new VfsErrnoError(Errno.ENOENT, "Directory mount released")
    this.retainMountRef(mount.id)
    mount.driver.retainOpen(ref.dirIno)
    return { mountId: ref.mountId, dirIno: ref.dirIno }
  }

  /** Release a directory reference retained by `retainDirectory()` or `cloneRetainedDirectory()`. */
  async releaseRetainedDirectory(ref: RetainedDirRef): Promise<void> {
    const mount = this.mounts.get(ref.mountId) ?? this.detachedMounts.get(ref.mountId)
    if (!mount) return
    mount.driver.releaseOpen(ref.dirIno)
    await this.releaseMountRef(ref.mountId)
  }

  /** True iff `(mountId, inode)` is the active root mount's root directory inode (`/`). */
  isRootDirectory(mountId: MountId, inode: InodeId): boolean {
    return this.rootMount?.id === mountId && this.rootMount.rootInode === inode
  }

  /** Reconstruct the current canonical absolute path of a retained `cwd` directory (throws ENOENT if unlinked). */
  async reconstructRetainedDirPath(
    ref: RetainedDirRef,
    caller: CallerContext = ROOT_CALLER,
  ): Promise<Uint8Array> {
    const mount = this.mounts.get(ref.mountId)
    if (!mount || mount.detached) {
      throw new VfsErrnoError(Errno.ENOENT, "Working directory mount is no longer mounted")
    }
    const stat = await mount.driver.getattr(caller, ref.dirIno)
    if (stat.nlink === 0n) {
      throw new VfsErrnoError(Errno.ENOENT, "Working directory has been unlinked")
    }
    return reconstructCanonicalDirPath(mount, ref.dirIno)
  }

  /** Sync every mounted filesystem. */
  async syncAll(): Promise<readonly SyncResult[]> {
    const results: SyncResult[] = []
    const seen = new Set<FilesystemDriver>()
    for (const mount of this.mounts.values()) {
      if (seen.has(mount.driver)) continue
      seen.add(mount.driver)
      const res = await mount.driver.sync(BigInt(Number.MAX_SAFE_INTEGER))
      results.push(res)
      if (res.kind === "durable") await this.emitWatchDurable(mount.driver, res)
    }
    return results
  }

  /** Notify durable commit receipt to watchers in strict publication order. */
  async notifyDurableCommit(volumeId: VolumeId, receipt: CommitReceipt): Promise<void> {
    const seen = new Set<FilesystemDriver>()
    for (const mount of this.mounts.values()) {
      if (mount.driver.volumeId !== volumeId || seen.has(mount.driver)) continue
      seen.add(mount.driver)
      await this.emitWatchDurable(mount.driver, receipt)
    }
  }

  /** Execute an atomic rooted publish/retire operation inside the serialized mutation queue. */
  async runRootedPublish<T>(
    rooted: VfsRootedFilesystem,
    path: BytePath,
    options: { readonly followFinalSymlink: boolean; readonly requireParentWrite?: boolean },
    fn: (ctx: RootedPublishContext) => Promise<T>,
  ): Promise<T> {
    const reg = this.resolveRegisteredRoot(rooted)
    return this.runSerializedMutation(async () => {
      await reg.assertLive()
      const mount = this.requireActiveMount(reg.mountId)
      if (mount.flags.readOnly) throw new VfsErrnoError(Errno.EROFS, "Mount is read-only")
      const policy = this.confinedPolicy(
        mount,
        reg.rootInode,
        reg.caller,
        true,
        reg.absoluteSymlinks,
      )
      const initial = await this.resolveParentAndLeaf(encodeBytePath(path), policy)
      const target = options.followFinalSymlink
        ? await followPublishFinalSymlinks(
            { ...initial, driver: initial.mount.driver },
            reg.caller,
            reg.absoluteSymlinks,
            async (cur, nextPath) => {
              const res = await this.resolveParentAndLeaf(nextPath, {
                ...policy,
                startMount: cur.mount,
                startDir: cur.parent.ino,
              })
              return { ...res, driver: res.mount.driver }
            },
          )
        : initial
      if (options.requireParentWrite !== false) {
        checkInodeAccess(reg.caller, target.parent, ACCESS_WRITE | ACCESS_EXEC, target.mount.flags)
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
      })
      await this.revalidateEntryBoundRoots(mount.driver)
      return result
    })
  }

  private emitWatchDurable(driver: FilesystemDriver, receipt: CommitReceipt): Promise<void> {
    return this.runSerializedMutation(async () => {
      this.watches.emitDurableForDriver(driver, receipt)
    })
  }

  private resolveRegisteredRoot(handle: VfsRootedFilesystem): RootedRegistration {
    const reg = this.registeredRoots.get(handle)
    if (!reg) throw new VfsErrnoError(Errno.EINVAL, "Unrecognized rooted filesystem capability")
    return reg
  }

  private revalidateEntryBoundRoots(driver: FilesystemDriver): Promise<void> {
    return revalidateEntryRootsForDriver(this.entryBoundRoots, this.mounts, this.watches, driver)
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
    }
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
        const mount = this.requireActiveMount(mountId)
        return this.resolveExisting(
          rawPath,
          this.confinedPolicy(mount, rootInode, caller, followFinal, absoluteSymlinks),
        )
      },
      resolveRootedParent: async (mountId, rootInode, rawPath, absoluteSymlinks, caller) => {
        const mount = this.requireActiveMount(mountId)
        const res = await this.resolveParentAndLeaf(
          rawPath,
          this.confinedPolicy(mount, rootInode, caller, true, absoluteSymlinks),
        )
        return {
          mountId: res.mount.id,
          parent: res.parent,
          leaf: res.leaf,
          trailingSlash: res.trailingSlash,
          linkChainTag: compactLinkChainTag(res.linkChainTag),
        }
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
        const mount = this.requireActiveMount(mountId)
        return this.openUnderPolicy(
          rawPath,
          options,
          this.confinedPolicy(mount, rootInode, caller, !options.noFollow, absoluteSymlinks),
          assertLive,
        )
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
          await assertLive()
          const mount = this.requireActiveMount(mountId)
          await this.resolveExisting(rawPath, {
            ...this.confinedPolicy(mount, rootInode, caller, true, absoluteSymlinks),
            createMissingDirsMode: mode,
          })
        })
      },
      retainMountRef: (mountId) => this.retainMountRef(mountId),
      releaseMountRef: (mountId) => this.releaseMountRef(mountId),
    }
  }

  private unconfinedPolicy(
    root: MountNode,
    caller: CallerContext,
    followFinal: boolean,
    cwd?: RetainedDirRef,
  ): ResolvePolicy {
    let startMount = root
    let startDir = root.rootInode
    if (cwd) {
      const m = this.mounts.get(cwd.mountId) ?? this.detachedMounts.get(cwd.mountId)
      if (!m) throw new VfsErrnoError(Errno.ENOENT, "Working directory mount released")
      startMount = m
      startDir = cwd.dirIno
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
    }
  }

  private confinedPolicy(
    mount: MountNode,
    rootInode: InodeId,
    caller: CallerContext,
    followFinal: boolean,
    absoluteSymlinks: ResolvePolicy["absoluteSymlinks"],
    confineToMount = true,
  ): ResolvePolicy {
    return {
      caller,
      startMount: mount,
      startDir: rootInode,
      rootMount: mount,
      rootDir: rootInode,
      followFinal,
      allowMissingLeaf: false,
      confineToMount,
      allowMagicLinks: false,
      absoluteSymlinks,
    }
  }

  private retainDriverAttachment(driver: FilesystemDriver): DriverAttachment {
    let attachment = this.driverAttachments.get(driver)
    if (attachment?.released) {
      throw new VfsErrnoError(Errno.EBUSY, "Driver release has started. Mount a fresh driver")
    }
    if (!attachment) {
      const unsubRollback = driver.onRollback?.(() => {
        this.rollbackSeq++
      })
      attachment = {
        fsId: `fs-${this.nextFsSeq++}`,
        driver,
        coveredInodes: new Map(),
        refCount: 0,
        released: false,
        ...(unsubRollback ? { unsubRollback } : {}),
      }
      this.driverAttachments.set(driver, attachment)
    }
    attachment.refCount++
    return attachment
  }

  private async releaseDriverAttachment(attachment: DriverAttachment): Promise<void> {
    attachment.refCount = Math.max(0, attachment.refCount - 1)
    if (attachment.refCount > 0 || attachment.released) return
    attachment.released = true
    attachment.unsubRollback?.()
    await attachment.driver.release()
  }

  private mountRoot(driver: FilesystemDriver, type: MountType, flags: MountFlags): MountInfo {
    if (this.rootMount) throw new VfsErrnoError(Errno.EBUSY, "Root filesystem is already mounted")
    const mountKey = this.nextMountSeq++
    const id = `mnt-${mountKey}`
    const driverRef = this.retainDriverAttachment(driver)
    const node: MountNode = {
      id,
      mountKey,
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
    }
    this.rootMount = node
    this.mounts.set(id, node)
    this.notifyNamespaceChange()
    return this.toMountInfo(node)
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
    const mountKey = this.nextMountSeq++
    const id = `mnt-${mountKey}`
    const node: MountNode = {
      id,
      mountKey,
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
    }
    parentMount.children.set(coveredInode, node)
    parentMount.refCount++
    incrementCoveredCount(parentMount.driverRef.coveredInodes, coveredInode)
    this.mounts.set(id, node)
    this.notifyNamespaceChange()
    return this.toMountInfo(node)
  }

  private requireRootMount(): MountNode {
    if (!this.rootMount) throw new VfsErrnoError(Errno.ENOENT, "No root filesystem mounted")
    return this.rootMount
  }

  private requireActiveMount(id: MountId): MountNode {
    const mount = this.mounts.get(id)
    if (!mount || mount.detached || mount.unmounting) {
      throw new VfsErrnoError(
        mount?.unmounting ? Errno.EBUSY : Errno.ESTALE,
        "Mount is no longer active",
      )
    }
    return mount
  }

  private toRootedMountView(mount: MountNode) {
    return {
      id: mount.id,
      driver: mount.driver,
      flags: mount.flags,
      get detached() {
        return mount.detached
      },
      coveredBackingDirs: mount.driverRef.coveredInodes,
      hasViewChildMount: (ino: InodeId) => mount.children.has(ino),
    }
  }

  private toMountInfo(node: MountNode): MountInfo {
    return {
      id: node.id,
      at: new Uint8Array(node.mountPath),
      type: node.type,
      readOnly: node.flags.readOnly,
      volume: node.driver.volumeId,
    }
  }

  private retainMountRef(mountId: MountId): void {
    const mount = this.mounts.get(mountId) ?? this.detachedMounts.get(mountId)
    if (!mount) throw new VfsErrnoError(Errno.ESTALE, "Mount is no longer active")
    if (mount.unmounting) throw new VfsErrnoError(Errno.EBUSY, "Mount is unmounting")
    mount.refCount++
  }

  private async releaseMountRef(mountId: MountId): Promise<void> {
    const mount = this.mounts.get(mountId) ?? this.detachedMounts.get(mountId)
    if (!mount) return
    mount.refCount = Math.max(0, mount.refCount - 1)
    if (!mount.detached || mount.refCount > 0) return
    this.detachedMounts.delete(mountId)
    await this.finalizeDetachedMount(mount)
  }

  private async finalizeDetachedMount(mount: MountNode): Promise<void> {
    if (mount.retainsRootInode) {
      mount.driver.releaseOpen(mount.rootInode)
    }
    await this.releaseDriverAttachment(mount.driverRef)
  }

  private async resolveExisting(
    rawPath: Uint8Array,
    policy: ResolvePolicy,
    parsed?: ParsedBytePath,
  ): Promise<ExistingTarget> {
    const res = await this.resolveUnified(rawPath, { ...policy, allowMissingLeaf: false }, parsed)
    if (res.kind === "missing") throw new VfsErrnoError(Errno.ENOENT, "Path does not exist")
    return res
  }

  /**
   * Single canonical pathname walker shared by stat, open, O_CREAT, mutations, and mkdir -p.
   * Crosses stacked mounts cleanly and preserves accurate entry & symlink-chain bindings.
   */
  private resolveUnified(
    rawPath: Uint8Array,
    policy: ResolvePolicy,
    parsed?: ParsedBytePath,
  ): Promise<UnifiedResolveResult> {
    return retryVanishedInode(() => this.resolveUnifiedOnce(rawPath, policy, parsed))
  }

  private async resolveUnifiedOnce(
    rawPath: Uint8Array,
    policy: ResolvePolicy,
    prepared?: ParsedBytePath,
  ): Promise<UnifiedResolveResult> {
    const parsed = prepared ?? parseBytePath(rawPath)
    const curMount = parsed.absolute ? policy.rootMount : policy.startMount
    policy.onMountVisit?.(curMount.driver.kind)
    const curInode = parsed.absolute ? policy.rootDir : policy.startDir
    const curRecord = await curMount.driver.getattr(policy.caller, curInode)
    const curEntryVersion = await computeEntryVersionForDir(curMount, curInode, policy.caller)
    return this.walkComponents(
      curMount,
      curInode,
      curRecord,
      curEntryVersion,
      Array.from(parsed.components),
      parsed.trailingSlash,
      policy,
    )
  }

  private async walkComponents(
    startMount: MountNode,
    startInode: InodeId,
    startRecord: InodeRecord,
    startEntryVersion: string,
    queue: Uint8Array[],
    trailingSlash: boolean,
    policy: ResolvePolicy,
  ): Promise<UnifiedResolveResult> {
    let curMount = startMount
    let curInode = startInode
    let curRecord = startRecord
    let curEntryVersion = startEntryVersion
    let requireFinalDir = trailingSlash
    let symlinksFollowed = 0
    let linkChainTag = ""
    let virtualDepth = 0
    let missing: Extract<UnifiedResolveResult, { kind: "missing" }> | undefined

    while (queue.length > 0) {
      const comp = queue.shift()!
      const isLast = queue.length === 0
      if (virtualDepth > 0) {
        virtualDepth = walkVirtualDirectory(comp, virtualDepth)
        continue
      }
      if (curRecord.kind !== NodeKinds.DIRECTORY) {
        throw new VfsErrnoError(Errno.ENOTDIR, "Path component parent is not a directory")
      }
      checkInodeAccess(policy.caller, curRecord, ACCESS_EXEC, curMount.flags)
      if (isDot(comp)) continue
      if (isDotDot(comp)) {
        const climbed = await this.stepDotDot(curMount, curInode, policy)
        curMount = climbed.mount
        policy.onMountVisit?.(curMount.driver.kind)
        curInode = climbed.inode
        curRecord = await curMount.driver.getattr(policy.caller, curInode)
        curEntryVersion = await computeEntryVersionForDir(curMount, curInode, policy.caller)
        continue
      }

      const found = await curMount.driver.lookup(policy.caller, curInode, comp)
      if (!found && policy.dryRunCreateDirs) {
        assertDirectoryCreatable(policy.caller, curRecord, comp, curMount.flags)
        missing = {
          kind: "missing",
          mount: curMount,
          parent: curRecord,
          leaf: comp,
          linkChainTag,
          trailingSlash: requireFinalDir,
        }
        virtualDepth = 1
        continue
      }
      if (!found) {
        if (policy.createMissingDirsMode !== undefined) {
          const created = await createIntermediateDirectory({
            mountId: curMount.id,
            driver: curMount.driver,
            flags: curMount.flags,
            parent: curRecord,
            name: comp,
            mode: policy.createMissingDirsMode,
            caller: policy.caller,
            emitMutation: (ev) => this.emitMutationAndInvalidate(ev),
          })
          curInode = created.inode.ino
          curRecord = created.inode
          curEntryVersion = created.entryVersion
          continue
        }
        if (isLast && policy.allowMissingLeaf) {
          validateEntryName(comp)
          return {
            kind: "missing",
            mount: curMount,
            parent: curRecord,
            leaf: comp,
            linkChainTag,
            trailingSlash: requireFinalDir,
          }
        }
        throw new VfsErrnoError(Errno.ENOENT, "Path does not exist")
      }

      const shouldFollow =
        found.inode.kind === NodeKinds.SYMLINK && (!isLast || policy.followFinal || requireFinalDir)
      if (shouldFollow) {
        symlinksFollowed++
        if (symlinksFollowed > SYMLOOP_MAX) {
          throw new VfsErrnoError(Errno.ELOOP, "Too many levels of symbolic links")
        }
        linkChainTag += `>${found.entryVersion}`
        const stepped = await this.followSymlinkStep(
          curMount,
          curInode,
          found.inode.ino,
          isLast,
          queue,
          policy,
        )
        curMount = stepped.mount
        policy.onMountVisit?.(curMount.driver.kind)
        curInode = stepped.inode
        curRecord = stepped.record
        curEntryVersion = stepped.entryVersion
        if (stepped.requireDir) requireFinalDir = true
        continue
      }

      const crossed = await traverseMountedChildren(
        curMount,
        found.inode,
        found.entryVersion,
        policy.caller,
        policy.confineToMount,
        policy.onMountVisit,
      )
      if (
        (policy.createMissingDirsMode !== undefined || policy.checkDirectoryComponents) &&
        crossed.inode.kind !== NodeKinds.DIRECTORY
      ) {
        throw new VfsErrnoError(Errno.EEXIST, "Component exists and is not a directory")
      }
      if (isLast) policy.onFinalParent?.(curMount, curInode, comp)
      curMount = crossed.mount
      curInode = crossed.inode.ino
      curRecord = crossed.inode
      curEntryVersion = crossed.entryVersion
    }

    if (virtualDepth > 0) return missing!
    if (requireFinalDir && curRecord.kind !== NodeKinds.DIRECTORY) {
      throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash requires a directory")
    }
    return {
      kind: "existing",
      mount: curMount,
      inode: curRecord,
      entryVersion: `${curEntryVersion}${compactLinkChainTag(linkChainTag)}`,
      linkChainTag,
      trailingSlash: requireFinalDir,
    }
  }

  private async followSymlinkStep(
    curMount: MountNode,
    curDir: InodeId,
    symlinkIno: InodeId,
    isLast: boolean,
    queue: Uint8Array[],
    policy: ResolvePolicy,
  ): Promise<{
    readonly mount: MountNode
    readonly inode: InodeId
    readonly record: InodeRecord
    readonly entryVersion: string
    readonly requireDir: boolean
  }> {
    // A link retargeted after the walk found it is freed; walk the path again to follow the new one.
    const link = await useWalkedInode(curMount.driver.readlink(policy.caller, symlinkIno))
    if (link.magicLink) rejectMagicSymlink(policy)
    const { nextMount, nextInode, trailingSlash } = applySymlinkTarget(
      link.target,
      curMount,
      curDir,
      policy.rootMount,
      policy.rootDir,
      policy.absoluteSymlinks,
      queue,
    )
    const record = await nextMount.driver.getattr(policy.caller, nextInode)
    const entryVersion = await computeEntryVersionForDir(nextMount, nextInode, policy.caller)
    return {
      mount: nextMount,
      inode: nextInode,
      record,
      entryVersion,
      requireDir: isLast && trailingSlash,
    }
  }

  private stepDotDot(
    mount: MountNode,
    inode: InodeId,
    policy: ResolvePolicy,
  ): Promise<{ readonly mount: MountNode; readonly inode: InodeId }> {
    return stepMountDotDot(
      mount,
      inode,
      policy.rootMount,
      policy.rootDir,
      policy.confineToMount,
      policy.rejectDotDotEscape,
    )
  }

  private resolveParentAndLeaf(
    rawPath: Uint8Array,
    policy: ResolvePolicy,
  ): Promise<{
    readonly mount: MountNode
    readonly parent: InodeRecord
    readonly leaf: Uint8Array
    readonly trailingSlash: boolean
    readonly linkChainTag: string
  }> {
    return resolveParentAndLeafTarget({
      rawPath,
      rootMount: policy.rootMount,
      rootDir: policy.rootDir,
      startMount: policy.startMount,
      startDir: policy.startDir,
      caller: policy.caller,
      resolveExistingParent: (parentBytes) =>
        this.resolveExisting(parentBytes, { ...policy, followFinal: true }),
    })
  }

  private async openUnderPolicy(
    rawPath: Uint8Array,
    options: OpenOptions,
    policy: ResolvePolicy,
    assertLive?: () => Promise<void>,
  ): Promise<VfsOpenFile> {
    // O_CREAT walks under the mutation chain, where no rename or unlink can free its target.
    const opened = options.create
      ? await this.runSerializedMutation(() => this.openInner(rawPath, options, policy, assertLive))
      : await retryVanishedInode(() => this.openInner(rawPath, options, policy, assertLive))
    if (!opened.pendingTruncate) return opened.file
    return this.truncateOpened(opened.file, opened.pendingTruncate, assertLive)
  }

  /**
   * Empty the regular file an `O_TRUNC` open reached, whatever its access mode, as Linux's
   * `do_open` does; the open already checked write permission. A failed truncation closes `file`,
   * which never became a descriptor, so the caller's record locks stay.
   */
  private async truncateOpened(
    file: VfsOpenFile,
    target: OpenTruncation,
    assertLive?: () => Promise<void>,
  ): Promise<VfsOpenFile> {
    const { mount, inode, caller } = target
    try {
      await this.inodeWrites.run(mount.driverRef.fsId, inode.ino, () =>
        this.runSerializedMutation(async () => {
          if (assertLive) await assertLive()
          const applied = await mount.driver.apply(caller, {
            kind: MutationKind.TRUNCATE,
            inode: inode.ino,
            size: 0n,
          })
          await this.emitMutationAndInvalidate({
            mountId: mount.id,
            driver: mount.driver,
            mutation: applied.mutationSeq,
            kind: WatchChangeKind.MODIFY,
            entryKind: "file",
            file: inode.fileIdentity,
            inode: inode.ino,
          })
        }),
      )
    } catch (err) {
      await file.close({ skipPosixRelease: true }).catch(() => {})
      throw err
    }
    return file
  }

  private async openInner(
    rawPath: Uint8Array,
    options: OpenOptions,
    policy: ResolvePolicy,
    assertLive?: () => Promise<void>,
  ): Promise<{
    readonly file: VfsOpenFile
    readonly pendingTruncate?: OpenTruncation
  }> {
    // Revalidate rooted capability liveness inside the commit turn BEFORE any open or truncate.
    if (assertLive) await assertLive()
    const resolved = options.create
      ? await this.resolveOrCreateTarget(rawPath, options, policy, assertLive)
      : {
          target: await this.resolveExisting(rawPath, {
            ...policy,
            followFinal: !options.noFollow,
          }),
          createdNow: false,
        }
    const { target, createdNow } = resolved
    validateOpenTarget({
      inode: target.inode,
      mountFlags: target.mount.flags,
      createdNow,
      options,
      caller: policy.caller,
    })
    // Pin mount and inode refs BEFORE awaiting async getattr or serialized O_TRUNC.
    this.retainMountRef(target.mount.id)
    let inodeRetained = false
    let admission: DescriptionAdmission | undefined
    try {
      retainWalkedInode(target.mount.driver, target.inode.ino)
      inodeRetained = true
      if (!options.create) {
        await useWalkedInode(target.mount.driver.getattr(policy.caller, target.inode.ino))
      }
      admission = admitDriverDescription(
        target.mount.driver,
        policy.caller,
        target.inode.ino,
        options,
      )
      if (admission) await admission.admitted
    } catch (err) {
      if (inodeRetained) target.mount.driver.releaseOpen(target.inode.ino)
      await this.releaseMountRef(target.mount.id)
      throw err
    }

    const shared = buildSharedOfdState(
      this.nextOfdId++,
      target.mount,
      target.inode,
      options,
      admission?.access,
    )
    const file = createOpenFileHandle(this.ofdHost(), shared, policy.caller)
    const needsTruncate = Boolean(
      options.truncate && target.inode.kind === NodeKinds.FILE && !createdNow,
    )
    return needsTruncate
      ? {
          file,
          pendingTruncate: { mount: target.mount, inode: target.inode, caller: policy.caller },
        }
      : { file }
  }

  private resolveOrCreateTarget(
    rawPath: Uint8Array,
    options: OpenOptions,
    policy: ResolvePolicy,
    assertLive?: () => Promise<void>,
  ): Promise<{ readonly target: ExistingTarget; readonly createdNow: boolean }> {
    return resolveOrCreateOpenTarget({
      rawPath,
      options,
      policy,
      assertLive,
      resolveUnified: (p, pol) => this.resolveUnified(p, pol),
      emitMutation: (ev) => this.emitMutationAndInvalidate(ev),
    })
  }

  /** Internal engine bridge for companion WASI directory-relative operations. */
  wasiOpsHost(): WasiEngineHost {
    const policyFor: WasiEngineHost["policyFor"] = (caller, followFinal, cwd, rooted = true) => {
      if (!rooted && cwd) {
        const mount = this.mounts.get(cwd.mountId) ?? this.detachedMounts.get(cwd.mountId)
        if (!mount) throw new VfsErrnoError(Errno.ENOENT, "Directory mount released")
        return {
          ...this.confinedPolicy(mount, cwd.dirIno, caller, followFinal, "reject-eperm", false),
          rejectDotDotEscape: true,
        }
      }
      return this.unconfinedPolicy(this.requireRootMount(), caller, followFinal, cwd)
    }
    return {
      resolve: (rawPath, policy) => this.resolveUnified(rawPath, policy),
      openUnder: (rawPath, options, policy) => this.openUnderPolicy(rawPath, options, policy),
      policyFor,
      getMount: (mountId) => this.mounts.get(mountId) ?? this.detachedMounts.get(mountId),
      retainMountRef: (mountId) => this.retainMountRef(mountId),
      releaseMountRef: (mountId) => this.releaseMountRef(mountId),
      createOfd: (mount, inode, options, caller, description) =>
        createOpenFileHandle(
          this.ofdHost(),
          buildSharedOfdState(this.nextOfdId++, mount, inode, options, description),
          caller,
        ),
      emitMutation: (ev) => this.emitMutationAndInvalidate(ev),
      runMutation: (fn) => this.runSerializedMutation(fn),
      truncateOpened: (file, target) => this.truncateOpened(file, target),
      openParentRoot: async (rawPath, caller, cwd, rooted = true) => {
        if (rooted || !cwd) return this.openParentRootForPath(rawPath, caller, cwd)
        const res = await this.resolveParentAndLeaf(rawPath, policyFor(caller, false, cwd, false))
        return this.wrapParentRoot(res, caller, "reject", "vfs-wasi-parent")
      },
    }
  }
}
