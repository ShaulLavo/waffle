import { joinPathComponents, parseBytePath, validateEntryName } from "./bytes.js";
import type { DevfsDriver, DevfsPtyHandle } from "./devfs.js";
import { Errno, VfsErrnoError, isVfsErrnoError } from "./errno.js";
import type { SharedOfdState, VfsOpenFile } from "./ofd.js";
import {
  ACCESS_EXEC,
  ACCESS_READ,
  ACCESS_WRITE,
  checkInodeAccess,
  computeCreationAttributes,
} from "./permissions.js";
import type { ProcfsDriver } from "./procfs.js";
import {
  compactLinkChainTag,
  verifyAnchorChain,
  type EntryAnchor,
  type RootedRegistration,
  type VfsRootedFilesystem,
} from "./rooted.js";
import { TmpfsDriver, type TmpfsBudget } from "./tmpfs.js";
import {
  ROOT_CALLER,
  SYMLOOP_MAX,
  type CallerContext,
  type CapturedImageLease,
  type ContentRoot,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type MountFlags,
  type MountId,
  type MountType,
  type OpenOptions,
  type RootSymlinkPolicy,
} from "./types.js";
import type { MutationWatchEvent, VfsWatchManager } from "./watch.js";

const DELETED_SUFFIX = new TextEncoder().encode(" (deleted)");

/** Minimal structural mount view used by pure mount-tree walk helpers. */
export interface WalkableMountNode {
  readonly driver: FilesystemDriver;
  readonly rootInode: InodeId;
  readonly parentMount: WalkableMountNode | undefined;
  readonly coveredInode: InodeId | undefined;
  readonly detached?: boolean;
}

export interface DriverAttachment {
  readonly fsId: string;
  readonly driver: FilesystemDriver;
  readonly coveredInodes: Map<InodeId, number>;
  refCount: number;
  released: boolean;
}

export interface MountNode {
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

export type UnifiedResolveResult =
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

export type ExistingTarget = Extract<UnifiedResolveResult, { readonly kind: "existing" }>;

export interface ResolvePolicy {
  readonly caller: CallerContext;
  readonly startMount: MountNode;
  readonly startDir: InodeId;
  readonly rootMount: MountNode;
  readonly rootDir: InodeId;
  readonly followFinal: boolean;
  readonly allowMissingLeaf: boolean;
  readonly createMissingDirsMode?: number;
  readonly confineToMount: boolean;
  readonly rejectDotDotEscape?: boolean;
  readonly allowMagicLinks: boolean;
  readonly retainMagicLease?: boolean;
  /** Symlink policy for the walk; `"reject-eperm"` is the WASI preopen variant of `"reject"`. */
  readonly absoluteSymlinks: RootSymlinkPolicy | "reject-eperm";
  readonly onMountVisit?: (driverKind: FilesystemDriver["kind"]) => void;
}

/** Retained mount + directory inode handle backing process `cwd` across renames and unlinks. */
export interface RetainedDirRef {
  readonly mountId: MountId;
  readonly dirIno: InodeId;
}

export interface WasiEngineHost {
  resolve(rawPath: Uint8Array, policy: ResolvePolicy): Promise<UnifiedResolveResult>;
  openUnder(rawPath: Uint8Array, options: OpenOptions, policy: ResolvePolicy): Promise<VfsOpenFile>;
  policyFor(
    caller: CallerContext,
    followFinal: boolean,
    cwd?: RetainedDirRef,
    rooted?: boolean,
  ): ResolvePolicy;
  getMount(mountId: MountId): MountNode | undefined;
  retainMountRef(mountId: MountId): void;
  releaseMountRef(mountId: MountId): Promise<void>;
  emitMutation(event: MutationWatchEvent): void;
  runMutation<T>(fn: () => Promise<T>): Promise<T>;
  openParentRoot(
    rawPath: Uint8Array,
    caller: CallerContext,
    cwd?: RetainedDirRef,
    rooted?: boolean,
  ): Promise<{
    readonly mountId: MountId;
    readonly parentRoot: VfsRootedFilesystem;
    readonly leaf: Uint8Array;
    readonly trailingSlash: boolean;
  }>;
}

/**
 * Reconstruct the canonical absolute byte path for `(mount, dirIno)` across mount boundaries.
 * Throws `ENOENT` if the directory or an ancestor is unlinked/detached, or `ENAMETOOLONG` if
 * the directory hierarchy exceeds the maximum depth cap — never returns a partial path.
 */
export async function reconstructCanonicalDirPath(
  mount: WalkableMountNode,
  dirIno: InodeId,
): Promise<Uint8Array> {
  const reversed: Uint8Array[] = [];
  let curMount: WalkableMountNode = mount;
  let curIno = dirIno;
  for (let depth = 0; depth < 1024; depth++) {
    if (curMount.detached) {
      throw new VfsErrnoError(Errno.ENOENT, "Directory mount is detached");
    }
    if (curIno === curMount.rootInode) {
      if (!curMount.parentMount || curMount.coveredInode === undefined) {
        reversed.reverse();
        return joinPathComponents(reversed, true);
      }
      curIno = curMount.coveredInode;
      curMount = curMount.parentMount;
      continue;
    }
    const link = await curMount.driver.getDirectoryParent(curIno);
    if (!link) {
      throw new VfsErrnoError(Errno.ENOENT, "Directory is unlinked or unreachable");
    }
    reversed.push(link.name);
    curIno = link.parent;
  }
  throw new VfsErrnoError(Errno.ENAMETOOLONG, "Directory path exceeds maximum depth");
}

/** Capture ancestor entry anchors from `targetInode` up to `mount.rootInode` for entry-bound roots. */
async function captureMountAncestorAnchors(
  mount: WalkableMountNode,
  targetInode: InodeId,
  caller: CallerContext,
): Promise<readonly EntryAnchor[]> {
  const anchors: EntryAnchor[] = [];
  const visited = new Set<InodeId>();
  let cur = targetInode;
  while (!visited.has(cur) && cur !== mount.rootInode) {
    visited.add(cur);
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

/** Step `..` upward across mount boundaries while respecting root/mount confinement. */
export async function stepMountDotDot<M extends WalkableMountNode>(
  mount: M,
  inode: InodeId,
  rootMount: M,
  rootDir: InodeId,
  confineToMount: boolean,
  rejectDotDotEscape = false,
): Promise<{ readonly mount: M; readonly inode: InodeId }> {
  let curMount: M = mount;
  let curInode = inode;
  while (curInode === curMount.rootInode) {
    if (curMount === rootMount && curInode === rootDir) {
      if (rejectDotDotEscape) {
        throw new VfsErrnoError(Errno.EPERM, "Path escapes directory capability");
      }
      return { mount: curMount, inode: curInode };
    }
    if (!curMount.parentMount || curMount.coveredInode === undefined || confineToMount) {
      if (rejectDotDotEscape) {
        throw new VfsErrnoError(Errno.EPERM, "Path escapes directory capability");
      }
      return { mount: curMount, inode: curInode };
    }
    curInode = curMount.coveredInode;
    curMount = curMount.parentMount as M;
  }
  if (curMount === rootMount && curInode === rootDir) {
    if (rejectDotDotEscape) {
      throw new VfsErrnoError(Errno.EPERM, "Path escapes directory capability");
    }
    return { mount: curMount, inode: curInode };
  }
  const parentLink = await curMount.driver.getDirectoryParent(curInode);
  if (parentLink) return { mount: curMount, inode: parentLink.parent };
  // A removed directory still climbs to the parent it had (docs/host-abi.md, as on Linux).
  const former = curMount.driver.getRemovedDirectoryParent?.(curInode);
  return { mount: curMount, inode: former ?? curInode };
}

/**
 * Reconstruct the live display path for an executable inode (`/proc/<pid>/exe`, Spec §11.2).
 * Reflects renames immediately via live parent links; appends `" (deleted)"` when `nlink === 0n`
 * or the inode's directory chain is unlinked/detached.
 */
export async function reconstructInodeDisplayPath(
  mount: WalkableMountNode | undefined,
  ino: InodeId,
  fallbackPath: Uint8Array,
): Promise<Uint8Array> {
  const appendDeleted = (): Uint8Array => {
    const out = new Uint8Array(fallbackPath.byteLength + DELETED_SUFFIX.byteLength);
    out.set(fallbackPath, 0);
    out.set(DELETED_SUFFIX, fallbackPath.byteLength);
    return out;
  };
  if (!mount || mount.detached) return appendDeleted();
  const rec = await mount.driver.getattr(ROOT_CALLER, ino).catch(() => undefined);
  if (!rec || rec.nlink === 0n) return appendDeleted();
  const parents = await mount.driver.getParentLinks(ino, 1).catch(() => undefined);
  const first = parents?.links[0];
  if (!first) return appendDeleted();
  try {
    const dirPath = await reconstructCanonicalDirPath(mount, first.parent);
    const isRoot = dirPath.byteLength === 1 && dirPath[0] === 0x2f;
    const out = new Uint8Array(dirPath.byteLength + (isRoot ? 0 : 1) + first.name.byteLength);
    out.set(dirPath, 0);
    let pos = dirPath.byteLength;
    if (!isRoot) out[pos++] = 0x2f;
    out.set(first.name, pos);
    return out;
  } catch {
    return appendDeleted();
  }
}

/** Check whether `ino` on `mount` currently has a live parent chain descending from `rootIno`. */
export async function isInodeDescendantOfRoot(
  mount: WalkableMountNode,
  ino: InodeId,
  rootIno: InodeId,
): Promise<boolean> {
  if (ino === rootIno) return true;
  const parents = await mount.driver.getParentLinks(ino, 16).catch(() => undefined);
  if (!parents || parents.links.length === 0) return false;
  for (const link of parents.links) {
    let cur = link.parent;
    for (let depth = 0; depth < 1024; depth++) {
      if (cur === rootIno) return true;
      if (cur === mount.rootInode) break;
      const up = await mount.driver.getDirectoryParent(cur).catch(() => undefined);
      if (!up) break;
      cur = up.parent;
    }
  }
  return false;
}

/** Create a `"socket"` inode inside a resolved parent directory for AF_UNIX `bind()`. */
export async function createSocketInodeInParent(
  mount: {
    readonly id: MountId;
    readonly driver: FilesystemDriver;
    readonly driverRef: { readonly fsId: string };
    readonly flags: MountFlags;
  },
  parent: InodeRecord,
  leaf: Uint8Array,
  trailingSlash: boolean,
  caller: CallerContext,
  emitMutation: (event: MutationWatchEvent) => Promise<void>,
): Promise<{ readonly fsId: string; readonly ino: InodeId }> {
  if (trailingSlash) throw new VfsErrnoError(Errno.ENOTDIR, "Trailing '/' on socket bind");
  if (mount.flags.readOnly) throw new VfsErrnoError(Errno.EROFS, "Mount is read-only");
  checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
  // Waffle binds private sockets (docs/unix-sockets.md): 0600 under umask, where Linux asks 0777.
  const attrs = computeCreationAttributes(caller, parent, 0o600, "socket");
  try {
    const applied = await mount.driver.apply(caller, {
      kind: "create",
      parent: parent.ino,
      name: leaf,
      nodeKind: "socket",
      mode: attrs.mode,
      uid: attrs.uid,
      gid: attrs.gid,
      exclusive: true,
      expectParentRevision: parent.dirRevision,
    });
    const inode = applied.inode!;
    await emitMutation({
      mountId: mount.id,
      driver: mount.driver,
      mutation: applied.mutationSeq,
      kind: "create",
      entryKind: "socket",
      file: inode.fileIdentity,
      inode: inode.ino,
      parentInode: parent.ino,
      name: leaf,
    });
    return { fsId: mount.driverRef.fsId, ino: inode.ino };
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.EEXIST) {
      throw new VfsErrnoError(Errno.EADDRINUSE, "Socket path already exists");
    }
    throw err;
  }
}

/** Construct a fresh `SharedOfdState` for `VfsEngine.openInner`. */
export function buildSharedOfdState(params: {
  readonly id: bigint;
  readonly mountId: MountId;
  readonly fsId: string;
  readonly driver: FilesystemDriver;
  readonly flags: MountFlags;
  readonly inode: InodeId;
  readonly options: OpenOptions;
  readonly ptyHandle: DevfsPtyHandle | undefined;
  readonly imageRevision: ContentRoot | undefined;
  readonly onReleaseImageLease: (() => Promise<void>) | undefined;
}): SharedOfdState {
  return {
    id: params.id,
    mount: {
      id: params.mountId,
      fsId: params.fsId,
      driver: params.driver,
      flags: params.flags,
    },
    inode: params.inode,
    access: params.options.access,
    append: Boolean(params.options.append),
    syncOnWrite: Boolean(params.options.sync),
    ptyHandle: params.ptyHandle,
    imageRevision: params.imageRevision,
    ...(params.onReleaseImageLease ? { onReleaseImageLease: params.onReleaseImageLease } : {}),
    offset: 0n,
    refs: 1,
    inFlightOps: 0,
    closingFinal: false,
    ptyClosePromise: undefined,
    finalReleaseDone: false,
    cursorChain: Promise.resolve(),
  };
}

/** Capture an executable image lease, verifying permission + contentVersion + metadataVersion agree atomically. */
export async function captureVerifiedImageLease(params: {
  readonly mountId: MountId;
  readonly driver: FilesystemDriver;
  readonly flags: MountFlags;
  readonly inode: InodeRecord;
  readonly entryVersion: string;
  readonly caller: CallerContext;
  readonly retainMountRef: (id: MountId) => void;
  readonly releaseMountRef: (id: MountId) => Promise<void>;
  readonly registerLease: (lease: CapturedImageLease) => void;
}): Promise<CapturedImageLease | undefined> {
  if (params.inode.kind !== "file") {
    throw new VfsErrnoError(Errno.EACCES, "Not a regular file");
  }
  checkInodeAccess(params.caller, params.inode, ACCESS_EXEC, params.flags);
  params.retainMountRef(params.mountId);
  params.driver.retainOpen(params.inode.ino);
  let revision: ContentRoot | undefined;
  try {
    revision = await params.driver.captureRevision(params.caller, params.inode.ino);
    const post = await params.driver.getattr(params.caller, params.inode.ino);
    if (post.kind !== "file") throw new VfsErrnoError(Errno.EACCES, "Not a regular file");
    checkInodeAccess(params.caller, post, ACCESS_EXEC, params.flags);
    const consistent =
      post.contentVersion === revision.contentVersion &&
      post.metadataVersion === revision.metadataVersion &&
      params.inode.contentVersion === revision.contentVersion &&
      params.inode.metadataVersion === revision.metadataVersion;
    if (!consistent) {
      params.driver.releaseRevision(revision);
      params.driver.releaseOpen(params.inode.ino);
      await params.releaseMountRef(params.mountId);
      return undefined;
    }
    const lease: CapturedImageLease = {
      mountId: params.mountId,
      driver: params.driver,
      record: post,
      revision,
      retainedInode: params.inode.ino,
      entryVersion: params.entryVersion,
    };
    params.registerLease(lease);
    return lease;
  } catch (err) {
    if (revision) params.driver.releaseRevision(revision);
    params.driver.releaseOpen(params.inode.ino);
    await params.releaseMountRef(params.mountId);
    throw err;
  }
}

/** Create a new regular file inside a resolved missing parent directory for `O_CREAT`. */
export async function createFileInMissingParent(params: {
  readonly mountId: MountId;
  readonly driver: FilesystemDriver;
  readonly flags: MountFlags;
  readonly parent: InodeRecord;
  readonly leaf: Uint8Array;
  readonly trailingSlash: boolean;
  readonly linkChainTag: string;
  readonly options: OpenOptions;
  readonly caller: CallerContext;
  readonly emitMutation: (event: MutationWatchEvent) => Promise<void>;
}): Promise<{ readonly inode: InodeRecord; readonly entryVersion: string }> {
  if (params.trailingSlash) {
    throw new VfsErrnoError(Errno.EISDIR, "Cannot create file with trailing slash");
  }
  if (params.options.directory) {
    throw new VfsErrnoError(Errno.ENOTDIR, "Cannot create regular file with O_DIRECTORY");
  }
  checkInodeAccess(params.caller, params.parent, ACCESS_WRITE | ACCESS_EXEC, params.flags);
  const attrs = computeCreationAttributes(
    params.caller,
    params.parent,
    params.options.mode ?? 0o666,
    "file",
  );
  const applied = await params.driver.apply(params.caller, {
    kind: "create",
    parent: params.parent.ino,
    name: params.leaf,
    nodeKind: "file",
    mode: attrs.mode,
    uid: attrs.uid,
    gid: attrs.gid,
    exclusive: true,
    expectParentRevision: params.parent.dirRevision,
  });
  const created = applied.inode!;
  await params.emitMutation({
    mountId: params.mountId,
    driver: params.driver,
    mutation: applied.mutationSeq,
    kind: "create",
    entryKind: created.kind,
    file: created.fileIdentity,
    inode: created.ino,
    parentInode: params.parent.ino,
    name: params.leaf,
  });
  const entryVersion = `${applied.entryVersion!}${compactLinkChainTag(params.linkChainTag)}`;
  return { inode: created, entryVersion };
}
/** Create an intermediate directory during recursive `mkdir -p` walk. */
export async function createIntermediateDirectory(params: {
  readonly mountId: MountId;
  readonly driver: FilesystemDriver;
  readonly flags: MountFlags;
  readonly parent: InodeRecord;
  readonly name: Uint8Array;
  readonly mode: number;
  readonly caller: CallerContext;
  readonly emitMutation: (event: MutationWatchEvent) => Promise<void>;
}): Promise<{ readonly inode: InodeRecord; readonly entryVersion: string }> {
  validateEntryName(params.name);
  checkInodeAccess(params.caller, params.parent, ACCESS_WRITE | ACCESS_EXEC, params.flags);
  const attrs = computeCreationAttributes(params.caller, params.parent, params.mode, "directory");
  const applied = await params.driver.apply(params.caller, {
    kind: "create",
    parent: params.parent.ino,
    name: params.name,
    nodeKind: "directory",
    mode: attrs.mode,
    uid: attrs.uid,
    gid: attrs.gid,
    exclusive: true,
    expectParentRevision: params.parent.dirRevision,
  });
  const created = applied.inode!;
  await params.emitMutation({
    mountId: params.mountId,
    driver: params.driver,
    mutation: applied.mutationSeq,
    kind: "create",
    entryKind: "directory",
    file: created.fileIdentity,
    inode: created.ino,
    parentInode: params.parent.ino,
    name: params.name,
  });
  return { inode: created, entryVersion: applied.entryVersion! };
}

/** Resolve a magic symlink (e.g. `/proc/<pid>/exe`) against active/detached mounts with race-free lease retention. */
export async function resolveMagicSymlinkTarget<M extends WalkableMountNode>(params: {
  readonly link: {
    readonly imageLease?: CapturedImageLease;
    readonly acquireImageLease?: () => CapturedImageLease | undefined;
  };
  readonly allowMagicLinks: boolean;
  readonly retainMagicLease: boolean;
  readonly confineToMount: boolean;
  readonly rootMount: M;
  readonly getMount: (id: MountId) => M | undefined;
  readonly retainImageLease: (lease: CapturedImageLease) => void;
  readonly releaseImageLease: (lease: CapturedImageLease) => Promise<void>;
}): Promise<{
  readonly mount: M;
  readonly inode: InodeId;
  readonly record: InodeRecord;
  readonly entryVersion: string;
  readonly requireDir: boolean;
  readonly imageLease?: CapturedImageLease;
}> {
  if (!params.allowMagicLinks) {
    throw new VfsErrnoError(Errno.EACCES, "Magic links are forbidden in rooted walks");
  }
  let lease: CapturedImageLease | undefined;
  if (params.link.acquireImageLease) {
    lease = params.link.acquireImageLease();
  } else if (params.link.imageLease) {
    params.retainImageLease(params.link.imageLease);
    lease = params.link.imageLease;
  }
  if (!lease) {
    throw new VfsErrnoError(Errno.ENOENT, "Magic link has no live kernel resource");
  }
  const leaseMount = params.getMount(lease.mountId);
  if (!leaseMount) {
    await params.releaseImageLease(lease).catch(() => {});
    throw new VfsErrnoError(Errno.ENOENT, "Magic link image mount released");
  }
  if (params.confineToMount && leaseMount !== params.rootMount) {
    await params.releaseImageLease(lease).catch(() => {});
    throw new VfsErrnoError(Errno.EXDEV, "Magic link crosses mount boundary");
  }
  if (!params.retainMagicLease) {
    await params.releaseImageLease(lease).catch(() => {});
  }
  return {
    mount: leaseMount,
    inode: lease.retainedInode,
    record: lease.record,
    entryVersion: `lease:${lease.revision.contentVersion}`,
    requireDir: false,
    ...(params.retainMagicLease ? { imageLease: lease } : {}),
  };
}

/** Revalidate all active entry-bound rooted handles for `driver`, expiring any whose anchor chain broke. */
export async function revalidateEntryRootsForDriver(
  entryBoundRoots: Set<RootedRegistration>,
  mounts: ReadonlyMap<MountId, { readonly driver: FilesystemDriver; readonly detached: boolean }>,
  watches: VfsWatchManager,
  driver: FilesystemDriver,
): Promise<void> {
  if (entryBoundRoots.size === 0) return;
  for (const reg of Array.from(entryBoundRoots)) {
    if (reg.isClosed()) {
      entryBoundRoots.delete(reg);
      continue;
    }
    const mount = mounts.get(reg.mountId);
    if (!mount || mount.detached) {
      reg.markExpired();
      watches.expireOwner(reg.ownerToken, "replaced");
      entryBoundRoots.delete(reg);
      continue;
    }
    if (mount.driver !== driver || !reg.anchors) continue;
    try {
      await verifyAnchorChain(mount.driver, reg.anchors, reg.caller);
    } catch {
      reg.markExpired();
      watches.expireOwner(reg.ownerToken, "replaced");
      entryBoundRoots.delete(reg);
    }
  }
}

/** Build the default ephemeral mount table plan (`/`, `/tmp`, `/run`, optional `/proc` and `/dev`). */
export function buildDefaultEphemeralMounts(
  tmpfsBudget: TmpfsBudget,
  options?: { readonly procfs?: ProcfsDriver; readonly devfs?: DevfsDriver },
): readonly {
  readonly at: string;
  readonly driver: FilesystemDriver;
  readonly createMountPoint?: boolean;
}[] {
  const plan: {
    readonly at: string;
    readonly driver: FilesystemDriver;
    readonly createMountPoint?: boolean;
  }[] = [
    { at: "/", driver: new TmpfsDriver({ budget: tmpfsBudget, rootMode: 0o755 }) },
    {
      at: "/tmp",
      driver: new TmpfsDriver({ budget: tmpfsBudget, rootMode: 0o1777 }),
      createMountPoint: true,
    },
    {
      at: "/run",
      driver: new TmpfsDriver({
        budget: tmpfsBudget,
        rootMode: 0o755,
        allowSharedMapping: true,
      }),
      createMountPoint: true,
    },
  ];
  if (options?.procfs) plan.push({ at: "/proc", driver: options.procfs, createMountPoint: true });
  if (options?.devfs) plan.push({ at: "/dev", driver: options.devfs, createMountPoint: true });
  return plan;
}

/** Apply a regular symlink target onto `queue` and return the next directory anchor. */
export function applySymlinkTarget<M extends WalkableMountNode>(
  targetBytes: Uint8Array,
  curMount: M,
  curDir: InodeId,
  rootMount: M,
  rootDir: InodeId,
  absoluteSymlinks: RootSymlinkPolicy | "reject-eperm",
  queue: Uint8Array[],
): { readonly nextMount: M; readonly nextInode: InodeId; readonly trailingSlash: boolean } {
  if (absoluteSymlinks === "reject-all") {
    throw new VfsErrnoError(Errno.ELOOP, "Symlinks are refused by root policy");
  }
  const linkParsed = parseBytePath(targetBytes);
  let nextMount = curMount;
  let nextInode = curDir;
  if (linkParsed.absolute) {
    if (absoluteSymlinks === "reject-eperm") {
      throw new VfsErrnoError(Errno.EPERM, "Absolute symlinks are rejected by directory policy");
    }
    if (absoluteSymlinks === "reject") {
      throw new VfsErrnoError(Errno.EACCES, "Absolute symlinks are rejected by root policy");
    }
    nextMount = rootMount;
    nextInode = rootDir;
  }
  for (let i = linkParsed.components.length - 1; i >= 0; i--) {
    queue.unshift(linkParsed.components[i]!);
  }
  return { nextMount, nextInode, trailingSlash: linkParsed.trailingSlash };
}
/** Traverse stacked child mounts attached to `inode`, enforcing confinement and loop bounds. */
export async function traverseMountedChildren<
  M extends WalkableMountNode & {
    readonly id: MountId;
    readonly children: ReadonlyMap<InodeId, M>;
  },
>(
  mount: M,
  inode: InodeRecord,
  entryVersion: string,
  caller: CallerContext,
  confineToMount: boolean,
  onMountVisit?: (driverKind: FilesystemDriver["kind"]) => void,
): Promise<{ readonly mount: M; readonly inode: InodeRecord; readonly entryVersion: string }> {
  let curMount = mount;
  let curInode = inode;
  let curVersion = entryVersion;
  let hops = 0;
  while (curMount.children.has(curInode.ino)) {
    if (confineToMount) {
      throw new VfsErrnoError(Errno.EXDEV, "Rooted filesystem cannot cross mount boundary");
    }
    hops++;
    if (hops > SYMLOOP_MAX) throw new VfsErrnoError(Errno.ELOOP, "Mount stack loop");
    curMount = curMount.children.get(curInode.ino)!;
    onMountVisit?.(curMount.driver.kind);
    curInode = await curMount.driver.getattr(caller, curMount.rootInode);
    curVersion = `mount:${curMount.id}:${curMount.rootInode.toString(16)}`;
  }
  return { mount: curMount, inode: curInode, entryVersion: curVersion };
}

/** Compute a stable directory entry version tag for `(mount, inode)`. */
export async function computeEntryVersionForDir<
  M extends WalkableMountNode & { readonly id: MountId },
>(mount: M, inode: InodeId, caller: CallerContext): Promise<string> {
  if (inode === mount.rootInode) return `mount:${mount.id}:${inode.toString(16)}`;
  const parentLink = await mount.driver.getDirectoryParent(inode);
  if (!parentLink) return `dir:${mount.id}:${inode.toString(16)}`;
  const found = await mount.driver.lookup(caller, parentLink.parent, parentLink.name);
  if (found && found.inode.ino === inode) return found.entryVersion;
  return `dir:${mount.id}:${inode.toString(16)}`;
}

/** Resolve `(parent directory, leaf name)` for creation/mutation operations. */
export async function resolveParentAndLeafTarget<
  M extends WalkableMountNode & { readonly flags: MountFlags },
>(params: {
  readonly rawPath: Uint8Array;
  readonly rootMount: M;
  readonly rootDir: InodeId;
  readonly startMount: M;
  readonly startDir: InodeId;
  readonly caller: CallerContext;
  readonly resolveExistingParent: (
    parentBytes: Uint8Array,
  ) => Promise<{ readonly mount: M; readonly inode: InodeRecord; readonly linkChainTag: string }>;
}): Promise<{
  readonly mount: M;
  readonly parent: InodeRecord;
  readonly leaf: Uint8Array;
  readonly trailingSlash: boolean;
  readonly linkChainTag: string;
}> {
  const parsed = parseBytePath(params.rawPath);
  if (parsed.components.length === 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Operation requires a non-root entry path");
  }
  const leaf = parsed.components[parsed.components.length - 1]!;
  validateEntryName(leaf);
  const parentComps = parsed.components.slice(0, -1);
  let mount: M;
  let parent: InodeRecord;
  let linkChainTag = "";
  if (parentComps.length === 0) {
    mount = parsed.absolute ? params.rootMount : params.startMount;
    const dirIno = parsed.absolute ? params.rootDir : params.startDir;
    parent = await mount.driver.getattr(params.caller, dirIno);
  } else {
    const parentBytes = joinPathComponents(parentComps, parsed.absolute);
    const parentTarget = await params.resolveExistingParent(parentBytes);
    mount = parentTarget.mount;
    parent = parentTarget.inode;
    linkChainTag = parentTarget.linkChainTag;
  }
  if (parent.kind !== "directory") {
    throw new VfsErrnoError(Errno.ENOTDIR, "Parent path is not a directory");
  }
  checkInodeAccess(params.caller, parent, ACCESS_EXEC, mount.flags);
  return {
    mount,
    parent,
    leaf,
    trailingSlash: parsed.trailingSlash,
    linkChainTag,
  };
}

function accessMaskFor(access: OpenOptions["access"]): number {
  if (access === "read") return ACCESS_READ;
  if (access === "write") return ACCESS_WRITE;
  return ACCESS_READ | ACCESS_WRITE;
}

/** Validate target inode kind, executable lease write protection, and access bits for `openInner`. */
export function validateOpenTarget(params: {
  readonly inode: InodeRecord;
  readonly mountFlags: MountFlags;
  readonly hasImageLease: boolean;
  readonly createdNow: boolean;
  readonly options: OpenOptions;
  readonly caller: CallerContext;
}): void {
  const wantsWrite = params.options.access === "write" || params.options.access === "readwrite";
  if (params.inode.kind === "symlink") {
    throw new VfsErrnoError(Errno.ELOOP, "Cannot open symlink directly with noFollow");
  }
  if (params.options.directory && params.inode.kind !== "directory") {
    throw new VfsErrnoError(Errno.ENOTDIR, "O_DIRECTORY requires a directory target");
  }
  if (params.inode.kind === "directory" && (wantsWrite || params.options.truncate)) {
    throw new VfsErrnoError(Errno.EISDIR, "Cannot open directory for writing");
  }
  if (params.hasImageLease && (wantsWrite || params.options.truncate)) {
    throw new VfsErrnoError(Errno.ETXTBSY, "Cannot open process executable lease for writing");
  }
  if (params.createdNow) return;
  const effectiveFlags =
    params.inode.kind === "device" ? { ...params.mountFlags, readOnly: false } : params.mountFlags;
  checkInodeAccess(
    params.caller,
    params.inode,
    accessMaskFor(params.options.access),
    effectiveFlags,
  );
}

/** Atomically retain an open directory pin for `openRoot`, verify liveness, and capture entry anchors. */
export async function retainAndVerifyRootDirectory<
  M extends WalkableMountNode & { readonly id: MountId },
>(params: {
  readonly mount: M;
  readonly inode: InodeId;
  readonly binding: "entry" | "inode";
  readonly caller: CallerContext;
  readonly retainMountRef: (id: MountId) => void;
  readonly releaseMountRef: (id: MountId) => Promise<void>;
}): Promise<readonly EntryAnchor[] | undefined> {
  params.retainMountRef(params.mount.id);
  let inodeRetained = false;
  try {
    const retained = params.mount.driver.tryRetainOpen
      ? params.mount.driver.tryRetainOpen(params.inode)
      : (params.mount.driver.retainOpen(params.inode), true);
    if (!retained) {
      throw new VfsErrnoError(Errno.ENOENT, "Directory is being reclaimed");
    }
    inodeRetained = true;
    const live = await params.mount.driver.getattr(params.caller, params.inode);
    if (live.kind !== "directory") {
      throw new VfsErrnoError(Errno.ENOTDIR, "Root capability requires a directory");
    }
    if (params.binding !== "entry") return undefined;
    return await captureMountAncestorAnchors(params.mount, params.inode, params.caller);
  } catch (err) {
    if (inodeRetained) params.mount.driver.releaseOpen(params.inode);
    await params.releaseMountRef(params.mount.id);
    throw err;
  }
}

export function incrementCoveredCount(map: Map<InodeId, number>, ino: InodeId): void {
  map.set(ino, (map.get(ino) ?? 0) + 1);
}

export function decrementCoveredCount(map: Map<InodeId, number>, ino: InodeId): void {
  const next = (map.get(ino) ?? 1) - 1;
  if (next <= 0) map.delete(ino);
  else map.set(ino, next);
}

interface ParentLeafTarget {
  readonly parentRoot: {
    stat(
      path: Uint8Array,
      options?: { readonly follow?: boolean },
    ): Promise<{ readonly kind: string }>;
  };
  readonly leaf: Uint8Array;
  readonly trailingSlash: boolean;
}

/** Enforce POSIX trailing-slash directory requirements on rename operands before mutation. */
export async function validateRenameTrailingSlash(
  from: ParentLeafTarget,
  to: ParentLeafTarget,
): Promise<void> {
  if (!from.trailingSlash && !to.trailingSlash) return;
  const fromStat = await from.parentRoot.stat(from.leaf, { follow: false });
  if (fromStat.kind !== "directory") {
    throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash requires a directory");
  }
  if (!to.trailingSlash) return;
  try {
    const toStat = await to.parentRoot.stat(to.leaf, { follow: false });
    if (toStat.kind !== "directory") {
      throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash requires a directory");
    }
  } catch (err) {
    if (err instanceof VfsErrnoError && err.errno === Errno.ENOENT) return;
    throw err;
  }
}
