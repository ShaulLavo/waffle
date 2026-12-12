// The first-party preparation step, run through the native `wafflify process` CLI.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, relative, resolve } from "node:path"
import { test } from "node:test"
import { createRuntime } from "@waffle-os/runtime"
import { defineProgramPackage, installPrograms } from "@waffle-os/runtime/programs"
import { ENOSYS } from "../packages/waffle/core/control/errno.ts"
import { InterruptProfile } from "../packages/waffle/core/interrupt-profile.ts"
import { ContinuationAbi } from "../packages/waffle/interrupt/continuation-abi.ts"
import { WAFFLIFY_REVISION } from "../packages/waffle/interrupt/prepared.ts"
import { rewriteInterrupts } from "../packages/waffle/interrupt/rewriter.ts"
import { INTERRUPT_REWRITER_REVISION } from "../packages/waffle/interrupt/rewriter-internal.ts"
import {
  WASM_FATAL_IMPORT,
  WasiThreads,
  WasmImportModule,
  WasmValType,
} from "../packages/waffle/memory/wasm-format.ts"
import { guestModule } from "../packages/waffle/tests/threads-guest-module.ts"
import { cappedWasiFixture } from "../packages/python/scripts/wasi-artifact-fixture.ts"
import {
  loadWafflifyPreparation,
  stagedProgramFiles,
  stageProgram,
  wasiBuildConfiguration,
  wasiSysrootCommand,
} from "./program-build-tools.ts"
import { programBytesIdentity, validateProgramDerivation } from "./program-derivation.ts"
import { exportedFunctions, namedWasiFixture } from "./program-symbols-fixture.ts"
import { preparedReference, type WafflifyProcessOperation } from "./program-preparation.ts"
import {
  assertPreparedRevisions,
  cargoExecutable,
  preparedImportsOf,
  preparedReceiptOf,
  wafflifyCacheIdentity,
  wafflifyExecutable,
  wafflifyPreparation,
} from "./program-wafflify.ts"

// Build the native CLI before any test runs; see `wafflifyExecutable`.
wafflifyExecutable()

function scratch<T>(run: (directory: string) => T): T {
  const parent = resolve(import.meta.dirname, "../.build")
  mkdirSync(parent, { recursive: true })
  const directory = mkdtempSync(resolve(parent, "wafflify-step-"))
  try {
    return run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function staged(directory: string, input: Uint8Array, emitSymbols = false) {
  const source = resolve(directory, "input.wasm")
  const output = resolve(directory, "dist/program.wasm")
  mkdirSync(resolve(directory, "dist"), { recursive: true })
  writeFileSync(source, input)
  const receipt = stageProgram(source, output, {}, undefined, {
    prepare: wafflifyPreparation,
    emitSymbols,
  })
  const [optimized, strip, step] = receipt.operations
  assert.ok(optimized && strip && step && receipt.operations.length === 3)
  // The step's operation, as `wafflifyPreparation` records it.
  const prepared = step as WafflifyProcessOperation
  return { receipt, output, bytes: readFileSync(output), optimized, strip, step: prepared }
}

function commandToolchain(sysroot?: string) {
  const recipe = { root: repository, waffle: resolve(repository, "packages/waffle") }
  if (sysroot) return wasiBuildConfiguration({ ...recipe, sysroot })
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args)
  return wasiBuildConfiguration(recipe)
}

function signalFixture(directory: string) {
  const { linker, sysroot, target } = commandToolchain(process.env.WAFFLE_DEV_SYSROOT)
  const object = resolve(directory, "tee-signal.o")
  const output = resolve(directory, "tee-signal.wasm")
  const fixture = resolve(import.meta.dirname, "fixtures/tee-signal")
  execFileSync("rustc", [
    "--edition=2024",
    "--crate-type=lib",
    "--emit=obj",
    "--target",
    target,
    "-O",
    `${fixture}.rs`,
    "-o",
    object,
  ])
  execFileSync(linker, [
    `--target=${target}`,
    `--sysroot=${sysroot}`,
    "-O2",
    "-Wl,--max-memory=268435456",
    `${fixture}.c`,
    object,
    "-o",
    output,
  ])
  return staged(directory, readFileSync(output))
}

test(
  "tee signal sentinels match signal.h and preserve a handler at slot 1",
  { timeout: 300_000 },
  async () => {
    const { bytes, step } = scratch(signalFixture)
    const program = { path: "/bin/signals", source: async () => bytes, prepared: step.receipt }
    const runtime = createRuntime()
    try {
      await installPrograms(runtime, [
        defineProgramPackage({ name: "signals", programs: [program] }),
      ])
      const result = await runtime.spawn(program.path, []).result
      assert.equal(result.exit?.status, 0, new TextDecoder().decode(result.stderr.bytes))
    } finally {
      await runtime.dispose()
    }
  },
)

// Link the actual libc implementation. A refused fork never reaches resume, so call that
// import separately after saving errno to check both host refusals.
function forkFixture(directory: string) {
  const { linker, sysroot, target } = commandToolchain()
  const output = resolve(directory, "fork.wasm")
  execFileSync(
    linker,
    [
      `--target=${target}`,
      `--sysroot=${sysroot}`,
      "-D_WAFFLE_CONTINUATION_FORK",
      "-Wl,--max-memory=268435456",
      resolve(sysroot, "lib", target, "waffle-continuation-fork.o"),
      "-o",
      output,
      "-x",
      "c",
      "-",
    ],
    {
      input: `#include <errno.h>
#include <stdio.h>
#include <unistd.h>
__attribute__((import_module("runtime_proc"), import_name("fork_resume")))
extern int __waffle_rp_fork_resume(void);
int main(void) {
  errno = 0;
  pid_t result = fork();
  int error = errno;
  printf("%d %d %d\\n", (int)result, error, __waffle_rp_fork_resume());
  return 0;
}`,
    },
  )
  const source = readFileSync(output)
  assert.doesNotThrow(() => rewriteInterrupts(source))
  return staged(directory, source)
}

// A cold build downloads and verifies the pinned sysroot before linking the guest.
test("a prepared continuation fork returns -1 with ENOSYS", { timeout: 300_000 }, async () => {
  const { bytes, step } = scratch(forkFixture)
  assert.equal(step.receipt.fork, ContinuationAbi.fork_profile)
  const program = { path: "/bin/fork", source: async () => bytes, prepared: step.receipt }
  const runtime = createRuntime()
  try {
    await installPrograms(runtime, [defineProgramPackage({ name: "fork", programs: [program] })])
    const result = await runtime.spawn(program.path, []).result
    assert.ok(result.exit?.kind === "exited")
    assert.equal(result.exit.code, 0)
    assert.equal(new TextDecoder().decode(result.stdout.bytes), `-1 ${ENOSYS} ${-ENOSYS}\n`)
  } finally {
    await runtime.dispose()
  }
})

test("staging prepares the stripped program and publishes its receipt module", () => {
  scratch((directory) => {
    const { receipt, output, bytes, strip, step } = staged(directory, cappedWasiFixture)
    assert.equal(step.operation, wafflifyPreparation.kind)
    assert.equal(step.revision, WAFFLIFY_REVISION)
    assert.equal(step.interruptRevision, INTERRUPT_REWRITER_REVISION)
    assert.deepEqual(step.receipt.source, strip.output)
    assert.deepEqual(step.receipt.output, receipt.output)
    assert.notDeepEqual(receipt.output, strip.output, "instrumentation changes the bytes")
    assert.deepEqual(preparedReceiptOf(receipt), step.receipt)
    validateProgramDerivation(receipt, bytes, undefined, undefined, wafflifyPreparation)
    // Exactly the imports tests that pin a staged program's imports add to the program's own.
    const runtimeProc = (path: string) =>
      WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(path)))
        .filter((entry) => entry.module === WasmImportModule.RuntimeProc)
        .map((entry) => entry.name)
    const own = runtimeProc(resolve(directory, "input.wasm"))
    assert.deepEqual(
      runtimeProc(output).filter((name) => !own.includes(name)),
      preparedImportsOf(receipt),
    )
    assert.deepEqual(
      readdirSync(dirname(output)).toSorted(),
      stagedProgramFiles("program", { prepare: wafflifyPreparation }).toSorted(),
    )
    assert.equal(
      readFileSync(output.replace(/\.wasm$/, "-prepared.ts"), "utf8"),
      preparedReference("program", step.receipt),
    )
  })
})

function guestWithTable(table: Buffer) {
  const header = cappedWasiFixture.subarray(0, 8)
  return Buffer.concat([header, table, cappedWasiFixture.subarray(header.length)])
}

const unbounded = Buffer.from([4, 4, 1, 0x70, 0, 1])

test("both Wafflify backends reject an unbounded output table", async () => {
  const wasm = await loadWafflifyPreparation()
  for (const backend of [wafflifyPreparation, wasm]) {
    assert.throws(() => backend.prepare(guestWithTable(unbounded)), /signal sentinels/)
  }
})

test("matching Wafflify hashes cannot admit an unbounded final table", () => {
  scratch((directory) => {
    const table = Buffer.from([4, 5, 1, 0x70, 1, 1, 2])
    const { receipt, bytes, optimized, strip, step } = staged(directory, guestWithTable(table))
    const start = bytes.indexOf(table)
    assert.ok(start >= 0)
    const changed = Buffer.concat([
      bytes.subarray(0, start),
      unbounded,
      bytes.subarray(start + table.length),
    ])
    assert.ok(WebAssembly.validate(changed))
    const output = programBytesIdentity(changed)
    const forged = { ...step, output, receipt: { ...step.receipt, output } }
    const derivation = { ...receipt, output, operations: [optimized, strip, forged] }
    assert.throws(
      () =>
        validateProgramDerivation(derivation, changed, undefined, undefined, wafflifyPreparation),
      /signal sentinels/,
    )
  })
})

test("the step's validator refuses another tool, rewriter, receipt or profile", () => {
  scratch((directory) => {
    const { receipt, bytes, optimized, strip, step } = staged(directory, cappedWasiFixture)
    const zero = { bytes: 8, sha256: "0".repeat(64) }
    const changes: readonly [string, Record<string, unknown>, RegExp][] = [
      ["tool revision", { revision: WAFFLIFY_REVISION + 1 }, /Rebuild the program/],
      ["rewriter", { interruptRevision: INTERRUPT_REWRITER_REVISION - 1 }, /rewriter revision/],
      ["receipt source", { receipt: { ...step.receipt, source: zero } }, /receipt source/],
      ["receipt output", { receipt: { ...step.receipt, output: zero } }, /receipt output/],
      [
        "receipt profile",
        { receipt: { ...step.receipt, profile: "supervised-thread" } },
        /profile differs/,
      ],
      ["receipt shape", { receipt: { ...step.receipt, fork: "other" } }, /fork profile/],
    ]
    for (const [description, change, pattern] of changes)
      assert.throws(
        () =>
          validateProgramDerivation(
            { ...receipt, operations: [optimized, strip, { ...step, ...change }] },
            bytes,
            undefined,
            undefined,
            wafflifyPreparation,
          ),
        pattern,
        description,
      )
    // The step must instrument: unchanged bytes, or bytes without the interrupt imports, are no
    // preparation at all.
    const unchanged = { ...step, output: step.input }
    assert.throws(
      () => wafflifyPreparation.validate(unchanged, bytes),
      /left the program unchanged/,
    )
    const ordinary = new Uint8Array(cappedWasiFixture)
    assert.throws(
      () => wafflifyPreparation.validate({ ...step }, ordinary),
      /lacks the interrupt instrumentation imports/,
    )
    // A threaded program is supervised: instrumented without the supervised waits, it is refused.
    const unsupervised = guestModule({
      imports: [
        { module: WasiThreads.Module, name: WasiThreads.Spawn, params: [WasmValType.I32] },
        {
          module: WasmImportModule.RuntimeProc,
          name: WASM_FATAL_IMPORT,
          params: [WasmValType.I32],
          result: false,
        },
      ],
    })
    const supervised = { ...step.receipt, profile: InterruptProfile.Supervised }
    assert.throws(
      () => wafflifyPreparation.validate({ ...step, receipt: supervised }, unsupervised),
      /__waffle_wait32 import does not match its supervised-thread profile/,
    )
  })
})

test("a prepared program's symbols bind through the receipt's function map", () => {
  scratch((directory) => {
    const names = ["_start", "outer", "inner_trap"]
    const { receipt, output, bytes } = staged(directory, namedWasiFixture(names), true)
    const sidecar = readFileSync(output.replace(/\.wasm$/, "-symbols.json"))
    assert.deepEqual(
      readdirSync(dirname(output)).toSorted(),
      stagedProgramFiles("program", { prepare: wafflifyPreparation, emitSymbols: true }).toSorted(),
    )
    validateProgramDerivation(receipt, bytes, undefined, sidecar, wafflifyPreparation)
    const parsed = JSON.parse(sidecar.toString())
    const { functions, source } = preparedReceiptOf(receipt)
    assert.deepEqual(parsed.source, source)
    const sourceOf = (index: number) => {
      const run = functions.find(([first, , count]) => index >= first && index < first + count)
      assert.ok(run, `output function ${index} has a source`)
      return run[1] + index - run[0]
    }
    const exported = exportedFunctions(bytes)
    assert.equal(exported.size, names.length)
    for (const [name, index] of exported)
      assert.equal(
        parsed.names[sourceOf(index) - parsed.importedFunctions],
        names[Number(name.slice(1))],
        name,
      )
  })
})

test("Wasm and CLI staging publish interchangeable programs, symbols and receipts", async () => {
  const prepare = await loadWafflifyPreparation()
  const threaded = guestModule({
    imports: [{ module: WasiThreads.Module, name: WasiThreads.Spawn, params: [WasmValType.I32] }],
  })
  const supervised = prepare.prepare(threaded)
  assert.equal(supervised.operation.receipt.profile, InterruptProfile.Supervised)
  assert.deepEqual(supervised, wafflifyPreparation.prepare(threaded))
  scratch((directory) => {
    const native = staged(directory, namedWasiFixture(["_start", "helper"]), true)
    const target = resolve(directory, "wasm")
    mkdirSync(target)
    const path = resolve(target, "program.wasm")
    const receipt = stageProgram(resolve(directory, "input.wasm"), path, {}, undefined, {
      prepare,
      emitSymbols: true,
    })
    const sidecar = readFileSync(resolve(target, "program-symbols.json"))
    validateProgramDerivation(receipt, readFileSync(path), undefined, sidecar, wafflifyPreparation)
    validateProgramDerivation(native.receipt, native.bytes, undefined, sidecar, prepare)
    assert.deepEqual(receipt, native.receipt)
    for (const file of stagedProgramFiles("program", { prepare, emitSymbols: true }))
      assert.deepEqual(
        readFileSync(resolve(target, file)),
        readFileSync(resolve(dirname(native.output), file)),
      )
  })
})

test("release refuses a packed program prepared under another wafflify revision", () => {
  scratch((directory) => {
    const { receipt, optimized, strip, step } = staged(directory, cappedWasiFixture)
    const derivation = resolve(directory, "dist/program-program.json")
    const write = (value: unknown) => writeFileSync(derivation, JSON.stringify(value))
    assertPreparedRevisions(directory, "fixture")
    const stale = { ...step.receipt, revision: WAFFLIFY_REVISION + 1 }
    write({ ...receipt, operations: [optimized, strip, { ...step, receipt: stale }] })
    assert.throws(
      () => assertPreparedRevisions(directory, "fixture"),
      /dist\/program-program\.json was prepared by wafflify revision \d+, .*Rebuild fixture/,
    )
    write({ ...receipt, operations: [optimized, strip] })
    assert.throws(
      () => assertPreparedRevisions(directory, "fixture"),
      /prepared by wafflify revision none/,
    )
    write(receipt)
    assertPreparedRevisions(directory, "fixture")
  })
})

test("the step loads the runtime's source under Node, as the family builds run it", () => {
  // Node strips types without transforming them, so the runtime modules the step loads must use
  // erasable syntax only.
  const script = `const { wafflifyCacheIdentity } = await import(${JSON.stringify(
    new URL("./program-wafflify.ts", import.meta.url).href,
  )}); console.log(JSON.stringify(wafflifyCacheIdentity()));`
  const output = execFileSync("node", ["--input-type=module", "--eval", script], {
    encoding: "utf8",
  })
  assert.deepEqual(JSON.parse(output), wafflifyCacheIdentity())
  assert.deepEqual(wafflifyCacheIdentity(), {
    revision: WAFFLIFY_REVISION,
    interruptRevision: INTERRUPT_REWRITER_REVISION,
  })
})

/** A test that builds the CLI cold in a fresh target directory. */
const coldBuild = { timeout: 30 * 60_000 }

test("staging runs the CLI where Cargo built it under a custom CARGO_TARGET_DIR", coldBuild, () => {
  scratch((directory) => {
    const target = resolve(directory, "target")
    const script = `const { wafflifyExecutable, wafflifyPreparation } = await import(${JSON.stringify(
      new URL("./program-wafflify.ts", import.meta.url).href,
    )}); const { cappedWasiFixture } = await import(${JSON.stringify(
      new URL("../packages/python/scripts/wasi-artifact-fixture.ts", import.meta.url).href,
    )}); wafflifyPreparation.prepare(cappedWasiFixture); console.log(wafflifyExecutable());`
    // Build instead of using a prebuilt CLI, so Cargo's own target directory is exercised.
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => name !== "WAFFLIFY_EXECUTABLE"),
    )
    const output = execFileSync(process.execPath, ["--eval", script], {
      encoding: "utf8",
      env: { ...inherited, CARGO_TARGET_DIR: target },
      stdio: ["ignore", "pipe", "inherit"],
    })
    const executable = output.trim().split("\n").at(-1)!
    assert.equal(relative(target, executable).startsWith(".."), false, executable)
    assert.ok(existsSync(executable), executable)
  })
})

test("the CLI's path comes from Cargo's artifact message, not a fixed target directory", () => {
  const messages = [
    JSON.stringify({
      reason: "compiler-artifact",
      target: { name: "wafflify-core" },
      executable: null,
    }),
    JSON.stringify({
      reason: "compiler-artifact",
      target: { name: "wafflify" },
      executable: "/t/release/wafflify",
    }),
    JSON.stringify({ reason: "build-finished", success: true }),
  ].join("\n")
  assert.equal(cargoExecutable(messages, "wafflify"), "/t/release/wafflify")
  assert.throws(() => cargoExecutable(messages, "absent"), /no executable for absent/)
})

const repository = resolve(import.meta.dirname, "..")
// A value import or re-export (not `import type`), or a bare side-effect import.
const staticImport =
  /^\s*(?:(?:import|export)\s+(?!type\s)(?:[\w$*{},\s]|\bas\b)*?\sfrom\s+|import\s+)["']([^"']+)["']/gm

/** The `.ts` files a package script hands to `node`, as `node [flags] <file>...`. */
function nodeScriptEntries(directory: string, script: string): string[] {
  return script.split(/&&|\|\||;/).flatMap((command) => {
    const words = command.trim().split(/\s+/)
    const node = words.findIndex((word) => word === "node")
    if (node === -1 || words.slice(0, node).some((word) => !word.includes("="))) return []
    return words
      .slice(node + 1)
      .filter((word) => word.endsWith(".ts"))
      .flatMap((pattern) => globSync(pattern, { cwd: directory }))
      .map((path) => resolve(directory, path))
  })
}

function nodeRunFiles(): string[] {
  const directories = [repository].concat(
    readdirSync(resolve(repository, "packages")).map((name) =>
      resolve(repository, "packages", name),
    ),
  )
  return directories.flatMap((directory) => {
    const manifest = resolve(directory, "package.json")
    if (!existsSync(manifest)) return []
    const { scripts = {} } = JSON.parse(readFileSync(manifest, "utf8")) as {
      scripts?: Record<string, string>
    }
    return Object.values(scripts).flatMap((script) => nodeScriptEntries(directory, script))
  })
}

/** Walk each entry's static graph the way Node resolves it: every relative specifier must name
 * an existing file as written, since Node maps no `.js` specifier to a `.ts` source. */
function nodeStaticGraph(entries: readonly string[]): { files: string[]; unresolved: string[] } {
  const seen = new Set<string>()
  const unresolved: string[] = []
  const pending = Array.from(entries)
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (seen.has(file)) continue
    seen.add(file)
    for (const [, specifier] of readFileSync(file, "utf8").matchAll(staticImport)) {
      if (!specifier?.startsWith(".")) continue
      const target = resolve(dirname(file), specifier)
      // A package's build output exists only after its build, which runs before these scripts.
      if (relative(repository, target).split("/").includes("dist")) continue
      if (!existsSync(target)) {
        unresolved.push(`${relative(repository, file)} -> ${specifier}`)
        continue
      }
      if (target.endsWith(".ts")) pending.push(target)
    }
  }
  return { files: Array.from(seen), unresolved }
}

test("every script the families run under Node loads there", () => {
  const entries = nodeRunFiles()
  assert.ok(
    entries.some((entry) => entry.endsWith("packages/coreutils/scripts/checksum-artifact.test.ts")),
    "the scan must find the family scripts Node runs",
  )
  const { files, unresolved } = nodeStaticGraph(entries)
  assert.deepEqual(unresolved, [], "a script Node runs statically imports a path it cannot resolve")
  // Node strips types without transforming them, so every module it loads must be erasable.
  const check = `import { stripTypeScriptTypes } from "node:module"
import { readFileSync } from "node:fs"
const failed = []
for (const file of JSON.parse(process.argv[1])) {
  try { stripTypeScriptTypes(readFileSync(file, "utf8")) } catch (error) { failed.push(file + ": " + error.code) }
}
console.log(JSON.stringify(failed))`
  const output = execFileSync(
    "node",
    [
      "--disable-warning=ExperimentalWarning",
      "--input-type=module",
      "--eval",
      check,
      JSON.stringify(files),
    ],
    { encoding: "utf8" },
  )
  assert.deepEqual(JSON.parse(output), [])
})
