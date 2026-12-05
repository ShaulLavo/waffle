import { createRequire } from "node:module";
import { format } from "node:util";

type DebugLog = (this: { namespace?: string } | undefined, ...args: unknown[]) => void;
type PlaywrightDebug = {
  enable(namespaces: string): void;
  namespaces: string;
  log: DebugLog;
};

/**
 * The debug instance the installed Playwright logs through. It lives in playwright-core, which
 * is Playwright's own dependency, so it is resolved from Playwright's location. Its module path
 * is private to Playwright: if it moves, there is no browser log, and nothing else changes.
 */
function playwrightDebug(): PlaywrightDebug | undefined {
  try {
    const fromPlaywright = createRequire(import.meta.resolve("playwright"));
    const { debug } = fromPlaywright("playwright-core/lib/utilsBundle") as {
      debug?: PlaywrightDebug;
    };
    return typeof debug?.enable === "function" ? debug : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Send each `pw:browser` log line to `sink` instead of the debug output until the returned
 * function restores Playwright's logging. The lines report each browser process's launch, its
 * native stdout and stderr (`[pid=N][out]`, `[pid=N][err]`), and how it exited.
 */
export function forwardBrowserLog(sink: (line: string) => void): () => void {
  const debug = playwrightDebug();
  if (!debug) return () => {};
  const { namespaces, log } = debug;
  debug.enable(namespaces ? `${namespaces},pw:browser` : "pw:browser");
  debug.log = function (...args) {
    if (this?.namespace !== "pw:browser") {
      log.apply(this, args);
      return;
    }
    sink(format(...args));
  };
  return () => {
    debug.log = log;
    debug.enable(namespaces ?? "");
  };
}
