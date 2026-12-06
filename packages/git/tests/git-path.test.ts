import { expect, test } from "bun:test";
import { posix } from "node:path";
import { join } from "../src/git-path.ts";

const cases: readonly (readonly string[])[] = [
  [],
  [""],
  ["", ""],
  ["/"],
  ["//"],
  ["."],
  ["./"],
  [".."],
  ["../"],
  ["/.."],
  ["/../a"],
  ["a", ".."],
  ["a", "../"],
  ["a", "..", ".."],
  ["/a", "..", ".."],
  ["a/b", "../../.."],
  ["dir", ".git", "refs/heads/main"],
  ["/repo", ".git/objects", "ab", "cdef"],
  ["/repo/", "/sub/", "file"],
  ["a", "/b"],
  ["a\\b", "c"],
  ["C:/x", "y"],
  ["..a", "b..", "..."],
  ["a/./b/.", "c/"],
];

test("joins as Node's path.posix.join does", () => {
  for (const parts of cases) expect([parts, join(...parts)]).toEqual([parts, posix.join(...parts)]);
});

test("matches path.posix.join on random segments", () => {
  const pieces = ["", ".", "..", "/", "//", "a", "b/", "/c", "d.e", "..f", "\\", " ", "é"];
  let state = 0x1b873593;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
  for (let round = 0; round < 2000; round++) {
    const parts = Array.from({ length: next() % 5 }, () =>
      Array.from({ length: next() % 4 }, () => pieces[next() % pieces.length]).join(""),
    );
    expect([parts, join(...parts)]).toEqual([parts, posix.join(...parts)]);
  }
});

test("refuses a part that is not a string", () => {
  expect(() => join("a", undefined as unknown as string)).toThrow(TypeError);
});
