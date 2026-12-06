import { parentPort } from "node:worker_threads";
import { installVfsKernelWorker } from "../../vfs/worker/kernel-worker.js";
import { nodeWorkerTransfers } from "./node-worker-transfers.js";

/** The real filesystem kernel Worker, on a Node `worker_threads` port. */
const port = parentPort!;
const scope: Parameters<typeof installVfsKernelWorker>[0] = {
  onmessage: null,
  postMessage: (message, transfer) => port.postMessage(message, nodeWorkerTransfers(transfer)),
};
installVfsKernelWorker(scope);
port.on("message", (data) => scope.onmessage?.({ data } as MessageEvent));
