import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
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

/**
 * `main` and `side` each change `f` from `base`, so merging `side` into `main` conflicts.
 * `twin` is at `main`, and `ahead` adds `g` on top of it, so merging it fast-forwards.
 */
function diverged(dir: string) {
  const git = nativeIn(dir);
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "f"), "base\n");
  git("add", "f");
  git("commit", "-q", "-m", "base");
  git("branch", "side");
  writeFileSync(join(dir, "f"), "main\n");
  git("commit", "-q", "-am", "main");
  git("branch", "twin");
  git("checkout", "-q", "-b", "ahead");
  writeFileSync(join(dir, "g"), "ahead\n");
  git("add", "g");
  git("commit", "-q", "-m", "ahead");
  git("checkout", "-q", "side");
  writeFileSync(join(dir, "f"), "side\n");
  git("commit", "-q", "-am", "side");
  git("checkout", "-q", "main");
  return git;
}

/** A merge stopped on a conflict: unmerged `f`, `MERGE_HEAD`, `MERGE_MSG`, `MERGE_MODE` and
 * `AUTO_MERGE`. */
function conflicted(dir: string) {
  const git = diverged(dir);
  assert.equal(spawnSync("git", ["merge", "side"], { cwd: dir, env: environment }).status, 1);
  return git;
}

/** The conflict resolved with new content and staged, with `MERGE_HEAD` still present. */
function resolved(dir: string) {
  const git = conflicted(dir);
  writeFileSync(join(dir, "f"), "both\n");
  git("add", "f");
}

/** The conflict resolved by keeping `main`'s side, so the index matches HEAD. */
function resolvedOurs(dir: string) {
  const git = conflicted(dir);
  writeFileSync(join(dir, "f"), "main\n");
  git("add", "f");
}

/** Unmerged entries with no merge in progress. */
function unmergedOnly(dir: string) {
  conflicted(dir);
  rmSync(join(dir, ".git/MERGE_HEAD"));
  rmSync(join(dir, ".git/MERGE_MSG"));
}

/** A conflicted merge over a stash entry, for `stash apply`. */
function conflictedOverStash(dir: string) {
  const git = diverged(dir);
  writeFileSync(join(dir, "f"), "stashed\n");
  git("stash", "-q");
  assert.equal(spawnSync("git", ["merge", "side"], { cwd: dir, env: environment }).status, 1);
}

/** A clean tree with a Git directory file written as another command would leave it. */
function leftBehind(name: string, value: string | { link: string }) {
  return (dir: string) => {
    const git = diverged(dir);
    const path = join(dir, ".git", name);
    if (typeof value === "object") symlinkSync(value.link, path);
    else writeFileSync(path, value.replace("<main>", git("rev-parse", "main").trim()));
  };
}

/** The same fixture with `advice.resolveConflict` off. */
function withoutAdvice(setup: (dir: string) => void) {
  return (dir: string) => {
    setup(dir);
    nativeIn(dir)("config", "advice.resolveConflict", "false");
  };
}

const STATE_FILES = [
  "MERGE_HEAD",
  "MERGE_MSG",
  "MERGE_MODE",
  "MERGE_RR",
  "AUTO_MERGE",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "SQUASH_MSG",
];

/** What a command left behind, read by native Git. The stash commits name their parents in
 * their messages, which differ from native's, so only the stash's tree is compared. */
function state(dir: string) {
  const read = (...args: string[]) =>
    spawnSync("git", args, { cwd: dir, env: environment, encoding: "utf8" }).stdout;
  const file = (name: string) => {
    const path = join(dir, ".git", name);
    try {
      if (lstatSync(path).isSymbolicLink()) return { link: readlinkSync(path) };
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  };
  return {
    head: read("symbolic-ref", "-q", "HEAD"),
    refs: read("for-each-ref", "--format=%(refname) %(objectname)", "--exclude=refs/stash"),
    stash: read("rev-parse", "-q", "--verify", "stash^{tree}"),
    index: read("ls-files", "--stage"),
    worktree: read("status", "--porcelain", "--untracked-files=all"),
    f: readFileSync(join(dir, "f"), "utf8"),
    files: Object.fromEntries(STATE_FILES.map((name) => [name, file(name)])),
  };
}

/** Native's message without its `fatal:`/`error:` prefixes, `hint:` and `warning:` lines. */
function nativeMessage(stderr: string) {
  return stderr
    .split("\n")
    .filter((line) => line && !line.startsWith("hint:") && !line.startsWith("warning:"))
    .map((line) => line.replace(/^(fatal|error): /, ""))
    .join("\n");
}

function warnings(stderr: string) {
  return stderr.split("\n").filter((line) => line.startsWith("warning:"));
}

const MERGES = [["merge", "side"], ["merge"], ["merge", "--ff-only", "side"], ["merge", "side", "main"]];

const cases: [string, (dir: string) => void, string[][]][] = [
  [
    "a merge stopped on a conflict",
    conflicted,
    MERGES.concat([
      ["merge", "--quit"],
      ["merge", "--quit", "side"],
      ["checkout", "twin"],
      ["checkout", "main"],
      ["checkout", "HEAD"],
      ["checkout", "-b", "new", "twin"],
      ["checkout", "-b", "new"],
      ["switch", "twin"],
      ["switch", "main"],
      ["switch", "-c", "new"],
      ["switch", "no-such-ref"],
      ["stash", "push"],
      ["stash"],
      ["stash", "-m", "message"],
    ]),
  ],
  ["a merge stopped on a conflict, without advice", withoutAdvice(conflicted), MERGES],
  [
    "a resolved merge that was not committed",
    resolved,
    MERGES.concat([
      ["merge", "--no-ff", "-m", "again", "side"],
      ["merge", "no-such-ref"],
      ["merge", "--abort", "side"],
      ["checkout", "-b", "new"],
      ["switch", "twin"],
      ["switch", "-c", "new"],
      ["stash", "push"],
      ["stash"],
    ]),
  ],
  ["a resolved merge, without advice", withoutAdvice(resolved), [["merge", "side"]]],
  [
    "a merge resolved to HEAD's content",
    resolvedOurs,
    [
      ["checkout", "twin"],
      ["checkout", "main"],
      ["checkout", "HEAD"],
      ["checkout", "-b", "new", "twin"],
      ["switch", "twin"],
      ["switch", "-c", "new"],
    ],
  ],
  [
    "unmerged entries with no merge in progress",
    unmergedOnly,
    MERGES.concat([
      ["checkout", "twin"],
      ["checkout", "-b", "new"],
      ["switch", "twin"],
      ["switch", "-c", "new"],
      ["switch", "-c", "new", "twin"],
      ["stash", "push"],
    ]),
  ],
  ["a conflicted merge over a stash entry", conflictedOverStash, [["stash", "apply"]]],
  [
    "no merge in progress",
    (dir) => void diverged(dir),
    [["merge", "--abort"], ["merge", "--quit"]],
  ],
  [
    "fast-forward flags, where the last one wins",
    (dir) => void diverged(dir),
    // Each merge names its message: Waffle's default adds ` into main`, which native leaves out.
    [
      ["merge", "-m", "joined", "--ff-only", "--no-ff", "ahead"],
      ["merge", "-m", "joined", "--no-ff", "--ff-only", "ahead"],
      ["merge", "-m", "joined", "--no-ff", "--ff", "ahead"],
      ["merge", "-m", "joined", "--ff-only", "--ff", "ahead"],
      ["merge", "-m", "joined", "--ff", "--no-ff", "ahead"],
      ["merge", "-m", "joined", "--no-ff", "--ff-only", "side"],
    ],
  ],
  [
    "a cherry-pick in progress",
    leftBehind("CHERRY_PICK_HEAD", "<main>\n"),
    [
      ["merge", "ahead"],
      ["switch", "twin"],
      ["checkout", "twin"],
    ],
  ],
  [
    "a cherry-pick head that does not resolve",
    leftBehind("CHERRY_PICK_HEAD", "garbage\n"),
    [["merge", "ahead"], ["switch", "twin"]],
  ],
  [
    "a cherry-pick in progress, without advice",
    withoutAdvice(leftBehind("CHERRY_PICK_HEAD", "ref: refs/heads/main\n")),
    [["merge", "ahead"]],
  ],
  [
    "a revert in progress",
    leftBehind("REVERT_HEAD", "<main>\n"),
    [
      ["merge", "ahead"],
      ["switch", "twin"],
      ["checkout", "twin"],
    ],
  ],
  [
    "a dangling MERGE_HEAD link",
    leftBehind("MERGE_HEAD", { link: "nowhere" }),
    [
      ["merge", "ahead"],
      ["merge", "--abort"],
      ["switch", "twin"],
    ],
  ],
  ["a squash message", leftBehind("SQUASH_MSG", "squashed\n"), [["checkout", "twin"]]],
];

for (const [name, setup, commands] of cases)
  test(`merge state after a command matches native Git: ${name}`, async () => {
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
        cpSync(fixture, ours, { recursive: true, verbatimSymlinks: true });
        cpSync(fixture, theirs, { recursive: true, verbatimSymlinks: true });
        const actual = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
          argv,
          cwd: ours,
          env: environment,
        });
        const expected = spawnSync("git", argv, { cwd: theirs, env: environment, encoding: "utf8" });
        assert.equal(actual.status, expected.status, `${label}: ${actual.stderr}`);
        assert.deepEqual(state(ours), state(theirs), label);
        assert.deepEqual(warnings(actual.stderr), warnings(expected.stderr), label);
        if (expected.status === 0) continue;
        assert.deepEqual(state(ours), before, label);
        assert.equal(actual.stdout, expected.stdout, label);
        // Waffle prints one `git: ` line for a usage error, where native prints its usage text.
        if (expected.status === 129) continue;
        const message = actual.stderr.replace(/^git: /, "").trimEnd();
        assert.equal(message, nativeMessage(expected.stderr), label);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
