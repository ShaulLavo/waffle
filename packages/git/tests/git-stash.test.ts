import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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

/** Native Git without its output, for setup steps that warn. */
function quietly(dir: string, ...args: string[]) {
  execFileSync("git", args, { cwd: dir, env: environment, stdio: "ignore" });
}

/** HEAD has `sub/t`, which `git rm --cached` removed from the index. */
function headOnlyFile(git: Native, dir: string, cached: boolean) {
  write(dir, "sub/t", "t\n");
  git("add", "sub/t");
  git("commit", "-q", "-m", "t");
  git("rm", "-q", ...(cached ? ["--cached"] : []), "sub/t");
}

/**
 * Setups where `sub` is a repository staged as a gitlink and HEAD's `sub/t` is in the work tree
 * inside it, so native's work-tree index would hold `sub` and `sub/t`. Native Git 2.56 refuses
 * the stash before it writes anything.
 */
function cachedClash(git: Native, dir: string) {
  headOnlyFile(git, dir, true);
  git("init", "-q", "-b", "main", "sub");
  git("-C", "sub", "commit", "-q", "--allow-empty", "-m", "nested");
  quietly(dir, "add", "sub");
}

/**
 * `cachedClash` with `core.autocrlf` and `sub/t` holding CRLF and LF lines. Native converts the
 * file before it adds it: `core.safecrlf` true refuses the conversion instead of the clash, and
 * `warn` prints its warning before the clash.
 */
const mixedEndings = (safecrlf: string) => (git: Native, dir: string) => {
  git("config", "core.autocrlf", "true");
  cachedClash(git, dir);
  git("config", "core.safecrlf", safecrlf);
  write(dir, "sub/t", "a\r\nb\n");
};

/**
 * `cachedClash` with `core.autocrlf` and CRLF and LF lines in `path`: a tracked `sub.a`, which
 * native adds before `sub/t` in index order, or an untracked `loose`, which `-u` saves before
 * any tracked path, so its refusal or warning comes first.
 */
const mixedBeside = (path: string, safecrlf: string) => (git: Native, dir: string) => {
  git("config", "core.autocrlf", "true");
  if (path === "sub.a") {
    write(dir, path, "x\n");
    git("add", path);
  }
  cachedClash(git, dir);
  git("config", "core.safecrlf", safecrlf);
  write(dir, path, "a\r\nb\n");
};

/**
 * `setup` with an untracked repository `z-nested` beside it. Native's `update-index` takes the
 * untracked paths in order, so `loose`'s refusal stops it before `Ignoring path z-nested/`, and
 * `loose`'s warning comes first.
 */
const besideNested = (setup: (git: Native, dir: string) => void) => (git: Native, dir: string) => {
  setup(git, dir);
  git("init", "-q", "-b", "main", "z-nested");
  git("-C", "z-nested", "commit", "-q", "--allow-empty", "-m", "nested");
};

const gitlinkClashes: readonly (readonly [string, (git: Native, dir: string) => void])[] = [
  ["HEAD's file left by rm --cached", cachedClash],
  ["mixed line endings with core.safecrlf true", mixedEndings("true")],
  ["mixed line endings with core.safecrlf warn", mixedEndings("warn")],
  ["a tracked sub.a with mixed endings and core.safecrlf true", mixedBeside("sub.a", "true")],
  ["a tracked sub.a with mixed endings and core.safecrlf warn", mixedBeside("sub.a", "warn")],
  ["an untracked loose with mixed endings and core.safecrlf true", mixedBeside("loose", "true")],
  ["an untracked loose with mixed endings and core.safecrlf warn", mixedBeside("loose", "warn")],
  [
    "an untracked loose before a nested z-nested and core.safecrlf true",
    besideNested(mixedBeside("loose", "true")),
  ],
  [
    "an untracked loose before a nested z-nested and core.safecrlf warn",
    besideNested(mixedBeside("loose", "warn")),
  ],
  [
    "HEAD's file the nested repository tracks and edits",
    (git, dir) => {
      headOnlyFile(git, dir, false);
      git("init", "-q", "-b", "main", "sub");
      write(dir, "sub/t", "t\n");
      git("-C", "sub", "add", "t");
      git("-C", "sub", "commit", "-q", "-m", "nested");
      quietly(dir, "add", "sub");
      write(dir, "sub/t", "edited\n");
    },
  ],
];

/** Every work-tree file with its bytes, outside the outer and nested metadata. */
function files(dir: string) {
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((path) => !path.split("/").includes(".git"))
    .toSorted()
    .map((path) => {
      try {
        return `${path} ${readFileSync(join(dir, path), "latin1")}`;
      } catch {
        return `${path}/`;
      }
    });
}

function refusal(dir: string, run: { status: number | null; stdout: string; stderr: string }) {
  const read = (...args: string[]) =>
    spawnSync("git", args, { cwd: dir, env: environment, encoding: "utf8" }).stdout;
  return {
    status: run.status,
    stdout: run.stdout,
    stderr: run.stderr,
    stash: read("for-each-ref", "refs/stash", "refs/heads"),
    index: read("ls-files", "--stage"),
    files: files(dir),
  };
}

/** The index's bytes, every ref and the reflogs, `HEAD` and the work tree's files. */
function untouchedState(dir: string) {
  const read = (...args: string[]) =>
    spawnSync("git", args, { cwd: dir, env: environment, encoding: "utf8" }).stdout;
  const meta = (path: string) => {
    const full = join(dir, ".git", path);
    return existsSync(full) && lstatSync(full).isFile() ? readFileSync(full, "latin1") : null;
  };
  const logs = existsSync(join(dir, ".git/logs"))
    ? readdirSync(join(dir, ".git/logs"), { recursive: true }).map(String).toSorted()
    : [];
  return {
    index: readFileSync(join(dir, ".git/index")),
    refs: read("for-each-ref", "--format=%(refname) %(objectname)"),
    head: meta("HEAD"),
    origHead: meta("ORIG_HEAD"),
    logs: logs.map((path) => [path, meta(join("logs", path))]),
    files: files(dir),
  };
}

/** A repository at `scratch/who` that `setup` prepared. */
function clashRepository(scratch: string, who: string, setup: (git: Native, dir: string) => void) {
  const dir = join(scratch, who);
  mkdirSync(dir);
  const git = nativeIn(dir);
  git("init", "-q", "-b", "main");
  setup(git, dir);
  return dir;
}

for (const [name, setup] of gitlinkClashes)
  for (const argv of [["stash"], ["stash", "push"], ["stash", "push", "-u"]])
    test(`${argv.join(" ")} refuses a staged gitlink over ${name}`, async () => {
      const scratch = mkdtempSync(join(tmpdir(), "waffle-git-stash-"));
      try {
        const native = clashRepository(scratch, "native", setup);
        const ran = spawnSync("git", argv, { cwd: native, env: environment, encoding: "utf8" });
        const expected = refusal(native, ran);
        // Bare `git stash` exits 1, `git stash push` 128.
        assert.equal(expected.status, argv.length === 1 ? 1 : 128);
        const ours = clashRepository(scratch, "waffle", setup);
        // Native rewrites its index's cached stat data, so only Waffle's is compared raw.
        const before = untouchedState(ours);
        const run = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
          argv,
          cwd: ours,
          env: environment,
        });
        assert.deepEqual(untouchedState(ours), before);
        assert.deepEqual(refusal(ours, run), expected);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });

/**
 * Native's reset unlinks a file before it writes HEAD's (`checkout_entry`), so an ignored hard
 * link to the edited file keeps the edit. Waffle wrote HEAD's bytes over the file in place, into
 * the link too. This is a repository at `scratch/who` with `f` edited and an ignored hard link
 * `keep` to it.
 */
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
