// The retirement ledger check (design: Retirement ledger). An entry at or before the current slice
// must be gone from disk, name replacement rows that exist, and have no live references outside its
// allowed ones. A later entry must still exist, so the ledger cannot go stale.
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { declaredRows } from "./ids.ts";

interface Allowed {
  readonly file: string;
  readonly reason: string;
  readonly until: string;
}
interface Entry {
  readonly path?: string;
  /** Entry-specific literal matchers for references (import names, package keys). */
  readonly references?: readonly string[];
  readonly symbol?: string;
  readonly file?: string;
  readonly text?: string;
  readonly slice: string;
  readonly replacement?: readonly string[];
  readonly reason?: string;
  readonly allowedReferences?: readonly Allowed[];
}
/** Rows that run in another repository against a server this suite launches. */
interface External {
  readonly group: string;
  readonly owner: string;
  readonly rows: readonly string[];
  readonly command: string;
  readonly inputs: {
    readonly endpoint: string;
    readonly tokenSecret: string;
    readonly policy: string;
  };
  readonly requiredFor: readonly string[];
}
interface Ledger {
  readonly currentSlice: string;
  readonly slices: readonly string[];
  readonly entries: readonly Entry[];
  readonly external: readonly External[];
}

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  cwd: import.meta.dir,
  encoding: "utf8",
}).trim();
const ledgerPath = "packages/waffle-relay/conformance/retired.json";
/** This check's own file: its synthetic literals are not references. */
const selfPath = "packages/waffle-relay/conformance/meta/ledger.test.ts";
const ledger: Ledger = JSON.parse(readFileSync(join(root, ledgerPath), "utf8"));
const order = (slice: string) => ledger.slices.indexOf(slice);
const current = order(ledger.currentSlice);

const SCANNED =
  /\.(ts|tsx|mts|cts|js|mjs|cjs|json|lock|ya?ml|md|astro|sh|toml|service)$|(^|\/)Dockerfile$/;
// Lockfiles stay in scope: the addon entry retires their package keys too.
const UNSCANNED = [/^plans\//, /\/plans\//, /^\.internal\//, /CHANGELOG\.md$/];

/** Live files: tracked and new, minus the ledger, this check, plans, working notes and history. */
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
    .filter((file) => file && file !== ledgerPath && file !== selfPath && SCANNED.test(file))
    .filter(
      (file) => !UNSCANNED.some((pattern) => pattern.test(file)) && existsSync(join(root, file)),
    );
}

/**
 * Literal strings that reference an entry: its repository path and package-relative path, the
 * symbol, plus any entry-specific matchers. Never a bare file stem, which would match unrelated
 * names such as `client` or `server`.
 */
export function needles(entry: Entry): string[] {
  const own = entry.references ?? [];
  if (entry.symbol) return [entry.symbol].concat(own);
  if (!entry.path) return own.slice();
  const relative = /^packages\/[^/]+\/(.+)$/.exec(entry.path)?.[1];
  return [entry.path].concat(relative ? [relative] : [], own);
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
      expect(rows.has(id), `${label}: row ${id} does not exist`).toBe(true);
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

test("external groups name an owner, a command, their inputs and the gates they block", () => {
  const rows = declaredRows();
  expect(ledger.external.length).toBeGreaterThan(0);
  for (const group of ledger.external) {
    expect(group.owner, group.group).toMatch(/^[\w-]+\/[\w-]+$/);
    expect(group.owner, `${group.group} runs outside Waffle`).not.toBe("ShaulLavo/waffle");
    // The driver runs the server under test from the command after `--`.
    expect(Object.keys(group.inputs), group.group).toContain("--");
    for (const [flag, input] of Object.entries(group.inputs)) {
      expect(input.length, `${group.group} ${flag}`).toBeGreaterThan(0);
      expect(group.command.split(" "), `${group.group} command takes ${flag}`).toContain(flag);
    }
    expect(group.requiredFor.length, group.group).toBeGreaterThan(0);
    for (const slice of group.requiredFor) expect(order(slice), slice).toBeGreaterThanOrEqual(0);
    expect(group.rows.length, group.group).toBeGreaterThan(0);
    // External rows are not Waffle rows: one ID, one owner.
    for (const id of group.rows) expect(rows.has(id), `${id} is also declared here`).toBe(false);
  }
});

/**
 * Ledger problems for `entries` at slice index `currentIndex`, over `text` (live file bodies). Pure,
 * so the meta test can prove it on a synthetic ledger and file set.
 */
export function audit(
  entries: readonly Entry[],
  currentIndex: number,
  text: ReadonlyMap<string, string>,
  exists: (path: string) => boolean,
): string[] {
  const problems: string[] = [];
  const bodies = Array.from(text.values());
  for (const entry of entries) {
    const retired = order(entry.slice) <= currentIndex;
    if (entry.file && entry.text) {
      const present = (text.get(entry.file) ?? "").includes(entry.text);
      if (present === retired)
        problems.push(
          `${entry.file}: "${entry.text}" ${retired ? "still present" : "already gone; move the entry"}`,
        );
      continue;
    }
    if (entry.path && exists(entry.path) === retired)
      problems.push(
        `${entry.path} ${retired ? `still exists after ${entry.slice}` : `is gone before ${entry.slice}; move the entry`}`,
      );
    if (!retired) {
      // A pending entry's own matchers must hit something today, or they would prove nothing.
      const idle = (entry.references ?? []).filter(
        (name) => !bodies.some((body) => body.includes(name)),
      );
      for (const name of idle)
        problems.push(`matcher ${name} for pending ${entry.path ?? entry.symbol} matches nothing`);
      continue;
    }
    const allowed = new Set((entry.allowedReferences ?? []).map((reference) => reference.file));
    const live = Array.from(text).filter(([file]) => !allowed.has(file));
    for (const name of needles(entry))
      problems.push(
        ...live
          .filter(([, body]) => body.includes(name))
          .map(([file]) => `${file} references retired ${name}`),
      );
  }
  return problems;
}

test("retired entries are gone and unreferenced; pending entries still exist", () => {
  const text = new Map(liveFiles().map((file) => [file, readFileSync(join(root, file), "utf8")]));
  expect(audit(ledger.entries, current, text, (path) => existsSync(join(root, path)))).toEqual([]);
}, 60_000);

test("matchers are exact, lockfiles are scanned, and the check never scans itself", () => {
  // Synthetic entries and files: nothing here names a real retirement, so this test stays valid
  // after every slice.
  expect(needles({ path: "packages/example/src/gone.ts", slice: "S1" })).toEqual([
    "packages/example/src/gone.ts",
    "src/gone.ts",
  ]);
  const addon = {
    symbol: "@example/retired-addon",
    slice: ledger.slices[0]!,
    reason: "synthetic",
    references: ['"@example/retired-addon@'],
  };
  const files = new Map([
    ["bun.lock", '"@example/retired-addon": ["@example/retired-addon@1.0.0", "", {}, "sha512-x"],'],
    ["README.md", "an unrelated client and server"],
  ]);
  const found = audit([addon], order(addon.slice), files, () => false);
  expect(found).toContain('bun.lock references retired "@example/retired-addon@');
  expect(found.some((problem) => problem.startsWith("README.md"))).toBe(false);
  const live = liveFiles();
  expect(live).toContain("bun.lock");
  expect(live).not.toContain(selfPath);
});
