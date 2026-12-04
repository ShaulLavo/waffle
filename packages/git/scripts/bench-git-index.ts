/**
 * Time commands that read the index, with the bundled CLI on Bun, against a repository of 2,000
 * tracked files in 40 directories and no ignored tree:
 *
 * - `checkout` to a branch that changes one file, and to one that changes every file;
 * - `status` after `git add -A` staged a new version of every file;
 * - `add -A` of a new version of every file, of every file deleted, and of 64 new 4 MiB files,
 *   whose peak memory shows how many files `add` holds at once.
 *
 * Each run gets a fresh copy whose index stats native Git has just written and whose files are
 * older than any racy-index window. The index itself is timed twice: just written, as right after
 * another command, and aged past that window, the steady state. Heads alternate, and the table
 * reports the wall time of five runs and its median, and the median CPU time (user plus system)
 * and peak resident memory, which a preloaded hook reads from `process.resourceUsage()` as the
 * command exits. Pin the whole run with `taskset` so both heads share the same cores.
 *
 *   bun scripts/bench-git-index.ts main=/path/to/main/git-cli.js head=dist/git-cli.js
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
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
const files = Array.from({ length: 2000 }, (_, index) => `t/${index % 40}/${index}`);
const old = Date.now() / 1000 - 60;

function write(root: string, suffix: string, paths: readonly string[]) {
  for (const path of paths) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), `${path} ${suffix}\n`);
    utimesSync(join(root, path), old, old);
  }
}

/** How each timed command prepares its copy: native Git writes the index last. */
const cases = [
  { name: "checkout one", argv: ["checkout", "one"], prepare: refresh },
  { name: "checkout all", argv: ["checkout", "all"], prepare: refresh },
  { name: "status after add", argv: ["status", "--porcelain"], prepare: stageAll },
  { name: "add -A, all changed", argv: ["add", "-A"], prepare: changeAll },
  { name: "add -A, all deleted", argv: ["add", "-A"], prepare: deleteAll },
  { name: "add -A, 64 new 4 MiB files", argv: ["add", "-A"], prepare: addLarge },
];

function refresh(copy: string) {
  execFileSync("git", ["update-index", "-q", "--refresh"], { cwd: copy, env });
}

function stageAll(copy: string) {
  write(copy, "staged", files);
  execFileSync("git", ["add", "-A"], { cwd: copy, env });
}

function changeAll(copy: string) {
  refresh(copy);
  write(copy, "staged", files);
}

function addLarge(copy: string) {
  refresh(copy);
  mkdirSync(join(copy, "large"));
  for (let index = 0; index < 64; index++)
    writeFileSync(join(copy, "large", `${index}`), Buffer.alloc(4 << 20, `${index} `));
}

function deleteAll(copy: string) {
  refresh(copy);
  rmSync(join(copy, "t"), { recursive: true });
}

const scratch = mkdtempSync(join(process.env.GIT_BENCH_SCRATCH ?? "/work/tmp", "git-bench-index-"));

try {
  const fixture = join(scratch, "fixture");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: fixture, env });
  mkdirSync(fixture);
  git("init", "-q", "-b", "main");
  write(fixture, "base", files);
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  for (const [branch, paths] of [
    ["one", files.slice(0, 1)],
    ["all", files],
  ] as const) {
    git("checkout", "-q", "-b", branch, "main");
    write(fixture, branch, paths);
    git("commit", "-q", "-am", branch);
  }
  git("checkout", "-q", "main");
  write(fixture, "base", files);

  const rows = [
    "| Command | Index | " +
      heads.map(({ label }) => `${label} runs (ms) | median | CPU ms | peak MiB`).join(" | ") +
      " |",
  ];
  rows.push("| --- | --- | " + heads.map(() => "--- | --- | --- | ---").join(" | ") + " |");
  const usageFile = join(scratch, "usage");
  const hook = join(scratch, "usage-hook.js");
  writeFileSync(
    hook,
    `process.on("exit", () => { const usage = process.resourceUsage(); require("node:fs").writeFileSync(${JSON.stringify(usageFile)}, [usage.maxRSS, usage.userCPUTime + usage.systemCPUTime].join(" ")); });\n`,
  );
  for (const { name, argv, prepare } of cases)
    for (const aged of [false, true]) {
      const times = heads.map(() => [] as number[]);
      const peaks = heads.map(() => [] as number[]);
      const cpus = heads.map(() => [] as number[]);
      for (let run = 0; run < RUNS; run++)
        for (const [index, { cli }] of heads.entries()) {
          const copy = join(scratch, "copy");
          rmSync(copy, { recursive: true, force: true });
          cpSync(fixture, copy, { recursive: true, preserveTimestamps: true });
          prepare(copy);
          if (aged) utimesSync(join(copy, ".git/index"), old, old);
          const start = performance.now();
          const result = spawnSync("bun", ["--preload", hook, cli].concat(argv), { cwd: copy, env });
          times[index]!.push(Math.round(performance.now() - start));
          if (result.status !== 0) throw new Error(`${cli} ${argv.join(" ")}: ${result.stderr}`);
          const [peak, cpu] = readFileSync(usageFile, "utf8").split(" ").map(Number);
          peaks[index]!.push(peak! / 1024);
          cpus[index]!.push(cpu! / 1000);
        }
      const cells = times.map(
        (list, index) =>
          `${list.join(", ")} | ${median(list)} | ${Math.round(median(cpus[index]!))} | ${Math.round(median(peaks[index]!))}`,
      );
      rows.push(`| \`${name}\` | ${aged ? "aged" : "just written"} | ${cells.join(" | ")} |`);
    }
  console.log(rows.join("\n"));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

function median(list: readonly number[]) {
  return list.toSorted((left, right) => left - right)[Math.floor(RUNS / 2)]!;
}
