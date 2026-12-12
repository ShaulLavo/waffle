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
import type { PreparedReceipt } from "../packages/waffle/interrupt/prepared.ts"
import {
  preparationContract,
  wafflifyProcessOperation,
  type ProcessProgram,
} from "./program-preparation.ts"
import { installRuntimeSourceResolution } from "./runtime-source.ts"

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

/** Run the CLI with the production options under the inferred profile. */
const processProgram: ProcessProgram = (stripped, profile) => {
  const scratch = mkdtempSync(resolve(tmpdir(), "wafflify-process-"))
  try {
    const input = resolve(scratch, "input.wasm")
    const output = resolve(scratch, "output.wasm")
    const receiptPath = resolve(scratch, "receipt.json")
    writeFileSync(input, stripped)
    execFileSync(
      wafflifyExecutable(),
      ["process", input, "-o", output, "--json", "--receipt", receiptPath, "--profile", profile],
      { stdio: ["ignore", "ignore", "inherit"] },
    )
    const bytes = new Uint8Array(readFileSync(output))
    return {
      bytes,
      receipt: preparingRuntime().prepared.parsePreparedReceipt(
        JSON.parse(readFileSync(receiptPath, "utf8")),
      ),
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

export const { programProfile, preparedInstrumentationImports, wafflifyPreparation } =
  preparationContract(preparingRuntime, processProgram)

/** The instrumentation imports of the program a prepared derivation records. */
export function preparedImportsOf(derivation: unknown): string[] {
  return preparedInstrumentationImports(preparedReceiptOf(derivation).profile)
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
