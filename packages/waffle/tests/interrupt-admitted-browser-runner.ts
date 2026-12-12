import { WAFFLIFY_ASSETS } from "../tooling/program-tools-package.js"
import { runtimeHostSources } from "./runtime-host-sources.js"
import { navigateTestPage } from "../testing/browser-navigation.js"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import {
  chromium,
  firefox,
  webkit,
  type BrowserContext,
  type CDPSession,
  type Page,
} from "playwright"
import {
  cleanupInterruptResources,
  openUnlessTornDown,
} from "../testing/interrupt-browser-runner-control.js"
import {
  checkBrowserTmpdir,
  RUNNER_TMP_PREFIX,
  scratchTemplate,
} from "../testing/browser-tmpdir.js"
import {
  ADMITTED_PROGRAM_PATH,
  ADMITTED_PROGRAM_TEXT,
  greetingWasm,
} from "./interrupt-admitted-fixture.js"

// Admitted interrupt bytes across reloads, tampering and a browser restart, per engine.
// INTERRUPT_CACHE_REPORT, when set, receives the full JSON report with stage timings.
const engines = { chromium, firefox, webkit }
type Engine = keyof typeof engines
const RUN_LIMIT_MS = 300_000
const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines)
for (const name of names) if (!Object.hasOwn(engines, name)) throw Error(`Unknown browser ${name}`)
const report = process.env.INTERRUPT_CACHE_REPORT
const program = greetingWasm(ADMITTED_PROGRAM_TEXT)
let scratch: string | undefined
let context: BrowserContext | undefined
let contextCreation: Promise<BrowserContext> | undefined
let server: ReturnType<typeof Bun.serve> | undefined
let cleaned: ReturnType<typeof cleanupInterruptResources> | undefined
const results: Record<string, unknown> = { sourceBytes: program.byteLength }
const previousTmp = process.env.TMPDIR

function cleanup() {
  return (cleaned ??= cleanupInterruptResources([
    {
      name: "workerRescue",
      timeoutMs: 1500,
      run: async () => {
        await context?.pages()[0]?.evaluate(async () => {
          const { admittedHarness }: typeof import("./interrupt-admitted-browser.js") =
            await import(location.origin + "/main.js")
          await admittedHarness.clean()
        })
      },
    },
    {
      name: "browserClosed",
      timeoutMs: 20000,
      run: async () => {
        const owned = context ?? (await contextCreation?.catch(() => undefined))
        await owned?.close()
        context = undefined
        contextCreation = undefined
      },
    },
    {
      name: "listenerStopped",
      run: () => server?.stop(true),
    },
    {
      name: "scratchRemoved",
      run: async () => {
        if (!scratch) return
        if (context) throw new Error("browser context still open; scratch kept")
        await rm(scratch, { recursive: true, force: true })
        if (existsSync(scratch)) throw new Error(`${scratch} still exists`)
      },
    },
  ]))
}
async function finish() {
  const cleanupResults = await cleanup()
  results.cleanup = cleanupResults
  if (cleanupResults.some((result) => !result.ok)) {
    process.exitCode = 1
    results.ok = false
    results.cleanupFailed = true
  }
  if (previousTmp === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = previousTmp
  if (report) await Bun.write(report, JSON.stringify(results, null, 2))
}
const abort = () => {
  void finish().finally(() => process.exit(1))
}
process.once("SIGINT", abort)
process.once("SIGTERM", abort)
const deadline = setTimeout(abort, RUN_LIMIT_MS)

type StreamObservation = { url: string; contentType: string | null }

async function launch(name: Engine, observedStreams: StreamObservation[]): Promise<Page> {
  if (!scratch) throw new Error("scratch missing")
  const profile = join(scratch, `profile-${name}`)
  contextCreation = openUnlessTornDown(
    () => cleaned !== undefined,
    () => engines[name].launchPersistentContext(profile, { headless: true, timeout: 10000 }),
  )
  context = await contextCreation
  const page = context.pages()[0] ?? (await context.newPage())
  page.setDefaultTimeout(15000)
  page.on("console", (message) => {
    if (message.type() === "error") console.error(message.text())
  })
  await page.exposeFunction("observeStream", (value: StreamObservation) =>
    observedStreams.push(value),
  )
  await page.addInitScript(() => {
    const original = WebAssembly.compileStreaming
    WebAssembly.compileStreaming = (...args: Parameters<typeof original>) => {
      const source = args[0]
      if (source instanceof Response)
        void Reflect.get(
          globalThis,
          "observeStream",
        )({
          url: source.url,
          contentType: source.headers.get("content-type"),
        })
      return original(...args)
    }
  })
  return page
}

async function closeContext() {
  await context!.close()
  context = undefined
  contextCreation = undefined
}

function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label)
}

type Stage = { name: string; detail: { result?: string } | null }
const admits = (stages: readonly Stage[]) =>
  stages.filter((stage) => stage.name.endsWith(":admit")).length
const storeResults = (stages: readonly Stage[], result: string) =>
  stages.filter((stage) => stage.name.endsWith(":store-verify") && stage.detail?.result === result)
    .length

/** V8's Wasm tracing categories record code-cache events; only Chromium exposes them. */
async function startTracing(page: Page, traces: Record<string, number>) {
  const cdp = await context!.newCDPSession(page)
  cdp.on("Tracing.dataCollected", ({ value }) => {
    for (const event of value) {
      const name = String(event.name)
      traces[name] = (traces[name] ?? 0) + 1
    }
  })
  await cdp.send("Tracing.start", {
    categories: "v8.wasm,disabled-by-default-v8.wasm.detailed",
    transferMode: "ReportEvents",
  })
  return cdp
}

async function stopTracing(cdp: CDPSession | undefined) {
  if (!cdp) return
  const tracingComplete = new Promise<void>((resolve) =>
    cdp.once("Tracing.tracingComplete", () => resolve()),
  )
  await cdp.send("Tracing.end")
  await tracingComplete
}

type AdmittedHarness = (typeof import("./interrupt-admitted-browser.js"))["admittedHarness"]

/** Calls one `admittedHarness` method in the page's current document. */
async function harness<T>(page: Page, call: keyof AdmittedHarness, argument?: unknown): Promise<T> {
  return page.evaluate(
    async ([call, argument]) => {
      const { admittedHarness }: typeof import("./interrupt-admitted-browser.js") = await import(
        location.origin + "/main.js"
      )
      const method = admittedHarness[call] as (value: unknown) => Promise<unknown>
      return method(argument)
    },
    [call, argument] as const,
  ) as Promise<T>
}

const toolPath = "/" + WAFFLIFY_ASSETS.module

async function compareReloads(
  page: Page,
  observedStreams: StreamObservation[],
  method: "compareBackends" | "compareLaunchers",
) {
  let requests = 0
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === toolPath) requests++
  })
  const orders = []
  type Comparison = Awaited<ReturnType<AdmittedHarness[typeof method]>>
  for (const rustFirst of [false, true]) {
    await harness(page, "clearProfiles")
    await page.reload()
    const before = requests
    const cold = await harness<Comparison>(page, method, { rustFirst, prime: true })
    check(requests === before + 1, "cold comparison must fetch one tool")
    const streams = observedStreams.length
    await page.reload()
    const warm = await harness<Comparison>(page, method, { rustFirst, prime: false })
    check(requests === before + 1, "reload fetched the Wasm driver")
    const streamed = observedStreams.length - streams
    check(streamed === 6, "expected three streaming hits per backend")
    for (const [index, arm] of warm.results.entries()) {
      const previous = cold.results[index]!
      if ("nonce" in arm)
        check("nonce" in previous && arm.nonce !== previous.nonce, "stored a diagnostic nonce")
    }
    orders.push({ rustFirst, cold, warm, streamed, requests: requests - before })
  }
  return orders
}

async function runEngine(name: Engine, url: string) {
  const observedStreams: StreamObservation[] = []
  const traces: Record<string, number> = {}
  let page = await launch(name, observedStreams)
  const browser = context!.browser()?.version() ?? name
  const cdp = name === "chromium" ? await startTracing(page, traces) : undefined
  async function navigate() {
    await navigateTestPage(page, "about:blank")
    await navigateTestPage(page, url)
  }
  const run = (cancel = false) => harness<{ stages: Stage[] }>(page, "load", cancel)
  const cold = [],
    hits = []
  for (let i = 0; i < 5; i++) {
    await navigate()
    await harness(page, "clear")
    const miss = await run()
    check(admits(miss.stages) > 0, "cold load did not admit")
    cold.push(miss)
    await navigate()
    const hit = await run(true)
    check(admits(hit.stages) === 0, "cache hit repeated admission")
    check(storeResults(hit.stages, "hit") === 2, "both store hits not verified")
    hits.push(hit)
  }
  const tamper = []
  for (const kind of ["raw", "digest", "malformed"] as const) {
    await harness(page, "tamper", kind)
    await navigate()
    const result = await run(true)
    check(storeResults(result.stages, "rejected") > 0, `${kind} entry accepted`)
    check(admits(result.stages) > 0, `${kind} did not fall back`)
    tamper.push({ kind, result })
  }
  await harness(page, "clear")
  await navigate()
  const deleted = await run(true)
  check(admits(deleted.stages) === 2, "deleted cache did not admit both modules")
  const structuredCloneWrite = await harness(page, "persistModuleControl")
  await stopTracing(cdp)
  await closeContext()
  page = await launch(name, observedStreams)
  await navigate()
  const structuredCloneReadAfterBrowserRestart = await harness(page, "readModuleControl")
  const restarted = await run(true)
  check(admits(restarted.stages) === 0, "persistent bytes lost across browser restart")
  const reloads = await compareReloads(page, observedStreams, "compareBackends")
  const launcherReloads = await compareReloads(page, observedStreams, "compareLaunchers")
  const refusedToolBytes = await harness<number>(page, "coldControl")
  await closeContext()
  return {
    browser,
    cold,
    hits,
    tamper,
    deleted,
    structuredCloneWrite,
    structuredCloneReadAfterBrowserRestart,
    reloads,
    launcherReloads,
    refusedToolBytes,
    restarted,
    traces,
    observedStreams,
  }
}

try {
  // The scratch is the browser TMPDIR, made and checked like every runner's.
  scratch = await mkdtemp(scratchTemplate(RUNNER_TMP_PREFIX))
  await checkBrowserTmpdir(scratch, undefined, RUNNER_TMP_PREFIX)
  process.env.TMPDIR = scratch
  const build = await Bun.build({
    entrypoints: [
      resolve(import.meta.dir, "interrupt-admitted-browser.ts"),
      resolve(import.meta.dir, "fixtures/interrupt-browser-worker.ts"),
    ].concat(Object.values(runtimeHostSources)),
    outdir: scratch,
    target: "browser",
    naming: "[name].js",
  })
  check(build.success, build.logs.map((log) => log.message).join("\n"))
  const bundles: Record<string, string> = {
    "/main.js": "interrupt-admitted-browser.js",
    "/interrupt-browser-worker.js": "interrupt-browser-worker.js",
  }
  for (const path of Object.keys(runtimeHostSources)) bundles["/" + path] = path
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      const headers = {
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-embedder-policy": "require-corp",
        "cache-control": "public, max-age=3600",
      }
      if (path === toolPath)
        return new Response(
          Bun.file(resolve(import.meta.dir, "../interrupt", WAFFLIFY_ASSETS.module)),
          {
            headers: {
              ...headers,
              "content-type": "application/wasm",
              "cache-control": "no-store",
            },
          },
        )
      if (path === ADMITTED_PROGRAM_PATH)
        return new Response(program, {
          headers: { ...headers, "content-type": "application/wasm" },
        })
      const bundle = bundles[path]
      if (bundle)
        return new Response(Bun.file(join(scratch!, bundle)), {
          headers: { ...headers, "content-type": "text/javascript" },
        })
      return new Response("<!doctype html><title>Admitted cache control</title>", {
        headers: { ...headers, "content-type": "text/html" },
      })
    },
  })
  const url = `http://127.0.0.1:${server.port}/`
  results.scratch = scratch
  results.port = server.port
  const engineResults: Record<string, unknown> = {}
  results.engines = engineResults
  for (const name of names as Engine[]) {
    engineResults[name] = await runEngine(name, url)
    console.log(JSON.stringify({ engine: name, ok: true }))
  }
  results.ok = true
} catch (error) {
  results.error = String(error)
  process.exitCode = 1
} finally {
  clearTimeout(deadline)
  process.removeListener("SIGINT", abort)
  process.removeListener("SIGTERM", abort)
  await finish()
}
console.log(
  JSON.stringify({ ok: results.ok, error: results.error, report, cleanup: results.cleanup }),
)
