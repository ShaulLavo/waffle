import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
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
  // `objects/maintenance.lock` while a test compares the repository's bytes.
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_AUTHOR_NAME: "Separate",
  GIT_AUTHOR_EMAIL: "separate@example.invalid",
  GIT_COMMITTER_NAME: "Separate",
  GIT_COMMITTER_EMAIL: "separate@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

function native(dir: string, ...args: string[]) {
  return execFileSync("git", args, { cwd: dir, env: environment, encoding: "utf8" });
}

async function waffle(dir: string, ...argv: string[]) {
  return captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
    argv,
    cwd: dir,
    env: environment,
  });
}

/**
 * What native Git reads back: HEAD, each ref's tree, every commit's tree and parent count, the
 * stash, status, and a pending merge. Trees rather than commit IDs, because Waffle's merge
 * subject says "into main" where native's omits it.
 */
function state(dir: string) {
  const read = (...args: string[]) =>
    spawnSync("git", args, { cwd: dir, env: environment, encoding: "utf8" }).stdout;
  return {
    head: read("symbolic-ref", "-q", "HEAD"),
    log: read("log", "--all", "--topo-order", "--format=%T %p").replace(/ (\w+)/gu, " parent"),
    refs: read("for-each-ref", "--format=%(refname) %(tree)"),
    stash: anonymous(read("stash", "list")),
    status: read("status", "--porcelain", "--untracked-files=all"),
    merging: read("rev-parse", "-q", "--verify", "MERGE_HEAD"),
  };
}

/**
 * `git init --separate-git-dir meta work`: `work/.git` is a file naming `meta`. `main` and
 * `other` both change `file`, so merging `other` conflicts; `side` adds a file. `gitfile` is the
 * `.git` file's content, so a test can write the relative form too.
 */
function fixture(scratch: string, gitfile?: string) {
  const work = join(scratch, "work");
  native(scratch, "init", "-q", "-b", "main", `--separate-git-dir=${join(scratch, "meta")}`, work);
  if (gitfile !== undefined) writeFileSync(join(work, ".git"), gitfile);
  const commit = (name: string, text: string) => {
    writeFileSync(join(work, name), text);
    native(work, "add", name);
    native(work, "commit", "-q", "-m", `${name} ${text.trim()}`);
  };
  commit("file", "base\n");
  native(work, "branch", "other");
  native(work, "branch", "side");
  commit("file", "main\n");
  native(work, "checkout", "-q", "other");
  commit("file", "other\n");
  native(work, "checkout", "-q", "side");
  commit("added", "side\n");
  native(work, "checkout", "-q", "main");
  return work;
}

const steps: readonly (readonly string[])[] = [
  ["checkout", "side"],
  ["switch", "main"],
  ["checkout", "-b", "fresh", "side"],
  ["switch", "main"],
  ["merge", "side"],
  ["merge", "other"],
  ["checkout", "side"],
  ["merge", "--abort"],
  ["merge", "other"],
  ["add", "file"],
  ["commit", "-m", "merged"],
  ["stash", "push"],
  ["stash", "list"],
  ["stash", "pop"],
  ["rev-parse", "--show-toplevel", "HEAD"],
];

/** Object IDs past the merge differ with its subject; tests compare trees instead. */
function anonymous(text: string) {
  return text.replace(/\b[0-9a-f]{7,40}\b/gu, "<oid>");
}

/** Run one command in both work trees; native Git's output is the reference. */
async function compare(ours: string, theirs: string, argv: readonly string[]) {
  const label = `git ${argv.join(" ")}`;
  const expected = spawnSync("git", argv, { cwd: theirs, env: environment, encoding: "utf8" });
  const actual = await waffle(ours, ...argv);
  assert.equal(actual.status, expected.status, `${label}: ${actual.stderr}`);
  if (["rev-parse", "status"].includes(argv[0]!) || argv.join(" ") === "stash list") {
    const shown = (text: string, work: string) => anonymous(text.replaceAll(work, "<work>"));
    assert.equal(shown(actual.stdout, ours), shown(expected.stdout, theirs), label);
  }
  assert.ok(statSync(join(ours, ".git")).isFile(), `${label} kept .git a file`);
  assert.deepEqual(state(ours), state(theirs), label);
}

for (const [name, gitfile] of [
  ["an absolute gitdir", undefined],
  ["a relative gitdir", "gitdir: ../meta\n"],
] as const)
  test(`commands use the metadata directory a .git file names: ${name}`, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
    try {
      // Fixed dates make both fixtures' objects identical.
      const [ours, theirs] = ["ours", "theirs"].map((side) => {
        mkdirSync(join(scratch, side));
        const work = fixture(join(scratch, side), gitfile);
        writeFileSync(join(work, "file"), "dirty\n");
        native(work, "stash", "-q");
        return work;
      });
      for (const argv of steps) {
        const pushing = argv[0] === "stash" && argv[1] === "push";
        if (pushing)
          [ours!, theirs!].forEach((work) => writeFileSync(join(work, "added"), "dirty\n"));
        await compare(ours!, theirs!, argv);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

test("a linked worktree and a malformed .git file are refused", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    const work = fixture(scratch);
    native(work, "worktree", "add", "-q", join(scratch, "linked"), "side");
    const linked = await waffle(join(scratch, "linked"), "status");
    assert.deepEqual(linked, {
      status: 129,
      stdout: "",
      stderr: "git: linked worktrees are unsupported\n",
    });
    writeFileSync(join(work, ".git"), "nonsense\n");
    const malformed = await waffle(work, "status");
    assert.equal(malformed.status, 128);
    assert.equal(malformed.stderr, `git: invalid gitfile format: ${work}/.git\n`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("the raw-name preflight lists refs in the metadata directory a .git file names", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    const work = fixture(scratch);
    const meta = join(scratch, "meta");
    writeFileSync(Buffer.concat([Buffer.from(`${meta}/refs/heads/raw`), Buffer.of(0xff)]), "");
    const result = await waffle(work, "status", "--porcelain");
    assert.equal(result.status, 128);
    assert.match(result.stderr, /^git: EILSEQ: .*\/meta\/refs\/heads\/raw\\xff: /u);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/**
 * A directory beside the work tree with a HEAD, whose `objects` and `refs` `make` creates.
 * Native requires both to pass `access(X_OK)`.
 */
function decoy(root: string, name: string, make: (path: string) => void) {
  mkdirSync(join(root, name));
  writeFileSync(join(root, name, "HEAD"), "ref: refs/heads/main\n");
  make(join(root, name, "objects"));
  make(join(root, name, "refs"));
}

/** The fixture with `.git` holding `gitfile`, beside directories native must not take for one. */
function gitfileFixture(root: string, gitfile: string) {
  mkdirSync(join(root, "empty"), { recursive: true });
  // `objects` and `refs` are ordinary files, or directories nobody may search.
  decoy(root, "files", (path) => writeFileSync(path, ""));
  decoy(root, "unsearchable", (path) => mkdirSync(path, { mode: 0o600 }));
  const work = fixture(root);
  writeFileSync(join(work, ".git"), gitfile);
  return work;
}

/** `checkout -b fresh` in a native and a Waffle copy of `gitfileFixture`, with the same result. */
async function compareGitfile(scratch: string, gitfile: string) {
  const [ours, theirs] = ["ours", "theirs"].map((side) =>
    gitfileFixture(join(scratch, side), gitfile),
  );
  const metadata = (work: string) =>
    ["HEAD", "packed-refs", "refs/heads/main", "refs/heads/fresh"].map(
      (name) => spawnSync("cat", [join(work, "../meta", name)], { encoding: "utf8" }).stdout,
    );
  const label = JSON.stringify(gitfile);
  const expected = spawnSync("git", ["checkout", "-b", "fresh"], {
    cwd: theirs,
    env: environment,
    encoding: "utf8",
  });
  const actual = await waffle(ours!, "checkout", "-b", "fresh");
  assert.equal(actual.status, expected.status, `${label}: ${actual.stderr}`);
  const shown = expected.stderr.replace(/^fatal: /u, "git: ").replaceAll(theirs!, ours!);
  assert.equal(actual.stderr, expected.status ? shown : "", label);
  assert.deepEqual(metadata(ours!), metadata(theirs!), label);
}

/**
 * Native `read_gitfile` strips only trailing line ends and requires a Git directory, so
 * `gitdir: ../meta ` (trailing space) names `../meta `, not the repository at `../meta`.
 */
test("a .git file is read the way native read_gitfile reads it", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    for (const [index, gitfile] of [
      "gitdir: ../meta \n",
      "gitdir: ../meta\t\n",
      "gitdir: \n",
      "gitdir: ../empty\n",
      "gitdir: ../meta/objects\n",
      "gitdir: ../files\n",
      "gitdir: ../unsearchable\n",
      "gitdir: ../meta\r\n",
      "gitdir: ../meta",
    ].entries())
      await compareGitfile(join(scratch, `${index}`), gitfile);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** `checkout -b fresh` on the fixture, with `objects` and `refs` reported as `stats` reports. */
async function checkoutWithSearch(scratch: string, stats: { mode: number; uid: number; gid: number }) {
  mkdirSync(scratch);
  const work = fixture(scratch);
  const searched = new Set(["objects", "refs"].map((name) => join(scratch, "meta", name)));
  const stat = async (path: string) => {
    const real = await nodeGitFilesystem.promises.stat(path);
    if (!searched.has(path)) return real;
    return Object.assign(Object.create(Object.getPrototypeOf(real)), real, stats);
  };
  const fs = { ...nodeGitFilesystem, promises: { ...nodeGitFilesystem.promises, stat } };
  return await captureGit((invocation) => runGit(fs, invocation), {
    argv: ["checkout", "-b", "fresh"],
    cwd: work,
    env: environment,
  });
}

/**
 * Native `access(X_OK)` checks the owner's execute bit when the caller owns the directory, else
 * the group's when the caller is in its group, else everyone's; root may search any directory.
 */
test("objects and refs must be searchable by the caller, as access(X_OK) decides", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  const uid = process.getuid!();
  const gid = process.getgid!();
  try {
    // Owned by the caller, with only the group's execute bit: native refuses it, except as root.
    const owned = await checkoutWithSearch(join(scratch, "owned"), { mode: 0o040650, uid, gid });
    assert.equal(owned.status, uid === 0 ? 0 : 128, owned.stderr);
    // Owned by someone else in the caller's group, which may search it.
    const shared = await checkoutWithSearch(join(scratch, "shared"), {
      mode: 0o040650,
      uid: uid + 1,
      gid,
    });
    assert.equal(shared.status, 0, shared.stderr);
    // Owned by someone else in another group, with only the owner's and group's bits.
    const other = await checkoutWithSearch(join(scratch, "other"), {
      mode: 0o040770,
      uid: uid + 1,
      gid: gid + 1,
    });
    assert.equal(other.status, uid === 0 || process.getgroups!().includes(gid + 1) ? 0 : 128);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** Every file under `root`, with its bytes, except those a command is expected to rewrite. */
function snapshot(root: string, skip: RegExp) {
  return spawnSync("find", [root, "-type", "f"], { encoding: "utf8" })
    .stdout.split("\n")
    .filter((path) => path && !skip.test(path.slice(root.length + 1)))
    .toSorted()
    .map((path) => `${path.slice(root.length + 1)} ${readFileSync(path, "hex")}`);
}

/**
 * Native Git walks a metadata directory inside its own work tree as untracked content: `add -A`
 * stages it and `stash push -u` unlinks it. Waffle never lists it, so no command stages, stashes
 * or deletes it as work-tree content, and naming it is refused like naming `.git`. Installing a
 * tracked path over it is refused separately, by the preflight; see the next test.
 */
test("a metadata directory inside the work tree is never work-tree content", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    const work = join(scratch, "work");
    const meta = join(work, "meta");
    native(scratch, "init", "-q", "-b", "main", `--separate-git-dir=${meta}`, work);
    writeFileSync(join(work, "file"), "base\n");
    native(work, "add", "file");
    native(work, "commit", "-q", "-m", "base");
    // What a stash or commit legitimately rewrites: the index, refs, logs, new objects, and the
    // `AUTO_MERGE` result a stash apply records as native's does.
    const kept = /^(index|ORIG_HEAD|AUTO_MERGE|COMMIT_EDITMSG|logs\/|refs\/|objects\/)/u;
    const before = snapshot(meta, kept);
    writeFileSync(join(work, "untracked"), "new\n");
    writeFileSync(join(work, "file"), "edited\n");
    const run = async (...argv: string[]) => {
      const result = await waffle(work, ...argv);
      assert.equal(result.status, 0, `git ${argv.join(" ")}: ${result.stderr}`);
      assert.deepEqual(snapshot(meta, kept), before, `git ${argv.join(" ")} kept the metadata`);
      return result.stdout;
    };
    assert.equal(await run("status", "--porcelain"), " M file\n?? untracked\n");
    await run("stash", "push", "-u");
    assert.equal(native(work, "status", "--porcelain", "--untracked-files=no"), "");
    assert.equal(native(work, "show", "--name-only", "--format=", "stash@{0}^3"), "untracked\n");
    await run("stash", "pop");
    await run("add", "-A", "-f");
    assert.equal(native(work, "ls-files"), "file\nuntracked\n");
    await run("commit", "-m", "next");
    assert.equal(native(work, "ls-tree", "-r", "--name-only", "HEAD"), "file\nuntracked\n");
    const named = await waffle(work, "add", "meta/HEAD");
    assert.deepEqual(named, { status: 128, stdout: "", stderr: "git: cannot add Git metadata\n" });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** A branch whose tree is HEAD's plus `path` holding `text`, built with `mktree`, because native
 * `update-index` refuses to stage a `.git` path. The path's top directory must be new. */
function plantCommit(work: string, branch: string, path: string, text: string) {
  const git = (input: string, ...args: string[]) =>
    execFileSync("git", args, { cwd: work, env: environment, input, encoding: "utf8" }).trim();
  const names = path.split("/");
  let entry = `100644 blob ${git(text, "hash-object", "-w", "--stdin")}\t${names.pop()}`;
  for (const name of names.toReversed())
    entry = `040000 tree ${git(`${entry}\n`, "mktree")}\t${name}`;
  const tree = git(`${git("", "ls-tree", "HEAD")}\n${entry}\n`, "mktree");
  native(work, "branch", branch, git("", "commit-tree", tree, "-p", "HEAD", "-m", branch));
}

test("no command installs a tracked path over the metadata directory", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    const work = join(scratch, "work");
    const meta = join(work, "meta");
    native(scratch, "init", "-q", "-b", "main", `--separate-git-dir=${meta}`, work);
    writeFileSync(join(work, "file"), "base\n");
    native(work, "add", "file");
    native(work, "commit", "-q", "-m", "base");
    plantCommit(work, "evil", "meta/config", "[core]\n\tbare = true\n");
    plantCommit(work, "dotgit", ".git/config", "evil\n");
    plantCommit(work, "upper", "sub/.GIT/hooks", "evil\n");
    const before = snapshot(work, /^$/u);
    for (const [argv, path] of [
      [["checkout", "evil"], "meta/config"],
      [["switch", "evil"], "meta/config"],
      [["checkout", "-b", "fresh", "evil"], "meta/config"],
      [["merge", "evil"], "meta/config"],
      [["merge", "--no-ff", "evil"], "meta/config"],
      // Upstream's tree parser refuses the `.git` entry itself, so the path ends there.
      [["checkout", "dotgit"], ".git"],
      [["merge", "dotgit"], ".git"],
      [["checkout", "upper"], "sub/.GIT"],
    ] as const) {
      const result = await waffle(work, ...argv);
      const label = `git ${argv.join(" ")}`;
      assert.deepEqual(
        result,
        { status: 128, stdout: "", stderr: `git: invalid path '${path}'\n` },
        label,
      );
      assert.deepEqual(snapshot(work, /^$/u), before, `${label} changed nothing`);
    }
    // A path inside the metadata directory staged in the index by plumbing is refused too.
    const blob = native(work, "rev-parse", "evil:meta/config").trim();
    native(work, "update-index", "--add", "--cacheinfo", `100644,${blob},meta/config`);
    for (const argv of [["status"], ["add", "-A"], ["commit", "-m", "x"], ["stash", "push"]]) {
      const result = await waffle(work, ...argv);
      assert.equal(result.status, 128, `git ${argv.join(" ")}`);
      assert.equal(result.stderr, "git: invalid path 'meta/config'\n");
    }
    assert.equal(readFileSync(join(meta, "config"), "utf8").includes("bare = true"), false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** A work tree at `root/work` whose `.git` file names the work tree itself. */
async function refusedLayout(root: string, gitfile: string | undefined) {
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  // Native lets every metadata file show as untracked here, and `stash push -u` deletes HEAD.
  native(root, "init", "-q", "-b", "main", `--separate-git-dir=${work}`, work);
  if (gitfile !== undefined) writeFileSync(join(work, ".git"), gitfile);
  writeFileSync(join(work, "file"), "base\n");
  const before = snapshot(root, /^$/u);
  const message = `git: the Git directory is the work tree itself: ${join(work, ".git")}\n`;
  for (const argv of [
    ["status", "--porcelain"],
    ["add", "-A"],
    ["stash", "push", "-u"],
    ["checkout", "-b", "fresh"],
    ["merge", "main"],
    ["rev-parse", "--show-toplevel"],
  ]) {
    const result = await waffle(work, ...argv);
    const label = `${gitfile ?? "absolute"}: git ${argv.join(" ")}`;
    assert.deepEqual(result, { status: 128, stdout: "", stderr: message }, label);
    assert.deepEqual(snapshot(root, /^$/u), before, `${label} changed nothing`);
  }
}

test("a .git file that names the work tree itself is refused, however it is spelled", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    const gitfiles = [undefined, "gitdir: .\n", "gitdir: ./\n", "gitdir: ../work/.\n"];
    for (const [index, gitfile] of gitfiles.entries())
      await refusedLayout(join(scratch, `${index}`), gitfile);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a forced add -A does not stage the .git directory", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    native(scratch, "init", "-q", "-b", "main");
    writeFileSync(join(scratch, "file"), "base\n");
    const result = await waffle(scratch, "add", "-A", "-f");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(native(scratch, "ls-files"), "file\n");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** Both sides of a native comparison, each built by `make` in its own directory. */
function sides(scratch: string, make: (root: string) => string) {
  return ["ours", "theirs"].map((side) => {
    mkdirSync(join(scratch, side));
    return make(join(scratch, side));
  }) as [string, string];
}

test("status and add read the exclude rules of a separate gitdir", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    const [ours, theirs] = sides(scratch, (root) => {
      const work = fixture(root);
      writeFileSync(join(root, "meta/info/exclude"), "ignored\n");
      writeFileSync(join(work, "ignored"), "skip\n");
      writeFileSync(join(work, "kept"), "keep\n");
      return work;
    });
    for (const argv of [["status", "--porcelain"], ["add", "-A"], ["status", "--porcelain"]])
      await compare(ours, theirs, argv);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("on a Waffle filesystem, status and add use a separate gitdir's exclude rules", async () => {
  const runtime = createRuntime({ filesystem: { storage: "memory" } });
  try {
    const files = runtime.filesystem;
    const fs = gitFilesystem(files);
    const run = (...argv: string[]) =>
      captureGit((invocation) => runGit(fs, invocation), { argv, cwd: "/work", env: environment });
    await files.mkdirp("/work");
    assert.equal((await run("init", "-b", "main")).status, 0);
    await files.move("/work/.git", "/meta");
    await files.writeFile("/work/.git", "gitdir: /meta\n");
    await files.writeFile("/meta/info/exclude", "ignored\n");
    await files.writeFile("/work/ignored", "skip\n");
    await files.writeFile("/work/kept", "keep\n");
    assert.deepEqual(await run("status", "--porcelain"), {
      status: 0,
      stdout: "?? kept\n",
      stderr: "",
    });
    assert.equal((await run("add", "-A")).status, 0);
    assert.equal((await run("status", "--porcelain")).stdout, "A  kept\n");
  } finally {
    await runtime.dispose();
  }
});

/** A repository at `root` with one commit, and `path` holding new content. */
function reservedFixture(root: string, path: string) {
  native(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "file"), "base\n");
  native(root, "add", "file");
  native(root, "commit", "-q", "-m", "base");
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), "new\n");
}

/**
 * Upstream's tree parser refuses every NTFS and HFS+ spelling of `.git`, so a commit holding one
 * could not be read back. Native `add` refuses the same NTFS spellings with `invalid path` and
 * exit 128; on Linux it accepts the HFS+ one (`.g\u200cit`), which Waffle refuses too. Native
 * `stash push -u` drops these paths from the stash and deletes them; Waffle refuses instead.
 */
const RESERVED = [".GIT/notes", "git~1", ".git ", ".Git./x", "sub/GIT~1/x", ".g\u200cit"]
  // Native accepts these with both protections on; upstream's parser, and so Waffle, refuses them.
  .concat(["git~2", ".git~1"]);

test("no command stages or stashes a reserved spelling of .git", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    for (const [index, path] of RESERVED.entries()) {
      const root = join(scratch, `${index}`);
      mkdirSync(root);
      reservedFixture(root, path);
      await refuseReserved(root, path);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

async function refuseReserved(root: string, path: string) {
  const before = snapshot(root, /^$/u);
  const argvs = [["add", path], ["add", "-A"], ["add", "-A", "-f"], ["add", "."]];
  for (const argv of argvs.concat([["stash", "push", "-u"]])) {
    const result = await waffle(root, ...argv);
    const label = `git ${argv.join(" ")}`;
    const stderr = `git: invalid path '${path}'\n`;
    assert.deepEqual(result, { status: 128, stdout: "", stderr }, label);
    assert.deepEqual(snapshot(root, /^$/u), before, `${label} changed nothing`);
  }
}

test("the preflight refuses an index entry with a reserved spelling of .git", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    reservedFixture(scratch, "unused");
    const blob = native(scratch, "rev-parse", "HEAD:file").trim();
    for (const path of ["git~1", ".git ", "sub/.Git./x"]) await refuseIndexEntry(scratch, blob, path);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** Stage `path` by plumbing and check every index-reading command refuses it. */
async function refuseIndexEntry(root: string, blob: string, path: string) {
  // Native refuses these paths too, so staging one needs NTFS protection off.
  const cacheinfo = `100644,${blob},${path}`;
  native(root, "-c", "core.protectNTFS=false", "update-index", "--add", "--cacheinfo", cacheinfo);
  for (const argv of [["status"], ["add", "-A"], ["commit", "-m", "x"], ["stash", "push"]]) {
    const result = await waffle(root, ...argv);
    assert.equal(result.status, 128, `${path}: git ${argv.join(" ")}`);
    assert.equal(result.stderr, `git: invalid path '${path}'\n`);
  }
  native(root, "rm", "-q", "--cached", path);
}

/**
 * The walker and the preflight compare work-tree paths with the gitdir by name. A trailing `/` or
 * `.` on the working directory, a symbolic link to the work tree, or a `.git` file naming the
 * gitdir through one, must not let them list the metadata as content.
 */
test("metadata inside the work tree stays hidden however a path spells it", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    const work = join(scratch, "work");
    const meta = join(work, "meta");
    const alias = join(scratch, "alias");
    native(scratch, "init", "-q", "-b", "main", `--separate-git-dir=${meta}`, work);
    symlinkSync(work, alias);
    writeFileSync(join(scratch, "gitfile"), `gitdir: ${alias}/meta\n`);
    writeFileSync(join(work, "untracked"), "new\n");
    const layouts = [
      [`${work}/`, `gitdir: ${meta}\n`],
      [`${work}/.`, `gitdir: ${meta}\n`],
      [alias, `gitdir: ${meta}\n`],
      [work, `gitdir: ${alias}/meta\n`],
      [work, "gitdir: ./meta/\n"],
    ];
    for (const [cwd, gitfile] of layouts) await hidesMetadata(work, cwd!, gitfile!);
    // `.git` is a symbolic link to a gitfile that names the metadata through the alias.
    rmSync(join(work, ".git"));
    symlinkSync(join(scratch, "gitfile"), join(work, ".git"));
    await hidesMetadata(work, work);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

async function hidesMetadata(work: string, cwd: string, gitfile?: string) {
  if (gitfile !== undefined) writeFileSync(join(work, ".git"), gitfile);
  const label = `${cwd} ${JSON.stringify(gitfile)}`;
  const status = await waffle(cwd, "status", "--porcelain");
  assert.deepEqual(status, { status: 0, stdout: "?? untracked\n", stderr: "" }, label);
  const added = await waffle(cwd, "add", "-A", "-f");
  assert.equal(added.status, 0, `${label}: ${added.stderr}`);
  assert.equal(native(work, "ls-files"), "untracked\n", label);
  native(work, "rm", "-q", "--cached", "untracked");
}

/**
 * `git init --separate-git-dir=q q/work` puts the work tree inside its own gitdir. Native Git
 * works there: the gitdir's entries are outside the work tree, and the work tree is not metadata.
 */
for (const [name, gitfile] of [
  ["an absolute gitdir", undefined],
  ["gitdir: ..", "gitdir: ..\n"],
] as const)
  test(`a gitdir above the work tree works as it does natively: ${name}`, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
    try {
      const [ours, theirs] = sides(scratch, (root) => parentLayout(root, gitfile));
      for (const argv of PARENT_STEPS) await compare(ours, theirs, argv);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

function parentLayout(root: string, gitfile: string | undefined) {
  const work = join(root, "q", "work");
  mkdirSync(work, { recursive: true });
  native(root, "init", "-q", "-b", "main", `--separate-git-dir=${join(root, "q")}`, work);
  if (gitfile !== undefined) writeFileSync(join(work, ".git"), gitfile);
  writeFileSync(join(work, "file"), "base\n");
  native(work, "add", "file");
  native(work, "commit", "-q", "-m", "base");
  writeFileSync(join(work, "file"), "dirty\n");
  writeFileSync(join(work, "new"), "untracked\n");
  return work;
}

const PARENT_STEPS: readonly (readonly string[])[] = [
  ["status", "--porcelain"],
  ["stash", "push", "-u"],
  ["status", "--porcelain"],
  ["stash", "list"],
  ["stash", "pop"],
  ["status", "--porcelain"],
  ["add", "-A"],
  ["commit", "-m", "next"],
  ["add", "file"],
  ["checkout", "-b", "fresh"],
  ["rev-parse", "--show-toplevel", "HEAD"],
];

/**
 * Upstream's status scan writes refreshed stats to the index as it goes, so the scan of a command
 * that then refuses a reserved name must not reach the index: a tracked file whose mtime changed
 * would otherwise leave the index rewritten.
 */
test("a refused add or stash push leaves the index bytes as they were", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    reservedFixture(scratch, "git~1");
    // An index and a tracked file both older than the racy window, the file with a new mtime but
    // the same bytes: the scan finds the content unchanged and would refresh the entry's stats.
    const old = new Date(Date.now() - 100_000);
    utimesSync(join(scratch, ".git/index"), old, old);
    const past = new Date(Date.now() - 50_000);
    utimesSync(join(scratch, "file"), past, past);
    const index = readFileSync(join(scratch, ".git/index"));
    for (const argv of [["add", "-A"], ["add", "."], ["stash", "push", "-u"]]) {
      const result = await waffle(scratch, ...argv);
      assert.equal(result.status, 128, `git ${argv.join(" ")}: ${result.stderr}`);
      assert.deepEqual(readFileSync(join(scratch, ".git/index")), index, `git ${argv.join(" ")}`);
    }
    rmSync(join(scratch, "git~1"));
    writeFileSync(join(scratch, "new"), "new\n");
    assert.equal((await waffle(scratch, "add", "-A")).status, 0);
    assert.equal(native(scratch, "status", "--porcelain"), "A  new\n");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a path operand through a symbolic link to the work tree names a work-tree path", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    const work = fixture(scratch);
    const alias = join(scratch, "alias");
    symlinkSync(work, alias);
    writeFileSync(join(work, "new.txt"), "new\n");
    const result = await waffle(alias, "add", join(alias, "new.txt"));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(native(work, "diff", "--cached", "--name-only"), "new.txt\n");
    const status = await waffle(alias, "status", "--porcelain", join(alias, "new.txt"));
    assert.equal(status.stdout, "A  new.txt\n");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/**
 * Native resolves a gitfile's path component by component, so `../alias/../meta` leaves the
 * directory `alias` links to instead of cancelling `alias/..` by name.
 */
test("a gitfile path is resolved through its symbolic links before `..`", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    const [ours, theirs] = sides(scratch, (root) => {
      const work = fixture(root);
      mkdirSync(join(root, "deep", "er"), { recursive: true });
      symlinkSync(join(root, "deep", "er"), join(root, "alias"));
      // By name this is `<root>/meta`, the repository; resolved, `<root>/deep/meta`, nothing.
      writeFileSync(join(work, ".git"), "gitdir: ../alias/../meta\n");
      return work;
    });
    const expected = spawnSync("git", ["status", "--porcelain"], {
      cwd: theirs,
      env: environment,
      encoding: "utf8",
    });
    const actual = await waffle(ours, "status", "--porcelain");
    assert.equal(actual.status, expected.status, actual.stderr);
    const shown = expected.stderr.replace(/^fatal: /u, "git: ").replaceAll(theirs, ours);
    assert.equal(actual.stderr, shown);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a .git symbolic link to the work tree itself is refused", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    const work = join(scratch, "work");
    native(scratch, "init", "-q", "-b", "main", `--separate-git-dir=${work}`, work);
    rmSync(join(work, ".git"));
    symlinkSync(work, join(work, ".git"));
    writeFileSync(join(work, "file"), "base\n");
    const before = snapshot(scratch, /^$/u);
    const message = `git: the Git directory is the work tree itself: ${join(work, ".git")}\n`;
    for (const argv of [["status", "--porcelain"], ["add", "-A"], ["stash", "push", "-u"]]) {
      const result = await waffle(work, ...argv);
      assert.deepEqual(result, { status: 128, stdout: "", stderr: message }, argv.join(" "));
      assert.deepEqual(snapshot(scratch, /^$/u), before, `${argv.join(" ")} changed nothing`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/**
 * Waffle's filesystem resolves an intermediate symbolic link, so its `realpath` must too: from
 * `/alias/work`, the work tree is `/physical/work`, and its metadata directory stays hidden.
 */
test("on a Waffle filesystem, the work tree is found through a symbolic link", async () => {
  const runtime = createRuntime({ filesystem: { storage: "memory" } });
  try {
    const files = runtime.filesystem;
    const fs = gitFilesystem(files);
    const run = (cwd: string, ...argv: string[]) =>
      captureGit((invocation) => runGit(fs, invocation), { argv, cwd, env: environment });
    await files.mkdirp("/physical/work");
    assert.equal((await run("/physical/work", "init", "-b", "main")).status, 0);
    await files.move("/physical/work/.git", "/physical/work/meta");
    await files.writeFile("/physical/work/.git", "gitdir: /physical/work/meta\n");
    await files.writeFile("/physical/work/kept", "keep\n");
    const root = await files.root("/");
    try {
      await root.symlink("/physical", "alias");
    } finally {
      await root.close();
    }
    assert.equal(await fs.promises.realpath("/alias/work"), "/physical/work");
    assert.deepEqual(await run("/alias/work", "status", "--porcelain"), {
      status: 0,
      stdout: "?? kept\n",
      stderr: "",
    });
  } finally {
    await runtime.dispose();
  }
});

/**
 * Run `argv` natively from `theirs` and in Waffle from `ours`. The exit status and stdout must
 * match, and stderr too once native's `fatal: ` and each side's scratch root are normalized.
 */
async function sameAsNative(
  scratch: string,
  [ours, theirs]: readonly [string, string],
  argv: readonly string[],
  stderr = true,
) {
  const label = `git ${argv.join(" ")}`;
  const expected = spawnSync("git", argv, { cwd: theirs, env: environment, encoding: "utf8" });
  const actual = await waffle(ours, ...argv.map((arg) => arg.replaceAll("/theirs", "/ours")));
  assert.equal(actual.status, expected.status, `${label}: ${actual.stderr}`);
  const shown = (text: string, side: string) => text.replaceAll(join(scratch, side), "<root>");
  assert.equal(shown(actual.stdout, "ours"), shown(expected.stdout, "theirs"), label);
  if (!stderr) return;
  const message = expected.stderr.replace(/^fatal: /u, "git: ");
  assert.equal(shown(actual.stderr, "ours"), shown(message, "theirs"), label);
}

/** `.git/shallow` is read from the metadata directory a `.git` file names, as every ref is. */
test("a separate gitdir's shallow file bounds revisions and refuses a bad record", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    const sidesOf = sides(scratch, (root) => fixture(root));
    const head = native(sidesOf[1], "rev-parse", "HEAD").trim();
    for (const [shallow, argv] of [
      [`${head}\n`, ["checkout", "HEAD~1"]],
      [`${head}\n`, ["rev-parse", "HEAD"]],
      ["bad\n", ["checkout", "HEAD~1"]],
      ["bad\n", ["checkout", "side"]],
    ] as const) {
      for (const side of ["ours", "theirs"])
        writeFileSync(join(scratch, side, "meta", "shallow"), shallow);
      await sameAsNative(scratch, sidesOf, argv, false);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/**
 * A relative operand names a work-tree path by name, as native `prefix_path` does. Through a
 * symbolic link to a directory it names no tracked path, and `add` refuses it, as native
 * `has_symlink_leading_path` does; an absolute one inside the work tree by name is the same.
 */
test("add refuses an operand beyond a symbolic link in the work tree, as native does", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    const sidesOf = sides(scratch, (root) => {
      const work = fixture(root);
      mkdirSync(join(work, "sub"));
      writeFileSync(join(work, "sub", "g"), "g\n");
      symlinkSync("sub", join(work, "dirlink"));
      symlinkSync(join(work, "sub"), join(work, "subalias"));
      return work;
    });
    const subalias = join(sidesOf[1], "subalias", "g");
    for (const argv of [
      ["add", "dirlink/g"],
      ["add", subalias],
      ["status", "--porcelain", "dirlink/g"],
      ["status", "--porcelain", subalias],
    ])
      await sameAsNative(scratch, sidesOf, argv);
    const [ours, theirs] = sidesOf.map((work) => join(work, "sub"));
    await sameAsNative(scratch, [ours!, theirs!], ["add", "../dirlink/g"]);
    assert.equal(native(sidesOf[0], "ls-files"), native(sidesOf[1], "ls-files"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/**
 * An absolute operand names the work tree only by name or through a prefix whose real path is
 * the work tree. One through a link to a subdirectory of it is outside the repository, and one
 * through a missing directory is an invalid path, as in native `abspath_part_inside_repo`.
 */
test("an absolute operand reaches the work tree only through a link to the work tree itself", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    const sidesOf = sides(scratch, (root) => {
      const work = fixture(root);
      mkdirSync(join(work, "sub"));
      writeFileSync(join(work, "sub", "g"), "g\n");
      symlinkSync(join(work, "sub"), join(root, "subalias"));
      symlinkSync(work, join(root, "alias"));
      writeFileSync(join(work, "new.txt"), "new\n");
      return work;
    });
    const root = join(scratch, "theirs");
    for (const argv of [
      ["status", "--porcelain", join(root, "subalias", "g")],
      ["add", join(root, "subalias", "g")],
      ["add", join(root, "missing", "a", "b")],
      ["add", join(root, "alias", "new.txt")],
      ["status", "--porcelain", join(root, "alias", "new.txt")],
    ])
      await sameAsNative(scratch, sidesOf, argv, argv.includes(join(root, "missing", "a", "b")));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/**
 * Every command reads the working directory as native `getcwd` does: through its symbolic links,
 * before `..`, and a directory that does not exist is an error.
 */
test("rev-parse reads the working directory as the other commands do", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    const sidesOf = sides(scratch, (root) => {
      const work = fixture(root);
      mkdirSync(join(work, "sub"));
      symlinkSync(join(work, "sub"), join(root, "outlink"));
      return work;
    });
    // Not `join`, which would cancel `outlink/..` by name.
    const through = sidesOf.map((work) => `${work}/../outlink/..`) as [string, string];
    for (const argv of [["rev-parse", "--show-prefix"], ["status", "--porcelain"]])
      await sameAsNative(scratch, through, argv, false);
    for (const argv of [["rev-parse", "--show-toplevel"], ["status", "--porcelain"]]) {
      const result = await waffle(join(sidesOf[0], "gone"), ...argv);
      assert.equal(result.status, 128, `${argv.join(" ")}: ${result.stderr}`);
      assert.equal(
        result.stderr,
        "git: Unable to read current working directory: No such file or directory\n",
      );
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/**
 * The Waffle adapter's `realpath` follows a final symbolic link as POSIX does, so a gitfile can
 * name its metadata directory through one, and an operand can reach the work tree through one.
 */
test("on a Waffle filesystem, realpath follows a final symbolic link", async () => {
  const runtime = createRuntime({ filesystem: { storage: "memory" } });
  try {
    const files = runtime.filesystem;
    const fs = gitFilesystem(files);
    const run = (cwd: string, ...argv: string[]) =>
      captureGit((invocation) => runGit(fs, invocation), { argv, cwd, env: environment });
    await files.mkdirp("/work");
    assert.equal((await run("/work", "init", "-b", "main")).status, 0);
    await files.move("/work/.git", "/work/meta");
    await files.writeFile("/work/.git", "gitdir: /metalink\n");
    await files.writeFile("/work/kept", "keep\n");
    const root = await files.root("/");
    try {
      await root.symlink("/work/meta", "metalink");
      await root.symlink("work", "alias");
      await root.symlink("/loop2", "loop1");
      await root.symlink("loop1", "loop2");
    } finally {
      await root.close();
    }
    assert.equal(await fs.promises.realpath("/metalink"), "/work/meta");
    assert.equal(await fs.promises.realpath("/alias"), "/work");
    await assert.rejects(fs.promises.realpath("/loop1"), { code: "ELOOP" });
    assert.deepEqual(await run("/work", "status", "--porcelain"), {
      status: 0,
      stdout: "?? kept\n",
      stderr: "",
    });
    await files.writeFile("/work/new.txt", "new\n");
    assert.deepEqual(await run("/work", "add", "/alias/new.txt"), {
      status: 0,
      stdout: "",
      stderr: "",
    });
    assert.deepEqual(await run("/work", "status", "--porcelain"), {
      status: 0,
      stdout: "A  new.txt\n?? kept\n",
      stderr: "",
    });
  } finally {
    await runtime.dispose();
  }
});

/** `stash push` builds the stash from the index the `.git` file names. */
test("stash push with a separate gitdir saves a changed file", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    const [ours, theirs] = sides(scratch, (root) => {
      const work = fixture(root);
      writeFileSync(join(work, "file"), "changed\n");
      return work;
    });
    for (const argv of [["stash", "push"], ["status", "--porcelain"], ["stash", "pop"]])
      await compare(ours, theirs, argv);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
