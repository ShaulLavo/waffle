import { rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium, firefox, webkit } from "playwright";
import { NO_SESSION_BUS } from "../../waffle/testing/browser-session-bus.ts";
import { serveTestFiles } from "./assets-server.ts";

const root = resolve(import.meta.dirname, "..");
const RESULT_TIMEOUT_MS = 60_000;

/** The engines the Python browser gates run in. */
export const browserEngines = { chromium, firefox, webkit } as const;
export type BrowserEngine = keyof typeof browserEngines;

const launchArgs: Readonly<Record<BrowserEngine, readonly string[]>> = {
  chromium: ["--no-sandbox"],
  firefox: [],
  webkit: [],
};

function isEngine(name: string): name is BrowserEngine {
  return Object.hasOwn(browserEngines, name);
}

/** The engines named on the command line, or all of them. */
export function requestedEngines(names: readonly string[]): BrowserEngine[] {
  const unknown = names.filter((name) => !isEngine(name));
  if (unknown.length) throw new Error(`Unknown browser engine: ${unknown.join(", ")}`);
  const requested = names.filter(isEngine);
  return requested.length ? requested : Object.keys(browserEngines).filter(isEngine);
}

export interface PageRun {
  readonly result: unknown;
  readonly disposed: string | null;
  readonly diagnostics: readonly string[];
}

/**
 * Bundle `entry`, open it in headless `engine` against this package's files, and return the value
 * the page publishes as `globalThis[resultName]`. The browser, server and build output are removed
 * after, each even when another fails.
 */
export async function runBrowserPage(
  engine: BrowserEngine,
  entry: string,
  resultName: string,
): Promise<PageRun> {
  const build = `browser-${resultName}-${engine}`;
  const dist = resolve(root, ".build", build);
  rmSync(dist, { recursive: true, force: true });
  const built = await Bun.build({
    entrypoints: [resolve(root, "test", entry)],
    outdir: dist,
    target: "browser",
    format: "esm",
    splitting: true,
    naming: { entry: "[name].[ext]", chunk: "chunk-[hash].[ext]" },
  });
  if (!built.success) throw new AggregateError(built.logs, "Browser fixture build failed");
  const script = entry.replace(/\.ts$/, ".js");
  writeFileSync(
    resolve(dist, "index.html"),
    `<!doctype html><meta charset="utf-8"><script type="module" src="./${script}"></script>`,
  );
  // Every step of teardown runs even when an earlier one fails, then the failures are rethrown.
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => rmSync(dist, { recursive: true, force: true }));
  const server = cleanup.adopt(await serveTestFiles(root), (served) => served.close());
  const browser = cleanup.adopt(
    await browserEngines[engine].launch({
      headless: true,
      args: launchArgs[engine].slice(),
      env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: NO_SESSION_BUS },
    }),
    (launched) => launched.close(),
  );
  const page = await browser.newPage();
  const diagnostics: string[] = [];
  page.on("console", (message) => diagnostics.push(`console:${message.type()}:${message.text()}`));
  page.on("pageerror", (error) => diagnostics.push(`pageerror:${error.stack ?? error.message}`));
  page.on("requestfailed", (request) =>
    diagnostics.push(`requestfailed:${request.url()}:${request.failure()?.errorText}`),
  );
  page.on("response", (response) => {
    if (response.status() >= 400) diagnostics.push(`http:${response.status()}:${response.url()}`);
  });
  await page.goto(`${server.origin}/.build/${build}/index.html`);
  await page.waitForFunction((name) => Reflect.has(globalThis, name), resultName, {
    timeout: RESULT_TIMEOUT_MS,
  });
  const result = await page
    .evaluate((name) => Reflect.get(globalThis, name), resultName)
    .catch((error: unknown) => {
      throw new Error(`${resultName} failed; page diagnostics: ${diagnostics.join("\n")}`, {
        cause: error,
      });
    });
  const disposed = await page.locator("body").getAttribute("data-disposed");
  return { result, disposed, diagnostics: diagnostics.slice() };
}
