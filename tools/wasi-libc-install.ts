import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { releaseDownload } from "./ci-release-download.ts";
import { readDeterministicTarGz } from "./tar-gz.ts";

export interface WasiLibcPin {
  readonly repository: string;
  readonly upstreamRevision: string;
  readonly wasiSdkVersion: string;
  readonly wasiSdkLibcRevision: string;
  readonly tag: string;
  readonly commit: string;
  readonly target: string;
  readonly sysrootAsset: string;
  readonly sysrootSha256: string;
  readonly sourceAsset: string;
  readonly sourceSha256: string;
  readonly sysrootUrl: string;
  readonly sourceUrl: string;
}

/**
 * Single authoritative required sysroot output list shared across producer verification
 * (`sysroot/share/wasm32-wasip1/sysroot-outputs.txt`), cold install, warm receipt validation,
 * and Python prerequisites.
 */
export const wasiSysrootOutputs = [
  "include/wasm32-wasip1/stdio.h",
  "lib/wasm32-wasip1/crt1-command.o",
  "lib/wasm32-wasip1/crt1-reactor.o",
  "lib/wasm32-wasip1/crt1.o",
  "lib/wasm32-wasip1/libc.a",
  "lib/wasm32-wasip1/libsetjmp.a",
  "lib/wasm32-wasip1/libwasi-emulated-getpid.a",
  "lib/wasm32-wasip1/libwasi-emulated-mman.a",
  "lib/wasm32-wasip1/libwasi-emulated-process-clocks.a",
  "lib/wasm32-wasip1/libwasi-emulated-signal.a",
  "lib/wasm32-wasip1/waffle-command-cwd.o",
  "lib/wasm32-wasip1/waffle-fork.o",
  "lib/wasm32-wasip1/waffle-locks.o",
  "lib/wasm32-wasip1/waffle-process.o",
  "lib/wasm32-wasip1/waffle-sockets.o",
] as const;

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
  const target = requiredString(parsed, "target", SIMPLE_TOKEN, label);
  const sysrootAsset = requiredString(parsed, "sysrootAsset", SIMPLE_TOKEN, label);
  const sysrootSha256 = requiredString(parsed, "sysrootSha256", SHA256_HEX, label);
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
    target,
    sysrootAsset,
    sysrootSha256,
    sourceAsset,
    sourceSha256,
    sysrootUrl: `${base}/${sysrootAsset}`,
    sourceUrl: `${base}/${sourceAsset}`,
  };
}

export function readWasiLibcPin(waffleRoot: string): WasiLibcPin {
  const pinPath = resolve(waffleRoot, "scripts/wasi-libc.json");
  return parseWasiLibcPin(readFileSync(pinPath), pinPath);
}

export function hasSysrootOutputs(sysroot: string): boolean {
  return wasiSysrootOutputs.every((rel) => {
    const full = resolve(sysroot, rel);
    return existsSync(full) && lstatSync(full).isFile();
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

function assertProducerOutputContract(staging: string, pin: WasiLibcPin): void {
  const contractPath = resolve(staging, `share/${pin.target}/sysroot-outputs.txt`);
  assert.ok(
    existsSync(contractPath) && lstatSync(contractPath).isFile(),
    `Missing producer output contract: share/${pin.target}/sysroot-outputs.txt`,
  );
  const producerOutputs = readFileSync(contractPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  assert.deepEqual(
    producerOutputs,
    Array.from(wasiSysrootOutputs),
    "Producer sysroot-outputs.txt differs from Waffle's wasiSysrootOutputs contract",
  );
}

async function loadVerifiedTarballBytes(
  pin: WasiLibcPin,
  env: NodeJS.ProcessEnv,
): Promise<Uint8Array> {
  const archiveOverride = env.WAFFLE_WASI_LIBC_ARCHIVE;
  let bytes: Uint8Array;
  if (archiveOverride) {
    bytes = readFileSync(resolve(archiveOverride));
  } else {
    const response = await releaseDownload(pin.sysrootUrl, {
      expectedSha256: pin.sysrootSha256,
      cache: env.CI_RELEASE_CACHE,
      token: env.GITHUB_ACTIONS === "true" ? env.GITHUB_TOKEN : undefined,
    });
    assert.ok(
      response.ok,
      `Failed to download Waffle sysroot (${response.status}): ${pin.sysrootUrl}`,
    );
    bytes = new Uint8Array(await response.arrayBuffer());
  }
  const actual = sha256(bytes);
  assert.equal(
    actual,
    pin.sysrootSha256,
    `Waffle sysroot SHA-256 mismatch for ${pin.sysrootAsset}: expected ${pin.sysrootSha256}, got ${actual}`,
  );
  return bytes;
}

/**
 * Installs the pinned Waffle sysroot into a new destination directory.
 * Always verifies SHA-256, strictly parses the tar.gz archive, stages into a sibling directory on
 * the destination filesystem, validates the complete output contract, and atomically renames.
 */
export async function installWasiLibcSysroot(
  waffleRoot: string,
  destination: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const output = resolve(destination);
  assert.ok(!existsSync(output), `Sysroot output path already exists: ${output}`);
  const pin = readWasiLibcPin(waffleRoot);
  const sdk = resolve(env.WASI_SDK_PATH ?? "/work/cache/wasi-sdk-34.0-x86_64-linux");
  assertWasiSdkMatchesPin(sdk, pin);

  const tarballBytes = await loadVerifiedTarballBytes(pin, env);
  const files = readDeterministicTarGz(tarballBytes, pin.sysrootAsset);
  assert.ok(files.size > 0, `${pin.sysrootAsset}: archive contains no files`);

  const parent = dirname(output);
  mkdirSync(parent, { recursive: true });
  const staging = resolve(parent, `.${basename(output)}.install-${process.pid}`);
  rmSync(staging, { recursive: true, force: true });
  try {
    mkdirSync(staging, { recursive: true });
    for (const [entryPath, payload] of files) {
      assert.ok(
        entryPath.startsWith("sysroot/"),
        `${pin.sysrootAsset}: unexpected entry outside sysroot/: ${entryPath}`,
      );
      const rel = entryPath.slice("sysroot/".length);
      assert.ok(rel.length > 0, `${pin.sysrootAsset}: empty relative path under sysroot/`);
      const targetPath = resolve(staging, rel);
      assert.ok(
        targetPath.startsWith(`${staging}/`),
        `${pin.sysrootAsset}: extracted path escapes staging: ${entryPath}`,
      );
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, payload, { mode: 0o644 });
    }
    assertProducerOutputContract(staging, pin);
    assert.ok(
      hasSysrootOutputs(staging),
      `${pin.sysrootAsset}: extracted sysroot is missing required outputs`,
    );
    renameSync(staging, output);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [waffleRoot, destination] = process.argv.slice(2);
  if (!waffleRoot || !destination || process.argv.length !== 4) {
    throw new Error("Usage: wasi-libc-install.ts WAFFLE_ROOT NEW_OUTPUT_DIRECTORY");
  }
  await installWasiLibcSysroot(waffleRoot, destination, process.env);
  process.stdout.write(`Installed pinned Waffle sysroot: ${resolve(destination)}\n`);
}
