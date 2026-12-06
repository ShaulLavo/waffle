import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
  packageRoot,
  releaseDirectory,
  sha256,
  sourceIdentity,
  startupInventoryRouteId,
  wasiCMakeConfiguration,
  wasiShimCompileArgs,
  wasiZlibCMakeArgs,
} from "../scripts/build-tar.ts";
import { verifyLinkedInventoryArtifacts } from "../../../tools/wasi-command-startup-inventory.ts";
import {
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

test("WASI CMake build disables external libraries, links shared command-cwd, and wraps mode syscalls cleanly", () => {
  const cfg = wasiCMakeConfiguration({
    linker: "/sdk/bin/clang",
    sdk: "/sdk",
    sysroot: "/sysroot",
    zlibIncludeDir: "/zlib/include",
    zlibLibrary: "/zlib/libz.a",
    shimObject: "/work/waffle_wasi_shim.o",
    cFlags: expectedSjljCompileFlags,
    cLinkFlags: ["/sysroot/lib/wasm32-wasip1/waffle-command-cwd.o"].concat(expectedSjljLinkFlags),
  });
  assert.ok(cfg.cFlags.endsWith(expectedSjljCompileFlags.join(" ")));
  assert.ok(cfg.linkerFlags.includes(expectedSjljLinkFlags.join(" ")));
  assert.ok(cfg.cmakeArgs.includes("-DENABLE_ZLIB=ON"));
  assert.ok(cfg.cmakeArgs.includes("-DENABLE_BZip2=OFF"));
  assert.ok(cfg.cmakeArgs.includes("-DENABLE_LZMA=OFF"));
  assert.ok(cfg.cmakeArgs.includes("-DENABLE_ZSTD=OFF"));
  assert.ok(cfg.cmakeArgs.includes("-DENABLE_ACL=OFF"));
  assert.ok(cfg.cmakeArgs.includes("-DENABLE_XATTR=OFF"));
  assert.ok(cfg.cmakeArgs.includes("-DENABLE_ICONV=OFF"));
  assert.ok(cfg.cmakeArgs.includes("-DPOSIX_REGEX_LIB=LIBC"));
  assert.match(cfg.linkerFlags, /-Wl,--max-memory=268435456/);
  assert.match(cfg.linkerFlags, /\/sysroot\/lib\/wasm32-wasip1\/waffle-command-cwd\.o/);
  assert.match(cfg.linkerFlags, /-Wl,--wrap=chmod/);
  assert.match(cfg.linkerFlags, /-Wl,--wrap=fchmod/);
  assert.match(cfg.linkerFlags, /-Wl,--wrap=fchmodat/);
});

test("WASI zlib and capability shim compiles carry the shared exnref setjmp flags", () => {
  const config = {
    linker: "/sdk/bin/clang",
    sdk: "/sdk",
    sysroot: "/sysroot",
    cFlags: expectedSjljCompileFlags,
  };
  const zlibArgs = wasiZlibCMakeArgs(config);
  const zlibCFlags = zlibArgs.find((arg) => arg.startsWith("-DCMAKE_C_FLAGS="));
  assert.ok(zlibCFlags);
  assert.ok(zlibCFlags.endsWith(` ${expectedSjljCompileFlags.join(" ")}`), zlibCFlags);
  assert.ok(zlibArgs.includes("-DCMAKE_C_COMPILER=/sdk/bin/clang"));
  const shimArgs = wasiShimCompileArgs(config, "/work/shim.o");
  assert.deepEqual(shimArgs.slice(-expectedSjljCompileFlags.length), [...expectedSjljCompileFlags]);
  assert.ok(shimArgs.includes("--sysroot=/sysroot"));
  assert.deepEqual(shimArgs.slice(shimArgs.indexOf("-o"), shimArgs.indexOf("-o") + 2), [
    "-o",
    "/work/shim.o",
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
      runtimeProcImports,
      ["cwd"],
      "tar must import only runtime_proc.cwd from shared waffle-command-cwd.o CRT startup",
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
