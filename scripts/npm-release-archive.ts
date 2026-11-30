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

interface NpmReadbackOptions {
  readonly fetcher?: NpmFetcher;
  readonly base?: string;
  readonly afterPublish?: boolean;
  readonly wait?: (milliseconds: number) => Promise<void>;
}

async function readNpmArchive(
  receipt: NpmArchiveIdentity,
  gitHead: string,
  registry: string,
  fetcher: NpmFetcher,
  signal: AbortSignal,
  allowMissingTarball: boolean,
): Promise<boolean> {
  const metadataUrl = `${registry}/${encodeURIComponent(receipt.name)}/${receipt.version}`;
  const options = { signal, cache: "no-store" } as const;
  const response = await fetcher(metadataUrl, options);
  if (response.status === 404) {
    await response.body?.cancel();
    return false;
  }
  assert.equal(response.status, 200, `Cannot read ${metadataUrl}`);
  const metadata = readObject(await response.text(), metadataUrl);
  assert.equal(metadata.name, receipt.name, metadataUrl);
  assert.equal(metadata.version, receipt.version, metadataUrl);
  assert.equal(metadata.gitHead, gitHead, `${metadataUrl}: npm gitHead differs`);
  assert.ok(
    metadata.dist && typeof metadata.dist === "object" && "tarball" in metadata.dist,
    metadataUrl,
  );
  assert.equal(metadata.dist.tarball, receipt.url, `${metadataUrl}: npm tarball URL differs`);
  const url = new URL(receipt.url);
  const archiveUrl = `${registry}${url.pathname}`;
  const archive = await fetcher(archiveUrl, options);
  if (archive.status === 404 && allowMissingTarball) {
    await archive.body?.cancel();
    return false;
  }
  assert.equal(archive.status, 200, `Cannot read ${archiveUrl}`);
  assertArchiveBytes(new Uint8Array(await archive.arrayBuffer()), receipt, archiveUrl);
  return true;
}

export async function npmReadback(
  receipt: NpmArchiveIdentity,
  gitHead: string,
  { fetcher = fetch, base = npmRegistry, afterPublish = false, wait }: NpmReadbackOptions = {},
): Promise<boolean> {
  const registry = base.replace(/\/+$/, "");
  const signal = AbortSignal.timeout(afterPublish ? npmPublicationTimeout : npmReleaseTimeout);
  const retries = afterPublish ? npmPublicationRetries : 0;
  const pause = wait ?? ((milliseconds) => sleep(milliseconds, undefined, { signal }));
  for (let attempt = 0; ; attempt++) {
    if (await readNpmArchive(receipt, gitHead, registry, fetcher, signal, afterPublish))
      return true;
    if (attempt === retries) return false;
    await pause(Math.min(1_000 * 2 ** attempt, 30_000));
  }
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
