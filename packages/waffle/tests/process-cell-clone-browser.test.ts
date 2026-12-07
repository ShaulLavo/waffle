import { afterEach, expect, test } from "bun:test";
import {
  onAbandonedTest,
  realGlobalWorker,
  swapGlobalWorker,
  useGlobalWorkerRestore,
} from "./helpers/test-worker.js";
import { browserStaleCellClone } from "./process-cell-clone-browser.ts";

useGlobalWorkerRestore(afterEach);
const workers: Worker[] = [];
class CellCloneWorker extends realGlobalWorker {
  constructor(url: string | URL, options?: WorkerOptions) {
    if (url !== "/cell-worker.js") throw new Error(`Unexpected fixture worker: ${url}`);
    super(new URL("./fixtures/browser-cell-clone.ts", import.meta.url), options);
    workers.push(this);
  }
}
for (const job of [false, true]) {
  test(`browser cell-clone fixture recycles its ${job ? "job" : "process"} row after return`, async () => {
    const restoreWorker = swapGlobalWorker(CellCloneWorker);
    const stopWorkers = async () => {
      for (const worker of workers.splice(0)) await worker.terminate();
    };
    const disarm = onAbandonedTest(stopWorkers);
    try {
      await browserStaleCellClone(job);
      expect(workers).toHaveLength(1);
    } finally {
      restoreWorker();
      await stopWorkers();
      disarm();
    }
  });
}
