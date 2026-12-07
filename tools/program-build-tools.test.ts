import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import {
  verifyStandaloneWasiModule,
  waffleLibcProfileImports,
  wasiBuildConfiguration,
  wasiBuildEnvironment,
  wasiLibcPatchPaths,
  wasiSysrootCommand,
  type WasiBuildRecipe,
} from "./program-build-tools.ts";
import { expectedSjljCompileFlags, expectedSjljLinkFlags } from "./wasi-sjlj-flags-fixture.ts";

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
    for (const patch of wasiLibcPatchPaths) put(`waffle/${patch}`, `fixture ${patch}`);
    put(
      "waffle/scripts/build-wasi-libc.sh",
      `#!/bin/bash
set -eu
[[ ! -e "$1" ]]
printf 'build\\n' >> "$PWD/builds"
mkdir -p "$1/lib/wasm32-wasip1"
printf 'fixture archive' > "$1/lib/wasm32-wasip1/libc.a"
printf 'fixture startup' > "$1/lib/wasm32-wasip1/waffle-command-cwd.o"
[[ "\${OMIT_OBJECT:-}" == waffle-process.o ]] || printf 'fixture process' > "$1/lib/wasm32-wasip1/waffle-process.o"
[[ "\${OMIT_OBJECT:-}" == waffle-locks.o ]] || printf 'fixture locks' > "$1/lib/wasm32-wasip1/waffle-locks.o"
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
      "-C",
      "link-arg=-Wl,-mllvm,-wasm-enable-sjlj",
      "-C",
      "link-arg=-Wl,-mllvm,-wasm-use-legacy-eh=false",
      "-C",
      "link-arg=-lsetjmp",
    ]);
    assert.equal(result.RUSTFLAGS, undefined);
    assert.equal(result.CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS, undefined);
    assert.equal(result.CC_wasm32_wasip1, result.CARGO_TARGET_WASM32_WASIP1_LINKER);
    assert.equal(
      result.CFLAGS_wasm32_wasip1,
      `--target=wasm32-wasip1 --sysroot=${config.sysroot} ` +
        "-mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false",
    );
    assert.deepEqual(config.cFlags, [...expectedSjljCompileFlags]);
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
    let previous = wasiBuildConfiguration(recipe);
    wasiBuildEnvironment(recipe, ".build/guest");
    for (const patch of wasiLibcPatchPaths) {
      writeFileSync(resolve(root, "waffle", patch), `changed ${patch}`);
      const changed = wasiBuildConfiguration(recipe);
      assert.notEqual(previous.sysroot, changed.sysroot, patch);
      wasiBuildEnvironment(recipe, ".build/guest");
      previous = changed;
    }
    assert.equal(
      readFileSync(resolve(root, "builds"), "utf8"),
      "build\n".repeat(wasiLibcPatchPaths.length + 1),
    );
  });
});

test("opting into shared command-cwd startup appends waffle-command-cwd.o to C and Rust link args", () => {
  fixture((_root, recipe) => {
    const stock = wasiBuildConfiguration(recipe);
    const shared = wasiBuildConfiguration(recipe, { commandCwd: true });
    assert.equal(stock.sysroot, shared.sysroot);
    assert.deepEqual(stock.cLinkFlags, [...expectedSjljLinkFlags]);
    assert.deepEqual(shared.cLinkFlags, [shared.commandCwdObject].concat(expectedSjljLinkFlags));
    assert.ok(!stock.rustflags.includes(`link-arg=${stock.commandCwdObject}`));
    assert.ok(shared.rustflags.includes(`link-arg=${shared.commandCwdObject}`));
    // Cargo's final link runs LTO code generation and pulls libsetjmp.
    for (const flag of expectedSjljLinkFlags) {
      assert.ok(stock.rustflags.includes(`link-arg=${flag}`), flag);
    }
    const env = wasiBuildEnvironment(recipe, ".build/guest", { commandCwd: true });
    assert.ok(env.CARGO_ENCODED_RUSTFLAGS?.includes(`link-arg=${shared.commandCwdObject}`));
  });
});

for (const object of ["waffle-process.o", "waffle-locks.o"]) {
  test(`a sysroot without ${object} publishes nothing and leaves no receipt`, () => {
    fixture((_root, recipe) => {
      const config = wasiBuildConfiguration(recipe);
      recipe.env!.OMIT_OBJECT = object;
      // The guarded prepare step runs in a child process; its stderr names the missing output.
      assert.throws(() => wasiBuildEnvironment(recipe, ".build/guest"), /--prepare/);
      assert.ok(!existsSync(config.directory));
      assert.ok(!existsSync(config.sysroot));
      assert.ok(!existsSync(resolve(config.directory, "recipe.sha256")));
    });
  });
}

test("an interrupted cold sysroot build publishes nothing and the next build recovers cleanly", async () => {
  const parent = resolve(import.meta.dirname, "../.build");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(resolve(parent, "wasi-tooling-interrupt-"));
  const put = (path: string, contents: string) => {
    mkdirSync(dirname(resolve(root, path)), { recursive: true });
    writeFileSync(resolve(root, path), contents);
  };
  let childPid: number | undefined;
  try {
    const startedMarker = resolve(root, "started");
    put("sdk/VERSION", "34.0\nwasi-libc: 2e6fb9d8ee0c\n");
    for (const patch of wasiLibcPatchPaths) put(`waffle/${patch}`, `fixture ${patch}`);
    put(
      "waffle/scripts/build-wasi-libc.sh",
      `#!/bin/bash
set -eu
mkdir -p "$1/lib/wasm32-wasip1"
printf 'partial archive' > "$1/lib/wasm32-wasip1/libc.a"
if [[ "\${HANG_FIRST:-}" == "1" ]]; then
  printf 'started' > ${JSON.stringify(startedMarker)}
  sleep 60
fi
printf 'fixture startup' > "$1/lib/wasm32-wasip1/waffle-command-cwd.o"
printf 'fixture process' > "$1/lib/wasm32-wasip1/waffle-process.o"
printf 'fixture locks' > "$1/lib/wasm32-wasip1/waffle-locks.o"
`,
    );
    const recipe: WasiBuildRecipe = {
      root,
      waffle: resolve(root, "waffle"),
      env: { ...process.env, WASI_SDK_PATH: resolve(root, "sdk") },
    };
    const config = wasiBuildConfiguration(recipe);
    const [command, args] = wasiSysrootCommand(recipe);
    const child = spawn(command, args, {
      cwd: root,
      env: { ...recipe.env, HANG_FIRST: "1" },
      detached: true,
      stdio: "ignore",
    });
    childPid = child.pid;
    const deadline = Date.now() + 10_000;
    while (!existsSync(startedMarker) && Date.now() < deadline) {
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 10));
    }
    assert.ok(existsSync(startedMarker), "cold sysroot builder did not reach staging write");
    assert.ok(childPid !== undefined);
    process.kill(-childPid, "SIGKILL");
    await new Promise<void>((resolveExit) => child.once("close", () => resolveExit()));
    childPid = undefined;

    // Hard kill during staging must not have published config.directory or sysroot.
    assert.ok(!existsSync(config.directory));
    assert.ok(!existsSync(config.sysroot));

    // Next invocation cleans stale staging directories and publishes atomically.
    wasiBuildEnvironment(recipe, ".build/guest");
    assert.ok(existsSync(resolve(config.directory, "recipe.sha256")));
    assert.ok(existsSync(resolve(config.sysroot, "lib/wasm32-wasip1/waffle-locks.o")));
    const cacheEntries = readdirSync(dirname(config.directory));
    assert.ok(!cacheEntries.some((name) => name.includes(".staging.")));
  } finally {
    if (childPid !== undefined) {
      try {
        process.kill(-childPid, "SIGKILL");
      } catch {}
    }
    rmSync(root, { recursive: true, force: true });
  }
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
