import {
  encodeBytePath,
  isDot,
  isDotDot,
  joinPathComponents,
  parseBytePath,
  validateEntryName,
} from "./bytes.js";
import { DevfsDriver, type DevfsPtyHandle } from "./devfs.js";
import { Errno, VfsErrnoError } from "./errno.js";
import { VfsLockManager } from "./locks.js";
import { createOpenFileHandle, toPathStat, type SharedOfdState, type VfsOpenFile } from "./ofd.js";
import {
  ACCESS_EXEC,
  ACCESS_READ,
  ACCESS_WRITE,
  checkInodeAccess,
  computeCreationAttributes,
} from "./permissions.js";
import { ProcfsDriver } from "./procfs.js";
import {
  createRootedHandle,
  type EntryAnchor,
  type RootedHost,
  type VfsRootedFilesystem,
} from "./rooted.js";
import { TmpfsBudget, TmpfsDriver } from "./tmpfs.js";
import {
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
  type SyncResult,
  type VolumeId,
} from "./types.js";
import { VfsWatchManager } from "./watch.js";

interface MountNode {
  readonly id: MountId;
  readonly type: MountType;
  readonly driver: FilesystemDriver;
  readonly rootInode: InodeId;
  readonly flags: MountFlags;
  readonly mountPath: Uint8Array;
  readonly parentMount: MountNode | undefined;
  readonly coveredInode: InodeId | undefined;
  readonly children: Map<InodeId, MountNode>;
  detached: boolean;
  refCount: number;
}

interface ResolvedTarget {
  readonly mount: MountNode;
  readonly inode: InodeRecord;
  readonly entryVersion: string;
}

interface ResolvePolicy {
  readonly caller: CallerContext;
  readonly startMount: MountNode;
  readonly startDir: InodeId;
  readonly rootMount: MountNode;
  readonly rootDir: InodeId;
  readonly followFinal: boolean;
  readonly confineToMount: boolean;
  readonly allowMagicLinks: boolean;
  readonly absoluteSymlinks: "in-root" | "reject";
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

/**
 * Authoritative single-owner VFS engine (Spec Sections 3, 4, 12).
 * Owns the mount tree, covered-dentry traversal, permission checks, OFDs,
 * three-class advisory locks, rooted capabilities, and recursive watches.
 */
export class VfsEngine {
  readonly tmpfsBudget: TmpfsBudget;
  readonly locks: VfsLockManager;
  readonly watches: VfsWatchManager;

  private readonly mounts = new Map<MountId, MountNode>();
  private readonly detachedMounts = new Map<MountId, MountNode>();
  private rootMount: MountNode | undefined;
  private nextMountSeq = 1;
  private nextOfdId = 1n;

  constructor(options: VfsEngineOptions = {}) {
    this.tmpfsBudget = options.tmpfsBudget ?? new TmpfsBudget();
    this.locks = options.locks ?? new VfsLockManager();
    this.watches = options.watches ?? new VfsWatchManager();
  }

  /** Mount a filesystem driver at `at` (root `/` must be mounted first). */
  async mount(
    options: MountDriverOptions,
    caller: CallerContext = ROOT_CALLER,
  ): Promise<MountInfo> {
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
    if (options.createMountPoint) {
      await this.mkdirRecursiveAt(root, root.rootInode, parsed.components, 0o755, caller);
    }
    const target = await this.resolveInternal(rawPath, this.unconfinedPolicy(root, caller, true));
    if (target.inode.kind !== "directory") {
      throw new VfsErrnoError(Errno.ENOTDIR, "Mount point must be a directory");
    }
    if (target.mount.children.has(target.inode.ino)) {
      throw new VfsErrnoError(Errno.EBUSY, "Directory already has a child mount");
    }
    return this.attachChildMount(
      target.mount,
      target.inode.ino,
      options.driver,
      options.driver.rootInode,
      mountType,
      flags,
      joinPathComponents(parsed.components, true),
    );
  }

  /** Create a bind mount referencing an existing directory capability (Spec Section 3.1). */
  async bindMount(
    source: VfsRootedFilesystem,
    at: BytePath,
    options: { readonly readOnly: boolean; readonly createMountPoint?: boolean },
    caller: CallerContext = ROOT_CALLER,
  ): Promise<MountInfo> {
    const sourceMount = this.mounts.get(source.mountId);
    if (!sourceMount || sourceMount.detached) {
      throw new VfsErrnoError(Errno.ESTALE, "Bind source mount is no longer active");
    }
    const rawPath = encodeBytePath(at);
    const parsed = parseBytePath(rawPath);
    if (!parsed.absolute || parsed.components.length === 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Bind mount target must be a non-root absolute path");
    }
    const root = this.requireRootMount();
    if (options.createMountPoint) {
      await this.mkdirRecursiveAt(root, root.rootInode, parsed.components, 0o755, caller);
    }
    const target = await this.resolveInternal(rawPath, this.unconfinedPolicy(root, caller, true));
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
    return this.attachChildMount(
      target.mount,
      target.inode.ino,
      sourceMount.driver,
      source.rootInode,
      "bind",
      flags,
      joinPathComponents(parsed.components, true),
    );
  }

  /** Unmount by mount ID. Rejects with EBUSY while referenced unless `detach: true`. */
  async unmount(id: MountId, options?: { readonly detach?: boolean }): Promise<void> {
    const node = this.mounts.get(id);
    if (!node) throw new VfsErrnoError(Errno.ENOENT, "Unknown mount id");
    if (node.children.size > 0) {
      throw new VfsErrnoError(Errno.EBUSY, "Mount has active child mounts");
    }
    if (node.refCount > 0 && !options?.detach) {
      throw new VfsErrnoError(Errno.EBUSY, "Mount is busy (active open files or capabilities)");
    }
    node.detached = true;
    if (node.parentMount && node.coveredInode !== undefined) {
      node.parentMount.children.delete(node.coveredInode);
      node.parentMount.refCount = Math.max(0, node.parentMount.refCount - 1);
    }
    if (this.rootMount === node) this.rootMount = undefined;
    this.mounts.delete(id);
    this.watches.invalidate(id, "reopened");
    if (node.refCount > 0) {
      this.detachedMounts.set(id, node);
      return;
    }
    if (node.type !== "bind") await node.driver.release();
  }

  listMounts(): readonly MountInfo[] {
    return Array.from(this.mounts.values(), (node) => this.toMountInfo(node));
  }

  /** Boot standard ephemeral layout: tmpfs /, /tmp (01777), /run (0755), /proc, /dev. */
  async mountDefaultEphemeral(options?: {
    readonly procfs?: ProcfsDriver;
    readonly devfs?: DevfsDriver;
  }): Promise<void> {
    await this.mount({
      at: "/",
      driver: new TmpfsDriver({ budget: this.tmpfsBudget, rootMode: 0o755, devId: 1n }),
    });
    await this.mount({
      at: "/tmp",
      driver: new TmpfsDriver({ budget: this.tmpfsBudget, rootMode: 0o1777, devId: 2n }),
      createMountPoint: true,
    });
    await this.mount({
      at: "/run",
      driver: new TmpfsDriver({ budget: this.tmpfsBudget, rootMode: 0o755, devId: 3n }),
      createMountPoint: true,
    });
    if (options?.procfs) {
      await this.mount({ at: "/proc", driver: options.procfs, createMountPoint: true });
    }
    if (options?.devfs) {
      await this.mount({ at: "/dev", driver: options.devfs, createMountPoint: true });
    }
  }

  /** Obtain a mount-confined RootedFilesystem capability (Spec Sections 4.1, 12). */
  async openRoot(
    path: BytePath,
    options: RootOptions = {},
    caller: CallerContext = ROOT_CALLER,
  ): Promise<VfsRootedFilesystem> {
    const root = this.requireRootMount();
    const resolved = await this.resolveInternal(encodeBytePath(path), {
      ...this.unconfinedPolicy(root, caller, true),
      allowMagicLinks: false,
      absoluteSymlinks: options.absoluteSymlinks ?? "in-root",
    });
    if (resolved.inode.kind !== "directory") {
      throw new VfsErrnoError(Errno.ENOTDIR, "Root capability requires a directory");
    }
    const binding = options.binding ?? "entry";
    const anchors =
      binding === "entry"
        ? await this.captureAncestorAnchors(resolved.mount, resolved.inode.ino, caller)
        : undefined;
    resolved.mount.refCount++;
    resolved.mount.driver.retainOpen(resolved.inode.ino);
    return createRootedHandle(
      this.rootedHost(),
      {
        id: resolved.mount.id,
        driver: resolved.mount.driver,
        flags: resolved.mount.flags,
        get detached() {
          return resolved.mount.detached;
        },
        hasChildMount: (ino) => resolved.mount.children.has(ino),
      },
      resolved.inode.ino,
      anchors,
      options.absoluteSymlinks ?? "in-root",
      caller,
    );
  }

  /** Resolve and stat across mounts (ordinary guest VFS traversal, crosses mounts). */
  async statPath(
    path: BytePath,
    options: { readonly follow?: boolean; readonly caller?: CallerContext } = {},
  ): Promise<PathStat> {
    const root = this.requireRootMount();
    const caller = options.caller ?? ROOT_CALLER;
    const target = await this.resolveInternal(
      encodeBytePath(path),
      this.unconfinedPolicy(root, caller, options.follow ?? true),
    );
    return toPathStat(target.inode, target.entryVersion);
  }

  /** Open a file across mounts (ordinary guest VFS traversal, crosses mounts). */
  async openPath(
    path: BytePath,
    options: OpenOptions,
    caller: CallerContext = ROOT_CALLER,
  ): Promise<VfsOpenFile> {
    const root = this.requireRootMount();
    return this.openUnderPolicy(
      encodeBytePath(path),
      options,
      this.unconfinedPolicy(root, caller, !options.noFollow),
    );
  }

  /** Execute check on a pathname (enforces noexec and execute bits centrally, §3.1). */
  async checkExecutable(path: BytePath, caller: CallerContext = ROOT_CALLER): Promise<PathStat> {
    const root = this.requireRootMount();
    const target = await this.resolveInternal(
      encodeBytePath(path),
      this.unconfinedPolicy(root, caller, true),
    );
    if (target.inode.kind !== "file") throw new VfsErrnoError(Errno.EACCES, "Not a regular file");
    checkInodeAccess(caller, target.inode, ACCESS_EXEC, target.mount.flags);
    return toPathStat(target.inode, target.entryVersion);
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
      if (res.kind === "durable") this.watches.emitDurable(mount.id, res);
    }
    return results;
  }

  /** Notify durable commit receipt to watchers on matching mounts. */
  notifyDurableCommit(volumeId: VolumeId, receipt: CommitReceipt): void {
    for (const mount of this.mounts.values()) {
      if (mount.driver.volumeId === volumeId) {
        this.watches.emitDurable(mount.id, receipt);
      }
    }
  }

  private rootedHost(): RootedHost {
    return {
      watches: this.watches,
      resolveRooted: async (mountId, rootInode, rawPath, followFinal, absoluteSymlinks, caller) => {
        const mount = this.requireActiveMount(mountId);
        return this.resolveInternal(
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
        return { mountId: res.mount.id, parent: res.parent, leaf: res.leaf };
      },
      openRooted: async (mountId, rootInode, rawPath, options, absoluteSymlinks, caller) => {
        const mount = this.requireActiveMount(mountId);
        return this.openUnderPolicy(
          rawPath,
          options,
          this.confinedPolicy(mount, rootInode, caller, !options.noFollow, absoluteSymlinks),
        );
      },
      mkdirRecursiveRooted: async (mountId, rootInode, components, mode, caller) => {
        const mount = this.requireActiveMount(mountId);
        await this.mkdirRecursiveAt(mount, rootInode, components, mode, caller);
      },
      releaseMountRef: (mountId) => this.releaseMountRef(mountId),
    };
  }

  private unconfinedPolicy(
    root: MountNode,
    caller: CallerContext,
    followFinal: boolean,
  ): ResolvePolicy {
    return {
      caller,
      startMount: root,
      startDir: root.rootInode,
      rootMount: root,
      rootDir: root.rootInode,
      followFinal,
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
      confineToMount: true,
      allowMagicLinks: false,
      absoluteSymlinks,
    };
  }

  private mountRoot(driver: FilesystemDriver, type: MountType, flags: MountFlags): MountInfo {
    if (this.rootMount) throw new VfsErrnoError(Errno.EBUSY, "Root filesystem is already mounted");
    const id = `mnt-${this.nextMountSeq++}`;
    const node: MountNode = {
      id,
      type,
      driver,
      rootInode: driver.rootInode,
      flags,
      mountPath: new Uint8Array([0x2f]),
      parentMount: undefined,
      coveredInode: undefined,
      children: new Map(),
      detached: false,
      refCount: 0,
    };
    this.rootMount = node;
    this.mounts.set(id, node);
    return this.toMountInfo(node);
  }

  private attachChildMount(
    parentMount: MountNode,
    coveredInode: InodeId,
    driver: FilesystemDriver,
    rootInode: InodeId,
    type: MountType,
    flags: MountFlags,
    mountPath: Uint8Array,
  ): MountInfo {
    const id = `mnt-${this.nextMountSeq++}`;
    const node: MountNode = {
      id,
      type,
      driver,
      rootInode,
      flags,
      mountPath,
      parentMount,
      coveredInode,
      children: new Map(),
      detached: false,
      refCount: 0,
    };
    parentMount.children.set(coveredInode, node);
    parentMount.refCount++;
    this.mounts.set(id, node);
    return this.toMountInfo(node);
  }

  private requireRootMount(): MountNode {
    if (!this.rootMount) throw new VfsErrnoError(Errno.ENOENT, "No root filesystem mounted");
    return this.rootMount;
  }

  private requireActiveMount(id: MountId): MountNode {
    const mount = this.mounts.get(id);
    if (!mount || mount.detached)
      throw new VfsErrnoError(Errno.ESTALE, "Mount is no longer active");
    return mount;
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

  private async releaseMountRef(mountId: MountId): Promise<void> {
    const mount = this.mounts.get(mountId) ?? this.detachedMounts.get(mountId);
    if (!mount) return;
    mount.refCount = Math.max(0, mount.refCount - 1);
    if (!mount.detached || mount.refCount > 0) return;
    this.detachedMounts.delete(mountId);
    if (mount.type !== "bind") await mount.driver.release();
  }

  private async resolveInternal(
    rawPath: Uint8Array,
    policy: ResolvePolicy,
  ): Promise<ResolvedTarget> {
    const parsed = parseBytePath(rawPath);
    let curMount = parsed.absolute ? policy.rootMount : policy.startMount;
    let curInode = parsed.absolute ? policy.rootDir : policy.startDir;
    let curRecord = await curMount.driver.getattr(policy.caller, curInode);
    let curEntryVersion = `root:${curMount.id}:${curInode.toString(16)}`;

    const queue: Uint8Array[] = Array.from(parsed.components);
    let requireFinalDir = parsed.trailingSlash;
    let symlinksFollowed = 0;

    while (queue.length > 0) {
      const comp = queue.shift()!;
      const isLast = queue.length === 0;
      if (curRecord.kind !== "directory") {
        throw new VfsErrnoError(Errno.ENOTDIR, "Path component parent is not a directory");
      }
      checkInodeAccess(policy.caller, curRecord, ACCESS_EXEC, curMount.flags);
      if (isDot(comp)) continue;
      if (isDotDot(comp)) {
        const climbed = await this.stepDotDot(curMount, curInode, policy);
        curMount = climbed.mount;
        curInode = climbed.inode;
        curRecord = await curMount.driver.getattr(policy.caller, curInode);
        continue;
      }

      const found = await curMount.driver.lookup(policy.caller, curInode, comp);
      if (!found) throw new VfsErrnoError(Errno.ENOENT, "Path does not exist");

      const shouldFollow =
        found.inode.kind === "symlink" && (!isLast || policy.followFinal || requireFinalDir);
      if (shouldFollow) {
        symlinksFollowed++;
        if (symlinksFollowed > SYMLOOP_MAX) {
          throw new VfsErrnoError(Errno.ELOOP, "Too many levels of symbolic links");
        }
        const stepped = await this.followSymlinkStep(
          curMount,
          curInode,
          found.inode.ino,
          isLast,
          queue,
          policy,
        );
        curMount = stepped.mount;
        curInode = stepped.inode;
        curRecord = stepped.record;
        if (stepped.requireDir) requireFinalDir = true;
        continue;
      }

      // Cross mount strictly at covered dentry (Spec Section 3.1).
      const childMount = curMount.children.get(found.inode.ino);
      if (childMount) {
        if (policy.confineToMount) {
          throw new VfsErrnoError(Errno.EXDEV, "Rooted filesystem cannot cross mount boundary");
        }
        curMount = childMount;
        curInode = childMount.rootInode;
        curRecord = await curMount.driver.getattr(policy.caller, curInode);
        curEntryVersion = `mount:${childMount.id}`;
        continue;
      }

      curInode = found.inode.ino;
      curRecord = found.inode;
      curEntryVersion = found.entryVersion;
    }

    if (requireFinalDir && curRecord.kind !== "directory") {
      throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash requires a directory");
    }
    return { mount: curMount, inode: curRecord, entryVersion: curEntryVersion };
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
    readonly requireDir: boolean;
  }> {
    const link = await curMount.driver.readlink(policy.caller, symlinkIno);
    if (link.magicLink && !policy.allowMagicLinks) {
      throw new VfsErrnoError(Errno.EACCES, "Magic links are forbidden in rooted walks");
    }
    if (link.magicLink && link.directTarget) {
      const directMount = this.mounts.get(link.directTarget.mountId);
      if (!directMount) throw new VfsErrnoError(Errno.ENOENT, "Magic link target gone");
      if (policy.confineToMount && directMount !== policy.rootMount) {
        throw new VfsErrnoError(Errno.EXDEV, "Magic link crosses mount boundary");
      }
      const record = await directMount.driver.getattr(policy.caller, link.directTarget.inode);
      return { mount: directMount, inode: link.directTarget.inode, record, requireDir: false };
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
    return {
      mount: nextMount,
      inode: nextInode,
      record,
      requireDir: isLast && linkParsed.trailingSlash,
    };
  }

  private async captureAncestorAnchors(
    mount: MountNode,
    targetInode: InodeId,
    caller: CallerContext,
  ): Promise<readonly EntryAnchor[]> {
    const anchors: EntryAnchor[] = [];
    let cur = targetInode;
    for (let depth = 0; depth < 512; depth++) {
      if (cur === mount.rootInode) break;
      const parentLink = await mount.driver.getDirectoryParent(cur);
      if (!parentLink) break;
      const found = await mount.driver.lookup(caller, parentLink.parent, parentLink.name);
      if (!found || found.inode.ino !== cur) {
        throw new VfsErrnoError(Errno.ESTALE, "Root directory moved during binding");
      }
      anchors.push({
        parent: parentLink.parent,
        name: parentLink.name,
        expectedEntryVersion: found.entryVersion,
        expectedInode: cur,
      });
      cur = parentLink.parent;
    }
    return anchors;
  }

  private async stepDotDot(
    mount: MountNode,
    inode: InodeId,
    policy: ResolvePolicy,
  ): Promise<{ readonly mount: MountNode; readonly inode: InodeId }> {
    if (mount === policy.rootMount && inode === policy.rootDir) {
      return { mount, inode };
    }
    if (inode === mount.rootInode) {
      if (!mount.parentMount || mount.coveredInode === undefined) return { mount, inode };
      if (policy.confineToMount) return { mount, inode };
      const parentLink = await mount.parentMount.driver.getDirectoryParent(mount.coveredInode);
      if (!parentLink) return { mount: mount.parentMount, inode: mount.parentMount.rootInode };
      return { mount: mount.parentMount, inode: parentLink.parent };
    }
    const parentLink = await mount.driver.getDirectoryParent(inode);
    if (!parentLink) return { mount, inode };
    return { mount, inode: parentLink.parent };
  }

  private async resolveParentAndLeaf(
    rawPath: Uint8Array,
    policy: ResolvePolicy,
  ): Promise<{
    readonly mount: MountNode;
    readonly parent: InodeRecord;
    readonly leaf: Uint8Array;
    readonly trailingSlash: boolean;
  }> {
    const parsed = parseBytePath(rawPath);
    if (parsed.components.length === 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Operation requires a non-root entry path");
    }
    const leaf = parsed.components[parsed.components.length - 1]!;
    validateEntryName(leaf);
    const parentComps = parsed.components.slice(0, -1);
    let parentTarget: ResolvedTarget;
    if (parentComps.length === 0) {
      const m = parsed.absolute ? policy.rootMount : policy.startMount;
      const dirIno = parsed.absolute ? policy.rootDir : policy.startDir;
      const rec = await m.driver.getattr(policy.caller, dirIno);
      parentTarget = { mount: m, inode: rec, entryVersion: "" };
    } else {
      const parentBytes = joinPathComponents(parentComps, parsed.absolute);
      parentTarget = await this.resolveInternal(parentBytes, { ...policy, followFinal: true });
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
    };
  }

  private async mkdirRecursiveAt(
    rootMount: MountNode,
    rootDir: InodeId,
    components: readonly Uint8Array[],
    mode: number,
    caller: CallerContext,
  ): Promise<void> {
    let curMount = rootMount;
    let curIno = rootDir;
    for (const comp of components) {
      validateEntryName(comp);
      const found = await curMount.driver.lookup(caller, curIno, comp);
      if (found) {
        const childMount = curMount.children.get(found.inode.ino);
        if (childMount) {
          curMount = childMount;
          curIno = childMount.rootInode;
          continue;
        }
        if (found.inode.kind !== "directory") {
          throw new VfsErrnoError(Errno.EEXIST, "Component exists and is not a directory");
        }
        curIno = found.inode.ino;
        continue;
      }
      const parentRec = await curMount.driver.getattr(caller, curIno);
      checkInodeAccess(caller, parentRec, ACCESS_WRITE | ACCESS_EXEC, curMount.flags);
      const attrs = computeCreationAttributes(caller, parentRec, mode, true);
      const applied = await curMount.driver.apply(caller, {
        kind: "create",
        parent: curIno,
        name: comp,
        nodeKind: "directory",
        mode: attrs.mode,
        uid: attrs.uid,
        gid: attrs.gid,
        exclusive: true,
      });
      curIno = applied.inode!.ino;
      await this.watches.emitMutation({
        mountId: curMount.id,
        driver: curMount.driver,
        mutation: applied.mutationSeq,
        kind: "create",
        entryKind: "directory",
        file: applied.inode!.fileIdentity,
        inode: curIno,
        parentInode: parentRec.ino,
        name: comp,
      });
    }
  }

  private async openUnderPolicy(
    rawPath: Uint8Array,
    options: OpenOptions,
    policy: ResolvePolicy,
  ): Promise<VfsOpenFile> {
    const wantsWrite = options.access === "write" || options.access === "readwrite";
    const target = options.create
      ? await this.openWithCreate(rawPath, options, policy)
      : await this.resolveInternal(rawPath, { ...policy, followFinal: !options.noFollow });
    if (target.inode.kind === "symlink") {
      throw new VfsErrnoError(Errno.ELOOP, "Cannot open symlink directly with noFollow");
    }
    if (target.inode.kind === "directory" && (wantsWrite || options.truncate)) {
      throw new VfsErrnoError(Errno.EISDIR, "Cannot open directory for writing");
    }
    const isDevice = target.inode.kind === "device";
    const effectiveFlags = isDevice
      ? { ...target.mount.flags, readOnly: false }
      : target.mount.flags;
    checkInodeAccess(policy.caller, target.inode, accessMaskFor(options.access), effectiveFlags);

    if (options.truncate && wantsWrite && target.inode.kind === "file") {
      const applied = await target.mount.driver.apply(policy.caller, {
        kind: "truncate",
        inode: target.inode.ino,
        size: 0n,
      });
      await this.watches.emitMutation({
        mountId: target.mount.id,
        driver: target.mount.driver,
        mutation: applied.mutationSeq,
        kind: "modify",
        entryKind: "file",
        file: target.inode.fileIdentity,
        inode: target.inode.ino,
      });
    }

    let ptyHandle: DevfsPtyHandle | undefined;
    if (isDevice && target.mount.driver instanceof DevfsDriver) {
      ptyHandle = await target.mount.driver.openDeviceResource(policy.caller, target.inode.ino);
    }

    target.mount.refCount++;
    target.mount.driver.retainOpen(target.inode.ino);
    const shared: SharedOfdState = {
      id: this.nextOfdId++,
      mount: target.mount,
      inode: target.inode.ino,
      access: options.access,
      append: Boolean(options.append),
      syncOnWrite: Boolean(options.sync),
      ptyHandle,
      offset: 0n,
      refs: 1,
    };
    return createOpenFileHandle(
      {
        locks: this.locks,
        watches: this.watches,
        releaseMountRef: (mountId) => this.releaseMountRef(mountId),
      },
      shared,
      policy.caller,
    );
  }

  private async openWithCreate(
    rawPath: Uint8Array,
    options: OpenOptions,
    policy: ResolvePolicy,
  ): Promise<ResolvedTarget> {
    const { mount, parent, leaf, trailingSlash } = await this.resolveParentAndLeaf(rawPath, policy);
    if (trailingSlash)
      throw new VfsErrnoError(Errno.EISDIR, "Cannot create file with trailing slash");
    const existing = await mount.driver.lookup(policy.caller, parent.ino, leaf);
    if (existing) {
      if (options.exclusive) throw new VfsErrnoError(Errno.EEXIST, "File already exists");
      return this.resolveInternal(rawPath, { ...policy, followFinal: !options.noFollow });
    }
    checkInodeAccess(policy.caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
    const attrs = computeCreationAttributes(policy.caller, parent, options.mode ?? 0o666, false);
    const applied = await mount.driver.apply(policy.caller, {
      kind: "create",
      parent: parent.ino,
      name: leaf,
      nodeKind: "file",
      mode: attrs.mode,
      uid: attrs.uid,
      gid: attrs.gid,
      exclusive: true,
    });
    const created = applied.inode!;
    await this.watches.emitMutation({
      mountId: mount.id,
      driver: mount.driver,
      mutation: applied.mutationSeq,
      kind: "create",
      entryKind: created.kind,
      file: created.fileIdentity,
      inode: created.ino,
      parentInode: parent.ino,
      name: leaf,
    });
    return { mount, inode: created, entryVersion: applied.entryVersion! };
  }
}
