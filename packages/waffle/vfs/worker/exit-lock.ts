import {
  KERNEL_EXITED,
  type KernelExitLockMessage,
  type KernelWorkerNotification,
  type KernelWorkerRequest,
} from "./protocol.js";

/**
 * Page-port admission for the kernel Worker's exit lock. The Worker holds the page-chosen lock
 * for its whole life, so the page's request for it is granted once the Worker's thread ends,
 * however it ended. Nothing else is admitted, not even `init`, until the lock is held, so an exit
 * during startup is reported too. A lock taken from the Worker is reported as `owner-lost`, since
 * the taker may keep it from the page's waiter. `releaseExitLock` lets a Worker the page keeps
 * alive drop that lock; every message names its lock, so a client that shares this Worker with
 * an earlier one never acts on the earlier lock. A page without Web Locks never sends
 * `holdExitLock`, and nothing waits.
 */
export function admitAfterExitLock(
  page: { postMessage(message: unknown): void },
  serve: (request: KernelWorkerRequest) => void,
): (event: MessageEvent) => void {
  const send = (message: KernelWorkerNotification) => page.postMessage(message);
  let waiting: KernelWorkerRequest[] | undefined;
  const releases = new Map<string, () => void>();

  const admit = () => {
    const queued = waiting ?? [];
    waiting = undefined;
    for (const request of queued) serve(request);
  };

  const hold = (name: string) => {
    waiting = [];
    const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
    if (!locks) {
      send({ type: "exit-lock", name, held: false });
      admit();
      return;
    }
    const released = Promise.withResolvers<void>();
    releases.set(name, released.resolve);
    let held = false;
    locks
      .request(name, () => {
        held = true;
        send({ type: "exit-lock", name, held: true });
        admit();
        return released.promise;
      })
      .catch(() => {
        releases.delete(name);
        if (held) {
          send({ type: "owner-lost", message: KERNEL_EXITED, exitLock: name });
          return;
        }
        send({ type: "exit-lock", name, held: false });
        admit();
      });
  };

  return (event: MessageEvent) => {
    const message = event.data as KernelWorkerRequest | KernelExitLockMessage;
    if (message.type === "holdExitLock") {
      hold(message.name);
      return;
    }
    if (message.type === "releaseExitLock") {
      releases.get(message.name)?.();
      releases.delete(message.name);
      return;
    }
    if (waiting) {
      waiting.push(message);
      return;
    }
    serve(message);
  };
}
