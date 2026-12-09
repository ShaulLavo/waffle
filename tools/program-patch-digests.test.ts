import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

interface PatchDigest {
  readonly path: string;
  readonly sha256: string;
}

interface PatchPin {
  readonly file: string;
  readonly directory: string;
  readonly patch: PatchDigest;
}

const packagesRoot = resolve(import.meta.dirname, "../packages");
const pinFiles = ["build-recipe.json", "sources.lock.json"] as const;

function isPatchDigest(value: unknown): value is PatchDigest {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.path === "string" && typeof record.sha256 === "string";
}

function pinnedPatches(pins: Record<string, unknown>): PatchDigest[] {
  const single = isPatchDigest(pins.patch) ? [pins.patch] : [];
  const named = typeof pins.patches === "object" && pins.patches !== null ? pins.patches : {};
  return single.concat(Object.values(named).filter(isPatchDigest));
}

function patchPins(): PatchPin[] {
  return readdirSync(packagesRoot)
    .toSorted()
    .flatMap((name) =>
      pinFiles.map((pinFile) => ({ directory: resolve(packagesRoot, name), pinFile })),
    )
    .filter(({ directory, pinFile }) => existsSync(resolve(directory, pinFile)))
    .flatMap(({ directory, pinFile }) => {
      const file = resolve(directory, pinFile);
      const pins = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      return pinnedPatches(pins).map((patch) => ({ file, directory, patch }));
    });
}

test("pinned program patch digests match the checked-in patches", () => {
  const pins = patchPins();
  assert.ok(pins.length > 0, "no pinned program patches found");
  for (const { file, directory, patch } of pins) {
    const patchFile = resolve(directory, patch.path);
    assert.ok(existsSync(patchFile), `${file}: pinned patch is missing: ${patch.path}`);
    const actual = createHash("sha256").update(readFileSync(patchFile)).digest("hex");
    assert.equal(actual, patch.sha256, `${file}: stale digest for ${patch.path}`);
  }
});
