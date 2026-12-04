import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runGit } from "../src/git-command.ts";
import { nodeGitFilesystem } from "../src/node-filesystem.ts";
import { captureGit } from "./helpers/git-output.ts";

const environment = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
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
  if (argv[0] === "rev-parse" || argv.join(" ") === "stash list") {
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
    ].entries()) {
      const [ours, theirs] = ["ours", "theirs"].map((side) => {
        const root = join(scratch, `${index}`, side);
        mkdirSync(join(root, "empty"), { recursive: true });
        // `objects` and `refs` are ordinary files, or directories their owner cannot search.
        for (const [name, make] of [
          ["files", (path: string) => writeFileSync(path, "")],
          ["unsearchable", (path: string) => mkdirSync(path, { mode: 0o600 })],
        ] as const) {
          mkdirSync(join(root, name));
          writeFileSync(join(root, name, "HEAD"), "ref: refs/heads/main\n");
          make(join(root, name, "objects"));
          make(join(root, name, "refs"));
        }
        const work = fixture(root);
        writeFileSync(join(work, ".git"), gitfile);
        return work;
      });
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
    // What a stash or commit legitimately rewrites: the index, refs, logs and new objects.
    const kept = /^(index|ORIG_HEAD|COMMIT_EDITMSG|logs\/|refs\/|objects\/)/u;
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

test("a .git file that names the work tree itself, or a directory above it, is refused", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-separate-"));
  try {
    for (const [index, gitfile] of [undefined, "gitdir: .\n", "gitdir: ..\n"].entries()) {
      const root = join(scratch, `${index}`);
      const work = join(root, "work");
      mkdirSync(work, { recursive: true });
      // Native lets every metadata file show as untracked here, and `stash push -u` deletes HEAD.
      const gitdir = gitfile === "gitdir: ..\n" ? root : work;
      native(root, "init", "-q", "-b", "main", `--separate-git-dir=${gitdir}`, work);
      if (gitfile !== undefined) writeFileSync(join(work, ".git"), gitfile);
      writeFileSync(join(work, "file"), "base\n");
      const before = snapshot(root, /^$/u);
      const dotgit = join(work, ".git");
      for (const argv of [
        ["status", "--porcelain"],
        ["add", "-A"],
        ["stash", "push", "-u"],
        ["checkout", "-b", "fresh"],
        ["merge", "main"],
        ["rev-parse", "--show-toplevel"],
      ]) {
        const result = await waffle(work, ...argv);
        const message = `git: gitfile points to the work tree or a directory above it: ${dotgit}\n`;
        const label = `${gitfile ?? "absolute"}: git ${argv.join(" ")}`;
        assert.deepEqual(result, { status: 128, stdout: "", stderr: message }, label);
        assert.deepEqual(snapshot(root, /^$/u), before, `${label} changed nothing`);
      }
    }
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
