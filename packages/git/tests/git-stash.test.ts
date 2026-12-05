import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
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
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_AUTHOR_NAME: "Stash",
  GIT_AUTHOR_EMAIL: "stash@example.invalid",
  GIT_COMMITTER_NAME: "Stash",
  GIT_COMMITTER_EMAIL: "stash@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

type Native = (...args: string[]) => string;

function nativeIn(dir: string): Native {
  return (...args) => execFileSync("git", args, { cwd: dir, env: environment, encoding: "utf8" });
}

function write(dir: string, path: string, contents: string) {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), contents);
}

/** Staged and unstaged edits, deletions both ways, a mode change, a tracked symbolic link,
 * a staged new file edited again, a staged new symbolic link, and untracked files and a
 * symbolic link at the top and in a new directory. */
function dirty(git: Native, dir: string) {
  for (const path of ["a.txt", "dir/b.txt", "dir/sub/c.txt", "gone.txt", "staged-gone.txt"])
    write(dir, path, `${path}\n`);
  write(dir, "run.sh", "#!/bin/sh\n");
  chmodSync(join(dir, "run.sh"), 0o755);
  symlinkSync("a.txt", join(dir, "link"));
  git("add", ".");
  git("commit", "-q", "-m", "base");
  write(dir, "a.txt", "a.txt edited\n");
  write(dir, "dir/b.txt", "b staged\n");
  git("add", "dir/b.txt");
  write(dir, "dir/b.txt", "b staged, then edited\n");
  unlinkSync(join(dir, "gone.txt"));
  git("rm", "-q", "staged-gone.txt");
  chmodSync(join(dir, "dir/sub/c.txt"), 0o755);
  write(dir, "new.txt", "new staged\n");
  git("add", "new.txt");
  write(dir, "new.txt", "new staged, then edited\n");
  write(dir, "top.txt", "untracked\n");
  write(dir, "u/v/w.txt", "untracked deep\n");
  symlinkSync("dir/b.txt", join(dir, "u/link"));
  symlinkSync("a.txt", join(dir, "fresh"));
  git("add", "fresh");
}

/**
 * Symbolic links whose targets are raw bytes: one not valid UTF-8, one holding a backslash. A
 * staged link retargeted in the work tree and two untracked links. `cpSync` reads targets as
 * strings, so each copy gets these after copying.
 */
function rawTargets(dir: string) {
  rmSync(join(dir, "fresh"));
  symlinkSync(Buffer.from("lost\xff", "latin1"), join(dir, "fresh"));
  symlinkSync(Buffer.from("lost\xff", "latin1"), join(dir, "u/raw"));
  symlinkSync("back\\slash", join(dir, "u/back"));
}

/** The stash's work-tree, index and untracked trees, and the index the push left behind. */
function result(git: Native) {
  const trees = git("rev-parse", "stash@{0}^{tree}", "stash@{0}^2^{tree}", "stash@{0}^3^{tree}");
  const parents = git("rev-list", "--parents", "-1", "stash@{0}").trim().split(" ").length - 1;
  return {
    trees,
    parents,
    index: git("ls-files", "--stage"),
  };
}

for (const [name, config] of [
  ["", []],
  [" with core.autocrlf", ["core.autocrlf", "true"]],
] as const)
  test(`stash push -u writes the trees native Git writes${name}`, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-git-stash-"));
    try {
      const fixture = join(scratch, "fixture");
      mkdirSync(fixture);
      const git = nativeIn(fixture);
      git("init", "-q", "-b", "main");
      if (config.length) git("config", ...config);
      dirty(git, fixture);
      if (config.length) write(fixture, "a.txt", "crlf\r\nlines\r\n");
      const ours = join(scratch, "waffle");
      const theirs = join(scratch, "native");
      cpSync(fixture, ours, { recursive: true, verbatimSymlinks: true });
      cpSync(fixture, theirs, { recursive: true, verbatimSymlinks: true });
      rawTargets(ours);
      rawTargets(theirs);
      const pushed = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
        argv: ["stash", "push", "-u"],
        cwd: ours,
        env: environment,
      });
      assert.equal(pushed.status, 0, pushed.stderr);
      nativeIn(theirs)("stash", "push", "-q", "-u");
      assert.deepEqual(result(nativeIn(ours)), result(nativeIn(theirs)));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

/**
 * Native's reset unlinks a file before it writes HEAD's (`checkout_entry`), so an ignored hard
 * link to the edited file keeps the edit. Waffle wrote HEAD's bytes over the file in place, into
 * the link too.
 */
/** A repository at `scratch/who` with `f` edited and an ignored hard link `keep` to it. */
function hardLinked(scratch: string, who: string) {
  const dir = join(scratch, who);
  mkdirSync(dir);
  const git = nativeIn(dir);
  git("init", "-q", "-b", "main");
  write(dir, "f", "f\n");
  git("add", "f");
  git("commit", "-q", "-m", "base");
  write(dir, "f", "f\nedited\n");
  linkSync(join(dir, "f"), join(dir, "keep"));
  write(dir, ".git/info/exclude", "keep\n");
  return dir;
}

test("stash push leaves an ignored hard link to an edited file holding the edit", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-stash-"));
  const both = (dir: string) => ["f", "keep"].map((name) => readFileSync(join(dir, name), "utf8"));
  try {
    const native = hardLinked(scratch, "native");
    nativeIn(native)("stash", "push", "-q");
    assert.deepEqual(both(native), ["f\n", "f\nedited\n"]);
    const ours = hardLinked(scratch, "waffle");
    const run = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
      argv: ["stash", "push"],
      cwd: ours,
      env: environment,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(both(ours), both(native));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
