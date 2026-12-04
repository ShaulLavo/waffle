import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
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
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRuntime } from "@waffle-os/runtime";
import { runGit } from "../src/git-command.ts";
import { gitFilesystem } from "../src/git-filesystem.ts";
import { nodeGitFilesystem } from "../src/node-filesystem.ts";
import { captureGit } from "./helpers/git-output.ts";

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
};

function nativeIn(dir: string) {
  return (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env: environment, encoding: "utf8", stdio: "pipe" });
}

/**
 * `main` and `side` each change `f` from `base`, so merging `side` into `main` conflicts. `side`
 * has its own author and author date.
 * `twin` is at `main`, and `ahead` adds `g` on top of it, so merging it fast-forwards.
 */
function diverged(dir: string) {
  const git = nativeIn(dir);
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "f"), "base\n");
  git("add", "f");
  git("commit", "-q", "-m", "base");
  git("branch", "side");
  writeFileSync(join(dir, "f"), "main\n");
  git("commit", "-q", "-am", "main");
  git("branch", "twin");
  git("checkout", "-q", "-b", "ahead");
  writeFileSync(join(dir, "g"), "ahead\n");
  git("add", "g");
  git("commit", "-q", "-m", "ahead");
  git("checkout", "-q", "side");
  writeFileSync(join(dir, "f"), "side\n");
  // Another author, so a commit that concludes a pick of it shows whose authorship it keeps.
  execFileSync("git", ["commit", "-q", "-am", "side"], {
    cwd: dir,
    env: Object.assign({}, environment, {
      GIT_AUTHOR_NAME: "Side",
      GIT_AUTHOR_EMAIL: "side@example.invalid",
      GIT_AUTHOR_DATE: "1600000000 +0530",
    }),
  });
  git("checkout", "-q", "main");
  return git;
}

/** A merge stopped on a conflict: unmerged `f`, `MERGE_HEAD`, `MERGE_MSG`, `MERGE_MODE` and
 * `AUTO_MERGE`. */
function conflicted(dir: string) {
  const git = diverged(dir);
  assert.equal(spawnSync("git", ["merge", "side"], { cwd: dir, env: environment }).status, 1);
  return git;
}

/** The conflict resolved with new content and staged, with `MERGE_HEAD` still present. */
function resolved(dir: string) {
  const git = conflicted(dir);
  writeFileSync(join(dir, "f"), "both\n");
  git("add", "f");
}

/** The conflict resolved by keeping `main`'s side, so the index matches HEAD. */
function resolvedOurs(dir: string) {
  const git = conflicted(dir);
  writeFileSync(join(dir, "f"), "main\n");
  git("add", "f");
}

/** Unmerged entries with no merge in progress. */
function unmergedOnly(dir: string) {
  conflicted(dir);
  rmSync(join(dir, ".git/MERGE_HEAD"));
  rmSync(join(dir, ".git/MERGE_MSG"));
}

/** A conflicted merge over a stash entry, for `stash apply`. */
function conflictedOverStash(dir: string) {
  const git = diverged(dir);
  writeFileSync(join(dir, "f"), "stashed\n");
  git("stash", "-q");
  assert.equal(spawnSync("git", ["merge", "side"], { cwd: dir, env: environment }).status, 1);
}

/** A clean tree with a Git directory file written as another command would leave it. */
function leftBehind(name: string, value: string | { link: string }) {
  return (dir: string) => {
    const git = diverged(dir);
    const path = join(dir, ".git", name);
    if (typeof value === "object") symlinkSync(value.link, path);
    else writeFileSync(path, value.replace("<main>", git("rev-parse", "main").trim()));
  };
}

/** `u`, committed on `main`, is edited when `merge --autostash side` stops on a conflict, so
 * `MERGE_AUTOSTASH` holds the edit. */
function autostashed(dir: string) {
  const git = diverged(dir);
  writeFileSync(join(dir, "u"), "u\n");
  git("add", "u");
  git("commit", "-q", "-m", "u");
  writeFileSync(join(dir, "u"), "edited\n");
  const merge = spawnSync("git", ["merge", "--autostash", "side"], { cwd: dir, env: environment });
  assert.equal(merge.status, 1);
}

/**
 * `git cherry-pick <first> <second>` stops on `side`'s commit, which conflicts with `main`, and
 * the conflict is resolved to `resolution` and staged. With `side` first, `ahead` is left in the
 * todo list; with `side` last, the stopped pick is the last one.
 */
function picking(resolution: string, ...picks: string[]) {
  return (dir: string) => {
    const git = diverged(dir);
    const pick = spawnSync("git", ["cherry-pick"].concat(picks), { cwd: dir, env: environment });
    assert.equal(pick.status, 1);
    writeFileSync(join(dir, "f"), resolution);
    git("add", "f");
  };
}

/** The first of two picks committed, so only the todo list says a cherry-pick is in progress. */
function pickCommitted(dir: string) {
  picking("picked\n", "side", "ahead")(dir);
  nativeIn(dir)("commit", "-q", "-m", "picked");
}

/** A tracked edit, for `stash push`. */
function edited(dir: string) {
  diverged(dir);
  writeFileSync(join(dir, "f"), "edited\n");
}

/** The same fixture with `advice.resolveConflict` off. */
function withoutAdvice(setup: (dir: string) => void) {
  return (dir: string) => {
    setup(dir);
    nativeIn(dir)("config", "advice.resolveConflict", "false");
  };
}

/** `autostashed`, then `u` edited again and the stash's reflog path an empty directory. */
function autostashedOverReflogDirectory(dir: string) {
  autostashed(dir);
  writeFileSync(join(dir, "u"), "edited again\n");
  mkdirSync(join(dir, ".git/logs/refs/stash"), { recursive: true });
}

/** `u` and `v` committed, `merge --autostash side` stashes an edit to `u` and stops on `f`,
 * then `v` is edited: the autostash touches `u` only. */
function autostashedThenEdited(dir: string) {
  const git = diverged(dir);
  for (const name of ["u", "v"]) writeFileSync(join(dir, name), `${name}\n`);
  git("add", "u", "v");
  git("commit", "-q", "-m", "u v");
  writeFileSync(join(dir, "u"), "edited\n");
  const merge = spawnSync("git", ["merge", "--autostash", "side"], { cwd: dir, env: environment });
  assert.equal(merge.status, 1);
  writeFileSync(join(dir, "v"), "v edited\n");
}

/** `name` a symbolic link to `.git/linked`, which holds `object`'s ID. */
function linkedPseudoref(name: string, object: string) {
  return (dir: string) => {
    const git = diverged(dir);
    writeFileSync(join(dir, ".git/linked"), git("rev-parse", object));
    symlinkSync("linked", join(dir, ".git", name));
  };
}

/** A cherry-pick of `side` then `ahead` stopped and resolved, with its todo list a directory. */
function todoDirectory(dir: string) {
  picking("picked\n", "side", "ahead")(dir);
  rmSync(join(dir, ".git/sequencer/todo"));
  mkdirSync(join(dir, ".git/sequencer/todo"));
}

/** Names `MERGE_MSG` must list in byte order, with a line break in one of them. */
const ODD_NAMES = ["f", "new\nline", "\ue000", "\u{10000}"];

/** `main` and `side` each change every one of `ODD_NAMES`, so all of them conflict. */
function conflictingNames(dir: string) {
  const git = nativeIn(dir);
  git("init", "-q", "-b", "main");
  const writeAll = (text: string) => {
    for (const name of ODD_NAMES) writeFileSync(join(dir, name), text);
  };
  writeAll("base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("branch", "side");
  writeAll("main\n");
  git("commit", "-q", "-am", "main");
  git("checkout", "-q", "side");
  writeAll("side\n");
  git("commit", "-q", "-am", "side");
  git("checkout", "-q", "main");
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
];

/** What a command left behind, read by native Git. The stash commits name their parents in
 * their messages, which differ from native's, so only the stash's tree is compared. */
function state(dir: string) {
  const read = (...args: string[]) =>
    spawnSync("git", args, { cwd: dir, env: environment, encoding: "utf8" }).stdout;
  const file = (name: string) => {
    const path = join(dir, ".git", name);
    try {
      if (lstatSync(path).isSymbolicLink()) return { link: readlinkSync(path) };
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  };
  const sequencer = join(dir, ".git/sequencer");
  return {
    head: read("symbolic-ref", "-q", "HEAD"),
    refs: read("for-each-ref", "--format=%(refname) %(objectname)", "--exclude=refs/stash"),
    stash: read("rev-parse", "-q", "--verify", "stash^{tree}"),
    stashes: read("reflog", "show", "--format=%gs %gn <%ge>", "refs/stash"),
    sequencer: existsSync(sequencer) ? readdirSync(sequencer).sort() : undefined,
    todo: file("sequencer/todo"),
    index: read("ls-files", "--stage"),
    worktree: read("status", "--porcelain", "--untracked-files=all"),
    f: readFileSync(join(dir, "f"), "utf8"),
    files: Object.fromEntries(STATE_FILES.map((name) => [name, file(name)])),
    // The file a linked pseudoref names, which a ref update must leave alone.
    linked: file("linked"),
  };
}

/** Native's progress lines after a command that succeeded, which Waffle does not print. */
const PROGRESS = ["Switched to ", "Already on ", "Already up to date.", "Updating ", "Fast-forward"];

/** What a successful command reported on stderr besides progress: warnings and autostash
 * messages. */
function notices(stderr: string) {
  return stderr.split("\n").filter((line) => !PROGRESS.some((prefix) => line.startsWith(prefix)));
}

const MERGES = [["merge", "side"], ["merge"], ["merge", "--ff-only", "side"], ["merge", "side", "main"]];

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
    [["merge", "--abort"], ["merge", "--quit"]],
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
    [["merge", "ahead"], ["switch", "twin"]],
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
      conflicted(dir);
      writeFileSync(join(dir, ".git/SQUASH_MSG"), "squashed\n");
    },
    [["merge", "--abort"]],
  ],
  [
    "an autostashed merge with the stashed path edited again and the stash reflog an empty directory",
    autostashedOverReflogDirectory,
    [["merge", "--abort"]],
  ],
  ["an autostashed merge with another path edited since", autostashedThenEdited, [["merge", "--abort"]]],
  ["ORIG_HEAD a link to a file holding another commit", linkedPseudoref("ORIG_HEAD", "side"), [["merge", "ahead"]]],
  ["ORIG_HEAD a link to a file holding HEAD's commit", linkedPseudoref("ORIG_HEAD", "main"), [["merge", "ahead"]]],
  ["AUTO_MERGE a link to a file holding a tree", linkedPseudoref("AUTO_MERGE", "main^{tree}"), [["merge", "side"]]],
  ["a resolved cherry-pick whose todo list is a directory", todoDirectory, [["commit", "-q", "-m", "picked"]]],
  ["a merge of conflicting names with a line break and code points beyond U+FFFF", conflictingNames, [["merge", "side"]]],
  [
    "a merge stopped on a conflict, with a bad advice setting",
    (dir) => {
      conflicted(dir);
      nativeIn(dir)("config", "advice.resolveConflict", "maybe");
    },
    [["merge", "--quit"], ["merge", "--abort"], ["commit", "-q", "-m", "x"]],
  ],
];

/**
 * Merges whose output is not compared when they stop on a conflict: Waffle reports the conflict
 * in its own words, as on main (a known gap in docs/bun-patches.md, Native Git merge state). The
 * follow-up PR that prints native's conflict messages compares this output and empties the set.
 */
const UNCOMPARED_OUTPUT = new Set(["merge side", "merge --no-ff -m joined side"]);

for (const [name, setup, commands] of cases)
  test(`merge state after a command matches native Git: ${name}`, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-git-merge-state-"));
    try {
      const fixture = join(scratch, "fixture");
      mkdirSync(fixture);
      setup(fixture);
      for (const [index, argv] of commands.entries()) {
        const label = `git ${argv.join(" ")}`;
        const ours = join(scratch, `waffle-${index}`);
        const theirs = join(scratch, `native-${index}`);
        cpSync(fixture, ours, { recursive: true, verbatimSymlinks: true });
        cpSync(fixture, theirs, { recursive: true, verbatimSymlinks: true });
        const actual = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
          argv,
          cwd: ours,
          env: environment,
        });
        const expected = spawnSync("git", argv, { cwd: theirs, env: environment, encoding: "utf8" });
        assert.equal(actual.status, expected.status, `${label}: ${actual.stderr}`);
        assert.deepEqual(state(ours), state(theirs), label);
        if (expected.status === 0) {
          assert.deepEqual(notices(actual.stderr), notices(expected.stderr), label);
          continue;
        }
        if (expected.status === 1 && UNCOMPARED_OUTPUT.has(argv.join(" "))) continue;
        assert.equal(actual.stdout, expected.stdout, label);
        // Waffle prints one `git: ` line for a usage error, where native prints its usage text.
        if (expected.status === 129) continue;
        assert.equal(actual.stderr, expected.stderr, label);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

/**
 * Another command updates `refs/stash` with native `update-ref` while `merge --abort` saves its
 * autostash, at the moment the reflog is written. Waffle holds `refs/stash.lock` then, so the
 * update fails on the lock as it would against native Git, or, had it gone through, both
 * entries are kept. Either way the reflog is one chain that ends at `refs/stash`.
 */
test("a stash update racing the autostash save keeps the stash reflog consistent", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-merge-state-"));
  try {
    const dir = join(scratch, "repo");
    mkdirSync(dir);
    autostashed(dir);
    writeFileSync(join(dir, "u"), "edited again\n");
    let update: ReturnType<typeof spawnSync> | undefined;
    const files = {
      ...nodeGitFilesystem,
      promises: {
        ...nodeGitFilesystem.promises,
        writeFile(path: string, data: Uint8Array | string, options?: { flag?: "wx" }) {
          const argv = ["update-ref", "--create-reflog", "-m", "saved resolution", "refs/stash", "HEAD"];
          if (path.endsWith("/logs/refs/stash") && !update)
            update = spawnSync("git", argv, { cwd: dir, env: environment });
          return nodeGitFilesystem.promises.writeFile(path, data, options);
        },
      },
    };
    const abort = await captureGit((invocation) => runGit(files, invocation), {
      argv: ["merge", "--abort"],
      cwd: dir,
      env: environment,
    });
    assert.equal(abort.status, 0, abort.stderr);
    assert.ok(update, "the autostash was saved");
    const git = nativeIn(dir);
    const entries = readFileSync(join(dir, ".git/logs/refs/stash"), "utf8").trimEnd().split("\n");
    let previous = "0".repeat(40);
    for (const entry of entries) {
      const [old, oid] = entry.split(" ");
      assert.equal(old, previous, entry);
      previous = oid!;
    }
    assert.equal(git("rev-parse", "refs/stash").trim(), previous);
    const messages = git("stash", "list", "--format=%gs");
    assert.match(messages, /^autostash$/mu);
    if (update.status === 0) assert.match(messages, /^saved resolution$/mu);
    else assert.match(String(update.stderr), /refs\/stash\.lock': File exists/u);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

type WaffleFiles = ReturnType<typeof createRuntime>["filesystem"];

/** Copy the directory `from` on disk to `to` in a Waffle filesystem, with links as links. */
async function load(files: WaffleFiles, from: string, to: string) {
  await files.mkdirp(to);
  const root = await files.root("/");
  try {
    for (const entry of readdirSync(from, { withFileTypes: true, recursive: true })) {
      const source = join(entry.parentPath, entry.name);
      const target = `${to}${source.slice(from.length)}`;
      if (entry.isSymbolicLink()) await root.symlink(readlinkSync(source), target.slice(1));
      else if (entry.isDirectory()) await files.mkdirp(target);
      else await files.writeFile(target, readFileSync(source));
    }
  } finally {
    await root.close();
  }
}

/** A merge stopped on a conflict whose `MERGE_HEAD` is a symbolic link: to `merge-head` beside
 * it, which holds the commit, or to nothing. */
function linkedMergeHead(live: boolean) {
  return (dir: string) => {
    conflicted(dir);
    const head = join(dir, ".git/MERGE_HEAD");
    if (live) cpSync(head, join(dir, ".git/merge-head"));
    rmSync(head);
    symlinkSync(live ? "merge-head" : "nowhere", head);
  };
}

/**
 * Waffle's in-page filesystem adapter gives `lstat`, `stat` and `unlink` POSIX meaning for a
 * symbolic link, so a linked `MERGE_HEAD` is seen, followed and removed as native Git does.
 */
for (const live of [true, false])
  for (const argv of [["merge", "--quit"], ["merge", "--abort"], ["switch", "twin"], ["checkout", "twin"]])
    test(`on a Waffle filesystem, git ${argv.join(" ")} treats a ${live ? "live" : "dangling"} MERGE_HEAD link as native Git does`, async () => {
      const scratch = mkdtempSync(join(tmpdir(), "waffle-git-merge-link-"));
      const runtime = createRuntime({ filesystem: { storage: "memory" } });
      try {
        const native = join(scratch, "native");
        mkdirSync(native);
        linkedMergeHead(live)(native);
        await load(runtime.filesystem, native, "/repo");
        const expected = spawnSync("git", argv, { cwd: native, env: environment, encoding: "utf8" });
        const actual = await captureGit((invocation) => runGit(gitFilesystem(runtime.filesystem), invocation), {
          argv,
          cwd: "/repo",
          env: environment,
        });
        const kept = (name: string) => lstatExists(join(native, ".git", name));
        const waffleKept = async (name: string) => (await runtime.filesystem.lookup(`/repo/.git/${name}`)) !== undefined;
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
        );
      } finally {
        await runtime.dispose();
        rmSync(scratch, { recursive: true, force: true });
      }
    });

/** `setup`, then `name` replaced by a symbolic link to `linked-state`, which holds its value, or to
 * nothing. */
function linkedState(name: string, setup: (dir: string) => void, live: boolean) {
  return (dir: string) => {
    setup(dir);
    const path = join(dir, ".git", name);
    if (live) cpSync(path, join(dir, ".git/linked-state"));
    rmSync(path);
    symlinkSync(live ? "linked-state" : "nowhere", path);
  };
}

/**
 * `commit` and `checkout` read `MERGE_HEAD` or `CHERRY_PICK_HEAD` through a link on Waffle's
 * in-page filesystem, as native Git does: a live link makes a merge commit or ends the pick, and
 * a dangling one is no pick in progress. Either way the link goes and its target stays.
 */
// A dangling `MERGE_HEAD` is left out: native `commit` checks it with `lstat` and then fails to
// read it, where Waffle's `stat` sees no merge. That predates the adapter change and is the
// merge-state follow-up's.
const COMMIT = ["commit", "-q", "-m", "done"];
const pickLeftBehind = leftBehind("CHERRY_PICK_HEAD", "<main>\n");
for (const [name, setup, live, argv] of [
  ["MERGE_HEAD", resolved, true, COMMIT],
  ["CHERRY_PICK_HEAD", picking("picked\n", "side"), true, COMMIT],
  ["CHERRY_PICK_HEAD", picking("picked\n", "side"), false, COMMIT],
  ["CHERRY_PICK_HEAD", pickLeftBehind, true, ["checkout", "twin"]],
  ["CHERRY_PICK_HEAD", pickLeftBehind, false, ["checkout", "twin"]],
] as const)
    test(`on a Waffle filesystem, git ${argv[0]} reads a ${live ? "live" : "dangling"} ${name} link as native Git does`, async () => {
      const scratch = mkdtempSync(join(tmpdir(), "waffle-git-merge-link-"));
      const runtime = createRuntime({ filesystem: { storage: "memory" } });
      try {
        const native = join(scratch, "native");
        mkdirSync(native);
        linkedState(name, setup, live)(native);
        await load(runtime.filesystem, native, "/repo");
        const expected = spawnSync("git", argv.slice(), { cwd: native, env: environment, encoding: "utf8" });
        const files = gitFilesystem(runtime.filesystem);
        const waffle = (args: string[]) =>
          captureGit((invocation) => runGit(files, invocation), { argv: args, cwd: "/repo", env: environment });
        const actual = await waffle(argv.slice());
        const parents = ["rev-parse", "HEAD"];
        const kept = (file: string) => lstatExists(join(native, ".git", file));
        const waffleKept = async (file: string) => (await runtime.filesystem.lookup(`/repo/.git/${file}`)) !== undefined;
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
        );
      } finally {
        await runtime.dispose();
        rmSync(scratch, { recursive: true, force: true });
      }
    });

function lstatExists(path: string) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
