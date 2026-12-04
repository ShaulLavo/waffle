import { installVfsKernelWorker } from "../../vfs/worker/kernel-worker.js";

/**
 * The real kernel Worker, except that it calls `self.close()` instead of answering a trigger,
 * which fires no error event. The hash picks the trigger: none for a `stat` of `/exit-silently`
 * (served as a stat of `/` and closed on its answer, so the kernel admits it like any request),
 * `#dispose` for the disposal, `#init` for startup, `#rearm` for the page's second exit-lock arm
 * (it never gets an answer). The kernel admits init only after its exit lock is held, so `#init`
 * closes once its final reply is out, as a startup crash would.
 */
const scope = self as unknown as {
  location: { readonly hash: string };
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  close(): void;
};
installVfsKernelWorker(scope);
const serve = scope.onmessage!;
const send = scope.postMessage.bind(scope);
const trigger = scope.location.hash.slice(1) || "stat";
const armed = Promise.withResolvers<void>();
let armId: number | undefined;
let arms = 0;
/** Requests the kernel serves but never answers: it closes instead, once admitted and handled. */
const doomed = new Set<number>();

scope.postMessage = (message, transfer) => {
  const reply = message as { readonly id?: number; readonly more?: true };
  if (reply.id !== undefined && doomed.has(reply.id)) {
    scope.close();
    return;
  }
  send(message, transfer);
  if (reply.id === armId && !reply.more) armed.resolve();
};

function triggered(request: { readonly type: string; readonly path?: string }): boolean {
  if (trigger === "rearm") return request.type === "holdExitLock" && ++arms === 2;
  if (request.type !== trigger) return false;
  return trigger !== "stat" || request.path === "/exit-silently";
}

scope.onmessage = (event: MessageEvent) => {
  const request = event.data as { readonly type: string; readonly id: number };
  if (request.type === "holdExitLock") armId = request.id;
  if (!triggered(request)) {
    serve(event);
    return;
  }
  if (trigger === "init") {
    void armed.promise.then(() => scope.close());
    return;
  }
  if (trigger === "stat") {
    // Serve a harmless stat in its place, so the kernel admits it as it would the real one.
    doomed.add(request.id);
    serve(new MessageEvent("message", { data: { ...request, path: "/" } }));
    return;
  }
  scope.close();
};
