import { installVfsKernelWorker } from "../../vfs/worker/kernel-worker.js";

/**
 * The real kernel Worker, except that it calls `self.close()` instead of answering a trigger,
 * which fires no error event. The hash picks the trigger: none for a `stat` of `/exit-silently`,
 * `#dispose` for the disposal, `#init` for startup. The kernel admits init only after its exit
 * lock is held, so `#init` closes once that reply is out, as a startup crash would.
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

scope.postMessage = (message, transfer) => {
  send(message, transfer);
  if ((message as { readonly id?: number }).id === armId) armed.resolve();
};

function triggered(request: { readonly type: string; readonly path?: string }): boolean {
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
  scope.close();
};
