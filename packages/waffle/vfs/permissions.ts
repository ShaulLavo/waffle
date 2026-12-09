import { Errno, VfsErrnoError } from "./errno.js";
import type { CallerContext, InodeRecord, MountFlags } from "./types.js";
import { NodeKinds } from "../core/node-kinds.js";

export const ACCESS_READ = 4;
export const ACCESS_WRITE = 2;
export const ACCESS_EXEC = 1;

const MODE_MASK = 0o7777;
const S_ISUID = 0o4000;
const S_ISGID = 0o2000;
const S_ISVTX = 0o1000;

function callerInGroup(caller: CallerContext, gid: number): boolean {
  if (caller.gid === gid) return true;
  if (!caller.groups) return false;
  return caller.groups.includes(gid);
}

/** Check POSIX owner/group/other permissions plus mount-level read-only, noexec, and nodev flags. */
export function checkInodeAccess(
  caller: CallerContext,
  inode: InodeRecord,
  requested: number,
  mountFlags: MountFlags,
): void {
  if ((requested & ACCESS_WRITE) !== 0 && mountFlags.readOnly) {
    throw new VfsErrnoError(Errno.EROFS, "Read-only filesystem");
  }
  if ((requested & ACCESS_EXEC) !== 0 && inode.kind !== NodeKinds.DIRECTORY && mountFlags.noexec) {
    throw new VfsErrnoError(Errno.EACCES, "Filesystem mounted noexec");
  }
  if (inode.kind === NodeKinds.DEVICE && mountFlags.nodev) {
    throw new VfsErrnoError(Errno.EACCES, "Filesystem mounted nodev");
  }
  if (caller.uid === 0) {
    if (
      (requested & ACCESS_EXEC) !== 0 &&
      inode.kind !== NodeKinds.DIRECTORY &&
      (inode.mode & 0o111) === 0
    ) {
      throw new VfsErrnoError(Errno.EACCES, "Permission denied (not executable)");
    }
    return;
  }
  let shift = 0;
  if (caller.uid === inode.uid) shift = 6;
  else if (callerInGroup(caller, inode.gid)) shift = 3;
  const granted = (inode.mode >>> shift) & 0o7;
  if ((granted & requested) !== requested) {
    throw new VfsErrnoError(Errno.EACCES, "Permission denied");
  }
}

/** Enforce sticky-bit deletion rules on a directory entry (Spec Section 4). */
export function checkStickyRemoval(
  caller: CallerContext,
  parentDir: InodeRecord,
  target: InodeRecord,
): void {
  if (caller.uid === 0) return;
  if ((parentDir.mode & S_ISVTX) === 0) return;
  if (caller.uid === parentDir.uid || caller.uid === target.uid) return;
  throw new VfsErrnoError(Errno.EPERM, "Sticky bit prevents removing another owner's entry");
}

/**
 * Compute effective creation mode, uid, and inherited group uniformly across all node kinds.
 * Preserves requested execute bits after umask (POSIX open/mkdir/mknod) and inherits parent
 * gid whenever parent has S_ISGID (including symlinks).
 */
export function computeCreationAttributes(
  caller: CallerContext,
  parentDir: InodeRecord,
  requestedMode: number,
  nodeKind: "file" | "directory" | "symlink" | "fifo" | "socket",
): { readonly mode: number; readonly uid: number; readonly gid: number } {
  const inheritGid = (parentDir.mode & S_ISGID) !== 0;
  const gid = inheritGid ? parentDir.gid : caller.gid;
  if (nodeKind === NodeKinds.SYMLINK) {
    return { mode: 0o777, uid: caller.uid, gid };
  }
  const effectivePerm = requestedMode & ~caller.umask & 0o777;
  const stickyBit = nodeKind === NodeKinds.DIRECTORY ? requestedMode & S_ISVTX : 0;
  const setgidBit = nodeKind === NodeKinds.DIRECTORY && inheritGid ? S_ISGID : 0;
  return {
    mode: (effectivePerm | stickyBit | setgidBit) & MODE_MASK,
    uid: caller.uid,
    gid,
  };
}

/**
 * Sanitize chmod mode under POSIX credential policy:
 * non-root callers cannot set S_ISGID unless they belong to the inode's group,
 * and cannot set S_ISUID on an inode they do not own (owner check runs first).
 */
export function normalizeChmodMode(
  caller: CallerContext,
  inode: InodeRecord,
  requestedMode: number,
): number {
  let mode = requestedMode & MODE_MASK;
  if (caller.uid === 0) return mode;
  mode &= ~S_ISUID;
  if ((mode & S_ISGID) !== 0 && !callerInGroup(caller, inode.gid)) {
    mode &= ~S_ISGID;
  }
  return mode;
}

/** Check whether an inode or directory seal forbids a mutation (Spec Section 11.1). */
export function assertUnsealedForContent(inode: InodeRecord): void {
  if (inode.inodeSealed) {
    throw new VfsErrnoError(Errno.EPERM, "Inode is sealed against content or metadata edits");
  }
}

export function assertUnsealedDirectory(dir: InodeRecord): void {
  if (dir.treeSealed) {
    throw new VfsErrnoError(Errno.EPERM, "Directory tree is sealed against namespace edits");
  }
}

export function assertWritableMount(mountFlags: MountFlags): void {
  if (mountFlags.readOnly) {
    throw new VfsErrnoError(Errno.EROFS, "Read-only filesystem");
  }
}

export function assertOwnerOrRoot(caller: CallerContext, inode: InodeRecord): void {
  if (caller.uid === 0 || caller.uid === inode.uid) return;
  throw new VfsErrnoError(Errno.EPERM, "Operation requires inode owner or root");
}

/** Write owner-authorized archive metadata and seals onto an inode; a tree seal is directory-only. */
export function restoreInodeMetadata(
  node: {
    readonly kind: InodeRecord["kind"];
    mode: number;
    uid: number;
    gid: number;
    atimeNs: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
    inodeSealed: boolean;
    treeSealed: boolean;
  },
  meta: {
    readonly mode: number;
    readonly uid: number;
    readonly gid: number;
    readonly atimeNs: bigint;
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
    readonly inodeSeal: boolean;
    readonly treeSeal: boolean;
  },
): void {
  if (meta.treeSeal && node.kind !== NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.EINVAL, "treeSeal is only valid on directories");
  }
  node.mode = meta.mode & MODE_MASK;
  node.uid = meta.uid >>> 0;
  node.gid = meta.gid >>> 0;
  node.atimeNs = meta.atimeNs;
  node.mtimeNs = meta.mtimeNs;
  node.ctimeNs = meta.ctimeNs;
  node.inodeSealed = meta.inodeSeal;
  node.treeSealed = meta.treeSeal;
}
