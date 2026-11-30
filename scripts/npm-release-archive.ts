import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const npmRegistry = "https://registry.npmjs.org";
export const npmReleaseTimeout = 120_000;
const npmPublicationTimeout = 12 * 60_000;
const npmPublicationRetries = 27;

export function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function readObject(contents: string, label: string): Record<string, unknown> {
  const value: unknown = JSON.parse(contents);
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value), label);
  return value as Record<string, unknown>;
}

export function readPackedManifest(archive: string): string {
  return execFileSync("tar", ["-xOzf", archive, "package/package.json"], {
    encoding: "utf8",
    timeout: npmReleaseTimeout,
  });
}

export function extractPackage(archive: string, directory: string): string {
  mkdirSync(directory);
  execFileSync("tar", ["-xzf", archive, "-C", directory], { timeout: npmReleaseTimeout });
  return join(directory, "package");
}

function listPackageFiles(root: string, prefix = ""): string[] {
  return readdirSync(join(root, prefix), { withFileTypes: true }).flatMap((entry) => {
    const path = join(prefix, entry.name);
    return entry.isDirectory() ? listPackageFiles(root, path) : [path];
  });
}

export function assertSamePackagePayload(
  left: string,
  right: string,
  label: string,
  mayOmit?: (path: string) => boolean,
): void {
  const packed = listPackageFiles(right).toSorted();
  const packedPaths = new Set(packed);
  const files = listPackageFiles(left)
    .filter((path) => packedPaths.has(path) || !mayOmit?.(path))
    .sort();
  assert.deepEqual(packed, files, `${label}: packed file list differs`);
  for (const file of files) {
    if (file === "package.json") continue;
    const same = readFileSync(join(left, file)).equals(readFileSync(join(right, file)));
    assert.ok(same, `${label}: packed file differs: ${file}`);
  }
}

export function npmArchiveFilename(name: string, version: string): string {
  assert.match(name, /^@waffle-os\/[a-z0-9-]+$/);
  assert.match(version, /^\d+\.\d+\.\d+$/);
  return `${name.split("/")[1]}-${version}.tgz`;
}

export function npmArchiveUrl(name: string, version: string): string {
  return `${npmRegistry}/${name}/-/${npmArchiveFilename(name, version)}`;
}

export function npmPack(directory: string, output: string, filename: string): string {
  const packed = execFileSync(
    "npm",
    ["pack", "--ignore-scripts", "--workspaces=false", "--pack-destination", output],
    {
      cwd: directory,
      encoding: "utf8",
      timeout: npmReleaseTimeout,
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
  assert.equal(packed, filename, "Unexpected npm pack filename");
  return join(output, packed);
}

export function retainPack<T>(destination: string, build: (stage: string) => T): T {
  assert.ok(
    !existsSync(destination) || readdirSync(destination).length === 0,
    `Pack output must be new or empty: ${destination}`,
  );
  const parent = dirname(destination);
  mkdirSync(parent, { recursive: true });
  const stage = mkdtempSync(join(parent, `.${basename(destination)}-`));
  try {
    const result = build(stage);
    renameSync(stage, destination);
    return result;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export interface NpmArchiveIdentity {
  readonly name: string;
  readonly version: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly url: string;
}

function assertArchiveBytes(
  bytes: Uint8Array,
  receipt: Pick<NpmArchiveIdentity, "bytes" | "sha256">,
  label: string,
) {
  assert.equal(bytes.length, receipt.bytes, `${label}: archive size differs`);
  assert.equal(sha256(bytes), receipt.sha256, `${label}: archive hash differs`);
}

export function assertArchive(
  path: string,
  receipt: Pick<NpmArchiveIdentity, "bytes" | "sha256">,
): void {
  assertArchiveBytes(readFileSync(path), receipt, path);
}

type NpmFetcher = (url: string, options: RequestInit) => Promise<Response>;
type NpmWait = (milliseconds: number, signal: AbortSignal) => Promise<void>;

interface NpmReadbackOptions {
  readonly fetcher?: NpmFetcher;
  readonly base?: string;
  readonly afterPublish?: boolean;
  readonly wait?: NpmWait;
}

async function fetchVisibleNpmResource(
  url: string,
  fetcher: NpmFetcher,
  signal: AbortSignal,
  wait?: NpmWait,
): Promise<Response | undefined> {
  const options = { signal, cache: "no-store" } as const;
  for (let attempt = 0; ; attempt++) {
    const response = await fetcher(url, options);
    if (response.status === 200) return response;
    await response.body?.cancel();
    assert.equal(response.status, 404, `Cannot read ${url}: HTTP ${response.status}`);
    if (!wait || attempt === npmPublicationRetries) return undefined;
    await wait(Math.min(1_000 * 2 ** attempt, 30_000), signal);
  }
}

export async function npmReadback(
  receipt: NpmArchiveIdentity,
  gitHead: string,
  { fetcher = fetch, base = npmRegistry, afterPublish = false, wait }: NpmReadbackOptions = {},
): Promise<boolean> {
  const registry = base.replace(/\/+$/, "");
  const metadataUrl = `${registry}/${encodeURIComponent(receipt.name)}/${receipt.version}`;
  const metadataSignal = AbortSignal.timeout(
    afterPublish ? npmPublicationTimeout : npmReleaseTimeout,
  );
  const pause = wait ?? ((milliseconds, signal) => sleep(milliseconds, undefined, { signal }));
  const response = await fetchVisibleNpmResource(
    metadataUrl,
    fetcher,
    metadataSignal,
    afterPublish ? pause : undefined,
  );
  if (!response) return false;
  const metadata = readObject(await response.text(), metadataUrl);
  assert.equal(metadata.name, receipt.name, metadataUrl);
  assert.equal(metadata.version, receipt.version, metadataUrl);
  assert.equal(metadata.gitHead, gitHead, `${metadataUrl}: npm gitHead differs`);
  assert.ok(
    metadata.dist && typeof metadata.dist === "object" && "tarball" in metadata.dist,
    metadataUrl,
  );
  assert.equal(metadata.dist.tarball, receipt.url, `${metadataUrl}: npm tarball URL differs`);
  const archiveUrl = `${registry}${new URL(receipt.url).pathname}`;
  const archiveSignal = afterPublish ? metadataSignal : AbortSignal.timeout(npmPublicationTimeout);
  const archive = await fetchVisibleNpmResource(archiveUrl, fetcher, archiveSignal, pause);
  if (!archive && afterPublish) return false;
  assert.ok(archive, `Cannot read ${archiveUrl}: npm tarball is missing`);
  assertArchiveBytes(new Uint8Array(await archive.arrayBuffer()), receipt, archiveUrl);
  return true;
}

export function npmPublish(archive: string): void {
  execFileSync(
    "npm",
    [
      "publish",
      archive,
      "--ignore-scripts",
      "--provenance",
      "--access",
      "public",
      "--registry",
      npmRegistry,
    ],
    {
      cwd: dirname(archive),
      stdio: "inherit",
      timeout: npmReleaseTimeout,
    },
  );
}
