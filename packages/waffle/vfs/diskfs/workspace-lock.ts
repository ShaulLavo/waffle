import { Errno, VfsErrnoError } from "../errno.js";
import { objectFreeze } from "../../proc/intrinsics/core.js";

/** What opening a workspace does when another owner holds its lock. */
export const WorkspaceBusy = objectFreeze({
  ERROR: "error",
  WAIT: "wait",
} as const);
export type WorkspaceBusy = (typeof WorkspaceBusy)[keyof typeof WorkspaceBusy];

/**
 * The workspace's exclusive cross-tab Web Lock. Every owner of a workspace takes it, whatever
 * disk holds the volume (IndexedDB or OPFS), so one busy check sees them all.
 */
const WORKSPACE_LOCK_PREFIX = "waffle-diskfs-lock-";
export const workspaceLockName = (workspace: string): string =>
  `${WORKSPACE_LOCK_PREFIX}${workspace}`;

/** Whether the platform has Web Locks to hold a workspace lease with. */
export function hasWebLocks(): boolean {
  return typeof navigator !== "undefined" && navigator.locks !== undefined;
}

/**
 * Every workspace an owner of this origin holds exclusively now. A shared hold is a probe asking
 * whether the workspace is free, never an owner. Requests no lock. A query the browser denies
 * fails `EACCES`, any other failure `EIO`.
 */
export async function heldWorkspaceLocks(): Promise<ReadonlySet<string>> {
  if (!hasWebLocks()) return new Set();
  let snapshot: LockManagerSnapshot;
  try {
    snapshot = await navigator.locks.query();
  } catch (error) {
    const denied = error instanceof DOMException && error.name === "SecurityError";
    throw new VfsErrnoError(denied ? Errno.EACCES : Errno.EIO, `Web Locks query failed: ${error}`);
  }
  const { held = [] } = snapshot;
  return new Set(
    held.flatMap((lock) =>
      lock.mode === "exclusive" && lock.name?.startsWith(WORKSPACE_LOCK_PREFIX)
        ? [lock.name.slice(WORKSPACE_LOCK_PREFIX.length)]
        : [],
    ),
  );
}

/**
 * Hold `workspace`'s lock until the returned release runs. `WorkspaceBusy.ERROR` fails EBUSY at
 * once; `WorkspaceBusy.WAIT` waits until `signal` aborts, then rejects with its reason.
 */
export function acquireWorkspaceLock(
  workspace: string,
  onBusy: WorkspaceBusy,
  signal: AbortSignal | undefined,
): Promise<() => void> {
  if (!hasWebLocks()) {
    return Promise.reject(
      new VfsErrnoError(
        Errno.ENOTSUP,
        "Web Locks API is required for exclusive workspace ownership",
      ),
    );
  }
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<() => void>((resolve, reject) => {
    void navigator.locks
      .request(workspaceLockName(workspace), lockOptions(onBusy, signal), (lock) => {
        if (!lock) {
          reject(new VfsErrnoError(Errno.EBUSY, "Workspace is open in another owner"));
          return;
        }
        return new Promise<void>((release) => {
          resolve(release);
        });
      })
      .catch(reject);
  });
}

/** Web Locks refuses `ifAvailable` with `signal`: only a waiting request is abortable. */
function lockOptions(onBusy: WorkspaceBusy, signal: AbortSignal | undefined): LockOptions {
  if (onBusy === WorkspaceBusy.ERROR) return { mode: "exclusive", ifAvailable: true };
  return signal ? { mode: "exclusive", signal } : { mode: "exclusive" };
}
