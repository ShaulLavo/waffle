import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { cleanRefName } from "../src/git-ref-clean.ts"

/** Whether native Git accepts `name` where isomorphic-git's callers check it. */
function gitAccepts(name: string) {
  const check = spawnSync("git", ["check-ref-format", "--allow-onelevel", name])
  if (check.error) throw check.error
  return check.status === 0
}

const suggestions: readonly (readonly [string, string])[] = [
  ["my branch", "my-branch"],
  ["feature..x", "feature.x"],
  ["a/.b", "a/-b"],
  [".hidden", "hidden"],
  ["refs/heads/.hidden", "refs/heads/-hidden"],
  ["x.lock", "x"],
  ["refs/heads/a.lock.lock", "refs/heads/a"],
  ["refs/x.lock/y", "refs/x/y"],
  ["-lead", "lead"],
  ["trail~", "trail-"],
  ["a@{b", "a@-b"],
  ["@{u}", "@-u}"],
  ["foo//bar/", "foo/bar"],
  ["foo..", "foo"],
  ["a.lock.", "a"],
  ["refs/heads/a[b", "refs/heads/a-b"],
  ["tab\tname", "tab-name"],
  ["del\x7fname", "del-name"],
  ["naïve branch", "naïve-branch"],
  ["", "unnamed"],
  ["@", "unnamed"],
  ["./.", "unnamed"],
]

// Names that were recorded from clean-git-ref 2.0.1, plus the edge cases above.
const corpus = suggestions
  .map(([name]) => name)
  .concat([
    "--lead",
    "trail-",
    "a:b",
    "a\\b",
    "?*",
    "~^:",
    "./a",
    "../a",
    "a/./b",
    "...",
    "a b c",
    " lead",
    "x~1^2",
    "refs/heads/ok",
    "a/.lock",
    "end.lock/",
    "a*b?c",
    "^x^",
    "a..lock",
    "-",
    "a-",
    "a/-b",
    "a.\\",
    "\\a",
    "a@{1}.lock",
    "ref name.",
    ".lock",
    "foo/bar/",
    "x/..",
    "a:b:c-",
    "-@",
    "@/@",
    "a/@",
    "HEAD",
    "-.x",
    ".-x",
    "a/b/.",
    "a.lock/.lock",
  ])

test("rewrites names as Git's sanitizer does, then trims the ends Git refuses", () => {
  for (const [name, suggestion] of suggestions)
    expect([name, cleanRefName(name)]).toEqual([name, suggestion])
})

test("every suggestion for the corpus passes git check-ref-format", () => {
  for (const name of corpus) expect([name, gitAccepts(cleanRefName(name))]).toEqual([name, true])
}, 120_000)

const pieces = [
  "a",
  "b",
  "z9",
  ".",
  "..",
  "/",
  "//",
  "-",
  "@",
  "{",
  "@{",
  "}",
  ".lock",
  "lock",
  "~",
  "^",
  ":",
  "?",
  "*",
  "[",
  "\\",
  " ",
  "\t",
  "\x01",
  "\x7f",
  "é",
  "HEAD",
]

// Each name runs native git check-ref-format, so these tests get a generous hang cap.
test("every suggestion for random names passes git check-ref-format, and valid names stay", () => {
  let state = 0x2545f491
  const next = () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return state >>> 0
  }
  for (let round = 0; round < 400; round++) {
    const name = Array.from({ length: next() % 9 }, () => pieces[next() % pieces.length]).join("")
    const suggestion = cleanRefName(name)
    expect([name, suggestion.startsWith("-"), gitAccepts(suggestion)]).toEqual([name, false, true])
    if (!name.startsWith("-") && gitAccepts(name)) expect([name, suggestion]).toEqual([name, name])
  }
}, 120_000)

test("refuses a name that is not a string", () => {
  expect(() => cleanRefName(1 as unknown as string)).toThrow(TypeError)
})
