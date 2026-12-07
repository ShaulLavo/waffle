import { Worker as NodeWorker } from "node:worker_threads";
import { onAbandonedTest, swapGlobalWorker } from "../helpers/global-worker.js";
import { nodeWorkerTransfers } from "./node-worker-transfers.js";

export function installExecNodeWorkers(): () => void {
  const created = new Set<NodeWorker>();
  class HostWorker {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: { message: string; error: Error; preventDefault(): void }) => void) | null =
      null;
    readonly native: NodeWorker;
    stopping?: Promise<void>;
    private readonly closeListeners = new Set<(event: Event) => void>();
    constructor(url: string | URL) {
      this.native = new NodeWorker(typeof url === "string" ? new URL(url) : url);
      created.add(this.native);
      this.native.on("exit", () => {
        created.delete(this.native);
        for (const listener of Array.from(this.closeListeners))
          listener({ isTrusted: true } as Event);
        this.closeListeners.clear();
      });
      this.native.on("message", (data) => this.onmessage?.({ data }));
      this.native.on("error", (error) => {
        const fault = error instanceof Error ? error : new Error(String(error));
        this.onerror?.({ message: fault.message, error: fault, preventDefault() {} });
      });
    }
    addEventListener(type: string, listener: (event: Event) => void) {
      if (type === "close") this.closeListeners.add(listener);
    }
    removeEventListener(type: string, listener: (event: Event) => void) {
      if (type === "close") this.closeListeners.delete(listener);
    }
    postMessage(message: unknown, transfer?: Transferable[]) {
      this.native.postMessage(message, nodeWorkerTransfers(transfer));
    }
    terminate(): Promise<void> {
      created.delete(this.native);
      return (this.stopping ??= this.native.terminate().then(() => {}));
    }
  }
  const restoreWorker = swapGlobalWorker(HostWorker);
  const disarm = onAbandonedTest(() =>
    Promise.all(Array.from(created, (worker) => worker.terminate())),
  );
  return () => {
    restoreWorker();
    disarm();
  };
}
