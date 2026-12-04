import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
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
  GIT_AUTHOR_NAME: "Log format",
  GIT_AUTHOR_EMAIL: "log@example.invalid",
  GIT_COMMITTER_NAME: "Log format",
  GIT_COMMITTER_EMAIL: "log@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

/**
 * Messages whose subjects a careless renderer gets wrong: replacement patterns, a subject that
 * wraps onto a second line, leading blank lines, trailing whitespace and CR, a literal
 * placeholder, and an empty message.
 */
const MESSAGES = [
  "cost $& and $$ and $` and $' x\n",
  "first line\nsecond line\n\nbody\n",
  "\n\nleading blank\n",
  "trailing spaces   \n  indented second\n",
  "tab\there\r\nwith cr\n",
  "subject %s %H literal\n",
  "",
];

let repository = "";

before(() => {
  repository = mkdtempSync(join(tmpdir(), "waffle-git-log-format-"));
  execFileSync("git", ["-C", repository, "init", "-q", "-b", "main"], { env: environment });
  for (const message of MESSAGES)
    execFileSync(
      "git",
      ["-C", repository, "commit", "-q", "--allow-empty", "--allow-empty-message", "--cleanup=verbatim", "-F", "-"],
      { env: environment, input: message },
    );
});

after(() => rmSync(repository, { recursive: true, force: true }));

async function waffle(argv: readonly string[]) {
  const result = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
    argv,
    cwd: repository,
    env: environment,
  });
  return { status: result.status, stdout: result.stdout };
}

function native(argv: readonly string[]) {
  const result = spawnSync("git", argv, { cwd: repository, env: environment, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout };
}

for (const argv of [
  ["log", "--format=%s"],
  ["log", "--format=%h %s"],
  ["log", "--format=%H %s"],
  ["log", "--oneline"],
  ["log", "--format=%h"],
  ["log", "--format=%s%n%H%%"],
  ["log", "--format="],
  ["log", "--pretty=format:%s"],
  ["log", "--pretty=format:"],
  ["log", "--pretty=tformat:%h"],
  ["log", "--format=format:%s"],
  ["log", "-n", "2", "--format=%s"],
])
  test(`git ${argv.join(" ")} prints what native Git prints`, async () =>
    assert.deepEqual(await waffle(argv), native(argv)));

/** Native prints `%an` and the like, and fails on bare text; Waffle refuses both before output. */
for (const format of ["%an", "100%", "hello", "oneline"])
  test(`git log --format=${format} is refused`, async () =>
    assert.deepEqual(await waffle(["log", `--format=${format}`]), { status: 129, stdout: "" }));
