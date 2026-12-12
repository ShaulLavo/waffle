import type { MountNode } from "./engine-helpers.js"
import { Errno, VfsErrnoError } from "./errno.js"

// Allow the same time for a final storage sync as the default filesystem shutdown wait.
const UNMOUNT_COMMIT_TIMEOUT_MS = 10_000

export interface UnmountOptions {
  /** Detach a referenced mount instead of failing with EBUSY. */
  readonly detach?: boolean
  /** Runs inside the mutation, after new references are fenced, when nothing references the mount. */
  readonly beforeDriverRelease?: () => Promise<void>
  /** Limit the time the final commit can hold the mutation queue. */
  readonly commitTimeoutMs?: number
}

/**
 * Fence new references before the final commit. A referenced lazy detach skips the
 * commit and leaves release to the last reference. Return synchronously in that case
 * so the engine can detach the mount in this same turn.
 */
export function fenceUnmount(node: MountNode, options?: UnmountOptions): Promise<void> | undefined {
  if (node.children.size > 0) {
    throw new VfsErrnoError(Errno.EBUSY, "Mount has active child mounts")
  }
  if (node.refCount > 0 && !options?.detach) {
    throw new VfsErrnoError(Errno.EBUSY, "Mount is busy (active open files or capabilities)")
  }
  node.unmounting = true
  if (node.refCount > 0 || !options?.beforeDriverRelease) return undefined
  return commitBeforeDetach(node, options.beforeDriverRelease, options.commitTimeoutMs)
}

/**
 * Diskfs keeps any outstanding I/O. A late completion cannot detach the mount, and
 * the next unmount syncs again to cover writes admitted since the timeout.
 */
async function commitBeforeDetach(
  node: MountNode,
  commit: () => Promise<void>,
  timeoutMs = UNMOUNT_COMMIT_TIMEOUT_MS,
): Promise<void> {
  const expired = Promise.withResolvers<never>()
  const timer = setTimeout(
    () => expired.reject(new VfsErrnoError(Errno.EIO, "Unmount commit timed out. Mount retained")),
    timeoutMs,
  )
  try {
    await Promise.race([commit(), expired.promise])
  } catch (error) {
    node.unmounting = false
    throw error
  } finally {
    clearTimeout(timer)
  }
}
