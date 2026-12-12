import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import {
  programOptimizationEnvironment,
  programOptimizationFlags,
  programOptimizationPolicy,
  programOptimizer,
  verifyCommandTables,
} from "./program-optimize.ts"
import {
  programFunctionLayout,
  programSymbolsExtractorSha256,
  programSymbolsOperation,
  validateProgramSymbols,
  type ProgramFunctionLayout,
  type ProgramIdentity,
} from "./program-symbols.ts"

export type { ProgramIdentity }

/** The record of a step the build adds after name stripping. */
export interface ProgramStepOperation {
  readonly operation: string
  readonly input: ProgramIdentity
  readonly output: ProgramIdentity
}

/**
 * A build step after name stripping, supplied by the caller: `stageProgram` runs it on the
 * stripped bytes and records its operation last, and `validateProgramDerivation` requires exactly
 * that operation and checks it with `validate`. A derivation without the step ends at the strip.
 */
export interface ProgramPreparation<Operation extends ProgramStepOperation = ProgramStepOperation> {
  /** The operation name the step records and the validator requires. */
  readonly kind: Operation["operation"]
  prepare(stripped: Uint8Array): { readonly bytes: Uint8Array; readonly operation: Operation }
  /** Checks a recorded operation against the final bytes, after its input and output identities
   * are linked to the strip and the final bytes, and returns the stripped program's function
   * layout, which symbol sidecars name. */
  validate(operation: Record<string, unknown>, finalBytes: Uint8Array): ProgramFunctionLayout
  /** A generated text file published beside each program, such as a module that imports the
   * step's record. */
  readonly companion?: {
    readonly suffix: string
    render(base: string, operation: Operation): string
  }
}

export const programBytesIdentity = (bytes: Uint8Array) => ({
  bytes: bytes.byteLength,
  sha256: createHash("sha256").update(bytes).digest("hex"),
})

export function transformationSourceIdentity() {
  const hash = (path: string) =>
    programBytesIdentity(readFileSync(new URL(path, import.meta.url))).sha256
  return {
    buildToolsSha256: hash("./program-build-tools.ts"),
    optimizerSourceSha256: hash("./program-optimize.ts"),
  }
}

export function transformationProvenance() {
  const packaged = new URL("./program-transformer.json", import.meta.url)
  if (existsSync(packaged) || new URL(".", import.meta.url).href.endsWith("/tooling/program/")) {
    const provenance = record(JSON.parse(readFileSync(packaged, "utf8")))
    assert.ok(typeof provenance.commit === "string")
    assert.match(provenance.commit, /^[a-f0-9]{40}$/)
    const sources = transformationSourceIdentity()
    assert.equal(digest(provenance.buildToolsSha256), sources.buildToolsSha256)
    assert.equal(digest(provenance.optimizerSourceSha256), sources.optimizerSourceSha256)
    return { commit: provenance.commit, ...sources }
  }
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: new URL("..", import.meta.url),
    encoding: "utf8",
  }).trim()
  assert.match(commit, /^[a-f0-9]{40}$/)
  return { commit, ...transformationSourceIdentity() }
}

function record(input: unknown): Record<string, unknown> {
  assert.ok(
    input !== null && typeof input === "object" && !Array.isArray(input),
    "Expected derivation object",
  )
  return Object.fromEntries(Object.entries(input))
}

function digest(input: unknown) {
  assert.ok(typeof input === "string" && /^[a-f0-9]{64}$/.test(input), "Invalid derivation digest")
  return input
}

function identity(input: unknown) {
  const value = record(input)
  assert.ok(
    typeof value.bytes === "number" &&
      Number.isInteger(value.bytes) &&
      value.bytes >= 8 &&
      value.bytes <= 0xffff_ffff,
    "Invalid Wasm derivation size",
  )
  return { bytes: value.bytes, sha256: digest(value.sha256) }
}

function fileIdentity(input: unknown) {
  const value = record(input)
  assert.ok(
    typeof value.bytes === "number" &&
      Number.isInteger(value.bytes) &&
      value.bytes > 0 &&
      value.bytes <= 0xffff_ffff,
    "Invalid derivation file size",
  )
  return { bytes: value.bytes, sha256: digest(value.sha256) }
}

export function validateProgramDerivation(
  input: unknown,
  finalBytes: Uint8Array,
  producerBytes?: Uint8Array,
  symbolBytes?: Uint8Array,
  preparation?: ProgramPreparation,
): void {
  const receipt = record(input)
  assert.equal(
    receipt.operation,
    "optimize-and-strip-program",
    "Unexpected program derivation operation",
  )
  const original = identity(receipt.input)
  const final = identity(receipt.output)
  assert.deepEqual(final, programBytesIdentity(finalBytes), "Final program derivation identity")
  const transformer = record(receipt.transformer)
  assert.ok(
    typeof transformer.commit === "string" && /^[a-f0-9]{40}$/.test(transformer.commit),
    "Invalid transformer commit",
  )
  const sources = transformationSourceIdentity()
  assert.equal(
    digest(transformer.buildToolsSha256),
    sources.buildToolsSha256,
    "Program staging source changed",
  )
  assert.equal(
    digest(transformer.optimizerSourceSha256),
    sources.optimizerSourceSha256,
    "Optimizer source changed",
  )
  assert.ok(Array.isArray(receipt.operations), "Expected a derivation operation chain")
  const operations: unknown[] = receipt.operations
  assert.equal(
    operations.length,
    preparation ? 3 : 2,
    preparation
      ? `Expected optimize, strip, then ${preparation.kind} chain`
      : "Expected optimize then strip chain",
  )
  const optimized = record(operations[0])
  assert.equal(optimized.format, 1)
  assert.equal(optimized.stage, "wasm-opt-before-name-strip")
  assert.deepEqual(identity(optimized.input), original, "Optimizer input differs from original")
  const tool = record(optimized.optimizer)
  assert.deepEqual(
    tool,
    {
      policy: programOptimizationPolicy,
      version: programOptimizer.version,
      sha256: programOptimizer.linuxX64Sha256,
      flags: Array.from(programOptimizationFlags),
      environment: programOptimizationEnvironment,
    },
    "Unpinned optimizer policy",
  )
  const stripped = record(operations[1])
  assert.equal(stripped.operation, "strip-wasm-name-sections")
  assert.deepEqual(
    identity(optimized.output),
    identity(stripped.input),
    "Optimizer/strip chain differs",
  )
  const finalLayout = programFunctionLayout(finalBytes)
  verifyCommandTables(finalBytes, finalLayout.module)
  const layout = preparation
    ? validateStep(preparation, record(operations[2]), identity(stripped.output), finalBytes)
    : strippedLayout(identity(stripped.output), final, finalLayout)
  validateProducer(receipt, optimized, original, producerBytes)
  validateSymbols(
    receipt.symbols,
    identity(optimized.output),
    identity(stripped.output),
    layout,
    symbolBytes,
  )
}

/** Without a step, the stripped bytes are the final bytes. */
function strippedLayout(
  stripped: ProgramIdentity,
  final: ProgramIdentity,
  layout: ProgramFunctionLayout,
): ProgramFunctionLayout {
  assert.deepEqual(stripped, final, "Strip/final chain differs")
  return layout
}

/** The step's input is the strip's output and its output is the final bytes. */
function validateStep(
  preparation: ProgramPreparation,
  step: Record<string, unknown>,
  stripped: ProgramIdentity,
  finalBytes: Uint8Array,
): ProgramFunctionLayout {
  assert.equal(step.operation, preparation.kind, `Expected a ${preparation.kind} operation`)
  assert.deepEqual(identity(step.input), stripped, `Strip/${preparation.kind} chain differs`)
  assert.deepEqual(
    identity(step.output),
    programBytesIdentity(finalBytes),
    `${preparation.kind}/final chain differs`,
  )
  return preparation.validate(step, finalBytes)
}

/** An opted-in receipt binds the sidecar read from the optimizer's named output to the stripped
 * bytes and their function layout. */
function validateSymbols(
  input: unknown,
  named: ProgramIdentity,
  stripped: ProgramIdentity,
  layout: ProgramFunctionLayout,
  symbolBytes?: Uint8Array,
) {
  if (input === undefined) {
    assert.equal(symbolBytes, undefined, "Program symbols are not declared by the derivation")
    return
  }
  assert.ok(symbolBytes !== undefined, "Missing declared program symbols")
  const symbols = record(input)
  assert.deepEqual(
    Object.keys(symbols),
    ["operation", "extractorSha256", "input", "output"],
    "Unexpected program symbols receipt fields",
  )
  assert.equal(symbols.operation, programSymbolsOperation, "Unexpected program symbols operation")
  assert.equal(
    digest(symbols.extractorSha256),
    programSymbolsExtractorSha256(),
    "Program symbols extractor changed",
  )
  assert.deepEqual(identity(symbols.input), named, "Program symbols input differs from optimizer")
  assert.deepEqual(
    fileIdentity(symbols.output),
    programBytesIdentity(symbolBytes),
    "Program symbols identity",
  )
  validateProgramSymbols(symbolBytes, stripped, layout, named)
}

function validateProducer(
  receipt: Record<string, unknown>,
  optimized: Record<string, unknown>,
  original: ReturnType<typeof identity>,
  producerBytes?: Uint8Array,
) {
  if (producerBytes === undefined) {
    assert.equal(receipt.producerReceiptSha256, undefined, "Unexpected producer receipt")
    assert.equal(optimized.producerReceipt, null, "Missing original producer receipt bytes")
    return
  }
  const actual = programBytesIdentity(producerBytes)
  assert.equal(
    digest(receipt.producerReceiptSha256),
    actual.sha256,
    "Original producer receipt hash",
  )
  assert.deepEqual(
    fileIdentity(optimized.producerReceipt),
    actual,
    "Optimizer producer receipt identity",
  )
  const producer = record(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(producerBytes)),
  )
  const assets = record(producer.assets)
  assert.equal(digest(assets["python.wasm"]), original.sha256, "Original Python interpreter hash")
  if (producer.interpreterBytes !== undefined)
    assert.equal(producer.interpreterBytes, original.bytes, "Original Python interpreter size")
}
