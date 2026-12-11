import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "bun:test";
import {
  assertExactHostInterface,
  assertRuntimeManifest,
  assertSourceWaffleFamilyManifest,
  assertWaffleFamilyManifest,
  parseHostInterface,
  readHostInterface,
  isWaffleFamilyManifest,
} from "../tooling/host-interface.ts";
import { assertSourceWaffleMetadata } from "../../../tools/waffle-family-metadata.ts";

const repository = resolve(import.meta.dirname, "../../..");
const runtimeInterface = parseHostInterface(1, "runtime");

function familyManifest(overrides: Record<string, unknown> = {}) {
  return {
    name: "@waffle-os/family",
    version: "0.0.0",
    waffleHostInterface: 1,
    devDependencies: { "@waffle-os/runtime": "workspace:*" },
    peerDependencies: { "@waffle-os/runtime": "*" },
    ...overrides,
  };
}

test("parses only positive safe integer host interfaces", () => {
  assert.equal(parseHostInterface(1, "fixture"), 1);
  assert.equal(parseHostInterface(Number.MAX_SAFE_INTEGER, "fixture"), Number.MAX_SAFE_INTEGER);

  for (const value of [undefined, null, 0, -1, 1.5, Infinity, NaN, "1", 1n]) {
    expect(() => parseHostInterface(value, "fixture")).toThrow(/positive safe integer/);
  }
  expect(() => parseHostInterface(Number.MAX_SAFE_INTEGER + 1, "fixture")).toThrow(
    /positive safe integer/,
  );
});

test("requires exact equality and rejects missing or mismatched values", () => {
  const required = parseHostInterface(1, "family");
  const provided = parseHostInterface(1, "runtime");
  expect(() => assertExactHostInterface(required, provided, "family")).not.toThrow();
  expect(() =>
    assertExactHostInterface(required, parseHostInterface(2, "runtime"), "family"),
  ).toThrow("requires waffleHostInterface 1, runtime provides 2");
  expect(() =>
    assertWaffleFamilyManifest(familyManifest({ waffleHostInterface: undefined }), "family"),
  ).toThrow(/positive safe integer/);
});

test("requires the wildcard peer and forbids nested runtime placement", () => {
  expect(() => assertWaffleFamilyManifest(familyManifest(), "family")).not.toThrow();
  for (const peer of [undefined, "workspace:*", "^1.0.0"]) {
    expect(() =>
      assertWaffleFamilyManifest(
        familyManifest({
          peerDependencies: peer === undefined ? undefined : { "@waffle-os/runtime": peer },
        }),
        "family",
      ),
    ).toThrow(/peerDependencies\.@waffle-os\/runtime/);
  }
  for (const field of ["dependencies", "optionalDependencies"] as const) {
    expect(() =>
      assertWaffleFamilyManifest(
        familyManifest({ [field]: { "@waffle-os/runtime": "workspace:*" } }),
        "family",
      ),
    ).toThrow(`${field}.@waffle-os/runtime must be absent`);
  }
});

test("source families keep a workspace development edge and exact runtime metadata", () => {
  expect(() =>
    assertSourceWaffleFamilyManifest(familyManifest(), "family", runtimeInterface),
  ).not.toThrow();
  expect(() =>
    assertSourceWaffleFamilyManifest(
      familyManifest({ devDependencies: undefined }),
      "family",
      runtimeInterface,
    ),
  ).toThrow(/devDependencies\.@waffle-os\/runtime/);
  expect(() =>
    assertSourceWaffleFamilyManifest(
      familyManifest({ devDependencies: { "@waffle-os/runtime": "*" } }),
      "family",
      runtimeInterface,
    ),
  ).toThrow(/devDependencies\.@waffle-os\/runtime/);
  expect(() =>
    assertSourceWaffleFamilyManifest(
      familyManifest({ waffleHostInterface: 2 }),
      "family",
      runtimeInterface,
    ),
  ).toThrow(/requires waffleHostInterface 2, runtime provides 1/);
});

test("the repository source metadata gate covers every Waffle family", () => {
  assert.equal(assertSourceWaffleMetadata(repository), 7);
});

test("rejects an interface-6 family manifest against the interface-7 runtime", () => {
  const runtimeManifest = JSON.parse(
    readFileSync(resolve(repository, "packages/waffle/package.json"), "utf8"),
  ) as Record<string, unknown>;
  const provided = assertRuntimeManifest(runtimeManifest, "packages/waffle/package.json");
  assert.equal(provided, 7);
  const required = assertWaffleFamilyManifest(
    familyManifest({ waffleHostInterface: 6 }),
    "legacy-family",
  );
  assert.equal(required, 6);
  expect(() => assertExactHostInterface(required, provided, "legacy-family")).toThrow(
    "legacy-family requires waffleHostInterface 6, runtime provides 7",
  );
});

test("source discovery includes missing peers and dev-only runtime references", () => {
  expect(isWaffleFamilyManifest({ devDependencies: { "@waffle-os/runtime": "workspace:*" } })).toBe(
    true,
  );
  expect(isWaffleFamilyManifest({ waffleHostInterface: 1 })).toBe(true);
  expect(isWaffleFamilyManifest({ name: "@waffle-os/runtime", waffleHostInterface: 1 })).toBe(
    false,
  );
  expect(isWaffleFamilyManifest({ name: "fixture" })).toBe(false);
  assert.equal(readHostInterface({ waffleHostInterface: 1 }, "fixture"), 1);
});
