import { Errno, VfsErrnoError, isVfsErrnoError } from "./errno.js";

/**
 * A path walk returns an inode that nothing pins yet, so a concurrent rename or unlink can free it
 * before the caller uses it. A live inode never reports ENOENT, so ENOENT from the first call on
 * a walked inode means it vanished in that gap. Like Linux's `retry_estale`, the caller then walks
 * the path again and gets whatever the entry names now.
 */
export class VanishedInodeError extends VfsErrnoError {
  constructor() {
    super(Errno.ESTALE, "Inode was freed between path lookup and use");
  }
}

/** Each retry needs a rename or unlink to land inside a microtask-sized gap, so a few suffice. */
const WALK_ATTEMPTS = 8;

/** Run a walk-then-use `attempt`, walking again while its inode vanishes before use. */
export async function retryVanishedInode<T>(attempt: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await attempt();
    } catch (err) {
      if (!(err instanceof VanishedInodeError) || tries >= WALK_ATTEMPTS) throw err;
    }
  }
}

/** Await the first call on a walked inode, reporting its ENOENT as a vanished inode. */
export async function useWalkedInode<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) throw new VanishedInodeError();
    throw err;
  }
}
