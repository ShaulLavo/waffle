import { installOpfsIoWorker } from "../vfs/diskfs/opfs-io-worker.js";
import { installVfsKernelWorker } from "../vfs/worker/kernel-worker.js";

const scope = self as unknown as {
  location?: { readonly hash?: string };
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
};

if (scope.location?.hash === "#opfs-io") {
  installOpfsIoWorker(scope);
} else {
  installVfsKernelWorker(scope);
}
