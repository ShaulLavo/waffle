import { Errno, VfsErrnoError } from "./errno.js";
import type { CallerContext, InodeRecord, MountFlags } from "./types.js";

export const ACCESS_READ = 4;
export const ACCESS_WRITE = 2;
export const ACCESS_EXEC = 1;

export const MODE_MASK = 0o7777;
export const S_ISUID = 0o4000;
export const S_ISGID = 0o2000;
export const S_ISVTX = 0o1000;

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
  if ((requested & ACCESS_EXEC) !== 0 && inode.kind !== "directory" && mountFlags.noexec) {
    throw new VfsErrnoError(Errno.EACCES, "Filesystem mounted noexec");
  }
  if (inode.kind === "device" && mountFlags.nodev) {
    throw new VfsErrnoError(Errno.EACCES, "Filesystem mounted nodev");
  }
  if (caller.uid === 0) {
    // Root bypasses r/w checks, but executing a non-directory still requires at least one x bit.
    if (
      (requested & ACCESS_EXEC) !== 0 &&
      inode.kind !== "directory" &&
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

/** Compute effective creation mode with umask and parent setgid inheritance. */
export function computeCreationAttributes(
  caller: CallerContext,
  parentDir: InodeRecord,
  requestedMode: number,
  isDirectory: boolean,
): { readonly mode: number; readonly uid: number; readonly gid: number } {
  const baseMask = isDirectory ? 0o777 : 0o666;
  const effectivePerm = requestedMode & ~caller.umask & (baseMask | S_ISVTX);
  const inheritGid = (parentDir.mode & S_ISGID) !== 0;
  const gid = inheritGid ? parentDir.gid : caller.gid;
  const setgidBit = isDirectory && inheritGid ? S_ISGID : 0;
  return {
    mode: (effectivePerm | setgidBit) & MODE_MASK,
    uid: caller.uid,
    gid,
  };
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
