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
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { transformationSourceIdentity } from "./program-derivation.ts";
import {
  resolveFamilyCargoGraphs,
  resolveFamilyNpmPackages,
  type PackageSpdxClosure,
} from "./program-license-closure.ts";
import {
  programOptimizationEnvironment,
  programOptimizationFlags,
  programOptimizationPolicy,
  programOptimizer,
} from "./program-optimize.ts";

const localCommandTimeoutMs = 60_000;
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

// Process-local cache of deterministic packed external crate/npm source tarballs keyed by directory.
const dependencyTarCache = new Map<string, Buffer>();
const fullCargoMetadataCache = new Map<string, unknown>();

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

function lockUpstreamReference(
  fileBytes: ReadonlyMap<string, Buffer>,
  sourceDirectory: string,
): UpstreamSourceReference | undefined {
  const lock = parseJsonEntry(fileBytes, sourceDirectory, "sources.lock.json");
  if (!lock || !isRecord(lock.upstream)) return undefined;
  const up = lock.upstream;
  const patch = isRecord(lock.patch) ? lock.patch : undefined;
  return {
    id: firstString(up.name) ?? `${sourceDirectory}:sources.lock`,
    repository: firstString(up.repository),
    revision: firstString(up.revision),
    version: firstString(up.version),
    archiveUrl: firstString(up.archive),
    archiveSha256: firstString(up.archiveSha256),
    license: firstString(up.license),
    patchPath: firstString(patch?.path),
    patchSha256: firstString(patch?.sha256),
  };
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
  return {
    id: `${sourceDirectory}:build-recipe`,
    repository: firstString(up?.repository, recipe.upstream),
    revision: firstString(up?.revision, recipe.revision),
    archiveSha256: firstString(recipe.archiveSha256),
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
    const repository = firstString(parsed.repository);
    const revision = firstString(parsed.revision, parsed.peeled_commit);
    const archiveUrl = firstString(parsed.archive, parsed.archive_url);
    const archiveSha256 = firstString(parsed.archiveSha256, parsed.archive_sha256);
    if (!repository && !revision && !archiveSha256) continue;
    refs.push({
      id: path.slice(sourceDirectory.length + 1),
      repository,
      revision,
      version: firstString(parsed.version),
      archiveUrl,
      archiveSha256,
    });
  }
  return refs;
}

function collectUpstreamReferences(
  fileBytes: ReadonlyMap<string, Buffer>,
  sourceDirectory: string,
): UpstreamSourceReference[] {
  const refs: UpstreamSourceReference[] = [];
  const lockRef = lockUpstreamReference(fileBytes, sourceDirectory);
  if (lockRef) refs.push(lockRef);
  const recipeRef = recipeUpstreamReference(fileBytes, sourceDirectory);
  if (recipeRef) refs.push(recipeRef);
  refs.push(...provenanceUpstreamReferences(fileBytes, sourceDirectory));
  return refs.sort((a, b) => lexCompare(a.id, b.id));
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

function addLockFileChecksums(lockPath: string, checksums: Map<string, string>): void {
  const blocks = readFileSync(lockPath, "utf8")
    .split(/^\[\[package\]\]\s*$/m)
    .slice(1);
  for (const block of blocks) {
    const name = block.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
    const version = block.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1];
    const checksum = block.match(/^\s*checksum\s*=\s*"([a-f0-9]{64})"/m)?.[1];
    if (name && version && checksum) checksums.set(`${name}-${version}`, checksum);
  }
}

function parseCargoLockChecksums(lockPaths: readonly string[]): Map<string, string> {
  const checksums = new Map<string, string>();
  for (const lockPath of lockPaths) addLockFileChecksums(lockPath, checksums);
  return checksums;
}

function buildCargoChecksumBytes(
  entries: readonly TarEntry[],
  prefixInTar: string,
  packageChecksum: string | null,
): Buffer {
  const files: Record<string, string> = {};
  const prefix = `${prefixInTar}/`;
  for (const entry of entries) {
    const rel = entry.path.startsWith(prefix) ? entry.path.slice(prefix.length) : entry.path;
    if (rel === ".cargo-checksum.json") continue;
    files[rel] = sha256(entry.bytes);
  }
  return Buffer.from(JSON.stringify({ files, package: packageChecksum }), "utf8");
}

function packExternalDirectory(
  directory: string,
  prefixInTar: string,
  ensureCargoChecksum: boolean,
  cargoPackageChecksum?: string | null,
): Buffer {
  const key = `${resolve(directory)}|${prefixInTar}|${ensureCargoChecksum}|${cargoPackageChecksum ?? ""}`;
  const cached = dependencyTarCache.get(key);
  if (cached) return cached;
  const skip = new Set([".git", "node_modules", "target"]);
  const entries = collectDirectoryTarEntries(directory, prefixInTar, skip).filter(
    (item) => !ensureCargoChecksum || item.path !== `${prefixInTar}/.cargo-checksum.json`,
  );
  if (ensureCargoChecksum) {
    entries.push({
      path: `${prefixInTar}/.cargo-checksum.json`,
      bytes: buildCargoChecksumBytes(entries, prefixInTar, cargoPackageChecksum ?? null),
      mode: 0o644,
    });
  }
  const packed = createDeterministicTarGz(entries);
  dependencyTarCache.set(key, packed);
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

function formatCargoVendorConfig(gitSources: ReadonlySet<string>): string {
  const lines = [
    "[net]",
    "offline = true",
    "",
    "[source.crates-io]",
    'replace-with = "vendored-sources"',
    "",
  ];
  for (const source of Array.from(gitSources).sort(lexCompare)) {
    const raw = source.slice(4);
    const [withoutHash, rev] = raw.split("#");
    const [urlPart, query] = (withoutHash ?? "").split("?");
    const params = new URLSearchParams(query ?? "");
    const gitRev = params.get("rev") ?? rev;
    lines.push(`[source."${source}"]`);
    lines.push(`git = "${urlPart}"`);
    if (gitRev) lines.push(`rev = "${gitRev}"`);
    lines.push('replace-with = "vendored-sources"');
    lines.push("");
  }
  lines.push("[source.vendored-sources]");
  lines.push('directory = ".cargo/vendor"');
  lines.push("");
  return lines.join("\n");
}

interface ExternalCargoCrate {
  readonly name: string;
  readonly version: string;
  readonly source: string;
  readonly dir: string;
}

function addExternalCratesFromMetadata(
  fullMeta: unknown,
  externalCrates: Map<string, ExternalCargoCrate>,
  gitSources: Set<string>,
): void {
  assert.ok(isRecord(fullMeta) && Array.isArray(fullMeta.packages), "Invalid Cargo metadata");
  for (const rawPkg of fullMeta.packages) {
    if (!isRecord(rawPkg) || typeof rawPkg.source !== "string") continue;
    if (typeof rawPkg.name !== "string" || typeof rawPkg.version !== "string") continue;
    if (typeof rawPkg.manifest_path !== "string") continue;
    const key = `${rawPkg.name}-${rawPkg.version}`;
    externalCrates.set(key, {
      name: rawPkg.name,
      version: rawPkg.version,
      source: rawPkg.source,
      dir: dirname(rawPkg.manifest_path),
    });
    if (rawPkg.source.startsWith("git+")) gitSources.add(rawPkg.source);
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

  const externalCrates = new Map<string, ExternalCargoCrate>();
  const gitSources = new Set<string>();
  for (const entry of manifests) {
    const fullMeta = readFullCargoMetadata(options.repoRoot, entry.manifestPath);
    addExternalCratesFromMetadata(fullMeta, externalCrates, gitSources);
  }

  const lockChecksums = parseCargoLockChecksums(manifests.map((item) => item.lockPath));
  const records: DependencyArchiveRecord[] = [];
  const entries: TarEntry[] = [];
  for (const key of Array.from(externalCrates.keys()).sort(lexCompare)) {
    const crate = externalCrates.get(key)!;
    const pkgChecksum = crate.source.startsWith("registry+")
      ? (lockChecksums.get(key) ?? null)
      : null;
    if (crate.source.startsWith("registry+")) {
      assert.ok(
        pkgChecksum,
        `${options.packageName}: missing Cargo.lock checksum for registry crate ${key}`,
      );
    }
    const bytes = packExternalDirectory(crate.dir, key, true, pkgChecksum);
    const archivePath = `deps/cargo/${key}.tar.gz`;
    records.push({
      ecosystem: "cargo",
      name: crate.name,
      version: crate.version,
      source: crate.source,
      path: archivePath,
      bytes: bytes.length,
      sha256: sha256(bytes),
    });
    entries.push({ path: archivePath, bytes, mode: 0o644 });
  }
  const configBytes = Buffer.from(formatCargoVendorConfig(gitSources), "utf8");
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
    const bytes = packExternalDirectory(pkg.directory, slug, false);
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

function readUpstreamPayloads(inputs: readonly UpstreamPayloadInput[] | undefined): {
  readonly records: UpstreamPayloadRecord[];
  readonly entries: TarEntry[];
} {
  if (!inputs?.length) return { records: [], entries: [] };
  const records: UpstreamPayloadRecord[] = [];
  const entries: TarEntry[] = [];
  for (const input of inputs) {
    assert.ok(
      input.name.length > 0 && !input.name.includes("..") && !input.name.startsWith("/"),
      `Unsafe upstream payload name: ${input.name}`,
    );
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
  const hasCargo = pkgFiles.some((item) => item.path.endsWith("Cargo.toml"));
  const sharedFiles = listTrackedFiles(
    options.repoRoot,
    options.sourceCommit,
    sharedBuildPaths(hasCargo),
  );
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

  let transformerReceipt: FileDigestRecord | null = null;
  if (fileBytes.has("tools/program-derivation.ts")) {
    const fallbackIdentity = transformationSourceIdentity();
    const buildToolsBytes = fileBytes.get("tools/program-build-tools.ts");
    const optimizerBytes = fileBytes.get("tools/program-optimize.ts");
    const transformerIdentity = {
      commit: options.sourceCommit,
      buildToolsSha256: buildToolsBytes
        ? sha256(buildToolsBytes)
        : fallbackIdentity.buildToolsSha256,
      optimizerSourceSha256: optimizerBytes
        ? sha256(optimizerBytes)
        : fallbackIdentity.optimizerSourceSha256,
    };
    const transformerBytes = Buffer.from(
      `${JSON.stringify(transformerIdentity, null, 2)}\n`,
      "utf8",
    );
    const transformerPath = "repo/tools/program-transformer.json";
    transformerReceipt = {
      path: transformerPath,
      bytes: transformerBytes.length,
      sha256: sha256(transformerBytes),
    };
    tarEntries.push({ path: transformerPath, bytes: transformerBytes, mode: 0o644 });
  }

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

  const upstream = readUpstreamPayloads(options.upstreamPayloads);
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
    upstreamSources: collectUpstreamReferences(fileBytes, options.sourceDirectory),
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
    transformerReceipt,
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

function listExtractedFiles(root: string, prefix = ""): string[] {
  const entries = readdirSync(resolve(root, prefix), { withFileTypes: true }).toSorted((a, b) =>
    lexCompare(a.name, b.name),
  );
  const files: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...listExtractedFiles(root, rel));
      continue;
    }
    assert.ok(entry.isFile(), `Corresponding source archive contains non-regular entry: ${rel}`);
    files.push(rel);
  }
  return files;
}

function assertExtractedRecord(
  root: string,
  archivePath: string,
  expected: FileDigestRecord,
  label: string,
): void {
  const full = resolve(root, archivePath);
  assert.ok(
    full.startsWith(resolve(root) + sep),
    `${label}: archive path escapes root: ${archivePath}`,
  );
  assert.ok(existsSync(full) && lstatSync(full).isFile(), `${label}: missing file ${archivePath}`);
  const bytes = readFileSync(full);
  assert.equal(bytes.length, expected.bytes, `${label}: size differs for ${archivePath}`);
  assert.equal(sha256(bytes), expected.sha256, `${label}: hash differs for ${archivePath}`);
}

function packageReferencesProgramLocales(
  extracted: string,
  manifest: CorrespondingSourceManifest,
): boolean {
  const prefix = `${manifest.sourceDirectory}/`;
  for (const input of manifest.buildInputs) {
    if (!input.path.startsWith(prefix) || !input.path.endsWith(".ts")) continue;
    const text = readFileSync(resolve(extracted, `repo/${input.path}`), "utf8");
    if (text.includes("tools/program-locales/")) return true;
  }
  return false;
}

function assertBuildInputCompleteness(
  extracted: string,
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
  if (packageReferencesProgramLocales(extracted, manifest)) {
    for (const required of REQUIRED_LOCALE_FILES) {
      assert.ok(
        inputPaths.has(required),
        `${packageName}: corresponding source missing required locale build input ${required}`,
      );
    }
  }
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

function assertLicenseAndDependencyCompleteness(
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

  const npmComponents = spdx.components.filter((item) => item.role === "npm-dependency");
  for (const pkg of npmComponents) {
    assert.ok(
      depArchiveKeys.has(`npm:${pkg.name}@${pkg.version}`),
      `${packageName}: corresponding source missing npm dependency source ${pkg.name}@${pkg.version}`,
    );
  }
}

function assertGitTreeCompleteness(
  extracted: string,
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
  const hasCargo = pkgFiles.some((item) => item.path.endsWith("Cargo.toml"));
  const expectedShared = listTrackedFiles(
    repoRoot,
    receipt.sourceCommit,
    sharedBuildPaths(hasCargo),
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
    const extractedBytes = readFileSync(resolve(extracted, `repo/${tracked.path}`));
    assert.ok(
      extractedBytes.equals(expectedBytes),
      `${packageName}: extracted bytes differ: ${tracked.path}`,
    );
  }
}

function verifyExtractedCorrespondingSource(
  extracted: string,
  packageName: string,
  receipt: CorrespondingSourceReceipt,
  expectedArtifacts: readonly FileDigestRecord[],
  expectedSpdx: PackageSpdxClosure | undefined,
  verifyContext: VerifySourceContext | undefined,
): CorrespondingSourceManifest {
  const manifestPath = resolve(extracted, "source-manifest.json");
  assert.ok(
    existsSync(manifestPath),
    `${packageName}: corresponding source missing source-manifest.json`,
  );
  const manifestBytes = readFileSync(manifestPath);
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
    assertExtractedRecord(extracted, archiveEntry, input, packageName);
    accounted.add(archiveEntry);
  }
  for (const patch of manifest.patches) {
    assertExtractedRecord(extracted, `repo/${patch.path}`, patch, `${packageName} patch`);
  }
  for (const license of manifest.licenseFiles) {
    assertExtractedRecord(extracted, license.path, license, `${packageName} license`);
    accounted.add(license.path);
  }
  for (const dep of manifest.dependencyArchives ?? []) {
    assertExtractedRecord(extracted, dep.path, dep, `${packageName} dependency`);
    accounted.add(dep.path);
  }
  if (manifest.cargoVendorConfig) {
    assertExtractedRecord(
      extracted,
      manifest.cargoVendorConfig.path,
      manifest.cargoVendorConfig,
      `${packageName} cargo vendor config`,
    );
    accounted.add(manifest.cargoVendorConfig.path);
  }
  if (manifest.transformerReceipt) {
    assertExtractedRecord(
      extracted,
      manifest.transformerReceipt.path,
      manifest.transformerReceipt,
      `${packageName} transformer receipt`,
    );
    accounted.add(manifest.transformerReceipt.path);
  }
  for (const payload of manifest.upstreamPayloads) {
    assertExtractedRecord(extracted, payload.path, payload, `${packageName} upstream`);
    accounted.add(payload.path);
  }
  const actualFiles = listExtractedFiles(extracted).sort(lexCompare);
  const expectedFiles = Array.from(accounted).sort(lexCompare);
  assert.deepEqual(
    actualFiles,
    expectedFiles,
    `${packageName}: corresponding source contains unaccounted files`,
  );

  assertBuildInputCompleteness(extracted, manifest, packageName, sortedExpected);
  assertLicenseAndDependencyCompleteness(manifest, packageName, expectedSpdx);
  if (verifyContext) {
    assertGitTreeCompleteness(extracted, manifest, receipt, packageName, verifyContext);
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
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-source-readback-"));
  try {
    const archivePath = resolve(scratch, receipt.filename);
    const extracted = resolve(scratch, "extracted");
    writeFileSync(archivePath, archiveBytes);
    mkdirSync(extracted, { recursive: true });
    execFileSync("tar", ["-xzf", archivePath, "-C", extracted], { timeout: localCommandTimeoutMs });
    return verifyExtractedCorrespondingSource(
      extracted,
      packageName,
      receipt,
      expectedArtifacts,
      expectedSpdx,
      verifyContext,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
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

/**
 * Extracts a verified corresponding-source archive into an isolated directory and hydrates
 * vendored Cargo sources + offline `.cargo/config.toml` so an offline rebuild runs with zero
 * network access and an empty CARGO_HOME.
 */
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

export function prepareExtractedOfflineBuild(
  archivePath: string,
  packageName: string,
  receipt: CorrespondingSourceReceipt,
  expectedArtifacts: readonly FileDigestRecord[],
  destination: string,
  verifyContext?: VerifySourceContext,
): { readonly repoRoot: string; readonly manifest: CorrespondingSourceManifest } {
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
  return { repoRoot, manifest };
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
