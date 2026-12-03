import { Errno, VfsErrnoError } from "../errno.js";

/**
 * The workspace's exclusive cross-tab Web Lock. Every owner of a workspace takes it, whatever
 * disk holds the volume (IndexedDB or OPFS), so one busy check sees them all.
 */
export const workspaceLockName = (workspace: string): string => `waffle-diskfs-lock-${workspace}`;

/** Whether the platform has Web Locks to hold a workspace lease with. */
export function hasWebLocks(): boolean {
  return typeof navigator !== "undefined" && navigator.locks !== undefined;
}

/**
 * Hold `workspace`'s lock until the returned release runs. `onBusy: "error"` fails EBUSY at
 * once; `onBusy: "wait"` waits until `signal` aborts, then rejects with its reason.
 */
export function acquireWorkspaceLock(
  workspace: string,
  onBusy: "error" | "wait",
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
function lockOptions(onBusy: "error" | "wait", signal: AbortSignal | undefined): LockOptions {
  if (onBusy === "error") return { mode: "exclusive", ifAvailable: true };
  return signal ? { mode: "exclusive", signal } : { mode: "exclusive" };
}
