import type { stockLocks } from "./program-wasi-lock-table.ts";
import { installRuntimeSourceResolution } from "./runtime-source.ts";

export type { StockLockPreview1 } from "./program-wasi-lock-table.ts";

/** Builds the stock host's lock imports for one command; see program-wasi-lock-table.ts. */
export type StockLocks = typeof stockLocks;

let loading: Promise<StockLocks> | undefined;

/**
 * Load the stock host's lock table. The kernel's lock table is runtime source, which Node loads
 * only through the resolution tools/runtime-source.ts installs, so nothing loads or registers
 * until a caller asks for the table.
 */
export function loadStockLocks(): Promise<StockLocks> {
  loading ??= importLockTable();
  return loading;
}

async function importLockTable(): Promise<StockLocks> {
  installRuntimeSourceResolution();
  return (await import("./program-wasi-lock-table.ts")).stockLocks;
}
