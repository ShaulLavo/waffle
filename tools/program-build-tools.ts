// Extracted from bash-web 9ef027d7's wasi-build.ts and verify-wasi-guests.ts.
// Family recipes own their sources, patches, packaging and notices.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { basename, dirname, resolve } from "node:path"
import { assertSeparateSource, optimizeProgram, verifyCommandTables } from "./program-optimize.ts"
import {
  WASM_MEMORY_NAME,
  WasiThreads,
  WasmImportKind,
  WasmImportModule,
  WasmJsKind,
  WasmSection,
} from "./wasm-format.ts"
import {
  programBytesIdentity,
  transformationProvenance,
  validateProgramDerivation,
  type ProgramPreparation,
  type ProgramStepOperation,
} from "./program-derivation.ts"
import {
  programSymbols,
  programSymbolsExtractorSha256,
  programSymbolsOperation,
  programSymbolsReference,
} from "./program-symbols.ts"
import {
  preparationContract,
  type PreparationRuntime,
  type ProcessProgram,
} from "./program-preparation.ts"
import { verifyForkProfile, type ForkProfileVerification } from "./program-fork-verifier.ts"
import {
  assertWasiSdkMatchesPin,
  DEFAULT_WASI_TARGET,
  hasSysrootOutputs,
  parseWasiTarget,
  readWasiLibcPin,
  WASI_THREADS_TARGET,
  wasiSysrootOutputs,
  type WasiLibcPin,
  type WasiTarget,
} from "./wasi-libc-install.ts"
export { validateProgramDerivation, type ProgramPreparation }
export type { WafflifyProcessOperation } from "./program-preparation.ts"
export type { ForkProfileVerification, WasiLibcPin, WasiTarget }
export { hasSysrootOutputs, readWasiLibcPin, wasiSysrootOutputs }
import { fileURLToPath } from "node:url"
import {
  brotliCompressSync,
  brotliDecompressSync,
  constants as zlibConstants,
  gunzipSync,
  gzipSync,
} from "node:zlib"

type Environment = NodeJS.ProcessEnv
const helper = fileURLToPath(import.meta.url)
/** The target Waffle programs build for unless a recipe names the threads sysroot. */
export const wasiTarget = DEFAULT_WASI_TARGET
export { WASI_THREADS_TARGET }

/** Default program limit. A threaded recipe can require a lower maximum. */
export const PROGRAM_MAX_MEMORY_BYTES = 268_435_456
const WASM_PAGE_BYTES = 65_536
const PROGRAM_MAX_MEMORY_PAGES = PROGRAM_MAX_MEMORY_BYTES / WASM_PAGE_BYTES

/** Limits flag bits of a memory type: core's maximum bit and the threads proposal's shared bit. */
const MemoryLimitsFlag = { HasMaximum: 1, Shared: 2 } as const

export interface WasiBuildRecipe {
  /** Shared workspace root, used for the common sysroot cache and build subprocess. */
  readonly root: string
  /** Waffle source package containing the pinned libc builder and scanner patch. */
  readonly waffle: string
  /** Optional explicit sysroot destination override (still verified and published atomically). */
  readonly sysroot?: string
  readonly env?: Environment
  /** The pinned sysroot to use; defaults to {@link wasiTarget}. */
  readonly target?: WasiTarget
}

export interface WasiBuildOptions {
  /** Link Waffle's shared Preview 1 command-cwd startup object (`waffle-command-cwd.o`). */
  readonly commandCwd?: boolean
  /** Opt into Waffle's Phase 1 C fork-to-exec profile (`-D_WAFFLE_FORK_PROFILE`, `waffle-process.o`, `waffle-fork.o`). */
  readonly forkProfile?: boolean
  /** Link Waffle's opt-in POSIX sockets object (`waffle-sockets.o`) over `runtime_net`. */
  readonly sockets?: boolean
}

export const VerificationMode = { Shared: "shared", None: "none", Signals: "signals" } as const

export type CommandCwdVerification = typeof VerificationMode.Shared | typeof VerificationMode.None

export type RuntimeProcVerification = typeof VerificationMode.None | typeof VerificationMode.Signals

export type RuntimeNetVerification = typeof VerificationMode.None

export interface WasiGuestVerification {
  readonly sdk?: string
  /** Rust module prefix, for example `waffle_program_support::runtime::wasi`. */
  readonly filesystemAdapter?: string
  /**
   * Verify Waffle's shared Preview 1 command-cwd startup in the final linked binary:
   * - `"shared"`: `_start` must run shared `runtime_proc.cwd` startup before constructors.
   * - `"none"`: the binary must import neither `runtime_proc.cwd` nor any `runtime_fs` import of
   *   Waffle's libc profile ({@link waffleLibcProfileImports}).
   */
  readonly commandCwd?: CommandCwdVerification
  /**
   * The triple the guest was linked for; defaults to {@link wasiTarget}. A `wasm32-wasip1` guest
   * defines its one unshared capped memory. A `wasm32-wasip1-threads` guest imports one shared
   * capped `env.memory`, defines none, imports `wasi.thread-spawn` and exports `wasi_thread_start`.
   */
  readonly target?: WasiTarget
  /** Exact maximum on imported shared memory, in Wasm pages. Defaults to the program ceiling. */
  readonly threadMaximumPages?: number
  /**
   * Function imports, as `module.name`, that the artifact's contract needs in the final link.
   * The linker strips hooks a program never calls, so only the artifact can say which must stay.
   */
  readonly requiredImports?: readonly string[]
  /**
   * Verify the guest's `runtime_proc` imports in the final linked binary:
   * - `"none"`: no `runtime_proc` import at all and no `__waffle_abort`, so the guest still runs
   *   on a stock WASI host and `abort()` stays a trap.
   * - `"signals"`: `abort()` reaches `__waffle_abort`, which imports `runtime_proc.signal`. A
   *   Waffle command link (`waffle-command-cwd.o`) or any libc signal call
   *   resolves it. `commandCwd: "shared"` implies this check whenever `abort` is linked.
   */
  readonly runtimeProc?: RuntimeProcVerification
  /**
   * Verify the guest's `runtime_net` imports in the final linked binary:
   * - `"none"`: no `runtime_net` import at all, so stock-WASI controls stay free of Waffle's
   *   opt-in socket surface.
   */
  readonly runtimeNet?: RuntimeNetVerification
  /**
   * Layer 3 verification for Waffle's opt-in C fork-to-exec profile:
   * - `"required"`: module imports `runtime_proc.fork_{begin,restore,exit}`, uses standard
   *   exnref exception handling (tag present, zero legacy EH opcodes), keeps `__stack_pointer`
   *   as the sole mutable global with no passive data segments or table mutations, and its
   *   landing path reads nothing from a frame allocated after the snapshot.
   * - `"none"`: module imports none of `runtime_proc.fork_{begin,restore,exit}`.
   */
  readonly forkProfile?: ForkProfileVerification
}

export const wasiLibcBuildInputs = ["scripts/build-wasi-libc.sh", "scripts/wasi-libc.json"] as const

/**
 * setjmp/longjmp as Wasm exceptions in the exnref encoding, the only one Waffle's rewriter
 * accepts. wasi-sdk's `-wasm-enable-sjlj` alone emits legacy exception handling, which Waffle
 * refuses at load with ENOEXEC.
 */
export const wasiSjljCompileFlags = [
  "-mllvm",
  "-wasm-enable-sjlj",
  "-mllvm",
  "-wasm-use-legacy-eh=false",
] as const

/** The same backend options for code that LTO generates at link time, and libc's setjmp. */
export const wasiSjljLinkFlags = [
  "-Wl,-mllvm,-wasm-enable-sjlj",
  "-Wl,-mllvm,-wasm-use-legacy-eh=false",
  "-lsetjmp",
] as const

function recipeEnvironment(recipe: WasiBuildRecipe): Environment {
  return recipe.env ?? process.env
}

export function wasiBuildConfiguration(recipe: WasiBuildRecipe, options: WasiBuildOptions = {}) {
  const root = resolve(recipe.root)
  const waffle = resolve(recipe.waffle)
  const env = recipeEnvironment(recipe)
  const target = recipe.target ?? wasiTarget
  const pin = readWasiLibcPin(waffle)
  const sdk = resolve(env.WASI_SDK_PATH ?? "/work/cache/wasi-sdk-34.0-x86_64-linux")
  const version = assertWasiSdkMatchesPin(sdk, pin)
  const builder = resolve(waffle, "scripts/build-wasi-libc.sh")
  const pinPath = resolve(waffle, "scripts/wasi-libc.json")
  const identity = createHash("sha256")
    .update(sdk)
    .update(version)
    .update(readFileSync(builder))
    .update(readFileSync(pinPath))
    .update(target)
    .digest("hex")
  const sysroot = recipe.sysroot
    ? resolve(recipe.sysroot)
    : resolve(root, ".build/wasi-libc", identity, "sysroot")
  const directory = dirname(sysroot)
  const linker = resolve(sdk, "bin/clang")
  const commandCwdObject = resolve(sysroot, "lib", target, "waffle-command-cwd.o")
  const processObject = resolve(sysroot, "lib", target, "waffle-process.o")
  const forkObject = resolve(sysroot, "lib", target, "waffle-fork.o")
  const socketsObject = resolve(sysroot, "lib", target, "waffle-sockets.o")
  const cFlags: readonly string[] = options.forkProfile
    ? (wasiSjljCompileFlags as readonly string[]).concat("-D_WAFFLE_FORK_PROFILE")
    : wasiSjljCompileFlags
  const cLinkFlags = (options.commandCwd ? [commandCwdObject] : [])
    .concat(options.forkProfile ? [processObject, forkObject] : [])
    .concat(options.sockets ? [socketsObject] : [])
    .concat(wasiSjljLinkFlags)
  const rustflags = [
    "-C",
    "link-self-contained=no",
    "-C",
    "linker-flavor=gcc",
    "-C",
    `linker=${linker}`,
    "-C",
    `link-arg=--target=${target}`,
    "-C",
    `link-arg=--sysroot=${sysroot}`,
    "-C",
    `link-arg=-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`,
  ]
    .concat(options.commandCwd ? ["-C", `link-arg=${commandCwdObject}`] : [])
    .concat(options.sockets ? ["-C", `link-arg=${socketsObject}`] : [])
    .concat(wasiSjljLinkFlags.flatMap((flag) => ["-C", `link-arg=${flag}`]))
  return {
    target,
    sdk,
    builder,
    directory,
    sysroot,
    linker,
    commandCwdObject,
    processObject,
    forkObject,
    socketsObject,
    cFlags,
    cLinkFlags,
    rustflags,
    identity,
  }
}

function resolvePhysicalPath(target: string): string {
  let current = resolve(target)
  const trailing: string[] = []
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) break
    trailing.push(basename(current))
    current = parent
  }
  const base = existsSync(current) ? realpathSync(current) : current
  return trailing.length === 0 ? base : resolve(base, ...trailing.toReversed())
}

function isOwnedStagingName(entry: string, prefix: string): boolean {
  if (!entry.startsWith(prefix)) return false
  const suffix = entry.slice(prefix.length)
  const stem = suffix.endsWith(".lock") ? suffix.slice(0, -".lock".length) : suffix
  return /^waffle-\d+$/.test(stem)
}

function isStagingLockFree(lockPath: string): boolean {
  if (!existsSync(lockPath)) return true
  const probe = spawnSync("flock", ["-n", lockPath, "true"], { stdio: "ignore" })
  return probe.status === 0
}

function cleanStagingEntry(cacheDir: string, entry: string): void {
  if (entry.endsWith(".lock")) {
    const lockPath = resolve(cacheDir, entry)
    const dirPath = lockPath.slice(0, -".lock".length)
    if (!existsSync(dirPath) && isStagingLockFree(lockPath)) rmSync(lockPath, { force: true })
    return
  }
  const stagingPath = resolve(cacheDir, entry)
  const lockPath = `${stagingPath}.lock`
  if (!isStagingLockFree(lockPath)) return
  rmSync(stagingPath, { recursive: true, force: true })
  rmSync(lockPath, { force: true })
}

function cleanStaleStaging(cacheDir: string, prefix: string): void {
  if (!existsSync(cacheDir)) return
  for (const entry of readdirSync(cacheDir)) {
    if (!isOwnedStagingName(entry, prefix)) continue
    cleanStagingEntry(cacheDir, entry)
  }
}

function verifyAdjacentReceiptIfPresent(sysroot: string, identity: string): boolean {
  const adjacentReceipt = resolve(dirname(sysroot), "recipe.sha256")
  if (!existsSync(adjacentReceipt)) return false
  if (readFileSync(adjacentReceipt, "utf8") !== identity) {
    throw new Error(`Incomplete patched libc cache: ${sysroot}`)
  }
  return true
}

function verifyOverrideSysroot(sysroot: string, identity: string, target: WasiTarget): void {
  const innerReceipt = resolve(sysroot, "recipe.sha256")
  const hasInner = existsSync(innerReceipt)
  const hasAdjacent = verifyAdjacentReceiptIfPresent(sysroot, identity)
  if (!hasInner && !hasAdjacent) {
    throw new Error(`Unverified patched libc output: ${sysroot}`)
  }
  if (hasInner && readFileSync(innerReceipt, "utf8") !== identity) {
    throw new Error(`Incomplete patched libc cache: ${sysroot}`)
  }
  if (!hasSysrootOutputs(sysroot, target)) {
    throw new Error(`Incomplete patched libc cache: ${sysroot}`)
  }
}

function usesCanonicalLayout(recipe: WasiBuildRecipe): boolean {
  if (recipe.sysroot === undefined) return true
  const canonical = wasiBuildConfiguration({
    root: recipe.root,
    waffle: recipe.waffle,
    env: recipe.env,
    target: recipe.target,
  }).sysroot
  return resolvePhysicalPath(recipe.sysroot) === resolvePhysicalPath(canonical)
}

function buildIntoStaging(
  root: string,
  env: Environment,
  config: ReturnType<typeof wasiBuildConfiguration>,
  stagingLock: string,
  stagingSysroot: string,
  finalSysroot: string,
): void {
  execFileSync(
    "flock",
    [stagingLock, "bash", config.builder, "--target", config.target, stagingSysroot],
    { cwd: root, env: { ...env, WASI_SDK_PATH: config.sdk }, stdio: "inherit" },
  )
  if (!hasSysrootOutputs(stagingSysroot, config.target)) {
    throw new Error(`Waffle did not produce patched WASI libc outputs: ${finalSysroot}`)
  }
}

function prepareOverrideSysroot(
  root: string,
  env: Environment,
  config: ReturnType<typeof wasiBuildConfiguration>,
): void {
  const parentDir = dirname(config.sysroot)
  const prefix = `${basename(config.sysroot)}.staging.`
  if (existsSync(config.sysroot)) {
    verifyOverrideSysroot(config.sysroot, config.identity, config.target)
    cleanStaleStaging(parentDir, prefix)
    return
  }
  // Reject a mismatched adjacent receipt before building, matching the warm verification contract.
  verifyAdjacentReceiptIfPresent(config.sysroot, config.identity)
  mkdirSync(parentDir, { recursive: true })
  cleanStaleStaging(parentDir, prefix)
  const stagingSysroot = resolve(parentDir, `${prefix}waffle-${process.pid}`)
  const stagingLock = `${stagingSysroot}.lock`
  try {
    buildIntoStaging(root, env, config, stagingLock, stagingSysroot, config.sysroot)
    writeFileSync(resolve(stagingSysroot, "recipe.sha256"), config.identity)
    renameSync(stagingSysroot, config.sysroot)
  } finally {
    rmSync(stagingSysroot, { recursive: true, force: true })
    rmSync(stagingLock, { force: true })
  }
}

function prepareSysroot(recipe: WasiBuildRecipe) {
  const root = resolve(recipe.root)
  const env = recipeEnvironment(recipe)
  const canonical = usesCanonicalLayout(recipe)
  const config = wasiBuildConfiguration(
    canonical
      ? { root: recipe.root, waffle: recipe.waffle, env: recipe.env, target: recipe.target }
      : recipe,
  )
  if (!canonical) {
    prepareOverrideSysroot(root, env, config)
    return
  }
  const cacheDir = dirname(config.directory)
  const stagingPrefix = `${config.identity}.staging.`
  const receipt = resolve(config.directory, "recipe.sha256")
  if (existsSync(receipt)) {
    if (
      readFileSync(receipt, "utf8") !== config.identity ||
      !hasSysrootOutputs(config.sysroot, config.target)
    ) {
      throw new Error(`Incomplete patched libc cache: ${config.directory}`)
    }
    cleanStaleStaging(cacheDir, stagingPrefix)
    return
  }
  // An output without our success receipt is never silently accepted or deleted.
  if (existsSync(config.sysroot) || existsSync(config.directory)) {
    throw new Error(`Unverified patched libc output: ${config.sysroot}`)
  }
  mkdirSync(cacheDir, { recursive: true })
  cleanStaleStaging(cacheDir, stagingPrefix)
  const stagingDir = resolve(cacheDir, `${stagingPrefix}waffle-${process.pid}`)
  const stagingLock = `${stagingDir}.lock`
  const stagingSysroot = resolve(stagingDir, "sysroot")
  try {
    mkdirSync(stagingDir, { recursive: true })
    buildIntoStaging(root, env, config, stagingLock, stagingSysroot, config.sysroot)
    writeFileSync(resolve(stagingDir, "recipe.sha256"), config.identity)
    renameSync(stagingDir, config.directory)
  } finally {
    rmSync(stagingDir, { recursive: true, force: true })
    rmSync(stagingLock, { force: true })
  }
}

export function wasiSysrootCommand(recipe: WasiBuildRecipe): [string, string[]] {
  const root = resolve(recipe.root)
  const target = ["--target", recipe.target ?? wasiTarget]
  if (!usesCanonicalLayout(recipe)) {
    const sysroot = resolve(recipe.sysroot!)
    const parent = dirname(sysroot)
    mkdirSync(parent, { recursive: true })
    return [
      "flock",
      [
        resolve(parent, `${basename(sysroot)}.build.lock`),
        process.execPath,
        helper,
        "--prepare",
      ].concat(target, [root, resolve(recipe.waffle), sysroot]),
    ]
  }
  const cache = resolve(root, ".build/wasi-libc")
  mkdirSync(cache, { recursive: true })
  // Waffle requires a fresh output. flock serializes independent Cargo callers too;
  // the kernel releases ownership on interruption, without stale lock recovery.
  return [
    "flock",
    [resolve(cache, "build.lock"), process.execPath, helper, "--prepare"].concat(target, [
      root,
      resolve(recipe.waffle),
    ]),
  ]
}

export function wasiBuildEnvironment(
  recipe: WasiBuildRecipe,
  targetDirectory: string,
  options: WasiBuildOptions = {},
): Environment {
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args, {
    cwd: resolve(recipe.root),
    env: recipeEnvironment(recipe),
    stdio: "inherit",
  })
  return wasiCargoEnvironment(recipe, targetDirectory, options)
}

// Split from preparation so an async process-group supervisor owns the libc build
// as well as Cargo, including cancellation before Cargo starts.
export function wasiCargoEnvironment(
  recipe: WasiBuildRecipe,
  targetDirectory: string,
  options: WasiBuildOptions = {},
): Environment {
  return cargoCommandEnvironment(
    recipeEnvironment(recipe),
    resolve(recipe.root, targetDirectory),
    wasiBuildConfiguration(recipe, options),
  )
}

/** Scope the driver and C build flags to the guest even when Rust and Clang use different triples. */
export function cargoCommandEnvironment(
  env: Environment,
  targetDirectory: string,
  config: ReturnType<typeof wasiBuildConfiguration>,
  rustTarget: string = config.target,
): Environment {
  const names = cargoTargetVariables(rustTarget)
  const result: Environment = {
    ...env,
    WASI_SDK_PATH: config.sdk,
    CARGO_TARGET_DIR: targetDirectory,
    [names.linker]: config.linker,
    // This takes precedence over RUSTFLAGS and target config. Both native and
    // archived-source callers must receive exactly the same final link recipe.
    CARGO_ENCODED_RUSTFLAGS: config.rustflags.join("\x1f"),
    [names.cc]: config.linker,
    [names.cflags]: [`--target=${config.target}`, `--sysroot=${config.sysroot}`]
      .concat(config.cFlags)
      .join(" "),
  }
  if (rustTarget !== config.target) result[names.ar] = resolve(config.sdk, "bin/llvm-ar")
  delete result.RUSTFLAGS
  delete result[names.rustflags]
  return result
}

/** Cargo's and the `cc` crate's per-target variable names for a Rust target name. */
export function cargoTargetVariables(target: string) {
  const cargo = target.toUpperCase().replaceAll("-", "_")
  const cc = target.replaceAll("-", "_")
  return {
    linker: `CARGO_TARGET_${cargo}_LINKER`,
    rustflags: `CARGO_TARGET_${cargo}_RUSTFLAGS`,
    ar: `AR_${cc}`,
    cc: `CC_${cc}`,
    cflags: `CFLAGS_${cc}`,
  } as const
}

class Reader {
  offset = 0
  readonly bytes: Uint8Array
  constructor(bytes: Uint8Array) {
    this.bytes = bytes
  }
  integer() {
    let value = 0
    let shift = 0
    for (;;) {
      const byte = this.bytes[this.offset++]
      assert.ok(byte !== undefined, "truncated Wasm integer")
      value += (byte & 127) * 2 ** shift
      assert.ok(value <= 0xffff_ffff, "oversized Wasm integer")
      if (!(byte & 128)) return value
      shift += 7
      assert.ok(shift < 35, "oversized Wasm integer")
    }
  }
  slice(length: number) {
    const start = this.offset
    this.offset += length
    assert.ok(this.offset <= this.bytes.length, "truncated Wasm section")
    return this.bytes.subarray(start, this.offset)
  }
}

const customSectionDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/** Remove only complete `name` custom sections, retaining every other encoded byte. */
export function stripWasmNames(bytes: Uint8Array): Uint8Array {
  return separateWasmNames(bytes).stripped
}

export function separateWasmNames(bytes: Uint8Array) {
  const reader = new Reader(bytes)
  const header = reader.slice(8)
  assert.ok(
    Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0).every((byte, index) => header[index] === byte),
    "expected a Wasm module header",
  )
  const retained = [bytes.subarray(0, 8)]
  let nameOffset: number | undefined
  while (reader.offset < bytes.length) {
    const start = reader.offset
    const kind = reader.slice(1)[0]
    const section = new Reader(reader.slice(reader.integer()))
    const name = kind === 0 ? section.slice(section.integer()) : undefined
    if (name && customSectionDecoder.decode(name) === "name") {
      nameOffset ??= start
      continue
    }
    retained.push(bytes.subarray(start, reader.offset))
  }
  const stripped = nameOffset === undefined ? bytes : Buffer.concat(retained)
  return { stripped, nameOffset }
}

/**
 * Resolve the runtime's own modules beside its selected entry (Bun source or Node dist).
 * The explicit load keeps imports and unprepared staging free of compiler work.
 */
export async function loadWafflifyPreparation() {
  const runtime = createRequire(import.meta.resolve("@waffle-os/runtime"))
  const { loadWafflify }: { loadWafflify(): Promise<ProcessProgram> } =
    runtime("./interrupt/wafflify.js")
  const process = await loadWafflify()
  const source: PreparationRuntime = {
    format: runtime("./memory/wasm-format.js"),
    profiles: runtime("./core/interrupt-profile.js"),
    declarations: runtime("./memory/declarations.js"),
    prepared: runtime("./interrupt/prepared.js"),
    rewriter: runtime("./interrupt/rewriter-internal.js"),
  }
  return preparationContract(() => source, process).wafflifyPreparation
}

export interface StageProgramOptions {
  readonly optimizerExecutable?: string
  /** Also publish `<name>-symbols.json` and its `<name>-symbols.ts` reference module. */
  readonly emitSymbols?: boolean
  /** A step after name stripping whose output is published instead of the stripped bytes. */
  readonly prepare?: ProgramPreparation
}

/** The files `stageProgram` publishes for `<base>.wasm` under these options, the program
 * included. tools/program-wafflify.test.ts checks the list against what staging writes. */
export function stagedProgramFiles(
  base: string,
  options: Pick<StageProgramOptions, "emitSymbols" | "prepare"> = {},
): readonly string[] {
  const symbols = options.emitSymbols ? [`${base}-symbols.json`, `${base}-symbols.ts`] : []
  const companion = options.prepare?.companion
  return [`${base}.wasm`, `${base}.wasm.gz`, `${base}.wasm.br`, `${base}-program.json`].concat(
    symbols,
    companion ? [`${base}${companion.suffix}`] : [],
  )
}

type BytesIdentity = ReturnType<typeof programBytesIdentity>

interface SymbolsReceipt {
  readonly symbols?: {
    readonly operation: typeof programSymbolsOperation
    readonly extractorSha256: string
    readonly input: BytesIdentity
    readonly output: BytesIdentity
  }
}

function symbolsReceipt(named: BytesIdentity, sidecar?: Uint8Array): SymbolsReceipt {
  if (sidecar === undefined) return {}
  return {
    symbols: {
      operation: programSymbolsOperation,
      extractorSha256: programSymbolsExtractorSha256(),
      input: named,
      output: programBytesIdentity(sidecar),
    },
  }
}

export function stageProgram(
  source: string,
  destination: string | readonly string[],
  verification: WasiGuestVerification = {},
  producerReceipt?: string,
  options: StageProgramOptions = {},
) {
  const destinations = typeof destination === "string" ? [destination] : destination
  for (const path of destinations) assertSeparateSource(realpathSync(source), resolve(path))
  const first = destinations[0]
  assert.ok(first, "Missing program staging destination")
  const scratch = mkdtempSync(resolve(dirname(first), ".program-stage-"))
  try {
    const candidate = resolve(scratch, "named.wasm")
    const verify = (path: string) => verifyWasiGuest(path, verification)
    const optimization = optimizeProgram(
      {
        source,
        destination: candidate,
        producerReceipt,
        ...(verification.commandCwd === VerificationMode.Shared ? { verifyInput: verify } : {}),
        verify,
      },
      { executable: options.optimizerExecutable },
    )
    const named = readFileSync(candidate)
    const stripped = stripWasmNames(named)
    // Names exist only in the candidate deleted below, so the sidecar is read here or never.
    const symbols = options.emitSymbols ? programSymbols(named, stripped) : undefined
    const step = options.prepare?.prepare(stripped)
    const bytes = step?.bytes ?? stripped
    const output = programBytesIdentity(bytes)
    const receipt = {
      operation: "optimize-and-strip-program",
      transformer: transformationProvenance(),
      ...(producerReceipt === undefined
        ? {}
        : { producerReceiptSha256: programBytesIdentity(readFileSync(producerReceipt)).sha256 }),
      input: optimization.input,
      operations: [
        optimization,
        {
          operation: "strip-wasm-name-sections",
          input: optimization.output,
          output: programBytesIdentity(stripped),
        },
        ...(step ? [step.operation] : []),
      ],
      output,
      ...symbolsReceipt(optimization.output, symbols),
    }
    validateProgramDerivation(
      receipt,
      bytes,
      producerReceipt === undefined ? undefined : readFileSync(producerReceipt),
      symbols,
      options.prepare,
    )
    const outputs = {
      ...compressedProgramOutputs(bytes),
      symbols,
      companion: step && companionOutput(options.prepare, step.operation),
    }
    const namedDirectory = process.env.WAFFLE_NAMED_PROGRAMS_DIR
    if (namedDirectory) {
      const filename = `${basename(first, ".wasm")}-named.wasm`
      writeFileSync(resolve(namedDirectory, filename), named, { flag: "wx" })
    }
    for (const path of destinations) publishProgram(path, outputs, receipt)
    return receipt
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function compressedProgramOutputs(bytes: Uint8Array) {
  const gzip = gzipSync(bytes, { level: 9 })
  const brotli = brotliCompressSync(bytes, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
  })
  assert.ok(gunzipSync(gzip).equals(bytes), "Gzip program readback differs from final bytes")
  assert.ok(
    brotliDecompressSync(brotli).equals(bytes),
    "Brotli program readback differs from final bytes",
  )
  return { bytes, gzip, brotli }
}

/** Write or remove the sidecar pair, so a program that stops opting in leaves none behind. */
function publishSymbols(scratch: string, destination: string, symbols?: Uint8Array) {
  const base = basename(destination, ".wasm")
  const sidecar = resolve(dirname(destination), `${base}-symbols.json`)
  const reference = resolve(dirname(destination), `${base}-symbols.ts`)
  if (symbols === undefined) {
    rmSync(reference, { force: true })
    rmSync(sidecar, { force: true })
    return
  }
  const staged = resolve(scratch, "program-symbols.json")
  const module = resolve(scratch, "program-symbols.ts")
  writeFileSync(staged, symbols)
  writeFileSync(module, programSymbolsReference(base, programBytesIdentity(symbols)))
  renameSync(staged, sidecar)
  renameSync(module, reference)
}

interface CompanionOutput {
  readonly suffix: string
  readonly render: (base: string) => string
}

function companionOutput(
  preparation: ProgramPreparation | undefined,
  operation: ProgramStepOperation,
): CompanionOutput | undefined {
  const companion = preparation?.companion
  if (!companion) return undefined
  return { suffix: companion.suffix, render: (base) => companion.render(base, operation) }
}

/** Writes the step's companion beside the program, named after it. */
function publishCompanion(scratch: string, destination: string, companion?: CompanionOutput) {
  if (!companion) return
  const base = basename(destination, ".wasm")
  const staged = resolve(scratch, "program-companion")
  writeFileSync(staged, companion.render(base))
  renameSync(staged, resolve(dirname(destination), `${base}${companion.suffix}`))
}

function publishProgram(
  destination: string,
  outputs: ReturnType<typeof compressedProgramOutputs> & {
    symbols?: Uint8Array
    companion?: CompanionOutput
  },
  receipt: unknown,
) {
  const scratch = mkdtempSync(resolve(dirname(destination), ".program-publish-"))
  try {
    const binary = resolve(scratch, "program.wasm")
    const gzip = resolve(scratch, "program.wasm.gz")
    const brotli = resolve(scratch, "program.wasm.br")
    const metadata = resolve(scratch, "program.json")
    writeFileSync(binary, outputs.bytes)
    writeFileSync(gzip, outputs.gzip)
    writeFileSync(brotli, outputs.brotli)
    writeFileSync(metadata, JSON.stringify(receipt, null, 2) + "\n")
    publishSymbols(scratch, destination, outputs.symbols)
    publishCompanion(scratch, destination, outputs.companion)
    renameSync(
      metadata,
      resolve(dirname(destination), `${basename(destination, ".wasm")}-program.json`),
    )
    renameSync(gzip, `${destination}.gz`)
    renameSync(brotli, `${destination}.br`)
    renameSync(binary, destination)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function readFunctionNameSubsection(data: Reader, names: Map<string, number>) {
  const count = data.integer()
  for (let index = 0; index < count; index++) {
    const functionIndex = data.integer()
    names.set(new TextDecoder().decode(data.slice(data.integer())), functionIndex)
  }
}

function readNameSection(section: ArrayBuffer, names: Map<string, number>) {
  const reader = new Reader(new Uint8Array(section))
  while (reader.offset < reader.bytes.length) {
    const kind = reader.integer()
    const data = new Reader(reader.slice(reader.integer()))
    if (kind !== 1) continue
    readFunctionNameSubsection(data, names)
  }
}

export function functionNames(module: WebAssembly.Module): Map<string, number> {
  const names = new Map<string, number>()
  for (const section of WebAssembly.Module.customSections(module, "name")) {
    readNameSection(section, names)
  }
  return names
}

// Inspect final guest code, not just imports or compiler command lines. The stock
// scanner imports fdstat too, but never calls it from preopen discovery.
function verifyPatchedScanner(path: string, sdk: string, names: Map<string, number>) {
  const scanner = "__wasilibc_populate_preopens"
  const disassembly = execFileSync(
    resolve(sdk, "bin/llvm-objdump"),
    [`--disassemble-symbols=${scanner}`, path],
    { encoding: "utf8", timeout: 60_000 },
  )
  for (const syscall of ["__wasi_fd_prestat_get", "__wasi_fd_fdstat_get"]) {
    const index = names.get(syscall)
    assert.notEqual(index, undefined, `${path}: missing ${syscall}`)
    assert.match(
      disassembly,
      new RegExp(`\\bcall\\s+${index}(?:\\s|$)`),
      `${path}: libc scanner does not call ${syscall}; stock libc may have been linked`,
    )
  }
}

function verifyMissingScanner(
  path: string,
  module: WebAssembly.Module,
  names: Map<string, number>,
  filesystemAdapter?: string,
) {
  // Deadstripping is permitted only when path/prestat imports are absent or
  // provably belong to the explicitly named adapter, never to hidden stock libc.
  const functions = WebAssembly.Module.imports(module).filter((entry) => entry.kind === "function")
  for (let index = 0; index < functions.length; index++) {
    const entry = functions[index]
    assert.ok(entry !== undefined, "truncated Wasm import index")
    if (entry.module !== WasmImportModule.WasiPreview1 || !/^(fd_prestat_|path_)/.test(entry.name))
      continue
    const symbol = filesystemAdapter ? `${filesystemAdapter}::${entry.name}` : undefined
    assert.equal(
      symbol ? names.get(symbol) : undefined,
      index,
      `${path}: filesystem imports remain but libc scanner is missing`,
    )
  }
}

interface MemoryLimits {
  readonly flags: number
  readonly maximum: number | undefined
}

function readLimits(reader: Reader): MemoryLimits {
  const flags = reader.integer()
  reader.integer() // Minimum.
  const maximum = flags & MemoryLimitsFlag.HasMaximum ? reader.integer() : undefined
  return { flags, maximum }
}

/** Skip one import descriptor; return its limits when it imports a memory. */
function readImportDescriptor(reader: Reader): MemoryLimits | undefined {
  const kind = reader.integer()
  if (kind === WasmImportKind.Memory) return readLimits(reader)
  if (kind === WasmImportKind.Table) {
    reader.integer() // Reference type.
    readLimits(reader)
    return undefined
  }
  reader.integer() // Function type, global value type or tag attribute.
  if (kind !== WasmImportKind.Function) reader.integer() // Global mutability or tag type.
  return undefined
}

function importedMemoryLimits(section: Reader): MemoryLimits[] {
  const memories: MemoryLimits[] = []
  const count = section.integer()
  for (let index = 0; index < count; index++) {
    section.slice(section.integer()) // Module name.
    section.slice(section.integer()) // Field name.
    const limits = readImportDescriptor(section)
    if (limits) memories.push(limits)
  }
  return memories
}

function definedMemoryLimits(section: Reader): MemoryLimits[] {
  return Array.from({ length: section.integer() }, () => readLimits(section))
}

function memoryLimits(bytes: Uint8Array) {
  const reader = new Reader(bytes)
  reader.slice(8) // Magic/version were already validated by WebAssembly.Module.
  let imported: MemoryLimits[] = []
  let defined: MemoryLimits[] = []
  while (reader.offset < bytes.length) {
    const kind = reader.integer()
    const section = new Reader(reader.slice(reader.integer()))
    if (kind === WasmSection.Import) imported = importedMemoryLimits(section)
    if (kind === WasmSection.Memory) defined = definedMemoryLimits(section)
  }
  return { imported, defined }
}

function verifyCappedMemory(path: string, bytes: Uint8Array) {
  const { imported, defined } = memoryLimits(bytes)
  // Guests own their only memory; a host-provided memory escapes the cap checked here.
  assert.equal(imported.length, 0, `${path}: guest memory must not be imported`)
  const [memory] = defined
  assert.ok(memory, `${path}: no capped guest memory found`)
  assert.equal(defined.length, 1, `${path}: expected one guest memory`)
  assert.equal(
    memory.flags,
    MemoryLimitsFlag.HasMaximum,
    `${path}: guest memory must declare an unshared maximum`,
  )
  assert.equal(memory.maximum, PROGRAM_MAX_MEMORY_PAGES, `${path}: guest memory cap changed`)
}

/** The wasi-threads shape the default launcher admits, with the program memory cap. */
function verifyThreadedMemory(
  path: string,
  bytes: Uint8Array,
  module: WebAssembly.Module,
  maximum: number,
) {
  const { imported, defined } = memoryLimits(bytes)
  assert.equal(defined.length, 0, `${path}: threaded guest must not define a memory`)
  const memories = WebAssembly.Module.imports(module).filter(
    (entry) => entry.kind === WasmJsKind.Memory,
  )
  assert.deepEqual(
    memories.map((entry) => `${entry.module}.${entry.name}`),
    [`${WasmImportModule.Env}.${WASM_MEMORY_NAME}`],
    `${path}: threaded guest must import one env.memory`,
  )
  const [memory] = imported
  assert.ok(memory, `${path}: threaded guest must import one env.memory`)
  assert.equal(
    memory.flags,
    MemoryLimitsFlag.HasMaximum | MemoryLimitsFlag.Shared,
    `${path}: threaded guest memory must be shared with a maximum`,
  )
  assert.equal(memory.maximum, maximum, `${path}: guest memory cap changed`)
  assert.ok(
    WebAssembly.Module.imports(module).some(
      (entry) => entry.module === WasiThreads.Module && entry.name === WasiThreads.Spawn,
    ),
    `${path}: threaded guest must import ${WasiThreads.Module}.${WasiThreads.Spawn}`,
  )
  assert.ok(
    WebAssembly.Module.exports(module).some(
      (entry) => entry.kind === WasmJsKind.Function && entry.name === WasiThreads.Start,
    ),
    `${path}: threaded guest must export ${WasiThreads.Start}`,
  )
}

function verifyProgramMemory(
  path: string,
  bytes: Uint8Array,
  module: WebAssembly.Module,
  options: WasiGuestVerification,
) {
  if (options.target !== WASI_THREADS_TARGET) {
    assert.equal(
      options.threadMaximumPages,
      undefined,
      "threadMaximumPages requires a threads target",
    )
    verifyCappedMemory(path, bytes)
    return "256 MiB cap"
  }
  const maximum = options.threadMaximumPages ?? PROGRAM_MAX_MEMORY_PAGES
  assert.ok(
    Number.isSafeInteger(maximum) && maximum > 0 && maximum <= PROGRAM_MAX_MEMORY_PAGES,
    `${path}: invalid threaded cap ${maximum}`,
  )
  verifyThreadedMemory(path, bytes, module, maximum)
  return `shared ${(maximum * WASM_PAGE_BYTES) / (1024 * 1024)} MiB cap`
}

function disassembleSymbol(path: string, sdk: string, symbol: string): string {
  return execFileSync(resolve(sdk, "bin/llvm-objdump"), [`--disassemble-symbols=${symbol}`, path], {
    encoding: "utf8",
    timeout: 60_000,
  })
}

function firstCallOffset(disassembly: string, functionIndex: number): number {
  const match = new RegExp(`\\bcall\\s+${functionIndex}(?:\\s|$)`).exec(disassembly)
  return match ? match.index : -1
}

function commandCwdSummary(mode?: CommandCwdVerification): string {
  if (mode === VerificationMode.Shared) return ", shared command-cwd startup"
  if (mode === VerificationMode.None) return ", no runtime_proc.cwd or libc profile import"
  return ""
}

function verifyOrderInStart(
  path: string,
  names: Map<string, number>,
  startDisassembly: string,
  hookOffset: number,
  targetSymbol: string,
) {
  const targetIndex = names.get(targetSymbol)
  if (targetIndex === undefined) return
  const targetOffset = firstCallOffset(startDisassembly, targetIndex)
  if (targetOffset === -1) return
  assert.ok(
    hookOffset < targetOffset,
    `${path}: __waffle_init_command_cwd must run before ${targetSymbol}`,
  )
}

function verifySharedCommandCwd(
  path: string,
  sdk: string,
  module: WebAssembly.Module,
  names: Map<string, number>,
  cwdImportIndex: number,
) {
  assert.notEqual(
    cwdImportIndex,
    -1,
    `${path}: missing runtime_proc.cwd import for shared command-cwd startup`,
  )
  assert.ok(
    WebAssembly.Module.exports(module).some(
      (entry) => entry.kind === "function" && entry.name === "_start",
    ),
    `${path}: shared command-cwd startup requires a _start command export`,
  )
  assert.ok(names.has("_start"), `${path}: missing _start function name for startup verification`)
  const hookIndex = names.get("__waffle_init_command_cwd")
  assert.notEqual(
    hookIndex,
    undefined,
    `${path}: missing __waffle_init_command_cwd function name; shared startup object was not preserved`,
  )
  const setterIndex = names.get("__wasilibc_set_initial_cwd")
  assert.notEqual(
    setterIndex,
    undefined,
    `${path}: missing __wasilibc_set_initial_cwd function name; shared libc setter was not linked`,
  )
  const startDisassembly = disassembleSymbol(path, sdk, "_start")
  const hookOffset = firstCallOffset(startDisassembly, hookIndex!)
  assert.notEqual(
    hookOffset,
    -1,
    `${path}: _start does not call __waffle_init_command_cwd; shared startup was not linked`,
  )
  verifyOrderInStart(path, names, startDisassembly, hookOffset, "__wasm_call_ctors")
  const hookDisassembly = disassembleSymbol(path, sdk, "__waffle_init_command_cwd")
  const cwdCallOffset = firstCallOffset(hookDisassembly, cwdImportIndex)
  assert.notEqual(
    cwdCallOffset,
    -1,
    `${path}: __waffle_init_command_cwd does not call runtime_proc.cwd; weak default may have been linked`,
  )
  const setterCallOffset = firstCallOffset(hookDisassembly, setterIndex!)
  assert.notEqual(
    setterCallOffset,
    -1,
    `${path}: __waffle_init_command_cwd does not call __wasilibc_set_initial_cwd`,
  )
  assert.ok(
    cwdCallOffset < setterCallOffset,
    `${path}: __waffle_init_command_cwd must read runtime_proc.cwd before calling __wasilibc_set_initial_cwd`,
  )
  let mainOffset = Infinity
  for (const symbol of ["__main_void", "__original_main"]) {
    const index = names.get(symbol)
    if (index === undefined) continue
    const offset = firstCallOffset(startDisassembly, index)
    if (offset >= 0) mainOffset = Math.min(mainOffset, offset)
  }
  assert.ok(Number.isFinite(mainOffset), `${path}: shared command dispatch was not preserved`)
  assert.ok(
    hookOffset < mainOffset,
    `${path}: __waffle_init_command_cwd must run before __main_void or __original_main`,
  )
}

function findRuntimeProcCwdImport(module: WebAssembly.Module): number {
  const functionImports = WebAssembly.Module.imports(module).filter(
    (entry) => entry.kind === "function",
  )
  return functionImports.findIndex(
    (entry) => entry.module === WasmImportModule.RuntimeProc && entry.name === "cwd",
  )
}

/**
 * The `runtime_fs` imports of Waffle's libc profile. Only `waffle-command-cwd.o` defines the hooks
 * that import them, so a stock link imports none (docs/wasi-libc.md).
 */
export const waffleLibcProfileImports: ReadonlySet<string> = new Set([
  "umask",
  "path_open_mode",
  "path_create_directory_mode",
  "nprocessors",
  "uname_release",
  "path_mkfifo",
  "path_truncate",
  "fd_filestat_ext",
  "path_filestat_ext",
  "path_access",
  "fd_filestat_set_mode",
  "path_filestat_set_mode",
  "chdir",
  "fchdir",
  "getcwd",
])

const retiredRuntimeFsImports: ReadonlySet<string> = new Set([
  "fd_filestat_get_ext",
  "path_filestat_get_ext",
])

export function assertNoRetiredRuntimeFsImports(path: string, module: WebAssembly.Module) {
  for (const entry of WebAssembly.Module.imports(module)) {
    assert.ok(
      entry.module !== WasmImportModule.RuntimeFs || !retiredRuntimeFsImports.has(entry.name),
      `${path}: guest imports retired runtime_fs.${entry.name}; rebuild against the 96-byte length-checked filestat ABI`,
    )
  }
}

function verifyNoLibcProfileImports(path: string, module: WebAssembly.Module) {
  for (const entry of WebAssembly.Module.imports(module)) {
    assert.ok(
      entry.module !== WasmImportModule.RuntimeFs || !waffleLibcProfileImports.has(entry.name),
      `${path}: standalone stock-WASI or reactor guest must not import runtime_fs.${entry.name}; only waffle-command-cwd.o links Waffle's libc profile`,
    )
  }
}

function verifyRuntimeNet(path: string, module: WebAssembly.Module, mode?: RuntimeNetVerification) {
  if (mode === undefined) return
  for (const entry of WebAssembly.Module.imports(module)) {
    assert.ok(
      entry.module !== WasmImportModule.RuntimeNet,
      `${path}: stock guest must not import runtime_net.${entry.name}; only waffle-sockets.o links Waffle's socket surface`,
    )
  }
}

function verifyRequiredImports(
  path: string,
  imports: readonly WebAssembly.ModuleImportDescriptor[],
  required: readonly string[] = [],
) {
  const present = new Set(
    imports
      .filter((entry) => entry.kind === "function")
      .map((entry) => `${entry.module}.${entry.name}`),
  )
  for (const name of required)
    assert.ok(present.has(name), `${path}: missing required import ${name}`)
}

function verifyCommandCwd(
  path: string,
  sdk: string,
  module: WebAssembly.Module,
  names: Map<string, number>,
  mode?: CommandCwdVerification,
) {
  if (mode === undefined) return
  const cwdImportIndex = findRuntimeProcCwdImport(module)
  if (mode === VerificationMode.None) {
    assert.equal(
      cwdImportIndex,
      -1,
      `${path}: standalone stock-WASI or reactor guest must not import runtime_proc.cwd`,
    )
    assert.ok(
      !names.has("__wasilibc_set_initial_cwd"),
      `${path}: standalone stock-WASI or reactor guest must not link __wasilibc_set_initial_cwd`,
    )
    verifyNoLibcProfileImports(path, module)
    return
  }
  verifySharedCommandCwd(path, sdk, module, names, cwdImportIndex)
}

/** The one `runtime_proc` import `__waffle_abort` needs: RAISE, then ABORT. */
const abortSignalImport = "signal"

function runtimeProcImports(module: WebAssembly.Module): string[] {
  return WebAssembly.Module.imports(module)
    .filter((entry) => entry.module === WasmImportModule.RuntimeProc)
    .map((entry) => entry.name)
}

function verifyRuntimeProc(
  path: string,
  module: WebAssembly.Module,
  names: Map<string, number>,
  mode?: RuntimeProcVerification,
) {
  if (mode === undefined) return
  const imported = runtimeProcImports(module)
  if (mode === VerificationMode.None) {
    assert.deepEqual(imported, [], `${path}: stock guest must not import runtime_proc`)
    assert.ok(
      !names.has("__waffle_abort"),
      `${path}: stock guest must not link __waffle_abort; abort must stay a trap`,
    )
    return
  }
  assert.ok(
    imported.includes(abortSignalImport),
    `${path}: signal guest is missing runtime_proc.${abortSignalImport}`,
  )
  assert.ok(
    names.has("__waffle_abort"),
    `${path}: signal guest did not resolve abort's __waffle_abort hook`,
  )
}

export interface StandaloneWasiVerification {
  /** Allow explicit low-level ABI probe fixtures that declare their own `runtime_proc.cwd` import. */
  readonly allowDirectAbiProbe?: boolean
}

/**
 * Verify a standalone stock-WASI or raw-Wasm artifact that intentionally bypasses
 * Waffle's patched libc scanner and 256 MiB program memory cap (for example the VFS
 * benchmark guest, stock SDK preopen control, or low-level ABI probe).
 */
export function verifyStandaloneWasiModule(path: string, options: StandaloneWasiVerification = {}) {
  const bytes = readFileSync(path)
  const module = new WebAssembly.Module(bytes)
  assertNoRetiredRuntimeFsImports(path, module)
  const cwdImportIndex = findRuntimeProcCwdImport(module)
  const names = functionNames(module)
  assert.ok(
    !names.has("__wasilibc_set_initial_cwd"),
    `${path}: standalone stock-WASI artifact must not link shared __wasilibc_set_initial_cwd`,
  )
  verifyNoLibcProfileImports(path, module)
  verifyRuntimeNet(path, module, VerificationMode.None)
  if (options.allowDirectAbiProbe) {
    assert.notEqual(
      cwdImportIndex,
      -1,
      `${path}: direct ABI probe artifact is missing expected runtime_proc.cwd import`,
    )
    return
  }
  assert.equal(
    cwdImportIndex,
    -1,
    `${path}: standalone stock-WASI artifact must not import runtime_proc.cwd`,
  )
  verifyRuntimeProc(path, module, names, VerificationMode.None)
}

export function verifyWasiGuest(path: string, options: WasiGuestVerification = {}) {
  const sdk = options.sdk ?? process.env.WASI_SDK_PATH ?? "/work/cache/wasi-sdk-34.0-x86_64-linux"
  const bytes = readFileSync(path)
  const module = new WebAssembly.Module(bytes)
  assertNoRetiredRuntimeFsImports(path, module)
  const imports = WebAssembly.Module.imports(module)
  const memory = verifyProgramMemory(path, bytes, module, options)
  verifyCommandTables(bytes, module)
  const names = functionNames(module)
  // close() keeps libc's weak no-op __wasilibc_populate_preopens when nothing links the real
  // scanner. Every real scanner imports fd_prestat_get, so without it no code scans.
  const hasScanner =
    names.has("__wasilibc_populate_preopens") &&
    imports.some(
      (entry) => entry.module === WasmImportModule.WasiPreview1 && entry.name === "fd_prestat_get",
    )
  if (hasScanner) verifyPatchedScanner(path, sdk, names)
  else verifyMissingScanner(path, module, names, options.filesystemAdapter)
  verifyCommandCwd(path, sdk, module, names, options.commandCwd)
  verifyRequiredImports(path, imports, options.requiredImports)
  // A Waffle command link resolves abort's SIGABRT hook whenever abort is linked.
  const commandAbort = options.commandCwd === VerificationMode.Shared && names.has("abort")
  const runtimeProc = options.runtimeProc ?? (commandAbort ? VerificationMode.Signals : undefined)
  verifyRuntimeProc(path, module, names, runtimeProc)
  verifyRuntimeNet(path, module, options.runtimeNet)
  verifyForkProfile(path, bytes, module, options.forkProfile)
  const cwdSummary = commandCwdSummary(options.commandCwd)
  process.stdout.write(
    `Verified ${hasScanner ? "patched preopen scanner" : "no retained libc filesystem code"}${cwdSummary} and ${memory}: ${path}\n`,
  )
}

function cli(args: string[]) {
  if (args[0] === "--prepare") {
    const [, flag, triple, root, waffle, sysroot] = args
    if (
      (args.length !== 5 && args.length !== 6) ||
      flag !== "--target" ||
      triple === undefined ||
      root === undefined ||
      waffle === undefined
    ) {
      throw new Error("Internal sysroot builder arguments missing")
    }
    const target = parseWasiTarget(triple)
    prepareSysroot(
      sysroot === undefined ? { root, waffle, target } : { root, waffle, sysroot, target },
    )
    return
  }
  assert.ok(args.length > 0, "Pass final Wasm guest paths to inspect")
  const adapter = process.env.WASI_FILESYSTEM_ADAPTER
  const options = adapter ? { filesystemAdapter: adapter } : {}
  for (const path of args) verifyWasiGuest(resolve(path), options)
}

if (process.argv[1] && resolve(process.argv[1]) === helper) cli(process.argv.slice(2))
