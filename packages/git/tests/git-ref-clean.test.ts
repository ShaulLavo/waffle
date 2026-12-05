import { expect, test } from "bun:test";
import { cleanRefName } from "../src/git-ref-clean.ts";

// Recorded from clean-git-ref 2.0.1, which this module replaces in the bundles.
const recorded: readonly (readonly [string, string])[] = [
  ["my branch", "my-branch"],
  ["feature..x", "feature.x"],
  ["a/.b", "a/.b"],
  [".hidden", ".hidden"],
  ["x.lock", "x"],
  ["a/b.lock", "a/b"],
  ["-lead", "lead"],
  ["--lead", "-lead"],
  ["trail~", "trail"],
  ["trail-", "trail"],
  ["a@{b", "a-b"],
  ["@{u}", "-u}"],
  ["foo/", "foo"],
  ["foo//", "foo/"],
  ["foo.", "foo"],
  ["foo..", "foo"],
  ["a:b", "a-b"],
  ["a\\b", "a-b"],
  ["?*", ""],
  ["~^:", "-"],
  ["a.lock.lock", "a.lock"],
  ["./a", "/a"],
  ["../a", "./a"],
  ["a/./b", "a//b"],
  ["...", "."],
  ["a b c", "a-b-c"],
  [" lead", "lead"],
  ["x~1^2", "x-1-2"],
  ["refs/heads/ok", "refs/heads/ok"],
  ["", ""],
  ["@", "@"],
  ["a/.lock", "a/"],
  ["end.lock/", "end"],
  ["a*b?c", "a-b-c"],
  ["^x^", "x"],
  ["a..lock", "a"],
  ["-", ""],
  ["a-", "a"],
  ["a/-b", "a/-b"],
  ["a.\\", "a"],
  ["\\a", "a"],
  ["a@{1}.lock", "a-1}"],
  ["ref name.", "ref-name"],
  ["tab\tname", "tab\tname"],
  ["naïve branch", "naïve-branch"],
  ["a\u0000b", "a\u0000b"],
  [".lock", ""],
  ["foo/bar/", "foo/bar"],
  ["x/..", "x"],
  ["a:b:c-", "a-b-c"],
];

test("suggests the same ref names clean-git-ref 2.0.1 did", () => {
  for (const [name, suggestion] of recorded) expect([name, cleanRefName(name)]).toEqual([name, suggestion]);
});

test("refuses a name that is not a string", () => {
  expect(() => cleanRefName(1 as unknown as string)).toThrow(TypeError);
});
