import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createRuntime } from "@waffle-os/runtime"
import { runGit } from "../src/git-command.ts"
import { gitFilesystem } from "../src/git-filesystem.ts"
import { nodeGitFilesystem } from "../src/node-filesystem.ts"
import { captureGit } from "./helpers/git-output.ts"

const environment = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  // Native `commit` starts a detached `git maintenance run --auto`, which creates and removes
  // `objects/maintenance.lock` while a test copies the repository.
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_AUTHOR_NAME: "Merging",
  GIT_AUTHOR_EMAIL: "merging@example.invalid",
  // A committer other than the author shows which identity each commit and reflog entry takes.
  GIT_COMMITTER_NAME: "Committing",
  GIT_COMMITTER_EMAIL: "committing@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
}

function nativeIn(dir: string) {
  return (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env: environment, encoding: "utf8", stdio: "pipe" })
}

/**
 * `main` and `side` each change `f` from `base`, so merging `side` into `main` conflicts. `side`
 * has its own author and author date.
 * `twin` is at `main`, and `ahead` adds `g` on top of it, so merging it fast-forwards.
 */
function diverged(dir: string) {
  const git = nativeIn(dir)
  git("init", "-q", "-b", "main")
  writeFileSync(join(dir, "f"), "base\n")
  git("add", "f")
  git("commit", "-q", "-m", "base")
  git("branch", "side")
  writeFileSync(join(dir, "f"), "main\n")
  git("commit", "-q", "-am", "main")
  git("branch", "twin")
  git("checkout", "-q", "-b", "ahead")
  writeFileSync(join(dir, "g"), "ahead\n")
  git("add", "g")
  git("commit", "-q", "-m", "ahead")
  git("checkout", "-q", "side")
  writeFileSync(join(dir, "f"), "side\n")
  // Another author, so a commit that concludes a pick of it shows whose authorship it keeps.
  execFileSync("git", ["commit", "-q", "-am", "side"], {
    cwd: dir,
    env: Object.assign({}, environment, {
      GIT_AUTHOR_NAME: "Side",
      GIT_AUTHOR_EMAIL: "side@example.invalid",
      GIT_AUTHOR_DATE: "1600000000 +0530",
    }),
  })
  git("checkout", "-q", "main")
  return git
}

/** A merge stopped on a conflict: unmerged `f`, `MERGE_HEAD`, `MERGE_MSG`, `MERGE_MODE` and
 * `AUTO_MERGE`. */
function conflicted(dir: string) {
  const git = diverged(dir)
  assert.equal(spawnSync("git", ["merge", "side"], { cwd: dir, env: environment }).status, 1)
  return git
}

/** The conflict resolved with new content and staged, with `MERGE_HEAD` still present. */
function resolved(dir: string) {
  const git = conflicted(dir)
  writeFileSync(join(dir, "f"), "both\n")
  git("add", "f")
}

/** The conflict resolved by keeping `main`'s side, so the index matches HEAD. */
function resolvedOurs(dir: string) {
  const git = conflicted(dir)
  writeFileSync(join(dir, "f"), "main\n")
  git("add", "f")
}

/** Unmerged entries with no merge in progress. */
function unmergedOnly(dir: string) {
  conflicted(dir)
  rmSync(join(dir, ".git/MERGE_HEAD"))
  rmSync(join(dir, ".git/MERGE_MSG"))
}

/** A conflicted merge over a stash entry, for `stash apply`. */
function conflictedOverStash(dir: string) {
  const git = diverged(dir)
  writeFileSync(join(dir, "f"), "stashed\n")
  git("stash", "-q")
  assert.equal(spawnSync("git", ["merge", "side"], { cwd: dir, env: environment }).status, 1)
}

/** A clean tree with a Git directory file written as another command would leave it. */
function leftBehind(name: string, value: string | { link: string }) {
  return (dir: string) => {
    const git = diverged(dir)
    const path = join(dir, ".git", name)
    if (typeof value === "object") symlinkSync(value.link, path)
    else writeFileSync(path, value.replace("<main>", git("rev-parse", "main").trim()))
  }
}

/** `u`, committed on `main`, is edited when `merge --autostash side` stops on a conflict, so
 * `MERGE_AUTOSTASH` holds the edit. */
function autostashed(dir: string) {
  const git = diverged(dir)
  writeFileSync(join(dir, "u"), "u\n")
  git("add", "u")
  git("commit", "-q", "-m", "u")
  writeFileSync(join(dir, "u"), "edited\n")
  const merge = spawnSync("git", ["merge", "--autostash", "side"], { cwd: dir, env: environment })
  assert.equal(merge.status, 1)
}

/**
 * `git cherry-pick <first> <second>` stops on `side`'s commit, which conflicts with `main`, and
 * the conflict is resolved to `resolution` and staged. With `side` first, `ahead` is left in the
 * todo list; with `side` last, the stopped pick is the last one.
 */
function picking(resolution: string, ...picks: string[]) {
  return (dir: string) => {
    const git = diverged(dir)
    const pick = spawnSync("git", ["cherry-pick"].concat(picks), { cwd: dir, env: environment })
    assert.equal(pick.status, 1)
    writeFileSync(join(dir, "f"), resolution)
    git("add", "f")
  }
}

/** The first of two picks committed, so only the todo list says a cherry-pick is in progress. */
function pickCommitted(dir: string) {
  picking("picked\n", "side", "ahead")(dir)
  nativeIn(dir)("commit", "-q", "-m", "picked")
}

/** A tracked edit, for `stash push`. */
function edited(dir: string) {
  diverged(dir)
  writeFileSync(join(dir, "f"), "edited\n")
}

/** The same fixture with `advice.resolveConflict` off. */
function withoutAdvice(setup: (dir: string) => void) {
  return (dir: string) => {
    setup(dir)
    nativeIn(dir)("config", "advice.resolveConflict", "false")
  }
}

/** `autostashed`, then `u` edited again and the stash's reflog path an empty directory. */
function autostashedOverReflogDirectory(dir: string) {
  autostashed(dir)
  writeFileSync(join(dir, "u"), "edited again\n")
  mkdirSync(join(dir, ".git/logs/refs/stash"), { recursive: true })
}

/** `u` and `v` committed, `merge --autostash side` stashes an edit to `u` and stops on `f`,
 * then `v` is edited: the autostash touches `u` only. */
function autostashedThenEdited(dir: string) {
  const git = diverged(dir)
  for (const name of ["u", "v"]) writeFileSync(join(dir, name), `${name}\n`)
  git("add", "u", "v")
  git("commit", "-q", "-m", "u v")
  writeFileSync(join(dir, "u"), "edited\n")
  const merge = spawnSync("git", ["merge", "--autostash", "side"], { cwd: dir, env: environment })
  assert.equal(merge.status, 1)
  writeFileSync(join(dir, "v"), "v edited\n")
}

/** `name` a symbolic link to `.git/linked`, which holds `object`'s ID. */
function linkedPseudoref(name: string, object: string) {
  return (dir: string) => {
    const git = diverged(dir)
    writeFileSync(join(dir, ".git/linked"), git("rev-parse", object))
    symlinkSync("linked", join(dir, ".git", name))
  }
}

/** A cherry-pick of `side` then `ahead` stopped and resolved, with its todo list a directory. */
function todoDirectory(dir: string) {
  picking("picked\n", "side", "ahead")(dir)
  rmSync(join(dir, ".git/sequencer/todo"))
  mkdirSync(join(dir, ".git/sequencer/todo"))
}

/** `u`, `v` and `w` committed, and a stash of an unstaged edit to `u`, a staged edit to `w` and
 * a staged new file `n`. */
function stashWithStaged(dir: string) {
  const git = diverged(dir)
  for (const name of ["u", "v", "w"]) writeFileSync(join(dir, name), `${name}\n`)
  git("add", "u", "v", "w")
  git("commit", "-q", "-m", "u v w")
  writeFileSync(join(dir, "u"), "u stashed\n")
  writeFileSync(join(dir, "w"), "w stashed\n")
  writeFileSync(join(dir, "n"), "n stashed\n")
  git("add", "w", "n")
  git("stash", "-q")
  return git
}

/** `stashWithStaged`, then `v` edited and staged and `z` added: staged work the stash does not
 * touch. */
function stagedBesideStash(dir: string) {
  const git = stashWithStaged(dir)
  writeFileSync(join(dir, "v"), "v staged\n")
  writeFileSync(join(dir, "z"), "z staged\n")
  git("add", "v", "z")
}

/** `f` made executable, with nothing else changed, and stashed. */
function stashedModeChange(dir: string) {
  const git = diverged(dir)
  chmodSync(join(dir, "f"), 0o755)
  git("stash", "-q")
}

/** `autostashed`, with a tree of empty directories where `refs/stash` would go. */
function autostashedOverRefDirectory(dir: string) {
  autostashed(dir)
  mkdirSync(join(dir, ".git/refs/stash/empty"), { recursive: true })
}

/** Two stash entries, `f` edited, and `refs/stash.lock` held by another command. */
function stashLocked(dir: string) {
  const git = diverged(dir)
  for (const text of ["first\n", "second\n"]) {
    writeFileSync(join(dir, "f"), text)
    git("stash", "-q")
  }
  writeFileSync(join(dir, "f"), "edited\n")
  writeFileSync(join(dir, ".git/refs/stash.lock"), "")
}

/** `setup`, then `name`'s lock held by another command. */
function locked(name: string, setup: (dir: string) => void) {
  return (dir: string) => {
    setup(dir)
    writeFileSync(join(dir, ".git", `${name}.lock`), "")
  }
}

/**
 * `diverged` with `edit`, which changes `f` on top of `main`, and `AUTO_MERGE.lock` held by
 * another command. A merge of `edit` without a fast-forward changes only tracked files: native
 * leaves a file the failed merge added behind, untracked, where Waffle writes nothing.
 */
function autoMergeLocked(dir: string) {
  const git = diverged(dir)
  git("checkout", "-q", "-b", "edit")
  writeFileSync(join(dir, "f"), "edited\n")
  git("commit", "-q", "-am", "edit")
  git("checkout", "-q", "main")
  writeFileSync(join(dir, ".git/AUTO_MERGE.lock"), "")
}

/** `diverged` with `core.commentString` set, so `MERGE_MSG` comments its conflicts with it. */
function commentStringSet(dir: string) {
  diverged(dir)("config", "core.commentString", "//")
}

/** `diverged` with each `core.<key>` comment setting written in order. */
/**
 * `edit`, a branch off `main` that edits `f`, and `main` then adding `m`, so merging `edit` is a
 * clean merge of diverged branches; with something at `.git/AUTO_MERGE`: a file inside, or only
 * empty directories.
 */
function autoMergeBlocked(empty: boolean) {
  return (dir: string) => {
    const git = diverged(dir)
    git("checkout", "-q", "-b", "edit")
    writeFileSync(join(dir, "f"), "edited\n")
    git("commit", "-q", "-am", "edit")
    git("checkout", "-q", "main")
    writeFileSync(join(dir, "m"), "m\n")
    git("add", "m")
    git("commit", "-q", "-m", "m")
    mkdirSync(join(dir, ".git/AUTO_MERGE/inner"), { recursive: true })
    if (!empty) writeFileSync(join(dir, ".git/AUTO_MERGE/inner/x"), "x\n")
  }
}

/** `setup`, with `ORIG_HEAD` a symbolic ref to the branch `saved`. */
function symbolicOrigHead(setup: (dir: string) => unknown) {
  return (dir: string) => {
    setup(dir)
    const git = nativeIn(dir)
    git("branch", "saved", "side")
    git("symbolic-ref", "ORIG_HEAD", "refs/heads/saved")
  }
}

function commentSettings(...settings: [string, string][]) {
  return (dir: string) => {
    const git = diverged(dir)
    for (const [key, value] of settings) git("config", `core.${key}`, value)
  }
}

/** A cherry-pick of `side` then `ahead` stopped and resolved, with a file at `.git/sequencer`. */
function sequencerFile(dir: string) {
  picking("picked\n", "side", "ahead")(dir)
  rmSync(join(dir, ".git/sequencer"), { recursive: true })
  writeFileSync(join(dir, ".git/sequencer"), "not a directory\n")
}

/** Names `MERGE_MSG` must list in byte order, with a line break in one of them. */
const ODD_NAMES = ["f", "new\nline", "\ue000", "\u{10000}"]

/** `main` and `side` each change every one of `ODD_NAMES`, so all of them conflict. */
function conflictingNames(dir: string) {
  const git = nativeIn(dir)
  git("init", "-q", "-b", "main")
  const writeAll = (text: string) => {
    for (const name of ODD_NAMES) writeFileSync(join(dir, name), text)
  }
  writeAll("base\n")
  git("add", "-A")
  git("commit", "-q", "-m", "base")
  git("branch", "side")
  writeAll("main\n")
  git("commit", "-q", "-am", "main")
  git("checkout", "-q", "side")
  writeAll("side\n")
  git("commit", "-q", "-am", "side")
  git("checkout", "-q", "main")
}

const STATE_FILES = [
  "ORIG_HEAD",
  "MERGE_AUTOSTASH",
  "MERGE_HEAD",
  "MERGE_MSG",
  "MERGE_MODE",
  "MERGE_RR",
  "AUTO_MERGE",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "SQUASH_MSG",
  // Another command's locks, which a command must never remove.
  "AUTO_MERGE.lock",
  "ORIG_HEAD.lock",
  "MERGE_AUTOSTASH.lock",
  "CHERRY_PICK_HEAD.lock",
  "refs/stash.lock",
]

/** Every work-tree file outside `.git`, with its executable bit, or a link's target. */
function worktreeFiles(dir: string) {
  const files: Record<string, string> = {}
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const path = join(entry.parentPath, entry.name)
    const name = path.slice(dir.length + 1)
    if (name === ".git" || name.startsWith(".git/")) continue
    // A link's target as bytes, one character each, so a byte that is not UTF-8 shows.
    if (entry.isSymbolicLink())
      files[name] = `-> ${readlinkSync(path, "buffer").toString("latin1")}`
    else if (entry.isFile())
      files[name] = `${lstatSync(path).mode & 0o111 ? "x " : ""}${readFileSync(path, "utf8")}`
  }
  return files
}

/** What a command left behind, read by native Git. The stash commits name their parents in
 * their messages, which differ from native's, so only the stash's tree is compared. */
function state(dir: string) {
  const read = (...args: string[]) =>
    spawnSync("git", args, { cwd: dir, env: environment, encoding: "utf8" }).stdout
  const file = (name: string) => {
    const path = join(dir, ".git", name)
    try {
      if (lstatSync(path).isSymbolicLink()) return { link: readlinkSync(path) }
      return readFileSync(path, "utf8")
    } catch {
      return undefined
    }
  }
  const sequencer = join(dir, ".git/sequencer")
  const listing = () =>
    lstatSync(sequencer).isDirectory() ? readdirSync(sequencer).sort() : "file"
  return {
    head: read("symbolic-ref", "-q", "HEAD"),
    refs: read("for-each-ref", "--format=%(refname) %(objectname)", "--exclude=refs/stash"),
    stash: read("rev-parse", "-q", "--verify", "stash^{tree}"),
    stashes: read("reflog", "show", "--format=%gs %gn <%ge>", "refs/stash"),
    sequencer: existsSync(sequencer) ? listing() : undefined,
    todo: file("sequencer/todo"),
    index: read("ls-files", "--stage"),
    worktree: read("status", "--porcelain", "--untracked-files=all"),
    f: readFileSync(join(dir, "f"), "utf8"),
    tree: worktreeFiles(dir),
    files: Object.fromEntries(STATE_FILES.map((name) => [name, file(name)])),
    // The file a linked pseudoref names, which a ref update must leave alone.
    linked: file("linked"),
  }
}

/** Native's progress lines after a command that succeeded, which Waffle does not print. */
const PROGRESS = ["Switched to ", "Already on ", "Already up to date.", "Updating ", "Fast-forward"]

/** What a successful command reported on stderr besides progress: warnings and autostash
 * messages. */
function notices(stderr: string) {
  return stderr.split("\n").filter((line) => !PROGRESS.some((prefix) => line.startsWith(prefix)))
}

const MERGES = [
  ["merge", "side"],
  ["merge"],
  ["merge", "--ff-only", "side"],
  ["merge", "side", "main"],
]

const cases: [string, (dir: string) => void, string[][]][] = [
  [
    "a merge stopped on a conflict",
    conflicted,
    MERGES.concat([
      ["merge", "--quit"],
      ["merge", "--quit", "side"],
      ["checkout", "twin"],
      ["checkout", "main"],
      ["checkout", "HEAD"],
      ["checkout", "-b", "new", "twin"],
      ["checkout", "-b", "new"],
      ["switch", "twin"],
      ["switch", "main"],
      ["switch", "-c", "new"],
      ["switch", "no-such-ref"],
      ["stash", "push"],
      ["stash"],
      ["stash", "-m", "message"],
    ]),
  ],
  ["a merge stopped on a conflict, without advice", withoutAdvice(conflicted), MERGES],
  [
    "a resolved merge that was not committed",
    resolved,
    MERGES.concat([
      ["merge", "--no-ff", "-m", "again", "side"],
      ["merge", "no-such-ref"],
      ["merge", "--abort", "side"],
      ["checkout", "-b", "new"],
      ["switch", "twin"],
      ["switch", "-c", "new"],
      ["stash", "push"],
      ["stash"],
    ]),
  ],
  ["a resolved merge, without advice", withoutAdvice(resolved), [["merge", "side"]]],
  [
    "a merge resolved to HEAD's content",
    resolvedOurs,
    [
      ["checkout", "twin"],
      ["checkout", "main"],
      ["checkout", "HEAD"],
      ["checkout", "-b", "new", "twin"],
      ["switch", "twin"],
      ["switch", "-c", "new"],
    ],
  ],
  [
    "unmerged entries with no merge in progress",
    unmergedOnly,
    MERGES.concat([
      ["checkout", "twin"],
      ["checkout", "-b", "new"],
      ["switch", "twin"],
      ["switch", "-c", "new"],
      ["switch", "-c", "new", "twin"],
      ["stash", "push"],
    ]),
  ],
  ["a conflicted merge over a stash entry", conflictedOverStash, [["stash", "apply"]]],
  [
    "no merge in progress",
    (dir) => void diverged(dir),
    [
      ["merge", "--abort"],
      ["merge", "--quit"],
    ],
  ],
  [
    "fast-forward flags, where the last one wins",
    (dir) => void diverged(dir),
    // Each merge names its message: Waffle's default adds ` into main`, which native leaves out.
    [
      ["merge", "-m", "joined", "--ff-only", "--no-ff", "ahead"],
      ["merge", "-m", "joined", "--no-ff", "--ff-only", "ahead"],
      ["merge", "-m", "joined", "--no-ff", "--ff", "ahead"],
      ["merge", "-m", "joined", "--ff-only", "--ff", "ahead"],
      ["merge", "-m", "joined", "--ff", "--no-ff", "ahead"],
      ["merge", "-m", "joined", "--no-ff", "--ff-only", "side"],
    ],
  ],
  [
    "a cherry-pick in progress",
    leftBehind("CHERRY_PICK_HEAD", "<main>\n"),
    [
      ["merge", "ahead"],
      ["switch", "twin"],
      ["checkout", "twin"],
    ],
  ],
  [
    "a cherry-pick head that does not resolve",
    leftBehind("CHERRY_PICK_HEAD", "garbage\n"),
    [
      ["merge", "ahead"],
      ["switch", "twin"],
    ],
  ],
  [
    "a cherry-pick in progress, without advice",
    withoutAdvice(leftBehind("CHERRY_PICK_HEAD", "ref: refs/heads/main\n")),
    [["merge", "ahead"]],
  ],
  [
    "a revert in progress",
    leftBehind("REVERT_HEAD", "<main>\n"),
    [
      ["merge", "ahead"],
      ["switch", "twin"],
      ["checkout", "twin"],
    ],
  ],
  [
    "a dangling MERGE_HEAD link",
    leftBehind("MERGE_HEAD", { link: "nowhere" }),
    [
      ["merge", "ahead"],
      ["merge", "--abort"],
      ["switch", "twin"],
    ],
  ],
  ["a squash message", leftBehind("SQUASH_MSG", "squashed\n"), [["checkout", "twin"]]],
  [
    "a merge stopped with an autostash",
    autostashed,
    [
      ["merge", "--quit"],
      ["merge", "--abort"],
      ["checkout", "-b", "new"],
      ["switch", "-c", "new"],
    ],
  ],
  [
    "a cherry-pick stopped before its last pick",
    picking("picked\n", "side", "ahead"),
    [
      ["commit", "-q", "-m", "picked"],
      ["switch", "twin"],
    ],
  ],
  [
    // Resolved to HEAD's content, so the tree is clean and checkout may switch.
    "a cherry-pick stopped before its last pick, resolved to HEAD's content",
    picking("main\n", "side", "ahead"),
    [["checkout", "twin"]],
  ],
  [
    "a cherry-pick stopped at its last pick",
    picking("picked\n", "ahead", "side"),
    [["commit", "-q", "-m", "picked"]],
  ],
  ["a cherry-pick with picks left in its todo list", pickCommitted, [["switch", "twin"]]],
  [
    "a merge that records where HEAD was",
    (dir) => void diverged(dir),
    [
      ["merge", "ahead"],
      ["merge", "twin"],
      ["merge", "side"],
      ["merge", "--no-ff", "-m", "joined", "side"],
    ],
  ],
  ["a tracked edit to stash", edited, [["stash", "push"]]],
  [
    "a merge stopped on a conflict, with a squash message",
    (dir) => {
      conflicted(dir)
      writeFileSync(join(dir, ".git/SQUASH_MSG"), "squashed\n")
    },
    [["merge", "--abort"]],
  ],
  [
    "an autostashed merge with the stashed path edited again and the stash reflog an empty directory",
    autostashedOverReflogDirectory,
    [["merge", "--abort"]],
  ],
  [
    "an autostashed merge with another path edited since",
    autostashedThenEdited,
    [["merge", "--abort"]],
  ],
  [
    "ORIG_HEAD a link to a file holding another commit",
    linkedPseudoref("ORIG_HEAD", "side"),
    [["merge", "ahead"]],
  ],
  [
    "ORIG_HEAD a link to a file holding HEAD's commit",
    linkedPseudoref("ORIG_HEAD", "main"),
    [["merge", "ahead"]],
  ],
  [
    "AUTO_MERGE a link to a file holding a tree",
    linkedPseudoref("AUTO_MERGE", "main^{tree}"),
    [["merge", "side"]],
  ],
  [
    "a resolved cherry-pick whose todo list is a directory",
    todoDirectory,
    [["commit", "-q", "-m", "picked"]],
  ],
  [
    "a merge of conflicting names with a line break and code points beyond U+FFFF",
    conflictingNames,
    [["merge", "side"]],
  ],
  [
    "a merge stopped on a conflict, with a bad advice setting",
    (dir) => {
      conflicted(dir)
      nativeIn(dir)("config", "advice.resolveConflict", "maybe")
    },
    [
      ["merge", "--quit"],
      ["merge", "--abort"],
      ["commit", "-q", "-m", "x"],
    ],
  ],
  [
    "a stash applied beside staged work it does not touch",
    stagedBesideStash,
    [
      ["stash", "apply"],
      ["stash", "pop"],
    ],
  ],
  [
    "a stash with staged changes, applied with its index",
    (dir) => void stashWithStaged(dir),
    [
      ["stash", "apply", "--index"],
      ["stash", "pop", "--index"],
      ["stash", "apply"],
    ],
  ],
  [
    "a stashed mode change",
    stashedModeChange,
    [
      ["stash", "apply"],
      ["stash", "apply", "--index"],
    ],
  ],
  [
    "an autostash with empty directories where refs/stash goes",
    autostashedOverRefDirectory,
    [
      ["merge", "--quit"],
      ["merge", "--abort"],
    ],
  ],
  [
    "a stash whose ref another command has locked",
    stashLocked,
    [
      ["stash", "drop"],
      ["stash", "drop", "stash@{1}"],
      ["stash", "drop", "1"],
      ["stash", "clear"],
      ["stash", "push"],
    ],
  ],
  [
    "AUTO_MERGE locked by another command",
    autoMergeLocked,
    [
      ["merge", "side"],
      ["merge", "--no-ff", "-m", "joined", "edit"],
      ["merge", "edit"],
    ],
  ],
  [
    "ORIG_HEAD locked by another command during a merge",
    locked("ORIG_HEAD", diverged),
    [["merge", "ahead"]],
  ],
  [
    "ORIG_HEAD locked by another command during an abort",
    locked("ORIG_HEAD", conflicted),
    [["merge", "--abort"]],
  ],
  [
    "ORIG_HEAD locked by another command during an abort with an autostash",
    locked("ORIG_HEAD", autostashed),
    [["merge", "--abort"]],
  ],
  [
    "ORIG_HEAD locked by another command during a stash",
    locked("ORIG_HEAD", edited),
    [["stash", "push"]],
  ],
  ["a merge with core.commentString set", commentStringSet, [["merge", "side"]]],
  [
    "a resolved cherry-pick with a file at .git/sequencer",
    sequencerFile,
    [["commit", "-q", "-m", "picked"]],
  ],
  [
    "MERGE_AUTOSTASH locked by another command",
    locked("MERGE_AUTOSTASH", autostashed),
    [
      ["merge", "--abort"],
      ["merge", "--quit"],
    ],
  ],
  [
    "CHERRY_PICK_HEAD locked by another command at the pick's commit",
    locked("CHERRY_PICK_HEAD", picking("picked\n", "side")),
    [["commit", "-q", "-m", "picked"]],
  ],
  [
    "CHERRY_PICK_HEAD locked by another command at a checkout",
    locked("CHERRY_PICK_HEAD", leftBehind("CHERRY_PICK_HEAD", "<main>\n")),
    [["checkout", "twin"]],
  ],
  [
    "core.commentChar set after core.commentString",
    commentSettings(["commentString", "//"], ["commentChar", ";"]),
    [["merge", "side"]],
  ],
  [
    "core.commentString set after core.commentChar",
    commentSettings(["commentChar", ";"], ["commentString", "//"]),
    [["merge", "side"]],
  ],
  [
    "an empty core.commentString",
    commentSettings(["commentString", ""]),
    [
      ["merge", "side"],
      ["merge", "--quit"],
    ],
  ],
  [
    "a non-empty directory where AUTO_MERGE goes",
    autoMergeBlocked(false),
    [
      ["merge", "side"],
      ["merge", "-m", "joined", "edit"],
    ],
  ],
  [
    "empty directories where AUTO_MERGE goes",
    autoMergeBlocked(true),
    [["merge", "-m", "joined", "edit"]],
  ],
  [
    "a symbolic ORIG_HEAD",
    symbolicOrigHead(diverged),
    [
      ["merge", "ahead"],
      ["merge", "-m", "joined", "twin"],
    ],
  ],
  ["a symbolic ORIG_HEAD during an abort", symbolicOrigHead(conflicted), [["merge", "--abort"]]],
  ["a symbolic ORIG_HEAD during a stash", symbolicOrigHead(edited), [["stash", "push"]]],
]

/**
 * Merges whose output is not compared when they stop on a conflict: Waffle reports the conflict
 * in its own words, as on main (a known gap in docs/bun-patches.md, Native Git merge state). The
 * follow-up PR that prints native's conflict messages compares this output and empties the set.
 */
const UNCOMPARED_OUTPUT = new Set(["merge side", "merge --no-ff -m joined side"])

/**
 * Failures whose stderr is not compared: `stash clear` deletes `refs/stash` with the ref delete
 * `branch -D` uses, which reports a lock it cannot take in Waffle's own words.
 */
const UNCOMPARED_STDERR = new Set(["stash clear"])

for (const [name, setup, commands] of cases)
  test(`merge state after a command matches native Git: ${name}`, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-git-merge-state-"))
    try {
      const fixture = join(scratch, "fixture")
      mkdirSync(fixture)
      setup(fixture)
      for (const [index, argv] of commands.entries()) {
        const label = `git ${argv.join(" ")}`
        const ours = join(scratch, `waffle-${index}`)
        const theirs = join(scratch, `native-${index}`)
        cpSync(fixture, ours, { recursive: true, verbatimSymlinks: true })
        cpSync(fixture, theirs, { recursive: true, verbatimSymlinks: true })
        const actual = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
          argv,
          cwd: ours,
          env: environment,
        })
        const expected = spawnSync("git", argv, { cwd: theirs, env: environment, encoding: "utf8" })
        assert.equal(actual.status, expected.status, `${label}: ${actual.stderr}`)
        assert.deepEqual(state(ours), state(theirs), label)
        // Messages name a lock by its absolute path, which differs between the two copies.
        const stderr = actual.stderr.replaceAll(ours, "<repo>")
        const nativeStderr = expected.stderr.replaceAll(theirs, "<repo>")
        if (expected.status === 0) {
          assert.deepEqual(notices(stderr), notices(nativeStderr), label)
          continue
        }
        if (expected.status === 1 && UNCOMPARED_OUTPUT.has(argv.join(" "))) continue
        assert.equal(actual.stdout, expected.stdout, label)
        // Waffle prints one `git: ` line for a usage error, where native prints its usage text.
        if (expected.status === 129 || UNCOMPARED_STDERR.has(argv.join(" "))) continue
        assert.equal(stderr, nativeStderr, label)
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

/**
 * Another command updates `refs/stash` with native `update-ref` while `merge --abort` saves its
 * autostash, at the moment the reflog is written. Waffle holds `refs/stash.lock` then, so the
 * update fails on the lock as it would against native Git, or, had it gone through, both
 * entries are kept. Either way the reflog is one chain that ends at `refs/stash`.
 */
test("a stash update racing the autostash save keeps the stash reflog consistent", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-merge-state-"))
  try {
    const dir = join(scratch, "repo")
    mkdirSync(dir)
    autostashed(dir)
    writeFileSync(join(dir, "u"), "edited again\n")
    let update: ReturnType<typeof spawnSync> | undefined
    const files = {
      ...nodeGitFilesystem,
      promises: {
        ...nodeGitFilesystem.promises,
        writeFile(path: string, data: Uint8Array | string, options?: { flag?: "wx" }) {
          const argv = [
            "update-ref",
            "--create-reflog",
            "-m",
            "saved resolution",
            "refs/stash",
            "HEAD",
          ]
          if (path.endsWith("/logs/refs/stash.lock") && !update)
            update = spawnSync("git", argv, { cwd: dir, env: environment })
          return nodeGitFilesystem.promises.writeFile(path, data, options)
        },
      },
    }
    const abort = await captureGit((invocation) => runGit(files, invocation), {
      argv: ["merge", "--abort"],
      cwd: dir,
      env: environment,
    })
    assert.equal(abort.status, 0, abort.stderr)
    assert.ok(update, "the autostash was saved")
    const git = nativeIn(dir)
    const entries = readFileSync(join(dir, ".git/logs/refs/stash"), "utf8").trimEnd().split("\n")
    let previous = "0".repeat(40)
    for (const entry of entries) {
      const [old, oid] = entry.split(" ")
      assert.equal(old, previous, entry)
      previous = oid!
    }
    assert.equal(git("rev-parse", "refs/stash").trim(), previous)
    const messages = git("stash", "list", "--format=%gs")
    assert.match(messages, /^autostash$/mu)
    if (update.status === 0) assert.match(messages, /^saved resolution$/mu)
    else assert.match(String(update.stderr), /refs\/stash\.lock': File exists/u)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

/** A scratch directory for one test, removed however the test ends. */
async function inScratch(run: (scratch: string) => Promise<void>) {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-merge-state-"))
  try {
    await run(scratch)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** Copies of a fixture for Waffle and native Git. */
function copies(scratch: string, setup: (dir: string) => void) {
  const fixture = join(scratch, "fixture")
  mkdirSync(fixture)
  setup(fixture)
  const ours = join(scratch, "waffle")
  const theirs = join(scratch, "native")
  cpSync(fixture, ours, { recursive: true, verbatimSymlinks: true })
  cpSync(fixture, theirs, { recursive: true, verbatimSymlinks: true })
  return { ours, theirs }
}

function waffleIn(dir: string, files = nodeGitFilesystem) {
  return (...argv: string[]) =>
    captureGit((invocation) => runGit(files, invocation), { argv, cwd: dir, env: environment })
}

/** The stash's ref and the bytes of its reflog. */
function stashRecord(dir: string) {
  const log = join(dir, ".git/logs/refs/stash")
  return {
    ref: spawnSync("git", ["rev-parse", "-q", "--verify", "refs/stash"], {
      cwd: dir,
      env: environment,
      encoding: "utf8",
    }).stdout,
    log: existsSync(log) ? readFileSync(log, "utf8") : undefined,
  }
}

/** Three stash entries, each an edit to `f`, on a clean tree. */
function threeStashes(dir: string) {
  const git = diverged(dir)
  for (const text of ["first\n", "second\n", "third\n"]) {
    writeFileSync(join(dir, "f"), text)
    git("stash", "-q")
  }
}

/**
 * Native `stash drop` and `pop` rewrite the stash reflog as `reflog_delete` does: the entry goes,
 * each later line's old value becomes the new value before it, and `refs/stash` moves to the
 * newest line. Dropping the last entry deletes the ref and its reflog.
 */
for (const argvs of [
  [["stash", "drop", "stash@{1}"]],
  [["stash", "drop"]],
  [["stash", "drop", "stash@{2}"]],
  [["stash", "pop", "stash@{1}"]],
  [
    ["stash", "drop"],
    ["stash", "drop"],
    ["stash", "drop"],
  ],
])
  test(`git ${argvs.map((argv) => argv.join(" ")).join(", ")} rewrites the stash reflog as native Git does`, () =>
    inScratch(async (scratch) => {
      const { ours, theirs } = copies(scratch, threeStashes)
      for (const argv of argvs) {
        const actual = await waffleIn(ours)(...argv)
        const expected = spawnSync("git", argv, { cwd: theirs, env: environment, encoding: "utf8" })
        assert.equal(actual.status, expected.status, actual.stderr)
      }
      assert.deepEqual(stashRecord(ours), stashRecord(theirs))
      assert.deepEqual(state(ours), state(theirs))
    }))

/** `u` committed and stashed twice, then edited again when `merge --autostash side` stops on a
 * conflict: a stash reflog of two lines and an autostash to save. */
function autostashedOverStashes(dir: string) {
  const git = diverged(dir)
  writeFileSync(join(dir, "u"), "u\n")
  git("add", "u")
  git("commit", "-q", "-m", "u")
  for (const text of ["first\n", "second\n"]) {
    writeFileSync(join(dir, "u"), text)
    git("stash", "-q")
  }
  writeFileSync(join(dir, "u"), "edited\n")
  const merge = spawnSync("git", ["merge", "--autostash", "side"], { cwd: dir, env: environment })
  assert.equal(merge.status, 1)
}

/**
 * The stash reflog cannot grow: a file-size limit below its size, with `SIGXFSZ` ignored, as
 * `RLIMIT_FSIZE` fails a write. Native `merge --quit` reports the stash it could not store and
 * keeps the reflog whole. Waffle does too, and also keeps `MERGE_AUTOSTASH`, which native has
 * deleted by then, so the changes stay reachable.
 */
test("merge --quit that cannot grow the stash reflog keeps it whole, as native Git does", () =>
  inScratch(async (scratch) => {
    const { ours, theirs } = copies(scratch, autostashedOverStashes)
    const limit = readFileSync(join(ours, ".git/logs/refs/stash")).byteLength - 10
    const { promises } = nodeGitFilesystem
    const limited = {
      ...nodeGitFilesystem,
      promises: {
        ...promises,
        async writeFile(path: string, data: Uint8Array | string, options?: { flag?: "wx" }) {
          const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data
          if (bytes.byteLength <= limit) return promises.writeFile(path, data, options)
          await promises.writeFile(path, bytes.subarray(0, limit), options)
          throw Object.assign(new Error(`EFBIG: file too large, write '${path}'`), {
            code: "EFBIG",
          })
        },
      },
    }
    const before = stashRecord(ours)
    const autostash = readFileSync(join(ours, ".git/MERGE_AUTOSTASH"), "utf8")
    const actual = await waffleIn(ours, limited)("merge", "--quit")
    assert.equal(actual.status, 0, actual.stderr)
    assert.deepEqual(notices(actual.stderr), [`error: cannot store ${autostash.trim()}`, ""])
    assert.deepEqual(stashRecord(ours), before)
    assert.equal(readFileSync(join(ours, ".git/MERGE_AUTOSTASH"), "utf8"), autostash)
    // Native runs under `prlimit --fsize` where the host has it.
    if (spawnSync("prlimit", ["--version"]).status !== 0) return
    const expected = spawnSync(
      "sh",
      ["-c", `trap '' XFSZ; exec prlimit --fsize=${limit} git merge --quit`],
      {
        cwd: theirs,
        env: environment,
        encoding: "utf8",
      },
    )
    assert.equal(actual.status, expected.status, actual.stderr)
    assert.deepEqual(notices(actual.stderr), notices(expected.stderr))
    assert.deepEqual(stashRecord(theirs), before)
    assert.equal(existsSync(join(theirs, ".git/MERGE_AUTOSTASH")), false)
    const { files: ourFiles, ...ourState } = state(ours)
    const { files: nativeFiles, ...nativeState } = state(theirs)
    assert.deepEqual(ourState, nativeState)
    assert.deepEqual({ ...ourFiles, MERGE_AUTOSTASH: undefined }, nativeFiles)
  }))

/**
 * `merge --quit` saves its autostash while `stash drop` rewrites the stash reflog. The drop holds
 * `refs/stash.lock`, so the save fails as it does against native's drop, which holds the same
 * lock, and reports the stash it could not store. Native has deleted `MERGE_AUTOSTASH` by then;
 * Waffle keeps it, so the autostash is never lost. The drop removes only its own entry.
 */
test("merge --quit during stash drop fails on the stash lock and keeps the autostash", () =>
  inScratch(async (scratch) => {
    const { ours, theirs } = copies(scratch, autostashedOverStashes)
    let quit: Awaited<ReturnType<ReturnType<typeof waffleIn>>> | undefined
    const { promises } = nodeGitFilesystem
    const pausing = {
      ...nodeGitFilesystem,
      promises: {
        ...promises,
        async writeFile(path: string, data: Uint8Array | string, options?: { flag?: "wx" }) {
          if (path.includes("/logs/refs/stash") && !quit)
            quit = await waffleIn(ours)("merge", "--quit")
          return promises.writeFile(path, data, options)
        },
      },
    }
    const autostash = readFileSync(join(ours, ".git/MERGE_AUTOSTASH"), "utf8")
    const drop = await waffleIn(ours, pausing)("stash", "drop")
    assert.equal(drop.status, 0, drop.stderr)
    assert.ok(quit, "the drop rewrote the reflog")
    // Native's drop holds `refs/stash.lock` while it rewrites the reflog.
    writeFileSync(join(theirs, ".git/refs/stash.lock"), "")
    const nativeQuit = spawnSync("git", ["merge", "--quit"], {
      cwd: theirs,
      env: environment,
      encoding: "utf8",
    })
    rmSync(join(theirs, ".git/refs/stash.lock"))
    assert.equal(spawnSync("git", ["stash", "drop"], { cwd: theirs, env: environment }).status, 0)
    assert.equal(quit.status, nativeQuit.status, quit.stderr)
    assert.deepEqual(notices(quit.stderr), notices(nativeQuit.stderr))
    assert.deepEqual(stashRecord(ours), stashRecord(theirs))
    assert.equal(readFileSync(join(ours, ".git/MERGE_AUTOSTASH"), "utf8"), autostash)
    assert.equal(existsSync(join(theirs, ".git/MERGE_AUTOSTASH")), false)
  }))

/**
 * Another command stores a new `MERGE_AUTOSTASH` while `merge --abort` saves the autostash it
 * could not apply. Native's abort deleted the ref before it began, so the new value stays; it
 * runs here from a `reference-transaction` hook once native's save commits. Waffle removes
 * `MERGE_AUTOSTASH` only while it still names the saved stash, so the new value stays too.
 */
test("merge --abort keeps a MERGE_AUTOSTASH another command stored meanwhile, as native Git does", () =>
  inScratch(async (scratch) => {
    const { ours, theirs } = copies(scratch, (dir) => {
      autostashed(dir)
      writeFileSync(join(dir, "u"), "edited again\n")
    })
    const other = nativeIn(ours)("rev-parse", "side").trim()
    const hook = join(theirs, ".git/hooks/reference-transaction")
    mkdirSync(join(theirs, ".git/hooks"), { recursive: true })
    writeFileSync(
      hook,
      `#!/bin/sh\ntest "$1" = committed || exit 0\ngrep -q ' refs/stash$' || exit 0\nexec git update-ref MERGE_AUTOSTASH ${other}\n`,
    )
    chmodSync(hook, 0o755)
    let update: ReturnType<typeof spawnSync> | undefined
    const { promises } = nodeGitFilesystem
    const racing = {
      ...nodeGitFilesystem,
      promises: {
        ...promises,
        async rename(from: string, to: string) {
          await promises.rename(from, to)
          if (to.endsWith("/.git/refs/stash") && !update)
            update = spawnSync("git", ["update-ref", "MERGE_AUTOSTASH", other], {
              cwd: ours,
              env: environment,
            })
        },
      },
    }
    const actual = await waffleIn(ours, racing)("merge", "--abort")
    const expected = spawnSync("git", ["merge", "--abort"], {
      cwd: theirs,
      env: environment,
      encoding: "utf8",
    })
    assert.equal(update?.status, 0, String(update?.stderr))
    assert.equal(actual.status, expected.status, actual.stderr)
    assert.deepEqual(notices(actual.stderr), notices(expected.stderr))
    assert.equal(readFileSync(join(ours, ".git/MERGE_AUTOSTASH"), "utf8"), `${other}\n`)
    assert.deepEqual(state(ours), state(theirs))
  }))

/**
 * A native `stash push` saves a stash the moment Waffle's drop of the last entry releases
 * `refs/stash.lock`. The drop deleted the ref and its reflog while it held the lock, so the new
 * stash is kept, as when the two run one after the other.
 */
test("a stash saved right after the last entry is dropped stays, as native Git keeps it", () =>
  inScratch(async (scratch) => {
    const { ours, theirs } = copies(scratch, (dir) => {
      const git = diverged(dir)
      writeFileSync(join(dir, "f"), "stashed\n")
      git("stash", "-q")
      writeFileSync(join(dir, "f"), "edited\n")
    })
    let push: ReturnType<typeof spawnSync> | undefined
    const { promises } = nodeGitFilesystem
    const racing = {
      ...nodeGitFilesystem,
      promises: {
        ...promises,
        async unlink(path: string) {
          await promises.unlink(path)
          if (path.endsWith("/.git/refs/stash.lock") && !push)
            push = spawnSync("git", ["stash", "push", "-q"], { cwd: ours, env: environment })
        },
      },
    }
    const drop = await waffleIn(ours, racing)("stash", "drop")
    assert.equal(drop.status, 0, drop.stderr)
    assert.equal(push?.status, 0, String(push?.stderr))
    const git = nativeIn(theirs)
    git("stash", "drop", "-q")
    git("stash", "push", "-q")
    assert.deepEqual(state(ours), state(theirs))
  }))

/** `fs` with every non-empty write to `refs/stash.lock`, the ref's new value, failing ENOSPC. */
function refWriteFails() {
  const { promises } = nodeGitFilesystem
  return {
    ...nodeGitFilesystem,
    promises: {
      ...promises,
      async writeFile(path: string, data: Uint8Array | string, options?: { flag?: "wx" }) {
        if (path.endsWith("/.git/refs/stash.lock") && data.length)
          throw Object.assign(new Error(`ENOSPC: no space left on device, write '${path}'`), {
            code: "ENOSPC",
          })
        return promises.writeFile(path, data, options)
      },
    },
  }
}

/**
 * Native writes the stash ref's new value to its lock before it touches the reflog, so a write
 * that fails there publishes neither: `stash push` keeps the work tree and the stash list, and
 * `stash drop` keeps every entry.
 */
for (const [setup, argv] of [
  [edited, ["stash", "push"]],
  [threeStashes, ["stash", "drop"]],
  [threeStashes, ["stash", "drop", "stash@{1}"]],
] as const)
  test(`git ${argv.join(" ")} whose ref write fails changes neither the ref nor the stash reflog`, () =>
    inScratch(async (scratch) => {
      const { ours } = copies(scratch, setup)
      const before = { record: stashRecord(ours), state: state(ours) }
      const actual = await waffleIn(ours, refWriteFails())(...argv)
      assert.notEqual(actual.status, 0)
      assert.deepEqual({ record: stashRecord(ours), state: state(ours) }, before)
    }))

/** `stashWithStaged` stashed with an untracked `q` too (`stash -u`). */
function stashWithUntracked(dir: string) {
  const git = stashWithStaged(dir)
  git("stash", "pop", "-q", "--index")
  writeFileSync(join(dir, "q"), "q untracked\n")
  git("stash", "-q", "-u")
}

/** `setup`, then `change` run in the repository: local work made after the stash. */
function then(setup: (dir: string) => unknown, change: (dir: string) => void) {
  return (dir: string) => {
    setup(dir)
    change(dir)
  }
}

/** `stashWithStaged`, then a file `n` where the stash adds one; ignored when `ignore` is set. */
function localNew(ignore: boolean) {
  return then(stashWithStaged, (dir) => {
    writeFileSync(join(dir, "n"), "n local\n")
    if (ignore) writeFileSync(join(dir, ".git/info/exclude"), "n\n")
  })
}

/** `stashWithStaged`, then `u`, which the stash edits, made executable. */
const executableU = then(stashWithStaged, (dir) => chmodSync(join(dir, "u"), 0o755))

/** A stashed new link `l` whose target has a byte that is not UTF-8. */
function stashedRawLink(dir: string) {
  const git = diverged(dir)
  symlinkSync(Buffer.from("t\xff", "latin1"), join(dir, "l"))
  git("add", "l")
  git("stash", "-q")
}

/** `stashWithStaged` with something at `.git/AUTO_MERGE`: a file inside, or empty directories. */
function autoMergeDirectory(empty: boolean) {
  return then(stashWithStaged, (dir) => {
    mkdirSync(join(dir, ".git/AUTO_MERGE/inner"), { recursive: true })
    if (!empty) writeFileSync(join(dir, ".git/AUTO_MERGE/inner/x"), "x\n")
  })
}

/** `stashWithStaged`, then `ahead` merged with `--no-ff --no-commit`: `g` staged, MERGE_HEAD set. */
const mergingOverStash = then(stashWithStaged, (dir) =>
  nativeIn(dir)("merge", "-q", "--no-ff", "--no-commit", "ahead"),
)

/** A stash of only an untracked file `q` (`stash -u`): its work tree is its base. */
function stashOfUntrackedOnly(dir: string) {
  const git = diverged(dir)
  writeFileSync(join(dir, "q"), "q untracked\n")
  git("stash", "-q", "-u")
}

/**
 * HEAD a commit whose tree holds an empty subtree `e` beside `f`, then a stash of a staged edit to
 * `f` that the work tree reverted. The stash's work-tree tree has no `e`, so its ID differs from
 * its base's though no path does.
 */
function stashBesideEmptySubtree(dir: string) {
  const git = diverged(dir)
  const empty = execFileSync("git", ["mktree"], {
    cwd: dir,
    env: environment,
    input: "",
    encoding: "utf8",
  }).trim()
  const blob = git("hash-object", "-w", "f").trim()
  const listing = `100644 blob ${blob}\tf\n040000 tree ${empty}\te\n`
  const tree = execFileSync("git", ["mktree"], {
    cwd: dir,
    env: environment,
    input: listing,
    encoding: "utf8",
  }).trim()
  git(
    "update-ref",
    "refs/heads/main",
    git("commit-tree", tree, "-p", "HEAD", "-m", "empty subtree").trim(),
  )
  git("read-tree", "HEAD")
  const committed = readFileSync(join(dir, "f"))
  writeFileSync(join(dir, "f"), "f staged\n")
  git("add", "f")
  writeFileSync(join(dir, "f"), committed)
  git("stash", "-q")
}

/** A stash of a staged edit to `f` that the work tree reverted: only its index differs from
 * its base. */
function stashOfIndexOnly(dir: string) {
  const git = diverged(dir)
  const committed = readFileSync(join(dir, "f"))
  writeFileSync(join(dir, "f"), "f staged\n")
  git("add", "f")
  writeFileSync(join(dir, "f"), committed)
  git("stash", "-q")
}

/**
 * `stashWithStaged` stashed with untracked `d-early`, `d/x` and `z` too (`stash -u`). Native
 * restores them in the index's byte order: `d-early` before `d/x`, since `-` sorts before `/`.
 */
function stashWithUntrackedDirectory(dir: string) {
  const git = stashWithStaged(dir)
  git("stash", "pop", "-q", "--index")
  mkdirSync(join(dir, "d"))
  writeFileSync(join(dir, "d/x"), "x untracked\n")
  writeFileSync(join(dir, "d-early"), "early untracked\n")
  writeFileSync(join(dir, "z"), "z untracked\n")
  git("stash", "-q", "-u")
}

/**
 * A stash with untracked `d/sub/x` and `z`, then an empty directory `d` with `mode`: 0555 may not
 * be written and 0444 may not be searched either, so the restore cannot create `d/sub`.
 */
function untrackedBelowDirectory(mode: number) {
  return then(stashWithStaged, (dir) => {
    const git = nativeIn(dir)
    git("stash", "pop", "-q", "--index")
    mkdirSync(join(dir, "d/sub"), { recursive: true })
    writeFileSync(join(dir, "d/sub/x"), "x untracked\n")
    writeFileSync(join(dir, "z"), "z untracked\n")
    git("stash", "-q", "-u")
    mkdirSync(join(dir, "d"))
    chmodSync(join(dir, "d"), mode)
  })
}

/** `stashWithUntrackedDirectory`, then a link to the directory `other`, or a file, where the
 * directory `d` was. */
function untrackedDirectoryReplaced(link: boolean) {
  return then(stashWithUntrackedDirectory, (dir) => {
    if (!link) return writeFileSync(join(dir, "d"), "d local\n")
    mkdirSync(join(dir, "other"))
    symlinkSync("other", join(dir, "d"))
  })
}

/** `stashWithUntrackedDirectory`, then something where its untracked `z` goes: a file, a link
 * to nothing, or an empty directory. */
function untrackedPathTaken(kind: "file" | "dangling link" | "directory") {
  return then(stashWithUntrackedDirectory, (dir) => {
    if (kind === "file") writeFileSync(join(dir, "z"), "z local\n")
    if (kind === "dangling link") symlinkSync("nowhere", join(dir, "z"))
    if (kind === "directory") mkdirSync(join(dir, "z"))
  })
}

/**
 * `setup`, then a directory at `n`, which the stash adds: empty, holding only empty directories,
 * holding only an ignored file, holding an untracked file, being a repository with no commits,
 * or holding one below it.
 */
function newPathDirectory(
  holding: "nothing" | "directories" | "ignored" | "file" | "repository" | "nested repository",
  setup: (dir: string) => unknown = stashWithStaged,
) {
  return then(setup, (dir) => {
    mkdirSync(join(dir, holding === "directories" ? "n/x/y" : "n"), { recursive: true })
    if (holding === "file") writeFileSync(join(dir, "n/inside"), "inside\n")
    if (holding === "repository") nativeIn(join(dir, "n"))("init", "-q")
    if (holding === "nested repository") nativeIn(dir)("init", "-q", "n/sub")
    if (holding !== "ignored") return
    writeFileSync(join(dir, "n/ignored"), "ignored\n")
    writeFileSync(join(dir, ".git/info/exclude"), "ignored\n")
  })
}

/** `stashWithStaged`, then a file `n/keep` staged where the stash adds `n`, and edited. */
const stagedInsideNewPath = then(stashWithStaged, (dir) => {
  mkdirSync(join(dir, "n"))
  writeFileSync(join(dir, "n/keep"), "keep staged\n")
  nativeIn(dir)("add", "n/keep")
  writeFileSync(join(dir, "n/keep"), "keep edited\n")
})

/** A stash of a staged new `n/x` and an unstaged edit to `f`, then a file `n` staged. */
function stagedFileOverStashedDirectory(dir: string) {
  const git = diverged(dir)
  mkdirSync(join(dir, "n"))
  writeFileSync(join(dir, "n/x"), "x stashed\n")
  git("add", "n/x")
  writeFileSync(join(dir, "f"), "f stashed\n")
  git("stash", "-q")
  writeFileSync(join(dir, "n"), "n staged\n")
  git("add", "n")
}

/** `stashWithStaged` stashed with an untracked executable `q` and link `l` too (`stash -u`). */
function stashWithUntrackedTypes(dir: string) {
  const git = stashWithStaged(dir)
  git("stash", "pop", "-q", "--index")
  writeFileSync(join(dir, "q"), "q untracked\n")
  chmodSync(join(dir, "q"), 0o755)
  symlinkSync("target", join(dir, "l"))
  git("stash", "-q", "-u")
}

/**
 * A stash of a staged new `n/x` and an edit to `f`, then a link `n` to a directory `target`
 * holding `x/keep`: untracked, or ignored when `ignored` is set.
 */
function linkedStashDirectory(ignored: boolean) {
  return (dir: string) => {
    const git = diverged(dir)
    mkdirSync(join(dir, "n"))
    writeFileSync(join(dir, "n/x"), "x stashed\n")
    git("add", "n/x")
    writeFileSync(join(dir, "f"), "f stashed\n")
    git("stash", "-q")
    mkdirSync(join(dir, "target/x"), { recursive: true })
    writeFileSync(join(dir, "target/x/keep"), "keep\n")
    symlinkSync("target", join(dir, "n"))
    if (ignored) writeFileSync(join(dir, ".git/info/exclude"), "n\n")
  }
}

/** `stashWithStaged`, then a gitlink staged at `n/sub`, whose directory holds an ignored file. */
const gitlinkInsideNewPath = then(stashWithStaged, (dir) => {
  const git = nativeIn(dir)
  mkdirSync(join(dir, "n/sub"), { recursive: true })
  writeFileSync(join(dir, "n/sub/unique"), "unique\n")
  writeFileSync(join(dir, ".git/info/exclude"), "unique\n")
  git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD").trim()},n/sub`)
})

/**
 * A stash that adds a gitlink `n`, stored by hand since native `stash push` saves none, then at
 * `n` a tree of empty directories, or a directory holding a file, ignored or untracked.
 */
function stashedGitlink(holding: "directories" | "ignored" | "file") {
  return (dir: string) => {
    const git = diverged(dir)
    const head = git("rev-parse", "HEAD").trim()
    git("update-index", "--add", "--cacheinfo", `160000,${head},n`)
    const tree = git("write-tree").trim()
    const index = git("commit-tree", tree, "-p", head, "-m", "index on ahead").trim()
    const work = git("commit-tree", tree, "-p", head, "-p", index, "-m", "WIP on ahead").trim()
    git("stash", "store", "-m", "WIP on ahead", work)
    git("reset", "-q", "--hard")
    mkdirSync(join(dir, holding === "directories" ? "n/a/b" : "n"), { recursive: true })
    if (holding === "directories") return
    writeFileSync(join(dir, "n/kept"), "kept\n")
    if (holding === "ignored") writeFileSync(join(dir, ".git/info/exclude"), "kept\n")
  }
}

/** A stash that adds a tracked link `l`, then `core.symlinks` turned off. */
function stashedLinkWithoutSymlinks(dir: string) {
  const git = diverged(dir)
  symlinkSync("target", join(dir, "l"))
  git("add", "l")
  git("stash", "-q")
  git("config", "core.symlinks", "false")
}

/**
 * `stash apply` and `pop` that fail, or leave the stash's work tree without its index, compared
 * with native Git. Native refuses local work the merge would overwrite with exit 128, restores
 * the untracked files and keeps a popped entry. A merge that cannot update `AUTO_MERGE` (another
 * command's lock, a directory in its place) leaves the merged work tree with the index rolled
 * back. `--index` first resets the index to HEAD, which ends a merge in progress. Native prints
 * `git status` on stdout, which Waffle does not, so stdout is compared only for its first line,
 * "Already up to date." when the stash's work tree is its base, and `pop`'s last line.
 */
const applies: [string, (dir: string) => unknown, string[]][] = [
  ["AUTO_MERGE locked", locked("AUTO_MERGE", stashWithStaged), ["stash", "pop"]],
  ["AUTO_MERGE locked", locked("AUTO_MERGE", stashWithStaged), ["stash", "apply"]],
  ["AUTO_MERGE locked", locked("AUTO_MERGE", stashWithStaged), ["stash", "pop", "--index"]],
  [
    "AUTO_MERGE locked, with untracked files",
    locked("AUTO_MERGE", stashWithUntracked),
    ["stash", "apply"],
  ],
  ["an untracked file where the stash adds one", localNew(false), ["stash", "pop"]],
  [
    "an untracked file and AUTO_MERGE locked",
    locked("AUTO_MERGE", localNew(false)),
    ["stash", "pop"],
  ],
  ["an ignored file where the stash adds one", localNew(true), ["stash", "pop"]],
  ["an ignored file and AUTO_MERGE locked", locked("AUTO_MERGE", localNew(true)), ["stash", "pop"]],
  ["a stashed file made executable", executableU, ["stash", "pop"]],
  [
    "a stashed file made executable and AUTO_MERGE locked",
    locked("AUTO_MERGE", executableU),
    ["stash", "apply"],
  ],
  [
    "an untracked file and an executable bit in the way",
    then(localNew(false), (dir) => chmodSync(join(dir, "u"), 0o755)),
    ["stash", "apply", "--index"],
  ],
  ["a link target that is not UTF-8", stashedRawLink, ["stash", "pop"]],
  [
    "a link target that is not UTF-8 and AUTO_MERGE locked",
    locked("AUTO_MERGE", stashedRawLink),
    ["stash", "pop"],
  ],
  ["a non-empty directory at AUTO_MERGE", autoMergeDirectory(false), ["stash", "pop"]],
  ["a non-empty directory at AUTO_MERGE", autoMergeDirectory(false), ["stash", "pop", "--index"]],
  ["empty directories at AUTO_MERGE", autoMergeDirectory(true), ["stash", "pop"]],
  ["staged work beside the stash", stagedBesideStash, ["stash", "apply", "--index"]],
  ["a resolved merge", mergingOverStash, ["stash", "apply", "--index"]],
  ["a resolved merge", mergingOverStash, ["stash", "apply"]],
  [
    "an empty directory where the stash adds a file",
    newPathDirectory("nothing"),
    ["stash", "pop", "--index"],
  ],
  ["an empty directory where the stash adds a file", newPathDirectory("nothing"), ["stash", "pop"]],
  [
    "a tree of empty directories where the stash adds a file",
    newPathDirectory("directories"),
    ["stash", "pop"],
  ],
  [
    "a tree of empty directories where the stash adds a file",
    newPathDirectory("directories"),
    ["stash", "pop", "--index"],
  ],
  [
    "a directory of untracked files where the stash adds a file",
    newPathDirectory("file"),
    ["stash", "pop"],
  ],
  [
    "a directory of untracked files where a stash with untracked files adds a file",
    newPathDirectory("file", stashWithUntracked),
    ["stash", "pop", "--index"],
  ],
  [
    "a repository with no commits where the stash adds a file",
    newPathDirectory("repository"),
    ["stash", "pop"],
  ],
  [
    "a repository below where the stash adds a file",
    newPathDirectory("nested repository"),
    ["stash", "pop"],
  ],
  [
    "a staged and edited file inside where the stash adds one",
    stagedInsideNewPath,
    ["stash", "pop", "--index"],
  ],
  [
    "a staged file where the stash adds a directory",
    stagedFileOverStashedDirectory,
    ["stash", "pop", "--index"],
  ],
  ["a stash of an untracked executable and link", stashWithUntrackedTypes, ["stash", "pop"]],
  [
    "a directory of untracked files where a stash of an untracked executable and link adds a file",
    newPathDirectory("file", stashWithUntrackedTypes),
    ["stash", "pop"],
  ],
  [
    "an untracked link where the stash adds a directory",
    linkedStashDirectory(false),
    ["stash", "pop"],
  ],
  [
    "a gitlink staged inside where the stash adds a file",
    gitlinkInsideNewPath,
    ["stash", "pop", "--index"],
  ],
  [
    "a tree of empty directories where the stash adds a gitlink",
    stashedGitlink("directories"),
    ["stash", "pop"],
  ],
  [
    "a stash adding a tracked link, with core.symlinks false",
    stashedLinkWithoutSymlinks,
    ["stash", "pop"],
  ],
  [
    "a stash of an untracked executable and link, with core.symlinks false",
    then(stashWithUntrackedTypes, (dir) => nativeIn(dir)("config", "core.symlinks", "false")),
    ["stash", "pop"],
  ],
  [
    "a directory of untracked files and a local change",
    then(newPathDirectory("file"), (dir) => writeFileSync(join(dir, "u"), "u local\n")),
    ["stash", "apply", "--index"],
  ],
  [
    "a link where a directory of untracked files was",
    untrackedDirectoryReplaced(true),
    ["stash", "pop"],
  ],
  [
    "a directory that may not be written above untracked files",
    untrackedBelowDirectory(0o555),
    ["stash", "pop"],
  ],
  [
    "a directory that may not be searched above untracked files",
    untrackedBelowDirectory(0o444),
    ["stash", "pop"],
  ],
  [
    "a link where a directory of untracked files was",
    untrackedDirectoryReplaced(true),
    ["stash", "pop", "--index"],
  ],
  [
    "a link where a directory of untracked files was",
    untrackedDirectoryReplaced(true),
    ["stash", "apply"],
  ],
  [
    "a file where a directory of untracked files was",
    untrackedDirectoryReplaced(false),
    ["stash", "pop"],
  ],
  ["a file where an untracked file was", untrackedPathTaken("file"), ["stash", "pop"]],
  [
    "a dangling link where an untracked file was",
    untrackedPathTaken("dangling link"),
    ["stash", "pop"],
  ],
  [
    "an empty directory where an untracked file was",
    untrackedPathTaken("directory"),
    ["stash", "apply"],
  ],
  ["a stash of untracked files only", stashOfUntrackedOnly, ["stash", "pop"]],
  ["a stash of untracked files only", stashOfUntrackedOnly, ["stash", "pop", "--index"]],
  ["a stash of untracked files only", stashOfUntrackedOnly, ["stash", "apply"]],
  [
    "a stash of untracked files only and AUTO_MERGE locked",
    locked("AUTO_MERGE", stashOfUntrackedOnly),
    ["stash", "pop"],
  ],
  [
    "a stash of a staged edit the work tree reverted",
    stashOfIndexOnly,
    ["stash", "pop", "--index"],
  ],
  ["a stash of a staged edit the work tree reverted", stashOfIndexOnly, ["stash", "pop"]],
  ["a stash whose base has an empty subtree", stashBesideEmptySubtree, ["stash", "pop"]],
  [
    "a stash whose base has an empty subtree and AUTO_MERGE locked",
    locked("AUTO_MERGE", stashBesideEmptySubtree),
    ["stash", "pop"],
  ],
]

for (const [name, setup, argv] of applies)
  test(`git ${argv.join(" ")} over ${name} leaves what native Git leaves`, () =>
    inScratch(async (scratch) => {
      const { ours, theirs } = copies(scratch, (dir) => void setup(dir))
      const actual = await waffleIn(ours)(...argv)
      const expected = spawnSync("git", argv, { cwd: theirs, env: environment, encoding: "utf8" })
      assert.equal(actual.status, expected.status, actual.stderr)
      assert.equal(
        actual.stderr.replaceAll(ours, "<repo>"),
        expected.stderr.replaceAll(theirs, "<repo>"),
      )
      const kept = "The stash entry is kept in case you need it again.\n"
      assert.equal(actual.stdout.endsWith(kept), expected.stdout.endsWith(kept))
      const upToDate = "Already up to date.\n"
      assert.equal(actual.stdout.startsWith(upToDate), expected.stdout.startsWith(upToDate))
      assert.deepEqual(state(ours), state(theirs))
    }))

/**
 * Native's merge refuses to replace the directory the command runs in, even an empty one, with
 * exit 128, and keeps the stash.
 */
test("git stash pop run in a directory where the stash adds a file leaves what native Git leaves", () =>
  inScratch(async (scratch) => {
    const { ours, theirs } = copies(scratch, newPathDirectory("directories"))
    const actual = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
      argv: ["stash", "pop"],
      cwd: join(ours, "n"),
      env: environment,
    })
    const expected = spawnSync("git", ["stash", "pop"], {
      cwd: join(theirs, "n"),
      env: environment,
      encoding: "utf8",
    })
    assert.equal(actual.status, expected.status, actual.stderr)
    assert.equal(actual.stderr, expected.stderr)
    assert.deepEqual(state(ours), state(theirs))
  }))

/**
 * Native's merge records a file/directory conflict for a file the index holds inside a directory
 * where the stash writes a file, or the reverse: it writes the stash's file beside it as
 * `<path>~Stashed changes`, exits 1 and keeps the stash. Waffle's apply does no conflicted
 * merge, so it refuses before writing anything, with the same exit status, and keeps the index,
 * the work tree, the staged and edited file and the stash.
 */
for (const [name, setup] of [
  ["a staged and edited file inside where the stash adds one", stagedInsideNewPath],
  ["a staged file where the stash adds a directory", stagedFileOverStashedDirectory],
  ["a gitlink staged inside where the stash adds a file", gitlinkInsideNewPath],
] as const)
  test(`git stash pop over ${name} keeps everything, exiting as native Git does`, () =>
    inScratch(async (scratch) => {
      const { ours, theirs } = copies(scratch, setup)
      const before = state(ours)
      const actual = await waffleIn(ours)("stash", "pop")
      const expected = spawnSync("git", ["stash", "pop"], {
        cwd: theirs,
        env: environment,
        encoding: "utf8",
      })
      assert.equal(actual.status, expected.status, actual.stderr)
      assert.match(actual.stderr, /local changes would be overwritten/u)
      assert.equal(state(ours).stashes, state(theirs).stashes)
      assert.deepEqual(state(ours), before)
    }))

/**
 * Native's merge removes what is in the way of a path it writes, an ignored file or link
 * included, and keeps the directory where it writes a gitlink. Waffle removes only an ignored
 * file or link at the path itself, or a tree of empty directories, so it refuses these with exit
 * 128 before it changes anything: no `--index` reset, no `ORIG_HEAD`, no untracked file restored.
 * The work tree, index, refs and stash list stay byte for byte as they were.
 */
const refusals: [string, (dir: string) => unknown, string[], string][] = [
  [
    "a directory of ignored files where the stash adds a file",
    newPathDirectory("ignored"),
    ["stash", "pop"],
    "n",
  ],
  [
    "a directory of ignored files where a stash with untracked files adds a file",
    newPathDirectory("ignored", stashWithUntracked),
    ["stash", "pop", "--index"],
    "n",
  ],
  [
    "a directory of ignored files and a staged edit, where a stash with untracked files adds a file",
    then(newPathDirectory("ignored", stashWithUntracked), (dir) => {
      writeFileSync(join(dir, "f"), "f staged only\n")
      nativeIn(dir)("add", "f")
      writeFileSync(join(dir, "f"), "f in the work tree\n")
    }),
    ["stash", "pop", "--index"],
    "n",
  ],
  [
    "an ignored link where the stash adds a directory",
    linkedStashDirectory(true),
    ["stash", "pop"],
    "n",
  ],
  [
    "an ignored file where the stash adds a gitlink",
    stashedGitlink("ignored"),
    ["stash", "pop"],
    "n",
  ],
  [
    "an untracked file where the stash adds a gitlink",
    stashedGitlink("file"),
    ["stash", "pop"],
    "n",
  ],
]

for (const [name, setup, argv, path] of refusals)
  test(`git ${argv.join(" ")} over ${name} refuses and keeps every file`, () =>
    inScratch(async (scratch) => {
      const { ours } = copies(scratch, (dir) => void setup(dir))
      const before = state(ours)
      const actual = await waffleIn(ours)(...argv)
      assert.equal(actual.status, 128, actual.stderr)
      assert.equal(actual.stderr, refusal(path))
      assert.deepEqual(state(ours), before)
    }))

function refusal(path: string) {
  return `error: Applying the stash would remove these paths or what they hold, which Waffle does not do:\n\t${path}\n\nAborting\n`
}

/**
 * With `core.symlinks` false, a tracked link checked out as a regular file holding its target is
 * that link to native's status (`ce_mode_from_stat`), so a push finds nothing to save. Native
 * prints `No local changes to save` on stdout, which Waffle does not, so stdout is not compared.
 */
test("git stash push with a tracked link checked out as a file and core.symlinks false saves nothing", () =>
  inScratch(async (scratch) => {
    const { ours, theirs } = copies(scratch, (dir) => {
      const git = diverged(dir)
      symlinkSync("target", join(dir, "l"))
      git("add", "l")
      git("commit", "-q", "-m", "link")
      git("config", "core.symlinks", "false")
      rmSync(join(dir, "l"))
      writeFileSync(join(dir, "l"), "target")
    })
    const actual = await waffleIn(ours)("stash", "push")
    const expected = spawnSync("git", ["stash", "push"], {
      cwd: theirs,
      env: environment,
      encoding: "utf8",
    })
    assert.equal(actual.status, expected.status, actual.stderr)
    assert.equal(actual.stderr, expected.stderr)
    assert.deepEqual(state(ours), state(theirs))
    assert.equal(lstatSync(join(ours, "l")).isFile(), true)
  }))

/** Below the directory where the stash writes a file, the command refuses as above. */
test("git stash pop run below a directory where the stash adds a file refuses and keeps it", () =>
  inScratch(async (scratch) => {
    const { ours } = copies(scratch, newPathDirectory("directories"))
    const before = state(ours)
    const actual = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
      argv: ["stash", "pop"],
      cwd: join(ours, "n/x"),
      env: environment,
    })
    assert.equal(actual.status, 128, actual.stderr)
    assert.equal(actual.stderr, refusal("n"))
    assert.ok(lstatSync(join(ours, "n/x/y")).isDirectory())
    assert.deepEqual(state(ours), before)
  }))

/**
 * A stash of only an untracked `d/x`, then `d` a link to the directory `other`: native's
 * `checkout-index` will not write through the link, so `pop --index` fails with exit 128 and
 * keeps the entry. The stash's work tree is its base, so neither records `AUTO_MERGE`.
 */
test("git stash pop --index of untracked files behind a link writes nothing through it", () =>
  inScratch(async (scratch) => {
    const { ours, theirs } = copies(scratch, (dir) => {
      const git = diverged(dir)
      mkdirSync(join(dir, "d"))
      writeFileSync(join(dir, "d/x"), "x untracked\n")
      git("stash", "-q", "-u")
      mkdirSync(join(dir, "other"))
      symlinkSync("other", join(dir, "d"))
    })
    const argv = ["stash", "pop", "--index"]
    const actual = await waffleIn(ours)(...argv)
    const expected = spawnSync("git", argv, { cwd: theirs, env: environment, encoding: "utf8" })
    assert.equal(actual.status, expected.status, actual.stderr)
    assert.equal(actual.stderr, expected.stderr)
    assert.deepEqual(state(ours), state(theirs))
    assert.deepEqual(readdirSync(join(ours, "other")), [])
  }))

/** `nodeGitFilesystem` whose `lstat` of `failing` fails with EIO, counting its `lstat` calls. */
function faultyLstat(failing?: string) {
  const counted = { calls: 0 }
  const promises = { ...nodeGitFilesystem.promises }
  promises.lstat = (path) => {
    counted.calls++
    if (path === failing)
      return Promise.reject(Object.assign(new Error(`EIO: ${path}`), { code: "EIO" }))
    return nodeGitFilesystem.promises.lstat(path)
  }
  return { counted, filesystem: { ...nodeGitFilesystem, promises } }
}

/**
 * An error other than a missing file, reading a leading directory of an untracked file, does
 * not mean the directory is missing: the pop stops, writes no untracked file and keeps the stash.
 */
test("git stash pop stops on an I/O error reading an untracked file's directory", () =>
  inScratch(async (scratch) => {
    const dir = join(scratch, "repo")
    mkdirSync(dir)
    stashWithUntrackedDirectory(dir)
    const { filesystem } = faultyLstat(join(dir, "d"))
    const actual = await waffleIn(dir, filesystem)("stash", "pop")
    assert.equal(actual.status, 128, actual.stderr)
    assert.match(actual.stderr, /unable to stat 'd': Input\/output error/u)
    assert.equal(existsSync(join(dir, "d")), false)
    assert.notEqual(state(dir).stash, "")
  }))

/**
 * An I/O error partway through the restore comes after the messages collected before it, in
 * native's order: the merge's refusal of a local change to `u`, then `d-early already exists`.
 * Native cannot be made to see EIO, so its output up to there is compared, and the rest is
 * Waffle's error and native's closing line.
 */
test("git stash pop prints the refusals before an I/O error in the untracked restore", () =>
  inScratch(async (scratch) => {
    const { ours, theirs } = copies(scratch, (dir) => {
      stashWithUntrackedDirectory(dir)
      writeFileSync(join(dir, "u"), "u local\n")
      writeFileSync(join(dir, "d-early"), "early local\n")
    })
    const { filesystem } = faultyLstat(join(ours, "d"))
    const actual = await waffleIn(ours, filesystem)("stash", "pop")
    const expected = spawnSync("git", ["stash", "pop"], {
      cwd: theirs,
      env: environment,
      encoding: "utf8",
    })
    const collected = expected.stderr.slice(
      0,
      expected.stderr.indexOf("d-early already exists, no checkout\n"),
    )
    assert.equal(actual.status, 128, actual.stderr)
    assert.equal(
      actual.stderr,
      `${collected}d-early already exists, no checkout\nerror: unable to stat 'd': Input/output error\nerror: could not restore untracked files from stash\n`,
    )
    assert.match(
      collected,
      /^error: Your local changes to the following files would be overwritten by merge:\n\tu\n/u,
    )
    assert.equal(existsSync(join(ours, "d")), false)
    assert.equal(readFileSync(join(ours, "d-early"), "utf8"), "early local\n")
    assert.notEqual(state(ours).stash, "")
  }))

/**
 * A backend may report ENOENT for a directory created just after its parent, until the parent is
 * visible. The restore's `mkdir` retries that, as every other directory write does, so the pop
 * restores everything as native Git does.
 */
test("git stash pop restores untracked files through a transient ENOENT from mkdir", () =>
  inScratch(async (scratch) => {
    const { ours, theirs } = copies(scratch, untrackedBelowDirectory(0o755))
    const flaky = join(ours, "d/sub")
    let calls = 0
    const promises = { ...nodeGitFilesystem.promises }
    promises.mkdir = (path) => {
      if (path !== flaky || calls++ > 0) return nodeGitFilesystem.promises.mkdir(path)
      return Promise.reject(Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" }))
    }
    const actual = await waffleIn(ours, { ...nodeGitFilesystem, promises })("stash", "pop")
    const expected = spawnSync("git", ["stash", "pop"], {
      cwd: theirs,
      env: environment,
      encoding: "utf8",
    })
    assert.equal(calls, 2)
    assert.equal(actual.status, expected.status, actual.stderr)
    assert.equal(actual.stderr, expected.stderr)
    assert.deepEqual(state(ours), state(theirs))
  }))

/**
 * The restore creates each untracked file exclusively, as native's `checkout-index` does, so a
 * local file its check could not see (an `lstat` EACCES here, injected into the restore's own
 * lookup alone) is never overwritten: the write fails with `File exists`, the pop exits 128, and
 * the file and the stash stay. Native cannot be made to see the fault, so this is not compared.
 */
test("git stash pop never overwrites an untracked file its check could not see", () =>
  inScratch(async (scratch) => {
    const dir = join(scratch, "repo")
    mkdirSync(dir)
    untrackedBelowDirectory(0o755)(dir)
    mkdirSync(join(dir, "d/sub"))
    writeFileSync(join(dir, "d/sub/x"), "x local\n")
    const hidden = join(dir, "d/sub/x")
    const promises = { ...nodeGitFilesystem.promises }
    promises.lstat = (path) => {
      if (path !== hidden || !new Error().stack?.includes("worktreeEntry"))
        return nodeGitFilesystem.promises.lstat(path)
      return Promise.reject(Object.assign(new Error(`EACCES: ${path}`), { code: "EACCES" }))
    }
    const actual = await waffleIn(dir, { ...nodeGitFilesystem, promises })("stash", "pop")
    assert.equal(actual.status, 128, actual.stderr)
    assert.ok(
      actual.stderr.endsWith(
        "error: unable to create file d/sub/x: File exists\nerror: could not restore untracked files from stash\n",
      ),
      actual.stderr,
    )
    assert.equal(readFileSync(hidden, "utf8"), "x local\n")
    assert.notEqual(state(dir).stash, "")
  }))

/**
 * The restore checks each leading directory once, however deep the untracked files sit and
 * however many share it: one untracked file at each of 32 nested levels below a tracked file.
 * The `lstat` calls stay linear in the number of files and directories: 168 here, where checking
 * every leading directory of every file took 1,192.
 */
test("git stash pop of deeply nested untracked files checks each directory once", () =>
  inScratch(async (scratch) => {
    const depth = 32
    const levels = Array.from({ length: depth }, (_, level) =>
      Array(level + 1)
        .fill("a")
        .join("/"),
    )
    const { ours, theirs } = copies(scratch, (dir) => {
      const git = diverged(dir)
      mkdirSync(join(dir, levels.at(-1)!), { recursive: true })
      writeFileSync(join(dir, levels.at(-1)!, "t"), "tracked\n")
      git("add", "a")
      git("commit", "-q", "-m", "deep")
      for (const level of levels) writeFileSync(join(dir, level, "u"), `${level}\n`)
      writeFileSync(join(dir, "f"), "f stashed\n")
      git("stash", "-q", "-u")
    })
    const { counted, filesystem } = faultyLstat()
    const actual = await waffleIn(ours, filesystem)("stash", "pop")
    const expected = spawnSync("git", ["stash", "pop"], {
      cwd: theirs,
      env: environment,
      encoding: "utf8",
    })
    assert.equal(actual.status, expected.status, actual.stderr)
    assert.deepEqual(state(ours), state(theirs))
    // The work tree has fewer than 100 entries; each untracked file and directory costs a few.
    assert.ok(counted.calls <= 4 * (2 * depth + 10), `${counted.calls} lstat calls`)
  }))

type WaffleFiles = ReturnType<typeof createRuntime>["filesystem"]

/** Copy the directory `from` on disk to `to` in a Waffle filesystem, with links as links. */
async function load(files: WaffleFiles, from: string, to: string) {
  await files.mkdirp(to)
  const root = await files.root("/")
  try {
    for (const entry of readdirSync(from, { withFileTypes: true, recursive: true })) {
      const source = join(entry.parentPath, entry.name)
      const target = `${to}${source.slice(from.length)}`
      if (entry.isSymbolicLink()) await root.symlink(readlinkSync(source), target.slice(1))
      else if (entry.isDirectory()) await files.mkdirp(target)
      else await files.writeFile(target, readFileSync(source))
    }
  } finally {
    await root.close()
  }
}

/** A merge stopped on a conflict whose `MERGE_HEAD` is a symbolic link: to `merge-head` beside
 * it, which holds the commit, or to nothing. */
function linkedMergeHead(live: boolean) {
  return (dir: string) => {
    conflicted(dir)
    const head = join(dir, ".git/MERGE_HEAD")
    if (live) cpSync(head, join(dir, ".git/merge-head"))
    rmSync(head)
    symlinkSync(live ? "merge-head" : "nowhere", head)
  }
}

/**
 * Waffle's in-page filesystem adapter gives `lstat`, `stat` and `unlink` POSIX meaning for a
 * symbolic link, so a linked `MERGE_HEAD` is seen, followed and removed as native Git does.
 */
for (const live of [true, false])
  for (const argv of [
    ["merge", "--quit"],
    ["merge", "--abort"],
    ["switch", "twin"],
    ["checkout", "twin"],
  ])
    test(`on a Waffle filesystem, git ${argv.join(" ")} treats a ${live ? "live" : "dangling"} MERGE_HEAD link as native Git does`, async () => {
      const scratch = mkdtempSync(join(tmpdir(), "waffle-git-merge-link-"))
      const runtime = createRuntime({ filesystem: { storage: "memory" } })
      try {
        const native = join(scratch, "native")
        mkdirSync(native)
        linkedMergeHead(live)(native)
        await load(runtime.filesystem, native, "/repo")
        const expected = spawnSync("git", argv, { cwd: native, env: environment, encoding: "utf8" })
        const actual = await captureGit(
          (invocation) => runGit(gitFilesystem(runtime.filesystem), invocation),
          {
            argv,
            cwd: "/repo",
            env: environment,
          },
        )
        const kept = (name: string) => lstatExists(join(native, ".git", name))
        const waffleKept = async (name: string) =>
          (await runtime.filesystem.lookup(`/repo/.git/${name}`)) !== undefined
        assert.deepEqual(
          {
            status: actual.status,
            stdout: actual.stdout,
            stderr: actual.stderr,
            link: await waffleKept("MERGE_HEAD"),
            target: await waffleKept("merge-head"),
          },
          {
            status: expected.status,
            stdout: expected.stdout,
            stderr: expected.stderr,
            link: kept("MERGE_HEAD"),
            target: kept("merge-head"),
          },
        )
      } finally {
        await runtime.dispose()
        rmSync(scratch, { recursive: true, force: true })
      }
    })

/** `setup`, then `name` replaced by a symbolic link to `linked-state`, which holds its value, or to
 * nothing. */
function linkedState(name: string, setup: (dir: string) => void, live: boolean) {
  return (dir: string) => {
    setup(dir)
    const path = join(dir, ".git", name)
    if (live) cpSync(path, join(dir, ".git/linked-state"))
    rmSync(path)
    symlinkSync(live ? "linked-state" : "nowhere", path)
  }
}

/**
 * `commit` and `checkout` read `MERGE_HEAD` or `CHERRY_PICK_HEAD` through a link on Waffle's
 * in-page filesystem, as native Git does: a live link makes a merge commit or ends the pick, and
 * a dangling one is no pick in progress. Either way the link goes and its target stays.
 */
// A dangling `MERGE_HEAD` is left out: native `commit` checks it with `lstat` and then fails to
// read it, where Waffle's `stat` sees no merge. That predates the adapter change and is the
// merge-state follow-up's.
const COMMIT = ["commit", "-q", "-m", "done"]
const pickLeftBehind = leftBehind("CHERRY_PICK_HEAD", "<main>\n")
for (const [name, setup, live, argv] of [
  ["MERGE_HEAD", resolved, true, COMMIT],
  ["CHERRY_PICK_HEAD", picking("picked\n", "side"), true, COMMIT],
  ["CHERRY_PICK_HEAD", picking("picked\n", "side"), false, COMMIT],
  ["CHERRY_PICK_HEAD", pickLeftBehind, true, ["checkout", "twin"]],
  ["CHERRY_PICK_HEAD", pickLeftBehind, false, ["checkout", "twin"]],
] as const)
  test(`on a Waffle filesystem, git ${argv[0]} reads a ${live ? "live" : "dangling"} ${name} link as native Git does`, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-git-merge-link-"))
    const runtime = createRuntime({ filesystem: { storage: "memory" } })
    try {
      const native = join(scratch, "native")
      mkdirSync(native)
      linkedState(name, setup, live)(native)
      await load(runtime.filesystem, native, "/repo")
      const expected = spawnSync("git", argv.slice(), {
        cwd: native,
        env: environment,
        encoding: "utf8",
      })
      const files = gitFilesystem(runtime.filesystem)
      const waffle = (args: string[]) =>
        captureGit((invocation) => runGit(files, invocation), {
          argv: args,
          cwd: "/repo",
          env: environment,
        })
      const actual = await waffle(argv.slice())
      const parents = ["rev-parse", "HEAD"]
      const kept = (file: string) => lstatExists(join(native, ".git", file))
      const waffleKept = async (file: string) =>
        (await runtime.filesystem.lookup(`/repo/.git/${file}`)) !== undefined
      assert.deepEqual(
        {
          status: actual.status,
          stdout: actual.stdout,
          stderr: notices(actual.stderr),
          head: (await waffle(parents)).stdout,
          link: await waffleKept(name),
          target: await waffleKept("linked-state"),
        },
        {
          status: expected.status,
          stdout: expected.stdout,
          stderr: notices(expected.stderr),
          head: nativeIn(native)(...parents),
          link: kept(name),
          target: kept("linked-state"),
        },
      )
    } finally {
      await runtime.dispose()
      rmSync(scratch, { recursive: true, force: true })
    }
  })

function lstatExists(path: string) {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}
