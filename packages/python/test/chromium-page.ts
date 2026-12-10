import { rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { serveTestFiles } from "./assets-server.ts";

const root = resolve(import.meta.dirname, "..");
const RESULT_TIMEOUT_MS = 60_000;

export interface PageRun {
  readonly result: unknown;
  readonly disposed: string | null;
  readonly diagnostics: readonly string[];
}

/**
 * Bundle `entry`, open it in headless Chromium against this package's files, and return the value
 * the page publishes as `globalThis[resultName]`. The browser, server and build output are removed
 * after, each even when another fails.
 */
export async function runChromiumPage(entry: string, resultName: string): Promise<PageRun> {
  const dist = resolve(root, ".build", `browser-${resultName}`);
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
    await chromium.launch({ headless: true, args: ["--no-sandbox"] }),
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
  await page.goto(`${server.origin}/.build/browser-${resultName}/index.html`);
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
