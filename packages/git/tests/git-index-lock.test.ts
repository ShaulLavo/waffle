import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRuntime } from "@waffle-os/runtime";
import { runGit } from "../src/git-command.ts";
import { gitFilesystem } from "../src/git-filesystem.ts";
import type { GitFilesystem } from "../src/git-types.ts";
import { nodeGitFilesystem } from "../src/node-filesystem.ts";
import { captureGit } from "./helpers/git-output.ts";

const environment = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Index lock",
  GIT_AUTHOR_EMAIL: "lock@example.invalid",
  GIT_COMMITTER_NAME: "Index lock",
  GIT_COMMITTER_EMAIL: "lock@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

/** Run native Git in `root`, failing the test if it fails. */
function native(root: string, args: readonly string[]) {
  return execFileSync("git", ["-C", root].concat(args), { env: environment, encoding: "utf8" });
}

function nativeStatus(root: string, args: readonly string[]) {
  const result = spawnSync("git", ["-C", root].concat(args), { env: environment });
  if (result.error) throw result.error;
  return result.status;
}

function waffle(root: string, argv: readonly string[], fs: GitFilesystem = nodeGitFilesystem) {
  return captureGit((invocation) => runGit(fs, invocation), { argv, cwd: root, env: environment });
}

/**
 * `main` has `f`; `side` changes `f` and adds `g`; `up` is behind `main`. One stash entry
 * exists and `.git/index.lock` is held, as by another Git command. In the `edited` state `f` has
 * an unstaged edit; in `merging`, `side` is merged and a conflicting merge of `clash` is in
 * progress.
 */
function fixture(state: "edited" | "clean" | "merging" = "edited") {
  const root = mkdtempSync(join(tmpdir(), "waffle-git-lock-"));
  native(root, ["init", "-q", "-b", "main"]);
  writeFileSync(join(root, "f"), "a\n");
  native(root, ["add", "f"]);
  native(root, ["commit", "-q", "-m", "a"]);
  native(root, ["branch", "up"]);
  native(root, ["checkout", "-q", "-b", "side"]);
  writeFileSync(join(root, "f"), "side\n");
  writeFileSync(join(root, "g"), "g\n");
  native(root, ["add", "f", "g"]);
  native(root, ["commit", "-q", "-m", "side"]);
  native(root, ["checkout", "-q", "-b", "clash", "main"]);
  writeFileSync(join(root, "f"), "clash\n");
  native(root, ["commit", "-q", "-am", "clash"]);
  native(root, ["checkout", "-q", "main"]);
  writeFileSync(join(root, "h"), "h\n");
  native(root, ["add", "h"]);
  native(root, ["commit", "-q", "-m", "h"]);
  writeFileSync(join(root, "f"), "stashed\n");
  native(root, ["stash", "-q"]);
  if (state === "edited") writeFileSync(join(root, "f"), "edit\n");
  if (state === "merging") {
    native(root, ["merge", "-q", "--no-edit", "side"]);
    assert.equal(nativeStatus(root, ["merge", "-q", "clash"]), 1);
  }
  writeFileSync(join(root, ".git/index.lock"), "");
  return root;
}

/** Every file under `root`, `.git` included, with its bytes. */
function snapshot(root: string) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .toSorted()
    .map((path) => [path.slice(root.length), readFileSync(path).toString("hex")]);
}

function lockMessage(root: string) {
  return `Unable to create '${root}/.git/index.lock': File exists.`;
}

const lockedCommands = [
  ["status", "--porcelain"],
  ["diff"],
  ["log", "--oneline"],
  ["branch", "other"],
  ["add", "f"],
  ["add", "-A"],
  ["commit", "-m", "x"],
  ["commit", "--allow-empty", "-m", "x"],
  ["checkout", "side"],
  ["switch", "side"],
  ["checkout", "-b", "fresh", "side"],
  ["merge", "side"],
  ["merge", "up"],
  ["stash", "push"],
  ["stash", "apply"],
  ["stash", "pop"],
  ["stash", "list"],
  ["stash", "drop"],
];

for (const argv of lockedCommands)
  test(`git ${argv.join(" ")} with index.lock held exits as native does and never takes the lock`, async () => {
    const nativeRoot = fixture();
    const root = fixture();
    try {
      const expected = nativeStatus(nativeRoot, argv);
      const before = snapshot(root);
      const result = await waffle(root, argv);
      assert.equal(result.status, expected, result.stderr);
      assert.equal(readFileSync(join(root, ".git/index.lock"), "utf8"), "");
      if (expected !== 128) return;
      assert.ok(result.stderr.includes(lockMessage(root)), result.stderr);
      assert.deepEqual(snapshot(root), before);
    } finally {
      rmSync(nativeRoot, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

test("a new branch at HEAD needs no index lock, as native does", async () => {
  for (const argv of [["checkout", "-b", "fresh"], ["switch", "-c", "fresh"]]) {
    const nativeRoot = fixture("clean");
    const root = fixture("clean");
    try {
      assert.equal(nativeStatus(nativeRoot, argv), 0);
      const result = await waffle(root, argv);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(native(root, ["symbolic-ref", "HEAD"]), "refs/heads/fresh\n");
      assert.equal(readFileSync(join(root, ".git/index.lock"), "utf8"), "");
    } finally {
      rmSync(nativeRoot, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("git merge --abort with index.lock held refuses before it resets anything, as native does", async () => {
  const nativeRoot = fixture("merging");
  const root = fixture("merging");
  try {
    assert.equal(nativeStatus(nativeRoot, ["merge", "--abort"]), 128);
    const before = snapshot(root);
    const result = await waffle(root, ["merge", "--abort"]);
    assert.equal(result.status, 128, result.stderr);
    assert.ok(result.stderr.includes(lockMessage(root)), result.stderr);
    assert.deepEqual(snapshot(root), before);
  } finally {
    rmSync(nativeRoot, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("index-writing commands leave no index.lock behind, whether they succeed or refuse", async () => {
  const root = fixture();
  try {
    rmSync(join(root, ".git/index.lock"));
    // A refused step exits 1 after the command took the lock.
    const steps: [readonly string[], number, string?][] = [
      [["stash", "push"], 0],
      [["stash", "pop"], 0],
      [["add", "f"], 0],
      [["commit", "-m", "edit"], 0],
      [["checkout", "side"], 0],
      [["checkout", "main"], 0],
      [["checkout", "side"], 1, "dirty\n"],
      [["merge", "side"], 1, "edit\n"],
      [["merge", "--abort"], 0],
      [["merge", "up"], 0],
    ];
    for (const [argv, status, edit] of steps) {
      if (edit !== undefined) writeFileSync(join(root, "f"), edit);
      const before = statSync(join(root, ".git/index")).ino;
      const result = await waffle(root, argv);
      assert.equal(result.status, status, `${argv.join(" ")}: ${result.stderr}`);
      assert.equal(existsSync(join(root, ".git/index.lock")), false, argv.join(" "));
      if (argv[0] === "add") assert.notEqual(statSync(join(root, ".git/index")).ino, before);
    }
    native(root, ["fsck", "--strict"]);
    assert.equal(native(root, ["status", "--porcelain"]), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Wrap the Node adapter so that `interpose` runs once, just before the first index write. */
function interposed(root: string, interpose: () => void): GitFilesystem {
  const { promises } = nodeGitFilesystem;
  let pending = true;
  const writeFile: GitFilesystem["promises"]["writeFile"] = async (path, data, options) => {
    const index = path === `${root}/.git/index` || path === `${root}/.git/index.lock`;
    if (index && pending) {
      pending = false;
      interpose();
    }
    return promises.writeFile(path, data, options);
  };
  return { promises: { ...promises, writeFile } };
}

test("a stat refresh skips its write when another Git command changed the index meanwhile", async () => {
  const root = fixture();
  try {
    rmSync(join(root, ".git/index.lock"));
    native(root, ["checkout", "-q", "--", "f"]);
    // New timestamps on an unchanged file make status hash it and queue a stat refresh. The
    // index is older than every file, so no entry is racy and the refresh is written.
    utimesSync(join(root, "f"), 1_000_000_000, 1_000_000_000);
    utimesSync(join(root, ".git/index"), 1_000_000_100, 1_000_000_100);
    writeFileSync(join(root, "n"), "n\n");
    const fs = interposed(root, () => native(root, ["add", "n"]));
    const result = await waffle(root, ["status", "--porcelain"], fs);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(native(root, ["ls-files"]), "f\nh\nn\n");
    assert.equal(existsSync(join(root, ".git/index.lock")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a later write in one command fails rather than clobber an index another command changed", async () => {
  const root = fixture();
  try {
    rmSync(join(root, ".git/index.lock"));
    writeFileSync(join(root, "n"), "n\n");
    writeFileSync(join(root, "o"), "o\n");
    // `add` stages one path per upstream write: the first gives up the command's lock, and
    // another command stages `p` before the second.
    writeFileSync(join(root, "p"), "p\n");
    let exclusive = 0;
    const { promises } = nodeGitFilesystem;
    const writeFile: GitFilesystem["promises"]["writeFile"] = async (path, data, options) => {
      if (options?.flag === "wx" && ++exclusive === 2) native(root, ["add", "p"]);
      return promises.writeFile(path, data, options);
    };
    const result = await waffle(root, ["add", "n", "o"], { promises: { ...promises, writeFile } });
    assert.equal(result.status, 128, result.stderr);
    assert.match(result.stderr, /changed while this command was using it; not overwriting it/);
    assert.equal(native(root, ["ls-files"]), "f\nh\nn\np\n");
    assert.equal(existsSync(join(root, ".git/index.lock")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the Waffle filesystem adapter takes index.lock exclusively and renames it into place", async () => {
  const runtime = createRuntime({ filesystem: { storage: "memory" } });
  try {
    await runtime.filesystem.mkdirp("/repo");
    const fs = gitFilesystem(runtime.filesystem);
    const run = (argv: readonly string[]) =>
      captureGit((invocation) => runGit(fs, invocation), { argv, cwd: "/repo", env: environment });
    assert.equal((await run(["init", "-b", "main"])).status, 0);
    await runtime.filesystem.writeFile("/repo/f", "a\n");
    assert.equal((await run(["add", "f"])).status, 0);
    assert.equal((await run(["commit", "-m", "a"])).status, 0);
    assert.ok(!(await runtime.filesystem.lookup("/repo/.git/index.lock")));

    await runtime.filesystem.writeFile("/repo/.git/index.lock", "");
    const index = await runtime.filesystem.readFile("/repo/.git/index");
    await runtime.filesystem.writeFile("/repo/f", "b\n");
    for (const argv of [["add", "f"], ["commit", "--allow-empty", "-m", "b"], ["stash", "push"]]) {
      const result = await run(argv);
      assert.equal(result.status, 128, argv.join(" "));
      assert.ok(result.stderr.includes("Unable to create '/repo/.git/index.lock': File exists."));
    }
    assert.deepEqual(await runtime.filesystem.readFile("/repo/.git/index"), index);
    assert.equal((await run(["status", "--porcelain"])).stdout, " M f\n");

    await runtime.filesystem.remove("/repo/.git/index.lock");
    assert.equal((await run(["add", "f"])).status, 0);
    assert.equal((await run(["status", "--porcelain"])).stdout, "M  f\n");
    assert.ok(!(await runtime.filesystem.lookup("/repo/.git/index.lock")));
  } finally {
    await runtime.dispose();
  }
});
