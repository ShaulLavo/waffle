import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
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
  verifyWasiGuest,
  wasiBuildConfiguration,
  wasiSysrootCommand,
  wasiTarget,
  type WasiBuildRecipe,
} from "../../../tools/program-build-tools.ts";
import { verifyLinkedInventoryArtifacts } from "../../../tools/wasi-command-startup-inventory.ts";
import { rewriteInterrupts } from "../../waffle/interrupt/rewriter.ts";
import lock from "../sources.lock.json" with { type: "json" };
import { emitGitWasiNotices, emitSourceLockCopy } from "./notices.ts";

export const gitWasiPackageRoot = resolve(import.meta.dirname, "..");
export const monorepoRoot = resolve(gitWasiPackageRoot, "../..");
const sourceKey = createHash("sha256").update(JSON.stringify(lock)).digest("hex");
export const gitSourcesRoot = resolve(gitWasiPackageRoot, ".sources", sourceKey);
export const gitUpstreamDir = resolve(gitSourcesRoot, "git");
export const zlibUpstreamDir = resolve(gitSourcesRoot, "zlib");
export const gitTargetDir = ".build/git-wasi";
export const gitReleaseDir = resolve(monorepoRoot, gitTargetDir, wasiTarget, "release");
export const nativeGitBinary = resolve(gitWasiPackageRoot, ".build/native/git");
export const gitStartupRouteId = "git-wasi-upstream-c";

const MAX_MEMORY_BYTES = 268_435_456;
const STACK_SIZE_BYTES = 8_388_608;
const BUILD_PARALLELISM = "8";
const DEFAULT_TIMEOUT_SECONDS = 600;
const DOWNLOAD_TIMEOUT_MS = 180_000;

export const gitWasiRecipe = {
  root: monorepoRoot,
  waffle: resolve(monorepoRoot, "packages/waffle"),
} satisfies WasiBuildRecipe;

export type CommandRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
  options?: { readonly env?: NodeJS.ProcessEnv; readonly timeoutSeconds?: number },
) => Buffer;

export interface GitWasiBuildOptions {
  readonly recipe?: WasiBuildRecipe;
  readonly releaseDir?: string;
  readonly gitSourceDir?: string;
  readonly zlibSourceDir?: string;
  readonly prepare?: () => Promise<void>;
  readonly execute?: CommandRunner;
  readonly verify?: (wasmPath: string, sdk: string) => void;
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function scratchBase(): string {
  return (
    process.env.GIT_WASI_SCRATCH_ROOT ?? process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? tmpdir()
  );
}

function executeBounded(
  command: string,
  args: readonly string[],
  cwd: string,
  options: { readonly env?: NodeJS.ProcessEnv; readonly timeoutSeconds?: number } = {},
): Buffer {
  const timeout = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  return execFileSync("timeout", ["--kill-after=2s", `${timeout}s`, command].concat(args), {
    cwd,
    env: options.env ?? { ...process.env, TMPDIR: scratchBase() },
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 32 * 1024 * 1024,
  });
}

export function gitSourceIdentity(): string {
  assert.equal(lock.patches.length, 0, "git-wasi must carry zero upstream source patches");
  return createHash("sha256")
    .update(lock.upstream.git.commit)
    .update(lock.upstream.git.archiveSha256)
    .update(lock.upstream.zlib.archiveSha256)
    .digest("hex");
}

async function downloadVerified(
  url: string,
  expectedBytes: number,
  expectedSha256: string,
  label: string,
): Promise<Uint8Array> {
  const response = await releaseDownload(url, { timeoutMs: DOWNLOAD_TIMEOUT_MS });
  assert.ok(response.ok, `${label} archive download failed: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.equal(bytes.length, expectedBytes, `${label} archive size mismatch`);
  assert.equal(sha256Hex(bytes), expectedSha256, `${label} archive SHA-256 mismatch`);
  return bytes;
}

function checkExtractedLicenses(gitDir = gitUpstreamDir, zlibDir = zlibUpstreamDir): void {
  assert.equal(
    sha256Hex(readFileSync(resolve(gitDir, "COPYING"))),
    lock.upstream.git.licenseSha256,
    "Git COPYING checksum mismatch",
  );
  assert.equal(
    sha256Hex(readFileSync(resolve(gitWasiPackageRoot, lock.upstream.git.licensePath))),
    lock.upstream.git.licenseSha256,
    "Tracked LICENSE.git checksum mismatch",
  );
  assert.equal(
    sha256Hex(readFileSync(resolve(zlibDir, "LICENSE"))),
    lock.upstream.zlib.licenseSha256,
    "zlib LICENSE checksum mismatch",
  );
  assert.equal(
    sha256Hex(readFileSync(resolve(gitWasiPackageRoot, lock.upstream.zlib.licensePath))),
    lock.upstream.zlib.licenseSha256,
    "Tracked LICENSE.zlib checksum mismatch",
  );
}

function verifyPublishedSources(sourcesRoot: string, identity: string): void {
  const receiptPath = resolve(sourcesRoot, ".waffle-source");
  const gitDir = resolve(sourcesRoot, "git");
  const zlibDir = resolve(sourcesRoot, "zlib");
  assert.equal(readFileSync(receiptPath, "utf8"), identity, "git-wasi source receipt mismatch");
  assert.ok(existsSync(gitDir), "Missing prepared Git source directory");
  assert.ok(existsSync(zlibDir), "Missing prepared zlib source directory");
  checkExtractedLicenses(gitDir, zlibDir);
}

export async function prepareGitSources(): Promise<void> {
  const identity = gitSourceIdentity();
  const receiptPath = resolve(gitSourcesRoot, ".waffle-source");
  if (existsSync(receiptPath)) {
    verifyPublishedSources(gitSourcesRoot, identity);
    return;
  }
  assert.ok(!existsSync(gitSourcesRoot), `Unverified source directory present: ${gitSourcesRoot}`);

  const [gitBytes, zlibBytes] = await Promise.all([
    downloadVerified(
      lock.upstream.git.archive,
      lock.upstream.git.archiveBytes,
      lock.upstream.git.archiveSha256,
      "Git",
    ),
    downloadVerified(
      lock.upstream.zlib.archive,
      lock.upstream.zlib.archiveBytes,
      lock.upstream.zlib.archiveSha256,
      "zlib",
    ),
  ]);

  const sourcesParent = dirname(gitSourcesRoot);
  mkdirSync(sourcesParent, { recursive: true });
  const stage = mkdtempSync(resolve(sourcesParent, ".stage-"));
  let published = false;
  try {
    const gitTarball = resolve(stage, "git.tar.xz");
    const zlibTarball = resolve(stage, "zlib.tar.gz");
    const gitStage = resolve(stage, "git");
    const zlibStage = resolve(stage, "zlib");
    writeFileSync(gitTarball, gitBytes);
    writeFileSync(zlibTarball, zlibBytes);
    mkdirSync(gitStage);
    mkdirSync(zlibStage);
    executeBounded("tar", ["-xJf", gitTarball, "--strip-components=1", "-C", gitStage], stage);
    executeBounded("tar", ["-xzf", zlibTarball, "--strip-components=1", "-C", zlibStage], stage);
    rmSync(gitTarball, { force: true });
    rmSync(zlibTarball, { force: true });
    checkExtractedLicenses(gitStage, zlibStage);
    writeFileSync(resolve(stage, ".waffle-source"), identity);
    // Publish the validated git/, zlib/, and receipt atomically as one directory rename.
    renameSync(stage, gitSourcesRoot);
    published = true;
  } finally {
    if (!published) rmSync(stage, { recursive: true, force: true });
  }
}

const COMMON_GIT_MAKE_KNOBS: readonly string[] = [
  "NO_RUST = YesPlease",
  "NO_OPENSSL = YesPlease",
  "NO_CURL = YesPlease",
  "NO_EXPAT = YesPlease",
  "NO_PERL = YesPlease",
  "NO_PYTHON = YesPlease",
  "NO_TCLTK = YesPlease",
  "NO_GETTEXT = YesPlease",
  "NO_ICONV = YesPlease",
  "NO_PTHREADS = YesPlease",
  "NO_INSTALL_HARDLINKS = YesPlease",
];

const WASI_GIT_MAKE_KNOBS: readonly string[] = COMMON_GIT_MAKE_KNOBS.concat([
  "NO_MMAP = YesPlease",
  "NO_REGEX = NeedsStartEnd",
  "NO_UNIX_SOCKETS = YesPlease",
  "NO_IPV6 = YesPlease",
  "NO_SETITIMER = YesPlease",
  "NO_INITGROUPS = YesPlease",
  "HAVE_DEV_TTY = YesPlease",
  "HAVE_CLOCK_GETTIME = YesPlease",
  "HAVE_CLOCK_MONOTONIC = YesPlease",
  "HAVE_GETDELIM = YesPlease",
  "HAVE_ALLOCA_H = YesPlease",
  "CSPRNG_METHOD = arc4random",
]);

const WASI_UNAME_OVERRIDES: readonly string[] = [
  "uname_S=WASI",
  "uname_M=wasm32",
  "uname_O=WASI",
  "uname_R=1",
  "uname_P=wasm32",
  "uname_V=1",
];

function compileStaticZlib(
  sourceDir: string,
  buildDir: string,
  cmakeFlags: readonly string[],
  cwd: string,
  execute: CommandRunner,
): { readonly includeDir: string; readonly libDir: string } {
  const args = [
    "-S",
    sourceDir,
    "-B",
    buildDir,
    "-G",
    "Ninja",
    "-DZLIB_BUILD_TESTING=OFF",
    "-DZLIB_BUILD_SHARED=OFF",
    "-DZLIB_BUILD_STATIC=ON",
    "-DZLIB_INSTALL=OFF",
  ].concat(cmakeFlags);
  execute("cmake", args, cwd);
  execute("cmake", ["--build", buildDir, "--target", "zlibstatic", "--parallel", "4"], cwd);
  const archive = resolve(buildDir, "libz.a");
  assert.ok(existsSync(archive), `Static zlib archive missing: ${archive}`);
  const includeDir = resolve(buildDir, "include");
  mkdirSync(includeDir, { recursive: true });
  copyFileSync(resolve(sourceDir, "zlib.h"), resolve(includeDir, "zlib.h"));
  copyFileSync(resolve(buildDir, "zconf.h"), resolve(includeDir, "zconf.h"));
  return { includeDir, libDir: buildDir };
}

export function formatWasiConfigMak(options: {
  readonly linker: string;
  readonly sdk: string;
  readonly sysroot: string;
  readonly cFlags: readonly string[];
  readonly cLinkFlags: readonly string[];
  readonly zlibIncludeDir: string;
  readonly zlibLibDir: string;
  readonly gitBuildDir: string;
}): string {
  assert.ok(
    options.cFlags.includes("-D_WAFFLE_FORK_PROFILE"),
    "git-wasi must compile with -D_WAFFLE_FORK_PROFILE",
  );
  assert.ok(
    options.cLinkFlags.some((flag) => flag.endsWith("waffle-command-cwd.o")),
    "git-wasi must link waffle-command-cwd.o",
  );
  assert.ok(
    options.cLinkFlags.some((flag) => flag.endsWith("waffle-process.o")),
    "git-wasi must link waffle-process.o",
  );
  assert.ok(
    options.cLinkFlags.some((flag) => flag.endsWith("waffle-fork.o")),
    "git-wasi must link waffle-fork.o",
  );
  const cflags = [
    "-Oz",
    `-ffile-prefix-map=${options.gitBuildDir}=git`,
    "-D_WASI_EMULATED_PROCESS_CLOCKS",
    `-I${options.zlibIncludeDir}`,
  ]
    .concat(options.cFlags)
    .join(" ");
  const ldflags = [
    `-Wl,-z,stack-size=${STACK_SIZE_BYTES}`,
    `-L${options.zlibLibDir}`,
    `-Wl,--max-memory=${MAX_MEMORY_BYTES}`,
    "-lwasi-emulated-process-clocks",
  ]
    .concat(options.cLinkFlags)
    .join(" ");
  return [
    `CC = ${options.linker} --target=${wasiTarget} --sysroot=${options.sysroot}`,
    `AR = ${resolve(options.sdk, "bin/llvm-ar")}`,
    `CFLAGS = ${cflags}`,
    `LDFLAGS = ${ldflags}`,
  ]
    .concat(WASI_GIT_MAKE_KNOBS)
    .join("\n")
    .concat("\n");
}

function defaultVerifyWasiGit(wasmPath: string, sdk: string): void {
  verifyLinkedInventoryArtifacts([{ routeId: gitStartupRouteId, wasmPath }], { sdk });
  verifyWasiGuest(wasmPath, {
    sdk,
    commandCwd: "shared",
    forkProfile: "required",
  });
  rewriteInterrupts(readFileSync(wasmPath));
}

export async function buildNativeOracle(): Promise<string> {
  await prepareGitSources();
  const base = scratchBase();
  mkdirSync(base, { recursive: true });
  const work = mkdtempSync(resolve(base, "waffle-git-native-"));
  try {
    const zlib = compileStaticZlib(
      zlibUpstreamDir,
      resolve(work, "zlib"),
      ["-DCMAKE_BUILD_TYPE=Release"],
      work,
      executeBounded,
    );
    const gitWork = resolve(work, "git");
    cpSync(gitUpstreamDir, gitWork, { recursive: true });
    const configMak = [
      `CFLAGS = -O2 -I${zlib.includeDir}`,
      `LDFLAGS = -L${zlib.libDir}`,
      "FSMONITOR_DAEMON_BACKEND =",
      "FSMONITOR_OS_SETTINGS =",
    ]
      .concat(COMMON_GIT_MAKE_KNOBS)
      .join("\n")
      .concat("\n");
    writeFileSync(resolve(gitWork, "config.mak"), configMak);
    executeBounded("make", ["-C", gitWork, `-j${BUILD_PARALLELISM}`, "git"], work);
    const built = resolve(gitWork, "git");
    assert.ok(existsSync(built), `Native Git binary missing: ${built}`);
    mkdirSync(dirname(nativeGitBinary), { recursive: true });
    const stagedNative = `${nativeGitBinary}.tmp-${process.pid}`;
    try {
      copyFileSync(built, stagedNative);
      renameSync(stagedNative, nativeGitBinary);
    } catch (error) {
      rmSync(stagedNative, { force: true });
      throw error;
    }
    writeFileSync(
      `${nativeGitBinary}.json`,
      JSON.stringify(
        {
          gitVersion: lock.upstream.git.version,
          gitCommit: lock.upstream.git.commit,
          zlibVersion: lock.upstream.zlib.version,
          executableSha256: sha256Hex(readFileSync(nativeGitBinary)),
          compiler: executeBounded("cc", ["--version"], work).toString("utf8").split("\n")[0],
        },
        null,
        2,
      ) + "\n",
    );
    return nativeGitBinary;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export async function buildWasiGit(options: GitWasiBuildOptions = {}): Promise<{
  readonly guest: string;
  readonly sdk: string;
  readonly identity: string;
  readonly sysroot: string;
  readonly commandCwdObject: string;
  readonly processObject: string;
  readonly forkObject: string;
  readonly linker: string;
}> {
  await (options.prepare ?? prepareGitSources)();
  const recipe = options.recipe ?? gitWasiRecipe;
  const execute = options.execute ?? executeBounded;
  const verify = options.verify ?? defaultVerifyWasiGit;
  const gitSource = options.gitSourceDir ?? gitUpstreamDir;
  const zlibSource = options.zlibSourceDir ?? zlibUpstreamDir;
  const config = wasiBuildConfiguration(recipe, { commandCwd: true, forkProfile: true });
  const [sysrootCmd, sysrootArgs] = wasiSysrootCommand(recipe);
  execute(sysrootCmd, sysrootArgs, recipe.root);

  const base = scratchBase();
  mkdirSync(base, { recursive: true });
  const work = mkdtempSync(resolve(base, "waffle-git-wasi-"));
  try {
    const zlibCFlags = [
      `--target=${wasiTarget}`,
      `--sysroot=${config.sysroot}`,
      "-Oz",
      `-ffile-prefix-map=${zlibSource}=zlib`,
    ]
      .concat(config.cFlags)
      .join(" ");
    const zlib = compileStaticZlib(
      zlibSource,
      resolve(work, "zlib"),
      [
        "-DCMAKE_BUILD_TYPE=MinSizeRel",
        "-DCMAKE_SYSTEM_NAME=Generic",
        "-DCMAKE_SYSTEM_PROCESSOR=wasm32",
        "-DCMAKE_C_COMPILER_WORKS=1",
        `-DCMAKE_C_COMPILER=${config.linker}`,
        `-DCMAKE_AR=${resolve(config.sdk, "bin/llvm-ar")}`,
        `-DCMAKE_RANLIB=${resolve(config.sdk, "bin/llvm-ranlib")}`,
        `-DCMAKE_C_FLAGS=${zlibCFlags}`,
      ],
      work,
      execute,
    );

    const gitWork = resolve(work, "git");
    cpSync(gitSource, gitWork, { recursive: true });
    writeFileSync(
      resolve(gitWork, "config.mak"),
      formatWasiConfigMak({
        linker: config.linker,
        sdk: config.sdk,
        sysroot: config.sysroot,
        cFlags: config.cFlags,
        cLinkFlags: config.cLinkFlags,
        zlibIncludeDir: zlib.includeDir,
        zlibLibDir: zlib.libDir,
        gitBuildDir: gitWork,
      }),
    );
    execute(
      "make",
      ["-C", gitWork, `-j${BUILD_PARALLELISM}`, "git"].concat(WASI_UNAME_OVERRIDES),
      work,
    );

    const built = resolve(gitWork, "git");
    assert.ok(existsSync(built), `WASI Git binary missing: ${built}`);
    const guest = resolve(options.releaseDir ?? gitReleaseDir, "git.wasm");
    mkdirSync(dirname(guest), { recursive: true });
    copyFileSync(built, guest);
    verify(guest, config.sdk);
    return {
      guest,
      sdk: config.sdk,
      identity: config.identity,
      sysroot: config.sysroot,
      commandCwdObject: config.commandCwdObject,
      processObject: config.processObject,
      forkObject: config.forkObject,
      linker: config.linker,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function stageGitWasi(built: Awaited<ReturnType<typeof buildWasiGit>>) {
  const distDir = resolve(gitWasiPackageRoot, "dist");
  mkdirSync(distDir, { recursive: true });
  const destination = resolve(distDir, "git.wasm");
  const derivation = stageProgram(
    built.guest,
    destination,
    {
      sdk: built.sdk,
      commandCwd: "shared",
      forkProfile: "required",
    },
    undefined,
    process.env.WASM_OPT ? { optimizerExecutable: process.env.WASM_OPT } : {},
  );
  const raw = readFileSync(built.guest);
  const stripped = readFileSync(destination);
  rewriteInterrupts(stripped);
  const brotli = readFileSync(`${destination}.br`);
  const gzip = readFileSync(`${destination}.gz`);
  const receipt = {
    schemaVersion: 2,
    gitVersion: lock.upstream.git.version,
    gitCommit: lock.upstream.git.commit,
    gitArchiveSha256: lock.upstream.git.archiveSha256,
    zlibVersion: lock.upstream.zlib.version,
    zlibArchiveSha256: lock.upstream.zlib.archiveSha256,
    patches: lock.patches,
    libcRecipeIdentity: built.identity,
    libcSha256: sha256Hex(readFileSync(resolve(built.sysroot, "lib", wasiTarget, "libc.a"))),
    commandCwdObjectSha256: sha256Hex(readFileSync(built.commandCwdObject)),
    processObjectSha256: sha256Hex(readFileSync(built.processObject)),
    forkObjectSha256: sha256Hex(readFileSync(built.forkObject)),
    raw: { bytes: raw.length, sha256: sha256Hex(raw) },
    stripped: { bytes: stripped.length, sha256: sha256Hex(stripped) },
    brotli: { bytes: brotli.length, sha256: sha256Hex(brotli) },
    gzip: { bytes: gzip.length, sha256: sha256Hex(gzip) },
    operation: derivation.operation,
    transformer: derivation.transformer,
    compiler: executeBounded(built.linker, ["--version"], gitWasiPackageRoot)
      .toString("utf8")
      .split("\n")[0],
  };
  writeFileSync(resolve(distDir, "git.sizes.json"), JSON.stringify(receipt, null, 2) + "\n");
  emitGitWasiNotices();
  emitSourceLockCopy();
  return receipt;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const mode = process.argv[2];
  assert.ok(mode === undefined || mode === "--prepare" || mode === "--native");
  if (mode === "--prepare") await prepareGitSources();
  else if (mode === "--native") console.log(await buildNativeOracle());
  else console.log(JSON.stringify(stageGitWasi(await buildWasiGit()), null, 2));
}
