import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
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

const environment = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_AUTHOR_NAME: "Branch delete",
  GIT_AUTHOR_EMAIL: "branch@example.invalid",
  GIT_COMMITTER_NAME: "Branch delete",
  GIT_COMMITTER_EMAIL: "branch@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

function git(dir: string, ...args: string[]) {
  return execFileSync("git", ["-C", dir].concat(args), { env: environment, encoding: "utf8" });
}

/** `main` checked out, `merged` at it, and `unmerged` one commit ahead. */
function fixture(dir: string) {
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "base");
  git(dir, "branch", "merged");
  git(dir, "checkout", "-q", "-b", "unmerged");
  git(dir, "commit", "-q", "--allow-empty", "-m", "side");
  git(dir, "checkout", "-q", "main");
}

function upstream(dir: string, name: string, remote: string, merge: string) {
  git(dir, "config", `branch.${name}.remote`, remote);
  git(dir, "config", `branch.${name}.merge`, merge);
}

/** What a delete leaves: the named refs as stored, HEAD, and the repository's config. */
function state(dir: string, refs: readonly string[]) {
  const packed = existsSync(join(dir, ".git/packed-refs"))
    ? readFileSync(join(dir, ".git/packed-refs"), "utf8")
    : "";
  return {
    refs: refs.map((ref) => {
      const loose = join(dir, ".git", ref);
      if (existsSync(loose)) return readFileSync(loose, "utf8");
      return packed.split("\n").some((line) => line.slice(41) === ref) ? "packed" : "-";
    }),
    head: readFileSync(join(dir, ".git/HEAD"), "utf8"),
    config: git(dir, "config", "--list", "--local"),
  };
}

/**
 * Run `argv` through native Git and Waffle on two copies of one fixture, and compare the exit
 * status, stdout, stderr with the work tree's path replaced, and the refs, HEAD and config.
 */
async function compare(
  argv: readonly string[],
  setup: (dir: string) => void,
  refs: readonly string[] = [`refs/heads/${argv.at(-1)}`],
) {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-branch-delete-"));
  try {
    const source = join(scratch, "source");
    mkdirSync(source);
    fixture(source);
    setup(source);
    const run = async (engine: "native" | "waffle") => {
      const dir = join(scratch, engine);
      cpSync(source, dir, { recursive: true, verbatimSymlinks: true });
      const result =
        engine === "native"
          ? spawnSync("git", argv, { cwd: dir, env: environment, encoding: "utf8" })
          : await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
              argv,
              cwd: dir,
              env: environment,
            });
      return {
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr.replaceAll(dir, "<dir>"),
        ...state(dir, refs),
      };
    };
    assert.deepEqual(await run("waffle"), await run("native"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("branch -d of a merged branch reports its abbreviated commit, as native Git does", () =>
  compare(["branch", "-d", "merged"], () => undefined));

test("branch -d of a packed merged branch reports its abbreviated commit, as native Git does", () =>
  compare(["branch", "-d", "merged"], (dir) => git(dir, "pack-refs", "--all")));

test("branch -d of an unmerged branch prints native's error and hints", () =>
  compare(["branch", "-d", "unmerged"], () => undefined));

test("branch -d of an unmerged branch drops the hints when advice.forceDeleteBranch is false", () =>
  compare(["branch", "-d", "unmerged"], (dir) =>
    git(dir, "config", "advice.forceDeleteBranch", "false"),
  ));

test("branch -d of a missing branch prints native's error", () =>
  compare(["branch", "-d", "absent"], () => undefined));

test("branch -d of the checked-out branch names the worktree, as native Git does", () =>
  compare(["branch", "-d", "main"], () => undefined));

test("branch -d of a dangling symbolic branch reports its target, as native Git does", () =>
  compare(["branch", "-d", "alias"], (dir) =>
    git(dir, "symbolic-ref", "refs/heads/alias", "refs/heads/absent"),
  ));

/**
 * Native `branch_merged` checks a branch against its upstream when that resolves to a commit,
 * else HEAD, and warns when the two disagree.
 */
test("branch -d of a branch merged into its upstream but not HEAD deletes it with a warning", () =>
  compare(["branch", "-d", "unmerged"], (dir) => {
    git(dir, "branch", "upstream", "unmerged");
    upstream(dir, "unmerged", ".", "refs/heads/upstream");
  }));

test("branch -d of a branch merged into HEAD but not its upstream keeps it with a warning", () =>
  compare(["branch", "-d", "unmerged"], (dir) => {
    git(dir, "branch", "upstream");
    upstream(dir, "unmerged", ".", "refs/heads/upstream");
    git(dir, "merge", "-q", "--ff-only", "unmerged");
  }));

test("branch -d of a branch whose upstream is missing checks it against HEAD", () =>
  compare(["branch", "-d", "merged"], (dir) =>
    upstream(dir, "merged", ".", "refs/heads/absent"),
  ));

test("branch -d of a branch whose local upstream is a short name finds the ref it abbreviates", () =>
  compare(["branch", "-d", "unmerged"], (dir) => {
    git(dir, "branch", "upstream", "unmerged");
    upstream(dir, "unmerged", ".", "upstream");
  }));

test("branch -d names the end of a symbolic upstream's chain in its warning", () =>
  compare(["branch", "-d", "unmerged"], (dir) => {
    git(dir, "branch", "upstream", "unmerged");
    git(dir, "symbolic-ref", "refs/heads/up", "refs/heads/upstream");
    upstream(dir, "unmerged", ".", "refs/heads/up");
  }));

test("branch -d maps a remote upstream through the remote's fetch refspec", () =>
  compare(["branch", "-d", "unmerged"], (dir) => {
    git(dir, "config", "remote.origin.url", "https://example.invalid/repo.git");
    git(dir, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
    git(dir, "update-ref", "refs/remotes/origin/side", "unmerged");
    upstream(dir, "unmerged", "origin", "refs/heads/side");
  }));

test("branch -d of a branch whose remote upstream no refspec maps checks it against HEAD", () =>
  compare(["branch", "-d", "unmerged"], (dir) => {
    git(dir, "config", "remote.origin.url", "https://example.invalid/repo.git");
    git(dir, "update-ref", "refs/remotes/origin/side", "unmerged");
    upstream(dir, "unmerged", "origin", "refs/heads/side");
  }));

test("branch -d of a branch that names no commit fails as native Git does", () =>
  compare(["branch", "-d", "blob"], (dir) => {
    const blob = execFileSync("git", ["-C", dir, "hash-object", "-w", "--stdin"], {
      env: environment,
      input: "blob\n",
      encoding: "utf8",
    }).trim();
    // Native `update-ref` refuses a branch that names no commit, so write it directly.
    writeFileSync(join(dir, ".git/refs/heads/blob"), `${blob}\n`);
  }));

test("branch -d of a branch whose object is missing fails as native Git does", () =>
  compare(["branch", "-d", "missing"], (dir) =>
    writeFileSync(join(dir, ".git/refs/heads/missing"), `${"1234567890".repeat(4)}\n`),
  ));

test("branch -d of a branch at a tag of a blob names the tag as a blob, as native Git does", () =>
  compare(["branch", "-d", "tagged"], (dir) => {
    const blob = execFileSync("git", ["-C", dir, "hash-object", "-w", "--stdin"], {
      env: environment,
      input: "blob\n",
      encoding: "utf8",
    }).trim();
    git(dir, "tag", "-a", "-m", "blob", "blob-tag", blob);
    writeFileSync(join(dir, ".git/refs/heads/tagged"), git(dir, "rev-parse", "blob-tag"));
  }));

test("branch -d of a branch at a tag of a merged commit reports the tag, as native Git does", () =>
  compare(["branch", "-d", "tagged"], (dir) => {
    git(dir, "tag", "-a", "-m", "base", "base-tag", "main");
    writeFileSync(join(dir, ".git/refs/heads/tagged"), git(dir, "rev-parse", "base-tag"));
  }));

/** HEAD names `main` through the symbolic branch `alias`, so native has `main` checked out. */
function headThroughAlias(dir: string) {
  git(dir, "symbolic-ref", "refs/heads/alias", "refs/heads/main");
  git(dir, "symbolic-ref", "HEAD", "refs/heads/alias");
}

test("branch -D of the branch HEAD reaches through a symbolic branch refuses it", () =>
  compare(["branch", "-D", "main"], headThroughAlias, ["refs/heads/alias", "refs/heads/main"]));

test("branch -D of the symbolic branch HEAD names deletes it, as native Git does", () =>
  compare(["branch", "-D", "alias"], headThroughAlias, ["refs/heads/alias", "refs/heads/main"]));
