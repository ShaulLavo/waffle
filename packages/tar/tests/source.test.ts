import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
  buildWasi,
  packageRoot,
  releaseDirectory,
  sha256,
  sourceIdentity,
  startupInventoryRouteId,
} from "../scripts/build-tar.ts";
import { verifyLinkedInventoryArtifacts } from "../../../tools/wasi-command-startup-inventory.ts";
import {
  createReceiptedWasiRecipe,
  expectedSjljCompileFlags,
  expectedSjljLinkFlags,
} from "../../../tools/wasi-sjlj-flags-fixture.ts";
import lock from "../sources.lock.json" with { type: "json" };

const read = (name: string) => readFileSync(resolve(packageRoot, name), "utf8");

test("tar upstream pins, patch, WASI shim, and license closure have immutable identities", () => {
  assert.equal(lock.schemaVersion, 2);
  assert.equal(lock.upstream.libarchive.version, "3.8.11");
  assert.match(lock.upstream.libarchive.archiveSha256, /^[0-9a-f]{64}$/);
  assert.equal(lock.upstream.zlib.version, "1.4");
  assert.match(lock.upstream.zlib.archiveSha256, /^[0-9a-f]{64}$/);
  assert.match(lock.patch.sha256, /^[0-9a-f]{64}$/);
  assert.match(sourceIdentity(), /^[0-9a-f]{64}$/);
  assert.equal(
    sha256(readFileSync(resolve(packageRoot, lock.upstream.libarchive.licensePath))),
    lock.upstream.libarchive.licenseSha256,
  );
  assert.equal(
    sha256(readFileSync(resolve(packageRoot, lock.upstream.zlib.licensePath))),
    lock.upstream.zlib.licenseSha256,
  );
  assert.match(read(lock.upstream.libarchive.licensePath), /Tim Kientzle/);
  assert.match(read(lock.upstream.zlib.licensePath), /Jean-loup Gailly/);
  assert.match(lock.spdxClosure, /BSD-2-Clause/);
  assert.match(lock.spdxClosure, /CC0-1\.0/);
  assert.match(lock.spdxClosure, /Zlib/);
  assert.doesNotMatch(lock.spdxClosure, /GPL|LGPL|AGPL/i);
});

test("WASI build passes shared exnref setjmp flags and command-cwd to zlib, shim, and libarchive", async (context) => {
  const fixture = createReceiptedWasiRecipe();
  context.after(fixture.cleanup);
  const zlibSource = resolve(fixture.root, "zlib-src");
  const libarchiveSource = resolve(fixture.root, "libarchive-src");
  const releaseDir = resolve(fixture.root, "out");
  mkdirSync(zlibSource, { recursive: true });
  mkdirSync(libarchiveSource, { recursive: true });
  writeFileSync(resolve(zlibSource, "zlib.h"), "/* fixture zlib.h */\n");
  const calls: Array<{ command: string; args: readonly string[]; cwd: string }> = [];
  const verified: Array<{
    artifacts: ReadonlyArray<{ readonly routeId: string; readonly wasmPath: string }>;
    options: { readonly sdk?: string } | undefined;
  }> = [];
  const built = await buildWasi({
    recipe: fixture.recipe,
    releaseDir,
    zlibSourceRoot: zlibSource,
    libarchiveSourceRoot: libarchiveSource,
    prepare: async () => {},
    execute(command, args, cwd) {
      calls.push({ command, args, cwd });
      if (command === "cmake" && args[0] === "--build") {
        const buildDir = args[1];
        assert.ok(buildDir);
        if (args.includes("zlibstatic")) {
          mkdirSync(buildDir, { recursive: true });
          writeFileSync(resolve(buildDir, "libz.a"), "fixture-libz");
          writeFileSync(resolve(buildDir, "zconf.h"), "/* fixture zconf.h */\n");
        }
        if (args.includes("bsdtar")) {
          mkdirSync(resolve(buildDir, "bin"), { recursive: true });
          writeFileSync(resolve(buildDir, "bin/bsdtar"), "fixture-bsdtar");
        }
      }
      return Buffer.alloc(0);
    },
    verify(artifacts, options) {
      verified.push({ artifacts, options });
    },
  });
  assert.equal(built.guest, resolve(releaseDir, "tar.wasm"));
  assert.equal(calls.length, 6);
  assert.equal(calls[0]?.command, "flock");

  const zlibConfigure = calls[1];
  assert.ok(zlibConfigure && zlibConfigure.command === "cmake");
  const zlibCFlags = zlibConfigure.args.find((arg) => arg.startsWith("-DCMAKE_C_FLAGS="));
  assert.ok(zlibCFlags);
  assert.ok(zlibCFlags.endsWith(` ${expectedSjljCompileFlags.join(" ")}`), zlibCFlags);
  assert.ok(zlibConfigure.args.includes(`-DCMAKE_C_COMPILER=${fixture.config.linker}`));

  const shimCompile = calls[3];
  assert.ok(shimCompile && shimCompile.command === fixture.config.linker);
  assert.deepEqual(
    shimCompile.args.slice(-expectedSjljCompileFlags.length),
    Array.from(expectedSjljCompileFlags),
  );
  assert.ok(shimCompile.args.includes(`--sysroot=${fixture.config.sysroot}`));
  assert.ok(shimCompile.args[shimCompile.args.indexOf("-o") + 1]?.endsWith("waffle_wasi_shim.o"));

  const libarchiveConfigure = calls[4];
  assert.ok(libarchiveConfigure && libarchiveConfigure.command === "cmake");
  const archiveCFlags = libarchiveConfigure.args.find((arg) => arg.startsWith("-DCMAKE_C_FLAGS="));
  const archiveLdFlags = libarchiveConfigure.args.find((arg) =>
    arg.startsWith("-DCMAKE_EXE_LINKER_FLAGS="),
  );
  assert.ok(archiveCFlags);
  assert.ok(archiveLdFlags);
  assert.ok(archiveCFlags.endsWith(` ${expectedSjljCompileFlags.join(" ")}`), archiveCFlags);
  assert.ok(archiveLdFlags.includes(expectedSjljLinkFlags.join(" ")), archiveLdFlags);
  assert.ok(archiveLdFlags.includes(fixture.config.commandCwdObject), archiveLdFlags);
  assert.match(archiveLdFlags, /-Wl,--max-memory=268435456/);
  assert.match(archiveLdFlags, /-Wl,--wrap=chmod/);
  assert.match(archiveLdFlags, /-Wl,--wrap=fchmod/);
  assert.match(archiveLdFlags, /-Wl,--wrap=fchmodat/);
  for (const required of [
    "-DENABLE_ZLIB=ON",
    "-DENABLE_BZip2=OFF",
    "-DENABLE_LZMA=OFF",
    "-DENABLE_ZSTD=OFF",
    "-DENABLE_ACL=OFF",
    "-DENABLE_XATTR=OFF",
    "-DENABLE_ICONV=OFF",
    "-DPOSIX_REGEX_LIB=LIBC",
  ]) {
    assert.ok(libarchiveConfigure.args.includes(required), required);
  }
  assert.deepEqual(verified, [
    {
      artifacts: [{ routeId: startupInventoryRouteId, wasmPath: built.guest }],
      options: { sdk: fixture.sdk },
    },
  ]);
});

test("WASI patch and capability shim stay narrow and avoid per-program cwd overrides", () => {
  const patch = read(lock.patch.path);
  const shim = read("wasi/waffle_wasi_shim.c");
  assert.match(patch, /--same-owner is not supported on WASI/);
  assert.match(patch, /Unsupported compression option %s on WASI/);
  assert.match(patch, /external filter program/);
  assert.match(patch, /waffle_augment_stat_mode/);
  assert.match(patch, /archive_write_close\(writer\)/);
  assert.doesNotMatch(patch, /runtime_proc/);
  assert.doesNotMatch(shim, /runtime_proc/);
  assert.match(shim, /import_module\("runtime_fs"\), import_name\("path_permissions_get"\)/);
  assert.match(shim, /import_module\("runtime_fs"\), import_name\("path_filestat_set_mode"\)/);
  assert.match(shim, /import_module\("runtime_fs"\), import_name\("fd_filestat_set_mode"\)/);
});

test(
  "staged Wasm, Brotli, Gzip, notices, and receipts match the built tar guest",
  { skip: !process.env.TAR_CHECK_ARTIFACTS },
  () => {
    const bytes = readFileSync(resolve(packageRoot, "dist/tar.wasm"));
    const receipt: unknown = JSON.parse(read("dist/tar.sizes.json"));
    assert.ok(receipt && typeof receipt === "object");
    assert.ok(
      "raw" in receipt && "stripped" in receipt && "brotli" in receipt && "gzip" in receipt,
    );
    assert.ok(receipt.raw && typeof receipt.raw === "object" && "sha256" in receipt.raw);
    assert.ok(
      receipt.stripped && typeof receipt.stripped === "object" && "sha256" in receipt.stripped,
    );
    assert.equal(sha256(bytes), receipt.stripped.sha256);
    assert.ok("patchSha256" in receipt && receipt.patchSha256 === lock.patch.sha256);
    assert.ok(
      "libarchiveArchiveSha256" in receipt &&
        receipt.libarchiveArchiveSha256 === lock.upstream.libarchive.archiveSha256,
    );
    assert.ok(
      "zlibArchiveSha256" in receipt &&
        receipt.zlibArchiveSha256 === lock.upstream.zlib.archiveSha256,
    );
    assert.ok(
      "commandCwdObjectSha256" in receipt &&
        typeof receipt.commandCwdObjectSha256 === "string" &&
        /^[0-9a-f]{64}$/.test(receipt.commandCwdObjectSha256),
    );
    const derivation: unknown = JSON.parse(read("dist/tar-program.json"));
    assert.ok(derivation && typeof derivation === "object" && "input" in derivation);
    assert.ok(
      derivation.input && typeof derivation.input === "object" && "sha256" in derivation.input,
    );
    assert.equal(derivation.input.sha256, receipt.raw.sha256);
    assert.deepEqual(
      brotliDecompressSync(readFileSync(resolve(packageRoot, "dist/tar.wasm.br"))),
      bytes,
    );
    assert.deepEqual(gunzipSync(readFileSync(resolve(packageRoot, "dist/tar.wasm.gz"))), bytes);
    const notices = read("dist/THIRD_PARTY_NOTICES.txt");
    assert.match(notices, /libarchive \(bsdtar\) 3\.8\.11/);
    assert.match(notices, /zlib 1\.4/);
    assert.match(notices, /CC0-1\.0/);
    assert.match(notices, /wasi-libc/);
    verifyLinkedInventoryArtifacts([
      { routeId: startupInventoryRouteId, wasmPath: resolve(releaseDirectory, "tar.wasm") },
    ]);
    const imports = WebAssembly.Module.imports(new WebAssembly.Module(bytes));
    const runtimeProcImports = imports
      .filter((entry) => entry.module === "runtime_proc")
      .map((entry) => entry.name);
    assert.deepEqual(
      runtimeProcImports.toSorted(),
      ["cwd", "signal", "signal_mask"],
      "tar must import only the shared waffle-command-cwd.o startup and abort's SIGABRT path from runtime_proc",
    );
    assert.ok(
      imports.some(
        (entry) => entry.module === "runtime_fs" && entry.name === "path_permissions_get",
      ),
    );
    assert.ok(
      imports.some(
        (entry) => entry.module === "runtime_fs" && entry.name === "fd_filestat_set_mode",
      ),
    );
    assert.ok(
      imports.some(
        (entry) => entry.module === "runtime_fs" && entry.name === "path_filestat_set_mode",
      ),
    );
  },
);
