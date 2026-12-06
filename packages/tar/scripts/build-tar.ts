import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { releaseDownload } from "../../../tools/ci-release-download.ts";
import {
  stageProgram,
  wasiBuildConfiguration,
  wasiSysrootCommand,
  wasiTarget,
  type WasiBuildRecipe,
} from "../../../tools/program-build-tools.ts";
import { verifyLinkedInventoryArtifacts } from "../../../tools/wasi-command-startup-inventory.ts";
import lock from "../sources.lock.json" with { type: "json" };
import { generateNotices } from "./notices.ts";

export const packageRoot = resolve(import.meta.dirname, "..");
export const workspaceRoot = resolve(packageRoot, "../..");
const lockedSourceKey = createHash("sha256").update(JSON.stringify(lock)).digest("hex");
export const sourcesDirectory = resolve(packageRoot, ".sources", lockedSourceKey);
export const libarchiveSourceRoot = resolve(sourcesDirectory, "libarchive");
export const zlibSourceRoot = resolve(sourcesDirectory, "zlib");
export const zlibArchivePath = resolve(sourcesDirectory, "zlib-1.4.tar.gz");
export const targetDirectory = ".build/tar";
export const releaseDirectory = resolve(workspaceRoot, targetDirectory, wasiTarget, "release");
export const nativeBinaryPath = resolve(packageRoot, ".build/native/tar");
export const patchPath = resolve(packageRoot, lock.patch.path);
export const shimSourcePath = resolve(packageRoot, "wasi/waffle_wasi_shim.c");
export const shimHeaderPath = resolve(packageRoot, "wasi/waffle_wasi_shim.h");

export const familyRecipe = {
  root: workspaceRoot,
  waffle: resolve(workspaceRoot, "packages/waffle"),
} satisfies WasiBuildRecipe;

export const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

function scratchRoot(): string {
  return process.env.TAR_SCRATCH_ROOT ?? process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? tmpdir();
}

function run(
  command: string,
  args: readonly string[],
  cwd: string,
  options: { env?: NodeJS.ProcessEnv; input?: Uint8Array; timeoutSeconds?: number } = {},
): Buffer {
  const seconds = options.timeoutSeconds ?? 600;
  return execFileSync("timeout", ["--kill-after=2s", `${seconds}s`, command].concat(args), {
    cwd,
    input: options.input,
    env: options.env ?? { ...process.env, TMPDIR: scratchRoot() },
    stdio: ["pipe", "pipe", "inherit"],
    maxBuffer: 16 * 1024 * 1024,
  });
}

export function sourceIdentity(): string {
  assert.equal(sha256(readFileSync(patchPath)), lock.patch.sha256, "tar patch hash");
  for (const [relativePath, expected] of Object.entries(lock.wasiShim.files)) {
    assert.equal(
      sha256(readFileSync(resolve(packageRoot, relativePath))),
      expected,
      `tar WASI shim hash: ${relativePath}`,
    );
  }
  const hasher = createHash("sha256");
  hasher.update(lock.upstream.libarchive.archiveSha256);
  hasher.update(lock.upstream.zlib.archiveSha256);
  hasher.update(lock.patch.sha256);
  for (const [relativePath, digest] of Object.entries(lock.wasiShim.files).toSorted()) {
    hasher.update(`${relativePath}:${digest}\n`);
  }
  return hasher.digest("hex");
}

async function fetchVerifiedArchive(
  url: string,
  expectedBytes: number,
  expectedSha256: string,
  label: string,
): Promise<Uint8Array> {
  const response = await releaseDownload(url, { timeoutMs: 120_000 });
  assert.ok(response.ok, `${label} download failed: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.equal(bytes.length, expectedBytes, `${label} archive byte length`);
  assert.equal(sha256(bytes), expectedSha256, `${label} archive checksum`);
  return bytes;
}

function verifyExtractedLicenses(): void {
  assert.equal(
    sha256(readFileSync(resolve(libarchiveSourceRoot, "COPYING"))),
    lock.upstream.libarchive.licenseSha256,
    "libarchive COPYING checksum",
  );
  assert.equal(
    sha256(readFileSync(resolve(packageRoot, lock.upstream.libarchive.licensePath))),
    lock.upstream.libarchive.licenseSha256,
    "tracked LICENSE.libarchive checksum",
  );
  for (const notice of lock.upstream.libarchive.sourceNotices) {
    const source = readFileSync(resolve(libarchiveSourceRoot, notice.sourcePath), "utf8");
    const codeStart = source.indexOf("#include");
    assert.ok(codeStart > 0, `Missing libarchive notice prelude: ${notice.sourcePath}`);
    const staged = readFileSync(resolve(packageRoot, notice.licensePath));
    assert.equal(staged.toString("utf8"), source.slice(0, codeStart).trimEnd() + "\n");
    assert.equal(sha256(staged), notice.sha256, notice.licensePath);
  }
  assert.equal(
    sha256(readFileSync(resolve(zlibSourceRoot, "LICENSE"))),
    lock.upstream.zlib.licenseSha256,
    "zlib LICENSE checksum",
  );
  assert.equal(
    sha256(readFileSync(resolve(packageRoot, lock.upstream.zlib.licensePath))),
    lock.upstream.zlib.licenseSha256,
    "tracked LICENSE.zlib checksum",
  );
}

export async function prepareSource(): Promise<void> {
  const identity = sourceIdentity();
  const receipt = resolve(sourcesDirectory, ".waffle-source");
  if (existsSync(receipt)) {
    assert.equal(readFileSync(receipt, "utf8"), identity, "tar source receipt mismatch");
    assert.ok(existsSync(libarchiveSourceRoot), "missing prepared libarchive source");
    assert.ok(existsSync(zlibSourceRoot), "missing prepared zlib source");
    assert.equal(
      sha256(readFileSync(zlibArchivePath)),
      lock.upstream.zlib.archiveSha256,
      "retained zlib source archive checksum",
    );
    verifyExtractedLicenses();
    return;
  }
  assert.ok(!existsSync(libarchiveSourceRoot), `Unverified directory: ${libarchiveSourceRoot}`);
  assert.ok(!existsSync(zlibSourceRoot), `Unverified directory: ${zlibSourceRoot}`);

  const [libarchiveBytes, zlibBytes] = await Promise.all([
    fetchVerifiedArchive(
      lock.upstream.libarchive.archive,
      lock.upstream.libarchive.archiveBytes,
      lock.upstream.libarchive.archiveSha256,
      "libarchive",
    ),
    fetchVerifiedArchive(
      lock.upstream.zlib.archive,
      lock.upstream.zlib.archiveBytes,
      lock.upstream.zlib.archiveSha256,
      "zlib",
    ),
  ]);

  mkdirSync(sourcesDirectory, { recursive: true });
  const scratch = mkdtempSync(resolve(sourcesDirectory, ".prepare-"));
  try {
    const libarchiveArchive = resolve(scratch, "libarchive.tar.xz");
    const zlibArchive = resolve(scratch, "zlib.tar.gz");
    const libarchiveStage = resolve(scratch, "libarchive");
    const zlibStage = resolve(scratch, "zlib");
    writeFileSync(libarchiveArchive, libarchiveBytes);
    writeFileSync(zlibArchive, zlibBytes);
    mkdirSync(libarchiveStage);
    mkdirSync(zlibStage);
    run("tar", ["-xJf", libarchiveArchive, "--strip-components=1", "-C", libarchiveStage], scratch);
    run("tar", ["-xzf", zlibArchive, "--strip-components=1", "-C", zlibStage], scratch);
    run("patch", ["--batch", "--forward", "-p1", "-d", libarchiveStage], scratch, {
      input: readFileSync(patchPath),
    });
    renameSync(libarchiveStage, libarchiveSourceRoot);
    renameSync(zlibStage, zlibSourceRoot);
    copyFileSync(zlibArchive, zlibArchivePath);
    verifyExtractedLicenses();
    writeFileSync(receipt, identity);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function libarchiveCommonCMakeFlags(zlibIncludeDir: string, zlibLibrary: string): string[] {
  return [
    "-DBUILD_SHARED_LIBS=OFF",
    "-DENABLE_TAR=ON",
    "-DENABLE_TAR_SHARED=OFF",
    "-DENABLE_CPIO=OFF",
    "-DENABLE_CAT=OFF",
    "-DENABLE_UNZIP=OFF",
    "-DENABLE_TEST=OFF",
    "-DENABLE_INSTALL=OFF",
    "-DENABLE_WERROR=OFF",
    "-DENABLE_ZLIB=ON",
    `-DZLIB_INCLUDE_DIR=${zlibIncludeDir}`,
    `-DZLIB_LIBRARY=${zlibLibrary}`,
    "-DENABLE_BZip2=OFF",
    "-DENABLE_LIBXML2=OFF",
    "-DENABLE_BSDXML=OFF",
    "-DENABLE_EXPAT=OFF",
    "-DENABLE_WIN32_XMLLITE=OFF",
    "-DENABLE_PCREPOSIX=OFF",
    "-DENABLE_PCRE2POSIX=OFF",
    "-DENABLE_LIBB2=OFF",
    "-DENABLE_LZ4=OFF",
    "-DENABLE_LZO=OFF",
    "-DENABLE_LZMA=OFF",
    "-DENABLE_ZSTD=OFF",
    "-DENABLE_CNG=OFF",
    "-DENABLE_OPENSSL=OFF",
    "-DENABLE_MBEDTLS=OFF",
    "-DENABLE_NETTLE=OFF",
    "-DENABLE_MD=OFF",
    "-DENABLE_LIBGCC=OFF",
    "-DENABLE_ICONV=OFF",
    "-DENABLE_ACL=OFF",
    "-DENABLE_XATTR=OFF",
  ];
}

export const startupInventoryRouteId = "tar-libarchive-c";

function wasiCMakeConfiguration(options: {
  readonly linker: string;
  readonly sdk: string;
  readonly sysroot: string;
  readonly zlibIncludeDir: string;
  readonly zlibLibrary: string;
  readonly shimObject: string;
  readonly cFlags: readonly string[];
  readonly cLinkFlags: readonly string[];
  readonly libarchiveSource: string;
  readonly zlibSource: string;
}): { readonly cFlags: string; readonly linkerFlags: string; readonly cmakeArgs: string[] } {
  assert.ok(
    options.cLinkFlags.some((flag) => flag.endsWith("waffle-command-cwd.o")),
    "tar WASI build must link shared waffle-command-cwd.o",
  );
  const cFlags = [
    `--target=${wasiTarget}`,
    `--sysroot=${options.sysroot}`,
    "-Oz",
    `-ffile-prefix-map=${options.libarchiveSource}=libarchive`,
    `-ffile-prefix-map=${options.zlibSource}=zlib`,
    `-ffile-prefix-map=${resolve(packageRoot, "wasi")}=waffle-tar-wasi`,
  ]
    .concat(options.cFlags)
    .join(" ");
  const linkerFlags = [
    `--target=${wasiTarget}`,
    `--sysroot=${options.sysroot}`,
    "-Wl,--max-memory=268435456",
  ]
    .concat(options.cLinkFlags, [
      options.shimObject,
      "-Wl,--wrap=chmod",
      "-Wl,--wrap=fchmod",
      "-Wl,--wrap=fchmodat",
    ])
    .join(" ");
  const cmakeArgs = [
    "-G",
    "Ninja",
    "-DCMAKE_BUILD_TYPE=MinSizeRel",
    "-DCMAKE_SYSTEM_NAME=Generic",
    "-DCMAKE_SYSTEM_PROCESSOR=wasm32",
    "-DCMAKE_C_COMPILER_WORKS=1",
    `-DCMAKE_C_COMPILER=${options.linker}`,
    `-DCMAKE_AR=${resolve(options.sdk, "bin/llvm-ar")}`,
    `-DCMAKE_RANLIB=${resolve(options.sdk, "bin/llvm-ranlib")}`,
    `-DCMAKE_C_FLAGS=${cFlags}`,
    `-DCMAKE_EXE_LINKER_FLAGS=${linkerFlags}`,
    "-DPOSIX_REGEX_LIB=LIBC",
    `-DREGEX_INCLUDE_DIR=${resolve(options.sysroot, "include", wasiTarget)}`,
    "-DHAVE_STATVFS=FALSE",
    "-DHAVE_FSTATVFS=FALSE",
    "-DHAVE_STATFS=FALSE",
    "-DHAVE_FSTATFS=FALSE",
  ].concat(libarchiveCommonCMakeFlags(options.zlibIncludeDir, options.zlibLibrary));
  return { cFlags, linkerFlags, cmakeArgs };
}

type WasiCompileConfiguration = Pick<
  ReturnType<typeof wasiBuildConfiguration>,
  "sysroot" | "sdk" | "linker" | "cFlags"
>;

/** CMake arguments for the WASI zlib that libarchive links. */
function wasiZlibCMakeArgs(config: WasiCompileConfiguration, zlibSource: string): string[] {
  const baseCFlags = [
    `--target=${wasiTarget}`,
    `--sysroot=${config.sysroot}`,
    "-Oz",
    `-ffile-prefix-map=${zlibSource}=zlib`,
    `-ffile-prefix-map=${resolve(packageRoot, "wasi")}=waffle-tar-wasi`,
  ]
    .concat(config.cFlags)
    .join(" ");
  return [
    "-DCMAKE_BUILD_TYPE=MinSizeRel",
    "-DCMAKE_SYSTEM_NAME=Generic",
    "-DCMAKE_SYSTEM_PROCESSOR=wasm32",
    "-DCMAKE_C_COMPILER_WORKS=1",
    `-DCMAKE_C_COMPILER=${config.linker}`,
    `-DCMAKE_AR=${resolve(config.sdk, "bin/llvm-ar")}`,
    `-DCMAKE_RANLIB=${resolve(config.sdk, "bin/llvm-ranlib")}`,
    `-DCMAKE_C_FLAGS=${baseCFlags}`,
  ];
}

/** Compiler arguments for the WASI capability shim object. */
function wasiShimCompileArgs(config: WasiCompileConfiguration, shimObject: string): string[] {
  return [
    `--target=${wasiTarget}`,
    `--sysroot=${config.sysroot}`,
    "-Oz",
    "-Wall",
    "-Wextra",
    "-Werror",
    `-ffile-prefix-map=${resolve(packageRoot, "wasi")}=waffle-tar-wasi`,
    "-c",
    shimSourcePath,
    "-o",
    shimObject,
  ].concat(config.cFlags);
}

export type TarExecute = (
  command: string,
  args: readonly string[],
  cwd: string,
  options?: { env?: NodeJS.ProcessEnv; input?: Uint8Array; timeoutSeconds?: number },
) => Buffer;

export interface TarWasiBuildOptions {
  readonly recipe?: WasiBuildRecipe;
  readonly releaseDir?: string;
  readonly zlibSourceRoot?: string;
  readonly libarchiveSourceRoot?: string;
  readonly prepare?: () => Promise<void>;
  readonly execute?: TarExecute;
  readonly verify?: typeof verifyLinkedInventoryArtifacts;
}

function buildZlib(
  buildDir: string,
  extraArgs: readonly string[],
  cwd: string,
  options: { env?: NodeJS.ProcessEnv; execute?: TarExecute; zlibSource?: string } = {},
): { readonly includeDir: string; readonly library: string } {
  const execute = options.execute ?? run;
  const zlibSource = options.zlibSource ?? zlibSourceRoot;
  execute(
    "cmake",
    [
      "-S",
      zlibSource,
      "-B",
      buildDir,
      "-G",
      "Ninja",
      "-DZLIB_BUILD_TESTING=OFF",
      "-DZLIB_BUILD_SHARED=OFF",
      "-DZLIB_BUILD_STATIC=ON",
      "-DZLIB_INSTALL=OFF",
    ].concat(extraArgs),
    cwd,
    { env: options.env },
  );
  execute("cmake", ["--build", buildDir, "--target", "zlibstatic", "--parallel", "4"], cwd, {
    env: options.env,
  });
  const library = resolve(buildDir, "libz.a");
  assert.ok(existsSync(library), `zlib static library missing: ${library}`);
  // Copy zconf.h alongside zlib.h into a single clean include dir for libarchive.
  const includeDir = resolve(buildDir, "include");
  mkdirSync(includeDir, { recursive: true });
  copyFileSync(resolve(zlibSource, "zlib.h"), resolve(includeDir, "zlib.h"));
  copyFileSync(resolve(buildDir, "zconf.h"), resolve(includeDir, "zconf.h"));
  return { includeDir, library };
}

export async function buildNative(): Promise<string> {
  await prepareSource();
  const scratch = scratchRoot();
  mkdirSync(scratch, { recursive: true });
  const work = mkdtempSync(resolve(scratch, "waffle-tar-native-"));
  try {
    const zlib = buildZlib(resolve(work, "zlib"), ["-DCMAKE_BUILD_TYPE=Release"], work);
    const buildDir = resolve(work, "libarchive");
    run(
      "cmake",
      [
        "-S",
        libarchiveSourceRoot,
        "-B",
        buildDir,
        "-G",
        "Ninja",
        "-DCMAKE_BUILD_TYPE=Release",
        "-DPOSIX_REGEX_LIB=LIBC",
      ].concat(libarchiveCommonCMakeFlags(zlib.includeDir, zlib.library)),
      work,
    );
    run("cmake", ["--build", buildDir, "--target", "bsdtar", "--parallel", "4"], work);
    const built = resolve(buildDir, "bin/bsdtar");
    assert.ok(existsSync(built), `native bsdtar binary missing: ${built}`);
    mkdirSync(dirname(nativeBinaryPath), { recursive: true });
    copyFileSync(built, nativeBinaryPath);
    writeFileSync(
      `${nativeBinaryPath}.json`,
      JSON.stringify(
        {
          libarchiveVersion: lock.upstream.libarchive.version,
          zlibVersion: lock.upstream.zlib.version,
          patchSha256: lock.patch.sha256,
          executableSha256: sha256(readFileSync(nativeBinaryPath)),
          compiler: run("cc", ["--version"], work).toString("utf8").split("\n")[0],
        },
        null,
        2,
      ) + "\n",
    );
    return nativeBinaryPath;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export async function buildWasi(options: TarWasiBuildOptions = {}): Promise<{
  readonly guest: string;
  readonly sdk: string;
  readonly identity: string;
  readonly sysroot: string;
  readonly commandCwdObject: string;
  readonly linker: string;
}> {
  await (options.prepare ?? prepareSource)();
  const recipe = options.recipe ?? familyRecipe;
  const execute = options.execute ?? run;
  const verify = options.verify ?? verifyLinkedInventoryArtifacts;
  const zlibSource = options.zlibSourceRoot ?? zlibSourceRoot;
  const libarchiveSource = options.libarchiveSourceRoot ?? libarchiveSourceRoot;
  const config = wasiBuildConfiguration(recipe, { commandCwd: true });
  const [sysrootCmd, sysrootArgs] = wasiSysrootCommand(recipe);
  execute(sysrootCmd, sysrootArgs, recipe.root);

  const scratch = scratchRoot();
  mkdirSync(scratch, { recursive: true });
  const work = mkdtempSync(resolve(scratch, "waffle-tar-wasi-"));
  try {
    const zlib = buildZlib(resolve(work, "zlib"), wasiZlibCMakeArgs(config, zlibSource), work, {
      execute,
      zlibSource,
    });

    const shimObject = resolve(work, "waffle_wasi_shim.o");
    execute(config.linker, wasiShimCompileArgs(config, shimObject), work);

    const wasmCfg = wasiCMakeConfiguration({
      linker: config.linker,
      sdk: config.sdk,
      sysroot: config.sysroot,
      zlibIncludeDir: zlib.includeDir,
      zlibLibrary: zlib.library,
      shimObject,
      cFlags: config.cFlags,
      cLinkFlags: config.cLinkFlags,
      libarchiveSource,
      zlibSource,
    });
    const buildDir = resolve(work, "libarchive");
    execute("cmake", ["-S", libarchiveSource, "-B", buildDir].concat(wasmCfg.cmakeArgs), work);
    execute("cmake", ["--build", buildDir, "--target", "bsdtar", "--parallel", "4"], work);

    const built = resolve(buildDir, "bin/bsdtar");
    assert.ok(existsSync(built), `WASI bsdtar binary missing: ${built}`);
    const guest = resolve(options.releaseDir ?? releaseDirectory, "tar.wasm");
    mkdirSync(dirname(guest), { recursive: true });
    copyFileSync(built, guest);
    verify([{ routeId: startupInventoryRouteId, wasmPath: guest }], {
      sdk: config.sdk,
    });
    return {
      guest,
      sdk: config.sdk,
      identity: config.identity,
      sysroot: config.sysroot,
      commandCwdObject: config.commandCwdObject,
      linker: config.linker,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function stageTar(built: Awaited<ReturnType<typeof buildWasi>>) {
  const directory = resolve(packageRoot, "dist");
  mkdirSync(directory, { recursive: true });
  const destination = resolve(directory, "tar.wasm");
  const derivation = stageProgram(built.guest, destination, {
    sdk: built.sdk,
    commandCwd: "shared",
  });
  const raw = readFileSync(built.guest);
  const stripped = readFileSync(destination);
  const brotli = readFileSync(`${destination}.br`);
  const gzip = readFileSync(`${destination}.gz`);
  const receipt = {
    schemaVersion: 2,
    libarchiveVersion: lock.upstream.libarchive.version,
    libarchiveArchiveSha256: lock.upstream.libarchive.archiveSha256,
    zlibVersion: lock.upstream.zlib.version,
    zlibArchiveSha256: lock.upstream.zlib.archiveSha256,
    patchSha256: lock.patch.sha256,
    wasiShimFiles: lock.wasiShim.files,
    libcRecipeIdentity: built.identity,
    libcSha256: sha256(readFileSync(resolve(built.sysroot, "lib", wasiTarget, "libc.a"))),
    commandCwdObjectSha256: sha256(readFileSync(built.commandCwdObject)),
    raw: { bytes: raw.length, sha256: sha256(raw) },
    stripped: { bytes: stripped.length, sha256: sha256(stripped) },
    brotli: { bytes: brotli.length, sha256: sha256(brotli) },
    gzip: { bytes: gzip.length, sha256: sha256(gzip) },
    operation: derivation.operation,
    transformer: derivation.transformer,
    compiler: run(built.linker, ["--version"], packageRoot).toString("utf8").split("\n")[0],
  };
  writeFileSync(resolve(directory, "tar.sizes.json"), JSON.stringify(receipt, null, 2) + "\n");
  generateNotices();
  copyFileSync(resolve(packageRoot, "sources.lock.json"), resolve(directory, "tar.source.json"));
  return receipt;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const arg = process.argv[2];
  assert.ok(arg === undefined || arg === "--prepare" || arg === "--native");
  if (arg === "--prepare") await prepareSource();
  else if (arg === "--native") console.log(await buildNative());
  else console.log(JSON.stringify(stageTar(await buildWasi()), null, 2));
}
