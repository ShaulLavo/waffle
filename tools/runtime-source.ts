import * as nodeModule from "node:module";
import type { ResolveFnOutput, ResolveHookContext } from "node:module";

const MODULE_NOT_FOUND = "ERR_MODULE_NOT_FOUND";
const JS_EXTENSION = ".js";
/** Waffle's runtime source, whose modules name their `.ts` neighbours with `.js`. */
const RUNTIME_SOURCE = new URL("../packages/waffle/", import.meta.url).href;

let installed = false;

/**
 * Lets repository tools load Waffle's runtime source under Node. The runtime's modules name their
 * neighbours with `.js`, as the published package's type check requires. Bun resolves those to the
 * `.ts` sources and Node does not, so under Node this registers, once, a resolve hook that maps a
 * missing relative `.js` to its `.ts` sibling, for imports made from the runtime source only.
 * Callers load the runtime modules dynamically, after this returns: Node resolves a module's static
 * imports before any of its code runs.
 */
export function installRuntimeSourceResolution(): void {
  if (installed) return;
  installed = true;
  // Bun has no registerHooks and needs none.
  if (typeof nodeModule.registerHooks === "function") {
    nodeModule.registerHooks({ resolve: resolveRuntimeSource });
  }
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
