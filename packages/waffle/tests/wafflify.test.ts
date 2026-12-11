import { expect, setDefaultTimeout, test } from "bun:test"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { InterruptModuleCache, admittedModuleDiagnostics } from "../interrupt/loader-internal.js"
import { rewriteInterrupts } from "../interrupt/rewriter.js"
import { loadWafflify } from "../interrupt/wafflify.js"
import { WAFFLIFY_MAXIMUM_PAGES } from "../memory/wafflify.js"
import { parseModuleMemory } from "../memory/declarations.js"
import { defaultSharedMemoryPlatform, pages } from "../memory/platform.js"
import { PAGE_BYTES, SharedMemoryLedger } from "../memory/reservations.js"
import { buildWafflify } from "../scripts/build-wafflify.js"
import { prepareWafflify } from "../tooling/program-tools-package.js"
import { interruptWorkloadFixture } from "./fixtures/interrupt-browser-workload.js"
import { MemoryAdmittedStore, tickWasm } from "./interrupt-admitted-fixture.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"

setDefaultTimeout(SUBPROCESS_TEST_MS)
const root = resolve(import.meta.dir, "..")
const asset = join(root, "interrupt/wafflify.wasm")
const ordinary = InterruptProfile.Ordinary

test("the staged driver has one private bounded memory and no host imports", async () => {
  buildWafflify(root, true)
  const bytes = await Bun.file(asset).bytes()
  expect(WebAssembly.Module.imports(await WebAssembly.compile(bytes))).toEqual([])
  expect(parseModuleMemory(bytes)).toEqual([
    { kind: "private", origin: "defined", maximumPages: pages(WAFFLIFY_MAXIMUM_PAGES) },
  ])
})

test("a standalone package verifies its asset without a Rust workspace", () => {
  const scratch = mkdtempSync(join(tmpdir(), "wafflify-prebuilt-"))
  try {
    mkdirSync(join(scratch, "interrupt"))
    for (const file of ["interrupt/wafflify.wasm", "interrupt/wafflify.sha256"])
      copyFileSync(join(root, file), join(scratch, file))
    prepareWafflify(scratch)
    writeFileSync(join(scratch, "interrupt/wafflify.wasm"), "corrupt")
    expect(() => prepareWafflify(scratch)).toThrow(/checksum/)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("only an unprepared miss fetches the driver, with retry and per-call reservation", async () => {
  const ledger = new SharedMemoryLedger(defaultSharedMemoryPlatform)
  const reservations = ledger.openRuntime(defaultSharedMemoryPlatform)
  const charges: number[] = []
  let requests = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      if (++requests === 1) return new Response(null, { status: 503 })
      return new Response(Bun.file(asset), { headers: { "Content-Type": "application/wasm" } })
    },
  })
  try {
    const store = new MemoryAdmittedStore()
    const cache = new InterruptModuleCache(
      4,
      store,
      {},
      {
        symbolDiagnostics: true,
        wafflify: {
          url: server.url,
          reservations: {
            admit(plan) {
              const ticket = reservations.admit(plan)
              charges.push(reservations.snapshot().reservedBytes)
              return ticket
            },
          },
        },
      },
    )
    const process = await loadWafflify()
    const input = tickWasm()
    const prepared = process(input, ordinary)
    await cache.compile(prepared.bytes, ordinary, { prepared: prepared.receipt })
    expect(requests).toBe(0)
    expect(charges).toEqual([])
    await expect(cache.compile(input)).rejects.toThrow()
    expect(requests).toBe(1)
    const work = interruptWorkloadFixture()
    const [first, second] = await Promise.all([cache.compile(work), cache.compile(input)])
    expect(await cache.compile(input)).toBe(second)
    expect(admittedModuleDiagnostics(second)?.functions).toEqual(prepared.receipt.functions)
    expect(requests).toBe(2)
    expect(store.opens + store.puts).toBe(0)
    const instance = new WebAssembly.Instance(first, { runtime_proc: { __waffle_fatal: () => 1 } })
    const tight = instance.exports.tight as (count: number) => number
    expect(() => tight(100_000)).toThrow(WebAssembly.RuntimeError)
    await expect(cache.compile(Uint8Array.of(0))).rejects.toThrow()
    expect(charges).toEqual(Array(3).fill(WAFFLIFY_MAXIMUM_PAGES * PAGE_BYTES))
    expect(reservations.snapshot().reservedBytes).toBe(0)
    expect(requests).toBe(2)
  } finally {
    await server.stop(true)
    reservations.dispose()
  }
})

test("processing owns the exact input view and never reuses a rejected instance", async () => {
  const process = await loadWafflify()
  const source = interruptWorkloadFixture()
  const padded = new Uint8Array(source.length + 2)
  padded.set(source, 1)
  const result = process(padded.subarray(1, -1), ordinary)
  expect(result.bytes).toEqual(rewriteInterrupts(source))
  expect(() => process(result.bytes, ordinary)).toThrow(/__waffle_fatal/)
  expect(process(source, ordinary)).toEqual(result)
})
