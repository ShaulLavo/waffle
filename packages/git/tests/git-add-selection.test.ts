import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runGit } from "../src/git-command.ts";
import { nodeGitFilesystem } from "../src/node-filesystem.ts";
import { captureGit } from "./helpers/git-output.ts";

const environment = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_AUTHOR_NAME: "Add selection",
  GIT_AUTHOR_EMAIL: "add@example.invalid",
  GIT_COMMITTER_NAME: "Add selection",
  GIT_COMMITTER_EMAIL: "add@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

const LISTED = "The following paths are ignored by one of your .gitignore files:\n";

function native(root: string, args: readonly string[]) {
  return execFileSync("git", ["-C", root].concat(args), { env: environment, encoding: "utf8" });
}

function put(root: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}

/** The paths an `add` listed as ignored, from native's message up to its first hint. */
function listed(stderr: string) {
  const start = stderr.indexOf(LISTED);
  if (start < 0) return [];
  const lines = stderr.slice(start + LISTED.length).split("\n");
  return lines.slice(0, lines.findIndex((line) => line.startsWith("hint:")));
}

/**
 * Run `argv` through native Git and Waffle on two copies of one fixture, and compare the exit
 * status, the output, the listed ignored paths, the index, and what native `status` then reports;
 * with `errors`, the whole of stderr too, Waffle's `git: ` read as native's `fatal: `.
 */
async function compare(fixture: (root: string) => void, argv: readonly string[], errors = false) {
  const run = async (engine: "native" | "waffle") => {
    const root = mkdtempSync(join(tmpdir(), "waffle-git-add-selection-"));
    try {
      native(root, ["init", "-q", "-b", "main"]);
      fixture(root);
      const result =
        engine === "native"
          ? spawnSync("git", argv, { cwd: root, env: environment, encoding: "utf8" })
          : await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
              argv,
              cwd: root,
              env: environment,
            });
      return {
        status: result.status,
        stdout: result.stdout,
        listed: listed(result.stderr),
        stderr: errors ? result.stderr.replace(/^git: /gm, "fatal: ") : undefined,
        index: native(root, ["ls-files", "--stage"]),
        worktree: native(root, ["status", "--porcelain", "--untracked-files=all"]),
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  assert.deepEqual(await run("waffle"), await run("native"));
}

/** `f` was removed from the index with `git rm --cached`, so only HEAD has it. */
function removedFromIndex(root: string) {
  put(root, { f: "f\n", g: "g\n" });
  native(root, ["add", "."]);
  native(root, ["commit", "-q", "-m", "base"]);
  native(root, ["rm", "-q", "--cached", "f"]);
  put(root, { f: "f changed\n", g: "g changed\n" });
}

/** As `removedFromIndex`, with `f` then deleted, so nothing but HEAD names it. */
function removedEverywhere(root: string) {
  removedFromIndex(root);
  unlinkSync(join(root, "f"));
}

/**
 * Native `add -u` takes the index's entries, not HEAD's: a file `git rm --cached` removed stays
 * untracked, and an operand no index entry matches exits 128 before anything is staged.
 */
for (const argv of [
  ["add", "-u"],
  ["add", "-f", "-u"],
  ["add", "-u", "f"],
  ["add", "-f", "-u", "f"],
  ["add", "-u", "g", "f"],
])
  test(`git ${argv.join(" ")} selects index entries as native Git does`, () =>
    compare(removedFromIndex, argv));

for (const argv of [
  ["add", "f"],
  ["add", "-A", "f"],
])
  test(`git ${argv.join(" ")} of a file only HEAD has fails as native Git does`, () =>
    compare(removedEverywhere, argv));

/**
 * `n` is staged new and then deleted, `m` staged new and edited, `h/h` only in HEAD, `empty` an
 * empty directory, and `k` ignored and missing. `-u` stages `m` and drops `n`; an operand that
 * matches no index entry but exists fails with `-u` only, and a missing one fails either way.
 */
function stagedAndMissing(root: string) {
  put(root, { f: "f\n", g: "g\n", "h/h": "h\n" });
  native(root, ["add", "."]);
  native(root, ["commit", "-q", "-m", "base"]);
  native(root, ["rm", "-q", "--cached", "f", "h/h"]);
  put(root, { ".gitignore": "k\n", n: "n\n", m: "m\n" });
  native(root, ["add", "n", "m"]);
  unlinkSync(join(root, "n"));
  put(root, { m: "m changed\n" });
  mkdirSync(join(root, "empty"));
}

for (const argv of [
  ["add", "-u"],
  ["add", "-u", "n"],
  ["add", "-u", "m"],
  ["add", "-u", "h"],
  ["add", "-u", "empty"],
  ["add", "-u", "k"],
  ["add", "k"],
  ["add", "empty"],
])
  test(`git ${argv.join(" ")} checks its operands as native Git does`, () =>
    compare(stagedAndMissing, argv));

/**
 * The root `.gitignore` excludes `d/`, so `!x` in `d/.gitignore` cannot re-include `d/x`. Native
 * lists `d` for any operand at or under it, stages what `d` tracks, and exits 1.
 */
function negatedUnderIgnored(root: string) {
  put(root, { "d/y": "y\n", e: "e\n" });
  native(root, ["add", "."]);
  native(root, ["commit", "-q", "-m", "base"]);
  put(root, { ".gitignore": "d/\n", "d/.gitignore": "!x\n" });
  native(root, ["add", "-f", ".gitignore", "d/.gitignore"]);
  native(root, ["commit", "-q", "-m", "ignore"]);
  put(root, { "d/x": "x\n", "d/y": "y changed\n" });
}

for (const argv of [
  ["add", "-A"],
  ["add", "."],
  ["add", "d"],
  ["add", "d/x"],
  ["add", "-f", "d"],
  ["status", "--porcelain"],
])
  test(`git ${argv.join(" ")} keeps a negated file under an ignored directory out`, () =>
    compare(negatedUnderIgnored, argv));

/**
 * The root `.gitignore` excludes every `s/`, and `e/.gitignore` re-includes `s/` and `s/f`
 * below `e`, as `.git/info/exclude`'s `q` is re-included below `e`. Native tests each leading
 * directory against the files above it, the deepest first, so `e/s/f`, `e/s/h`, `e/t/s/k`
 * and `e/q` are not ignored, while `s/g`, `x/s/y` and `q` are.
 */
function reincludedDirectory(root: string) {
  put(root, {
    ".gitignore": "s/\n",
    "e/.gitignore": "!s/\n!s/f\n!q\n",
    ".git/info/exclude": "q\n",
    "e/s/f": "f\n",
    "e/s/h": "h\n",
    "e/t/s/k": "k\n",
    "e/q": "q\n",
    "s/g": "g\n",
    "x/s/y": "y\n",
    q: "q\n",
  });
}

for (const argv of [
  ["add", "-A"],
  ["add", "."],
  ["add", "e/s/f"],
  ["add", "e/s"],
  ["add", "e/t/s/k"],
  ["add", "e/q"],
  ["add", "s/g"],
  ["add", "x/s/y"],
  ["add", "q"],
  ["status", "--porcelain", "--untracked-files=all"],
])
  test(`git ${argv.join(" ")} follows a deeper .gitignore that re-includes a directory`, () =>
    compare(reincludedDirectory, argv));

/**
 * A tracked `d/x` deleted under the ignored `d/`, tracked edits under `d` and `e`, an ignored
 * untracked `k`, a tracked ignored `t`, and an ignored directory `f/k` holding an untracked file.
 */
function trackedUnderIgnored(root: string) {
  put(root, { "d/x": "x\n", "d/y": "y\n", "d/s/z": "z\n", "e/k": "k\n", "e/e": "e\n", t: "t\n" });
  native(root, ["add", "."]);
  native(root, ["commit", "-q", "-m", "base"]);
  put(root, { ".gitignore": "d/\nk\nt\n", "d/.gitignore": "!x\n" });
  native(root, ["add", "-f", ".gitignore", "d/.gitignore"]);
  native(root, ["commit", "-q", "-m", "ignore"]);
  unlinkSync(join(root, "d/x"));
  put(root, {
    "d/y": "y changed\n",
    "d/s/z": "z changed\n",
    "e/k": "k changed\n",
    "e/n": "n\n",
    k: "k\n",
    t: "t changed\n",
    "f/k/q": "q\n",
  });
}

for (const argv of [
  ["add", "-A"],
  ["add", "d"],
  ["add", "d/x", "d/y"],
  ["add", "d/s/z"],
  ["add", "k", "d"],
  ["add", "./d"],
  ["add", "-A", "d/s"],
  ["add", "-u", "d"],
  ["add", "e/k"],
  ["add", "t"],
  ["add", "f/k/q"],
  ["add", "f"],
  ["add", "d/nope"],
])
  test(`git ${argv.join(" ")} lists the ignored directory above an operand as native Git does`, () =>
    compare(trackedUnderIgnored, argv));

/**
 * Ignore rules match names case-sensitively unless `core.ignoreCase` is true, and native's
 * default is false, so `!A/` in `e/.gitignore` does not re-include `e/a/` from a root `a/`.
 */
for (const [label, setting] of [
  ["unset", undefined],
  ["false", "false"],
  ["true", "on"],
] as const) {
  const fixture = (root: string) => {
    if (setting !== undefined) native(root, ["config", "core.ignoreCase", setting]);
    put(root, { ".gitignore": "a/\n", "e/.gitignore": "!A/\n", "e/a/leaf": "leaf\n" });
  };
  for (const argv of [
    ["add", "-A"],
    ["add", "e"],
    ["add", "e/a/leaf"],
    ["status", "--porcelain", "--untracked-files=all"],
  ])
    test(`git ${argv.join(" ")} with core.ignoreCase ${label} matches native Git`, () =>
      compare(fixture, argv));
}

/**
 * A command reads `core.ignoreCase` when it first matches ignore rules, so a bad value fails
 * `add`, while `git config` reads and writes other keys, as native's does.
 */
for (const argv of [
  ["add", "f"],
  ["config", "user.name"],
  ["config", "user.name", "X"],
])
  test(`git ${argv.join(" ")} with a bad core.ignoreCase matches native Git`, async () => {
    const run = async (engine: "native" | "waffle") => {
      const root = mkdtempSync(join(tmpdir(), "waffle-git-add-selection-"));
      try {
        native(root, ["init", "-q", "-b", "main"]);
        native(root, ["config", "user.name", "A"]);
        native(root, ["config", "core.ignoreCase", "bogus"]);
        put(root, { f: "f\n" });
        const result =
          engine === "native"
            ? spawnSync("git", argv, { cwd: root, env: environment, encoding: "utf8" })
            : await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
                argv,
                cwd: root,
                env: environment,
              });
        const index = spawnSync("git", ["ls-files", "--stage"], { cwd: root, env: environment });
        const { status, stdout } = result;
        const stderr = result.stderr.replace(/^git: /gm, "fatal: ");
        const config = readFileSync(join(root, ".git/config"), "utf8");
        return { status, stdout, stderr, index: index.stdout.toString(), config };
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    assert.deepEqual(await run("waffle"), await run("native"));
  });

/**
 * The scan tests a directory with its trailing '/', as native `treat_directory` does, so
 * `!allowed/` in `cache/.gitignore` keeps `cache/allowed` that a root `/cache/**` excludes,
 * and the scan and the operand check agree. A nested `.git` directory is still skipped.
 */
function directoryOnlyNegation(root: string) {
  put(root, {
    ".gitignore": "/cache/**\n",
    "cache/.gitignore": "!allowed/\n!allowed/**\n",
    "cache/allowed/x": "x\n",
    "cache/other/y": "y\n",
    "sub/.git/f": "f\n",
    "sub/g": "g\n",
  });
}

for (const argv of [
  ["add", "cache/allowed/x"],
  ["add", "cache"],
  ["add", "-A"],
  ["add", "."],
  ["add", "cache/other/y"],
  ["add", "cache/allowed"],
  ["add", "cache/allowed/"],
  ["add", "./cache/allowed"],
  ["status", "--porcelain", "--untracked-files=all"],
])
  test(`git ${argv.join(" ")} keeps a directory a directory-only pattern re-includes`, () =>
    compare(directoryOnlyNegation, argv, true));

/**
 * `add -u` first dies at the first operand that matches nothing and does not exist, in order,
 * then reports every operand no index entry matches, existing or not, and exits 128 with the
 * index unchanged.
 */
function trackedAndUntracked(root: string) {
  put(root, { tracked: "t\n" });
  native(root, ["add", "tracked"]);
  put(root, { tracked: "t2\n", existing: "e\n", other: "o\n" });
}

for (const argv of [
  ["add", "-u", "existing", "missing"],
  ["add", "-u", "missing", "existing"],
  ["add", "-u", "existing", "other"],
  ["add", "-u", "tracked", "existing", "existing"],
  ["add", "-u", "tracked"],
  ["add", "existing", "missing"],
  ["add", "-u", "tracked", "./existing"],
  ["add", "./missing"],
  ["add", "-u", "./existing", "./missing"],
])
  test(`git ${argv.join(" ")} checks its operands in native Git's order`, () =>
    compare(trackedAndUntracked, argv, true));

/**
 * `add -u` converts the tracked files before it reports the operands no index entry matches,
 * so a `core.safecrlf` refusal on `tracked` comes first, wherever the operands put it.
 */
function unsafeCrlf(root: string) {
  trackedAndUntracked(root);
  native(root, ["config", "core.autocrlf", "input"]);
  native(root, ["config", "core.safecrlf", "true"]);
  put(root, { tracked: "a\r\nb\n" });
}

for (const argv of [
  ["add", "-u", "tracked", "existing"],
  ["add", "-u", "existing", "tracked"],
])
  test(`git ${argv.join(" ")} refuses a CRLF conversion first, as native Git does`, () =>
    compare(unsafeCrlf, argv, true));
