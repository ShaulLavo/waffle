import { resolve } from "node:path";
import type { Browser, BrowserContext } from "playwright";
import { navigateTestPage } from "../testing/browser-navigation.js";
import {
  BrowserRunnerLifecycle,
  browserBundle,
  engines,
} from "../testing/browser-runner-lifecycle.js";
import type {
  BrowserQualificationParams,
  BrowserQualificationResult,
  attachOpfsIoWorkerPort,
  runSabGuestWorkerEntry,
  runVfsBrowserQualification,
} from "./vfs-browser-qualification-worker.js";

type EngineName = keyof typeof engines;
type BackendName = "opfs" | "indexeddb";

interface QualModule {
  readonly runVfsBrowserQualification: typeof runVfsBrowserQualification;
  readonly attachOpfsIoWorkerPort: typeof attachOpfsIoWorkerPort;
  readonly runSabGuestWorkerEntry: typeof runSabGuestWorkerEntry;
}

const WORKER_SCRIPT = `
import { attachOpfsIoWorkerPort, runSabGuestWorkerEntry } from "/vfs-qual.js";

globalThis.onmessage = async (ev) => {
  if (ev.data?.kind === "attach-opfs") {
    attachOpfsIoWorkerPort(ev.data.port);
    return;
  }
  if (ev.data?.kind === "write-wl-shm") {
    try {
      const bytes = new TextEncoder().encode(ev.data.text);
      new Uint8Array(ev.data.sab, ev.data.byteOffset, bytes.byteLength).set(bytes, 0);
      globalThis.postMessage({ result: true });
    } catch (err) {
      globalThis.postMessage({
        error: err instanceof Error ? (err.stack ?? err.message) : String(err),
      });
    }
    return;
  }
  if (ev.data?.kind !== "run-sab-guest") return;
  try {
    const result = await runSabGuestWorkerEntry(ev.data);
    globalThis.postMessage({ result });
  } catch (err) {
    globalThis.postMessage({
      error: err instanceof Error ? (err.stack ?? err.message) : String(err),
    });
  }
};
`;

const SERVICE_WORKER_SCRIPT = `
const CACHE_NAME = "waffle-vfs-qual-v1";
const ASSETS = ["/", "/vfs-qual.js", "/vfs-qual-worker.js"];

function withIsolationHeaders(response) {
  const headers = new Headers(response.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      for (const path of ASSETS) {
        const res = await fetch(path, { cache: "no-store" });
        if (!res.ok) throw new Error("SW precache failed for " + path + ": " + res.status);
        await cache.put(path, withIsolationHeaders(res));
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
  if (event.data?.kind === "skip-waiting") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(url.pathname);
      if (cached) return withIsolationHeaders(cached.clone());
      return fetch(event.request);
    })(),
  );
});
`;

async function runInPage(params: BrowserQualificationParams): Promise<BrowserQualificationResult> {
  const modPath = "/vfs-qual.js";
  const mod = (await import(modPath)) as QualModule;
  return mod.runVfsBrowserQualification(params);
}

async function qualifyBackend(
  lifecycle: BrowserRunnerLifecycle,
  browser: Browser,
  engineName: EngineName,
  backend: BackendName,
  origin: string,
): Promise<{
  readonly prepare: BrowserQualificationResult;
  readonly offline: BrowserQualificationResult;
}> {
  const usePersistent = engineName === "webkit";
  let profile: string | undefined;
  let context: BrowserContext | undefined;
  const volumeName = `vfs-qual-${engineName}-${backend}-${Date.now()}`;
  try {
    if (usePersistent) {
      profile = await lifecycle.directory(lifecycle.scratch, "webkit-vfs-qual-");
      context = await lifecycle.persistent("webkit", profile);
    } else {
      context = await browser.newContext();
    }
    const onlinePage = await context.newPage();
    onlinePage.setDefaultTimeout(60_000);
    await navigateTestPage(onlinePage, origin);

    const prepare = await onlinePage.evaluate(runInPage, {
      backend,
      volumeName,
      phase: "prepare" as const,
    });
    if (
      prepare.wasmReturnValue !== 42 ||
      !prepare.sabGuestVerified ||
      !prepare.waylandRunShmVerified ||
      !prepare.archiveVerified ||
      !prepare.serviceWorkerControlled
    ) {
      throw new Error(`Unexpected prepare result: ${JSON.stringify(prepare)}`);
    }
    await onlinePage.close();

    // Cut network completely and open a brand-new document booted from the Service Worker Cache API!
    await context.setOffline(true);
    let offline: BrowserQualificationResult;
    try {
      const offlinePage = await context.newPage();
      offlinePage.setDefaultTimeout(60_000);
      await navigateTestPage(offlinePage, origin, { waitUntil: "load" });
      offline = await offlinePage.evaluate(runInPage, {
        backend,
        volumeName,
        phase: "reopen-offline" as const,
      });
      await offlinePage.close();
    } finally {
      await context.setOffline(false).catch(() => {});
    }
    if (
      offline.wasmReturnValue !== 42 ||
      !offline.offlineVerified ||
      !offline.serviceWorkerControlled ||
      !offline.crossOriginIsolated
    ) {
      throw new Error(`Unexpected offline result: ${JSON.stringify(offline)}`);
    }
    return { prepare, offline };
  } finally {
    if (context) {
      if (usePersistent) await lifecycle.closeContext(context);
      else await context.close();
    }
    if (profile) await lifecycle.removeDirectory(profile);
  }
}

interface BackendOutcome {
  readonly backend: BackendName;
  readonly version: string;
  readonly res?: {
    readonly prepare: BrowserQualificationResult;
    readonly offline: BrowserQualificationResult;
  };
  readonly failure?: string;
}

async function runSingleBackend(
  lifecycle: BrowserRunnerLifecycle,
  browser: Browser,
  engineName: EngineName,
  backend: BackendName,
  origin: string,
): Promise<BackendOutcome> {
  const version = browser.version();
  try {
    const res = await qualifyBackend(lifecycle, browser, engineName, backend, origin);
    return { backend, version, res };
  } catch (err) {
    const msg = `${engineName}/${backend}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`;
    return { backend, version, failure: msg };
  }
}

async function runBrowserEngine(
  lifecycle: BrowserRunnerLifecycle,
  engineName: EngineName,
  origin: string,
  failures: string[],
): Promise<void> {
  const previousTmp = process.env.TMPDIR;
  let ffTmp: string | undefined;
  let browser: Browser | undefined;
  const outcomes: BackendOutcome[] = [];
  if (engineName === "firefox" && process.platform === "linux") {
    ffTmp = await lifecycle.directory(
      process.env.WAFFLE_BROWSER_SHM_ROOT ?? "/dev/shm",
      "waffle-ff-",
    );
    process.env.TMPDIR = ffTmp;
  }
  try {
    browser = await lifecycle.launch(engineName);
    for (const backend of ["opfs", "indexeddb"] as const) {
      outcomes.push(await runSingleBackend(lifecycle, browser, engineName, backend, origin));
    }
  } finally {
    if (browser) await lifecycle.closeBrowser(browser);
    if (engineName === "firefox" && process.platform === "linux") {
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
    }
    if (ffTmp) await lifecycle.removeDirectory(ffTmp);
  }
  // Report PASS/FAIL only after browser shutdown and scratch teardown are confirmed.
  for (const out of outcomes) {
    if (out.failure || !out.res) {
      const msg = out.failure ?? `${engineName}/${out.backend}: missing outcome`;
      failures.push(msg);
      console.error(`FAIL ${msg}`);
      continue;
    }
    console.log(
      JSON.stringify({
        status: "PASS",
        browser: engineName,
        version: out.version,
        backend: out.backend,
        crossOriginIsolated: out.res.offline.crossOriginIsolated,
        serviceWorkerControlled: out.res.offline.serviceWorkerControlled,
        storagePersisted: out.res.prepare.storagePersisted,
        wasmReturn: out.res.offline.wasmReturnValue,
        sabGuestVerified: out.res.prepare.sabGuestVerified,
        waylandRunShmVerified: out.res.prepare.waylandRunShmVerified,
        archiveVerified: out.res.prepare.archiveVerified,
        offlineVerified: out.res.offline.offlineVerified,
      }),
    );
  }
}

async function main(): Promise<void> {
  const requested = process.argv.slice(2);
  const targets = (
    requested.length > 0 ? requested : ["chromium", "firefox", "webkit"]
  ) as EngineName[];
  for (const name of targets) {
    if (!(name in engines)) throw new Error(`Unknown browser engine: ${name}`);
  }

  const lifecycle = new BrowserRunnerLifecycle(240_000);
  const failures: string[] = [];
  try {
    await lifecycle.init();
    const html = "<!doctype html><title>Waffle VFS Qualification</title>";
    const qualBundle = await browserBundle(
      resolve(import.meta.dir, "vfs-browser-qualification-worker.ts"),
    );
    const origin = lifecycle.serve({
      "/": html,
      "/vfs-qual.js": qualBundle,
      "/vfs-qual-worker.js": WORKER_SCRIPT,
      "/vfs-qual-sw.js": SERVICE_WORKER_SCRIPT,
    });

    for (const engineName of targets) {
      await runBrowserEngine(lifecycle, engineName, origin, failures);
    }
  } finally {
    await lifecycle.close();
  }
  if (failures.length > 0) {
    throw new Error(
      `VFS browser qualification failed (${failures.length}):\n${failures.join("\n")}`,
    );
  }
}

await main();
