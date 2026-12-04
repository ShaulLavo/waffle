import type {
  KernelExitLockMessage,
  KernelWorkerRequest,
  KernelWorkerResponse,
} from "./protocol.js";

/**
 * Page-port admission for the kernel Worker's exit lock. The Worker holds the page-chosen lock
 * for its whole life, so the page's request for it is granted once the Worker's thread ends,
 * however it ended. Nothing else is admitted, not even `init`, until the lock is held, so an exit
 * during startup is reported too. `releaseExitLock` lets a page-owned (not terminated) Worker go.
 * A page without Web Locks never sends `holdExitLock`, and nothing waits.
 */
export function admitAfterExitLock(
  post: (response: KernelWorkerResponse) => void,
  serve: (request: KernelWorkerRequest) => void,
): (event: MessageEvent) => void {
  let waiting: KernelWorkerRequest[] | undefined;
  const release = Promise.withResolvers<void>();

  const admit = () => {
    const queued = waiting ?? [];
    waiting = undefined;
    for (const request of queued) serve(request);
  };

  const hold = (id: number, name: string) => {
    waiting = [];
    const refuse = (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      post({ id, ok: false, message });
      admit();
    };
    const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
    if (!locks) {
      refuse(new Error("Web Locks API is unavailable"));
      return;
    }
    locks
      .request(name, () => {
        post({ id, ok: true });
        admit();
        return release.promise;
      })
      // Stolen once held: the page's waiter is granted, which is the accepted outcome.
      .catch(refuse);
  };

  return (event: MessageEvent) => {
    const message = event.data as KernelWorkerRequest | KernelExitLockMessage;
    if (message.type === "holdExitLock") {
      hold(message.id, message.name);
      return;
    }
    if (message.type === "releaseExitLock") {
      release.resolve();
      return;
    }
    if (waiting) {
      waiting.push(message);
      return;
    }
    serve(message);
  };
}
