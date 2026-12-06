import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { YAML } from "bun";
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
  readonly rustc: string;
  readonly cargo: string;
  readonly wasiSdk: {
    readonly identity: string;
    readonly version: string;
    readonly clangSha256: string;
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
}

const buildEnvPattern =
  /^(CARGO_|RUSTFLAGS$|RUSTC_|CC$|CFLAGS$|CPPFLAGS$|LDFLAGS$|WASI_SDK_PATH$|WASI_LIBC_JOBS$|WASM_OPT$|BINARYEN_|SOURCE_DATE_EPOCH$)/;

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

export const coreutilsStagedTrackedInputPaths = [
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
    (step, index) =>
      index < keyIndex || (index <= populateIndex && isCoreutilsProducerStep(step)),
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

  return {
    node: measureNodeToolchain(root, env),
    bun: { version: Bun.version, revision: Bun.revision },
    rustc: execFileSync("rustc", ["--version", "--verbose"], {
      cwd: root,
      env,
      encoding: "utf8",
    }).trim(),
    cargo: execFileSync("cargo", ["--version"], { cwd: root, env, encoding: "utf8" }).trim(),
    wasiSdk: {
      identity: wasiConfig.identity,
      version: readFileSync(resolve(wasiConfig.sdk, "VERSION"), "utf8"),
      clangSha256: fileSha256(realpathSync(wasiConfig.linker)),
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
  assert.ok(typeof value === "string" && value.length > 0, `Missing required environment variable: ${name}`);
  return value;
}

/**
 * Computes the exact-input Coreutils staged cache key from the workflow producer recipe,
 * live runner and toolchain identities, checkout root, effective build environment, and tracked files.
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
    files: options.fileHashes ?? hashTrackedInputs(root),
  };

  const digest = sha256(JSON.stringify(payload));
  return `${runnerOs}-${runnerArch}-${imageOs}-${imageVersion}-coreutils-staged-v2-${digest}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  assert.equal(process.argv.length, 2, "Usage: bun packages/coreutils/scripts/staged-cache-key.ts");
  console.log(coreutilsStagedCacheKey({ root: workspaceRoot }));
}
