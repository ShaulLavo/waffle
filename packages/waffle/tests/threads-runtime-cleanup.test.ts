import { afterEach, expect, test } from "bun:test";
import {
  realGlobalWorker,
  swapGlobalWorker,
  useGlobalWorkerRestore,
} from "./helpers/test-worker.js";
import { cleanupThreadRuntime } from "./threads-runtime-cleanup.js";

useGlobalWorkerRestore(afterEach);

test("teardown restores the Worker and releases its observer after cleanup failures", async () => {
  let retained: WebAssembly.Memory | undefined = new WebAssembly.Memory({ initial: 1 });
  const events: string[] = [];
  const restoreWorker = swapGlobalWorker(class extends realGlobalWorker {});
  try {
    await expect(
      cleanupThreadRuntime({
        release: [
          () => {
            events.push("release");
            throw new Error("release failed");
          },
          () => {
            events.push("descriptors");
          },
        ],
        dispose: async () => {
          events.push("dispose");
          throw new Error("dispose failed");
        },
        workers: [
          {
            terminate() {
              events.push("first worker");
              throw new Error("worker failed");
            },
          },
          {
            terminate() {
              events.push("second worker");
            },
          },
        ],
        restore: () => {
          retained = undefined;
          restoreWorker();
          events.push("restore");
        },
      }),
    ).rejects.toThrow("Runtime thread cleanup failed");
    expect(events).toEqual([
      "release",
      "descriptors",
      "dispose",
      "first worker",
      "second worker",
      "restore",
    ]);
    expect(retained).toBeUndefined();
    expect(globalThis.Worker).toBe(realGlobalWorker);
  } finally {
    restoreWorker();
  }
});
