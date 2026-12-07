import { navigateTestPage } from "../testing/browser-navigation.js";
import { resolve } from "node:path";
import {
  chromium,
  firefox,
  webkit,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright";
import { BrowserRunnerLifecycle } from "../testing/browser-runner-lifecycle.js";

export const engines = { chromium, firefox, webkit };

export async function exitAfterBrowserCleanup(
  label: string,
  cleanup: () => Promise<void>,
): Promise<void> {
  try {
    await cleanup();
  } catch (error) {
    console.error(
      JSON.stringify({
        cleanup: label,
        failed: true,
        error: String(error),
        errors: error instanceof AggregateError ? error.errors.map(String) : [],
      }),
    );
  }
  process.exit(1);
}
export type Engine = keyof typeof engines;

export interface IsolatedPageLifecycle {
  scratch: string;
  readonly remaining: { browsers: number; contexts: number; directories: number };
  directory(root: string, prefix: string): Promise<string>;
  launch(name: Engine, env?: Readonly<Record<string, string>>): Promise<Browser>;
  newContext(browser: Browser): Promise<BrowserContext>;
  closeContext(context: BrowserContext): Promise<void>;
  closeBrowser(browser: Browser): Promise<void>;
  stopAdmission(): void;
  close(): Promise<void>;
}

export interface IsolatedPageContext {
  readonly engine: Engine;
  readonly url: string;
  readonly signal: AbortSignal;
  readonly inFreshBrowser: <T>(callback: (fresh: Page) => Promise<T>) => Promise<T>;
}

export interface IsolatedPageRun {
  /** Logged as the JSON `resources` label and used in failure messages. */
  readonly label: string;
  /** Logged with the owned resources: the page entry points the bundles expose. */
  readonly entries?: readonly string[];
  /** Parent of the disposable mkdtemp browser TMPDIR. */
  readonly scratchRoot: string;
  readonly scratchPrefix: string;
  /** 0 lets the system pick a free port; the run logs the one it got. */
  readonly port: number;
  /** Served path to source module, bundled for the browser relative to the tests directory. */
  readonly sources: Readonly<Record<string, string>>;
  /** A response for a path the bundles do not cover. */
  readonly route?: (
    path: string,
    headers: Record<string, string>,
  ) => Response | undefined | Promise<Response | undefined>;
  readonly names: readonly string[];
  /** Opt-in parallel engine execution for audited stateless-route runners only. */
  readonly parallelEngines?: boolean;
  /** Optional caller abort signal (in addition to SIGINT/SIGTERM). */
  readonly signal?: AbortSignal;
  /** Optional lifecycle override for deterministic tests; production creates one caller-owned lifecycle. */
  readonly lifecycle?: IsolatedPageLifecycle;
  readonly dispose?: () => Promise<void>;
  readonly evaluate: (page: Page, context: IsolatedPageContext) => Promise<unknown>;
}

function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.reject(signal.reason);
  }
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => {
    work.catch(() => {});
    aborted.reject(signal.reason);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  return Promise.race([work, aborted.promise]).finally(() => {
    signal.removeEventListener("abort", onAbort);
  });
}

async function runEngines(
  run: IsolatedPageRun,
  names: readonly Engine[],
  url: string,
  scratch: string,
  lifecycle: IsolatedPageLifecycle,
  controller: AbortController,
  startCleanup: () => void,
): Promise<void> {
  if (!run.parallelEngines || names.length <= 1) {
    for (const name of names) {
      controller.signal.throwIfAborted();
      await inPage(run, name, url, scratch, lifecycle, controller.signal);
    }
    controller.signal.throwIfAborted();
    return;
  }
  let firstError: unknown;
  let hasError = false;
  const recordFailure = (error: unknown): void => {
    if (!hasError) {
      hasError = true;
      firstError = error;
    }
    lifecycle.stopAdmission();
    controller.abort(error);
    startCleanup();
  };
  await Promise.allSettled(
    names.map(async (name) => {
      try {
        controller.signal.throwIfAborted();
        await inPage(run, name, url, scratch, lifecycle, controller.signal, recordFailure);
      } catch (error) {
        recordFailure(error);
        throw error;
      }
    }),
  );
  if (hasError) throw firstError;
  controller.signal.throwIfAborted();
}

/** One cross-origin-isolated page per engine. The run is the sole signal/deadline owner and owns
 * its server, caller-owned browser lifecycle (including nested launches) and scratch directory. */
export async function runIsolatedPages(run: IsolatedPageRun): Promise<void> {
  const validated: Engine[] = [];
  for (const name of run.names) {
    if (!Object.hasOwn(engines, name)) throw Error(`Unknown browser ${name}`);
    validated.push(name as Engine);
  }
  const lifecycle: IsolatedPageLifecycle =
    run.lifecycle ?? new BrowserRunnerLifecycle(600_000, 10_000, undefined, "caller");
  const controller = new AbortController();
  let server: ReturnType<typeof Bun.serve> | undefined;
  let scratchCreated = false;
  let cleaning: Promise<void> | undefined;
  const cleanup = () =>
    (cleaning ??= (async () => {
      lifecycle.stopAdmission();
      controller.abort();
      const errors: unknown[] = [];
      try {
        await lifecycle.close();
      } catch (error) {
        errors.push(error);
      }
      try {
        await server?.stop(true);
      } catch (error) {
        errors.push(error);
      }
      try {
        await run.dispose?.();
      } catch (error) {
        errors.push(error);
      }
      if (errors.length) throw new AggregateError(errors, `${run.label} cleanup failed`);
      const { browsers, contexts, directories } = lifecycle.remaining;
      console.log(
        JSON.stringify({
          cleanup: run.label,
          browsers,
          contexts,
          scratchRemoved: scratchCreated && directories === 0,
        }),
      );
    })());
  const stop = () => {
    void exitAfterBrowserCleanup(run.label, cleanup);
  };
  let externalAbortError: unknown;
  let externallyAborted = false;
  const onExternalAbort = () => {
    if (externallyAborted) return;
    externallyAborted = true;
    externalAbortError = run.signal?.reason ?? new Error(`${run.label} aborted`);
    lifecycle.stopAdmission();
    controller.abort(externalAbortError);
    void cleanup().catch(() => {});
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  if (run.signal?.aborted) onExternalAbort();
  else run.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const deadline = setTimeout(stop, 600_000);
  let runError: unknown;
  let hasRunError = false;
  try {
    controller.signal.throwIfAborted();
    const scratch = await lifecycle.directory(run.scratchRoot, run.scratchPrefix);
    scratchCreated = true;
    lifecycle.scratch = scratch;
    console.log(
      JSON.stringify({
        resources: run.label,
        scratch,
        entries: run.entries ?? Object.keys(run.sources),
      }),
    );
    const scripts = await bundle(run.sources);
    controller.signal.throwIfAborted();
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: run.port,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        const headers = {
          "Cross-Origin-Opener-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
          "Content-Type": path === "/" ? "text/html" : "text/javascript",
        };
        const routed = await run.route?.(path, headers);
        if (routed) return routed;
        if (path === "/")
          return new Response(`<!doctype html><title>${run.label}</title>`, { headers });
        const script = scripts.get(path);
        return new Response(script ?? "Not found", { status: script ? 200 : 404, headers });
      },
    });
    console.log(JSON.stringify({ serving: run.label, port: server.port }));
    const startCleanup = () => {
      void cleanup().catch(() => {});
    };
    await runEngines(run, validated, server.url.href, scratch, lifecycle, controller, startCleanup);
    controller.signal.throwIfAborted();
  } catch (error) {
    hasRunError = true;
    runError = externallyAborted ? externalAbortError : error;
  } finally {
    clearTimeout(deadline);
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
  let cleanupError: unknown;
  let hasCleanupError = false;
  try {
    await cleanup();
  } catch (error) {
    hasCleanupError = true;
    cleanupError = error;
  } finally {
    run.signal?.removeEventListener("abort", onExternalAbort);
  }
  if (!hasRunError && externallyAborted) {
    hasRunError = true;
    runError = externalAbortError;
  }
  if (hasRunError && hasCleanupError) {
    throw new AggregateError([runError, cleanupError], `${run.label} failed and cleanup failed`, {
      cause: runError,
    });
  }
  if (hasRunError) throw runError;
  if (hasCleanupError) throw cleanupError;
}

async function bundle(sources: Readonly<Record<string, string>>): Promise<Map<string, Blob>> {
  const entries = Object.entries(sources);
  const built = await Promise.all(
    entries.map(async ([path, source]) => {
      const build = await Bun.build({
        entrypoints: [resolve(import.meta.dir, source)],
        target: "browser",
      });
      if (!build.success) throw new AggregateError(build.logs, `Failed to build ${source}`);
      return [path, build.outputs[0]!] as const;
    }),
  );
  return new Map(built);
}

async function openTrackedPage(
  label: string,
  name: Engine,
  url: string,
  scratch: string,
  lifecycle: IsolatedPageLifecycle,
): Promise<{ browser: Browser; context: BrowserContext; page: Page }> {
  const browser = await lifecycle.launch(name, { TMPDIR: scratch });
  let context: BrowserContext | undefined;
  try {
    context = await lifecycle.newContext(browser);
    const page = await context.newPage();
    page.on("pageerror", (error) => console.error(`${label} page: ${error.message}`));
    await navigateTestPage(page, url);
    return { browser, context, page };
  } catch (error) {
    if (context) await lifecycle.closeContext(context).catch(() => {});
    await lifecycle.closeBrowser(browser).catch(() => {});
    throw error;
  }
}

async function inPage(
  run: IsolatedPageRun,
  name: Engine,
  url: string,
  scratch: string,
  lifecycle: IsolatedPageLifecycle,
  signal: AbortSignal,
  onFailure?: (error: unknown) => void,
): Promise<void> {
  const { browser, context, page } = await openTrackedPage(
    run.label,
    name,
    url,
    scratch,
    lifecycle,
  );
  const pageContext: IsolatedPageContext = {
    engine: name,
    url,
    signal,
    inFreshBrowser: async <T>(callback: (fresh: Page) => Promise<T>): Promise<T> => {
      signal.throwIfAborted();
      const nested = await openTrackedPage(run.label, name, url, scratch, lifecycle);
      try {
        return await callback(nested.page);
      } finally {
        await lifecycle.closeContext(nested.context);
        await lifecycle.closeBrowser(nested.browser);
      }
    },
  };
  let passed: unknown;
  let evalError: unknown;
  let hasEvalError = false;
  let closeError: unknown;
  try {
    passed = await raceAbort(run.evaluate(page, pageContext), signal);
  } catch (error) {
    hasEvalError = true;
    evalError = error;
    onFailure?.(error);
  }
  try {
    await lifecycle.closeContext(context);
    await lifecycle.closeBrowser(browser);
  } catch (error) {
    closeError = error;
  }
  if (hasEvalError) throw evalError;
  if (closeError !== undefined) throw closeError;
  signal.throwIfAborted();
  console.log(JSON.stringify({ engine: name, passed }));
}
