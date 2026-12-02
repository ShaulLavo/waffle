import { joinPathComponents, validateEntryName } from "./bytes.js";
import type { DevfsDriver } from "./devfs.js";
import { Errno, VfsErrnoError, isVfsErrnoError } from "./errno.js";
import {
  ACCESS_EXEC,
  ACCESS_WRITE,
  checkInodeAccess,
  computeCreationAttributes,
} from "./permissions.js";
import type { ProcfsDriver } from "./procfs.js";
import { verifyAnchorChain, type EntryAnchor, type RootedRegistration } from "./rooted.js";
import { TmpfsDriver, type TmpfsBudget } from "./tmpfs.js";
import {
  SYMLOOP_MAX,
  type CallerContext,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type MountFlags,
  type MountId,
} from "./types.js";
import type { MutationWatchEvent, VfsWatchManager } from "./watch.js";

/** Minimal structural mount view used by pure mount-tree walk helpers. */
export interface WalkableMountNode {
  readonly driver: FilesystemDriver;
  readonly rootInode: InodeId;
  readonly parentMount: WalkableMountNode | undefined;
  readonly coveredInode: InodeId | undefined;
  readonly detached?: boolean;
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
export async function captureMountAncestorAnchors(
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
): Promise<{ readonly mount: M; readonly inode: InodeId }> {
  let curMount: M = mount;
  let curInode = inode;
  while (curInode === curMount.rootInode) {
    if (curMount === rootMount && curInode === rootDir) {
      return { mount: curMount, inode: curInode };
    }
    if (!curMount.parentMount || curMount.coveredInode === undefined || confineToMount) {
      return { mount: curMount, inode: curInode };
    }
    curInode = curMount.coveredInode;
    curMount = curMount.parentMount as M;
  }
  if (curMount === rootMount && curInode === rootDir) {
    return { mount: curMount, inode: curInode };
  }
  const parentLink = await curMount.driver.getDirectoryParent(curInode);
  if (!parentLink) return { mount: curMount, inode: curInode };
  return { mount: curMount, inode: parentLink.parent };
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
  const attrs = computeCreationAttributes(caller, parent, 0o777, "socket");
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
      driver: new TmpfsDriver({ budget: tmpfsBudget, rootMode: 0o755 }),
      createMountPoint: true,
    },
  ];
  if (options?.procfs) plan.push({ at: "/proc", driver: options.procfs, createMountPoint: true });
  if (options?.devfs) plan.push({ at: "/dev", driver: options.devfs, createMountPoint: true });
  return plan;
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
