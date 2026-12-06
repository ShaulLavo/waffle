import { installVfsKernelWorker } from "../../vfs/worker/kernel-worker.js";

/**
 * The real kernel Worker, except that it calls `self.close()` instead of answering a trigger,
 * which fires no error event. Triggers are served first and closed on their answer, so the kernel
 * admits them as it would any request. The hash picks the trigger: none for a `stat` of
 * `/exit-silently` (served as a stat of `/`), `#dispose` for the disposal, `#init` for startup,
 * `#startup` for the exit-lock answer (the lock is held, `init` dropped unserved).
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
/** Requests the kernel serves but never answers: it closes instead. */
const doomed = new Set<number>();

scope.postMessage = (message, transfer) => {
  if (doomed.has((message as { readonly id?: number }).id ?? -1)) {
    scope.close();
    return;
  }
  send(message, transfer);
};

function triggered(request: { readonly type: string; readonly path?: string }): boolean {
  if (trigger === "startup") return true;
  if (request.type !== trigger) return false;
  return trigger !== "stat" || request.path === "/exit-silently";
}

scope.onmessage = (event: MessageEvent) => {
  const request = event.data as { readonly type: string; readonly id: number };
  if (!triggered(request)) {
    serve(event);
    return;
  }
  if (trigger === "startup") {
    // `init` never runs; the Worker closes once the exit-lock answer is out.
    if (request.type !== "holdLifetime") return;
    serve(event);
    const posted = scope.postMessage;
    scope.postMessage = (message, transfer) => {
      posted(message, transfer);
      if ((message as { readonly type?: string }).type === "worker-lifetime") scope.close();
    };
    return;
  }
  doomed.add(request.id);
  const data = trigger === "stat" ? { ...request, path: "/" } : request;
  serve(new MessageEvent("message", { data }));
};
