import { installOpfsIoWorker } from "../../vfs/diskfs/opfs-io-worker.js";

const scope = {
  onmessage: null as ((event: MessageEvent) => void) | null,
  postMessage(message: unknown, transfer?: Transferable[]) {
    self.postMessage(message, { transfer: transfer ?? [] });
  },
};

installOpfsIoWorker(scope);

self.onmessage = (event: MessageEvent) => {
  const data = event.data as { readonly type?: string; readonly buffer?: SharedArrayBuffer } | null;
  if (data?.type === "spin" && data.buffer) {
    const words = new Int32Array(data.buffer);
    while (Atomics.load(words, 1) === 0) Atomics.add(words, 0, 1);
    return;
  }
  scope.onmessage?.(event);
};
