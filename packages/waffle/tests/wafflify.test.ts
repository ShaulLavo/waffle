import { expect, setDefaultTimeout, test } from "bun:test"
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { InterruptModuleCache, admittedModuleDiagnostics } from "../interrupt/loader-internal.js"
import { rewriteInterrupts } from "../interrupt/rewriter.js"
import { loadWafflify } from "../interrupt/wafflify.js"
import { WAFFLIFY_MAXIMUM_PAGES } from "../memory/wafflify-limits.js"
import { parseModuleMemory } from "../memory/declarations.js"
import { defaultSharedMemoryPlatform, pages } from "../memory/platform.js"
import { SharedMemoryLedger } from "../memory/reservations.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { buildWafflify } from "../scripts/build-wafflify.js"
import { prepareWafflify, WAFFLIFY_ASSETS } from "../tooling/program-tools-package.js"
import { interruptWorkloadFixture } from "./fixtures/interrupt-browser-workload.js"
import { MemoryAdmittedStore, tickWasm } from "./interrupt-admitted-fixture.js"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS, testCap } from "./subprocess-caps.js"

setDefaultTimeout(SUBPROCESS_TEST_MS)
const root = resolve(import.meta.dir, "..")
const asset = join(root, "interrupt", WAFFLIFY_ASSETS.module)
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
    for (const file of [WAFFLIFY_ASSETS.module, WAFFLIFY_ASSETS.checksum])
      copyFileSync(join(root, "interrupt", file), join(scratch, "interrupt", file))
    prepareWafflify(scratch)
    writeFileSync(join(scratch, "interrupt", WAFFLIFY_ASSETS.module), "corrupt")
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

const artifactScript = "packages/waffle/scripts/build-wafflify.ts"
const pageSource = "packages/waffle/memory/wasm-pages.ts"
const producerInputs = [
  "rust-toolchain.toml",
  "crates/Cargo.toml",
  "crates/Cargo.lock",
  artifactScript,
  "packages/waffle/tooling/program-tools-package.ts",
  pageSource,
  "packages/waffle/memory/wafflify-limits.ts",
].concat(
  ["wafflify", "wafflify-cli", "wafflify-wasm"].flatMap((member) => [
    `crates/${member}/Cargo.toml`,
    `crates/${member}/src`,
  ]),
)

function runProducer(checkout: string, args: string[], prebuilt = false) {
  const node = Bun.which("node")
  if (!node) throw new Error("The CI bootstrap requires Node")
  return Bun.spawnSync([node, artifactScript].concat(args), {
    cwd: checkout,
    env: { PATH: checkout, WAFFLE_WAFFLIFY_PREBUILT: prebuilt ? "1" : "0" },
    timeout: CHILD_LIMIT_MS,
    stdout: "pipe",
    stderr: "pipe",
  })
}

function expectRefusal(checkout: string, reason: RegExp) {
  const refusal = runProducer(checkout, [], true)
  expect(refusal.exitCode).not.toBe(0)
  expect(refusal.stderr.toString()).toMatch(reason)
  expect(refusal.stderr.toString()).not.toContain("Wafflify build failed")
}

function expectChangedInput(checkout: string, path: string, key: string) {
  const file = join(checkout, path)
  const original = readFileSync(file, "utf8")
  writeFileSync(file, original + "\n// changed producer input\n")
  const changed = runProducer(checkout, ["--cache-key"])
  expect(changed.exitCode, path).toBe(0)
  expect(changed.stdout.toString(), path).not.toBe(key)
  expectRefusal(checkout, /input hash/)
  expect(runProducer(checkout, ["--verify"]).exitCode, path).not.toBe(0)
  writeFileSync(file, original)
  expect(runProducer(checkout, ["--verify"]).exitCode, path).toBe(0)
}

test(
  "CI reuses the exact staged artifact without Cargo and refuses incomplete or changed inputs",
  () => {
    const checkout = mkdtempSync(join(tmpdir(), "wafflify-ci-"))
    try {
      const repository = resolve(root, "../..")
      const destination = join(checkout, "packages/waffle/interrupt")
      for (const input of producerInputs)
        cpSync(join(repository, input), join(checkout, input), { recursive: true })
      mkdirSync(destination, { recursive: true })
      for (const file of Object.values(WAFFLIFY_ASSETS))
        copyFileSync(join(root, "interrupt", file), join(destination, file))
      const stamp = readFileSync(join(destination, WAFFLIFY_ASSETS.inputHash), "utf8")
      const key = runProducer(checkout, ["--cache-key"])
      expect(key.exitCode).toBe(0)
      expect(key.stdout.toString().trim()).toBe(`key=wafflify-wasm-v1-${stamp}`)
      writeFileSync(join(checkout, "README.md"), "Unrelated source change")
      expect(runProducer(checkout, ["--verify"]).exitCode).toBe(0)
      expect(runProducer(checkout, []).exitCode).toBe(0)
      for (const file of Object.values(WAFFLIFY_ASSETS)) {
        rmSync(join(destination, file))
        expectRefusal(checkout, /ENOENT/)
        copyFileSync(join(root, "interrupt", file), join(destination, file))
      }
      writeFileSync(join(destination, WAFFLIFY_ASSETS.module), "wrong module")
      expectRefusal(checkout, /checksum/)
      copyFileSync(asset, join(destination, WAFFLIFY_ASSETS.module))
      expectChangedInput(checkout, pageSource, key.stdout.toString())
      expectChangedInput(checkout, "crates/wafflify-wasm/src/lib.rs", key.stdout.toString())
    } finally {
      rmSync(checkout, { recursive: true, force: true })
    }
  },
  testCap(15),
)
