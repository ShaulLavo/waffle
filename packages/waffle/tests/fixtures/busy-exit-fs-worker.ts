import { installVfsKernelWorker } from "../../vfs/worker/kernel-worker.js";
import type { KernelWorkerRequest, KernelWorkerResponse } from "../../vfs/worker/protocol.js";

let words: Int32Array<SharedArrayBuffer> | undefined;
let disposal: number | undefined;
const scope = {
  onmessage: null as ((event: MessageEvent) => void) | null,
  postMessage(message: KernelWorkerResponse, transfer?: Transferable[]) {
    self.postMessage(message, { transfer: transfer ?? [] });
    if (!words || message.id !== disposal || !message.ok) return;
    while (Atomics.load(words, 1) === 0) Atomics.add(words, 0, 1);
  },
};
installVfsKernelWorker(scope);
self.onmessage = ({
  data,
}: MessageEvent<KernelWorkerRequest | { type: "spin"; lane: SharedArrayBuffer }>) => {
  if (data.type === "spin") {
    words = new Int32Array(data.lane, data.lane.byteLength - 8);
    return;
  }
  if (data.type === "dispose") disposal = data.id;
  scope.onmessage?.(new MessageEvent("message", { data }));
};
