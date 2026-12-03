import { installVfsKernelWorker } from "../../vfs/worker/kernel-worker.js";
import type {
  Entry,
  KernelWorkerRequest,
  KernelWorkerResponse,
} from "../../vfs/worker/protocol.js";

const scope = self as unknown as Parameters<typeof installVfsKernelWorker>[0];
const failures = new Map<number, "final" | "all">();

const worker = {
  onmessage: null as typeof scope.onmessage,
  postMessage(message: unknown, transfer: Transferable[] = []) {
    const reply = message as KernelWorkerResponse;
    const failure = failures.get(reply.id);
    if (failure === "all" || (failure === "final" && reply.ok && !("more" in reply))) {
      throw new DOMException("Injected reply send failure", "DataCloneError");
    }
    if (reply.ok && replyTextUnits(reply.result) > 128 * 1024) {
      throw new DOMException("Injected reply size limit", "DataCloneError");
    }
    scope.postMessage(message, transfer);
  },
};
installVfsKernelWorker(worker);

scope.onmessage = (event: MessageEvent<KernelWorkerRequest>) => {
  const request = event.data;
  if (request.type === "lookup" && request.path === "/fail-send") failures.set(request.id, "final");
  if (request.type === "lookup" && request.path === "/fail-all") failures.set(request.id, "all");
  worker.onmessage?.(event);
};

function replyTextUnits(result: unknown): number {
  if (Array.isArray(result) && typeof result[0] === "string") {
    return (result as string[]).reduce((sum, path) => sum + path.length, 0);
  }
  const entry = result as Entry | undefined;
  if (entry?.kind !== "dir") return 0;
  let units = 0;
  for (const [name, child] of entry.children) {
    units += name.length;
    if (child.kind === "symlink") units += child.target.length;
  }
  return units;
}
