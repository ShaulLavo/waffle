import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkBaseline,
  compareAllowances,
  parseBaseline,
  parseComparisonBaseline,
  resolveBaseRef,
} from "./quality-duplicates.ts";

const first = "0123456789abcdef";
const second = "fedcba9876543210";
const added = "1111111111111111";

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
    baseline({ reasons: { [first]: "a", [second]: "b", [added]: "c" } }),
    "orphan",
  ],
] as const)("rejects %s", (_name, input, message) => {
  expect(() => parseBaseline(input)).toThrow(message);
});

test("accepts one trimmed single-line reason per fingerprint", () => {
  expect(parseBaseline(baseline())).toEqual({ [first]: 1, [second]: 2 });
});

test("reads a comparison base by version and counts alone", () => {
  const base = { version: 1, fingerprints: { [first]: 1 } };
  expect(parseComparisonBaseline(base, "base")).toEqual({ [first]: 1 });
  expect(() => parseComparisonBaseline({ ...base, version: 2 }, "base")).toThrow("version");
});

test.each([
  ["a new fingerprint", { [first]: 1, [added]: 1 }, `adds allowance ${added}`],
  ["a higher count", { [first]: 2 }, `increases allowance ${first}: 1 -> 2`],
] as const)("the shrink-only comparison rejects %s", (_name, current, message) => {
  expect(() => compareAllowances(current, { [first]: 1, [second]: 2 })).toThrow(message);
});

test("the shrink-only comparison allows removed fingerprints and lower counts", () => {
  expect(() => compareAllowances({ [second]: 1 }, { [first]: 1, [second]: 2 })).not.toThrow();
});

test("pull requests compare with the fetched base branch, other CI runs with HEAD", () => {
  expect(resolveBaseRef(".", { GITHUB_ACTIONS: "true", GITHUB_BASE_REF: "main" })).toBe(
    "origin/main",
  );
  expect(resolveBaseRef(".", { GITHUB_ACTIONS: "true", GITHUB_BASE_REF: "" })).toBe("HEAD");
});

const repositories: string[] = [];
afterEach(() => {
  for (const directory of repositories.splice(0)) rmSync(directory, { recursive: true });
});

function git(cwd: string, args: readonly string[]): void {
  const identity = ["-c", "user.name=probe", "-c", "user.email=probe@example.invalid"];
  execFileSync("git", identity.concat("-c", "commit.gpgsign=false", args), {
    cwd,
    stdio: "ignore",
  });
}

/** A repository whose origin/main holds `base` as a package baseline, without reasons. */
function packageAtBase(base: Record<string, number>): string {
  const directory = mkdtempSync(join(tmpdir(), "waffle-duplicates-"));
  repositories.push(directory);
  const file = join(directory, "package", ".jscpd-baseline.json");
  mkdirSync(join(directory, "package"));
  writeFileSync(file, JSON.stringify({ version: 1, fingerprints: base }));
  git(directory, ["init", "--quiet"]);
  git(directory, ["add", "."]);
  git(directory, ["commit", "--quiet", "-m", "base"]);
  git(directory, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  return join(directory, "package");
}

function edit(cwd: string, fingerprints: Record<string, number>): void {
  const reasonFor = Object.fromEntries(Object.keys(fingerprints).map((key) => [key, "reason"]));
  const value = { version: 1, fingerprints, reasons: reasonFor };
  writeFileSync(join(cwd, ".jscpd-baseline.json"), JSON.stringify(value));
}

test.each([
  ["re-recording a new fingerprint", { [first]: 1, [added]: 1 }, `adds allowance ${added}`],
  ["raising a count", { [first]: 2 }, `increases allowance ${first}: 1 -> 2`],
] as const)(
  "the package check rejects %s even when it carries a reason",
  (_name, edited, message) => {
    const cwd = packageAtBase({ [first]: 1 });
    edit(cwd, edited);
    expect(() => checkBaseline(cwd, {})).toThrow(message);
  },
);

test("the package check accepts a shrunken baseline against a base without reasons", () => {
  const cwd = packageAtBase({ [first]: 2, [second]: 1 });
  edit(cwd, { [first]: 1 });
  expect(() => checkBaseline(cwd, {})).not.toThrow();
});

test("resolveBaseRef forwards the supplied Git environment", () => {
  const cwd = packageAtBase({ [first]: 1 });
  const nonGitDir = mkdtempSync(join(tmpdir(), "waffle-duplicates-cwd-"));
  repositories.push(nonGitDir);
  const expected = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd,
    encoding: "utf8",
  }).trim();
  expect(resolveBaseRef(nonGitDir, { GIT_DIR: join(cwd, "..", ".git") })).toBe(expected);
});
