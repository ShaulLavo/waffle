import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Breakdowns } from "./codequality-breakdown.ts";
import type { ChangeSummary } from "./codequality-changes.ts";
import type { Report } from "./codequality-report.ts";

const cli = join(import.meta.dirname, "codequality.ts");
const analyzer = process.env.CCCC || "cccc";
const configuration = 'languages = ["es", "rust", "go"]\nexclude = ["ignored/**"]\n';
const simpleSource = "export function score(value: number): number { return value; }\n";
const branchingSource =
  "export function score(value: number): number { if (value < 0) return 0; return value; }\n";

interface Comparison {
  current: Report;
  base: Report;
  mergeBase: string;
  changes: ChangeSummary;
  sources: { repositoryUrl?: string; baseRevision: string; currentRevision?: string };
  breakdowns: { current: Breakdowns; base: Breakdowns };
}

function sourceWithBranches(name: string, count: number) {
  const branches = Array.from(
    { length: count },
    (_, index) => `  if (value > ${index}) result += 1;`,
  ).join("\n");
  return `export function ${name}(value: number): number {\n  let result = 0;\n${branches}\n  return result;\n}\n`;
}

function fixture(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "waffle-codequality-test-"));
  try {
    mkdirSync(join(root, "temporary"));
    writeFileSync(join(root, "cccc.toml"), configuration);
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runCli(
  root: string,
  args: string[] = [],
  binary = analyzer,
  temporary = join(root, "temporary"),
) {
  const result = Bun.spawnSync({
    cmd: [process.execPath, cli, "--root", root].concat(args),
    cwd: root,
    env: Object.assign({}, process.env, { CCCC: binary, TMPDIR: temporary }),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  if (result.signalCode) throw new Error(`Code quality fixture terminated: ${result.signalCode}`);
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function git(root: string, args: string[]) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
    env: Object.assign({}, process.env, {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    }),
  });
}

function commitFixture(root: string) {
  git(root, ["init", "-q"]);
  git(root, ["add", "."]);
  git(root, [
    "-c",
    "user.name=Code quality fixture",
    "-c",
    "user.email=codequality@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-qm",
    "Fixture base",
  ]);
  return git(root, ["rev-parse", "HEAD"]).trim();
}

function repositoryState(root: string) {
  const metadata = join(root, ".git", "worktrees");
  return {
    status: git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
    worktrees: git(root, ["worktree", "list", "--porcelain"]),
    metadata: existsSync(metadata) ? readdirSync(metadata).sort() : [],
    temporary: readdirSync(join(root, "temporary")).sort(),
  };
}

test("CLI analyzes actual TypeScript, Rust and Go and excludes broken upstream source", () => {
  fixture((root) => {
    writeFileSync(join(root, "example.ts"), simpleSource);
    writeFileSync(join(root, "example.rs"), "fn rust_value(value: i32) -> i32 { value }\n");
    writeFileSync(
      join(root, "example.go"),
      "package example\nfunc GoValue(value int) int { return value }\n",
    );
    mkdirSync(join(root, "ignored"));
    writeFileSync(join(root, "ignored", "broken.ts"), "export function broken(: {\n");

    const result = runCli(root, ["--json"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const report: Report = JSON.parse(result.stdout);
    expect(report.summary.file_count).toBe(3);
    expect(report.summary.function_count).toBe(3);
    expect(report.summary.parse_error_count).toBe(0);
    expect(report.files.map((file) => basename(file.path)).sort()).toEqual([
      "example.go",
      "example.rs",
      "example.ts",
    ]);
    expect(report.files.map((file) => file.functions[0]?.name).sort()).toEqual([
      "GoValue",
      "rust_value",
      "score",
    ]);
  });
});

test("CLI reports complexity above thirty without introducing a score gate", () => {
  fixture((root) => {
    const branches = Array.from(
      { length: 40 },
      (_, index) => `if (value > ${index}) result += 1;`,
    ).join("\n");
    writeFileSync(
      join(root, "complex.ts"),
      `export function complex(value: number): number {\nlet result = 0;\n${branches}\nreturn result;\n}\n`,
    );

    const result = runCli(root, ["--json"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const report: Report = JSON.parse(result.stdout);
    expect(report.summary.function_count).toBe(1);
    expect(report.summary.cognitive.max).toBeGreaterThan(30);
    expect(report.summary.cyclomatic.max).toBeGreaterThan(30);
  });
});

test("CLI rejects an empty analysis without publishing a scorecard", () => {
  fixture((root) => {
    const result = runCli(root, ["--json"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("no matching files found");
  });
});

test("CLI rejects malformed owned source without publishing a partial report", () => {
  fixture((root) => {
    writeFileSync(join(root, "valid.ts"), simpleSource);
    writeFileSync(join(root, "broken.ts"), "export function broken(: {\n");
    const result = runCli(root, ["--json"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("parse errors");
  });
});

test("CLI reports a missing analyzer instead of publishing an empty result", () => {
  fixture((root) => {
    writeFileSync(join(root, "example.ts"), simpleSource);
    const result = runCli(root, ["--json"], join(root, "missing-cccc"));
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("requires cccc 1.9.1");
  });
});

test("CLI compares both revisions with current configuration and removes its worktree", () => {
  fixture((root) => {
    writeFileSync(join(root, "cccc.toml"), "invalid = [\n");
    writeFileSync(join(root, "example.ts"), simpleSource);
    const base = commitFixture(root);
    writeFileSync(join(root, "cccc.toml"), configuration);
    writeFileSync(join(root, "example.ts"), branchingSource);
    const before = repositoryState(root);

    const result = runCli(root, ["--base", base, "--json"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const comparison: { current: Report; base: Report; mergeBase: string } = JSON.parse(
      result.stdout,
    );
    expect(comparison.mergeBase).toBe(base);
    expect(comparison.base.summary.cognitive.sum).toBe(0);
    expect(comparison.current.summary.cognitive.sum).toBe(1);
    expect(comparison.base.summary.function_count).toBe(1);
    expect(comparison.current.summary.function_count).toBe(1);
    expect(repositoryState(root)).toEqual(before);
  });
});

test("CLI removes its comparison worktree when TMPDIR contains a newline", () => {
  fixture((root) => {
    writeFileSync(join(root, "example.ts"), simpleSource);
    const base = commitFixture(root);
    const temporary = join(root, "temporary", "line\nbreak");
    mkdirSync(temporary);

    const result = runCli(root, ["--base", base, "--json"], analyzer, temporary);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(git(root, ["worktree", "list", "--porcelain", "-z"]).split("\0")).toContain(
      `worktree ${root}`,
    );
    expect(existsSync(join(root, ".git", "worktrees"))).toBe(false);
    expect(readdirSync(temporary)).toEqual([]);
  });
});

test("CLI leads with a 3 to 25 regression hidden below unchanged maximum, P95 and top twenty", () => {
  fixture((root) => {
    const path = "src/score #?[named].ts";
    mkdirSync(join(root, "src"));
    writeFileSync(
      join(root, "unchanged.ts"),
      Array.from({ length: 21 }, (_, index) => sourceWithBranches(`hotspot${index}`, 40)).join(
        "\n",
      ),
    );
    writeFileSync(join(root, path), sourceWithBranches("hiddenRegression", 3));
    const base = commitFixture(root);
    git(root, ["remote", "add", "origin", "git@github.com:quality-fixture/fixture.git"]);
    writeFileSync(join(root, path), sourceWithBranches("hiddenRegression", 25));
    const head = commitFixture(root);
    const before = repositoryState(root);

    const result = runCli(root, ["--base", base, "--json"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const comparison: Comparison = JSON.parse(result.stdout);
    expect(comparison.base.summary.cognitive.max).toBe(40);
    expect(comparison.current.summary.cognitive.max).toBe(40);
    expect(comparison.base.summary.cognitive.p95).toBe(40);
    expect(comparison.current.summary.cognitive.p95).toBe(40);
    expect(comparison.changes.files).toEqual([
      {
        path,
        status: "modified",
        baseMeasured: true,
        currentMeasured: true,
        baseFunctions: 1,
        currentFunctions: 1,
      },
    ]);
    expect(comparison.changes.matched).toHaveLength(1);
    expect(comparison.changes.matched[0]).toMatchObject({
      before: { name: "hiddenRegression", cognitive: 3, cyclomatic: 4 },
      after: { name: "hiddenRegression", cognitive: 25, cyclomatic: 26 },
      evidence: "unchanged-declaration-line",
    });
    expect(comparison.changes.currentOnly).toEqual([]);
    expect(comparison.changes.baseOnly).toEqual([]);
    expect(comparison.sources).toEqual({
      repositoryUrl: "https://github.com/quality-fixture/fixture",
      baseRevision: base,
      currentRevision: head,
    });

    const markdown = runCli(root, ["--base", base]);
    expect(markdown.exitCode).toBe(0);
    expect(markdown.stderr).toBe("");
    expect(markdown.stdout.match(/^## .+$/gm)?.[0]).toBe("## Functions in changed files");
    expect(markdown.stdout).toContain("3 → 25 (+22)");
    expect(markdown.stdout).toContain("4 → 26 (+22)");
    const projectContext = markdown.stdout.indexOf("| Maximum cognitive");
    expect(projectContext).toBeGreaterThan(markdown.stdout.indexOf("hiddenRegression"));
    expect(markdown.stdout.slice(projectContext)).not.toContain("hiddenRegression");
    const sourcePath = "src/score%20%23%3F%5Bnamed%5D.ts#L1";
    expect(markdown.stdout).toContain(
      `https://github.com/quality-fixture/fixture/blob/${base}/${sourcePath}`,
    );
    expect(markdown.stdout).toContain(
      `https://github.com/quality-fixture/fixture/blob/${head}/${sourcePath}`,
    );
    expect(repositoryState(root)).toEqual(before);

    writeFileSync(join(root, path), sourceWithBranches("hiddenRegression", 26));
    const dirtyBefore = repositoryState(root);
    const dirty = runCli(root, ["--base", base]);
    expect(dirty.exitCode).toBe(0);
    expect(dirty.stderr).toBe("");
    expect(dirty.stdout).toContain("3 → 26 (+23)");
    expect(dirty.stdout.toLowerCase()).toContain("working tree");
    expect(dirty.stdout).not.toContain(`/blob/${head}/`);
    expect(dirty.stdout).toContain(`/blob/${base}/${sourcePath}`);
    expect(repositoryState(root)).toEqual(dirtyBefore);
  });
});

test("CLI includes staged, unstaged and untracked source without treating movement as improvement", () => {
  fixture((root) => {
    for (const name of ["staged", "unstaged", "both"]) {
      writeFileSync(join(root, `${name}.ts`), sourceWithBranches(name, 0));
    }
    writeFileSync(join(root, "removed.ts"), sourceWithBranches("removed", 2));
    writeFileSync(join(root, "old-name.ts"), sourceWithBranches("moved", 1));
    writeFileSync(join(root, "renamed-function.ts"), sourceWithBranches("beforeRename", 3));
    const base = commitFixture(root);
    git(root, ["remote", "add", "origin", "https://github.com/quality-fixture/fixture.git"]);
    writeFileSync(join(root, "staged.ts"), sourceWithBranches("staged", 1));
    git(root, ["add", "staged.ts"]);
    writeFileSync(join(root, "unstaged.ts"), sourceWithBranches("unstaged", 2));
    writeFileSync(join(root, "both.ts"), sourceWithBranches("both", 1));
    git(root, ["add", "both.ts"]);
    writeFileSync(join(root, "both.ts"), sourceWithBranches("both", 3));
    rmSync(join(root, "removed.ts"));
    git(root, ["mv", "old-name.ts", "new-name.ts"]);
    writeFileSync(join(root, "renamed-function.ts"), sourceWithBranches("afterRename", 1));
    writeFileSync(join(root, "staged-add.ts"), sourceWithBranches("added", 4));
    git(root, ["add", "staged-add.ts"]);
    mkdirSync(join(root, "tests"));
    writeFileSync(join(root, "tests", "untracked.test.ts"), sourceWithBranches("testValue", 2));
    mkdirSync(join(root, "tools"));
    writeFileSync(
      join(root, "tools", "untracked.go"),
      "package main\nfunc GoValue() int { return 1 }\n",
    );
    writeFileSync(join(root, "untracked.rs"), "fn rust_value() -> i32 { 1 }\n");
    const before = repositoryState(root);

    const result = runCli(root, ["--base", base, "--json"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const comparison: Comparison = JSON.parse(result.stdout);
    expect(
      Object.fromEntries(comparison.changes.files.map((file) => [file.path, file.status])),
    ).toEqual({
      "both.ts": "modified",
      "new-name.ts": "added",
      "old-name.ts": "deleted",
      "removed.ts": "deleted",
      "renamed-function.ts": "modified",
      "staged-add.ts": "added",
      "staged.ts": "modified",
      "tests/untracked.test.ts": "untracked",
      "tools/untracked.go": "untracked",
      "unstaged.ts": "modified",
      "untracked.rs": "untracked",
    });
    expect(comparison.changes.files).toHaveLength(11);
    expect(
      Object.fromEntries(
        comparison.changes.matched.map(({ after }) => [after.name, after.cognitive]),
      ),
    ).toEqual({ staged: 1, unstaged: 2, both: 3 });
    expect(comparison.changes.matched.every(({ before: entry }) => entry.cognitive === 0)).toBe(
      true,
    );
    expect(comparison.changes.currentOnly.map(({ entry }) => entry.name).sort()).toEqual([
      "GoValue",
      "added",
      "afterRename",
      "moved",
      "rust_value",
      "testValue",
    ]);
    expect(comparison.changes.baseOnly.map(({ entry }) => entry.name).sort()).toEqual([
      "beforeRename",
      "moved",
      "removed",
    ]);
    expect(comparison.sources.repositoryUrl).toBe("https://github.com/quality-fixture/fixture");
    expect(comparison.sources.baseRevision).toBe(base);
    expect(comparison.sources.currentRevision).toBeUndefined();
    expect(comparison.breakdowns.current.areas.map(({ label }) => label).sort()).toEqual([
      "production",
      "tests",
      "tooling",
    ]);
    expect(comparison.breakdowns.current.languages.map(({ label }) => label).sort()).toEqual([
      "Go",
      "Rust",
      "TypeScript",
    ]);
    for (const groups of [
      comparison.breakdowns.current.areas,
      comparison.breakdowns.current.languages,
      comparison.breakdowns.current.modules,
    ]) {
      expect(groups.reduce((total, group) => total + group.fileCount, 0)).toBe(
        comparison.current.summary.file_count,
      );
      expect(groups.reduce((total, group) => total + group.functionCount, 0)).toBe(
        comparison.current.summary.function_count,
      );
    }
    expect(repositoryState(root)).toEqual(before);
  });
});

function reasons(entries: ChangeSummary["currentOnly"], path: string) {
  return entries.filter((item) => item.entry.path === path).map((item) => item.reason);
}

test("CLI keeps real additions and removals apart when Git preserves only a declaration line", () => {
  fixture((root) => {
    const lines = (...source: string[]) => `${source.join("\n")}\n`;
    writeFileSync(
      join(root, "classes.ts"),
      lines(
        "export class FileReader {",
        "  constructor(path: string) {",
        "    if (path) this.path = path;",
        "  }",
        '  path = "";',
        "}",
        "export class Keep {",
        "  constructor() {}",
        "}",
      ),
    );
    writeFileSync(
      join(root, "scopes.ts"),
      lines(
        "export function parent() {",
        "function evaluate(",
        "  path: string,",
        "): number {",
        "  return path ? path.length : 0;",
        "}",
        "return evaluate;",
        "}",
      ),
    );
    // Git puts the removed and the added constructor in one hunk; cccc omits both classes.
    writeFileSync(
      join(root, "adjacent.ts"),
      lines(
        "export class FileReader {",
        '  path = "";',
        "  constructor(path: string) {",
        "    if (path) this.path = path;",
        "  } }",
        "export class SocketWriter {",
        "  port = 0;",
        "}",
      ),
    );
    const base = commitFixture(root);
    writeFileSync(
      join(root, "adjacent.ts"),
      lines(
        "export class FileReader {",
        '  path = ""; }',
        "export class SocketWriter extends EventTarget {",
        "  constructor(port: number) {",
        "    super();",
        "  }",
        "  port = 0;",
        "}",
      ),
    );
    writeFileSync(
      join(root, "classes.ts"),
      lines(
        "export class FileReader {",
        '  path = "";',
        "}",
        "export class Keep {",
        "  constructor() {}",
        "}",
        "export class SocketWriter {",
        "  constructor(port: number) {}",
        "}",
      ),
    );
    writeFileSync(
      join(root, "scopes.ts"),
      lines(
        "export function parent() {",
        "function sibling() {",
        "function evaluate(",
        "  port: number,",
        "): number {",
        "  return port;",
        "}",
        "return evaluate;",
        "}",
        "return sibling;",
        "}",
      ),
    );

    const result = runCli(root, ["--base", base, "--json"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const { changes }: Comparison = JSON.parse(result.stdout);
    const rows = (entries: ChangeSummary["currentOnly"]) =>
      entries.map(({ entry, reason }) => [entry.path, entry.name, entry.line, reason]);
    expect(
      changes.matched.map(({ before, after }) => [
        before.path,
        before.name,
        before.line,
        after.line,
      ]),
    ).toEqual([
      ["classes.ts", "constructor", 8, 5],
      ["scopes.ts", "parent", 1, 1],
    ]);
    expect(rows(changes.baseOnly)).toEqual([
      ["adjacent.ts", "constructor", 3, "changed-declaration"],
      ["classes.ts", "constructor", 2, "no-counterpart"],
      ["scopes.ts", "evaluate", 2, "no-counterpart"],
    ]);
    expect(rows(changes.currentOnly)).toEqual([
      ["adjacent.ts", "constructor", 4, "changed-declaration"],
      ["classes.ts", "constructor", 8, "no-counterpart"],
      ["scopes.ts", "sibling", 2, "no-counterpart"],
      ["scopes.ts", "evaluate", 3, "unmatched-parent"],
    ]);
  });
});

test("CLI does not pair a repeated method name that Git keeps while it moves to another class", () => {
  fixture((root) => {
    const write = (name: string, source: readonly string[]) =>
      writeFileSync(join(root, name), `${source.join("\n")}\n`);
    const method = ["  run() {", "    return 1;", "  }", "}"];
    const directoryReader = ["export class DirectoryReader {", "  run() {", "    return 2;"].concat(
      "  }",
      "}",
    );
    const fileReader = ["export class FileReader {", '  path = "";', "  size = 0;"];
    write("owners.ts", fileReader.concat(method, directoryReader));
    // A header edit keeps each class name, so the constructors keep their owners.
    const writer = ["export class Writer {", "  constructor() {}", "}"];
    write("headers.ts", ["export class Reader {", "  constructor() {}", "}"].concat(writer));
    const base = commitFixture(root);
    const socketWriter = ["}", "export class SocketWriter {", "  port = 0;", "  open = false;"];
    write("owners.ts", fileReader.concat(socketWriter, method, directoryReader));
    write(
      "headers.ts",
      ["export class Reader extends EventTarget {", "  constructor() {}", "}"].concat(writer),
    );
    const patch = git(root, ["diff", "--unified=0", base, "--", "owners.ts"]);
    // Git keeps the moved method's lines and reports only the inserted class boundary.
    expect(patch).toContain("@@ -3,0 +4,4 @@");
    expect(patch.split("\n").filter((line) => /^[-+](?![-+]{2} )/.test(line))).toEqual([
      "+}",
      "+export class SocketWriter {",
      "+  port = 0;",
      "+  open = false;",
    ]);

    const result = runCli(root, ["--base", base, "--json"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const { changes }: Comparison = JSON.parse(result.stdout);
    const rows = (entries: ChangeSummary["currentOnly"]) =>
      entries.map(({ entry, reason }) => [entry.path, entry.name, entry.line, reason]);
    expect(
      changes.matched.map(({ before, after }) => [
        before.path,
        before.name,
        before.line,
        after.line,
      ]),
    ).toEqual([
      ["headers.ts", "constructor", 2, 2],
      ["headers.ts", "constructor", 5, 5],
      ["owners.ts", "run", 9, 13],
    ]);
    expect(rows(changes.baseOnly)).toEqual([["owners.ts", "run", 4, "unmatched-owner"]]);
    expect(rows(changes.currentOnly)).toEqual([["owners.ts", "run", 8, "unmatched-owner"]]);
  });
});

/** Compare one edited file through real Git and cccc, as name and line rows. */
function changeRows(root: string, base: string) {
  const result = runCli(root, ["--base", base, "--json"]);
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe("");
  const { changes }: Comparison = JSON.parse(result.stdout);
  const rows = (entries: ChangeSummary["currentOnly"]) =>
    entries.map(({ entry, reason }) => [entry.name, entry.line, reason]);
  return {
    matched: changes.matched.map(({ before, after }) => [before.name, before.line, after.line]),
    baseOnly: rows(changes.baseOnly),
    currentOnly: rows(changes.currentOnly),
  };
}

function writeLines(root: string, name: string, source: readonly string[]) {
  writeFileSync(join(root, name), `${source.join("\n")}\n`);
}

const movedOwner = (lines: number[]) => ({
  matched: [],
  baseOnly: lines.map((line) => ["run", line, "unmatched-owner"]),
  currentOnly: lines.map((line) => ["run", line, "unmatched-owner"]),
});

test("CLI does not pair members of objects that swap names above an unchanged opening brace", () => {
  fixture((root) => {
    const body = (value: number) => [
      "  {",
      "    run() {",
      `      return ${value};`,
      "    },",
      "  };",
    ];
    const objects = (first: string, second: string) =>
      [`export const ${first} =`].concat(body(1), `export const ${second} =`, body(2));
    writeLines(root, "objects.ts", objects("first", "second"));
    const base = commitFixture(root);
    writeLines(root, "objects.ts", objects("second", "first"));
    expect(changeRows(root, base)).toEqual(movedOwner([3, 9]));
  });
});

for (const wrapper of ["satisfies Handler", "as const"]) {
  test(`CLI does not pair members of objects that swap names above an unchanged \`} ${wrapper}\``, () => {
    fixture((root) => {
      const body = (value: number) => [
        "  {",
        "    run() {",
        `      return ${value};`,
        "    },",
        `  } ${wrapper};`,
      ];
      const objects = (first: string, second: string) =>
        [`export const ${first} =`].concat(body(1), `export const ${second} =`, body(2));
      writeLines(root, "objects.ts", objects("reader", "writer"));
      const base = commitFixture(root);
      writeLines(root, "objects.ts", objects("writer", "reader"));
      expect(changeRows(root, base)).toEqual(movedOwner([3, 9]));
    });
  });
}

test("CLI pairs wrapped assigned functions only while their assignment target keeps its text", () => {
  fixture((root) => {
    const assignments = (first: string) => [
      "export function A() {}",
      "export function B() {}",
      `${first}.prototype.run =`,
      "  function run() { return 1; } as Run;",
      "B.prototype.run =",
      "  (function run() { return 2; })!;",
    ];
    writeLines(root, "prototypes.ts", assignments("A"));
    const base = commitFixture(root);
    writeLines(root, "prototypes.ts", assignments("C"));
    expect(changeRows(root, base)).toEqual({
      matched: [
        ["A", 1, 1],
        ["B", 2, 2],
        ["run", 6, 6],
      ],
      baseOnly: [["run", 4, "unmatched-owner"]],
      currentOnly: [["run", 4, "unmatched-owner"]],
    });
  });
});

test("CLI does not give two reports on one line the owners of the one function parsed there", () => {
  fixture((root) => {
    // cccc reports a method whose name and parameters are split on the parameters' line.
    const objects = (first: string, second: string) => [
      `export const ${first} = {`,
      "  run",
      "  () { return 1; } }; export const other = { run() { return 2; } };",
      `export const ${second} = {`,
      "  run",
      "  () { return 3; } }; export const more = { run() { return 4; } };",
    ];
    writeLines(root, "split.ts", objects("first", "second"));
    const base = commitFixture(root);
    writeLines(root, "split.ts", objects("third", "second"));
    expect(changeRows(root, base)).toEqual(movedOwner([3, 3, 6, 6]));
  });
});

test("CLI counts lines as Git does when source holds a Unicode line separator", () => {
  fixture((root) => {
    const classes = (reader: string) => [
      "// Notes\u2028continued",
      `export class ${reader} {`,
      "  constructor() {}",
      "}",
      "export class Writer {",
      "  constructor() {}",
      "}",
    ];
    writeLines(root, "separators.ts", classes("Reader"));
    const base = commitFixture(root);
    writeLines(root, "separators.ts", classes("Reader extends EventTarget"));
    expect(changeRows(root, base)).toEqual({
      matched: [
        ["constructor", 3, 3],
        ["constructor", 6, 6],
      ],
      baseOnly: [],
      currentOnly: [],
    });
  });
});

test("CLI pairs assigned functions only while their assignment target keeps its text", () => {
  fixture((root) => {
    const assignments = (first: string, wiring: readonly string[]) =>
      [
        "export function A() {}",
        "export function B() {}",
        `${first}.prototype.run =`,
        "  function run() { return 1; };",
        "B.prototype.run =",
        "  function run() { return 2; };",
        "export function wire(worker) {",
      ].concat(wiring, [
        "  worker.onmessage = (event) => event.data;",
        "  worker.onerror = (event) => event.message;",
        "}",
      ]);
    writeLines(root, "prototypes.js", assignments("A", []));
    const base = commitFixture(root);
    writeLines(root, "prototypes.js", assignments("C", ["  worker.start();"]));
    expect(changeRows(root, base)).toEqual({
      matched: [
        ["A", 1, 1],
        ["B", 2, 2],
        ["run", 6, 6],
        ["wire", 7, 7],
        ["<anonymous>", 8, 9],
        ["<anonymous>", 9, 10],
      ],
      baseOnly: [["run", 4, "unmatched-owner"]],
      currentOnly: [["run", 4, "unmatched-owner"]],
    });
  });
});

test("CLI reads base owners from the scanned checkout, not through current attributes", () => {
  fixture((root) => {
    const classes = (reader: string) => [
      `export class ${reader} {`,
      "  constructor() {}",
      "}",
      "export class Writer {",
      "  constructor() {}",
      "}",
    ];
    writeLines(root, "headers.ts", classes("Reader"));
    const base = commitFixture(root);
    // A filter added after the base would shift the base text if applied on read.
    git(root, ["config", "filter.banner.smudge", "echo '// banner'; cat"]);
    writeFileSync(join(root, ".gitattributes"), "headers.ts filter=banner\n");
    writeLines(root, "headers.ts", classes("Reader extends EventTarget"));
    expect(changeRows(root, base)).toEqual({
      matched: [
        ["constructor", 2, 2],
        ["constructor", 5, 5],
      ],
      baseOnly: [],
      currentOnly: [],
    });
  });
});

test("CLI reports a symlink replaced by source as present on both sides without a line map", () => {
  fixture((root) => {
    writeFileSync(join(root, "target.ts"), simpleSource);
    symlinkSync("target.ts", join(root, "linked.ts"));
    const base = commitFixture(root);
    rmSync(join(root, "linked.ts"));
    writeFileSync(join(root, "linked.ts"), branchingSource);

    const result = runCli(root, ["--base", base, "--json"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const comparison: Comparison = JSON.parse(result.stdout);
    const file = comparison.changes.files.find((entry) => entry.path === "linked.ts");
    expect(file?.status).toBe("replaced");
    expect(file?.currentFunctions).toBe(1);
    // The analyzer does not follow the base symlink, so the new function has no counterpart.
    expect(file?.baseMeasured).toBe(false);
    expect(reasons(comparison.changes.currentOnly, "linked.ts")).toEqual(["no-counterpart"]);
  });
});

test("CLI reports a file deleted from the index and recreated as replaced, not deleted", () => {
  fixture((root) => {
    writeFileSync(join(root, "example.ts"), simpleSource);
    const base = commitFixture(root);
    git(root, ["rm", "-q", "--cached", "example.ts"]);
    writeFileSync(join(root, "example.ts"), branchingSource);

    const result = runCli(root, ["--base", base, "--json"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const comparison: Comparison = JSON.parse(result.stdout);
    expect(comparison.changes.files).toContainEqual({
      path: "example.ts",
      status: "replaced",
      baseMeasured: true,
      currentMeasured: true,
      baseFunctions: 1,
      currentFunctions: 1,
    });
    expect(reasons(comparison.changes.baseOnly, "example.ts")).toEqual(["no-line-map"]);
    expect(reasons(comparison.changes.currentOnly, "example.ts")).toEqual(["no-line-map"]);
  });
});

test("CLI distinguishes unmeasured documentation changes and measured type-only source", () => {
  fixture((root) => {
    writeFileSync(join(root, "example.ts"), simpleSource);
    writeFileSync(join(root, "types.ts"), 'export type State = "running";\n');
    writeFileSync(join(root, "README.md"), "Fixture documentation.\n");
    const base = commitFixture(root);
    writeFileSync(join(root, "README.md"), "Updated fixture documentation.\n");

    const documentation = runCli(root, ["--base", base, "--json"]);
    expect(documentation.exitCode).toBe(0);
    expect(documentation.stderr).toBe("");
    const documentationComparison: Comparison = JSON.parse(documentation.stdout);
    expect(documentationComparison.changes.matched).toEqual([]);
    expect(documentationComparison.changes.currentOnly).toEqual([]);
    expect(documentationComparison.changes.baseOnly).toEqual([]);
    expect(documentationComparison.sources.currentRevision).toBeUndefined();
    expect(documentationComparison.changes.files).toContainEqual({
      path: "README.md",
      status: "modified",
      baseMeasured: false,
      currentMeasured: false,
      baseFunctions: 0,
      currentFunctions: 0,
    });

    writeFileSync(join(root, "types.ts"), 'export type State = "running" | "stopped";\n');
    const types = runCli(root, ["--base", base, "--json"]);
    expect(types.exitCode).toBe(0);
    expect(types.stderr).toBe("");
    const typeComparison: Comparison = JSON.parse(types.stdout);
    expect(typeComparison.changes.files).toContainEqual({
      path: "types.ts",
      status: "modified",
      baseMeasured: true,
      currentMeasured: true,
      baseFunctions: 0,
      currentFunctions: 0,
    });
    expect(typeComparison.changes.matched).toEqual([]);
    expect(typeComparison.changes.currentOnly).toEqual([]);
    expect(typeComparison.changes.baseOnly).toEqual([]);
    const markdown = runCli(root, ["--base", base]);
    expect(markdown.exitCode).toBe(0);
    expect(markdown.stderr).toBe("");
    const changedSection = markdown.stdout.split("\n## ")[1] ?? "";
    expect(changedSection).toContain("Functions in changed files");
    expect(changedSection).toContain("types.ts");
    expect(changedSection).not.toContain("| score |");
  });
});

test("CLI saves complete comparison artifacts beyond the preview limit without rescanning", () => {
  fixture((root) => {
    const counter = join(root, "ignored", "scans.log");
    const wrapper = join(root, "ignored", "counting-analyzer.ts");
    const directory = join(root, "ignored", "reports");
    mkdirSync(join(root, "ignored"));
    writeFileSync(
      wrapper,
      `#!${process.execPath}\n` +
        'import { appendFileSync } from "node:fs";\n' +
        `if (process.argv.includes("--config")) appendFileSync(${JSON.stringify(counter)}, "scan\\n");\n` +
        `const result = Bun.spawnSync({ cmd: [${JSON.stringify(analyzer)}, ...process.argv.slice(2)], stdout: "pipe", stderr: "pipe" });\n` +
        "process.stdout.write(result.stdout);\nprocess.stderr.write(result.stderr);\nprocess.exit(result.exitCode);\n",
    );
    chmodSync(wrapper, 0o755);
    writeFileSync(join(root, "example.ts"), simpleSource);
    const base = commitFixture(root);
    writeFileSync(
      join(root, "added.ts"),
      Array.from({ length: 105 }, (_, index) =>
        sourceWithBranches(`addedFunction${index}`, 0),
      ).join("\n"),
    );

    const result = runCli(root, ["--base", base, "--report-dir", directory], wrapper);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Showing 100 of 105 rows");
    expect(result.stdout).toContain("codequality-report");
    const fullMarkdown = readFileSync(join(directory, "codequality.md"), "utf8");
    const comparison: Comparison = JSON.parse(
      readFileSync(join(directory, "codequality.json"), "utf8"),
    );
    expect(comparison.current.summary.function_count).toBe(106);
    expect(comparison.changes.currentOnly).toHaveLength(105);
    expect(comparison.mergeBase).toBe(base);
    const heading = "### Functions in added or untracked files (105)";
    const fullTable = fullMarkdown.split(heading)[1]?.split("\n### ")[0] ?? "";
    const previewTable = result.stdout.split(heading)[1]?.split("\n### ")[0] ?? "";
    expect(fullTable.match(/^\| addedFunction\d+ /gm)).toHaveLength(105);
    expect(previewTable.match(/^\| addedFunction\d+ /gm)).toHaveLength(100);
    expect(fullMarkdown).not.toContain("Showing 100 of 105 rows");
    expect(readFileSync(counter, "utf8")).toBe("scan\nscan\n");
    expect(readdirSync(join(root, "temporary"))).toEqual([]);
  });
});

test("CLI rejects a missing base without changing the repository or publishing current-only output", () => {
  fixture((root) => {
    writeFileSync(join(root, "example.ts"), simpleSource);
    commitFixture(root);
    const before = repositoryState(root);

    const result = runCli(root, ["--base", "missing-quality-base", "--json"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("missing-quality-base");
    expect(repositoryState(root)).toEqual(before);

    const empty = runCli(root, ["--base", "", "--json"]);
    expect(empty.exitCode).not.toBe(0);
    expect(empty.stdout).toBe("");
    expect(empty.stderr).toContain("--base requires a Git revision");
  });
});

test("CLI rejects a comparison rooted below the repository so both scans share one scope", () => {
  fixture((root) => {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "cccc.toml"), configuration);
    writeFileSync(join(root, "src", "example.ts"), simpleSource);
    const base = commitFixture(root);
    const before = repositoryState(root);

    const result = Bun.spawnSync({
      cmd: [process.execPath, cli, "--root", join(root, "src"), "--base", base, "--json"],
      cwd: root,
      env: Object.assign({}, process.env, { CCCC: analyzer, TMPDIR: join(root, "temporary") }),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain("--base requires --root to be the repository root");
    expect(repositoryState(root)).toEqual(before);
  });
});

test("CLI cleans comparison worktrees when the historical source cannot be parsed", () => {
  fixture((root) => {
    writeFileSync(join(root, "example.ts"), "export function broken(: {\n");
    const base = commitFixture(root);
    writeFileSync(join(root, "example.ts"), simpleSource);
    const before = repositoryState(root);

    const result = runCli(root, ["--base", base, "--json"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("parse errors");
    expect(repositoryState(root)).toEqual(before);
  });
});
