// Extracted from bash-web 9ef027d7's wasi-build.ts and verify-wasi-guests.ts.
// Family recipes own their sources, patches, packaging and notices.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { assertSeparateSource, optimizeProgram } from "./program-optimize.ts";
import {
  programBytesIdentity,
  transformationProvenance,
  validateProgramDerivation,
} from "./program-derivation.ts";
import {
  programSymbols,
  programSymbolsExtractorSha256,
  programSymbolsOperation,
  programSymbolsReference,
} from "./program-symbols.ts";
import { fileURLToPath } from "node:url";
import {
  brotliCompressSync,
  brotliDecompressSync,
  constants as zlibConstants,
  gunzipSync,
  gzipSync,
} from "node:zlib";

type Environment = NodeJS.ProcessEnv;
const helper = fileURLToPath(import.meta.url);
export const wasiTarget = "wasm32-wasip1";

export interface WasiBuildRecipe {
  /** Shared workspace root, used for the common sysroot cache and build subprocess. */
  readonly root: string;
  /** Waffle source package containing the pinned libc builder and scanner patch. */
  readonly waffle: string;
  /** Optional explicit sysroot destination override (still verified and published atomically). */
  readonly sysroot?: string;
  readonly env?: Environment;
}

export interface WasiBuildOptions {
  /** Link Waffle's shared Preview 1 command-cwd startup object (`waffle-command-cwd.o`). */
  readonly commandCwd?: boolean;
  /** Opt into Waffle's Phase 1 C fork-to-exec profile (`-D_WAFFLE_FORK_PROFILE`, `waffle-process.o`, `waffle-fork.o`). */
  readonly forkProfile?: boolean;
}

export type CommandCwdVerification = "shared" | "none";

export type RuntimeProcVerification = "none" | "signals";

export type ForkProfileVerification = "required" | "none";

export interface WasiGuestVerification {
  readonly sdk?: string;
  /** Rust module prefix, for example `waffle_program_support::runtime::wasi`. */
  readonly filesystemAdapter?: string;
  /**
   * Verify Waffle's shared Preview 1 command-cwd startup in the final linked binary:
   * - `"shared"`: `_start` must run shared `runtime_proc.cwd` startup before constructors.
   * - `"none"`: the binary must import neither `runtime_proc.cwd` nor any `runtime_fs` import of
   *   Waffle's libc profile ({@link waffleLibcProfileImports}).
   */
  readonly commandCwd?: CommandCwdVerification;
  /**
   * Function imports, as `module.name`, that the artifact's contract needs in the final link.
   * The linker strips hooks a program never calls, so only the artifact can say which must stay.
   */
  readonly requiredImports?: readonly string[];
  /**
   * Verify the guest's `runtime_proc` imports in the final linked binary:
   * - `"none"`: no `runtime_proc` import at all and no `__waffle_abort`, so the guest still runs
   *   on a stock WASI host and `abort()` stays a trap.
   * - `"signals"`: `abort()` reaches `__waffle_abort`, which imports `runtime_proc.signal` and
   *   `signal_mask`. A Waffle command link (`waffle-command-cwd.o`) or any libc signal call
   *   resolves it. `commandCwd: "shared"` implies this check whenever `abort` is linked.
   */
  readonly runtimeProc?: RuntimeProcVerification;
  /**
   * Layer 3 verification for Waffle's opt-in C fork-to-exec profile:
   * - `"required"`: module imports `runtime_proc.fork_{begin,restore,exit}`, uses standard
   *   exnref exception handling (tag present, zero legacy EH opcodes), keeps `__stack_pointer`
   *   as the sole mutable global with no passive data segments or table mutations, and its
   *   landing path reads nothing from a frame allocated after the snapshot.
   * - `"none"`: module imports none of `runtime_proc.fork_{begin,restore,exit}`.
   */
  readonly forkProfile?: ForkProfileVerification;
}

export const wasiLibcBuildInputs = [
  "scripts/build-wasi-libc.sh",
  "patches/wasi-libc/preopen-scan.patch",
  "patches/wasi-libc/command-cwd-startup.patch",
  "patches/wasi-libc/process-descriptors.patch",
  "patches/wasi-libc/signals.patch",
  "patches/wasi-libc/posix-wiring.patch",
  "patches/wasi-libc/posix-modes.patch",
  "patches/wasi-libc/kernel-cwd.patch",
  "patches/wasi-libc/process-groups.patch",
  "patches/wasi-libc/tty.patch",
  "patches/wasi-libc/posix-spawn-exec.patch",
  "patches/wasi-libc/fork-profile.patch",
] as const;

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
] as const;

/** The same backend options for code that LTO generates at link time, and libc's setjmp. */
export const wasiSjljLinkFlags = [
  "-Wl,-mllvm,-wasm-enable-sjlj",
  "-Wl,-mllvm,-wasm-use-legacy-eh=false",
  "-lsetjmp",
] as const;

export const wasiLibcPatchPaths = wasiLibcBuildInputs.slice(1);

function recipeEnvironment(recipe: WasiBuildRecipe): Environment {
  return recipe.env ?? process.env;
}

export function wasiBuildConfiguration(recipe: WasiBuildRecipe, options: WasiBuildOptions = {}) {
  const root = resolve(recipe.root);
  const waffle = resolve(recipe.waffle);
  const env = recipeEnvironment(recipe);
  const sdk = resolve(env.WASI_SDK_PATH ?? "/work/cache/wasi-sdk-34.0-x86_64-linux");
  const version = readFileSync(resolve(sdk, "VERSION"), "utf8");
  if (!version.split("\n").includes("34.0") || !version.includes("wasi-libc: 2e6fb9d8ee0c\n")) {
    throw new Error("WASI_SDK_PATH must name wasi-sdk 34.0 with wasi-libc 2e6fb9d8ee0c");
  }
  const builder = resolve(waffle, "scripts/build-wasi-libc.sh");
  const hash = createHash("sha256").update(sdk).update(version).update(readFileSync(builder));
  for (const patchPath of wasiLibcPatchPaths) hash.update(readFileSync(resolve(waffle, patchPath)));
  const identity = hash.digest("hex");
  const sysroot = recipe.sysroot
    ? resolve(recipe.sysroot)
    : resolve(root, ".build/wasi-libc", identity, "sysroot");
  const directory = dirname(sysroot);
  const linker = resolve(sdk, "bin/clang");
  const commandCwdObject = resolve(sysroot, "lib", wasiTarget, "waffle-command-cwd.o");
  const processObject = resolve(sysroot, "lib", wasiTarget, "waffle-process.o");
  const forkObject = resolve(sysroot, "lib", wasiTarget, "waffle-fork.o");
  const cFlags: readonly string[] = options.forkProfile
    ? (wasiSjljCompileFlags as readonly string[]).concat("-D_WAFFLE_FORK_PROFILE")
    : wasiSjljCompileFlags;
  const cLinkFlags = (options.commandCwd ? [commandCwdObject] : [])
    .concat(options.forkProfile ? [processObject, forkObject] : [])
    .concat(wasiSjljLinkFlags);
  const rustflags = [
    "-C",
    "link-self-contained=no",
    "-C",
    "linker-flavor=gcc",
    "-C",
    `linker=${linker}`,
    "-C",
    `link-arg=--target=${wasiTarget}`,
    "-C",
    `link-arg=--sysroot=${sysroot}`,
    "-C",
    "link-arg=-Wl,--max-memory=268435456",
  ]
    .concat(options.commandCwd ? ["-C", `link-arg=${commandCwdObject}`] : [])
    .concat(wasiSjljLinkFlags.flatMap((flag) => ["-C", `link-arg=${flag}`]));
  return {
    sdk,
    builder,
    directory,
    sysroot,
    linker,
    commandCwdObject,
    processObject,
    forkObject,
    cFlags,
    cLinkFlags,
    rustflags,
    identity,
  };
}

/** What a patched sysroot must contain before it is accepted or receipted. */
const wasiSysrootOutputs = [
  "libc.a",
  "waffle-command-cwd.o",
  "waffle-process.o",
  "waffle-locks.o",
  "waffle-fork.o",
] as const;

function hasSysrootOutputs(sysroot: string): boolean {
  return wasiSysrootOutputs.every((name) => existsSync(resolve(sysroot, "lib", wasiTarget, name)));
}

function resolvePhysicalPath(target: string): string {
  let current = resolve(target);
  const trailing: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    trailing.push(basename(current));
    current = parent;
  }
  const base = existsSync(current) ? realpathSync(current) : current;
  return trailing.length === 0 ? base : resolve(base, ...trailing.toReversed());
}

function isOwnedStagingName(entry: string, prefix: string): boolean {
  if (!entry.startsWith(prefix)) return false;
  const suffix = entry.slice(prefix.length);
  const stem = suffix.endsWith(".lock") ? suffix.slice(0, -".lock".length) : suffix;
  return /^waffle-\d+$/.test(stem);
}

function isStagingLockFree(lockPath: string): boolean {
  if (!existsSync(lockPath)) return true;
  const probe = spawnSync("flock", ["-n", lockPath, "true"], { stdio: "ignore" });
  return probe.status === 0;
}

function cleanStagingEntry(cacheDir: string, entry: string): void {
  if (entry.endsWith(".lock")) {
    const lockPath = resolve(cacheDir, entry);
    const dirPath = lockPath.slice(0, -".lock".length);
    if (!existsSync(dirPath) && isStagingLockFree(lockPath)) rmSync(lockPath, { force: true });
    return;
  }
  const stagingPath = resolve(cacheDir, entry);
  const lockPath = `${stagingPath}.lock`;
  if (!isStagingLockFree(lockPath)) return;
  rmSync(stagingPath, { recursive: true, force: true });
  rmSync(lockPath, { force: true });
}

function cleanStaleStaging(cacheDir: string, prefix: string): void {
  if (!existsSync(cacheDir)) return;
  for (const entry of readdirSync(cacheDir)) {
    if (!isOwnedStagingName(entry, prefix)) continue;
    cleanStagingEntry(cacheDir, entry);
  }
}

function verifyAdjacentReceiptIfPresent(sysroot: string, identity: string): boolean {
  const adjacentReceipt = resolve(dirname(sysroot), "recipe.sha256");
  if (!existsSync(adjacentReceipt)) return false;
  if (readFileSync(adjacentReceipt, "utf8") !== identity) {
    throw new Error(`Incomplete patched libc cache: ${sysroot}`);
  }
  return true;
}

function verifyOverrideSysroot(sysroot: string, identity: string): void {
  const innerReceipt = resolve(sysroot, "recipe.sha256");
  const hasInner = existsSync(innerReceipt);
  const hasAdjacent = verifyAdjacentReceiptIfPresent(sysroot, identity);
  if (!hasInner && !hasAdjacent) {
    throw new Error(`Unverified patched libc output: ${sysroot}`);
  }
  if (hasInner && readFileSync(innerReceipt, "utf8") !== identity) {
    throw new Error(`Incomplete patched libc cache: ${sysroot}`);
  }
  if (!hasSysrootOutputs(sysroot)) {
    throw new Error(`Incomplete patched libc cache: ${sysroot}`);
  }
}

function usesCanonicalLayout(recipe: WasiBuildRecipe): boolean {
  if (recipe.sysroot === undefined) return true;
  const canonical = wasiBuildConfiguration({
    root: recipe.root,
    waffle: recipe.waffle,
    env: recipe.env,
  }).sysroot;
  return resolvePhysicalPath(recipe.sysroot) === resolvePhysicalPath(canonical);
}

function buildIntoStaging(
  root: string,
  env: Environment,
  sdk: string,
  builder: string,
  stagingLock: string,
  stagingSysroot: string,
  finalSysroot: string,
): void {
  execFileSync("flock", [stagingLock, "bash", builder, stagingSysroot], {
    cwd: root,
    env: { ...env, WASI_SDK_PATH: sdk },
    stdio: "inherit",
  });
  if (!hasSysrootOutputs(stagingSysroot)) {
    throw new Error(`Waffle did not produce patched WASI libc outputs: ${finalSysroot}`);
  }
}

function prepareOverrideSysroot(
  root: string,
  env: Environment,
  config: ReturnType<typeof wasiBuildConfiguration>,
): void {
  const parentDir = dirname(config.sysroot);
  const prefix = `${basename(config.sysroot)}.staging.`;
  if (existsSync(config.sysroot)) {
    verifyOverrideSysroot(config.sysroot, config.identity);
    cleanStaleStaging(parentDir, prefix);
    return;
  }
  // Reject a mismatched adjacent receipt before building, matching the warm verification contract.
  verifyAdjacentReceiptIfPresent(config.sysroot, config.identity);
  mkdirSync(parentDir, { recursive: true });
  cleanStaleStaging(parentDir, prefix);
  const stagingSysroot = resolve(parentDir, `${prefix}waffle-${process.pid}`);
  const stagingLock = `${stagingSysroot}.lock`;
  try {
    buildIntoStaging(
      root,
      env,
      config.sdk,
      config.builder,
      stagingLock,
      stagingSysroot,
      config.sysroot,
    );
    writeFileSync(resolve(stagingSysroot, "recipe.sha256"), config.identity);
    renameSync(stagingSysroot, config.sysroot);
  } finally {
    rmSync(stagingSysroot, { recursive: true, force: true });
    rmSync(stagingLock, { force: true });
  }
}

function prepareSysroot(recipe: WasiBuildRecipe) {
  const root = resolve(recipe.root);
  const env = recipeEnvironment(recipe);
  const canonical = usesCanonicalLayout(recipe);
  const config = wasiBuildConfiguration(
    canonical ? { root: recipe.root, waffle: recipe.waffle, env: recipe.env } : recipe,
  );
  if (!canonical) {
    prepareOverrideSysroot(root, env, config);
    return;
  }
  const cacheDir = dirname(config.directory);
  const stagingPrefix = `${config.identity}.staging.`;
  const receipt = resolve(config.directory, "recipe.sha256");
  if (existsSync(receipt)) {
    if (readFileSync(receipt, "utf8") !== config.identity || !hasSysrootOutputs(config.sysroot)) {
      throw new Error(`Incomplete patched libc cache: ${config.directory}`);
    }
    cleanStaleStaging(cacheDir, stagingPrefix);
    return;
  }
  // An output without our success receipt is never silently accepted or deleted.
  if (existsSync(config.sysroot) || existsSync(config.directory)) {
    throw new Error(`Unverified patched libc output: ${config.sysroot}`);
  }
  mkdirSync(cacheDir, { recursive: true });
  cleanStaleStaging(cacheDir, stagingPrefix);
  const stagingDir = resolve(cacheDir, `${stagingPrefix}waffle-${process.pid}`);
  const stagingLock = `${stagingDir}.lock`;
  const stagingSysroot = resolve(stagingDir, "sysroot");
  try {
    mkdirSync(stagingDir, { recursive: true });
    buildIntoStaging(
      root,
      env,
      config.sdk,
      config.builder,
      stagingLock,
      stagingSysroot,
      config.sysroot,
    );
    writeFileSync(resolve(stagingDir, "recipe.sha256"), config.identity);
    renameSync(stagingDir, config.directory);
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
    rmSync(stagingLock, { force: true });
  }
}

export function wasiSysrootCommand(recipe: WasiBuildRecipe): [string, string[]] {
  const root = resolve(recipe.root);
  if (!usesCanonicalLayout(recipe)) {
    const sysroot = resolve(recipe.sysroot!);
    const parent = dirname(sysroot);
    mkdirSync(parent, { recursive: true });
    return [
      "flock",
      [
        resolve(parent, `${basename(sysroot)}.build.lock`),
        process.execPath,
        helper,
        "--prepare",
        root,
        resolve(recipe.waffle),
        sysroot,
      ],
    ];
  }
  const cache = resolve(root, ".build/wasi-libc");
  mkdirSync(cache, { recursive: true });
  // Waffle requires a fresh output. flock serializes independent Cargo callers too;
  // the kernel releases ownership on interruption, without stale lock recovery.
  return [
    "flock",
    [
      resolve(cache, "build.lock"),
      process.execPath,
      helper,
      "--prepare",
      root,
      resolve(recipe.waffle),
    ],
  ];
}

export function wasiBuildEnvironment(
  recipe: WasiBuildRecipe,
  targetDirectory: string,
  options: WasiBuildOptions = {},
): Environment {
  const [command, args] = wasiSysrootCommand(recipe);
  execFileSync(command, args, {
    cwd: resolve(recipe.root),
    env: recipeEnvironment(recipe),
    stdio: "inherit",
  });
  return wasiCargoEnvironment(recipe, targetDirectory, options);
}

// Split from preparation so an async process-group supervisor owns the libc build
// as well as Cargo, including cancellation before Cargo starts.
export function wasiCargoEnvironment(
  recipe: WasiBuildRecipe,
  targetDirectory: string,
  options: WasiBuildOptions = {},
): Environment {
  const env = recipeEnvironment(recipe);
  const config = wasiBuildConfiguration(recipe, options);
  const result: Environment = {
    ...env,
    WASI_SDK_PATH: config.sdk,
    CARGO_TARGET_DIR: resolve(recipe.root, targetDirectory),
    CARGO_TARGET_WASM32_WASIP1_LINKER: config.linker,
    // This takes precedence over RUSTFLAGS and target config. Both native and
    // archived-source callers must receive exactly the same final link recipe.
    CARGO_ENCODED_RUSTFLAGS: config.rustflags.join("\x1f"),
    CC_wasm32_wasip1: config.linker,
    CFLAGS_wasm32_wasip1: [`--target=${wasiTarget}`, `--sysroot=${config.sysroot}`]
      .concat(config.cFlags)
      .join(" "),
  };
  delete result.RUSTFLAGS;
  delete result.CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS;
  return result;
}

class Reader {
  offset = 0;
  readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }
  integer() {
    let value = 0;
    let shift = 0;
    for (;;) {
      const byte = this.bytes[this.offset++];
      assert.ok(byte !== undefined, "truncated Wasm integer");
      value += (byte & 127) * 2 ** shift;
      assert.ok(value <= 0xffff_ffff, "oversized Wasm integer");
      if (!(byte & 128)) return value;
      shift += 7;
      assert.ok(shift < 35, "oversized Wasm integer");
    }
  }
  slice(length: number) {
    const start = this.offset;
    this.offset += length;
    assert.ok(this.offset <= this.bytes.length, "truncated Wasm section");
    return this.bytes.subarray(start, this.offset);
  }
}

const customSectionDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Remove only complete `name` custom sections, retaining every other encoded byte. */
export function stripWasmNames(bytes: Uint8Array): Uint8Array {
  return separateWasmNames(bytes).stripped;
}

export function separateWasmNames(bytes: Uint8Array) {
  const reader = new Reader(bytes);
  const header = reader.slice(8);
  assert.ok(
    Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0).every((byte, index) => header[index] === byte),
    "expected a Wasm module header",
  );
  const retained = [bytes.subarray(0, 8)];
  let nameOffset: number | undefined;
  while (reader.offset < bytes.length) {
    const start = reader.offset;
    const kind = reader.slice(1)[0];
    const section = new Reader(reader.slice(reader.integer()));
    const name = kind === 0 ? section.slice(section.integer()) : undefined;
    if (name && customSectionDecoder.decode(name) === "name") {
      nameOffset ??= start;
      continue;
    }
    retained.push(bytes.subarray(start, reader.offset));
  }
  const stripped = nameOffset === undefined ? bytes : Buffer.concat(retained);
  return { stripped, nameOffset };
}

export interface StageProgramOptions {
  readonly optimizerExecutable?: string;
  /** Also publish `<name>-symbols.json` and its `<name>-symbols.ts` reference module. */
  readonly emitSymbols?: boolean;
}

type BytesIdentity = ReturnType<typeof programBytesIdentity>;

interface SymbolsReceipt {
  readonly symbols?: {
    readonly operation: typeof programSymbolsOperation;
    readonly extractorSha256: string;
    readonly input: BytesIdentity;
    readonly output: BytesIdentity;
  };
}

function symbolsReceipt(named: BytesIdentity, sidecar?: Uint8Array): SymbolsReceipt {
  if (sidecar === undefined) return {};
  return {
    symbols: {
      operation: programSymbolsOperation,
      extractorSha256: programSymbolsExtractorSha256(),
      input: named,
      output: programBytesIdentity(sidecar),
    },
  };
}

export function stageProgram(
  source: string,
  destination: string | readonly string[],
  verification: WasiGuestVerification = {},
  producerReceipt?: string,
  options: StageProgramOptions = {},
) {
  const destinations = typeof destination === "string" ? [destination] : destination;
  for (const path of destinations) assertSeparateSource(realpathSync(source), resolve(path));
  const first = destinations[0];
  assert.ok(first, "Missing program staging destination");
  const scratch = mkdtempSync(resolve(dirname(first), ".program-stage-"));
  try {
    const candidate = resolve(scratch, "named.wasm");
    const verify = (path: string) => verifyWasiGuest(path, verification);
    const optimization = optimizeProgram(
      {
        source,
        destination: candidate,
        producerReceipt,
        ...(verification.commandCwd === "shared" ? { verifyInput: verify } : {}),
        verify,
      },
      { executable: options.optimizerExecutable },
    );
    const named = readFileSync(candidate);
    const bytes = stripWasmNames(named);
    const output = programBytesIdentity(bytes);
    // Names exist only in the candidate deleted below, so the sidecar is read here or never.
    const symbols = options.emitSymbols ? programSymbols(named, bytes) : undefined;
    const receipt = {
      operation: "optimize-and-strip-program",
      transformer: transformationProvenance(),
      ...(producerReceipt === undefined
        ? {}
        : { producerReceiptSha256: programBytesIdentity(readFileSync(producerReceipt)).sha256 }),
      input: optimization.input,
      operations: [
        optimization,
        { operation: "strip-wasm-name-sections", input: optimization.output, output },
      ],
      output,
      ...symbolsReceipt(optimization.output, symbols),
    };
    validateProgramDerivation(
      receipt,
      bytes,
      producerReceipt === undefined ? undefined : readFileSync(producerReceipt),
      symbols,
    );
    const outputs = { ...compressedProgramOutputs(bytes), symbols };
    const namedDirectory = process.env.WAFFLE_NAMED_PROGRAMS_DIR;
    if (namedDirectory) {
      const filename = `${basename(first, ".wasm")}-named.wasm`;
      writeFileSync(resolve(namedDirectory, filename), named, { flag: "wx" });
    }
    for (const path of destinations) publishProgram(path, outputs, receipt);
    return receipt;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function compressedProgramOutputs(bytes: Uint8Array) {
  const gzip = gzipSync(bytes, { level: 9 });
  const brotli = brotliCompressSync(bytes, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
  });
  assert.ok(gunzipSync(gzip).equals(bytes), "Gzip program readback differs from final bytes");
  assert.ok(
    brotliDecompressSync(brotli).equals(bytes),
    "Brotli program readback differs from final bytes",
  );
  return { bytes, gzip, brotli };
}

/** Write or remove the sidecar pair, so a program that stops opting in leaves none behind. */
function publishSymbols(scratch: string, destination: string, symbols?: Uint8Array) {
  const base = basename(destination, ".wasm");
  const sidecar = resolve(dirname(destination), `${base}-symbols.json`);
  const reference = resolve(dirname(destination), `${base}-symbols.ts`);
  if (symbols === undefined) {
    rmSync(reference, { force: true });
    rmSync(sidecar, { force: true });
    return;
  }
  const staged = resolve(scratch, "program-symbols.json");
  const module = resolve(scratch, "program-symbols.ts");
  writeFileSync(staged, symbols);
  writeFileSync(module, programSymbolsReference(base, programBytesIdentity(symbols)));
  renameSync(staged, sidecar);
  renameSync(module, reference);
}

function publishProgram(
  destination: string,
  outputs: ReturnType<typeof compressedProgramOutputs> & { symbols?: Uint8Array },
  receipt: unknown,
) {
  const scratch = mkdtempSync(resolve(dirname(destination), ".program-publish-"));
  try {
    const binary = resolve(scratch, "program.wasm");
    const gzip = resolve(scratch, "program.wasm.gz");
    const brotli = resolve(scratch, "program.wasm.br");
    const metadata = resolve(scratch, "program.json");
    writeFileSync(binary, outputs.bytes);
    writeFileSync(gzip, outputs.gzip);
    writeFileSync(brotli, outputs.brotli);
    writeFileSync(metadata, JSON.stringify(receipt, null, 2) + "\n");
    publishSymbols(scratch, destination, outputs.symbols);
    renameSync(
      metadata,
      resolve(dirname(destination), `${basename(destination, ".wasm")}-program.json`),
    );
    renameSync(gzip, `${destination}.gz`);
    renameSync(brotli, `${destination}.br`);
    renameSync(binary, destination);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function readFunctionNameSubsection(data: Reader, names: Map<string, number>) {
  const count = data.integer();
  for (let index = 0; index < count; index++) {
    const functionIndex = data.integer();
    names.set(new TextDecoder().decode(data.slice(data.integer())), functionIndex);
  }
}

function readNameSection(section: ArrayBuffer, names: Map<string, number>) {
  const reader = new Reader(new Uint8Array(section));
  while (reader.offset < reader.bytes.length) {
    const kind = reader.integer();
    const data = new Reader(reader.slice(reader.integer()));
    if (kind !== 1) continue;
    readFunctionNameSubsection(data, names);
  }
}

export function functionNames(module: WebAssembly.Module): Map<string, number> {
  const names = new Map<string, number>();
  for (const section of WebAssembly.Module.customSections(module, "name")) {
    readNameSection(section, names);
  }
  return names;
}

// Inspect final guest code, not just imports or compiler command lines. The stock
// scanner imports fdstat too, but never calls it from preopen discovery.
function verifyPatchedScanner(path: string, sdk: string, names: Map<string, number>) {
  const scanner = "__wasilibc_populate_preopens";
  const disassembly = execFileSync(
    resolve(sdk, "bin/llvm-objdump"),
    [`--disassemble-symbols=${scanner}`, path],
    { encoding: "utf8", timeout: 60_000 },
  );
  for (const syscall of ["__wasi_fd_prestat_get", "__wasi_fd_fdstat_get"]) {
    const index = names.get(syscall);
    assert.notEqual(index, undefined, `${path}: missing ${syscall}`);
    assert.match(
      disassembly,
      new RegExp(`\\bcall\\s+${index}(?:\\s|$)`),
      `${path}: libc scanner does not call ${syscall}; stock libc may have been linked`,
    );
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
  const functions = WebAssembly.Module.imports(module).filter((entry) => entry.kind === "function");
  for (let index = 0; index < functions.length; index++) {
    const entry = functions[index];
    assert.ok(entry !== undefined, "truncated Wasm import index");
    if (entry.module !== "wasi_snapshot_preview1" || !/^(fd_prestat_|path_)/.test(entry.name))
      continue;
    const symbol = filesystemAdapter ? `${filesystemAdapter}::${entry.name}` : undefined;
    assert.equal(
      symbol ? names.get(symbol) : undefined,
      index,
      `${path}: filesystem imports remain but libc scanner is missing`,
    );
  }
}

function verifyCappedMemory(path: string, bytes: Uint8Array) {
  const reader = new Reader(bytes);
  reader.slice(8); // Magic/version were already validated by WebAssembly.Module.
  let cappedMemory = false;
  while (reader.offset < bytes.length) {
    const kind = reader.integer();
    const section = new Reader(reader.slice(reader.integer()));
    if (kind !== 5) continue;
    assert.equal(section.integer(), 1, `${path}: expected one guest memory`);
    const flags = section.integer();
    assert.equal(flags, 1, `${path}: guest memory must declare an unshared maximum`);
    section.integer(); // Minimum pages.
    assert.equal(section.integer(), 4096, `${path}: guest memory cap changed`);
    cappedMemory = true;
  }
  assert.ok(cappedMemory, `${path}: no capped guest memory found`);
}

function disassembleSymbol(path: string, sdk: string, symbol: string): string {
  return execFileSync(resolve(sdk, "bin/llvm-objdump"), [`--disassemble-symbols=${symbol}`, path], {
    encoding: "utf8",
    timeout: 60_000,
  });
}

function firstCallOffset(disassembly: string, functionIndex: number): number {
  const match = new RegExp(`\\bcall\\s+${functionIndex}(?:\\s|$)`).exec(disassembly);
  return match ? match.index : -1;
}

function commandCwdSummary(mode?: CommandCwdVerification): string {
  if (mode === "shared") return ", shared command-cwd startup";
  if (mode === "none") return ", no runtime_proc.cwd or libc profile import";
  return "";
}

function verifyOrderInStart(
  path: string,
  names: Map<string, number>,
  startDisassembly: string,
  hookOffset: number,
  targetSymbol: string,
) {
  const targetIndex = names.get(targetSymbol);
  if (targetIndex === undefined) return;
  const targetOffset = firstCallOffset(startDisassembly, targetIndex);
  if (targetOffset === -1) return;
  assert.ok(
    hookOffset < targetOffset,
    `${path}: __waffle_init_command_cwd must run before ${targetSymbol}`,
  );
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
  );
  assert.ok(
    WebAssembly.Module.exports(module).some(
      (entry) => entry.kind === "function" && entry.name === "_start",
    ),
    `${path}: shared command-cwd startup requires a _start command export`,
  );
  assert.ok(names.has("_start"), `${path}: missing _start function name for startup verification`);
  const hookIndex = names.get("__waffle_init_command_cwd");
  assert.notEqual(
    hookIndex,
    undefined,
    `${path}: missing __waffle_init_command_cwd function name; shared startup object was not preserved`,
  );
  const setterIndex = names.get("__wasilibc_set_initial_cwd");
  assert.notEqual(
    setterIndex,
    undefined,
    `${path}: missing __wasilibc_set_initial_cwd function name; shared libc setter was not linked`,
  );
  const startDisassembly = disassembleSymbol(path, sdk, "_start");
  const hookOffset = firstCallOffset(startDisassembly, hookIndex!);
  assert.notEqual(
    hookOffset,
    -1,
    `${path}: _start does not call __waffle_init_command_cwd; shared startup was not linked`,
  );
  verifyOrderInStart(path, names, startDisassembly, hookOffset, "__wasm_call_ctors");
  const hookDisassembly = disassembleSymbol(path, sdk, "__waffle_init_command_cwd");
  const cwdCallOffset = firstCallOffset(hookDisassembly, cwdImportIndex);
  assert.notEqual(
    cwdCallOffset,
    -1,
    `${path}: __waffle_init_command_cwd does not call runtime_proc.cwd; weak default may have been linked`,
  );
  const setterCallOffset = firstCallOffset(hookDisassembly, setterIndex!);
  assert.notEqual(
    setterCallOffset,
    -1,
    `${path}: __waffle_init_command_cwd does not call __wasilibc_set_initial_cwd`,
  );
  assert.ok(
    cwdCallOffset < setterCallOffset,
    `${path}: __waffle_init_command_cwd must read runtime_proc.cwd before calling __wasilibc_set_initial_cwd`,
  );
  let mainOffset = Infinity;
  for (const symbol of ["__main_void", "__original_main"]) {
    const index = names.get(symbol);
    if (index === undefined) continue;
    const offset = firstCallOffset(startDisassembly, index);
    if (offset >= 0) mainOffset = Math.min(mainOffset, offset);
  }
  assert.ok(Number.isFinite(mainOffset), `${path}: shared command dispatch was not preserved`);
  assert.ok(
    hookOffset < mainOffset,
    `${path}: __waffle_init_command_cwd must run before __main_void or __original_main`,
  );
}

function findRuntimeProcCwdImport(module: WebAssembly.Module): number {
  const functionImports = WebAssembly.Module.imports(module).filter(
    (entry) => entry.kind === "function",
  );
  return functionImports.findIndex(
    (entry) => entry.module === "runtime_proc" && entry.name === "cwd",
  );
}

/**
 * The `runtime_fs` imports of Waffle's libc profile. Only `waffle-command-cwd.o` defines the hooks
 * that import them, so a stock link imports none (docs/wasi-libc.md).
 */
export const waffleLibcProfileImports: ReadonlySet<string> = new Set([
  "umask",
  "path_open_mode",
  "path_create_directory_mode",
  "fd_filestat_ext",
  "path_filestat_ext",
  "path_access",
  "fd_filestat_set_mode",
  "path_filestat_set_mode",
  "chdir",
  "fchdir",
  "getcwd",
]);

const retiredRuntimeFsImports: ReadonlySet<string> = new Set([
  "fd_filestat_get_ext",
  "path_filestat_get_ext",
]);

export function assertNoRetiredRuntimeFsImports(path: string, module: WebAssembly.Module) {
  for (const entry of WebAssembly.Module.imports(module)) {
    assert.ok(
      entry.module !== "runtime_fs" || !retiredRuntimeFsImports.has(entry.name),
      `${path}: guest imports retired runtime_fs.${entry.name}; rebuild against the 88-byte length-checked filestat ABI`,
    );
  }
}

function verifyNoLibcProfileImports(path: string, module: WebAssembly.Module) {
  for (const entry of WebAssembly.Module.imports(module)) {
    assert.ok(
      entry.module !== "runtime_fs" || !waffleLibcProfileImports.has(entry.name),
      `${path}: standalone stock-WASI or reactor guest must not import runtime_fs.${entry.name}; only waffle-command-cwd.o links Waffle's libc profile`,
    );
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
  );
  for (const name of required)
    assert.ok(present.has(name), `${path}: missing required import ${name}`);
}

function verifyCommandCwd(
  path: string,
  sdk: string,
  module: WebAssembly.Module,
  names: Map<string, number>,
  mode?: CommandCwdVerification,
) {
  if (mode === undefined) return;
  const cwdImportIndex = findRuntimeProcCwdImport(module);
  if (mode === "none") {
    assert.equal(
      cwdImportIndex,
      -1,
      `${path}: standalone stock-WASI or reactor guest must not import runtime_proc.cwd`,
    );
    assert.ok(
      !names.has("__wasilibc_set_initial_cwd"),
      `${path}: standalone stock-WASI or reactor guest must not link __wasilibc_set_initial_cwd`,
    );
    verifyNoLibcProfileImports(path, module);
    return;
  }
  verifySharedCommandCwd(path, sdk, module, names, cwdImportIndex);
}

const signalImports = ["signal", "signal_mask"];

function runtimeProcImports(module: WebAssembly.Module): string[] {
  return WebAssembly.Module.imports(module)
    .filter((entry) => entry.module === "runtime_proc")
    .map((entry) => entry.name);
}

function verifyRuntimeProc(
  path: string,
  module: WebAssembly.Module,
  names: Map<string, number>,
  mode?: RuntimeProcVerification,
) {
  if (mode === undefined) return;
  const imported = runtimeProcImports(module);
  if (mode === "none") {
    assert.deepEqual(imported, [], `${path}: stock guest must not import runtime_proc`);
    assert.ok(
      !names.has("__waffle_abort"),
      `${path}: stock guest must not link __waffle_abort; abort must stay a trap`,
    );
    return;
  }
  for (const name of signalImports) {
    assert.ok(imported.includes(name), `${path}: signal guest is missing runtime_proc.${name}`);
  }
  assert.ok(
    names.has("__waffle_abort"),
    `${path}: signal guest did not resolve abort's __waffle_abort hook`,
  );
}

const forkProfileImports = ["fork_begin", "fork_restore", "fork_exit"] as const;

function skipSignedLeb(reader: Reader): void {
  for (let count = 0; count < 10; count++) {
    const byte = reader.slice(1)[0]!;
    if (!(byte & 0x80)) return;
  }
  throw new Error("oversized signed Wasm integer");
}

function skipConstExpr(reader: Reader, path: string): void {
  for (;;) {
    const opcode = reader.slice(1)[0]!;
    if (opcode === 0x0b) return;
    if (opcode === 0x41 || opcode === 0x42 || opcode === 0xd0) {
      skipSignedLeb(reader);
      continue;
    }
    if (opcode === 0x43) {
      reader.slice(4);
      continue;
    }
    if (opcode === 0x44) {
      reader.slice(8);
      continue;
    }
    if (opcode === 0x23 || opcode === 0xd2) {
      reader.integer();
      continue;
    }
    if (
      opcode === 0x6a ||
      opcode === 0x6b ||
      opcode === 0x6c ||
      opcode === 0x7c ||
      opcode === 0x7d ||
      opcode === 0x7e
    ) {
      continue;
    }
    throw new Error(`${path}: unsupported constant-expression opcode 0x${opcode.toString(16)}`);
  }
}

function inspectGlobalSection(path: string, section: Reader): number {
  const count = section.integer();
  let mutableIndex = -1;
  for (let index = 0; index < count; index++) {
    const valueType = section.slice(1)[0]!;
    const mutable = section.slice(1)[0]!;
    skipConstExpr(section, path);
    if (mutable === 0) continue;
    assert.equal(
      mutableIndex,
      -1,
      `${path}: fork profile allows only __stack_pointer as a mutable global (found second mutable global ${index})`,
    );
    assert.equal(
      valueType,
      0x7f,
      `${path}: fork profile mutable global ${index} must be i32 __stack_pointer`,
    );
    mutableIndex = index;
  }
  return mutableIndex;
}

function inspectDataSection(path: string, section: Reader): void {
  const count = section.integer();
  for (let index = 0; index < count; index++) {
    const flags = section.integer();
    assert.notEqual(flags, 1, `${path}: fork profile forbids passive data segments`);
    if (flags === 2) section.integer();
    if (flags === 0 || flags === 2) skipConstExpr(section, path);
    section.slice(section.integer());
  }
}

function inspectForkBinarySections(path: string, bytes: Uint8Array) {
  const reader = new Reader(bytes);
  reader.slice(8);
  let hasTagSection = false;
  let stackPointerGlobal = -1;
  while (reader.offset < bytes.length) {
    const kind = reader.integer();
    const section = new Reader(reader.slice(reader.integer()));
    if (kind === 6) stackPointerGlobal = inspectGlobalSection(path, section);
    else if (kind === 11) inspectDataSection(path, section);
    else if (kind === 13) hasTagSection = true;
  }
  return { hasTagSection, stackPointerGlobal };
}

interface DisassembledFunction {
  readonly name: string;
  readonly lines: readonly string[];
}

function splitDisassemblyFunctions(disassembly: string): DisassembledFunction[] {
  const functions: DisassembledFunction[] = [];
  let current: { name: string; lines: string[] } | undefined;
  for (const rawLine of disassembly.split("\n")) {
    const header = /^[0-9a-f]+\s+<([^>]+)>:\s*$/.exec(rawLine);
    if (header) {
      current = { name: header[1]!, lines: [] };
      functions.push(current);
      continue;
    }
    if (!current) continue;
    const stripped = rawLine.replace(/#.*$/, "");
    current.lines.push(stripped);
  }
  return functions;
}

const legacyEhMnemonics = new Set(["try", "catch", "catch_all", "delegate", "rethrow"]);
const tableMutationMnemonics = new Set([
  "table.set",
  "table.grow",
  "table.init",
  "table.copy",
  "table.fill",
]);
const landingBlockStartMnemonics = new Set([
  "if",
  "else",
  "block",
  "loop",
  "try_table",
  "try",
  "catch",
]);
const landingBlockEndMnemonics = new Set([
  "return",
  "br",
  "br_if",
  "br_table",
  "end",
  "else",
  "unreachable",
]);
const landingMemoryLoadPattern = /^(?:i32|i64|f32|f64|v128)\.load/;

function instructionMnemonic(line: string): string | undefined {
  const tabMatch = /\t([a-z][a-z0-9_.]*)\b/.exec(line);
  if (tabMatch) return tabMatch[1];
  const plainMatch = /^\s*([a-z][a-z0-9_.]*)\b/.exec(line);
  return plainMatch?.[1];
}

function checkLandingSite(
  path: string,
  fnName: string,
  lines: readonly string[],
  callIndex: number,
  spSetPattern: RegExp | undefined,
): void {
  if (spSetPattern) {
    for (let index = callIndex - 1; index >= 0; index--) {
      const line = lines[index]!;
      const mnemonic = instructionMnemonic(line);
      if (mnemonic !== undefined && landingBlockStartMnemonics.has(mnemonic)) break;
      assert.ok(
        !spSetPattern.test(line),
        `${path}: fork landing site in ${fnName} allocates a frame before fork_restore`,
      );
    }
  }
  for (let index = callIndex + 1; index < lines.length; index++) {
    const line = lines[index]!;
    const mnemonic = instructionMnemonic(line);
    if (mnemonic !== undefined && landingBlockEndMnemonics.has(mnemonic)) break;
    assert.ok(
      mnemonic === undefined || !landingMemoryLoadPattern.test(mnemonic),
      `${path}: fork landing site in ${fnName} reads linear memory after fork_restore`,
    );
    if (spSetPattern) {
      assert.ok(
        !spSetPattern.test(line),
        `${path}: fork landing site in ${fnName} mutates __stack_pointer after fork_restore`,
      );
    }
  }
}

function verifyForkLandingFunctions(
  path: string,
  disassembly: string,
  forkRestoreIndex: number,
  stackPointerGlobal: number,
): void {
  const functions = splitDisassemblyFunctions(disassembly);
  for (const fn of functions) {
    for (const line of fn.lines) {
      const mnemonic = instructionMnemonic(line);
      if (mnemonic === undefined) continue;
      assert.ok(
        !legacyEhMnemonics.has(mnemonic),
        `${path}: fork profile forbids legacy EH opcodes; compile and link with -wasm-use-legacy-eh=false`,
      );
      assert.ok(
        !tableMutationMnemonics.has(mnemonic),
        `${path}: fork profile forbids mutable table instructions`,
      );
    }
  }
  const callRestorePattern = new RegExp(`\\bcall\\s+${forkRestoreIndex}(?:\\s|$)`);
  const spSetPattern =
    stackPointerGlobal >= 0
      ? new RegExp(`\\bglobal\\.set\\s+${stackPointerGlobal}(?:\\s|$)`)
      : undefined;
  let restoreCallers = 0;
  for (const fn of functions) {
    const callLines: number[] = [];
    for (let index = 0; index < fn.lines.length; index++) {
      if (callRestorePattern.test(fn.lines[index]!)) callLines.push(index);
    }
    if (callLines.length === 0) continue;
    restoreCallers++;
    const isInlinedForkSite = fn.lines.some((line) => instructionMnemonic(line) === "try_table");
    if (!isInlinedForkSite && spSetPattern) {
      assert.ok(
        !fn.lines.some((line) => spSetPattern.test(line)),
        `${path}: fork landing helper ${fn.name} allocates a post-snapshot stack frame`,
      );
    }
    for (const callLine of callLines) {
      checkLandingSite(path, fn.name, fn.lines, callLine, spSetPattern);
    }
  }
  assert.ok(restoreCallers > 0, `${path}: no function calls runtime_proc.fork_restore`);
}

function verifyForkProfile(
  path: string,
  sdk: string,
  bytes: Uint8Array,
  module: WebAssembly.Module,
  mode?: ForkProfileVerification,
): void {
  if (mode === undefined) return;
  const imported = runtimeProcImports(module);
  if (mode === "none") {
    for (const name of forkProfileImports) {
      assert.ok(
        !imported.includes(name),
        `${path}: non-fork guest must not import runtime_proc.${name}`,
      );
    }
    return;
  }
  for (const name of forkProfileImports) {
    assert.ok(imported.includes(name), `${path}: fork guest is missing runtime_proc.${name}`);
  }
  const imports = WebAssembly.Module.imports(module);
  for (const entry of imports) {
    assert.ok(
      entry.kind !== "table" && entry.kind !== "global",
      `${path}: fork profile forbids imported ${entry.kind} ${entry.module}.${entry.name}`,
    );
  }
  const functionImports = imports.filter((entry) => entry.kind === "function");
  const forkRestoreIndex = functionImports.findIndex(
    (entry) => entry.module === "runtime_proc" && entry.name === "fork_restore",
  );
  const sections = inspectForkBinarySections(path, bytes);
  const hasTag = sections.hasTagSection || imports.some((entry) => String(entry.kind) === "tag");
  assert.ok(hasTag, `${path}: fork guest is missing a Wasm exception tag for SjLj`);
  const disassembly = execFileSync(resolve(sdk, "bin/llvm-objdump"), ["-d", path], {
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  verifyForkLandingFunctions(path, disassembly, forkRestoreIndex, sections.stackPointerGlobal);
}

export interface StandaloneWasiVerification {
  /** Allow explicit low-level ABI probe fixtures that declare their own `runtime_proc.cwd` import. */
  readonly allowDirectAbiProbe?: boolean;
}

/**
 * Verify a standalone stock-WASI or raw-Wasm artifact that intentionally bypasses
 * Waffle's patched libc scanner and 256 MiB program memory cap (for example the VFS
 * benchmark guest, stock SDK preopen control, or low-level ABI probe).
 */
export function verifyStandaloneWasiModule(path: string, options: StandaloneWasiVerification = {}) {
  const bytes = readFileSync(path);
  const module = new WebAssembly.Module(bytes);
  assertNoRetiredRuntimeFsImports(path, module);
  const cwdImportIndex = findRuntimeProcCwdImport(module);
  const names = functionNames(module);
  assert.ok(
    !names.has("__wasilibc_set_initial_cwd"),
    `${path}: standalone stock-WASI artifact must not link shared __wasilibc_set_initial_cwd`,
  );
  verifyNoLibcProfileImports(path, module);
  if (options.allowDirectAbiProbe) {
    assert.notEqual(
      cwdImportIndex,
      -1,
      `${path}: direct ABI probe artifact is missing expected runtime_proc.cwd import`,
    );
    return;
  }
  assert.equal(
    cwdImportIndex,
    -1,
    `${path}: standalone stock-WASI artifact must not import runtime_proc.cwd`,
  );
  verifyRuntimeProc(path, module, names, "none");
}

export function verifyWasiGuest(path: string, options: WasiGuestVerification = {}) {
  const sdk = options.sdk ?? process.env.WASI_SDK_PATH ?? "/work/cache/wasi-sdk-34.0-x86_64-linux";
  const bytes = readFileSync(path);
  const module = new WebAssembly.Module(bytes);
  assertNoRetiredRuntimeFsImports(path, module);
  const imports = WebAssembly.Module.imports(module);
  // Guests own their only memory. The defined-memory section below cannot
  // account for additional host-provided memories, even when it is capped.
  assert.ok(
    !imports.some((entry) => entry.kind === "memory"),
    `${path}: guest memory must not be imported`,
  );
  const names = functionNames(module);
  // close() keeps libc's weak no-op __wasilibc_populate_preopens when nothing links the real
  // scanner. Every real scanner imports fd_prestat_get, so without it no code scans.
  const hasScanner =
    names.has("__wasilibc_populate_preopens") &&
    imports.some(
      (entry) => entry.module === "wasi_snapshot_preview1" && entry.name === "fd_prestat_get",
    );
  if (hasScanner) verifyPatchedScanner(path, sdk, names);
  else verifyMissingScanner(path, module, names, options.filesystemAdapter);
  verifyCommandCwd(path, sdk, module, names, options.commandCwd);
  verifyRequiredImports(path, imports, options.requiredImports);
  // A Waffle command link resolves abort's SIGABRT hook whenever abort is linked.
  const commandAbort = options.commandCwd === "shared" && names.has("abort");
  const runtimeProc = options.runtimeProc ?? (commandAbort ? "signals" : undefined);
  verifyRuntimeProc(path, module, names, runtimeProc);
  verifyForkProfile(path, sdk, bytes, module, options.forkProfile);
  verifyCappedMemory(path, bytes);
  const cwdSummary = commandCwdSummary(options.commandCwd);
  process.stdout.write(
    `Verified ${hasScanner ? "patched preopen scanner" : "no retained libc filesystem code"}${cwdSummary} and 256 MiB cap: ${path}\n`,
  );
}

function cli(args: string[]) {
  if (args[0] === "--prepare") {
    const root = args[1];
    const waffle = args[2];
    const sysroot = args[3];
    if ((args.length !== 3 && args.length !== 4) || root === undefined || waffle === undefined) {
      throw new Error("Internal sysroot builder arguments missing");
    }
    prepareSysroot(sysroot === undefined ? { root, waffle } : { root, waffle, sysroot });
    return;
  }
  assert.ok(args.length > 0, "Pass final Wasm guest paths to inspect");
  const adapter = process.env.WASI_FILESYSTEM_ADAPTER;
  const options = adapter ? { filesystemAdapter: adapter } : {};
  for (const path of args) verifyWasiGuest(resolve(path), options);
}

if (process.argv[1] && resolve(process.argv[1]) === helper) cli(process.argv.slice(2));
