import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBaseRef } from "./git-base.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function git(cwd: string, args: readonly string[]): void {
  const identity = ["-c", "user.name=probe", "-c", "user.email=probe@example.invalid"];
  execFileSync("git", identity.concat("-c", "commit.gpgsign=false", args), {
    cwd,
    stdio: "ignore",
  });
}

test("pull requests compare with the fetched base branch, other CI runs with HEAD", () => {
  expect(resolveBaseRef(".", { GITHUB_ACTIONS: "true", GITHUB_BASE_REF: "main" })).toBe(
    "origin/main",
  );
  expect(resolveBaseRef(".", { GITHUB_ACTIONS: "true", GITHUB_BASE_REF: "" })).toBe("HEAD");
});

test("resolveBaseRef forwards the supplied Git environment", () => {
  const repo = mkdtempSync(join(tmpdir(), "waffle-git-base-"));
  const nonGitDir = mkdtempSync(join(tmpdir(), "waffle-git-base-cwd-"));
  directories.push(repo, nonGitDir);
  writeFileSync(join(repo, "README.md"), "base\n");
  git(repo, ["init", "--quiet"]);
  git(repo, ["add", "."]);
  git(repo, ["commit", "--quiet", "-m", "base"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  const expected = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repo,
    encoding: "utf8",
  }).trim();
  expect(resolveBaseRef(nonGitDir, { GIT_DIR: join(repo, ".git") })).toBe(expected);
});
