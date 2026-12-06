import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { TOML, YAML } from "bun";
import { wasiBuildConfiguration } from "../../../tools/program-build-tools.ts";
import { programLocaleImplementation } from "../../../tools/program-locales/prepare.ts";
import {
  programOptimizationEnvironment,
  programOptimizationFlags,
  programOptimizationPolicy,
  programReleaseEnvironment,
} from "../../../tools/program-optimize.ts";
import { clearOracleIdentity } from "./build-clear.ts";
import { familyRecipe, workspaceRoot } from "./build-config.ts";

export interface CoreutilsExecutableFingerprint {
  readonly command: string;
  readonly binarySha256: string;
}

export interface CoreutilsCompilerFingerprint {
  readonly manifestDir: string;
  readonly command: string;
  readonly version: string;
  readonly sysroot: string;
  readonly binarySha256: string;
  readonly sysrootBinarySha256: string | null;
  readonly wrapper: CoreutilsExecutableFingerprint | null;
  readonly workspaceWrapper: CoreutilsExecutableFingerprint | null;
}

export interface CoreutilsStagedKeyToolchains {
  readonly node: {
    readonly version: string;
    readonly zlib: string;
    readonly brotli: string;
    readonly binarySha256: string;
  };
  readonly bun: {
    readonly version: string;
    readonly revision: string;
  };
  readonly compilers: readonly CoreutilsCompilerFingerprint[];
  readonly cargo: {
    readonly command: string;
    readonly version: string;
    readonly binarySha256: string;
  };
  readonly wasiSdk: {
    readonly identity: string;
    readonly version: string;
    readonly treeSha256: string;
  };
  readonly wasmOpt: {
    readonly version: string;
    readonly binarySha256: string;
    readonly policy: string;
    readonly flags: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly releaseEnv: Readonly<Record<string, string>>;
  };
  readonly clearOracle: unknown;
  readonly locales: unknown;
}

export interface CoreutilsStagedKeyOptions {
  readonly root?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly workflowText?: string;
  readonly toolchains?: CoreutilsStagedKeyToolchains;
  readonly fileHashes?: readonly { readonly path: string; readonly sha256: string }[];
  readonly cargoConfigs?: readonly { readonly path: string; readonly sha256: string }[];
}

const buildEnvPattern =
  /^(CARGO(?:$|_)|RUSTFLAGS$|RUSTC(?:$|_)|RUSTUP_TOOLCHAIN$|CC$|CFLAGS$|CPPFLAGS$|LDFLAGS$|WASI_SDK_PATH$|WASI_LIBC_JOBS$|WASM_OPT$|BINARYEN_|SOURCE_DATE_EPOCH$)/;

const producerStepPattern =
  /coreutils|checksum|staged-cache|rust-build-cache|program-optimizer|wasi-sdk|wasi-libc|rust-toolchain|setup-tools|GITHUB_ENV|GITHUB_PATH/i;

const requiredProducerAnchors = [
  "setup-tools",
  "wasi-sdk",
  "program-optimizer",
  "rust-toolchain",
  "build:echo",
  "build:utilities",
  "build:clear",
  "build:checksums",
  "build:remaining",
  "staged-cache.ts populate",
] as const;

const coreutilsManifestDirs = [
  "packages/coreutils",
  "packages/coreutils/crates/echo",
  "packages/coreutils/crates/date",
  "packages/coreutils/crates/cut",
  "packages/coreutils/crates/tr",
  "packages/coreutils/crates/wc",
  "packages/coreutils/crates/checksums",
  "packages/coreutils/crates/utilities",
] as const;

export const coreutilsStagedTrackedInputPaths = [
  ".cargo",
  "bun.lock",
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain.toml",
  ".github/actions/program-optimizer",
  ".github/actions/setup-tools",
  ".github/actions/rust-build-cache",
  "packages/waffle/scripts/build-wasi-libc.sh",
  "packages/waffle/patches/wasi-libc",
  "tools/program-build-tools.ts",
  "tools/program-optimize.ts",
  "tools/program-derivation.ts",
  "tools/program-symbols.ts",
  "tools/program-package.ts",
  "tools/wasi-command-startup-inventory.ts",
  "tools/program-locales",
  "packages/program-support",
  "packages/process-consumer",
  "packages/coreutils/.cargo",
  "packages/coreutils/Cargo.toml",
  "packages/coreutils/package.json",
  "packages/coreutils/package-artifacts.json",
  "packages/coreutils/programs.provisional.json",
  "packages/coreutils/sources.lock.json",
  "packages/coreutils/src",
  "packages/coreutils/crates",
  "packages/coreutils/vendor",
  "packages/coreutils/clear",
  "packages/coreutils/provenance",
  "packages/coreutils/scripts",
] as const;

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function fileSha256(path: string): string {
  return sha256(readFileSync(path));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown, label: string): Record<string, unknown> {
  assert.ok(isRecord(value), `Expected mapping for ${label}`);
  return value;
}

function stepText(step: Record<string, unknown>): string {
  return [step.id, step.name, step.uses, step.run]
    .filter((entry): entry is string => typeof entry === "string")
    .join("\n");
}

function isCoreutilsProducerStep(step: Record<string, unknown>): boolean {
  if (producerStepPattern.test(stepText(step))) return true;
  if (!isRecord(step.env)) return false;
  return Object.keys(step.env).some((key) => buildEnvPattern.test(key));
}

/** Extracts the workflow-level and `programs` job producer configuration that affects Coreutils outputs. */
export function extractCoreutilsProducerRecipe(workflowText: string) {
  const workflow = record(YAML.parse(workflowText), "workflow");
  const jobs = record(workflow.jobs, "workflow.jobs");
  const programs = record(jobs.programs, "jobs.programs");
  assert.ok(Array.isArray(programs.steps), "jobs.programs.steps must be a list");
  const steps = programs.steps.map((step, index) => record(step, `jobs.programs.steps[${index}]`));

  const keyIndex = steps.findIndex((step) => step.id === "coreutils-staged-key");
  const populateIndex = steps.findIndex((step) =>
    String(step.run ?? "").includes("staged-cache.ts populate"),
  );
  assert.ok(keyIndex >= 0, "Missing coreutils-staged-key step in jobs.programs");
  assert.ok(
    populateIndex > keyIndex,
    "Missing staged-cache.ts populate step after coreutils-staged-key in jobs.programs",
  );

  const selectedSteps = steps.filter(
    (step, index) => index < keyIndex || (index <= populateIndex && isCoreutilsProducerStep(step)),
  );
  const serializedSteps = JSON.stringify(selectedSteps);
  for (const anchor of requiredProducerAnchors) {
    assert.ok(
      serializedSteps.includes(anchor),
      `Coreutils staged cache key recipe missed required producer anchor: ${anchor}`,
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

function resolveCommandPath(command: string, cwd: string, env: NodeJS.ProcessEnv): string {
  if (isAbsolute(command) || command.includes("/") || command.includes(sep)) {
    return realpathSync(resolve(cwd, command));
  }
  const located = execFileSync("sh", ["-c", 'command -v "$1"', "sh", command], {
    cwd,
    env,
    encoding: "utf8",
  }).trim();
  assert.ok(located.length > 0, `Could not resolve executable: ${command}`);
  return realpathSync(located);
}

function cargoHomeDir(root: string, env: NodeJS.ProcessEnv): string {
  if (env.CARGO_HOME && env.CARGO_HOME.length > 0) return resolve(root, env.CARGO_HOME);
  return resolve(env.HOME ?? homedir(), ".cargo");
}

function ancestorChain(startDir: string): string[] {
  const dirs: string[] = [];
  let current = resolve(startDir);
  for (;;) {
    dirs.push(current);
    const parent = dirname(current);
    if (parent === current) return dirs;
    current = parent;
  }
}

function cargoConfigFilesInPrecedence(startDir: string, root: string, env: NodeJS.ProcessEnv): string[] {
  const candidates: string[] = [];
  for (const dir of ancestorChain(startDir)) {
    candidates.push(resolve(dir, ".cargo/config.toml"), resolve(dir, ".cargo/config"));
  }
  const cargoHome = cargoHomeDir(root, env);
  candidates.push(resolve(cargoHome, "config.toml"), resolve(cargoHome, "config"));
  return candidates.filter((filePath) => existsSync(filePath) && statSync(filePath).isFile());
}

function readCargoBuildSetting(
  files: readonly string[],
  key: "rustc" | "rustc-wrapper" | "rustc-workspace-wrapper",
): string | undefined {
  for (const filePath of files) {
    const parsed: unknown = TOML.parse(readFileSync(filePath, "utf8"));
    if (!isRecord(parsed) || !isRecord(parsed.build)) continue;
    const value = parsed.build[key];
    if (typeof value !== "string") continue;
    if (value.length === 0 || isAbsolute(value)) return value;
    if (!value.includes("/") && !value.includes(sep)) return value;
    const baseDir = dirname(filePath).endsWith(`${sep}.cargo`)
      ? dirname(dirname(filePath))
      : dirname(filePath);
    return resolve(baseDir, value);
  }
  return undefined;
}

function resolveEffectiveCompilerSpec(manifestDir: string, root: string, env: NodeJS.ProcessEnv) {
  const configFiles = cargoConfigFilesInPrecedence(resolve(root, manifestDir), root, env);
  const rustc =
    (env.RUSTC && env.RUSTC.length > 0 ? env.RUSTC : undefined) ??
    (env.CARGO_BUILD_RUSTC && env.CARGO_BUILD_RUSTC.length > 0
      ? env.CARGO_BUILD_RUSTC
      : undefined) ??
    readCargoBuildSetting(configFiles, "rustc") ??
    "rustc";
  const wrapper =
    env.RUSTC_WRAPPER ??
    env.CARGO_BUILD_RUSTC_WRAPPER ??
    readCargoBuildSetting(configFiles, "rustc-wrapper") ??
    "";
  const workspaceWrapper =
    env.RUSTC_WORKSPACE_WRAPPER ??
    env.CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER ??
    readCargoBuildSetting(configFiles, "rustc-workspace-wrapper") ??
    "";
  return {
    rustc: rustc.length > 0 ? rustc : "rustc",
    wrapper: wrapper.length > 0 ? wrapper : null,
    workspaceWrapper: workspaceWrapper.length > 0 ? workspaceWrapper : null,
  };
}

function fingerprintWrapper(
  command: string | null,
  cwd: string,
  env: NodeJS.ProcessEnv,
): CoreutilsExecutableFingerprint | null {
  if (!command) return null;
  const resolved = resolveCommandPath(command, cwd, env);
  return { command, binarySha256: fileSha256(resolved) };
}

function measureCompilers(
  root: string,
  env: NodeJS.ProcessEnv,
): CoreutilsCompilerFingerprint[] {
  const probeCache = new Map<
    string,
    { version: string; sysroot: string; binarySha256: string; sysrootBinarySha256: string | null }
  >();
  return coreutilsManifestDirs.map((manifestDir) => {
    const spec = resolveEffectiveCompilerSpec(manifestDir, root, env);
    const rustcPath = resolveCommandPath(spec.rustc, root, env);
    let probed = probeCache.get(rustcPath);
    if (!probed) {
      const version = execFileSync(spec.rustc, ["--version", "--verbose"], {
        cwd: root,
        env,
        encoding: "utf8",
      }).trim();
      const sysroot = execFileSync(spec.rustc, ["--print", "sysroot"], {
        cwd: root,
        env,
        encoding: "utf8",
      }).trim();
      const sysrootRustc = resolve(sysroot, "bin/rustc");
      probed = {
        version,
        sysroot,
        binarySha256: fileSha256(rustcPath),
        sysrootBinarySha256: existsSync(sysrootRustc)
          ? fileSha256(realpathSync(sysrootRustc))
          : null,
      };
      probeCache.set(rustcPath, probed);
    }
    return {
      manifestDir,
      command: spec.rustc,
      ...probed,
      wrapper: fingerprintWrapper(spec.wrapper, root, env),
      workspaceWrapper: fingerprintWrapper(spec.workspaceWrapper, root, env),
    };
  });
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

function measureNodeToolchain(root: string, env: NodeJS.ProcessEnv) {
  const output = execFileSync(
    "node",
    [
      "-e",
      'const fs = require("node:fs"); console.log(JSON.stringify({ version: process.version, zlib: process.versions.zlib, brotli: process.versions.brotli, path: fs.realpathSync(process.execPath) }));',
    ],
    { cwd: root, env, encoding: "utf8" },
  );
  const parsed: unknown = JSON.parse(output);
  const info = record(parsed, "node toolchain info");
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

function measureLiveToolchains(
  root: string,
  env: NodeJS.ProcessEnv,
): CoreutilsStagedKeyToolchains {
  const recipe = {
    root,
    waffle: resolve(root, "packages/waffle"),
    env,
  };
  const wasiConfig = wasiBuildConfiguration(recipe, { commandCwd: true });
  const wasmOptPath = realpathSync(
    resolve(env.WASM_OPT ?? resolve(root, ".build/binaryen-version_133/bin/wasm-opt")),
  );
  const wasmOptVersion = execFileSync(wasmOptPath, ["--version"], {
    cwd: root,
    env: programOptimizationEnvironment,
    encoding: "utf8",
  }).trim();

  const cargoCommand = env.CARGO && env.CARGO.length > 0 ? env.CARGO : "cargo";
  const cargoPath = resolveCommandPath(cargoCommand, root, env);

  return {
    node: measureNodeToolchain(root, env),
    bun: { version: Bun.version, revision: Bun.revision },
    compilers: measureCompilers(root, env),
    cargo: {
      command: cargoCommand,
      version: execFileSync(cargoCommand, ["--version"], {
        cwd: root,
        env,
        encoding: "utf8",
      }).trim(),
      binarySha256: fileSha256(cargoPath),
    },
    wasiSdk: {
      identity: wasiConfig.identity,
      version: readFileSync(resolve(wasiConfig.sdk, "VERSION"), "utf8"),
      treeSha256: hashDirectoryTree(wasiConfig.sdk),
    },
    wasmOpt: {
      version: wasmOptVersion,
      binarySha256: fileSha256(wasmOptPath),
      policy: programOptimizationPolicy,
      flags: programOptimizationFlags,
      env: programOptimizationEnvironment,
      releaseEnv: programReleaseEnvironment,
    },
    clearOracle: clearOracleIdentity(),
    locales: programLocaleImplementation(),
  };
}

/** Finds and hashes all effective Cargo config files (workspace, ancestors, crate dirs, and CARGO_HOME). */
export function hashEffectiveCargoConfigs(
  root: string,
  env: NodeJS.ProcessEnv,
): { path: string; sha256: string }[] {
  const discovered = new Set<string>();
  for (const filePath of cargoConfigFilesInPrecedence(root, root, env)) discovered.add(filePath);
  for (const manifestDir of coreutilsManifestDirs) {
    for (const filePath of cargoConfigFilesInPrecedence(resolve(root, manifestDir), root, env)) {
      discovered.add(filePath);
    }
  }
  return Array.from(discovered)
    .toSorted()
    .map((filePath) => ({ path: filePath, sha256: fileSha256(filePath) }));
}

function hashTrackedInputs(root: string): { path: string; sha256: string }[] {
  const output = execFileSync(
    "git",
    ["ls-files", "-z", "--"].concat(coreutilsStagedTrackedInputPaths),
    { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  const files = output
    .split("\0")
    .filter((entry) => entry.length > 0)
    .toSorted();
  assert.ok(files.length > 0, "No tracked Coreutils input files found");
  return files.map((path) => ({ path, sha256: fileSha256(resolve(root, path)) }));
}

function effectiveBuildEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const selected: Record<string, string> = {};
  for (const key of Object.keys(env).toSorted()) {
    const value = env[key];
    if (value !== undefined && buildEnvPattern.test(key)) selected[key] = value;
  }
  return selected;
}

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  assert.ok(
    typeof value === "string" && value.length > 0,
    `Missing required environment variable: ${name}`,
  );
  return value;
}

/**
 * Computes the exact-input Coreutils staged cache key from the workflow producer recipe,
 * live runner and toolchain identities, checkout root, effective Cargo configs and build env, and tracked files.
 */
export function coreutilsStagedCacheKey(options: CoreutilsStagedKeyOptions = {}): string {
  const root = realpathSync(resolve(options.root ?? familyRecipe.root));
  const env = options.env ?? process.env;
  const runnerOs = requiredEnv(env, "RUNNER_OS");
  const runnerArch = requiredEnv(env, "RUNNER_ARCH");
  const imageOs = requiredEnv(env, "ImageOS");
  const imageVersion = requiredEnv(env, "ImageVersion");
  const workflowText =
    options.workflowText ?? readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8");

  const payload = {
    schema: "waffle-coreutils-staged-key/v2",
    runner: {
      os: runnerOs,
      arch: runnerArch,
      imageOs,
      imageVersion,
      workspaceRoot: root,
    },
    workflowProducer: extractCoreutilsProducerRecipe(workflowText),
    toolchains: options.toolchains ?? measureLiveToolchains(root, env),
    effectiveEnv: effectiveBuildEnv(env),
    cargoConfigs: options.cargoConfigs ?? hashEffectiveCargoConfigs(root, env),
    files: options.fileHashes ?? hashTrackedInputs(root),
  };

  const digest = sha256(JSON.stringify(payload));
  return `${runnerOs}-${runnerArch}-${imageOs}-${imageVersion}-coreutils-staged-v2-${digest}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  assert.equal(process.argv.length, 2, "Usage: bun packages/coreutils/scripts/staged-cache-key.ts");
  console.log(coreutilsStagedCacheKey({ root: workspaceRoot }));
}
