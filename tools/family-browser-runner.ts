import assert from "node:assert/strict"
import { realpath } from "node:fs/promises"
import { arch, cpus, platform, release } from "node:os"
import { resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import type { Browser, Page } from "playwright"
import playwright from "playwright/package.json" with { type: "json" }
import {
  BrowserRunnerLifecycle,
  engines,
} from "../packages/waffle/testing/browser-runner-lifecycle.ts"
import { navigateTestPage } from "../packages/waffle/testing/browser-navigation.ts"
import { bounded } from "../packages/waffle/testing/page-runner/driver.ts"
import { parseModuleMemory } from "../packages/waffle/memory/declarations.ts"
import { FamilyBrowserRoute } from "./family-browser-routes.ts"
import { programBytesIdentity } from "./program-derivation.ts"

export type FamilyBrowser = keyof typeof engines

const shell = `<!doctype html><body><script type="module" src="${FamilyBrowserRoute.APP}"></script>`
// Each of the workload's two rounds starts one filesystem and one process-owner Worker, and six
// program Workers.
const expectedWorkers = { created: 16, closed: 16, fs: 2, processOwner: 2, preview1: 12 }

interface BrowserOptions {
  readonly entry: string
  readonly assets: ReadonlyMap<string, URL>
  readonly fsWorker: string
  readonly processOwnerWorker: string
  readonly preview1Worker: string
  readonly engine: FamilyBrowser
  readonly workload?: boolean
}

async function focusControl(page: Page) {
  await page.waitForSelector('body[data-blocked="true"], body[data-done="true"]', {
    state: "attached",
    timeout: 60_000,
  })
  if (await page.locator("body").getAttribute("data-done")) return null
  const before = await page.evaluate(() => document.visibilityState)
  const peer = await page.context().newPage()
  try {
    await peer.bringToFront()
    const background = await page.evaluate(() => document.visibilityState)
    await page.bringToFront()
    const resumed = await page.evaluate(() => {
      document.body.dataset.resumed = "true"
      return document.visibilityState
    })
    return { before, background, resumed }
  } finally {
    await peer.close()
  }
}

async function settlePage(page: Page, origin: string, workload: boolean) {
  await navigateTestPage(page, origin, { timeout: 30_000 })
  const focus = workload ? await focusControl(page) : null
  await page.waitForSelector('body[data-done="true"]', { timeout: 90_000 })
  return focus
}

async function runPage(page: Page, origin: string, workload: boolean) {
  const errors: string[] = []
  const workers = { created: 0, closed: 0, fs: 0, processOwner: 0, preview1: 0 }
  const nativeWorkersClosed = Promise.withResolvers<void>()
  page.on("worker", (worker) => {
    workers.created++
    if (worker.url().endsWith(FamilyBrowserRoute.FS_WORKER)) workers.fs++
    if (worker.url().endsWith(FamilyBrowserRoute.PROCESS_OWNER_WORKER)) workers.processOwner++
    if (worker.url().endsWith(FamilyBrowserRoute.PREVIEW1_WORKER)) workers.preview1++
    worker.once("close", () => {
      workers.closed++
      if (workers.closed === expectedWorkers.closed) nativeWorkersClosed.resolve()
    })
  })
  page.on("pageerror", (error) => errors.push(String(error)))
  // A Worker script the server does not have fails without a message, so name the missing URL.
  page.on("response", (response) => {
    if (!response.ok()) errors.push(`${response.status()} ${response.url()}`)
  })
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text())
  })
  const cdp =
    workload && page.context().browser()?.browserType().name() === "chromium"
      ? await page.context().newCDPSession(page)
      : undefined
  const heapBefore = cdp && (await cdp.send("Runtime.getHeapUsage"))
  // A page that never finishes still reports what it collected: a missing Worker script can leave
  // the runtime waiting rather than faulting.
  const focus = await settlePage(page, origin, workload).catch((error: unknown) => {
    const pageErrors = JSON.stringify(errors, null, 2)
    throw new Error(`The page did not finish (${String(error)}); page errors: ${pageErrors}`, {
      cause: error,
    })
  })
  const result: unknown = JSON.parse(await page.locator("body").innerText())
  assert.ok(
    result && typeof result === "object" && "ok" in result && result.ok === true,
    // The page's own errors (a Worker fault, a missing script) come with the result, so a failure
    // names its first cause rather than only the cases it broke later.
    JSON.stringify({ result, pageErrors: errors }, null, 2),
  )
  const disposed = await page.locator("body").getAttribute("data-disposed")
  assert.equal(disposed, "true")
  if (workload) {
    await bounded(nativeWorkersClosed.promise, 30_000, "packed workload Worker teardown")
  }
  assert.deepEqual(errors, [])
  if (!workload) return { result, disposed, errors }
  const heapAfter = cdp && (await cdp.send("Runtime.getHeapUsage"))
  await cdp?.detach()
  assert.deepEqual(workers, expectedWorkers)
  return { result, disposed, workers, focus, heapBefore, heapAfter }
}

async function runWorkloadSamples(browser: Browser, origin: string) {
  const samples = []
  for (let index = 0; index < 3; index++) {
    const context = await browser.newContext()
    try {
      samples.push(await runPage(await context.newPage(), origin, true))
    } finally {
      await context.close()
    }
  }
  return samples
}

async function bundleEntry(output: string, entry: string) {
  const bundle = await Bun.build({ entrypoints: [entry], target: "browser", outdir: output })
  assert.ok(bundle.success, String(bundle.logs))
  const js = bundle.outputs.find((artifact) => artifact.kind === "entry-point")
  assert.ok(js, "No bundled entry for " + entry)
  return js
}

export async function runFamilyBrowser(options: BrowserOptions) {
  const lifecycle = new BrowserRunnerLifecycle()
  try {
    await lifecycle.init()
    const output = await lifecycle.directory(lifecycle.scratch, "bundle-")
    // Every Worker the page starts is bundled and served here: a bundled runtime's default
    // `new URL("../<worker>.ts", import.meta.url)` names a source file this server does not have.
    const entries: [string, string][] = [
      [FamilyBrowserRoute.APP, options.entry],
      [FamilyBrowserRoute.FS_WORKER, options.fsWorker],
      [FamilyBrowserRoute.PROCESS_OWNER_WORKER, options.processOwnerWorker],
      [FamilyBrowserRoute.PREVIEW1_WORKER, options.preview1Worker],
    ]
    const bundled = await Promise.all(
      entries.map(async ([route, entry]) => [route, await bundleEntry(output, entry)] as const),
    )
    const routes: Record<string, Blob | string> = Object.fromEntries(bundled)
    routes["/"] = shell
    for (const [name, path] of options.assets)
      routes["/dist/" + name] = Bun.file(path, { type: "application/wasm" })

    const origin = lifecycle.serve(routes)
    const browser = await lifecycle.launch(options.engine)
    if (!options.workload) {
      return { engine: "Chromium", ...(await runPage(await browser.newPage(), origin, false)) }
    }
    const browserBuild = engines[options.engine]
      .executablePath()
      .split(sep)
      .find((part) => part.startsWith(options.engine + "-"))
    const info = {
      engine: options.engine,
      version: browser.version(),
      headless: true,
      platform: platform(),
      release: release(),
      arch: arch(),
      cpu: cpus()[0]?.model,
      playwright: playwright.version,
      browserBuild: browserBuild?.replace(/^chromium-/, "chromium_headless_shell-"),
      bun: Bun.version,
      headers: { coop: "same-origin", coep: "require-corp", cacheControl: "no-store" },
    }
    return { ...info, samples: await runWorkloadSamples(browser, origin) }
  } finally {
    await lifecycle.close()
  }
}

export async function runPackedWorkload(consumer: string, entry: string, engine: FamilyBrowser) {
  const installed = (await realpath(resolve(consumer, "node_modules"))) + sep
  async function installedPath(specifier: string) {
    const path = await realpath(Bun.resolveSync(specifier, consumer))
    assert.ok(path.startsWith(installed), "Consumer escaped its tarballs: " + specifier)
    return path
  }
  const paths = await Promise.all([
    installedPath("@waffle-os/runtime/workers/fs"),
    installedPath("@waffle-os/runtime/workers/process-owner"),
    installedPath("@waffle-os/runtime/workers/preview1"),
    installedPath("@waffle-os/coreutils"),
  ])
  const [fsWorker, processOwnerWorker, preview1Worker, coreutils] = paths
  assert.ok(fsWorker && processOwnerWorker && preview1Worker && coreutils)
  const assets = new Map<string, URL>()
  const guests = []
  for (const name of ["cat", "sha256sum"]) {
    const wasm = await realpath(resolve(coreutils, "../../dist", name + ".wasm"))
    assert.ok(wasm.startsWith(installed), "Guest escaped its tarball: " + name)
    const bytes = new Uint8Array(await Bun.file(wasm).arrayBuffer())
    const module = await WebAssembly.compile(bytes)
    const derivation: unknown = await Bun.file(resolve(wasm, "../" + name + "-program.json")).json()
    const identity = programBytesIdentity(bytes)
    assert.ok(derivation && typeof derivation === "object" && "output" in derivation)
    assert.deepEqual(derivation.output, identity)
    guests.push({
      name,
      ...identity,
      imports: WebAssembly.Module.imports(module),
      memory: parseModuleMemory(bytes),
      derivation,
    })
    assets.set(name + ".wasm", pathToFileURL(wasm))
  }
  const result = await runFamilyBrowser({
    entry,
    assets,
    fsWorker,
    processOwnerWorker,
    preview1Worker,
    engine,
    workload: true,
  })
  return { guests, ...result }
}

export function familyBrowser(name: string): FamilyBrowser {
  assert.ok(
    name === "chromium" || name === "firefox" || name === "webkit",
    "Unknown browser " + name,
  )
  return name
}
