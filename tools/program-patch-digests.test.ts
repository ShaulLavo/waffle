import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

interface PatchDigest {
  readonly path: string;
  readonly sha256: string;
}

interface PatchPin {
  readonly file: string;
  readonly packageDirectory: string;
  readonly patch: PatchDigest;
}

type PinRecord = Record<string, unknown>;

const repositoryRoot = resolve(import.meta.dirname, "..");
const pinFilePattern =
  /^(packages\/[^/]+)\/(?:build-recipe\.json|sources\.lock\.json|(?:.*\/)?provenance\.json|(?:.*\/)?provenance\/[^/]+\.source\.json)$/;
const recipeFile = "build-recipe.json";
const lockFile = "sources.lock.json";

function isRecord(value: unknown): value is PinRecord {
  return typeof value === "object" && value !== null;
}

function isPatchDigest(value: unknown): value is PatchDigest {
  return isRecord(value) && typeof value.path === "string" && typeof value.sha256 === "string";
}

function digestList(value: unknown): PatchDigest[] {
  return isPatchDigest(value) ? [value] : [];
}

// Mirrors the patch fields tools/program-source-archive.ts verifies, plus the
// recipe `patches` map, which records digests the same way.
function recipePatches(recipe: PinRecord): PatchDigest[] {
  const named = isRecord(recipe.patches) ? Object.values(recipe.patches) : [];
  const flat =
    typeof recipe.patch === "string" && typeof recipe.patchSha256 === "string"
      ? [{ path: recipe.patch, sha256: recipe.patchSha256 }]
      : [];
  return digestList(recipe.patch).concat(flat, named.filter(isPatchDigest));
}

function provenancePatches(provenance: PinRecord): PatchDigest[] {
  return isRecord(provenance.localFiles) ? digestList(provenance.localFiles.patch) : [];
}

function pinnedPatches(file: string, pins: PinRecord): PatchDigest[] {
  if (file.endsWith(`/${recipeFile}`)) return recipePatches(pins);
  if (file.endsWith(`/${lockFile}`)) return digestList(pins.patch);
  return provenancePatches(pins);
}

function patchPins(): PatchPin[] {
  const tracked = execFileSync("git", ["ls-files", "-z", "packages"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  }).split("\0");
  return tracked.flatMap((file) => {
    const match = pinFilePattern.exec(file);
    if (!match?.[1]) return [];
    const pins: unknown = JSON.parse(readFileSync(resolve(repositoryRoot, file), "utf8"));
    if (!isRecord(pins)) return [];
    const packageDirectory = resolve(repositoryRoot, match[1]);
    return pinnedPatches(file, pins).map((patch) => ({ file, packageDirectory, patch }));
  });
}

test("pinned program patch digests match the checked-in patches", () => {
  const pins = patchPins();
  assert.ok(pins.length > 0, "no pinned program patches found");
  for (const { file, packageDirectory, patch } of pins) {
    const patchFile = resolve(packageDirectory, patch.path);
    assert.ok(existsSync(patchFile), `${file}: pinned patch is missing: ${patch.path}`);
    const actual = createHash("sha256").update(readFileSync(patchFile)).digest("hex");
    assert.equal(actual, patch.sha256, `${file}: stale digest for ${patch.path}`);
  }
});
