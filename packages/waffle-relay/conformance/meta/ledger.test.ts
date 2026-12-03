// The retirement ledger check (design: Retirement ledger). An entry at or before the current slice
// must be gone from disk, name replacement rows that exist, and have no live references outside its
// allowed ones. A later entry must still exist, so the ledger cannot go stale.
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { declaredRows, rowExists } from "./ids.ts";

interface Allowed {
  readonly file: string;
  readonly reason: string;
  readonly until: string;
}
interface Entry {
  readonly path?: string;
  readonly symbol?: string;
  readonly file?: string;
  readonly text?: string;
  readonly slice: string;
  readonly replacement?: readonly string[];
  readonly reason?: string;
  readonly allowedReferences?: readonly Allowed[];
}
interface Ledger {
  readonly currentSlice: string;
  readonly slices: readonly string[];
  readonly entries: readonly Entry[];
}

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  cwd: import.meta.dir,
  encoding: "utf8",
}).trim();
const ledgerPath = "packages/waffle-relay/conformance/retired.json";
const ledger: Ledger = JSON.parse(readFileSync(join(root, ledgerPath), "utf8"));
const order = (slice: string) => ledger.slices.indexOf(slice);
const current = order(ledger.currentSlice);

const SCANNED =
  /\.(ts|tsx|mts|cts|js|mjs|cjs|json|ya?ml|md|astro|sh|toml|service)$|(^|\/)Dockerfile$/;
const UNSCANNED = [
  /^plans\//,
  /\/plans\//,
  /^\.internal\//,
  /CHANGELOG\.md$/,
  /(^|\/)bun\.lock$/,
  /package-lock\.json$/,
];

/** Live files: tracked and new, minus the ledger, plans, working notes and history. */
function liveFiles(): string[] {
  const listed = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  return listed
    .split("\0")
    .filter((file) => file && file !== ledgerPath && SCANNED.test(file))
    .filter(
      (file) => !UNSCANNED.some((pattern) => pattern.test(file)) && existsSync(join(root, file)),
    );
}

/** What a reference to the entry looks like: the file stem for paths, the name for symbols. */
function needle(entry: Entry): string | undefined {
  if (entry.symbol) return entry.symbol;
  if (!entry.path) return undefined;
  const name = basename(entry.path);
  return name.includes(".") ? name.replace(/\.(test\.)?[a-z]+$/, "") : entry.path;
}

test("ledger entries are well formed", () => {
  expect(current).toBeGreaterThanOrEqual(0);
  const rows = declaredRows();
  for (const entry of ledger.entries) {
    const label = entry.path ?? entry.symbol ?? `${entry.file}: ${entry.text}`;
    expect(order(entry.slice), label).toBeGreaterThanOrEqual(0);
    expect(
      Boolean(entry.replacement?.length) || Boolean(entry.reason),
      `${label} needs replacement rows or a reason`,
    ).toBe(true);
    for (const id of entry.replacement ?? [])
      expect(rowExists(rows, id), `${label}: row ${id} does not exist`).toBe(true);
    for (const allowed of entry.allowedReferences ?? []) {
      expect(allowed.reason.length, `${label}: allowed reference needs a reason`).toBeGreaterThan(
        0,
      );
      expect(
        order(allowed.until),
        `${label}: ${allowed.file} allowance expired at ${allowed.until}`,
      ).toBeGreaterThan(current);
    }
  }
});

test("retired entries are gone and unreferenced; pending entries still exist", () => {
  const files = liveFiles();
  const text = new Map(files.map((file) => [file, readFileSync(join(root, file), "utf8")]));
  const problems: string[] = [];
  for (const entry of ledger.entries) {
    const retired = order(entry.slice) <= current;
    if (entry.file && entry.text) {
      const present = readFileSync(join(root, entry.file), "utf8").includes(entry.text);
      if (present === retired)
        problems.push(
          `${entry.file}: "${entry.text}" ${retired ? "still present" : "already gone; move the entry"}`,
        );
      continue;
    }
    if (entry.path && existsSync(join(root, entry.path)) === retired)
      problems.push(
        `${entry.path} ${retired ? `still exists after ${entry.slice}` : `is gone before ${entry.slice}; move the entry`}`,
      );
    if (!retired) continue;
    const name = needle(entry)!;
    const allowed = new Set((entry.allowedReferences ?? []).map((reference) => reference.file));
    for (const [file, body] of text)
      if (body.includes(name) && !allowed.has(file))
        problems.push(`${file} references retired ${name}`);
  }
  expect(problems).toEqual([]);
}, 60_000);
