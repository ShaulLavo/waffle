import type { afterEach } from "bun:test";
import { drainGlobalWorkerRestores } from "./global-worker.js";

export { onAbandonedTest, realGlobalWorker, swapGlobalWorker } from "./global-worker.js";

/**
 * Registers this test file's `afterEach` restore hook for `globalThis.Worker` and any abandoned
 * test cleanups. Call once at the top level of every test file that swaps `globalThis.Worker`
 * directly or through a shared fixture (never at module load time inside a helper).
 */
export function useGlobalWorkerRestore(register: typeof afterEach): void {
  register(async () => {
    await drainGlobalWorkerRestores();
  });
}
