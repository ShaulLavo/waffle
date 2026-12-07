import { installOpfsIoWorker } from "../vfs/diskfs/opfs-io-worker.js";

// The page's OPFS I/O Worker when the runtime starts its own filesystem Worker. A page that
// passes its own filesystem Worker URL gets that script with `#opfs-io` instead (`fs-worker.ts`).
installOpfsIoWorker(
  self as unknown as {
    onmessage: ((event: MessageEvent) => void) | null;
    postMessage(message: unknown, transfer?: Transferable[]): void;
  },
);
