import assert from "node:assert/strict"
import { basename, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { gzipSync } from "node:zlib"
import wabt from "wabt"
import type { Browser, BrowserContext, Page } from "playwright"
import { OperationPageLog, runOperation } from "./operation-page-log.js"
import { navigateTestPage } from "../testing/browser-navigation.js"
import { BrowserRunnerLifecycle } from "../testing/browser-runner-lifecycle.js"

/** Generous cap for the Workers `runtime.dispose()` retired to report their native close. */
const retireCapMs = 15_000

const {
  positionals: [engine],
  values,
} = parseArgs({
  allowPositionals: true,
  options: {
    // One timed sample per side; pass a larger count to measure.
    samples: { type: "string", default: "1" },
    controls: { type: "boolean", default: true, allowNegative: true },
    audit: { type: "boolean", default: true, allowNegative: true },
  },
})
if (engine !== "chromium" && engine !== "firefox" && engine !== "webkit")
  throw new Error("Expected chromium, firefox, or webkit")
// Copies stdin to stdout, parking in runtime_proc.poll before each read: the wait the
// pipe observer records. Default dispositions end it on SIGINT and SIGKILL.
const pipeReaderWat = `(module
  (import "runtime_proc" "poll" (func $poll (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  ;; 0: FD_READ subscription on fd 0. 16: event. 64: read iovec. 80: write iovec.
  (data (i32.const 64) "\\00\\01\\00\\00\\00\\10\\00\\00")
  (func (export "_start")
    (local $left i32)
    (loop $copy
      (if (i32.ne (call $poll (i32.const 0) (i32.const 1) (i32.const -1) (i32.const 16)) (i32.const 1))
        (then (call $exit (i32.const 1))))
      (if (call $read (i32.const 0) (i32.const 64) (i32.const 1) (i32.const 72))
        (then (call $exit (i32.const 1))))
      (local.set $left (i32.load (i32.const 72)))
      (if (i32.eqz (local.get $left)) (then (call $exit (i32.const 0))))
      (i32.store (i32.const 80) (i32.const 256))
      (loop $drain
        (i32.store (i32.const 84) (local.get $left))
        (if (call $write (i32.const 1) (i32.const 80) (i32.const 1) (i32.const 88))
          (then (call $exit (i32.const 1))))
        (local.set $left (i32.sub (local.get $left) (i32.load (i32.const 88))))
        (i32.store (i32.const 80) (i32.add (i32.load (i32.const 80)) (i32.load (i32.const 88))))
        (br_if $drain (local.get $left)))
      (br $copy))))`
async function compile(wat: string) {
  const module = (await wabt()).parseWat("pipe-reader.wat", wat)
  try {
    return new Uint8Array(module.toBinary({}).buffer)
  } finally {
    module.destroy()
  }
}
const pipeReader = await compile(pipeReaderWat)
const samples = Number(values.samples)
assert.ok(Number.isSafeInteger(samples) && samples >= 0, "Expected a nonnegative --samples count")
const source = resolve(import.meta.dir, "..")
const headers = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store",
}

async function bundle(root: string, audit = false) {
  const result = await Bun.build({
    entrypoints: [
      join(root, "tests/fixtures/operation-page.ts"),
      join(root, "browser/fs-worker.ts"),
      join(root, "browser/preview1-worker.ts"),
      join(root, "browser/process-owner-worker.ts"),
      join(root, "browser/notification-worker.ts"),
    ].concat(audit ? [join(root, "tests/fixtures/operation-observer-worker.ts")] : []),
    format: "esm",
    target: "browser",
    splitting: true,
    naming: { entry: "[name].js", chunk: "[name]-[hash].js" },
  })
  assert.equal(result.success, true, result.logs.map((log) => log.message).join("\n"))
  return new Map(result.outputs.map((output) => [basename(output.path), output]))
}

async function inventory(outputs: Awaited<ReturnType<typeof bundle>>) {
  const assets = await Promise.all(
    Array.from(outputs, async ([name, output]) => {
      const text = await output.text()
      return {
        name,
        raw: output.size,
        gzip: gzipSync(text, { level: 9 }).length,
        diagnostic:
          /Operation capture was retired|class OperationOwner|function observePipePoll/.test(text),
      }
    }),
  )
  return assets
}

async function trackWorkers(page: Page, counts: OperationPageLog["workers"]) {
  const closes: Promise<void>[] = []
  const preview1Closed: Promise<void>[] = []
  page.on("worker", (worker) => {
    counts.created++
    const ended = Promise.withResolvers<void>()
    closes.push(ended.promise)
    if (worker.url().includes("preview1-worker")) preview1Closed.push(ended.promise)
    worker.on("close", () => {
      counts.closed++
      ended.resolve()
    })
  })
  await page.exposeFunction("waitForOperationWorkerClose", (number: number) => {
    const ended = preview1Closed[number - 1]
    assert.ok(ended, "preview1 Worker close observer must be armed")
    return ended
  })
  return closes
}

/** Waits for every Worker the page created to report its native close. */
async function workersRetired(closes: readonly Promise<void>[]): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const cap = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Workers outlived runtime.dispose()")), retireCapMs)
  })
  try {
    await Promise.race([Promise.all(closes), cap])
  } finally {
    clearTimeout(timer)
  }
}

async function run(
  browser: Browser,
  outputs: Awaited<ReturnType<typeof bundle>>,
  mode: "on" | "off",
  controls = false,
  audit = false,
) {
  const requested = new Set<string>()
  const preview1Asset = audit ? "operation-observer-worker.js" : "preview1-worker.js"
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      if (path === "/")
        return new Response(
          '<!doctype html><body><script type="module" src="/operation-page.js"></script>',
          {
            headers: { ...headers, "Content-Type": "text/html" },
          },
        )
      if (path === "/pipe-reader.wasm")
        return new Response(pipeReader, {
          headers: { ...headers, "Content-Type": "application/wasm" },
        })
      // The page uses the runtime's default Preview 1 entry (browser/worker/source.ts), whose
      // `new URL("../preview1-worker.ts", import.meta.url)` the split bundle leaves as written.
      const name = path === "/preview1-worker.ts" ? preview1Asset : basename(path)
      const output = outputs.get(name)
      if (!output) return new Response("missing", { status: 404, headers })
      requested.add(name)
      return new Response(output, { headers: { ...headers, "Content-Type": "text/javascript" } })
    },
  })
  const log = new OperationPageLog({ mode, controls, audit })
  const { errors, workers } = log
  let context: BrowserContext | undefined
  let page: Page | undefined
  async function runPage() {
    context = await browser.newContext()
    page = await context.newPage()
    page.on("console", (message) => log.observe(message))
    page.on("pageerror", (error) => errors.push(String(error)))
    page.on("requestfailed", (request) => {
      log.requestFailure = `${request.failure()?.errorText} ${request.url()}`
    })
    page.once("crash", () => {
      log.crashed = true
    })
    const closes = await trackWorkers(page, workers)
    const url = new URL(server.url.href)
    url.searchParams.set("mode", mode)
    url.searchParams.set("samples", String(samples))
    if (controls) url.searchParams.set("controls", "")
    if (audit) url.searchParams.set("audit", "")
    await navigateTestPage(page, url.href, { timeout: 30_000 })
    await page.waitForSelector('body[data-done="true"]', { timeout: 90_000 })
    const result = JSON.parse(await page.locator("body").innerText())
    assert.equal(result.ok, true, JSON.stringify({ result, errors }))
    assert.equal(await page.locator("body").getAttribute("data-disposed"), "true")
    assert.deepEqual(errors, [])
    await workersRetired(closes)
    assert.equal(workers.closed, workers.created, "native Worker close events")
    await page.close()
    return { result, ...workers, requested: Array.from(requested).toSorted() }
  }
  return runOperation(runPage, [() => context?.close(), () => server.stop(true)], () =>
    log.report(page),
  )
}

const outputs = await bundle(source)
const candidate = await inventory(outputs)
const lifecycle = new BrowserRunnerLifecycle()
const runSuite = async () => {
  const browser = await lifecycle.launch(engine)
  const on = await run(browser, outputs, "on", values.controls)
  const off = await run(browser, outputs, "off")
  const diagnostics = candidate.filter((asset) => asset.diagnostic).map(({ name }) => name)
  assert.ok(diagnostics.length >= 2, "expected independently loaded diagnostic code")
  assert.ok(diagnostics.every((name) => on.requested.includes(name)))
  assert.ok(diagnostics.every((name) => !off.requested.includes(name)))
  const auditOutputs = values.audit ? await bundle(source, true) : undefined
  const audit = auditOutputs ? await run(browser, auditOutputs, "on", true, true) : undefined
  console.log(
    JSON.stringify({
      engine,
      version: browser.version(),
      on,
      off,
      candidate,
      audit,
    }),
  )
}
await runOperation(runSuite, [() => lifecycle.close()])
