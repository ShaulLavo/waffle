import { joinPathComponents } from "./bytes.js";
import { Errno, VfsErrnoError } from "./errno.js";
import type { EntryAnchor } from "./rooted.js";
import type { CallerContext, FilesystemDriver, InodeId } from "./types.js";

/** Minimal structural mount view used by pure mount-tree walk helpers. */
export interface WalkableMountNode {
  readonly driver: FilesystemDriver;
  readonly rootInode: InodeId;
  readonly parentMount: WalkableMountNode | undefined;
  readonly coveredInode: InodeId | undefined;
}

/** Reconstruct the canonical absolute byte path for `(mount, dirIno)` across mount boundaries. */
export async function reconstructCanonicalDirPath(
  mount: WalkableMountNode,
  dirIno: InodeId,
): Promise<Uint8Array> {
  const reversed: Uint8Array[] = [];
  let curMount: WalkableMountNode | undefined = mount;
  let curIno = dirIno;
  for (let depth = 0; curMount && depth < 1024; depth++) {
    if (curIno === curMount.rootInode) {
      if (!curMount.parentMount || curMount.coveredInode === undefined) break;
      curIno = curMount.coveredInode;
      curMount = curMount.parentMount;
      continue;
    }
    const link = await curMount.driver.getDirectoryParent(curIno);
    if (!link) break;
    reversed.push(link.name);
    curIno = link.parent;
  }
  reversed.reverse();
  return joinPathComponents(reversed, true);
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
