import assert from "node:assert/strict"
import { test } from "node:test"
import { basePackages, basePrograms } from "../packages/base/src/index.ts"
import { coreutils } from "../packages/coreutils/src/index.ts"
import { findutils } from "../packages/findutils/src/index.ts"
import { grep } from "../packages/grep/src/index.ts"
import { ripgrep } from "../packages/ripgrep/src/index.ts"
import { sed } from "../packages/sed/src/index.ts"

const families = [coreutils, findutils, grep, ripgrep, sed]

test("base composes exactly the five base families and all of their programs", () => {
  // Opt-in families such as awk, diffutils, jq and gh install on their own, never through base.
  assert.deepEqual(
    basePackages.map((family) => family.name),
    families.map((family) => family.name),
  )
  for (const [index, family] of basePackages.entries()) assert.equal(family, families[index])
  assert.deepEqual(
    basePrograms,
    families.flatMap((family) => family.programs),
  )
})

test("base family sources cover unique canonical programs", () => {
  const programs = families.flatMap((family) => family.programs)
  assert.ok(programs.length > 0)
  assert.equal(new Set(programs.map((program) => program.path)).size, programs.length)
  for (const program of programs) {
    assert.match(program.path, /^\/usr\/bin\/[^/]+$/)
    assert.deepEqual(program.aliases, [program.path.replace("/usr/", "/")])
    assert.ok(program.wasm instanceof URL)
  }
})

test("family identities and program names are stable", () => {
  assert.deepEqual(
    families.map((family) => family.name),
    ["coreutils", "findutils", "grep", "ripgrep", "sed"],
  )
  assert.deepEqual(
    coreutils.programs.map((program) => program.path.slice("/usr/bin/".length)),
    [
      "env",
      "clear",
      "cat",
      "cut",
      "tr",
      "head",
      "nl",
      "which",
      "ls",
      "mkdir",
      "seq",
      "sort",
      "tail",
      "uniq",
      "wc",
      "touch",
      "rm",
      "cp",
      "mv",
      "echo",
      "date",
      "dd",
      "b2sum",
      "cksum",
      "md5sum",
      "sha1sum",
      "sha224sum",
      "sha256sum",
      "sha384sum",
      "sha512sum",
      "sum",
    ],
  )
})

test("artifact admission lists every exported family guest and its notices", async () => {
  for (const family of families) {
    const recipe: unknown = await Bun.file(
      new URL(`../packages/${family.name}/package-artifacts.json`, import.meta.url),
    ).json()
    assert.ok(
      recipe && typeof recipe === "object" && "files" in recipe && Array.isArray(recipe.files),
    )
    const files: unknown[] = recipe.files
    const guests = files.filter((file) => typeof file === "string" && file.endsWith(".wasm"))
    const expected = family.programs.map((program) => `dist/${program.path.split("/").at(-1)}.wasm`)
    guests.sort()
    expected.sort()
    assert.deepEqual(guests, expected)
    assert.equal(
      files.filter((file) => typeof file === "string" && file.endsWith("NOTICES.txt")).length,
      1,
    )
  }
})
