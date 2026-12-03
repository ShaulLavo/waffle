import { installVfsKernelWorker } from "../../vfs/worker/kernel-worker.js";
import type { MountInfo } from "../../vfs/types.js";
import type {
  Entry,
  KernelWorkerRequest,
  KernelWorkerResponse,
  MountTableResult,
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
    if (reply.ok && replyMountBytes(reply.result) > 256 * 1024) {
      throw new DOMException("Injected mount table size limit", "DataCloneError");
    }
    scope.postMessage(message, transfer);
  },
};

function replyMountBytes(result: unknown): number {
  const table = result as MountTableResult<unknown> | undefined;
  const mounts =
    Array.isArray(result) && result[0]?.at instanceof Uint8Array
      ? (result as MountInfo[])
      : table?.mounts;
  return mounts?.reduce((sum, mount) => sum + mount.at.byteLength, 0) ?? 0;
}
installVfsKernelWorker(worker);

scope.onmessage = (event: MessageEvent<KernelWorkerRequest>) => {
  const request = event.data;
  if (request.type === "lookup" && request.path === "/fail-send") failures.set(request.id, "final");
  if (request.type === "lookup" && request.path === "/fail-all") failures.set(request.id, "all");
  if (request.type === "rootOpen" && request.path === "/ref-leak")
    failures.set(request.id, "final");
  if (request.type === "mountBind" && request.at === "/fail-ack") failures.set(request.id, "final");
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
