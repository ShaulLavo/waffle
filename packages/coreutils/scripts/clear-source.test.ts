import assert from "node:assert/strict";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import {
  buildClear,
  clearSourceLock,
  ensureNativeClearOracle,
  publishDirectoryAtomically,
  verifyClearSourceFiles,
  verifyNativeClearOracle,
} from "./build-clear.ts";
import { packageRoot, workspaceRoot } from "./build-config.ts";
import { coreutilsNames, coreutilsPackageNames, verificationOptions } from "./programs.ts";
import { usesProgramCatalogs } from "../../../tools/program-locales/selection.ts";
import type { WasiGuestVerification } from "../../../tools/program-build-tools.ts";
import {
  createReceiptedWasiRecipe,
  expectedSjljCompileFlags,
  expectedSjljLinkFlags,
} from "../../../tools/wasi-sjlj-flags-fixture.ts";

function scratchBase(): string {
  const configured =
    process.env.CLEAR_SCRATCH_ROOT ?? process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? "/work/tmp";
  return existsSync(configured) ? configured : tmpdir();
}

test("clear source lock, license, patch, and termios shim match pinned ncurses 6.6", () => {
  verifyClearSourceFiles();
  assert.equal(clearSourceLock.upstream.name, "ncurses");
  assert.equal(clearSourceLock.upstream.version, "6.6");
  assert.equal(
    clearSourceLock.upstream.archiveSha256,
    "355b4cbbed880b0381a04c46617b7656e362585d52e9cf84a67e2009b749ff11",
  );
  assert.equal(clearSourceLock.license.spdx, "X11-distribute-modifications-variant");
  assert.equal(
    clearSourceLock.license.sha256,
    "708999f95527e1ffa670c6fce288c6c600cb477dd04afcc1171422b3dd4ee226",
  );
  assert.deepEqual(clearSourceLock.upstream.fallbacks, [
    "xterm",
    "xterm-256color",
    "ghostty",
    "vt100",
    "ansi",
    "dumb",
    "screen",
    "tmux-256color",
  ]);
  assert.equal(clearSourceLock.upstream.fallbackAliases["xterm-ghostty"], "ghostty");
});

test("clear patch stays bounded to terminfo alias and stdout flush without a private cwd hook", () => {
  const patch = readFileSync(resolve(packageRoot, clearSourceLock.localFiles.patch.path), "utf8");
  const touched = Array.from(patch.matchAll(/^diff --git a\/([^\s]+) b\/([^\s]+)$/gm), (m) => m[1]);
  assert.deepEqual(touched, ["misc/terminfo.src", "progs/clear.c"]);
  assert.doesNotMatch(patch, /chdir|PWD|runtime_proc/);
  const shim = readFileSync(
    resolve(packageRoot, clearSourceLock.localFiles.termiosShim.path),
    "utf8",
  );
  assert.match(shim, /ENOTTY/);
  assert.match(shim, /cfgetospeed/);
  assert.doesNotMatch(shim, /chdir|PWD|runtime_proc/);
});

test("obsolete Rust clear producer is removed and clear uses the common wasi-libc C route", () => {
  assert.equal(existsSync(resolve(packageRoot, "crates/clear")), false);
  const cargoToml = readFileSync(resolve(workspaceRoot, "Cargo.toml"), "utf8");
  assert.doesNotMatch(cargoToml, /crates\/clear|waffle-clear/);
  const notices = readFileSync(resolve(packageRoot, "scripts/notices.ts"), "utf8");
  assert.doesNotMatch(notices, /waffle-clear/);
  assert.match(notices, /clear\.source\.json/);
  const builder = readFileSync(resolve(packageRoot, "scripts/build-clear.ts"), "utf8");
  assert.match(builder, /wasiBuildConfiguration/);
  assert.match(builder, /wasiSysrootCommand/);
  assert.match(builder, /verifyWasiGuest/);
  assert.match(builder, /commandCwd:\s*true/);
  assert.match(builder, /commandCwd:\s*"shared"/);
  assert.doesNotMatch(builder, /runtime_proc|set_current_dir/);
  assert.doesNotMatch(builder, /rmSync\(root\b/);
  assert.ok(coreutilsNames.includes("clear"));
  assert.equal(coreutilsPackageNames.includes("clear"), false);
  assert.equal(usesProgramCatalogs("clear"), false);
  assert.deepEqual(verificationOptions("clear"), { commandCwd: "shared" });
});

test("ncurses configure and make execution carries the shared exnref setjmp flags", async (context) => {
  const fixture = createReceiptedWasiRecipe();
  context.after(fixture.cleanup);
  const calls: Array<{
    command: string;
    args: readonly string[];
    cwd: string;
    env: NodeJS.ProcessEnv | undefined;
  }> = [];
  const checks: Array<{ path: string; options: WasiGuestVerification | undefined }> = [];
  const releaseDir = resolve(fixture.root, "out");
  const guest = await buildClear({
    recipe: fixture.recipe,
    releaseDir,
    oracleBinDir: "/oracle/bin",
    prepareSource: async () => {},
    execute(command, args, options) {
      calls.push({ command, args, cwd: options.cwd, env: options.env });
      if (command === "make" && args.includes("clear")) {
        const progs = resolve(options.cwd, "progs");
        mkdirSync(progs, { recursive: true });
        writeFileSync(resolve(progs, "clear"), "fixture-clear");
      }
      return Buffer.alloc(0);
    },
    verifier(path, options) {
      checks.push({ path, options });
    },
  });
  assert.equal(guest, resolve(releaseDir, "clear.wasm"));
  assert.equal(calls.length, 5);
  assert.equal(calls[0]?.command, "flock");
  const configure = calls[1];
  assert.ok(configure);
  assert.ok(configure.command.endsWith("/configure"));
  const expectedLdSuffix = ` ${[fixture.config.commandCwdObject].concat(expectedSjljLinkFlags).join(" ")}`;
  for (const step of calls.slice(1)) {
    assert.equal(step.env?.CC, fixture.config.linker);
    assert.ok(step.env?.CFLAGS);
    assert.ok(
      step.env.CFLAGS.endsWith(` ${expectedSjljCompileFlags.join(" ")}`),
      step.env.CFLAGS,
    );
    assert.ok(step.env?.LDFLAGS);
    assert.ok(step.env.LDFLAGS.endsWith(expectedLdSuffix), step.env.LDFLAGS);
  }
  assert.deepEqual(checks, [
    { path: guest, options: { sdk: fixture.sdk, commandCwd: "shared" } },
  ]);
});

test("native oracle publication never deletes unowned sentinel entries, symlinks, or stale metadata", async () => {
  const base = scratchBase();
  mkdirSync(base, { recursive: true });
  const scratch = mkdtempSync(resolve(base, "waffle-clear-sentinel-"));
  try {
    const unowned = resolve(scratch, "unowned");
    mkdirSync(unowned);
    const sentinel = resolve(unowned, "sentinel.txt");
    writeFileSync(sentinel, "preserve-unowned-data\n");
    await assert.rejects(() => ensureNativeClearOracle(unowned));
    assert.equal(readFileSync(sentinel, "utf8"), "preserve-unowned-data\n");

    const staleWithSentinel = resolve(scratch, "stale");
    mkdirSync(staleWithSentinel);
    const staleMetadata = resolve(staleWithSentinel, "metadata.json");
    const staleSentinel = resolve(staleWithSentinel, "keep-me.txt");
    writeFileSync(staleMetadata, JSON.stringify({ schema: 1, identity: { recipe: "old" } }));
    writeFileSync(staleSentinel, "preserve-stale-sentinel\n");
    await assert.rejects(() => ensureNativeClearOracle(staleWithSentinel));
    assert.equal(readFileSync(staleSentinel, "utf8"), "preserve-stale-sentinel\n");
    assert.ok(existsSync(staleMetadata));

    const regularFile = resolve(scratch, "regular-file");
    writeFileSync(regularFile, "not-a-directory\n");
    await assert.rejects(() => ensureNativeClearOracle(regularFile), /non-directory/);
    assert.equal(readFileSync(regularFile, "utf8"), "not-a-directory\n");

    const symlinkTarget = resolve(scratch, "symlink-target");
    mkdirSync(symlinkTarget);
    writeFileSync(resolve(symlinkTarget, "sentinel.txt"), "behind-symlink\n");
    const symlinkPath = resolve(scratch, "oracle-link");
    symlinkSync(symlinkTarget, symlinkPath);
    await assert.rejects(() => ensureNativeClearOracle(symlinkPath), /non-directory/);
    assert.equal(readFileSync(resolve(symlinkTarget, "sentinel.txt"), "utf8"), "behind-symlink\n");

    const danglingLink = resolve(scratch, "dangling-link");
    symlinkSync(resolve(scratch, "does-not-exist"), danglingLink);
    await assert.rejects(() => ensureNativeClearOracle(danglingLink), /non-directory/);
    assert.throws(() => verifyNativeClearOracle(danglingLink), /non-directory/);

    const sourceStage = resolve(scratch, "source-stage");
    mkdirSync(sourceStage);
    writeFileSync(resolve(sourceStage, "payload.txt"), "staged\n");
    assert.throws(
      () => publishDirectoryAtomically(sourceStage, unowned, () => {}),
      /Refusing to overwrite non-empty/,
    );
    assert.equal(readFileSync(sentinel, "utf8"), "preserve-unowned-data\n");
    assert.deepEqual(
      readdirSync(scratch).filter((name) => name.startsWith(".ncurses-oracle-stage-")),
      [],
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

function exercisePublication(sourceBase: string, destScratch: string): void {
  const sourceScratch = mkdtempSync(resolve(sourceBase, "waffle-clear-pub-src-"));
  try {
    const sourceStage = resolve(sourceScratch, "stage");
    mkdirSync(resolve(sourceStage, "bin"), { recursive: true });
    writeFileSync(resolve(sourceStage, "bin/marker"), "staged-payload\n");

    const placeholder = resolve(destScratch, "empty-placeholder");
    mkdirSync(placeholder);
    const verified: string[] = [];
    publishDirectoryAtomically(sourceStage, placeholder, (stagedDir) => {
      verified.push(stagedDir);
      assert.equal(statSync(stagedDir).dev, statSync(destScratch).dev);
      assert.equal(readFileSync(resolve(stagedDir, "bin/marker"), "utf8"), "staged-payload\n");
    });
    assert.equal(verified.length, 1);
    assert.equal(readFileSync(resolve(placeholder, "bin/marker"), "utf8"), "staged-payload\n");
    assert.deepEqual(
      readdirSync(destScratch).filter((name) => name.startsWith(".ncurses-oracle-stage-")),
      [],
    );

    const rejectedTarget = resolve(destScratch, "rejected-target");
    assert.throws(
      () =>
        publishDirectoryAtomically(sourceStage, rejectedTarget, () => {
          throw new Error("controlled verification failure");
        }),
      /controlled verification failure/,
    );
    assert.equal(existsSync(rejectedTarget), false);
    assert.deepEqual(
      readdirSync(destScratch).filter((name) => name.startsWith(".ncurses-oracle-stage-")),
      [],
    );
  } finally {
    rmSync(sourceScratch, { recursive: true, force: true });
  }
}

function withPublicationDestination(run: (destScratch: string) => void): void {
  const destBase = scratchBase();
  mkdirSync(destBase, { recursive: true });
  const destScratch = mkdtempSync(resolve(destBase, "waffle-clear-pub-dest-"));
  try {
    run(destScratch);
  } finally {
    rmSync(destScratch, { recursive: true, force: true });
  }
}

function isWritableDirectory(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A writable mount on a different device from `reference`, if this host has one. */
function otherDeviceScratch(reference: string): string | undefined {
  const device = statSync(reference).dev;
  const candidates = [process.env.CLEAR_CROSS_DEVICE_ROOT, "/dev/shm", tmpdir(), "/tmp"];
  return candidates.find(
    (candidate): candidate is string =>
      candidate !== undefined &&
      isWritableDirectory(candidate) &&
      statSync(candidate).dev !== device,
  );
}

test("atomic publication handles empty placeholders and failed verification cleanup on one device", () => {
  withPublicationDestination((destScratch) => exercisePublication(destScratch, destScratch));
});

test("atomic publication stages across devices", (t) => {
  withPublicationDestination((destScratch) => {
    const sourceBase = otherDeviceScratch(destScratch);
    if (sourceBase === undefined) {
      t.skip("no second writable mount on a different device");
      return;
    }
    assert.notEqual(statSync(sourceBase).dev, statSync(destScratch).dev);
    exercisePublication(sourceBase, destScratch);
  });
});
