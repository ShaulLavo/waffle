import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { WasiBuildRecipe } from "../../../tools/program-build-tools.ts";

export interface BundledLicenseLock {
  readonly name: string;
  readonly version: string;
  readonly license: string;
  readonly licensePath: string;
  readonly licenseSha256: string;
  readonly sourceNotices: readonly {
    readonly sourcePath: string;
    readonly fileName: string;
    readonly sha256: string;
  }[];
}

export interface SourceLock {
  readonly schemaVersion: 1;
  readonly upstream: {
    readonly name: string;
    readonly version: string;
    readonly repository: string;
    readonly tag: string;
    readonly revision: string;
    readonly archive: string;
    readonly archiveSha256: string;
    readonly license: string;
    readonly licensePath: string;
    readonly licenseSha256: string;
    readonly bundled: {
      readonly oniguruma: BundledLicenseLock;
    };
  };
  readonly localAdaptation: string;
}

export const packageRoot = resolve(import.meta.dirname, "..");
export const workspaceRoot = resolve(packageRoot, "../..");
export const buildDirectory = resolve(packageRoot, ".build/jq-build");
export const targetDirectory = ".build/jq";
export const guestBinary = resolve(buildDirectory, "jq");
export const familyRecipe = {
  root: workspaceRoot,
  waffle: resolve(workspaceRoot, "packages/waffle"),
} satisfies WasiBuildRecipe;

export const jqWasiDepthLimit = 512;
export const jqWasiStackSizeBytes = 1_048_576;
export const jqWasiMaxMemoryBytes = 268_435_456;
export const jqDepthMacros = [
  "MAX_PARSING_DEPTH",
  "MAX_PRINT_DEPTH",
  "MAX_PATH_DEPTH",
  "MAX_CMP_DEPTH",
  "MAX_OBJECT_MERGE_DEPTH",
  "MAX_EQUAL_DEPTH",
  "MAX_CONTAINS_DEPTH",
] as const;

export const jqConfigureArgs = [
  "--host=wasm32-wasip1",
  "--with-oniguruma=builtin",
  "--disable-docs",
  "--disable-shared",
  "--enable-static",
  "--disable-maintainer-mode",
] as const;

function readSourceLock(): SourceLock {
  const parsed = JSON.parse(
    readFileSync(resolve(packageRoot, "sources.lock.json"), "utf8"),
  ) as SourceLock;
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.upstream.name, "jq");
  assert.match(parsed.upstream.revision, /^[0-9a-f]{40}$/);
  assert.match(parsed.upstream.archiveSha256, /^[0-9a-f]{64}$/);
  assert.match(parsed.upstream.licenseSha256, /^[0-9a-f]{64}$/);
  assert.match(parsed.upstream.bundled.oniguruma.licenseSha256, /^[0-9a-f]{64}$/);
  for (const notice of parsed.upstream.bundled.oniguruma.sourceNotices)
    assert.match(notice.sha256, /^[0-9a-f]{64}$/);
  return parsed;
}

export const sourceLock: SourceLock = readSourceLock();
export const sourceIdentity = createHash("sha256")
  .update(JSON.stringify(sourceLock.upstream))
  .digest("hex");
export const source = resolve(packageRoot, ".sources", `jq-${sourceIdentity}`);
