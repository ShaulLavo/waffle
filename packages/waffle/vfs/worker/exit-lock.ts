import {
  KERNEL_EXITED,
  type KernelExitLockMessage,
  type KernelWorkerNotification,
  type KernelWorkerRequest,
  type KernelWorkerResponse,
} from "./protocol.js";

/**
 * Page-port admission for the kernel Worker's exit lock. The Worker holds the page-chosen lock
 * for its whole life, so the page's request for it is granted once the Worker's thread ends,
 * however it ended. Nothing else is admitted, not even `init`, until the lock is held, so an exit
 * during startup is reported too. A lock taken from the Worker is reported as `owner-lost`, since
 * the taker may keep it from the page's waiter. `releaseExitLock` lets a Worker the page keeps
 * alive drop its current lock; each `holdExitLock` gets its own release. A page without Web Locks
 * never sends `holdExitLock`, and nothing waits.
 */
export function admitAfterExitLock(
  page: { postMessage(message: unknown): void },
  serve: (request: KernelWorkerRequest) => void,
): (event: MessageEvent) => void {
  const send = (message: KernelWorkerResponse | KernelWorkerNotification) =>
    page.postMessage(message);
  let waiting: KernelWorkerRequest[] | undefined;
  let release: (() => void) | undefined;

  const admit = () => {
    const queued = waiting ?? [];
    waiting = undefined;
    for (const request of queued) serve(request);
  };

  const hold = (id: number, name: string) => {
    waiting = [];
    const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
    if (!locks) {
      send({ id, ok: false, message: "Web Locks API is unavailable" });
      admit();
      return;
    }
    const released = Promise.withResolvers<void>();
    release = released.resolve;
    let held = false;
    locks
      .request(name, () => {
        held = true;
        send({ id, ok: true });
        admit();
        return released.promise;
      })
      .catch((error: unknown) => {
        if (held) {
          send({ type: "owner-lost", message: KERNEL_EXITED });
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        send({ id, ok: false, message });
        admit();
      });
  };

  return (event: MessageEvent) => {
    const message = event.data as KernelWorkerRequest | KernelExitLockMessage;
    if (message.type === "holdExitLock") {
      hold(message.id, message.name);
      return;
    }
    if (message.type === "releaseExitLock") {
      release?.();
      release = undefined;
      return;
    }
    if (waiting) {
      waiting.push(message);
      return;
    }
    serve(message);
  };
}
