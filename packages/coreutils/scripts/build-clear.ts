import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  verifyWasiGuest,
  wasiBuildConfiguration,
  wasiSysrootCommand,
  wasiTarget,
  type WasiBuildRecipe,
} from "../../../tools/program-build-tools.ts";
import clearProvenance from "../provenance/clear.source.json" with { type: "json" };
import { familyRecipe, packageRoot, releaseDirectory, workspaceRoot } from "./build-config.ts";
import { stageFamilyPrograms } from "./build-family.ts";

export const clearSourceLock = clearProvenance;

const recipeVersion = "ncurses-6.6-clear-v2";
const scriptPath = fileURLToPath(import.meta.url);
const clearRoot = resolve(packageRoot, "clear");
const compatDirectory = resolve(clearRoot, "compat");
const patchPath = resolve(packageRoot, clearSourceLock.localFiles.patch.path);
const termiosPath = resolve(packageRoot, clearSourceLock.localFiles.termiosShim.path);
const licensePath = resolve(packageRoot, clearSourceLock.license.localPath);
const cacheRoot = resolve(workspaceRoot, ".build/clear");
const cachedArchivePath = resolve(cacheRoot, "ncurses-6.6.tar.gz");
const oracleEntries = ["bin", "metadata.json", "terminfo"] as const;
const oracleBinaries = ["clear", "infocmp", "tic"] as const;

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const fileSha256 = (path: string) => sha256(readFileSync(path));

function scratchRoot(): string {
  return (
    process.env.CLEAR_SCRATCH_ROOT ?? process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? "/work/tmp"
  );
}

function oracleRoot(): string {
  if (process.env.NCURSES_ORACLE_ROOT) return resolve(process.env.NCURSES_ORACLE_ROOT);
  return resolve(cacheRoot, "native-oracle", clearOracleCacheKey());
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function runCommand(
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    input?: Uint8Array;
    inherit?: boolean;
  },
): Buffer {
  const result = spawnSync("timeout", ["--kill-after=5s", "600s", command].concat(args), {
    cwd: options.cwd,
    env: options.env ?? process.env,
    input: options.input,
    stdio: options.inherit ? ["pipe", "inherit", "inherit"] : ["pipe", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, `${command} terminated by signal ${result.signal}`);
  if (result.status !== 0) {
    const stderr = result.stderr ? result.stderr.toString("utf8") : "";
    throw new Error(`${command} exited with status ${result.status}: ${stderr}`);
  }
  return result.stdout ?? Buffer.alloc(0);
}

function resolveHostTool(toolName: string) {
  const located = runCommand("sh", ["-c", 'command -v "$1"', "sh", toolName], {
    cwd: workspaceRoot,
  })
    .toString("utf8")
    .trim();
  const real = realpathSync(located);
  const version = runCommand(real, ["--version"], { cwd: workspaceRoot })
    .toString("utf8")
    .split("\n")[0];
  return { path: real, sha256: fileSha256(real), version };
}

export function verifyClearSourceFiles(): void {
  assert.equal(
    fileSha256(licensePath),
    clearSourceLock.license.sha256,
    clearSourceLock.license.localPath,
  );
  assert.equal(
    fileSha256(patchPath),
    clearSourceLock.localFiles.patch.sha256,
    clearSourceLock.localFiles.patch.path,
  );
  assert.equal(
    fileSha256(termiosPath),
    clearSourceLock.localFiles.termiosShim.sha256,
    clearSourceLock.localFiles.termiosShim.path,
  );
}

export function clearOracleIdentity() {
  const compiler = resolveHostTool(process.env.CC ?? "cc");
  const target = runCommand(compiler.path, ["-dumpmachine"], { cwd: workspaceRoot })
    .toString("utf8")
    .trim();
  return {
    recipe: recipeVersion,
    scriptSha256: fileSha256(scriptPath),
    archiveSha256: clearSourceLock.upstream.archiveSha256,
    compiler: { ...compiler, target },
    make: resolveHostTool("make"),
    ar: resolveHostTool("ar"),
  };
}

export function clearOracleCacheKey(): string {
  return sha256(JSON.stringify(clearOracleIdentity()));
}

async function ensureArchive(): Promise<string> {
  const override = process.env.NCURSES_ARCHIVE;
  if (override) {
    assert.equal(
      fileSha256(override),
      clearSourceLock.upstream.archiveSha256,
      "NCURSES_ARCHIVE checksum mismatch",
    );
    return resolve(override);
  }
  if (existsSync(cachedArchivePath)) {
    assert.equal(
      fileSha256(cachedArchivePath),
      clearSourceLock.upstream.archiveSha256,
      `Cached ncurses archive checksum mismatch: ${cachedArchivePath}`,
    );
    return cachedArchivePath;
  }
  mkdirSync(cacheRoot, { recursive: true });
  const response = await fetch(clearSourceLock.upstream.archive, {
    signal: AbortSignal.timeout(120_000),
  });
  assert.ok(response.ok, `ncurses source download failed: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.equal(
    sha256(bytes),
    clearSourceLock.upstream.archiveSha256,
    "Downloaded ncurses archive checksum mismatch",
  );
  const staged = `${cachedArchivePath}.${process.pid}`;
  writeFileSync(staged, bytes);
  renameSync(staged, cachedArchivePath);
  return cachedArchivePath;
}

export interface NativeClearOracle {
  readonly root: string;
  readonly binDir: string;
  readonly clear: string;
  readonly tic: string;
  readonly infocmp: string;
  readonly terminfo: string;
  readonly version: string;
  readonly clearSha256: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type DestinationState = "absent" | "empty-dir" | "populated-dir";

export function inspectOracleDestination(root: string): DestinationState {
  let stat;
  try {
    stat = lstatSync(root);
  } catch (error) {
    if (isMissing(error)) return "absent";
    throw error;
  }
  assert.ok(stat.isDirectory(), `Refusing non-directory oracle path: ${root}`);
  return readdirSync(root).length === 0 ? "empty-dir" : "populated-dir";
}

function assertRegularFile(path: string, message: string): void {
  const stat = lstatSync(path);
  assert.ok(stat.isFile(), message);
}

function assertExecutableFile(path: string, message: string): void {
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && (stat.mode & 0o111) !== 0, message);
}

export function verifyNativeClearOracle(root = oracleRoot()): NativeClearOracle {
  assert.equal(
    inspectOracleDestination(root),
    "populated-dir",
    `Native ncurses oracle is absent: ${root}`,
  );
  assert.deepEqual(
    readdirSync(root).sort(),
    Array.from(oracleEntries),
    `Native ncurses oracle contains unexpected entries: ${root}`,
  );
  const metadataPath = resolve(root, "metadata.json");
  assertRegularFile(metadataPath, `Oracle metadata is not a regular file: ${metadataPath}`);
  const saved: unknown = JSON.parse(readFileSync(metadataPath, "utf8"));
  assert.ok(isRecord(saved) && saved.schema === 1 && isRecord(saved.binaries));
  assert.deepEqual(saved.identity, clearOracleIdentity(), "Native ncurses oracle identity changed");
  assert.deepEqual(
    Object.keys(saved.binaries).sort(),
    Array.from(oracleBinaries),
    "Native ncurses oracle binary inventory changed",
  );
  const binDir = resolve(root, "bin");
  assert.ok(lstatSync(binDir).isDirectory(), `Oracle bin is not a directory: ${binDir}`);
  assert.deepEqual(
    readdirSync(binDir).sort(),
    Array.from(oracleBinaries),
    `Oracle bin contains unexpected entries: ${binDir}`,
  );
  const clear = resolve(binDir, "clear");
  const tic = resolve(binDir, "tic");
  const infocmp = resolve(binDir, "infocmp");
  const terminfo = resolve(root, "terminfo");
  for (const [name, binary] of [
    ["clear", clear],
    ["tic", tic],
    ["infocmp", infocmp],
  ] as const) {
    assertExecutableFile(binary, `Oracle ${name} is not an executable file: ${binary}`);
    assert.equal(fileSha256(binary), saved.binaries[name], `Native ${name} oracle hash changed`);
  }
  assert.ok(lstatSync(terminfo).isDirectory(), `Oracle terminfo is not a directory: ${terminfo}`);
  assertRegularFile(resolve(terminfo, "x/xterm"), "Pinned terminfo xterm missing");
  assertRegularFile(resolve(terminfo, "g/ghostty"), "Pinned terminfo ghostty missing");
  const version = runCommand(clear, ["-V"], { cwd: root }).toString("utf8").trim();
  assert.equal(version, clearSourceLock.oracle.version, "Unexpected native clear version");
  return {
    root,
    binDir,
    clear,
    tic,
    infocmp,
    terminfo,
    version,
    clearSha256: String(saved.binaries.clear),
  };
}

/**
 * Copy a built directory into a private sibling directory on destinationPath's
 * filesystem, verify it, and publish via same-filesystem rename without ever
 * deleting unowned or non-empty pre-existing data.
 */
export function publishDirectoryAtomically(
  sourceDir: string,
  destinationPath: string,
  verify: (stagedDir: string) => void,
): void {
  const target = resolve(destinationPath);
  const initialState = inspectOracleDestination(target);
  assert.notEqual(
    initialState,
    "populated-dir",
    `Refusing to overwrite non-empty oracle destination: ${target}`,
  );
  const parent = dirname(target);
  mkdirSync(parent, { recursive: true });
  const siblingStage = mkdtempSync(resolve(parent, ".ncurses-oracle-stage-"));
  try {
    cpSync(sourceDir, siblingStage, {
      recursive: true,
      verbatimSymlinks: true,
      force: true,
    });
    verify(siblingStage);
    const currentState = inspectOracleDestination(target);
    assert.notEqual(
      currentState,
      "populated-dir",
      `Refusing to overwrite non-empty oracle destination: ${target}`,
    );
    renameSync(siblingStage, target);
  } finally {
    rmSync(siblingStage, { recursive: true, force: true });
  }
}

function extractArchive(archive: string, destination: string): void {
  mkdirSync(destination, { recursive: true });
  runCommand("tar", ["-xzf", archive, "--strip-components=1", "-C", destination], {
    cwd: dirname(destination),
  });
  assert.equal(
    fileSha256(resolve(destination, clearSourceLock.license.upstreamPath)),
    clearSourceLock.license.sha256,
    "Upstream ncurses COPYING checksum mismatch",
  );
}

function buildNativeOracleUnlocked(archive: string, root: string): NativeClearOracle {
  const state = inspectOracleDestination(root);
  if (state === "populated-dir") return verifyNativeClearOracle(root);
  const baseScratch = existsSync(scratchRoot()) ? scratchRoot() : tmpdir();
  mkdirSync(baseScratch, { recursive: true });
  const work = mkdtempSync(resolve(baseScratch, "waffle-ncurses-native-"));
  try {
    const source = resolve(work, "source");
    const build = resolve(work, "build");
    const stage = resolve(work, "stage");
    const binDir = resolve(stage, "bin");
    const terminfoDir = resolve(stage, "terminfo");
    extractArchive(archive, source);
    mkdirSync(build, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(terminfoDir, { recursive: true });
    const identity = clearOracleIdentity();
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LC_ALL: "C",
      LANG: "C",
      TZ: "UTC0",
      CC: identity.compiler.path,
      CFLAGS: "-O2",
      CPPFLAGS: "",
      LDFLAGS: "",
      MAKEFLAGS: "",
      TMPDIR: work,
    };
    runCommand(
      resolve(source, "configure"),
      [
        "--prefix=/usr",
        "--with-termlib",
        "--without-shared",
        "--without-cxx",
        "--without-cxx-binding",
        "--without-ada",
        "--without-manpages",
        "--without-tests",
        "--without-debug",
        "--without-profile",
        "--disable-widec",
        "--enable-ext-funcs",
        "--enable-ext-colors",
        `--with-default-terminfo-dir=${resolve(root, "terminfo")}`,
      ],
      { cwd: build, env },
    );
    runCommand("make", ["-C", resolve(build, "include"), "-j4"], { cwd: build, env });
    runCommand("make", ["-C", resolve(build, "ncurses"), "-j4", "../lib/libtinfo.a"], {
      cwd: build,
      env,
    });
    runCommand("make", ["-C", resolve(build, "progs"), "-j4", "tic", "infocmp", "clear"], {
      cwd: build,
      env,
    });
    for (const binary of oracleBinaries) {
      const target = resolve(binDir, binary);
      copyFileSync(resolve(build, "progs", binary), target);
      chmodSync(target, 0o755);
    }
    runCommand(
      resolve(binDir, "tic"),
      ["-o", terminfoDir, "-x", resolve(source, "misc/terminfo.src")],
      { cwd: build, env },
    );
    const binaries = {
      clear: fileSha256(resolve(binDir, "clear")),
      tic: fileSha256(resolve(binDir, "tic")),
      infocmp: fileSha256(resolve(binDir, "infocmp")),
    };
    writeFileSync(
      resolve(stage, "metadata.json"),
      JSON.stringify({ schema: 1, identity, binaries }, null, 2) + "\n",
    );
    publishDirectoryAtomically(stage, root, (stagedDir) => {
      verifyNativeClearOracle(stagedDir);
    });
    return verifyNativeClearOracle(root);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export async function ensureNativeClearOracle(root = oracleRoot()): Promise<NativeClearOracle> {
  verifyClearSourceFiles();
  const state = inspectOracleDestination(root);
  if (state === "populated-dir") return verifyNativeClearOracle(root);
  const archive = await ensureArchive();
  mkdirSync(cacheRoot, { recursive: true });
  const lockFile = resolve(cacheRoot, "native-oracle.lock");
  execFileSync(
    "flock",
    [lockFile, process.execPath, scriptPath, "--build-native-unlocked", archive, root],
    { cwd: workspaceRoot, env: process.env, stdio: "inherit" },
  );
  return verifyNativeClearOracle(root);
}

interface ClearBuildPaths {
  readonly source: string;
  readonly work: string;
  readonly oracleBinDir: string;
}

/** The compiler and configure environment the ncurses WASI build runs under. */
function clearWasiEnvironment(
  config: Pick<
    ReturnType<typeof wasiBuildConfiguration>,
    "sysroot" | "sdk" | "linker" | "cFlags" | "cLinkFlags"
  >,
  paths: ClearBuildPaths,
): NodeJS.ProcessEnv {
  const targetFlags = `--target=${wasiTarget} --sysroot=${config.sysroot}`;
  const ldflags = [
    targetFlags,
    "--no-wasm-opt",
    "-Wl,--max-memory=268435456",
    "-lwasi-emulated-signal",
    "-lwasi-emulated-getpid",
  ]
    .concat(config.cLinkFlags)
    .join(" ");
  return {
    PATH: `${paths.oracleBinDir}:${process.env.PATH ?? ""}`,
    LC_ALL: "C",
    LANG: "C",
    TZ: "UTC0",
    TERMINFO: "",
    TERMINFO_DIRS: "",
    BUILD_CC: process.env.CC ?? "cc",
    CC: config.linker,
    AR: resolve(config.sdk, "bin/llvm-ar"),
    RANLIB: resolve(config.sdk, "bin/llvm-ranlib"),
    NM: resolve(config.sdk, "bin/llvm-nm"),
    CFLAGS: [
      targetFlags,
      `-I${compatDirectory}`,
      "-Oz",
      "-D_WASI_EMULATED_SIGNAL",
      "-D_WASI_EMULATED_GETPID",
      `-ffile-prefix-map=${paths.source}=ncurses-6.6`,
    ]
      .concat(config.cFlags)
      .join(" "),
    CPPFLAGS: `-I${compatDirectory}`,
    LDFLAGS: ldflags,
    MAKEFLAGS: "",
    TMPDIR: paths.work,
    ac_cv_header_termios_h: "yes",
    ac_cv_func_tcgetattr: "yes",
    ac_cv_func_tcsetattr: "yes",
  };
}

export type ClearExecute = (
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    input?: Uint8Array;
    inherit?: boolean;
  },
) => Buffer;

export interface ClearBuildOptions {
  readonly recipe?: WasiBuildRecipe;
  readonly releaseDir?: string;
  readonly oracleBinDir?: string;
  readonly execute?: ClearExecute;
  readonly prepareSource?: (sourceDir: string) => Promise<void>;
  readonly verifier?: typeof verifyWasiGuest;
}

async function prepareClearSource(source: string, execute: ClearExecute): Promise<void> {
  const archive = await ensureArchive();
  extractArchive(archive, source);
  execute("patch", ["--batch", "--forward", "-p1"], {
    cwd: source,
    input: readFileSync(patchPath),
  });
}

export async function buildClear(options: ClearBuildOptions = {}): Promise<string> {
  verifyClearSourceFiles();
  const recipe = options.recipe ?? familyRecipe;
  const execute = options.execute ?? runCommand;
  const verifier = options.verifier ?? verifyWasiGuest;
  const oracleBinDir = options.oracleBinDir ?? (await ensureNativeClearOracle()).binDir;
  const config = wasiBuildConfiguration(recipe, { commandCwd: true });
  const [command, args] = wasiSysrootCommand(recipe);
  execute(command, args, { cwd: recipe.root, inherit: true });

  const baseScratch = existsSync(scratchRoot()) ? scratchRoot() : tmpdir();
  mkdirSync(baseScratch, { recursive: true });
  const work = mkdtempSync(resolve(baseScratch, "waffle-clear-wasi-"));
  try {
    const source = resolve(work, "source");
    const build = resolve(work, "build");
    if (options.prepareSource) await options.prepareSource(source);
    else await prepareClearSource(source, execute);
    mkdirSync(build, { recursive: true });

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...clearWasiEnvironment(config, { source, work, oracleBinDir }),
    };

    const fallbacks = clearSourceLock.upstream.fallbacks.join(",");
    execute(
      resolve(source, "configure"),
      [
        `--host=${wasiTarget}`,
        "--prefix=/usr",
        "--datadir=/usr/share",
        "--with-default-terminfo-dir=/usr/share/terminfo",
        "--with-terminfo-dirs=/usr/share/terminfo",
        "--with-termlib",
        "--without-shared",
        "--without-cxx",
        "--without-cxx-binding",
        "--without-ada",
        "--without-manpages",
        "--without-tests",
        "--without-debug",
        "--without-profile",
        "--disable-widec",
        "--enable-ext-funcs",
        "--enable-ext-colors",
        "--disable-db-install",
        `--with-fallbacks=${fallbacks}`,
      ],
      { cwd: build, env },
    );
    execute("make", ["-C", resolve(build, "include"), "-j4"], { cwd: build, env });
    execute("make", ["-C", resolve(build, "ncurses"), "-j4", "../lib/libtinfo.a"], {
      cwd: build,
      env,
    });
    execute("make", ["-C", resolve(build, "progs"), "-j4", "clear"], { cwd: build, env });

    const guest = resolve(options.releaseDir ?? releaseDirectory, "clear.wasm");
    mkdirSync(dirname(guest), { recursive: true });
    copyFileSync(resolve(build, "progs/clear"), guest);
    verifier(guest, { sdk: config.sdk, commandCwd: "shared" });
    return guest;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function main(argv: readonly string[]): Promise<void> {
  if (argv[0] === "--identity") {
    console.log(clearOracleCacheKey());
    return;
  }
  if (argv[0] === "--verify-oracle") {
    console.log(JSON.stringify(verifyNativeClearOracle()));
    return;
  }
  if (argv[0] === "--build-native-unlocked") {
    const archive = argv[1];
    const root = argv[2];
    assert.ok(archive && root, "Missing --build-native-unlocked arguments");
    buildNativeOracleUnlocked(archive, root);
    return;
  }
  if (argv[0] === "--native") {
    console.log(JSON.stringify(await ensureNativeClearOracle()));
    return;
  }
  assert.equal(argv.length, 0, `Unsupported arguments: ${argv.join(" ")}`);
  await buildClear();
  stageFamilyPrograms(["clear"]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main(process.argv.slice(2));
}
