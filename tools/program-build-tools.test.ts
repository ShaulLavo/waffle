import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import {
  verifyStandaloneWasiModule,
  verifyWasiGuest,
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
[[ "\${OMIT_OBJECT:-}" == waffle-fork.o ]] || printf 'fixture fork' > "$1/lib/wasm32-wasip1/waffle-fork.o"
[[ "\${OMIT_OBJECT:-}" == waffle-sockets.o ]] || printf 'fixture sockets' > "$1/lib/wasm32-wasip1/waffle-sockets.o"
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

test("opting into fork profile appends -D_WAFFLE_FORK_PROFILE, waffle-process.o and waffle-fork.o", () => {
  fixture((_root, recipe) => {
    const stock = wasiBuildConfiguration(recipe);
    const forked = wasiBuildConfiguration(recipe, { commandCwd: true, forkProfile: true });
    assert.equal(stock.sysroot, forked.sysroot);
    assert.deepEqual(
      forked.cFlags,
      (expectedSjljCompileFlags as readonly string[]).concat("-D_WAFFLE_FORK_PROFILE"),
    );
    assert.deepEqual(
      forked.cLinkFlags,
      [forked.commandCwdObject, forked.processObject, forked.forkObject].concat(
        expectedSjljLinkFlags,
      ),
    );
  });
});

test("opting into sockets appends waffle-sockets.o to cLinkFlags and rustflags", () => {
  fixture((_root, recipe) => {
    const stock = wasiBuildConfiguration(recipe);
    const withSockets = wasiBuildConfiguration(recipe, { commandCwd: true, sockets: true });
    assert.equal(stock.sysroot, withSockets.sysroot);
    assert.ok(!stock.cLinkFlags.includes(stock.socketsObject));
    assert.deepEqual(
      withSockets.cLinkFlags,
      [withSockets.commandCwdObject, withSockets.socketsObject].concat(expectedSjljLinkFlags),
    );
    assert.ok(withSockets.rustflags.includes(`link-arg=${withSockets.socketsObject}`));
  });
});

for (const object of ["waffle-process.o", "waffle-locks.o", "waffle-fork.o", "waffle-sockets.o"]) {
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
printf 'fixture fork' > "$1/lib/wasm32-wasip1/waffle-fork.o"
printf 'fixture sockets' > "$1/lib/wasm32-wasip1/waffle-sockets.o"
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
    killIfAlive(childPid === undefined ? undefined : -childPid);
    rmSync(root, { recursive: true, force: true });
  }
});

async function waitForFilePath(path: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(existsSync(path), `timed out waiting for ${path}`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidGone(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

function killIfAlive(target: number | undefined): void {
  if (target === undefined) return;
  try {
    process.kill(target, "SIGKILL");
  } catch {}
}

test("killing only the JS helper preserves a live Bash writer's staging dir until it exits, then warm cleanup removes it", async () => {
  const parent = resolve(import.meta.dirname, "../.build");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(resolve(parent, "wasi-staging-orphan-"));
  const helperPidFile = resolve(root, "helper.pid");
  const bashPidFile = resolve(root, "bash.pid");
  const releaseFile = resolve(root, "release");
  const doneFile = resolve(root, "bash.done");
  let flockPid: number | undefined;
  let bashPid: number | undefined;
  try {
    const put = (path: string, contents: string) => {
      const full = resolve(root, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, contents);
    };
    put("sdk/VERSION", "34.0\nwasi-libc: 2e6fb9d8ee0c\n");
    for (const patch of wasiLibcPatchPaths) put(`waffle/${patch}`, `fixture ${patch}`);
    put(
      "waffle/scripts/build-wasi-libc.sh",
      `#!/bin/bash
set -eu
mkdir -p "$1/lib/wasm32-wasip1"
printf 'partial archive' > "$1/lib/wasm32-wasip1/libc.a"
if [[ "\${BLOCK_WRITER:-}" == "1" ]]; then
  printf '%s' "$$" > ${JSON.stringify(bashPidFile)}
  printf '%s' "$PPID" > ${JSON.stringify(helperPidFile)}
  while [[ ! -f ${JSON.stringify(releaseFile)} ]]; do sleep 0.02; done
  printf 'late write' > "$1/late.txt"
  printf 'done' > ${JSON.stringify(doneFile)}
fi
printf 'fixture startup' > "$1/lib/wasm32-wasip1/waffle-command-cwd.o"
printf 'fixture process' > "$1/lib/wasm32-wasip1/waffle-process.o"
printf 'fixture locks' > "$1/lib/wasm32-wasip1/waffle-locks.o"
printf 'fixture fork' > "$1/lib/wasm32-wasip1/waffle-fork.o"
printf 'fixture sockets' > "$1/lib/wasm32-wasip1/waffle-sockets.o"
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
      env: { ...recipe.env, BLOCK_WRITER: "1" },
      detached: true,
      stdio: "ignore",
    });
    flockPid = child.pid;
    await waitForFilePath(bashPidFile);
    await waitForFilePath(helperPidFile);
    bashPid = Number(readFileSync(bashPidFile, "utf8").trim());
    // bash's PPID is the inner flock, whose parent is the JS helper.
    const innerFlockPid = Number(readFileSync(helperPidFile, "utf8").trim());
    const statText = readFileSync(`/proc/${innerFlockPid}/stat`, "utf8");
    const afterComm = statText.slice(statText.lastIndexOf(")") + 2).split(" ");
    const jsHelperPid = Number(afterComm[1]);
    assert.ok(jsHelperPid > 0 && jsHelperPid !== innerFlockPid);

    // Kill ONLY the JS helper PID (leaving inner flock + bash alive and holding the staging lock).
    process.kill(jsHelperPid, "SIGKILL");
    await new Promise<void>((resolveExit) => child.once("close", () => resolveExit()));
    flockPid = undefined;

    // A second locked build publishes cleanly WITHOUT deleting the live writer's staging directory.
    wasiBuildEnvironment(recipe, ".build/guest");
    assert.ok(existsSync(resolve(config.directory, "recipe.sha256")));
    const cacheDir = dirname(config.directory);
    const liveStaging = readdirSync(cacheDir).filter(
      (name) => name.includes(".staging.") && !name.endsWith(".lock"),
    );
    assert.equal(liveStaging.length, 1, "live writer staging dir must not be deleted while active");

    // Release the orphaned bash writer and wait for it to exit cleanly.
    writeFileSync(releaseFile, "go");
    await waitForFilePath(doneFile);
    await waitForPidGone(bashPid);
    bashPid = undefined;

    // Next warm run acquires the lock and removes the retired staging directory + lock file.
    wasiBuildEnvironment(recipe, ".build/guest");
    const remaining = readdirSync(cacheDir).filter((name) => name.includes(".staging."));
    assert.deepEqual(remaining, []);
  } finally {
    killIfAlive(flockPid === undefined ? undefined : -flockPid);
    killIfAlive(bashPid);
    rmSync(root, { recursive: true, force: true });
  }
});

test("explicit sysroot override verifies recipes, routes canonical overrides through canonical lock/layout, and rejects cold bad receipts", () => {
  fixture((root, baseRecipe) => {
    const overrideSysroot = resolve(root, "custom-cache/libc-sysroot");
    const overrideRecipe: WasiBuildRecipe = { ...baseRecipe, sysroot: overrideSysroot };

    // Cold explicit override cleans owned stale stages while preserving unrelated sibling backups.
    const backupDir = resolve(root, "custom-cache/libc-sysroot.staging.backup");
    const staleOwned = resolve(root, "custom-cache/libc-sysroot.staging.waffle-999999");
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(resolve(backupDir, "keep.txt"), "preserve-backup");
    mkdirSync(staleOwned, { recursive: true });
    writeFileSync(resolve(staleOwned, "old.txt"), "stale");
    wasiBuildEnvironment(overrideRecipe, ".build/guest");
    assert.ok(existsSync(resolve(overrideSysroot, "recipe.sha256")));
    assert.ok(existsSync(resolve(overrideSysroot, "lib/wasm32-wasip1/waffle-locks.o")));
    assert.equal(readFileSync(resolve(backupDir, "keep.txt"), "utf8"), "preserve-backup");
    assert.ok(!existsSync(staleOwned), "owned stale staging dir must be reclaimed");
    // Warm explicit override reuses cleanly.
    wasiBuildEnvironment(overrideRecipe, ".build/guest");

    // Cold explicit override with a mismatched adjacent receipt fails closed BEFORE building.
    const coldBadDir = resolve(root, "cold-bad-adjacent");
    const coldBadSysroot = resolve(coldBadDir, "sysroot");
    mkdirSync(coldBadDir, { recursive: true });
    writeFileSync(resolve(coldBadDir, "recipe.sha256"), "mismatch");
    const [coldBadCmd, coldBadArgs] = wasiSysrootCommand({
      ...baseRecipe,
      sysroot: coldBadSysroot,
    });
    const coldBadRun = spawnSync(coldBadCmd, coldBadArgs, {
      cwd: root,
      env: baseRecipe.env,
      encoding: "utf8",
    });
    assert.notEqual(coldBadRun.status, 0);
    assert.match(coldBadRun.stderr, /Incomplete patched libc cache/);
    assert.ok(!existsSync(coldBadSysroot), "cold build must not publish when adjacent receipt mismatches");

    // Explicit override via a symlink alias to `.build/wasi-libc` uses the canonical lock and layout.
    const canonicalConfig = wasiBuildConfiguration(baseRecipe);
    const cacheParent = dirname(canonicalConfig.directory);
    mkdirSync(cacheParent, { recursive: true });
    const cacheAlias = resolve(root, "wasi-libc-alias");
    symlinkSync(cacheParent, cacheAlias);
    const aliasedSysroot = resolve(cacheAlias, canonicalConfig.identity, "sysroot");
    const [aliasCmd, aliasArgs] = wasiSysrootCommand({ ...baseRecipe, sysroot: aliasedSysroot });
    const [canonDefaultCmd, canonDefaultArgs] = wasiSysrootCommand(baseRecipe);
    assert.equal(aliasCmd, canonDefaultCmd);
    assert.deepEqual(aliasArgs, canonDefaultArgs);
    wasiBuildEnvironment({ ...baseRecipe, sysroot: aliasedSysroot }, ".build/guest");
    assert.ok(existsSync(resolve(canonicalConfig.directory, "recipe.sha256")));
    // Subsequent default invocation reuses the canonical build cleanly without rebuilding.
    const buildsBeforeDefault = readFileSync(resolve(root, "builds"), "utf8").trim().split("\n").length;
    wasiBuildEnvironment(baseRecipe, ".build/guest");
    const buildsAfterDefault = readFileSync(resolve(root, "builds"), "utf8").trim().split("\n").length;
    assert.equal(buildsAfterDefault, buildsBeforeDefault);

    // Tampered adjacent recipe.sha256 fails closed.
    const canonicalDir = resolve(root, "canonical-copy");
    const canonicalSysroot = resolve(canonicalDir, "sysroot");
    mkdirSync(resolve(canonicalSysroot, "lib/wasm32-wasip1"), { recursive: true });
    for (const file of [
      "libc.a",
      "waffle-command-cwd.o",
      "waffle-process.o",
      "waffle-locks.o",
      "waffle-fork.o",
      "waffle-sockets.o",
    ]) {
      writeFileSync(resolve(canonicalSysroot, "lib/wasm32-wasip1", file), "ok");
    }
    writeFileSync(resolve(canonicalDir, "recipe.sha256"), "mismatch");
    const [mismatchCmd, mismatchArgs] = wasiSysrootCommand({
      ...baseRecipe,
      sysroot: canonicalSysroot,
    });
    const mismatchRun = spawnSync(mismatchCmd, mismatchArgs, {
      cwd: root,
      env: baseRecipe.env,
      encoding: "utf8",
    });
    assert.notEqual(mismatchRun.status, 0);
    assert.match(mismatchRun.stderr, /Incomplete patched libc cache/);

    // Unreceipted existing override directory fails closed without deleting it.
    const unreceipted = resolve(root, "unreceipted-sysroot");
    mkdirSync(unreceipted, { recursive: true });
    writeFileSync(resolve(unreceipted, "keep.txt"), "preserve");
    const [unreceiptedCmd, unreceiptedArgs] = wasiSysrootCommand({
      ...baseRecipe,
      sysroot: unreceipted,
    });
    const unreceiptedRun = spawnSync(unreceiptedCmd, unreceiptedArgs, {
      cwd: root,
      env: baseRecipe.env,
      encoding: "utf8",
    });
    assert.notEqual(unreceiptedRun.status, 0);
    assert.match(unreceiptedRun.stderr, /Unverified patched libc output/);
    assert.equal(readFileSync(resolve(unreceipted, "keep.txt"), "utf8"), "preserve");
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

/** A module importing one `(i32, i32) -> i32` function with a capped 1-page memory. */
function importingModuleWithMemory(module: string, name: string): Uint8Array {
  const text = new TextEncoder();
  const moduleBytes = Array.from(text.encode(module));
  const nameBytes = Array.from(text.encode(name));
  const imports = [1, moduleBytes.length]
    .concat(moduleBytes, [nameBytes.length], nameBytes, [0, 0]);
  // Memory section (id 5): 1 memory with limits flag 1 (min=1, max=4096 pages = 256 MiB).
  const memorySection = [5, 5, 1, 1, 1, 0x80, 0x20];
  return new Uint8Array(
    [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 7, 1, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 2, imports.length]
      .concat(imports, memorySection),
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

    // runtime_net is rejected on standalone/stock checks, but allowed on sockets-only
    // links verified with commandCwd: "none" (without runtimeNet: "none").
    const netOnly = resolve(root, "sockets-only.wasm");
    writeFileSync(netOnly, importingModuleWithMemory("runtime_net", "socket"));
    assert.throws(
      () => verifyStandaloneWasiModule(netOnly),
      /must not import runtime_net\.socket;/,
    );
    // A direct ABI probe that imports both runtime_proc.cwd and runtime_net.socket must also fail.
    const text = new TextEncoder();
    const enc = (value: string) => [value.length].concat(Array.from(text.encode(value)));
    const probeImports = [2]
      .concat(enc("runtime_proc"), enc("cwd"), [0, 0])
      .concat(enc("runtime_net"), enc("socket"), [0, 0]);
    const directProbeWithNet = resolve(root, "direct-probe-net.wasm");
    writeFileSync(
      directProbeWithNet,
      new Uint8Array(
        [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 7, 1, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 2, probeImports.length].concat(
          probeImports,
        ),
      ),
    );
    assert.throws(
      () => verifyStandaloneWasiModule(directProbeWithNet, { allowDirectAbiProbe: true }),
      /must not import runtime_net\.socket;/,
    );
    assert.throws(
      () => verifyWasiGuest(netOnly, { commandCwd: "none", runtimeNet: "none" }),
      /must not import runtime_net\.socket;/,
    );
    verifyWasiGuest(netOnly, { commandCwd: "none", runtimeProc: "none" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
