import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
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
  GIT_AUTHOR_NAME: "Separate",
  GIT_AUTHOR_EMAIL: "separate@example.invalid",
  GIT_COMMITTER_NAME: "Separate",
  GIT_COMMITTER_EMAIL: "separate@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

function native(dir: string, ...args: string[]) {
  return execFileSync("git", args, { cwd: dir, env: environment, encoding: "utf8" });
}

async function waffle(dir: string, ...argv: string[]) {
  return captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
    argv,
    cwd: dir,
    env: environment,
  });
}

/**
 * What native Git reads back: HEAD, each ref's tree, every commit's tree and parent count, the
 * stash, status, and a pending merge. Trees rather than commit IDs, because Waffle's merge
 * subject says "into main" where native's omits it.
 */
function state(dir: string) {
  const read = (...args: string[]) =>
    spawnSync("git", args, { cwd: dir, env: environment, encoding: "utf8" }).stdout;
  return {
    head: read("symbolic-ref", "-q", "HEAD"),
    log: read("log", "--all", "--topo-order", "--format=%T %p").replace(/ (\w+)/gu, " parent"),
    refs: read("for-each-ref", "--format=%(refname) %(tree)"),
    stash: anonymous(read("stash", "list")),
    status: read("status", "--porcelain", "--untracked-files=all"),
    merging: read("rev-parse", "-q", "--verify", "MERGE_HEAD"),
  };
}

/**
 * `git init --separate-git-dir meta work`: `work/.git` is a file naming `meta`. `main` and
 * `other` both change `file`, so merging `other` conflicts; `side` adds a file. `gitfile` is the
 * `.git` file's content, so a test can write the relative form too.
 */
function fixture(scratch: string, gitfile?: string) {
  const work = join(scratch, "work");
  native(scratch, "init", "-q", "-b", "main", `--separate-git-dir=${join(scratch, "meta")}`, work);
  if (gitfile !== undefined) writeFileSync(join(work, ".git"), gitfile);
  const commit = (name: string, text: string) => {
    writeFileSync(join(work, name), text);
    native(work, "add", name);
    native(work, "commit", "-q", "-m", `${name} ${text.trim()}`);
  };
  commit("file", "base\n");
  native(work, "branch", "other");
  native(work, "branch", "side");
  commit("file", "main\n");
  native(work, "checkout", "-q", "other");
  commit("file", "other\n");
  native(work, "checkout", "-q", "side");
  commit("added", "side\n");
  native(work, "checkout", "-q", "main");
  return work;
}

const steps: readonly (readonly string[])[] = [
  ["checkout", "side"],
  ["switch", "main"],
  ["checkout", "-b", "fresh", "side"],
  ["switch", "main"],
  ["merge", "side"],
  ["merge", "other"],
  ["checkout", "side"],
  ["merge", "--abort"],
  ["merge", "other"],
  ["add", "file"],
  ["commit", "-m", "merged"],
  ["stash", "push"],
  ["stash", "list"],
  ["stash", "pop"],
  ["rev-parse", "--show-toplevel", "HEAD"],
];

/** Object IDs past the merge differ with its subject; tests compare trees instead. */
function anonymous(text: string) {
  return text.replace(/\b[0-9a-f]{7,40}\b/gu, "<oid>");
}

/** Run one command in both work trees; native Git's output is the reference. */
async function compare(ours: string, theirs: string, argv: readonly string[]) {
  const label = `git ${argv.join(" ")}`;
  const expected = spawnSync("git", argv, { cwd: theirs, env: environment, encoding: "utf8" });
  const actual = await waffle(ours, ...argv);
  assert.equal(actual.status, expected.status, `${label}: ${actual.stderr}`);
  if (argv[0] === "rev-parse" || argv.join(" ") === "stash list") {
    const shown = (text: string, work: string) => anonymous(text.replaceAll(work, "<work>"));
    assert.equal(shown(actual.stdout, ours), shown(expected.stdout, theirs), label);
  }
  assert.ok(statSync(join(ours, ".git")).isFile(), `${label} kept .git a file`);
  assert.deepEqual(state(ours), state(theirs), label);
}

for (const [name, gitfile] of [
  ["an absolute gitdir", undefined],
  ["a relative gitdir", "gitdir: ../meta\n"],
] as const)
  test(`commands use the metadata directory a .git file names: ${name}`, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
    try {
      // Fixed dates make both fixtures' objects identical.
      const [ours, theirs] = ["ours", "theirs"].map((side) => {
        mkdirSync(join(scratch, side));
        const work = fixture(join(scratch, side), gitfile);
        writeFileSync(join(work, "file"), "dirty\n");
        native(work, "stash", "-q");
        return work;
      });
      for (const argv of steps) {
        if (argv[0] === "stash" && argv[1] === "push")
          for (const work of [ours!, theirs!]) writeFileSync(join(work, "added"), "dirty\n");
        await compare(ours!, theirs!, argv);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

test("a linked worktree and a malformed .git file are refused", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    const work = fixture(scratch);
    native(work, "worktree", "add", "-q", join(scratch, "linked"), "side");
    const linked = await waffle(join(scratch, "linked"), "status");
    assert.deepEqual(linked, { status: 129, stdout: "", stderr: "git: linked worktrees are unsupported\n" });
    writeFileSync(join(work, ".git"), "nonsense\n");
    const malformed = await waffle(work, "status");
    assert.equal(malformed.status, 128);
    assert.equal(malformed.stderr, `git: invalid gitfile format: ${work}/.git\n`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("the raw-name preflight lists refs in the metadata directory a .git file names", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    const work = fixture(scratch);
    const meta = join(scratch, "meta");
    writeFileSync(Buffer.concat([Buffer.from(`${meta}/refs/heads/raw`), Buffer.of(0xff)]), "");
    const result = await waffle(work, "status", "--porcelain");
    assert.equal(result.status, 128);
    assert.match(result.stderr, /^git: EILSEQ: .*\/meta\/refs\/heads\/raw\\xff: /u);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
