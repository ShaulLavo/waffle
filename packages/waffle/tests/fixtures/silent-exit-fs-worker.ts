import { installVfsKernelWorker } from "../../vfs/worker/kernel-worker.js";

/**
 * The real kernel Worker, except that it calls `self.close()` instead of answering a trigger,
 * which fires no error event: a `stat` of `/exit-silently`, or with `#dispose`, the disposal.
 */
const scope = self as unknown as {
  location: { readonly hash: string };
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  close(): void;
};
installVfsKernelWorker(scope);
const serve = scope.onmessage!;
const trigger = scope.location.hash === "#dispose" ? "dispose" : "stat";
scope.onmessage = (event: MessageEvent) => {
  const request = event.data as { readonly type: string; readonly path?: string };
  const triggered =
    request.type === trigger && (trigger === "dispose" || request.path === "/exit-silently");
  if (!triggered) {
    serve(event);
    return;
  }
  scope.close();
};
