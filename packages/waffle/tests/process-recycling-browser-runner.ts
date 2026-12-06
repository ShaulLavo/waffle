// Type-only imports are erased. The command clock precedes every runtime import.
import type { Browser, BrowserContext } from "playwright";
import type { LaunchedBrowserProcesses } from "../testing/browser-processes.js";
type NavigationObservation = import("./process-navigation-observer.js").NavigationObservation;

const startedAt = performance.now();
if (process.argv[2] === "ios-safari") {
  const { processRecyclingNative } = await import("./page-runner/process-recycling-native.js");
  process.exit(await processRecyclingNative(process.argv.slice(3), startedAt));
}
if (process.argv[2] === "--page-controls") {
  const { processRecyclingControls } = await import("./page-runner/process-recycling-controls.js");
  await processRecyclingControls(process.argv.slice(3));
  process.exit(0);
}

const { navigateTestPage } = await import("../testing/browser-navigation.js");
const { mkdir, mkdtemp, rm } = await import("node:fs/promises");
const { resolve } = await import("node:path");
const { chromium, firefox, webkit } = await import("playwright");
const { launchTracked } = await import("../testing/browser-processes.js");
const { installClientWorker } = await import("./process-recycling-browser.js");
const {
  NavigationObservation,
  finishNavigationEngine,
  failNavigationEngine,
  observeNavigationBrowser,
  observeRootHandler,
  observeRootRequest,
  navigationDiagnosticErrors,
  startNavigationCapture,
  stopNavigationCapture,
  startNavigationEngine,
} = await import("./process-navigation-observer.js");
const { closeBrowserResources, stopBrowserResource } =
  await import("../testing/process-recycling-browser-runner-control.js");

// Run from the repository with Bun. Defaults to the full Chromium/Firefox/WebKit matrix.
// PROCESS_SCRATCH_ROOT selects the parent of a disposable wproc-* tree.
// PROCESS_TEST_FILTER selects case labels without changing the browser matrix.
const engines = { chromium, firefox, webkit };
type Engine = keyof typeof engines;
type BrowserOwner = {
  name: Engine;
  creation: Promise<Browser>;
  processes?: LaunchedBrowserProcesses;
  stopped: boolean;
  stopping?: Promise<void>;
};
type ContextOwner = {
  creation: Promise<BrowserContext>;
  stopped: boolean;
  stopping?: Promise<void>;
};

// Register ownership and teardown before allocations (including unresolved launch promises).
const browsers = new Set<BrowserOwner>();
const contexts = new Set<ContextOwner>();
const secondaryErrors: unknown[] = [];
function secondaryCleanupFailure(phase: string, error: unknown): void {
  secondaryErrors.push(error);
  try {
    console.error("Process browser secondary cleanup failure", phase, error);
  } catch (loggingError) {
    secondaryErrors.push(loggingError);
  }
}
let scratchCreation: Promise<string> | undefined;
let firefoxScratchCreation: Promise<string> | undefined;
let scratch: string | undefined;
let firefoxScratch: string | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
let cleaning: Promise<void> | undefined;
const previousTmp = process.env.TMPDIR;
function active(): void {
  if (cleaning) throw new Error("Process browser runner is shutting down");
}
function stopContext(owner: ContextOwner): Promise<void> {
  return stopBrowserResource(contexts, owner);
}
async function stopBrowser(owner: BrowserOwner): Promise<void> {
  try {
    await stopBrowserResource(browsers, owner);
  } catch (error) {
    secondaryCleanupFailure("browser close", error);
  } finally {
    finishNavigationEngine();
  }
}
async function stopObservedContext(
  owner: ContextOwner,
  observation: NavigationObservation,
): Promise<void> {
  observation.record("context-close-begin");
  try {
    await stopContext(owner);
    observation.contextClosed();
  } catch (error) {
    observation.record("context-close-rejected");
    secondaryCleanupFailure("context close", error);
  }
}
async function stopCapture(): Promise<void> {
  try {
    await stopNavigationCapture();
  } catch (error) {
    secondaryCleanupFailure("capture close", error);
  }
}
async function removeOwnedScratch(errors: unknown[]): Promise<void> {
  if (browsers.size !== 0) {
    console.error(
      `Browser shutdown unconfirmed; retaining owned scratch ${scratch} and Firefox profile parent ${firefoxScratch}`,
    );
    return;
  }
  // Closing a browser also closes a context whose own close call failed.
  contexts.clear();
  for (const directory of [scratch, firefoxScratch]) {
    if (!directory) continue;
    try {
      await rm(directory, { recursive: true, force: true });
    } catch (error) {
      errors.push(error);
    }
  }
}
function restoreTmpDirectory(): void {
  if (previousTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmp;
}

function cleanup(): Promise<void> {
  return (cleaning ??= (async () => {
    const errors: unknown[] = [];
    try {
      errors.push(...(await closeBrowserResources(contexts, browsers)));
    } finally {
      await stopCapture();
      try {
        server?.stop(true);
      } catch (error) {
        errors.push(error);
      }
      scratch ??= await scratchCreation?.catch(() => undefined);
      firefoxScratch ??= await firefoxScratchCreation?.catch(() => undefined);
      try {
        await removeOwnedScratch(errors);
      } finally {
        restoreTmpDirectory();
      }
    }
    if (errors.length) throw new AggregateError(errors, "Process browser cleanup failed");
  })());
}
const onSignal = (signal: string) => {
  console.error(`Process browser runner received ${signal}`);
  void cleanup()
    .catch((error) => console.error(error))
    .finally(() => process.exit(1));
};
const interrupt = () => onSignal("SIGINT"),
  terminate = () => onSignal("SIGTERM");
process.once("SIGINT", interrupt);
process.once("SIGTERM", terminate);
const deadline = setTimeout(() => onSignal("deadline exceeded"), 600_000);

async function inPage<T>(browser: Browser, label?: string): Promise<T> {
  active();
  const observation = NavigationObservation.begin(browser.browserType().name(), label);
  // Promise ownership is recorded synchronously, before awaiting context creation.
  const owner: ContextOwner = {
    creation: browser.newContext({ extraHTTPHeaders: observation.requestHeaders() }),
    stopped: false,
  };
  contexts.add(owner);
  try {
    const context = await owner.creation;
    active();
    observation.observeContext(context);
    const page = await context.newPage();
    active();
    observation.observePage(page, `http://127.0.0.1:${server!.port}/`);
    page.on("console", (message) => {
      if (message.text().startsWith("waffle-exec ")) console.log(message.text());
    });
    page.on("pageerror", (error) => console.error(`Process page error: ${error.message}`));
    observation.record("goto-begin", { route: "/", waitUntil: "load", defaultTimeoutMs: 30_000 });
    try {
      await navigateTestPage(page, `http://127.0.0.1:${server!.port}/`);
      observation.record("goto-fulfilled");
    } catch (error) {
      observation.recordRejection("goto-rejected", error);
      throw error;
    }
    active();
    observation.record("evaluate-entry");
    return (await page.evaluate(async (label?: string) => {
      const modulePath = "/tests.js";
      const tests = (await import(modulePath)) as typeof import("./process-recycling-browser.js");
      return label === undefined ? tests.processBrowserCases() : tests.runProcessBrowserCase(label);
    }, label)) as T;
  } catch (error) {
    observation.failed(error);
    throw error;
  } finally {
    // Context teardown also terminates Workers if a page crashes before its fixture finally.
    await stopObservedContext(owner, observation);
  }
}

async function runBrowserCases(
  browser: Browser,
  name: Engine,
  labels: readonly string[],
  failures: string[],
): Promise<void> {
  let passed = 0;
  for (const label of labels) {
    active();
    try {
      await inPage<string>(browser, label);
      passed++;
      console.log(`  PASS ${name}: ${label}`);
    } catch (error) {
      const detail =
        error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
      failures.push(`${name}: ${label}\n${detail}`);
      console.error(`  FAIL ${failures.at(-1)}`);
    }
  }
  console.log(
    `${name} ${browser.version()}: ${passed}/${labels.length} process browser cases passed`,
  );
}

async function runEngine(name: Engine, failures: string[]): Promise<void> {
  active();
  // Firefox profiles on /work's VDO filesystem fail independently of process transport.
  // Put only Firefox's disposable profile/temp files in task-owned tmpfs, not downloads.
  if (name === "firefox" && process.platform === "linux" && !firefoxScratch) {
    firefoxScratchCreation = mkdtemp(
      resolve(process.env.WAFFLE_BROWSER_SHM_ROOT ?? "/dev/shm", "ff-"),
    );
    firefoxScratch = await firefoxScratchCreation;
    active();
  }
  process.env.TMPDIR = name === "firefox" && firefoxScratch ? firefoxScratch : scratch;
  startNavigationEngine(name);
  const { creation, processes } = launchTracked(
    name,
    { headless: true, downloadsPath: scratch, tracesDir: scratch },
    (options) => engines[name].launch(options),
  );
  const owner: BrowserOwner = { name, creation, processes, stopped: false };
  browsers.add(owner);
  try {
    const browser = await owner.creation;
    active();
    observeNavigationBrowser(browser);
    const listed = await inPage<string[]>(browser);
    const labels = listed.filter(
      (label) =>
        !process.env.PROCESS_TEST_FILTER || label.includes(process.env.PROCESS_TEST_FILTER),
    );
    if (!labels.length)
      throw new Error(`No process cases match ${JSON.stringify(process.env.PROCESS_TEST_FILTER)}`);
    await runBrowserCases(browser, name, labels, failures);
  } catch (error) {
    failNavigationEngine(error);
    failures.push(`${name} setup: ${String(error)}`);
    console.error(`  FAIL ${failures.at(-1)}`);
  } finally {
    await stopBrowser(owner);
  }
}

let outcome: { kind: "fulfilled" } | { kind: "rejected"; reason: unknown } = { kind: "fulfilled" };
try {
  const names = process.argv.slice(2);
  const selected: Engine[] = [];
  for (const name of names.length ? names : Object.keys(engines)) {
    if (!Object.hasOwn(engines, name)) throw new Error(`Unknown browser: ${name}`);
    selected.push(name as Engine);
  }
  const scratchRoot = resolve(process.env.PROCESS_SCRATCH_ROOT ?? "/work/tmp");
  // Pre-existing directories, services, browser installations and caches are borrowed.
  // Only the named mkdtemp directories, port-0 server and launched browsers are ours.
  console.log(
    JSON.stringify({
      resources: "process-browser",
      borrowed: { scratchRoot, browsers: selected },
      owned: [
        "wproc-* scratch",
        "optional tmpfs Firefox profile parent",
        "ephemeral loopback port 0",
        "headless browsers, contexts, Workers and RPC timers",
      ],
    }),
  );
  await mkdir(scratchRoot, { recursive: true });
  active();
  scratchCreation = mkdtemp(resolve(scratchRoot, "wproc-"));
  scratch = await scratchCreation;
  active();
  process.env.TMPDIR = scratch;
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "process-recycling-browser.ts")],
    target: "browser",
  });
  active();
  if (!build.success) throw new AggregateError(build.logs, "Process browser fixture bundle failed");
  const script = build.outputs[0]!;
  const worker = `(${installClientWorker.toString()})();`;
  const cellWorkerBuild = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "fixtures/browser-cell-clone.ts")],
    target: "browser",
  });
  if (!cellWorkerBuild.success)
    throw new AggregateError(cellWorkerBuild.logs, "Cell clone Worker bundle failed");
  const cellFsBuild = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "../browser/fs-worker.ts")],
    target: "browser",
  });
  if (!cellFsBuild.success)
    throw new AggregateError(cellFsBuild.logs, "Cell clone filesystem Worker bundle failed");
  const startupWorkerBuild = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "fixtures/startup-diagnostic-worker.ts")],
    target: "browser",
  });
  if (!startupWorkerBuild.success)
    throw new AggregateError(startupWorkerBuild.logs, "Startup diagnostic Worker bundle failed");
  const quietWorkerBuild = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "fixtures/start-failure-quiet-worker.ts")],
    target: "browser",
  });
  if (!quietWorkerBuild.success)
    throw new AggregateError(quietWorkerBuild.logs, "Quiet startup failure Worker bundle failed");
  const diagnosticWorkerBuild = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "child-diagnostic-worker.ts")],
    target: "browser",
  });
  if (!diagnosticWorkerBuild.success)
    throw new AggregateError(diagnosticWorkerBuild.logs, "Runtime diagnostic Worker bundle failed");
  const startupPoolBuild = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "fixtures/startup-pool-worker.ts")],
    target: "browser",
  });
  if (!startupPoolBuild.success)
    throw new AggregateError(startupPoolBuild.logs, "Startup pool Worker bundle failed");
  const pipeFilestatBuild = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "fixtures/pipe-filestat-worker.ts")],
    target: "browser",
  });
  if (!pipeFilestatBuild.success)
    throw new AggregateError(pipeFilestatBuild.logs, "Pipe filestat Worker bundle failed");
  const execWorkerBuild = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "fixtures/exec-browser-worker.ts")],
    target: "browser",
  });
  if (!execWorkerBuild.success)
    throw new AggregateError(execWorkerBuild.logs, "Exec Worker bundle failed");
  const wasiWorkerBuild = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "fixtures/process-recycling-wasi-worker.ts")],
    target: "browser",
  });
  if (!wasiWorkerBuild.success)
    throw new AggregateError(wasiWorkerBuild.logs, "WASI Worker bundle failed");
  const ownerWorkerBuild = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "../browser/process-owner-worker.ts")],
    target: "browser",
  });
  if (!ownerWorkerBuild.success)
    throw new AggregateError(ownerWorkerBuild.logs, "Process owner Worker bundle failed");
  const testFsWorkerBuild = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "vfs-test-fs-worker.ts")],
    target: "browser",
  });
  if (!testFsWorkerBuild.success)
    throw new AggregateError(testFsWorkerBuild.logs, "Test filesystem Worker bundle failed");
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, bunServer) {
      const path = new URL(request.url).pathname;
      const rootRequest =
        path === "/"
          ? observeRootRequest(request, () => bunServer.requestIP(request), bunServer.port)
          : undefined;
      const headers = {
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Content-Type": path === "/" ? "text/html" : "text/javascript",
      };
      if (path === "/exec-worker.js") return new Response(execWorkerBuild.outputs[0]!, { headers });
      if (path === "/process-recycling-wasi-worker.js")
        return new Response(wasiWorkerBuild.outputs[0]!, { headers });
      // A broker without `processOwnerWorker` resolves its default owner Worker beside `/tests.js`.
      if (path === "/process-owner-worker.ts" || path === "/process-owner-worker.js")
        return new Response(ownerWorkerBuild.outputs[0]!, { headers });
      if (path === "/vfs-test-fs-worker.ts")
        return new Response(testFsWorkerBuild.outputs[0]!, { headers });
      if (path === "/startup-pool-worker.js")
        return new Response(startupPoolBuild.outputs[0]!, { headers });
      if (path === "/pipe-filestat-worker.js")
        return new Response(pipeFilestatBuild.outputs[0]!, { headers });
      if (path === "/start-failure-quiet-worker.js")
        return new Response(quietWorkerBuild.outputs[0]!, { headers });
      if (path === "/startup-diagnostic-worker.js")
        return new Response(startupWorkerBuild.outputs[0]!, { headers });
      if (path === "/child-diagnostic-worker.js")
        return new Response(diagnosticWorkerBuild.outputs[0]!, { headers });
      if (path === "/cell-worker.js") return new Response(cellWorkerBuild.outputs[0]!, { headers });
      if (path === "/cell-fs-worker.js") return new Response(cellFsBuild.outputs[0]!, { headers });
      if (path === "/tests.js") return new Response(script, { headers });
      if (path === "/process-client.js") return new Response(worker, { headers });
      if (path === "/") {
        const response = new Response("<!doctype html><title>Process transport tests</title>", {
          headers,
        });
        observeRootHandler("response-return", rootRequest);
        return response;
      }
      return new Response("Not found", { status: 404, headers });
    },
  });
  await startNavigationCapture(server.port);
  const failures: string[] = [];
  for (const name of selected) await runEngine(name, failures);
  if (failures.length)
    throw new AggregateError(
      failures.map((message) => new Error(message)),
      `${failures.length} process browser failure(s)`,
    );
} catch (error) {
  outcome = { kind: "rejected", reason: error };
} finally {
  clearTimeout(deadline);
  try {
    await cleanup();
  } catch (error) {
    secondaryCleanupFailure("runner cleanup", error);
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
  }
}
if (outcome.kind === "rejected") throw outcome.reason;
const cleanupErrors = secondaryErrors.concat(navigationDiagnosticErrors());
if (cleanupErrors.length)
  throw new AggregateError(cleanupErrors, "Process navigation diagnostics failed");
