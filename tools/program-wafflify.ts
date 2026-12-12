// First-party program preparation: the native `wafflify process` CLI instruments each staged
// program, and runs the fork transform when it imports `wafflify.suspend`, after name stripping.
// The derivation records the tool's receipt, which the runtime's prepared load path checks. See
// docs/host-abi.md#prepared-programs. This module stays in the repository: the published program
// tools take the step as `StageProgramOptions.prepare` and never run the native CLI themselves.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { InterruptRewriteProfile } from "../packages/waffle/core/interrupt-profile.ts"
import type { PreparedReceipt } from "../packages/waffle/interrupt/prepared.ts"
import {
  programBytesIdentity,
  type ProgramIdentity,
  type ProgramPreparation,
} from "./program-derivation.ts"
import type { ProgramFunctionLayout } from "./program-symbols.ts"
import { verifyCommandTables } from "./program-optimize.ts"
import { installRuntimeSourceResolution } from "./runtime-source.ts"
import { wasmFunctionImports } from "./wasm-function-imports.ts"

const require = createRequire(import.meta.url)

export interface RuntimeSource {
  readonly format: typeof import("../packages/waffle/memory/wasm-format.ts")
  readonly profiles: typeof import("../packages/waffle/core/interrupt-profile.ts")
  readonly prepared: typeof import("../packages/waffle/interrupt/prepared.ts")
  readonly rewriter: typeof import("../packages/waffle/interrupt/rewriter-internal.ts")
  readonly declarations: typeof import("../packages/waffle/memory/declarations.ts")
}

let loaded: RuntimeSource | undefined

/** The runtime's own receipt parser, revisions and profile inference, loaded on first use: the
 * family builds run under Node, which loads runtime source only once the resolution is in place. */
export function preparingRuntime(): RuntimeSource {
  if (loaded) return loaded
  installRuntimeSourceResolution()
  loaded = {
    format: require("../packages/waffle/memory/wasm-format.ts"),
    profiles: require("../packages/waffle/core/interrupt-profile.ts"),
    prepared: require("../packages/waffle/interrupt/prepared.ts"),
    rewriter: require("../packages/waffle/interrupt/rewriter-internal.ts"),
    declarations: require("../packages/waffle/memory/declarations.ts"),
  }
  return loaded
}

/** The derivation operation that records a `wafflify process` run. */
export const wafflifyProcessOperation = "wafflify-process"

/** The generated module beside each prepared program, which its package index imports. */
export const preparedModuleSuffix = "-prepared.ts"

/** What `wafflify process` did to one program, as the derivation records it. */
export interface WafflifyProcessOperation {
  readonly operation: typeof wafflifyProcessOperation
  readonly revision: number
  readonly interruptRevision: number
  readonly input: ProgramIdentity
  readonly output: ProgramIdentity
  readonly receipt: PreparedReceipt
}

/** A prebuilt CLI to use instead of building one, as CI passes it. */
const executableVariable = "WAFFLIFY_EXECUTABLE"
const crates = fileURLToPath(new URL("../crates/", import.meta.url))
/** The CLI's Cargo binary target. */
const cliTarget = "wafflify"
/** The Cargo message that reports a built target, with its executable path. */
const compilerArtifact = "compiler-artifact"
let built: string | undefined
/** A hang cap for the release build; a cold build takes minutes. */
const buildHangCap = 30 * 60_000
/** Room for Cargo's JSON messages, one per built crate. */
const cargoMessageBytes = 64 * 1024 * 1024

interface CargoMessage {
  readonly reason?: string
  readonly target?: { readonly name?: string }
  readonly executable?: string | null
}

/**
 * The executable Cargo reports for binary `target` in its JSON messages. Cargo resolves the target
 * directory itself, from `CARGO_TARGET_DIR`, its configuration or the default.
 */
export function cargoExecutable(messages: string, target: string): string {
  for (const line of messages.split("\n")) {
    if (!line.startsWith("{")) continue
    const message = JSON.parse(line) as CargoMessage
    const artifact = message.reason === compilerArtifact && message.target?.name === target
    if (artifact && message.executable) return message.executable
  }
  throw new Error(`Cargo reported no executable for ${target}`)
}

/**
 * The native CLI: `WAFFLIFY_EXECUTABLE`, or a release build of `wafflify-cli`, built once per
 * process (Cargo makes a rebuild with no changes a no-op).
 *
 * Staging test files that run under Bun's five-second default call this at module load, so no
 * test's timeout covers a cold build. Bun runs `node:test` hooks with that default whatever timeout
 * they are given, so a `before` hook cannot hold the build; the build's own hang cap bounds it.
 * Other files that reach the CLI, such as program-source-archive.test.ts and the release and
 * rebind tests under scripts/, build it inside tests or hooks with their own longer caps.
 */
export function wafflifyExecutable(): string {
  const configured = process.env[executableVariable]
  if (configured) return configured
  if (built) return built
  const messages = execFileSync(
    "cargo",
    [
      "build",
      "--release",
      "--locked",
      "--quiet",
      "--message-format=json-render-diagnostics",
      "-p",
      "wafflify-cli",
    ],
    {
      cwd: crates,
      encoding: "utf8",
      maxBuffer: cargoMessageBytes,
      stdio: ["ignore", "pipe", "inherit"],
      timeout: buildHangCap,
    },
  )
  built = cargoExecutable(messages, cliTarget)
  return built
}

/** The interrupt profile the runtime's loader infers for the program's bytes. */
export function programProfile(bytes: Uint8Array): InterruptRewriteProfile {
  const { declarations, profiles } = preparingRuntime()
  return declarations.inspectThreadSource(bytes)
    ? profiles.InterruptProfile.Supervised
    : profiles.InterruptProfile.Ordinary
}

/** Processes stripped program bytes with the production options under the inferred profile. */
function processProgram(stripped: Uint8Array): {
  readonly bytes: Uint8Array
  readonly operation: WafflifyProcessOperation
} {
  const scratch = mkdtempSync(resolve(tmpdir(), "wafflify-process-"))
  try {
    const input = resolve(scratch, "input.wasm")
    const output = resolve(scratch, "output.wasm")
    const receiptPath = resolve(scratch, "receipt.json")
    writeFileSync(input, stripped)
    const profile = programProfile(stripped)
    execFileSync(
      wafflifyExecutable(),
      ["process", input, "-o", output, "--json", "--receipt", receiptPath, "--profile", profile],
      { stdio: ["ignore", "ignore", "inherit"] },
    )
    const bytes = new Uint8Array(readFileSync(output))
    verifyCommandTables(bytes, new WebAssembly.Module(bytes))
    const { prepared, rewriter } = preparingRuntime()
    return {
      bytes,
      operation: {
        operation: wafflifyProcessOperation,
        revision: prepared.WAFFLIFY_REVISION,
        interruptRevision: rewriter.INTERRUPT_REWRITER_REVISION,
        input: programBytesIdentity(stripped),
        output: programBytesIdentity(bytes),
        receipt: prepared.parsePreparedReceipt(JSON.parse(readFileSync(receiptPath, "utf8"))),
      },
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** Checks a recorded `wafflify-process` operation, whose identities the derivation already linked
 * to the strip and the final bytes: this tool and rewriter revision, and a well-formed receipt
 * naming the same bytes, with the profile the loader infers for them. */
function validateWafflifyProcess(
  operation: Record<string, unknown>,
  finalBytes: Uint8Array,
): ProgramFunctionLayout {
  const { prepared, rewriter } = preparingRuntime()
  assert.equal(
    operation.revision,
    prepared.WAFFLIFY_REVISION,
    `Program was prepared by wafflify revision ${String(operation.revision)}; this tree prepares revision ${prepared.WAFFLIFY_REVISION}. Rebuild the program.`,
  )
  assert.equal(
    operation.interruptRevision,
    rewriter.INTERRUPT_REWRITER_REVISION,
    "Program was prepared under another interrupt rewriter revision",
  )
  assert.notDeepEqual(
    operation.output,
    operation.input,
    "wafflify process left the program unchanged",
  )
  const receipt = prepared.parsePreparedReceipt(operation.receipt)
  assert.deepEqual(
    receipt.source,
    operation.input,
    "Prepared receipt source differs from its input",
  )
  assert.deepEqual(receipt.output, operation.output, "Prepared receipt output differs")
  assert.equal(
    receipt.profile,
    programProfile(finalBytes),
    "Prepared receipt profile differs from the bytes",
  )
  assertInstrumentation(finalBytes, receipt.profile)
  return definitionLayout(receipt)
}

/** The `runtime_proc` imports `wafflify process` adds for a profile: the fatal checkpoint always,
 * and the wait pair exactly when the profile is supervised. Tests that pin a staged program's
 * exact imports add these to what the program itself imports. */
export function preparedInstrumentationImports(profile: InterruptRewriteProfile): string[] {
  const { format, profiles } = preparingRuntime()
  const waits: string[] =
    profile === profiles.InterruptProfile.Supervised ? Object.values(format.WasmWaitImport) : []
  return [format.WASM_FATAL_IMPORT].concat(waits)
}

/** The instrumentation imports of the program a prepared derivation records. */
export function preparedImportsOf(derivation: unknown): string[] {
  return preparedInstrumentationImports(preparedReceiptOf(derivation).profile)
}

function assertInstrumentation(bytes: Uint8Array, profile: InterruptRewriteProfile): void {
  const { format } = preparingRuntime()
  const imported = new Set(
    wasmFunctionImports(bytes, format)
      .filter((entry) => entry.module === format.WasmImportModule.RuntimeProc)
      .map((entry) => entry.name),
  )
  assert.ok(
    imported.has(format.WASM_FATAL_IMPORT),
    "Prepared program lacks the interrupt instrumentation imports",
  )
  const expected = preparedInstrumentationImports(profile)
  for (const name of Object.values(format.WasmWaitImport))
    assert.equal(
      imported.has(name),
      expected.includes(name),
      `Prepared program's ${name} import does not match its ${profile} profile`,
    )
}

/** The stripped program's imported function count and definitions, from the function map, which
 * names every definition: its sources are exactly the definitions' indices. */
function definitionLayout(receipt: PreparedReceipt): ProgramFunctionLayout {
  const sources = new Set<number>()
  for (const [, source, count] of receipt.functions)
    for (let offset = 0; offset < count; offset++) sources.add(source + offset)
  if (!sources.size) return { importedFunctions: 0, definitions: 0 }
  const first = Math.min(...sources)
  assert.equal(Math.max(...sources) - first + 1, sources.size, "The function map has a gap")
  return { importedFunctions: first, definitions: sources.size }
}

/** The generated module a package's index imports for one program's receipt. */
export function preparedReference(base: string, receipt: PreparedReceipt): string {
  return [
    `// Generated by Waffle program staging from ${base}-program.json. Do not edit.`,
    'import type { PreparedReceipt } from "@waffle-os/runtime/programs"',
    "",
    `export const prepared = ${JSON.stringify(receipt, null, 2)} as const satisfies PreparedReceipt`,
    "",
  ].join("\n")
}

/** What staged-program cache keys record about preparation: the tool revision and the interrupt
 * rewriter revision it embeds, not the CLI binary's hash. */
export function wafflifyCacheIdentity(): {
  readonly revision: number
  readonly interruptRevision: number
} {
  const { prepared, rewriter } = preparingRuntime()
  return {
    revision: prepared.WAFFLIFY_REVISION,
    interruptRevision: rewriter.INTERRUPT_REWRITER_REVISION,
  }
}

/** The step every first-party program build passes to `stageProgram`, and every first-party
 * admission passes to `validateProgramDerivation`. */
export const wafflifyPreparation: ProgramPreparation<WafflifyProcessOperation> = {
  kind: wafflifyProcessOperation,
  prepare: processProgram,
  validate: validateWafflifyProcess,
  companion: {
    suffix: preparedModuleSuffix,
    render: (base, operation) => preparedReference(base, operation.receipt),
  },
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value))
  return value as Record<string, unknown>
}

/** The prepared receipt a first-party derivation records. */
export function preparedReceiptOf(derivation: unknown): PreparedReceipt {
  const operations = record(derivation).operations
  assert.ok(Array.isArray(operations), "Expected a program derivation")
  const step = record(operations.at(-1))
  assert.equal(step.operation, wafflifyProcessOperation, "Expected a prepared program derivation")
  return preparingRuntime().prepared.parsePreparedReceipt(step.receipt)
}

/**
 * Refuses a package whose programs were prepared under another wafflify revision than this tree's
 * runtime loads, so release and rebind never publish one. scripts/host-interface.test.ts pins a
 * snapshot of the (host interface, wafflify revision) pair, so changing either one makes the other
 * a deliberate decision; the binding refusal is still this check at release and rebind, and the
 * loader's at install and exec.
 */
export function assertPreparedRevisions(root: string, source: string): void {
  const derivations = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
    (path) =>
      path.endsWith("-program.json") &&
      existsSync(resolve(root, path.replace(/-program\.json$/, ".wasm"))),
  )
  const loads = preparingRuntime().prepared.WAFFLIFY_REVISION
  for (const path of derivations) {
    const operations = record(JSON.parse(readFileSync(resolve(root, path), "utf8"))).operations
    const step = Array.isArray(operations) ? record(operations.at(-1)) : {}
    // Read before parsing: the parser refuses another revision without naming the package.
    const revision =
      step.operation === wafflifyProcessOperation ? record(step.receipt).revision : undefined
    const preparedBy = typeof revision === "number" && revision > 0 ? revision : "none"
    assert.equal(
      revision,
      loads,
      `${source}: ${path} was prepared by wafflify revision ${preparedBy}, but the runtime loads revision ${loads}. Rebuild ${source} from this tree with its prepare:package script and release the rebuilt package.`,
    )
  }
}
