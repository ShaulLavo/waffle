// The retirement ledger check (design: Retirement ledger). An entry at or before the current slice
// must be gone from disk, name replacement rows that exist, and have no live references outside its
// allowed ones. A later entry must still exist, so the ledger cannot go stale.
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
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
  /** Names the package exports from this entry: any whole-identifier use is a reference. */
  readonly exports?: readonly string[];
  readonly file?: string;
  readonly text?: string;
  /** Retired command names owned by the package manifest in `file`. */
  readonly packageScript?: string;
  readonly packageBin?: string;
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
// Lockfiles stay in scope: the addon entry retires their package keys too. ADRs, like changelogs,
// are history: they keep naming what was decided away.
const UNSCANNED = [/^plans\//, /\/plans\//, /^\.internal\//, /CHANGELOG\.md$/, /^docs\/adr\//];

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
  return [entry.path].concat(relative?.includes("/") ? [relative] : [], own);
}

function literalScope(entry: Entry, name: string): string {
  if (!entry.path || name === entry.path || entry.references?.includes(name)) return "";
  return /^packages\/[^/]+\//.exec(entry.path)?.[0] ?? "";
}

const regexpLiteral = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function qualifiedCommand(entry: Entry): RegExp | undefined {
  if (entry.packageBin) {
    const bin = regexpLiteral(entry.packageBin);
    return new RegExp(
      `\\b(?:(?:bunx|npx|bun\\s+x|npm\\s+exec(?:\\s+--)?)\\s+["']?${bin}(?=$|[\\s"'\\x60;&|])|node_modules/\\.bin/${bin}(?=$|[\\s\\x60;&|]))`,
      "m",
    );
  }
  const scope = entry.path ? literalScope(entry, "") : dirname(entry.file ?? "");
  const member = entry.packageScript ?? entry.path?.slice(scope.length);
  if (!scope.startsWith("packages/") || !member) return;
  const cwd = regexpLiteral(scope.replace(/\/$/, ""));
  const name = regexpLiteral(member);
  return new RegExp(
    `\\b(?:bun\\s+(?:run\\s+)?--cwd|npm\\s+--prefix)(?:=|\\s+)["']?(?:\\./)?${cwd}/?["']?\\s+(?:run\\s+)?["']?(?:\\./)?${name}(?=$|[\\s"'\\x60;&|])`,
    "m",
  );
}

function commandFindings(entry: Entry, text: ReadonlyMap<string, string>): string[] {
  const command = qualifiedCommand(entry);
  if (!command) return [];
  const name = entry.packageScript ?? entry.packageBin ?? entry.path;
  return Array.from(text)
    .filter(([, body]) => command.test(body))
    .map(([file]) => `${file} invokes retired command ${name}`);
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

const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+)["']/g;
/** A module path without its source or output extension: src/client.ts and src/client.js agree. */
const moduleKey = (path: string) => path.replace(CODE, "");

/**
 * Relative import, export and require specifiers in a code file, each resolved against that file
 * to a repository path without extension. `./client.js` in packages/x/src/index.ts is
 * packages/x/src/client.
 */
export function relativeImports(file: string, body: string): { spec: string; key: string }[] {
  if (!CODE.test(file)) return [];
  return Array.from(body.matchAll(SPECIFIER), (match) => ({
    spec: match[1]!,
    key: moduleKey(posix.normalize(posix.join(dirname(file), match[1]!))),
  }));
}

/** Live files whose relative specifiers resolve to `path`, directly or as its directory index. */
function importsOf(path: string, live: readonly (readonly [string, string])[]): string[] {
  const key = moduleKey(path);
  return live.flatMap(([file, body]) =>
    relativeImports(file, body)
      .filter((found) => found.key === key || `${found.key}/index` === key)
      .map((found) => `${file} imports retired ${path} as ${found.spec}`),
  );
}

/** Whether `name` appears in `body` as a whole identifier (RelayError, never RelayConnectError). */
const usesIdentifier = (body: string, name: string) =>
  new RegExp(`(?<![\\w$])${name.replace(/[$]/g, "\\$")}(?![\\w$])`).test(body);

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
    if (retired) problems.push(...commandFindings(entry, text));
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
      const idle = (entry.references ?? [])
        .filter((name) => !bodies.some((body) => body.includes(name)))
        .concat(
          (entry.exports ?? []).filter(
            (name) => !bodies.some((body) => usesIdentifier(body, name)),
          ),
        );
      for (const name of idle)
        problems.push(`matcher ${name} for pending ${entry.path ?? entry.symbol} matches nothing`);
      continue;
    }
    const allowed = new Set((entry.allowedReferences ?? []).map((reference) => reference.file));
    const live = Array.from(text).filter(([file]) => !allowed.has(file));
    for (const name of needles(entry)) {
      const scope = literalScope(entry, name);
      problems.push(
        ...live
          .filter(([file, body]) => file.startsWith(scope) && body.includes(name))
          .map(([file]) => `${file} references retired ${name}`),
      );
    }
    for (const name of entry.exports ?? [])
      problems.push(
        ...live
          .filter(([, body]) => usesIdentifier(body, name))
          .map(([file]) => `${file} uses retired export ${name}`),
      );
    if (entry.path) problems.push(...importsOf(entry.path, live));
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
  expect(needles({ path: "packages/example/container", slice: "S1" })).toEqual([
    "packages/example/container",
  ]);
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

test("retired exports and relative imports of a retired file are references", () => {
  // Synthetic files: a stale same-package re-export, a test reaching up a directory, an import of
  // the retired export from the package root, and near misses that must not match.
  const gone = {
    path: "packages/example/src/gone.ts",
    slice: ledger.slices[0]!,
    reason: "synthetic",
    exports: ["createGone"],
  };
  const files = new Map([
    ["packages/example/src/index.ts", 'export { createGone } from "./gone.js";\n'],
    ["packages/example/tests/gone.test.ts", 'import "../src/gone.ts";\n'],
    ["packages/app/main.ts", 'import { createGone } from "@example/pkg";\n'],
    [
      "packages/example/src/kept.ts",
      'import { x } from "./gone-not.ts";\nconst createGoneLater = x;\nexport { x as y } from "../src/kept-gone.js";\n',
    ],
  ]);
  const found = audit([gone], order(gone.slice), files, () => false);
  expect(found.toSorted()).toEqual(
    [
      "packages/app/main.ts uses retired export createGone",
      "packages/example/src/index.ts imports retired packages/example/src/gone.ts as ./gone.js",
      "packages/example/src/index.ts uses retired export createGone",
      "packages/example/tests/gone.test.ts imports retired packages/example/src/gone.ts as ../src/gone.ts",
      // The package-relative literal matcher also sees this one.
      "packages/example/tests/gone.test.ts references retired src/gone.ts",
    ].toSorted(),
  );
  // A pending entry's export must be in use today, or its matcher proves nothing.
  const pending = { ...gone, slice: ledger.slices.at(-1)! };
  expect(audit([pending], order(ledger.slices[0]!), new Map(), () => true)).toEqual([
    "matcher createGone for pending packages/example/src/gone.ts matches nothing",
  ]);
});

test("qualified commands are checked in docs and workflows throughout the repo", () => {
  const manifest = "packages/example/package.json";
  const entries = [
    { path: "packages/example/scripts/retired.ts", slice: "S7", reason: "synthetic" },
    { file: manifest, text: '"test:retired"', packageScript: "test:retired", slice: "S7" },
    { file: manifest, text: '"bin":', packageBin: "example", slice: "S7" },
  ];
  const files = new Map([
    ["docs/setup.md", 'bun --cwd "./packages/example/" scripts/retired.ts'],
    [".github/workflows/test.yml", "run: bun run --cwd packages/example test:retired"],
    ["docs/npm.md", "npx example serve"],
    ["scripts/other.sh", "bun run --cwd packages/other test:retired"],
    ["docs/native.md", "example serve"],
    ["tests/install.ts", 'existsSync("node_modules/.bin/example")'],
  ]);
  expect(audit(entries, current, files, () => false)).toEqual([
    "docs/setup.md invokes retired command packages/example/scripts/retired.ts",
    ".github/workflows/test.yml invokes retired command test:retired",
    "docs/npm.md invokes retired command example",
  ]);
});
