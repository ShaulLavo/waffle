import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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

/** Every work-tree entry: a directory, a file's mode and bytes, or a link's target bytes. */
function worktree(dir: string, base = ""): string[] {
  return readdirSync(join(dir, base))
    .sort()
    .flatMap((name) => {
      const path = base ? `${base}/${name}` : name;
      return path === ".git" ? [] : worktreeEntry(dir, path);
    });
}

function worktreeEntry(dir: string, path: string): string[] {
  const full = join(dir, path);
  const stats = lstatSync(full);
  if (stats.isSymbolicLink())
    return [`${path} -> ${readlinkSync(full, { encoding: "buffer" }).toString("hex")}`];
  if (stats.isDirectory()) return [`${path}/`].concat(worktree(dir, path));
  const digest = createHash("sha1").update(readFileSync(full)).digest("hex");
  return [`${path} ${(stats.mode & 0o777).toString(8)} ${digest}`];
}

/** What a command left behind, read by native Git and from the work tree. */
function state(dir: string, exit: number | null) {
  const read = (...args: string[]) =>
    spawnSync("git", args, { cwd: dir, env: environment, encoding: "utf8" }).stdout;
  return {
    exit,
    worktree: worktree(dir),
    index: read("ls-files", "--stage"),
    stash: read("rev-parse", "-q", "--verify", "stash@{0}^{tree}"),
    head: read("rev-parse", "HEAD"),
  };
}

async function waffle(dir: string, argv: readonly string[]) {
  const result = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
    argv,
    cwd: dir,
    env: environment,
  });
  return result.status;
}

interface Case {
  readonly setup: (git: Native, dir: string) => void;
  readonly argv: readonly string[];
}

/** `f` and `g` committed, plus whatever `extra` adds before the commit. */
function base(git: Native, dir: string, extra = () => {}) {
  write(dir, "f", "f\n");
  write(dir, "g", "g\n");
  extra();
  git("add", "-A");
  git("commit", "-q", "-m", "base");
}

const cases: Record<string, Case> = {
  "stash push resets a stashed mode change": {
    setup(git, dir) {
      base(git, dir);
      chmodSync(join(dir, "f"), 0o755);
      write(dir, "g", "edited\n");
    },
    argv: ["stash", "push"],
  },
  "stash push resets a retargeted symbolic link": {
    setup(git, dir) {
      base(git, dir, () => symlinkSync("f", join(dir, "link")));
      rmSync(join(dir, "link"));
      symlinkSync("g", join(dir, "link"));
    },
    argv: ["stash", "push"],
  },
  "stash push removes the directories of a staged new file": {
    setup(git, dir) {
      base(git, dir);
      write(dir, "n/m/x", "x\n");
      git("add", "n");
    },
    argv: ["stash", "push"],
  },
  "stash push -u removes the directories of untracked files": {
    setup(git, dir) {
      base(git, dir, () => write(dir, ".gitignore", "*.log\n"));
      write(dir, "f", "edited\n");
      write(dir, "u/v/y", "y\n");
      write(dir, "kept/z", "z\n");
      write(dir, "kept/ignored.log", "log\n");
    },
    argv: ["stash", "push", "-u"],
  },
  "stash push with core.autocrlf input": {
    setup(git, dir) {
      git("config", "core.autocrlf", "input");
      base(git, dir);
      write(dir, "f", "x\r\ny\r\n");
    },
    argv: ["stash", "push"],
  },
  "add with core.autocrlf input": {
    setup(git, dir) {
      git("config", "core.autocrlf", "input");
      base(git, dir);
      write(dir, "f", "x\r\ny\r\n");
    },
    argv: ["add", "f"],
  },
  "checkout removes a directory it emptied": {
    setup(git, dir) {
      base(git, dir);
      git("checkout", "-q", "-b", "deep");
      write(dir, "n/m/x", "x\n");
      git("add", "n");
      git("commit", "-q", "-m", "deep");
    },
    argv: ["checkout", "main"],
  },
  "checkout writes a symbolic link target that is not UTF-8": {
    setup(git, dir) {
      base(git, dir);
      git("checkout", "-q", "-b", "raw");
      symlinkSync(Buffer.from("lost\xff", "latin1"), join(dir, "link"));
      git("add", "link");
      git("commit", "-q", "-m", "raw");
      git("checkout", "-q", "main");
    },
    argv: ["checkout", "raw"],
  },
};

for (const [name, { setup, argv }] of Object.entries(cases))
  test(`${name}, as native Git does`, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-git-stash-parity-"));
    try {
      const fixture = join(scratch, "fixture");
      mkdirSync(fixture);
      const git = nativeIn(fixture);
      git("init", "-q", "-b", "main");
      setup(git, fixture);
      const ours = join(scratch, "waffle");
      const theirs = join(scratch, "native");
      cpSync(fixture, ours, { recursive: true, verbatimSymlinks: true });
      cpSync(fixture, theirs, { recursive: true, verbatimSymlinks: true });
      const actual = state(ours, await waffle(ours, argv));
      const native = spawnSync("git", argv, { cwd: theirs, env: environment });
      assert.deepEqual(actual, state(theirs, native.status), `git ${argv.join(" ")}`);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

/** Index entries Waffle cannot compare as native does are refused before any write. */
for (const [name, flag, expected] of [
  ["skip-worktree", "--skip-worktree", "index version 3 is not supported"],
  ["assume-unchanged", "--assume-unchanged", "assume-unchanged index entries are not supported"],
] as const)
  test(`stash push refuses an index with ${name} entries and changes nothing`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "waffle-git-stash-parity-"));
    try {
      const git = nativeIn(dir);
      git("init", "-q", "-b", "main");
      base(git, dir);
      git("update-index", flag, "g");
      write(dir, "f", "edited\n");
      const before = { files: worktree(dir), index: readFileSync(join(dir, ".git/index")) };
      const result = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
        argv: ["stash", "push"],
        cwd: dir,
        env: environment,
      });
      assert.equal(result.status, 128);
      assert.match(result.stderr, new RegExp(`^git: ${expected}`));
      const after = { files: worktree(dir), index: readFileSync(join(dir, ".git/index")) };
      assert.deepEqual(after, before);
      const stash = spawnSync("git", ["rev-parse", "-q", "--verify", "refs/stash"], { cwd: dir });
      assert.equal(stash.status, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
