import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  GIT_AUTHOR_NAME: "Refs",
  GIT_AUTHOR_EMAIL: "refs@example.invalid",
  GIT_COMMITTER_NAME: "Refs",
  GIT_COMMITTER_EMAIL: "refs@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

/** `main` and `keep` packed, and `drop` both packed and loose at different commits. */
function fixture(dir: string) {
  mkdirSync(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: environment });
  git("init", "-q", "-b", "main");
  for (const name of ["a", "b", "c", "d", "e"]) {
    writeFileSync(join(dir, name), `${name}\n`);
    git("add", name);
    git("commit", "-q", "-m", name);
  }
  git("branch", "drop", "HEAD~2");
  git("branch", "keep", "HEAD~1");
  git("pack-refs", "--all");
  git("update-ref", "refs/heads/drop", "HEAD~3");
}

/** Every ref file and directory, the packed bytes and any lock or staging file left behind. */
function refState(dir: string) {
  const refs = join(dir, ".git/refs");
  return {
    loose: readdirSync(refs, { recursive: true, encoding: "utf8" })
      .sort()
      .map((path) =>
        statSync(join(refs, path)).isFile() ? `${path} ${readFileSync(join(refs, path))}` : `${path}/`,
      ),
    packed: readFileSync(join(dir, ".git/packed-refs")).toString("latin1"),
    left: readdirSync(join(dir, ".git")).filter((name) => /\.(lock|new)$/u.test(name)),
  };
}

function waffle(dir: string, fs: GitFilesystem = nodeGitFilesystem) {
  return captureGit((invocation) => runGit(fs, invocation), {
    argv: ["branch", "-D", "drop"],
    cwd: dir,
    env: environment,
  });
}

/** Native locks the loose ref before it publishes anything, so a ref it cannot lock keeps both
 * its loose and packed values. */
test.skipIf(process.getuid?.() === 0)(
  "branch -D of a ref whose directory is read-only changes nothing, as native Git does",
  async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-git-ref-delete-"));
    const ours = join(scratch, "waffle");
    const theirs = join(scratch, "native");
    try {
      fixture(ours);
      cpSync(ours, theirs, { recursive: true });
      const before = refState(ours);
      for (const dir of [ours, theirs]) chmodSync(join(dir, ".git/refs/heads"), 0o555);
      const actual = await waffle(ours);
      const native = spawnSync("git", ["branch", "-D", "drop"], { cwd: theirs, env: environment });
      for (const dir of [ours, theirs]) chmodSync(join(dir, ".git/refs/heads"), 0o755);
      expect(actual.status).toBe(native.status ?? -1);
      expect(actual.status).toBe(1);
      expect(actual.stderr).toStartWith("git: could not delete reference refs/heads/drop: cannot lock ref");
      expect(refState(ours)).toEqual(refState(theirs));
      expect(refState(ours)).toEqual(before);
    } finally {
      for (const dir of [ours, theirs])
        if (existsSync(dir)) chmodSync(join(dir, ".git/refs/heads"), 0o755);
      rmSync(scratch, { recursive: true, force: true });
    }
  },
);

/** A filesystem whose writes to `packed-refs.new` stop after `limit` bytes, as a full disk or
 * `RLIMIT_FSIZE` stops them. */
function shortWrites(limit: number): GitFilesystem {
  const { promises } = nodeGitFilesystem;
  return {
    ...nodeGitFilesystem,
    promises: {
      ...promises,
      async writeFile(path, data, options) {
        if (!path.endsWith("/packed-refs.new") || data.length <= limit)
          return promises.writeFile(path, data, options);
        await promises.writeFile(path, typeof data === "string" ? data.slice(0, limit) : data.subarray(0, limit));
        throw Object.assign(new Error(`EFBIG: file too large, write '${path}'`), { code: "EFBIG" });
      },
    },
  };
}

/** Native writes `packed-refs.new` and renames it over `packed-refs`, so a short write leaves
 * the old file whole. Native runs under `prlimit --fsize` where the host has it. */
test("branch -D whose packed-refs write is cut short changes nothing, as native Git does", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-ref-delete-"));
  const ours = join(scratch, "waffle");
  const theirs = join(scratch, "native");
  try {
    fixture(ours);
    cpSync(ours, theirs, { recursive: true });
    const before = refState(ours);
    const actual = await waffle(ours, shortWrites(120));
    expect(actual.status).toBe(1);
    expect(actual.stderr).toStartWith("git: could not delete reference refs/heads/drop: EFBIG");
    expect(refState(ours)).toEqual(before);
    if (spawnSync("prlimit", ["--version"]).status !== 0) return;
    const native = spawnSync(
      "sh",
      ["-c", `trap '' XFSZ; exec prlimit --fsize=120:120 git branch -D drop`],
      { cwd: theirs, env: environment },
    );
    expect(native.status).toBe(1);
    expect(refState(theirs)).toEqual(before);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
