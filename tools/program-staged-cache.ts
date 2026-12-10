import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyWasiGuest, WASI_THREADS_TARGET, type WasiTarget } from "./program-build-tools.ts";
import { programBytesIdentity } from "./program-derivation.ts";
import { programLocaleImplementation, readProgramLocaleProof } from "./program-locales/prepare.ts";
import { admitProgramPackage } from "./program-package.ts";
import {
  assertExactRegularFiles,
  assertRealDirectory,
  assertRegularFile,
  copyTreeFile,
  isDisjointPath,
  isStagedProgramFamily,
  sha256,
  stagedProgramFamilies,
  type StagedProgramFamily,
} from "./staged-cache-snapshot.ts";

export interface RawProgramSpec {
  /** Logical program name matching `dist/<name>-program.json`. */
  readonly name: string;
  /** Filename inside the family's raw build output directory. */
  readonly rawFile: string;
}

export interface NativeOutputSpec {
  /** Workspace-relative directory containing native oracle files. */
  readonly directory: string;
  /** Executable filename inside `directory` (restored with mode 0o755). */
  readonly executable: string;
  /** Optional JSON receipt filename whose `executableSha256` binds `executable`. */
  readonly receipt?: string;
}

export interface FamilySnapshotSpec {
  readonly family: StagedProgramFamily;
  readonly packageDir: string;
  readonly rawDir: string;
  readonly rawPrograms: readonly RawProgramSpec[];
  readonly usesLocales: boolean;
  /** Generated recipe files excluded from the snapshot and regenerated fresh before pack. */
  readonly excludedDistFiles: readonly string[];
  readonly recreatePublic: boolean;
  readonly forkProfile?: "required";
  /** The triple the family's programs link; defaults to the single-threaded target. */
  readonly target?: WasiTarget;
  readonly native?: NativeOutputSpec;
}

export interface ProgramSnapshotOptions {
  readonly root?: string;
  readonly pkgRoot?: string;
  readonly rawDir?: string;
  readonly nativeDir?: string;
  readonly verifier?: typeof verifyWasiGuest;
  readonly localeProof?: (rawPath: string, name: string) => unknown;
}

const workspaceRoot = resolve(import.meta.dirname, "..");

export const familySnapshotSpecs: Readonly<Record<StagedProgramFamily, FamilySnapshotSpec>> = {
  tar: {
    family: "tar",
    packageDir: "packages/tar",
    rawDir: ".build/tar/wasm32-wasip1/release",
    rawPrograms: [{ name: "tar", rawFile: "tar.wasm" }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt", "dist/tar.source.json"],
    recreatePublic: false,
    native: {
      directory: "packages/tar/.build/native",
      executable: "tar",
      receipt: "tar.json",
    },
  },
  "git-wasi": {
    family: "git-wasi",
    packageDir: "packages/git-wasi",
    rawDir: ".build/git-wasi/wasm32-wasip1/release",
    rawPrograms: [{ name: "git", rawFile: "git.wasm" }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt", "dist/git.source.json"],
    recreatePublic: false,
    forkProfile: "required",
    native: {
      directory: "packages/git-wasi/.build/native",
      executable: "git",
      receipt: "git.json",
    },
  },
  ripgrep: {
    family: "ripgrep",
    packageDir: "packages/ripgrep",
    rawDir: ".build/ripgrep/wasm32-wasip1-threads/release",
    target: WASI_THREADS_TARGET,
    rawPrograms: [{ name: "rg", rawFile: "rg.wasm" }],
    usesLocales: false,
    excludedDistFiles: ["dist/rg.NOTICES.txt"],
    recreatePublic: true,
  },
  diffutils: {
    family: "diffutils",
    packageDir: "packages/diffutils",
    rawDir: "packages/diffutils/.build/build/src",
    rawPrograms: [
      { name: "diff", rawFile: "diff" },
      { name: "cmp", rawFile: "cmp" },
    ],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  jq: {
    family: "jq",
    packageDir: "packages/jq",
    rawDir: "packages/jq/.build/jq-build",
    rawPrograms: [{ name: "jq", rawFile: "jq" }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  awk: {
    family: "awk",
    packageDir: "packages/awk",
    rawDir: ".build/awk/wasm32-wasip1/release",
    rawPrograms: [{ name: "awk", rawFile: "awk.wasm" }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
    native: {
      directory: "packages/awk/.build/native",
      executable: "awk",
      receipt: "awk.json",
    },
  },
  sed: {
    family: "sed",
    packageDir: "packages/sed",
    rawDir: ".build/sed/wasm32-wasip1/release",
    rawPrograms: [{ name: "sed", rawFile: "sed.wasm" }],
    usesLocales: true,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: true,
  },
  findutils: {
    family: "findutils",
    packageDir: "packages/findutils",
    rawDir: ".build/findutils/wasm32-wasip1/release",
    rawPrograms: [
      { name: "find", rawFile: "find.wasm" },
      { name: "xargs", rawFile: "xargs.wasm" },
    ],
    usesLocales: true,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: true,
  },
};

function resolvedPaths(spec: FamilySnapshotSpec, options: ProgramSnapshotOptions) {
  const root = resolve(options.root ?? workspaceRoot);
  const pkgRoot = resolve(options.pkgRoot ?? resolve(root, spec.packageDir));
  const rawDir = resolve(options.rawDir ?? resolve(root, spec.rawDir));
  const nativeDir = spec.native
    ? resolve(options.nativeDir ?? resolve(root, spec.native.directory))
    : undefined;
  return {
    pkgRoot,
    rawDir,
    distDir: resolve(pkgRoot, "dist"),
    publicDir: resolve(pkgRoot, "public/programs"),
    nativeDir,
  };
}

function assertSnapshotDisjoint(
  snapshotDir: string,
  spec: FamilySnapshotSpec,
  options: ProgramSnapshotOptions,
): void {
  const { pkgRoot, rawDir, distDir, publicDir, nativeDir } = resolvedPaths(spec, options);
  const paths = [pkgRoot, rawDir, distDir, publicDir].concat(nativeDir ? [nativeDir] : []);
  for (const workspacePath of paths) {
    assert.ok(
      isDisjointPath(snapshotDir, workspacePath),
      `${spec.family} staged snapshot ${snapshotDir} must be disjoint from ${workspacePath}`,
    );
  }
}

export function familyStagedRecipeFiles(
  family: StagedProgramFamily,
  pkgRoot: string,
): string[] {
  const spec = familySnapshotSpecs[family];
  const recipe = JSON.parse(readFileSync(resolve(pkgRoot, "package-artifacts.json"), "utf8")) as {
    files: unknown;
  };
  assert.ok(
    Array.isArray(recipe.files) && recipe.files.every((entry) => typeof entry === "string"),
    `${family} package-artifacts.json files must be a string list`,
  );
  const excluded = new Set(spec.excludedDistFiles);
  return recipe.files.filter((entry) => !excluded.has(entry));
}

function expectedDistFileNames(spec: FamilySnapshotSpec, recipeFiles: readonly string[]): string[] {
  const excluded = new Set(spec.excludedDistFiles);
  const names = new Set<string>();
  for (const entry of recipeFiles) {
    assert.ok(entry.startsWith("dist/"), `Unexpected non-dist ${spec.family} recipe entry: ${entry}`);
    assert.ok(
      !excluded.has(entry),
      `${spec.family} snapshot must not cache regenerated file: ${entry}`,
    );
    const rel = entry.slice("dist/".length);
    assert.ok(rel.length > 0 && !rel.includes("/"), `Unexpected nested dist entry: ${entry}`);
    names.add(rel);
    if (rel.endsWith(".wasm")) {
      names.add(`${rel}.gz`);
      names.add(`${rel}.br`);
    }
  }
  return Array.from(names).toSorted();
}

function expectedRawFileNames(spec: FamilySnapshotSpec): string[] {
  return spec.rawPrograms
    .flatMap((program) =>
      spec.usesLocales ? [program.rawFile, `${program.rawFile}.locales.json`] : [program.rawFile],
    )
    .toSorted();
}

function expectedNativeFileNames(spec: FamilySnapshotSpec): string[] {
  if (!spec.native) return [];
  return spec.native.receipt
    ? [spec.native.executable, spec.native.receipt].toSorted()
    : [spec.native.executable];
}

function verifyLocaleProof(rawPath: string, name: string, family: StagedProgramFamily): void {
  const proof = readProgramLocaleProof(rawPath, name);
  assert.ok(
    proof &&
      typeof proof === "object" &&
      "selection" in proof &&
      typeof proof.selection === "string",
    `${family} locale proof missing selection string: ${name}`,
  );
  const selection: unknown = JSON.parse(proof.selection);
  assert.ok(
    selection &&
      typeof selection === "object" &&
      "implementation" in selection &&
      "ownedSource" in selection,
    `${family} locale selection missing required fields: ${name}`,
  );
  assert.deepEqual(
    selection.implementation,
    programLocaleImplementation(),
    `${family} locale implementation changed: ${name}`,
  );
  assert.equal(selection.ownedSource, null, `Unexpected owned locale source for ${family}/${name}`);
}

function verifyRawProgram(
  snapshotDir: string,
  spec: FamilySnapshotSpec,
  program: RawProgramSpec,
  options: ProgramSnapshotOptions,
): void {
  const verifier = options.verifier ?? verifyWasiGuest;
  const rawPath = resolve(snapshotDir, "raw", program.rawFile);
  const rawBytes = assertRegularFile(rawPath, `Raw ${spec.family} guest ${program.name}`);
  verifier(rawPath, {
    commandCwd: "shared",
    ...(spec.forkProfile ? { forkProfile: spec.forkProfile } : {}),
    ...(spec.target ? { target: spec.target } : {}),
  });
  if (spec.usesLocales) {
    assertRegularFile(`${rawPath}.locales.json`, `${spec.family} locale proof ${program.name}`);
    if (options.localeProof) options.localeProof(rawPath, program.name);
    else verifyLocaleProof(rawPath, program.name, spec.family);
  }
  const receiptPath = resolve(snapshotDir, "dist", `${program.name}-program.json`);
  const receipt: unknown = JSON.parse(
    assertRegularFile(receiptPath, `${spec.family} receipt ${program.name}`).toString(),
  );
  assert.ok(
    receipt && typeof receipt === "object" && "input" in receipt,
    `${spec.family} receipt missing input identity: ${program.name}`,
  );
  assert.deepEqual(
    receipt.input,
    programBytesIdentity(rawBytes),
    `${spec.family} raw guest does not match staged receipt input: ${program.name}`,
  );
}

function verifyNativeOutputs(snapshotDir: string, spec: FamilySnapshotSpec): void {
  if (!spec.native) return;
  const nativeRoot = resolve(snapshotDir, "native");
  assertExactRegularFiles(nativeRoot, expectedNativeFileNames(spec), `${spec.family} staged native/`);
  const exeBytes = assertRegularFile(
    resolve(nativeRoot, spec.native.executable),
    `${spec.family} native executable ${spec.native.executable}`,
  );
  if (!spec.native.receipt) return;
  const receipt: unknown = JSON.parse(
    assertRegularFile(
      resolve(nativeRoot, spec.native.receipt),
      `${spec.family} native receipt ${spec.native.receipt}`,
    ).toString(),
  );
  assert.ok(
    receipt && typeof receipt === "object" && "executableSha256" in receipt,
    `${spec.family} native receipt missing executableSha256`,
  );
  assert.equal(
    receipt.executableSha256,
    sha256(exeBytes),
    `${spec.family} native executable hash does not match receipt`,
  );
}

/** Verifies a disjoint staged family snapshot in-place before modifying workspace paths. */
export function verifyProgramSnapshot(
  family: StagedProgramFamily,
  snapshotDirectory: string,
  options: ProgramSnapshotOptions = {},
): string[] {
  const spec = familySnapshotSpecs[family];
  const snapshotDir = resolve(snapshotDirectory);
  assertSnapshotDisjoint(snapshotDir, spec, options);
  assertRealDirectory(snapshotDir, `${family} staged snapshot`);

  const expectedRoots = spec.native ? ["dist", "native", "raw"] : ["dist", "raw"];
  assert.deepEqual(
    readdirSync(snapshotDir).toSorted(),
    expectedRoots,
    `${family} staged snapshot root entries mismatch`,
  );

  const { pkgRoot } = resolvedPaths(spec, options);
  const recipeFiles = familyStagedRecipeFiles(family, pkgRoot);
  const expectedDistNames = expectedDistFileNames(spec, recipeFiles);
  assertExactRegularFiles(
    resolve(snapshotDir, "raw"),
    expectedRawFileNames(spec),
    `${family} staged raw/`,
  );
  assertExactRegularFiles(
    resolve(snapshotDir, "dist"),
    expectedDistNames,
    `${family} staged dist/`,
  );

  const admitted = admitProgramPackage(snapshotDir, {
    requireCompanions: true,
    files: recipeFiles,
  });
  const expectedDistPaths = expectedDistNames.map((entry) => `dist/${entry}`).toSorted();
  assert.deepEqual(
    admitted.toSorted(),
    expectedDistPaths,
    `${family} admitted dist/ inventory differs from expected recipe closure`,
  );
  for (const program of spec.rawPrograms) verifyRawProgram(snapshotDir, spec, program, options);
  verifyNativeOutputs(snapshotDir, spec);
  return admitted;
}

function recreatePublicPrograms(
  distDir: string,
  publicDir: string,
  admitted: readonly string[],
): void {
  rmSync(publicDir, { recursive: true, force: true });
  mkdirSync(publicDir, { recursive: true });
  for (const entry of admitted) {
    assert.ok(entry.startsWith("dist/"), `Unexpected non-dist asset: ${entry}`);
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

/** Verifies a disjoint snapshot in-place, clears stale workspace outputs, and restores verified bytes. */
export function restoreProgramSnapshot(
  family: StagedProgramFamily,
  snapshotDirectory: string,
  options: ProgramSnapshotOptions = {},
): string[] {
  const spec = familySnapshotSpecs[family];
  const snapshotDir = resolve(snapshotDirectory);
  const admitted = verifyProgramSnapshot(family, snapshotDir, options);
  const { rawDir, distDir, publicDir, nativeDir } = resolvedPaths(spec, options);

  rmSync(rawDir, { recursive: true, force: true });
  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(distDir, { recursive: true });

  for (const rawFile of expectedRawFileNames(spec)) {
    copyTreeFile(resolve(snapshotDir, "raw", rawFile), resolve(rawDir, rawFile));
  }
  for (const entry of admitted) {
    const rel = relative("dist", entry);
    copyTreeFile(resolve(snapshotDir, "dist", rel), resolve(distDir, rel));
  }
  if (spec.recreatePublic) recreatePublicPrograms(distDir, publicDir, admitted);

  if (spec.native && nativeDir) {
    rmSync(nativeDir, { recursive: true, force: true });
    mkdirSync(nativeDir, { recursive: true });
    for (const file of expectedNativeFileNames(spec)) {
      const target = resolve(nativeDir, file);
      copyTreeFile(resolve(snapshotDir, "native", file), target);
      if (file === spec.native.executable) chmodSync(target, 0o755);
    }
  }
  return admitted;
}

/** Populates a disjoint snapshot from fresh workspace outputs and verifies it before caching. */
export function populateProgramSnapshot(
  family: StagedProgramFamily,
  snapshotDirectory: string,
  options: ProgramSnapshotOptions = {},
): string[] {
  const spec = familySnapshotSpecs[family];
  const snapshotDir = resolve(snapshotDirectory);
  assertSnapshotDisjoint(snapshotDir, spec, options);
  const { pkgRoot, rawDir, distDir, nativeDir } = resolvedPaths(spec, options);
  const recipeFiles = familyStagedRecipeFiles(family, pkgRoot);
  const distNames = expectedDistFileNames(spec, recipeFiles);

  rmSync(snapshotDir, { recursive: true, force: true });
  mkdirSync(resolve(snapshotDir, "raw"), { recursive: true });
  mkdirSync(resolve(snapshotDir, "dist"), { recursive: true });

  for (const rawFile of expectedRawFileNames(spec)) {
    const source = resolve(rawDir, rawFile);
    assertRegularFile(source, `Workspace ${family} raw output ${rawFile}`);
    copyTreeFile(source, resolve(snapshotDir, "raw", rawFile));
  }
  for (const distName of distNames) {
    const source = resolve(distDir, distName);
    assertRegularFile(source, `Workspace ${family} dist output ${distName}`);
    copyTreeFile(source, resolve(snapshotDir, "dist", distName));
  }
  if (spec.native && nativeDir) {
    mkdirSync(resolve(snapshotDir, "native"), { recursive: true });
    for (const file of expectedNativeFileNames(spec)) {
      const source = resolve(nativeDir, file);
      assertRegularFile(source, `Workspace ${family} native output ${file}`);
      copyTreeFile(source, resolve(snapshotDir, "native", file));
    }
  }

  return verifyProgramSnapshot(family, snapshotDir, options);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, family, snapshotDir] = process.argv.slice(2);
  assert.ok(
    command && family && snapshotDir && isStagedProgramFamily(family),
    `Usage: node tools/program-staged-cache.ts <verify|restore|populate> <${stagedProgramFamilies.join("|")}> <snapshot-dir>`,
  );
  if (command === "verify") {
    const admitted = verifyProgramSnapshot(family, snapshotDir);
    console.log(`Verified ${family} staged snapshot (${admitted.length} dist files)`);
  } else if (command === "restore") {
    const admitted = restoreProgramSnapshot(family, snapshotDir);
    console.log(`Restored ${family} staged snapshot (${admitted.length} dist files)`);
  } else if (command === "populate") {
    const admitted = populateProgramSnapshot(family, snapshotDir);
    console.log(`Populated ${family} staged snapshot (${admitted.length} dist files)`);
  } else {
    throw new Error(`Unknown command: ${command}`);
  }
}
