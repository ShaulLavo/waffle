import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { cargoLicenseFiles, readCargoMetadata, selectedCargoPackages } from "./program-notices.ts";
import {
  assertCategoryPermitted,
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

export interface CollectSpdxOptions {
  readonly repoRoot: string;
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
const WASI_LIBC_SPDX = "Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT";
const WASI_LIBC_REVISION = "2e6fb9d8ee0c";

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

function readLocalFile(root: string, relPath: string): LicenseTextRecord {
  const resolvedRoot = resolve(root);
  const full = resolve(resolvedRoot, relPath);
  assert.ok(full.startsWith(resolvedRoot + sep), `License path escapes root: ${relPath}`);
  assert.ok(existsSync(full), `Missing required license text: ${relPath}`);
  assert.ok(lstatSync(full).isFile(), `License text is not a regular file: ${relPath}`);
  const bytes = readFileSync(full);
  assert.ok(bytes.length > 0, `Empty license text: ${relPath}`);
  const normalized = relPath.split(sep).join("/");
  return { path: normalized, bytes: bytes.length, sha256: sha256(bytes) };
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
  const rootFiles = readdirSync(packedRoot)
    .filter((name) => LICENSE_FILE_PATTERN.test(name))
    .sort()
    .map((name) => readLocalFile(packedRoot, name));
  return rootFiles;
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
  for (const entry of readdirSync(directory, { withFileTypes: true }).toSorted((a, b) =>
    a.name.localeCompare(b.name),
  )) {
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
): SpdxComponentRecord {
  const normalizedLabel = normalizeUpstreamLicenseLabel(rawSpdx);
  const evaluation = evaluateSpdxExpression(normalizedLabel, policy, context);
  return {
    name,
    version,
    role,
    declaredSpdx: evaluation.declared,
    selectedBranches: evaluation.selectedBranches,
    effectiveSpdx: evaluation.effectiveSpdx,
    category: evaluation.category,
    licenseTexts: Array.from(licenseTexts).sort((a, b) => a.path.localeCompare(b.path)),
  };
}

function assertExpectedLicenseFile(
  packedRoot: string,
  sourceRoot: string,
  licensePath: unknown,
  licenseSha256: unknown,
  context: string,
): LicenseTextRecord | undefined {
  if (typeof licensePath !== "string" || !licensePath.length) return undefined;
  const record = existsSync(resolve(packedRoot, licensePath))
    ? readLocalFile(packedRoot, licensePath)
    : readLocalFile(sourceRoot, licensePath);
  if (typeof licenseSha256 === "string" && licenseSha256.length > 0) {
    assert.equal(
      record.sha256,
      licenseSha256,
      `${context}: license file SHA-256 mismatch for ${licensePath}`,
    );
  }
  return record;
}

function upstreamVersion(upstream: Record<string, unknown>): string {
  if (typeof upstream.version === "string") return upstream.version;
  if (typeof upstream.revision === "string") return upstream.revision;
  return "pinned";
}

function collectSourcesLockComponent(
  options: CollectSpdxOptions,
  policy: LicensePolicy,
  rootTexts: readonly LicenseTextRecord[],
): { readonly component?: SpdxComponentRecord; readonly extraTexts: LicenseTextRecord[] } {
  const lock = readJsonIfExists(resolve(options.sourceRoot, "sources.lock.json"));
  if (!lock || !isRecord(lock.upstream)) return { extraTexts: [] };
  const upstream = lock.upstream;
  if (typeof upstream.license !== "string") return { extraTexts: [] };
  const name = typeof upstream.name === "string" ? upstream.name : options.packageDirectory;
  const version = upstreamVersion(upstream);
  const pinnedText = assertExpectedLicenseFile(
    options.packedRoot,
    options.sourceRoot,
    upstream.licensePath,
    upstream.licenseSha256,
    `${options.packageName} sources.lock.json`,
  );
  const refs = pinnedText
    ? [{ path: pinnedText.path, sha256: pinnedText.sha256 }]
    : rootTexts.map((item) => ({ path: item.path, sha256: item.sha256 }));
  const component = buildComponent(
    name,
    version,
    "upstream",
    upstream.license,
    policy,
    refs,
    `${options.packageName} upstream ${name}`,
  );
  if (component.category === "copyleft") {
    assertCopyleftTextPacked(options.packedRoot, options.packageName, component.effectiveSpdx);
  }
  return { component, extraTexts: pinnedText ? [pinnedText] : [] };
}

function assertCopyleftTextPacked(
  packedRoot: string,
  packageName: string,
  effectiveSpdx: string,
): void {
  const names = readdirSync(packedRoot).filter((file) => /^(LICEN[CS]E|COPYING)/i.test(file));
  const texts = names.map((file) => readFileSync(resolve(packedRoot, file), "utf8"));
  if (effectiveSpdx.includes("GPL-3.0")) {
    const hasGpl3 = texts.some(
      (content) => content.includes("GNU GENERAL PUBLIC LICENSE") && content.includes("Version 3"),
    );
    assert.ok(hasGpl3, `${packageName}: missing packed GPL-3.0 license text`);
  }
  if (effectiveSpdx.includes("GPL-2.0")) {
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

function collectProvenanceComponents(
  options: CollectSpdxOptions,
  policy: LicensePolicy,
  rootTexts: readonly LicenseTextRecord[],
): { readonly components: SpdxComponentRecord[]; readonly extraTexts: LicenseTextRecord[] } {
  const components: SpdxComponentRecord[] = [];
  const extraTexts: LicenseTextRecord[] = [];
  const provenanceDir = resolve(options.sourceRoot, "provenance");
  if (existsSync(provenanceDir) && lstatSync(provenanceDir).isDirectory()) {
    for (const file of readdirSync(provenanceDir)
      .filter((name) => name.endsWith(".source.json"))
      .sort()) {
      const receipt = readJsonIfExists(resolve(provenanceDir, file));
      if (!receipt) continue;
      const spdx = extractProvenanceSpdx(receipt);
      if (!spdx) continue;
      const version = typeof receipt.revision === "string" ? receipt.revision : "pinned";
      const name =
        typeof receipt.repository === "string" ? `${receipt.repository} (${file})` : file;
      components.push(
        buildComponent(
          name,
          version,
          "upstream",
          spdx,
          policy,
          rootTexts.map((item) => ({ path: item.path, sha256: item.sha256 })),
          `${options.packageName} provenance/${file}`,
        ),
      );
    }
  }
  const cpythonProvenance = readJsonIfExists(
    resolve(options.sourceRoot, "third-party/cpython/provenance.json"),
  );
  if (cpythonProvenance) {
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
  }
  return { components, extraTexts };
}

function extractProvenanceSpdx(receipt: Record<string, unknown>): string | undefined {
  if (typeof receipt.license === "string") return receipt.license;
  if (isRecord(receipt.license) && typeof receipt.license.spdx === "string") {
    return receipt.license.spdx;
  }
  return undefined;
}

function parseCargoCrateName(cargoTomlPath: string): string | undefined {
  if (!existsSync(cargoTomlPath)) return undefined;
  const content = readFileSync(cargoTomlPath, "utf8");
  const packageSection = content.match(/\[package\][\s\S]*?(?=\n\[|$)/)?.[0];
  if (!packageSection) return undefined;
  return packageSection.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
}

function discoverFamilyCargoRoots(sourceRoot: string): {
  readonly workspaceRoots: string[];
  readonly isolatedManifests: { readonly manifest: string; readonly roots: string[] }[];
} {
  const workspaceRoots: string[] = [];
  const isolatedManifests: { readonly manifest: string; readonly roots: string[] }[] = [];
  const topName = parseCargoCrateName(resolve(sourceRoot, "Cargo.toml"));
  if (topName) workspaceRoots.push(topName);
  const cratesDir = resolve(sourceRoot, "crates");
  if (existsSync(cratesDir) && lstatSync(cratesDir).isDirectory()) {
    for (const entry of readdirSync(cratesDir, { withFileTypes: true }).toSorted((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory()) continue;
      const manifest = resolve(cratesDir, entry.name, "Cargo.toml");
      const crateName = parseCargoCrateName(manifest);
      if (!crateName) continue;
      const content = readFileSync(manifest, "utf8");
      if (/^\[workspace\]/m.test(content)) {
        isolatedManifests.push({ manifest, roots: [crateName] });
      } else {
        workspaceRoots.push(crateName);
      }
    }
  }
  const producerManifest = resolve(sourceRoot, "producer/Cargo.toml");
  const producerName = parseCargoCrateName(producerManifest);
  if (producerName) isolatedManifests.push({ manifest: producerManifest, roots: [producerName] });
  return { workspaceRoots, isolatedManifests };
}

function isolatedManifestReady(manifestPath: string): boolean {
  if (!existsSync(resolve(dirname(manifestPath), "Cargo.lock"))) return false;
  const content = readFileSync(manifestPath, "utf8");
  for (const match of content.matchAll(/path\s*=\s*"([^"]+)"/g)) {
    const target = resolve(dirname(manifestPath), match[1]!);
    if (!existsSync(target)) return false;
  }
  return true;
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
    const manifestPath = resolve(item.manifest_path);
    if (manifestPath.startsWith(prefix)) roots.push(item.name);
  }
  return roots.sort();
}

function collectCargoComponents(
  options: CollectSpdxOptions,
  policy: LicensePolicy,
  noticeTexts: readonly LicenseTextRecord[],
): SpdxComponentRecord[] {
  const { isolatedManifests } = discoverFamilyCargoRoots(options.sourceRoot);
  const selected = new Map<string, Record<string, unknown>>();
  if (
    existsSync(resolve(options.repoRoot, "Cargo.toml")) &&
    existsSync(resolve(options.repoRoot, "Cargo.lock"))
  ) {
    const metadata = cachedCargoMetadata(options.repoRoot, options.cargoMetadataCache);
    const workspaceRoots = workspaceCargoRootsForPackage(metadata, options.sourceRoot);
    if (workspaceRoots.length > 0) {
      for (const [id, pkg] of selectedCargoPackages(metadata, workspaceRoots))
        selected.set(id, pkg);
    }
  }
  for (const isolated of isolatedManifests) {
    if (!isolatedManifestReady(isolated.manifest)) continue;
    const metadata = cachedCargoMetadata(
      options.repoRoot,
      options.cargoMetadataCache,
      undefined,
      isolated.manifest,
    );
    for (const [id, pkg] of selectedCargoPackages(metadata, isolated.roots)) selected.set(id, pkg);
  }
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
      path: relative(options.repoRoot, filePath).startsWith("..")
        ? `cargo/${name}-${version}/${filePath.split("/").at(-1)}`
        : relative(options.repoRoot, filePath).split(sep).join("/"),
      sha256: sha256(readFileSync(filePath)),
    }));
    const refs =
      textRefs.length > 0
        ? textRefs
        : noticeTexts.map((item) => ({ path: item.path, sha256: item.sha256 }));
    components.push(
      buildComponent(
        name,
        version,
        "cargo-dependency",
        declared,
        policy,
        refs,
        `${options.packageName} cargo crate ${name}@${version}`,
      ),
    );
  }
  return components;
}

function collectNpmDependencyComponents(
  options: CollectSpdxOptions,
  policy: LicensePolicy,
  noticeTexts: readonly LicenseTextRecord[],
): SpdxComponentRecord[] {
  const deps = isRecord(options.manifest.dependencies) ? options.manifest.dependencies : {};
  const externalNames = Object.keys(deps)
    .filter((dep) => !dep.startsWith("@waffle-os/"))
    .sort();
  if (externalNames.length === 0) return [];
  const components: SpdxComponentRecord[] = [];
  for (const name of externalNames) {
    const depManifest = findInstalledNpmManifest(options.sourceRoot, options.repoRoot, name);
    if (!depManifest) continue;
    const declared = depManifest.license;
    assert.ok(
      typeof declared === "string" && declared.trim().length > 0,
      `${options.packageName}: npm dependency ${name} is missing SPDX license metadata`,
    );
    const version =
      typeof depManifest.version === "string" ? depManifest.version : String(deps[name]);
    components.push(
      buildComponent(
        name,
        version,
        "npm-dependency",
        declared,
        policy,
        noticeTexts.map((item) => ({ path: item.path, sha256: item.sha256 })),
        `${options.packageName} npm dependency ${name}@${version}`,
      ),
    );
  }
  return components;
}

function findInstalledNpmManifest(
  sourceRoot: string,
  repoRoot: string,
  depName: string,
): Record<string, unknown> | undefined {
  for (const base of [sourceRoot, repoRoot]) {
    const candidate = resolve(base, "node_modules", depName, "package.json");
    const manifest = readJsonIfExists(candidate);
    if (manifest) return manifest;
  }
  return undefined;
}

function collectWasiLibcComponent(
  options: CollectSpdxOptions,
  policy: LicensePolicy,
  rootTexts: readonly LicenseTextRecord[],
): SpdxComponentRecord | undefined {
  if (!options.artifacts.some((artifact) => artifact.path.endsWith(".wasm"))) return undefined;
  const refs: { readonly path: string; readonly sha256: string }[] = [];
  const awkWasiMit = resolve(options.packedRoot, "licenses/wasi-libc-LICENSE-MIT.txt");
  if (existsSync(awkWasiMit)) {
    const item = readLocalFile(options.packedRoot, "licenses/wasi-libc-LICENSE-MIT.txt");
    refs.push({ path: item.path, sha256: item.sha256 });
  } else if (existsSync(resolve(options.repoRoot, "packages/waffle/LICENSES/Apache-2.0.txt"))) {
    const bytes = readFileSync(
      resolve(options.repoRoot, "packages/waffle/LICENSES/Apache-2.0.txt"),
    );
    refs.push({ path: "packages/waffle/LICENSES/Apache-2.0.txt", sha256: sha256(bytes) });
  } else {
    for (const item of rootTexts) refs.push({ path: item.path, sha256: item.sha256 });
  }
  return buildComponent(
    "wasi-libc",
    WASI_LIBC_REVISION,
    "wasi-libc",
    WASI_LIBC_SPDX,
    policy,
    refs,
    `${options.packageName} wasi-libc`,
  );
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
  const upstreamLock = collectSourcesLockComponent(options, policy, rootTexts);
  if (upstreamLock.component) components.push(upstreamLock.component);
  extraTexts.push(...upstreamLock.extraTexts);

  const recipeUpstream = collectBuildRecipeComponent(
    options,
    policy,
    upstreamLock.component !== undefined,
    rootTexts,
  );
  if (recipeUpstream) components.push(recipeUpstream);

  const provenance = collectProvenanceComponents(options, policy, rootTexts);
  components.push(...provenance.components);
  extraTexts.push(...provenance.extraTexts);

  const noticeTexts = rootTexts.concat(nestedTexts, extraTexts);
  components.push(...collectCargoComponents(options, policy, noticeTexts));
  components.push(...collectNpmDependencyComponents(options, policy, noticeTexts));

  const wasiLibc = collectWasiLibcComponent(options, policy, rootTexts);
  if (wasiLibc) components.push(wasiLibc);

  const allBranches = Array.from(new Set(components.flatMap((c) => c.selectedBranches))).sort();
  const effectiveSpdx = combineEffectiveSpdx(allBranches);
  const category: LicenseCategory = components.some((c) => c.category === "copyleft")
    ? "copyleft"
    : "permissive";
  assertCategoryPermitted(category, policy, options.packageName);
  if (options.inBaseClosure) {
    assert.equal(
      category,
      "permissive",
      `${options.packageName}: @waffle-os/base transitive closure must be strictly permissive`,
    );
  }
  const licenseTexts = mergeLicenseTexts(noticeTexts);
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
  assert.ok(spdx.licenseTexts.length > 0, `${packageName}: SPDX closure has no license texts`);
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
  if (category === "copyleft")
    assertCopyleftTextPacked(packedRoot, packageName, spdx.effectiveSpdx);
  const byPath = new Map(spdx.artifacts.map((item) => [item.path, item]));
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
  }
}
