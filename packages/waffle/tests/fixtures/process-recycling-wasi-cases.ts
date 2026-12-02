import { fdReopenCases } from "./fd-reopen-cases.js";
import { nestedWasi } from "./nested-wasi.js";

export interface WasiWorkerCase {
  readonly label: string;
  run(): void;
}

/**
 * Native WASI cases whose test filesystem answers through synchronous VFS lane calls. Browsers
 * forbid `Atomics.wait` on the page thread, so the page runs these inside
 * `process-recycling-wasi-worker.ts`.
 */
export const wasiWorkerCases: readonly WasiWorkerCase[] = [false, true]
  .map((shared): WasiWorkerCase => ({
    label: `nested native WASI: memory growth, I/O and context exit (shared=${shared})`,
    run: () => nestedWasi(shared),
  }))
  .concat(fdReopenCases().map(({ label, run }) => ({ label, run: () => run() })));
