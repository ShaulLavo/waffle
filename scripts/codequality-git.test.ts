import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { summarizeChanges } from "./codequality-changes.ts";
import { readGitComparison, readLineMaps, type GitComparison } from "./codequality-git.ts";
import { renderReport } from "./codequality-render.ts";
import type { FileReport, Report } from "./codequality-report.ts";

const targetRevision = "a".repeat(40);
const baseRevision = "b".repeat(40);
const headRevision = "c".repeat(40);

interface GitState {
  tracked?: string;
  untracked?: string;
  status?: string;
  remote?: string;
}

function fakeGit(state: GitState = {}) {
  const calls: string[][] = [];
  const git = async (args: string[]): Promise<string> => {
    calls.push(args.slice());
    if (args[0] === "rev-parse" && args[1] === "--verify") return `${targetRevision}\n`;
    if (args[0] === "merge-base") return `${baseRevision}\n`;
    if (args[0] === "diff") return state.tracked ?? "";
    if (args[0] === "ls-files") return state.untracked ?? "";
    if (args[0] === "status") return state.status ?? "";
    if (args[0] === "rev-parse" && args[1] === "HEAD") return `${headRevision}\n`;
    if (args[0] === "config") return state.remote ?? "git@github.com:example/project.git\n";
    throw new Error(`Unexpected Git command: ${JSON.stringify(args)}`);
  };
  return { git, calls };
}

function measuredFile(path: string, withFunction = true): FileReport {
  return {
    path,
    cognitive: 1,
    cyclomatic: 2,
    functions: withFunction
      ? [{ name: "main", kind: "function", line: 1, cognitive: 1, cyclomatic: 2 }]
      : [],
  };
}

function report(...files: FileReport[]): Report {
  const count = files.reduce((sum, file) => sum + file.functions.length, 0);
  return {
    files,
    summary: {
      file_count: files.length,
      function_count: count,
      parse_error_count: 0,
      parse_error_file_count: 0,
      cognitive: { sum: count, max: 1, median: 1, p90: 1, p95: 1 },
      cyclomatic: { sum: count * 2, max: 2, median: 2, p90: 2, p95: 2 },
    },
  };
}

function renderedSources(comparison: GitComparison): string {
  const current = report(measuredFile("src/main.ts"));
  return renderReport(current, {
    base: current,
    changes: summarizeChanges(current, current, [
      { path: "src/main.ts", status: "modified", hunks: [] },
    ]),
    sources: comparison.sources,
  });
}

test("comparison preserves NUL-delimited paths and derives its diff from the verified merge base", async () => {
  const modified = "src/space tab\tand\nnewline.ts";
  const added = "src/[brackets].ts";
  const deleted = "-leading-dash.rs";
  const changedType = ":(glob)literal.ts";
  const untracked = "src/local\tfile\nname.go";
  const { git, calls } = fakeGit({
    tracked: ["M", modified, "A", added, "D", deleted, "T", changedType, ""].join("\0"),
    untracked: `${untracked}\0`,
    status: ` M ${modified}\0?? ${untracked}\0`,
  });
  const comparison = await readGitComparison(git, "feature/target");
  expect(comparison.mergeBase).toBe(baseRevision);
  expect(new Map(comparison.files.map(({ path, status }) => [path, status]))).toEqual(
    new Map([
      [modified, "modified"],
      [added, "added"],
      [deleted, "deleted"],
      [changedType, "replaced"],
      [untracked, "untracked"],
    ]),
  );
  expect(calls[0]).toEqual([
    "rev-parse",
    "--verify",
    "--end-of-options",
    "feature/target^{commit}",
  ]);
  expect(calls[1]).toEqual(["merge-base", "HEAD", targetRevision]);
  expect(calls).toContainEqual([
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--name-status",
    "-z",
    baseRevision,
    "--",
  ]);
  expect(calls).toContainEqual(["ls-files", "--others", "--exclude-standard", "-z"]);
  expect(calls).toContainEqual(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
});

test("HTTPS and both GitHub SSH URL forms become credential-free source links", async () => {
  for (const remote of [
    "https://github.com/example/project.git\n",
    "https://github.com/example/project/",
    "https://token@github.com/example/project.git",
    "git@github.com:example/project.git",
    "ssh://git@github.com/example/project.git",
  ]) {
    const comparison = await readGitComparison(fakeGit({ remote }).git, "main");
    expect(comparison.sources).toEqual({
      repositoryUrl: "https://github.com/example/project",
      baseRevision,
      currentRevision: headRevision,
    });
    const markdown = renderedSources(comparison);
    expect(markdown).toContain(
      `https://github.com/example/project/blob/${baseRevision}/src/main.ts#L1`,
    );
    expect(markdown).toContain(
      `https://github.com/example/project/blob/${headRevision}/src/main.ts#L1`,
    );
    expect(markdown).not.toContain("token@");
  }
});

test("unknown remotes keep source locations as plain text", async () => {
  for (const remote of [
    "",
    "https://gitlab.com/example/project.git",
    "file:///tmp/project.git",
    "https://github.com/example/project.git?query",
    "ssh://user@github.com/example/project.git",
  ]) {
    const comparison = await readGitComparison(fakeGit({ remote }).git, "main");
    expect(comparison.sources.repositoryUrl).toBeUndefined();
    const markdown = renderedSources(comparison);
    expect(markdown).toContain("src/main.ts:1");
    expect(markdown).not.toContain("/blob/");
  }
});

test("staged, unstaged, renamed and untracked work suppress current links while preserving base links", async () => {
  for (const status of [
    " M src/main.ts\0",
    "M  src/main.ts\0",
    "?? local.ts\0",
    "R  new.ts\0old.ts\0",
  ]) {
    const comparison = await readGitComparison(fakeGit({ status }).git, "main");
    expect(comparison.sources.currentRevision).toBeUndefined();
    expect(comparison.sources.baseRevision).toBe(baseRevision);
    const markdown = renderedSources(comparison);
    expect(markdown).toContain(`/blob/${baseRevision}/src/main.ts#L1`);
    expect(markdown).not.toContain(`/blob/${headRevision}/`);
    expect(markdown).toContain("Current source: working tree");
  }
});

test("unsupported and incomplete tracked records fail instead of dropping changed paths", async () => {
  for (const tracked of [
    "U\0conflicted.ts\0",
    "R100\0before.ts\0after.ts\0",
    "M\0\0",
    "M\0main.ts\0A\0",
    "M",
    "M\0main.ts",
  ]) {
    await expect(readGitComparison(fakeGit({ tracked }).git, "main")).rejects.toThrow();
  }
});

test("incomplete or empty untracked records fail instead of pretending coverage is complete", async () => {
  for (const untracked of ["local.ts", "\0", "local.ts\0\0"]) {
    await expect(readGitComparison(fakeGit({ untracked }).git, "main")).rejects.toThrow();
  }
});

test("line maps use literal text diffs only for modified paths with measured functions", async () => {
  const path = ":(glob)literal\tname\nfile.ts";
  const comparison: GitComparison = {
    mergeBase: baseRevision,
    sources: { baseRevision },
    files: [
      { path, status: "modified" },
      { path: "src/base-only.rs", status: "modified" },
      { path: "src/types.ts", status: "modified" },
      { path: "docs/notes.md", status: "modified" },
      { path: "src/added.ts", status: "added" },
      { path: "src/deleted.ts", status: "deleted" },
      { path: "src/local.ts", status: "untracked" },
    ],
  };
  const current = report(
    measuredFile(`./${path}`),
    measuredFile("src/types.ts", false),
    measuredFile("src/added.ts"),
    measuredFile("src/local.ts"),
  );
  const base = report(
    measuredFile(path),
    measuredFile("src/base-only.rs"),
    measuredFile("src/types.ts", false),
    measuredFile("src/deleted.ts"),
  );
  const calls: string[][] = [];
  const read: string[] = [];
  const readBase: string[] = [];
  const before = JSON.stringify({ comparison, current, base });
  const files = await readLineMaps(
    async (args) => {
      calls.push(args);
      return "@@ -4 +4 @@\n-before\n+after\n";
    },
    async (name) => {
      readBase.push(name);
      return "base source";
    },
    async (name) => {
      read.push(name);
      return "current source";
    },
    comparison,
    current,
    base,
  );
  const diff = (name: string) => [
    "--literal-pathspecs",
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-renames",
    "--text",
    "--unified=0",
    "--inter-hunk-context=0",
    baseRevision,
    "--",
    name,
  ];
  // Only TypeScript and JavaScript sources are read; their owners can be parsed.
  expect(calls).toEqual([diff(path), diff("src/base-only.rs")]);
  expect(readBase).toEqual([path]);
  expect(read).toEqual([path]);
  expect(files.slice(0, 2).map(({ hunks }) => hunks)).toEqual([
    [{ oldStart: 4, oldCount: 1, newStart: 4, newCount: 1 }],
    [{ oldStart: 4, oldCount: 1, newStart: 4, newCount: 1 }],
  ]);
  expect(files.map(({ sources }) => sources)).toEqual(
    [{ base: "base source", current: "current source" }].concat(Array(6).fill(undefined)),
  );
  expect(files.slice(2).every(({ hunks }) => hunks === undefined)).toBe(true);
  expect(JSON.stringify({ comparison, current, base })).toBe(before);
});

test("real Git preserves unusual names and maps NUL-containing source as text", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codequality-git-test-"));
  const execute = promisify(execFile);
  const git = async (args: string[]) =>
    (
      await execute("git", ["--no-pager", "-c", "core.hooksPath=/dev/null", ...args], {
        cwd: directory,
        encoding: "utf8",
        timeout: 10_000,
      })
    ).stdout;
  const path = ":(glob)literal\tfile\nname.ts";
  const local = "local\tfile\nname.go";
  try {
    await git(["init", "--quiet"]);
    await git(["remote", "add", "origin", "git@github.com:example/project.git"]);
    await writeFile(
      join(directory, path),
      'export function main() {\n  const marker = "\0";\n  return 1;\n}\n',
    );
    await git(["--literal-pathspecs", "add", "--all"]);
    await git([
      "-c",
      "user.name=Quality Tests",
      "-c",
      "user.email=quality@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "--message",
      "fixture",
    ]);
    const revision = (await git(["rev-parse", "HEAD"])).trim();
    await writeFile(
      join(directory, path),
      'export function main() {\n  const marker = "\0";\n  return 2;\n}\n',
    );
    await writeFile(join(directory, local), "package local\n");
    const comparison = await readGitComparison(git, revision);
    expect(comparison.files).toContainEqual({ path, status: "modified" });
    expect(comparison.files).toContainEqual({ path: local, status: "untracked" });
    expect(comparison.sources.currentRevision).toBeUndefined();
    const measured = report(measuredFile(path));
    const readCurrent = (name: string) => readFile(join(directory, name), "utf8");
    const readBase = (name: string) => git(["show", `${revision}:${name}`]);
    const files = await readLineMaps(git, readBase, readCurrent, comparison, measured, measured);
    const mapped = files.find((entry) => entry.path === path);
    expect(mapped?.hunks).toEqual([{ oldStart: 3, oldCount: 1, newStart: 3, newCount: 1 }]);
    expect(mapped?.sources?.base).toContain("return 1;");
    expect(mapped?.sources?.current).toContain("return 2;");
    expect(summarizeChanges(measured, measured, files).matched).toHaveLength(1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
