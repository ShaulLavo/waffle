import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, posix, relative, resolve, sep } from "node:path";
import { parseSync } from "oxc-parser";
import parseSpdx from "spdx-expression-parse";
import {
  cargoLicenseFiles,
  noticeFile,
  readCargoMetadata,
  selectedCargoPackages,
  wasiLibcNoticePaths,
  wasmFile,
} from "./program-notices.ts";
import { parseWasiLibcPin, readWasiLibcPin } from "./wasi-libc-install.ts";
import {
  assertCategoryPermitted,
  assertGpl2OnlyCompatible,
  combineEffectiveSpdx,
  evaluateSpdxExpression,
  normalizeUpstreamLicenseLabel,
  type LicenseCategory,
  type LicensePolicy,
} from "./program-spdx.ts";

export interface LicenseTextRecord {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface SpdxComponentRecord {
  readonly name: string;
  readonly version: string;
  readonly role: "package" | "upstream" | "cargo-dependency" | "npm-dependency" | "wasi-libc";
  readonly source?: string | null;
  readonly declaredSpdx: string;
  readonly selectedBranches: string[];
  readonly effectiveSpdx: string;
  readonly category: LicenseCategory;
  readonly licenseTexts: { readonly path: string; readonly sha256: string }[];
}

export interface ArtifactSpdxBinding {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly effectiveSpdx: string;
  readonly selectedBranches: string[];
  readonly category: LicenseCategory;
  readonly componentCount: number;
}

export interface PackageSpdxClosure {
  readonly schema: "waffle-spdx-closure/1";
  readonly policy: LicensePolicy;
  readonly inBaseClosure: boolean;
  readonly declaredSpdx: string;
  readonly selectedBranches: string[];
  readonly effectiveSpdx: string;
  readonly category: LicenseCategory;
  readonly licenseTexts: LicenseTextRecord[];
  readonly components: SpdxComponentRecord[];
  readonly artifacts: ArtifactSpdxBinding[];
}

export interface ResolvedCargoManifest {
  readonly manifestPath: string;
  readonly lockPath: string;
  readonly roots: string[];
  readonly metadata: unknown;
}

export interface ResolvedCargoGraphs {
  readonly manifests: ResolvedCargoManifest[];
  readonly selected: Map<string, Record<string, unknown>>;
}

export interface ResolvedNpmPackage {
  readonly name: string;
  readonly version: string;
  readonly directory: string;
  readonly manifest: Record<string, unknown>;
  readonly declaredSpdx: string;
  readonly licenseFiles: string[];
}

export interface CollectSpdxOptions {
  readonly repoRoot: string;
  readonly sourceCommit?: string;
  readonly packageName: string;
  readonly packageDirectory: string;
  readonly sourceRoot: string;
  readonly packedRoot: string;
  readonly manifest: Record<string, unknown>;
  readonly artifacts: readonly {
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
  }[];
  readonly inBaseClosure: boolean;
  readonly allowCopyleftFamilies: ReadonlySet<string>;
  readonly cargoMetadataCache?: Map<string, unknown>;
}

const LICENSE_FILE_PATTERN = /^(licen[cs]e|copying|notice|unlicense)([._-]|$)/i;
const PINNED_LICENSES_DIR = resolve(import.meta.dirname, "licenses") + sep;
const WASI_LIBC_SPDX = "Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT";
const WASI_LIBC_PIN_REPO_PATH = "packages/waffle/scripts/wasi-libc.json";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function readJsonIfExists(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  assert.ok(isRecord(parsed), `Expected JSON object: ${path}`);
  return parsed;
}

function lstatIfExists(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function cleanRelativePath(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\\")) return false;
  return path
    .split("/")
    .every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

/**
 * Resolve a canonical packed-archive member path under `root`, rejecting absolute paths,
 * `.`/`..`/empty segments, backslashes, and symlinks at every path segment.
 */
function resolvePackedFile(root: string, relPath: string): string | undefined {
  if (!cleanRelativePath(relPath)) return undefined;
  const segments = relPath.split("/");
  let current = resolve(root);
  for (let i = 0; i < segments.length; i++) {
    current = resolve(current, segments[i]!);
    const stat = lstatIfExists(current);
    if (!stat) return undefined;
    if (i === segments.length - 1) return stat.isFile() ? current : undefined;
    if (!stat.isDirectory()) return undefined;
  }
  return undefined;
}

function readLocalFile(root: string, relPath: string): LicenseTextRecord {
  assert.ok(cleanRelativePath(relPath), `License path escapes root: ${relPath}`);
  const full = resolvePackedFile(root, relPath);
  if (!full) {
    const candidate = resolve(resolve(root), relPath);
    assert.ok(existsSync(candidate), `Missing required license text: ${relPath}`);
    throw new Error(`License text is not a regular file: ${relPath}`);
  }
  const bytes = readFileSync(full);
  assert.ok(bytes.length > 0, `Empty license text: ${relPath}`);
  return { path: relPath, bytes: bytes.length, sha256: sha256(bytes) };
}

export function resolvePackageLicensePolicy(
  packageName: string,
  packageDirectory: string,
  inBaseClosure: boolean,
  allowCopyleftFamilies: ReadonlySet<string>,
): LicensePolicy {
  const optedIn =
    allowCopyleftFamilies.has(packageName) || allowCopyleftFamilies.has(packageDirectory);
  if (inBaseClosure && optedIn) {
    throw new Error(
      `Copyleft opt-in is forbidden for ${packageName}: @waffle-os/base and its transitive closure must remain strictly permissive`,
    );
  }
  return optedIn ? "copyleft-opt-in" : "permissive";
}

function inferLicenseFromText(content: string, context: string): string {
  if (content.includes("Permission is hereby granted, free of charge")) return "MIT";
  if (
    content.includes("Copyright (C) Lucent Technologies") &&
    content.includes("LUCENT DISCLAIMS ALL WARRANTIES")
  ) {
    return "LicenseRef-Lucent-One-True-Awk";
  }
  if (content.includes("GNU GENERAL PUBLIC LICENSE") && content.includes("Version 3")) {
    return "GPL-3.0-or-later";
  }
  if (content.includes("Apache License") && content.includes("Version 2.0")) return "Apache-2.0";
  if (content.includes("SPDX-License-Identifier: BSD-2-Clause")) return "BSD-2-Clause";
  if (content.includes("PYTHON SOFTWARE FOUNDATION LICENSE VERSION 2")) return "PSF-2.0";
  throw new Error(`${context}: cannot infer SPDX identifier from LICENSE text`);
}

function collectRootLicenseTexts(packedRoot: string): LicenseTextRecord[] {
  return readdirSync(packedRoot)
    .filter((name) => LICENSE_FILE_PATTERN.test(name))
    .sort()
    .map((name) => readLocalFile(packedRoot, name));
}

function collectNestedLicenseTexts(
  packedRoot: string,
  artifacts: readonly { readonly path: string }[],
): LicenseTextRecord[] {
  const found: LicenseTextRecord[] = [];
  for (const artifact of artifacts) {
    if (!/(?:THIRD_PARTY_NOTICES|\.NOTICES)\.txt$/i.test(artifact.path)) continue;
    found.push(readLocalFile(packedRoot, artifact.path));
  }
  const licensesDir = resolve(packedRoot, "licenses");
  if (existsSync(licensesDir) && lstatSync(licensesDir).isDirectory()) {
    collectDirectoryLicenses(packedRoot, licensesDir, found);
  }
  const cpythonLicense = resolve(packedRoot, "third-party/cpython/LICENSE");
  if (existsSync(cpythonLicense)) {
    found.push(readLocalFile(packedRoot, "third-party/cpython/LICENSE"));
  }
  return found;
}

function collectDirectoryLicenses(
  packedRoot: string,
  directory: string,
  target: LicenseTextRecord[],
): void {
  const entries = readdirSync(directory, { withFileTypes: true }).toSorted((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const full = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      collectDirectoryLicenses(packedRoot, full, target);
      continue;
    }
    if (!entry.isFile() || entry.name.endsWith(".json") || entry.name === "README.md") continue;
    const rel = relative(packedRoot, full).split(sep).join("/");
    target.push(readLocalFile(packedRoot, rel));
  }
}

function mergeLicenseTexts(records: readonly LicenseTextRecord[]): LicenseTextRecord[] {
  const byPath = new Map<string, LicenseTextRecord>();
  for (const item of records) byPath.set(item.path, item);
  return Array.from(byPath.values()).sort((a, b) => a.path.localeCompare(b.path));
}

function buildComponent(
  name: string,
  version: string,
  role: SpdxComponentRecord["role"],
  rawSpdx: string,
  policy: LicensePolicy,
  licenseTexts: readonly { readonly path: string; readonly sha256: string }[],
  context: string,
  source?: string | null,
): SpdxComponentRecord {
  const normalizedLabel = normalizeUpstreamLicenseLabel(rawSpdx);
  const evaluation = evaluateSpdxExpression(normalizedLabel, policy, context);
  return {
    name,
    version,
    role,
    ...(source !== undefined ? { source } : {}),
    declaredSpdx: evaluation.declared,
    selectedBranches: evaluation.selectedBranches,
    effectiveSpdx: evaluation.effectiveSpdx,
    category: evaluation.category,
    licenseTexts: Array.from(licenseTexts).sort((a, b) => a.path.localeCompare(b.path)),
  };
}

function assertExpectedLicenseFile(
  packedRoot: string,
  licensePath: unknown,
  licenseSha256: unknown,
  context: string,
  packedTexts: readonly LicenseTextRecord[] = [],
): LicenseTextRecord | undefined {
  if (typeof licensePath !== "string" || !licensePath.length) return undefined;
  const resolvedRoot = resolve(packedRoot);
  const full = resolve(resolvedRoot, licensePath);
  assert.ok(full.startsWith(resolvedRoot + sep), `License path escapes root: ${licensePath}`);
  if (existsSync(full)) {
    const record = readLocalFile(packedRoot, licensePath);
    if (typeof licenseSha256 === "string" && licenseSha256.length > 0) {
      assert.equal(
        record.sha256,
        licenseSha256,
        `${context}: license file SHA-256 mismatch for ${licensePath}`,
      );
    }
    return record;
  }
  if (typeof licenseSha256 === "string" && licenseSha256.length > 0) {
    const matched = packedTexts.find((item) => item.sha256 === licenseSha256);
    if (matched) return matched;
  }
  throw new Error(
    `${context}: Missing required license text: ${licensePath}${typeof licenseSha256 === "string" && licenseSha256.length > 0 ? ` (no packed license text matched SHA-256 ${licenseSha256})` : ""}`,
  );
}

function upstreamVersion(upstream: Record<string, unknown>): string {
  if (typeof upstream.version === "string") return upstream.version;
  if (typeof upstream.revision === "string") return upstream.revision;
  return "pinned";
}

function upstreamLicenseString(entry: Record<string, unknown>): string | undefined {
  if (typeof entry.license === "string") return entry.license;
  if (typeof entry.spdx === "string") return entry.spdx;
  return undefined;
}

function collectSourcesLockEntry(
  entry: Record<string, unknown>,
  defaultName: string,
  options: CollectSpdxOptions,
  policy: LicensePolicy,
  rootTexts: readonly LicenseTextRecord[],
  packedTexts: readonly LicenseTextRecord[],
): { readonly component?: SpdxComponentRecord; readonly extraTexts: LicenseTextRecord[] } {
  const rawLicense = upstreamLicenseString(entry);
  if (rawLicense === undefined) return { extraTexts: [] };
  const name = typeof entry.name === "string" ? entry.name : defaultName;
  const version = upstreamVersion(entry);
  const pinnedText = assertExpectedLicenseFile(
    options.packedRoot,
    entry.licensePath,
    entry.licenseSha256,
    `${options.packageName} sources.lock.json (${name})`,
    packedTexts,
  );
  const refs = pinnedText
    ? [{ path: pinnedText.path, sha256: pinnedText.sha256 }]
    : rootTexts.map((item) => ({ path: item.path, sha256: item.sha256 }));
  const component = buildComponent(
    name,
    version,
    "upstream",
    rawLicense,
    policy,
    refs,
    `${options.packageName} upstream ${name}`,
  );
  if (component.category === "copyleft") {
    assertCopyleftTextPacked(options.packedRoot, options.packageName, component.effectiveSpdx);
  }
  return { component, extraTexts: pinnedText ? [pinnedText] : [] };
}

function collectNestedSourcesLockEntries(
  container: Record<string, unknown>,
  options: CollectSpdxOptions,
  policy: LicensePolicy,
  rootTexts: readonly LicenseTextRecord[],
  packedTexts: readonly LicenseTextRecord[],
  components: SpdxComponentRecord[],
  extraTexts: LicenseTextRecord[],
): void {
  for (const key of Object.keys(container).toSorted()) {
    const entry = container[key];
    if (!isRecord(entry)) continue;
    const collected = collectSourcesLockEntry(entry, key, options, policy, rootTexts, packedTexts);
    if (collected.component) components.push(collected.component);
    extraTexts.push(...collected.extraTexts);
  }
}

function collectSourcesLockComponents(
  options: CollectSpdxOptions,
  policy: LicensePolicy,
  rootTexts: readonly LicenseTextRecord[],
  packedTexts: readonly LicenseTextRecord[],
): { readonly components: SpdxComponentRecord[]; readonly extraTexts: LicenseTextRecord[] } {
  const lock = readJsonIfExists(resolve(options.sourceRoot, "sources.lock.json"));
  if (!lock || !isRecord(lock.upstream)) return { components: [], extraTexts: [] };
  const components: SpdxComponentRecord[] = [];
  const extraTexts: LicenseTextRecord[] = [];
  const primary = collectSourcesLockEntry(
    lock.upstream,
    options.packageDirectory,
    options,
    policy,
    rootTexts,
    packedTexts,
  );
  if (primary.component) {
    components.push(primary.component);
    extraTexts.push(...primary.extraTexts);
    if (isRecord(lock.upstream.bundled)) {
      collectNestedSourcesLockEntries(
        lock.upstream.bundled,
        options,
        policy,
        rootTexts,
        packedTexts,
        components,
        extraTexts,
      );
    }
    return { components, extraTexts };
  }
  collectNestedSourcesLockEntries(
    lock.upstream,
    options,
    policy,
    rootTexts,
    packedTexts,
    components,
    extraTexts,
  );
  return { components, extraTexts };
}

function assertCopyleftTextPacked(
  packedRoot: string,
  packageName: string,
  effectiveSpdx: string,
): void {
  const names = readdirSync(packedRoot).filter((file) => /^(LICEN[CS]E|COPYING)/i.test(file));
  const texts = names.map((file) => readFileSync(resolve(packedRoot, file), "utf8"));
  const tokens = effectiveSpdx.split(/\s+AND\s+/);
  if (tokens.some((token) => token.startsWith("GPL-3.0"))) {
    const hasGpl3 = texts.some(
      (content) => content.includes("GNU GENERAL PUBLIC LICENSE") && content.includes("Version 3"),
    );
    assert.ok(hasGpl3, `${packageName}: missing packed GPL-3.0 license text`);
  }
  if (tokens.some((token) => token.startsWith("GPL-2.0"))) {
    const hasGpl2 = texts.some(
      (content) => content.includes("GNU GENERAL PUBLIC LICENSE") && content.includes("Version 2"),
    );
    assert.ok(hasGpl2, `${packageName}: missing packed GPL-2.0 license text`);
  }
}

function collectBuildRecipeComponent(
  options: CollectSpdxOptions,
  policy: LicensePolicy,
  existingUpstream: boolean,
  rootTexts: readonly LicenseTextRecord[],
): SpdxComponentRecord | undefined {
  const recipe = readJsonIfExists(resolve(options.sourceRoot, "build-recipe.json"));
  if (!recipe) return undefined;
  if (isRecord(recipe.upstream) && typeof recipe.upstream.license === "string") {
    const name =
      typeof recipe.upstream.repository === "string"
        ? recipe.upstream.repository
        : options.packageDirectory;
    const version =
      typeof recipe.upstream.revision === "string" ? recipe.upstream.revision : "pinned";
    const component = buildComponent(
      name,
      version,
      "upstream",
      recipe.upstream.license,
      policy,
      rootTexts.map((item) => ({ path: item.path, sha256: item.sha256 })),
      `${options.packageName} build-recipe.json`,
    );
    return existingUpstream ? undefined : component;
  }
  if (existingUpstream || typeof recipe.upstream !== "string") return undefined;
  const knownRecipeSpdx: ReadonlyMap<string, string> = new Map([
    ["BurntSushi/ripgrep", "Unlicense OR MIT"],
    ["uutils/sed", "MIT"],
  ]);
  const declared = knownRecipeSpdx.get(recipe.upstream);
  if (!declared) return undefined;
  const version = typeof recipe.revision === "string" ? recipe.revision : "pinned";
  return buildComponent(
    recipe.upstream,
    version,
    "upstream",
    declared,
    policy,
    rootTexts.map((item) => ({ path: item.path, sha256: item.sha256 })),
    `${options.packageName} build-recipe.json`,
  );
}

function provenanceName(receipt: Record<string, unknown>, file: string): string {
  if (typeof receipt.repository === "string") return `${receipt.repository} (${file})`;
  if (isRecord(receipt.upstream) && typeof receipt.upstream.name === "string") {
    return `${receipt.upstream.name} (${file})`;
  }
  return file;
}

function provenanceVersion(receipt: Record<string, unknown>): string {
  if (typeof receipt.revision === "string") return receipt.revision;
  if (isRecord(receipt.upstream) && typeof receipt.upstream.version === "string") {
    return receipt.upstream.version;
  }
  return "pinned";
}

function collectProvenanceFiles(
  provenanceDir: string,
  options: CollectSpdxOptions,
  policy: LicensePolicy,
  rootRefs: readonly { readonly path: string; readonly sha256: string }[],
): { readonly components: SpdxComponentRecord[]; readonly extraTexts: LicenseTextRecord[] } {
  if (!existsSync(provenanceDir) || !lstatSync(provenanceDir).isDirectory()) {
    return { components: [], extraTexts: [] };
  }
  const files = readdirSync(provenanceDir)
    .filter((name) => name.endsWith(".source.json"))
    .sort();
  const components: SpdxComponentRecord[] = [];
  const extraTexts: LicenseTextRecord[] = [];
  for (const file of files) {
    const receipt = readJsonIfExists(resolve(provenanceDir, file));
    const spdx = receipt ? extractProvenanceSpdx(receipt) : undefined;
    if (!receipt || !spdx) continue;
    const licenseObj = isRecord(receipt.license) ? receipt.license : undefined;
    const pinnedText = assertExpectedLicenseFile(
      options.packedRoot,
      licenseObj?.localPath,
      licenseObj?.sha256,
      `${options.packageName} provenance/${file}`,
    );
    if (pinnedText) extraTexts.push(pinnedText);
    const refs = pinnedText ? [{ path: pinnedText.path, sha256: pinnedText.sha256 }] : rootRefs;
    components.push(
      buildComponent(
        provenanceName(receipt, file),
        provenanceVersion(receipt),
        "upstream",
        spdx,
        policy,
        refs,
        `${options.packageName} provenance/${file}`,
      ),
    );
  }
  return { components, extraTexts };
}

function collectProvenanceComponents(
  options: CollectSpdxOptions,
  policy: LicensePolicy,
  rootTexts: readonly LicenseTextRecord[],
): { readonly components: SpdxComponentRecord[]; readonly extraTexts: LicenseTextRecord[] } {
  const rootRefs = rootTexts.map((item) => ({ path: item.path, sha256: item.sha256 }));
  const { components, extraTexts } = collectProvenanceFiles(
    resolve(options.sourceRoot, "provenance"),
    options,
    policy,
    rootRefs,
  );
  const cpythonProvenance = readJsonIfExists(
    resolve(options.sourceRoot, "third-party/cpython/provenance.json"),
  );
  if (!cpythonProvenance) return { components, extraTexts };
  const cpythonLicense = readLocalFile(options.packedRoot, "third-party/cpython/LICENSE");
  extraTexts.push(cpythonLicense);
  const version =
    typeof cpythonProvenance.release === "string" ? cpythonProvenance.release : "CPython";
  components.push(
    buildComponent(
      "cpython",
      version,
      "upstream",
      "PSF-2.0",
      policy,
      [{ path: cpythonLicense.path, sha256: cpythonLicense.sha256 }],
      `${options.packageName} cpython`,
    ),
  );
  return { components, extraTexts };
}

function extractProvenanceSpdx(receipt: Record<string, unknown>): string | undefined {
  if (typeof receipt.license === "string") return receipt.license;
  if (isRecord(receipt.license) && typeof receipt.license.spdx === "string") {
    return receipt.license.spdx;
  }
  return undefined;
}

export interface LocalSourceReference {
  readonly sourceDir: string;
  readonly targets: string[];
}

function parseCargoBinNamesFromText(
  cargoTomlText: string,
  siblingPaths: readonly string[],
  manifestDirRel: string,
): string[] {
  const names = new Set<string>();
  for (const section of cargoTomlText.split(/\n(?=\[\[?)/)) {
    if (!section.startsWith("[[bin]]")) continue;
    const binName = section.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
    if (binName) names.add(binName);
  }
  const binPrefix = manifestDirRel ? `${manifestDirRel}/src/bin/` : "src/bin/";
  const mainPath = manifestDirRel ? `${manifestDirRel}/src/main.rs` : "src/main.rs";
  const pkgSection = cargoTomlText.match(/\[package\][\s\S]*?(?=\n\[|$)/)?.[0];
  const pkgName = pkgSection?.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
  for (const path of siblingPaths) {
    if (path === mainPath && pkgName) names.add(pkgName);
    if (!path.startsWith(binPrefix) || !path.endsWith(".rs")) continue;
    const rest = path.slice(binPrefix.length);
    if (!rest.includes("/")) names.add(rest.slice(0, -3));
  }
  return Array.from(names).sort();
}

export function cargoManifestBinNamesFromFiles(
  cargoTomlText: string,
  manifestRelPath: string,
  repoPaths: readonly string[],
): string[] {
  const manifestDir = posix.dirname(manifestRelPath);
  const dirRel = manifestDir === "." ? "" : manifestDir;
  return parseCargoBinNamesFromText(cargoTomlText, repoPaths, dirRel);
}

export function cargoManifestBinNames(manifestPath: string): string[] {
  if (!existsSync(manifestPath)) return [];
  const manifestDir = dirname(manifestPath);
  const siblings: string[] = [];
  if (existsSync(resolve(manifestDir, "src/main.rs"))) siblings.push("src/main.rs");
  const binDir = resolve(manifestDir, "src/bin");
  const entries = existsSync(binDir) && lstatSync(binDir).isDirectory() ? readdirSync(binDir) : [];
  for (const entry of entries) {
    if (entry.endsWith(".rs")) siblings.push(`src/bin/${entry}`);
  }
  return parseCargoBinNamesFromText(readFileSync(manifestPath, "utf8"), siblings, "");
}

export function cargoManifestLocalSourceRefsFromText(
  cargoTomlText: string,
  manifestRelPath: string,
  sourceDirectory: string,
): LocalSourceReference[] {
  const manifestDir = posix.dirname(manifestRelPath);
  const sourcesPrefix = `${sourceDirectory}/.sources/`;
  const byDir = new Map<string, Set<string>>();
  for (const match of cargoTomlText.matchAll(/\bpath\s*=\s*"([^"]+)"/g)) {
    const rawTarget = match[1];
    if (!rawTarget) continue;
    const normalized = posix.normalize(posix.join(manifestDir, rawTarget));
    if (!normalized.startsWith(sourcesPrefix)) continue;
    const rest = normalized.slice(sourcesPrefix.length);
    const slash = rest.indexOf("/");
    const dirName = slash >= 0 ? rest.slice(0, slash) : rest;
    if (!dirName || dirName === "." || dirName === "..") continue;
    const sourceDir = `${sourcesPrefix}${dirName}`;
    const targetRel = slash >= 0 ? rest.slice(slash + 1) : "";
    const existing = byDir.get(sourceDir) ?? new Set<string>();
    if (targetRel) existing.add(targetRel);
    byDir.set(sourceDir, existing);
  }
  return Array.from(byDir.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([sourceDir, targets]) => ({ sourceDir, targets: Array.from(targets).sort() }));
}

export function cargoManifestLocalSourceRefs(
  manifestPath: string,
  repoRoot: string,
  sourceDirectory: string,
): LocalSourceReference[] {
  if (!existsSync(manifestPath)) return [];
  const rel = relative(repoRoot, manifestPath).split(sep).join("/");
  return cargoManifestLocalSourceRefsFromText(
    readFileSync(manifestPath, "utf8"),
    rel,
    sourceDirectory,
  );
}

function hasPinnedArchiveReceipt(
  sourceDirectory: string,
  fileTexts: ReadonlyMap<string, string>,
): boolean {
  for (const name of ["build-recipe.json", "sources.lock.json"]) {
    const text = fileTexts.get(`${sourceDirectory}/${name}`);
    if (!text) continue;
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) continue;
    if (typeof parsed.archiveSha256 === "string" && parsed.archiveSha256.length > 0) return true;
    if (isRecord(parsed.upstream) && typeof parsed.upstream.archiveSha256 === "string") return true;
  }
  return false;
}

function collectDotSourceRefs(text: string, dirs: Set<string>): void {
  for (const match of text.matchAll(/\.sources\/([a-z0-9._-]+)/gi)) {
    if (match[1]) dirs.add(`.sources/${match[1]}`);
  }
}

export function detectPreparedCargoWorkspacesFromTexts(
  sourceDirectory: string,
  fileTexts: ReadonlyMap<string, string>,
  hasTrackedCargoToml: boolean,
): string[] {
  if (hasTrackedCargoToml) return [];
  if (!hasPinnedArchiveReceipt(sourceDirectory, fileTexts)) return [];
  const scriptPrefix = `${sourceDirectory}/scripts/`;
  const dirs = new Set<string>();
  let invokesCargo = false;
  for (const [path, text] of fileTexts) {
    if (!path.startsWith(scriptPrefix) || !path.endsWith(".ts") || path.endsWith(".test.ts")) {
      continue;
    }
    if (/\bcargo\b/.test(text) && /["']cargo["']/.test(text)) invokesCargo = true;
    collectDotSourceRefs(text, dirs);
  }
  if (!invokesCargo) return [];
  return Array.from(dirs).sort();
}

export function detectPreparedCargoWorkspaces(
  sourceRoot: string,
  sourceDirectory: string,
  hasTrackedCargoToml: boolean,
): string[] {
  const fileTexts = new Map<string, string>();
  for (const name of ["build-recipe.json", "sources.lock.json"]) {
    const full = resolve(sourceRoot, name);
    if (existsSync(full)) fileTexts.set(`${sourceDirectory}/${name}`, readFileSync(full, "utf8"));
  }
  const scriptsDir = resolve(sourceRoot, "scripts");
  const scriptEntries =
    existsSync(scriptsDir) && lstatSync(scriptsDir).isDirectory()
      ? readdirSync(scriptsDir, { withFileTypes: true })
      : [];
  for (const entry of scriptEntries) {
    if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
    fileTexts.set(
      `${sourceDirectory}/scripts/${entry.name}`,
      readFileSync(resolve(scriptsDir, entry.name), "utf8"),
    );
  }
  return detectPreparedCargoWorkspacesFromTexts(sourceDirectory, fileTexts, hasTrackedCargoToml);
}

function parseCargoCrateName(cargoTomlPath: string): string | undefined {
  if (!existsSync(cargoTomlPath)) return undefined;
  const content = readFileSync(cargoTomlPath, "utf8");
  const packageSection = content.match(/\[package\][\s\S]*?(?=\n\[|$)/)?.[0];
  if (!packageSection) return undefined;
  return packageSection.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
}

function isStandaloneCargoWorkspace(cargoTomlPath: string): boolean {
  if (!existsSync(cargoTomlPath)) return false;
  if (existsSync(resolve(dirname(cargoTomlPath), "Cargo.lock"))) return true;
  return /^\[workspace\]/m.test(readFileSync(cargoTomlPath, "utf8"));
}

interface StandaloneCargoCandidate {
  readonly manifestPath: string;
  readonly lockPath: string;
  readonly roots: string[];
  readonly required: boolean;
}

function artifactWasmNames(
  artifacts: readonly { readonly path: string }[] | undefined,
): Set<string> {
  const names = new Set<string>();
  for (const item of artifacts ?? []) {
    if (!item.path.endsWith(".wasm")) continue;
    const base = item.path.split("/").at(-1);
    if (base) names.add(base);
  }
  return names;
}

function declaredPackageArtifactWasms(sourceRoot: string): Set<string> | undefined {
  const receipt = readJsonIfExists(resolve(sourceRoot, "package-artifacts.json"));
  if (!receipt || !Array.isArray(receipt.files)) return undefined;
  const names = new Set<string>();
  for (const file of receipt.files) {
    if (typeof file !== "string" || !file.endsWith(".wasm")) continue;
    const base = file.split("/").at(-1);
    if (base) names.add(base);
  }
  return names;
}

function isIsolatedSubcrateActive(
  sourceRoot: string,
  manifestPath: string,
  bins: readonly string[],
  artifacts: readonly { readonly path: string }[] | undefined,
): boolean {
  if (artifacts && artifacts.length > 0) {
    const builtWasms = artifactWasmNames(artifacts);
    return bins.some((bin) => builtWasms.has(`${bin}.wasm`));
  }
  const declared = declaredPackageArtifactWasms(sourceRoot);
  if (declared && !bins.some((bin) => declared.has(`${bin}.wasm`))) return false;
  return !hasMissingLocalPatchTargets(manifestPath);
}

function isolatedSubcrateCandidates(
  sourceRoot: string,
  artifacts: readonly { readonly path: string }[] | undefined,
): StandaloneCargoCandidate[] {
  const cratesDir = resolve(sourceRoot, "crates");
  if (!existsSync(cratesDir) || !lstatSync(cratesDir).isDirectory()) return [];
  const entries = readdirSync(cratesDir, { withFileTypes: true }).toSorted((a, b) =>
    a.name.localeCompare(b.name),
  );
  const candidates: StandaloneCargoCandidate[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifestPath = resolve(cratesDir, entry.name, "Cargo.toml");
    const lockPath = resolve(cratesDir, entry.name, "Cargo.lock");
    const crateName = parseCargoCrateName(manifestPath);
    if (!crateName || !existsSync(lockPath)) continue;
    const bins = cargoManifestBinNames(manifestPath);
    if (!isIsolatedSubcrateActive(sourceRoot, manifestPath, bins, artifacts)) continue;
    candidates.push({ manifestPath, lockPath, roots: [crateName], required: true });
  }
  return candidates;
}

function addManifestDotSourceNames(
  manifestPath: string,
  repoRoot: string,
  sourceDirectory: string,
  names: Set<string>,
): void {
  const prefix = `${sourceDirectory}/.sources/`;
  for (const ref of cargoManifestLocalSourceRefs(manifestPath, repoRoot, sourceDirectory)) {
    const name = ref.sourceDir.slice(prefix.length);
    if (name) names.add(name);
  }
}

function trackedLocalDotSourceNames(
  repoRoot: string,
  sourceRoot: string,
  trackedManifests: readonly string[],
): Set<string> {
  const sourceDirectory = relative(repoRoot, sourceRoot).split(sep).join("/");
  const names = new Set<string>();
  for (const manifestPath of trackedManifests) {
    addManifestDotSourceNames(manifestPath, repoRoot, sourceDirectory, names);
  }
  return names;
}

function addExistingPreparedSources(
  sourceRoot: string,
  excludedDotSources: ReadonlySet<string>,
  candidatesByManifest: Map<string, StandaloneCargoCandidate>,
): void {
  const sourcesDir = resolve(sourceRoot, ".sources");
  if (!existsSync(sourcesDir) || !lstatSync(sourcesDir).isDirectory()) return;
  const entries = readdirSync(sourcesDir, { withFileTypes: true }).toSorted((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (!entry.isDirectory() || excludedDotSources.has(entry.name)) continue;
    const manifestPath = resolve(sourcesDir, entry.name, "Cargo.toml");
    if (!existsSync(manifestPath)) continue;
    const lockPath = resolve(sourcesDir, entry.name, "Cargo.lock");
    const crateName = parseCargoCrateName(manifestPath);
    candidatesByManifest.set(manifestPath, {
      manifestPath,
      lockPath,
      roots: crateName ? [crateName] : [],
      required: true,
    });
  }
}

function addRequiredPreparedSources(
  repoRoot: string,
  sourceRoot: string,
  hasTrackedCargoToml: boolean,
  candidatesByManifest: Map<string, StandaloneCargoCandidate>,
): void {
  const sourceDirectory = relative(repoRoot, sourceRoot).split(sep).join("/");
  const expected = detectPreparedCargoWorkspaces(sourceRoot, sourceDirectory, hasTrackedCargoToml);
  for (const relPrepared of expected) {
    const manifestPath = resolve(sourceRoot, relPrepared, "Cargo.toml");
    assert.ok(
      existsSync(manifestPath),
      `Missing prepared Cargo workspace ${sourceDirectory}/${relPrepared}/Cargo.toml (prepare source and prefetch Cargo before release staging)`,
    );
    if (candidatesByManifest.has(manifestPath)) continue;
    const lockPath = resolve(sourceRoot, relPrepared, "Cargo.lock");
    const crateName = parseCargoCrateName(manifestPath);
    candidatesByManifest.set(manifestPath, {
      manifestPath,
      lockPath,
      roots: crateName ? [crateName] : [],
      required: true,
    });
  }
}

function preparedSourcesCargoCandidates(
  repoRoot: string,
  sourceRoot: string,
  artifacts: readonly { readonly path: string }[] | undefined,
  hasTrackedCargoToml: boolean,
  excludedDotSources: ReadonlySet<string>,
): StandaloneCargoCandidate[] {
  const candidatesByManifest = new Map<string, StandaloneCargoCandidate>();
  addExistingPreparedSources(sourceRoot, excludedDotSources, candidatesByManifest);
  if (artifactWasmNames(artifacts).size > 0) {
    addRequiredPreparedSources(repoRoot, sourceRoot, hasTrackedCargoToml, candidatesByManifest);
  }
  return Array.from(candidatesByManifest.values()).sort((a, b) =>
    a.manifestPath.localeCompare(b.manifestPath),
  );
}

function allTrackedSubcrateManifests(sourceRoot: string): string[] {
  const manifests: string[] = [];
  for (const rel of ["Cargo.toml", "producer/Cargo.toml"]) {
    const full = resolve(sourceRoot, rel);
    if (existsSync(full)) manifests.push(full);
  }
  const cratesDir = resolve(sourceRoot, "crates");
  if (!existsSync(cratesDir) || !lstatSync(cratesDir).isDirectory()) return manifests;
  for (const entry of readdirSync(cratesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = resolve(cratesDir, entry.name, "Cargo.toml");
    if (existsSync(full)) manifests.push(full);
  }
  return manifests;
}

function discoverStandaloneCargoCandidates(
  repoRoot: string,
  sourceRoot: string,
  inRootWorkspace: boolean,
  artifacts: readonly { readonly path: string }[] | undefined,
): StandaloneCargoCandidate[] {
  const candidates: StandaloneCargoCandidate[] = [];
  const topManifest = resolve(sourceRoot, "Cargo.toml");
  const topCrate = parseCargoCrateName(topManifest);
  if (topCrate && (!inRootWorkspace || isStandaloneCargoWorkspace(topManifest))) {
    candidates.push({
      manifestPath: topManifest,
      lockPath: resolve(sourceRoot, "Cargo.lock"),
      roots: [topCrate],
      required: true,
    });
  }
  const producerManifest = resolve(sourceRoot, "producer/Cargo.toml");
  const producerCrate = parseCargoCrateName(producerManifest);
  if (producerCrate) {
    candidates.push({
      manifestPath: producerManifest,
      lockPath: resolve(sourceRoot, "producer/Cargo.lock"),
      roots: [producerCrate],
      required:
        artifactWasmNames(artifacts).size > 0 || !hasMissingLocalPatchTargets(producerManifest),
    });
  }
  const isolated = isolatedSubcrateCandidates(sourceRoot, artifacts);
  const trackedManifests = allTrackedSubcrateManifests(sourceRoot);
  const excludedDotSources = trackedLocalDotSourceNames(repoRoot, sourceRoot, trackedManifests);
  const hasTrackedCargoToml = Boolean(inRootWorkspace || trackedManifests.length > 0);
  return candidates.concat(
    isolated,
    preparedSourcesCargoCandidates(
      repoRoot,
      sourceRoot,
      artifacts,
      hasTrackedCargoToml,
      excludedDotSources,
    ),
  );
}

function missingLocalPatchTarget(manifestPath: string): string | undefined {
  const content = readFileSync(manifestPath, "utf8");
  for (const match of content.matchAll(/\bpath\s*=\s*"([^"]+)"/g)) {
    if (!match[1]?.includes(".sources/")) continue;
    const target = resolve(dirname(manifestPath), match[1]);
    if (!existsSync(target)) return target;
  }
  return undefined;
}

function hasMissingLocalPatchTargets(manifestPath: string): boolean {
  return missingLocalPatchTarget(manifestPath) !== undefined;
}

function cachedCargoMetadata(
  repoRoot: string,
  cache: Map<string, unknown> | undefined,
  features?: string,
  manifest?: string,
): unknown {
  const key = `${repoRoot}|${features ?? ""}|${manifest ?? ""}`;
  const hit = cache?.get(key);
  if (hit !== undefined) return hit;
  const fresh = readCargoMetadata(repoRoot, features, manifest);
  cache?.set(key, fresh);
  return fresh;
}

function workspaceCargoRootsForPackage(metadata: unknown, sourceRoot: string): string[] {
  if (
    !isRecord(metadata) ||
    !Array.isArray(metadata.packages) ||
    !Array.isArray(metadata.workspace_members)
  ) {
    return [];
  }
  const members = new Set(
    metadata.workspace_members.filter((item): item is string => typeof item === "string"),
  );
  const prefix = resolve(sourceRoot) + sep;
  const roots: string[] = [];
  for (const item of metadata.packages) {
    if (!isRecord(item) || typeof item.id !== "string" || !members.has(item.id)) continue;
    if (typeof item.manifest_path !== "string" || typeof item.name !== "string") continue;
    if (resolve(item.manifest_path).startsWith(prefix)) roots.push(item.name);
  }
  return roots.sort();
}

function addRootWorkspaceCargoGraph(
  repoRoot: string,
  sourceRoot: string,
  cache: Map<string, unknown> | undefined,
  manifests: ResolvedCargoManifest[],
  selected: Map<string, Record<string, unknown>>,
): boolean {
  const rootManifest = resolve(repoRoot, "Cargo.toml");
  const rootLock = resolve(repoRoot, "Cargo.lock");
  if (!existsSync(rootManifest) || !existsSync(rootLock)) return false;
  const metadata = cachedCargoMetadata(repoRoot, cache);
  const workspaceRoots = workspaceCargoRootsForPackage(metadata, sourceRoot);
  if (workspaceRoots.length === 0) return false;
  manifests.push({
    manifestPath: rootManifest,
    lockPath: rootLock,
    roots: workspaceRoots,
    metadata,
  });
  for (const [id, pkg] of selectedCargoPackages(metadata, workspaceRoots)) selected.set(id, pkg);
  return true;
}

export function resolveFamilyCargoGraphs(
  repoRoot: string,
  sourceRoot: string,
  cache?: Map<string, unknown>,
  artifacts?: readonly { readonly path: string }[],
): ResolvedCargoGraphs {
  const manifests: ResolvedCargoManifest[] = [];
  const selected = new Map<string, Record<string, unknown>>();
  const inRootWorkspace = addRootWorkspaceCargoGraph(
    repoRoot,
    sourceRoot,
    cache,
    manifests,
    selected,
  );
  const standalone = discoverStandaloneCargoCandidates(
    repoRoot,
    sourceRoot,
    inRootWorkspace,
    artifacts,
  );
  for (const candidate of standalone) {
    const missingTarget = missingLocalPatchTarget(candidate.manifestPath);
    if (!candidate.required && missingTarget) continue;
    assert.ok(
      existsSync(candidate.lockPath),
      `Standalone Cargo manifest ${candidate.manifestPath} is missing its Cargo.lock`,
    );
    assert.ok(
      !missingTarget,
      `Cargo manifest ${candidate.manifestPath} is missing prepared local target ${missingTarget}`,
    );
    const metadata = cachedCargoMetadata(repoRoot, cache, undefined, candidate.manifestPath);
    const roots =
      candidate.roots.length > 0
        ? candidate.roots
        : workspaceCargoRootsForPackage(metadata, dirname(candidate.manifestPath));
    manifests.push({
      manifestPath: candidate.manifestPath,
      lockPath: candidate.lockPath,
      roots,
      metadata,
    });
    for (const [id, pkg] of selectedCargoPackages(metadata, roots)) selected.set(id, pkg);
  }
  return { manifests, selected };
}

function cargoLicenseRefPath(
  repoRoot: string,
  name: string,
  version: string,
  filePath: string,
): string {
  const resolved = resolve(filePath);
  if (resolved.startsWith(PINNED_LICENSES_DIR)) {
    return `tools/licenses/${relative(PINNED_LICENSES_DIR, resolved).split(sep).join("/")}`;
  }
  const rel = relative(repoRoot, resolved);
  if (rel.startsWith("..")) {
    return `cargo/${name}-${version}/${basename(resolved)}`;
  }
  return rel.split(sep).join("/");
}

function collectCargoComponents(
  options: CollectSpdxOptions,
  policy: LicensePolicy,
  noticeTexts: readonly LicenseTextRecord[],
): SpdxComponentRecord[] {
  const { selected } = resolveFamilyCargoGraphs(
    options.repoRoot,
    options.sourceRoot,
    options.cargoMetadataCache,
    options.artifacts,
  );
  if (selected.size === 0) return [];
  const components: SpdxComponentRecord[] = [];
  for (const id of Array.from(selected.keys()).sort()) {
    const pkg = selected.get(id)!;
    const name = String(pkg.name);
    const version = String(pkg.version);
    const declared = pkg.license;
    assert.ok(
      typeof declared === "string" && declared.trim().length > 0,
      `${options.packageName}: Cargo crate ${name}@${version} is missing SPDX license metadata`,
    );
    const files = cargoLicenseFiles(pkg);
    const textRefs = files.map((filePath) => ({
      path: cargoLicenseRefPath(options.repoRoot, name, version, filePath),
      sha256: sha256(readFileSync(filePath)),
    }));
    const refs =
      textRefs.length > 0
        ? textRefs
        : noticeTexts.map((item) => ({ path: item.path, sha256: item.sha256 }));
    const source = typeof pkg.source === "string" ? pkg.source : null;
    components.push(
      buildComponent(
        name,
        version,
        "cargo-dependency",
        declared,
        policy,
        refs,
        `${options.packageName} cargo crate ${name}@${version}`,
        source,
      ),
    );
  }
  return components;
}

/** Every input the package's bundles read, as `.build/*-inputs.json` lists them. */
function bundleInputs(sourceRoot: string): string[] {
  const buildDir = resolve(sourceRoot, ".build");
  if (!existsSync(buildDir) || !lstatSync(buildDir).isDirectory()) return [];
  return readdirSync(buildDir)
    .filter((name) => name.endsWith("-inputs.json"))
    .sort()
    .flatMap((file) => {
      const parsed: unknown = JSON.parse(readFileSync(resolve(buildDir, file), "utf8"));
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((input): input is string => typeof input === "string");
    });
}

/**
 * The npm packages the bundles contain, each with the package-relative paths of the files the
 * bundles read from it, keyed by the package directory.
 */
function bundledNpmFiles(sourceRoot: string): Map<string, Set<string>> {
  const packages = new Map<string, Set<string>>();
  for (const input of bundleInputs(sourceRoot)) {
    const marker = input.lastIndexOf("node_modules/");
    if (marker < 0) continue;
    const segments = input.slice(marker + 13).split("/");
    const depth = (segments[0] ?? "").startsWith("@") ? 2 : 1;
    const packagePath = segments.slice(0, depth).join("/");
    if (!packagePath) continue;
    const directory = resolve(sourceRoot, input.slice(0, marker + 13), packagePath);
    const files = packages.get(directory) ?? new Set<string>();
    files.add(segments.slice(depth).join("/"));
    packages.set(directory, files);
  }
  return packages;
}

function bundledNpmDirectories(sourceRoot: string): string[] {
  return Array.from(bundledNpmFiles(sourceRoot).keys()).sort();
}

function walkUpForNpmPackage(root: string, depName: string): string | undefined {
  let current = existsSync(root) ? realpathSync(root) : resolve(root);
  for (;;) {
    const candidate = resolve(current, "node_modules", depName);
    if (existsSync(resolve(candidate, "package.json"))) return realpathSync(candidate);
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function findNpmPackageDir(
  fromDir: string,
  sourceRoot: string,
  repoRoot: string,
  depName: string,
): string | undefined {
  for (const root of [fromDir, sourceRoot, repoRoot]) {
    const found = walkUpForNpmPackage(root, depName);
    if (found) return found;
  }
  return undefined;
}

export function extractNpmSpdx(manifest: Record<string, unknown>, context: string): string {
  if (typeof manifest.license === "string" && manifest.license.trim().length > 0) {
    return manifest.license.trim();
  }
  if (isRecord(manifest.license) && typeof manifest.license.type === "string") {
    return manifest.license.type.trim();
  }
  throw new Error(`${context}: missing SPDX license metadata in package.json`);
}

function npmLicenseFiles(directory: string): string[] {
  return readdirSync(directory)
    .filter((name) => LICENSE_FILE_PATTERN.test(name))
    .sort()
    .map((name) => resolve(directory, name));
}

function readNpmPackageRecord(directory: string, packageName: string): ResolvedNpmPackage {
  const manifestPath = resolve(directory, "package.json");
  assert.ok(
    existsSync(manifestPath),
    `${packageName}: missing npm dependency manifest at ${manifestPath}`,
  );
  const manifest = readJsonIfExists(manifestPath);
  assert.ok(manifest, `${packageName}: unreadable npm dependency manifest at ${manifestPath}`);
  assert.ok(
    typeof manifest.name === "string" && typeof manifest.version === "string",
    `${packageName}: npm dependency manifest lacks name/version at ${manifestPath}`,
  );
  const declaredSpdx = extractNpmSpdx(
    manifest,
    `${packageName} npm dependency ${manifest.name}@${manifest.version}`,
  );
  return {
    name: manifest.name,
    version: manifest.version,
    directory,
    manifest,
    declaredSpdx,
    licenseFiles: npmLicenseFiles(directory),
  };
}

function workspacePackageNames(repoRoot: string): Set<string> {
  const names = new Set<string>();
  const packagesDir = resolve(repoRoot, "packages");
  if (!existsSync(packagesDir) || !lstatSync(packagesDir).isDirectory()) return names;
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = readJsonIfExists(resolve(packagesDir, entry.name, "package.json"));
    if (manifest && typeof manifest.name === "string") names.add(manifest.name);
  }
  return names;
}

function directExternalDeps(
  manifest: Record<string, unknown>,
  workspaceNames: ReadonlySet<string>,
): string[] {
  const deps = isRecord(manifest.dependencies) ? manifest.dependencies : {};
  return Object.keys(deps)
    .filter((name) => !name.startsWith("@waffle-os/") && !workspaceNames.has(name))
    .sort();
}

export function resolveFamilyNpmPackages(
  packageName: string,
  sourceRoot: string,
  repoRoot: string,
  manifest: Record<string, unknown>,
): ResolvedNpmPackage[] {
  const workspaceNames = workspacePackageNames(repoRoot);
  const resolved = new Map<string, ResolvedNpmPackage>();
  const expanded = new Set<string>();
  const queue: { readonly fromDir: string; readonly name: string }[] = [];

  // A bundle's inputs list every package it contains, so a bundled package's own
  // dependencies count only when they were bundled too or the manifest installs them.
  for (const dir of bundledNpmDirectories(sourceRoot)) {
    const record = readNpmPackageRecord(dir, packageName);
    resolved.set(`${record.name}@${record.version}`, record);
  }
  for (const name of directExternalDeps(manifest, workspaceNames)) {
    queue.push({ fromDir: sourceRoot, name });
  }
  for (const item of queue) {
    const dir = findNpmPackageDir(item.fromDir, sourceRoot, repoRoot, item.name);
    assert.ok(
      dir,
      `${packageName}: missing npm dependency manifest for ${item.name} (cannot resolve in node_modules)`,
    );
    const record = readNpmPackageRecord(dir, packageName);
    const key = `${record.name}@${record.version}`;
    resolved.set(key, record);
    if (expanded.has(key)) continue;
    expanded.add(key);
    for (const child of directExternalDeps(record.manifest, workspaceNames)) {
      queue.push({ fromDir: dir, name: child });
    }
  }
  return Array.from(resolved.values()).sort((a, b) =>
    `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`),
  );
}

export interface SourceNpmPackage extends ResolvedNpmPackage {
  /** The package-relative files to archive, or `undefined` for the whole package. */
  readonly files?: readonly string[];
}

/**
 * The npm packages a package's corresponding source holds. A package installed for the package
 * is archived whole. Of a bundled package, only what the build reads is: its manifests, licence
 * files and the files the bundles read, so unused builds such as an upstream UMD bundle and its
 * source map stay out. A package the build copied into the package's own `.build` directory,
 * such as a patched copy, is replaced by the installed package it was made from, with the files
 * the copy holds, which the package's build scripts recreate the copy from.
 */
export function resolveSourceNpmPackages(
  packageName: string,
  sourceRoot: string,
  repoRoot: string,
  manifest: Record<string, unknown>,
): SourceNpmPackage[] {
  const buildDirectory = resolve(realpathSync(sourceRoot), ".build") + sep;
  const built = (directory: string) => realpathSync(directory).startsWith(buildDirectory);
  const bundled = bundledNpmFiles(sourceRoot);
  return resolveFamilyNpmPackages(packageName, sourceRoot, repoRoot, manifest).map((pkg) => {
    const read = bundled.get(pkg.directory);
    if (!read) return pkg;
    if (!built(pkg.directory)) return withSourceFiles(pkg, read);
    const installed = findNpmPackageDir(sourceRoot, sourceRoot, repoRoot, pkg.name);
    assert.ok(
      installed && !built(installed),
      `${packageName}: the build made ${pkg.name} under .build, and no installed ${pkg.name} holds its source`,
    );
    const record = readNpmPackageRecord(installed, packageName);
    assert.equal(
      record.version,
      pkg.version,
      `${packageName}: installed ${pkg.name}@${record.version} is not the bundled ${pkg.version}`,
    );
    return withSourceFiles(record, Array.from(read).concat(regularFiles(pkg.directory)));
  });
}

function withSourceFiles(pkg: ResolvedNpmPackage, read: Iterable<string>): SourceNpmPackage {
  // A bundler reads every package.json on the way to a file, for its module type and
  // `sideEffects`, though its inputs list none of them.
  const manifests = regularFiles(pkg.directory).filter(
    (file) => posix.basename(file) === "package.json",
  );
  const files = new Set(Array.from(read).concat(manifests));
  for (const file of pkg.licenseFiles) files.add(posix.basename(file));
  for (const file of files)
    assert.ok(
      existsSync(resolve(pkg.directory, file)),
      `${pkg.name}@${pkg.version}: missing ${file} in ${pkg.directory}`,
    );
  return { ...pkg, files: Array.from(files).sort() };
}

/** Package-relative paths of regular files under `directory`, optionally including `node_modules`. */
function regularFiles(directory: string, includeNodeModules = false, rel = ""): string[] {
  return readdirSync(rel ? resolve(directory, rel) : directory, { withFileTypes: true }).flatMap(
    (entry) => {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory() && (includeNodeModules || entry.name !== "node_modules")) {
        return regularFiles(directory, includeNodeModules, path);
      }
      return entry.isFile() ? [path] : [];
    },
  );
}

function collectNpmDependencyComponents(
  options: CollectSpdxOptions,
  policy: LicensePolicy,
  noticeTexts: readonly LicenseTextRecord[],
): SpdxComponentRecord[] {
  const packages = resolveFamilyNpmPackages(
    options.packageName,
    options.sourceRoot,
    options.repoRoot,
    options.manifest,
  );
  if (packages.length === 0) return [];
  const fallbackRefs = noticeTexts.map((item) => ({ path: item.path, sha256: item.sha256 }));
  return packages.map((pkg) => {
    const refs =
      pkg.licenseFiles.length > 0
        ? pkg.licenseFiles.map((filePath) => ({
            path: `npm/${pkg.name}-${pkg.version}/${filePath.split("/").at(-1)}`,
            sha256: sha256(readFileSync(filePath)),
          }))
        : fallbackRefs;
    assert.ok(
      refs.length > 0,
      `${options.packageName}: missing license text or notice for npm dependency ${pkg.name}@${pkg.version}`,
    );
    return buildComponent(
      pkg.name,
      pkg.version,
      "npm-dependency",
      pkg.declaredSpdx,
      policy,
      refs,
      `${options.packageName} npm dependency ${pkg.name}@${pkg.version}`,
      "npm",
    );
  });
}

function hasPackedWasm(
  packedFiles: readonly string[],
  artifacts: readonly { readonly path: string }[],
): boolean {
  return (
    artifacts.some((artifact) => wasmFile.test(artifact.path)) ||
    packedFiles.some((path) => wasmFile.test(path))
  );
}

/** The packed notices that carry the pinned wasi-libc texts, never a file outside the package. */
function wasiLibcLicenseRefs(
  packedRoot: string,
  packageName: string,
  packedFiles: readonly string[],
): LicenseTextRecord[] {
  const notices = packedFiles
    .filter((path) => noticeFile.test(path))
    .map((path) => ({ path, text: readFileSync(resolve(packedRoot, path), "utf8") }));
  return wasiLibcNoticePaths(notices, packageName).map((path) => readLocalFile(packedRoot, path));
}

function resolveWasiLibcIdentity(
  repoRoot: string,
  sourceCommit?: string,
): {
  readonly version: string;
  readonly source: string;
} {
  if (sourceCommit) {
    const raw = execFileSync(
      "git",
      ["-C", repoRoot, "show", `${sourceCommit}:${WASI_LIBC_PIN_REPO_PATH}`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const pin = parseWasiLibcPin(raw, `${sourceCommit}:${WASI_LIBC_PIN_REPO_PATH}`);
    return {
      version: `${pin.tag}+${pin.commit.slice(0, 12)}`,
      source: `https://github.com/${pin.repository}`,
    };
  }
  const waffleRoot = resolve(repoRoot, "packages/waffle");
  const pinPath = resolve(waffleRoot, "scripts/wasi-libc.json");
  assert.ok(
    existsSync(pinPath),
    `Missing wasi-libc pin manifest for Wasm SPDX closure: ${pinPath}`,
  );
  const pin = readWasiLibcPin(waffleRoot);
  return {
    version: `${pin.tag}+${pin.commit.slice(0, 12)}`,
    source: `https://github.com/${pin.repository}`,
  };
}

function collectWasiLibcComponent(
  options: CollectSpdxOptions,
  policy: LicensePolicy,
): { readonly component?: SpdxComponentRecord; readonly extraTexts: LicenseTextRecord[] } {
  const packedFiles = regularFiles(options.packedRoot, true);
  if (!hasPackedWasm(packedFiles, options.artifacts)) {
    return { extraTexts: [] };
  }
  const records = wasiLibcLicenseRefs(options.packedRoot, options.packageName, packedFiles);
  const identity = resolveWasiLibcIdentity(options.repoRoot, options.sourceCommit);
  return {
    component: buildComponent(
      "wasi-libc",
      identity.version,
      "wasi-libc",
      WASI_LIBC_SPDX,
      policy,
      records.map((item) => ({ path: item.path, sha256: item.sha256 })),
      `${options.packageName} wasi-libc`,
      identity.source,
    ),
    extraTexts: records,
  };
}

/** Script files, whose copied code keeps its licence markers in comments. */
export const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;

/**
 * The comments of a script, from oxc's parser, which picks JavaScript, JSX, TypeScript or a
 * declaration file by the file's extension. `.cjs` and `.cts` files parse as CommonJS, as Node
 * loads them, and every other script as a module, as npm packages and bundlers use them. A classic
 * script's HTML-like `<!--` comments (ECMAScript Annex B) are therefore not read outside CommonJS.
 * A script that does not parse is refused rather than scanned some other way.
 */
function scriptComments(path: string, text: string): string[] {
  const sourceType = /\.c[jt]s$/.test(path) ? "commonjs" : "module";
  const parsed = parseSync(basename(path), text, { sourceType });
  const error = parsed.errors.find((item) => item.severity === "Error");
  if (error) throw new Error(`${path} does not parse, so its licence comments cannot be read: ${error.message}`);
  return parsed.comments.map((comment) => comment.value);
}

/** The canonical text of a parsed SPDX expression, which `evaluateSpdxExpression` reads. */
function spdxText(info: parseSpdx.Info): string {
  if ("conjunction" in info)
    return `(${spdxText(info.left)} ${info.conjunction.toUpperCase()} ${spdxText(info.right)})`;
  const license = info.plus ? `${info.license}+` : info.license;
  return info.exception ? `${license} WITH ${info.exception}` : license;
}

/** `value` as a canonical SPDX expression, or nothing when it is not one. */
function spdxExpression(value: string): string | undefined {
  try {
    return spdxText(parseSpdx(value));
  } catch {
    return undefined;
  }
}

const SPDX_TAG = /SPDX-License-Identifier:[ \t]*([^\r\n]*)/g;
const LICENSE_TAG = /@license\b[ \t]*([^\r\n]*)/g;

/**
 * The SPDX expressions that the comments of a script declare, recognised against the full SPDX
 * licence list, whatever the release policy then allows. Each `SPDX-License-Identifier:`, compact
 * or spaced, declares the rest of its line, which must be an SPDX expression. An `@license` tag
 * declares the rest of its line when that is an SPDX expression, as `@license Beerware` is; other
 * text, such as `@license React v17.0.2`, is a notice.
 */
export function licenseMarkers(path: string, text: string): string[] {
  return commentMarkers(path, scriptComments(path, text));
}

function commentMarkers(path: string, comments: readonly string[]): string[] {
  return comments.flatMap((comment) => {
    const declared = Array.from(comment.matchAll(SPDX_TAG), (match) => {
      const value = match[1]!.trim();
      const expression = spdxExpression(value);
      if (expression === undefined)
        throw new Error(`${path} declares SPDX-License-Identifier "${value}", which is not an SPDX expression`);
      return expression;
    });
    const tagged = Array.from(comment.matchAll(LICENSE_TAG), (match) => spdxExpression(match[1]!.trim()));
    return declared.concat(tagged.filter((tag) => tag !== undefined));
  });
}

export interface EmbeddedLicenseMarker {
  /** The shipped script, relative to the packed root. */
  readonly path: string;
  readonly expression: string;
}

/**
 * A file a package ships under a script extension that is a template, not a script, so it does
 * not parse until its placeholders are filled: its SHA-256 at the exact bytes it was reviewed at,
 * and the placeholders to fill with `null` before the normal parse. Each placeholder must stand
 * for a single expression, so `null` parses the surrounding code as the real value would. Pinned
 * in the `scriptTemplates` list of the package's `package-artifacts.json`.
 */
export interface ScriptTemplate {
  readonly sha256: string;
  readonly placeholders: readonly string[];
}

/** Script templates by packed path. */
export type ScriptTemplates = ReadonlyMap<string, ScriptTemplate>;

const NO_SCRIPT_TEMPLATES: ScriptTemplates = new Map();
const SHA256_HEX = /^[0-9a-f]{64}$/;
/** A `{{NAME}}` placeholder: no comment delimiter, quote or line terminator can occur in it. */
const TEMPLATE_PLACEHOLDER = /^\{\{[A-Z][A-Z0-9_]*\}\}$/;
/** The only replacement: a literal that opens or closes no comment, string or line. */
const TEMPLATE_REPLACEMENT = "null";
/** A second fill that differs from `null` inside a comment and parses wherever `null` does. */
const TEMPLATE_PROBE = "undefined";

/**
 * A normalized relative packed path to a script-named file outside `node_modules`, which the
 * marker scan skips.
 */
function isTemplatePath(path: unknown): path is string {
  if (typeof path !== "string") return false;
  const relativePath =
    posix.normalize(path) === path && !posix.isAbsolute(path) && !path.startsWith("../");
  return relativePath && SCRIPT_FILE.test(path) && !path.split("/").includes("node_modules");
}

/** Exactly `{ placeholder, replacement }`, with a `{{NAME}}` placeholder and `null`. */
function isTemplateSubstitution(item: unknown): item is { placeholder: string } {
  return (
    isRecord(item) &&
    Object.keys(item).length === 2 &&
    typeof item.placeholder === "string" &&
    TEMPLATE_PLACEHOLDER.test(item.placeholder) &&
    item.replacement === TEMPLATE_REPLACEMENT
  );
}

/** Exactly `{ path, sha256, substitutions }`, with at least one substitution. */
function isScriptTemplatePin(
  item: unknown,
): item is { path: string; sha256: string; substitutions: { placeholder: string }[] } {
  if (!isRecord(item) || Object.keys(item).length !== 3) return false;
  const { path, sha256: digest, substitutions } = item;
  if (!isTemplatePath(path) || typeof digest !== "string" || !SHA256_HEX.test(digest)) return false;
  return (
    Array.isArray(substitutions) &&
    substitutions.length > 0 &&
    substitutions.every(isTemplateSubstitution)
  );
}

/** The `scriptTemplates` pins in `package-artifacts.json` under `sourceRoot`, if any. */
export function readScriptTemplates(sourceRoot: string, packageName: string): ScriptTemplates {
  const recipe = readJsonIfExists(resolve(sourceRoot, "package-artifacts.json"));
  const list = recipe?.scriptTemplates;
  if (list === undefined) return NO_SCRIPT_TEMPLATES;
  assert.ok(Array.isArray(list), `${packageName}: scriptTemplates must be a list`);
  const templates = new Map<string, ScriptTemplate>();
  for (const item of list) {
    assert.ok(
      isScriptTemplatePin(item),
      `${packageName}: invalid scriptTemplates entry ${JSON.stringify(item)}`,
    );
    assert.ok(!templates.has(item.path), `${packageName}: duplicate script template ${item.path}`);
    const placeholders = item.substitutions.map((substitution) => substitution.placeholder);
    assert.equal(
      new Set(placeholders).size,
      placeholders.length,
      `${packageName}: duplicate placeholder in script template ${item.path}`,
    );
    templates.set(item.path, { sha256: item.sha256, placeholders });
  }
  return templates;
}

/**
 * The licence markers in every script a package ships. A bundle or an upstream file can carry
 * code copied from a project its manifest never names, such as isomorphic-git's copy of ZenFS's
 * `path.join`; the markers are what such code keeps. A pinned script template is read only while
 * its bytes match the pin, with each placeholder filled, through the same parse as every other
 * script. A pin whose file the package does not ship is refused.
 */
export function embeddedLicenseMarkers(
  packedRoot: string,
  templates: ScriptTemplates = NO_SCRIPT_TEMPLATES,
): EmbeddedLicenseMarker[] {
  const missing = Array.from(templates.keys()).filter(
    (path) => lstatIfExists(resolve(packedRoot, path))?.isFile() !== true,
  );
  const listed = missing.join(", ");
  assert.equal(missing.length, 0, `Pinned script templates not in the package: ${listed}`);
  return packedScriptMarkers(packedRoot, "", templates);
}

function packedScriptMarkers(
  packedRoot: string,
  rel: string,
  templates: ScriptTemplates,
): EmbeddedLicenseMarker[] {
  const directory = rel ? resolve(packedRoot, rel) : packedRoot;
  return readdirSync(directory, { withFileTypes: true })
    .toSorted((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory() && entry.name !== "node_modules")
        return packedScriptMarkers(packedRoot, path, templates);
      if (!entry.isFile() || !SCRIPT_FILE.test(entry.name)) return [];
      const bytes = readFileSync(resolve(packedRoot, path));
      const template = templates.get(path);
      const comments = template
        ? templateComments(path, bytes, template)
        : scriptComments(path, bytes.toString("utf8"));
      return Array.from(commentMarkers(path, comments), (expression) => ({ path, expression }));
    });
}

/**
 * The comments of a pinned template, parsed with every placeholder filled, refused unless its
 * bytes match the pin, every placeholder occurs, and none occurs inside a comment.
 */
function templateComments(path: string, bytes: Buffer, template: ScriptTemplate): string[] {
  const actual = sha256(bytes);
  assert.equal(
    actual,
    template.sha256,
    `${path} is pinned as a script template at sha256 ${template.sha256}, ` +
      `but its bytes have sha256 ${actual}`,
  );
  const text = bytes.toString("utf8");
  for (const placeholder of template.placeholders)
    assert.ok(text.includes(placeholder), `${path} has no template placeholder ${placeholder}`);
  const fill = (replacement: string) =>
    template.placeholders.reduce(
      (filled, placeholder) => filled.replaceAll(placeholder, replacement),
      text,
    );
  const comments = scriptComments(path, fill(TEMPLATE_REPLACEMENT));
  assert.deepEqual(
    scriptComments(path, fill(TEMPLATE_PROBE)),
    comments,
    `${path} has a template placeholder inside a comment`,
  );
  return comments;
}

/** Refuse a shipped script that embeds code under a licence no closure component declares. */
function assertEmbeddedLicensesDeclared(
  options: CollectSpdxOptions,
  branches: readonly string[],
): void {
  const { packageName, packedRoot } = options;
  const declared = new Set(branches);
  const templates = readScriptTemplates(options.sourceRoot, packageName);
  for (const marker of embeddedLicenseMarkers(packedRoot, templates)) {
    const context = `${packageName}: ${marker.path} embeds code marked ${marker.expression}`;
    const evaluation = evaluateSpdxExpression(marker.expression, "copyleft-opt-in", context);
    const missing = evaluation.selectedBranches.filter((branch) => !declared.has(branch));
    if (missing.length > 0)
      throw new Error(`${context}, and no closure component declares ${missing.join(", ")}`);
  }
}

export function collectPackageSpdxClosure(options: CollectSpdxOptions): PackageSpdxClosure {
  const policy = resolvePackageLicensePolicy(
    options.packageName,
    options.packageDirectory,
    options.inBaseClosure,
    options.allowCopyleftFamilies,
  );
  const rootTexts = collectRootLicenseTexts(options.packedRoot);
  assert.ok(rootTexts.length > 0, `${options.packageName}: missing root LICENSE/COPYING file`);
  const nestedTexts = collectNestedLicenseTexts(options.packedRoot, options.artifacts);
  const primaryLicenseText = readFileSync(resolve(options.packedRoot, rootTexts[0]!.path), "utf8");
  const declaredPackageSpdx =
    typeof options.manifest.license === "string" && options.manifest.license.trim().length > 0
      ? options.manifest.license.trim()
      : inferLicenseFromText(primaryLicenseText, options.packageName);

  const components: SpdxComponentRecord[] = [
    buildComponent(
      options.packageName,
      String(options.manifest.version ?? "0.0.0"),
      "package",
      declaredPackageSpdx,
      policy,
      rootTexts.map((item) => ({ path: item.path, sha256: item.sha256 })),
      `${options.packageName} package license`,
    ),
  ];

  const extraTexts: LicenseTextRecord[] = [];
  const packedTexts = rootTexts.concat(nestedTexts);
  const upstreamLock = collectSourcesLockComponents(options, policy, rootTexts, packedTexts);
  components.push(...upstreamLock.components);
  extraTexts.push(...upstreamLock.extraTexts);

  const recipeUpstream = collectBuildRecipeComponent(
    options,
    policy,
    upstreamLock.components.length > 0,
    rootTexts,
  );
  if (recipeUpstream) components.push(recipeUpstream);

  const provenance = collectProvenanceComponents(options, policy, rootTexts);
  components.push(...provenance.components);
  extraTexts.push(...provenance.extraTexts);

  const noticeTexts = rootTexts.concat(nestedTexts, extraTexts);
  components.push(...collectCargoComponents(options, policy, noticeTexts));
  components.push(...collectNpmDependencyComponents(options, policy, noticeTexts));

  const wasiLibc = collectWasiLibcComponent(options, policy);
  if (wasiLibc.component) components.push(wasiLibc.component);

  const allBranches = Array.from(new Set(components.flatMap((c) => c.selectedBranches))).sort();
  const effectiveSpdx = combineEffectiveSpdx(allBranches);
  const category: LicenseCategory = components.some((c) => c.category === "copyleft")
    ? "copyleft"
    : "permissive";
  assertCategoryPermitted(category, policy, options.packageName);
  assertGpl2OnlyCompatible(components, options.packageName);
  assertEmbeddedLicensesDeclared(options, allBranches);
  if (options.inBaseClosure) {
    assert.equal(
      category,
      "permissive",
      `${options.packageName}: @waffle-os/base transitive closure must be strictly permissive`,
    );
  }
  const licenseTexts = mergeLicenseTexts(noticeTexts.concat(wasiLibc.extraTexts));
  const declaredExpr = Array.from(new Set(components.map((c) => c.declaredSpdx)))
    .sort()
    .join(" AND ");
  const artifacts: ArtifactSpdxBinding[] = options.artifacts.map((artifact) => ({
    path: artifact.path,
    bytes: artifact.bytes,
    sha256: artifact.sha256,
    effectiveSpdx,
    selectedBranches: allBranches,
    category,
    componentCount: components.length,
  }));

  return {
    schema: "waffle-spdx-closure/1",
    policy,
    inBaseClosure: options.inBaseClosure,
    declaredSpdx: declaredExpr,
    selectedBranches: allBranches,
    effectiveSpdx,
    category,
    licenseTexts,
    components,
    artifacts,
  };
}

function singleSegmentAfter(path: string, prefix: string): boolean {
  if (!path.startsWith(prefix)) return false;
  const file = path.slice(prefix.length);
  return (
    file.length > 0 && !file.includes("/") && !file.includes("\\") && file !== "." && file !== ".."
  );
}

/**
 * Dependency license files that live in the corresponding-source archive rather than inside the
 * packed npm package: vendored `npm/<name>-<version>/<file>` and `cargo/<name>-<version>/<file>`
 * entries, plus repo-relative `packages/...` and `tools/licenses/...` paths for Cargo workspace
 * crates and pinned crate texts. Checked against the source archive by
 * `verifyCorrespondingSourceArchive`.
 */
export function inSourceArchive(component: SpdxComponentRecord, path: string): boolean {
  if (component.role === "npm-dependency") {
    return singleSegmentAfter(path, `npm/${component.name}-${component.version}/`);
  }
  if (component.role !== "cargo-dependency") return false;
  if (singleSegmentAfter(path, `cargo/${component.name}-${component.version}/`)) return true;
  if (!cleanRelativePath(path)) return false;
  return path.startsWith("packages/") || path.startsWith("tools/licenses/");
}

/**
 * Reject duplicate component identities so a later entry cannot hide an earlier bad reference.
 * Local path Cargo crates (`source == null`) are excluded because distinct prepared workspaces can
 * carry separate local copies of the same crate version alongside a registry copy; both verifiers
 * check every component directly without map deduplication.
 */
export function assertUniqueSpdxComponents(
  components: readonly SpdxComponentRecord[],
  packageName: string,
): void {
  const seen = new Set<string>();
  for (const component of components) {
    const isLocalCargo =
      component.role === "cargo-dependency" &&
      (component.source === null || component.source === undefined);
    if (isLocalCargo) continue;
    const key = `${component.role}:${component.name}@${component.version}`;
    assert.ok(!seen.has(key), `${packageName}: duplicate SPDX component ${key}`);
    seen.add(key);
  }
}

function assertPackedComponentText(
  root: string,
  packageName: string,
  componentName: string,
  text: { readonly path: string; readonly sha256: string },
): void {
  const full = resolvePackedFile(root, text.path);
  assert.ok(
    full,
    `${packageName}: ${componentName} license text is not in the package: ${text.path}`,
  );
  assert.equal(
    sha256(readFileSync(full)),
    text.sha256,
    `${packageName}: ${componentName} license text hash differs: ${text.path}`,
  );
}

function assertComponentLicenseTexts(
  root: string,
  packageName: string,
  component: SpdxComponentRecord,
): void {
  assert.ok(
    component.licenseTexts.length > 0,
    `${packageName}: ${component.name} has no license texts`,
  );
  for (const text of component.licenseTexts) {
    if (inSourceArchive(component, text.path)) continue;
    assertPackedComponentText(root, packageName, component.name, text);
  }
}

/**
 * Every non-source-archive license text a component names must be a canonical regular file in the
 * package with matching bytes. Pre-cutover receipts pointing `wasi-libc` at external repo paths
 * such as `packages/waffle/LICENSES/Apache-2.0.txt` are intentionally refused with no legacy
 * fallback.
 */
function assertComponentTextsPacked(
  packedRoot: string,
  packageName: string,
  components: readonly SpdxComponentRecord[],
): void {
  const root = resolve(packedRoot);
  for (const component of components) {
    assertComponentLicenseTexts(root, packageName, component);
  }
}

export function verifyPackedSpdxClosure(
  packedRoot: string,
  packageName: string,
  spdx: PackageSpdxClosure,
  expectedArtifacts: readonly {
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
  }[],
  inBaseClosure: boolean,
  allowCopyleftFamilies: ReadonlySet<string>,
  packageDirectory?: string,
): void {
  assert.equal(spdx.schema, "waffle-spdx-closure/1", `${packageName}: invalid SPDX closure schema`);
  assert.equal(spdx.inBaseClosure, inBaseClosure, `${packageName}: base closure flag mismatch`);
  const directory = packageDirectory ?? packageName.replace(/^@waffle-os\//, "");
  const policy = resolvePackageLicensePolicy(
    packageName,
    directory,
    inBaseClosure,
    allowCopyleftFamilies,
  );
  assert.equal(spdx.policy, policy, `${packageName}: SPDX license policy differs`);
  assert.ok(spdx.components.length > 0, `${packageName}: SPDX closure has no components`);
  assertUniqueSpdxComponents(spdx.components, packageName);
  assert.ok(spdx.licenseTexts.length > 0, `${packageName}: SPDX closure has no license texts`);
  const packedFiles = regularFiles(packedRoot, true);
  const shipsWasm = hasPackedWasm(packedFiles, expectedArtifacts);
  if (shipsWasm) {
    assert.ok(
      spdx.components.some((component) => component.role === "wasi-libc"),
      `${packageName}: SPDX closure missing wasi-libc component for packed Wasm module`,
    );
  }
  const selected = new Set<string>();
  let category: LicenseCategory = "permissive";
  for (const component of spdx.components) {
    const check = evaluateSpdxExpression(
      component.declaredSpdx,
      policy,
      `${packageName} component ${component.name}`,
    );
    assert.deepEqual(
      component.selectedBranches,
      check.selectedBranches,
      `${packageName}: selected SPDX branch differs for ${component.name}`,
    );
    assert.equal(
      component.category,
      check.category,
      `${packageName}: category differs for ${component.name}`,
    );
    assert.equal(
      component.effectiveSpdx,
      check.effectiveSpdx,
      `${packageName}: effective SPDX differs for ${component.name}`,
    );
    for (const branch of check.selectedBranches) selected.add(branch);
    if (check.category === "copyleft") category = "copyleft";
  }
  const expectedBranches = Array.from(selected).sort();
  assert.deepEqual(
    spdx.selectedBranches,
    expectedBranches,
    `${packageName}: package selected branches differ`,
  );
  assert.equal(
    spdx.effectiveSpdx,
    combineEffectiveSpdx(expectedBranches),
    `${packageName}: effective SPDX differs`,
  );
  assert.equal(spdx.category, category, `${packageName}: package license category differs`);
  assertCategoryPermitted(category, policy, packageName);
  assertGpl2OnlyCompatible(spdx.components, packageName);
  if (inBaseClosure) {
    assert.equal(
      category,
      "permissive",
      `${packageName}: base closure must remain strictly permissive`,
    );
  }
  for (const text of spdx.licenseTexts) {
    const actual = readLocalFile(packedRoot, text.path);
    assert.equal(
      actual.bytes,
      text.bytes,
      `${packageName}: license text size differs: ${text.path}`,
    );
    assert.equal(
      actual.sha256,
      text.sha256,
      `${packageName}: license text hash differs: ${text.path}`,
    );
  }
  assertComponentTextsPacked(packedRoot, packageName, spdx.components);
  if (shipsWasm) {
    const wasiLibc = spdx.components.find((component) => component.role === "wasi-libc")!;
    const expectedWasiRefs = wasiLibcLicenseRefs(packedRoot, packageName, packedFiles).map(
      (item) => ({ path: item.path, sha256: item.sha256 }),
    );
    assert.deepEqual(
      wasiLibc.licenseTexts,
      expectedWasiRefs,
      `${packageName}: wasi-libc license texts do not match packed wasi-libc notices`,
    );
  }
  if (category === "copyleft") {
    assertCopyleftTextPacked(packedRoot, packageName, spdx.effectiveSpdx);
  }
  const byPath = new Map(spdx.artifacts.map((item) => [item.path, item]));
  assert.equal(
    spdx.artifacts.length,
    byPath.size,
    `${packageName}: duplicate artifact SPDX bindings`,
  );
  assert.equal(
    byPath.size,
    expectedArtifacts.length,
    `${packageName}: artifact SPDX binding count differs`,
  );
  for (const artifact of expectedArtifacts) {
    const binding = byPath.get(artifact.path);
    assert.ok(binding, `${packageName}: missing SPDX binding for artifact ${artifact.path}`);
    assert.equal(
      binding.bytes,
      artifact.bytes,
      `${packageName}: artifact SPDX size differs: ${artifact.path}`,
    );
    assert.equal(
      binding.sha256,
      artifact.sha256,
      `${packageName}: artifact SPDX hash differs: ${artifact.path}`,
    );
    assert.equal(
      binding.effectiveSpdx,
      spdx.effectiveSpdx,
      `${packageName}: artifact effective SPDX differs: ${artifact.path}`,
    );
    assert.equal(
      binding.category,
      spdx.category,
      `${packageName}: artifact category differs: ${artifact.path}`,
    );
    assert.deepEqual(
      binding.selectedBranches,
      spdx.selectedBranches,
      `${packageName}: artifact selected branches differ: ${artifact.path}`,
    );
  }
}
