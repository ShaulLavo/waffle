import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { programLocaleImplementation } from "./program-locales/prepare.ts";
import {
  defaultBuildEnvPattern,
  effectiveBuildEnv,
  extractProgramsProducerRecipe,
  hashTrackedInputs,
  measureCargoToolchain,
  measureHostTool,
  measureNodeToolchain,
  measureWasiSdk,
  measureWasmOpt,
  requiredEnv,
  sha256,
  type CargoToolchainFingerprint,
  type CompilerFingerprint,
  type HostToolFingerprint,
  type NodeToolchainFingerprint,
  type WasiSdkFingerprint,
  type WasmOptFingerprint,
} from "./staged-cache-primitives.ts";

export const stagedProgramFamilies = [
  "tar",
  "ripgrep",
  "diffutils",
  "jq",
  "awk",
  "sed",
  "findutils",
] as const;

export type StagedProgramFamily = (typeof stagedProgramFamilies)[number];

export interface FamilyKeySpec {
  readonly family: StagedProgramFamily;
  readonly needsCargo: boolean;
  readonly needsNativeCc: boolean;
  readonly needsCmakeNinja: boolean;
  readonly needsLocales: boolean;
  readonly stepPattern: RegExp;
  readonly requiredAnchors: readonly string[];
  readonly trackedInputPaths: readonly string[];
}

export interface FamilyStagedKeyToolchains {
  readonly node: NodeToolchainFingerprint;
  readonly bun: { readonly version: string; readonly revision: string };
  readonly wasiSdk: WasiSdkFingerprint;
  readonly wasmOpt: WasmOptFingerprint;
  readonly compiler?: CompilerFingerprint;
  readonly cargo?: CargoToolchainFingerprint;
  readonly cc?: HostToolFingerprint;
  readonly cmake?: HostToolFingerprint;
  readonly ninja?: HostToolFingerprint;
  readonly locales?: unknown;
}

export interface ProgramStagedKeyOptions {
  readonly root?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly workflowText?: string;
  readonly toolchains?: FamilyStagedKeyToolchains;
  readonly fileHashes?: readonly { readonly path: string; readonly sha256: string }[];
}

const workspaceRoot = resolve(import.meta.dirname, "..");

const sharedBaseInputs: readonly string[] = [
  "bun.lock",
  "package.json",
  ".github/actions/program-optimizer",
  ".github/actions/setup-tools",
  "packages/waffle/scripts/build-wasi-libc.sh",
  "packages/waffle/patches/wasi-libc",
  "tools/program-build-tools.ts",
  "tools/program-optimize.ts",
  "tools/program-derivation.ts",
  "tools/program-symbols.ts",
  "tools/program-package.ts",
  "tools/program-notices.ts",
  "tools/licenses/wasi-libc",
  "tools/staged-cache-primitives.ts",
  "tools/program-staged-cache-key.ts",
  "tools/program-staged-cache.ts",
  "tools/wasi-command-startup-inventory.ts",
];

const sharedRustInputs: readonly string[] = [
  ".cargo",
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain.toml",
  ".github/actions/rust-build-cache",
  "packages/program-support",
  "packages/process-consumer",
];

const sharedLocaleInputs: readonly string[] = ["tools/program-locales"];

const sharedStepBase =
  "staged-cache|program-optimizer|wasi-sdk|wasi-libc|setup-tools|GITHUB_ENV|GITHUB_PATH";

export const familyKeySpecs: Readonly<Record<StagedProgramFamily, FamilyKeySpec>> = {
  tar: {
    family: "tar",
    needsCargo: false,
    needsNativeCc: true,
    needsCmakeNinja: true,
    needsLocales: false,
    stepPattern: new RegExp(`tar|${sharedStepBase}`, "i"),
    requiredAnchors: [
      "setup-tools",
      "wasi-sdk",
      "program-optimizer",
      "build-tar.ts --prepare",
      "build-tar.ts --native",
      "build-tar.ts",
      "program-staged-cache.ts populate tar",
    ],
    trackedInputPaths: sharedBaseInputs.concat(["packages/tar"]),
  },
  ripgrep: {
    family: "ripgrep",
    needsCargo: true,
    needsNativeCc: false,
    needsCmakeNinja: false,
    needsLocales: false,
    stepPattern: new RegExp(`ripgrep|rust-build-cache|rust-toolchain|${sharedStepBase}`, "i"),
    requiredAnchors: [
      "setup-tools",
      "wasi-sdk",
      "program-optimizer",
      "rust-toolchain",
      "packages/ripgrep build",
      "program-staged-cache.ts populate ripgrep",
    ],
    trackedInputPaths: sharedBaseInputs.concat(sharedRustInputs, ["packages/ripgrep"]),
  },
  diffutils: {
    family: "diffutils",
    needsCargo: false,
    needsNativeCc: false,
    needsCmakeNinja: true,
    needsLocales: false,
    stepPattern: new RegExp(`diffutils|${sharedStepBase}`, "i"),
    requiredAnchors: [
      "setup-tools",
      "wasi-sdk",
      "program-optimizer",
      "packages/diffutils prepare:package",
      "program-staged-cache.ts populate diffutils",
    ],
    trackedInputPaths: sharedBaseInputs.concat(["packages/diffutils"]),
  },
  jq: {
    family: "jq",
    needsCargo: false,
    needsNativeCc: false,
    needsCmakeNinja: true,
    needsLocales: false,
    stepPattern: new RegExp(`\\bjq\\b|packages/jq|jq-staged|${sharedStepBase}`, "i"),
    requiredAnchors: [
      "setup-tools",
      "wasi-sdk",
      "program-optimizer",
      "packages/jq prepare:package",
      "program-staged-cache.ts populate jq",
    ],
    trackedInputPaths: sharedBaseInputs.concat(["packages/jq"]),
  },
  awk: {
    family: "awk",
    needsCargo: false,
    needsNativeCc: true,
    needsCmakeNinja: false,
    needsLocales: false,
    stepPattern: new RegExp(`\\bawk\\b|packages/awk|awk-staged|bison|${sharedStepBase}`, "i"),
    requiredAnchors: [
      "setup-tools",
      "wasi-sdk",
      "program-optimizer",
      "packages/awk prepare:package",
      "program-staged-cache.ts populate awk",
    ],
    trackedInputPaths: sharedBaseInputs.concat(["packages/awk"]),
  },
  sed: {
    family: "sed",
    needsCargo: true,
    needsNativeCc: false,
    needsCmakeNinja: false,
    needsLocales: true,
    stepPattern: new RegExp(`\\bsed\\b|packages/sed|sed-staged|rust-build-cache|rust-toolchain|${sharedStepBase}`, "i"),
    requiredAnchors: [
      "setup-tools",
      "wasi-sdk",
      "program-optimizer",
      "rust-toolchain",
      "packages/sed build",
      "program-staged-cache.ts populate sed",
    ],
    trackedInputPaths: sharedBaseInputs.concat(sharedRustInputs, sharedLocaleInputs, [
      "packages/sed",
    ]),
  },
  findutils: {
    family: "findutils",
    needsCargo: true,
    needsNativeCc: false,
    needsCmakeNinja: false,
    needsLocales: true,
    stepPattern: new RegExp(`findutils|xargs|rust-build-cache|rust-toolchain|${sharedStepBase}`, "i"),
    requiredAnchors: [
      "setup-tools",
      "wasi-sdk",
      "program-optimizer",
      "rust-toolchain",
      "packages/findutils build:xargs",
      "packages/findutils build:find",
      "packages/findutils build",
      "program-staged-cache.ts populate findutils",
    ],
    trackedInputPaths: sharedBaseInputs.concat(sharedRustInputs, sharedLocaleInputs, [
      "packages/findutils",
    ]),
  },
};

export function extractFamilyProducerRecipe(family: StagedProgramFamily, workflowText: string) {
  const spec = familyKeySpecs[family];
  return extractProgramsProducerRecipe({
    workflowText,
    keyStepId: `${family}-staged-key`,
    populateNeedle: `program-staged-cache.ts populate ${family}`,
    stepPattern: spec.stepPattern,
    requiredAnchors: spec.requiredAnchors,
    label: family,
    envPattern: defaultBuildEnvPattern,
  });
}

function measureFamilyToolchains(
  spec: FamilyKeySpec,
  root: string,
  env: NodeJS.ProcessEnv,
): FamilyStagedKeyToolchains {
  const cargoTool = spec.needsCargo ? measureCargoToolchain(root, env) : undefined;
  return {
    node: measureNodeToolchain(root, env),
    bun: { version: Bun.version, revision: Bun.revision },
    wasiSdk: measureWasiSdk(root, env),
    wasmOpt: measureWasmOpt(root, env),
    ...(cargoTool ? { compiler: cargoTool.compiler, cargo: cargoTool.cargo } : {}),
    ...(spec.needsNativeCc ? { cc: measureHostTool("cc", ["--version"], root, env) } : {}),
    ...(spec.needsCmakeNinja
      ? {
          cmake: measureHostTool("cmake", ["--version"], root, env),
          ninja: measureHostTool("ninja", ["--version"], root, env),
        }
      : {}),
    ...(spec.needsLocales ? { locales: programLocaleImplementation() } : {}),
  };
}

export function isStagedProgramFamily(value: string): value is StagedProgramFamily {
  return Object.prototype.hasOwnProperty.call(familyKeySpecs, value);
}

/** Computes the exact-input staged cache key for one non-Coreutils WASI program family. */
export function programStagedCacheKey(
  family: StagedProgramFamily,
  options: ProgramStagedKeyOptions = {},
): string {
  const spec = familyKeySpecs[family];
  const root = realpathSync(resolve(options.root ?? workspaceRoot));
  const env = options.env ?? process.env;
  const runnerOs = requiredEnv(env, "RUNNER_OS");
  const runnerArch = requiredEnv(env, "RUNNER_ARCH");
  const imageOs = requiredEnv(env, "ImageOS");
  const imageVersion = requiredEnv(env, "ImageVersion");
  const workflowText =
    options.workflowText ?? readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8");

  const payload = {
    schema: `waffle-program-staged-key/v1/${family}`,
    runner: {
      os: runnerOs,
      arch: runnerArch,
      imageOs,
      imageVersion,
      workspaceRoot: root,
    },
    workflowProducer: extractFamilyProducerRecipe(family, workflowText),
    toolchains: options.toolchains ?? measureFamilyToolchains(spec, root, env),
    effectiveEnv: effectiveBuildEnv(env),
    files: options.fileHashes ?? hashTrackedInputs(root, spec.trackedInputPaths, family),
  };

  const digest = sha256(JSON.stringify(payload));
  return `${runnerOs}-${runnerArch}-${imageOs}-${imageVersion}-${family}-staged-v1-${digest}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const family = process.argv[2];
  assert.ok(
    process.argv.length === 3 && family && isStagedProgramFamily(family),
    `Usage: bun tools/program-staged-cache-key.ts <${stagedProgramFamilies.join("|")}>`,
  );
  console.log(programStagedCacheKey(family, { root: workspaceRoot }));
}
