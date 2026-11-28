import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { releaseDownload } from "./ci-release-download.ts";
import { transformationSourceIdentity } from "./program-derivation.ts";
import {
  extractNpmSpdx,
  resolveFamilyCargoGraphs,
  resolveFamilyNpmPackages,
  type PackageSpdxClosure,
  type SpdxComponentRecord,
} from "./program-license-closure.ts";
import {
  programOptimizationEnvironment,
  programOptimizationFlags,
  programOptimizationPolicy,
  programOptimizer,
} from "./program-optimize.ts";

const localCommandTimeoutMs = 120_000;
const defaultRepoUpstreamCache = resolve(import.meta.dirname, "../.build/upstream-cache");

const REQUIRED_LOCALE_FILES = [
  "tools/program-locales/prepare.ts",
  "tools/program-locales/selection.ts",
  "tools/program-locales/patch.ts",
  "tools/program-locales/rustc-wrapper.ts",
  "tools/program-locales/generate.rs",
  "tools/program-locales/sources.json",
  "tools/program-locales/build.ts",
] as const;

const REQUIRED_WASM_BUILD_TOOLS = [
  "tools/program-build-tools.ts",
  "tools/program-optimize.ts",
  "tools/program-derivation.ts",
  "tools/program-symbols.ts",
  "packages/waffle/scripts/build-wasi-libc.sh",
  "packages/waffle/patches/wasi-libc/preopen-scan.patch",
] as const;

export interface FileDigestRecord {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface DependencyArchiveRecord extends FileDigestRecord {
  readonly ecosystem: "cargo" | "npm";
  readonly name: string;
  readonly version: string;
  readonly source: string;
}

export interface UpstreamSourceReference {
  readonly id: string;
  readonly repository?: string;
  readonly revision?: string;
  readonly version?: string;
  readonly archiveUrl?: string;
  readonly archiveSha256?: string;
  readonly baseUrl?: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly license?: string;
  readonly patchPath?: string;
  readonly patchSha256?: string;
}

export interface UpstreamPayloadInput {
  readonly name: string;
  readonly path: string;
  readonly expectedSha256?: string;
  readonly sourceUrl?: string;
}

export interface UpstreamPayloadRecord extends FileDigestRecord {
  readonly sourceUrl?: string;
}

export interface RequiredUpstreamPayload {
  readonly name: string;
  readonly url?: string;
  readonly sha256: string;
}

export interface ToolchainIdentity {
  readonly rustToolchain?: {
    readonly sha256: string;
    readonly channel?: string;
  };
  readonly wasiSdk?: {
    readonly version: string;
    readonly wasiLibc: string;
    readonly builderSha256: string;
    readonly patchSha256: string;
  };
  readonly optimizer: {
    readonly policy: string;
    readonly version: string;
    readonly linuxX64Sha256: string;
    readonly flags: string[];
    readonly environment: Record<string, string>;
  };
  readonly transformer: {
    readonly buildToolsSha256: string;
    readonly optimizerSourceSha256: string;
  };
}

export interface CorrespondingSourceManifest {
  readonly schema: "waffle-corresponding-source/1";
  readonly packageName: string;
  readonly sourceDirectory: string;
  readonly sourceCommit: string;
  readonly sourceTree: string;
  readonly spdx: PackageSpdxClosure;
  readonly toolchain: ToolchainIdentity;
  readonly upstreamSources: UpstreamSourceReference[];
  readonly lockedDependencies: {
    readonly cargoLocks: FileDigestRecord[];
    readonly bunLock: FileDigestRecord | null;
    readonly cargoCrates: {
      readonly name: string;
      readonly version: string;
      readonly source?: string | null;
      readonly declaredSpdx: string;
      readonly selectedBranches: string[];
    }[];
    readonly npmPackages: {
      readonly name: string;
      readonly version: string;
      readonly declaredSpdx: string;
      readonly selectedBranches: string[];
    }[];
  };
  readonly patches: FileDigestRecord[];
  readonly buildInputs: FileDigestRecord[];
  readonly licenseFiles: FileDigestRecord[];
  readonly dependencyArchives: DependencyArchiveRecord[];
  readonly cargoVendorConfig: FileDigestRecord | null;
  readonly transformerReceipt: FileDigestRecord | null;
  readonly upstreamPayloads: UpstreamPayloadRecord[];
  readonly artifacts: FileDigestRecord[];
}

export interface CorrespondingSourceReceipt {
  readonly schema: "waffle-corresponding-source/1";
  readonly filename: string;
  readonly url: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly manifestSha256: string;
  readonly sourceCommit: string;
  readonly sourceTree: string;
  readonly artifacts: FileDigestRecord[];
  readonly originalUrl?: string;
}

export interface BuildCorrespondingSourceOptions {
  readonly repoRoot: string;
  readonly packageName: string;
  readonly sourceDirectory: string;
  readonly sourceCommit: string;
  readonly sourceTree: string;
  readonly packedRoot: string;
  readonly manifest?: Record<string, unknown>;
  readonly spdx: PackageSpdxClosure;
  readonly artifacts: readonly FileDigestRecord[];
  readonly destinationDir: string;
  readonly assetBase: string;
  readonly upstreamPayloads?: readonly UpstreamPayloadInput[];
  readonly upstreamCacheDir?: string;
  readonly cargoMetadataCache?: Map<string, unknown>;
}

export interface VerifySourceContext {
  /** When supplied, independently checks all tracked repo files at sourceCommit against the archive. */
  readonly repoRoot?: string;
  readonly sourceDirectory?: string;
}

interface TarEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly mode: number;
}

interface VendoredManifestResult {
  readonly records: DependencyArchiveRecord[];
  readonly entries: TarEntry[];
  readonly gitStanzas: string[];
}

// Process-local caches keyed by exact inputs to avoid redundant packing during multi-package releases.
const dependencyTarCache = new Map<string, Buffer>();
const fullCargoMetadataCache = new Map<string, unknown>();
const cargoVendorCache = new Map<string, VendoredManifestResult>();

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function gitText(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root].concat(args), {
    encoding: "utf8",
    timeout: localCommandTimeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  }).trim();
}

function gitShowBytes(root: string, spec: string): Buffer {
  return execFileSync("git", ["-C", root, "show", spec], {
    timeout: localCommandTimeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
}

function gitShowBytesIfExists(root: string, commit: string, path: string): Buffer | undefined {
  const listed = gitText(root, ["ls-tree", commit, "--", path]);
  if (!listed) return undefined;
  return gitShowBytes(root, `${commit}:${path}`);
}

function lexCompare(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function sourceArchiveFilename(packageName: string, digest: string): string {
  assert.match(
    packageName,
    /^(?:@[a-z0-9-]+\/)?[a-z0-9-]+$/,
    `Invalid package name: ${packageName}`,
  );
  assert.match(digest, /^[a-f0-9]{64}$/, `Invalid source archive SHA-256: ${digest}`);
  const slug = packageName.replace(/^@/, "").replaceAll("/", "-");
  return `${slug}-source-${digest}.tar.gz`;
}

export function assertContentAddressedSourceFilename(
  packageName: string,
  filename: string,
  digest: string,
): void {
  assert.equal(
    filename,
    sourceArchiveFilename(packageName, digest),
    `${packageName}: source archive filename is not content-addressed`,
  );
}

function writeOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  const digits = value.toString(8).padStart(length - 1, "0");
  assert.ok(digits.length <= length - 1, `Tar field overflow: ${value}`);
  buffer.write(`${digits}\0`, offset, length, "ascii");
}

function tarHeader(name: string, size: number, mode: number, typeflag: string): Buffer {
  const header = Buffer.alloc(512);
  const nameBytes = Buffer.from(name, "utf8");
  assert.ok(nameBytes.length <= 100, `Tar header name exceeds 100 bytes: ${name}`);
  nameBytes.copy(header, 0);
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i] ?? 0;
  const sum = checksum.toString(8).padStart(6, "0");
  header.write(`${sum}\0 `, 148, 8, "ascii");
  return header;
}

function paxRecord(key: string, value: string): Buffer {
  const payload = ` ${key}=${value}\n`;
  let total = Buffer.byteLength(payload) + 1;
  while (String(total).length + Buffer.byteLength(payload) !== total) {
    total = String(total).length + Buffer.byteLength(payload);
  }
  return Buffer.from(`${total}${payload}`, "utf8");
}

function padTarBlock(bytes: Uint8Array): Buffer {
  const remainder = bytes.byteLength % 512;
  if (remainder === 0) return Buffer.from(bytes);
  return Buffer.concat([bytes, Buffer.alloc(512 - remainder)]);
}

function encodeTarEntry(entry: TarEntry): Buffer[] {
  assert.ok(
    entry.path.length > 0 && !entry.path.startsWith("/") && !entry.path.includes(".."),
    `Unsafe tar entry path: ${entry.path}`,
  );
  const chunks: Buffer[] = [];
  const pathBytes = Buffer.from(entry.path, "utf8");
  let shortName = entry.path;
  if (pathBytes.length > 100) {
    const paxData = paxRecord("path", entry.path);
    const paxName = `PaxHeader/${sha256(pathBytes).slice(0, 24)}`;
    chunks.push(tarHeader(paxName, paxData.length, 0o644, "x"));
    chunks.push(padTarBlock(paxData));
    shortName = `longpath/${sha256(pathBytes).slice(0, 32)}`;
  }
  chunks.push(tarHeader(shortName, entry.bytes.byteLength, entry.mode, "0"));
  if (entry.bytes.byteLength > 0) chunks.push(padTarBlock(entry.bytes));
  return chunks;
}

/** Deterministic POSIX tar+gzip bytes: sorted entries, zero mtime/uid/gid, fixed Unix OS byte. */
export function createDeterministicTarGz(entries: readonly TarEntry[]): Buffer {
  const sorted = entries.toSorted((a, b) => lexCompare(a.path, b.path));
  const seen = new Set<string>();
  const chunks: Buffer[] = [];
  for (const entry of sorted) {
    assert.ok(!seen.has(entry.path), `Duplicate tar entry: ${entry.path}`);
    seen.add(entry.path);
    chunks.push(...encodeTarEntry(entry));
  }
  chunks.push(Buffer.alloc(1024));
  const gz = Buffer.from(gzipSync(Buffer.concat(chunks), { level: 9 }));
  gz[4] = 0;
  gz[5] = 0;
  gz[6] = 0;
  gz[7] = 0;
  gz[9] = 3;
  return gz;
}

function readTarString(buffer: Buffer, start: number, end: number): string {
  const slice = buffer.subarray(start, end);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString("utf8");
}

function verifyTarHeaderChecksum(header: Buffer, label: string): void {
  const expectedText = readTarString(header, 148, 156).trim();
  assert.match(expectedText, /^[0-7]+$/, `${label}: invalid tar checksum field`);
  const expected = Number.parseInt(expectedText, 8);
  let actual = 0;
  for (let i = 0; i < 512; i++) {
    actual += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
  }
  assert.equal(actual, expected, `${label}: tar header checksum mismatch`);
}

function parsePaxPath(payload: Buffer): string | undefined {
  const text = payload.toString("utf8");
  let index = 0;
  while (index < text.length) {
    const space = text.indexOf(" ", index);
    if (space < 0) break;
    const length = Number.parseInt(text.slice(index, space), 10);
    assert.ok(Number.isFinite(length) && length > 0, "Invalid PAX header record length");
    const recordText = text.slice(space + 1, index + length - 1);
    index += length;
    if (recordText.startsWith("path=")) return recordText.slice(5);
  }
  return undefined;
}

function assertSafeArchiveEntryPath(entryPath: string, label: string): void {
  assert.ok(
    entryPath.length > 0 && !entryPath.startsWith("/"),
    `${label}: unsafe path ${entryPath}`,
  );
  const segments = entryPath.split("/");
  assert.ok(
    !segments.some((segment) => segment === ".." || segment === ""),
    `${label}: invalid path segment in ${entryPath}`,
  );
}

/** Strictly parses a POSIX ustar/PAX .tar.gz archive into a regular-file map in memory. */
export function readDeterministicTarGz(bytes: Uint8Array, label = "archive"): Map<string, Buffer> {
  const tar = gunzipSync(bytes);
  const entries = new Map<string, Buffer>();
  let offset = 0;
  let pendingPaxPath: string | undefined;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    verifyTarHeaderChecksum(header, label);
    const sizeText = readTarString(header, 124, 136).trim();
    const size = sizeText ? Number.parseInt(sizeText, 8) : 0;
    assert.ok(Number.isSafeInteger(size) && size >= 0, `${label}: invalid tar entry size`);
    const typeflag = String.fromCharCode(header[156] ?? 0);
    const payloadStart = offset + 512;
    const payloadEnd = payloadStart + size;
    assert.ok(payloadEnd <= tar.length, `${label}: truncated tar entry`);
    const payload = Buffer.from(tar.subarray(payloadStart, payloadEnd));
    offset = payloadStart + Math.ceil(size / 512) * 512;

    if (typeflag === "x") {
      pendingPaxPath = parsePaxPath(payload);
      continue;
    }
    if (typeflag === "5") {
      pendingPaxPath = undefined;
      continue;
    }
    assert.ok(
      typeflag === "0" || typeflag === "\0",
      `${label}: unsupported non-regular tar entry type '${typeflag}'`,
    );
    const rawName = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 500);
    const fullPath = pendingPaxPath ?? (prefix ? `${prefix}/${rawName}` : rawName);
    pendingPaxPath = undefined;
    assertSafeArchiveEntryPath(fullPath, label);
    assert.ok(!entries.has(fullPath), `${label}: duplicate tar entry ${fullPath}`);
    entries.set(fullPath, payload);
  }
  return entries;
}

function listTrackedFiles(
  root: string,
  commit: string,
  paths: readonly string[],
): { readonly path: string; readonly mode: number }[] {
  const found = new Map<string, number>();
  for (const target of paths) {
    const output = gitText(root, ["ls-tree", "-r", commit, "--", target]);
    if (!output) continue;
    parseTreeOutput(output, found);
  }
  return Array.from(found, ([path, mode]) => ({ path, mode })).sort((a, b) =>
    lexCompare(a.path, b.path),
  );
}

function parseTreeOutput(output: string, target: Map<string, number>): void {
  for (const line of output.split("\n")) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    assert.ok(tab > 0, `Unexpected git ls-tree line: ${line}`);
    const meta = line.slice(0, tab).split(" ");
    if (meta[1] !== "blob") continue;
    const filePath = line.slice(tab + 1);
    target.set(filePath, meta[0] === "100755" ? 0o755 : 0o644);
  }
}

function addSectionPatchPaths(section: string, patchPaths: string[]): void {
  for (const match of section.matchAll(/\bpath\s*=\s*"([^"]+)"/g)) {
    if (match[1]) patchPaths.push(match[1]);
  }
}

export function parseCargoWorkspacePaths(cargoTomlText: string): {
  readonly members: string[];
  readonly patchPaths: string[];
} {
  const members: string[] = [];
  const workspaceSection = cargoTomlText.match(/\[workspace\][\s\S]*?(?=\n\[|$)/)?.[0] ?? "";
  const membersBlock = workspaceSection.match(/\bmembers\s*=\s*\[([\s\S]*?)\]/)?.[1] ?? "";
  for (const match of membersBlock.matchAll(/"([^"]+)"/g)) {
    if (match[1]) members.push(match[1]);
  }
  const patchPaths: string[] = [];
  for (const section of cargoTomlText.matchAll(/\[patch\.[^\]]+\][\s\S]*?(?=\n\[|$)/g)) {
    addSectionPatchPaths(section[0], patchPaths);
  }
  return {
    members: Array.from(new Set(members)).sort(lexCompare),
    patchPaths: Array.from(new Set(patchPaths)).sort(lexCompare),
  };
}

function packageInRootCargoWorkspace(sourceDirectory: string, members: readonly string[]): boolean {
  return members.some(
    (member) => member === sourceDirectory || member.startsWith(`${sourceDirectory}/`),
  );
}

function rootCargoWorkspaceSharedPaths(
  repoRoot: string,
  commit: string,
  sourceDirectory: string,
): string[] {
  const rootCargoBytes = gitShowBytesIfExists(repoRoot, commit, "Cargo.toml");
  if (!rootCargoBytes) return [];
  const parsed = parseCargoWorkspacePaths(rootCargoBytes.toString("utf8"));
  if (!packageInRootCargoWorkspace(sourceDirectory, parsed.members)) return [];
  return Array.from(new Set(parsed.members.concat(parsed.patchPaths))).sort(lexCompare);
}

export function sharedBuildPaths(hasCargo: boolean): string[] {
  const shared = [
    "Cargo.toml",
    "Cargo.lock",
    "rust-toolchain.toml",
    "bun.lock",
    "package.json",
    "tools/program-build-tools.ts",
    "tools/program-optimize.ts",
    "tools/program-derivation.ts",
    "tools/program-symbols.ts",
    "tools/program-package.ts",
    "tools/program-notices.ts",
    "tools/program-spdx.ts",
    "tools/program-license-closure.ts",
    "tools/program-source-archive.ts",
    "tools/program-locales",
    "tools/licenses",
    "packages/waffle/scripts/build-wasi-libc.sh",
    "packages/waffle/scripts/owned-command.ts",
    "packages/waffle/patches/wasi-libc",
    "packages/waffle/tooling/host-interface.ts",
    "packages/waffle/LICENSE",
    "packages/waffle/LICENSES",
  ];
  if (hasCargo) shared.push("packages/program-support", "packages/process-consumer");
  return shared;
}

function firstString(...values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string") return value;
  }
  return undefined;
}

function parseJsonEntry(
  fileBytes: ReadonlyMap<string, Buffer>,
  sourceDirectory: string,
  rel: string,
): Record<string, unknown> | undefined {
  const bytes = fileBytes.get(`${sourceDirectory}/${rel}`);
  if (!bytes) return undefined;
  const value: unknown = JSON.parse(bytes.toString("utf8"));
  return isRecord(value) ? value : undefined;
}

function parseUpstreamFileDigests(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, string> = {};
  for (const name of Object.keys(value).sort(lexCompare)) {
    const entry = value[name];
    if (isRecord(entry) && typeof entry.sha256 === "string") result[name] = entry.sha256;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function lockUpstreamReference(
  fileBytes: ReadonlyMap<string, Buffer>,
  sourceDirectory: string,
): UpstreamSourceReference | undefined {
  const lock = parseJsonEntry(fileBytes, sourceDirectory, "sources.lock.json");
  if (!lock || !isRecord(lock.upstream)) return undefined;
  const up = lock.upstream;
  const patch = isRecord(lock.patch) ? lock.patch : undefined;
  const files = parseUpstreamFileDigests(up.files);
  return {
    id: firstString(up.name) ?? `${sourceDirectory}:sources.lock`,
    repository: firstString(up.repository),
    revision: firstString(up.revision),
    version: firstString(up.version),
    archiveUrl: firstString(up.archive),
    archiveSha256: firstString(up.archiveSha256),
    baseUrl: firstString(up.baseUrl),
    ...(files ? { files } : {}),
    license: firstString(up.license),
    patchPath: firstString(patch?.path),
    patchSha256: firstString(patch?.sha256),
  };
}

function deriveRecipeArchiveUrl(
  upstream: unknown,
  revision: string | undefined,
  archiveSha256: string | undefined,
): string | undefined {
  if (!archiveSha256 || !revision || typeof upstream !== "string") return undefined;
  if (!/^[\w.-]+\/[\w.-]+$/.test(upstream)) return undefined;
  return `https://codeload.github.com/${upstream}/tar.gz/${revision}`;
}

function recipeUpstreamReference(
  fileBytes: ReadonlyMap<string, Buffer>,
  sourceDirectory: string,
): UpstreamSourceReference | undefined {
  const recipe = parseJsonEntry(fileBytes, sourceDirectory, "build-recipe.json");
  if (!recipe) return undefined;
  if (typeof recipe.upstream !== "string" && !isRecord(recipe.upstream)) return undefined;
  const up = isRecord(recipe.upstream) ? recipe.upstream : undefined;
  const patchObj = isRecord(recipe.patch) ? recipe.patch : undefined;
  const revision = firstString(up?.revision, recipe.revision);
  const archiveSha256 = firstString(recipe.archiveSha256);
  const archiveUrl =
    firstString(up?.archive, recipe.archive) ??
    deriveRecipeArchiveUrl(recipe.upstream, revision, archiveSha256);
  return {
    id: `${sourceDirectory}:build-recipe`,
    repository: firstString(up?.repository, recipe.upstream),
    revision,
    ...(archiveUrl ? { archiveUrl } : {}),
    archiveSha256,
    license: firstString(up?.license),
    patchPath: firstString(patchObj?.path, recipe.patch),
    patchSha256: firstString(patchObj?.sha256, recipe.patchSha256),
  };
}

function provenanceUpstreamReferences(
  fileBytes: ReadonlyMap<string, Buffer>,
  sourceDirectory: string,
): UpstreamSourceReference[] {
  const refs: UpstreamSourceReference[] = [];
  for (const [path, bytes] of fileBytes) {
    if (!path.startsWith(`${sourceDirectory}/`)) continue;
    if (!/(?:^|\/)(?:provenance\/[^/]+\.source\.json|provenance\.json)$/.test(path)) continue;
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    if (!isRecord(parsed)) continue;
    const up = isRecord(parsed.upstream) ? parsed.upstream : undefined;
    const localFiles = isRecord(parsed.localFiles) ? parsed.localFiles : undefined;
    const patch = isRecord(localFiles?.patch) ? localFiles.patch : undefined;
    const repository = firstString(parsed.repository, up?.repository, up?.name);
    const revision = firstString(parsed.revision, parsed.peeled_commit, up?.revision);
    const version = firstString(parsed.version, up?.version);
    const archiveUrl = firstString(parsed.archive, parsed.archive_url, up?.archive);
    const archiveSha256 = firstString(
      parsed.archiveSha256,
      parsed.archive_sha256,
      up?.archiveSha256,
    );
    const patchPath = firstString(patch?.path);
    const patchSha256 = firstString(patch?.sha256);
    if (!repository && !revision && !archiveSha256) continue;
    refs.push({
      id: path.slice(sourceDirectory.length + 1),
      repository,
      revision,
      version,
      archiveUrl,
      archiveSha256,
      ...(patchPath ? { patchPath } : {}),
      ...(patchSha256 ? { patchSha256 } : {}),
    });
  }
  return refs;
}

function compactUpstreamRef(ref: UpstreamSourceReference): UpstreamSourceReference {
  const entries = Object.entries(ref).filter(([, value]) => value !== undefined);
  return Object.fromEntries(entries) as unknown as UpstreamSourceReference;
}

function collectUpstreamReferences(
  fileBytes: ReadonlyMap<string, Buffer>,
  sourceDirectory: string,
): UpstreamSourceReference[] {
  const refs: UpstreamSourceReference[] = [];
  const lockRef = lockUpstreamReference(fileBytes, sourceDirectory);
  if (lockRef) refs.push(compactUpstreamRef(lockRef));
  const recipeRef = recipeUpstreamReference(fileBytes, sourceDirectory);
  if (recipeRef) refs.push(compactUpstreamRef(recipeRef));
  for (const prov of provenanceUpstreamReferences(fileBytes, sourceDirectory)) {
    refs.push(compactUpstreamRef(prov));
  }
  return refs.sort((a, b) => lexCompare(a.id, b.id));
}

function archivePayloadName(ref: UpstreamSourceReference): string {
  const slug = ref.id
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-|-$/g, "");
  if (ref.archiveUrl) {
    const pathname = new URL(ref.archiveUrl).pathname;
    const base = basename(pathname);
    if (/\.(?:tar\.gz|tgz|tar\.xz|tar\.bz2|zip)$/i.test(base)) return base;
    if (pathname.includes("/tar.gz/")) {
      const repoSegment = pathname.split("/").at(-3) ?? slug;
      return `${repoSegment}-${base.slice(0, 12)}.tar.gz`;
    }
    return `${slug}-${base}`;
  }
  return `${slug}-${(ref.archiveSha256 ?? "source").slice(0, 12)}.tar.gz`;
}

function upstreamRefRequiresExternalPayload(
  ref: UpstreamSourceReference,
  hasTrackedCargoToml: boolean,
): boolean {
  if (ref.id.endsWith(":build-recipe")) return !hasTrackedCargoToml && Boolean(ref.archiveSha256);
  if (ref.id === "third-party/cpython/provenance.json") return Boolean(ref.archiveSha256);
  if (ref.id.startsWith("provenance/")) {
    return Boolean(ref.archiveUrl && ref.archiveSha256 && ref.patchPath);
  }
  if (ref.id.endsWith("/provenance.json")) return false;
  return Boolean(ref.archiveSha256 || ref.files);
}

/**
 * Returns every external pinned upstream archive or source file set required for offline rebuild.
 * Families that already vendor their Rust crate in git (tracked Cargo.toml) do not require re-packing
 * historical build-recipe provenance tarballs, whereas external C/Rust/Python archives and FreeBSD
 * file locks are mandatory.
 */
function addUpstreamFilePayloads(
  ref: UpstreamSourceReference,
  bySha: Map<string, RequiredUpstreamPayload>,
): void {
  if (!ref.files) return;
  const dirSlug = ref.id
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-|-$/g, "");
  for (const [file, digest] of Object.entries(ref.files)) {
    if (bySha.has(digest)) continue;
    bySha.set(digest, {
      name: `${dirSlug}/${file}`,
      url: ref.baseUrl ? `${ref.baseUrl}/${file}` : undefined,
      sha256: digest,
    });
  }
}

export function requiredUpstreamPayloads(
  refs: readonly UpstreamSourceReference[],
  hasTrackedCargoToml: boolean,
): RequiredUpstreamPayload[] {
  const bySha = new Map<string, RequiredUpstreamPayload>();
  for (const ref of refs) {
    if (!upstreamRefRequiresExternalPayload(ref, hasTrackedCargoToml)) continue;
    if (ref.archiveSha256 && !bySha.has(ref.archiveSha256)) {
      bySha.set(ref.archiveSha256, {
        name: archivePayloadName(ref),
        url: ref.archiveUrl,
        sha256: ref.archiveSha256,
      });
    }
    addUpstreamFilePayloads(ref, bySha);
  }
  return Array.from(bySha.values()).sort((a, b) => lexCompare(a.name, b.name));
}

function upstreamCacheDirectories(repoRoot: string, explicitDir?: string): string[] {
  const candidates = [
    explicitDir,
    process.env.WAFFLE_UPSTREAM_CACHE,
    defaultRepoUpstreamCache,
    resolve(repoRoot, ".build/upstream-cache"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  return Array.from(new Set(candidates.map((dir) => resolve(dir))));
}

function writableUpstreamCacheDirectory(explicitDir?: string): string {
  if (explicitDir && explicitDir.length > 0) return resolve(explicitDir);
  const envDir = process.env.WAFFLE_UPSTREAM_CACHE;
  if (envDir && envDir.length > 0) return resolve(envDir);
  return resolve(defaultRepoUpstreamCache);
}

function findCachedUpstreamPayload(
  cacheDirs: readonly string[],
  expectedSha256: string,
): string | undefined {
  for (const dir of cacheDirs) {
    const candidate = resolve(dir, expectedSha256);
    if (!existsSync(candidate) || !lstatSync(candidate).isFile()) continue;
    if (sha256(readFileSync(candidate)) === expectedSha256) return candidate;
  }
  return undefined;
}

function loadPackageReceiptBytes(
  repoRoot: string,
  sourceCommit: string,
  sourceDirectory: string,
): { readonly fileBytes: Map<string, Buffer>; readonly hasTrackedCargoToml: boolean } {
  const tracked = listTrackedFiles(repoRoot, sourceCommit, [sourceDirectory]);
  const hasTrackedCargoToml = tracked.some((item) => item.path.endsWith("/Cargo.toml"));
  const fileBytes = new Map<string, Buffer>();
  for (const item of tracked) {
    if (!item.path.endsWith(".json")) continue;
    fileBytes.set(item.path, gitShowBytes(repoRoot, `${sourceCommit}:${item.path}`));
  }
  return { fileBytes, hasTrackedCargoToml };
}

/**
 * Ensures every pinned external upstream payload declared by a family is present locally and
 * hash-verified before building its corresponding-source archive.
 */
export async function ensurePinnedUpstreamPayloads(
  repoRoot: string,
  sourceCommit: string,
  sourceDirectory: string,
  existingInputs: readonly UpstreamPayloadInput[] = [],
  options: { readonly cacheDir?: string; readonly signal?: AbortSignal } = {},
): Promise<UpstreamPayloadInput[]> {
  const { fileBytes, hasTrackedCargoToml } = loadPackageReceiptBytes(
    repoRoot,
    sourceCommit,
    sourceDirectory,
  );
  const refs = collectUpstreamReferences(fileBytes, sourceDirectory);
  const required = requiredUpstreamPayloads(refs, hasTrackedCargoToml);
  const existingBySha = new Map<string, UpstreamPayloadInput>();
  for (const input of existingInputs) {
    const digest = sha256(readFileSync(input.path));
    if (input.expectedSha256 !== undefined) assert.equal(digest, input.expectedSha256);
    existingBySha.set(digest, input);
  }
  const cacheDirs = upstreamCacheDirectories(repoRoot, options.cacheDir);
  const primaryCache = writableUpstreamCacheDirectory(options.cacheDir);
  const resolved = Array.from(existingInputs);

  for (const req of required) {
    if (existingBySha.has(req.sha256)) continue;
    const cached = findCachedUpstreamPayload(cacheDirs, req.sha256);
    if (cached) {
      resolved.push({
        name: req.name,
        path: cached,
        expectedSha256: req.sha256,
        sourceUrl: req.url,
      });
      continue;
    }
    assert.ok(req.url, `Missing local upstream payload ${req.name} (${req.sha256}) with no URL`);
    const response = await releaseDownload(req.url, { signal: options.signal });
    assert.ok(response.ok, `Upstream download failed (${response.status}): ${req.url}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.equal(sha256(bytes), req.sha256, `Upstream SHA-256 mismatch for ${req.name}`);
    mkdirSync(primaryCache, { recursive: true });
    const destination = resolve(primaryCache, req.sha256);
    const temporary = `${destination}.${process.pid}.tmp`;
    writeFileSync(temporary, bytes);
    renameSync(temporary, destination);
    resolved.push({
      name: req.name,
      path: destination,
      expectedSha256: req.sha256,
      sourceUrl: req.url,
    });
  }
  return resolved;
}

function collectToolchainIdentity(fileBytes: ReadonlyMap<string, Buffer>): ToolchainIdentity {
  const rustBytes = fileBytes.get("rust-toolchain.toml");
  const rustChannel = rustBytes?.toString("utf8").match(/channel\s*=\s*"([^"]+)"/)?.[1];
  const builderBytes = fileBytes.get("packages/waffle/scripts/build-wasi-libc.sh");
  const patchBytes = fileBytes.get("packages/waffle/patches/wasi-libc/preopen-scan.patch");
  const transformer = transformationSourceIdentity();
  return {
    ...(rustBytes
      ? {
          rustToolchain: {
            sha256: sha256(rustBytes),
            ...(rustChannel ? { channel: rustChannel } : {}),
          },
        }
      : {}),
    ...(builderBytes && patchBytes
      ? {
          wasiSdk: {
            version: "34.0",
            wasiLibc: "2e6fb9d8ee0c",
            builderSha256: sha256(builderBytes),
            patchSha256: sha256(patchBytes),
          },
        }
      : {}),
    optimizer: {
      policy: programOptimizationPolicy,
      version: programOptimizer.version,
      linuxX64Sha256: programOptimizer.linuxX64Sha256,
      flags: Array.from(programOptimizationFlags),
      environment: { ...programOptimizationEnvironment },
    },
    transformer,
  };
}

function collectDirectoryTarEntries(
  root: string,
  prefixInTar: string,
  skipNames: ReadonlySet<string>,
  rel = "",
): TarEntry[] {
  const dir = rel ? resolve(root, rel) : root;
  const items = readdirSync(dir, { withFileTypes: true }).toSorted((a, b) =>
    lexCompare(a.name, b.name),
  );
  const entries: TarEntry[] = [];
  for (const item of items) {
    if (skipNames.has(item.name)) continue;
    const childRel = rel ? `${rel}/${item.name}` : item.name;
    const full = resolve(root, childRel);
    if (item.isDirectory()) {
      entries.push(...collectDirectoryTarEntries(root, prefixInTar, skipNames, childRel));
      continue;
    }
    if (!item.isFile()) continue;
    const stat = lstatSync(full);
    const mode = (stat.mode & 0o111) !== 0 ? 0o755 : 0o644;
    entries.push({ path: `${prefixInTar}/${childRel}`, bytes: readFileSync(full), mode });
  }
  return entries;
}

function packDirectoryDeterministic(
  directory: string,
  prefixInTar: string,
  skipNames: ReadonlySet<string>,
  cacheKey?: string,
): Buffer {
  if (cacheKey) {
    const cached = dependencyTarCache.get(cacheKey);
    if (cached) return cached;
  }
  const entries = collectDirectoryTarEntries(directory, prefixInTar, skipNames);
  const packed = createDeterministicTarGz(entries);
  if (cacheKey) dependencyTarCache.set(cacheKey, packed);
  return packed;
}

function readFullCargoMetadata(repoRoot: string, manifestPath: string): unknown {
  const key = `${resolve(repoRoot)}|full|${resolve(manifestPath)}`;
  const cached = fullCargoMetadataCache.get(key);
  if (cached !== undefined) return cached;
  const fresh: unknown = JSON.parse(
    execFileSync(
      "cargo",
      [
        "metadata",
        "--offline",
        "--locked",
        "--format-version",
        "1",
        "--manifest-path",
        manifestPath,
      ],
      { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    ),
  );
  fullCargoMetadataCache.set(key, fresh);
  return fresh;
}

function extractVendorGitStanzas(vendorStdout: string): string[] {
  const stanzas: string[] = [];
  const sections = vendorStdout.split(/\n(?=\[source\.)/);
  for (const raw of sections) {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('[source."git+')) continue;
    stanzas.push(trimmed);
  }
  return stanzas;
}

function formatCargoVendorConfig(gitStanzas: readonly string[]): string {
  const uniqueStanzas = Array.from(new Set(gitStanzas)).sort(lexCompare);
  const blocks = [
    "[net]\noffline = true",
    '[source.crates-io]\nreplace-with = "vendored-sources"',
  ].concat(uniqueStanzas, ['[source.vendored-sources]\ndirectory = ".cargo/vendor"']);
  return `${blocks.join("\n\n")}\n`;
}

function externalCrateMetadataMap(
  fullMeta: unknown,
): Map<string, { readonly name: string; readonly version: string; readonly source: string }> {
  assert.ok(isRecord(fullMeta) && Array.isArray(fullMeta.packages), "Invalid Cargo metadata");
  const result = new Map<
    string,
    { readonly name: string; readonly version: string; readonly source: string }
  >();
  for (const rawPkg of fullMeta.packages) {
    if (!isRecord(rawPkg) || typeof rawPkg.source !== "string") continue;
    if (typeof rawPkg.name !== "string" || typeof rawPkg.version !== "string") continue;
    result.set(`${rawPkg.name}-${rawPkg.version}`, {
      name: rawPkg.name,
      version: rawPkg.version,
      source: rawPkg.source,
    });
  }
  return result;
}

function vendorCargoManifest(
  repoRoot: string,
  manifestPath: string,
  lockPath: string,
): VendoredManifestResult {
  const lockDigest = sha256(readFileSync(lockPath));
  const cacheKey = `${resolve(manifestPath)}|${lockDigest}`;
  const cached = cargoVendorCache.get(cacheKey);
  if (cached) return cached;

  const fullMeta = readFullCargoMetadata(repoRoot, manifestPath);
  const crateInfo = externalCrateMetadataMap(fullMeta);
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-cargo-vendor-"));
  try {
    const vendorDir = resolve(scratch, "vendor");
    const stdout = execFileSync(
      "cargo",
      [
        "vendor",
        "--offline",
        "--locked",
        "--versioned-dirs",
        "--manifest-path",
        manifestPath,
        vendorDir,
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
        timeout: localCommandTimeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const gitStanzas = extractVendorGitStanzas(stdout);
    const crateDirs = readdirSync(vendorDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(lexCompare);

    const records: DependencyArchiveRecord[] = [];
    const entries: TarEntry[] = [];
    for (const dirName of crateDirs) {
      const info = crateInfo.get(dirName);
      assert.ok(info, `Unexpected vendored crate directory ${dirName} for ${manifestPath}`);
      const bytes = packDirectoryDeterministic(resolve(vendorDir, dirName), dirName, new Set());
      const archivePath = `deps/cargo/${dirName}.tar.gz`;
      records.push({
        ecosystem: "cargo",
        name: info.name,
        version: info.version,
        source: info.source,
        path: archivePath,
        bytes: bytes.length,
        sha256: sha256(bytes),
      });
      entries.push({ path: archivePath, bytes, mode: 0o644 });
    }
    const result = { records, entries, gitStanzas };
    cargoVendorCache.set(cacheKey, result);
    return result;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function collectCargoDependencyArchives(options: BuildCorrespondingSourceOptions): {
  readonly records: DependencyArchiveRecord[];
  readonly entries: TarEntry[];
  readonly vendorConfig: { readonly record: FileDigestRecord; readonly entry: TarEntry } | null;
} {
  const sourceRoot = resolve(options.repoRoot, options.sourceDirectory);
  const { manifests } = resolveFamilyCargoGraphs(
    options.repoRoot,
    sourceRoot,
    options.cargoMetadataCache,
  );
  if (manifests.length === 0) return { records: [], entries: [], vendorConfig: null };

  const recordsByPath = new Map<string, DependencyArchiveRecord>();
  const entriesByPath = new Map<string, TarEntry>();
  const gitStanzas: string[] = [];

  for (const manifest of manifests) {
    const vendored = vendorCargoManifest(
      options.repoRoot,
      manifest.manifestPath,
      manifest.lockPath,
    );
    for (const record of vendored.records) recordsByPath.set(record.path, record);
    for (const entry of vendored.entries) entriesByPath.set(entry.path, entry);
    gitStanzas.push(...vendored.gitStanzas);
  }
  const sortedPaths = Array.from(recordsByPath.keys()).sort(lexCompare);
  const records = sortedPaths.map((path) => recordsByPath.get(path)!);
  const entries = sortedPaths.map((path) => entriesByPath.get(path)!);
  const configBytes = Buffer.from(formatCargoVendorConfig(gitStanzas), "utf8");
  const configPath = "deps/cargo/config.toml";
  return {
    records,
    entries,
    vendorConfig: {
      record: { path: configPath, bytes: configBytes.length, sha256: sha256(configBytes) },
      entry: { path: configPath, bytes: configBytes, mode: 0o644 },
    },
  };
}

function npmArchiveSlug(name: string, version: string): string {
  return `${name.replace(/^@/, "").replaceAll("/", "-")}-${version}`;
}

function collectNpmDependencyArchives(options: BuildCorrespondingSourceOptions): {
  readonly records: DependencyArchiveRecord[];
  readonly entries: TarEntry[];
} {
  const sourceRoot = resolve(options.repoRoot, options.sourceDirectory);
  const manifest =
    options.manifest ??
    (JSON.parse(readFileSync(resolve(sourceRoot, "package.json"), "utf8")) as Record<
      string,
      unknown
    >);
  const packages = resolveFamilyNpmPackages(
    options.packageName,
    sourceRoot,
    options.repoRoot,
    manifest,
  );
  if (packages.length === 0) return { records: [], entries: [] };

  const records: DependencyArchiveRecord[] = [];
  const entries: TarEntry[] = [];
  for (const pkg of packages) {
    const slug = npmArchiveSlug(pkg.name, pkg.version);
    const bytes = packDirectoryDeterministic(
      pkg.directory,
      slug,
      new Set([".git", "node_modules"]),
      `npm|${resolve(pkg.directory)}|${slug}`,
    );
    const archivePath = `deps/npm/${slug}.tar.gz`;
    records.push({
      ecosystem: "npm",
      name: pkg.name,
      version: pkg.version,
      source: "npm",
      path: archivePath,
      bytes: bytes.length,
      sha256: sha256(bytes),
    });
    entries.push({ path: archivePath, bytes, mode: 0o644 });
  }
  return { records, entries };
}

function resolveUpstreamPayloadsForBuild(
  options: BuildCorrespondingSourceOptions,
  upstreamSources: readonly UpstreamSourceReference[],
  hasTrackedPkgCargoToml: boolean,
): { readonly records: UpstreamPayloadRecord[]; readonly entries: TarEntry[] } {
  const inputs: UpstreamPayloadInput[] = Array.from(options.upstreamPayloads ?? []);
  const providedShas = new Set<string>();
  for (const input of inputs) {
    providedShas.add(sha256(readFileSync(input.path)));
  }
  const required = requiredUpstreamPayloads(upstreamSources, hasTrackedPkgCargoToml);
  const cacheDirs = upstreamCacheDirectories(options.repoRoot, options.upstreamCacheDir);
  for (const req of required) {
    if (providedShas.has(req.sha256)) continue;
    const cached = findCachedUpstreamPayload(cacheDirs, req.sha256);
    assert.ok(
      cached,
      `${options.packageName}: missing required pinned upstream payload ${req.name} (${req.sha256}); pass upstreamPayloads or call ensurePinnedUpstreamPayloads()`,
    );
    inputs.push({ name: req.name, path: cached, expectedSha256: req.sha256, sourceUrl: req.url });
    providedShas.add(req.sha256);
  }
  if (inputs.length === 0) return { records: [], entries: [] };

  const records: UpstreamPayloadRecord[] = [];
  const entries: TarEntry[] = [];
  const seenNames = new Set<string>();
  for (const input of inputs) {
    assert.ok(
      input.name.length > 0 && !input.name.includes("..") && !input.name.startsWith("/"),
      `Unsafe upstream payload name: ${input.name}`,
    );
    if (seenNames.has(input.name)) continue;
    seenNames.add(input.name);
    const bytes = readFileSync(input.path);
    assert.ok(bytes.length > 0, `Empty upstream payload: ${input.path}`);
    const digest = sha256(bytes);
    if (input.expectedSha256 !== undefined) {
      assert.equal(
        digest,
        input.expectedSha256,
        `Upstream payload SHA-256 mismatch: ${input.name}`,
      );
    }
    const archivePath = `upstream/${input.name}`;
    records.push({
      path: archivePath,
      bytes: bytes.length,
      sha256: digest,
      ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
    });
    entries.push({ path: archivePath, bytes, mode: 0o644 });
  }
  records.sort((a, b) => lexCompare(a.path, b.path));
  return { records, entries };
}

function buildTransformerReceiptEntry(
  fileBytes: ReadonlyMap<string, Buffer>,
  sourceCommit: string,
): { readonly record: FileDigestRecord; readonly entry: TarEntry } | null {
  if (!fileBytes.has("tools/program-derivation.ts")) return null;
  const fallback = transformationSourceIdentity();
  const buildToolsBytes = fileBytes.get("tools/program-build-tools.ts");
  const optimizerBytes = fileBytes.get("tools/program-optimize.ts");
  const identity = {
    commit: sourceCommit,
    buildToolsSha256: buildToolsBytes ? sha256(buildToolsBytes) : fallback.buildToolsSha256,
    optimizerSourceSha256: optimizerBytes ? sha256(optimizerBytes) : fallback.optimizerSourceSha256,
  };
  const bytes = Buffer.from(`${JSON.stringify(identity, null, 2)}\n`, "utf8");
  const path = "repo/tools/program-transformer.json";
  return {
    record: { path, bytes: bytes.length, sha256: sha256(bytes) },
    entry: { path, bytes, mode: 0o644 },
  };
}

export function buildCorrespondingSourceArchive(
  options: BuildCorrespondingSourceOptions,
): CorrespondingSourceReceipt {
  const pkgFiles = listTrackedFiles(options.repoRoot, options.sourceCommit, [
    options.sourceDirectory,
  ]);
  assert.ok(
    pkgFiles.length > 0,
    `${options.packageName}: no tracked files at ${options.sourceCommit}`,
  );
  const hasPkgCargo = pkgFiles.some((item) => item.path.endsWith("/Cargo.toml"));
  const workspaceMemberPaths = rootCargoWorkspaceSharedPaths(
    options.repoRoot,
    options.sourceCommit,
    options.sourceDirectory,
  );
  const sharedPaths = sharedBuildPaths(hasPkgCargo).concat(workspaceMemberPaths);
  const sharedFiles = listTrackedFiles(options.repoRoot, options.sourceCommit, sharedPaths);
  const allTracked = new Map<string, number>();
  for (const item of pkgFiles.concat(sharedFiles)) allTracked.set(item.path, item.mode);

  const fileBytes = new Map<string, Buffer>();
  const tarEntries: TarEntry[] = [];
  const buildInputs: FileDigestRecord[] = [];
  const patches: FileDigestRecord[] = [];
  const cargoLocks: FileDigestRecord[] = [];
  let bunLock: FileDigestRecord | null = null;

  for (const path of Array.from(allTracked.keys()).sort(lexCompare)) {
    const mode = allTracked.get(path)!;
    const bytes = gitShowBytes(options.repoRoot, `${options.sourceCommit}:${path}`);
    fileBytes.set(path, bytes);
    const digest = sha256(bytes);
    const record: FileDigestRecord = { path, bytes: bytes.length, sha256: digest };
    buildInputs.push(record);
    if (path.endsWith(".patch")) patches.push(record);
    if (basename(path) === "Cargo.lock") cargoLocks.push(record);
    if (path === "bun.lock") bunLock = record;
    tarEntries.push({ path: `repo/${path}`, bytes, mode });
  }

  const transformer = buildTransformerReceiptEntry(fileBytes, options.sourceCommit);
  if (transformer) tarEntries.push(transformer.entry);

  const licenseFiles: FileDigestRecord[] = [];
  for (const text of options.spdx.licenseTexts) {
    const full = resolve(options.packedRoot, text.path);
    const bytes = readFileSync(full);
    assert.equal(
      bytes.length,
      text.bytes,
      `${options.packageName}: license text size differs: ${text.path}`,
    );
    assert.equal(
      sha256(bytes),
      text.sha256,
      `${options.packageName}: license text hash differs: ${text.path}`,
    );
    const archivePath = `licenses/${text.path}`;
    licenseFiles.push({ path: archivePath, bytes: bytes.length, sha256: text.sha256 });
    tarEntries.push({ path: archivePath, bytes, mode: 0o644 });
  }

  const cargoDeps = collectCargoDependencyArchives(options);
  const npmDeps = collectNpmDependencyArchives(options);
  const dependencyArchives = cargoDeps.records
    .concat(npmDeps.records)
    .sort((a, b) => lexCompare(a.path, b.path));
  tarEntries.push(...cargoDeps.entries, ...npmDeps.entries);
  if (cargoDeps.vendorConfig) tarEntries.push(cargoDeps.vendorConfig.entry);

  const upstreamSources = collectUpstreamReferences(fileBytes, options.sourceDirectory);
  const upstream = resolveUpstreamPayloadsForBuild(options, upstreamSources, hasPkgCargo);
  tarEntries.push(...upstream.entries);

  const artifacts = options.artifacts.toSorted((a, b) => lexCompare(a.path, b.path));
  const manifest: CorrespondingSourceManifest = {
    schema: "waffle-corresponding-source/1",
    packageName: options.packageName,
    sourceDirectory: options.sourceDirectory,
    sourceCommit: options.sourceCommit,
    sourceTree: options.sourceTree,
    spdx: options.spdx,
    toolchain: collectToolchainIdentity(fileBytes),
    upstreamSources,
    lockedDependencies: {
      cargoLocks,
      bunLock,
      cargoCrates: options.spdx.components
        .filter((item) => item.role === "cargo-dependency")
        .map((item) => ({
          name: item.name,
          version: item.version,
          ...(item.source !== undefined ? { source: item.source } : {}),
          declaredSpdx: item.declaredSpdx,
          selectedBranches: item.selectedBranches,
        })),
      npmPackages: options.spdx.components
        .filter((item) => item.role === "npm-dependency")
        .map((item) => ({
          name: item.name,
          version: item.version,
          declaredSpdx: item.declaredSpdx,
          selectedBranches: item.selectedBranches,
        })),
    },
    patches,
    buildInputs,
    licenseFiles,
    dependencyArchives,
    cargoVendorConfig: cargoDeps.vendorConfig?.record ?? null,
    transformerReceipt: transformer?.record ?? null,
    upstreamPayloads: upstream.records,
    artifacts,
  };

  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const manifestSha256 = sha256(manifestBytes);
  tarEntries.push({ path: "source-manifest.json", bytes: manifestBytes, mode: 0o644 });

  const archiveBytes = createDeterministicTarGz(tarEntries);
  const archiveSha256 = sha256(archiveBytes);
  const filename = sourceArchiveFilename(options.packageName, archiveSha256);
  mkdirSync(options.destinationDir, { recursive: true });
  const archivePath = resolve(options.destinationDir, filename);
  writeFileSync(archivePath, archiveBytes);

  const receipt: CorrespondingSourceReceipt = {
    schema: "waffle-corresponding-source/1",
    filename,
    url: `${options.assetBase}/${filename}`,
    bytes: archiveBytes.length,
    sha256: archiveSha256,
    manifestSha256,
    sourceCommit: options.sourceCommit,
    sourceTree: options.sourceTree,
    artifacts,
  };
  verifyCorrespondingSourceArchive(
    archivePath,
    options.packageName,
    receipt,
    artifacts,
    options.spdx,
    {
      repoRoot: options.repoRoot,
      sourceDirectory: options.sourceDirectory,
    },
  );
  return receipt;
}

function addLockFileChecksums(content: string, checksums: Map<string, string>): void {
  const blocks = content.split(/^\[\[package\]\]\s*$/m).slice(1);
  for (const block of blocks) {
    const name = block.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
    const version = block.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1];
    const checksum = block.match(/^\s*checksum\s*=\s*"([a-f0-9]{64})"/m)?.[1];
    if (name && version && checksum) checksums.set(`${name}-${version}`, checksum);
  }
}

function assertTarEntryRecord(
  entries: ReadonlyMap<string, Buffer>,
  archivePath: string,
  expected: FileDigestRecord,
  label: string,
): Buffer {
  const bytes = entries.get(archivePath);
  assert.ok(bytes !== undefined, `${label}: missing file ${archivePath}`);
  assert.equal(bytes.length, expected.bytes, `${label}: size differs for ${archivePath}`);
  assert.equal(sha256(bytes), expected.sha256, `${label}: hash differs for ${archivePath}`);
  return bytes;
}

function packageReferencesProgramLocales(
  entries: ReadonlyMap<string, Buffer>,
  manifest: CorrespondingSourceManifest,
): boolean {
  const prefix = `${manifest.sourceDirectory}/`;
  for (const input of manifest.buildInputs) {
    if (!input.path.startsWith(prefix) || !input.path.endsWith(".ts")) continue;
    const text = entries.get(`repo/${input.path}`)?.toString("utf8") ?? "";
    if (text.includes("tools/program-locales/")) return true;
  }
  return false;
}

function assertCargoWorkspaceCompleteness(
  entries: ReadonlyMap<string, Buffer>,
  inputPaths: ReadonlySet<string>,
  manifest: CorrespondingSourceManifest,
  packageName: string,
): void {
  const rootCargoBytes = entries.get("repo/Cargo.toml");
  if (!rootCargoBytes) return;
  const parsed = parseCargoWorkspacePaths(rootCargoBytes.toString("utf8"));
  if (!packageInRootCargoWorkspace(manifest.sourceDirectory, parsed.members)) return;
  for (const member of parsed.members.concat(parsed.patchPaths)) {
    const memberManifest = `${member}/Cargo.toml`;
    assert.ok(
      inputPaths.has(memberManifest),
      `${packageName}: corresponding source missing Cargo workspace member ${memberManifest}`,
    );
  }
}

function assertUpstreamCompleteness(
  entries: ReadonlyMap<string, Buffer>,
  manifest: CorrespondingSourceManifest,
  packageName: string,
): void {
  const repoFiles = new Map<string, Buffer>();
  for (const input of manifest.buildInputs) {
    if (!input.path.startsWith(`${manifest.sourceDirectory}/`) || !input.path.endsWith(".json")) {
      continue;
    }
    const bytes = entries.get(`repo/${input.path}`);
    if (bytes) repoFiles.set(input.path, bytes);
  }
  const derivedRefs = collectUpstreamReferences(repoFiles, manifest.sourceDirectory);
  assert.deepEqual(
    manifest.upstreamSources,
    derivedRefs,
    `${packageName}: manifest.upstreamSources differs from tracked source receipts`,
  );
  const hasPkgCargo = manifest.buildInputs.some(
    (item) =>
      item.path.startsWith(`${manifest.sourceDirectory}/`) && item.path.endsWith("/Cargo.toml"),
  );
  const required = requiredUpstreamPayloads(derivedRefs, hasPkgCargo);
  const payloadShas = new Set(manifest.upstreamPayloads.map((item) => item.sha256));
  for (const req of required) {
    assert.ok(
      payloadShas.has(req.sha256),
      `${packageName}: corresponding source missing pinned upstream payload ${req.name} (${req.sha256})`,
    );
  }
}

function assertBuildInputCompleteness(
  entries: ReadonlyMap<string, Buffer>,
  manifest: CorrespondingSourceManifest,
  packageName: string,
  expectedArtifacts: readonly FileDigestRecord[],
): void {
  const inputPaths = new Set(manifest.buildInputs.map((item) => item.path));
  assert.ok(
    manifest.buildInputs.length > 0,
    `${packageName}: corresponding source has no build inputs`,
  );
  const pkgManifest = `${manifest.sourceDirectory}/package.json`;
  assert.ok(
    inputPaths.has(pkgManifest),
    `${packageName}: corresponding source missing package manifest ${pkgManifest}`,
  );
  const hasWasm = expectedArtifacts.some((item) => item.path.endsWith(".wasm"));
  if (hasWasm) {
    assert.ok(
      manifest.toolchain.wasiSdk,
      `${packageName}: corresponding source missing wasiSdk toolchain identity for Wasm artifact`,
    );
    for (const required of REQUIRED_WASM_BUILD_TOOLS) {
      assert.ok(
        inputPaths.has(required),
        `${packageName}: corresponding source missing required Wasm build input ${required}`,
      );
    }
  }
  if (packageReferencesProgramLocales(entries, manifest)) {
    for (const required of REQUIRED_LOCALE_FILES) {
      assert.ok(
        inputPaths.has(required),
        `${packageName}: corresponding source missing required locale build input ${required}`,
      );
    }
  }
  assertCargoWorkspaceCompleteness(entries, inputPaths, manifest, packageName);
  assertUpstreamCompleteness(entries, manifest, packageName);

  const patchPaths = new Map(manifest.patches.map((item) => [item.path, item]));
  for (const input of manifest.buildInputs) {
    if (input.path.startsWith(`${manifest.sourceDirectory}/`) && input.path.endsWith(".patch")) {
      assert.ok(
        patchPaths.has(input.path),
        `${packageName}: patch missing from manifest.patches: ${input.path}`,
      );
    }
  }
  for (const ref of manifest.upstreamSources) {
    if (!ref.patchPath) continue;
    const fullPatchPath = `${manifest.sourceDirectory}/${ref.patchPath}`;
    const patch = patchPaths.get(fullPatchPath);
    assert.ok(
      patch,
      `${packageName}: upstream patch missing from corresponding source: ${fullPatchPath}`,
    );
    if (ref.patchSha256) {
      assert.equal(
        patch.sha256,
        ref.patchSha256,
        `${packageName}: upstream patch hash mismatch: ${fullPatchPath}`,
      );
    }
  }
}

function verifyNestedCargoArchive(
  tarBytes: Buffer,
  dep: DependencyArchiveRecord,
  lockChecksums: ReadonlyMap<string, string>,
  packageName: string,
): void {
  const prefix = `${dep.name}-${dep.version}`;
  assert.equal(
    dep.path,
    `deps/cargo/${prefix}.tar.gz`,
    `${packageName}: unexpected Cargo archive path ${dep.path}`,
  );
  const files = readDeterministicTarGz(tarBytes, `${packageName} ${dep.path}`);
  assert.ok(files.size > 0, `${packageName}: empty nested Cargo archive ${dep.path}`);
  for (const path of files.keys()) {
    assert.ok(
      path.startsWith(`${prefix}/`),
      `${packageName}: Cargo archive ${dep.path} contains out-of-prefix entry ${path}`,
    );
  }
  const cargoTomlBytes = files.get(`${prefix}/Cargo.toml`);
  assert.ok(cargoTomlBytes, `${packageName}: nested Cargo archive ${dep.path} missing Cargo.toml`);
  const pkgSection =
    cargoTomlBytes.toString("utf8").match(/\[package\][\s\S]*?(?=\n\[|$)/)?.[0] ?? "";
  const parsedName = pkgSection.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
  const parsedVersion = pkgSection.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1];
  assert.equal(
    parsedName,
    dep.name,
    `${packageName}: nested Cargo.toml name mismatch in ${dep.path}`,
  );
  assert.equal(
    parsedVersion,
    dep.version,
    `${packageName}: nested Cargo.toml version mismatch in ${dep.path}`,
  );

  const checksumBytes = files.get(`${prefix}/.cargo-checksum.json`);
  assert.ok(
    checksumBytes,
    `${packageName}: nested Cargo archive ${dep.path} missing .cargo-checksum.json`,
  );
  const parsedChecksum: unknown = JSON.parse(checksumBytes.toString("utf8"));
  assert.ok(
    isRecord(parsedChecksum) && isRecord(parsedChecksum.files),
    `${packageName}: invalid .cargo-checksum.json in ${dep.path}`,
  );
  const recordedFiles = parsedChecksum.files as Record<string, unknown>;
  let checkedCount = 0;
  for (const [entryPath, entryBytes] of files) {
    const rel = entryPath.slice(prefix.length + 1);
    if (rel === ".cargo-checksum.json") continue;
    assert.equal(
      recordedFiles[rel],
      sha256(entryBytes),
      `${packageName}: .cargo-checksum.json mismatch for ${rel} in ${dep.path}`,
    );
    checkedCount++;
  }
  assert.equal(
    Object.keys(recordedFiles).length,
    checkedCount,
    `${packageName}: .cargo-checksum.json file count differs in ${dep.path}`,
  );
  if (dep.source.startsWith("registry+")) {
    const expectedLock = lockChecksums.get(prefix);
    assert.ok(expectedLock, `${packageName}: Cargo.lock missing checksum for ${prefix}`);
    assert.equal(
      parsedChecksum.package,
      expectedLock,
      `${packageName}: .cargo-checksum.json package hash differs from Cargo.lock for ${prefix}`,
    );
  } else if (dep.source.startsWith("git+")) {
    assert.equal(
      parsedChecksum.package,
      null,
      `${packageName}: git crate .cargo-checksum.json package must be null for ${prefix}`,
    );
  }
}

function verifyNestedNpmArchive(
  tarBytes: Buffer,
  dep: DependencyArchiveRecord,
  npmComponents: ReadonlyMap<string, SpdxComponentRecord>,
  packageName: string,
): void {
  const prefix = npmArchiveSlug(dep.name, dep.version);
  assert.equal(
    dep.path,
    `deps/npm/${prefix}.tar.gz`,
    `${packageName}: unexpected npm archive path ${dep.path}`,
  );
  const files = readDeterministicTarGz(tarBytes, `${packageName} ${dep.path}`);
  assert.ok(files.size > 0, `${packageName}: empty nested npm archive ${dep.path}`);
  for (const path of files.keys()) {
    assert.ok(
      path.startsWith(`${prefix}/`),
      `${packageName}: npm archive ${dep.path} contains out-of-prefix entry ${path}`,
    );
  }
  const pkgJsonBytes = files.get(`${prefix}/package.json`);
  assert.ok(pkgJsonBytes, `${packageName}: nested npm archive ${dep.path} missing package.json`);
  const parsed: unknown = JSON.parse(pkgJsonBytes.toString("utf8"));
  assert.ok(isRecord(parsed), `${packageName}: invalid package.json in ${dep.path}`);
  assert.equal(parsed.name, dep.name, `${packageName}: nested npm name mismatch in ${dep.path}`);
  assert.equal(
    parsed.version,
    dep.version,
    `${packageName}: nested npm version mismatch in ${dep.path}`,
  );
  extractNpmSpdx(parsed, `${packageName} ${dep.path}`);
  const component = npmComponents.get(`${dep.name}@${dep.version}`);
  if (!component) return;
  const refPrefix = `npm/${dep.name}-${dep.version}/`;
  for (const licenseRef of component.licenseTexts) {
    if (!licenseRef.path.startsWith(refPrefix)) continue;
    const relFile = licenseRef.path.slice(refPrefix.length);
    const fileBytes = files.get(`${prefix}/${relFile}`);
    assert.ok(
      fileBytes,
      `${packageName}: nested npm archive ${dep.path} missing license file ${relFile}`,
    );
    assert.equal(
      sha256(fileBytes),
      licenseRef.sha256,
      `${packageName}: nested npm license hash mismatch for ${relFile} in ${dep.path}`,
    );
  }
}

function assertLicenseAndDependencyCompleteness(
  entries: ReadonlyMap<string, Buffer>,
  manifest: CorrespondingSourceManifest,
  packageName: string,
  expectedSpdx: PackageSpdxClosure | undefined,
): void {
  const spdx = expectedSpdx ?? manifest.spdx;
  assert.ok(
    spdx && spdx.schema === "waffle-spdx-closure/1",
    `${packageName}: missing SPDX in source manifest`,
  );
  const licenseByPath = new Map(manifest.licenseFiles.map((item) => [item.path, item]));
  assert.ok(spdx.licenseTexts.length > 0, `${packageName}: SPDX closure has no license texts`);
  for (const text of spdx.licenseTexts) {
    const packed = licenseByPath.get(`licenses/${text.path}`);
    assert.ok(
      packed,
      `${packageName}: corresponding source missing license text licenses/${text.path}`,
    );
    assert.equal(
      packed.bytes,
      text.bytes,
      `${packageName}: corresponding source license size differs: ${text.path}`,
    );
    assert.equal(
      packed.sha256,
      text.sha256,
      `${packageName}: corresponding source license hash differs: ${text.path}`,
    );
  }

  const lockChecksums = new Map<string, string>();
  for (const lock of manifest.lockedDependencies.cargoLocks) {
    const lockBytes = entries.get(`repo/${lock.path}`);
    if (lockBytes) addLockFileChecksums(lockBytes.toString("utf8"), lockChecksums);
  }
  const npmComponents = new Map(
    spdx.components
      .filter((item) => item.role === "npm-dependency")
      .map((item) => [`${item.name}@${item.version}`, item]),
  );

  for (const dep of manifest.dependencyArchives) {
    const tarBytes = entries.get(dep.path);
    assert.ok(tarBytes, `${packageName}: missing nested dependency archive ${dep.path}`);
    if (dep.ecosystem === "cargo") {
      verifyNestedCargoArchive(tarBytes, dep, lockChecksums, packageName);
    } else {
      verifyNestedNpmArchive(tarBytes, dep, npmComponents, packageName);
    }
  }

  const depArchiveKeys = new Set(
    manifest.dependencyArchives.map((item) => `${item.ecosystem}:${item.name}@${item.version}`),
  );
  const externalCargo = spdx.components.filter(
    (item) => item.role === "cargo-dependency" && item.source !== null && item.source !== undefined,
  );
  if (externalCargo.length > 0) {
    assert.ok(
      manifest.lockedDependencies.cargoLocks.length > 0,
      `${packageName}: corresponding source missing Cargo.lock for Cargo dependencies`,
    );
    assert.ok(
      manifest.cargoVendorConfig,
      `${packageName}: corresponding source missing deps/cargo/config.toml`,
    );
    for (const crate of externalCargo) {
      assert.ok(
        depArchiveKeys.has(`cargo:${crate.name}@${crate.version}`),
        `${packageName}: corresponding source missing locked Cargo crate source ${crate.name}@${crate.version}`,
      );
    }
  }

  for (const pkg of npmComponents.values()) {
    assert.ok(
      depArchiveKeys.has(`npm:${pkg.name}@${pkg.version}`),
      `${packageName}: corresponding source missing npm dependency source ${pkg.name}@${pkg.version}`,
    );
  }
}

function assertGitTreeCompleteness(
  entries: ReadonlyMap<string, Buffer>,
  manifest: CorrespondingSourceManifest,
  receipt: CorrespondingSourceReceipt,
  packageName: string,
  verifyContext: VerifySourceContext,
): void {
  const repoRoot = verifyContext.repoRoot;
  if (!repoRoot) return;
  const sourceDirectory = verifyContext.sourceDirectory ?? manifest.sourceDirectory;
  assert.equal(
    manifest.sourceDirectory,
    sourceDirectory,
    `${packageName}: sourceDirectory differs`,
  );
  const actualTree = gitText(repoRoot, ["rev-parse", `${receipt.sourceCommit}:${sourceDirectory}`]);
  assert.equal(
    receipt.sourceTree,
    actualTree,
    `${packageName}: sourceTree differs from git commit`,
  );
  const pkgFiles = listTrackedFiles(repoRoot, receipt.sourceCommit, [sourceDirectory]);
  const hasPkgCargo = pkgFiles.some((item) => item.path.endsWith("/Cargo.toml"));
  const workspacePaths = rootCargoWorkspaceSharedPaths(
    repoRoot,
    receipt.sourceCommit,
    sourceDirectory,
  );
  const expectedShared = listTrackedFiles(
    repoRoot,
    receipt.sourceCommit,
    sharedBuildPaths(hasPkgCargo).concat(workspacePaths),
  );
  const byPath = new Map(manifest.buildInputs.map((item) => [item.path, item]));
  for (const tracked of pkgFiles.concat(expectedShared)) {
    const recorded = byPath.get(tracked.path);
    assert.ok(
      recorded,
      `${packageName}: corresponding source omits tracked file ${tracked.path} at ${receipt.sourceCommit}`,
    );
    const expectedBytes = gitShowBytes(repoRoot, `${receipt.sourceCommit}:${tracked.path}`);
    assert.equal(
      recorded.bytes,
      expectedBytes.length,
      `${packageName}: tracked size differs: ${tracked.path}`,
    );
    assert.equal(
      recorded.sha256,
      sha256(expectedBytes),
      `${packageName}: tracked hash differs: ${tracked.path}`,
    );
    const extractedBytes = entries.get(`repo/${tracked.path}`);
    assert.ok(
      extractedBytes && extractedBytes.equals(expectedBytes),
      `${packageName}: extracted bytes differ: ${tracked.path}`,
    );
  }
}

function verifyParsedCorrespondingSource(
  entries: ReadonlyMap<string, Buffer>,
  packageName: string,
  receipt: CorrespondingSourceReceipt,
  expectedArtifacts: readonly FileDigestRecord[],
  expectedSpdx: PackageSpdxClosure | undefined,
  verifyContext: VerifySourceContext | undefined,
): CorrespondingSourceManifest {
  const manifestBytes = entries.get("source-manifest.json");
  assert.ok(
    manifestBytes !== undefined,
    `${packageName}: corresponding source missing source-manifest.json`,
  );
  assert.equal(
    sha256(manifestBytes),
    receipt.manifestSha256,
    `${packageName}: source-manifest.json hash differs`,
  );
  const manifest = JSON.parse(manifestBytes.toString("utf8")) as CorrespondingSourceManifest;
  assert.equal(manifest.schema, "waffle-corresponding-source/1");
  assert.equal(
    manifest.packageName,
    packageName,
    `${packageName}: source manifest package differs`,
  );
  assert.equal(
    manifest.sourceCommit,
    receipt.sourceCommit,
    `${packageName}: source commit differs`,
  );
  assert.equal(manifest.sourceTree, receipt.sourceTree, `${packageName}: source tree differs`);
  const sortedExpected = expectedArtifacts.toSorted((a, b) => lexCompare(a.path, b.path));
  assert.deepEqual(
    manifest.artifacts,
    sortedExpected,
    `${packageName}: corresponding source artifact bindings differ`,
  );
  assert.deepEqual(
    receipt.artifacts.toSorted((a, b) => lexCompare(a.path, b.path)),
    sortedExpected,
    `${packageName}: source receipt artifact bindings differ`,
  );
  if (expectedSpdx !== undefined) {
    assert.deepEqual(
      manifest.spdx,
      expectedSpdx,
      `${packageName}: corresponding source SPDX closure differs`,
    );
  }

  const accounted = new Set<string>(["source-manifest.json"]);
  for (const input of manifest.buildInputs) {
    const archiveEntry = `repo/${input.path}`;
    assertTarEntryRecord(entries, archiveEntry, input, packageName);
    accounted.add(archiveEntry);
  }
  for (const patch of manifest.patches) {
    assertTarEntryRecord(entries, `repo/${patch.path}`, patch, `${packageName} patch`);
  }
  for (const license of manifest.licenseFiles) {
    assertTarEntryRecord(entries, license.path, license, `${packageName} license`);
    accounted.add(license.path);
  }
  for (const dep of manifest.dependencyArchives ?? []) {
    assertTarEntryRecord(entries, dep.path, dep, `${packageName} dependency`);
    accounted.add(dep.path);
  }
  if (manifest.cargoVendorConfig) {
    assertTarEntryRecord(
      entries,
      manifest.cargoVendorConfig.path,
      manifest.cargoVendorConfig,
      `${packageName} cargo vendor config`,
    );
    accounted.add(manifest.cargoVendorConfig.path);
  }
  if (manifest.transformerReceipt) {
    assertTarEntryRecord(
      entries,
      manifest.transformerReceipt.path,
      manifest.transformerReceipt,
      `${packageName} transformer receipt`,
    );
    accounted.add(manifest.transformerReceipt.path);
  }
  for (const payload of manifest.upstreamPayloads) {
    assertTarEntryRecord(entries, payload.path, payload, `${packageName} upstream`);
    accounted.add(payload.path);
  }
  const actualFiles = Array.from(entries.keys()).sort(lexCompare);
  const expectedFiles = Array.from(accounted).sort(lexCompare);
  assert.deepEqual(
    actualFiles,
    expectedFiles,
    `${packageName}: corresponding source contains unaccounted files`,
  );

  assertBuildInputCompleteness(entries, manifest, packageName, sortedExpected);
  assertLicenseAndDependencyCompleteness(entries, manifest, packageName, expectedSpdx);
  if (verifyContext) {
    assertGitTreeCompleteness(entries, manifest, receipt, packageName, verifyContext);
  }
  return manifest;
}

export function verifyCorrespondingSourceBytes(
  archiveBytes: Uint8Array,
  packageName: string,
  receipt: CorrespondingSourceReceipt,
  expectedArtifacts: readonly FileDigestRecord[],
  expectedSpdx?: PackageSpdxClosure,
  verifyContext?: VerifySourceContext,
): CorrespondingSourceManifest {
  assert.equal(
    receipt.schema,
    "waffle-corresponding-source/1",
    `${packageName}: invalid source schema`,
  );
  assertContentAddressedSourceFilename(packageName, receipt.filename, receipt.sha256);
  assert.equal(
    archiveBytes.byteLength,
    receipt.bytes,
    `${packageName}: corresponding source size differs`,
  );
  assert.equal(
    sha256(archiveBytes),
    receipt.sha256,
    `${packageName}: corresponding source SHA-256 differs`,
  );
  const entries = readDeterministicTarGz(archiveBytes, `${packageName} ${receipt.filename}`);
  return verifyParsedCorrespondingSource(
    entries,
    packageName,
    receipt,
    expectedArtifacts,
    expectedSpdx,
    verifyContext,
  );
}

export function verifyCorrespondingSourceArchive(
  archivePath: string,
  packageName: string,
  receipt: CorrespondingSourceReceipt,
  expectedArtifacts: readonly FileDigestRecord[],
  expectedSpdx?: PackageSpdxClosure,
  verifyContext?: VerifySourceContext,
): CorrespondingSourceManifest {
  assert.ok(
    existsSync(archivePath),
    `${packageName}: missing corresponding source archive ${archivePath}`,
  );
  return verifyCorrespondingSourceBytes(
    readFileSync(archivePath),
    packageName,
    receipt,
    expectedArtifacts,
    expectedSpdx,
    verifyContext,
  );
}

export function formatSourceSums(
  sources: readonly { readonly filename: string; readonly sha256: string }[],
): string {
  return sources.map((item) => `${item.sha256}  ${item.filename}\n`).join("");
}

function hydrateCargoVendorDir(
  destination: string,
  repoRoot: string,
  manifest: CorrespondingSourceManifest,
): void {
  if (!manifest.cargoVendorConfig) return;
  const cargoDir = resolve(repoRoot, ".cargo");
  const vendorDir = resolve(cargoDir, "vendor");
  mkdirSync(vendorDir, { recursive: true });
  writeFileSync(
    resolve(cargoDir, "config.toml"),
    readFileSync(resolve(destination, manifest.cargoVendorConfig.path)),
  );
  for (const dep of manifest.dependencyArchives) {
    if (dep.ecosystem !== "cargo") continue;
    execFileSync("tar", ["-xzf", resolve(destination, dep.path), "-C", vendorDir], {
      timeout: localCommandTimeoutMs,
    });
  }
}

/**
 * Extracts a verified corresponding-source archive into an isolated directory and hydrates
 * vendored Cargo sources + offline `.cargo/config.toml` so an offline rebuild runs with zero
 * network access and an empty CARGO_HOME.
 */
export function prepareExtractedOfflineBuild(
  archivePath: string,
  packageName: string,
  receipt: CorrespondingSourceReceipt,
  expectedArtifacts: readonly FileDigestRecord[],
  destination: string,
  verifyContext?: VerifySourceContext,
): {
  readonly repoRoot: string;
  readonly upstreamRoot: string;
  readonly manifest: CorrespondingSourceManifest;
} {
  const manifest = verifyCorrespondingSourceArchive(
    archivePath,
    packageName,
    receipt,
    expectedArtifacts,
    undefined,
    verifyContext,
  );
  mkdirSync(destination, { recursive: true });
  execFileSync("tar", ["-xzf", archivePath, "-C", destination], { timeout: localCommandTimeoutMs });
  const repoRoot = resolve(destination, "repo");
  hydrateCargoVendorDir(destination, repoRoot, manifest);
  return { repoRoot, upstreamRoot: resolve(destination, "upstream"), manifest };
}

/**
 * Extracts a verified corresponding-source archive into an isolated scratch directory,
 * runs an independent reconstruction callback using only extracted files, and verifies
 * that every reconstructed artifact matches the exact hash bound in source-manifest.json.
 */
export function reconstructFromSourceArchive(
  archivePath: string,
  packageName: string,
  receipt: CorrespondingSourceReceipt,
  expectedArtifacts: readonly FileDigestRecord[],
  reconstruct: (
    extractedRoot: string,
    manifest: CorrespondingSourceManifest,
  ) => Record<string, Uint8Array>,
  verifyContext?: VerifySourceContext,
): void {
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-source-reconstruct-"));
  try {
    const { manifest } = prepareExtractedOfflineBuild(
      archivePath,
      packageName,
      receipt,
      expectedArtifacts,
      scratch,
      verifyContext,
    );
    const outputs = reconstruct(scratch, manifest);
    const bound = new Map(manifest.artifacts.map((item) => [item.path, item]));
    const keys = Object.keys(outputs).sort(lexCompare);
    assert.ok(keys.length > 0, `${packageName}: reconstruction produced no outputs`);
    for (const path of keys) {
      const target = bound.get(path);
      assert.ok(
        target,
        `${packageName}: reconstructed output is not bound in source manifest: ${path}`,
      );
      const actual = outputs[path]!;
      assert.equal(
        actual.byteLength,
        target.bytes,
        `${packageName}: reconstructed size differs for ${path}`,
      );
      assert.equal(
        sha256(actual),
        target.sha256,
        `${packageName}: reconstructed hash differs for ${path}`,
      );
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
