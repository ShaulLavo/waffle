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

async function runInPage(
  params: Omit<BrowserQualificationParams, "opfsWorkerUrl" | "guestWorkerUrl">,
): Promise<BrowserQualificationResult> {
  const w = globalThis as unknown as {
    __vfsQualMod?: QualModule;
    __vfsQualBlobs?: { readonly opfsWorkerUrl: string; readonly guestWorkerUrl: string };
  };
  if (!w.__vfsQualMod || !w.__vfsQualBlobs) {
    const modPath = "/vfs-qual.js";
    const resp = await fetch(modPath);
    if (!resp.ok) throw new Error(`Failed to fetch ${modPath}: ${resp.status}`);
    const source = await resp.text();
    const mod = (await import(modPath)) as QualModule;
    w.__vfsQualMod = mod;
    const qualUrl = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    const opfsUrl = URL.createObjectURL(
      new Blob(
        [
          `globalThis.onmessage = async (ev) => { if (ev.data?.kind !== "attach-opfs") return; const m = await import(${JSON.stringify(qualUrl)}); m.attachOpfsIoWorkerPort(ev.data.port); };`,
        ],
        { type: "text/javascript" },
      ),
    );
    const guestUrl = URL.createObjectURL(
      new Blob(
        [
          `globalThis.onmessage = async (ev) => { if (ev.data?.kind !== "run-sab-guest") return; try { const m = await import(${JSON.stringify(qualUrl)}); globalThis.postMessage({ result: await m.runSabGuestWorkerEntry(ev.data) }); } catch (e) { globalThis.postMessage({ error: e instanceof Error ? (e.stack ?? e.message) : String(e) }); } };`,
        ],
        { type: "text/javascript" },
      ),
    );
    w.__vfsQualBlobs = { opfsWorkerUrl: opfsUrl, guestWorkerUrl: guestUrl };
  }
  return w.__vfsQualMod.runVfsBrowserQualification({
    ...params,
    opfsWorkerUrl: w.__vfsQualBlobs.opfsWorkerUrl,
    guestWorkerUrl: w.__vfsQualBlobs.guestWorkerUrl,
  });
}

async function qualifyBackend(
  lifecycle: BrowserRunnerLifecycle,
  browser: Browser,
  engineName: EngineName,
  backend: BackendName,
  origin: string,
  offlineAssets: readonly { readonly url: string; readonly body: string }[],
): Promise<{
  readonly prepare: BrowserQualificationResult;
  readonly offline: BrowserQualificationResult;
}> {
  const usePersistent = engineName === "webkit" && backend === "opfs";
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
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    await navigateTestPage(page, origin);

    const baseParams = {
      backend,
      volumeName,
      offlineAssets,
    };

    const prepare = await page.evaluate(runInPage, { ...baseParams, phase: "prepare" as const });
    if (prepare.wasmReturnValue !== 42 || !prepare.sabGuestVerified || !prepare.archiveVerified) {
      throw new Error(`Unexpected prepare result: ${JSON.stringify(prepare)}`);
    }

    // Disable networking at the browser-context layer to verify true offline reopen + Wasm exec!
    await context.setOffline(true);
    let offline: BrowserQualificationResult;
    try {
      offline = await page.evaluate(runInPage, { ...baseParams, phase: "reopen-offline" as const });
    } finally {
      await context.setOffline(false).catch(() => {});
    }
    if (offline.wasmReturnValue !== 42 || !offline.offlineVerified) {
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

async function runBrowserEngine(
  lifecycle: BrowserRunnerLifecycle,
  engineName: EngineName,
  origin: string,
  offlineAssets: readonly { readonly url: string; readonly body: string }[],
  failures: string[],
): Promise<void> {
  const previousTmp = process.env.TMPDIR;
  let ffTmp: string | undefined;
  if (engineName === "firefox" && process.platform === "linux") {
    ffTmp = await lifecycle.directory(
      process.env.WAFFLE_BROWSER_SHM_ROOT ?? "/dev/shm",
      "waffle-ff-",
    );
    process.env.TMPDIR = ffTmp;
  }
  try {
    const browser = await lifecycle.launch(engineName);
    for (const backend of ["opfs", "indexeddb"] as const) {
      try {
        const res = await qualifyBackend(
          lifecycle,
          browser,
          engineName,
          backend,
          origin,
          offlineAssets,
        );
        console.log(
          JSON.stringify({
            status: "PASS",
            browser: engineName,
            version: browser.version(),
            backend,
            crossOriginIsolated: res.offline.crossOriginIsolated,
            storagePersisted: res.prepare.storagePersisted,
            wasmReturn: res.offline.wasmReturnValue,
            sabGuestVerified: res.prepare.sabGuestVerified,
            archiveVerified: res.prepare.archiveVerified,
            offlineVerified: res.offline.offlineVerified,
          }),
        );
      } catch (err) {
        const msg = `${engineName}/${backend}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`;
        failures.push(msg);
        console.error(`FAIL ${msg}`);
      }
    }
  } finally {
    if (engineName === "firefox" && process.platform === "linux") {
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
    }
    if (ffTmp) await lifecycle.removeDirectory(ffTmp).catch(() => {});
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
    const qualBundleText = await qualBundle.text();
    const origin = lifecycle.serve({
      "/": html,
      "/vfs-qual.js": qualBundle,
    });
    const offlineAssets = [
      { url: "/", body: html },
      { url: "/vfs-qual.js", body: qualBundleText },
    ];

    for (const engineName of targets) {
      await runBrowserEngine(lifecycle, engineName, origin, offlineAssets, failures);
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
