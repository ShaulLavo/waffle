import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  chmodSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runGit } from "../src/git-command.ts";
import { nodeGitFilesystem } from "../src/node-filesystem.ts";
import { caseInsensitive } from "./helpers/case-insensitive-filesystem.ts";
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
 * Branch `other` tracks `sub/t`; on `main`, `sub` is a nested repository with `t` edited since
 * its commit, which checking out `other` would overwrite.
 */
function incoming(git: Native, dir: string) {
  base(git);
  git("checkout", "-q", "-b", "other");
  write(dir, "sub/t", "other\n");
  git("add", "sub/t");
  git("commit", "-q", "-m", "other");
  git("checkout", "-q", "main");
  nested(git, dir);
  write(dir, "sub/t", "edited\n");
}

/** HEAD has `sub/t`, which the index no longer has, and `sub` is now a nested repository. */
function replacedFiles(git: Native, dir: string) {
  write(dir, "sub/t", "t\n");
  git("add", "sub/t");
  git("commit", "-q", "-m", "t");
  git("rm", "-q", "--cached", "sub/t");
  committed(git, "sub");
}

/** A stash that adds `sub/t`, then a nested repository at `sub` with its own `t`. */
function stashedIntoRepository(git: Native, dir: string) {
  base(git);
  write(dir, "sub/t", "stashed\n");
  git("add", "sub/t");
  git("stash", "push", "-q", "-u");
  nested(git, dir);
}

/** `replacedFiles` with HEAD's `sub/t` edited inside the nested repository, and `sub/u`. */
function editedInRepository(git: Native, dir: string) {
  replacedFiles(git, dir);
  write(dir, "sub/t", "edited\n");
  write(dir, "sub/u", "u\n");
}

/** `sub/t`, which `sub/` ignores, was forced into HEAD and is gone from the index. */
function ignoredFiles(git: Native, dir: string) {
  write(dir, ".gitignore", "sub/\n");
  git("add", ".gitignore");
  write(dir, "sub/t", "t\n");
  git("add", "-f", "sub/t");
  git("commit", "-q", "-m", "t");
  git("rm", "-q", "--cached", "sub/t");
  committed(git, "sub");
}

/**
 * `sub` is a detached linked work tree of `up` whose HEAD names `refs/worktree/a`, which names
 * `refs/worktree/b`, which names the shared branch `side`, packed into `up` or loose there.
 */
function linkedChain(git: Native, dir: string, packed: boolean) {
  const upstream = join(dir, "..", "up");
  committed(git, upstream);
  git("-C", upstream, "branch", "side");
  if (packed) git("-C", upstream, "pack-refs", "--all");
  git("-C", upstream, "worktree", "add", "-q", "--detach", join(dir, "sub"));
  git("-C", "sub", "symbolic-ref", "refs/worktree/b", "refs/heads/side");
  git("-C", "sub", "symbolic-ref", "refs/worktree/a", "refs/worktree/b");
  git("-C", "sub", "symbolic-ref", "HEAD", "refs/worktree/a");
  base(git);
}

/** HEAD and the index have a file `sub`, which a nested repository replaced. */
function replacedFile(git: Native, dir: string) {
  write(dir, "sub", "s\n");
  git("add", "sub");
  git("commit", "-q", "-m", "s");
  rmSync(join(dir, "sub"));
  committed(git, "sub");
}

/** Native Git without its output, for setup steps that warn. */
function quietly(dir: string, ...args: string[]) {
  execFileSync("git", args, { cwd: dir, env: environment, stdio: "ignore" });
}

/**
 * HEAD has `sub/t`, which `git rm` removed; `sub` is now a repository staged as a gitlink, whose
 * own `t` is edited. Native's stash refuses it: its work-tree index would hold `sub` as both.
 */
function gitlinkOverFile(git: Native, dir: string) {
  write(dir, "sub/t", "t\n");
  git("add", "sub/t");
  git("commit", "-q", "-m", "t");
  git("rm", "-q", "sub/t");
  nested(git, dir);
  quietly(dir, "add", "-A");
  write(dir, "sub/t", "edited\n");
}

/**
 * With `core.ignoreCase`, the index has a gitlink `ä` and the work tree an untracked `Ä/new.txt`,
 * which native tells apart: its index lookups fold ASCII letters only.
 */
function unicodeGitlink(git: Native, dir: string) {
  git("config", "core.ignorecase", "true");
  base(git);
  committed(git, "ä");
  quietly(dir, "add", "ä");
  write(dir, "Ä/new.txt", "n\n");
}

/** A nested repository whose loose branch has a NUL and more bytes after its object ID. */
function nulAfterObjectId(git: Native, dir: string) {
  committed(git, "sub");
  const ref = join(dir, "sub/.git/refs/heads/main");
  writeFileSync(ref, `${readFileSync(ref, "utf8").trim()}\0junk\n`);
}

const ignoringCase = (setup: Case["setup"]): Case["setup"] => (git, dir) => {
  git("config", "core.ignorecase", "true");
  setup(git, dir);
};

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
      if (stats.isSymbolicLink()) return [`${path} -> ${readlinkSync(join(dir, path))}`];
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
    saved: read("ls-tree", "-r", "stash@{0}"),
    staged: read("ls-tree", "-r", "stash@{0}^2"),
    untracked: read("ls-tree", "-r", "--name-only", "stash@{0}^3"),
  };
}

interface Case {
  readonly name: string;
  readonly setup: (git: Native, dir: string) => void;
  readonly argv: readonly string[];
  /**
   * Leave the messages out: Waffle's `stash push` does not print native's `Saved working
   * directory` or `No local changes` lines yet (`stdout`), its checkout refuses with its own
   * words, and its reset does not warn that a gitlink's directory stays (`messages`).
   */
  readonly stdout?: false;
  readonly messages?: false;
  readonly skip?: boolean;
}

async function compare({ setup, argv, stdout, messages }: Case) {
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
      if (stdout === false || messages === false) result.stdout = "";
      if (messages === false) result.stderr = "";
      results.push(result);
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
  {
    name: "checkout refuses to overwrite an edited file in a nested repository",
    setup: (git, dir) => incoming(git, dir),
    argv: ["checkout", "other"],
    messages: false,
  },
  {
    name: "switch refuses to overwrite an edited file in a nested repository",
    setup: (git, dir) => incoming(git, dir),
    argv: ["switch", "other"],
    messages: false,
  },
  {
    name: "a fast-forward merge refuses to overwrite an edited file in a nested repository",
    setup: (git, dir) => incoming(git, dir),
    argv: ["merge", "other"],
    messages: false,
  },
  {
    name: "status hides a nested repository a directory-only rule ignores",
    setup: (git, dir) => (nested(git, dir), write(dir, ".gitignore", "sub/\n")),
    argv: status,
  },
  {
    name: "add -A skips a nested repository a directory-only rule ignores",
    setup: (git, dir) => (nested(git, dir), write(dir, ".gitignore", "sub/\n")),
    argv: ["add", "-A"],
  },
  {
    name: "stash push -u leaves an ignored nested repository out",
    setup: (git, dir) => {
      nested(git, dir);
      write(dir, ".gitignore", "sub/\n");
      git("add", ".gitignore");
      base(git);
    },
    argv: ["stash", "push", "-u"],
    stdout: false,
  },
  {
    name: "status hides a nested repository below an ignored directory",
    setup: (git, dir) => (committed(git, "d/sub"), write(dir, ".gitignore", "d/\n")),
    argv: status,
  },
  {
    name: "add -A skips a nested repository below an ignored directory",
    setup: (git, dir) => (committed(git, "d/sub"), write(dir, ".gitignore", "d/\n")),
    argv: ["add", "-A"],
  },
  {
    name: "add stages a linked work tree's HEAD through its commondir",
    setup: (git, dir) => {
      const source = join(dir, "..", "source");
      committed(git, source);
      git("-C", source, "worktree", "add", "-q", join(dir, "sub"));
    },
    argv: ["add", "-A"],
  },
  {
    name: "status lists a nested repository beside the files HEAD has in it",
    setup: (git, dir) => replacedFiles(git, dir),
    argv: status,
  },
  {
    name: "add -A stages a nested repository where HEAD has files",
    setup: (git, dir) => replacedFiles(git, dir),
    argv: ["add", "-A"],
  },
  {
    name: "status shows a tracked file a nested repository replaced as changed in type",
    setup: (git, dir) => replacedFile(git, dir),
    argv: status,
  },
  {
    name: "add -A stages the gitlink of a nested repository that replaced a tracked file",
    setup: (git, dir) => replacedFile(git, dir),
    argv: ["add", "-A"],
  },
  {
    name: "add -A stages the gitlink of a nested repository that replaced a file only HEAD has",
    setup: (git, dir) => (replacedFile(git, dir), git("rm", "-q", "--cached", "sub")),
    argv: ["add", "-A"],
  },
  {
    name: "status enters a directory whose .git links to an empty directory",
    setup: (_, dir) => {
      mkdirSync(join(dir, "sub"));
      mkdirSync(join(dir, "empty"));
      symlinkSync("../empty", join(dir, "sub/.git"));
      write(dir, "sub/t", "t\n");
    },
    argv: status,
  },
  {
    name: "add enters a directory whose .git links to the work tree's own gitdir",
    setup: (_, dir) => {
      mkdirSync(join(dir, "sub"));
      symlinkSync("../.git", join(dir, "sub/.git"));
      write(dir, "sub/t", "t\n");
    },
    argv: ["add", "-A"],
  },
  {
    name: "status lists a nested repository whose gitfile cannot be read",
    setup: (_, dir) => {
      write(dir, "sub/.git", "gitdir: x\n");
      chmodSync(join(dir, "sub/.git"), 0);
      write(dir, "sub/t", "t\n");
    },
    argv: status,
    skip: process.getuid?.() === 0,
  },
  {
    name: "add refuses a nested HEAD of the null object ID",
    setup: (git, dir) => {
      committed(git, "sub");
      write(dir, "sub/.git/HEAD", `${"0".repeat(40)}\n`);
    },
    argv: ["add", "-A"],
  },
  {
    name: "add refuses a nested HEAD with bytes after its object ID",
    setup: (git, dir) => {
      committed(git, "sub");
      write(dir, "sub/.git/HEAD", `${git("-C", "sub", "rev-parse", "HEAD").trim()}junk\n`);
    },
    argv: ["add", "-A"],
  },
  {
    name: "add takes a nested HEAD whose object ID a space ends",
    setup: (git, dir) => {
      committed(git, "sub");
      write(dir, "sub/.git/HEAD", `${git("-C", "sub", "rev-parse", "HEAD").trim()} junk\n`);
    },
    argv: ["add", "-A"],
  },
  {
    name: "stash push -u keeps a nested repository whose gitfile path ends in a space",
    setup: (git, dir) => {
      git("init", "-q", "--separate-git-dir", join(dir, "..", "meta "), "sub");
      git("-C", "sub", "commit", "-q", "--allow-empty", "-m", "nested");
      write(dir, "sub/t", "t\n");
      base(git);
    },
    argv: ["stash", "push", "-u"],
    stdout: false,
  },
  {
    name: "stash push -u keeps a nested repository whose gitfile reaches it through a link",
    setup: (git, dir) => {
      mkdirSync(join(dir, "../x/y"), { recursive: true });
      git("init", "-q", "--separate-git-dir", join(dir, "../x/meta"), "sub");
      git("-C", "sub", "commit", "-q", "--allow-empty", "-m", "nested");
      symlinkSync("../../x/y", join(dir, "sub/alias"));
      write(dir, "sub/.git", "gitdir: alias/../meta\n");
      write(dir, "sub/t", "t\n");
      base(git);
    },
    argv: ["stash", "push", "-u"],
    stdout: false,
  },
  {
    name: "add ranks an operand written sub/. as naming the nested repository",
    setup: (git, dir) => nested(git, dir),
    argv: ["add", "sub/.", "sub/t"],
  },
  {
    name: "status ranks an operand written sub/. as naming the nested repository",
    setup: (git, dir) => nested(git, dir),
    argv: status.concat("sub/.", "sub/t"),
  },
  {
    name: "stash apply refuses to overwrite a file inside a nested repository",
    setup: stashedIntoRepository,
    argv: ["stash", "apply"],
    stdout: false,
  },
  {
    name: "stash apply --index refuses to overwrite a file inside a nested repository",
    setup: stashedIntoRepository,
    argv: ["stash", "apply", "--index"],
    stdout: false,
  },
  {
    name: "status lists HEAD's file inside a nested repository without a work-tree change",
    setup: editedInRepository,
    argv: status,
  },
  {
    name: "stash push saves an edit to HEAD's file inside a nested repository",
    setup: editedInRepository,
    argv: ["stash", "push"],
    stdout: false,
  },
  {
    name: "stash push -u saves an edit to HEAD's file inside a nested repository",
    setup: editedInRepository,
    argv: ["stash", "push", "-u"],
    stdout: false,
  },
  {
    name: "status hides an ignored nested repository where HEAD has files",
    setup: ignoredFiles,
    argv: status,
  },
  {
    name: "add -A skips an ignored nested repository where HEAD has files",
    setup: ignoredFiles,
    argv: ["add", "-A"],
  },
  {
    name: "add stages a linked work tree whose HEAD names a ref of its own",
    setup: (git, dir) => {
      const upstream = join(dir, "..", "up");
      committed(git, upstream);
      git("-C", upstream, "worktree", "add", "-q", "--detach", join(dir, "sub"));
      git("-C", "sub", "update-ref", "refs/worktree/x", "HEAD");
      git("-C", "sub", "symbolic-ref", "HEAD", "refs/worktree/x");
      base(git);
    },
    argv: ["add", "-A"],
  },
  {
    name: "add refuses a nested HEAD naming a ref followed by other words",
    setup: (git, dir) => {
      committed(git, "sub");
      write(dir, "sub/.git/HEAD", "ref: refs/heads/main trailing words\n");
    },
    argv: ["add", "-A"],
  },
  {
    name: "status enters a directory whose objects directory cannot be searched",
    setup: (git, dir) => {
      git("init", "-q", "sub");
      write(dir, "sub/t", "t\n");
      const objects = join(dir, "sub/.git/objects");
      for (const name of readdirSync(objects)) rmSync(join(objects, name), { recursive: true });
      chmodSync(objects, 0o600);
    },
    argv: status,
  },
  {
    name: "status enters a directory whose gitfile is over 1 MiB",
    setup: (git, dir) => {
      git("init", "-q", "--separate-git-dir", join(dir, "..", "meta"), "sub");
      git("-C", "sub", "commit", "-q", "--allow-empty", "-m", "nested");
      write(dir, "sub/t", "t\n");
      const named = readFileSync(join(dir, "sub/.git"), "utf8");
      writeFileSync(join(dir, "sub/.git"), named + "\n".repeat(1100000));
    },
    argv: status,
  },
  {
    name: "stash push -u leaves the files of a repository staged as a gitlink",
    setup: (git, dir) => (base(git), nested(git, dir), git("add", "-A"), write(dir, "y", "y\n")),
    argv: ["stash", "push", "-u"],
    messages: false,
  },
  {
    name: "stash push -u with only a staged gitlink saves nothing",
    setup: (git, dir) => (base(git), nested(git, dir), git("add", "-A")),
    argv: ["stash", "push", "-u"],
    stdout: false,
  },
  {
    name: "add -A keeps a staged gitlink as one entry",
    setup: (git, dir) => {
      base(git);
      nested(git, dir);
      git("add", "-A");
      write(dir, "sub/v", "v\n");
    },
    argv: ["add", "-A"],
  },
  {
    name: "add stages a linked work tree whose own ref names a shared branch",
    setup: (git, dir) => linkedChain(git, dir, false),
    argv: ["add", "-A"],
  },
  {
    name: "add stages a linked work tree whose own ref names a packed branch",
    setup: (git, dir) => linkedChain(git, dir, true),
    argv: ["add", "-A"],
  },
  {
    // `core.preferSymlinkRefs` writes HEAD so; Git 2.56 warns that the setting is going away.
    name: "add stages a nested HEAD that links to a packed branch",
    setup: (git, dir) => {
      committed(git, "sub");
      git("-C", "sub", "pack-refs", "--all");
      rmSync(join(dir, "sub/.git/HEAD"));
      symlinkSync("refs/heads/main", join(dir, "sub/.git/HEAD"));
      base(git);
    },
    argv: ["add", "-A"],
  },
  {
    name: "add refuses a nested HEAD whose loose branch cannot be read",
    setup: (git, dir) => {
      committed(git, "sub");
      git("-C", "sub", "pack-refs", "--all", "--no-prune");
      chmodSync(join(dir, "sub/.git/refs/heads/main"), 0);
    },
    argv: ["add", "-A"],
  },
  {
    name: "add refuses a nested HEAD whose loose branch is a dangling link",
    setup: (git, dir) => {
      committed(git, "sub");
      git("-C", "sub", "pack-refs", "--all");
      symlinkSync("missing", join(dir, "sub/.git/refs/heads/main"));
    },
    argv: ["add", "-A"],
  },
  {
    name: "status sorts a file beside a directory by its full name",
    setup: (_git, dir) => {
      for (const path of ["a/b", "a.c", "a0"]) write(dir, path, `${path}\n`);
    },
    argv: status,
  },
  {
    name: "status sorts a nested repository by its name with the slash",
    setup: (git, dir) => (nested(git, dir), write(dir, "sub.z", "z\n"), write(dir, "sub0", "0\n")),
    argv: status,
  },
  {
    name: "add -A keeps a gitlink staged over a removed file",
    setup: gitlinkOverFile,
    argv: ["add", "-A"],
  },
  {
    name: "add -A keeps a gitlink staged over a removed file with core.ignoreCase",
    setup: ignoringCase(gitlinkOverFile),
    argv: ["add", "-A"],
  },
  {
    name: "stash push refuses a gitlink staged over a removed file before it saves",
    setup: gitlinkOverFile,
    argv: ["stash", "push"],
  },
  {
    name: "stash push refuses a gitlink staged over a removed file with core.ignoreCase",
    setup: ignoringCase(gitlinkOverFile),
    argv: ["stash", "push"],
  },
  {
    name: "add -A stages a directory a gitlink matches only with non-ASCII letters folded",
    setup: unicodeGitlink,
    argv: ["add", "-A"],
  },
  {
    name: "stash push -u saves a directory a gitlink matches only with non-ASCII letters folded",
    setup: unicodeGitlink,
    argv: ["stash", "push", "-u"],
    messages: false,
  },
  {
    name: "config sets a value beside an invalid core.ignoreCase",
    setup: (git) => git("config", "core.ignorecase", "wat"),
    argv: ["config", "user.name", "N"],
  },
  {
    name: "status refuses an invalid core.ignoreCase",
    setup: (git, dir) => (git("config", "core.ignorecase", "wat"), write(dir, "y", "y\n")),
    argv: status,
  },
  {
    name: "add stages a nested HEAD whose loose branch has a NUL after its object ID",
    setup: nulAfterObjectId,
    argv: ["add", "-A"],
  },
];

for (const item of cases) test(item.name, { skip: item.skip }, () => compare(item));

/**
 * With `core.ignoreCase`, a case-insensitive filesystem finds a nested repository's `.git` under
 * the name `.GIT`. Native Git 2.56's results, recorded on an ext4 casefold directory: `?? sub/`,
 * a gitlink to `sub`'s HEAD, and a stash that leaves `sub` as it was.
 */
async function caseInsensitiveRepository(argv: readonly string[]) {
  const root = mkdtempSync(join(tmpdir(), "waffle-git-nested-case-"));
  const dir = join(root, "repo");
  mkdirSync(dir);
  const git = nativeIn(dir);
  git("init", "-q", "-b", "main");
  git("config", "core.ignorecase", "true");
  base(git);
  committed(git, "sub");
  renameSync(join(dir, "sub/.git"), join(dir, "sub/.GIT"));
  write(dir, "sub/t", "t\n");
  write(dir, "y", "y\n");
  const run = await captureGit((invocation) => runGit(caseInsensitive(dir), invocation), {
    argv,
    cwd: dir,
    env: environment,
  });
  return { root, dir, git, run };
}

test("status finds a nested repository's .GIT with core.ignoreCase", async () => {
  const { root, run } = await caseInsensitiveRepository(status);
  try {
    assert.equal(run.stdout, "?? sub/\n?? y\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("add -A stages a nested repository's .GIT as a gitlink with core.ignoreCase", async () => {
  const { root, git, run } = await caseInsensitiveRepository(["add", "-A"]);
  try {
    assert.equal(run.status, 0);
    assert.equal(
      git("ls-files", "--stage"),
      "160000 a6ec5a0462712bab8149e51bb001872a0b14ef11 0\tsub\n" +
        "100644 975fbec8256d3e8a3797e7a3611380f27c49f4ac 0\ty\n",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stash push -u leaves a nested repository's .GIT with core.ignoreCase", async () => {
  const { root, dir, git, run } = await caseInsensitiveRepository(["stash", "push", "-u"]);
  try {
    assert.equal(run.status, 0);
    assert.equal(git("ls-tree", "-r", "--name-only", "stash@{0}^3"), "y\n");
    assert.deepEqual(readdirSync(join(dir, "sub")).sort(), [".GIT", "t"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * With `core.ignoreCase`, the index's gitlink `sub` names the directory now spelled `SUB`, with
 * or without a repository in it. Native Git 2.56's results, recorded on an ext4 casefold
 * directory: one gitlink at `sub`, which `add -A` keeps and `stash push -u` saves, and the
 * directory's files left as they were. Native also prints the gitlink's own `A` status line, which
 * Waffle does not print for any staged gitlink yet.
 */
async function renamedGitlink(argv: readonly string[], repository: boolean) {
  const root = mkdtempSync(join(tmpdir(), "waffle-git-nested-case-"));
  const dir = join(root, "repo");
  mkdirSync(dir);
  const git = nativeIn(dir);
  git("init", "-q", "-b", "main");
  git("config", "core.ignorecase", "true");
  base(git);
  committed(git, "sub");
  execFileSync("git", ["add", "sub"], { cwd: dir, env: environment, stdio: "ignore" });
  if (!repository) rmSync(join(dir, "sub/.git"), { recursive: true });
  write(dir, "sub/t", "t\n");
  write(dir, "sub/deep/child", "c\n");
  write(dir, "y", "y\n");
  renameSync(join(dir, "sub"), join(dir, "SUB"));
  const run = await captureGit((invocation) => runGit(caseInsensitive(dir), invocation), {
    argv,
    cwd: dir,
    env: environment,
  });
  return { root, dir, git, run };
}

const gitlinkFiles = ["deep", "deep/child", "t"];

for (const repository of [true, false]) {
  const spelled = repository ? "a repository" : "a directory";

  test(`status lists no files of ${spelled} staged as sub and spelled SUB`, async () => {
    const { root, run } = await renamedGitlink(status, repository);
    try {
      assert.equal(run.status, 0);
      assert.doesNotMatch(run.stdout, /SUB/u);
      assert.match(run.stdout, /^\?\? y$/mu);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test(`add -A keeps one gitlink for ${spelled} staged as sub and spelled SUB`, async () => {
    const { root, git, run } = await renamedGitlink(["add", "-A"], repository);
    try {
      assert.equal(run.status, 0);
      assert.equal(
        git("ls-files", "--stage"),
        "160000 a6ec5a0462712bab8149e51bb001872a0b14ef11 0\tsub\n" +
          "100644 975fbec8256d3e8a3797e7a3611380f27c49f4ac 0\ty\n",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test(`stash push -u leaves ${spelled} staged as sub and spelled SUB`, async () => {
    const { root, dir, git, run } = await renamedGitlink(["stash", "push", "-u"], repository);
    try {
      assert.equal(run.status, 0);
      assert.equal(git("ls-files", "--stage"), "");
      const gitlink = "160000 commit a6ec5a0462712bab8149e51bb001872a0b14ef11\tsub\n";
      assert.equal(git("ls-tree", "-r", "stash@{0}"), gitlink);
      assert.equal(git("ls-tree", "-r", "stash@{0}^2"), gitlink);
      assert.equal(git("ls-tree", "-r", "--name-only", "stash@{0}^3"), "y\n");
      const files = readdirSync(join(dir, "SUB"), { recursive: true }).map(String);
      assert.deepEqual(
        files.filter((path) => !path.startsWith(".git")).sort(),
        gitlinkFiles,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("status lists a directory a gitlink matches only with non-ASCII letters folded", async () => {
  const root = mkdtempSync(join(tmpdir(), "waffle-git-nested-"));
  try {
    const dir = join(root, "repo");
    mkdirSync(dir);
    const git = nativeIn(dir);
    git("init", "-q", "-b", "main");
    unicodeGitlink(git, dir);
    // Waffle does not quote a name as `core.quotePath` asks yet.
    git("config", "core.quotePath", "false");
    const run = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
      argv: status,
      cwd: dir,
      env: environment,
    });
    // Native's first line is the staged gitlink's, which Waffle does not print for any staged
    // gitlink yet.
    assert.equal(git(...status), "A  ä\n?? Ä/new.txt\n");
    assert.equal(run.stdout, "?? Ä/new.txt\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Runs `argv` through Waffle on `setup`'s repository as a case-insensitive filesystem shows it. */
async function caseInsensitiveRun(setup: Case["setup"], argv: readonly string[]) {
  const root = mkdtempSync(join(tmpdir(), "waffle-git-nested-case-"));
  const dir = join(root, "repo");
  mkdirSync(dir);
  const git = nativeIn(dir);
  git("init", "-q", "-b", "main");
  setup(git, dir);
  const run = await captureGit((invocation) => runGit(caseInsensitive(dir), invocation), {
    argv,
    cwd: dir,
    env: environment,
  });
  return { root, dir, git, run };
}

// Native Git 2.56's results for `gitlinkOverFile` on an ext4 casefold directory match its
// results on a case-sensitive one: `add -A` keeps the gitlink and `stash push` saves nothing.
const gitlinkStage = "160000 c88f9d9c74b99796fa834df7bb96af4d4e31d1b9 0\tsub\n";

test("add -A keeps a gitlink over a removed file on a case-insensitive filesystem", async () => {
  const setup = ignoringCase(gitlinkOverFile);
  const { root, git, run } = await caseInsensitiveRun(setup, ["add", "-A"]);
  try {
    assert.equal(run.status, 0);
    assert.equal(git("ls-files", "--stage"), gitlinkStage);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stash push refuses a gitlink over a removed file case-insensitively", async () => {
  const { root, git, run } = await caseInsensitiveRun(ignoringCase(gitlinkOverFile), [
    "stash",
    "push",
  ]);
  try {
    assert.equal(run.status, 128);
    assert.equal(
      run.stderr,
      "error: 'sub/t' appears as both a file and as a directory\n" +
        "error: sub/t: cannot add to the index - missing --add option?\n" +
        "fatal: Unable to process path sub/t\n" +
        "Cannot save the current worktree state\n",
    );
    assert.equal(git("for-each-ref", "refs/stash"), "");
    assert.equal(git("ls-files", "--stage"), gitlinkStage);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * With `core.ignoreCase`, the gitlink `ä` is staged, then its directory renamed `Ä`, which a
 * casefold directory finds under either name. Native Git 2.56's results there: status lists
 * `Ä/` as a repository of its own, `add -A` stages it beside `ä`, and `stash push -u` saves
 * `ä`'s gitlink and the untracked `y`, leaving `Ä` where it is.
 */
function renamedUnicodeGitlink(git: Native, dir: string) {
  git("config", "core.ignorecase", "true");
  base(git);
  committed(git, "ä");
  quietly(dir, "add", "ä");
  renameSync(join(dir, "ä"), join(dir, "Ä"));
  write(dir, "y", "y\n");
}

const emptyCommit = "a6ec5a0462712bab8149e51bb001872a0b14ef11";

test("status lists a gitlink's directory renamed to a non-ASCII letter's other case", async () => {
  const quoteless: Case["setup"] = (git, dir) => {
    renamedUnicodeGitlink(git, dir);
    git("config", "core.quotePath", "false");
  };
  const { root, run } = await caseInsensitiveRun(quoteless, status);
  try {
    assert.equal(run.status, 0);
    // Native also prints the staged gitlink's line, `A  ä`, first.
    assert.equal(run.stdout, "?? y\n?? Ä/\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("add -A stages a gitlink's directory renamed to a non-ASCII letter's other case", async () => {
  const { root, git, run } = await caseInsensitiveRun(renamedUnicodeGitlink, ["add", "-A"]);
  try {
    assert.equal(run.status, 0);
    assert.equal(
      git("ls-files", "--stage"),
      "100644 975fbec8256d3e8a3797e7a3611380f27c49f4ac 0\ty\n" +
        `160000 ${emptyCommit} 0\t"\\303\\204"\n` +
        `160000 ${emptyCommit} 0\t"\\303\\244"\n`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stash push -u saves a gitlink renamed to a non-ASCII letter's other case", async () => {
  const { root, dir, git, run } = await caseInsensitiveRun(renamedUnicodeGitlink, [
    "stash",
    "push",
    "-u",
  ]);
  try {
    assert.equal(run.status, 0);
    const gitlink = `160000 commit ${emptyCommit}\t"\\303\\244"\n`;
    assert.equal(git("ls-tree", "-r", "stash@{0}"), gitlink);
    assert.equal(git("ls-tree", "-r", "stash@{0}^2"), gitlink);
    assert.equal(git("ls-tree", "-r", "--name-only", "stash@{0}^3"), "y\n");
    assert.deepEqual(readdirSync(dir).sort(), [".git", "Ä"]);
    assert.deepEqual(readdirSync(join(dir, "Ä")), [".git"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
