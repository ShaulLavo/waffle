import { InterruptProfile } from "../core/interrupt-profile.js"
import { realmAdmittedStore } from "../interrupt/loader-internal.js"
import { launchArm, refusedColdTool } from "./wafflify-launch-fixture.js"
import { runtimeHostEntries } from "./runtime-host-entries.js"
import { WafflifyCacheFixture } from "./wafflify-cache-fixture.js"
import {
  admittedModuleDiagnostics,
  InterruptModuleCache,
  compileInterruptible,
} from "../interrupt/loader.js"
import {
  ADMITTED_CACHE_PREFIX,
  ADMITTED_DIGEST_HEADER,
  RECEIPT_HEADER,
  admittedKey,
  interruptTransformId,
  programStage,
  sha256Hex,
} from "../interrupt/admitted-store.js"
import { interruptLoopFixture } from "./fixtures/interrupt-browser-loops.js"
import { cancellation } from "./interrupt-browser.js"
import { cleanInterruptWorkers, runWasiWorker, until } from "./interrupt-browser-control.js"
import { SharedFilesystem } from "../browser/shared-fs.js"
import {
  ADMITTED_PROGRAM_PATH,
  ADMITTED_PROGRAM_TEXT,
  ordinarySource,
} from "./interrupt-admitted-fixture.js"

const PROGRAM_TIMEOUT_MS = 30_000

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function source(): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(ADMITTED_PROGRAM_PATH)
  check(response.ok, `program fixture HTTP ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

/** The harness serves the kernel Worker bundle at /fs-worker.js. */
async function runProgram(module: WebAssembly.Module) {
  const filesystem = new SharedFilesystem({
    storage: "memory",
    worker: new URL("/fs-worker.js", location.href),
  })
  try {
    const { code, stdout, stderr } = await runWasiWorker(
      filesystem,
      { module, args: ["greeting"], env: {} },
      PROGRAM_TIMEOUT_MS,
    )
    check(code === 0 && stdout === ADMITTED_PROGRAM_TEXT, `program failed ${code}: ${stderr}`)
    return { code, stdout, stderr }
  } finally {
    await filesystem.dispose()
  }
}

async function load(cancel: boolean) {
  performance.clearMeasures()
  const start = performance.now()
  const bytes = await source()
  const end = performance.now()
  programStage("source", start, { bytes: bytes.length }, end)
  const module = await compileInterruptible(bytes)
  const output = await runProgram(module)
  const outputMs = performance.now() - start
  const loop = await compileInterruptible(interruptLoopFixture())
  const interrupted = cancel ? await cancellation(loop, "tight-backedge", 2, 0) : null
  const admissions = performance.getEntriesByName("waffle:program:admit").length
  if (admissions)
    await until(
      () => performance.getEntriesByName("waffle:program:store-put").length === admissions,
      "admitted puts",
    )
  return {
    ...output,
    outputMs,
    interrupted,
    stages: performance
      .getEntriesByType("measure")
      .filter((entry) => entry.name.startsWith("waffle:program:"))
      .map((entry) => ({
        name: entry.name,
        duration: entry.duration,
        detail: entry instanceof PerformanceMeasure ? entry.detail : null,
      })),
    fetches: performance
      .getEntriesByType("resource")
      .filter((entry) => entry.name.endsWith(ADMITTED_PROGRAM_PATH))
      .map((entry) => ({
        name: entry.name,
        transferSize: entry instanceof PerformanceResourceTiming ? entry.transferSize : null,
      })),
    cacheNames: await caches.keys(),
  }
}

async function clear() {
  await caches.delete(ADMITTED_CACHE_PREFIX + interruptTransformId())
}

async function tamper(kind: "raw" | "digest" | "malformed") {
  const bytes = await source()
  const key = admittedKey(location.origin, ordinarySource(await sha256Hex(bytes)))
  const cache = await caches.open(ADMITTED_CACHE_PREFIX + interruptTransformId())
  const body = kind === "malformed" ? new Uint8Array([0, 1]) : bytes
  const digest = kind === "digest" ? "0".repeat(64) : await sha256Hex(body)
  await cache.put(
    key,
    new Response(body, {
      headers: {
        "content-type": "application/wasm",
        "content-length": String(body.length),
        [ADMITTED_DIGEST_HEADER]: digest,
      },
    }),
  )
}

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("waffle-trim5-module-clone", 1)
    request.onupgradeneeded = () => request.result.createObjectStore("modules")
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function persistModuleControl() {
  const db = await database()
  try {
    const module = await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction("modules", "readwrite")
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.objectStore("modules").put(module, "empty")
    })
    return { stored: true }
  } catch (error) {
    return { stored: false, error: String(error) }
  } finally {
    db.close()
  }
}

async function readModuleControl() {
  const db = await database()
  try {
    const value: unknown = await new Promise((resolve, reject) => {
      const request = db.transaction("modules").objectStore("modules").get("empty")
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    return {
      module: value instanceof WebAssembly.Module,
      imports: value instanceof WebAssembly.Module ? WebAssembly.Module.imports(value) : null,
    }
  } finally {
    db.close()
  }
}

async function storedReceiptSizes() {
  const receiptBytes = []
  for (const profile of [InterruptProfile.Ordinary, InterruptProfile.Supervised]) {
    const bucket = await caches.open(
      ADMITTED_CACHE_PREFIX + interruptTransformId(undefined, profile),
    )
    for (const key of await bucket.keys()) {
      const header = (await bucket.match(key))?.headers.get(RECEIPT_HEADER)
      if (header) receiptBytes.push(header.length)
    }
  }
  return receiptBytes
}

const stages = (name: string) => performance.getEntriesByName("waffle:program:" + name)

async function checkCompilation(prime: boolean) {
  if (prime) await until(() => stages("store-put").length === 3, "admitted writes")
  const admissions = stages("admit").length
  const hits = stages("store-verify").filter(
    (s) => s instanceof PerformanceMeasure && s.detail?.result === "hit",
  ).length
  check(admissions === (prime ? 3 : 0) && hits === (prime ? 0 : 3), "wrong backend cache path")
  return { admissions, hits }
}

const workers = {
  fs: "/" + runtimeHostEntries.fs,
  preview1: "/" + runtimeHostEntries.preview1,
  processOwner: "/" + runtimeHostEntries.processOwner,
  notification: "/" + runtimeHostEntries.notification,
}

async function compareLaunchers({ rustFirst, prime }: { rustFirst: boolean; prime: boolean }) {
  const results = []
  for (const rust of [rustFirst, !rustFirst]) {
    performance.clearMeasures()
    const launched = await launchArm(rust, prime, workers)
    const counts = await checkCompilation(prime)
    const toolAdmissions = stages("admit").filter(
      (entry) => entry instanceof PerformanceMeasure && entry.detail?.source === "wafflify",
    ).length
    check(toolAdmissions === (rust && prime ? 3 : 0), "unexpected launcher backend")
    results.push({ ...launched, ...counts, toolAdmissions })
  }
  return { results }
}

/** Both caches share the page's one store queue. Reload creates the whole pair afresh. */
async function compareBackends({ rustFirst, prime }: { rustFirst: boolean; prime: boolean }) {
  const greeting = await source()
  const store = realmAdmittedStore()
  check(store, "missing realm store")
  const probe = new WafflifyCacheFixture(store)
  const ts = new InterruptModuleCache(4, store)
  const rust = probe.cache()
  const loop = interruptLoopFixture()
  const results = []
  try {
    for (const cache of rustFirst ? [rust, ts] : [ts, rust]) {
      performance.clearMeasures()
      const first = await cache.compile(greeting)
      check((await cache.compile(greeting)) === first, "same-page reuse lost")
      const output = await runProgram(first)
      const cpu = await cache.compile(loop)
      const thread = await cache.compile(loop, InterruptProfile.Supervised)
      check(
        WebAssembly.Module.imports(thread).some((i) => i.name === "__waffle_wait32"),
        "wrong thread profile",
      )
      const { admissions, hits } = await checkCompilation(prime)
      const named = await cache.compile(greeting, InterruptProfile.Ordinary, {
        symbolDiagnostics: true,
      })
      const nonce = admittedModuleDiagnostics(named)?.nonce
      check(nonce && stages("admit").length === admissions, "diagnostic cache missed")
      const interrupted = await cancellation(cpu, "tight-backedge", 2, 0)
      results.push({
        rust: cache === rust,
        admissions,
        hits,
        nonce,
        output: output.stdout,
        status: interrupted.status,
      })
    }
    check(probe.calls === (prime ? 3 : 0), "unexpected Wafflify reservation")
    check(probe.reservations.snapshot().reservedBytes === 0, "Wafflify reservation survived")
    const receiptBytes = await storedReceiptSizes()
    check(receiptBytes.length === 3, "missing persisted receipts")
    return { results, receiptBytes, reservations: probe.calls }
  } finally {
    probe.reservations.dispose()
    await cleanInterruptWorkers()
  }
}

/** @browserEntry */
export const admittedHarness = {
  compareBackends,
  compareLaunchers,
  coldControl: () => refusedColdTool(workers),
  async clearProfiles() {
    await clear()
    await caches.delete(
      ADMITTED_CACHE_PREFIX + interruptTransformId(undefined, InterruptProfile.Supervised),
    )
  },
  load,
  clear,
  tamper,
  persistModuleControl,
  readModuleControl,
  clean: cleanInterruptWorkers,
}
