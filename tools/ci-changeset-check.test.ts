import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { changesetPackages, checkChangesets, failureMessage } from "./ci-changeset-check.ts";

// Each case commits a branch on top of one fixture base and checks base...branch, the way CI
// checks a pull request. The fixture has two public workspace packages, one depending on the
// other through `workspace:*` as the relay depends on the runtime, and a private package.

const corePackage = {
  name: "@fixture/core",
  version: "1.0.0",
  files: ["src", "!**/*.test.ts", "README.md"],
  exports: { ".": "./src/index.ts" },
};
const relayPackage = {
  name: "@fixture/relay",
  version: "1.0.0",
  files: ["src"],
  devDependencies: { "@fixture/core": "workspace:*" },
};

let repository = "";
const base = "main";

function git(args: readonly string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.com",
      "-c",
      "commit.gpgsign=false",
    ].concat(args),
    { cwd: repository, encoding: "utf8" },
  );
}

function write(path: string, contents: string): void {
  mkdirSync(join(repository, dirname(path)), { recursive: true });
  writeFileSync(join(repository, path), contents);
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Commits `edit` on a new branch from the fixture base and returns the branch name. */
function branch(name: string, edit: () => void): string {
  git(["switch", "--quiet", "-c", name, base]);
  edit();
  git(["add", "-A"]);
  git(["commit", "--quiet", "-m", name]);
  return name;
}

beforeAll(() => {
  repository = mkdtempSync(join(tmpdir(), "changeset-check-fixture-"));
  git(["init", "--quiet", "--initial-branch", base]);
  write("package.json", json({ name: "fixture", private: true, workspaces: ["packages/*"] }));
  write(".changeset/config.json", "{}\n");
  write(".changeset/README.md", "Changesets live here.\n");
  write(".changeset/pending.md", '---\n"@fixture/core": patch\n---\n\nA pending change.\n');
  write("packages/core/package.json", json(corePackage));
  write("packages/core/README.md", "core\n");
  write("packages/core/src/index.ts", "export const value = 1;\n");
  write("packages/core/src/index.test.ts", "// test\n");
  write("packages/core/tests/core.test.ts", "// test\n");
  write("packages/core/CHANGELOG.md", "# @fixture/core\n");
  write("packages/relay/package.json", json(relayPackage));
  write("packages/relay/src/index.ts", "export const relay = 1;\n");
  write("packages/relay/scripts/build.ts", "// build\n");
  write("packages/tool/package.json", json({ name: "@fixture/tool", private: true }));
  write("packages/tool/src/index.ts", "export {};\n");
  write("tools/check.ts", "// tool\n");
  write("docs/guide.md", "# Guide\n");
  git(["add", "-A"]);
  git(["commit", "--quiet", "-m", "base"]);
});

afterAll(() => {
  if (repository) rmSync(repository, { recursive: true, force: true });
});

test("a published change without a changeset fails and names the file", () => {
  const head = branch("published", () => {
    write("packages/core/src/index.ts", "export const value = 2;\n");
    write("packages/core/src/added.ts", "export {};\n");
  });
  const result = checkChangesets(repository, base, head);
  expect(result.optedOut).toBe(false);
  expect(result.missing).toEqual([
    {
      name: "@fixture/core",
      directory: "packages/core",
      files: ["packages/core/src/added.ts", "packages/core/src/index.ts"],
    },
  ]);
  const message = failureMessage(result.missing);
  expect(message).toContain("packages/core/src/index.ts");
  expect(message).toContain('"@fixture/core": patch');
  expect(message).toContain("bunx changeset --empty");
});

test("a deleted published file and a package depending on a workspace package both count", () => {
  const head = branch("deleted", () => {
    rmSync(join(repository, "packages/core/README.md"));
    write("packages/relay/src/index.ts", "export const relay = 2;\n");
  });
  const result = checkChangesets(repository, base, head);
  expect(result.missing.map((entry) => [entry.name, entry.files])).toEqual([
    ["@fixture/core", ["packages/core/README.md"]],
    ["@fixture/relay", ["packages/relay/src/index.ts"]],
  ]);
});

test("a changeset naming the changed package passes", () => {
  const head = branch("with-changeset", () => {
    write("packages/core/src/index.ts", "export const value = 3;\n");
    write(".changeset/core-value.md", '---\n"@fixture/core": patch\n---\n\nValue is 3.\n');
  });
  expect(checkChangesets(repository, base, head)).toEqual({ optedOut: false, missing: [] });
});

test("a changeset naming only another package still fails for the changed one", () => {
  const head = branch("wrong-changeset", () => {
    write("packages/core/src/index.ts", "export const value = 4;\n");
    write("packages/relay/src/index.ts", "export const relay = 4;\n");
    write(".changeset/relay.md", "---\n'@fixture/relay': patch\n---\n\nRelay is 4.\n");
  });
  expect(checkChangesets(repository, base, head).missing.map((entry) => entry.name)).toEqual([
    "@fixture/core",
  ]);
});

test("an existing changeset edited by the pull request does not count as added", () => {
  const head = branch("edited-changeset", () => {
    write("packages/core/src/index.ts", "export const value = 5;\n");
    write(".changeset/pending.md", '---\n"@fixture/core": patch\n---\n\nMore.\n');
  });
  expect(checkChangesets(repository, base, head).missing).toHaveLength(1);
});

test("an empty changeset opts out", () => {
  const head = branch("empty-changeset", () => {
    write("packages/core/src/index.ts", "export const value = 6;\n");
    write(".changeset/no-release.md", "---\n---\n");
  });
  expect(checkChangesets(repository, base, head)).toEqual({ optedOut: true, missing: [] });
});

test("test, fixture, tool, docs and private package changes pass", () => {
  const head = branch("unpublished", () => {
    write("packages/core/src/index.test.ts", "// changed test\n");
    write("packages/core/tests/core.test.ts", "// changed test\n");
    write("packages/core/CHANGELOG.md", "# @fixture/core\n\nNotes.\n");
    write("packages/relay/scripts/build.ts", "// changed build\n");
    write("packages/tool/src/index.ts", "export const tool = 1;\n");
    write("tools/check.ts", "// changed tool\n");
    write("docs/guide.md", "# Changed guide\n");
  });
  expect(checkChangesets(repository, base, head)).toEqual({ optedOut: false, missing: [] });
});

test("a Version Packages diff that consumes changesets passes", () => {
  const head = branch("version-packages", () => {
    rmSync(join(repository, ".changeset/pending.md"));
    write("packages/core/package.json", json({ ...corePackage, version: "1.0.1" }));
    write("packages/relay/package.json", json({ ...relayPackage, version: "1.0.1" }));
    write("packages/core/CHANGELOG.md", "# @fixture/core\n\n## 1.0.1\n\nA pending change.\n");
  });
  expect(checkChangesets(repository, base, head)).toEqual({ optedOut: false, missing: [] });
});

test("a manifest change beyond the version needs a changeset", () => {
  const head = branch("manifest", () => {
    const exports = { ".": "./src/index.ts", "./extra": "./src/extra.ts" };
    write("packages/core/package.json", json({ ...corePackage, exports }));
  });
  expect(checkChangesets(repository, base, head).missing).toEqual([
    { name: "@fixture/core", directory: "packages/core", files: ["packages/core/package.json"] },
  ]);
});

test("changeset frontmatter parsing", () => {
  expect(changesetPackages("---\n---\n")).toBeNull();
  expect(changesetPackages("---\n\n---\n\nNothing.\n")).toBeNull();
  expect(changesetPackages('---\n"@a/b": patch\nc: minor\n---\n')).toEqual(new Set(["@a/b", "c"]));
  expect(() => changesetPackages("no frontmatter\n")).toThrow();
  expect(() => changesetPackages("---\n- a\n---\n")).toThrow();
});
