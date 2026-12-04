import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRuntime } from "@waffle-os/runtime";
import * as git from "#isomorphic-git";
import { runGit } from "../src/git-command.ts";
import { heldFiles } from "../src/git-index.ts";
import { gitFilesystem } from "../src/git-filesystem.ts";
import type { GitFilesystem } from "../src/git-types.ts";
import { nodeGitFilesystem } from "../src/node-filesystem.ts";
import { captureGit } from "./helpers/git-output.ts";

const environment = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  // Native `commit` starts a detached `git maintenance run --auto`, which creates and removes
  // `objects/maintenance.lock` while a test compares the repository's bytes.
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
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
  ["checkout", "side~1"],
  ["checkout", "main"],
  ["checkout", "HEAD"],
  ["checkout", "@"],
  ["switch", "side"],
  ["switch", "main"],
  ["checkout", "-b", "fresh", "side"],
  ["checkout", "-b", "fresh", "HEAD"],
  ["switch", "-c", "fresh", "HEAD"],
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

/**
 * With no start point, native `checkout -b` and `switch -c` never touch the index or the work
 * tree, so a file another command stages meanwhile stays staged and on disk, and a staged file
 * does not stop them.
 */
test("a new branch at HEAD keeps what another command stages meanwhile", async () => {
  for (const argv of [["checkout", "-b", "fresh"], ["switch", "-c", "fresh"]]) {
    const root = fixture("clean");
    try {
      rmSync(join(root, ".git/index.lock"));
      writeFileSync(join(root, "staged"), "staged\n");
      native(root, ["add", "staged"]);
      writeFileSync(join(root, "n"), "n\n");
      const { writeFile } = nodeGitFilesystem.promises;
      const staging: GitFilesystem["promises"]["writeFile"] = async (path, data, options) => {
        if (path.endsWith("/.git/refs/heads/fresh")) native(root, ["add", "n"]);
        return writeFile(path, data, options);
      };
      const result = await waffle(root, argv, wrapped({ writeFile: staging }));
      assert.equal(result.status, 0, result.stderr);
      assert.equal(native(root, ["symbolic-ref", "HEAD"]), "refs/heads/fresh\n");
      assert.equal(native(root, ["ls-files"]), "f\nh\nn\nstaged\n");
      assert.equal(readFileSync(join(root, "n"), "utf8"), "n\n");
      assert.equal(native(root, ["status", "--porcelain"]), "A  n\nA  staged\n");
    } finally {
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

/** The Node adapter, with `rename` and `writeFile` replaced by the given wrappers. */
function wrapped(
  wrap: Partial<Pick<GitFilesystem["promises"], "rename" | "writeFile">>,
): GitFilesystem {
  return { promises: { ...nodeGitFilesystem.promises, ...wrap } };
}

/** Run `interpose` once, just after the first rename that replaces `<root>/.git/index`. */
function afterFirstIndexRename(root: string, interpose: () => void) {
  const { rename } = nodeGitFilesystem.promises;
  let pending = true;
  return async (from: string, to: string) => {
    await rename(from, to);
    if (!pending || to !== `${root}/.git/index`) return;
    pending = false;
    interpose();
  };
}

test("another Git command cannot write the index between one command's index writes", async () => {
  const root = fixture();
  try {
    rmSync(join(root, ".git/index.lock"));
    writeFileSync(join(root, "n"), "n\n");
    writeFileSync(join(root, "o"), "o\n");
    writeFileSync(join(root, "p"), "p\n");
    // `add` stages one path per upstream write; another command tries to stage `p` between them.
    let other: number | null = null;
    const rename = afterFirstIndexRename(root, () => {
      other = nativeStatus(root, ["add", "p"]);
    });
    const result = await waffle(root, ["add", "n", "o"], wrapped({ rename }));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(other, 128, "the other command found the lock held");
    assert.equal(native(root, ["ls-files"]), "f\nh\nn\no\n");
    assert.equal(existsSync(join(root, ".git/index.lock")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Whether `.git/index.lock` exists after `argv` runs while it is held and its exclusive
 * create fails with EMFILE, as when the process runs out of file descriptors. */
async function lockAfterFailedCreate(argv: readonly string[]) {
  const root = fixture();
  try {
    // New timestamps on an unchanged file make status queue a stat refresh, which takes the lock.
    rmSync(join(root, ".git/index.lock"));
    native(root, ["checkout", "-q", "--", "f"]);
    utimesSync(join(root, "f"), 1_000_000_000, 1_000_000_000);
    utimesSync(join(root, ".git/index"), 1_000_000_100, 1_000_000_100);
    writeFileSync(join(root, ".git/index.lock"), "");
    const { writeFile } = nodeGitFilesystem.promises;
    let failed = false;
    const exhausted: GitFilesystem["promises"]["writeFile"] = async (path, data, options) => {
      if (!path.endsWith("/.git/index.lock") || options?.flag !== "wx")
        return writeFile(path, data, options);
      failed = true;
      throw Object.assign(new Error(`EMFILE: ${path}`), { code: "EMFILE" });
    };
    const result = await waffle(root, argv, wrapped({ writeFile: exhausted }));
    assert.ok(failed, "the exclusive create was attempted");
    assert.notEqual(result.status, 0);
    return readFileSync(join(root, ".git/index.lock"), "utf8");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a lock this command failed to create stays where another command holds it", async () => {
  for (const argv of [["status", "--porcelain"], ["add", "f"]])
    assert.equal(await lockAfterFailedCreate(argv), "", `git ${argv.join(" ")}`);
});

test("a stat refresh whose index write fails leaves no lock behind", async () => {
  const root = fixture();
  try {
    rmSync(join(root, ".git/index.lock"));
    native(root, ["checkout", "-q", "--", "f"]);
    utimesSync(join(root, "f"), 1_000_000_000, 1_000_000_000);
    utimesSync(join(root, ".git/index"), 1_000_000_100, 1_000_000_100);
    const { writeFile } = nodeGitFilesystem.promises;
    let failed = false;
    const failing: GitFilesystem["promises"]["writeFile"] = async (path, data, options) => {
      if (!path.endsWith("/.git/index.lock") || options?.flag === "wx")
        return writeFile(path, data, options);
      failed = true;
      throw Object.assign(new Error(`EIO: ${path}`), { code: "EIO" });
    };
    await waffle(root, ["status", "--porcelain"], wrapped({ writeFile: failing }));
    assert.ok(failed, "the lock's contents were written after its exclusive create");
    assert.equal(existsSync(join(root, ".git/index.lock")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** As native rollback does, a command whose lock someone else removed still succeeds. */
test("a command whose index.lock disappears still reports its own result", async () => {
  const root = fixture();
  try {
    rmSync(join(root, ".git/index.lock"));
    writeFileSync(join(root, "n"), "n\n");
    const rename = afterFirstIndexRename(root, () => rmSync(join(root, ".git/index.lock")));
    const result = await waffle(root, ["add", "n"], wrapped({ rename }));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(native(root, ["ls-files"]), "f\nh\nn\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** As native `unlink_or_warn` does, a lock that will not go away warns instead of failing. */
test("a lock that cannot be removed warns and leaves the command's result alone", async () => {
  const root = fixture();
  try {
    rmSync(join(root, ".git/index.lock"));
    writeFileSync(join(root, "n"), "n\n");
    const lock = `${root}/.git/index.lock`;
    const { unlink } = nodeGitFilesystem.promises;
    let refused = false;
    const fs: GitFilesystem = {
      promises: {
        ...nodeGitFilesystem.promises,
        async unlink(path) {
          if (path !== lock) return unlink(path);
          refused = true;
          throw Object.assign(new Error(`EACCES: ${path}`), { code: "EACCES" });
        },
      },
    };
    const result = await waffle(root, ["add", "n"], fs);
    assert.ok(refused, "the command tried to remove its lock");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /^warning: unable to unlink '.*\/\.git\/index\.lock': EACCES/m);
    assert.deepEqual(Array.from(heldFiles), []);
    rmSync(join(root, ".git/index.lock"));
    assert.equal(native(root, ["ls-files"]), "f\nh\nn\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Like native `tempfile.c`, the CLI handles signals only once a command holds a file. */
test("the CLI installs its signal handlers only when a command first holds a file", () => {
  const root = fixture();
  try {
    rmSync(join(root, ".git/index.lock"));
    writeFileSync(join(root, "n"), "n\n");
    const probe = join(import.meta.dirname, "helpers/signal-listeners.ts");
    const run = (args: readonly string[]) =>
      execFileSync("bun", [probe].concat(args), { cwd: root, env: environment, encoding: "utf8" });
    assert.equal(run(["log"]).trim().split("\n").at(-1), "listeners 0");
    assert.equal(run(["add", "n"]).trim().split("\n").at(-1), "listeners 1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Like native `tempfile.c`, the CLI removes its lock and temporary files when a signal ends it.
 * The probe runs the backend with the CLI's signal handling and stalls the first rename into
 * `.git/index`: `add` holds the lock there, and its new index sits in a temporary file.
 */
test("a signal that ends the CLI removes the index lock and temporary index", async () => {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    const root = fixture();
    try {
      rmSync(join(root, ".git/index.lock"));
      writeFileSync(join(root, "n"), "n\n");
      const probe = join(import.meta.dirname, "helpers/signal-probe.ts");
      const child = spawn("bun", [probe, "add", "n"], { cwd: root, env: environment });
      const exited = new Promise<NodeJS.Signals | null>((resolve) =>
        child.on("exit", (_, received) => resolve(received)),
      );
      await new Promise((resolve, reject) => {
        child.stdout.once("data", resolve);
        child.once("exit", () => reject(new Error("the probe ended before it stalled")));
      });
      const held = ["index.lock", "index.waffle-new"].map((name) => join(root, ".git", name));
      assert.deepEqual(held.map(existsSync), [true, true], "the probe stalled under the lock");
      child.kill(signal);
      assert.equal(await exited, signal);
      assert.deepEqual(held.map(existsSync), [false, false], signal);
      assert.equal(native(root, ["ls-files"]), "f\nh\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

/**
 * `stash push` writes the index several times and then restores the bytes it saved. Between the
 * first write and the restore, another command must not be able to stage anything, or the
 * restore would erase it.
 */
test("stash push holds the index lock from its first index write through the restore", async () => {
  const root = fixture();
  try {
    rmSync(join(root, ".git/index.lock"));
    writeFileSync(join(root, "p"), "p\n");
    let other: number | null = null;
    const rename = afterFirstIndexRename(root, () => {
      other = nativeStatus(root, ["add", "p"]);
    });
    const result = await waffle(root, ["stash", "push"], wrapped({ rename }));
    assert.equal(result.status, 0, result.stderr);
    const staged = native(root, ["ls-files"]).split("\n").includes("p");
    assert.ok(other === 128 || staged, `the other add exited ${other} and p is not staged`);
    assert.equal(existsSync(join(root, ".git/index.lock")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A write outside a command's lock checks the index it replaces by checksum, as native
 * `verify_index` does, and after the rename caches the stats only of its own file. Here a stat
 * refresh publishes its index, another command at once stages `p` and leaves the index looking
 * old, and a later write through the same cache must still see `p`.
 */
test("a write outside a command's lock never takes another writer's index for its own", async () => {
  const root = fixture();
  try {
    rmSync(join(root, ".git/index.lock"));
    native(root, ["checkout", "-q", "--", "f"]);
    utimesSync(join(root, "f"), 1_000_000_000, 1_000_000_000);
    utimesSync(join(root, ".git/index"), 1_000_000_100, 1_000_000_100);
    writeFileSync(join(root, "p"), "p\n");
    writeFileSync(join(root, "q"), "q\n");
    const rename = afterFirstIndexRename(root, () => {
      native(root, ["add", "p"]);
      // Old timestamps: no racy-window rule makes the cache read the index again.
      utimesSync(join(root, ".git/index"), 1_000_000_200, 1_000_000_200);
    });
    const fs = wrapped({ rename });
    const cache = {};
    await git.statusMatrix({ fs, dir: root, cache });
    await git.add({ fs, dir: root, filepath: "q", cache });
    assert.equal(native(root, ["ls-files"]), "f\nh\np\nq\n");
    assert.equal(existsSync(join(root, ".git/index.lock")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an index write that fails leaves no lock or temporary file behind", async () => {
  const root = fixture();
  try {
    rmSync(join(root, ".git/index.lock"));
    writeFileSync(join(root, "n"), "n\n");
    const { writeFile } = nodeGitFilesystem.promises;
    const failing: GitFilesystem["promises"]["writeFile"] = async (path, data, options) => {
      const exclusive = options?.flag === "wx";
      const index = path.endsWith("/.git/index.lock") || path.endsWith("/.git/index.waffle-new");
      if (index && !exclusive) throw Object.assign(new Error(`EIO: ${path}`), { code: "EIO" });
      return writeFile(path, data, options);
    };
    const result = await waffle(root, ["add", "n"], wrapped({ writeFile: failing }));
    assert.notEqual(result.status, 0);
    assert.deepEqual(
      readdirSync(join(root, ".git")).filter((name) => name.startsWith("index.")),
      [],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stash push whose index restore fails leaves no lock or temporary file behind", async () => {
  const root = fixture();
  try {
    rmSync(join(root, ".git/index.lock"));
    const { rename } = nodeGitFilesystem.promises;
    // The restore is the first rename that puts back an index this command already replaced.
    const replaced: Buffer[] = [];
    const failing = async (from: string, to: string) => {
      if (!to.endsWith("/.git/index")) return rename(from, to);
      const bytes = readFileSync(from);
      if (replaced.some((earlier) => earlier.equals(bytes)))
        throw Object.assign(new Error(`EIO: ${to}`), { code: "EIO" });
      if (existsSync(to)) replaced.push(readFileSync(to));
      return rename(from, to);
    };
    const result = await waffle(root, ["stash", "push"], wrapped({ rename: failing }));
    assert.notEqual(result.status, 0);
    assert.deepEqual(
      readdirSync(join(root, ".git")).filter((name) => name.startsWith("index.")),
      [],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * `stash push` smudges the paths it saved after the snapshot, even when saving fails. That write
 * runs under the command's one lock like every other, and the lock goes only after it.
 */
test("stash push smudges the saved paths while it still holds the index lock", async () => {
  for (const failSave of [false, true]) {
    const root = fixture();
    try {
      rmSync(join(root, ".git/index.lock"));
      const { rename, writeFile } = nodeGitFilesystem.promises;
      const writes: boolean[] = [];
      let failed = false;
      const recording = async (from: string, to: string) => {
        await rename(from, to);
        if (to === `${root}/.git/index`) writes.push(existsSync(`${root}/.git/index.lock`));
      };
      const failing: GitFilesystem["promises"]["writeFile"] = async (path, data, options) => {
        if (!failSave || !path.endsWith("/.git/refs/stash")) return writeFile(path, data, options);
        failed = true;
        throw Object.assign(new Error(`EIO: ${path}`), { code: "EIO" });
      };
      const fs = wrapped({ rename: recording, writeFile: failing });
      const result = await waffle(root, ["stash", "push"], fs);
      assert.equal(result.status === 0, !failSave, result.stderr);
      assert.equal(failed, failSave);
      assert.ok(writes.length > 0);
      assert.ok(writes.every(Boolean), `index writes with the lock held: ${writes}`);
      assert.equal(existsSync(join(root, ".git/index.lock")), false);
      // The smudged entry records size 0, so the next reader hashes `f`.
      assert.match(native(root, ["ls-files", "--debug", "f"]), /size: 0\t/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("add takes the lock beside the index a .git file names", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-lock-"));
  try {
    const work = join(scratch, "work");
    const meta = join(scratch, "meta");
    execFileSync("git", ["init", "-q", "-b", "main", `--separate-git-dir=${meta}`, work], {
      env: environment,
    });
    writeFileSync(join(work, "f"), "f\n");
    const result = await waffle(work, ["add", "f"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(native(work, ["ls-files"]), "f\n");
    assert.equal(existsSync(join(meta, "index.lock")), false);
    writeFileSync(join(meta, "index.lock"), "");
    const locked = await waffle(work, ["add", "f"]);
    assert.equal(locked.status, 128);
    assert.ok(locked.stderr.includes(`Unable to create '${meta}/index.lock': File exists.`));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/**
 * A gitfile's path is resolved as given, so `../alias/../meta` leaves the directory `alias`
 * links to, as native `read_gitfile` does. The lock sits beside the index upstream writes there.
 */
test("the lock sits beside the index when the gitfile's path passes through a symbolic link", async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "waffle-git-lock-")));
  try {
    const work = join(scratch, "work");
    const meta = join(scratch, "deep/meta");
    mkdirSync(join(scratch, "deep/x"), { recursive: true });
    symlinkSync(join(scratch, "deep/x"), join(scratch, "alias"));
    execFileSync("git", ["init", "-q", "-b", "main", `--separate-git-dir=${meta}`, work], {
      env: environment,
    });
    writeFileSync(join(work, ".git"), "gitdir: ../alias/../meta\n");
    writeFileSync(join(work, "f"), "f\n");
    const result = await waffle(work, ["add", "f"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(native(work, ["ls-files"]), "f\n");
    assert.deepEqual(readdirSync(meta).filter((name) => name.startsWith("index.")), []);
    assert.equal(existsSync(join(scratch, "meta")), false);
    writeFileSync(join(meta, "index.lock"), "");
    const locked = await waffle(work, ["add", "f"]);
    assert.equal(locked.status, 128);
    assert.ok(locked.stderr.includes(`Unable to create '${meta}/index.lock': File exists.`));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** Native refuses a merge while the index has conflict stages, even one already up to date. */
test("a merge with unmerged index entries exits as native does", async () => {
  const root = fixture("merging");
  try {
    rmSync(join(root, ".git/index.lock"));
    // Conflict stages without a merge in progress, as a conflicted `stash pop` leaves them.
    for (const name of ["MERGE_HEAD", "MERGE_MSG", "MERGE_MODE"])
      rmSync(join(root, ".git", name), { force: true });
    for (const argv of [["merge", "HEAD"], ["merge", "--no-ff", "up"], ["merge", "side"]]) {
      const ours = mkdtempSync(join(tmpdir(), "waffle-git-lock-"));
      try {
        cpSync(root, ours, { recursive: true });
        const expected = nativeStatus(root, argv);
        const result = await waffle(ours, argv);
        assert.equal(result.status, expected, `git ${argv.join(" ")}: ${result.stderr}`);
        assert.equal(native(ours, ["ls-files", "-u"]), native(root, ["ls-files", "-u"]));
      } finally {
        rmSync(ours, { recursive: true, force: true });
      }
    }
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
