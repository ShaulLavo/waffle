import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright";
import {
  runIsolatedPages,
  type Engine,
  type IsolatedPageLifecycle,
} from "./isolated-page-runner.ts";
import { runBoundedCases } from "./running-member-reuse-browser-runner.ts";

interface FakeBrowserRecord {
  readonly engine: Engine;
  closed: boolean;
  contextsClosed: number;
  contextsCreated: number;
  readonly closeError?: Error;
}

function createFakeLifecycle(
  options: {
    holdLaunch?: Partial<Record<Engine, PromiseWithResolvers<void>>>;
    holdContextClose?: Partial<Record<Engine, PromiseWithResolvers<void>>>;
    holdSharedClose?: PromiseWithResolvers<void>;
    onContextCloseStart?: (engine: Engine) => void;
    onSharedCloseStart?: () => void;
    failGoto?: Partial<Record<Engine, Error>>;
    failClose?: Partial<Record<Engine, Error>>;
  } = {},
): {
  lifecycle: IsolatedPageLifecycle;
  records: FakeBrowserRecord[];
  createdScratch: () => string | undefined;
  admissionStopped: () => boolean;
  sharedCloseStarted: () => boolean;
} {
  const records: FakeBrowserRecord[] = [];
  const activeBrowsers = new Set<FakeBrowserRecord>();
  const activeContexts = new Set<FakeBrowserRecord>();
  const browserMap = new WeakMap<Browser, FakeBrowserRecord>();
  const contextMap = new WeakMap<BrowserContext, FakeBrowserRecord>();
  const directories = new Set<string>();
  let createdDir: string | undefined;
  let stopped = false;
  let sharedCloseBegan = false;

  const makePage = (record: FakeBrowserRecord): Page =>
    ({
      on: () => {},
      off: () => {},
      goto: async () => {
        const gotoError = options.failGoto?.[record.engine];
        if (gotoError) throw gotoError;
        return { ok: () => true, status: () => 200 };
      },
      url: () => "http://127.0.0.1/",
      context: () => ({
        browser: () => ({ browserType: () => ({ name: () => record.engine }) }),
      }),
    }) as unknown as Page;

  const lifecycle: IsolatedPageLifecycle = {
    scratch: "",
    get remaining() {
      return {
        browsers: activeBrowsers.size,
        contexts: activeContexts.size,
        directories: directories.size,
      };
    },
    async directory(root, prefix) {
      if (stopped) throw new Error("Browser runner is shutting down; no further admission");
      await mkdir(root, { recursive: true });
      const dir = await mkdtemp(join(root, prefix));
      createdDir = dir;
      directories.add(dir);
      return dir;
    },
    async launch(engine) {
      if (stopped) throw new Error("Browser runner is shutting down; no further admission");
      const record: FakeBrowserRecord = {
        engine,
        closed: false,
        contextsClosed: 0,
        contextsCreated: 0,
        closeError: options.failClose?.[engine],
      };
      records.push(record);
      activeBrowsers.add(record);
      const gate = options.holdLaunch?.[engine];
      if (gate) await gate.promise;
      if (stopped) throw new Error("Browser runner is shutting down; no further admission");
      const browser = {
        newContext: async () => {
          record.contextsCreated++;
          activeContexts.add(record);
          const ctx = {
            browser: () => browser,
            newPage: async () => makePage(record),
            close: async () => {
              options.onContextCloseStart?.(record.engine);
              const closeGate = options.holdContextClose?.[record.engine];
              if (closeGate) await closeGate.promise;
              record.contextsClosed++;
              activeContexts.delete(record);
            },
          } as unknown as BrowserContext;
          contextMap.set(ctx, record);
          return ctx;
        },
        close: async () => {
          if (record.closeError) throw record.closeError;
          record.closed = true;
          activeBrowsers.delete(record);
        },
      } as unknown as Browser;
      browserMap.set(browser, record);
      return browser;
    },
    async newContext(browser) {
      if (stopped) throw new Error("Browser runner is shutting down; no further admission");
      const ctx = await browser.newContext();
      if (stopped) throw new Error("Browser runner is shutting down; no further admission");
      return ctx;
    },
    async closeContext(context) {
      const record = contextMap.get(context);
      if (!record) return;
      await context.close();
    },
    async closeBrowser(browser) {
      const record = browserMap.get(browser);
      if (!record || record.closed) return;
      await browser.close();
    },
    stopAdmission() {
      stopped = true;
    },
    async close() {
      stopped = true;
      sharedCloseBegan = true;
      options.onSharedCloseStart?.();
      if (options.holdSharedClose) await options.holdSharedClose.promise;
      const errors: Error[] = [];
      for (const record of Array.from(activeBrowsers)) {
        if (record.closeError) {
          errors.push(record.closeError);
          continue;
        }
        record.closed = true;
        activeBrowsers.delete(record);
        activeContexts.delete(record);
      }
      if (activeBrowsers.size === 0 && activeContexts.size === 0) {
        for (const dir of Array.from(directories)) {
          await rm(dir, { recursive: true, force: true });
          directories.delete(dir);
        }
      }
      if (errors.length) throw new AggregateError(errors, "close failed");
    },
  };

  return {
    lifecycle,
    records,
    createdScratch: () => createdDir,
    admissionStopped: () => stopped,
    sharedCloseStarted: () => sharedCloseBegan,
  };
}

test("external abort during pending launch stops admission and retires pending browser", async () => {
  const scratchRoot = await mkdtemp(join(tmpdir(), "waffle-isolated-abort-"));
  const holdChromium = Promise.withResolvers<void>();
  const controller = new AbortController();
  const { lifecycle, records, createdScratch, admissionStopped } = createFakeLifecycle({
    holdLaunch: { chromium: holdChromium },
  });

  try {
    const running = runIsolatedPages({
      label: "isolated-abort-unit",
      scratchRoot,
      scratchPrefix: "wiso-",
      port: 0,
      sources: {},
      names: ["chromium"],
      signal: controller.signal,
      lifecycle,
      async evaluate() {
        return "unreachable";
      },
    });
    const deadline = Date.now() + 2000;
    while (records.length === 0 && Date.now() < deadline) await Bun.sleep(5);
    expect(records).toHaveLength(1);
    controller.abort(new Error("simulated SIGINT"));
    expect(admissionStopped()).toBe(true);
    holdChromium.resolve();

    let caught: unknown;
    try {
      await running;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(records[0]?.contextsCreated).toBe(0);
    expect(records[0]?.closed).toBe(true);
    expect(existsSync(createdScratch()!)).toBe(false);
  } finally {
    holdChromium.resolve();
    await rm(scratchRoot, { recursive: true, force: true });
  }
});

test("first concurrent engine finishing closes itself while sibling stays open until released", async () => {
  const scratchRoot = await mkdtemp(join(tmpdir(), "waffle-isolated-sibling-"));
  const firefoxEntered = Promise.withResolvers<void>();
  const releaseFirefox = Promise.withResolvers<void>();
  const { lifecycle, records, createdScratch } = createFakeLifecycle();
  let siblingOpenWhenChromiumClosed = false;

  try {
    const running = runIsolatedPages({
      label: "isolated-sibling-alive",
      scratchRoot,
      scratchPrefix: "wiso-",
      port: 0,
      sources: {},
      names: ["chromium", "firefox"],
      parallelEngines: true,
      lifecycle,
      async evaluate(_page, context) {
        if (context.engine === "chromium") {
          await firefoxEntered.promise;
          return "chromium-done";
        }
        firefoxEntered.resolve();
        await releaseFirefox.promise;
        return "firefox-done";
      },
    });
    await firefoxEntered.promise;
    const deadline = Date.now() + 2000;
    while (!records.find((entry) => entry.engine === "chromium")?.closed && Date.now() < deadline) {
      await Bun.sleep(5);
    }
    const chromiumRecord = records.find((entry) => entry.engine === "chromium");
    const firefoxRecord = records.find((entry) => entry.engine === "firefox");
    siblingOpenWhenChromiumClosed = Boolean(chromiumRecord?.closed) && !firefoxRecord?.closed;
    releaseFirefox.resolve();
    await running;

    expect(siblingOpenWhenChromiumClosed).toBe(true);
    expect(firefoxRecord?.closed).toBe(true);
    expect(existsSync(createdScratch()!)).toBe(false);
  } finally {
    firefoxEntered.resolve();
    releaseFirefox.resolve();
    await rm(scratchRoot, { recursive: true, force: true });
  }
});

test("sibling failure stops admission before awaiting failing engine teardown so a pending launch opens zero contexts", async () => {
  const scratchRoot = await mkdtemp(join(tmpdir(), "waffle-isolated-pending-"));
  const holdFirefox = Promise.withResolvers<void>();
  const holdChromiumClose = Promise.withResolvers<void>();
  const chromiumCloseStarted = Promise.withResolvers<void>();
  const { lifecycle, records, createdScratch, admissionStopped } = createFakeLifecycle({
    holdLaunch: { firefox: holdFirefox },
    holdContextClose: { chromium: holdChromiumClose },
    onContextCloseStart: (engine) => {
      if (engine === "chromium") chromiumCloseStarted.resolve();
    },
  });

  try {
    const running = runIsolatedPages({
      label: "isolated-pending-failure",
      scratchRoot,
      scratchPrefix: "wiso-",
      port: 0,
      sources: {},
      names: ["chromium", "firefox"],
      parallelEngines: true,
      lifecycle,
      async evaluate(_page, context) {
        if (context.engine === "chromium") throw new Error("chromium evaluation boom");
        return "unreachable";
      },
    });
    // Wait until Chromium is blocked inside its context close, then resolve Firefox's launch.
    await chromiumCloseStarted.promise;
    expect(admissionStopped()).toBe(true);
    holdFirefox.resolve();
    await Bun.sleep(20);
    const firefoxDuringClose = records.find((entry) => entry.engine === "firefox");
    expect(firefoxDuringClose?.contextsCreated).toBe(0);
    holdChromiumClose.resolve();

    let caught: unknown;
    try {
      await running;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("chromium evaluation boom");
    const firefoxRecord = records.find((entry) => entry.engine === "firefox");
    expect(firefoxRecord).toBeDefined();
    expect(firefoxRecord?.contextsCreated).toBe(0);
    expect(firefoxRecord?.closed).toBe(true);
    expect(existsSync(createdScratch()!)).toBe(false);
  } finally {
    holdFirefox.resolve();
    holdChromiumClose.resolve();
    await rm(scratchRoot, { recursive: true, force: true });
  }
});

test("sibling failure starts shared cleanup before local close finishes even when another engine is stuck in evaluation", async () => {
  const scratchRoot = await mkdtemp(join(tmpdir(), "waffle-isolated-active-sibling-"));
  const firefoxEntered = Promise.withResolvers<void>();
  const holdChromiumClose = Promise.withResolvers<void>();
  const chromiumCloseStarted = Promise.withResolvers<void>();
  const { lifecycle, records, createdScratch, sharedCloseStarted } = createFakeLifecycle({
    holdContextClose: { chromium: holdChromiumClose },
    onContextCloseStart: (engine) => {
      if (engine === "chromium") chromiumCloseStarted.resolve();
    },
  });
  let caught: unknown;

  try {
    const running = runIsolatedPages({
      label: "isolated-active-sibling-failure",
      scratchRoot,
      scratchPrefix: "wiso-",
      port: 0,
      sources: {},
      names: ["chromium", "firefox"],
      parallelEngines: true,
      lifecycle,
      async evaluate(_page, context) {
        if (context.engine === "firefox") {
          firefoxEntered.resolve();
          // Simulate a stalled evaluation that never resolves on its own.
          return await new Promise(() => {});
        }
        await firefoxEntered.promise;
        throw new Error("chromium active sibling boom");
      },
    });
    await chromiumCloseStarted.promise;
    // Shared cleanup must already have started BEFORE Chromium's local context close finishes.
    expect(sharedCloseStarted()).toBe(true);
    holdChromiumClose.resolve();
    try {
      await running;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("chromium active sibling boom");
    expect(records.every((entry) => entry.closed)).toBe(true);
    expect(existsSync(createdScratch()!)).toBe(false);
  } finally {
    firefoxEntered.resolve();
    holdChromiumClose.resolve();
    await rm(scratchRoot, { recursive: true, force: true });
  }
});

test("page setup failure stops admission and starts shared cleanup before awaiting local teardown", async () => {
  const scratchRoot = await mkdtemp(join(tmpdir(), "waffle-isolated-setup-fail-"));
  const holdFirefox = Promise.withResolvers<void>();
  const holdChromiumClose = Promise.withResolvers<void>();
  const chromiumCloseStarted = Promise.withResolvers<void>();
  const gotoError = new Error("chromium navigation failed");
  const { lifecycle, records, createdScratch, admissionStopped, sharedCloseStarted } =
    createFakeLifecycle({
      holdLaunch: { firefox: holdFirefox },
      holdContextClose: { chromium: holdChromiumClose },
      failGoto: { chromium: gotoError },
      onContextCloseStart: (engine) => {
        if (engine === "chromium") chromiumCloseStarted.resolve();
      },
    });

  try {
    const running = runIsolatedPages({
      label: "isolated-setup-failure",
      scratchRoot,
      scratchPrefix: "wiso-",
      port: 0,
      sources: {},
      names: ["chromium", "firefox"],
      parallelEngines: true,
      lifecycle,
      async evaluate() {
        return "unreachable";
      },
    });
    await chromiumCloseStarted.promise;
    expect(admissionStopped()).toBe(true);
    expect(sharedCloseStarted()).toBe(true);
    holdFirefox.resolve();
    await Bun.sleep(20);
    expect(records.find((entry) => entry.engine === "firefox")?.contextsCreated).toBe(0);
    holdChromiumClose.resolve();

    let caught: unknown;
    try {
      await running;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(gotoError);
    expect(records.every((entry) => entry.closed)).toBe(true);
    expect(existsSync(createdScratch()!)).toBe(false);
  } finally {
    holdFirefox.resolve();
    holdChromiumClose.resolve();
    await rm(scratchRoot, { recursive: true, force: true });
  }
});

test("runBoundedCases reports rejection immediately and retires a stalled nested browser via shared lifecycle", async () => {
  const scratchRoot = await mkdtemp(join(tmpdir(), "waffle-isolated-bounded-cases-"));
  const stalledEntered = Promise.withResolvers<void>();
  const { lifecycle, records, createdScratch } = createFakeLifecycle();
  const caseFailure = new Error("nested case boom");

  try {
    let caught: unknown;
    try {
      await runIsolatedPages({
        label: "isolated-bounded-cases",
        scratchRoot,
        scratchPrefix: "wiso-",
        port: 0,
        sources: {},
        names: ["chromium"],
        lifecycle,
        async evaluate(_page, context) {
          await runBoundedCases(
            [
              async () => {
                await context.inFreshBrowser(async () => {
                  stalledEntered.resolve();
                  await new Promise(() => {});
                });
                return [];
              },
              async () => {
                await stalledEntered.promise;
                throw caseFailure;
              },
            ],
            2,
            context.signal,
          );
          return "unreachable";
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(caseFailure);
    // Both the outer browser and the stalled nested browser must be retired cleanly.
    expect(records.length).toBe(2);
    expect(records.every((entry) => entry.closed)).toBe(true);
    expect(existsSync(createdScratch()!)).toBe(false);
  } finally {
    stalledEntered.resolve();
    await rm(scratchRoot, { recursive: true, force: true });
  }
});

test("external abort settles a blocked host evaluation promptly, and abort during dispose still rejects", async () => {
  const scratchRoot = await mkdtemp(join(tmpdir(), "waffle-isolated-final-abort-"));
  const logged: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };

  try {
    // Case 1: Blocked host-side evaluation promise never resolves; external abort retires and rejects.
    const blockedAbort = new AbortController();
    const blockedReason = new Error("external abort during blocked eval");
    const blockedFake = createFakeLifecycle();
    const enteredEval = Promise.withResolvers<void>();
    const blockedRun = runIsolatedPages({
      label: "isolated-blocked-abort",
      scratchRoot,
      scratchPrefix: "wiso-",
      port: 0,
      sources: {},
      names: ["chromium"],
      signal: blockedAbort.signal,
      lifecycle: blockedFake.lifecycle,
      async evaluate() {
        enteredEval.resolve();
        return await new Promise(() => {});
      },
    });
    await enteredEval.promise;
    blockedAbort.abort(blockedReason);
    let caughtBlocked: unknown;
    try {
      await blockedRun;
    } catch (error) {
      caughtBlocked = error;
    }
    expect(caughtBlocked).toBe(blockedReason);
    expect(blockedFake.records[0]?.closed).toBe(true);
    expect(existsSync(blockedFake.createdScratch()!)).toBe(false);

    // Case 2: External abort fires during dispose() after evaluation returned.
    const disposeAbort = new AbortController();
    const disposeReason = new Error("external abort during dispose");
    const disposeFake = createFakeLifecycle();
    let caughtDispose: unknown;
    try {
      await runIsolatedPages({
        label: "isolated-dispose-abort",
        scratchRoot,
        scratchPrefix: "wiso-",
        port: 0,
        sources: {},
        names: ["chromium"],
        signal: disposeAbort.signal,
        lifecycle: disposeFake.lifecycle,
        async evaluate() {
          return "ok";
        },
        async dispose() {
          disposeAbort.abort(disposeReason);
        },
      });
    } catch (error) {
      caughtDispose = error;
    }
    expect(caughtDispose).toBe(disposeReason);
    expect(disposeFake.records[0]?.closed).toBe(true);
    expect(existsSync(disposeFake.createdScratch()!)).toBe(false);
  } finally {
    console.log = originalLog;
    await rm(scratchRoot, { recursive: true, force: true });
  }
});

test("primary evaluation error and abort reason are preserved when cleanup also rejects", async () => {
  const scratchRoot = await mkdtemp(join(tmpdir(), "waffle-isolated-primary-and-cleanup-"));
  try {
    const evalError = new Error("primary eval failure");
    const disposeError = new Error("dispose exploded");
    const fake1 = createFakeLifecycle();
    let caught1: unknown;
    try {
      await runIsolatedPages({
        label: "isolated-primary-plus-dispose",
        scratchRoot,
        scratchPrefix: "wiso-",
        port: 0,
        sources: {},
        names: ["chromium"],
        lifecycle: fake1.lifecycle,
        async evaluate() {
          throw evalError;
        },
        async dispose() {
          throw disposeError;
        },
      });
    } catch (error) {
      caught1 = error;
    }
    expect(caught1).toBeInstanceOf(AggregateError);
    expect((caught1 as AggregateError).cause).toBe(evalError);
    expect((caught1 as AggregateError).errors[0]).toBe(evalError);
    expect((caught1 as AggregateError).errors[1]).toBeInstanceOf(AggregateError);
    expect(((caught1 as AggregateError).errors[1] as AggregateError).errors).toContain(
      disposeError,
    );

    const abortController = new AbortController();
    const abortReason = new Error("primary external abort");
    const fake2 = createFakeLifecycle({ failClose: { chromium: new Error("stuck browser") } });
    let caught2: unknown;
    try {
      await runIsolatedPages({
        label: "isolated-abort-plus-stuck-close",
        scratchRoot,
        scratchPrefix: "wiso-",
        port: 0,
        sources: {},
        names: ["chromium"],
        signal: abortController.signal,
        lifecycle: fake2.lifecycle,
        async evaluate() {
          abortController.abort(abortReason);
          return await new Promise(() => {});
        },
      });
    } catch (error) {
      caught2 = error;
    }
    expect(caught2).toBeInstanceOf(AggregateError);
    expect((caught2 as AggregateError).cause).toBe(abortReason);
    expect((caught2 as AggregateError).errors[0]).toBe(abortReason);
    // Unconfirmed browser close still retains scratch even when a primary abort is preserved.
    expect(existsSync(fake2.createdScratch()!)).toBe(true);

    // Late external abort arriving during retirement must NOT overwrite Chromium's original failure.
    const lateAbort = new AbortController();
    const holdClose = Promise.withResolvers<void>();
    const closeStarted = Promise.withResolvers<void>();
    const primaryFailure = new Error("chromium failed before late abort");
    const lateDisposeFailure = new Error("late dispose failed");
    const fake3 = createFakeLifecycle({
      holdSharedClose: holdClose,
      onSharedCloseStart: () => closeStarted.resolve(),
    });
    const lateRun = runIsolatedPages({
      label: "isolated-late-abort-keeps-primary",
      scratchRoot,
      scratchPrefix: "wiso-",
      port: 0,
      sources: {},
      names: ["chromium"],
      signal: lateAbort.signal,
      lifecycle: fake3.lifecycle,
      async evaluate() {
        throw primaryFailure;
      },
      async dispose() {
        throw lateDisposeFailure;
      },
    });
    await closeStarted.promise;
    lateAbort.abort(new Error("late external abort during retirement"));
    holdClose.resolve();
    let caught3: unknown;
    try {
      await lateRun;
    } catch (error) {
      caught3 = error;
    }
    expect(caught3).toBeInstanceOf(AggregateError);
    expect((caught3 as AggregateError).cause).toBe(primaryFailure);
    expect((caught3 as AggregateError).errors[0]).toBe(primaryFailure);
    expect(((caught3 as AggregateError).errors[1] as AggregateError).errors).toContain(
      lateDisposeFailure,
    );
  } finally {
    await rm(scratchRoot, { recursive: true, force: true });
  }
});

test("unconfirmed browser retirement retains scratch directory", async () => {
  const scratchRoot = await mkdtemp(join(tmpdir(), "waffle-isolated-retain-"));
  const { lifecycle, createdScratch } = createFakeLifecycle({
    failClose: { chromium: new Error("stuck browser close") },
  });

  try {
    let caught: unknown;
    try {
      await runIsolatedPages({
        label: "isolated-retain-scratch",
        scratchRoot,
        scratchPrefix: "wiso-",
        port: 0,
        sources: {},
        names: ["chromium"],
        lifecycle,
        async evaluate() {
          return "ok";
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(createdScratch()).toBeDefined();
    expect(existsSync(createdScratch()!)).toBe(true);
  } finally {
    await rm(scratchRoot, { recursive: true, force: true });
  }
});
