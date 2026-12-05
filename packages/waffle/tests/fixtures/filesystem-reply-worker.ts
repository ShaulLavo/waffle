import { installVfsKernelWorker, VfsKernelWorkerHost } from "../../vfs/worker/kernel-worker.js";
import { FaultingMemoryDisk } from "../../vfs/diskfs/disk.js";
import { VfsEngine } from "../../vfs/engine.js";
import type { MountInfo, SyncResult } from "../../vfs/types.js";
import type {
  Entry,
  KernelWorkerInitResult,
  KernelWorkerRequest,
  KernelWorkerResponse,
} from "../../vfs/worker/protocol.js";

const scope = self as unknown as Parameters<typeof installVfsKernelWorker>[0];
const failures = new Map<number, "final" | "all" | "first">();

// Run the real diskfs mount and reply path without a browser storage dependency.
Object.defineProperty(VfsKernelWorkerHost.prototype, "openIndexedDbDisk", {
  value: async (workspace: string) => {
    if (workspace === "must-not-open" || new TextEncoder().encode(workspace).length > 1024) {
      throw new Error("An invalid startup or mount reached disk open");
    }
    return { disk: new FaultingMemoryDisk(), close: async () => {} };
  },
});

const worker = {
  onmessage: null as typeof scope.onmessage,
  postMessage(message: unknown, transfer: Transferable[] = []) {
    const reply = message as KernelWorkerResponse;
    const failure = failures.get(reply.id);
    // "first" fails only the first send, so the kernel's small fallback reply gets through.
    if (failure === "first") failures.delete(reply.id);
    if (
      failure === "all" ||
      failure === "first" ||
      (failure === "final" && reply.ok && !("more" in reply))
    ) {
      throw new DOMException("Injected reply send failure", "DataCloneError");
    }
    if (reply.ok && replyTextUnits(reply.result) > 128 * 1024) {
      throw new DOMException("Injected reply size limit", "DataCloneError");
    }
    if (reply.ok && replyArrayBytes(reply.result) > 256 * 1024) {
      throw new DOMException("Injected reply array size limit", "DataCloneError");
    }
    scope.postMessage(message, transfer);
  },
};

function replyArrayBytes(result: unknown): number {
  const rows = Array.isArray(result)
    ? (result as (MountInfo | SyncResult | string)[])
    : (result as KernelWorkerInitResult | undefined)?.mounts;
  if (!rows) return 0;
  return rows.reduce((sum, row) => {
    if (typeof row === "string") return sum + 2 * row.length;
    if (typeof row !== "object" || row === null) return sum;
    const pathBytes = "at" in row ? row.at.byteLength : 0;
    const volumeBytes = "volume" in row ? 2 * (row.volume?.length ?? 0) : 0;
    return sum + pathBytes + volumeBytes;
  }, 0);
}
const host = installVfsKernelWorker(worker);
const createSocketNode = VfsEngine.prototype.createSocketNode;
VfsEngine.prototype.createSocketNode = async function (...args) {
  const created = await createSocketNode.apply(this, args);
  const path = new TextDecoder().decode(args[0]);
  if (path === "/before/sock" || path === "sock") {
    const { response } = await host.handleRequest({
      id: -1,
      type: "rename",
      from: "/before",
      to: "/after",
    });
    if (!response.ok) throw new Error(response.message);
  }
  return created;
};

scope.onmessage = (event: MessageEvent<KernelWorkerRequest>) => {
  const request = event.data;
  if (request.type === "lookup" && request.path === "/fail-send") failures.set(request.id, "final");
  if (request.type === "lookup" && request.path === "/fail-all") failures.set(request.id, "all");
  if (request.type === "rootOpen" && request.path === "/ref-leak")
    failures.set(request.id, "final");
  if (request.type === "mountBind" && request.at === "/fail-ack") failures.set(request.id, "final");
  if (request.type === "viewPort") {
    const first = request.terminals.some(({ id }) => id === "fail-first-reply");
    failures.set(request.id, first ? "first" : "final");
  }
  if (request.type === "bindSocketPath" && request.path === "/before/sock") {
    failures.set(request.id, "final");
  }
  worker.onmessage?.(event);
};

function replyTextUnits(result: unknown): number {
  const entry = result as Entry | undefined;
  if (entry?.kind !== "dir") return 0;
  let units = 0;
  for (const [name, child] of entry.children) {
    units += name.length;
    if (child.kind === "symlink") units += child.target.length;
  }
  return units;
}
