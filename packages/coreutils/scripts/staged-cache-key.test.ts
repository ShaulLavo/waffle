import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { workspaceRoot } from "./build-config.ts";
import {
  coreutilsStagedCacheKey,
  extractCoreutilsProducerRecipe,
  hashDirectoryTree,
  hashEffectiveCargoConfigs,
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
  compilers: [
    {
      manifestDir: "packages/coreutils",
      command: "rustc",
      version: "rustc 1.98.1",
      sysroot: "/rustup/toolchains/1.98.1",
      binarySha256: "1".repeat(64),
      sysrootBinarySha256: "3".repeat(64),
      wrapper: null,
      workspaceWrapper: null,
    },
  ],
  cargo: {
    command: "cargo",
    version: "cargo 1.98.1",
    binarySha256: "2".repeat(64),
  },
  wasiSdk: {
    identity: "b".repeat(64),
    version: "wasi-sdk 34.0\nwasi-libc: 2e6fb9d8ee0c\n",
    treeSha256: "c".repeat(64),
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
  cargoConfigs?: readonly { readonly path: string; readonly sha256: string }[];
} = {}) {
  return coreutilsStagedCacheKey({
    root: overrides.root ?? workspaceRoot,
    env: overrides.env ?? baseEnv,
    workflowText: overrides.workflowText ?? baseWorkflow,
    toolchains: overrides.toolchains ?? baseToolchains,
    fileHashes: overrides.fileHashes ?? baseFileHashes,
    cargoConfigs: overrides.cargoConfigs ?? [],
  });
}

test("coreutils staged cache key forces a miss on producer step, toolchain, env, Cargo config, and checkout changes", () => {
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

  // 5. Changing effective process build environment (including inherited RUSTC) must change the key.
  expect(
    computeKey({
      env: { ...baseEnv, CARGO_PROFILE_RELEASE_OPT_LEVEL: "0" },
    }),
  ).not.toBe(baseline);
  expect(
    computeKey({
      env: { ...baseEnv, RUSTC: "/custom/rustc" },
    }),
  ).not.toBe(baseline);

  // 6. Adding a checkout-root .cargo/config.toml must change the key.
  const scratchRoot = mkdtempSync(resolve(tmpdir(), "waffle-coreutils-root-"));
  try {
    const emptyCargoHome = resolve(scratchRoot, "cargo-home");
    mkdirSync(emptyCargoHome, { recursive: true });
    const envWithIsolatedCargoHome = { ...baseEnv, CARGO_HOME: emptyCargoHome };
    const withoutConfig = coreutilsStagedCacheKey({
      root: scratchRoot,
      env: envWithIsolatedCargoHome,
      workflowText: baseWorkflow,
      toolchains: baseToolchains,
      fileHashes: baseFileHashes,
    });
    expect(withoutConfig).not.toBe(baseline);

    mkdirSync(resolve(scratchRoot, ".cargo"), { recursive: true });
    writeFileSync(
      resolve(scratchRoot, ".cargo/config.toml"),
      "[profile.release]\nopt-level = 0\n",
    );
    const withConfig = coreutilsStagedCacheKey({
      root: scratchRoot,
      env: envWithIsolatedCargoHome,
      workflowText: baseWorkflow,
      toolchains: baseToolchains,
      fileHashes: baseFileHashes,
    });
    expect(withConfig).not.toBe(withoutConfig);
    expect(hashEffectiveCargoConfigs(scratchRoot, envWithIsolatedCargoHome).length).toBeGreaterThan(
      0,
    );
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
});

test("live key changes when CARGO_BUILD_RUSTC, CARGO_BUILD_RUSTC_WRAPPER, or config build.rustc executable bytes change at a fixed path", () => {
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-live-key-"));
  try {
    const fakeSdk = resolve(scratch, "wasi-sdk");
    mkdirSync(resolve(fakeSdk, "bin"), { recursive: true });
    writeFileSync(resolve(fakeSdk, "VERSION"), "34.0\nwasi-libc: 2e6fb9d8ee0c\n");
    writeFileSync(resolve(fakeSdk, "bin/clang"), "clang-bytes");
    writeFileSync(resolve(fakeSdk, "bin/wasm-ld"), "lld-bytes");

    const fakeWasmOpt = resolve(scratch, "wasm-opt");
    writeFileSync(fakeWasmOpt, '#!/bin/sh\necho "wasm-opt version 133 (version_133)"\n');
    chmodSync(fakeWasmOpt, 0o755);

    const shim = resolve(scratch, "rustc-shim.sh");
    writeFileSync(shim, '#!/bin/sh\n# v1\nexec rustc "$@"\n');
    chmodSync(shim, 0o755);

    const wrapper = resolve(scratch, "wrapper-shim.sh");
    writeFileSync(wrapper, '#!/bin/sh\n# w1\nexec "$@"\n');
    chmodSync(wrapper, 0o755);

    const cargoHome = resolve(scratch, "cargo-home");
    mkdirSync(cargoHome, { recursive: true });

    const cleanProcessEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      RUNNER_OS: "Linux",
      RUNNER_ARCH: "X64",
      ImageOS: "ubuntu24",
      ImageVersion: "test",
      WASI_SDK_PATH: fakeSdk,
      WASM_OPT: fakeWasmOpt,
      CARGO_HOME: cargoHome,
    };

    // Case A: CARGO_BUILD_RUSTC with RUSTC unset; edit shim bytes at the same fixed path.
    const envWithBuildRustc = { ...cleanProcessEnv, CARGO_BUILD_RUSTC: shim };
    const keyBeforeShimEdit = coreutilsStagedCacheKey({
      root: workspaceRoot,
      env: envWithBuildRustc,
      fileHashes: baseFileHashes,
    });
    writeFileSync(shim, '#!/bin/sh\n# v2\nexec rustc "$@"\n');
    const keyAfterShimEdit = coreutilsStagedCacheKey({
      root: workspaceRoot,
      env: envWithBuildRustc,
      fileHashes: baseFileHashes,
    });
    expect(keyAfterShimEdit).not.toBe(keyBeforeShimEdit);

    // Case B: CARGO_BUILD_RUSTC_WRAPPER; edit wrapper bytes at the same fixed path.
    const envWithWrapper = { ...cleanProcessEnv, CARGO_BUILD_RUSTC_WRAPPER: wrapper };
    const keyBeforeWrapperEdit = coreutilsStagedCacheKey({
      root: workspaceRoot,
      env: envWithWrapper,
      fileHashes: baseFileHashes,
    });
    writeFileSync(wrapper, '#!/bin/sh\n# w2\nexec "$@"\n');
    const keyAfterWrapperEdit = coreutilsStagedCacheKey({
      root: workspaceRoot,
      env: envWithWrapper,
      fileHashes: baseFileHashes,
    });
    expect(keyAfterWrapperEdit).not.toBe(keyBeforeWrapperEdit);

    // Case C: [build] rustc in Cargo config; edit shim bytes at the same fixed path.
    writeFileSync(resolve(cargoHome, "config.toml"), `[build]\nrustc = ${JSON.stringify(shim)}\n`);
    const keyBeforeConfigShimEdit = coreutilsStagedCacheKey({
      root: workspaceRoot,
      env: cleanProcessEnv,
      fileHashes: baseFileHashes,
    });
    writeFileSync(shim, '#!/bin/sh\n# v3\nexec rustc "$@"\n');
    const keyAfterConfigShimEdit = coreutilsStagedCacheKey({
      root: workspaceRoot,
      env: cleanProcessEnv,
      fileHashes: baseFileHashes,
    });
    expect(keyAfterConfigShimEdit).not.toBe(keyBeforeConfigShimEdit);

    // Case D: mutating only bin/wasm-ld in WASI_SDK_PATH changes the live key.
    writeFileSync(resolve(fakeSdk, "bin/wasm-ld"), "lld-bytes-v2");
    const keyAfterLinkerEdit = coreutilsStagedCacheKey({
      root: workspaceRoot,
      env: cleanProcessEnv,
      fileHashes: baseFileHashes,
    });
    expect(keyAfterLinkerEdit).not.toBe(keyAfterConfigShimEdit);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("hashDirectoryTree detects changes to bin/wasm-ld even when VERSION and clang are unchanged", () => {
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-sdk-tree-"));
  try {
    const sdk = resolve(scratch, "wasi-sdk");
    mkdirSync(resolve(sdk, "bin"), { recursive: true });
    writeFileSync(resolve(sdk, "VERSION"), "wasi-sdk 34.0\n");
    writeFileSync(resolve(sdk, "bin/clang"), "clang-bytes");
    writeFileSync(resolve(sdk, "bin/lld"), "lld-v1");
    symlinkSync("lld", resolve(sdk, "bin/wasm-ld"));

    const before = hashDirectoryTree(sdk);
    writeFileSync(resolve(sdk, "bin/lld"), "lld-v2");
    const afterLldEdit = hashDirectoryTree(sdk);
    expect(afterLldEdit).not.toBe(before);

    // Replacing bin/wasm-ld with an external symlink and editing its target must also change the hash.
    const externalLinker = resolve(scratch, "external-ld");
    writeFileSync(externalLinker, "ext-v1");
    rmSync(resolve(sdk, "bin/wasm-ld"));
    symlinkSync(externalLinker, resolve(sdk, "bin/wasm-ld"));
    const withExternal = hashDirectoryTree(sdk);
    expect(withExternal).not.toBe(afterLldEdit);

    writeFileSync(externalLinker, "ext-v2");
    expect(hashDirectoryTree(sdk)).not.toBe(withExternal);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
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
