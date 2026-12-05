import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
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
import type { GitFilesystem } from "../src/git-types.ts";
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
  GIT_AUTHOR_NAME: "Casing",
  GIT_AUTHOR_EMAIL: "casing@example.invalid",
  GIT_COMMITTER_NAME: "Casing",
  GIT_COMMITTER_EMAIL: "casing@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

function nativeIn(dir: string) {
  return (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env: environment, encoding: "utf8", stdio: "pipe" });
}

/**
 * `nodeGitFilesystem` below `root` as a case-insensitive filesystem shows it, such as macOS's
 * default or a Linux casefold directory: a name finds the entry stored under any case, and a new
 * entry keeps the case it was created with. Native Git cannot run on it, so the expected results
 * below are native Git 2.56's on a real ext4 casefold directory (`chattr +F`), where `git init`
 * sets `core.ignoreCase`.
 */
function caseInsensitive(root: string): GitFilesystem {
  const stored = (path: string) => {
    if (!path.startsWith(`${root}/`)) return path;
    let found = root;
    for (const name of path.slice(root.length + 1).split("/")) {
      const exact = join(found, name);
      const folded = name.toLowerCase();
      const match = existsSync(exact)
        ? name
        : (readdirSafely(found).find((entry) => entry.toLowerCase() === folded) ?? name);
      found = join(found, match);
    }
    return found;
  };
  const node = nodeGitFilesystem.promises;
  return {
    caller: nodeGitFilesystem.caller,
    promises: {
      readFile: async (path, encoding) => node.readFile(stored(path), encoding),
      writeFile: async (path, data, options) => node.writeFile(stored(path), data, options),
      rename: async (from, to) => node.rename(stored(from), stored(to)),
      unlink: async (path) => node.unlink(stored(path)),
      readdir: async (path) => node.readdir(stored(path)),
      mkdir: async (path) => node.mkdir(stored(path)),
      rmdir: async (path) => node.rmdir(stored(path)),
      stat: async (path) => node.stat(stored(path)),
      lstat: async (path) => node.lstat(stored(path)),
      readlink: async (path) => node.readlink(stored(path)),
      symlink: async (target, path) => node.symlink(target, stored(path)),
      realpath: async (path) => node.realpath(stored(path)),
    },
  };
}

function readdirSafely(path: string) {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

/** A repository with `core.ignoreCase`, a committed `f`, and `stash` run after `change`. */
function repository(dir: string, change: (dir: string) => void, stash: string[]) {
  const git = nativeIn(dir);
  git("init", "-q", "-b", "main");
  git("config", "core.ignorecase", "true");
  writeFileSync(join(dir, "f"), "f\n");
  git("add", "f");
  git("commit", "-q", "-m", "base");
  change(dir);
  git("stash", "-q", ...stash);
}

const overwritten =
  "error: The following untracked working tree files would be overwritten by merge:\n\tn\nPlease move or remove them before you merge.\nAborting\n";

interface Case {
  readonly name: string;
  readonly change: (dir: string) => void;
  readonly stash: string[];
  /** Local work made after the stash, under another case than the stash's. */
  readonly local: Record<string, string>;
  readonly argv: string[];
  readonly stderr: string;
}

const stagedN = (dir: string) => {
  writeFileSync(join(dir, "n"), "n stashed\n");
  nativeIn(dir)("add", "n");
};

const cases: Case[] = [
  {
    name: "an untracked N where the stash adds n",
    change: stagedN,
    stash: [],
    local: { N: "unique\n" },
    argv: ["stash", "pop"],
    stderr: overwritten,
  },
  {
    name: "an untracked N where the stash adds n",
    change: stagedN,
    stash: [],
    local: { N: "unique\n" },
    argv: ["stash", "apply"],
    stderr: overwritten,
  },
  {
    name: "an untracked N where the stash adds n",
    change: stagedN,
    stash: [],
    local: { N: "unique\n" },
    argv: ["stash", "pop", "--index"],
    stderr: `${overwritten}Index was not unstashed.\n`,
  },
  {
    name: "an untracked N where the stash adds n/x",
    change: (dir) => {
      mkdirSync(join(dir, "n"));
      writeFileSync(join(dir, "n/x"), "x stashed\n");
      nativeIn(dir)("add", "n");
    },
    stash: [],
    local: { N: "unique\n" },
    argv: ["stash", "pop"],
    stderr: overwritten,
  },
  {
    name: "an untracked directory N where the stash adds n",
    change: stagedN,
    stash: [],
    local: { "N/inside": "unique\n" },
    argv: ["stash", "pop"],
    stderr:
      "error: Updating the following directories would lose untracked files in them:\n\tn\n\nAborting\n",
  },
  {
    name: "an untracked N where the stash restores an untracked n",
    change: (dir) => {
      writeFileSync(join(dir, "f"), "f stashed\n");
      writeFileSync(join(dir, "n"), "n stashed\n");
    },
    stash: ["-u"],
    local: { N: "unique\n" },
    argv: ["stash", "pop"],
    stderr: "n already exists, no checkout\nerror: could not restore untracked files from stash\n",
  },
];

/**
 * Native's merge finds what is at a path it writes with `lstat`, which a case-insensitive
 * filesystem answers with the file stored under another case, and with `core.ignoreCase` looks
 * that name up without case: the untracked `N` is local work at `n`. It refuses with exit 128 and
 * keeps `N` and the stash; Waffle deleted `N` and wrote `n` in its place, and dropped the stash.
 */
for (const { name, change, stash, local, argv, stderr } of cases)
  test(`git ${argv.join(" ")} over ${name} with core.ignoreCase keeps it`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "waffle-git-stash-case-"));
    try {
      repository(dir, change, stash);
      for (const [path, bytes] of Object.entries(local)) {
        mkdirSync(join(dir, path, ".."), { recursive: true });
        writeFileSync(join(dir, path), bytes);
      }
      const stashes = nativeIn(dir)("stash", "list");
      const actual = await captureGit((invocation) => runGit(caseInsensitive(dir), invocation), {
        argv,
        cwd: dir,
        env: environment,
      });
      assert.equal(actual.status, 128, actual.stderr);
      assert.equal(actual.stderr, stderr);
      for (const [path, bytes] of Object.entries(local))
        assert.equal(readFileSync(join(dir, path), "utf8"), bytes);
      assert.equal(existsSync(join(dir, "n")), false);
      assert.equal(nativeIn(dir)("stash", "list"), stashes);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

/**
 * `core.ignoreCase` does not fold names a filesystem keeps apart: native's `lstat` finds nothing at
 * the stash's `n`, so it writes `n` beside the untracked `N` and drops the stash.
 */
test("git stash pop with core.ignoreCase on a case-sensitive filesystem writes n beside N", async () => {
  const root = mkdtempSync(join(tmpdir(), "waffle-git-stash-case-"));
  try {
    const [waffle, native] = [join(root, "waffle"), join(root, "native")];
    mkdirSync(waffle);
    repository(waffle, stagedN, []);
    writeFileSync(join(waffle, "N"), "unique\n");
    cpSync(waffle, native, { recursive: true });
    const expected = spawnSync("git", ["stash", "pop"], {
      cwd: native,
      env: environment,
      encoding: "utf8",
    });
    const actual = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
      argv: ["stash", "pop"],
      cwd: waffle,
      env: environment,
    });
    assert.deepEqual([actual.status, actual.stderr], [0, ""]);
    assert.deepEqual([expected.status, expected.stderr], [0, ""]);
    for (const dir of [waffle, native]) {
      assert.deepEqual(readdirSync(dir).toSorted(), [".git", "N", "f", "n"]);
      assert.equal(readFileSync(join(dir, "N"), "utf8"), "unique\n");
      assert.equal(readFileSync(join(dir, "n"), "utf8"), "n stashed\n");
      assert.equal(nativeIn(dir)("stash", "list"), "");
      assert.equal(nativeIn(dir)("status", "--porcelain"), "A  n\n");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
