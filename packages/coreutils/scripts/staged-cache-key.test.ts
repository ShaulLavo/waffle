import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { workspaceRoot } from "./build-config.ts";
import {
  coreutilsStagedCacheKey,
  extractCoreutilsProducerRecipe,
  type CoreutilsStagedKeyToolchains,
} from "./staged-cache-key.ts";

const workflowPath = resolve(workspaceRoot, ".github/workflows/ci.yml");
const baseWorkflow = readFileSync(workflowPath, "utf8");

const baseEnv: NodeJS.ProcessEnv = {
  RUNNER_OS: "Linux",
  RUNNER_ARCH: "X64",
  ImageOS: "ubuntu24",
  ImageVersion: "20261201.1.0",
  WASI_SDK_PATH: "/home/runner/work/_temp/wasi-sdk-34.0-x86_64-linux",
};

const baseToolchains: CoreutilsStagedKeyToolchains = {
  node: {
    version: "v26.12.1",
    zlib: "1.3.1",
    brotli: "1.1.0",
    binarySha256: "a".repeat(64),
  },
  bun: { version: "1.4.4", revision: "test" },
  rustc: "rustc 1.98.1",
  cargo: "cargo 1.98.1",
  wasiSdk: {
    identity: "b".repeat(64),
    version: "wasi-sdk 34.0\nwasi-libc: 2e6fb9d8ee0c\n",
    clangSha256: "c".repeat(64),
  },
  wasmOpt: {
    version: "wasm-opt version 133 (version_133)",
    binarySha256: "d".repeat(64),
    policy: "waffle-program-size-v2",
    flags: ["-Oz"],
    env: { BINARYEN_CORES: "1", LC_ALL: "C", TZ: "UTC" },
    releaseEnv: { CARGO_PROFILE_RELEASE_OPT_LEVEL: "z" },
  },
  clearOracle: { recipe: "ncurses-6.6-clear-v2" },
  locales: { patch: "e".repeat(64) },
};

const baseFileHashes = [{ path: "Cargo.lock", sha256: "f".repeat(64) }] as const;

function computeKey(overrides: {
  root?: string;
  env?: NodeJS.ProcessEnv;
  workflowText?: string;
  toolchains?: CoreutilsStagedKeyToolchains;
  fileHashes?: readonly { readonly path: string; readonly sha256: string }[];
} = {}) {
  return coreutilsStagedCacheKey({
    root: overrides.root ?? workspaceRoot,
    env: overrides.env ?? baseEnv,
    workflowText: overrides.workflowText ?? baseWorkflow,
    toolchains: overrides.toolchains ?? baseToolchains,
    fileHashes: overrides.fileHashes ?? baseFileHashes,
  });
}

test("coreutils staged cache key forces a miss on producer step, toolchain, env, and checkout changes", () => {
  const baseline = computeKey();
  expect(baseline.length).toBeLessThan(200);
  expect(baseline).toStartWith("Linux-X64-ubuntu24-20261201.1.0-coreutils-staged-v2-");

  // 1. Adding CARGO_PROFILE_RELEASE_OPT_LEVEL=0 to the echo build step must change the key.
  const mutatedEchoWorkflow = baseWorkflow.replace(
    '          WASI_LIBC_JOBS: "4"\n        run: bun run --cwd packages/coreutils build:echo',
    '          WASI_LIBC_JOBS: "4"\n          CARGO_PROFILE_RELEASE_OPT_LEVEL: "0"\n        run: bun run --cwd packages/coreutils build:echo',
  );
  expect(mutatedEchoWorkflow).not.toBe(baseWorkflow);
  expect(computeKey({ workflowText: mutatedEchoWorkflow })).not.toBe(baseline);

  // 2. Bumping the Programs job Node pin must change the key.
  const programsStart = baseWorkflow.indexOf("\n  programs:\n");
  expect(programsStart).toBeGreaterThan(0);
  const programsSection = baseWorkflow.slice(programsStart);
  const mutatedNodeWorkflow =
    baseWorkflow.slice(0, programsStart) +
    programsSection.replace('node-version: "26.12.1"', 'node-version: "26.13.0"');
  expect(mutatedNodeWorkflow).not.toBe(baseWorkflow);
  expect(computeKey({ workflowText: mutatedNodeWorkflow })).not.toBe(baseline);

  // 3. Changing the WASI SDK installer digest in jobs.programs must change the key.
  const mutatedSdkWorkflow =
    baseWorkflow.slice(0, programsStart) +
    programsSection.replace(
      "b761e3a0721dbae9c09a0059e5fdb2bf917d1b4a8a7b430fb3b5aafb0984b2c4",
      "0".repeat(64),
    );
  expect(mutatedSdkWorkflow).not.toBe(baseWorkflow);
  expect(computeKey({ workflowText: mutatedSdkWorkflow })).not.toBe(baseline);

  // 4. Changing live Node zlib/brotli or binary digest must change the key.
  expect(
    computeKey({
      toolchains: {
        ...baseToolchains,
        node: { ...baseToolchains.node, brotli: "1.2.0" },
      },
    }),
  ).not.toBe(baseline);

  // 5. Changing effective process build environment must change the key.
  expect(
    computeKey({
      env: { ...baseEnv, CARGO_PROFILE_RELEASE_OPT_LEVEL: "0" },
    }),
  ).not.toBe(baseline);

  // 6. Changing checkout root must change the key so ownedSource absolute paths stay bound.
  const otherRoot = mkdtempSync(resolve(tmpdir(), "waffle-coreutils-root-"));
  try {
    expect(computeKey({ root: otherRoot })).not.toBe(baseline);
  } finally {
    rmSync(otherRoot, { recursive: true, force: true });
  }
});

test("coreutils staged cache key ignores unrelated workflow edits outside the producer slice", () => {
  const baseline = computeKey();
  const editedUnrelated = baseWorkflow.replace(
    "bun run --cwd packages/git test:unit",
    "bun run --cwd packages/git test:unit --bail",
  );
  expect(editedUnrelated).not.toBe(baseWorkflow);
  expect(computeKey({ workflowText: editedUnrelated })).toBe(baseline);

  const recipe = extractCoreutilsProducerRecipe(baseWorkflow);
  expect(recipe.steps.length).toBeGreaterThan(10);
});
