import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  GIT_AUTHOR_NAME: "Revisions",
  GIT_AUTHOR_EMAIL: "revisions@example.invalid",
  GIT_COMMITTER_NAME: "Revisions",
  GIT_COMMITTER_EMAIL: "revisions@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};
const NBSP = "release candidate";

type Native = (...args: string[]) => string;

function nativeIn(dir: string): Native {
  return (...args) => execFileSync("git", args, { cwd: dir, env: environment, encoding: "utf8" });
}

/** Each fixture commit has a unique subject, so a subject names its commit in failures. */
function commit(git: Native, dir: string, name: string) {
  writeFileSync(join(dir, name), `${name}\n`);
  git("add", name);
  git("commit", "-q", "-m", name);
}

/** `main` at `base`, with `side1` and `side2` each one commit ahead of it. */
function sides(git: Native, dir: string) {
  commit(git, dir, "base");
  git("checkout", "-q", "-b", "side1");
  commit(git, dir, "one");
  git("checkout", "-q", "-b", "side2", "main");
  commit(git, dir, "two");
  git("checkout", "-q", "main");
}

/** Write a blob whose object ID starts with `prefix`, so the prefix names it and a commit. */
function collidingBlob(dir: string, prefix: string) {
  for (let index = 0; ; index++) {
    const content = `collide ${index}\n`;
    const header = `blob ${Buffer.byteLength(content)}\0`;
    const oid = createHash("sha1").update(header + content).digest("hex");
    if (!oid.startsWith(prefix)) continue;
    execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, env: environment, input: content });
    return;
  }
}

interface Recipe {
  setup(git: Native, dir: string): void;
  /** Commands to compare; a function receives native Git in the fixture to name objects. */
  commands: readonly (readonly string[] | ((git: Native) => readonly string[]))[];
}

const recipes: Record<string, Recipe> = {
  "a tag named like the current branch": {
    setup(git, dir) {
      commit(git, dir, "base");
      git("checkout", "-q", "-b", "other");
      commit(git, dir, "other");
      git("tag", "main");
      git("checkout", "-q", "-b", "incoming", "refs/heads/main");
      commit(git, dir, "next");
      git("checkout", "-q", "refs/heads/main");
      git("symbolic-ref", "HEAD", "refs/heads/main");
    },
    commands: [["merge", "incoming"]],
  },
  "an annotated tag": {
    setup(git, dir) {
      commit(git, dir, "base");
      git("checkout", "-q", "-b", "incoming");
      commit(git, dir, "next");
      git("checkout", "-q", "main");
      git("tag", "-a", "annotated", "incoming", "-m", "annotated");
    },
    commands: [
      ["merge", "annotated"],
      ["checkout", "annotated"],
      ["checkout", "-b", "fresh", "annotated"],
    ],
  },
  "a remote HEAD alias": {
    setup(git, dir) {
      commit(git, dir, "base");
      git("checkout", "-q", "-b", "release");
      commit(git, dir, "next");
      git("checkout", "-q", "main");
      git("update-ref", "refs/remotes/origin/release", "release");
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/release");
    },
    commands: [
      ["checkout", "origin"],
      ["checkout", "-b", "fresh", "origin"],
      ["switch", "-c", "fresh", "origin"],
      ["merge", "origin"],
    ],
  },
  "a tag and a branch with one name": {
    setup(git, dir) {
      commit(git, dir, "base");
      git("tag", "incoming");
      commit(git, dir, "two");
      git("branch", "incoming");
      git("reset", "-q", "--hard", "refs/tags/incoming");
    },
    commands: [
      ["checkout", "incoming"],
      ["switch", "incoming"],
      ["checkout", "-b", "fresh", "incoming"],
      ["switch", "-c", "fresh", "incoming"],
      ["merge", "incoming"],
    ],
  },
  "a packed branch and a tag whose name has a no-break space": {
    setup(git, dir) {
      sides(git, dir);
      git("branch", NBSP, "side1");
      git("pack-refs", "--all", "--prune");
      git("tag", NBSP, "side2");
    },
    commands: [
      ["checkout", NBSP],
      ["switch", NBSP],
      ["checkout", "-b", "fresh", NBSP],
      ["switch", "-c", "fresh", NBSP],
      ["rev-parse", `refs/heads/${NBSP}`],
    ],
  },
  "a branch named like another commit's object ID": {
    setup(git, dir) {
      sides(git, dir);
      git("branch", git("rev-parse", "side1").trim(), "side2");
    },
    commands: ["checkout", "switch", "checkout -b fresh", "switch -c fresh", "merge"].map(
      (command) => (git: Native) => command.split(" ").concat(git("rev-parse", "side1").trim()),
    ),
  },
  "a dangling remote HEAD beside a branch": {
    setup(git, dir) {
      sides(git, dir);
      git("branch", "x", "side1");
      git("symbolic-ref", "refs/remotes/x/HEAD", "refs/remotes/x/missing");
    },
    commands: [
      ["checkout", "x"],
      ["checkout", "-b", "fresh", "x"],
      ["switch", "-c", "fresh", "x"],
      ["merge", "x"],
      ["rev-parse", "x"],
    ],
  },
  "a lowercase root ref": {
    setup(git, dir) {
      sides(git, dir);
      git("update-ref", "x", "side1");
    },
    commands: [
      ["checkout", "x"],
      ["checkout", "-b", "fresh", "x"],
      ["switch", "-c", "fresh", "x"],
      ["merge", "x"],
      ["rev-parse", "x"],
    ],
  },
  "ancestry steps and object ID prefixes": {
    setup(git, dir) {
      commit(git, dir, "base");
      commit(git, dir, "more");
      git("checkout", "-q", "-b", "line");
      commit(git, dir, "one");
      commit(git, dir, "two");
      git("checkout", "-q", "main");
    },
    commands: [
      ["merge", "HEAD~1"],
      ["merge", "line~1"],
      ["merge", "line^"],
      ["merge", "line^0"],
      ["merge", "line~3"],
      ["checkout", "line~1"],
      ["checkout", "-b", "fresh", "line^"],
      ["switch", "-c", "fresh", "@~1"],
      (git) => ["merge", git("rev-parse", "--short=7", "line~1").trim()],
      (git) => ["checkout", git("rev-parse", "--short=7", "line").trim()],
    ],
  },
  "a tag directory named like a branch": {
    setup(git, dir) {
      commit(git, dir, "base");
      git("tag", "release/v1");
      git("checkout", "-q", "-b", "release");
      commit(git, dir, "next");
      git("checkout", "-q", "main");
    },
    commands: [
      ["merge", "release"],
      ["checkout", "release"],
      ["checkout", "-b", "fresh", "release"],
      ["rev-parse", "release"],
    ],
  },
  "a branch only one remote has": {
    setup(git, dir) {
      sides(git, dir);
      git("remote", "add", "origin", "https://example.invalid/origin.git");
      git("remote", "add", "upstream", "https://example.invalid/upstream.git");
      git("update-ref", "refs/remotes/origin/feat", "side1");
      git("update-ref", "refs/remotes/origin/both", "side1");
      git("update-ref", "refs/remotes/upstream/both", "side2");
      git("update-ref", "refs/remotes/unconfigured/lost", "side2");
    },
    commands: [
      ["checkout", "feat"],
      ["switch", "feat"],
      ["checkout", "both"],
      ["switch", "both"],
      ["checkout", "lost"],
      ["switch", "lost"],
    ],
  },
  "a remote-only branch whose name has a quote": {
    setup(git, dir) {
      sides(git, dir);
      git("remote", "add", "origin", "https://example.invalid/origin.git");
      git("update-ref", 'refs/remotes/origin/feat"quote', "side1");
    },
    commands: [
      ["switch", 'feat"quote'],
      ["checkout", 'feat"quote'],
    ],
  },
  "HEAD spelled @ with an unstaged edit": {
    setup(git, dir) {
      commit(git, dir, "base");
      writeFileSync(join(dir, "base"), "changed\n");
    },
    commands: [
      ["checkout", "@"],
      ["checkout", "HEAD"],
    ],
  },
  "HEAD in a repository with no commits": {
    setup() {},
    commands: [
      ["checkout", "HEAD"],
      ["checkout", "@"],
    ],
  },
  "ancestry steps after a prefix that a commit and a blob share": {
    setup(git, dir) {
      commit(git, dir, "base");
      git("checkout", "-q", "-b", "line");
      commit(git, dir, "one");
      commit(git, dir, "two");
      git("checkout", "-q", "main");
      collidingBlob(dir, git("rev-parse", "line").trim().slice(0, 4));
    },
    commands: [
      (git) => ["merge", `${git("rev-parse", "line").trim().slice(0, 4)}~1`],
      (git) => ["checkout", `${git("rev-parse", "line").trim().slice(0, 4)}^`],
      (git) => ["checkout", "-b", "fresh", `${git("rev-parse", "line").trim().slice(0, 4)}~1`],
      (git) => ["merge", git("rev-parse", "line").trim().slice(0, 4)],
      (git) => ["checkout", git("rev-parse", "line").trim().slice(0, 4)],
      ["merge", `${"1".repeat(40)}~1`],
      ["checkout", `${"1".repeat(40)}~1`],
    ],
  },
  "a remote-only branch with checkout.guess off": {
    setup(git, dir) {
      sides(git, dir);
      git("remote", "add", "origin", "https://example.invalid/origin.git");
      git("update-ref", "refs/remotes/origin/feat", "side1");
      git("config", "checkout.guess", "false");
    },
    commands: [
      ["checkout", "feat"],
      ["switch", "feat"],
    ],
  },
  "a remote whose two fetch refspecs both map a branch": {
    setup(git, dir) {
      sides(git, dir);
      git("remote", "add", "origin", "https://example.invalid/origin.git");
      git("config", "--add", "remote.origin.fetch", "+refs/heads/feat:refs/remotes/mirror/feat");
      git("update-ref", "refs/remotes/origin/feat", "side1");
      git("update-ref", "refs/remotes/mirror/feat", "side2");
    },
    commands: [
      ["checkout", "feat"],
      ["switch", "feat"],
    ],
  },
  "HEAD and names that match nothing": {
    setup(git, dir) {
      commit(git, dir, "base");
      writeFileSync(join(dir, "base"), "changed\n");
    },
    commands: [
      ["checkout", "HEAD"],
      ["switch", "HEAD"],
      ["checkout", "missing"],
      ["switch", "missing"],
      ["checkout", "-b", "fresh", "missing"],
      ["switch", "-c", "fresh", "missing"],
      ["merge", "missing"],
    ],
  },
};

/** What a command left behind, read by native Git: HEAD, every ref, branch config, status. */
function state(dir: string) {
  const read = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: dir, env: environment, encoding: "utf8" });
    return result.stdout;
  };
  return {
    head: read("symbolic-ref", "-q", "HEAD") || "detached\n",
    commit: read("log", "-1", "--format=%s", "HEAD"),
    refs: read("for-each-ref", "--format=%(refname) %(objectname) %(symref)"),
    config: read("config", "--get-regexp", "^branch\\."),
    worktree: read("status", "--porcelain", "--untracked-files=all"),
  };
}

/** The exit status, and for `rev-parse`, whose output is the result, stdout too. */
async function waffle(dir: string, argv: readonly string[]) {
  const result = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
    argv,
    cwd: dir,
    env: environment,
  });
  return { exit: result.status, stdout: argv[0] === "rev-parse" ? result.stdout : "" };
}

function native(dir: string, argv: readonly string[]) {
  const result = spawnSync("git", argv, { cwd: dir, env: environment, encoding: "utf8" });
  if (result.error) throw result.error;
  return { exit: result.status, stdout: argv[0] === "rev-parse" ? result.stdout : "" };
}

for (const [name, recipe] of Object.entries(recipes))
  test(`checkout, switch and merge resolve names like native Git: ${name}`, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-git-revisions-"));
    try {
      const fixture = join(scratch, "fixture");
      mkdirSync(fixture);
      const git = nativeIn(fixture);
      git("init", "-q", "-b", "main");
      recipe.setup(git, fixture);
      for (const [index, command] of recipe.commands.entries()) {
        const argv = typeof command === "function" ? command(git) : command;
        const ours = join(scratch, `waffle-${index}`);
        const theirs = join(scratch, `native-${index}`);
        cpSync(fixture, ours, { recursive: true });
        cpSync(fixture, theirs, { recursive: true });
        const label = `git ${argv.join(" ")}`;
        const before = state(fixture);
        const actual = { ...(await waffle(ours, argv)), ...state(ours) };
        const expected = { ...native(theirs, argv), ...state(theirs) };
        // Native can update the index and worktree before refusing an ambiguous start point;
        // Waffle refuses first, so a failed command leaves them as they were.
        if (expected.exit !== 0) expected.worktree = before.worktree;
        assert.deepEqual(actual, expected, label);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
