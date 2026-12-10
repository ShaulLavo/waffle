// Preloaded with `node --import` before the runner: records every module URL this thread
// resolves, so the runner can tell when the page first loads the process implementation.
import { registerHooks } from "node:module";
import { LOADED_MODULES } from "./cases.js";

const loaded = new Set<string>();
(globalThis as { [LOADED_MODULES]?: ReadonlySet<string> })[LOADED_MODULES] = loaded;
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    loaded.add(resolved.url);
    return resolved;
  },
});
