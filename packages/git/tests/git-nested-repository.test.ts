import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runGit } from "../src/git-command.ts";
import { nodeGitFilesystem } from "../src/node-filesystem.ts";
import { captureGit } from "./helpers/git-output.ts";

// A directory holding a repository of its own is one untracked entry, `sub/`, that no command
// enters (native dir.c treat_directory): `status` lists it, `add` stages a gitlink to its HEAD,
// and `stash push -u` neither saves nor deletes it.

const environment = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Nested",
  GIT_AUTHOR_EMAIL: "nested@example.invalid",
  GIT_COMMITTER_NAME: "Nested",
  GIT_COMMITTER_EMAIL: "nested@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

type Native = (...args: string[]) => string;

const nativeIn =
  (dir: string): Native =>
  (...args) =>
    execFileSync("git", args, { cwd: dir, env: environment, encoding: "utf8" });

function write(dir: string, path: string, contents: string) {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), contents);
}

/** A repository at `path` whose HEAD is a commit holding `t`, with `u` untracked in it. */
function nested(git: Native, dir: string, path = "sub") {
  git("init", "-q", "-b", "main", path);
  write(dir, `${path}/t`, "t\n");
  git("-C", path, "add", "t");
  git("-C", path, "commit", "-q", "-m", "nested");
  write(dir, `${path}/u`, "u\n");
}

/** A repository at `path` whose HEAD is an empty commit. */
function committed(git: Native, path: string) {
  git("init", "-q", "-b", "main", path);
  git("-C", path, "commit", "-q", "--allow-empty", "-m", "nested");
}

/**
 * Every work-tree entry with its bytes' digest. Inside a `.git` only the entry itself is listed:
 * a nested repository's own metadata holds stat data that differs between the two copies.
 */
function worktree(dir: string, base = ""): string[] {
  return readdirSync(join(dir, base))
    .sort()
    .flatMap((name) => {
      const path = base ? `${base}/${name}` : name;
      if (path === ".git") return [];
      if (name === ".git") return [`${path}`];
      const stats = lstatSync(join(dir, path));
      if (stats.isDirectory()) return [`${path}/`].concat(worktree(dir, path));
      return [`${path} ${createHash("sha1").update(readFileSync(join(dir, path))).digest("hex")}`];
    });
}

function state(dir: string, run: { status: number | null; stdout: string; stderr: string }) {
  const read = (...args: string[]) =>
    spawnSync("git", args, { cwd: dir, env: environment, encoding: "utf8" }).stdout;
  return {
    status: run.status,
    stdout: run.stdout,
    stderr: run.stderr.replace(/^git: /gmu, "fatal: "),
    worktree: worktree(dir),
    index: read("ls-files", "--stage"),
    stash: read("stash", "list"),
    untracked: read("ls-tree", "-r", "--name-only", "stash@{0}^3"),
  };
}

interface Case {
  readonly name: string;
  readonly setup: (git: Native, dir: string) => void;
  readonly argv: readonly string[];
  /** Waffle's `stash push` does not print native's `Saved working directory` line yet. */
  readonly stdout?: false;
}

async function compare({ setup, argv, stdout }: Case) {
  const root = mkdtempSync(join(tmpdir(), "waffle-git-nested-"));
  try {
    const results = [];
    for (const who of ["native", "waffle"]) {
      const dir = join(root, who, "repo");
      mkdirSync(dir, { recursive: true });
      const git = nativeIn(dir);
      git("init", "-q", "-b", "main");
      setup(git, dir);
      const run =
        who === "native"
          ? spawnSync("git", argv, { cwd: dir, env: environment, encoding: "utf8" })
          : await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
              argv,
              cwd: dir,
              env: environment,
            });
      const result = state(dir, run);
      results.push(stdout === false ? { ...result, stdout: "" } : result);
    }
    assert.deepEqual(results[1], results[0]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const status = ["status", "--porcelain", "--untracked-files=all"];
const base = (git: Native) => git("commit", "-q", "--allow-empty", "-m", "base");

const cases: readonly Case[] = [
  {
    name: "status lists a nested repository as one entry",
    setup: (git, dir) => (nested(git, dir), write(dir, "y", "y\n")),
    argv: status,
  },
  {
    name: "status lists a repository nested below a directory",
    setup: (git, dir) => (committed(git, "d/sub"), write(dir, "d/e", "e\n")),
    argv: status,
  },
  {
    name: "status lists a repository whose .git is a gitfile",
    setup: (git, dir) => {
      git("init", "-q", "--separate-git-dir", join(dir, "..", "meta"), "sub");
      write(dir, "sub/t", "t\n");
    },
    argv: status,
  },
  {
    name: "status lists an unborn nested repository",
    setup: (git, dir) => (git("init", "-q", "sub"), write(dir, "sub/t", "t\n")),
    argv: status,
  },
  {
    name: "status enters a directory whose .git is not a repository",
    setup: (_, dir) => {
      mkdirSync(join(dir, "sub/.git"), { recursive: true });
      write(dir, "sub/t", "t\n");
    },
    argv: status,
  },
  {
    name: "status enters a directory whose gitfile names no repository",
    setup: (_, dir) => (write(dir, "sub/.git", "gitdir: nowhere\n"), write(dir, "sub/t", "t\n")),
    argv: status,
  },
  {
    name: "status enters a nested repository the index has files under",
    setup: (git, dir) => {
      write(dir, "sub/a", "a\n");
      git("add", "sub/a");
      git("commit", "-q", "-m", "a");
      committed(git, "sub");
      write(dir, "sub/b", "b\n");
    },
    argv: status,
  },
  {
    name: "status skips a nested repository a pathspec leads into",
    setup: (git, dir) => nested(git, dir),
    argv: status.concat("sub", "sub/t"),
  },
  {
    name: "status lists a nested repository an operand names with a slash",
    setup: (git, dir) => nested(git, dir),
    argv: status.concat("sub/", "sub/t"),
  },
  {
    name: "add -A stages a gitlink and warns once with the advice",
    setup: (git, dir) => (nested(git, dir), committed(git, "two"), write(dir, "y", "y\n")),
    argv: ["add", "-A"],
  },
  {
    name: "add names the nested repository",
    setup: (git, dir) => nested(git, dir),
    argv: ["add", "sub"],
  },
  {
    name: "add names the nested repository with a slash",
    setup: (git, dir) => nested(git, dir),
    argv: ["add", "sub/"],
  },
  {
    name: "add of a file inside a nested repository stages nothing",
    setup: (git, dir) => (nested(git, dir), write(dir, ".gitignore", "t\n")),
    argv: ["add", "sub/t"],
  },
  {
    name: "add of a missing file inside a nested repository matches nothing",
    setup: (git, dir) => nested(git, dir),
    argv: ["add", "sub/missing"],
  },
  {
    name: "add skips a nested repository a pathspec leads into",
    setup: (git, dir) => nested(git, dir),
    argv: ["add", "sub", "sub/t"],
  },
  {
    name: "add without the advice",
    setup: (git) => (git("config", "advice.addEmbeddedRepo", "false"), committed(git, "sub")),
    argv: ["add", "-A"],
  },
  {
    name: "add of a detached nested HEAD",
    setup: (git) => (committed(git, "sub"), git("-C", "sub", "checkout", "-q", "--detach")),
    argv: ["add", "-A"],
  },
  {
    name: "add of a nested HEAD whose branch is packed",
    setup: (git) => (committed(git, "sub"), git("-C", "sub", "pack-refs", "--all")),
    argv: ["add", "-A"],
  },
  {
    name: "add refuses an unborn nested repository after warning for an earlier one",
    setup: (git, dir) => (committed(git, "s"), git("init", "-q", "t"), write(dir, "u", "u\n")),
    argv: ["add", "-A"],
  },
  {
    name: "add orders the gitlink warning among the new files' line-ending warnings",
    setup: (git, dir) => {
      git("config", "core.autocrlf", "true");
      git("config", "core.safecrlf", "warn");
      write(dir, "r", "r\n");
      committed(git, "s");
      write(dir, "t", "t\n");
    },
    argv: ["add", "-A"],
  },
  {
    name: "stash push -u keeps a nested repository and saves the other files",
    setup: (git, dir) => (nested(git, dir), base(git), write(dir, "y", "y\n")),
    argv: ["stash", "push", "-u"],
    stdout: false,
  },
  {
    name: "stash push -u with only a nested repository untracked",
    setup: (git, dir) => (nested(git, dir), base(git)),
    argv: ["stash", "push", "-u"],
    stdout: false,
  },
];

for (const item of cases) test(item.name, () => compare(item));
