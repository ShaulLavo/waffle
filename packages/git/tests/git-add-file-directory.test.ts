import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GitIndexManager } from "#isomorphic-git/managers";
import { FileSystem } from "#isomorphic-git/models";
import { runGit } from "../src/git-command.ts";
import { nodeGitFilesystem } from "../src/node-filesystem.ts";
import { captureGit } from "./helpers/git-output.ts";

const environment = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_AUTHOR_NAME: "Adding",
  GIT_AUTHOR_EMAIL: "adding@example.invalid",
  GIT_COMMITTER_NAME: "Adding",
  GIT_COMMITTER_EMAIL: "adding@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

function nativeIn(dir: string) {
  return (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env: environment, encoding: "utf8", stdio: "pipe" });
}

function write(dir: string, path: string, text: string) {
  const parent = path.split("/").slice(0, -1).join("/");
  if (parent) mkdirSync(join(dir, parent), { recursive: true });
  writeFileSync(join(dir, path), text);
}

/** Commits `tracked`, then replaces the work tree's `from` with `to`. */
function replaced(tracked: readonly string[], from: string, to: readonly string[]) {
  return (dir: string) => {
    const git = nativeIn(dir);
    git("init", "-q", "-b", "main");
    for (const path of tracked) write(dir, path, `${path}\n`);
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    rmSync(join(dir, from), { recursive: true });
    for (const path of to) write(dir, path, `${path} now\n`);
  };
}

/** `d` is unmerged after a conflicted merge, then becomes a directory holding `d/x`. */
function unmergedFile(dir: string) {
  const git = nativeIn(dir);
  git("init", "-q", "-b", "main");
  write(dir, "d", "base\n");
  git("add", "d");
  git("commit", "-q", "-m", "base");
  git("branch", "side");
  write(dir, "d", "main\n");
  git("commit", "-q", "-am", "main");
  git("checkout", "-q", "side");
  write(dir, "d", "side\n");
  git("commit", "-q", "-am", "side");
  git("checkout", "-q", "main");
  assert.equal(spawnSync("git", ["merge", "side"], { cwd: dir, env: environment }).status, 1);
  rmSync(join(dir, "d"));
  write(dir, "d/x", "x\n");
}

/** What a command left behind, read by native Git, including whether it can build a tree. */
function state(dir: string) {
  const read = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: dir, env: environment, encoding: "utf8" });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  return {
    index: read("ls-files", "--stage").stdout,
    worktree: read("status", "--porcelain", "--untracked-files=all").stdout,
    tree: read("write-tree"),
  };
}

const cases: [string, (dir: string) => void, string[][]][] = [
  [
    "a tracked file that became a directory",
    replaced(["d", "e"], "d", ["d/x"]),
    [["add", "d/x"], ["add", "d"], ["add", "-A"], ["add", "."]],
  ],
  [
    "a tracked file that became a deeper directory",
    replaced(["d", "e"], "d", ["d/e/x", "d/y"]),
    [["add", "d/e/x"], ["add", "d/e/x", "d/y"], ["add", "-u"]],
  ],
  [
    "a nested tracked file that became a directory",
    replaced(["a/b", "a/c"], "a/b", ["a/b/x"]),
    [["add", "a/b/x"], ["add", "a"]],
  ],
  [
    "a tracked directory that became a file",
    replaced(["d/x", "d/y/z", "e"], "d", ["d"]),
    [["add", "d"], ["add", "-A"]],
  ],
  ["an unmerged file that became a directory", unmergedFile, [["add", "d/x"]]],
];

for (const [name, setup, commands] of cases)
  test(`add over a file-directory change leaves the index native Git does: ${name}`, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-git-add-directory-"));
    try {
      const fixture = join(scratch, "fixture");
      mkdirSync(fixture);
      setup(fixture);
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
        assert.equal(actual.status, expected.status, `${label}: ${actual.stderr}`);
        assert.deepEqual(state(ours), state(theirs), label);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

/** Native `check_file_directory_conflict` replaces whatever a new entry conflicts with. */
test("an index insert replaces conflicting stage-0 entries above and below it", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-index-insert-"));
  try {
    const git = nativeIn(scratch);
    git("init", "-q", "-b", "main");
    for (const path of ["d/x", "d/y/z", "dx", "e/f", "g"]) write(scratch, path, `${path}\n`);
    git("add", "-A");
    const oid = git("hash-object", "-w", "--stdin").trim();
    const gitdir = join(scratch, ".git");
    await GitIndexManager.acquire({ fs: new FileSystem(nodeGitFilesystem), gitdir, cache: {} }, async (index) => {
      // Below: `d/x` and `d/y/z` go, `dx` stays.
      index.insert({ filepath: "d", oid });
      // Above: `e/f` goes for a path two levels under it.
      index.insert({ filepath: "e/f/h/i", oid });
      // A directory the index no longer has: removed by name, then a file takes its place.
      index.delete({ filepath: "g" });
      index.insert({ filepath: "g/h", oid });
      index.delete({ filepath: "g/h" });
      index.insert({ filepath: "g", oid });
    });
    assert.deepEqual(git("ls-files").split("\n").filter(Boolean), ["d", "dx", "e/f/h/i", "g"]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
