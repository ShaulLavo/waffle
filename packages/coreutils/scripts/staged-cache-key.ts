import assert from "node:assert/strict"
import { readFileSync, realpathSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { programLocaleImplementation } from "../../../tools/program-locales/prepare.ts"
import { preparingStepFiles } from "../../../tools/program-staged-cache-key.ts"
import { wafflifyCacheIdentity } from "../../../tools/program-wafflify.ts"
import {
  effectiveBuildEnv,
  extractProgramsProducerRecipe,
  hashDirectoryTree,
  hashTrackedInputs,
  measureCargoToolchain,
  measureNodeToolchain,
  measureWasiSdk,
  measureWasmOpt,
  requiredEnv,
  sha256,
  type CargoToolchainFingerprint,
  type CompilerFingerprint,
  type ExecutableFingerprint,
  type NodeToolchainFingerprint,
  type WasiSdkFingerprint,
  type WasmOptFingerprint,
} from "../../../tools/staged-cache-primitives.ts"
import { clearOracleIdentity } from "./build-clear.ts"
import { familyRecipe, workspaceRoot } from "./build-config.ts"

export { hashDirectoryTree }
export type CoreutilsExecutableFingerprint = ExecutableFingerprint
export type CoreutilsCompilerFingerprint = CompilerFingerprint

export interface CoreutilsStagedKeyToolchains {
  readonly node: NodeToolchainFingerprint
  readonly bun: {
    readonly version: string
    readonly revision: string
  }
  readonly compiler: CompilerFingerprint
  readonly cargo: CargoToolchainFingerprint
  readonly wasiSdk: WasiSdkFingerprint
  readonly wasmOpt: WasmOptFingerprint
  readonly clearOracle: unknown
  readonly locales: unknown
}

export interface CoreutilsStagedKeyOptions {
  readonly root?: string
  readonly env?: NodeJS.ProcessEnv
  readonly workflowText?: string
  readonly toolchains?: CoreutilsStagedKeyToolchains
  readonly fileHashes?: readonly { readonly path: string; readonly sha256: string }[]
}

const producerStepPattern =
  /coreutils|checksum|staged-cache|rust-build-cache|program-optimizer|wafflify-cli|wasi-sdk|wasi-libc|rust-toolchain|setup-tools|GITHUB_ENV|GITHUB_PATH/i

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
] as const

export const coreutilsStagedTrackedInputPaths: readonly string[] = [
  ".cargo",
  "bun.lock",
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain.toml",
  ".github/actions/program-optimizer",
  ".github/actions/setup-tools",
  ".github/actions/rust-build-cache",
  ".github/actions/wasi-libc-cache",
  ".github/actions/wafflify-cli",
  "packages/waffle/scripts/build-wasi-libc.sh",
  "packages/waffle/scripts/wasi-libc.json",
  "tools/tar-gz.ts",
  "tools/ci-release-download.ts",
  "tools/wasi-libc-install.ts",
  "tools/program-build-tools.ts",
  "tools/program-fork-verifier.ts",
  "tools/program-fork-wasm.ts",
  "tools/program-optimize.ts",
  "tools/program-derivation.ts",
  "tools/program-symbols.ts",
  "tools/program-package.ts",
  "tools/staged-cache-primitives.ts",
  "tools/staged-cache-snapshot.ts",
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
]
  .concat(preparingStepFiles(workspaceRoot))
  .filter((path, index, all) => all.indexOf(path) === index)

/** Extracts the workflow-level and `programs` job producer configuration that affects Coreutils outputs. */
export function extractCoreutilsProducerRecipe(workflowText: string) {
  return extractProgramsProducerRecipe({
    workflowText,
    keyStepId: "coreutils-staged-key",
    populateNeedle: "packages/coreutils/scripts/staged-cache.ts populate",
    stepPattern: producerStepPattern,
    requiredAnchors: requiredProducerAnchors,
    label: "Coreutils",
  })
}

function measureLiveToolchains(root: string, env: NodeJS.ProcessEnv): CoreutilsStagedKeyToolchains {
  const { compiler, cargo } = measureCargoToolchain(root, env)
  return {
    node: measureNodeToolchain(root, env),
    bun: { version: Bun.version, revision: Bun.revision },
    compiler,
    cargo,
    wasiSdk: measureWasiSdk(root, env),
    wasmOpt: measureWasmOpt(root, env),
    clearOracle: clearOracleIdentity(),
    locales: programLocaleImplementation(),
  }
}

/**
 * Computes the exact-input Coreutils staged cache key from the workflow producer recipe,
 * live runner and toolchain identities, Cargo's effective configuration and compiler, checkout root,
 * effective build environment, and tracked files.
 */
export function coreutilsStagedCacheKey(options: CoreutilsStagedKeyOptions = {}): string {
  const root = realpathSync(resolve(options.root ?? familyRecipe.root))
  const env = options.env ?? process.env
  const runnerOs = requiredEnv(env, "RUNNER_OS")
  const runnerArch = requiredEnv(env, "RUNNER_ARCH")
  const imageOs = requiredEnv(env, "ImageOS")
  const imageVersion = requiredEnv(env, "ImageVersion")
  const workflowText =
    options.workflowText ?? readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8")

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
    wafflify: wafflifyCacheIdentity(),
    effectiveEnv: effectiveBuildEnv(env),
    files:
      options.fileHashes ?? hashTrackedInputs(root, coreutilsStagedTrackedInputPaths, "Coreutils"),
  }

  const digest = sha256(JSON.stringify(payload))
  return `${runnerOs}-${runnerArch}-${imageOs}-${imageVersion}-coreutils-staged-v2-${digest}`
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  assert.equal(process.argv.length, 2, "Usage: bun packages/coreutils/scripts/staged-cache-key.ts")
  console.log(coreutilsStagedCacheKey({ root: workspaceRoot }))
}
