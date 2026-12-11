import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import * as git from "#isomorphic-git"
import { GitIndexManager } from "#isomorphic-git/managers"
import { FileSystem } from "#isomorphic-git/models"
import { runGit } from "../src/git-command.ts"
import type { GitFilesystem } from "../src/git-types.ts"
import { nodeGitFilesystem } from "../src/node-filesystem.ts"
import { captureGit } from "./helpers/git-output.ts"

const environment = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_AUTHOR_NAME: "Adding",
  GIT_AUTHOR_EMAIL: "adding@example.invalid",
  GIT_COMMITTER_NAME: "Adding",
  GIT_COMMITTER_EMAIL: "adding@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
}

function nativeIn(dir: string) {
  return (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env: environment, encoding: "utf8", stdio: "pipe" })
}

function write(dir: string, path: string, text: string) {
  const parent = path.split("/").slice(0, -1).join("/")
  if (parent) mkdirSync(join(dir, parent), { recursive: true })
  writeFileSync(join(dir, path), text)
}

/** Commits `tracked`, then replaces the work tree's `from` with `to`. */
function replaced(tracked: readonly string[], from: string, to: readonly string[]) {
  return (dir: string) => {
    const git = nativeIn(dir)
    git("init", "-q", "-b", "main")
    for (const path of tracked) write(dir, path, `${path}\n`)
    git("add", "-A")
    git("commit", "-q", "-m", "base")
    rmSync(join(dir, from), { recursive: true })
    for (const path of to) write(dir, path, `${path} now\n`)
  }
}

/** `d` is unmerged after a conflicted merge, then becomes a directory holding `d/x`. */
function unmergedFile(dir: string) {
  const git = nativeIn(dir)
  git("init", "-q", "-b", "main")
  write(dir, "d", "base\n")
  git("add", "d")
  git("commit", "-q", "-m", "base")
  git("branch", "side")
  write(dir, "d", "main\n")
  git("commit", "-q", "-am", "main")
  git("checkout", "-q", "side")
  write(dir, "d", "side\n")
  git("commit", "-q", "-am", "side")
  git("checkout", "-q", "main")
  assert.equal(spawnSync("git", ["merge", "side"], { cwd: dir, env: environment }).status, 1)
  rmSync(join(dir, "d"))
  write(dir, "d/x", "x\n")
}

/**
 * `path` is committed, then `update-index --index-info` adds a stage-2 entry beside its stage-0
 * one, and the work tree's `path` is replaced with `to`. Native keeps the stage-2 entry when an
 * add removes the stage-0 one, so the path stays unmerged.
 */
function stagedBeside(path: string, to: readonly string[]) {
  return (dir: string) => {
    const git = nativeIn(dir)
    git("init", "-q", "-b", "main")
    write(dir, path, `${path}\n`)
    git("add", "-A")
    git("commit", "-q", "-m", "base")
    const oid = git("rev-parse", `:${path}`).trim()
    execFileSync("git", ["update-index", "--index-info"], {
      cwd: dir,
      env: environment,
      input: `100644 ${oid} 2\t${path}\n`,
    })
    rmSync(join(dir, path.split("/")[0]!), { recursive: true })
    for (const added of to) write(dir, added, `${added} now\n`)
  }
}

/** What a command left behind, read by native Git, including whether it can build a tree. */
function state(dir: string) {
  const read = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: dir, env: environment, encoding: "utf8" })
    return { status: result.status, stdout: result.stdout, stderr: result.stderr }
  }
  return {
    index: read("ls-files", "--stage").stdout,
    worktree: read("status", "--porcelain", "--untracked-files=all").stdout,
    tree: read("write-tree"),
  }
}

const cases: [string, (dir: string) => void, string[][]][] = [
  [
    "a tracked file that became a directory",
    replaced(["d", "e"], "d", ["d/x"]),
    [
      ["add", "d/x"],
      ["add", "d"],
      ["add", "-A"],
      ["add", "."],
    ],
  ],
  [
    "a tracked file that became a deeper directory",
    replaced(["d", "e"], "d", ["d/e/x", "d/y"]),
    [
      ["add", "d/e/x"],
      ["add", "d/e/x", "d/y"],
      ["add", "-u"],
    ],
  ],
  [
    "a nested tracked file that became a directory",
    replaced(["a/b", "a/c"], "a/b", ["a/b/x"]),
    [
      ["add", "a/b/x"],
      ["add", "a"],
    ],
  ],
  [
    "a tracked directory that became a file",
    replaced(["d/x", "d/y/z", "e"], "d", ["d"]),
    [
      ["add", "d"],
      ["add", "-A"],
    ],
  ],
  ["an unmerged file that became a directory", unmergedFile, [["add", "d/x"]]],
  [
    "a file with conflict stages beside stage 0 that became a directory",
    stagedBeside("d", ["d/x"]),
    [
      ["add", "d/x"],
      ["add", "d/x", "d"],
    ],
  ],
  [
    "a file with conflict stages beside stage 0 whose directory became a file",
    stagedBeside("d/x", ["d"]),
    [["add", "d"]],
  ],
]

for (const [name, setup, commands] of cases)
  test(`add over a file-directory change leaves the index native Git does: ${name}`, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-git-add-directory-"))
    try {
      const fixture = join(scratch, "fixture")
      mkdirSync(fixture)
      setup(fixture)
      for (const [index, argv] of commands.entries()) {
        const label = `git ${argv.join(" ")}`
        const ours = join(scratch, `waffle-${index}`)
        const theirs = join(scratch, `native-${index}`)
        cpSync(fixture, ours, { recursive: true })
        cpSync(fixture, theirs, { recursive: true })
        const actual = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
          argv,
          cwd: ours,
          env: environment,
        })
        const expected = spawnSync("git", argv, { cwd: theirs, env: environment, encoding: "utf8" })
        assert.equal(actual.status, expected.status, `${label}: ${actual.stderr}`)
        assert.deepEqual(state(ours), state(theirs), label)
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

/** With `replace`, as native `ADD_CACHE_OK_TO_REPLACE`, an insert removes what it conflicts with. */
test("an index insert replaces conflicting stage-0 entries above and below it", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-index-insert-"))
  try {
    const git = nativeIn(scratch)
    git("init", "-q", "-b", "main")
    for (const path of ["d/x", "d/y/z", "dx", "e/f", "g"]) write(scratch, path, `${path}\n`)
    git("add", "-A")
    const oid = git("hash-object", "-w", "--stdin").trim()
    const gitdir = join(scratch, ".git")
    await GitIndexManager.acquire(
      { fs: new FileSystem(nodeGitFilesystem), gitdir, cache: {} },
      async (index) => {
        // Below: `d/x` and `d/y/z` go, `dx` stays.
        index.insert({ filepath: "d", oid, replace: true })
        // Above: `e/f` goes for a path two levels under it.
        index.insert({ filepath: "e/f/h/i", oid, replace: true })
        // A directory the index no longer has: removed by name, then a file takes its place.
        index.delete({ filepath: "g" })
        index.insert({ filepath: "g/h", oid, replace: true })
        index.delete({ filepath: "g/h" })
        index.insert({ filepath: "g", oid, replace: true })
      },
    )
    assert.deepEqual(git("ls-files").split("\n").filter(Boolean), ["d", "dx", "e/f/h/i", "g"])
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

/** A repository with `d` committed, with the object ID of a blob for a new entry. */
function committedFile(scratch: string) {
  const git = nativeIn(scratch)
  git("init", "-q", "-b", "main")
  write(scratch, "d", "d\n")
  git("add", "d")
  git("commit", "-q", "-m", "base")
  return { git, oid: git("hash-object", "-w", "d").trim() }
}

/** Without `replace`, native `add_index_entry` fails on a conflict before it changes anything. */
test("an index insert without replace refuses a file-directory conflict and keeps the index", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-index-insert-"))
  try {
    const { git, oid } = committedFile(scratch)
    const gitdir = join(scratch, ".git")
    await GitIndexManager.acquire(
      { fs: new FileSystem(nodeGitFilesystem), gitdir, cache: {} },
      async (index) => {
        assert.throws(() => index.insert({ filepath: "d/x", oid }), {
          message: "'d/x' appears as both a file and as a directory",
        })
        assert.throws(() => index.insert({ filepath: "d/x/y", oid }), {
          message: "'d/x/y' appears as both a file and as a directory",
        })
      },
    )
    assert.equal(git("ls-files", "--stage"), `100644 ${oid} 0\td\n`)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

/**
 * Upstream's `updateIndex` adds as native `update-index --add` does, which refuses the conflict
 * unless `--replace` is given.
 */
test("updateIndex refuses a path below a tracked file, as update-index --add does", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-update-index-"))
  try {
    const ours = join(scratch, "waffle")
    const theirs = join(scratch, "native")
    mkdirSync(ours)
    const { oid } = committedFile(ours)
    cpSync(ours, theirs, { recursive: true })
    const native = spawnSync("git", ["update-index", "--add", "--cacheinfo", `100644,${oid},d/x`], {
      cwd: theirs,
      env: environment,
      encoding: "utf8",
    })
    assert.equal(native.status, 128, native.stderr)
    await assert.rejects(
      git.updateIndex({
        fs: nodeGitFilesystem,
        dir: ours,
        filepath: "d/x",
        oid,
        add: true,
        mode: 0o100644,
      }),
      { message: "'d/x' appears as both a file and as a directory" },
    )
    assert.deepEqual(state(ours), state(theirs))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

/**
 * Upstream's library `stash` apply stages what the stash's index commit staged. A stashed file
 * `d` over a staged `d/x` is both a file and a directory: native Git 2.56 keeps `d/x`, records
 * `d~Stashed changes` at stage 3 and exits 1. Upstream cannot record that conflict, so it refuses
 * before it changes the work tree or the index.
 */
test("library stash apply refuses a stashed file over a staged directory and changes nothing", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-stash-apply-"))
  try {
    const native = nativeIn(scratch)
    native("init", "-q", "-b", "main")
    write(scratch, "f", "f\n")
    native("add", "f")
    native("commit", "-q", "-m", "base")
    native("config", "user.name", "Adding")
    native("config", "user.email", "adding@example.invalid")
    write(scratch, "d", "d\n")
    native("add", "d")
    await git.stash({ fs: nodeGitFilesystem, dir: scratch, op: "push" })
    write(scratch, "d/x", "x\n")
    native("add", "d/x")
    rmSync(join(scratch, "d"), { recursive: true })
    const before = native("ls-files", "--stage")
    await assert.rejects(git.stash({ fs: nodeGitFilesystem, dir: scratch, op: "apply" }), {
      message: "'d' appears as both a file and as a directory",
    })
    assert.equal(native("ls-files", "--stage"), before)
    assert.match(before, /\td\/x\n/u)
    assert.equal(spawnSync("test", ["-e", join(scratch, "d")]).status, 1, "the work tree changed")
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

/** A repository with `a` and `d` committed and an identity, for the library stash tests. */
function stashRepository(scratch: string) {
  const native = nativeIn(scratch)
  native("init", "-q", "-b", "main")
  write(scratch, "a", "a\n")
  write(scratch, "d", "d\n")
  native("add", "a", "d")
  native("commit", "-q", "-m", "base")
  native("config", "user.name", "Adding")
  native("config", "user.email", "adding@example.invalid")
  return native
}

/**
 * A staged deletion is queued as an index change too: a stash that deletes `d` and edits `a`,
 * applied over a staged `d/x`, is refused before `a` is written. Native Git 2.56 exits 128 and
 * leaves `a` alone.
 */
test("library stash pop refuses a staged deletion over a staged directory before writing anything", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-stash-apply-"))
  try {
    const native = stashRepository(scratch)
    write(scratch, "a", "stashed\n")
    native("add", "a")
    native("rm", "-q", "d")
    await git.stash({ fs: nodeGitFilesystem, dir: scratch, op: "push" })
    // The push restored `d` from HEAD.
    rmSync(join(scratch, "d"))
    write(scratch, "d/x", "x\n")
    native("add", "d/x")
    rmSync(join(scratch, "d"), { recursive: true })
    const before = native("ls-files", "--stage")
    const stash = native("rev-parse", "refs/stash")
    await assert.rejects(git.stash({ fs: nodeGitFilesystem, dir: scratch, op: "pop" }), {
      message: "'d' appears as both a file and as a directory",
    })
    assert.equal(readFileSync(join(scratch, "a"), "utf8"), "a\n", "the work tree changed")
    assert.equal(native("ls-files", "--stage"), before)
    assert.equal(native("rev-parse", "refs/stash"), stash, "the stash was dropped")
    const copy = mkdtempSync(join(tmpdir(), "waffle-git-stash-apply-native-"))
    try {
      cpSync(scratch, copy, { recursive: true })
      const result = spawnSync("git", ["stash", "apply", "--index"], {
        cwd: copy,
        env: environment,
      })
      assert.equal(result.status, 128)
      assert.equal(readFileSync(join(copy, "a"), "utf8"), "a\n")
    } finally {
      rmSync(copy, { recursive: true, force: true })
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

/** Another Git command's `index.lock` refuses the library apply before it writes the work tree,
 * as it refuses native `stash apply`, and the lock stays theirs. */
test("library stash apply refuses a held index lock before writing anything", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-stash-apply-"))
  try {
    const native = stashRepository(scratch)
    write(scratch, "a", "stashed\n")
    write(scratch, "n", "n\n")
    native("add", "a", "n")
    await git.stash({ fs: nodeGitFilesystem, dir: scratch, op: "push" })
    writeFileSync(join(scratch, ".git/index.lock"), "")
    await assert.rejects(
      git.stash({ fs: nodeGitFilesystem, dir: scratch, op: "apply" }),
      /index\.lock': File exists/u,
    )
    assert.equal(readFileSync(join(scratch, "a"), "utf8"), "a\n", "the work tree changed")
    assert.equal(existsSync(join(scratch, "n")), false, "the work tree changed")
    assert.equal(
      existsSync(join(scratch, ".git/index.lock")),
      true,
      "another command's lock was removed",
    )
    const result = spawnSync("git", ["stash", "apply"], { cwd: scratch, env: environment })
    assert.equal(result.status, 128)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

/**
 * Every queued index change is applied in memory before the work tree changes, so two changes
 * that conflict with each other are refused too: a stash that edits `a` and replaces `d/x` with
 * the file `d`, applied on a commit that already removed `d/x`, queues `d` and then the deletion
 * of `d/x`. Native Git 2.56 refuses it and leaves `a` alone.
 */
test("library stash apply refuses two queued index changes that conflict before writing anything", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-stash-apply-"))
  try {
    const native = nativeIn(scratch)
    native("init", "-q", "-b", "main")
    write(scratch, "a", "a\n")
    write(scratch, "d/x", "x\n")
    native("add", "a", "d/x")
    native("commit", "-q", "-m", "base")
    native("config", "user.name", "Adding")
    native("config", "user.email", "adding@example.invalid")
    write(scratch, "a", "stashed\n")
    native("rm", "-q", "d/x")
    write(scratch, "d", "d\n")
    native("add", "a", "d")
    // Upstream's push cannot restore `d/x` over the file `d`, so the stash is created, recorded
    // and reset natively.
    const stash = await git.stash({ fs: nodeGitFilesystem, dir: scratch, op: "create" })
    native("update-ref", "--create-reflog", "-m", "stash", "refs/stash", String(stash))
    native("reset", "-q", "--hard")
    native("rm", "-q", "d/x")
    native("commit", "-q", "-m", "remove d/x")
    const before = native("ls-files", "--stage")
    await assert.rejects(git.stash({ fs: nodeGitFilesystem, dir: scratch, op: "apply" }), {
      message: "'d/x' appears as both a file and as a directory",
    })
    assert.equal(readFileSync(join(scratch, "a"), "utf8"), "a\n", "the work tree changed")
    assert.equal(existsSync(join(scratch, "d")), false, "the work tree changed")
    assert.equal(native("ls-files", "--stage"), before)
    assert.equal(existsSync(join(scratch, ".git/index.lock")), false, "the lock was left behind")
    const copy = mkdtempSync(join(tmpdir(), "waffle-git-stash-apply-native-"))
    try {
      cpSync(scratch, copy, { recursive: true })
      const result = spawnSync("git", ["stash", "apply", "--index"], {
        cwd: copy,
        env: environment,
      })
      assert.notEqual(result.status, 0)
      assert.equal(readFileSync(join(copy, "a"), "utf8"), "a\n")
      assert.equal(existsSync(join(copy, "d")), false)
    } finally {
      rmSync(copy, { recursive: true, force: true })
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

/**
 * A stash with a staged `a` and an unstaged `b` is applied in two passes under one `index.lock`,
 * so another command that takes the lock the moment it is free finds both applied. Before, the
 * lock was given up between the passes: `a` was written and staged and `b` was not.
 */
test("library stash apply holds one index lock across its passes", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-stash-apply-"))
  try {
    const native = stashRepository(scratch)
    write(scratch, "b", "b\n")
    native("add", "b")
    native("commit", "-q", "-m", "b")
    write(scratch, "a", "stashed\n")
    native("add", "a")
    write(scratch, "b", "unstaged\n")
    await git.stash({ fs: nodeGitFilesystem, dir: scratch, op: "push" })
    const lock = join(scratch, ".git/index.lock")
    let released = 0
    const fs: GitFilesystem = {
      ...nodeGitFilesystem,
      promises: {
        ...nodeGitFilesystem.promises,
        async unlink(path) {
          await nodeGitFilesystem.promises.unlink(path)
          if (path !== lock) return
          // Another Git command takes the lock as soon as this one gives it up.
          released++
          writeFileSync(lock, "")
        },
      },
    }
    await git.stash({ fs, dir: scratch, op: "apply" })
    assert.equal(released, 1)
    assert.equal(native("show", ":a"), "stashed\n")
    assert.equal(readFileSync(join(scratch, "a"), "utf8"), "stashed\n")
    assert.equal(readFileSync(join(scratch, "b"), "utf8"), "unstaged\n")
    assert.equal(existsSync(lock), true, "the other command's lock was removed")
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

/**
 * The lock comes before the stash trees are walked, as in native `stash apply`, so a held lock
 * is what the apply reports even when the walk would fail, here on a missing subtree of the
 * stash's index.
 */
test("library stash apply reports a held index lock before it walks the stash", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-stash-apply-"))
  try {
    const native = stashRepository(scratch)
    write(scratch, "a", "stashed\n")
    write(scratch, "s/f", "f\n")
    native("add", "a", "s/f")
    await git.stash({ fs: nodeGitFilesystem, dir: scratch, op: "push" })
    const tree = native("rev-parse", "refs/stash^2:s").trim()
    rmSync(join(scratch, ".git/objects", tree.slice(0, 2), tree.slice(2)))
    writeFileSync(join(scratch, ".git/index.lock"), "")
    await assert.rejects(
      git.stash({ fs: nodeGitFilesystem, dir: scratch, op: "apply" }),
      /index\.lock': File exists/u,
    )
    assert.equal(readFileSync(join(scratch, "a"), "utf8"), "a\n", "the work tree changed")
    rmSync(join(scratch, ".git/index.lock"))
    // Without the lock, the walk itself fails on the missing subtree.
    const unlocked = git.stash({ fs: nodeGitFilesystem, dir: scratch, op: "apply" })
    await assert.rejects(unlocked, (error: Error) => !/index\.lock/u.test(error.message))
    writeFileSync(join(scratch, ".git/index.lock"), "")
    const result = spawnSync("git", ["stash", "apply"], {
      cwd: scratch,
      env: environment,
      encoding: "utf8",
    })
    assert.equal(result.status, 128)
    assert.match(result.stderr, /index\.lock': File exists/u)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

/**
 * Each pass is worked out from the stash's trees, so a pass that changes `.gitignore` does not
 * hide the next pass's tracked changes: `b` is tracked and ignored, the stash's index removes the
 * rule, and the unstaged edit to `b` is applied. Upstream skipped paths the work tree's ignore
 * rules matched, and with every pass worked out first it read the old rule and dropped the edit.
 */
test("library stash pop applies a tracked edit whose ignore rule the stash removes", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-stash-apply-"))
  try {
    const native = stashRepository(scratch)
    write(scratch, ".gitignore", "b\n")
    write(scratch, "b", "b\n")
    native("add", ".gitignore")
    native("add", "-f", "b")
    native("commit", "-q", "-m", "ignored b")
    write(scratch, ".gitignore", "")
    native("add", ".gitignore")
    write(scratch, "b", "edited\n")
    await git.stash({ fs: nodeGitFilesystem, dir: scratch, op: "push" })
    assert.equal(readFileSync(join(scratch, "b"), "utf8"), "b\n")
    await git.stash({ fs: nodeGitFilesystem, dir: scratch, op: "pop" })
    assert.equal(readFileSync(join(scratch, "b"), "utf8"), "edited\n")
    assert.equal(readFileSync(join(scratch, ".gitignore"), "utf8"), "")
    const left = spawnSync("git", ["rev-parse", "--verify", "-q", "refs/stash"], { cwd: scratch })
    assert.notEqual(left.status, 0, "the stash was kept")
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

/**
 * A work-tree obstruction in a later pass is found before the first pass writes anything: the
 * stash stages an edit to `a` and leaves an unstaged edit to `b`, and `b` is now a directory.
 * Native Git 2.56 refuses the pop with exit 128 and leaves `a` alone.
 */
test("library stash pop refuses a later pass's obstruction before writing anything", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-stash-apply-"))
  try {
    const native = stashRepository(scratch)
    write(scratch, "b", "b\n")
    native("add", "b")
    native("commit", "-q", "-m", "b")
    write(scratch, "a", "stashed\n")
    native("add", "a")
    write(scratch, "b", "unstaged\n")
    await git.stash({ fs: nodeGitFilesystem, dir: scratch, op: "push" })
    rmSync(join(scratch, "b"))
    write(scratch, "b/local", "local\n")
    const before = native("ls-files", "--stage")
    const stash = native("rev-parse", "refs/stash")
    await assert.rejects(git.stash({ fs: nodeGitFilesystem, dir: scratch, op: "pop" }), {
      message: "Your local changes to the following files would be overwritten by merge:\n\tb",
    })
    assert.equal(readFileSync(join(scratch, "a"), "utf8"), "a\n", "the work tree changed")
    assert.equal(readFileSync(join(scratch, "b/local"), "utf8"), "local\n")
    assert.equal(native("ls-files", "--stage"), before)
    assert.equal(native("rev-parse", "refs/stash"), stash, "the stash was dropped")
    assert.equal(existsSync(join(scratch, ".git/index.lock")), false, "the lock was left")
    const copy = mkdtempSync(join(tmpdir(), "waffle-git-stash-apply-native-"))
    try {
      cpSync(scratch, copy, { recursive: true })
      const result = spawnSync("git", ["stash", "pop"], { cwd: copy, env: environment })
      assert.equal(result.status, 128)
      assert.equal(readFileSync(join(copy, "a"), "utf8"), "a\n")
    } finally {
      rmSync(copy, { recursive: true, force: true })
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

/**
 * Cherry-pick takes `index.lock` before it moves the branch, as native does, so a lock another
 * command holds leaves HEAD, the index and the work tree as they were.
 */
test("library cherry-pick refuses a held index lock before moving HEAD", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-cherry-pick-"))
  try {
    const native = stashRepository(scratch)
    native("checkout", "-q", "-b", "side")
    write(scratch, "a", "picked\n")
    native("commit", "-q", "-am", "edit a")
    const oid = native("rev-parse", "HEAD").trim()
    native("checkout", "-q", "main")
    const head = native("rev-parse", "HEAD")
    const index = native("ls-files", "--stage")
    writeFileSync(join(scratch, ".git/index.lock"), "")
    await assert.rejects(
      git.cherryPick({ fs: nodeGitFilesystem, dir: scratch, oid }),
      /index\.lock': File exists/u,
    )
    assert.equal(native("rev-parse", "HEAD"), head, "HEAD moved")
    assert.equal(native("ls-files", "--stage"), index)
    assert.equal(readFileSync(join(scratch, "a"), "utf8"), "a\n", "the work tree changed")
    const lock = join(scratch, ".git/index.lock")
    assert.equal(existsSync(lock), true, "another command's lock was removed")
    rmSync(lock)
    await git.cherryPick({ fs: nodeGitFilesystem, dir: scratch, oid })
    assert.equal(readFileSync(join(scratch, "a"), "utf8"), "picked\n")
    assert.equal(native("show", ":a"), "picked\n")
    assert.equal(existsSync(join(scratch, ".git/index.lock")), false, "the lock was left")
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
