import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
  buildWasiGit,
  gitReleaseDir,
  gitSourceIdentity,
  gitStartupRouteId,
  gitWasiPackageRoot,
  sha256Hex,
} from "../scripts/build-git-wasi.ts";
import { gitWasi } from "../src/index.ts";
import { verifyWasiGuest } from "../../../tools/program-build-tools.ts";
import { verifyLinkedInventoryArtifacts } from "../../../tools/wasi-command-startup-inventory.ts";
import {
  createReceiptedWasiRecipe,
  expectedSjljCompileFlags,
  expectedSjljLinkFlags,
} from "../../../tools/wasi-sjlj-flags-fixture.ts";
import lock from "../sources.lock.json" with { type: "json" };

const readPkg = (rel: string) => readFileSync(resolve(gitWasiPackageRoot, rel), "utf8");

test("git-wasi pins unmodified Git 2.56.0 and zlib 1.4 with verified licenses", () => {
  assert.equal(lock.schemaVersion, 2);
  assert.equal(lock.upstream.git.version, "2.56.0");
  assert.equal(lock.upstream.git.commit, "a018953688f1b10bddf91bff8747068f5f4746a4");
  assert.match(lock.upstream.git.archiveSha256, /^[0-9a-f]{64}$/);
  assert.equal(lock.upstream.zlib.version, "1.4");
  assert.match(lock.upstream.zlib.archiveSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(lock.patches, []);
  assert.match(gitSourceIdentity(), /^[0-9a-f]{64}$/);
  assert.equal(
    sha256Hex(readFileSync(resolve(gitWasiPackageRoot, lock.upstream.git.licensePath))),
    lock.upstream.git.licenseSha256,
  );
  assert.equal(
    sha256Hex(readFileSync(resolve(gitWasiPackageRoot, lock.upstream.zlib.licensePath))),
    lock.upstream.zlib.licenseSha256,
  );
  assert.match(lock.spdxClosure, /GPL-2\.0-only/);
  assert.match(lock.spdxClosure, /Zlib/);
  assert.equal(gitWasi.name, "git-wasi");
  assert.equal(gitWasi.programs.length, 1);
  assert.equal(gitWasi.programs[0]?.path, "/usr/bin/git");
  assert.deepEqual(gitWasi.programs[0]?.aliases, ["/bin/git"]);
});

test("WASI Git build wires fork profile, command-cwd, exnref SjLj flags, and zero compat shims", async (context) => {
  const fixture = createReceiptedWasiRecipe();
  context.after(fixture.cleanup);
  const gitSrc = resolve(fixture.root, "git-src");
  const zlibSrc = resolve(fixture.root, "zlib-src");
  const releaseDir = resolve(fixture.root, "out");
  mkdirSync(gitSrc, { recursive: true });
  mkdirSync(zlibSrc, { recursive: true });
  writeFileSync(resolve(zlibSrc, "zlib.h"), "/* fixture zlib.h */\n");
  writeFileSync(resolve(gitSrc, "Makefile"), "# fixture\n");

  const calls: Array<{ command: string; args: readonly string[]; cwd: string }> = [];
  let capturedConfigMak = "";
  const verified: Array<{ wasmPath: string; sdk: string }> = [];

  const built = await buildWasiGit({
    recipe: fixture.recipe,
    releaseDir,
    gitSourceDir: gitSrc,
    zlibSourceDir: zlibSrc,
    prepare: async () => {},
    execute(command, args, cwd) {
      calls.push({ command, args, cwd });
      if (command === "cmake" && args[0] === "--build") {
        const dir = args[1]!;
        mkdirSync(dir, { recursive: true });
        writeFileSync(resolve(dir, "libz.a"), "fixture-libz");
        writeFileSync(resolve(dir, "zconf.h"), "/* fixture zconf.h */\n");
      }
      if (command === "make") {
        const dirIdx = args.indexOf("-C");
        const gitWork = args[dirIdx + 1]!;
        capturedConfigMak = readFileSync(resolve(gitWork, "config.mak"), "utf8");
        writeFileSync(resolve(gitWork, "git"), "fixture-git");
      }
      return Buffer.alloc(0);
    },
    verify(wasmPath, sdk) {
      verified.push({ wasmPath, sdk });
    },
  });

  assert.equal(built.guest, resolve(releaseDir, "git.wasm"));
  assert.equal(calls.length, 4);
  assert.equal(calls[0]?.command, "flock");
  assert.equal(calls[3]?.command, "make");
  assert.ok(capturedConfigMak.includes("-D_WAFFLE_FORK_PROFILE"), capturedConfigMak);
  assert.ok(capturedConfigMak.includes(expectedSjljCompileFlags.join(" ")), capturedConfigMak);
  assert.ok(capturedConfigMak.includes(expectedSjljLinkFlags.join(" ")), capturedConfigMak);
  assert.ok(capturedConfigMak.includes(fixture.config.commandCwdObject), capturedConfigMak);
  assert.ok(capturedConfigMak.includes(fixture.config.processObject), capturedConfigMak);
  assert.ok(capturedConfigMak.includes(fixture.config.forkObject), capturedConfigMak);
  assert.ok(capturedConfigMak.includes("NO_PTHREADS = YesPlease"), capturedConfigMak);
  assert.ok(capturedConfigMak.includes("HAVE_DEV_TTY = YesPlease"), capturedConfigMak);
  assert.doesNotMatch(capturedConfigMak, /NO_ST_BLOCKS_IN_STRUCT_STAT|waffle-git-compat|stubs/);
  assert.deepEqual(verified, [{ wasmPath: built.guest, sdk: fixture.sdk }]);
});

test(
  "staged Git Wasm, Layer 3 fork verification, companions, notices, and receipts match",
  { skip: !process.env.GIT_WASI_CHECK_ARTIFACTS },
  () => {
    const wasmPath = resolve(gitWasiPackageRoot, "dist/git.wasm");
    const bytes = readFileSync(wasmPath);
    const receipt = JSON.parse(readPkg("dist/git.sizes.json")) as Record<string, unknown>;
    const raw = receipt.raw as { sha256: string; bytes: number };
    const stripped = receipt.stripped as { sha256: string; bytes: number };
    assert.equal(sha256Hex(bytes), stripped.sha256);
    assert.equal(receipt.gitCommit, lock.upstream.git.commit);
    assert.deepEqual(receipt.patches, []);
    const derivation = JSON.parse(readPkg("dist/git-program.json")) as {
      input: { sha256: string };
    };
    assert.equal(derivation.input.sha256, raw.sha256);
    assert.deepEqual(brotliDecompressSync(readFileSync(`${wasmPath}.br`)), bytes);
    assert.deepEqual(gunzipSync(readFileSync(`${wasmPath}.gz`)), bytes);
    const notices = readPkg("dist/THIRD_PARTY_NOTICES.txt");
    assert.match(notices, /Git 2\.56\.0/);
    assert.match(notices, /zlib 1\.4/);
    assert.match(notices, /wasi-libc/);
    const releaseWasm = resolve(gitReleaseDir, "git.wasm");
    verifyLinkedInventoryArtifacts([{ routeId: gitStartupRouteId, wasmPath: releaseWasm }]);
    verifyWasiGuest(releaseWasm, { commandCwd: "shared", forkProfile: "required" });
    const imports = WebAssembly.Module.imports(new WebAssembly.Module(bytes));
    const procImports = imports
      .filter((entry) => entry.module === "runtime_proc")
      .map((entry) => entry.name);
    for (const required of ["cwd", "fork_begin", "fork_exit", "fork_restore", "exec", "waitid"]) {
      assert.ok(procImports.includes(required), `git.wasm missing runtime_proc.${required}`);
    }
    assert.ok(!procImports.includes("wait"), "git.wasm still imports retired runtime_proc.wait");
    assert.ok(
      !procImports.includes("wait_pid"),
      "git.wasm still imports retired runtime_proc.wait_pid",
    );
  },
);
