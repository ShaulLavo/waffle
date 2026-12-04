import { LifetimeLockHolder } from "../../core/lifetime-lock.js";
import type {
  KernelExitLockRequest,
  KernelWorkerRequest,
  KernelWorkerResponse,
} from "./protocol.js";

/**
 * Page-port admission for the kernel Worker's exit locks (core/lifetime-lock.ts). Each
 * `holdExitLock` is confirmed with a part once the lock manager has its anchor requests, and
 * answered with this Worker's lock client id once its exit lock is identified.
 *
 * Other requests wait behind each arm, so any later answer tells the page the arm is in place: the
 * first arm until it is answered, so the page is watching before startup runs; later arms only
 * until confirmed, which nobody can delay. A page without Web Locks never sends one, and nothing
 * waits.
 */
export function admitAfterExitLock(
  post: (response: KernelWorkerResponse) => void,
  serve: (request: KernelWorkerRequest) => void,
): (event: MessageEvent) => void {
  const holder = new LifetimeLockHolder();
  let waiting: KernelWorkerRequest[] = [];
  let arms = 0;
  let open = 0;

  const admit = () => {
    if (--open > 0) return;
    const queued = waiting;
    waiting = [];
    for (const request of queued) serve(request);
  };

  const hold = (request: KernelExitLockRequest) => {
    const first = arms++ === 0;
    let passed = false;
    const pass = () => {
      if (passed) return;
      passed = true;
      admit();
    };
    open++;
    const confirm = () => {
      post({ id: request.id, ok: true, more: true });
      if (!first) pass();
    };
    void holder
      .hold(request, confirm)
      .then(
        (client) => post({ id: request.id, ok: true, result: client }),
        (error: unknown) =>
          post({
            id: request.id,
            ok: false,
            message: error instanceof Error ? error.message : String(error),
          }),
      )
      .then(pass);
  };

  return (event: MessageEvent) => {
    const request = event.data as KernelWorkerRequest | KernelExitLockRequest;
    if (request.type === "holdExitLock") {
      hold(request);
      return;
    }
    if (open > 0) {
      waiting.push(request);
      return;
    }
    serve(request);
  };
}
