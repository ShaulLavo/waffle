import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import {
  verifyStandaloneWasiModule,
  waffleLibcProfileImports,
  wasiBuildConfiguration,
  wasiBuildEnvironment,
  type WasiBuildRecipe,
} from "./program-build-tools.ts";

function fixture(run: (root: string, recipe: WasiBuildRecipe) => void) {
  const parent = resolve(import.meta.dirname, "../.build");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(resolve(parent, "wasi-tooling-test-"));
  try {
    const put = (path: string, contents: string) => {
      mkdirSync(dirname(resolve(root, path)), { recursive: true });
      writeFileSync(resolve(root, path), contents);
    };
    put("sdk/VERSION", "34.0\nwasi-libc: 2e6fb9d8ee0c\n");
    put("waffle/patches/wasi-libc/preopen-scan.patch", "fixture scanner patch");
    put("waffle/patches/wasi-libc/command-cwd-startup.patch", "fixture command cwd patch");
    put("waffle/patches/wasi-libc/process-descriptors.patch", "fixture process patch");
    put("waffle/patches/wasi-libc/signals.patch", "fixture signal patch");
    put("waffle/patches/wasi-libc/posix-modes.patch", "fixture posix modes patch");
    put(
      "waffle/scripts/build-wasi-libc.sh",
      `#!/bin/bash
set -eu
[[ ! -e "$1" ]]
printf 'build\\n' >> "$PWD/builds"
mkdir -p "$1/lib/wasm32-wasip1"
printf 'fixture archive' > "$1/lib/wasm32-wasip1/libc.a"
printf 'fixture startup' > "$1/lib/wasm32-wasip1/waffle-command-cwd.o"
[[ -n "\${OMIT_PROCESS_OBJECT:-}" ]] || printf 'fixture process' > "$1/lib/wasm32-wasip1/waffle-process.o"
`,
    );
    run(root, {
      root,
      waffle: resolve(root, "waffle"),
      env: { ...process.env, WASI_SDK_PATH: resolve(root, "sdk") },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("final Rust link uses patched WASI sysroot, clang target, no bundled libc, and memory cap", () => {
  fixture((root, recipe) => {
    const env = recipe.env;
    assert.ok(env);
    env.RUSTFLAGS = "wrong libc flags";
    env.CARGO_ENCODED_RUSTFLAGS = "wrong encoded flags";
    env.CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS = "wrong target flags";
    const config = wasiBuildConfiguration(recipe);
    const result = wasiBuildEnvironment(recipe, ".build/guest");
    assert.equal(result.CARGO_TARGET_DIR, resolve(root, ".build/guest"));
    assert.equal(result.CARGO_TARGET_WASM32_WASIP1_LINKER, resolve(root, "sdk/bin/clang"));
    assert.deepEqual(result.CARGO_ENCODED_RUSTFLAGS?.split("\x1f"), [
      "-C",
      "link-self-contained=no",
      "-C",
      "linker-flavor=gcc",
      "-C",
      `linker=${resolve(root, "sdk/bin/clang")}`,
      "-C",
      "link-arg=--target=wasm32-wasip1",
      "-C",
      `link-arg=--sysroot=${config.sysroot}`,
      "-C",
      "link-arg=-Wl,--max-memory=268435456",
    ]);
    assert.equal(result.RUSTFLAGS, undefined);
    assert.equal(result.CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS, undefined);
    assert.equal(result.CC_wasm32_wasip1, result.CARGO_TARGET_WASM32_WASIP1_LINKER);
    assert.equal(result.CFLAGS_wasm32_wasip1, `--target=wasm32-wasip1 --sysroot=${config.sysroot}`);
    wasiBuildEnvironment(recipe, ".build/another-guest");
    assert.equal(readFileSync(resolve(root, "builds"), "utf8"), "build\n");
    assert.match(
      readFileSync(resolve(config.sysroot, "lib/wasm32-wasip1/libc.a"), "utf8"),
      /fixture archive/,
    );
  });
});

test("changing any pinned libc patch builds a fresh output instead of accepting stale libc", () => {
  fixture((root, recipe) => {
    const original = wasiBuildConfiguration(recipe);
    wasiBuildEnvironment(recipe, ".build/guest");
    writeFileSync(resolve(root, "waffle/patches/wasi-libc/preopen-scan.patch"), "changed scanner");
    const changedScanner = wasiBuildConfiguration(recipe);
    assert.notEqual(original.sysroot, changedScanner.sysroot);
    wasiBuildEnvironment(recipe, ".build/guest");
    writeFileSync(
      resolve(root, "waffle/patches/wasi-libc/command-cwd-startup.patch"),
      "changed startup",
    );
    const changedStartup = wasiBuildConfiguration(recipe);
    assert.notEqual(changedScanner.sysroot, changedStartup.sysroot);
    wasiBuildEnvironment(recipe, ".build/guest");
    writeFileSync(
      resolve(root, "waffle/patches/wasi-libc/process-descriptors.patch"),
      "changed process surface",
    );
    const changedProcess = wasiBuildConfiguration(recipe);
    assert.notEqual(changedStartup.sysroot, changedProcess.sysroot);
    wasiBuildEnvironment(recipe, ".build/guest");
    writeFileSync(resolve(root, "waffle/patches/wasi-libc/signals.patch"), "changed signals");
    const changedSignals = wasiBuildConfiguration(recipe);
    assert.notEqual(changedProcess.sysroot, changedSignals.sysroot);
    wasiBuildEnvironment(recipe, ".build/guest");
    writeFileSync(resolve(root, "waffle/patches/wasi-libc/posix-modes.patch"), "changed modes");
    const changedModes = wasiBuildConfiguration(recipe);
    assert.notEqual(changedSignals.sysroot, changedModes.sysroot);
    wasiBuildEnvironment(recipe, ".build/guest");
    assert.equal(
      readFileSync(resolve(root, "builds"), "utf8"),
      "build\nbuild\nbuild\nbuild\nbuild\nbuild\n",
    );
  });
});

test("opting into shared command-cwd startup appends waffle-command-cwd.o to C and Rust link args", () => {
  fixture((_root, recipe) => {
    const stock = wasiBuildConfiguration(recipe);
    const shared = wasiBuildConfiguration(recipe, { commandCwd: true });
    assert.equal(stock.sysroot, shared.sysroot);
    assert.deepEqual(stock.cLinkFlags, []);
    assert.deepEqual(shared.cLinkFlags, [shared.commandCwdObject]);
    assert.ok(!stock.rustflags.includes(`link-arg=${stock.commandCwdObject}`));
    assert.ok(shared.rustflags.includes(`link-arg=${shared.commandCwdObject}`));
    const env = wasiBuildEnvironment(recipe, ".build/guest", { commandCwd: true });
    assert.ok(env.CARGO_ENCODED_RUSTFLAGS?.includes(`link-arg=${shared.commandCwdObject}`));
  });
});

test("a sysroot without waffle-process.o is neither accepted nor receipted", () => {
  fixture((_root, recipe) => {
    const config = wasiBuildConfiguration(recipe);
    recipe.env!.OMIT_PROCESS_OBJECT = "1";
    // The guarded prepare step runs in a child process; its stderr names the missing output.
    assert.throws(() => wasiBuildEnvironment(recipe, ".build/guest"), /--prepare/);
    assert.ok(existsSync(resolve(config.sysroot, "lib/wasm32-wasip1/libc.a")));
    assert.ok(!existsSync(resolve(config.directory, "recipe.sha256")));
  });
});

test("unreceipted output is neither reused nor deleted", () => {
  fixture((root, recipe) => {
    const config = wasiBuildConfiguration(recipe);
    mkdirSync(config.sysroot, { recursive: true });
    writeFileSync(resolve(config.sysroot, "owner-data"), "preserve");
    assert.throws(() => wasiBuildEnvironment(recipe, ".build/guest"));
    assert.equal(readFileSync(resolve(config.sysroot, "owner-data"), "utf8"), "preserve");
  });
});

test("a stock or mismatched SDK is rejected before preparing any guest", () => {
  fixture((root, recipe) => {
    writeFileSync(resolve(root, "sdk/VERSION"), "33.0\nwasi-libc: other\n");
    assert.throws(() => wasiBuildConfiguration(recipe), /wasi-sdk 34.0/);
  });
});

/** A module importing one `(i32, i32) -> i32` function. */
function importingModule(module: string, name: string): Uint8Array {
  const text = new TextEncoder();
  const moduleBytes = Array.from(text.encode(module));
  const nameBytes = Array.from(text.encode(name));
  const imports = [1, moduleBytes.length]
    .concat(moduleBytes, [nameBytes.length], nameBytes, [0, 0]);
  return new Uint8Array(
    [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 7, 1, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 2, imports.length]
      .concat(imports),
  );
}

test("a stock link may import no runtime_fs import of Waffle's libc profile", () => {
  const parent = resolve(import.meta.dirname, "../.build");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(resolve(parent, "wasi-profile-imports-"));
  try {
    for (const name of waffleLibcProfileImports) {
      const path = resolve(root, `${name}.wasm`);
      writeFileSync(path, importingModule("runtime_fs", name));
      assert.throws(
        () => verifyStandaloneWasiModule(path),
        new RegExp(`must not import runtime_fs\\.${name};`),
      );
    }
    const other = resolve(root, "other.wasm");
    writeFileSync(other, importingModule("runtime_fs", "path_open_cooperative"));
    verifyStandaloneWasiModule(other);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
