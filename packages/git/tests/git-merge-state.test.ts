import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runGit } from "../src/git-command.ts";
import { nodeGitFilesystem } from "../src/node-filesystem.ts";
import { captureGit } from "./helpers/git-output.ts";

const environment = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  // Native `commit` starts a detached `git maintenance run --auto`, which creates and removes
  // `objects/maintenance.lock` while a test copies the repository.
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_AUTHOR_NAME: "Merging",
  GIT_AUTHOR_EMAIL: "merging@example.invalid",
  GIT_COMMITTER_NAME: "Merging",
  GIT_COMMITTER_EMAIL: "merging@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

function nativeIn(dir: string) {
  return (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env: environment, encoding: "utf8", stdio: "pipe" });
}

/** `main` and `side` each change `f` from `base`, so merging `side` into `main` conflicts. */
function diverged(dir: string) {
  const git = nativeIn(dir);
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "f"), "base\n");
  git("add", "f");
  git("commit", "-q", "-m", "base");
  git("branch", "side");
  writeFileSync(join(dir, "f"), "main\n");
  git("commit", "-q", "-am", "main");
  git("checkout", "-q", "side");
  writeFileSync(join(dir, "f"), "side\n");
  git("commit", "-q", "-am", "side");
  git("checkout", "-q", "main");
  return git;
}

/** A merge stopped on a conflict: unmerged `f`, `MERGE_HEAD` and `MERGE_MSG`. */
function conflicted(dir: string) {
  const git = diverged(dir);
  assert.equal(spawnSync("git", ["merge", "side"], { cwd: dir, env: environment }).status, 1);
  return git;
}

/** The conflict resolved and staged, with `MERGE_HEAD` still present. */
function resolved(dir: string) {
  const git = conflicted(dir);
  writeFileSync(join(dir, "f"), "both\n");
  git("add", "f");
}

/** Unmerged entries with no merge in progress. */
function unmergedOnly(dir: string) {
  conflicted(dir);
  rmSync(join(dir, ".git/MERGE_HEAD"));
  rmSync(join(dir, ".git/MERGE_MSG"));
}

/** What a command left behind, read by native Git. */
function state(dir: string) {
  const read = (...args: string[]) =>
    spawnSync("git", args, { cwd: dir, env: environment, encoding: "utf8" }).stdout;
  const file = (name: string) => {
    const path = join(dir, ".git", name);
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  };
  return {
    head: read("symbolic-ref", "-q", "HEAD"),
    refs: read("for-each-ref", "--format=%(refname) %(objectname)"),
    index: read("ls-files", "--stage"),
    worktree: read("status", "--porcelain", "--untracked-files=all"),
    f: readFileSync(join(dir, "f"), "utf8"),
    mergeHead: file("MERGE_HEAD"),
    mergeMessage: file("MERGE_MSG"),
  };
}

/** Native's message without its `fatal:`/`error:` prefixes and `hint:` lines. */
function nativeMessage(stderr: string) {
  return stderr
    .split("\n")
    .filter((line) => line && !line.startsWith("hint:"))
    .map((line) => line.replace(/^(fatal|error): /, ""))
    .join("\n");
}

const cases: [string, (dir: string) => void, string[][]][] = [
  [
    "a merge stopped on a conflict",
    conflicted,
    [["merge", "side"], ["merge"], ["merge", "--ff-only", "side"], ["merge", "side", "main"]],
  ],
  [
    "a resolved merge that was not committed",
    resolved,
    [
      ["merge", "side"],
      ["merge"],
      ["merge", "--ff-only", "side"],
      ["merge", "--no-ff", "-m", "again", "side"],
      ["merge", "side", "main"],
      ["merge", "no-such-ref"],
      ["merge", "--abort", "side"],
    ],
  ],
  ["unmerged entries with no merge in progress", unmergedOnly, [["merge", "side"], ["merge"]]],
  ["no merge in progress", (dir) => void diverged(dir), [["merge", "--abort"]]],
];

for (const [name, setup, commands] of cases)
  test(`merge over an unfinished merge exits as native Git does: ${name}`, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-git-merge-state-"));
    try {
      const fixture = join(scratch, "fixture");
      mkdirSync(fixture);
      setup(fixture);
      const before = state(fixture);
      for (const [index, argv] of commands.entries()) {
        const label = `git ${argv.join(" ")}`;
        const ours = join(scratch, `waffle-${index}`);
        const theirs = join(scratch, `native-${index}`);
        cpSync(fixture, ours, { recursive: true });
        cpSync(fixture, theirs, { recursive: true });
        const actual = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
          argv,
          cwd: ours,
          env: environment,
        });
        const expected = spawnSync("git", argv, { cwd: theirs, env: environment, encoding: "utf8" });
        assert.equal(actual.status, expected.status, label);
        assert.deepEqual(state(ours), state(theirs), label);
        assert.deepEqual(state(ours), before, label);
        // Waffle prints one `git: ` line for a usage error, where native prints its usage text.
        if (expected.status === 129) continue;
        const message = actual.stderr.replace(/^git: /, "").trimEnd();
        assert.ok(message, label);
        assert.ok(nativeMessage(expected.stderr).startsWith(message), `${label}: ${message}`);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
