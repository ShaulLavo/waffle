import { Errno, VfsErrnoError, isVfsErrnoError } from "./errno.js"
import type { FilesystemDriver, InodeRecord } from "./types.js"

/**
 * A path walk returns an inode that nothing pins yet, so a concurrent rename or unlink can free it
 * before the caller uses it. A live inode never reports ENOENT, so ENOENT from the first call on
 * a walked inode means it vanished in that gap. Like Linux's `retry_estale`, the caller then walks
 * the path again and gets whatever the entry names now.
 */
class VanishedInodeError extends VfsErrnoError {
  constructor() {
    super(Errno.ESTALE, "Inode was freed between path lookup and use")
  }
}

/** Each retry needs a rename or unlink to land inside a microtask-sized gap, so a few suffice. */
export const WALK_ATTEMPTS = 8

/** Run a walk-then-use `attempt`, walking again while its inode vanishes before use. */
export async function retryVanishedInode<T>(attempt: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await attempt()
    } catch (err) {
      if (!(err instanceof VanishedInodeError) || tries >= WALK_ATTEMPTS) throw err
    }
  }
}

/**
 * Run `attempt` once more if it failed with `ESTALE`: a revision it read changed under it, as a
 * host directory mount reports. The second failure is the caller's.
 */
export async function retryStaleRevision<T>(attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt()
  } catch (err) {
    if (err instanceof VanishedInodeError) throw err
    if (!isVfsErrnoError(err) || err.errno !== Errno.ESTALE) throw err
    return attempt()
  }
}

/** `err` from the first call on a walked inode, with ENOENT reported as a vanished inode. */
export function vanishedIfGone(err: unknown): unknown {
  return isVfsErrnoError(err) && err.errno === Errno.ENOENT ? new VanishedInodeError() : err
}

/** Await the first call on a walked inode, reporting its ENOENT as a vanished inode. */
export async function useWalkedInode<T>(call: Promise<T>): Promise<T> {
  try {
    return await call
  } catch (err) {
    throw vanishedIfGone(err)
  }
}

/** Pin a walked inode, reporting one the driver is already reclaiming as vanished. */
export function retainWalkedInode(
  driver: Pick<FilesystemDriver, "retainOpen" | "tryRetainOpen">,
  inode: InodeRecord,
): void {
  if (!driver.tryRetainOpen) {
    driver.retainOpen(inode.ino, inode)
    return
  }
  if (!driver.tryRetainOpen(inode.ino)) throw new VanishedInodeError()
}
