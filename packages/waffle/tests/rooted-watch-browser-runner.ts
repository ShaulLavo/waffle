import { resolve } from "node:path";
import type { Page } from "playwright";
import {
  BrowserRunnerLifecycle,
  browserBundle,
  engines,
} from "../testing/browser-runner-lifecycle.js";
import { navigateTestPage } from "../testing/browser-navigation.js";

type CasesModule = typeof import("./rooted-watch-browser.js");
type TestCases = CasesModule["rootedWatchCases"];
type Engine = keyof typeof engines;
const lifecycle = new BrowserRunnerLifecycle(120_000);

async function invoke<K extends keyof TestCases>(
  page: Page,
  name: K,
  ...args: Parameters<TestCases[K]>
): Promise<void> {
  await page.evaluate(
    async ({ name, args }) => {
      const path = "/cases.js";
      const { rootedWatchCases }: CasesModule = await import(path);
      await Reflect.apply(rootedWatchCases[name], undefined, args);
    },
    { name, args },
  );
  console.log(name);
}

async function prove(engine: Engine, origin: string): Promise<void> {
  const browser = await lifecycle.launch(engine);
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await navigateTestPage(page, origin);
    for (const test of [
      "rootedDelivery",
      "overflowRecovery",
      "terminalFailure",
      "runtimeDisposal",
      "reentrantBarriers",
      "closedTransport",
      "concurrentShutdown",
    ] as const) {
      await invoke(page, test);
    }
    const peer = await context.newPage();
    await navigateTestPage(peer, origin);
    const workspace = "rooted-watch-" + crypto.randomUUID();
    await invoke(page, "openAttached", workspace, true);
    await invoke(peer, "openAttached", workspace, false);
    await invoke(peer, "rebindAttached");
    await invoke(page, "writeAttached", "before-handoff");
    await invoke(peer, "expectAttachedEvent", "before-handoff");
    await invoke(page, "closeAttached");
    await invoke(peer, "expectAttachedRecovery");
    await invoke(peer, "closeAttached");
    console.log(JSON.stringify({ engine, version: browser.version(), rootedWatch: "passed" }));
  } finally {
    await lifecycle.closeBrowser(browser);
  }
}

try {
  await lifecycle.init();
  const origin = lifecycle.serve({
    "/": "<!doctype html><title>Rooted filesystem watches</title>",
    "/cases.js": await browserBundle(resolve(import.meta.dir, "rooted-watch-browser.ts")),
    "/guest.js": await browserBundle(
      resolve(import.meta.dir, "fixtures/rooted-watch-guest-worker.ts"),
    ),
    "/fatal-fs.js": await browserBundle(
      resolve(import.meta.dir, "fixtures/rooted-watch-fatal-worker.ts"),
    ),
    "/fs-worker.js": await browserBundle(resolve(import.meta.dir, "../browser/fs-worker.ts")),
  });
  for (const name of process.argv.slice(2).concat(process.argv.length > 2 ? [] : ["chromium"])) {
    if (!Object.hasOwn(engines, name)) throw new Error("Unknown browser engine " + name);
    await prove(name as Engine, origin);
  }
} finally {
  await lifecycle.close();
}
