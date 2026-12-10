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
  coreutilsStagedTrackedInputPaths,
  extractCoreutilsProducerRecipe,
  hashDirectoryTree,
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
  compiler: {
    command: "rustc",
    version: "rustc 1.98.1",
    sysroot: "/rustup/toolchains/1.98.1",
    binarySha256: "1".repeat(64),
    sysrootBinarySha256: "3".repeat(64),
    wrapper: null,
    workspaceWrapper: null,
  },
  cargo: {
    command: "cargo",
    version: "cargo 1.98.1",
    binarySha256: "2".repeat(64),
    effectiveConfig: {},
  },
  wasiSdk: {
    identity: "b".repeat(64),
    version: "34.0\nwasi-libc: 2e6fb9d8ee0c\n",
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

function computeKey(
  overrides: {
    root?: string;
    env?: NodeJS.ProcessEnv;
    workflowText?: string;
    toolchains?: CoreutilsStagedKeyToolchains;
    fileHashes?: readonly { readonly path: string; readonly sha256: string }[];
  } = {},
) {
  return coreutilsStagedCacheKey({
    root: overrides.root ?? workspaceRoot,
    env: overrides.env ?? baseEnv,
    workflowText: overrides.workflowText ?? baseWorkflow,
    toolchains: overrides.toolchains ?? baseToolchains,
    fileHashes: overrides.fileHashes ?? baseFileHashes,
  });
}

function createLiveRepoFixture(scratch: string) {
  const repo = resolve(scratch, "repo");
  mkdirSync(resolve(repo, ".github/workflows"), { recursive: true });
  mkdirSync(resolve(repo, "packages/waffle/scripts"), { recursive: true });
  symlinkSync(workflowPath, resolve(repo, ".github/workflows/ci.yml"));
  symlinkSync(
    resolve(workspaceRoot, "packages/waffle/scripts/build-wasi-libc.sh"),
    resolve(repo, "packages/waffle/scripts/build-wasi-libc.sh"),
  );
  writeFileSync(
    resolve(repo, "packages/waffle/scripts/wasi-libc.json"),
    readFileSync(resolve(workspaceRoot, "packages/waffle/scripts/wasi-libc.json")),
  );

  const fakeSdk = resolve(scratch, "wasi-sdk");
  mkdirSync(resolve(fakeSdk, "bin"), { recursive: true });
  writeFileSync(resolve(fakeSdk, "VERSION"), "34.0\nwasi-libc: 2e6fb9d8ee0c\n");
  writeFileSync(resolve(fakeSdk, "bin/clang"), "clang-bytes");
  writeFileSync(resolve(fakeSdk, "bin/wasm-ld"), "lld-bytes");

  const fakeWasmOpt = resolve(scratch, "wasm-opt");
  writeFileSync(fakeWasmOpt, '#!/bin/sh\necho "wasm-opt version 133 (version_133)"\n');
  chmodSync(fakeWasmOpt, 0o755);

  const cargoHome = resolve(scratch, "home-parent/my-cargo-home");
  mkdirSync(cargoHome, { recursive: true });

  const env: NodeJS.ProcessEnv = {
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
  return { repo, fakeSdk, cargoHome, env };
}

test("coreutils staged cache key forces a miss on producer step, toolchain, env, and checkout changes", () => {
  const baseline = computeKey();
  expect(baseline.length).toBeLessThan(200);
  expect(baseline).toStartWith("Linux-X64-ubuntu24-20261201.1.0-coreutils-staged-v2-");

  // 1. Adding CARGO_PROFILE_RELEASE_OPT_LEVEL=0 to the echo build step must change the key.
  const mutatedEchoWorkflow = baseWorkflow.replace(
    "          WASI_LIBC_SCRATCH_ROOT: ${{ runner.temp }}\n        run: bun run --cwd packages/coreutils build:echo",
    '          WASI_LIBC_SCRATCH_ROOT: ${{ runner.temp }}\n          CARGO_PROFILE_RELEASE_OPT_LEVEL: "0"\n        run: bun run --cwd packages/coreutils build:echo',
  );
  expect(mutatedEchoWorkflow).not.toBe(baseWorkflow);
  expect(computeKey({ workflowText: mutatedEchoWorkflow })).not.toBe(baseline);

  // 2. Bumping the Node pin the Programs job reads from the workflow env must change the key.
  const programsSection = baseWorkflow.slice(baseWorkflow.indexOf("\n  programs:\n"));
  expect(programsSection).toContain("node-version: ${{ env.NODE_VERSION }}");
  const mutatedNodeWorkflow = baseWorkflow.replace(
    '\n  NODE_VERSION: "26.12.1"\n',
    '\n  NODE_VERSION: "26.13.0"\n',
  );
  expect(mutatedNodeWorkflow).not.toBe(baseWorkflow);
  expect(computeKey({ workflowText: mutatedNodeWorkflow })).not.toBe(baseline);

  // 3. Changing the WASI SDK installer digest the Programs job reads from the workflow env must
  // change the key.
  expect(programsSection).toContain('"$WASI_SDK_SHA256" wasi-sdk.tar.gz');
  const mutatedSdkWorkflow = baseWorkflow.replace(
    "\n  WASI_SDK_SHA256: b761e3a0721dbae9c09a0059e5fdb2bf917d1b4a8a7b430fb3b5aafb0984b2c4\n",
    `\n  WASI_SDK_SHA256: ${"0".repeat(64)}\n`,
  );
  expect(mutatedSdkWorkflow).not.toBe(baseWorkflow);
  expect(computeKey({ workflowText: mutatedSdkWorkflow })).not.toBe(baseline);

  // 3b. The patched libc cache action is a tracked input, so its key recipe reaches the key.
  expect(coreutilsStagedTrackedInputPaths).toContain(".github/actions/wasi-libc-cache");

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

  // 6. Changing checkout root must change the key.
  const otherRoot = mkdtempSync(resolve(tmpdir(), "waffle-coreutils-root-"));
  try {
    expect(computeKey({ root: otherRoot })).not.toBe(baseline);
  } finally {
    rmSync(otherRoot, { recursive: true, force: true });
  }
});

test("live key follows Cargo config precedence, includes, CARGO_HOME relative paths, env overrides, and ignores crate-local configs", () => {
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-live-key-"));
  try {
    const { repo, fakeSdk, cargoHome, env } = createLiveRepoFixture(scratch);
    const keyFor = (extraEnv: NodeJS.ProcessEnv = {}) =>
      coreutilsStagedCacheKey({
        root: repo,
        env: { ...env, ...extraEnv },
        fileHashes: baseFileHashes,
      });

    const writeShim = (path: string, tag: string) => {
      mkdirSync(resolve(path, ".."), { recursive: true });
      writeFileSync(path, `#!/bin/sh\n# ${tag}\nexec rustc "$@"\n`);
      chmodSync(path, 0o755);
    };

    const baseline = keyFor();

    // Case 1: Crate-local .cargo/config.toml with an invalid compiler path (ignored by root-invoked builds)
    // must NOT fail key generation and must leave the key unchanged.
    mkdirSync(resolve(repo, "packages/coreutils/crates/echo/.cargo"), { recursive: true });
    writeFileSync(
      resolve(repo, "packages/coreutils/crates/echo/.cargo/config.toml"),
      '[build]\nrustc = "/nonexistent/crate-local-rustc"\n',
    );
    expect(keyFor()).toBe(baseline);

    // Case 2: CARGO_BUILD_RUSTC with RUSTC unset; edit shim bytes at the same fixed path.
    const envShim = resolve(scratch, "env-rustc-shim.sh");
    writeShim(envShim, "env-v1");
    const envShimKey1 = keyFor({ CARGO_BUILD_RUSTC: envShim });
    expect(envShimKey1).not.toBe(baseline);
    writeShim(envShim, "env-v2");
    expect(keyFor({ CARGO_BUILD_RUSTC: envShim })).not.toBe(envShimKey1);

    // Case 3: CARGO_BUILD_RUSTC_WRAPPER; edit wrapper bytes at the same fixed path.
    const wrapper = resolve(scratch, "wrapper-shim.sh");
    writeFileSync(wrapper, '#!/bin/sh\n# w1\nexec "$@"\n');
    chmodSync(wrapper, 0o755);
    const wrapKey1 = keyFor({ CARGO_BUILD_RUSTC_WRAPPER: wrapper });
    writeFileSync(wrapper, '#!/bin/sh\n# w2\nexec "$@"\n');
    expect(keyFor({ CARGO_BUILD_RUSTC_WRAPPER: wrapper })).not.toBe(wrapKey1);

    // Case 4: Custom $CARGO_HOME/config.toml with relative ./bin/shim resolves against parent of $CARGO_HOME.
    const homeParentShim = resolve(scratch, "home-parent/bin/shim");
    writeShim(homeParentShim, "home-v1");
    writeFileSync(resolve(cargoHome, "config.toml"), '[build]\nrustc = "./bin/shim"\n');
    const homeRelKey1 = keyFor();
    writeShim(homeParentShim, "home-v2");
    expect(keyFor()).not.toBe(homeRelKey1);
    rmSync(resolve(cargoHome, "config.toml"));

    // Case 5: Checkout-root .cargo/config.toml with `include = ["toolchain.toml"]`.
    const incShim = resolve(repo, "inc-shim.sh");
    writeShim(incShim, "inc-v1");
    mkdirSync(resolve(repo, ".cargo"), { recursive: true });
    writeFileSync(resolve(repo, ".cargo/toolchain.toml"), '[build]\nrustc = "./inc-shim.sh"\n');
    writeFileSync(resolve(repo, ".cargo/config.toml"), 'include = ["toolchain.toml"]\n');
    const incKey1 = keyFor();
    writeShim(incShim, "inc-v2");
    expect(keyFor()).not.toBe(incKey1);

    // Case 6: Both .cargo/config and .cargo/config.toml present — extensionless .cargo/config wins in Cargo.
    const extlessShim = resolve(repo, "extless-shim.sh");
    writeShim(extlessShim, "extless-v1");
    writeFileSync(resolve(repo, ".cargo/config"), '[build]\nrustc = "./extless-shim.sh"\n');
    const extlessKey1 = keyFor();
    writeShim(extlessShim, "extless-v2");
    expect(keyFor()).not.toBe(extlessKey1);
    rmSync(resolve(repo, ".cargo"), { recursive: true, force: true });

    // Case 7: Mutating only bin/wasm-ld in WASI_SDK_PATH changes the live key.
    const beforeLinker = keyFor();
    writeFileSync(resolve(fakeSdk, "bin/wasm-ld"), "lld-bytes-v2");
    expect(keyFor()).not.toBe(beforeLinker);

    // Case 8: Moving `[env] relative = true` between $CARGO_HOME/config.toml and checkout .cargo/config.toml
    // preserves its origin in `--show-origin` output and changes the live key.
    const envBlock = '[env]\nFOO_DIR = { value = "sub", relative = true }\n';
    writeFileSync(resolve(cargoHome, "config.toml"), envBlock);
    const fromHomeOrigin = keyFor();
    rmSync(resolve(cargoHome, "config.toml"));
    mkdirSync(resolve(repo, ".cargo"), { recursive: true });
    writeFileSync(resolve(repo, ".cargo/config.toml"), envBlock);
    expect(keyFor()).not.toBe(fromHomeOrigin);
    rmSync(resolve(repo, ".cargo"), { recursive: true, force: true });

    // Case 9: Bare compiler name in $CARGO_HOME/config.toml resolves via PATH from build root, not config base.
    const relBinDir = resolve(repo, "rel-bin");
    writeShim(resolve(relBinDir, "bare-rustc-shim"), "bare-v1");
    writeFileSync(resolve(cargoHome, "config.toml"), '[build]\nrustc = "bare-rustc-shim"\n');
    const relPathEnv = { PATH: `rel-bin:${env.PATH ?? ""}` };
    const bareKey1 = keyFor(relPathEnv);
    writeShim(resolve(relBinDir, "bare-rustc-shim"), "bare-v2");
    expect(keyFor(relPathEnv)).not.toBe(bareKey1);
    rmSync(resolve(cargoHome, "config.toml"));
    rmSync(relBinDir, { recursive: true, force: true });

    // Case 10: Setting CARGO env var does not divert the probe away from literal `cargo` on PATH.
    const fakeCargo = resolve(scratch, "fake-cargo.sh");
    writeFileSync(fakeCargo, '#!/bin/sh\necho "should-not-run" >&2\nexit 99\n');
    chmodSync(fakeCargo, 0o755);
    expect(() => keyFor({ CARGO: fakeCargo })).not.toThrow();

    // Case 11: Mutating only packages/waffle/scripts/wasi-libc.json invalidates the live key.
    const beforePin = keyFor();
    const pinPath = resolve(repo, "packages/waffle/scripts/wasi-libc.json");
    const pin = JSON.parse(readFileSync(pinPath, "utf8")) as Record<string, unknown>;
    writeFileSync(pinPath, `${JSON.stringify({ ...pin, tag: "waffle-v0.1.99" }, null, 2)}\n`);
    expect(keyFor()).not.toBe(beforePin);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 60_000);

test("hashDirectoryTree detects changes to bin/wasm-ld even when VERSION and clang are unchanged", () => {
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-sdk-tree-"));
  try {
    const sdk = resolve(scratch, "wasi-sdk");
    mkdirSync(resolve(sdk, "bin"), { recursive: true });
    writeFileSync(resolve(sdk, "VERSION"), "34.0\n");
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
