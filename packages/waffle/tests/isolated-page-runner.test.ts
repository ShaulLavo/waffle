import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { join } from "node:path"
import type { Browser, BrowserContext, Page } from "playwright"
import {
  runIsolatedPages,
  type Engine,
  type IsolatedPageLifecycle,
} from "./isolated-page-runner.ts"
import { runBoundedCases } from "./running-member-reuse-browser-runner.ts"
import {
  BROWSER_TMPDIR_MAX_BYTES,
  RUNNER_TMP_PREFIX,
  scratchRootMaxBytes,
  SHORT_TEMPORARY_DIRECTORY,
} from "../testing/browser-tmpdir.ts"
import { SCRATCH_ROOT_MAX_BYTES } from "../testing/browser-runner-lifecycle.ts"

interface FakeBrowserRecord {
  readonly engine: Engine
  closed: boolean
  contextsClosed: number
  contextsCreated: number
  readonly closeError?: Error
}

interface FakeLifecycleOptions {
  holdLaunch?: Partial<Record<Engine, PromiseWithResolvers<void>>>
  holdContextClose?: Partial<Record<Engine, PromiseWithResolvers<void>>>
  holdSharedClose?: PromiseWithResolvers<void>
  onContextCloseStart?: (engine: Engine) => void
  onSharedCloseStart?: () => void
  failGoto?: Partial<Record<Engine, Error>>
  failClose?: Partial<Record<Engine, Error>>
}

interface FakeLifecycleState {
  readonly options: FakeLifecycleOptions
  readonly activeBrowsers: Set<FakeBrowserRecord>
  readonly activeContexts: Set<FakeBrowserRecord>
  readonly contextMap: WeakMap<BrowserContext, FakeBrowserRecord>
}

function createFakePage(record: FakeBrowserRecord, options: FakeLifecycleOptions): Page {
  return {
    on: () => {},
    off: () => {},
    goto: async () => {
      const gotoError = options.failGoto?.[record.engine]
      if (gotoError) throw gotoError
      return { ok: () => true, status: () => 200 }
    },
    url: () => "http://127.0.0.1/",
    context: () => ({
      browser: () => ({ browserType: () => ({ name: () => record.engine }) }),
    }),
  } as unknown as Page
}

function createFakeContext(
  browser: Browser,
  record: FakeBrowserRecord,
  state: FakeLifecycleState,
): BrowserContext {
  record.contextsCreated++
  state.activeContexts.add(record)
  const ctx = {
    browser: () => browser,
    newPage: async () => createFakePage(record, state.options),
    close: async () => {
      state.options.onContextCloseStart?.(record.engine)
      const closeGate = state.options.holdContextClose?.[record.engine]
      if (closeGate) await closeGate.promise
      record.contextsClosed++
      state.activeContexts.delete(record)
    },
  } as unknown as BrowserContext
  state.contextMap.set(ctx, record)
  return ctx
}

function createFakeBrowser(record: FakeBrowserRecord, state: FakeLifecycleState): Browser {
  const browser = {
    newContext: async () => createFakeContext(browser, record, state),
    close: async () => {
      if (record.closeError) throw record.closeError
      record.closed = true
      state.activeBrowsers.delete(record)
    },
  } as unknown as Browser
  return browser
}

function createFakeLifecycle(options: FakeLifecycleOptions = {}): {
  lifecycle: IsolatedPageLifecycle
  records: FakeBrowserRecord[]
  createdScratch: () => string | undefined
  admissionStopped: () => boolean
  sharedCloseStarted: () => boolean
} {
  const records: FakeBrowserRecord[] = []
  const activeBrowsers = new Set<FakeBrowserRecord>()
  const activeContexts = new Set<FakeBrowserRecord>()
  const browserMap = new WeakMap<Browser, FakeBrowserRecord>()
  const contextMap = new WeakMap<BrowserContext, FakeBrowserRecord>()
  const directories = new Set<string>()
  const state: FakeLifecycleState = { options, activeBrowsers, activeContexts, contextMap }
  let createdDir: string | undefined
  let stopped = false
  let sharedCloseBegan = false

  const lifecycle: IsolatedPageLifecycle = {
    scratch: "",
    get remaining() {
      return {
        browsers: activeBrowsers.size,
        contexts: activeContexts.size,
        directories: directories.size,
      }
    },
    async directory(root, prefix) {
      if (stopped) throw new Error("Browser runner is shutting down; no further admission")
      await mkdir(root, { recursive: true })
      const dir = await mkdtemp(join(root, prefix))
      createdDir = dir
      directories.add(dir)
      return dir
    },
    async launch(engine) {
      if (stopped) throw new Error("Browser runner is shutting down; no further admission")
      const record: FakeBrowserRecord = {
        engine,
        closed: false,
        contextsClosed: 0,
        contextsCreated: 0,
        closeError: options.failClose?.[engine],
      }
      records.push(record)
      activeBrowsers.add(record)
      const gate = options.holdLaunch?.[engine]
      if (gate) await gate.promise
      if (stopped) throw new Error("Browser runner is shutting down; no further admission")
      const browser = createFakeBrowser(record, state)
      browserMap.set(browser, record)
      return browser
    },
    async newContext(browser) {
      if (stopped) throw new Error("Browser runner is shutting down; no further admission")
      const ctx = await browser.newContext()
      if (stopped) throw new Error("Browser runner is shutting down; no further admission")
      return ctx
    },
    async closeContext(context) {
      const record = contextMap.get(context)
      if (!record) return
      await context.close()
    },
    async closeBrowser(browser) {
      const record = browserMap.get(browser)
      if (!record || record.closed) return
      await browser.close()
    },
    stopAdmission() {
      stopped = true
    },
    async close() {
      stopped = true
      sharedCloseBegan = true
      options.onSharedCloseStart?.()
      if (options.holdSharedClose) await options.holdSharedClose.promise
      const errors: Error[] = []
      for (const record of Array.from(activeBrowsers)) {
        if (record.closeError) {
          errors.push(record.closeError)
          continue
        }
        record.closed = true
        activeBrowsers.delete(record)
        activeContexts.delete(record)
      }
      if (activeBrowsers.size === 0 && activeContexts.size === 0) {
        for (const dir of Array.from(directories)) {
          await rm(dir, { recursive: true, force: true })
          directories.delete(dir)
        }
      }
      if (errors.length) throw new AggregateError(errors, "close failed")
    },
  }

  return {
    lifecycle,
    records,
    createdScratch: () => createdDir,
    admissionStopped: () => stopped,
    sharedCloseStarted: () => sharedCloseBegan,
  }
}

test("external abort during pending launch stops admission and retires pending browser", async () => {
  const scratchRoot = await mkdtemp(join(SHORT_TEMPORARY_DIRECTORY, "wi-"))
  const holdChromium = Promise.withResolvers<void>()
  const controller = new AbortController()
  const { lifecycle, records, createdScratch, admissionStopped } = createFakeLifecycle({
    holdLaunch: { chromium: holdChromium },
  })

  try {
    const running = runIsolatedPages({
      label: "isolated-abort-unit",
      scratchRoot,
      port: 0,
      sources: {},
      names: ["chromium"],
      signal: controller.signal,
      lifecycle,
      async evaluate() {
        return "unreachable"
      },
    })
    const deadline = Date.now() + 2000
    while (records.length === 0 && Date.now() < deadline) await Bun.sleep(5)
    expect(records).toHaveLength(1)
    controller.abort(new Error("simulated SIGINT"))
    expect(admissionStopped()).toBe(true)
    holdChromium.resolve()

    let caught: unknown
    try {
      await running
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect(records[0]?.contextsCreated).toBe(0)
    expect(records[0]?.closed).toBe(true)
    expect(existsSync(createdScratch()!)).toBe(false)
  } finally {
    holdChromium.resolve()
    await rm(scratchRoot, { recursive: true, force: true })
  }
})

test("first concurrent engine finishing closes itself while sibling stays open until released", async () => {
  const scratchRoot = await mkdtemp(join(SHORT_TEMPORARY_DIRECTORY, "wi-"))
  const firefoxEntered = Promise.withResolvers<void>()
  const releaseFirefox = Promise.withResolvers<void>()
  const { lifecycle, records, createdScratch } = createFakeLifecycle()
  let siblingOpenWhenChromiumClosed = false

  try {
    const running = runIsolatedPages({
      label: "isolated-sibling-alive",
      scratchRoot,
      port: 0,
      sources: {},
      names: ["chromium", "firefox"],
      parallelEngines: true,
      lifecycle,
      async evaluate(_page, context) {
        if (context.engine === "chromium") {
          await firefoxEntered.promise
          return "chromium-done"
        }
        firefoxEntered.resolve()
        await releaseFirefox.promise
        return "firefox-done"
      },
    })
    await firefoxEntered.promise
    const deadline = Date.now() + 2000
    while (!records.find((entry) => entry.engine === "chromium")?.closed && Date.now() < deadline) {
      await Bun.sleep(5)
    }
    const chromiumRecord = records.find((entry) => entry.engine === "chromium")
    const firefoxRecord = records.find((entry) => entry.engine === "firefox")
    siblingOpenWhenChromiumClosed = Boolean(chromiumRecord?.closed) && !firefoxRecord?.closed
    releaseFirefox.resolve()
    await running

    expect(siblingOpenWhenChromiumClosed).toBe(true)
    expect(firefoxRecord?.closed).toBe(true)
    expect(existsSync(createdScratch()!)).toBe(false)
  } finally {
    firefoxEntered.resolve()
    releaseFirefox.resolve()
    await rm(scratchRoot, { recursive: true, force: true })
  }
})

test("sibling failure stops admission before awaiting failing engine teardown so a pending launch opens zero contexts", async () => {
  const scratchRoot = await mkdtemp(join(SHORT_TEMPORARY_DIRECTORY, "wi-"))
  const holdFirefox = Promise.withResolvers<void>()
  const holdChromiumClose = Promise.withResolvers<void>()
  const chromiumCloseStarted = Promise.withResolvers<void>()
  const { lifecycle, records, createdScratch, admissionStopped } = createFakeLifecycle({
    holdLaunch: { firefox: holdFirefox },
    holdContextClose: { chromium: holdChromiumClose },
    onContextCloseStart: (engine) => {
      if (engine === "chromium") chromiumCloseStarted.resolve()
    },
  })

  try {
    const running = runIsolatedPages({
      label: "isolated-pending-failure",
      scratchRoot,
      port: 0,
      sources: {},
      names: ["chromium", "firefox"],
      parallelEngines: true,
      lifecycle,
      async evaluate(_page, context) {
        if (context.engine === "chromium") throw new Error("chromium evaluation boom")
        return "unreachable"
      },
    })
    // Wait until Chromium is blocked inside its context close, then resolve Firefox's launch.
    await chromiumCloseStarted.promise
    expect(admissionStopped()).toBe(true)
    holdFirefox.resolve()
    await Bun.sleep(20)
    const firefoxDuringClose = records.find((entry) => entry.engine === "firefox")
    expect(firefoxDuringClose?.contextsCreated).toBe(0)
    holdChromiumClose.resolve()

    let caught: unknown
    try {
      await running
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toContain("chromium evaluation boom")
    const firefoxRecord = records.find((entry) => entry.engine === "firefox")
    expect(firefoxRecord).toBeDefined()
    expect(firefoxRecord?.contextsCreated).toBe(0)
    expect(firefoxRecord?.closed).toBe(true)
    expect(existsSync(createdScratch()!)).toBe(false)
  } finally {
    holdFirefox.resolve()
    holdChromiumClose.resolve()
    await rm(scratchRoot, { recursive: true, force: true })
  }
})

test("sibling failure starts shared cleanup before local close finishes even when another engine is stuck in evaluation", async () => {
  const scratchRoot = await mkdtemp(join(SHORT_TEMPORARY_DIRECTORY, "wi-"))
  const firefoxEntered = Promise.withResolvers<void>()
  const holdChromiumClose = Promise.withResolvers<void>()
  const chromiumCloseStarted = Promise.withResolvers<void>()
  const { lifecycle, records, createdScratch, sharedCloseStarted } = createFakeLifecycle({
    holdContextClose: { chromium: holdChromiumClose },
    onContextCloseStart: (engine) => {
      if (engine === "chromium") chromiumCloseStarted.resolve()
    },
  })
  let caught: unknown

  try {
    const running = runIsolatedPages({
      label: "isolated-active-sibling-failure",
      scratchRoot,
      port: 0,
      sources: {},
      names: ["chromium", "firefox"],
      parallelEngines: true,
      lifecycle,
      async evaluate(_page, context) {
        if (context.engine === "firefox") {
          firefoxEntered.resolve()
          // Simulate a stalled evaluation that never resolves on its own.
          return await new Promise(() => {})
        }
        await firefoxEntered.promise
        throw new Error("chromium active sibling boom")
      },
    })
    await chromiumCloseStarted.promise
    // Shared cleanup must already have started BEFORE Chromium's local context close finishes.
    expect(sharedCloseStarted()).toBe(true)
    holdChromiumClose.resolve()
    try {
      await running
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toContain("chromium active sibling boom")
    expect(records.every((entry) => entry.closed)).toBe(true)
    expect(existsSync(createdScratch()!)).toBe(false)
  } finally {
    firefoxEntered.resolve()
    holdChromiumClose.resolve()
    await rm(scratchRoot, { recursive: true, force: true })
  }
})

test("page setup failure stops admission and starts shared cleanup before awaiting local teardown", async () => {
  const scratchRoot = await mkdtemp(join(SHORT_TEMPORARY_DIRECTORY, "wi-"))
  const holdFirefox = Promise.withResolvers<void>()
  const holdChromiumClose = Promise.withResolvers<void>()
  const chromiumCloseStarted = Promise.withResolvers<void>()
  const gotoError = new Error("chromium navigation failed")
  const { lifecycle, records, createdScratch, admissionStopped, sharedCloseStarted } =
    createFakeLifecycle({
      holdLaunch: { firefox: holdFirefox },
      holdContextClose: { chromium: holdChromiumClose },
      failGoto: { chromium: gotoError },
      onContextCloseStart: (engine) => {
        if (engine === "chromium") chromiumCloseStarted.resolve()
      },
    })

  try {
    const running = runIsolatedPages({
      label: "isolated-setup-failure",
      scratchRoot,
      port: 0,
      sources: {},
      names: ["chromium", "firefox"],
      parallelEngines: true,
      lifecycle,
      async evaluate() {
        return "unreachable"
      },
    })
    await chromiumCloseStarted.promise
    expect(admissionStopped()).toBe(true)
    expect(sharedCloseStarted()).toBe(true)
    holdFirefox.resolve()
    await Bun.sleep(20)
    expect(records.find((entry) => entry.engine === "firefox")?.contextsCreated).toBe(0)
    holdChromiumClose.resolve()

    let caught: unknown
    try {
      await running
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(gotoError)
    expect(records.every((entry) => entry.closed)).toBe(true)
    expect(existsSync(createdScratch()!)).toBe(false)
  } finally {
    holdFirefox.resolve()
    holdChromiumClose.resolve()
    await rm(scratchRoot, { recursive: true, force: true })
  }
})

function createNestedFailureCases(
  inFreshBrowser: <T>(callback: (fresh: Page) => Promise<T>) => Promise<T>,
  stalledEntered: PromiseWithResolvers<void>,
  caseFailure: Error,
): (() => Promise<string[]>)[] {
  const stallForever = async (): Promise<void> => {
    stalledEntered.resolve()
    await new Promise(() => {})
  }
  const throwFailure = async (): Promise<void> => {
    throw caseFailure
  }
  return [
    async () => {
      await inFreshBrowser(stallForever)
      return []
    },
    async () => {
      await stalledEntered.promise
      await inFreshBrowser(throwFailure)
      return []
    },
  ]
}

test("inFreshBrowser callback failure starts shared cleanup before local close and survives a late abort", async () => {
  const scratchRoot = await mkdtemp(join(SHORT_TEMPORARY_DIRECTORY, "wi-"))
  const stalledEntered = Promise.withResolvers<void>()
  const holdNestedClose = Promise.withResolvers<void>()
  const nestedCloseStarted = Promise.withResolvers<void>()
  const lateAbort = new AbortController()
  const caseFailure = new Error("nested inFreshBrowser callback boom")
  const { lifecycle, records, createdScratch, sharedCloseStarted } = createFakeLifecycle({
    holdContextClose: { chromium: holdNestedClose },
    onContextCloseStart: () => nestedCloseStarted.resolve(),
  })

  const runPromise = runIsolatedPages({
    label: "isolated-bounded-cases",
    scratchRoot,
    port: 0,
    sources: {},
    names: ["chromium"],
    signal: lateAbort.signal,
    lifecycle,
    async evaluate(_page, context) {
      const cases = createNestedFailureCases(context.inFreshBrowser, stalledEntered, caseFailure)
      await runBoundedCases(cases, 2, context.signal)
      return "unreachable"
    },
  })

  try {
    await nestedCloseStarted.promise
    // Shared cleanup must already be running while the failing nested browser's close is held.
    expect(sharedCloseStarted()).toBe(true)
    // A late external abort during nested teardown must not replace the original callback error.
    lateAbort.abort(new Error("late abort during nested browser close"))
    holdNestedClose.resolve()

    const caught = await runPromise.then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(caught).toBe(caseFailure)
    // Outer browser + both nested browsers (stalled + failing) must be retired cleanly.
    expect(records.length).toBe(3)
    expect(records.every((entry) => entry.closed)).toBe(true)
    expect(existsSync(createdScratch()!)).toBe(false)
  } finally {
    stalledEntered.resolve()
    holdNestedClose.resolve()
    await rm(scratchRoot, { recursive: true, force: true })
  }
})

test("external abort settles a blocked host evaluation promptly, and abort during dispose still rejects", async () => {
  const scratchRoot = await mkdtemp(join(SHORT_TEMPORARY_DIRECTORY, "wi-"))
  const logged: string[] = []
  const originalLog = console.log
  console.log = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "))
  }

  try {
    // Case 1: Blocked host-side evaluation promise never resolves; external abort retires and rejects.
    const blockedAbort = new AbortController()
    const blockedReason = new Error("external abort during blocked eval")
    const blockedFake = createFakeLifecycle()
    const enteredEval = Promise.withResolvers<void>()
    const blockedRun = runIsolatedPages({
      label: "isolated-blocked-abort",
      scratchRoot,
      port: 0,
      sources: {},
      names: ["chromium"],
      signal: blockedAbort.signal,
      lifecycle: blockedFake.lifecycle,
      async evaluate() {
        enteredEval.resolve()
        return await new Promise(() => {})
      },
    })
    await enteredEval.promise
    blockedAbort.abort(blockedReason)
    let caughtBlocked: unknown
    try {
      await blockedRun
    } catch (error) {
      caughtBlocked = error
    }
    expect(caughtBlocked).toBe(blockedReason)
    expect(blockedFake.records[0]?.closed).toBe(true)
    expect(existsSync(blockedFake.createdScratch()!)).toBe(false)

    // Case 2: External abort fires during dispose() after evaluation returned.
    const disposeAbort = new AbortController()
    const disposeReason = new Error("external abort during dispose")
    const disposeFake = createFakeLifecycle()
    let caughtDispose: unknown
    try {
      await runIsolatedPages({
        label: "isolated-dispose-abort",
        scratchRoot,
        port: 0,
        sources: {},
        names: ["chromium"],
        signal: disposeAbort.signal,
        lifecycle: disposeFake.lifecycle,
        async evaluate() {
          return "ok"
        },
        async dispose() {
          disposeAbort.abort(disposeReason)
        },
      })
    } catch (error) {
      caughtDispose = error
    }
    expect(caughtDispose).toBe(disposeReason)
    expect(disposeFake.records[0]?.closed).toBe(true)
    expect(existsSync(disposeFake.createdScratch()!)).toBe(false)
  } finally {
    console.log = originalLog
    await rm(scratchRoot, { recursive: true, force: true })
  }
})

test("primary evaluation error and abort reason are preserved when cleanup also rejects", async () => {
  const scratchRoot = await mkdtemp(join(SHORT_TEMPORARY_DIRECTORY, "wi-"))
  try {
    const evalError = new Error("primary eval failure")
    const disposeError = new Error("dispose exploded")
    const fake1 = createFakeLifecycle()
    let caught1: unknown
    try {
      await runIsolatedPages({
        label: "isolated-primary-plus-dispose",
        scratchRoot,
        port: 0,
        sources: {},
        names: ["chromium"],
        lifecycle: fake1.lifecycle,
        async evaluate() {
          throw evalError
        },
        async dispose() {
          throw disposeError
        },
      })
    } catch (error) {
      caught1 = error
    }
    expect(caught1).toBeInstanceOf(AggregateError)
    expect((caught1 as AggregateError).cause).toBe(evalError)
    expect((caught1 as AggregateError).errors[0]).toBe(evalError)
    expect((caught1 as AggregateError).errors[1]).toBeInstanceOf(AggregateError)
    expect(((caught1 as AggregateError).errors[1] as AggregateError).errors).toContain(disposeError)

    const abortController = new AbortController()
    const abortReason = new Error("primary external abort")
    const fake2 = createFakeLifecycle({ failClose: { chromium: new Error("stuck browser") } })
    let caught2: unknown
    try {
      await runIsolatedPages({
        label: "isolated-abort-plus-stuck-close",
        scratchRoot,
        port: 0,
        sources: {},
        names: ["chromium"],
        signal: abortController.signal,
        lifecycle: fake2.lifecycle,
        async evaluate() {
          abortController.abort(abortReason)
          return await new Promise(() => {})
        },
      })
    } catch (error) {
      caught2 = error
    }
    expect(caught2).toBeInstanceOf(AggregateError)
    expect((caught2 as AggregateError).cause).toBe(abortReason)
    expect((caught2 as AggregateError).errors[0]).toBe(abortReason)
    // Unconfirmed browser close still retains scratch even when a primary abort is preserved.
    expect(existsSync(fake2.createdScratch()!)).toBe(true)

    // Late external abort arriving during retirement must NOT overwrite Chromium's original failure.
    const lateAbort = new AbortController()
    const holdClose = Promise.withResolvers<void>()
    const closeStarted = Promise.withResolvers<void>()
    const primaryFailure = new Error("chromium failed before late abort")
    const lateDisposeFailure = new Error("late dispose failed")
    const fake3 = createFakeLifecycle({
      holdSharedClose: holdClose,
      onSharedCloseStart: () => closeStarted.resolve(),
    })
    const lateRun = runIsolatedPages({
      label: "isolated-late-abort-keeps-primary",
      scratchRoot,
      port: 0,
      sources: {},
      names: ["chromium"],
      signal: lateAbort.signal,
      lifecycle: fake3.lifecycle,
      async evaluate() {
        throw primaryFailure
      },
      async dispose() {
        throw lateDisposeFailure
      },
    })
    await closeStarted.promise
    lateAbort.abort(new Error("late external abort during retirement"))
    holdClose.resolve()
    let caught3: unknown
    try {
      await lateRun
    } catch (error) {
      caught3 = error
    }
    expect(caught3).toBeInstanceOf(AggregateError)
    expect((caught3 as AggregateError).cause).toBe(primaryFailure)
    expect((caught3 as AggregateError).errors[0]).toBe(primaryFailure)
    expect(((caught3 as AggregateError).errors[1] as AggregateError).errors).toContain(
      lateDisposeFailure,
    )
  } finally {
    await rm(scratchRoot, { recursive: true, force: true })
  }
})

test("unconfirmed browser retirement retains scratch directory", async () => {
  const scratchRoot = await mkdtemp(join(SHORT_TEMPORARY_DIRECTORY, "wi-"))
  const { lifecycle, createdScratch } = createFakeLifecycle({
    failClose: { chromium: new Error("stuck browser close") },
  })

  try {
    let caught: unknown
    try {
      await runIsolatedPages({
        label: "isolated-retain-scratch",
        scratchRoot,
        port: 0,
        sources: {},
        names: ["chromium"],
        lifecycle,
        async evaluate() {
          return "ok"
        },
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect(createdScratch()).toBeDefined()
    expect(existsSync(createdScratch()!)).toBe(true)
  } finally {
    await rm(scratchRoot, { recursive: true, force: true })
  }
})

async function waitForOutputLine(
  stream: ReadableStream<Uint8Array>,
  substring: string,
): Promise<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) throw new Error(`Stream ended before ${substring}; output:\n${buffer}`)
      buffer += decoder.decode(value, { stream: true })
      if (buffer.includes(substring)) return buffer
    }
  } finally {
    reader.releaseLock()
  }
}

async function verifySighupCleanup(phase: "evaluate" | "dispose"): Promise<void> {
  const scratchRoot = await mkdtemp(join(SHORT_TEMPORARY_DIRECTORY, "wi-"))
  const markerPath = join(scratchRoot, "cleanup.marker")
  const disposeMarkerPath = join(scratchRoot, "dispose.marker")
  const scratchPathFile = join(scratchRoot, "scratch.path")
  const runnerModule = join(import.meta.dir, "isolated-page-runner.ts")
  const readyToken = phase === "evaluate" ? "SIGHUP_EVAL_READY" : "SIGHUP_DISPOSE_READY"
  const evalBody =
    phase === "evaluate"
      ? `console.log(${JSON.stringify(readyToken)}); return await new Promise(() => {});`
      : 'return "done";'
  const disposeBody =
    phase === "dispose"
      ? `console.log(${JSON.stringify(readyToken)}); await new Response(Bun.stdin.stream()).text(); writeFileSync(disposeMarkerPath, "disposed");`
      : 'writeFileSync(disposeMarkerPath, "disposed");'
  const script = [
    'import { writeFileSync } from "node:fs";',
    'import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";',
    'import { join } from "node:path";',
    `import { runIsolatedPages } from ${JSON.stringify(runnerModule)};`,
    `const scratchRoot = ${JSON.stringify(scratchRoot)};`,
    `const markerPath = ${JSON.stringify(markerPath)};`,
    `const disposeMarkerPath = ${JSON.stringify(disposeMarkerPath)};`,
    `const scratchPathFile = ${JSON.stringify(scratchPathFile)};`,
    'let createdDir = "";',
    "let closed = false;",
    "const lifecycle = {",
    '  scratch: "",',
    "  get remaining() { return { browsers: closed ? 0 : 1, contexts: 0, directories: createdDir ? 1 : 0 }; },",
    "  async directory(root, prefix) {",
    "    await mkdir(root, { recursive: true });",
    "    createdDir = await mkdtemp(join(root, prefix));",
    "    writeFileSync(scratchPathFile, createdDir);",
    "    return createdDir;",
    "  },",
    "  async launch() {",
    "    const fakePage = { on() {}, off() {}, goto: async () => ({ ok: () => true, status: () => 200 }), url: () => 'http://127.0.0.1/', context: () => ({ browser: () => ({ browserType: () => ({ name: () => 'chromium' }) }) }) };",
    "    const fakeBrowser = { newContext: async () => ({ browser: () => fakeBrowser, newPage: async () => fakePage, close: async () => {} }), close: async () => { closed = true; } };",
    "    return fakeBrowser;",
    "  },",
    "  async newContext(browser) { return browser.newContext(); },",
    "  async closeContext(context) { await context.close(); },",
    "  async closeBrowser(browser) { await browser.close(); },",
    "  stopAdmission() {},",
    "  async close() {",
    "    closed = true;",
    "    if (createdDir) { await rm(createdDir, { recursive: true, force: true }); createdDir = ''; }",
    '    writeFileSync(markerPath, "cleaned");',
    "  },",
    "};",
    'process.once("SIGHUP", () => console.log("SIGHUP_RECEIVED"));',
    "await runIsolatedPages({",
    `  label: ${JSON.stringify(`isolated-sighup-${phase}`)},`,
    "  scratchRoot,",
    "  port: 0,",
    "  sources: {},",
    '  names: ["chromium"],',
    "  lifecycle,",
    `  async evaluate() { ${evalBody} },`,
    `  async dispose() { ${disposeBody} },`,
    "});",
  ].join("\n")

  const child = Bun.spawn([process.execPath, "-e", script], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  try {
    await waitForOutputLine(child.stdout, readyToken)
    process.kill(child.pid, "SIGHUP")
    if (phase === "dispose") {
      await waitForOutputLine(child.stdout, "SIGHUP_RECEIVED")
      await child.stdin.end()
    }
    const exitCode = await child.exited
    expect(exitCode).not.toBe(0)
    expect(existsSync(markerPath)).toBe(true)
    expect(readFileSync(markerPath, "utf8")).toBe("cleaned")
    expect(existsSync(disposeMarkerPath)).toBe(true)
    expect(readFileSync(disposeMarkerPath, "utf8")).toBe("disposed")
    const createdScratchDir = readFileSync(scratchPathFile, "utf8")
    expect(existsSync(createdScratchDir)).toBe(false)
  } finally {
    try {
      child.kill("SIGKILL")
    } catch {
      // Child already exited.
    }
    await rm(scratchRoot, { recursive: true, force: true })
  }
}

test("SIGHUP triggers and completes isolated-page runner cleanup during evaluation and dispose", async () => {
  await verifySighupCleanup("evaluate")
  await verifySighupCleanup("dispose")
}, 30_000)

test("a scratch root too long for the browser TMPDIR fails before any browser starts", async () => {
  const base = await mkdtemp(join(SHORT_TEMPORARY_DIRECTORY, "wi-"))
  const scratchRoot = join(base, "x".repeat(40))
  const { lifecycle, records, createdScratch } = createFakeLifecycle()
  try {
    await expect(
      runIsolatedPages({
        label: "isolated-long-root",
        scratchRoot,
        port: 0,
        sources: {},
        names: ["chromium"],
        lifecycle,
        async evaluate() {
          return "unreachable"
        },
      }),
    ).rejects.toThrow(
      `the scratch root ${scratchRoot} is too long; its real path may have at most ${SCRATCH_ROOT_MAX_BYTES} bytes`,
    )
    expect(records).toEqual([])
    expect(existsSync(createdScratch()!)).toBe(false)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test("a run without a scratch root takes the shared default", async () => {
  const base = await mkdtemp(join(SHORT_TEMPORARY_DIRECTORY, "wi-"))
  const previous = process.env.STORAGE_SCRATCH_ROOT
  process.env.STORAGE_SCRATCH_ROOT = base
  const { lifecycle, createdScratch } = createFakeLifecycle()
  try {
    await runIsolatedPages({
      label: "isolated-default-root",
      port: 0,
      sources: {},
      names: ["chromium"],
      lifecycle,
      async evaluate() {
        return "done"
      },
    })
    expect(createdScratch()?.startsWith(`${base}/${RUNNER_TMP_PREFIX}`)).toBe(true)
  } finally {
    if (previous === undefined) delete process.env.STORAGE_SCRATCH_ROOT
    else process.env.STORAGE_SCRATCH_ROOT = previous
    await rm(base, { recursive: true, force: true })
  }
})

/** Runs an isolated page under `scratchRoot` and returns the real path of its browser TMPDIR. */
async function runUnder(scratchRoot: string): Promise<string> {
  const { lifecycle, createdScratch } = createFakeLifecycle()
  let tmpdir = ""
  await runIsolatedPages({
    label: "isolated-root-budget",
    scratchRoot,
    port: 0,
    sources: {},
    names: ["chromium"],
    lifecycle,
    async evaluate() {
      tmpdir = await realpath(createdScratch()!)
      return "done"
    },
  })
  return tmpdir
}

/** A new directory under `base` whose real path has exactly `bytes` bytes. */
async function rootOfBytes(base: string, bytes: number): Promise<string> {
  const real = await realpath(base)
  const root = join(real, "r".repeat(bytes - Buffer.byteLength(real, "utf8") - 1))
  await mkdir(root)
  return root
}

test("every isolated run's browser TMPDIR has the runner budget's fixed-length name", async () => {
  expect(scratchRootMaxBytes(RUNNER_TMP_PREFIX)).toBe(SCRATCH_ROOT_MAX_BYTES)
  const base = await mkdtemp(join(SHORT_TEMPORARY_DIRECTORY, "wi-"))
  try {
    // A root at exactly the budget leaves its TMPDIR at exactly the browser limit.
    const tmpdir = await runUnder(await rootOfBytes(base, SCRATCH_ROOT_MAX_BYTES))
    expect(Buffer.byteLength(tmpdir, "utf8")).toBe(BROWSER_TMPDIR_MAX_BYTES)
    // CI's root is `$RUNNER_TEMP/wb-XXXXXX`, as in `/home/runner/work/_temp/wb-eeVp7X`.
    const ci = Buffer.byteLength("/home/runner/work/_temp/wb-eeVp7X", "utf8")
    const ciTmpdir = await runUnder(await rootOfBytes(base, ci))
    expect(Buffer.byteLength(ciTmpdir, "utf8")).toBeLessThanOrEqual(BROWSER_TMPDIR_MAX_BYTES)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})
