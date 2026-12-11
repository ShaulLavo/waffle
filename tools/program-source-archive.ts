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
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, posix, relative, resolve, sep } from "node:path";
import { releaseDownload } from "./ci-release-download.ts";
import { wasiLibcBuildInputs } from "./program-build-tools.ts";
import {
  assertInternalRelativeSymlink,
  createDeterministicTarGz,
  readDeterministicTarGz,
  readDeterministicTarGzEntries,
  readUpstreamTarGzRootFile,
  type ParsedTarArchive,
  type TarEntry,
} from "./tar-gz.ts";
import { DEFAULT_WASI_TARGET, parseWasiLibcPin } from "./wasi-libc-install.ts";
export {
  createDeterministicTarGz,
  readDeterministicTarGz,
  readDeterministicTarGzEntries,
  type ParsedTarArchive,
  type TarEntry,
};
import { transformationSourceIdentity } from "./program-derivation.ts";
import {
  assertUniqueSpdxComponents,
  cargoManifestBinNamesFromFiles,
  cargoManifestLocalSourceRefs,
  cargoManifestLocalSourceRefsFromText,
  detectPreparedCargoWorkspacesFromTexts,
  extractNpmSpdx,
  inSourceArchive,
  licenseMarkers,
  resolveFamilyCargoGraphs,
  resolveSourceNpmPackages,
  SCRIPT_FILE,
  type LocalSourceReference,
  type PackageSpdxClosure,
  type ResolvedCargoManifest,
  type SpdxComponentRecord,
} from "./program-license-closure.ts";
import { evaluateSpdxExpression } from "./program-spdx.ts";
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

export const REQUIRED_WASM_BUILD_TOOLS = [
  "tools/tar-gz.ts",
  "tools/ci-release-download.ts",
  "tools/wasi-libc-install.ts",
  "tools/program-build-tools.ts",
  "tools/program-fork-verifier.ts",
  "tools/program-fork-wasm.ts",
  "tools/program-optimize.ts",
  "tools/program-derivation.ts",
  "tools/program-symbols.ts",
  "packages/waffle/package.json",
].concat(Array.from(wasiLibcBuildInputs, (path) => `packages/waffle/${path}`));

/** `from "./x.ts"`, `import "./x.ts"` and the literal dynamic form `import("./x.ts")`. */
const TOOL_SIBLING_IMPORT = /\b(?:from|import)\s*\(?\s*["']\.\/([\w.-]+\.ts)["']/g;
/** A dynamic import whose specifier is not a string literal cannot be followed statically. */
const NON_LITERAL_DYNAMIC_IMPORT = /\bimport\s*\(\s*(?!["'])/;

/**
 * The sibling tools that `paths` import, transitively. An archive must carry exactly what its own
 * tools load: a tool that predates a shared module never imported it, so a release archived before
 * that module existed stays valid, while a newer archive that drops it is rejected.
 */
export function importedToolPaths(
  paths: readonly string[],
  read: (path: string) => Uint8Array | undefined,
): string[] {
  const seen = new Set<string>(paths);
  const imported: string[] = [];
  const pending = Array.from(paths);
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    const bytes = path.startsWith("tools/") ? read(path) : undefined;
    if (!bytes) continue;
    const source = Buffer.from(bytes).toString("utf8");
    assert.ok(
      !NON_LITERAL_DYNAMIC_IMPORT.test(source),
      `${path}: non-literal dynamic import; the archive's required tools cannot be derived`,
    );
    for (const match of source.matchAll(TOOL_SIBLING_IMPORT)) {
      const sibling = `tools/${match[1]}`;
      if (seen.has(sibling)) continue;
      seen.add(sibling);
      imported.push(sibling);
      pending.push(sibling);
    }
  }
  return imported;
}

/** The Wasm build tools of the checkout at `repoRoot`: the required list plus what those tools import. */
export function wasmBuildToolsAt(repoRoot: string): string[] {
  const read = (path: string) => readFileSync(resolve(repoRoot, path));
  return REQUIRED_WASM_BUILD_TOOLS.concat(importedToolPaths(REQUIRED_WASM_BUILD_TOOLS, read));
}

/**
 * The first-party preparing step. A family whose build imports it runs the native wafflify CLI on
 * every staged program, so its archive carries the step, the runtime source the step loads, and the
 * CLI's Cargo workspace with vendored dependencies. A family archived before the step never
 * imported it, so its archive stays valid without them.
 */
export const PREPARING_STEP = "tools/program-wafflify.ts";
const PREPARING_CRATES_MANIFEST = "crates/Cargo.toml";
export const PREPARING_CRATES_LOCK = "crates/Cargo.lock";
const PREPARING_STEP_IMPORT = /["'](?:\.\.\/)+tools\/program-wafflify\.ts["']/;
/** `require("../packages/waffle/x.ts")`: the step loads runtime source lazily, by literal path. */
const LITERAL_REQUIRE = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;
const NON_LITERAL_REQUIRE = /\brequire\s*\(\s*(?!["'])/;
/** Relative static, re-export and literal dynamic imports, type-only ones included. */
const RELATIVE_IMPORT = /\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g;

type ReadSource = (path: string) => Uint8Array | undefined;

function sourceText(read: ReadSource, path: string): string | undefined {
  const bytes = read(path);
  return bytes ? Buffer.from(bytes).toString("utf8") : undefined;
}

/** Whether the family's build runs the preparing step: one of its TypeScript files imports it. */
export function familyRunsPreparingStep(
  paths: Iterable<string>,
  sourceDirectory: string,
  read: ReadSource,
): boolean {
  for (const path of paths) {
    if (!path.startsWith(`${sourceDirectory}/`) || !path.endsWith(".ts")) continue;
    if (PREPARING_STEP_IMPORT.test(sourceText(read, path) ?? "")) return true;
  }
  return false;
}

/** A relative specifier's repository path, or the `.ts` source a runtime `.js` specifier names. A
 * missing file is still returned, so the completeness check names it. */
function resolveSourceImport(from: string, specifier: string, read: ReadSource): string {
  const target = posix.normalize(posix.join(posix.dirname(from), specifier));
  if (read(target) || !target.endsWith(".js")) return target;
  return `${target.slice(0, -".js".length)}.ts`;
}

/** The runtime modules the step's tools require by literal path, and their relative imports. */
function requiredRuntimeSources(tools: readonly string[], read: ReadSource): string[] {
  const pending: string[] = [];
  for (const tool of tools) {
    const source = sourceText(read, tool) ?? "";
    assert.ok(
      !NON_LITERAL_REQUIRE.test(source),
      `${tool}: non-literal require; the archive's runtime sources cannot be derived`,
    );
    for (const match of source.matchAll(LITERAL_REQUIRE))
      pending.push(resolveSourceImport(tool, match[1]!, read));
  }
  const seen = new Set<string>();
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    if (seen.has(path)) continue;
    seen.add(path);
    for (const match of (sourceText(read, path) ?? "").matchAll(RELATIVE_IMPORT))
      pending.push(resolveSourceImport(path, match[1]!, read));
  }
  return Array.from(seen).sort(lexCompare);
}

/** What the preparing step needs, derived from the archived step itself rather than listed. */
export interface PreparingStepInputs {
  /** The step, the tools it imports, and the runtime source it loads. */
  readonly files: readonly string[];
  /** The CLI workspace's manifest and lock. */
  readonly workspace: readonly string[];
  /** The CLI workspace's member directories, as its manifest names them. */
  readonly members: readonly string[];
}

export function preparingStepInputs(read: ReadSource): PreparingStepInputs {
  assert.ok(read(PREPARING_STEP), `${PREPARING_STEP} is missing`);
  const tools = [PREPARING_STEP].concat(importedToolPaths([PREPARING_STEP], read));
  const workspace = sourceText(read, PREPARING_CRATES_MANIFEST);
  assert.ok(workspace, `${PREPARING_CRATES_MANIFEST} is missing`);
  const members = parseCargoWorkspacePaths(workspace).members.map(
    (member) => `${posix.dirname(PREPARING_CRATES_MANIFEST)}/${member}`,
  );
  return {
    files: tools.concat(requiredRuntimeSources(tools, read)),
    workspace: [PREPARING_CRATES_MANIFEST, PREPARING_CRATES_LOCK],
    members,
  };
}

/** The repository paths a preparing family's archive carries: files and whole member directories. */
function preparingStepPaths(inputs: PreparingStepInputs | undefined): string[] {
  if (!inputs) return [];
  return inputs.files.concat(inputs.workspace, inputs.members);
}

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
    readonly pinSha256: string;
    readonly fork: {
      readonly repository: string;
      readonly tag: string;
      readonly commit: string;
      readonly sysrootAsset: string;
      readonly sysrootSha256: string;
      readonly sourceAsset: string;
      readonly sourceSha256: string;
    };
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
  readonly preparedFiles?: FileDigestRecord[];
  readonly preparedArchives?: FileDigestRecord[];
  readonly licenseFiles: FileDigestRecord[];
  readonly sourceLicenseTexts?: SourceLicenseRecord[];
  readonly dependencyArchives: DependencyArchiveRecord[];
  readonly cargoVendorConfig: FileDigestRecord | null;
  readonly transformerReceipt: FileDigestRecord | null;
  readonly upstreamPayloads: UpstreamPayloadRecord[];
  readonly artifacts: FileDigestRecord[];
}

/** A licence text the archived sources need beyond the closure's, from `source-licenses.json`. */
export interface SourceLicenseRecord extends FileDigestRecord {
  /** The SPDX identifiers the text covers. */
  readonly spdx: string[];
  readonly sourceUrl: string;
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

const GIT_SYMLINK_MODE = "120000";

/** Bytes of a tracked file; a tracked link resolves to its target, so archives hold regular files. */
function trackedFileBytes(root: string, commit: string, path: string): Buffer {
  const bytes = gitShowBytes(root, `${commit}:${path}`);
  const mode = gitText(root, ["ls-tree", commit, "--", path]).split(" ", 1)[0];
  if (mode !== GIT_SYMLINK_MODE) return bytes;
  return trackedFileBytes(root, commit, posix.join(posix.dirname(path), bytes.toString("utf8")));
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

/** The preparing step's inputs at `commit`, when the family's tracked files import the step. */
function preparingInputsAt(
  repoRoot: string,
  commit: string,
  sourceDirectory: string,
  pkgFiles: readonly { readonly path: string }[],
): PreparingStepInputs | undefined {
  const read = (path: string) => gitShowBytesIfExists(repoRoot, commit, path);
  const paths = pkgFiles.map((item) => item.path);
  if (!familyRunsPreparingStep(paths, sourceDirectory, read)) return undefined;
  return preparingStepInputs(read);
}

export function sharedBuildPaths(hasCargo: boolean): string[] {
  const shared = [
    "Cargo.toml",
    "Cargo.lock",
    "rust-toolchain.toml",
    "bun.lock",
    "package.json",
    "tools/tar-gz.ts",
    "tools/ci-release-download.ts",
    "tools/wasi-libc-install.ts",
    "tools/program-build-tools.ts",
    "tools/program-fork-verifier.ts",
    "tools/program-fork-wasm.ts",
    "tools/wasm-format.ts",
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
    "packages/waffle/package.json",
    "packages/waffle/scripts/build-wasi-libc.sh",
    "packages/waffle/scripts/wasi-libc.json",
    "packages/waffle/scripts/owned-command.ts",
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

function buildLockUpstreamRef(
  up: Record<string, unknown>,
  fallbackId: string,
  patch: Record<string, unknown> | undefined,
): UpstreamSourceReference {
  const files = parseUpstreamFileDigests(up.files);
  return {
    id: firstString(up.name) ?? fallbackId,
    repository: firstString(up.repository),
    revision: firstString(up.revision),
    version: firstString(up.version),
    archiveUrl: firstString(up.archive),
    archiveSha256: firstString(up.archiveSha256),
    baseUrl: firstString(up.baseUrl),
    ...(files ? { files } : {}),
    license: firstString(up.license, up.spdx),
    patchPath: firstString(patch?.path),
    patchSha256: firstString(patch?.sha256),
  };
}

function lockUpstreamReferences(
  fileBytes: ReadonlyMap<string, Buffer>,
  sourceDirectory: string,
): UpstreamSourceReference[] {
  const lock = parseJsonEntry(fileBytes, sourceDirectory, "sources.lock.json");
  if (!lock || !isRecord(lock.upstream)) return [];
  const up = lock.upstream;
  const patch = isRecord(lock.patch) ? lock.patch : undefined;
  const isDirectEntry =
    typeof up.archive === "string" ||
    typeof up.archiveSha256 === "string" ||
    typeof up.repository === "string" ||
    typeof up.license === "string" ||
    typeof up.spdx === "string" ||
    isRecord(up.files);
  if (isDirectEntry) {
    return [buildLockUpstreamRef(up, `${sourceDirectory}:sources.lock`, patch)];
  }
  const refs: UpstreamSourceReference[] = [];
  for (const key of Object.keys(up).toSorted()) {
    const entry = up[key];
    if (!isRecord(entry)) continue;
    refs.push(buildLockUpstreamRef(entry, `${sourceDirectory}:sources.lock:${key}`, patch));
  }
  return refs;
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

const WASI_LIBC_PIN_PATH = "packages/waffle/scripts/wasi-libc.json";
const WASI_LIBC_LICENSE = "Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT";

function hasWasmArtifacts(artifacts: readonly { readonly path: string }[]): boolean {
  return artifacts.some((item) => /\.wasm$/i.test(item.path));
}

function packageDeclaresWasmArtifacts(
  fileBytes: ReadonlyMap<string, Buffer>,
  sourceDirectory: string,
): boolean {
  const receipt = parseJsonEntry(fileBytes, sourceDirectory, "package-artifacts.json");
  if (!receipt || !Array.isArray(receipt.files)) return false;
  return receipt.files.some((entry) => typeof entry === "string" && /\.wasm$/i.test(entry));
}

function wasiLibcUpstreamReferences(
  fileBytes: ReadonlyMap<string, Buffer>,
  hasWasm: boolean,
): UpstreamSourceReference[] {
  if (!hasWasm) return [];
  const pinBytes = fileBytes.get(WASI_LIBC_PIN_PATH);
  if (!pinBytes) return [];
  const pin = parseWasiLibcPin(pinBytes, WASI_LIBC_PIN_PATH);
  return [
    {
      id: "wasi-libc:fork-source",
      repository: pin.repository,
      revision: pin.commit,
      version: pin.tag,
      archiveUrl: pin.sourceUrl,
      archiveSha256: pin.sourceSha256,
      license: WASI_LIBC_LICENSE,
    },
    {
      id: "wasi-libc:fork-sysroot",
      repository: pin.repository,
      revision: pin.commit,
      version: pin.tag,
      archiveUrl: pin.sysroots[DEFAULT_WASI_TARGET].url,
      archiveSha256: pin.sysroots[DEFAULT_WASI_TARGET].sha256,
      license: WASI_LIBC_LICENSE,
    },
  ];
}

function collectUpstreamReferences(
  fileBytes: ReadonlyMap<string, Buffer>,
  sourceDirectory: string,
  hasWasm: boolean,
): UpstreamSourceReference[] {
  const refs: UpstreamSourceReference[] = [];
  for (const lockRef of lockUpstreamReferences(fileBytes, sourceDirectory)) {
    refs.push(compactUpstreamRef(lockRef));
  }
  const recipeRef = recipeUpstreamReference(fileBytes, sourceDirectory);
  if (recipeRef) refs.push(compactUpstreamRef(recipeRef));
  for (const prov of provenanceUpstreamReferences(fileBytes, sourceDirectory)) {
    refs.push(compactUpstreamRef(prov));
  }
  for (const libcRef of wasiLibcUpstreamReferences(fileBytes, hasWasm)) {
    refs.push(compactUpstreamRef(libcRef));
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
  const pinBytes = gitShowBytesIfExists(repoRoot, sourceCommit, WASI_LIBC_PIN_PATH);
  if (pinBytes) fileBytes.set(WASI_LIBC_PIN_PATH, pinBytes);
  return { fileBytes, hasTrackedCargoToml };
}

async function downloadVerifiedUpstream(
  payload: RequiredUpstreamPayload,
  candidates: readonly string[],
  download: typeof releaseDownload,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  const failures: unknown[] = [];
  for (const url of candidates) {
    try {
      const response = await download(url, { signal, expectedSha256: payload.sha256 });
      if (!response.ok) await response.body?.cancel();
      assert.ok(response.ok, `Upstream download failed (${response.status}): ${url}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      assert.equal(sha256(bytes), payload.sha256, `Upstream SHA-256 mismatch for ${url}`);
      return bytes;
    } catch (error) {
      if (signal?.aborted || candidates.length === 1) throw error;
      failures.push(error);
    }
  }
  throw new AggregateError(failures, `Unable to stage verified upstream payload ${payload.name}`);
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
  options: {
    readonly cacheDir?: string;
    readonly signal?: AbortSignal;
    readonly download?: typeof releaseDownload | false;
    readonly mirrors?: ReadonlyMap<string, readonly string[]>;
  } = {},
): Promise<UpstreamPayloadInput[]> {
  const { fileBytes, hasTrackedCargoToml } = loadPackageReceiptBytes(
    repoRoot,
    sourceCommit,
    sourceDirectory,
  );
  const hasWasm = packageDeclaresWasmArtifacts(fileBytes, sourceDirectory);
  const refs = collectUpstreamReferences(fileBytes, sourceDirectory, hasWasm);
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
    assert.ok(
      options.download !== false,
      `Missing verified upstream payload ${req.name} (${req.sha256}). Run bun tools/prepare-program-source-archive-tests.ts to populate the cache.`,
    );
    assert.ok(req.url, `Missing local upstream payload ${req.name} (${req.sha256}) with no URL`);
    const bytes = await downloadVerifiedUpstream(
      req,
      options.mirrors?.get(req.url) ?? [req.url],
      options.download ?? releaseDownload,
      options.signal,
    );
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

function collectToolchainIdentity(
  fileBytes: ReadonlyMap<string, Buffer>,
  hasWasm: boolean,
): ToolchainIdentity {
  const rustBytes = fileBytes.get("rust-toolchain.toml");
  const rustChannel = rustBytes?.toString("utf8").match(/channel\s*=\s*"([^"]+)"/)?.[1];
  const builderBytes = fileBytes.get("packages/waffle/scripts/build-wasi-libc.sh");
  const pinBytes = fileBytes.get(WASI_LIBC_PIN_PATH);
  const pin = hasWasm && pinBytes ? parseWasiLibcPin(pinBytes, WASI_LIBC_PIN_PATH) : undefined;
  const fallbackTransformer = transformationSourceIdentity();
  const buildToolsBytes = fileBytes.get("tools/program-build-tools.ts");
  const optimizerBytes = fileBytes.get("tools/program-optimize.ts");
  const transformer = {
    buildToolsSha256: buildToolsBytes
      ? sha256(buildToolsBytes)
      : fallbackTransformer.buildToolsSha256,
    optimizerSourceSha256: optimizerBytes
      ? sha256(optimizerBytes)
      : fallbackTransformer.optimizerSourceSha256,
  };
  return {
    ...(rustBytes
      ? {
          rustToolchain: {
            sha256: sha256(rustBytes),
            ...(rustChannel ? { channel: rustChannel } : {}),
          },
        }
      : {}),
    ...(hasWasm && builderBytes && pinBytes && pin
      ? {
          wasiSdk: {
            version: pin.wasiSdkVersion,
            wasiLibc: pin.wasiSdkLibcRevision,
            builderSha256: sha256(builderBytes),
            pinSha256: sha256(pinBytes),
            fork: {
              repository: pin.repository,
              tag: pin.tag,
              commit: pin.commit,
              sysrootAsset: pin.sysroots[DEFAULT_WASI_TARGET].asset,
              sysrootSha256: pin.sysroots[DEFAULT_WASI_TARGET].sha256,
              sourceAsset: pin.sourceAsset,
              sourceSha256: pin.sourceSha256,
            },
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
  includeInternalSymlinks = false,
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
      entries.push(
        ...collectDirectoryTarEntries(
          root,
          prefixInTar,
          skipNames,
          childRel,
          includeInternalSymlinks,
        ),
      );
      continue;
    }
    if (item.isSymbolicLink() && includeInternalSymlinks) {
      const linkname = readlinkSync(full);
      assertInternalRelativeSymlink(`${prefixInTar}/${childRel}`, linkname, prefixInTar);
      entries.push({
        path: `${prefixInTar}/${childRel}`,
        bytes: Buffer.alloc(0),
        mode: 0o777,
        linkname,
      });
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
  includeInternalSymlinks = false,
): Buffer {
  if (cacheKey) {
    const cached = dependencyTarCache.get(cacheKey);
    if (cached) return cached;
  }
  const entries = collectDirectoryTarEntries(
    directory,
    prefixInTar,
    skipNames,
    "",
    includeInternalSymlinks,
  );
  const packed = createDeterministicTarGz(entries);
  if (cacheKey) dependencyTarCache.set(cacheKey, packed);
  return packed;
}

/** Pack the listed package-relative files of `directory` under `prefixInTar`. */
function packFilesDeterministic(
  directory: string,
  prefixInTar: string,
  files: readonly string[],
): Buffer {
  const entries = files.toSorted(lexCompare).map((file) => {
    const full = resolve(directory, file);
    const mode = (lstatSync(full).mode & 0o111) !== 0 ? 0o755 : 0o644;
    return { path: `${prefixInTar}/${file}`, bytes: readFileSync(full), mode };
  });
  return createDeterministicTarGz(entries);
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

function addLockCrateMetadata(
  lockPath: string,
  result: Map<string, { readonly name: string; readonly version: string; readonly source: string }>,
): void {
  const blocks = readFileSync(lockPath, "utf8")
    .split(/^\[\[package\]\]\s*$/m)
    .slice(1);
  for (const block of blocks) {
    const name = block.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
    const version = block.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1];
    const source = block.match(/^\s*source\s*=\s*"([^"]+)"/m)?.[1];
    if (!name || !version || !source) continue;
    const key = `${name}-${version}`;
    if (!result.has(key)) result.set(key, { name, version, source });
  }
}

function externalCrateMetadataMap(
  fullMeta: unknown,
  lockPath: string,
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
  addLockCrateMetadata(lockPath, result);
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
  const crateInfo = externalCrateMetadataMap(fullMeta, lockPath);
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
      const cratePath = resolve(vendorDir, dirName);
      const checksumFile = resolve(cratePath, ".cargo-checksum.json");
      const crateCacheKey = existsSync(checksumFile)
        ? `cargo|${dirName}|${sha256(readFileSync(checksumFile))}`
        : undefined;
      const bytes = packDirectoryDeterministic(cratePath, dirName, new Set(), crateCacheKey);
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

function mergeVendoredRecords(
  recordsByPath: Map<string, DependencyArchiveRecord>,
  records: readonly DependencyArchiveRecord[],
): void {
  for (const record of records) {
    const existing = recordsByPath.get(record.path);
    if (existing) {
      assert.equal(
        existing.sha256,
        record.sha256,
        `Conflicting vendored Cargo crate archive at ${record.path}`,
      );
    }
    recordsByPath.set(record.path, record);
  }
}

/**
 * Vendors the family's Cargo graphs and, for a preparing family, the wafflify CLI's workspace. The
 * CLI is a build tool: its crates build the transform, never the program, so they stay out of the
 * family's Cargo graphs and license closure and only their sources ship.
 */
function collectCargoDependencyArchives(
  options: BuildCorrespondingSourceOptions,
  preparing: boolean,
): {
  readonly manifests: ResolvedCargoManifest[];
  readonly records: DependencyArchiveRecord[];
  readonly entries: TarEntry[];
  readonly vendorConfig: { readonly record: FileDigestRecord; readonly entry: TarEntry } | null;
} {
  const sourceRoot = resolve(options.repoRoot, options.sourceDirectory);
  const { manifests } = resolveFamilyCargoGraphs(
    options.repoRoot,
    sourceRoot,
    options.cargoMetadataCache,
    options.artifacts,
  );
  const vendoredLocks = manifests.map(({ manifestPath, lockPath }) => ({ manifestPath, lockPath }));
  if (preparing)
    vendoredLocks.push({
      manifestPath: resolve(options.repoRoot, PREPARING_CRATES_MANIFEST),
      lockPath: resolve(options.repoRoot, PREPARING_CRATES_LOCK),
    });
  if (vendoredLocks.length === 0)
    return { manifests: [], records: [], entries: [], vendorConfig: null };

  const recordsByPath = new Map<string, DependencyArchiveRecord>();
  const entriesByPath = new Map<string, TarEntry>();
  const gitStanzas: string[] = [];

  for (const manifest of vendoredLocks) {
    const vendored = vendorCargoManifest(
      options.repoRoot,
      manifest.manifestPath,
      manifest.lockPath,
    );
    mergeVendoredRecords(recordsByPath, vendored.records);
    for (const entry of vendored.entries) entriesByPath.set(entry.path, entry);
    gitStanzas.push(...vendored.gitStanzas);
  }
  const sortedPaths = Array.from(recordsByPath.keys()).sort(lexCompare);
  const records = sortedPaths.map((path) => recordsByPath.get(path)!);
  const entries = sortedPaths.map((path) => entriesByPath.get(path)!);
  const configBytes = Buffer.from(formatCargoVendorConfig(gitStanzas), "utf8");
  const configPath = "deps/cargo/config.toml";
  return {
    manifests,
    records,
    entries,
    vendorConfig: {
      record: { path: configPath, bytes: configBytes.length, sha256: sha256(configBytes) },
      entry: { path: configPath, bytes: configBytes, mode: 0o644 },
    },
  };
}

function packPreparedSourceDirs(
  options: BuildCorrespondingSourceOptions,
  localRefs: readonly LocalSourceReference[],
  seenDirs: Set<string>,
  preparedArchives: FileDigestRecord[],
  entries: TarEntry[],
): void {
  for (const ref of localRefs) {
    if (seenDirs.has(ref.sourceDir)) continue;
    seenDirs.add(ref.sourceDir);
    const fullDir = resolve(options.repoRoot, ref.sourceDir);
    assert.ok(
      existsSync(fullDir) && lstatSync(fullDir).isDirectory(),
      `${options.packageName}: missing prepared source directory ${ref.sourceDir}`,
    );
    const dirName = basename(ref.sourceDir);
    const bytes = packDirectoryDeterministic(fullDir, dirName, new Set(), undefined, true);
    const archivePath = `prepared/${ref.sourceDir}.tar.gz`;
    preparedArchives.push({ path: archivePath, bytes: bytes.length, sha256: sha256(bytes) });
    entries.push({ path: archivePath, bytes, mode: 0o644 });
  }
}

function collectPreparedProducerSources(
  options: BuildCorrespondingSourceOptions,
  manifests: readonly ResolvedCargoManifest[],
  allTracked: ReadonlyMap<string, number>,
): {
  readonly preparedFiles: FileDigestRecord[];
  readonly preparedArchives: FileDigestRecord[];
  readonly preparedCargoLocks: FileDigestRecord[];
  readonly entries: TarEntry[];
} {
  const preparedFiles: FileDigestRecord[] = [];
  const preparedArchives: FileDigestRecord[] = [];
  const preparedCargoLocks: FileDigestRecord[] = [];
  const entries: TarEntry[] = [];
  const seenFiles = new Set<string>();
  const seenDirs = new Set<string>();

  for (const manifest of manifests) {
    const relLock = relative(options.repoRoot, manifest.lockPath).split(sep).join("/");
    if (!allTracked.has(relLock) && !seenFiles.has(relLock)) {
      seenFiles.add(relLock);
      const bytes = readFileSync(manifest.lockPath);
      const archivePath = `prepared/${relLock}`;
      const record: FileDigestRecord = {
        path: archivePath,
        bytes: bytes.length,
        sha256: sha256(bytes),
      };
      preparedFiles.push(record);
      preparedCargoLocks.push(record);
      entries.push({ path: archivePath, bytes, mode: 0o644 });
    }
    const localRefs = cargoManifestLocalSourceRefs(
      manifest.manifestPath,
      options.repoRoot,
      options.sourceDirectory,
    );
    packPreparedSourceDirs(options, localRefs, seenDirs, preparedArchives, entries);
  }
  preparedFiles.sort((a, b) => lexCompare(a.path, b.path));
  preparedArchives.sort((a, b) => lexCompare(a.path, b.path));
  preparedCargoLocks.sort((a, b) => lexCompare(a.path, b.path));
  return { preparedFiles, preparedArchives, preparedCargoLocks, entries };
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
  const packages = resolveSourceNpmPackages(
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
    const bytes = pkg.files
      ? packFilesDeterministic(pkg.directory, slug, pkg.files)
      : packDirectoryDeterministic(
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

/**
 * The licence texts that `source-licenses.json` in the package lists, which the archive carries
 * under `licenses/source/`. An upstream file the build reads can hold code copied under a licence
 * that none of the shipped files does, such as isomorphic-git's copy of ZenFS's `path.join`.
 * `fileBytes` maps the package's tracked paths to their bytes, from the checkout when the archive
 * is built and from the archive's `repo/` tree when it is verified; each text must match its pin.
 */
function sourceLicenseTexts(
  packageName: string,
  sourceDirectory: string,
  fileBytes: ReadonlyMap<string, Buffer>,
): { readonly records: SourceLicenseRecord[]; readonly entries: TarEntry[] } {
  const list = fileBytes.get(`${sourceDirectory}/source-licenses.json`);
  if (!list) return { records: [], entries: [] };
  const parsed: unknown = JSON.parse(list.toString("utf8"));
  assert.ok(
    isRecord(parsed) && Array.isArray(parsed.texts),
    `${packageName}: source-licenses.json needs a texts list`,
  );
  const records: SourceLicenseRecord[] = [];
  const entries: TarEntry[] = [];
  for (const text of parsed.texts as unknown[]) {
    assert.ok(
      isRecord(text) &&
        typeof text.path === "string" &&
        typeof text.sha256 === "string" &&
        typeof text.sourceUrl === "string" &&
        Array.isArray(text.spdx) &&
        text.spdx.every((id) => typeof id === "string"),
      `${packageName}: invalid source-licenses.json entry`,
    );
    const bytes = fileBytes.get(`${sourceDirectory}/${text.path}`);
    assert.ok(bytes, `${packageName}: source licence ${text.path} is not tracked`);
    assert.equal(sha256(bytes), text.sha256, `${packageName}: ${text.path} SHA-256 differs from its pin`);
    const path = `licenses/source/${basename(text.path)}`;
    records.push({
      path,
      bytes: bytes.length,
      sha256: text.sha256,
      spdx: text.spdx as string[],
      sourceUrl: text.sourceUrl,
    });
    entries.push({ path, bytes, mode: 0o644 });
  }
  return { records, entries };
}

/**
 * Refuse an archive whose source licence texts differ from the pins in its own
 * `source-licenses.json`: a text the list pins must be in the archive, under `licenses/source/`
 * and at its tracked path, with the pinned digest, and the manifest must list exactly those texts.
 */
function assertSourceLicenseTextsPinned(
  entries: ReadonlyMap<string, Buffer>,
  manifest: CorrespondingSourceManifest,
  packageName: string,
): void {
  const prefix = `repo/${manifest.sourceDirectory}/`;
  const repoFiles = new Map<string, Buffer>();
  for (const [path, bytes] of entries)
    if (path.startsWith(prefix)) repoFiles.set(path.slice("repo/".length), bytes);
  const expected = sourceLicenseTexts(packageName, manifest.sourceDirectory, repoFiles);
  assert.deepEqual(
    manifest.sourceLicenseTexts ?? [],
    expected.records,
    `${packageName}: manifest.sourceLicenseTexts differs from source-licenses.json`,
  );
  for (const record of expected.records)
    assertTarEntryRecord(entries, record.path, record, `${packageName} source licence`);
}

/** The licence markers in the scripts of one npm dependency archive. */
function npmArchiveMarkers(
  bytes: Buffer,
  label: string,
): { readonly path: string; readonly expression: string }[] {
  const files = readDeterministicTarGz(bytes, label);
  return Array.from(files).flatMap(([path, file]) =>
    SCRIPT_FILE.test(path)
      ? Array.from(licenseMarkers(`${label} ${path}`, file.toString("utf8")), (expression) => ({
          path,
          expression,
        }))
      : [],
  );
}

/**
 * Refuse an archive whose npm sources carry a licence marker that neither the closure nor a
 * source licence text covers, so the archive holds the text of every licence its sources name.
 */
function assertArchivedMarkersCovered(
  entries: ReadonlyMap<string, Buffer>,
  manifest: CorrespondingSourceManifest,
  spdx: PackageSpdxClosure,
  packageName: string,
): void {
  const covered = new Set(
    spdx.selectedBranches.concat((manifest.sourceLicenseTexts ?? []).flatMap((text) => text.spdx)),
  );
  const npm = manifest.dependencyArchives.filter((dep) => dep.ecosystem === "npm");
  for (const dep of npm) {
    for (const marker of npmArchiveMarkers(entries.get(dep.path)!, `${packageName} ${dep.path}`)) {
      const context = `${packageName}: ${dep.path} ${marker.path} carries code marked ${marker.expression}`;
      const branches = evaluateSpdxExpression(marker.expression, "copyleft-opt-in", context);
      const missing = branches.selectedBranches.filter((branch) => !covered.has(branch));
      assert.equal(missing.length, 0, `${context}, and the archive has no licence text for it`);
    }
  }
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
  const preparing = preparingInputsAt(
    options.repoRoot,
    options.sourceCommit,
    options.sourceDirectory,
    pkgFiles,
  );
  const sharedPaths = sharedBuildPaths(hasPkgCargo).concat(
    workspaceMemberPaths,
    preparingStepPaths(preparing),
  );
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
    const bytes = trackedFileBytes(options.repoRoot, options.sourceCommit, path);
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

  const sourceLicenses = sourceLicenseTexts(options.packageName, options.sourceDirectory, fileBytes);
  tarEntries.push(...sourceLicenses.entries);

  const cargoDeps = collectCargoDependencyArchives(options, preparing !== undefined);
  const prepared = collectPreparedProducerSources(options, cargoDeps.manifests, allTracked);
  const npmDeps = collectNpmDependencyArchives(options);
  const dependencyArchives = cargoDeps.records
    .concat(npmDeps.records)
    .sort((a, b) => lexCompare(a.path, b.path));
  tarEntries.push(...cargoDeps.entries, ...prepared.entries, ...npmDeps.entries);
  if (cargoDeps.vendorConfig) tarEntries.push(cargoDeps.vendorConfig.entry);
  const allCargoLocks = cargoLocks
    .concat(prepared.preparedCargoLocks)
    .sort((a, b) => lexCompare(a.path, b.path));

  const hasWasm = hasWasmArtifacts(options.artifacts);
  const upstreamSources = collectUpstreamReferences(fileBytes, options.sourceDirectory, hasWasm);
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
    toolchain: collectToolchainIdentity(fileBytes, hasWasm),
    upstreamSources,
    lockedDependencies: {
      cargoLocks: allCargoLocks,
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
    ...(prepared.preparedFiles.length > 0 ? { preparedFiles: prepared.preparedFiles } : {}),
    ...(prepared.preparedArchives.length > 0
      ? { preparedArchives: prepared.preparedArchives }
      : {}),
    licenseFiles,
    ...(sourceLicenses.records.length > 0 ? { sourceLicenseTexts: sourceLicenses.records } : {}),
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

/** Whether the archived family's build imports the preparing step. */
function archivedFamilyPrepares(
  entries: ReadonlyMap<string, Buffer>,
  manifest: CorrespondingSourceManifest,
): boolean {
  const read = (path: string) => entries.get(`repo/${path}`);
  const paths = manifest.buildInputs.map((item) => item.path);
  return familyRunsPreparingStep(paths, manifest.sourceDirectory, read);
}

/** A family that prepares its programs ships the step, the runtime source it loads, and the CLI's
 * workspace, every member and the vendored crates its lock names. */
function assertPreparingStepCompleteness(
  entries: ReadonlyMap<string, Buffer>,
  inputPaths: ReadonlySet<string>,
  manifest: CorrespondingSourceManifest,
  packageName: string,
): void {
  if (!archivedFamilyPrepares(entries, manifest)) return;
  assert.ok(
    inputPaths.has(PREPARING_STEP),
    `${packageName}: corresponding source missing the preparing step ${PREPARING_STEP}`,
  );
  const inputs = preparingStepInputs((path) => entries.get(`repo/${path}`));
  const required = inputs.files.concat(
    inputs.workspace,
    inputs.members.map((member) => `${member}/Cargo.toml`),
  );
  for (const path of required)
    assert.ok(
      inputPaths.has(path),
      `${packageName}: corresponding source missing preparing-step input ${path}`,
    );
  assert.ok(
    manifest.cargoVendorConfig,
    `${packageName}: corresponding source missing deps/cargo/config.toml for the wafflify CLI`,
  );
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
  hasWasm: boolean,
): void {
  const repoFiles = new Map<string, Buffer>();
  for (const input of manifest.buildInputs) {
    if (!input.path.startsWith(`${manifest.sourceDirectory}/`) || !input.path.endsWith(".json")) {
      continue;
    }
    const bytes = entries.get(`repo/${input.path}`);
    if (bytes) repoFiles.set(input.path, bytes);
  }
  const pinBytes = entries.get(`repo/${WASI_LIBC_PIN_PATH}`);
  if (pinBytes) repoFiles.set(WASI_LIBC_PIN_PATH, pinBytes);
  const derivedRefs = collectUpstreamReferences(repoFiles, manifest.sourceDirectory, hasWasm);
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

function patchesTouchCargoLock(
  entries: ReadonlyMap<string, Buffer>,
  manifest: CorrespondingSourceManifest,
): boolean {
  for (const patch of manifest.patches) {
    const text = entries.get(`repo/${patch.path}`)?.toString("utf8") ?? "";
    if (/^(?:\+\+\+|---)\s+[^\n]*Cargo\.lock$/m.test(text)) return true;
  }
  return false;
}

function verifyPreparedLockAgainstUpstream(
  entries: ReadonlyMap<string, Buffer>,
  manifest: CorrespondingSourceManifest,
  lockBytes: Buffer,
  lockPath: string,
  packageName: string,
): void {
  if (patchesTouchCargoLock(entries, manifest)) return;
  for (const payload of manifest.upstreamPayloads) {
    if (!payload.path.endsWith(".tar.gz") && !payload.path.endsWith(".tgz")) continue;
    const archiveBytes = entries.get(payload.path);
    if (!archiveBytes) continue;
    const upstreamLock = readUpstreamTarGzRootFile(
      archiveBytes,
      "Cargo.lock",
      `${packageName} ${payload.path}`,
    );
    if (!upstreamLock) continue;
    assert.ok(
      lockBytes.equals(upstreamLock),
      `${packageName}: prepared lockfile ${lockPath} differs from pinned upstream archive ${payload.path}`,
    );
    return;
  }
}

function sealedPreparedInputPaths(sourceDirectory: string, dirName: string): string[] | null {
  if (dirName === "checksums") {
    return [
      `${sourceDirectory}/scripts/prepare-checksum-source.ts`,
      "tools/program-locales/prepare.ts",
      `${sourceDirectory}/crates/checksums/patches/selected-io-and-escaped-records.patch`,
      `${sourceDirectory}/crates/checksums/src/stdio.rs`,
      `${sourceDirectory}/crates/checksums/src/record_tests.rs`,
    ];
  }
  if (dirName === "utilities") {
    return [
      `${sourceDirectory}/scripts/prepare-utilities-source.ts`,
      "tools/program-locales/prepare.ts",
      `${sourceDirectory}/crates/utilities/patches/wasi-utilities.patch`,
    ];
  }
  return null;
}

function verifySealedPreparedInputs(
  entries: ReadonlyMap<string, Buffer>,
  receiptInputs: readonly unknown[],
  dirName: string,
  sourceDirectory: string,
  packageName: string,
): void {
  const inputPaths = sealedPreparedInputPaths(sourceDirectory, dirName);
  if (inputPaths) {
    assert.ok(
      inputPaths.every((path) => entries.has(`repo/${path}`)),
      `${packageName}: missing tracked input files for sealed prepared ${dirName}`,
    );
    const expected = inputPaths.map((path) => sha256(entries.get(`repo/${path}`)!));
    assert.deepEqual(
      receiptInputs,
      expected,
      `${packageName}: sealed prepared ${dirName} inputs differ from tracked repo files`,
    );
    return;
  }
  const repoDigests = new Set(
    Array.from(entries)
      .filter(([path]) => path.startsWith("repo/"))
      .map(([, bytes]) => sha256(bytes)),
  );
  for (const digest of receiptInputs) {
    assert.ok(
      typeof digest === "string" && repoDigests.has(digest),
      `${packageName}: sealed prepared ${dirName} input digest ${String(digest)} is not in archived repo files`,
    );
  }
}

function expandDirectorySymlinkFiles(
  nested: ParsedTarArchive,
  prefix: string,
  symPath: string,
  linkname: string,
  actual: Record<string, string>,
): void {
  const resolvedTarget = posix.normalize(posix.join(posix.dirname(symPath), linkname));
  const targetPrefix = `${resolvedTarget}/`;
  const symRel = symPath.slice(prefix.length);
  for (const [filePath, fileBytes] of nested.files) {
    if (!filePath.startsWith(targetPrefix)) continue;
    const subRel = filePath.slice(targetPrefix.length);
    actual[`${symRel}/${subRel}`] = sha256(fileBytes);
  }
}

function preparedSourceRequiresSeal(
  entries: ReadonlyMap<string, Buffer>,
  manifest: CorrespondingSourceManifest,
  dirName: string,
): boolean {
  const scriptPrefix = `${manifest.sourceDirectory}/scripts/`;
  const dotSourceRef = `.sources/${dirName}`;
  for (const input of manifest.buildInputs) {
    if (!input.path.startsWith(scriptPrefix) || !input.path.endsWith(".ts")) continue;
    const text = entries.get(`repo/${input.path}`)?.toString("utf8") ?? "";
    if (text.includes(dotSourceRef) && text.includes("waffle-source.json")) return true;
  }
  return false;
}

function verifySealedOwnedLocaleSource(
  entries: ReadonlyMap<string, Buffer>,
  nested: ParsedTarArchive,
  dirName: string,
  manifest: CorrespondingSourceManifest,
  packageName: string,
): void {
  const receiptBytes = nested.files.get(`${dirName}/waffle-source.json`);
  if (!receiptBytes) {
    assert.ok(
      !preparedSourceRequiresSeal(entries, manifest, dirName),
      `${packageName}: prepared ${dirName} is missing required waffle-source.json seal`,
    );
    return;
  }
  const parsed: unknown = JSON.parse(receiptBytes.toString("utf8"));
  assert.ok(
    isRecord(parsed) &&
      typeof parsed.revision === "string" &&
      Array.isArray(parsed.inputs) &&
      isRecord(parsed.files),
    `${packageName}: invalid waffle-source.json in prepared ${dirName}`,
  );
  const pinnedRevisions = new Set(
    manifest.upstreamSources
      .map((ref) => ref.revision)
      .filter((rev): rev is string => typeof rev === "string"),
  );
  if (pinnedRevisions.size > 0) {
    assert.ok(
      pinnedRevisions.has(parsed.revision),
      `${packageName}: prepared ${dirName} revision ${parsed.revision} is not pinned in upstreamSources`,
    );
  }
  verifySealedPreparedInputs(
    entries,
    parsed.inputs,
    dirName,
    manifest.sourceDirectory,
    packageName,
  );
  const actual: Record<string, string> = {};
  const prefix = `${dirName}/`;
  for (const [path, fileBytes] of nested.files) {
    const rel = path.slice(prefix.length);
    if (rel === "waffle-source.json") continue;
    actual[rel] = sha256(fileBytes);
  }
  for (const [path, linkname] of nested.symlinks) {
    const rel = path.slice(prefix.length);
    actual[rel] = sha256(`symlink\0${linkname}`);
    expandDirectorySymlinkFiles(nested, prefix, path, linkname, actual);
  }
  assert.deepEqual(
    actual,
    parsed.files,
    `${packageName}: prepared ${dirName} contents differ from waffle-source.json seal`,
  );
}

function verifyPreparedSourceArchive(
  entries: ReadonlyMap<string, Buffer>,
  archiveBytes: Buffer,
  ref: LocalSourceReference,
  manifest: CorrespondingSourceManifest,
  packageName: string,
): void {
  const dirName = basename(ref.sourceDir);
  const label = `${packageName} prepared/${ref.sourceDir}.tar.gz`;
  const nested = readDeterministicTarGzEntries(archiveBytes, label, true);
  assert.ok(nested.files.size > 0, `${label}: empty prepared source archive`);
  const prefix = `${dirName}/`;
  for (const path of nested.files.keys()) {
    assert.ok(path.startsWith(prefix), `${label}: out-of-prefix file ${path}`);
  }
  for (const path of nested.symlinks.keys()) {
    assert.ok(path.startsWith(prefix), `${label}: out-of-prefix symlink ${path}`);
  }
  for (const target of ref.targets) {
    const exactFile = `${prefix}${target}`;
    const crateManifest = `${prefix}${target}/Cargo.toml`;
    const hasTarget = nested.files.has(exactFile) || nested.files.has(crateManifest);
    assert.ok(hasTarget, `${label}: missing referenced target ${target}`);
  }
  verifySealedOwnedLocaleSource(entries, nested, dirName, manifest, packageName);
}

function collectPackageScriptTexts(
  entries: ReadonlyMap<string, Buffer>,
  manifest: CorrespondingSourceManifest,
): Map<string, string> {
  const texts = new Map<string, string>();
  const prefix = `${manifest.sourceDirectory}/`;
  for (const input of manifest.buildInputs) {
    if (!input.path.startsWith(prefix)) continue;
    const isReceipt =
      input.path === `${prefix}build-recipe.json` || input.path === `${prefix}sources.lock.json`;
    const isScript = input.path.startsWith(`${prefix}scripts/`) && input.path.endsWith(".ts");
    if (!isReceipt && !isScript) continue;
    const bytes = entries.get(`repo/${input.path}`);
    if (bytes) texts.set(input.path, bytes.toString("utf8"));
  }
  return texts;
}

function verifyTrackedManifestLocalSources(
  entries: ReadonlyMap<string, Buffer>,
  manifest: CorrespondingSourceManifest,
  packageName: string,
  builtWasms: ReadonlySet<string>,
  preparedArchivePaths: ReadonlySet<string>,
): void {
  const prefix = `${manifest.sourceDirectory}/`;
  const repoPaths = manifest.buildInputs.map((item) => item.path);
  for (const input of manifest.buildInputs) {
    if (!input.path.startsWith(prefix) || !input.path.endsWith("/Cargo.toml")) continue;
    const text = entries.get(`repo/${input.path}`)?.toString("utf8");
    if (!text) continue;
    const localRefs = cargoManifestLocalSourceRefsFromText(
      text,
      input.path,
      manifest.sourceDirectory,
    );
    if (localRefs.length === 0) continue;
    const bins = cargoManifestBinNamesFromFiles(text, input.path, repoPaths);
    const matchesArtifact = bins.some((bin) => builtWasms.has(`${bin}.wasm`));
    const hasPreparedArchive = localRefs.some((ref) =>
      preparedArchivePaths.has(`prepared/${ref.sourceDir}.tar.gz`),
    );
    if (!matchesArtifact && !hasPreparedArchive) continue;
    for (const ref of localRefs) {
      const archivePath = `prepared/${ref.sourceDir}.tar.gz`;
      assert.ok(
        preparedArchivePaths.has(archivePath),
        `${packageName}: corresponding source missing prepared source archive ${archivePath}`,
      );
      const archiveBytes = entries.get(archivePath);
      assert.ok(archiveBytes, `${packageName}: archive missing bytes for ${archivePath}`);
      verifyPreparedSourceArchive(entries, archiveBytes, ref, manifest, packageName);
    }
  }
}

function assertPreparedProducerCompleteness(
  entries: ReadonlyMap<string, Buffer>,
  manifest: CorrespondingSourceManifest,
  packageName: string,
  expectedArtifacts: readonly FileDigestRecord[],
): void {
  const builtWasms = new Set(
    expectedArtifacts
      .filter((item) => item.path.endsWith(".wasm"))
      .map((item) => basename(item.path)),
  );
  const preparedFilePaths = new Set((manifest.preparedFiles ?? []).map((item) => item.path));
  const preparedArchivePaths = new Set((manifest.preparedArchives ?? []).map((item) => item.path));
  const lockPaths = new Set(manifest.lockedDependencies.cargoLocks.map((item) => item.path));

  if (builtWasms.size > 0) {
    const prefix = `${manifest.sourceDirectory}/`;
    const hasTrackedCargo = manifest.buildInputs.some(
      (item) => item.path.startsWith(prefix) && item.path.endsWith("/Cargo.toml"),
    );
    const texts = collectPackageScriptTexts(entries, manifest);
    const preparedWorkspaces = detectPreparedCargoWorkspacesFromTexts(
      manifest.sourceDirectory,
      texts,
      hasTrackedCargo,
    );
    for (const relPrepared of preparedWorkspaces) {
      const expectedLock = `prepared/${manifest.sourceDirectory}/${relPrepared}/Cargo.lock`;
      assert.ok(
        preparedFilePaths.has(expectedLock) && lockPaths.has(expectedLock),
        `${packageName}: corresponding source missing prepared Cargo.lock ${expectedLock}`,
      );
      const lockBytes = entries.get(expectedLock);
      assert.ok(lockBytes, `${packageName}: archive missing bytes for ${expectedLock}`);
      verifyPreparedLockAgainstUpstream(entries, manifest, lockBytes, expectedLock, packageName);
    }
  }
  for (const preparedFile of manifest.preparedFiles ?? []) {
    if (!preparedFile.path.endsWith("/Cargo.lock")) continue;
    const lockBytes = entries.get(preparedFile.path);
    if (lockBytes) {
      verifyPreparedLockAgainstUpstream(
        entries,
        manifest,
        lockBytes,
        preparedFile.path,
        packageName,
      );
    }
  }
  verifyTrackedManifestLocalSources(
    entries,
    manifest,
    packageName,
    builtWasms,
    preparedArchivePaths,
  );
}

function assertToolchainIdentityMatchesArchive(
  entries: ReadonlyMap<string, Buffer>,
  manifest: CorrespondingSourceManifest,
  packageName: string,
  hasWasm: boolean,
): void {
  if (!hasWasm) {
    assert.equal(
      manifest.toolchain.wasiSdk,
      undefined,
      `${packageName}: non-Wasm corresponding source must not declare wasiSdk toolchain identity`,
    );
  } else {
    const sdk = manifest.toolchain.wasiSdk;
    assert.ok(
      sdk,
      `${packageName}: corresponding source missing wasiSdk toolchain identity for Wasm artifact`,
    );
    const builderBytes = entries.get("repo/packages/waffle/scripts/build-wasi-libc.sh");
    assert.ok(builderBytes, `${packageName}: missing archived build-wasi-libc.sh`);
    assert.equal(
      sdk.builderSha256,
      sha256(builderBytes),
      `${packageName}: wasiSdk.builderSha256 differs from archived build-wasi-libc.sh`,
    );
    const pinBytes = entries.get(`repo/${WASI_LIBC_PIN_PATH}`);
    assert.ok(pinBytes, `${packageName}: missing archived ${WASI_LIBC_PIN_PATH}`);
    assert.equal(
      sdk.pinSha256,
      sha256(pinBytes),
      `${packageName}: wasiSdk.pinSha256 differs from archived ${WASI_LIBC_PIN_PATH}`,
    );
    const pin = parseWasiLibcPin(pinBytes, WASI_LIBC_PIN_PATH);
    assert.equal(sdk.version, pin.wasiSdkVersion, `${packageName}: wasiSdk.version mismatch`);
    assert.equal(sdk.wasiLibc, pin.wasiSdkLibcRevision, `${packageName}: wasiSdk.wasiLibc mismatch`);
    assert.deepEqual(
      sdk.fork,
      {
        repository: pin.repository,
        tag: pin.tag,
        commit: pin.commit,
        sysrootAsset: pin.sysroots[DEFAULT_WASI_TARGET].asset,
        sysrootSha256: pin.sysroots[DEFAULT_WASI_TARGET].sha256,
        sourceAsset: pin.sourceAsset,
        sourceSha256: pin.sourceSha256,
      },
      `${packageName}: wasiSdk.fork differs from archived ${WASI_LIBC_PIN_PATH}`,
    );
    const payloadByPath = new Map(manifest.upstreamPayloads.map((item) => [item.path, item.sha256]));
    assert.equal(
      payloadByPath.get(`upstream/${pin.sourceAsset}`),
      pin.sourceSha256,
      `${packageName}: missing or mismatched archived wasi-libc fork source tarball`,
    );
    assert.equal(
      payloadByPath.get(`upstream/${pin.sysroots[DEFAULT_WASI_TARGET].asset}`),
      pin.sysroots[DEFAULT_WASI_TARGET].sha256,
      `${packageName}: missing or mismatched archived wasi-libc sysroot tarball`,
    );
  }
  const rustBytes = entries.get("repo/rust-toolchain.toml");
  if (rustBytes || manifest.toolchain.rustToolchain !== undefined) {
    assert.ok(rustBytes, `${packageName}: missing archived rust-toolchain.toml`);
    assert.ok(
      manifest.toolchain.rustToolchain,
      `${packageName}: corresponding source missing rustToolchain identity`,
    );
    assert.equal(
      manifest.toolchain.rustToolchain.sha256,
      sha256(rustBytes),
      `${packageName}: rustToolchain.sha256 differs from archived rust-toolchain.toml`,
    );
  }
  const buildToolsBytes = entries.get("repo/tools/program-build-tools.ts");
  if (buildToolsBytes) {
    assert.equal(
      manifest.toolchain.transformer.buildToolsSha256,
      sha256(buildToolsBytes),
      `${packageName}: transformer.buildToolsSha256 differs from archived tools/program-build-tools.ts`,
    );
  }
  const optimizerBytes = entries.get("repo/tools/program-optimize.ts");
  if (optimizerBytes) {
    assert.equal(
      manifest.toolchain.transformer.optimizerSourceSha256,
      sha256(optimizerBytes),
      `${packageName}: transformer.optimizerSourceSha256 differs from archived tools/program-optimize.ts`,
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
  const hasWasm = hasWasmArtifacts(expectedArtifacts);
  if (hasWasm) {
    const archivedTool = (path: string) => entries.get(`repo/${path}`);
    const imported = importedToolPaths(REQUIRED_WASM_BUILD_TOOLS, archivedTool);
    for (const required of REQUIRED_WASM_BUILD_TOOLS.concat(imported)) {
      assert.ok(
        inputPaths.has(required),
        `${packageName}: corresponding source missing required Wasm build input ${required}`,
      );
    }
  }
  if (hasWasm) assertPreparingStepCompleteness(entries, inputPaths, manifest, packageName);
  assertToolchainIdentityMatchesArchive(entries, manifest, packageName, hasWasm);
  if (packageReferencesProgramLocales(entries, manifest)) {
    for (const required of REQUIRED_LOCALE_FILES) {
      assert.ok(
        inputPaths.has(required),
        `${packageName}: corresponding source missing required locale build input ${required}`,
      );
    }
  }
  assertCargoWorkspaceCompleteness(entries, inputPaths, manifest, packageName);
  assertUpstreamCompleteness(entries, manifest, packageName, hasWasm);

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
): Map<string, Buffer> {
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
  return files;
}

function verifyNestedNpmArchive(
  tarBytes: Buffer,
  dep: DependencyArchiveRecord,
  packageName: string,
): Map<string, Buffer> {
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
  return files;
}

interface PreparedArchiveEntries {
  readonly files: ReadonlyMap<string, Buffer>;
  readonly symlinks: ReadonlyMap<string, string>;
}

interface SourceArchiveLookup {
  readonly entries: ReadonlyMap<string, Buffer>;
  readonly preparedArchives: readonly FileDigestRecord[];
  readonly preparedFiles: Map<string, PreparedArchiveEntries>;
  readonly nestedCargo: ReadonlyMap<string, ReadonlyMap<string, Buffer>>;
  readonly nestedNpm: ReadonlyMap<string, ReadonlyMap<string, Buffer>>;
}

function cachedPreparedArchiveFiles(
  lookup: SourceArchiveLookup,
  archivePath: string,
  packageName: string,
): PreparedArchiveEntries | undefined {
  const cached = lookup.preparedFiles.get(archivePath);
  if (cached) return cached;
  const tarBytes = lookup.entries.get(archivePath);
  if (!tarBytes) return undefined;
  const parsed = readDeterministicTarGzEntries(tarBytes, `${packageName} ${archivePath}`, true);
  lookup.preparedFiles.set(archivePath, parsed);
  return parsed;
}

function escapesArchiveRoot(relPath: string): boolean {
  return (
    !relPath ||
    relPath === "." ||
    relPath === ".." ||
    relPath.startsWith("/") ||
    relPath.startsWith("../")
  );
}

function expandFirstPreparedSymlink(
  symlinks: ReadonlyMap<string, string>,
  relPath: string,
): string | undefined {
  const parts = relPath.split("/");
  for (let index = 0; index < parts.length; index++) {
    const prefix = parts.slice(0, index + 1).join("/");
    const target = symlinks.get(prefix);
    if (!target) continue;
    if (target.startsWith("/")) return undefined;
    const baseDir = index === 0 ? "" : parts.slice(0, index).join("/");
    const resolvedPrefix = posix.normalize(baseDir ? `${baseDir}/${target}` : target);
    if (escapesArchiveRoot(resolvedPrefix)) return undefined;
    const rest = parts.slice(index + 1).join("/");
    return rest ? posix.normalize(`${resolvedPrefix}/${rest}`) : resolvedPrefix;
  }
  return undefined;
}

function resolvePreparedEntryBytes(
  archive: PreparedArchiveEntries,
  innerPath: string,
): Buffer | undefined {
  let current = posix.normalize(innerPath);
  for (let hops = 0; hops < 8; hops++) {
    if (escapesArchiveRoot(current)) return undefined;
    const file = archive.files.get(current);
    if (file) return file;
    const expanded = expandFirstPreparedSymlink(archive.symlinks, current);
    if (!expanded) return undefined;
    current = expanded;
  }
  return undefined;
}

function readPreparedArchiveBytes(
  lookup: SourceArchiveLookup,
  relPath: string,
  packageName: string,
): Buffer | undefined {
  const direct = lookup.entries.get(`prepared/${relPath}`);
  if (direct) return direct;
  for (const archive of lookup.preparedArchives) {
    if (!archive.path.startsWith("prepared/") || !archive.path.endsWith(".tar.gz")) continue;
    const sourceDir = archive.path.slice("prepared/".length, -".tar.gz".length);
    if (!relPath.startsWith(`${sourceDir}/`)) continue;
    const parsed = cachedPreparedArchiveFiles(lookup, archive.path, packageName);
    if (!parsed) continue;
    const innerPath = `${basename(sourceDir)}/${relPath.slice(sourceDir.length + 1)}`;
    const found = resolvePreparedEntryBytes(parsed, innerPath);
    if (found) return found;
  }
  return undefined;
}

function resolveSourceArchiveLicenseBytes(
  lookup: SourceArchiveLookup,
  component: SpdxComponentRecord,
  path: string,
  packageName: string,
): Buffer | undefined {
  if (component.role === "npm-dependency") {
    const prefix = npmArchiveSlug(component.name, component.version);
    const relFile = path.slice(`npm/${component.name}-${component.version}/`.length);
    return lookup.nestedNpm
      .get(`${component.name}@${component.version}`)
      ?.get(`${prefix}/${relFile}`);
  }
  const cargoPrefix = `cargo/${component.name}-${component.version}/`;
  if (path.startsWith(cargoPrefix)) {
    const relFile = path.slice(cargoPrefix.length);
    const dirPrefix = `${component.name}-${component.version}`;
    return lookup.nestedCargo
      .get(`${component.name}@${component.version}`)
      ?.get(`${dirPrefix}/${relFile}`);
  }
  return lookup.entries.get(`repo/${path}`) ?? readPreparedArchiveBytes(lookup, path, packageName);
}

function assertComponentSourceArchiveTexts(
  lookup: SourceArchiveLookup,
  component: SpdxComponentRecord,
  packageName: string,
): void {
  assert.ok(
    component.licenseTexts.length > 0,
    `${packageName}: ${component.name} has no license texts`,
  );
  for (const licenseRef of component.licenseTexts) {
    if (!inSourceArchive(component, licenseRef.path)) continue;
    const bytes = resolveSourceArchiveLicenseBytes(lookup, component, licenseRef.path, packageName);
    assert.ok(
      bytes,
      `${packageName}: corresponding source missing ${component.name} license text ${licenseRef.path}`,
    );
    assert.equal(
      sha256(bytes),
      licenseRef.sha256,
      `${packageName}: corresponding source ${component.name} license hash differs: ${licenseRef.path}`,
    );
  }
}

function parseExternalLockPackages(
  content: string,
): { readonly name: string; readonly version: string; readonly source: string }[] {
  const packages: { readonly name: string; readonly version: string; readonly source: string }[] =
    [];
  const blocks = content.split(/^\[\[package\]\]\s*$/m).slice(1);
  for (const block of blocks) {
    const name = block.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
    const version = block.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1];
    const source = block.match(/^\s*source\s*=\s*"([^"]+)"/m)?.[1];
    if (name && version && source) packages.push({ name, version, source });
  }
  return packages;
}

function isActiveCargoLockForArchive(
  entries: ReadonlyMap<string, Buffer>,
  manifest: CorrespondingSourceManifest,
  lockPath: string,
  builtWasms: ReadonlySet<string>,
  repoPaths: readonly string[],
  rootInWorkspace: boolean,
  preparing: boolean,
): boolean {
  if (lockPath.startsWith("prepared/")) return true;
  if (lockPath === PREPARING_CRATES_LOCK) return preparing;
  if (lockPath === "Cargo.lock") return rootInWorkspace;
  const prefix = `${manifest.sourceDirectory}/`;
  if (!lockPath.startsWith(prefix)) return false;
  if (lockPath === `${prefix}Cargo.lock`) return true;
  if (lockPath === `${prefix}producer/Cargo.lock`) return builtWasms.size > 0;
  const manifestRel = lockPath.replace(/Cargo\.lock$/, "Cargo.toml");
  const text = entries.get(`repo/${manifestRel}`)?.toString("utf8");
  if (!text) return false;
  const bins = cargoManifestBinNamesFromFiles(text, manifestRel, repoPaths);
  return bins.some((bin) => builtWasms.has(`${bin}.wasm`));
}

function assertActiveCargoLocksVendored(
  entries: ReadonlyMap<string, Buffer>,
  manifest: CorrespondingSourceManifest,
  depArchiveKeys: ReadonlySet<string>,
  packageName: string,
): void {
  const preparing = archivedFamilyPrepares(entries, manifest);
  if (!manifest.cargoVendorConfig) return;
  const rootCargoText = entries.get("repo/Cargo.toml")?.toString("utf8");
  const rootInWorkspace = rootCargoText
    ? packageInRootCargoWorkspace(
        manifest.sourceDirectory,
        parseCargoWorkspacePaths(rootCargoText).members,
      )
    : false;
  const builtWasms = new Set(
    manifest.artifacts
      .filter((item) => item.path.endsWith(".wasm"))
      .map((item) => basename(item.path)),
  );
  const repoPaths = manifest.buildInputs.map((item) => item.path);
  for (const lock of manifest.lockedDependencies.cargoLocks) {
    const active = isActiveCargoLockForArchive(
      entries,
      manifest,
      lock.path,
      builtWasms,
      repoPaths,
      rootInWorkspace,
      preparing,
    );
    if (!active) continue;
    const lockEntryPath = lock.path.startsWith("prepared/") ? lock.path : `repo/${lock.path}`;
    const lockBytes = entries.get(lockEntryPath);
    if (!lockBytes) continue;
    for (const pkg of parseExternalLockPackages(lockBytes.toString("utf8"))) {
      assert.ok(
        depArchiveKeys.has(`cargo:${pkg.name}@${pkg.version}`),
        `${packageName}: corresponding source missing lockfile Cargo crate source ${pkg.name}@${pkg.version} from ${lock.path}`,
      );
    }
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
    const lockEntryPath = lock.path.startsWith("prepared/") ? lock.path : `repo/${lock.path}`;
    const lockBytes = assertTarEntryRecord(
      entries,
      lockEntryPath,
      lock,
      `${packageName} cargo lock`,
    );
    addLockFileChecksums(lockBytes.toString("utf8"), lockChecksums);
  }
  assertUniqueSpdxComponents(spdx.components, packageName);
  const npmComponents = spdx.components.filter((item) => item.role === "npm-dependency");
  const nestedCargo = new Map<string, Map<string, Buffer>>();
  const nestedNpm = new Map<string, Map<string, Buffer>>();

  for (const dep of manifest.dependencyArchives) {
    const tarBytes = entries.get(dep.path);
    assert.ok(tarBytes, `${packageName}: missing nested dependency archive ${dep.path}`);
    if (dep.ecosystem === "cargo") {
      nestedCargo.set(
        `${dep.name}@${dep.version}`,
        verifyNestedCargoArchive(tarBytes, dep, lockChecksums, packageName),
      );
    } else {
      nestedNpm.set(`${dep.name}@${dep.version}`, verifyNestedNpmArchive(tarBytes, dep, packageName));
    }
  }

  const lookup: SourceArchiveLookup = {
    entries,
    preparedArchives: manifest.preparedArchives ?? [],
    preparedFiles: new Map(),
    nestedCargo,
    nestedNpm,
  };
  for (const component of spdx.components) {
    assertComponentSourceArchiveTexts(lookup, component, packageName);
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
  assertActiveCargoLocksVendored(entries, manifest, depArchiveKeys, packageName);

  for (const pkg of npmComponents) {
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
  const preparing = preparingInputsAt(repoRoot, receipt.sourceCommit, sourceDirectory, pkgFiles);
  const expectedShared = listTrackedFiles(
    repoRoot,
    receipt.sourceCommit,
    sharedBuildPaths(hasPkgCargo).concat(workspacePaths, preparingStepPaths(preparing)),
  );
  const byPath = new Map(manifest.buildInputs.map((item) => [item.path, item]));
  for (const tracked of pkgFiles.concat(expectedShared)) {
    const recorded = byPath.get(tracked.path);
    assert.ok(
      recorded,
      `${packageName}: corresponding source omits tracked file ${tracked.path} at ${receipt.sourceCommit}`,
    );
    const expectedBytes = trackedFileBytes(repoRoot, receipt.sourceCommit, tracked.path);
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
  for (const file of manifest.preparedFiles ?? []) {
    assertTarEntryRecord(entries, file.path, file, `${packageName} prepared file`);
    accounted.add(file.path);
  }
  for (const archive of manifest.preparedArchives ?? []) {
    assertTarEntryRecord(entries, archive.path, archive, `${packageName} prepared archive`);
    accounted.add(archive.path);
  }
  for (const patch of manifest.patches) {
    assertTarEntryRecord(entries, `repo/${patch.path}`, patch, `${packageName} patch`);
  }
  for (const license of manifest.licenseFiles.concat(manifest.sourceLicenseTexts ?? [])) {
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
  assertPreparedProducerCompleteness(entries, manifest, packageName, sortedExpected);
  assertLicenseAndDependencyCompleteness(entries, manifest, packageName, expectedSpdx);
  assertSourceLicenseTextsPinned(entries, manifest, packageName);
  assertArchivedMarkersCovered(entries, manifest, expectedSpdx ?? manifest.spdx, packageName);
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

function hydratePreparedSources(
  destination: string,
  repoRoot: string,
  manifest: CorrespondingSourceManifest,
): void {
  for (const archive of manifest.preparedArchives ?? []) {
    if (!archive.path.startsWith("prepared/")) continue;
    const rel = archive.path.slice("prepared/".length);
    const targetParent = resolve(repoRoot, dirname(rel));
    mkdirSync(targetParent, { recursive: true });
    execFileSync("tar", ["-xzf", resolve(destination, archive.path), "-C", targetParent], {
      timeout: localCommandTimeoutMs,
    });
  }
}

const npmPackageName = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;

/**
 * Unpacks each npm dependency archive at `<sourceDirectory>/node_modules/<name>`, where the
 * package's build resolves it. A package bundles one version of each npm package, so one
 * directory per name holds them all.
 */
function hydrateNpmDependencies(
  destination: string,
  repoRoot: string,
  manifest: CorrespondingSourceManifest,
): void {
  for (const archive of manifest.dependencyArchives) {
    if (archive.ecosystem !== "npm") continue;
    assert.match(archive.name, npmPackageName, `${manifest.packageName}: npm archive name`);
    const target = resolve(repoRoot, manifest.sourceDirectory, "node_modules", archive.name);
    assert.ok(!existsSync(target), `${manifest.packageName}: two npm archives for ${archive.name}`);
    mkdirSync(target, { recursive: true });
    execFileSync(
      "tar",
      ["-xzf", resolve(destination, archive.path), "-C", target, "--strip-components=1"],
      { timeout: localCommandTimeoutMs },
    );
  }
}

/**
 * Extracts a verified corresponding-source archive into an isolated directory and hydrates
 * vendored Cargo sources + offline `.cargo/config.toml`, prepared source directories and npm
 * dependencies so an offline rebuild runs with zero network access and an empty CARGO_HOME.
 */
export interface OfflineBuildContext {
  readonly repoRoot: string;
  readonly upstreamRoot: string;
  readonly wasiLibcArchive?: string;
}

export function prepareExtractedOfflineBuild(
  archivePath: string,
  packageName: string,
  receipt: CorrespondingSourceReceipt,
  expectedArtifacts: readonly FileDigestRecord[],
  destination: string,
  verifyContext?: VerifySourceContext,
): OfflineBuildContext & { readonly manifest: CorrespondingSourceManifest } {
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
  const upstreamRoot = resolve(destination, "upstream");
  hydrateCargoVendorDir(destination, repoRoot, manifest);
  hydratePreparedSources(destination, repoRoot, manifest);
  hydrateNpmDependencies(destination, repoRoot, manifest);
  const wasiLibcArchive = manifest.toolchain.wasiSdk
    ? resolve(upstreamRoot, manifest.toolchain.wasiSdk.fork.sysrootAsset)
    : undefined;
  return { repoRoot, upstreamRoot, wasiLibcArchive, manifest };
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
    context: OfflineBuildContext,
  ) => Record<string, Uint8Array>,
  verifyContext?: VerifySourceContext,
): void {
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-source-reconstruct-"));
  try {
    const { manifest, repoRoot, upstreamRoot, wasiLibcArchive } = prepareExtractedOfflineBuild(
      archivePath,
      packageName,
      receipt,
      expectedArtifacts,
      scratch,
      verifyContext,
    );
    const outputs = reconstruct(scratch, manifest, { repoRoot, upstreamRoot, wasiLibcArchive });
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
