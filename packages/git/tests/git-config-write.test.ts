import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as isomorphic from "#isomorphic-git";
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
  GIT_AUTHOR_NAME: "Config write",
  GIT_AUTHOR_EMAIL: "config@example.invalid",
  GIT_COMMITTER_NAME: "Config write",
  GIT_COMMITTER_EMAIL: "config@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

function git(dir: string, ...args: string[]) {
  return execFileSync("git", ["-C", dir].concat(args), { env: environment, encoding: "utf8" });
}

/** `main` with one commit, branch `x`, and a remote whose `side` branch a checkout can guess. */
function fixture(dir: string) {
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "base");
  git(dir, "branch", "x");
  git(dir, "config", "remote.origin.url", "https://example.invalid/repo.git");
  git(dir, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  git(dir, "update-ref", "refs/remotes/origin/side", "main");
}

/**
 * Run `argv` through native Git and Waffle on copies of one fixture and compare `.git/config`,
 * and with `warnings` the warnings on standard error too. Waffle's checkout does not print
 * native's `Switched to a new branch` yet.
 */
async function compare(argv: readonly string[], setup: (dir: string) => void, warnings = false) {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-config-write-"));
  try {
    const source = join(scratch, "source");
    mkdirSync(source);
    fixture(source);
    setup(source);
    const run = async (engine: "native" | "waffle") => {
      const dir = join(scratch, engine);
      cpSync(source, dir, { recursive: true });
      const result =
        engine === "native"
          ? spawnSync("git", argv, { cwd: dir, env: environment, encoding: "utf8" })
          : await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
              argv,
              cwd: dir,
              env: environment,
            });
      const config = readFileSync(join(dir, ".git/config"), "utf8");
      const lines = result.stderr.split("\n").filter((line) => line.startsWith("warning: "));
      return { status: result.status, config, warnings: warnings ? lines : [] };
    };
    assert.deepEqual(await run("waffle"), await run("native"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Run `argv` through native Git and `call` through the patched library, and compare config. */
async function compareLibrary(
  argv: readonly string[],
  call: (dir: string) => Promise<unknown>,
  setup: (dir: string) => void,
) {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-config-library-"));
  try {
    const source = join(scratch, "source");
    mkdirSync(source);
    fixture(source);
    setup(source);
    const [native, library] = ["native", "library"].map((name) => join(scratch, name));
    cpSync(source, native!, { recursive: true });
    cpSync(source, library!, { recursive: true });
    spawnSync("git", argv, { cwd: native, env: environment, encoding: "utf8" });
    await call(library!);
    const config = (dir: string) => readFileSync(join(dir, ".git/config"), "utf8");
    assert.equal(config(library!), config(native!));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** A config ending in a value that continues past its last line. */
function continued(dir: string) {
  appendFileSync(join(dir, ".git/config"), "[foo]\n\tname = End\\\n");
}

function track(dir: string) {
  git(dir, "config", "branch.x.remote", ".");
  git(dir, "config", "branch.x.merge", "refs/heads/main");
}

test("branch -D of the branch whose section ends the config keeps the final newline", () =>
  compare(["branch", "-D", "x"], track));

test("branch -D of the branch whose section is not last leaves the rest as native Git does", () =>
  compare(["branch", "-D", "x"], (dir) => {
    track(dir);
    git(dir, "config", "user.name", "After");
  }));

test("branch -D removes a section's trailing comment and blank line, as native Git does", () =>
  compare(["branch", "-D", "x"], (dir) => {
    track(dir);
    appendFileSync(join(dir, ".git/config"), "# about x\n\n");
  }));

test("checkout that guesses a tracking branch appends its section as native Git does", () =>
  compare(["checkout", "side"], () => undefined));

test("checkout that guesses a tracking branch ends a config without a final newline", () =>
  compare(["checkout", "side"], (dir) => {
    const path = join(dir, ".git/config");
    writeFileSync(path, readFileSync(path, "utf8").replace(/\n$/, ""));
  }));

/** A config whose last line, `line`, has no final newline, after branch `x`'s section. */
function unterminated(line: string) {
  return (dir: string) => {
    track(dir);
    appendFileSync(join(dir, ".git/config"), line);
  };
}

/** Native rewrites only the lines it changes, so an unchanged last line keeps its bytes. */
for (const [label, line] of [
  ["a header line holding a variable", "[user] name = Old"],
  ["a variable line", "[user]\n\tname = Old"],
  ["a comment", "[user]\n\tname = Old\n# end"],
] as const)
  test(`branch -D keeps ${label} that ends the config without a newline`, () =>
    compare(["branch", "-D", "x"], unterminated(line)));

/** A changed last line, or one a new section follows, ends with LF as native writes it. */
test("config replacing a last line without a newline ends it with one", () =>
  compare(["config", "user.name", "New"], unterminated("[user]\n\tname = Old")));

test("config adding a section after a last line without a newline ends that line", () =>
  compare(["config", "user.name", "New"], unterminated("[core]\n\tbare = false")));

/** A config ending in a value continued past the last line, which the next header continues. */
test("guessed checkout after a final continued value matches native Git", () =>
  compare(["checkout", "side"], (dir) => {
    appendFileSync(join(dir, ".git/config"), "[foo]\n\tname = End\\\n");
  }));

/** Native adds a variable after the last header or variable of its section's last occurrence. */
for (const [label, layout] of [
  ["a trailing comment and blank line", "[user]\n\tname = 1\n# c\n\n[b]\n\tz = 1\n"],
  ["a section written twice", "[user]\n\tname = 1\n[b]\n\tz = 1\n[user]\n\tname = 2\n# tail\n"],
  ["an empty section", "[user]\n[b]\n\tz = 1\n"],
  ["a header line holding a variable", "[user] name = 1\n[b]\n"],
  ["blank lines ending the file", "[user]\n\tname = 1\n\n\n"],
] as const)
  test(`config adds a variable to a section with ${label} as native Git does`, () =>
    compare(["config", "user.email", "new@example.invalid"], (dir) =>
      appendFileSync(join(dir, ".git/config"), layout),
    ));

/** A CRLF config keeps each kept line's CR, and an unchanged last line without LF its bytes. */
for (const [label, tail] of [
  ["ends with CRLF", "[user]\r\n\tname = Old\r\n"],
  ["ends without a newline", "[user]\r\n\tname = Old"],
  ["ends with a bare CR", "[user]\r\n\tname = Old\r"],
] as const)
  test(`branch -D in a CRLF config that ${label} matches native Git`, () =>
    compare(["branch", "-D", "x"], (dir) => {
      track(dir);
      const path = join(dir, ".git/config");
      writeFileSync(path, readFileSync(path, "utf8").replace(/\n/g, "\r\n") + tail);
    }));

/** Native removes an old `merge` and adds the new one after `remote`. */
test("guessed checkout replaces an existing merge after remote, as native Git does", () =>
  compare(["checkout", "side"], (dir) => {
    const branch = '[branch "side"]\n\tmerge = refs/heads/old\n\tdescription = d\n';
    appendFileSync(join(dir, ".git/config"), branch);
  }));

/** Each queued change is a pass of its own, so the second key keeps a header after `End\`. */
test("library addRemote after a final continued value matches native remote add", () =>
  compareLibrary(
    ["remote", "add", "other", "https://example.invalid/other.git"],
    (dir) =>
      isomorphic.addRemote({
        fs: nodeGitFilesystem,
        dir,
        remote: "other",
        url: "https://example.invalid/other.git",
      }),
    continued,
  ));

test("library checkout of a remote branch after a final continued value matches native", () =>
  compareLibrary(
    ["checkout", "-q", "side"],
    (dir) => isomorphic.checkout({ fs: nodeGitFilesystem, dir, ref: "side", remote: "origin" }),
    continued,
  ));

const oldMerge = '[branch "side"]\n\tmerge = refs/heads/old\n';

test("library checkout of a remote branch replaces an existing merge as native Git does", () =>
  compareLibrary(
    ["checkout", "-q", "side"],
    (dir) => isomorphic.checkout({ fs: nodeGitFilesystem, dir, ref: "side", remote: "origin" }),
    (dir) => appendFileSync(join(dir, ".git/config"), oldMerge),
  ));

/** Branch `side`'s section, appended to the fixture's config. */
function sideSection(text: string) {
  return (dir: string) => appendFileSync(join(dir, ".git/config"), text);
}

/**
 * Native `install_branch_config` warns about a variable with several values, leaves them, and
 * adds the new `merge` below the section's last line, so `side@{upstream}` stays the first one.
 */
for (const [label, text] of [
  ["two merges", '[branch "side"]\n\tmerge = refs/heads/old\n\tmerge = refs/heads/old2\n'],
  ["two remotes", '[branch "side"]\n\tremote = one\n\tremote = two\n'],
] as const) {
  test(`guessed checkout keeps ${label} with native's warning`, () =>
    compare(["checkout", "side"], sideSection(text), true));
  test(`library checkout of a remote branch keeps ${label} as native Git does`, () =>
    compareLibrary(
      ["checkout", "-q", "side"],
      (dir) => isomorphic.checkout({ fs: nodeGitFilesystem, dir, ref: "side", remote: "origin" }),
      sideSection(text),
    ));
}

/** Native drops the stanza whose only variable, `merge`, goes, and keeps the other. */
const split = '[branch "side"]\n\tremote = origin\n[branch "side"]\n\tmerge = refs/heads/old\n';

test("guessed checkout removes a stanza its merge leaves empty, as native Git does", () =>
  compare(["checkout", "side"], sideSection(split)));

test("library checkout of a remote branch removes a stanza its merge leaves empty", () =>
  compareLibrary(
    ["checkout", "-q", "side"],
    (dir) => isomorphic.checkout({ fs: nodeGitFilesystem, dir, ref: "side", remote: "origin" }),
    sideSection(split),
  ));

/** `git config --unset s.m` against `setConfig` without a value: native maybe_remove_section. */
for (const [label, text] of [
  ["between blank lines", "[a]\n\tx = 1\n\n[s]\n\tm = 1\n\n[b]\n\ty = 1\n"],
  ["below a comment", "[a]\n\tx = 1\n# c\n[s]\n\tm = 1\n"],
  ["above a comment", "[s]\n\tm = 1\n# after\n"],
  ["with a comment on its header", "[s] # c\n\tm = 1\n"],
  ["on its header's line", "[s] m = 1\n[b]\n"],
  ["before an empty stanza", "[s]\n\tm = 1\n[s]\n"],
  ["after a stanza with a variable", "[s]\n\tk = 0\n[s]\n\tm = 1\n"],
  ["before a stanza with a variable", "[t]\n[s]\n\tm = 1\n[s]\n\tk = 2\n"],
] as const)
  test(`library unset of a section's variable ${label} matches native`, () =>
    compareLibrary(
      ["config", "--unset", "s.m"],
      (dir) => isomorphic.setConfig({ fs: nodeGitFilesystem, dir, path: "s.m", value: undefined }),
      sideSection(text),
    ));

/** A section removed from the top keeps the byte order mark before it, and its newline. */
for (const [label, text] of [
  ["alone", "[s]\n\tm = 1\n"],
  ["before another section", "[s]\n\tm = 1\n[t]\n\tx = 1\n"],
  ["after a blank line", "\n[s]\n\tm = 1\n"],
  ["on its header's line", "[s] m = 1\n[t]\n\tx = 1\n"],
  ["with another variable", "[s]\n\tm = 1\n\tn = 2\n"],
] as const)
  test(`library unset after a byte order mark of a variable ${label} matches native`, () =>
    compareLibrary(
      ["config", "--unset", "s.m"],
      (dir) => isomorphic.setConfig({ fs: nodeGitFilesystem, dir, path: "s.m", value: undefined }),
      (dir) => writeFileSync(join(dir, ".git/config"), `\uFEFF${text}`),
    ));

/** `git config --add` against `setConfig` with `append`: below the section's last line. */
for (const [label, text] of [
  ["below the section's other variable", "[s]\n\tm = 1\n\tk = 2\n[t]\n\tx = 1\n"],
  ["in the section's last stanza", "[s]\n\tm = 1\n[t]\n[s]\n\tk = 2\n"],
] as const)
  test(`library append of a value ${label} matches native --add`, () =>
    compareLibrary(
      ["config", "--add", "s.m", "3"],
      (dir) =>
        isomorphic.setConfig({ fs: nodeGitFilesystem, dir, path: "s.m", value: "3", append: true }),
      sideSection(text),
    ));
