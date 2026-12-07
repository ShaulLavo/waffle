import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { YAML } from "bun";
import { wasiBuildConfiguration } from "./program-build-tools.ts";
import {
  programOptimizationEnvironment,
  programOptimizationFlags,
  programOptimizationPolicy,
  programReleaseEnvironment,
} from "./program-optimize.ts";

export interface ExecutableFingerprint {
  readonly command: string;
  readonly binarySha256: string;
}

export interface CompilerFingerprint {
  readonly command: string;
  readonly version: string;
  readonly sysroot: string;
  readonly binarySha256: string;
  readonly sysrootBinarySha256: string | null;
  readonly wrapper: ExecutableFingerprint | null;
  readonly workspaceWrapper: ExecutableFingerprint | null;
}

export interface NodeToolchainFingerprint {
  readonly version: string;
  readonly zlib: string;
  readonly brotli: string;
  readonly binarySha256: string;
}

export interface CargoToolchainFingerprint {
  readonly command: string;
  readonly version: string;
  readonly binarySha256: string;
  readonly effectiveConfig: unknown;
}

export interface WasiSdkFingerprint {
  readonly identity: string;
  readonly version: string;
  readonly treeSha256: string;
}

export interface WasmOptFingerprint {
  readonly version: string;
  readonly binarySha256: string;
  readonly policy: string;
  readonly flags: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly releaseEnv: Readonly<Record<string, string>>;
}

export interface HostToolFingerprint {
  readonly command: string;
  readonly version: string;
  readonly binarySha256: string;
}

export const defaultBuildEnvPattern =
  /^(CARGO(?:$|_)|RUSTFLAGS$|RUSTC(?:$|_)|RUSTUP_TOOLCHAIN$|CC$|CFLAGS$|CPPFLAGS$|LDFLAGS$|WASI_SDK_PATH$|WASI_LIBC_JOBS$|WASM_OPT$|BINARYEN_|SOURCE_DATE_EPOCH$)/;

export function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function fileSha256(path: string): string {
  return sha256(readFileSync(path));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function asRecord(value: unknown, label: string): Record<string, unknown> {
  assert.ok(isRecord(value), `Expected mapping for ${label}`);
  return value;
}

export function isDisjointPath(first: string, second: string): boolean {
  const a = resolve(first);
  const b = resolve(second);
  return a !== b && !a.startsWith(b + sep) && !b.startsWith(a + sep);
}

export function assertRealDirectory(path: string, label: string): void {
  const stat = lstatSync(path);
  assert.ok(stat.isDirectory(), `${label} must be a real directory: ${path}`);
}

export function assertRegularFile(path: string, label: string): Buffer {
  const stat = lstatSync(path);
  assert.ok(stat.isFile(), `${label} must be a regular file: ${path}`);
  const bytes = readFileSync(path);
  assert.ok(bytes.length > 0, `${label} is empty: ${path}`);
  return bytes;
}

export function assertExactRegularFiles(
  directory: string,
  expected: readonly string[],
  label: string,
): void {
  assertRealDirectory(directory, label);
  const actual = readdirSync(directory).toSorted();
  const sortedExpected = expected.toSorted();
  assert.deepEqual(actual, sortedExpected, `${label} inventory mismatch`);
  for (const name of actual) {
    assertRegularFile(resolve(directory, name), `${label} entry ${name}`);
  }
}

export function copyTreeFile(source: string, destination: string): void {
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(source, destination);
}

function stepText(step: Record<string, unknown>): string {
  return [step.id, step.name, step.uses, step.run]
    .filter((entry): entry is string => typeof entry === "string")
    .join("\n");
}

function matchesProducerStep(
  step: Record<string, unknown>,
  stepPattern: RegExp,
  envPattern: RegExp,
): boolean {
  if (stepPattern.test(stepText(step))) return true;
  if (!isRecord(step.env)) return false;
  return Object.keys(step.env).some((key) => envPattern.test(key));
}

export interface ExtractProducerRecipeOptions {
  readonly workflowText: string;
  readonly keyStepId: string;
  readonly populateNeedle: string;
  readonly stepPattern: RegExp;
  readonly requiredAnchors: readonly string[];
  readonly label: string;
  readonly envPattern?: RegExp;
}

/** Extracts workflow-level and `jobs.programs` steps that affect a family's staged outputs. */
export function extractProgramsProducerRecipe(options: ExtractProducerRecipeOptions) {
  const workflow = asRecord(YAML.parse(options.workflowText), "workflow");
  const jobs = asRecord(workflow.jobs, "workflow.jobs");
  const programs = asRecord(jobs.programs, "jobs.programs");
  assert.ok(Array.isArray(programs.steps), "jobs.programs.steps must be a list");
  const steps = programs.steps.map((step, index) => asRecord(step, `jobs.programs.steps[${index}]`));

  const keyIndex = steps.findIndex((step) => step.id === options.keyStepId);
  const populateIndex = steps.findIndex((step) =>
    String(step.run ?? "").includes(options.populateNeedle),
  );
  assert.ok(keyIndex >= 0, `Missing ${options.keyStepId} step in jobs.programs`);
  assert.ok(
    populateIndex > keyIndex,
    `Missing ${options.populateNeedle} step after ${options.keyStepId} in jobs.programs`,
  );

  const envPattern = options.envPattern ?? defaultBuildEnvPattern;
  const selectedSteps = steps.filter(
    (step, index) =>
      index < keyIndex ||
      (index <= populateIndex && matchesProducerStep(step, options.stepPattern, envPattern)),
  );
  const serializedSteps = JSON.stringify(selectedSteps);
  for (const anchor of options.requiredAnchors) {
    assert.ok(
      serializedSteps.includes(anchor),
      `${options.label} staged cache key recipe missed required producer anchor: ${anchor}`,
    );
  }

  return {
    workflowEnv: workflow.env ?? null,
    workflowDefaults: workflow.defaults ?? null,
    programsRunsOn: programs["runs-on"] ?? null,
    programsContainer: programs.container ?? null,
    programsDefaults: programs.defaults ?? null,
    programsEnv: programs.env ?? null,
    steps: selectedSteps,
  };
}

export function resolveCommandPath(
  command: string,
  baseDir: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): string {
  if (isAbsolute(command) || command.includes("/") || command.includes(sep)) {
    return realpathSync(resolve(baseDir, command));
  }
  const located = execFileSync("sh", ["-c", 'command -v "$1"', "sh", command], {
    cwd,
    env,
    encoding: "utf8",
  }).trim();
  assert.ok(located.length > 0, `Could not resolve executable: ${command}`);
  return realpathSync(resolve(cwd, located));
}

function cargoConfigProbeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, RUSTC_BOOTSTRAP: "1" };
}

export function readEffectiveCargoConfig(
  cargoCommand: string,
  root: string,
  env: NodeJS.ProcessEnv,
): string {
  return execFileSync(cargoCommand, ["-Z", "unstable-options", "config", "get", "--show-origin"], {
    cwd: root,
    env: cargoConfigProbeEnv(env),
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function parseOriginFromShowOriginLine(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let index = 0; index < line.length; index++) {
    const ch = line[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") return line.slice(index + 1).trim();
  }
  throw new Error(`Missing origin comment in cargo config get --show-origin output: ${line}`);
}

function cargoOriginBaseDir(origin: string, root: string): string {
  if (origin.startsWith("environment variable ")) return root;
  if (origin.startsWith("--config ")) return root;
  assert.ok(isAbsolute(origin), `Unsupported cargo config origin: ${origin}`);
  return dirname(dirname(origin));
}

function queryCargoBuildProgram(
  cargoCommand: string,
  key: "build.rustc" | "build.rustc-wrapper" | "build.rustc-workspace-wrapper",
  root: string,
  env: NodeJS.ProcessEnv,
): { readonly command: string; readonly baseDir: string } | null {
  const probeEnv = cargoConfigProbeEnv(env);
  const valueResult = spawnSync(
    cargoCommand,
    ["-Z", "unstable-options", "config", "get", "--format=json-value", key],
    { cwd: root, env: probeEnv, encoding: "utf8" },
  );
  if (valueResult.status !== 0) {
    const stderr = valueResult.stderr ?? "";
    if (stderr.includes(`config value \`${key}\` is not set`)) return null;
    throw new Error(`cargo config get ${key} failed (${valueResult.status}): ${stderr}`);
  }
  const value: unknown = JSON.parse(valueResult.stdout);
  assert.equal(typeof value, "string", `Expected string for cargo config ${key}`);
  if ((value as string).length === 0) return null;

  const originOutput = execFileSync(
    cargoCommand,
    ["-Z", "unstable-options", "config", "get", "--show-origin", key],
    { cwd: root, env: probeEnv, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
  );
  const firstLine = originOutput.split("\n")[0] ?? "";
  const origin = parseOriginFromShowOriginLine(firstLine);
  return { command: value as string, baseDir: cargoOriginBaseDir(origin, root) };
}

function resolveEffectiveWrapper(
  envVar: "RUSTC_WRAPPER" | "RUSTC_WORKSPACE_WRAPPER",
  cargoKey: "build.rustc-wrapper" | "build.rustc-workspace-wrapper",
  cargoCommand: string,
  root: string,
  env: NodeJS.ProcessEnv,
): ExecutableFingerprint | null {
  const fromEnv = env[envVar];
  if (fromEnv !== undefined) {
    if (fromEnv.length === 0) return null;
    return {
      command: fromEnv,
      binarySha256: fileSha256(resolveCommandPath(fromEnv, root, root, env)),
    };
  }
  const fromCargo = queryCargoBuildProgram(cargoCommand, cargoKey, root, env);
  if (!fromCargo) return null;
  const resolved = resolveCommandPath(fromCargo.command, fromCargo.baseDir, root, env);
  return { command: fromCargo.command, binarySha256: fileSha256(resolved) };
}

export function measureEffectiveCompiler(
  cargoCommand: string,
  root: string,
  env: NodeJS.ProcessEnv,
): CompilerFingerprint {
  const rustcSpec =
    env.RUSTC && env.RUSTC.length > 0
      ? { command: env.RUSTC, baseDir: root }
      : (queryCargoBuildProgram(cargoCommand, "build.rustc", root, env) ?? {
          command: "rustc",
          baseDir: root,
        });

  const rustcPath = resolveCommandPath(rustcSpec.command, rustcSpec.baseDir, root, env);
  const execCommand =
    isAbsolute(rustcSpec.command) ||
    rustcSpec.command.includes("/") ||
    rustcSpec.command.includes(sep)
      ? resolve(rustcSpec.baseDir, rustcSpec.command)
      : rustcSpec.command;
  const version = execFileSync(execCommand, ["--version", "--verbose"], {
    cwd: root,
    env,
    encoding: "utf8",
  }).trim();
  const sysroot = execFileSync(execCommand, ["--print", "sysroot"], {
    cwd: root,
    env,
    encoding: "utf8",
  }).trim();
  const sysrootRustc = resolve(sysroot, "bin/rustc");

  return {
    command: rustcSpec.command,
    version,
    sysroot,
    binarySha256: fileSha256(rustcPath),
    sysrootBinarySha256: existsSync(sysrootRustc) ? fileSha256(realpathSync(sysrootRustc)) : null,
    wrapper: resolveEffectiveWrapper("RUSTC_WRAPPER", "build.rustc-wrapper", cargoCommand, root, env),
    workspaceWrapper: resolveEffectiveWrapper(
      "RUSTC_WORKSPACE_WRAPPER",
      "build.rustc-workspace-wrapper",
      cargoCommand,
      root,
      env,
    ),
  };
}

export function measureCargoToolchain(root: string, env: NodeJS.ProcessEnv): {
  readonly compiler: CompilerFingerprint;
  readonly cargo: CargoToolchainFingerprint;
} {
  const cargoCommand = "cargo";
  const cargoPath = resolveCommandPath(cargoCommand, root, root, env);
  return {
    compiler: measureEffectiveCompiler(cargoCommand, root, env),
    cargo: {
      command: cargoCommand,
      version: execFileSync(cargoCommand, ["--version"], {
        cwd: root,
        env,
        encoding: "utf8",
      }).trim(),
      binarySha256: fileSha256(cargoPath),
      effectiveConfig: readEffectiveCargoConfig(cargoCommand, root, env),
    },
  };
}

function hashSymlinkEntry(
  hash: ReturnType<typeof createHash>,
  sdkRealRoot: string,
  fullPath: string,
  relKey: string,
): void {
  const linkTarget = readlinkSync(fullPath);
  hash.update(`L\0${relKey}\0${linkTarget}\0`);
  if (!existsSync(fullPath)) return;
  const resolvedTarget = realpathSync(fullPath);
  const insideSdk =
    resolvedTarget === sdkRealRoot || resolvedTarget.startsWith(sdkRealRoot + sep);
  if (insideSdk) return;
  const targetStat = statSync(resolvedTarget);
  if (targetStat.isFile()) {
    hash.update(`X\0${relKey}\0${targetStat.size}\0`);
    hash.update(readFileSync(resolvedTarget));
  }
}

/** Hashes every directory, regular file, and symlink in a directory tree (e.g. WASI SDK). */
export function hashDirectoryTree(rootDirectory: string): string {
  const sdkRealRoot = realpathSync(rootDirectory);
  const hash = createHash("sha256");
  const walk = (directory: string, relativePrefix: string): void => {
    for (const name of readdirSync(directory).toSorted()) {
      const fullPath = join(directory, name);
      const relKey = relativePrefix ? `${relativePrefix}/${name}` : name;
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        hashSymlinkEntry(hash, sdkRealRoot, fullPath, relKey);
      } else if (stat.isDirectory()) {
        hash.update(`D\0${relKey}\0`);
        walk(fullPath, relKey);
      } else if (stat.isFile()) {
        hash.update(`F\0${relKey}\0${stat.size}\0`);
        hash.update(readFileSync(fullPath));
      }
    }
  };
  walk(sdkRealRoot, "");
  return hash.digest("hex");
}

export function measureNodeToolchain(root: string, env: NodeJS.ProcessEnv): NodeToolchainFingerprint {
  const output = execFileSync(
    "node",
    [
      "-e",
      'const fs = require("node:fs"); console.log(JSON.stringify({ version: process.version, zlib: process.versions.zlib, brotli: process.versions.brotli, path: fs.realpathSync(process.execPath) }));',
    ],
    { cwd: root, env, encoding: "utf8" },
  );
  const parsed: unknown = JSON.parse(output);
  const info = asRecord(parsed, "node toolchain info");
  assert.ok(
    typeof info.version === "string" &&
      typeof info.zlib === "string" &&
      typeof info.brotli === "string" &&
      typeof info.path === "string",
    "Unexpected node toolchain info",
  );
  return {
    version: info.version,
    zlib: info.zlib,
    brotli: info.brotli,
    binarySha256: fileSha256(info.path),
  };
}

export function measureWasiSdk(root: string, env: NodeJS.ProcessEnv): WasiSdkFingerprint {
  const wasiConfig = wasiBuildConfiguration(
    { root, waffle: resolve(root, "packages/waffle"), env },
    { commandCwd: true },
  );
  return {
    identity: wasiConfig.identity,
    version: readFileSync(resolve(wasiConfig.sdk, "VERSION"), "utf8"),
    treeSha256: hashDirectoryTree(wasiConfig.sdk),
  };
}

export function measureWasmOpt(root: string, env: NodeJS.ProcessEnv): WasmOptFingerprint {
  const wasmOptPath = realpathSync(
    resolve(env.WASM_OPT ?? resolve(root, ".build/binaryen-version_133/bin/wasm-opt")),
  );
  const wasmOptVersion = execFileSync(wasmOptPath, ["--version"], {
    cwd: root,
    env: programOptimizationEnvironment,
    encoding: "utf8",
  }).trim();
  return {
    version: wasmOptVersion,
    binarySha256: fileSha256(wasmOptPath),
    policy: programOptimizationPolicy,
    flags: programOptimizationFlags,
    env: programOptimizationEnvironment,
    releaseEnv: programReleaseEnvironment,
  };
}

export function measureHostTool(
  command: string,
  versionArgs: readonly string[],
  root: string,
  env: NodeJS.ProcessEnv,
): HostToolFingerprint {
  const resolved = resolveCommandPath(command, root, root, env);
  const version = execFileSync(resolved, versionArgs, {
    cwd: root,
    env,
    encoding: "utf8",
  })
    .trim()
    .split("\n")[0]!;
  return { command, version, binarySha256: fileSha256(resolved) };
}

export function hashTrackedInputs(
  root: string,
  trackedPaths: readonly string[],
  label: string,
): { path: string; sha256: string }[] {
  const output = execFileSync("git", ["ls-files", "-z", "--"].concat(trackedPaths), {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const files = output
    .split("\0")
    .filter((entry) => entry.length > 0)
    .toSorted();
  assert.ok(files.length > 0, `No tracked ${label} input files found`);
  return files.map((path) => ({ path, sha256: fileSha256(resolve(root, path)) }));
}

export function effectiveBuildEnv(
  env: NodeJS.ProcessEnv,
  pattern = defaultBuildEnvPattern,
): Record<string, string> {
  const selected: Record<string, string> = {};
  for (const key of Object.keys(env).toSorted()) {
    const value = env[key];
    if (value !== undefined && pattern.test(key)) selected[key] = value;
  }
  return selected;
}

export function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  assert.ok(
    typeof value === "string" && value.length > 0,
    `Missing required environment variable: ${name}`,
  );
  return value;
}
