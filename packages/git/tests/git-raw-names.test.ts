import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import * as git from "#isomorphic-git";
import { createRuntime, type Runtime } from "@waffle-os/runtime";
import { runGit } from "../src/git-command.ts";
import { gitFilesystem, NOT_UTF8 } from "../src/git-filesystem.ts";
import { nodeGitFilesystem } from "../src/node-filesystem.ts";
import { captureGit } from "./helpers/git-output.ts";

const environment = {
  GIT_AUTHOR_NAME: "Raw names",
  GIT_AUTHOR_EMAIL: "raw@example.invalid",
  GIT_COMMITTER_NAME: "Raw names",
  GIT_COMMITTER_EMAIL: "raw@example.invalid",
};
const text = new TextEncoder();

async function withRepository(check: (runtime: Runtime) => Promise<void>) {
  const runtime = createRuntime({ filesystem: { storage: "memory" } });
  try {
    await runtime.filesystem.mkdirp("/repo");
    await check(runtime);
  } finally {
    await runtime.dispose();
  }
}

function command(runtime: Runtime) {
  const fs = gitFilesystem(runtime.filesystem);
  return (argv: readonly string[]) =>
    captureGit((invocation) => runGit(fs, invocation), { argv, cwd: "/repo", env: environment });
}

async function writeRaw(runtime: Runtime, name: Uint8Array, content: string) {
  const root = await runtime.filesystem.root("/repo");
  try {
    const file = await root.open(name, { access: "write", create: true });
    await file.write(text.encode(content));
    await file.close();
  } finally {
    await root.close();
  }
}

test("git add refuses a name that is not valid UTF-8 and stages nothing", async () => {
  await withRepository(async (runtime) => {
    const run = command(runtime);
    assert.equal((await run(["init", "-b", "main"])).status, 0);
    await writeRaw(runtime, Uint8Array.of(0xff), "raw\n");
    await runtime.filesystem.writeFile("/repo/ordinary", "ordinary\n");

    const added = await run(["add", "-A"]);
    assert.equal(added.status, 128);
    assert.match(added.stderr, /EILSEQ: \/repo\/\\xff: name is not valid UTF-8/u);
    const fs = gitFilesystem(runtime.filesystem);
    assert.deepEqual(await git.listFiles({ fs, dir: "/repo" }), []);
    assert.notEqual((await run(["commit", "-m", "raw"])).status, 0);
    await assert.rejects(git.resolveRef({ fs, dir: "/repo", ref: "HEAD" }));
  });
});

test("git stages names with a leading BOM or a literal U+FFFD under their own names", async () => {
  await withRepository(async (runtime) => {
    const run = command(runtime);
    assert.equal((await run(["init", "-b", "main"])).status, 0);
    await runtime.filesystem.writeFile("/repo/﻿name", "bom\n");
    await runtime.filesystem.writeFile("/repo/name", "plain\n");
    await runtime.filesystem.writeFile("/repo/�", "replacement\n");

    assert.equal((await run(["add", "-A"])).status, 0);
    assert.equal((await run(["commit", "-m", "names"])).status, 0);
    const fs = gitFilesystem(runtime.filesystem);
    assert.deepEqual(
      (await git.listFiles({ fs, dir: "/repo", ref: "HEAD" })).toSorted(),
      ["﻿name", "name", "�"].toSorted(),
    );
  });
});

/** Native Git writes the fixture, so its trees and index hold the exact bytes Git itself stores. */
async function withNativeRepository(check: (host: string, native: Native) => Promise<void>) {
  const host = mkdtempSync(join(tmpdir(), "waffle-git-raw-"));
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: host,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    // Native `commit` starts a detached `git maintenance run --auto`, which creates and removes
    // `objects/maintenance.lock` while the test compares the repository's bytes.
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "maintenance.auto",
    GIT_CONFIG_VALUE_0: "false",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    ...environment,
  };
  const native: Native = (args, extra = {}) =>
    execFileSync("git", ["-C", join(host, "repo")].concat(args), {
      env: { ...env, ...extra },
      encoding: "buffer",
    });
  try {
    mkdirSync(join(host, "repo"));
    native(["init", "-q", "-b", "main"]);
    await check(join(host, "repo"), native);
  } finally {
    rmSync(host, { recursive: true, force: true });
  }
}
type Native = (args: readonly string[], env?: Record<string, string>) => Buffer;

/** Run native Git and return its trimmed text output, such as an object id. */
function oid(native: Native, args: readonly string[], env?: Record<string, string>) {
  return native(args, env).toString().trim();
}

/** Write a host file whose name is given as raw bytes. */
function writeHostRaw(directory: string, name: Uint8Array, content: string) {
  writeFileSync(Buffer.concat([Buffer.from(`${directory}/`), name]), content);
}

/** The review's `touch -d @1600000000 <files> .git/index`: cached index stats no longer match. */
function staleStats(host: string, paths: readonly string[]) {
  for (const path of paths.concat(".git/index")) utimesSync(join(host, path), STALE, STALE);
}
const STALE = 1600000000;

/** Write worktree files and date them and `.git/index` like `staleStats`, so the index's
 * cached stats no longer match and a command that refreshes the index rewrites it. */
async function writeStale(runtime: Runtime, files: Readonly<Record<string, string>>) {
  const root = await runtime.filesystem.root("/repo");
  const time = BigInt(STALE) * 1_000_000_000n;
  try {
    for (const [path, content] of Object.entries(files)) {
      await runtime.filesystem.mkdirp(`/repo/${path}`.slice(0, `/repo/${path}`.lastIndexOf("/")));
      await runtime.filesystem.writeFile(`/repo/${path}`, content);
    }
    for (const path of Object.keys(files).concat(".git/index"))
      await root.setTimes(text.encode(path), { atimeNs: time, mtimeNs: time });
  } finally {
    await root.close();
  }
}

/** Copy a host directory with ASCII names (a `.git` directory) into the Waffle filesystem. */
async function importTree(runtime: Runtime, from: string, to: string) {
  await runtime.filesystem.mkdirp(to);
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (entry.isDirectory())
      await importTree(runtime, join(from, entry.name), `${to}/${entry.name}`);
    else
      await runtime.filesystem.writeFile(
        `${to}/${entry.name}`,
        readFileSync(join(from, entry.name)),
      );
  }
}

/** Copy a Waffle directory back to the host so native Git can read what Waffle wrote. */
async function exportTree(runtime: Runtime, from: string, to: string) {
  const found = await runtime.filesystem.lookup(from);
  assert.ok(found);
  if (found.kind !== "dir") {
    writeFileSync(to, (await runtime.filesystem.readFile(from)) ?? new Uint8Array());
    return;
  }
  mkdirSync(to, { recursive: true });
  for (const name of found.children.keys())
    await exportTree(runtime, `${from}/${name}`, join(to, name));
}

/** Every file below a Waffle directory with its bytes, to prove a refusal changed nothing. */
async function snapshot(runtime: Runtime, path = "/repo"): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const found = await runtime.filesystem.lookup(path);
  if (!found) return result;
  if (found.kind !== "dir") {
    const bytes = (await runtime.filesystem.readFile(path)) ?? new Uint8Array();
    return result.set(path, Buffer.from(bytes).toString("hex"));
  }
  for (const name of found.children.keys())
    for (const [child, bytes] of await snapshot(runtime, `${path}/${name}`))
      result.set(child, bytes);
  return result;
}

/** The raw name bytes of every path in a native tree. */
function nativeTree(native: Native, revision: string) {
  // latin1 maps each byte to one code unit, so splitting on NUL keeps names byte-exact.
  const listed = native(["ls-tree", "-r", "-z", "--name-only", revision]).toString("latin1");
  return Array.from(listed.split("\0").filter(Boolean), (name) =>
    Buffer.from(name, "latin1").toString("hex"),
  ).toSorted();
}

interface Refusal {
  /** Worktree files matching the native HEAD, written after `.git` is copied. */
  files: Readonly<Record<string, string>>;
  argv: readonly string[];
  status: number;
  stderr: string;
  /** A command run before the snapshot, when the review's recipe has one. */
  prime?: readonly string[];
}

/** Copy the native `.git` into a fresh Waffle runtime with stale-dated worktree files. */
async function withCopy(
  host: string,
  files: Readonly<Record<string, string>>,
  check: (run: ReturnType<typeof command>, runtime: Runtime) => Promise<void>,
) {
  await withRepository(async (runtime) => {
    await importTree(runtime, join(host, ".git"), "/repo/.git");
    await writeStale(runtime, files);
    await check(command(runtime), runtime);
  });
}

/** Resolve a ref in the Waffle copy. */
async function waffleRef(runtime: Runtime, ref: string) {
  return git.resolveRef({ fs: gitFilesystem(runtime.filesystem), dir: "/repo", ref });
}

/** Commit `base` on a fresh native `main`. */
function commitBase(host: string, native: Native) {
  writeFileSync(join(host, "base"), "base\n");
  native(["add", "base"]);
  native(["commit", "-q", "-m", "base"]);
}

/** Commit `sub/a\xffb` on the native branch that is checked out. */
function commitNestedRaw(host: string, native: Native) {
  mkdirSync(join(host, "sub"));
  writeHostRaw(join(host, "sub"), Uint8Array.of(0x61, 0xff, 0x62), "nested\n");
  native(["add", "-A"]);
  native(["commit", "-q", "-m", "nested"]);
}

/** Copy the native repository into a fresh Waffle runtime, run one command, and require
 * the refusal to leave every byte under `/repo` (worktree, index, objects, refs) unchanged. */
async function expectRefusal(host: string, refusal: Refusal) {
  await withCopy(host, refusal.files, async (run, runtime) => {
    if (refusal.prime) assert.equal((await run(refusal.prime)).status, 0);
    const before = await snapshot(runtime);
    const result = await run(refusal.argv);
    const label = refusal.argv.join(" ");
    assert.deepEqual(await snapshot(runtime), before, label);
    assert.equal(result.stderr, refusal.stderr, label);
    assert.equal(result.status, refusal.status, label);
  });
}

const notUtf8 = (shown: string) => `git: EILSEQ: ${shown}: ${NOT_UTF8}\n`;
const raw = Uint8Array.of(0xff);
const hex = (name: string) => Buffer.from(name).toString("hex");

test("checkout, switch and merge refuse a raw-name branch before refreshing a stale index", async () => {
  await withNativeRepository(async (host, native) => {
    writeFileSync(join(host, "base"), "base\n");
    native(["add", "base"]);
    native(["commit", "-q", "-m", "base"]);
    native(["checkout", "-q", "-b", "incoming"]);
    writeHostRaw(host, raw, "raw\n");
    native(["add", "-A"]);
    native(["commit", "-q", "-m", "raw"]);
    native(["checkout", "-q", "-b", "nested", "main"]);
    mkdirSync(join(host, "sub"));
    writeHostRaw(join(host, "sub"), Uint8Array.of(0x61, 0xff, 0x62), "nested\n");
    native(["add", "-A"]);
    native(["commit", "-q", "-m", "nested"]);
    native(["checkout", "-q", "main"]);
    staleStats(host, ["base"]);
    assert.deepEqual(nativeTree(native, "incoming"), ["62617365", "ff"]);
    assert.deepEqual(nativeTree(native, "nested"), ["62617365", "7375622f61ff62"]);

    const branches = [
      { branch: "incoming", shown: "\\xff" },
      { branch: "nested", shown: "sub/a\\xffb" },
    ];
    const refusals = branches.flatMap(({ branch, shown }) =>
      [
        ["checkout", branch],
        ["switch", branch],
        ["checkout", "-b", "copy", branch],
        ["merge", branch],
      ].map((argv) => ({ files: { base: "base\n" }, argv, status: 128, stderr: notUtf8(shown) })),
    );
    for (const refusal of refusals) await expectRefusal(host, refusal);
  });
});

test("merge of a name only a remote-tracking ref holds creates no branch or config", async () => {
  await withNativeRepository(async (host, native) => {
    writeFileSync(join(host, "base"), "base\n");
    native(["add", "base"]);
    native(["commit", "-q", "-m", "base"]);
    native(["checkout", "-q", "-b", "incoming"]);
    mkdirSync(join(host, "sub"));
    writeHostRaw(join(host, "sub"), Uint8Array.of(0x61, 0xff, 0x62), "nested\n");
    native(["add", "-A"]);
    native(["commit", "-q", "-m", "nested"]);
    native(["checkout", "-q", "main"]);
    native(["update-ref", "refs/remotes/origin/incoming", oid(native, ["rev-parse", "incoming"])]);
    native(["branch", "-q", "-D", "incoming"]);

    await expectRefusal(host, {
      files: { base: "base\n" },
      prime: ["status", "--porcelain"],
      argv: ["merge", "incoming"],
      status: 1,
      stderr: "git: merge: incoming - not something we can merge\n",
    });
  });
});

test("a divergent merge refuses a raw name in the merge base before writing objects", async () => {
  await withNativeRepository(async (host, native) => {
    const deep = Array.from({ length: 28 }, () => "z").join("/");
    mkdirSync(join(host, "a"));
    mkdirSync(join(host, deep), { recursive: true });
    writeFileSync(join(host, "a/file1"), "one\n");
    writeFileSync(join(host, "a/file2"), "two\n");
    writeHostRaw(join(host, deep), Uint8Array.of(0x61, 0xff), "raw\n");
    native(["add", "-A"]);
    native(["commit", "-q", "-m", "base"]);
    native(["branch", "incoming"]);
    native(["rm", "-q", "-r", "z"]);
    writeFileSync(join(host, "a/file1"), "one on main\n");
    native(["commit", "-q", "-am", "main"]);
    native(["checkout", "-q", "incoming"]);
    native(["rm", "-q", "-r", "z"]);
    writeFileSync(join(host, "a/file2"), "two on incoming\n");
    native(["commit", "-q", "-am", "incoming"]);
    native(["checkout", "-q", "main"]);
    staleStats(host, ["a/file1", "a/file2"]);

    await expectRefusal(host, {
      files: { "a/file1": "one on main\n", "a/file2": "two\n" },
      argv: ["merge", "incoming"],
      status: 128,
      stderr: notUtf8(`${deep}/a\\xff`),
    });
  });
});

test("stash apply and pop refuse raw names in the saved index or untracked commit", async () => {
  await withNativeRepository(async (host, native) => {
    writeFileSync(join(host, "base"), "base\n");
    native(["add", "base"]);
    native(["commit", "-q", "-m", "base"]);
    const head = oid(native, ["rev-parse", "HEAD"]);
    const tree = (name: string, paths: readonly string[]) => {
      const env = { GIT_INDEX_FILE: join(host, ".git", name) };
      native(["add", "--"].concat(paths), env);
      return oid(native, ["write-tree"], env);
    };
    const commit = (tree: string, parents: readonly string[], message: string) =>
      oid(native, ["commit-tree", tree, "-m", message].concat(parents.flatMap((p) => ["-p", p])));

    mkdirSync(join(host, "dir"));
    writeHostRaw(join(host, "dir"), Uint8Array.of(0x61, 0xff), "raw\n");
    const rawIndex = commit(tree("raw-index", ["base", "dir"]), [head], "index on main");
    const cleanIndex = commit(tree("clean-index", ["base"]), [head], "index on main");
    const untracked = commit(tree("untracked", ["dir"]), [], "untracked files on main");
    writeFileSync(join(host, "base"), "changed\n");
    const work = tree("work", ["base"]);
    const stashes = {
      index: commit(work, [head, rawIndex], "WIP on main"),
      untracked: commit(work, [head, cleanIndex, untracked], "WIP on main"),
    };
    writeFileSync(join(host, "base"), "base\n");
    rmSync(join(host, "dir"), { recursive: true });
    for (const name of ["raw-index", "clean-index", "untracked", "work"])
      rmSync(join(host, ".git", name));
    staleStats(host, ["base"]);

    const cases = [
      {
        stash: stashes.index,
        argv: [
          ["stash", "apply", "--index"],
          ["stash", "pop", "--index"],
        ],
      },
      {
        stash: stashes.untracked,
        argv: [
          ["stash", "apply"],
          ["stash", "pop"],
        ],
      },
    ];
    for (const { stash, argv } of cases) {
      native(["update-ref", "-m", "WIP on main", "--create-reflog", "refs/stash", stash]);
      for (const command of argv)
        await expectRefusal(host, {
          files: { base: "base\n" },
          argv: command,
          status: 128,
          stderr: notUtf8("dir/a\\xff"),
        });
    }
  });
});

test("checkout and switch walk the branch they install when a tag has its name", async () => {
  await withNativeRepository(async (host, native) => {
    commitBase(host, native);
    native(["tag", "incoming"]);
    native(["checkout", "-q", "-b", "incoming"]);
    commitNestedRaw(host, native);
    native(["checkout", "-q", "main"]);
    staleStats(host, ["base"]);

    for (const argv of [
      ["checkout", "incoming"],
      ["switch", "incoming"],
    ])
      await expectRefusal(host, {
        files: { base: "base\n" },
        argv,
        status: 128,
        stderr: notUtf8("sub/a\\xffb"),
      });
  });
});

test("merge installs the current branch, not a tag named like it", async () => {
  await withNativeRepository(async (host, native) => {
    commitBase(host, native);
    native(["checkout", "-q", "-b", "raw"]);
    commitNestedRaw(host, native);
    native(["tag", "main"]);
    native(["checkout", "-q", "main"]);
    native(["branch", "-q", "-D", "raw"]);
    native(["checkout", "-q", "-b", "incoming"]);
    writeFileSync(join(host, "next"), "next\n");
    native(["add", "next"]);
    native(["commit", "-q", "-m", "next"]);
    native(["checkout", "-q", "main"]);
    staleStats(host, ["base"]);
    const tag = oid(native, ["rev-parse", "refs/tags/main"]);
    const incoming = oid(native, ["rev-parse", "incoming"]);

    await withCopy(host, { base: "base\n" }, async (run, runtime) => {
      const merged = await run(["merge", "incoming"]);
      assert.equal(merged.stderr, "");
      assert.equal(merged.status, 0);
      assert.equal(await waffleRef(runtime, "refs/heads/main"), incoming);
      assert.equal(await waffleRef(runtime, "refs/tags/main"), tag);
      assert.equal(await waffleRef(runtime, "HEAD"), incoming);
      assert.equal(
        new TextDecoder().decode((await runtime.filesystem.readFile("/repo/next")) ?? undefined),
        "next\n",
      );
      assert.equal((await run(["status", "--porcelain"])).stdout, "");
    });
  });
});

test("merge fast-forwards to an annotated tag", async () => {
  await withNativeRepository(async (host, native) => {
    commitBase(host, native);
    native(["checkout", "-q", "-b", "incoming"]);
    writeFileSync(join(host, "next"), "next\n");
    native(["add", "next"]);
    native(["commit", "-q", "-m", "next"]);
    native(["checkout", "-q", "main"]);
    native(["tag", "-a", "annotated", "incoming", "-m", "annotated"]);
    staleStats(host, ["base"]);
    const incoming = oid(native, ["rev-parse", "incoming"]);

    await withCopy(host, { base: "base\n" }, async (run, runtime) => {
      const merged = await run(["merge", "annotated"]);
      assert.equal(merged.stderr, "");
      assert.equal(merged.status, 0);
      assert.equal(await waffleRef(runtime, "refs/heads/main"), incoming);
      assert.equal((await run(["status", "--porcelain"])).stdout, "");
    });
  });
});

test("merge --abort names a raw HEAD path the merge removed from the index", async () => {
  await withNativeRepository(async (host, native) => {
    writeFileSync(join(host, "file"), "base\n");
    native(["add", "file"]);
    native(["commit", "-q", "-m", "file"]);
    commitNestedRaw(host, native);
    native(["checkout", "-q", "-b", "incoming"]);
    native(["rm", "-q", "-r", "sub"]);
    writeFileSync(join(host, "file"), "incoming\n");
    native(["commit", "-q", "-am", "incoming"]);
    native(["checkout", "-q", "main"]);
    writeFileSync(join(host, "file"), "main\n");
    native(["commit", "-q", "-am", "main"]);
    assert.throws(() => native(["merge", "-q", "incoming"]));
    const conflicted = readFileSync(join(host, "file"), "utf8");

    await expectRefusal(host, {
      files: { file: conflicted },
      argv: ["merge", "--abort"],
      status: 128,
      stderr: notUtf8("sub/a\\xffb"),
    });
  });
});

test("unstaged diff reads only the index; diff --cached refuses a raw HEAD path", async () => {
  await withNativeRepository(async (host, native) => {
    commitBase(host, native);
    commitNestedRaw(host, native);
    native(["rm", "-q", "-r", "sub"]);

    await withCopy(host, { base: "base\n" }, async (run) => {
      const unstaged = await run(["diff"]);
      assert.equal(unstaged.stderr, "");
      assert.equal(unstaged.status, 0);
    });
    await expectRefusal(host, {
      files: { base: "base\n" },
      argv: ["diff", "--cached"],
      status: 128,
      stderr: notUtf8("sub/a\\xffb"),
    });
  });
});

test("checkout and switch reach a remote's HEAD through its bare name", async () => {
  await withNativeRepository(async (host, native) => {
    commitBase(host, native);
    native(["checkout", "-q", "-b", "release"]);
    writeFileSync(join(host, "next"), "next\n");
    native(["add", "next"]);
    native(["commit", "-q", "-m", "next"]);
    native(["checkout", "-q", "main"]);
    native(["update-ref", "refs/remotes/origin/release", "release"]);
    native(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/release"]);
    staleStats(host, ["base"]);
    const release = oid(native, ["rev-parse", "release"]);

    const cases = [
      { argv: ["checkout", "origin"], branch: undefined },
      { argv: ["checkout", "-b", "fresh", "origin"], branch: "refs/heads/fresh" },
      { argv: ["switch", "-c", "fresh", "origin"], branch: "refs/heads/fresh" },
    ];
    for (const { argv, branch } of cases)
      await withCopy(host, { base: "base\n" }, async (run, runtime) => {
        const result = await run(argv);
        const label = argv.join(" ");
        assert.equal(result.stderr, "", label);
        assert.equal(result.status, 0, label);
        assert.equal(await waffleRef(runtime, "HEAD"), release, label);
        if (branch) assert.equal(await waffleRef(runtime, branch), release, label);
        assert.equal((await run(["status", "--porcelain"])).stdout, "", label);
      });
  });
});

test("status, commit, add, diff and stash refuse an index entry whose name is not valid UTF-8", async () => {
  await withNativeRepository(async (host, native) => {
    mkdirSync(join(host, "dir"));
    writeHostRaw(join(host, "dir"), Uint8Array.of(0x61, 0xff), "raw\n");
    native(["add", "-A"]);

    const commands = [
      ["status", "--porcelain"],
      ["commit", "-m", "raw"],
      ["add", "ordinary"],
      ["diff", "--cached"],
      ["stash", "-u"],
    ];
    for (const argv of commands)
      await expectRefusal(host, {
        files: { ordinary: "ordinary\n" },
        argv,
        status: 128,
        stderr: notUtf8("dir/a\\xff"),
      });
  });
});

test("a native branch with a literal U+FFFD, a leading BOM and plain names checks out and commits", async () => {
  await withNativeRepository(async (host, native) => {
    writeFileSync(join(host, "base"), "base\n");
    native(["add", "base"]);
    native(["commit", "-q", "-m", "base"]);
    native(["checkout", "-q", "-b", "incoming"]);
    mkdirSync(join(host, "sub"));
    for (const name of ["\uFFFD", "\uFEFFname", "name", "sub/\uFFFD"])
      writeFileSync(join(host, name), `${name}\n`);
    native(["add", "-A"]);
    native(["commit", "-q", "-m", "names"]);
    native(["checkout", "-q", "main"]);
    const names = ["base", "\uFFFD", "\uFEFFname", "name", "sub/\uFFFD"];
    assert.deepEqual(nativeTree(native, "incoming"), names.map(hex).toSorted());

    await withRepository(async (runtime) => {
      await importTree(runtime, join(host, ".git"), "/repo/.git");
      await runtime.filesystem.writeFile("/repo/base", "base\n");
      const run = command(runtime);
      assert.equal((await run(["checkout", "incoming"])).status, 0);
      assert.equal((await run(["status", "--porcelain"])).stdout, "");
      for (const name of names)
        assert.equal(
          new TextDecoder("utf-8", { ignoreBOM: true }).decode(
            (await runtime.filesystem.readFile(`/repo/${name}`)) ?? undefined,
          ),
          `${name}\n`,
        );
      await runtime.filesystem.writeFile("/repo/\uFFFD", "changed\n");
      await runtime.filesystem.writeFile("/repo/\uFEFFname", "changed\n");
      assert.equal((await run(["add", "-A"])).status, 0);
      assert.equal((await run(["commit", "-m", "changed"])).status, 0);
      rmSync(join(host, ".git"), { recursive: true });
      await exportTree(runtime, "/repo/.git", join(host, ".git"));
    });
    assert.deepEqual(nativeTree(native, "incoming"), names.map(hex).toSorted());
    assert.equal(native(["rev-list", "--count", "incoming"]).toString(), "3\n");
    native(["fsck", "--strict"]);
  });
});

/** Every file below a host directory, keyed by its raw name bytes, with its bytes. */
function hostSnapshot(directory: Buffer, result = new Map<string, string>()) {
  for (const name of readdirSync(directory, { encoding: "buffer" })) {
    const path = Buffer.concat([directory, Buffer.from("/"), name]);
    if (statSync(path).isDirectory()) hostSnapshot(path, result);
    else result.set(path.toString("hex"), readFileSync(path).toString("hex"));
  }
  return result;
}

/** Run the host CLI's backend in process, and the bundled CLI on Bun, on two copies. */
function hostRuns(host: string) {
  return [
    async (argv: readonly string[]) =>
      captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
        argv,
        cwd: host,
        env: environment,
      }),
    async (argv: readonly string[]) => {
      const cli = resolve(import.meta.dirname, "../dist/git-cli.js");
      const result = spawnSync("bun", [cli].concat(argv), {
        cwd: host,
        env: { ...environment, PATH: process.env.PATH ?? "/usr/bin:/bin" },
        encoding: "utf8",
      });
      if (result.error) throw result.error;
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    },
  ];
}

test("the host CLI refuses a raw worktree name instead of staging a U+FFFD twin", async () => {
  // Each recipe writes its files into a native repository and lists the commands to run.
  const recipes = [
    {
      write(host: string) {
        writeHostRaw(host, Uint8Array.of(0x61, 0xff), "raw\n");
        writeFileSync(join(host, "a\uFFFD"), "replacement\n");
      },
      shown: "a\\xff",
      commands: [["add", "-A"], ["status", "--porcelain"], ["add", "."]],
    },
    {
      write(host: string) {
        mkdirSync(join(host, "sub"));
        writeHostRaw(join(host, "sub"), Uint8Array.of(0x62, 0xc3, 0x28), "nested\n");
      },
      shown: "sub/b\\xc3(",
      commands: [["add", "sub"], ["add", "-A"]],
    },
  ];
  for (const recipe of recipes)
    await withNativeRepository(async (host, native) => {
      commitBase(host, native);
      recipe.write(host);
      const before = hostSnapshot(Buffer.from(host));
      for (const [index, run] of hostRuns(host).entries())
        for (const argv of recipe.commands) {
          const label = `${index ? "bundled" : "backend"}: git ${argv.join(" ")}`;
          const result = await run(argv);
          assert.equal(result.stderr, notUtf8(`${host}/${recipe.shown}`), label);
          assert.equal(result.status, 128, label);
          assert.deepEqual(hostSnapshot(Buffer.from(host)), before, label);
        }
    });
});

test("the host CLI stages literal U+FFFD and BOM names under their own bytes", async () => {
  await withNativeRepository(async (host, native) => {
    commitBase(host, native);
    mkdirSync(join(host, "sub"));
    const names = ["\uFFFD", "\uFEFFname", "name", "sub/\uFFFD"];
    for (const name of names) writeFileSync(join(host, name), `${name}\n`);
    const [run] = hostRuns(host);
    assert.equal((await run!(["add", "-A"])).status, 0);
    assert.equal((await run!(["commit", "-m", "names"])).status, 0);
    assert.deepEqual(nativeTree(native, "HEAD"), names.concat("base").map(hex).toSorted());
    assert.equal(native(["status", "--porcelain"]).toString(), "");
    native(["fsck", "--strict"]);
  });
});

/** Build a native fixture, then require each command, through both host runners, to refuse
 * the raw name with exit 128 and leave every byte of the repository, `.git` included, as is. */
async function expectHostRefusals(
  build: (host: string, native: Native) => void,
  shown: string,
  commands: readonly (readonly string[])[],
) {
  await withNativeRepository(async (host, native) => {
    build(host, native);
    const before = hostSnapshot(Buffer.from(host));
    for (const [index, run] of hostRuns(host).entries())
      for (const argv of commands) {
        const label = `${index ? "bundled" : "backend"}: git ${argv.join(" ")}`;
        const result = await run(argv);
        assert.equal(result.stderr, notUtf8(`${host}/${shown}`), label);
        assert.equal(result.status, 128, label);
        assert.deepEqual(hostSnapshot(Buffer.from(host)), before, label);
      }
  });
}

/** `main` ignores `ignored`; `other` adds `o`, and with `tracksIgnored`, `ignored/keep` too.
 * The worktree holds `ignored/nested/raw\xff`, and stale stats make `clean` refresh the index. */
function ignoredFixture(tracksIgnored: boolean) {
  return (host: string, native: Native) => {
    writeFileSync(join(host, ".gitignore"), "ignored\n");
    native(["add", ".gitignore"]);
    commitBase(host, native);
    native(["checkout", "-q", "-b", "other"]);
    writeFileSync(join(host, "o"), "o\n");
    if (tracksIgnored) {
      mkdirSync(join(host, "ignored"));
      writeFileSync(join(host, "ignored/keep"), "keep\n");
    }
    native(["add", "-f", "-A"]);
    native(["commit", "-q", "-m", "other"]);
    native(["checkout", "-q", "main"]);
    mkdirSync(join(host, "ignored/nested"), { recursive: true });
    writeHostRaw(join(host, "ignored/nested"), Uint8Array.of(0x72, 0x61, 0x77, 0xff), "raw\n");
    staleStats(host, ["base", ".gitignore"]);
  };
}

test("the host CLI refuses before any write when the target lists an ignored raw name", async () => {
  await expectHostRefusals(ignoredFixture(true), "ignored/nested/raw\\xff", [
    ["checkout", "other"],
    ["switch", "other"],
    ["checkout", "-b", "fresh", "other"],
    ["merge", "other"],
  ]);
});

test("checkout, merge and stash leave an ignored raw name they do not need alone", async () => {
  const raw = Buffer.concat([Buffer.from("ignored/nested/raw"), Buffer.of(0xff)]);
  for (const argv of [["checkout", "other"], ["merge", "other"], ["stash", "push"]])
    for (const index of [0, 1])
      await withNativeRepository(async (host, native) => {
        ignoredFixture(false)(host, native);
        writeFileSync(join(host, "base"), "changed\n");
        if (argv[0] !== "stash") native(["checkout", "-q", "--", "base"]);
        const label = `${index ? "bundled" : "backend"}: git ${argv.join(" ")}`;
        const result = await hostRuns(host)[index]!(argv);
        assert.equal(result.stderr, "", label);
        assert.equal(result.status, 0, label);
        assert.equal(readFileSync(Buffer.concat([Buffer.from(`${host}/`), raw])).toString(), "raw\n");
      });
});

test("the host CLI refuses a raw ref name instead of listing no refs", async () => {
  await expectHostRefusals(
    (host, native) => {
      commitBase(host, native);
      native(["checkout", "-q", "-b", "topic"]);
      writeFileSync(join(host, "t"), "t\n");
      native(["add", "t"]);
      native(["commit", "-q", "-m", "topic"]);
      native(["checkout", "-q", "main"]);
      native(["tag", "topic", "main"]);
      writeHostRaw(join(host, ".git/refs/heads"), Uint8Array.of(0x72, 0x61, 0x77, 0xff), oid(native, ["rev-parse", "HEAD"]));
      staleStats(host, ["base"]);
    },
    ".git/refs/heads/raw\\xff",
    [
      ["branch"],
      ["checkout", "topic"],
      ["switch", "topic"],
      ["merge", "topic"],
      ["status"],
      ["checkout", "HEAD"],
      ["checkout", "@"],
      ["rev-parse", "--verify", "HEAD"],
    ],
  );
});

/**
 * A packed name that is not valid UTF-8 is refused like a loose one. Upstream read packed-refs
 * as lossy UTF-8, so deleting another packed branch wrote the name back with U+FFFD.
 */
test("the host CLI refuses a raw packed ref name before it lists or rewrites packed-refs", async () => {
  await expectHostRefusals(
    (host, native) => {
      commitBase(host, native);
      native(["branch", "topic"]);
      native(["branch", "other"]);
      native(["pack-refs", "--all"]);
      const line = Buffer.concat([
        Buffer.from(`${oid(native, ["rev-parse", "HEAD"])} refs/heads/raw`),
        Buffer.of(0xff, 0x0a),
      ]);
      appendFileSync(join(host, ".git/packed-refs"), line);
      staleStats(host, ["base"]);
    },
    ".git/packed-refs: refs/heads/raw\\xff",
    [
      ["branch"],
      ["branch", "-D", "other"],
      ["branch", "fresh"],
      ["checkout", "topic"],
      ["switch", "topic"],
      ["merge", "topic"],
      ["status"],
      ["rev-parse", "--verify", "HEAD"],
    ],
  );
});

test("checkout HEAD on an unborn branch refuses a raw ref name before it reports no match", async () => {
  await expectHostRefusals(
    (host, native) => {
      commitBase(host, native);
      writeHostRaw(join(host, ".git/refs/heads"), Uint8Array.of(0x72, 0x61, 0x77, 0xff), oid(native, ["rev-parse", "HEAD"]));
      native(["symbolic-ref", "HEAD", "refs/heads/unborn"]);
    },
    ".git/refs/heads/raw\\xff",
    [
      ["checkout", "HEAD"],
      ["checkout", "@"],
    ],
  );
});

/**
 * Every commit and tree the commands walk is loose, but the blob `other` installs as `o`, and
 * the commit `side` that `MERGE_HEAD` names, are only in a pack, so upstream lists the pack
 * directory late: after checkout has removed `base`, after `-b` has written the branch, after a
 * fast-forward has moved `main`, after commit has written its tree, or after stash has saved
 * the changed `base`. The pack directory is a symlink, and it also holds a raw name.
 */
function packFixture(merging: boolean) {
  return (host: string, native: Native) => {
    commitBase(host, native);
    native(["checkout", "-q", "-b", "other"]);
    native(["rm", "-q", "base"]);
    writeFileSync(join(host, "o"), "kept\n");
    native(["add", "o"]);
    native(["commit", "-q", "-m", "other"]);
    native(["checkout", "-q", "-b", "side", "main"]);
    writeFileSync(join(host, "s"), "s\n");
    native(["add", "s"]);
    native(["commit", "-q", "-m", "side"]);
    native(["checkout", "-q", "main"]);
    const packed = `${oid(native, ["rev-parse", "other:o"])}\n${oid(native, ["rev-parse", "side"])}\n`;
    execFileSync("git", ["-C", host, "pack-objects", "-q", ".git/objects/pack/pack"], {
      input: packed,
    });
    native(["prune-packed"]);
    const packs = join(host, "..", "packs");
    renameSync(join(host, ".git/objects/pack"), packs);
    symlinkSync(packs, join(host, ".git/objects/pack"));
    writeHostRaw(packs, Uint8Array.of(0x72, 0x61, 0x77, 0xff), "raw\n");
    if (merging) {
      writeFileSync(join(host, ".git/MERGE_HEAD"), `${oid(native, ["rev-parse", "side"])}\n`);
      writeFileSync(join(host, "n"), "new\n");
      native(["add", "n"]);
    } else writeFileSync(join(host, "base"), "changed\n");
    staleStats(host, ["base"]);
  };
}

test("the host CLI refuses a raw name beside the packs before any write", async () => {
  const shown = ".git/objects/pack/raw\\xff";
  await expectHostRefusals(packFixture(false), shown, [
    ["checkout", "other"],
    ["checkout", "-b", "fresh", "other"],
    ["merge", "other"],
    ["stash", "push"],
  ]);
  await expectHostRefusals(packFixture(true), shown, [["commit", "-m", "merged"]]);
});

/**
 * The review's fixture: `base` changes on `other`, `main` has moved on, `ahead` is one commit
 * past `main`, a stash holds a change to `base`, and `base` and `.git/index` carry stale stats,
 * so any walk that hashes `base` would rewrite the index. `untracked/nested/raw\xff` is listed
 * only by the clean-tree scan.
 */
function staleBaseFixture(host: string, native: Native) {
  commitBase(host, native);
  native(["checkout", "-q", "-b", "other"]);
  writeFileSync(join(host, "base"), "other\n");
  native(["commit", "-q", "-am", "other"]);
  native(["checkout", "-q", "main"]);
  writeFileSync(join(host, "m"), "m\n");
  native(["add", "m"]);
  native(["commit", "-q", "-m", "m"]);
  native(["checkout", "-q", "-b", "ahead"]);
  writeFileSync(join(host, "a"), "a\n");
  native(["add", "a"]);
  native(["commit", "-q", "-m", "ahead"]);
  native(["checkout", "-q", "main"]);
  writeFileSync(join(host, "base"), "stashed\n");
  native(["stash", "push", "-q"]);
  mkdirSync(join(host, "untracked/nested"), { recursive: true });
  writeHostRaw(join(host, "untracked/nested"), Uint8Array.of(0x72, 0x61, 0x77, 0xff), "raw\n");
  staleStats(host, ["base", "m"]);
}

test("a stale index is not refreshed before the clean-tree scan refuses a raw name", async () => {
  await expectHostRefusals(staleBaseFixture, "untracked/nested/raw\\xff", [
    ["checkout", "other"],
    ["switch", "other"],
    ["checkout", "-b", "fresh", "other"],
    ["merge", "ahead"],
    ["merge", "other"],
    ["stash", "apply"],
    ["stash", "pop"],
  ]);
});

test("the pack preflight lists the pack directory once, as upstream does", async () => {
  for (const index of [0, 1])
    await withNativeRepository(async (host, native) => {
      commitBase(host, native);
      native(["repack", "-a", "-d", "-q"]);
      symlinkSync(".", join(host, ".git/objects/pack/loop"));
      const result = await hostRuns(host)[index]!(["status", "--porcelain"]);
      assert.deepEqual(result, { status: 0, stdout: "", stderr: "" });
    });
});

/**
 * An initialized submodule at `sub` holding the untracked raw name `sub/<path>`, beside a
 * branch `other` that adds `o`. A submodule's work tree is not the superproject's to walk.
 */
function submoduleFixture(path: string) {
  return (host: string, native: Native) => {
    const source = join(host, "../source");
    execFileSync("git", ["init", "-q", "-b", "main", source]);
    writeFileSync(join(source, "s"), "s\n");
    execFileSync("git", ["-C", source, "add", "s"]);
    execFileSync("git", ["-C", source, "commit", "-q", "-m", "s"], { env: { ...process.env, ...environment } });
    commitBase(host, native);
    native(["-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "sub"]);
    native(["commit", "-q", "-m", "sub"]);
    native(["checkout", "-q", "-b", "other"]);
    writeFileSync(join(host, "o"), "o\n");
    native(["add", "o"]);
    native(["commit", "-q", "-m", "other"]);
    native(["checkout", "-q", "main"]);
    const directory = join(host, "sub", path, "..");
    mkdirSync(directory, { recursive: true });
    writeHostRaw(directory, Buffer.concat([Buffer.from(path.split("/").at(-1)!), raw]), "raw\n");
  };
}

test("checkout, merge and stash leave a submodule's work tree alone, as native Git does", async () => {
  const name = Buffer.concat([Buffer.from("sub/nested/raw"), raw]);
  for (const argv of [["checkout", "other"], ["merge", "other"], ["stash", "push"]])
    for (const index of [0, 1])
      await withNativeRepository(async (host, native) => {
        submoduleFixture("nested/raw")(host, native);
        if (argv[0] === "stash") writeFileSync(join(host, "base"), "changed\n");
        const twin = `${host}-native`;
        // Bun's cpSync cannot copy a raw name.
        execFileSync("cp", ["-a", host, twin]);
        try {
          execFileSync("git", argv, {
            cwd: twin,
            env: { ...process.env, ...environment },
            stdio: "pipe",
          });
          const label = `${index ? "bundled" : "backend"}: git ${argv.join(" ")}`;
          const result = await hostRuns(host)[index]!(argv);
          assert.equal(result.stderr, "", label);
          assert.equal(result.status, 0, label);
          const read = (cwd: string, args: readonly string[]) =>
            execFileSync("git", args, { cwd, encoding: "utf8" });
          for (const args of [
            ["status", "--porcelain", "--untracked-files=all"],
            ["for-each-ref", "--format=%(refname) %(tree)"],
            ["symbolic-ref", "HEAD"],
            ["ls-files", "--stage"],
          ])
            assert.equal(read(host, args), read(twin, args), `${label}: git ${args.join(" ")}`);
          assert.equal(readFileSync(Buffer.concat([Buffer.from(`${host}/`), name])).toString(), "raw\n");
        } finally {
          rmSync(twin, { recursive: true, force: true });
        }
      });
});

test("a raw name at the top of a submodule's work tree is refused before any write", async () => {
  await expectHostRefusals(
    (host, native) => {
      submoduleFixture("raw")(host, native);
      writeFileSync(join(host, "base"), "changed\n");
    },
    "sub/raw\\xff",
    [["stash", "push"], ["status", "--porcelain"]],
  );
  await expectHostRefusals(submoduleFixture("raw"), "sub/raw\\xff", [
    ["checkout", "other"],
    ["merge", "other"],
  ]);
});
