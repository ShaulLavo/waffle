import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { releaseDownload } from "./ci-release-download.ts";
import { readDeterministicTarGzEntries } from "./tar-gz.ts";

/** The sysroot targets one Waffle wasi-libc tag publishes, built from the same tree. */
export const WASI_TARGETS = ["wasm32-wasip1", "wasm32-wasip1-threads"] as const;
export type WasiTarget = (typeof WASI_TARGETS)[number];
export const DEFAULT_WASI_TARGET: WasiTarget = "wasm32-wasip1";
/** The threads triple: one imported shared memory and the wasi-threads ABI. */
export const WASI_THREADS_TARGET: WasiTarget = "wasm32-wasip1-threads";

export function isWasiTarget(value: string): value is WasiTarget {
  return (WASI_TARGETS as readonly string[]).includes(value);
}

export function parseWasiTarget(value: string): WasiTarget {
  if (!isWasiTarget(value))
    throw new Error(`Unsupported WASI sysroot target: ${value} (expected ${WASI_TARGETS.join(", ")})`);
  return value;
}

/** One published sysroot archive of the pinned tag. */
export interface WasiSysrootAsset {
  readonly target: WasiTarget;
  readonly asset: string;
  readonly sha256: string;
  readonly url: string;
}

export interface WasiLibcPin {
  readonly repository: string;
  readonly upstreamRevision: string;
  readonly wasiSdkVersion: string;
  readonly wasiSdkLibcRevision: string;
  readonly tag: string;
  readonly commit: string;
  readonly sysroots: Readonly<Record<WasiTarget, WasiSysrootAsset>>;
  readonly sourceAsset: string;
  readonly sourceSha256: string;
  readonly sourceUrl: string;
}

/**
 * Single authoritative required sysroot output list for one target, shared across producer
 * verification (`sysroot/share/<target>/sysroot-outputs.txt`), cold install, warm receipt
 * validation, and Python prerequisites. Both targets publish the same files under their triple.
 */
export function wasiSysrootOutputs(target: WasiTarget = DEFAULT_WASI_TARGET): readonly string[] {
  return [
    `include/${target}/stdio.h`,
    `lib/${target}/crt1-command.o`,
    `lib/${target}/crt1-reactor.o`,
    `lib/${target}/crt1.o`,
    `lib/${target}/libc.a`,
    `lib/${target}/libsetjmp.a`,
    `lib/${target}/libwasi-emulated-getpid.a`,
    `lib/${target}/libwasi-emulated-mman.a`,
    `lib/${target}/libwasi-emulated-process-clocks.a`,
    `lib/${target}/libwasi-emulated-signal.a`,
    `lib/${target}/waffle-command-cwd.o`,
    `lib/${target}/waffle-continuation-fork.o`,
    `lib/${target}/waffle-fork.o`,
    `lib/${target}/waffle-locks.o`,
    `lib/${target}/waffle-process.o`,
    `lib/${target}/waffle-sockets.o`,
  ];
}

const SHA256_HEX = /^[a-f0-9]{64}$/;
const COMMIT_HEX = /^[a-f0-9]{40}$/;
const SHORT_HEX = /^[a-f0-9]{12}$/;
const REPO_SLUG = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SIMPLE_TOKEN = /^[A-Za-z0-9._-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requiredString(
  obj: Record<string, unknown>,
  field: string,
  pattern: RegExp,
  label: string,
): string {
  const value = obj[field];
  assert.equal(typeof value, "string", `${label}: ${field} must be a string`);
  assert.match(value as string, pattern, `${label}: invalid ${field}: ${value}`);
  return value as string;
}

function parseSysrootAssets(
  value: unknown,
  base: string,
  label: string,
): Readonly<Record<WasiTarget, WasiSysrootAsset>> {
  assert.ok(isRecord(value), `${label}: sysroots must be an object`);
  assert.deepEqual(
    Object.keys(value).toSorted(),
    Array.from(WASI_TARGETS).toSorted(),
    `${label}: sysroots must name exactly ${WASI_TARGETS.join(", ")}`,
  );
  const entry = (target: WasiTarget): WasiSysrootAsset => {
    const raw = value[target];
    const where = `${label}: sysroots.${target}`;
    assert.ok(isRecord(raw), `${where} must be an object`);
    const asset = requiredString(raw, "asset", SIMPLE_TOKEN, where);
    const sha256 = requiredString(raw, "sha256", SHA256_HEX, where);
    return { target, asset, sha256, url: `${base}/${asset}` };
  };
  return {
    "wasm32-wasip1": entry("wasm32-wasip1"),
    "wasm32-wasip1-threads": entry("wasm32-wasip1-threads"),
  };
}

export function parseWasiLibcPin(
  raw: Uint8Array | string,
  label = "scripts/wasi-libc.json",
): WasiLibcPin {
  const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
  const parsed: unknown = JSON.parse(text);
  assert.ok(isRecord(parsed), `${label}: expected JSON object`);
  const repository = requiredString(parsed, "repository", REPO_SLUG, label);
  const upstreamRevision = requiredString(parsed, "upstreamRevision", COMMIT_HEX, label);
  const wasiSdkVersion = requiredString(parsed, "wasiSdkVersion", SIMPLE_TOKEN, label);
  const wasiSdkLibcRevision = requiredString(parsed, "wasiSdkLibcRevision", SHORT_HEX, label);
  const tag = requiredString(parsed, "tag", SIMPLE_TOKEN, label);
  const commit = requiredString(parsed, "commit", COMMIT_HEX, label);
  const sourceAsset = requiredString(parsed, "sourceAsset", SIMPLE_TOKEN, label);
  const sourceSha256 = requiredString(parsed, "sourceSha256", SHA256_HEX, label);
  assert.ok(
    upstreamRevision.startsWith(wasiSdkLibcRevision),
    `${label}: upstreamRevision does not match wasiSdkLibcRevision`,
  );
  const base = `https://github.com/${repository}/releases/download/${tag}`;
  return {
    repository,
    upstreamRevision,
    wasiSdkVersion,
    wasiSdkLibcRevision,
    tag,
    commit,
    sysroots: parseSysrootAssets(parsed.sysroots, base, label),
    sourceAsset,
    sourceSha256,
    sourceUrl: `${base}/${sourceAsset}`,
  };
}

export function readWasiLibcPin(waffleRoot: string): WasiLibcPin {
  const pinPath = resolve(waffleRoot, "scripts/wasi-libc.json");
  return parseWasiLibcPin(readFileSync(pinPath), pinPath);
}

const SYSROOT_PREFIX = "sysroot/";
const SYSROOT_ROOT = "sysroot";
const ENV_STAGE_DIR = "WAFFLE_WASI_LIBC_STAGE_DIR";

/**
 * Direct Linux `renameat2(AT_FDCWD, src, AT_FDCWD, dst, RENAME_NOREPLACE)` helper.
 * Never falls back to ordinary `rename(2)` or recursive copy on ENOSYS/EINVAL/ENOTSUP/EXDEV.
 */
const RENAMEAT2_NOREPLACE_PY = [
  "import ctypes, errno, os, sys",
  "libc = ctypes.CDLL(None, use_errno=True)",
  "fn = libc.renameat2",
  "fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]",
  "fn.restype = ctypes.c_int",
  "rc = fn(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 1)",
  "if rc != 0:",
  "    err = ctypes.get_errno()",
  "    name = errno.errorcode.get(err, f'ERRNO_{err}')",
  "    sys.stderr.write(f'{name}: {os.strerror(err)}\\n')",
  "    sys.exit(1)",
].join("\n");

function lstatOrNull(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function readProducerOutputContract(sysroot: string, target: WasiTarget): string[] | undefined {
  const contractPath = resolve(sysroot, `share/${target}/sysroot-outputs.txt`);
  const stat = lstatOrNull(contractPath);
  if (!stat || !stat.isFile()) return undefined;
  return readFileSync(contractPath, "utf8").trim().split("\n").filter(Boolean);
}

export function hasProducerOutputContract(
  sysroot: string,
  target: WasiTarget = DEFAULT_WASI_TARGET,
): boolean {
  const producerOutputs = readProducerOutputContract(sysroot, target);
  const expected = wasiSysrootOutputs(target);
  if (!producerOutputs || producerOutputs.length !== expected.length) return false;
  return producerOutputs.every((item, index) => item === expected[index]);
}

export function hasSysrootOutputs(
  sysroot: string,
  target: WasiTarget = DEFAULT_WASI_TARGET,
): boolean {
  if (!hasProducerOutputContract(sysroot, target)) return false;
  return wasiSysrootOutputs(target).every((rel) => {
    const stat = lstatOrNull(resolve(sysroot, rel));
    return Boolean(stat && stat.isFile());
  });
}

export function assertWasiSdkMatchesPin(sdk: string, pin: WasiLibcPin): string {
  const versionPath = resolve(sdk, "VERSION");
  const version = readFileSync(versionPath, "utf8");
  const lines = version.split("\n");
  if (
    !lines.includes(pin.wasiSdkVersion) ||
    !lines.includes(`wasi-libc: ${pin.wasiSdkLibcRevision}`)
  ) {
    throw new Error(
      `WASI_SDK_PATH must name wasi-sdk ${pin.wasiSdkVersion} with wasi-libc ${pin.wasiSdkLibcRevision}`,
    );
  }
  return version;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function assertProducerOutputContract(staging: string, target: WasiTarget): void {
  const producerOutputs = readProducerOutputContract(staging, target);
  assert.ok(
    producerOutputs !== undefined,
    `Missing producer output contract: share/${target}/sysroot-outputs.txt`,
  );
  assert.deepEqual(
    producerOutputs,
    wasiSysrootOutputs(target),
    "Producer sysroot-outputs.txt differs from Waffle's wasiSysrootOutputs contract",
  );
}

export interface InstallWasiLibcOptions {
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /** The sysroot to install; defaults to `wasm32-wasip1`. */
  readonly target?: WasiTarget;
}

async function loadVerifiedTarballBytes(
  sysroot: WasiSysrootAsset,
  env: NodeJS.ProcessEnv,
  options?: InstallWasiLibcOptions,
): Promise<Uint8Array> {
  const archiveOverride = env.WAFFLE_WASI_LIBC_ARCHIVE;
  let bytes: Uint8Array;
  if (archiveOverride) {
    bytes = readFileSync(resolve(archiveOverride));
  } else {
    const response = await releaseDownload(sysroot.url, {
      expectedSha256: sysroot.sha256,
      env,
      fetch: options?.fetch,
    });
    assert.ok(
      response.ok,
      `Failed to download Waffle sysroot (${response.status}): ${sysroot.url}`,
    );
    bytes = new Uint8Array(await response.arrayBuffer());
  }
  const actual = sha256(bytes);
  assert.equal(
    actual,
    sysroot.sha256,
    `Waffle sysroot SHA-256 mismatch for ${sysroot.asset}: expected ${sysroot.sha256}, got ${actual}`,
  );
  return bytes;
}

function prepareStagingDirectory(
  parent: string,
  outputName: string,
  env: NodeJS.ProcessEnv,
): string {
  const provided = env[ENV_STAGE_DIR];
  if (!provided) {
    return mkdtempSync(join(parent, `.${outputName}.install-stage.`));
  }
  const staging = resolve(provided);
  assert.equal(
    dirname(staging),
    parent,
    `${ENV_STAGE_DIR} must be a sibling of the destination directory: ${staging}`,
  );
  const stat = lstatOrNull(staging);
  assert.ok(stat && stat.isDirectory(), `${ENV_STAGE_DIR} must be an existing directory: ${staging}`);
  assert.equal(
    readdirSync(staging).length,
    0,
    `${ENV_STAGE_DIR} must be empty before installation: ${staging}`,
  );
  return staging;
}

function publishDirectoryNoReplace(
  staging: string,
  destination: string,
  env: NodeJS.ProcessEnv,
): void {
  if (process.platform !== "linux") {
    throw new Error(
      `Atomic no-replace directory publish requires Linux renameat2(RENAME_NOREPLACE) (got ${process.platform})`,
    );
  }
  try {
    execFileSync("python3", ["-I", "-c", RENAMEAT2_NOREPLACE_PY, staging, destination], {
      env,
      stdio: "pipe",
    });
  } catch (error) {
    const stderr =
      error && typeof error === "object" && "stderr" in error
        ? String((error as { stderr?: unknown }).stderr ?? "").trim()
        : "";
    if (/^(EEXIST|ENOTEMPTY)\b/.test(stderr)) {
      throw new Error(`Sysroot output path already exists: ${destination}`, { cause: error });
    }
    const detail = stderr || (error instanceof Error ? error.message : String(error));
    throw new Error(
      `Atomic renameat2(RENAME_NOREPLACE) failed for ${staging} -> ${destination}: ${detail}`,
      { cause: error },
    );
  }
}

/**
 * Installs the pinned Waffle sysroot for `target` into a new destination directory.
 * Always verifies SHA-256, strictly parses the tar.gz archive, stages into an exclusive sibling
 * directory on the destination filesystem, validates the complete output contract, and publishes
 * with no-replace semantics.
 */
export async function installWasiLibcSysroot(
  waffleRoot: string,
  destination: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: InstallWasiLibcOptions,
): Promise<void> {
  const target = options?.target ?? DEFAULT_WASI_TARGET;
  const output = resolve(destination);
  assert.ok(!lstatOrNull(output), `Sysroot output path already exists: ${output}`);
  const pin = readWasiLibcPin(waffleRoot);
  const sdk = resolve(env.WASI_SDK_PATH ?? "/work/cache/wasi-sdk-34.0-x86_64-linux");
  assertWasiSdkMatchesPin(sdk, pin);

  const sysroot = pin.sysroots[target];
  const tarballBytes = await loadVerifiedTarballBytes(sysroot, env, options);
  const { files, directories } = readDeterministicTarGzEntries(tarballBytes, sysroot.asset, false);
  assert.ok(files.size > 0, `${sysroot.asset}: archive contains no files`);
  for (const dirPath of directories) {
    assert.ok(
      dirPath === SYSROOT_ROOT || dirPath.startsWith(SYSROOT_PREFIX),
      `${sysroot.asset}: unexpected directory outside ${SYSROOT_PREFIX}: ${dirPath}`,
    );
  }

  const parent = dirname(output);
  mkdirSync(parent, { recursive: true });
  const staging = prepareStagingDirectory(parent, basename(output), env);
  try {
    for (const [entryPath, payload] of files) {
      assert.ok(
        entryPath.startsWith(SYSROOT_PREFIX),
        `${sysroot.asset}: unexpected entry outside ${SYSROOT_PREFIX}: ${entryPath}`,
      );
      const rel = entryPath.slice(SYSROOT_PREFIX.length);
      assert.ok(rel.length > 0, `${sysroot.asset}: empty relative path under ${SYSROOT_PREFIX}`);
      const targetPath = resolve(staging, rel);
      assert.ok(
        targetPath.startsWith(`${staging}/`),
        `${sysroot.asset}: extracted path escapes staging: ${entryPath}`,
      );
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, payload, { mode: 0o644 });
    }
    assertProducerOutputContract(staging, target);
    assert.ok(
      hasSysrootOutputs(staging, target),
      `${sysroot.asset}: extracted sysroot is missing required outputs`,
    );
    publishDirectoryNoReplace(staging, output, env);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const usage = "Usage: wasi-libc-install.ts [--target TRIPLE] WAFFLE_ROOT NEW_OUTPUT_DIRECTORY";
  const args = process.argv.slice(2);
  const targeted = args[0] === "--target";
  const target = targeted ? parseWasiTarget(args[1] ?? "") : DEFAULT_WASI_TARGET;
  const [waffleRoot, destination, extra] = targeted ? args.slice(2) : args;
  if (!waffleRoot || !destination || extra !== undefined) throw new Error(usage);
  await installWasiLibcSysroot(waffleRoot, destination, process.env, { target });
  process.stdout.write(`Installed pinned Waffle sysroot: ${resolve(destination)}\n`);
}
