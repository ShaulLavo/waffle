import { expect, test } from "bun:test";
import { parseBaseline } from "./quality-duplicates.ts";

const first = "0123456789abcdef";
const second = "fedcba9876543210";
const orphan = "1111111111111111";

function baseline(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    fingerprints: { [first]: 1, [second]: 2 },
    reasons: { [first]: "first reason", [second]: "second reason" },
    ...overrides,
  };
}

function reasons(firstReason: unknown): Record<string, unknown> {
  return { reasons: { [first]: firstReason, [second]: "second reason" } };
}

test.each([
  ["a non-object baseline", null, "baseline must be an object"],
  ["the wrong version", baseline({ version: 2 }), "version"],
  ["a missing fingerprint map", baseline({ fingerprints: undefined }), "fingerprints"],
  ["an array fingerprint map", baseline({ fingerprints: [] }), "fingerprints"],
  ["a malformed fingerprint", baseline({ fingerprints: { bad: 1 } }), "malformed"],
  ["a zero count", baseline({ fingerprints: { [first]: 0 } }), "positive"],
  ["a fractional count", baseline({ fingerprints: { [first]: 1.5 } }), "positive"],
  ["a missing reasons map", baseline({ reasons: undefined }), "reasons"],
  ["an array reasons map", baseline({ reasons: [] }), "reasons"],
  ["a missing reason", baseline({ reasons: { [first]: "first reason" } }), "missing a reason"],
  ["an empty reason", baseline(reasons("")), "trimmed"],
  ["a whitespace-only reason", baseline(reasons("   ")), "trimmed"],
  ["a non-string reason", baseline(reasons(1)), "trimmed"],
  ["a multiline reason", baseline(reasons("first\nreason")), "single-line"],
  ["a line-separator reason", baseline(reasons("first\u2028reason")), "single-line"],
  [
    "an orphan reason",
    baseline({ reasons: { [first]: "a", [second]: "b", [orphan]: "c" } }),
    "orphan",
  ],
] as const)("rejects %s", (_name, input, message) => {
  expect(() => parseBaseline(input)).toThrow(message);
});

test("accepts one trimmed single-line reason per fingerprint", () => {
  expect(parseBaseline(baseline())).toEqual({
    version: 1,
    fingerprints: { [first]: 1, [second]: 2 },
    reasons: { [first]: "first reason", [second]: "second reason" },
  });
});
