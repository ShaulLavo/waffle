/**
 * Time `git checkout` with the bundled CLI on Bun against a repository of 2,000 tracked files
 * in 40 directories and no ignored tree: once to a branch that changes one file, once to a
 * branch that changes every file. Each run gets a fresh copy whose index stats native Git has
 * refreshed and whose files are older than the racy-index window. The index itself is timed
 * twice: just written, as after any command, and aged past that window too, the steady state.
 * Heads alternate, and the table reports the median of five runs.
 *
 *   bun scripts/bench-git-checkout.ts main=/path/to/main/git-cli.js head=dist/git-cli.js
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const RUNS = 5;
const heads = process.argv.slice(2).map((arg) => {
  const [label, cli] = arg.split("=");
  if (!label || !cli) throw new Error(`expected label=path, got '${arg}'`);
  return { label, cli: resolve(cli) };
});
if (!heads.length) throw new Error("give at least one label=path/to/git-cli.js");

const env = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Bench",
  GIT_AUTHOR_EMAIL: "bench@example.invalid",
  GIT_COMMITTER_NAME: "Bench",
  GIT_COMMITTER_EMAIL: "bench@example.invalid",
};
const scratch = mkdtempSync(join(process.env.GIT_BENCH_SCRATCH ?? "/work/tmp", "git-bench-checkout-"));

try {
  const fixture = join(scratch, "fixture");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: fixture, env });
  mkdirSync(fixture);
  git("init", "-q", "-b", "main");
  const files = Array.from({ length: 2000 }, (_, index) => `t/${index % 40}/${index}`);
  const write = (suffix: string, paths: readonly string[]) => {
    for (const path of paths) {
      mkdirSync(join(fixture, path, ".."), { recursive: true });
      writeFileSync(join(fixture, path), `${path} ${suffix}\n`);
    }
  };
  write("base", files);
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  for (const [branch, paths] of [
    ["one", files.slice(0, 1)],
    ["all", files],
  ] as const) {
    git("checkout", "-q", "-b", branch, "main");
    write(branch, paths);
    git("commit", "-q", "-am", branch);
  }
  git("checkout", "-q", "main");
  const old = Date.now() / 1000 - 60;
  for (const path of files) utimesSync(join(fixture, path), old, old);

  const rows = [
    "| Checkout | Index | " + heads.map(({ label }) => `${label} runs (ms) | median`).join(" | ") + " |",
  ];
  rows.push("| --- | --- | " + heads.map(() => "--- | ---").join(" | ") + " |");
  for (const [branch, aged] of [
    ["one", false],
    ["one", true],
    ["all", false],
    ["all", true],
  ] as const) {
    const times = heads.map(() => [] as number[]);
    for (let run = 0; run < RUNS; run++)
      for (const [index, { cli }] of heads.entries()) {
        const copy = join(scratch, "copy");
        rmSync(copy, { recursive: true, force: true });
        cpSync(fixture, copy, { recursive: true, preserveTimestamps: true });
        execFileSync("git", ["update-index", "-q", "--refresh"], { cwd: copy, env });
        if (aged) utimesSync(join(copy, ".git/index"), old, old);
        const start = performance.now();
        const result = spawnSync("bun", [cli, "checkout", branch], { cwd: copy, env });
        times[index]!.push(Math.round(performance.now() - start));
        if (result.status !== 0) throw new Error(`${cli} checkout ${branch}: ${result.stderr}`);
      }
    const cells = times.map((list) => {
      const median = list.toSorted((left, right) => left - right)[Math.floor(RUNS / 2)];
      return `${list.join(", ")} | ${median}`;
    });
    rows.push(`| \`checkout ${branch}\` | ${aged ? "aged" : "just written"} | ${cells.join(" | ")} |`);
  }
  console.log(rows.join("\n"));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
