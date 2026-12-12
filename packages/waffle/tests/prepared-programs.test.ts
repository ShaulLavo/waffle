// Prepared programs: bytes the build already ran through `wafflify process`, with its receipt.
// For a module without the fork intrinsic the tool's output equals the TypeScript rewriter's byte
// for byte (crates/wafflify/tests/interrupt_differential.rs), so these fixtures prepare with the
// rewriter. The fork-profile receipt is tested against the tool itself, in the crate's job.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { defaultLauncherAbiSummary } from "../core/wasi/preview1-abi-summary.js"
import { InterruptProfile, type InterruptRewriteProfile } from "../core/interrupt-profile.js"
import { createRuntime, type Runtime } from "../index.js"
import { sha256Hex } from "../interrupt/admitted-store.js"
import type { FunctionRun } from "../interrupt/functions.js"
import {
  admittedModuleDiagnostics,
  compileInterruptibleOwned,
} from "../interrupt/loader-internal.js"
import { ContinuationAbi } from "../interrupt/continuation-abi.js"
import { WAFFLIFY_REVISION, type PreparedReceipt } from "../interrupt/prepared.js"
import { rewriteInterrupts } from "../interrupt/rewriter.js"
import { bindSymbolSidecar, type WasmSymbolSidecar } from "../interrupt/symbols.js"
import { inspectThreadSource, moduleMemoryDeclarations } from "../memory/declarations.js"
import { WasmImportKind, WasmSection } from "../memory/wasm-format.js"
import { ExecutableFormatError } from "../proc/start-failure.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { programLauncher } from "../programs/preview1.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { wasiCat } from "./fixtures/wasi-cat.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"
import { guestModule } from "./threads-guest-module.js"

// A runtime's first spawn starts a process Worker that loads Waffle's source, which can wait seconds
// for a core on a loaded runner; each test starts at most one such runtime at a time.
setDefaultTimeout(SUBPROCESS_TEST_MS)

const refused = { kind: "start-failed", code: 8, error: "ENOEXEC", status: null } as const
const ok = { kind: "exited", code: 0, status: 0 } as const
/** A threaded image whose main thread returns at once. */
const threaded = () =>
  guestModule({ imports: [{ module: "wasi", name: "thread-spawn", params: [0x7f] }] })

let runtime: Runtime | undefined
afterEach(async () => {
  await runtime?.dispose()
  runtime = undefined
})

async function identity(bytes: Uint8Array<ArrayBuffer>) {
  return { bytes: bytes.byteLength, sha256: await sha256Hex(bytes) }
}

/** The rewrite path's function map for `source`, read from its recorded diagnostics. */
async function rewrittenFunctions(
  source: Uint8Array<ArrayBuffer>,
  profile: InterruptRewriteProfile,
): Promise<readonly FunctionRun[]> {
  const module = await compileInterruptibleOwned(source, profile, { symbolDiagnostics: true })
  return admittedModuleDiagnostics(module)!.functions
}

async function prepare(
  source: Uint8Array<ArrayBuffer>,
  profile: InterruptRewriteProfile = InterruptProfile.Ordinary,
) {
  const bytes = rewriteInterrupts(source, { profile })
  const receipt: PreparedReceipt = {
    revision: WAFFLIFY_REVISION,
    source: await identity(source),
    output: await identity(bytes),
    profile,
    fork: null,
    functions: await rewrittenFunctions(source, profile),
  }
  return { bytes, receipt }
}

const resolveProfile = (snapshot: Uint8Array<ArrayBuffer>) =>
  inspectThreadSource(snapshot) ? InterruptProfile.Supervised : InterruptProfile.Ordinary

async function installCat(bytes: Uint8Array<ArrayBuffer>, prepared: unknown) {
  runtime = createRuntime()
  await runtime.filesystem.writeFile("/hello", "prepared")
  const program = { path: "/bin/cat", source: async () => bytes, prepared } as never
  await installPrograms(runtime, [defineProgramPackage({ name: "cat", programs: [program] })])
  return runtime
}

test("a prepared program runs without the interrupt rewrite", async () => {
  const { bytes, receipt } = await prepare(wasiCat())
  // The rewriter refuses bytes that are already instrumented, so only the prepared path runs them.
  expect(() => rewriteInterrupts(bytes)).toThrow(/unsupported runtime_proc import __waffle_fatal/)
  const started = await installCat(bytes, receipt)
  const result = await started.spawn("/bin/cat", ["/hello"]).result
  expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
  expect(new TextDecoder().decode(result.stdout.bytes)).toBe("prepared")
})

test("the prepared path records every loader fact the rewrite path records", async () => {
  const source = wasiCat()
  const { bytes, receipt } = await prepare(source)
  const rewritten = await compileInterruptibleOwned(source, InterruptProfile.Ordinary)
  const prepared = await compileInterruptibleOwned(bytes, resolveProfile, {
    prepared: receipt,
  })
  expect(prepared).not.toBe(rewritten)
  expect(defaultLauncherAbiSummary(prepared)).toEqual(defaultLauncherAbiSummary(rewritten)!)
  expect(moduleMemoryDeclarations(prepared)).toEqual(moduleMemoryDeclarations(rewritten)!)
  // The in-page cache holds the prepared module under its own key.
  const again = await compileInterruptibleOwned(bytes, resolveProfile, { prepared: receipt })
  expect(again).toBe(prepared)
})

test("a prepared threaded program keeps its thread declaration and runs", async () => {
  const source = threaded()
  const { bytes, receipt } = await prepare(source, InterruptProfile.Supervised)
  expect(receipt.functions.length).toBe(1)
  // Instrumentation imports leave the thread declaration as the source declared it.
  expect(inspectThreadSource(bytes)).toEqual(inspectThreadSource(source)!)
  runtime = createRuntime()
  const ledger = runtime.sharedMemory
  const earlier = new Set(ledger.snapshot().sharedGuests.map(({ id }) => id))
  const program = { path: "/bin/threaded", source: async () => bytes, prepared: receipt }
  await runtime.programs.onDemand(defineProgramPackage({ name: "threaded", programs: [program] }))
  await runtime.programs.preload("/bin/threaded")
  expect(runtime.programs.get("/bin/threaded")?.state.kind).toBe("loaded")
  // The default Preview 1 launcher runs it as it runs the unprepared image.
  expect((await runtime.spawn("/bin/threaded", []).result).exit).toEqual(ok)
  // The result can come before the backing's images fence finishes. Disposing the runtime then
  // leaves the backing in debt in the page's ledger, which later tests in this realm would see.
  const retired = () =>
    ledger
      .snapshot()
      .sharedGuests.filter(({ id }) => !earlier.has(id))
      .every((backing) => backing.phase === "awaiting-collection")
  await eventually(retired, true)
})

/** Receipts for prepared bytes `receipt` describes, each wrong in one way, by what is wrong. */
const mismatches: readonly (readonly [string, (receipt: PreparedReceipt) => unknown])[] = [
  [
    "a receipt with another output sha256",
    (r) => ({ ...r, output: { ...r.output, sha256: "0".repeat(64) } }),
  ],
  [
    "a receipt with another output size",
    (r) => ({ ...r, output: { ...r.output, bytes: r.output.bytes + 1 } }),
  ],
  ["a receipt with another tool revision", (r) => ({ ...r, revision: WAFFLIFY_REVISION + 1 })],
  ["a receipt with another profile", (r) => ({ ...r, profile: InterruptProfile.Supervised })],
  [
    "a receipt with a fork profile the bytes lack",
    (r) => ({ ...r, fork: ContinuationAbi.fork_profile }),
  ],
  ["a receipt with an unknown fork profile", (r) => ({ ...r, fork: "asyncify" })],
  ["a receipt with an empty function run", (r) => ({ ...r, functions: [[3, 1, 0]] })],
  [
    "a receipt with function runs out of order",
    (r) => ({
      ...r,
      functions: [
        [9, 1, 2],
        [4, 1, 2],
      ],
    }),
  ],
  ["a receipt with an unknown key", (r) => ({ ...r, extra: true })],
  [
    "a receipt with a source without its size",
    (r) => ({ ...r, source: { sha256: r.source.sha256 } }),
  ],
  ["an array as the receipt", () => []],
]

for (const [wrong, mismatch] of mismatches)
  test(`${wrong} is ENOEXEC`, async () => {
    const { bytes, receipt } = await prepare(wasiCat())
    // The in-page cache already holds these bytes, prepared: no other receipt may reach that module.
    await compileInterruptibleOwned(bytes, resolveProfile, { prepared: receipt })
    const started = await installCat(bytes, mismatch(receipt))
    expect((await started.spawn("/bin/cat", ["/hello"]).result).exit).toEqual(refused)
  })

test("unprepared bytes given a receipt are ENOEXEC: the receipt names other bytes", async () => {
  const source = wasiCat()
  const { receipt } = await prepare(source)
  const started = await installCat(source, { ...receipt })
  expect((await started.spawn("/bin/cat", ["/hello"]).result).exit).toEqual(refused)
})

/** A module whose one immutable `i32` global is exported as the fork ABI global, as a
 * fork-transformed module's is. */
function forkExporting(): Uint8Array<ArrayBuffer> {
  const name = Array.from(new TextEncoder().encode(ContinuationAbi.exports.abi_global))
  // An export names its kind with the same codes an import does.
  const exportEntry = [1, name.length].concat(name, [WasmImportKind.Global, 0])
  return new Uint8Array(
    [0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
      [WasmSection.Global, 6, 1, 0x7f, 0, 0x41, 0, 0x0b],
      [WasmSection.Export, exportEntry.length],
      exportEntry,
    ),
  )
}

test("a receipt is no proof of instrumentation: uninstrumented bytes are ENOEXEC", async () => {
  const source = wasiCat()
  const { receipt } = await prepare(source)
  // The receipt describes the plain bytes exactly; their missing interrupt imports refuse them.
  const plain = { ...receipt, output: await identity(source) }
  const compiling = compileInterruptibleOwned(source, resolveProfile, { prepared: plain })
  await expect(compiling).rejects.toBeInstanceOf(ExecutableFormatError)
  await expect(compiling).rejects.toThrow(/lacks the interrupt imports/)
})

test("a module exporting the fork ABI global needs a receipt naming the fork profile", async () => {
  const { bytes, receipt } = await prepare(forkExporting())
  const unforked = compileInterruptibleOwned(bytes, resolveProfile, { prepared: receipt })
  await expect(unforked).rejects.toBeInstanceOf(ExecutableFormatError)
  await expect(unforked).rejects.toThrow(/fork profile does not match/)
  const forked = { ...receipt, fork: ContinuationAbi.fork_profile }
  const module = await compileInterruptibleOwned(bytes, resolveProfile, { prepared: forked })
  expect(module).toBeInstanceOf(WebAssembly.Module)
})

for (const order of [
  ["/bin/cat", "/bin/plain"],
  ["/bin/plain", "/bin/cat"],
] as const)
  test(`one source loader registered with and without a receipt loads each way, ${order[0]} first`, async () => {
    const { bytes, receipt } = await prepare(wasiCat())
    // Package programs each get their own loader; a page registering one loader twice shares it.
    const load = async () => bytes
    const definitions = {
      "/bin/cat": { adapter: "cat", source: load, prepared: receipt },
      "/bin/plain": { adapter: "cat", source: load },
    }
    runtime = createRuntime()
    runtime.registerAdapter("cat", programLauncher(runtime))
    await runtime.filesystem.writeFile("/hello", "prepared")
    for (const path of order) {
      runtime.registerProgram(path, definitions[path])
      await runtime.filesystem.writeFile(path, "registered", { mode: 0o755 })
    }
    const cat = await runtime.spawn("/bin/cat", ["/hello"]).result
    expect(cat.exit).toMatchObject({ kind: "exited", code: 0 })
    // Without its receipt, the same loader's bytes go through the rewriter, which refuses
    // instrumented bytes.
    expect((await runtime.spawn("/bin/plain", ["/hello"]).result).exit).toEqual(refused)
  })

test("registration checks a frozen copy of the receipt, not the page's object", async () => {
  const { bytes, receipt } = await prepare(wasiCat())
  const page = structuredClone(receipt) as { -readonly [K in keyof PreparedReceipt]: unknown }
  const started = await installCat(bytes, page)
  // Changed after registration and before the first exec, which is when the loader reads it.
  page.output = { bytes: 1, sha256: "0".repeat(64) }
  page.revision = WAFFLIFY_REVISION + 1
  const result = await started.spawn("/bin/cat", ["/hello"]).result
  expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
})

test("a receipt that is not plain data is a TypeError at registration", async () => {
  const { bytes, receipt } = await prepare(wasiCat())
  runtime = createRuntime()
  runtime.registerAdapter("cat", programLauncher(runtime))
  const prepared = { ...receipt, profile: () => InterruptProfile.Ordinary } as never
  expect(() =>
    runtime!.registerProgram("/bin/cat", { adapter: "cat", source: async () => bytes, prepared }),
  ).toThrow(TypeError)
})

test("a receipt that refers back to itself registers, and its program is refused at exec", async () => {
  const { bytes, receipt } = await prepare(wasiCat())
  const cyclic: Record<string, unknown> = { ...receipt }
  cyclic.self = cyclic
  const started = await installCat(bytes, cyclic)
  expect((await started.spawn("/bin/cat", ["/hello"]).result).exit).toEqual(refused)
})

test("a receipt from another tool revision names the rebuild", async () => {
  const { bytes, receipt } = await prepare(wasiCat())
  const stale = { ...receipt, revision: WAFFLIFY_REVISION + 1 }
  const compiling = compileInterruptibleOwned(bytes, resolveProfile, { prepared: stale })
  await expect(compiling).rejects.toBeInstanceOf(ExecutableFormatError)
  await expect(compiling).rejects.toThrow(/Rebuild the program package/)
})

test("a symbol sidecar binds to a prepared module through its receipt", async () => {
  const source = wasiCat()
  const { bytes, receipt } = await prepare(source)
  const module = await compileInterruptibleOwned(bytes, resolveProfile, {
    prepared: receipt,
    symbolDiagnostics: true,
  })
  const facts = admittedModuleDiagnostics(module)!
  expect(facts.sourceSha256).toBe(receipt.source.sha256)
  expect(facts.admittedSha256).toBe(receipt.output.sha256)
  expect(facts.functions).toEqual(receipt.functions)
  const [[output, first, count]] = receipt.functions as [FunctionRun]
  const sidecar: WasmSymbolSidecar = {
    version: 1,
    source: receipt.source,
    named: receipt.source,
    importedFunctions: first,
    names: Array.from({ length: count }, (_, index) => `f${index}`),
  }
  const table = bindSymbolSidecar(facts, sidecar)!
  expect(table.lookup(output)).toBe("f0")
  expect(table.lookup(output + count - 1)).toBe(`f${count - 1}`)
  expect(table.lookup(output - 1)).toBeUndefined()
  expect(table.lookup(output + count)).toBeUndefined()
  // A sidecar made from other source bytes, or for other definitions, doesn't bind.
  const otherSource = { ...sidecar, source: { ...sidecar.source, sha256: "b".repeat(64) } }
  expect(bindSymbolSidecar(facts, otherSource)).toBeUndefined()
  expect(bindSymbolSidecar(facts, { ...sidecar, names: sidecar.names.slice(1) })).toBeUndefined()
  expect(bindSymbolSidecar(facts, { ...sidecar, importedFunctions: first + 1 })).toBeUndefined()
})

test("a function map with rewind copies names each copy after its source", () => {
  // Source: two imports, then three definitions. The tool dropped one import, so the
  // definitions sit one lower, and appended copies of the second and third after a helper.
  const functions: readonly FunctionRun[] = [
    [1, 2, 3],
    [5, 3, 2],
  ]
  const sidecar: WasmSymbolSidecar = {
    version: 1,
    source: { bytes: 1, sha256: "c".repeat(64) },
    named: { bytes: 1, sha256: "c".repeat(64) },
    importedFunctions: 2,
    names: ["main", "work", null],
  }
  const facts = {
    sourceSha256: sidecar.source.sha256,
    admittedSha256: "d".repeat(64),
    profile: InterruptProfile.Ordinary,
    functions,
    nonce: "w_0",
  }
  const table = bindSymbolSidecar(facts, sidecar)!
  expect([0, 1, 2, 3, 4, 5, 6, 7].map((index) => table.lookup(index))).toEqual([
    undefined,
    "main",
    "work",
    undefined,
    undefined,
    "work",
    undefined,
    undefined,
  ])
  // Every source definition must be covered: a map missing the first one doesn't bind.
  expect(bindSymbolSidecar({ ...facts, functions: [[1, 3, 2]] }, sidecar)).toBeUndefined()
})
