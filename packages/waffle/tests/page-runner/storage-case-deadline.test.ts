import { expect, test } from "bun:test";
import { runStorageCase, StorageCaseTimeout } from "../../testing/storage-case-deadline.js";
import { BrowserRunnerLifecycle } from "../../testing/browser-runner-lifecycle.js";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("a renderer that never begins evaluation reports the case and retires its browser", async () => {
  let browserClosed = false;
  let navigationComplete = false;
  const result = runStorageCase(
    "firefox indexeddb: churn",
    async () => {
      navigationComplete = true;
      return new Promise<never>(() => {});
    },
    async () => {
      browserClosed = true;
    },
    50,
    1000,
  );
  const error = await result.catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(StorageCaseTimeout);
  expect(String(error)).toContain("firefox indexeddb: churn");
  expect(navigationComplete).toBe(true);
  expect(browserClosed).toBe(true);
}, 10_000);

test("a stalled browser shutdown retains the case name and cleanup failure", async () => {
  const error = await runStorageCase(
    "webkit opfs: churn",
    () => new Promise<never>(() => {}),
    () => new Promise<void>(() => {}),
    20,
    20,
  ).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(StorageCaseTimeout);
  if (!(error instanceof StorageCaseTimeout)) throw new Error("Expected a case timeout");
  expect(error.message).toContain("webkit opfs: churn");
  expect(String(error.cause)).toContain("Browser cleanup timed out");
}, 10_000);

const realBrowserTest = process.env.WAFFLE_REAL_BROWSER_CASE_DEADLINE === "1" ? test : test.skip;
realBrowserTest(
  "a stalled evaluation retires a real browser after reporting its case",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "deadline-"));
    const lifecycle = new BrowserRunnerLifecycle(60_000, 5000, undefined, "caller");
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    try {
      await lifecycle.init(root);
      const browser = await lifecycle.launch("chromium");
      const page = await (await browser.newContext()).newPage();
      let navigated = false;
      const error = await runStorageCase(
        "chromium indexeddb: stalled renderer",
        async () => {
          await page.goto(server.url.href);
          navigated = true;
          return new Promise<never>(() => {});
        },
        () => lifecycle.close(),
        2000,
        10_000,
      ).catch((reason: unknown) => reason);
      expect(navigated).toBe(true);
      expect(error).toBeInstanceOf(StorageCaseTimeout);
      expect(String(error)).toContain("chromium indexeddb: stalled renderer");
      expect(browser.isConnected()).toBe(false);
    } finally {
      await lifecycle.close();
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
