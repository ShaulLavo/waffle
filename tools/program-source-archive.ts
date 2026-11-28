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
import { basename, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { transformationSourceIdentity } from "./program-derivation.ts";
import {
  programOptimizationEnvironment,
  programOptimizationFlags,
  programOptimizationPolicy,
  programOptimizer,
} from "./program-optimize.ts";
import type { PackageSpdxClosure } from "./program-license-closure.ts";

const localCommandTimeoutMs = 60_000;

export interface FileDigestRecord {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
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
      readonly declaredSpdx: string;
      readonly selectedBranches: string[];
    }[];
  };
  readonly patches: FileDigestRecord[];
  readonly buildInputs: FileDigestRecord[];
  readonly licenseFiles: FileDigestRecord[];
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
  readonly spdx: PackageSpdxClosure;
  readonly artifacts: readonly FileDigestRecord[];
  readonly destinationDir: string;
  readonly assetBase: string;
  readonly upstreamPayloads?: readonly UpstreamPayloadInput[];
}

interface TarEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly mode: number;
}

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
  // Zero gzip header mtime (bytes 4..7) and fix OS byte (byte 9 = 3 Unix) for reproducibility.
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
): {
  readonly path: string;
  readonly mode: number;
}[] {
  const found = new Map<string, number>();
  for (const target of paths) {
    const output = gitText(root, ["ls-tree", "-r", commit, "--", target]);
    if (!output) continue;
    for (const line of output.split("\n")) {
      if (!line) continue;
      const tab = line.indexOf("\t");
      assert.ok(tab > 0, `Unexpected git ls-tree line: ${line}`);
      const meta = line.slice(0, tab).split(" ");
      const modeText = meta[0] ?? "";
      const type = meta[1] ?? "";
      if (type !== "blob") continue;
      const filePath = line.slice(tab + 1);
      const mode = modeText === "100755" ? 0o755 : 0o644;
      found.set(filePath, mode);
    }
  }
  return Array.from(found, ([path, mode]) => ({ path, mode })).sort((a, b) =>
    lexCompare(a.path, b.path),
  );
}

function sharedBuildPaths(hasCargo: boolean): string[] {
  const shared = [
    "Cargo.toml",
    "Cargo.lock",
    "rust-toolchain.toml",
    "bun.lock",
    "tools/program-build-tools.ts",
    "tools/program-optimize.ts",
    "tools/program-derivation.ts",
    "tools/program-symbols.ts",
    "tools/program-package.ts",
    "tools/program-notices.ts",
    "tools/program-spdx.ts",
    "tools/program-license-closure.ts",
    "tools/program-source-archive.ts",
    "tools/licenses",
    "packages/waffle/scripts/build-wasi-libc.sh",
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
          declaredSpdx: item.declaredSpdx,
          selectedBranches: item.selectedBranches,
        })),
    },
    patches,
    buildInputs,
    licenseFiles,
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

export function verifyCorrespondingSourceBytes(
  archiveBytes: Uint8Array,
  packageName: string,
  receipt: CorrespondingSourceReceipt,
  expectedArtifacts: readonly FileDigestRecord[],
  expectedSpdx?: PackageSpdxClosure,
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
    return manifest;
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
  );
}

export function formatSourceSums(
  sources: readonly { readonly filename: string; readonly sha256: string }[],
): string {
  return sources.map((item) => `${item.sha256}  ${item.filename}\n`).join("");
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
): void {
  const manifest = verifyCorrespondingSourceArchive(
    archivePath,
    packageName,
    receipt,
    expectedArtifacts,
  );
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-source-reconstruct-"));
  try {
    execFileSync("tar", ["-xzf", archivePath, "-C", scratch], { timeout: localCommandTimeoutMs });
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
