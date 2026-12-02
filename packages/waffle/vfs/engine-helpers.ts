import { joinPathComponents } from "./bytes.js";
import { Errno, VfsErrnoError, isVfsErrnoError } from "./errno.js";
import {
  ACCESS_EXEC,
  ACCESS_WRITE,
  checkInodeAccess,
  computeCreationAttributes,
} from "./permissions.js";
import type { EntryAnchor } from "./rooted.js";
import type {
  CallerContext,
  FilesystemDriver,
  InodeId,
  InodeRecord,
  MountFlags,
  MountId,
} from "./types.js";
import type { MutationWatchEvent } from "./watch.js";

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
