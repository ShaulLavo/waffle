import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyWasiGuest } from "../../../tools/program-build-tools.ts";
import { programBytesIdentity } from "../../../tools/program-derivation.ts";
import { readProgramLocaleProof } from "../../../tools/program-locales/prepare.ts";
import { usesProgramCatalogs } from "../../../tools/program-locales/selection.ts";
import { admitProgramPackage } from "../../../tools/program-package.ts";
import { packageRoot, releaseDirectory } from "./build-config.ts";
import { coreutilsNames, verificationOptions } from "./programs.ts";

export interface CoreutilsSnapshotOptions {
  readonly pkgRoot?: string;
  readonly releaseDir?: string;
  readonly names?: readonly string[];
  readonly verifier?: typeof verifyWasiGuest;
  readonly localeProof?: typeof readProgramLocaleProof;
  readonly usesLocales?: (name: string) => boolean;
}

function isDisjoint(first: string, second: string): boolean {
  const a = resolve(first);
  const b = resolve(second);
  return a !== b && !a.startsWith(b + sep) && !b.startsWith(a + sep);
}

function assertRegularFile(path: string, label: string): Buffer {
  assert.ok(lstatSync(path).isFile(), `${label} is not a regular file: ${path}`);
  const bytes = readFileSync(path);
  assert.ok(bytes.length > 0, `${label} is empty: ${path}`);
  return bytes;
}

/** Staged Coreutils `dist/` entries from `package-artifacts.json` (excluding freshly generated notices). */
export function coreutilsStagedRecipeFiles(pkgRoot = packageRoot): string[] {
  const recipe = JSON.parse(readFileSync(resolve(pkgRoot, "package-artifacts.json"), "utf8")) as {
    files: unknown;
  };
  assert.ok(
    Array.isArray(recipe.files) && recipe.files.every((entry) => typeof entry === "string"),
    "package-artifacts.json files must be a string list",
  );
  return recipe.files.filter((entry) => entry !== "dist/THIRD_PARTY_NOTICES.txt");
}

function resolvedPaths(options: CoreutilsSnapshotOptions) {
  const pkgRoot = resolve(options.pkgRoot ?? packageRoot);
  const releaseDir = resolve(options.releaseDir ?? releaseDirectory);
  return {
    pkgRoot,
    releaseDir,
    distDir: resolve(pkgRoot, "dist"),
    publicDir: resolve(pkgRoot, "public/programs"),
  };
}

function assertSnapshotDisjoint(snapshotDir: string, options: CoreutilsSnapshotOptions): void {
  const { pkgRoot, releaseDir, distDir, publicDir } = resolvedPaths(options);
  for (const workspacePath of [pkgRoot, releaseDir, distDir, publicDir]) {
    assert.ok(
      isDisjoint(snapshotDir, workspacePath),
      `Staged snapshot directory ${snapshotDir} must be disjoint from ${workspacePath}`,
    );
  }
}

function verifyRawGuest(
  snapshotDir: string,
  name: string,
  options: CoreutilsSnapshotOptions,
): void {
  const verifier = options.verifier ?? verifyWasiGuest;
  const localeProof = options.localeProof ?? readProgramLocaleProof;
  const usesLocales = options.usesLocales ?? usesProgramCatalogs;
  const rawPath = resolve(snapshotDir, "raw", `${name}.wasm`);
  const rawBytes = assertRegularFile(rawPath, `Raw Coreutils guest ${name}`);
  verifier(rawPath, verificationOptions(name));
  if (usesLocales(name)) {
    const localePath = `${rawPath}.locales.json`;
    assertRegularFile(localePath, `Coreutils locale proof ${name}`);
    localeProof(rawPath, name);
  }
  const receiptPath = resolve(snapshotDir, "dist", `${name}-program.json`);
  const receipt: unknown = JSON.parse(assertRegularFile(receiptPath, `Receipt ${name}`).toString());
  assert.ok(
    receipt && typeof receipt === "object" && "input" in receipt,
    `Coreutils receipt missing input identity: ${name}`,
  );
  assert.deepEqual(
    receipt.input,
    programBytesIdentity(rawBytes),
    `Coreutils raw guest does not match staged receipt input: ${name}`,
  );
}

/**
 * Verifies a disjoint Coreutils staged snapshot in-place before any workspace path is modified.
 * Returns the exact admitted `dist/`-relative file list (including `.gz` and `.br` companions).
 */
export function verifyCoreutilsSnapshot(
  snapshotDirectory: string,
  options: CoreutilsSnapshotOptions = {},
): string[] {
  const snapshotDir = resolve(snapshotDirectory);
  assertSnapshotDisjoint(snapshotDir, options);
  assert.ok(
    !existsSync(resolve(snapshotDir, "public")),
    "Coreutils staged snapshot must not cache public/programs",
  );
  assert.ok(
    !existsSync(resolve(snapshotDir, "dist", "THIRD_PARTY_NOTICES.txt")),
    "Coreutils staged snapshot must not cache THIRD_PARTY_NOTICES.txt",
  );
  const { pkgRoot } = resolvedPaths(options);
  const names = options.names ?? coreutilsNames;
  const recipeFiles = coreutilsStagedRecipeFiles(pkgRoot);
  const admitted = admitProgramPackage(snapshotDir, {
    requireCompanions: true,
    files: recipeFiles,
  });
  for (const name of names) verifyRawGuest(snapshotDir, name, options);
  return admitted;
}

function copyTreeFile(source: string, destination: string): void {
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(source, destination);
}

function recreatePublicPrograms(
  distDir: string,
  publicDir: string,
  admitted: readonly string[],
): void {
  rmSync(publicDir, { recursive: true, force: true });
  mkdirSync(publicDir, { recursive: true });
  for (const entry of admitted) {
    assert.ok(entry.startsWith("dist/"), `Unexpected non-dist Coreutils asset: ${entry}`);
    const rel = relative("dist", entry);
    const source = resolve(distDir, rel);
    const destination = resolve(publicDir, rel);
    copyTreeFile(source, destination);
    assert.deepEqual(
      readFileSync(destination),
      readFileSync(source),
      `Recreated public/programs asset differs from verified dist/: ${rel}`,
    );
  }
}

/**
 * Verifies a disjoint Coreutils snapshot in-place, clears workspace Coreutils output paths so stale
 * intermediate caches can never mask missing files, stages verified `raw/` and `dist/` outputs, and
 * recreates `public/programs/` directly from verified `dist/` bytes.
 */
export function restoreCoreutilsSnapshot(
  snapshotDirectory: string,
  options: CoreutilsSnapshotOptions = {},
): string[] {
  const snapshotDir = resolve(snapshotDirectory);
  const admitted = verifyCoreutilsSnapshot(snapshotDir, options);
  const { releaseDir, distDir, publicDir } = resolvedPaths(options);
  const names = options.names ?? coreutilsNames;
  const usesLocales = options.usesLocales ?? usesProgramCatalogs;

  rmSync(releaseDir, { recursive: true, force: true });
  rmSync(distDir, { recursive: true, force: true });
  rmSync(publicDir, { recursive: true, force: true });
  mkdirSync(releaseDir, { recursive: true });
  mkdirSync(distDir, { recursive: true });

  for (const name of names) {
    copyTreeFile(resolve(snapshotDir, "raw", `${name}.wasm`), resolve(releaseDir, `${name}.wasm`));
    if (!usesLocales(name)) continue;
    copyTreeFile(
      resolve(snapshotDir, "raw", `${name}.wasm.locales.json`),
      resolve(releaseDir, `${name}.wasm.locales.json`),
    );
  }
  for (const entry of admitted) {
    const rel = relative("dist", entry);
    copyTreeFile(resolve(snapshotDir, entry), resolve(distDir, rel));
  }
  recreatePublicPrograms(distDir, publicDir, admitted);
  return admitted;
}

/** Copies verified workspace Coreutils outputs into a clean disjoint snapshot directory. */
export function populateCoreutilsSnapshot(
  snapshotDirectory: string,
  options: CoreutilsSnapshotOptions = {},
): string[] {
  const snapshotDir = resolve(snapshotDirectory);
  assertSnapshotDisjoint(snapshotDir, options);
  const { pkgRoot, releaseDir, distDir } = resolvedPaths(options);
  const names = options.names ?? coreutilsNames;
  const usesLocales = options.usesLocales ?? usesProgramCatalogs;
  const recipeFiles = coreutilsStagedRecipeFiles(pkgRoot);
  const admitted = admitProgramPackage(pkgRoot, {
    requireCompanions: true,
    files: recipeFiles,
  });

  rmSync(snapshotDir, { recursive: true, force: true });
  mkdirSync(resolve(snapshotDir, "raw"), { recursive: true });
  mkdirSync(resolve(snapshotDir, "dist"), { recursive: true });
  try {
    for (const name of names) {
      copyTreeFile(
        resolve(releaseDir, `${name}.wasm`),
        resolve(snapshotDir, "raw", `${name}.wasm`),
      );
      if (!usesLocales(name)) continue;
      copyTreeFile(
        resolve(releaseDir, `${name}.wasm.locales.json`),
        resolve(snapshotDir, "raw", `${name}.wasm.locales.json`),
      );
    }
    for (const entry of admitted) {
      const rel = relative("dist", entry);
      copyTreeFile(resolve(distDir, rel), resolve(snapshotDir, entry));
    }
    return verifyCoreutilsSnapshot(snapshotDir, options);
  } catch (error) {
    rmSync(snapshotDir, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [action, directory] = process.argv.slice(2);
  assert.ok(
    (action === "populate" || action === "restore" || action === "verify") && directory,
    "Usage: node scripts/staged-cache.ts populate|restore|verify <SNAPSHOT_DIR>",
  );
  if (action === "populate") {
    const files = populateCoreutilsSnapshot(directory);
    console.log(`Populated and verified Coreutils staged snapshot (${files.length} dist files)`);
  } else if (action === "restore") {
    const files = restoreCoreutilsSnapshot(directory);
    console.log(
      `Verified and restored Coreutils staged snapshot (${files.length} dist + public/programs files)`,
    );
  } else {
    const files = verifyCoreutilsSnapshot(directory);
    console.log(`Verified Coreutils staged snapshot (${files.length} dist files)`);
  }
}
