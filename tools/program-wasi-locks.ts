import * as nodeModule from "node:module";
import type { ResolveFnOutput, ResolveHookContext } from "node:module";
import type { stockLocks } from "./program-wasi-lock-table.ts";

export type { StockLockPreview1 } from "./program-wasi-lock-table.ts";

/** Builds the stock host's lock imports for one command; see program-wasi-lock-table.ts. */
export type StockLocks = typeof stockLocks;

const MODULE_NOT_FOUND = "ERR_MODULE_NOT_FOUND";
const JS_EXTENSION = ".js";
/** Waffle's runtime source, whose modules name their `.ts` neighbours with `.js`. */
const RUNTIME_SOURCE = new URL("../packages/waffle/", import.meta.url).href;

let loading: Promise<StockLocks> | undefined;

/**
 * Load the stock host's lock table. The kernel's lock table names its neighbours with `.js`, as
 * the published package's type check requires. Bun resolves those to the `.ts` sources and Node
 * does not, so under Node this first registers a resolve hook that maps a missing relative `.js`
 * to its `.ts` sibling, for imports made from Waffle's runtime source only. Nothing registers
 * until a caller asks for the table.
 */
export function loadStockLocks(): Promise<StockLocks> {
  loading ??= importLockTable();
  return loading;
}

async function importLockTable(): Promise<StockLocks> {
  // Bun has no registerHooks and needs none.
  if (typeof nodeModule.registerHooks === "function") {
    nodeModule.registerHooks({ resolve: resolveRuntimeSource });
  }
  return (await import("./program-wasi-lock-table.ts")).stockLocks;
}

function resolveRuntimeSource(
  specifier: string,
  context: ResolveHookContext,
  next: (specifier: string, context?: Partial<ResolveHookContext>) => ResolveFnOutput,
): ResolveFnOutput {
  try {
    return next(specifier, context);
  } catch (error) {
    const missing = (error as { code?: unknown }).code === MODULE_NOT_FOUND;
    if (!missing || !isRuntimeSourceImport(specifier, context.parentURL)) throw error;
    return next(`${specifier.slice(0, -JS_EXTENSION.length)}.ts`, context);
  }
}

function isRuntimeSourceImport(specifier: string, parentURL: string | undefined): boolean {
  const relative = specifier.startsWith("./") || specifier.startsWith("../");
  const fromRuntime = parentURL !== undefined && parentURL.startsWith(RUNTIME_SOURCE);
  return relative && fromRuntime && specifier.endsWith(JS_EXTENSION);
}
