import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Report } from "./codequality-report.ts";

const cli = join(import.meta.dirname, "codequality.ts");
const analyzer = process.env.CCCC || "cccc";
const configuration = 'languages = ["es", "rust", "go"]\nexclude = ["ignored/**"]\n';
const simpleSource = "export function score(value: number): number { return value; }\n";
const branchingSource =
  "export function score(value: number): number { if (value < 0) return 0; return value; }\n";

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

function runCli(root: string, args: string[] = [], binary = analyzer) {
  const result = Bun.spawnSync({
    cmd: [process.execPath, cli, "--root", root].concat(args),
    cwd: root,
    env: Object.assign({}, process.env, { CCCC: binary, TMPDIR: join(root, "temporary") }),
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
