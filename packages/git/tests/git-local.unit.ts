import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test, type TestContext } from "node:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as git from "#isomorphic-git";
import fixture from "../scripts/owned-fixtures/git-local.json" with { type: "json" };
import { runGit } from "../src/git-command";
import { heldFiles } from "../src/git-index";
import { removeHeldFiles } from "../src/signals";
import { nodeGitFilesystem as filesystem } from "../src/node-filesystem";
import { gitSnapshot } from "./helpers/git-snapshot";
import { captureGit } from "./helpers/git-output";
import type { GitFilesystem, GitStat } from "../src/git-types";

const commitEnvironment = {
  ...fixture.provenance.environment,
  GIT_AUTHOR_NAME: "Release check",
  GIT_AUTHOR_EMAIL: "release@example.invalid",
  GIT_COMMITTER_NAME: "Release check",
  GIT_COMMITTER_EMAIL: "release@example.invalid",
};

function nativeCommitCommand(root: string, env: Record<string, string>, argv: readonly string[]) {
  const result = spawnSync("git", argv, { cwd: root, env, encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

async function datedCommit(context: TestContext, date: string, engine: "waffle" | "native") {
  const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-date-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = { ...commitEnvironment, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  const command = async (argv: readonly string[]) => {
    if (engine === "native") return nativeCommitCommand(root, env, argv);
    const result = await captureGit((invocation) => runGit(filesystem, invocation), {
      argv,
      cwd: root,
      env,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  await command(["init", "-b", "main"]);
  await fs.writeFile(`${root}/story`, "base\n", { mode: 0o644 });
  await command(["add", "story"]);
  await command(["commit", "-m", "base"]);
  return {
    oid: nativeCommitCommand(root, env, ["rev-parse", "HEAD"]).trim(),
    raw: nativeCommitCommand(root, env, ["cat-file", "commit", "HEAD"]),
  };
}

for (const date of [
  "1700000000 +0000",
  "1700000000 -0000",
  "2023-11-14T22:13:20+00:00",
  "2023-11-14T22:13:20-00:00",
  "1700000000 +0530",
  "1700000000 -0330",
  "2023-11-15T03:43:20+05:30",
  "2023-11-14T18:43:20-03:30",
]) {
  test(`commit object and hash match native Git for date ${date}`, async (context) => {
    const actual = await datedCommit(context, date, "waffle");
    const expected = await datedCommit(context, date, "native");
    assert.deepEqual(actual, expected);
    assert.match(actual.raw, /^tree 21fdc48c88dd1bcdbd0e939d175bf12a1ea66f0a$/m);
    if (date === "1700000000 +0000")
      assert.equal(actual.oid, "d2fc16831e3dc84847f2ee35fbbc3404a682a668");
  });
}

for (const kind of ["AUTHOR", "COMMITTER"]) {
  test(`invalid ${kind.toLowerCase()} date fails without creating a commit`, async (context) => {
    const { root, ok } = await repository(context);
    await ok("init");
    await fs.writeFile(`${root}/story`, "base\n");
    await ok("add", "story");
    for (const date of ["not-a-date", "2023-99-14T22:13:20+00:00"]) {
      const env = { ...commitEnvironment, [`GIT_${kind}_DATE`]: date };
      const result = await captureGit((invocation) => runGit(filesystem, invocation), {
        argv: ["commit", "-m", "base"],
        cwd: root,
        env,
      });
      assert.equal(result.status, 128);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, `git: invalid date '${date}'\n`);
      await assert.rejects(fs.readFile(`${root}/.git/refs/heads/main`), { code: "ENOENT" });
      assert.equal((await ok("status")).stdout, "A  story\n");
    }
  });
}

async function repository(context: TestContext) {
  const root = await fs.mkdtemp(join(tmpdir(), "bash-web-git-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const command = async (argv: readonly string[]) => {
    return captureGit((invocation) => runGit(filesystem, invocation), {
      argv,
      cwd: root,
      env: fixture.provenance.environment,
    });
  };
  const ok = async (...argv: string[]) => {
    const result = await command(argv);
    assert.equal(result.status, 0, result.stderr);
    return result;
  };
  return { root, command, ok };
}

for (const example of fixture.cases) {
  test(`native filesystem replay: ${example.id}`, async (context) => {
    const { root, command } = await repository(context);
    for (const [index, step] of example.steps.entries()) {
      const label = `${example.id} step ${index}: ${JSON.stringify(step.action)}`;
      await replayStep(root, command, step, label);
      assert.deepEqual(await gitSnapshot(filesystem, root, step.state.history), step.state, label);
    }
    const oid = await git.resolveRef({ fs: filesystem, dir: root, ref: "HEAD" });
    assert.match(oid, /^[a-f0-9]{40}$/);
  });
}

async function replayStep(
  root: string,
  command: Awaited<ReturnType<typeof repository>>["command"],
  step: (typeof fixture.cases)[number]["steps"][number],
  label: string,
) {
  if (step.action.kind === "write") {
    assert.ok(step.action.path !== undefined);
    await fs.mkdir(dirname(join(root, step.action.path)), { recursive: true });
    await fs.writeFile(join(root, step.action.path), step.action.text ?? "");
    return;
  }
  if (step.action.kind === "remove") {
    assert.ok(step.action.path !== undefined);
    return fs.unlink(join(root, step.action.path));
  }
  assert.ok(step.action.argv);
  assert.ok(step.expected);
  const result = await command(step.action.argv);
  assert.equal(result.status, step.expected.status, `${label}: ${result.stderr}`);
  if (step.expected.stdout !== null)
    assert.equal(normalize(result.stdout), step.expected.stdout, label);
  if (step.expected.stderr !== null) assert.equal(result.stderr, step.expected.stderr, label);
}

function normalize(value: string) {
  return value.replace(/^index [0-9a-f]+\.\.[0-9a-f]+/gm, "index <old>..<new>");
}

test("tracked stash preserves staged and unstaged content and rejects dirty apply", async (context) => {
  const { root, command, ok } = await repository(context);
  await ok("init");
  await fs.writeFile(`${root}/story`, "base\n");
  await ok("add", "story");
  await ok("commit", "-m", "base");
  await fs.writeFile(`${root}/story`, "stage\n");
  await ok("add", "story");
  await fs.writeFile(`${root}/story`, "stage\nwork\n");
  await ok("stash", "push", "-m", "shelved");
  assert.equal(await fs.readFile(`${root}/story`, "utf8"), "base\n");
  assert.equal((await ok("status", "--porcelain")).stdout, "");
  await fs.writeFile(`${root}/story`, "do not overwrite\n");
  // Native's merge refuses local changes it would overwrite with exit 128.
  assert.equal((await command(["stash", "apply"])).status, 128);
  assert.equal(await fs.readFile(`${root}/story`, "utf8"), "do not overwrite\n");
  await fs.writeFile(`${root}/story`, "base\n");
  await ok("stash", "pop", "--index");
  assert.equal(await fs.readFile(`${root}/story`, "utf8"), "stage\nwork\n");
  assert.equal((await ok("status", "--porcelain")).stdout, "MM story\n");
  assert.equal((await ok("stash", "list")).stdout, "");
});

// Node's stack holds fewer call arguments than Bun's, so a hunk this long once overflowed here only.
test("stash pop --index checks a 150,000-line hunk against the index", async (context) => {
  const { root, command, ok } = await repository(context);
  const numbered = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => `${from + at}\n`);
  const base = numbered(1, 20);
  await ok("init");
  await fs.writeFile(`${root}/f`, base.join(""));
  await ok("add", "f");
  await ok("commit", "-m", "base");
  const inserted = Array.from({ length: 150_000 }, (_, at) => `n${at}\n`);
  await fs.writeFile(`${root}/f`, base.slice(0, 10).concat(inserted, base.slice(10)).join(""));
  await ok("add", "f");
  await ok("stash", "push");
  const staged = base.with(17, "eighteen\n").join("");
  await fs.writeFile(`${root}/f`, staged);
  await ok("add", "f");
  const result = await command(["stash", "pop", "--index"]);
  // The patch applies over the staged edit, so the pop goes on to native's merge refusal.
  assert.equal(result.stderr, "error: Your local changes to the following files would be overwritten by merge:\n  f\nIndex was not unstashed.\n");
  assert.equal(result.status, 128);
  assert.equal(await fs.readFile(`${root}/f`, "utf8"), staged);
  assert.equal((await ok("stash", "list")).stdout.split("\n").length, 2);
});

test("unsupported remote and stash flags preserve repository files", async (context) => {
  const { root, command } = await repository(context);
  await command(["init"]);
  const before = await fs.readFile(`${root}/.git/HEAD`, "utf8");
  assert.equal((await command(["clone", "https://example.invalid/repo"])).status, 129);
  assert.equal((await command(["stash", "push", "--all"])).status, 129);
  assert.equal(await fs.readFile(`${root}/.git/HEAD`, "utf8"), before);
});

test("same-sized edits with subsecond timestamps are never reported clean", async (context) => {
  const { root, command } = await repository(context);
  assert.equal((await command(["init"])).status, 0);
  await fs.writeFile(`${root}/story`, "first\n");
  await fs.utimes(`${root}/story`, 1000000000.1, 1000000000.1);
  assert.equal((await command(["add", "story"])).status, 0);
  assert.equal((await command(["commit", "-m", "base"])).status, 0);
  await fs.writeFile(`${root}/story`, "other\n");
  await fs.utimes(`${root}/story`, 1000000000.2, 1000000000.2);
  const result = await command(["status", "--porcelain"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, " M story\n");
});

/** Run the local backend on `filesystem`, which may wrap the host's. */
function commandOn(root: string, filesystem: GitFilesystem) {
  return async (...argv: string[]) => {
    const result = await captureGit((invocation) => runGit(filesystem, invocation), {
      argv,
      cwd: root,
      env: fixture.provenance.environment,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
}

/**
 * The host filesystem on a coarse clock that only the test advances: every file reports the
 * tick at which it was last written as its mtime and ctime, as on a filesystem whose
 * timestamps cannot tell apart writes within one tick.
 */
function coarseClock(start: number) {
  let now = start;
  const written = new Map<string, number>();
  const at = (stat: GitStat, path: string): GitStat => {
    const time = written.get(resolve(path)) ?? start;
    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
      mtimeMs: time,
      ctimeMs: time,
      mtime: new Date(time),
      ctime: new Date(time),
    });
  };
  const { promises } = filesystem;
  const fs: GitFilesystem = {
    promises: {
      ...promises,
      stat: async (path) => at(await promises.stat(path), path),
      lstat: async (path) => at(await promises.lstat(path), path),
      writeFile: async (path, data) => {
        await promises.writeFile(path, data);
        written.set(resolve(path), now);
      },
    },
  };
  return {
    fs,
    tick: () => {
      now += 1000;
    },
    write: (path: string, text: string) => fs.promises.writeFile(path, text),
  };
}

test("an edit that keeps every stat is found while the index is as new as the entry", async (context) => {
  const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-racy-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  // Long before now, so no wall-clock window covers it: only the index's own mtime does.
  const clock = coarseClock(1_000_000_000_000);
  const git = commandOn(root, clock.fs);
  await git("init");
  await clock.write(`${root}/story`, "first\n");
  await git("add", "story");
  await git("commit", "-m", "base");
  assert.equal(await git("status", "--porcelain"), "");
  await clock.write(`${root}/story`, "other\n");
  assert.equal(await git("status", "--porcelain"), " M story\n");
  assert.equal(await git("diff", "--name-only"), "story\n");
});

/** Review round 1's repro: `foo` and `bar` are committed in one tick, and `foo` is rewritten
 * with the same size before that tick ends. A later index write must not make `foo` clean. */
for (const [name, rewrite] of [
  ["a status refresh", ["status", "--porcelain"]],
  ["staging another file", ["add", "bar"]],
] as const)
  test(`${name} that rewrites the index keeps a racily dirty entry dirty`, async (context) => {
    const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-racy-"));
    context.after(() => fs.rm(root, { recursive: true, force: true }));
    const clock = coarseClock(1_000_000_000_000);
    const git = commandOn(root, clock.fs);
    await git("init");
    await clock.write(`${root}/foo`, "foo one\n");
    await clock.write(`${root}/bar`, "bar one\n");
    await git("add", "foo", "bar");
    await git("commit", "-m", "base");
    await clock.write(`${root}/foo`, "foo two\n");
    clock.tick();
    await git(...rewrite);
    assert.equal(await git("status", "--porcelain"), " M foo\n");
    assert.equal(await git("status", "--porcelain"), " M foo\n");
    assert.equal(await git("diff", "--name-only"), "foo\n");
    await git("stash", "push");
    assert.equal(await fs.readFile(`${root}/foo`, "utf8"), "foo one\n");
    await git("stash", "pop");
    assert.equal(await fs.readFile(`${root}/foo`, "utf8"), "foo two\n");
  });

/** Every other index-writing command, run on an index whose racy window still covers a same-size
 * edit to `foo`. `side` changes only `bar`, and one stash entry changes `bar`. The commands that
 * need a clean tree find the edit and refuse (exit 1) before they write. `commit`, and the stash
 * apply, which like native checks only the paths the stash changes, write and keep `foo` dirty.
 * None loses the edit. */
for (const [argv, status] of [
  [["checkout", "side"], 1],
  [["switch", "side"], 1],
  [["merge", "side"], 1],
  [["merge", "--no-ff", "side"], 1],
  [["stash", "apply"], 0],
  [["stash", "pop"], 0],
  [["commit", "--allow-empty", "-m", "empty"], 0],
] as const)
  test(`git ${argv.join(" ")} keeps a racily dirty entry dirty or refuses`, async (context) => {
    const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-racy-"));
    context.after(() => fs.rm(root, { recursive: true, force: true }));
    const clock = coarseClock(1_000_000_000_000);
    const git = commandOn(root, clock.fs);
    await git("init");
    await clock.write(`${root}/foo`, "foo one\n");
    await clock.write(`${root}/bar`, "bar one\n");
    await git("add", "foo", "bar");
    await git("commit", "-m", "base");
    await git("checkout", "-b", "side");
    await clock.write(`${root}/bar`, "bar side\n");
    await git("add", "bar");
    await git("commit", "-m", "side");
    await git("checkout", "main");
    await clock.write(`${root}/bar`, "bar stash\n");
    await git("stash", "push");
    await clock.write(`${root}/foo`, "foo two\n");
    clock.tick();
    const result = await captureGit((invocation) => runGit(clock.fs, invocation), {
      argv,
      cwd: root,
      env: fixture.provenance.environment,
    });
    assert.equal(result.status, status, result.stderr);
    if (status === 1) assert.equal(result.stderr, "git: local changes would be overwritten\n");
    assert.equal(await fs.readFile(`${root}/foo`, "utf8"), "foo two\n");
    assert.match(await git("status", "--porcelain"), /^ M foo$/m);
    assert.match(await git("status", "--porcelain"), /^ M foo$/m);
  });

/** Review round 2's repro: a file truncated to nothing in the tick it was written is smudged to
 * size 0 by the next index write, so only a content check, as native's, shows it changed. */
test("a same-tick truncation stays dirty once the index is rewritten, and checkout refuses it", async (context) => {
  const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-racy-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const clock = coarseClock(1_000_000_000_000);
  const git = commandOn(root, clock.fs);
  await git("init");
  await clock.write(`${root}/foo`, "foo one\n");
  await clock.write(`${root}/bar`, "bar one\n");
  await git("add", "foo", "bar");
  await git("commit", "-m", "base");
  const base = (await git("rev-parse", "HEAD")).trim();
  await git("checkout", "-b", "side");
  await clock.write(`${root}/foo`, "foo side\n");
  await git("add", "foo");
  await git("commit", "-m", "side");
  await git("checkout", "-b", "work", base);
  await clock.write(`${root}/foo`, "");
  clock.tick();
  assert.equal(await git("status", "--porcelain"), " M foo\n");
  assert.equal(await git("status", "--porcelain"), " M foo\n");
  const checkout = await captureGit((invocation) => runGit(clock.fs, invocation), {
    argv: ["checkout", "side"],
    cwd: root,
    env: fixture.provenance.environment,
  });
  assert.equal(checkout.status, 1, checkout.stderr);
  assert.equal(await fs.readFile(`${root}/foo`, "utf8"), "");
});

/** Review round 2's repro: `stash push` saves a racily dirty file, then must reset it to HEAD.
 * The stash runs a tick later, so restoring the index bytes gives the index a newer mtime and
 * ends the entry's racy window; the reset must not trust its stats. */
test("stash push resets a racily dirty file it saved", async (context) => {
  const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-racy-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const clock = coarseClock(1_000_000_000_000);
  const git = commandOn(root, clock.fs);
  await git("init");
  await clock.write(`${root}/foo`, "foo one\n");
  await git("add", "foo");
  await git("commit", "-m", "base");
  await clock.write(`${root}/foo`, "foo two\n");
  clock.tick();
  await git("stash", "push");
  assert.equal(await fs.readFile(`${root}/foo`, "utf8"), "foo one\n");
  assert.equal(await git("status", "--porcelain"), "");
  await git("stash", "pop");
  assert.equal(await fs.readFile(`${root}/foo`, "utf8"), "foo two\n");
  assert.equal(await git("status", "--porcelain"), " M foo\n");
});

/**
 * A stash push that fails partway must leave the racily dirty file dirty: had it rewritten the
 * index, the newer index mtime would let status and a retried push trust the entry's unchanged
 * stats and miss the edit.
 */
for (const [name, operation, failing] of [
  ["the stash reflog write", "writeFile", (path: string) => path.endsWith("/.git/logs/refs/stash.lock")],
  ["an object write", "writeFile", (path: string) => path.includes("/.git/objects/")],
  ["the stash ref rename", "rename", (path: string) => path.endsWith("/.git/refs/stash.lock")],
] as const)
  test(`a stash push that fails at ${name} keeps a racily dirty file dirty`, async (context) => {
    const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-racy-"));
    context.after(() => fs.rm(root, { recursive: true, force: true }));
    const clock = coarseClock(1_000_000_000_000);
    // Every matching write fails while armed: upstream retries a failed write once.
    let armed = false;
    let fired = false;
    const fail = (path: string) => {
      if (!armed || !failing(resolve(path))) return;
      fired = true;
      throw Object.assign(new Error(`EIO: i/o error, ${operation} '${path}'`), { code: "EIO" });
    };
    const { promises } = clock.fs;
    const failingFs: GitFilesystem = {
      promises: {
        ...promises,
        writeFile: async (path, ...rest) => {
          if (operation === "writeFile") fail(path);
          return promises.writeFile(path, ...rest);
        },
        rename: async (from, to) => {
          if (operation === "rename") fail(from);
          return promises.rename(from, to);
        },
      },
    };
    const git = commandOn(root, failingFs);
    await git("init");
    await clock.write(`${root}/foo`, "foo one\n");
    await git("add", "foo");
    await git("commit", "-m", "base");
    await clock.write(`${root}/foo`, "foo two\n");
    clock.tick();
    armed = true;
    const failed = await captureGit((invocation) => runGit(failingFs, invocation), {
      argv: ["stash", "push"],
      cwd: root,
      env: fixture.provenance.environment,
    });
    armed = false;
    assert.ok(fired, "the injected failure fired");
    assert.notEqual(failed.status, 0);
    assert.equal(await fs.readFile(`${root}/foo`, "utf8"), "foo two\n");
    assert.equal(await git("status", "--porcelain"), " M foo\n");
    await git("stash", "push");
    assert.equal(await fs.readFile(`${root}/foo`, "utf8"), "foo one\n");
    await git("stash", "pop");
    assert.equal(await fs.readFile(`${root}/foo`, "utf8"), "foo two\n");
  });

/**
 * Native `git stash push` builds its commits in a temporary index file, so `.git/index` keeps
 * its bytes while the stash is written: another command reading it meanwhile, or a push that
 * stops partway, never sees it emptied or rewritten. Like native, the push may refresh the index
 * before it writes objects, and the reset after the save writes it again; nothing in between does.
 */
test("stash push -u leaves .git/index alone until the stash is saved", async (context) => {
  const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-stash-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const index = resolve(root, ".git/index");
  const { promises } = filesystem;
  let watching = false;
  let original: Buffer | undefined;
  const touched: string[] = [];
  const check = async (operation: string, path: string) => {
    if (!watching) return;
    if (original && resolve(path) === index) touched.push(`${operation} .git/index`);
    if (!path.includes("/.git/objects/")) return;
    const bytes = Buffer.from(await promises.readFile(index).catch(() => "missing"));
    original ??= bytes;
    if (!bytes.equals(original))
      touched.push(`.git/index changed before writing ${path.slice(root.length + 1)}`);
  };
  const watched: GitFilesystem = {
    promises: {
      ...promises,
      writeFile: async (path, data) => {
        await check("write", path);
        return promises.writeFile(path, data);
      },
      unlink: async (path) => {
        await check("unlink", path);
        return promises.unlink(path);
      },
      rename: async (from, to) => {
        await check("rename", to);
        await promises.rename(from, to);
        // The stash is saved once its ref is renamed into place; the reset follows.
        if (resolve(to) === resolve(root, ".git/refs/stash")) watching = false;
      },
    },
  };
  const git = commandOn(root, watched);
  await git("init");
  await fs.writeFile(`${root}/kept`, "one\n");
  await fs.mkdir(`${root}/dir`);
  await fs.writeFile(`${root}/dir/staged`, "one\n");
  await git("add", "kept", "dir/staged");
  await git("commit", "-m", "base");
  await fs.writeFile(`${root}/kept`, "two\n");
  await fs.writeFile(`${root}/dir/staged`, "two\n");
  await git("add", "dir/staged");
  await fs.writeFile(`${root}/untracked`, "new\n");
  watching = true;
  await git("stash", "push", "-u");
  assert.ok(original && !watching, "the push wrote objects, then the stash ref");
  assert.deepEqual(touched, []);
  assert.equal(await git("status", "--porcelain"), "");
  await git("stash", "pop", "--index");
  assert.equal(await git("status", "--porcelain"), "M  dir/staged\n M kept\n?? untracked\n");
});

test("a just-written index is read once per command, not once per file", async (context) => {
  const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-racy-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  let reads = 0;
  const counting: GitFilesystem = {
    promises: {
      ...filesystem.promises,
      readFile: async (path, options) => {
        if (path.endsWith("/.git/index")) reads += 1;
        return filesystem.promises.readFile(path, options);
      },
    },
  };
  const git = commandOn(root, counting);
  await git("init");
  const old = new Date(Date.now() - 60_000);
  for (let index = 0; index < 50; index++) {
    await fs.writeFile(`${root}/file${index}`, `${index}\n`);
    await fs.utimes(`${root}/file${index}`, old, old);
  }
  await git("add", "-A");
  reads = 0;
  assert.equal((await git("status", "--porcelain")).split("\n").length, 51);
  // The preflight, the conflict scan and the status walk each read it once at most, and the
  // walk's stat refresh reads it once more before its write, to compare its checksum as native
  // verify_index does.
  assert.ok(reads <= 4, `status read the index ${reads} times`);
});

/** `count` changed, deleted and new files beside a commit of `2 * count` files. */
async function mixedChanges(root: string, git: (...argv: string[]) => Promise<string>, count: number) {
  await git("init");
  for (let index = 0; index < 2 * count; index++)
    await fs.writeFile(`${root}/file${index}`, `${index}\n`);
  await git("add", "-A");
  await git("commit", "-m", "base");
  for (let index = 0; index < count; index++) {
    await fs.writeFile(`${root}/file${index}`, `${index} changed\n`);
    await fs.rm(`${root}/file${count + index}`);
    await fs.writeFile(`${root}/new${index}`, `new ${index}\n`);
  }
}

/** A path the index is published at: written there directly, or renamed onto it. */
const INDEX = /\/\.git\/index$/u;

/** The fixture environment plus `maintenance.auto=false`: native `commit` otherwise starts a
 * detached `git maintenance run --auto` that changes `.git` while a test compares it. */
const nativeEnvironment = {
  ...fixture.provenance.environment,
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
};

test("add -A writes the index once", async (context) => {
  const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-add-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  let publications = 0;
  const counting: GitFilesystem = {
    promises: {
      ...filesystem.promises,
      writeFile: async (path, data, ...rest) => {
        if (INDEX.test(path)) publications += 1;
        return filesystem.promises.writeFile(path, data, ...rest);
      },
      rename: async (from, to) => {
        if (INDEX.test(to)) publications += 1;
        return filesystem.promises.rename(from, to);
      },
    },
  };
  const git = commandOn(root, counting);
  await mixedChanges(root, git, 40);
  publications = 0;
  await git("add", "-A");
  assert.equal(publications, 1);
  const staged = await git("status", "--porcelain");
  const lines = staged.split("\n").filter(Boolean);
  assert.equal(lines.length, 120);
  assert.ok(lines.every((line) => /^[MDA] {2}/.test(line)), staged);
});

/** Settle `promise`, or fail after `ms`: a test that waits on the command never hangs. */
function within<T>(promise: Promise<T>, ms: number, what: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out: ${what}`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** A loose object renamed into place, the end of one file's blob publication. */
const OBJECT = /\/\.git\/objects\/[0-9a-f]{2}\/[0-9a-f]{38}$/u;

/**
 * `add -A` of `count` new files of `size` bytes each, counting the files and bytes between the
 * start of each read and the write of a blob. Every file has the same size, so the bytes in
 * flight are the files in flight times `size`. The first read waits until a second one starts,
 * so the reads overlap whatever the scheduling.
 */
async function stagedInFlight(context: TestContext, count: number, size: number) {
  const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-add-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  let started = 0;
  let inFlight = 0;
  let most = 0;
  let second!: () => void;
  const secondStarted = new Promise<void>((resolve) => (second = resolve));
  const counting: GitFilesystem = {
    promises: {
      ...filesystem.promises,
      readFile: async (path, ...rest) => {
        if (!/\/new\d+$/u.test(path)) return filesystem.promises.readFile(path, ...rest);
        most = Math.max(most, ++inFlight);
        started += 1;
        if (started === 2) second();
        if (started === 1) await within(secondStarted, 30_000, "a second read never started");
        return filesystem.promises.readFile(path, ...rest);
      },
      rename: async (from, to) => {
        await filesystem.promises.rename(from, to);
        if (OBJECT.test(to)) inFlight -= 1;
      },
    },
  };
  const git = commandOn(root, filesystem);
  await git("init");
  await fs.writeFile(`${root}/base`, "base\n");
  await git("add", "base");
  await git("commit", "-m", "base");
  for (let index = 0; index < count; index++)
    await fs.writeFile(`${root}/new${index}`, Buffer.alloc(size, index % 251));
  await within(commandOn(root, counting)("add", "-A"), 120_000, "add -A");
  assert.equal(inFlight, 0, "every read file's blob was written");
  return { files: most, bytes: most * size };
}

/** Small files overlap up to `STAGE_FILES` (16) at once. */
test("add -A stores at most 16 small files at once", async (context) => {
  const { files } = await stagedInFlight(context, 40, 1024);
  assert.ok(files > 1 && files <= 16, `${files} files between read and blob write`);
});

/** Large files overlap only while their sizes fit `STAGE_BYTES` (4 MiB). */
test("add -A holds at most 4 MiB of files between read and blob write", async (context) => {
  const { files, bytes } = await stagedInFlight(context, 12, 1 << 20);
  assert.ok(files > 1, `${files} files between read and blob write`);
  assert.ok(bytes <= 4 << 20, `${bytes} bytes between read and blob write`);
});

/**
 * A file that disappears before its `lstat` fails the command like a failed read: the work
 * already started settles before the lock is released, so no blob is written after the command
 * returns. The read of `new0` is held for half a second after staging stats `new1`; the test then
 * waits for that read and checks that it finished before the command returned. The fixed code
 * passes however long the hold; a command that does not wait returns well within it.
 */
test("add -A whose lstat fails settles started reads before it releases the lock", async (context) => {
  const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-add-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = commandOn(root, filesystem);
  await git("init");
  await fs.writeFile(`${root}/base`, "base\n");
  await git("add", "base");
  await git("commit", "-m", "base");
  await fs.writeFile(`${root}/new0`, "new0\n");
  await fs.writeFile(`${root}/new1`, "new1\n");
  const before = await fs.readFile(`${root}/.git/index`);
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let finished!: () => void;
  const readFinished = new Promise<void>((resolve) => (finished = resolve));
  let returned = false;
  let finishedFirst: boolean | undefined;
  let statsOfNew1 = 0;
  const paused: GitFilesystem = {
    promises: {
      ...filesystem.promises,
      readFile: async (path, ...rest) => {
        if (!path.endsWith("/new0")) return filesystem.promises.readFile(path, ...rest);
        await released;
        try {
          return await filesystem.promises.readFile(path, ...rest);
        } finally {
          finishedFirst ??= !returned;
          finished();
        }
      },
      lstat: async (path) => {
        // The scan before staging stats `new1` first; staging's own `lstat` is the second.
        if (!path.endsWith("/new1") || ++statsOfNew1 < 2) return filesystem.promises.lstat(path);
        await fs.rm(path);
        setTimeout(release, 500);
        return filesystem.promises.lstat(path);
      },
    },
  };
  const result = await within(
    captureGit((invocation) => runGit(paused, invocation), {
      argv: ["add", "-A"],
      cwd: root,
      env: fixture.provenance.environment,
    }),
    30_000,
    "add -A",
  );
  returned = true;
  assert.equal(statsOfNew1, 2, "staging stated new1 after the scan");
  assert.notEqual(result.status, 0);
  await within(readFinished, 30_000, "the read of new0 never finished");
  assert.equal(finishedFirst, true, "the read of new0 finished after add returned");
  assert.ok(before.equals(await fs.readFile(`${root}/.git/index`)), "the index changed");
  await assert.rejects(fs.access(`${root}/.git/index.lock`));
});

/**
 * Native `add` treats a file that HEAD has but the index does not as untracked, so a file
 * removed with `git rm --cached` and then ignored stays removed. `-f` adds it again.
 */
for (const argv of [
  ["add", "-A"],
  ["add", "-u"],
  ["add", "."],
  ["add", "f"],
  ["add", "d"],
  ["add", "d/x"],
  ["add", "-f", "f"],
  ["add", "-f", "-A"],
])
  test(`git ${argv.join(" ")} of an ignored file removed from the index matches native Git`, async (context) => {
    const entries = async (engine: "waffle" | "native") => {
      const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-add-"));
      context.after(() => fs.rm(root, { recursive: true, force: true }));
      const native = (...args: string[]) =>
        spawnSync("git", args, { cwd: root, env: nativeEnvironment, encoding: "utf8" });
      native("init", "-q");
      await fs.mkdir(`${root}/d`);
      for (const name of ["f", "g", "d/x"]) await fs.writeFile(`${root}/${name}`, `${name}\n`);
      native("add", ".");
      native("commit", "-q", "-m", "base");
      native("rm", "-q", "--cached", "f", "d/x");
      await fs.writeFile(`${root}/.gitignore`, "f\nd/x\n");
      await fs.writeFile(`${root}/g`, "g changed\n");
      const status =
        engine === "native"
          ? spawnSync("git", argv, { cwd: root, env: nativeEnvironment }).status
          : (
              await captureGit((run) => runGit(filesystem, run), {
                argv,
                cwd: root,
                env: nativeEnvironment,
              })
            ).status;
      return { status, index: native("ls-files", "--stage").stdout };
    };
    assert.deepEqual(await entries("waffle"), await entries("native"));
  });

/**
 * Native `add` publishes the index once, by renaming `index.lock` over it, so a failed rename
 * leaves the index as it was. Here the first rename onto `.git/index` fails.
 */
test("add -A whose index rename fails leaves the index unchanged", async (context) => {
  const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-add-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  let failed = 0;
  const failing: GitFilesystem = {
    promises: {
      ...filesystem.promises,
      rename: async (from, to) => {
        if (INDEX.test(to) && failed++ === 0) throw Object.assign(new Error("EIO: index rename"), { code: "EIO" });
        return filesystem.promises.rename(from, to);
      },
    },
  };
  await mixedChanges(root, commandOn(root, filesystem), 3);
  const before = await fs.readFile(`${root}/.git/index`);
  const result = await captureGit((run) => runGit(failing, run), {
    argv: ["add", "-A"],
    cwd: root,
    env: fixture.provenance.environment,
  });
  assert.equal(failed, 1, "the index rename was attempted once");
  assert.equal(result.status, 128, result.stderr);
  assert.ok(before.equals(await fs.readFile(`${root}/.git/index`)), "a failed add changed the index");
  const left = (await fs.readdir(`${root}/.git`)).filter((name) => name.startsWith("index."));
  assert.deepEqual(left, [], "a lock or temporary index was left behind");
});

/**
 * Native `add` lists an ignored operand, stages the others, and exits 1; a staging failure
 * after the list exits 128. Native cannot state `d/m` once `d` cannot be searched; Waffle's scan
 * walks `d` first, so its staging `lstat` of `d/m`, the second, fails the same way.
 */
for (const argv of [
  ["add", "f", "k"],
  ["add", "f", "k", "d/m"],
])
  test(`git ${argv.join(" ")} with an ignored operand matches native Git`, { skip: process.getuid?.() === 0 }, async (context) => {
    const run = async (engine: "waffle" | "native") => {
      const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-add-"));
      context.after(async () => {
        await fs.chmod(`${root}/d`, 0o755).catch(() => undefined);
        await fs.rm(root, { recursive: true, force: true });
      });
      const native = (...args: string[]) =>
        spawnSync("git", args, { cwd: root, env: nativeEnvironment, encoding: "utf8" });
      native("init", "-q");
      for (const name of ["f", "g"]) await fs.writeFile(`${root}/${name}`, `${name}\n`);
      native("add", ".");
      native("commit", "-q", "-m", "base");
      native("rm", "-q", "--cached", "f");
      await fs.writeFile(`${root}/.gitignore`, "f\n");
      await fs.writeFile(`${root}/k`, "k\n");
      const unreadable = argv.includes("d/m");
      if (unreadable) {
        await fs.mkdir(`${root}/d`);
        await fs.writeFile(`${root}/d/m`, "m\n");
      }
      if (unreadable && engine === "native") await fs.chmod(`${root}/d`, 0o600);
      let stats = 0;
      const denied: GitFilesystem = {
        promises: {
          ...filesystem.promises,
          lstat: async (path) => {
            if (!unreadable || !path.endsWith("/d/m") || ++stats < 2) return filesystem.promises.lstat(path);
            throw Object.assign(new Error(`EACCES: permission denied, lstat '${path}'`), { code: "EACCES" });
          },
        },
      };
      const result =
        engine === "native"
          ? spawnSync("git", argv, { cwd: root, env: nativeEnvironment, encoding: "utf8" })
          : await captureGit((invocation) => runGit(denied, invocation), { argv, cwd: root, env: nativeEnvironment });
      if (unreadable) await fs.chmod(`${root}/d`, 0o755);
      return {
        status: result.status,
        listed: result.stderr.includes("The following paths are ignored by one of your .gitignore files:\nf\n"),
        index: native("ls-files", "--stage").stdout,
        objects: native("cat-file", "-e", native("hash-object", "k").stdout.trim()).status,
      };
    };
    assert.deepEqual(await run("waffle"), await run("native"));
  });

/**
 * Native `add` writes blobs in staging order and stops at the first file it cannot read, so a
 * new file after it gets no blob. Native cannot open `a` once it is mode 000; Waffle's scan reads
 * `a` first, so its staging read, the second, fails the same way, late enough that a concurrent
 * write of `z` would already have landed.
 */
test("add -A that cannot read a file writes no blob for a later one, as native Git does", { skip: process.getuid?.() === 0 }, async (context) => {
  const run = async (engine: "waffle" | "native") => {
    const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-add-"));
    context.after(async () => {
      await fs.chmod(`${root}/a`, 0o644).catch(() => undefined);
      await fs.rm(root, { recursive: true, force: true });
    });
    const native = (...args: string[]) =>
      spawnSync("git", args, { cwd: root, env: nativeEnvironment, encoding: "utf8" });
    native("init", "-q");
    await fs.writeFile(`${root}/a`, "a\n");
    native("add", ".");
    native("commit", "-q", "-m", "base");
    await fs.writeFile(`${root}/a`, "a changed\n");
    if (engine === "native") await fs.chmod(`${root}/a`, 0o000);
    await fs.writeFile(`${root}/z`, "z new\n");
    let reads = 0;
    const denied: GitFilesystem = {
      promises: {
        ...filesystem.promises,
        readFile: async (path, ...rest) => {
          if (!path.endsWith("/a") || ++reads < 2) return filesystem.promises.readFile(path, ...rest);
          await new Promise((resolve) => setTimeout(resolve, 200));
          throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: "EACCES" });
        },
      },
    };
    const status =
      engine === "native"
        ? spawnSync("git", ["add", "-A"], { cwd: root, env: nativeEnvironment }).status
        : (await captureGit((invocation) => runGit(denied, invocation), { argv: ["add", "-A"], cwd: root, env: nativeEnvironment })).status;
    const z = native("hash-object", "z").stdout.trim();
    return { status, index: native("ls-files", "--stage").stdout, z: native("cat-file", "-e", z).status };
  };
  assert.deepEqual(await run("waffle"), await run("native"));
});

/**
 * Write attempt `failAt` into an existing `.git/objects` directory is cut short with ENOSPC;
 * `0` cuts none. Counts the object writes that completed.
 */
function shortObjectWrite(failAt: number) {
  let attempts = 0;
  let completed = 0;
  const filesystemWithFailure: GitFilesystem = {
    promises: {
      ...filesystem.promises,
      writeFile: async (path, data, ...rest) => {
        // The empty exclusive create that claims a temporary name writes no object bytes.
        const empty = typeof data !== "string" && data.length === 0;
        if (!path.includes("/.git/objects/") || empty) return filesystem.promises.writeFile(path, data, ...rest);
        // Upstream's write tries once more after creating a missing directory; count real writes.
        const exists = await fs.stat(dirname(path)).then(() => true, () => false);
        if (exists && ++attempts === failAt) {
          const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
          await filesystem.promises.writeFile(path, bytes.subarray(0, bytes.length >> 1), ...rest);
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        }
        await filesystem.promises.writeFile(path, data, ...rest);
        completed += 1;
      },
    },
  };
  return { filesystem: filesystemWithFailure, completed: () => completed, attempts: () => attempts };
}

/**
 * Native writes each loose object to a temporary file and renames it into place, so a write cut
 * short never leaves a truncated object. `n1` and `n2` share one blob, which one command writes
 * once, and `n3` has its own, so the second write is `n3`'s. The command is retried after a
 * failure, and native Git must read both blobs.
 */
for (const failAt of [0, 1, 2])
  test(`add -A whose object write ${failAt || "none"} is cut short leaves a readable object store`, async (context) => {
    const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-add-"));
    context.after(() => fs.rm(root, { recursive: true, force: true }));
    const git = commandOn(root, filesystem);
    await git("init");
    await fs.writeFile(`${root}/base`, "base\n");
    await git("add", "base");
    await git("commit", "-m", "base");
    for (const name of ["n1", "n2"]) await fs.writeFile(`${root}/${name}`, "same\n");
    await fs.writeFile(`${root}/n3`, "own\n");
    const failing = shortObjectWrite(failAt);
    const result = await captureGit((run) => runGit(failing.filesystem, run), {
      argv: ["add", "-A"],
      cwd: root,
      env: fixture.provenance.environment,
    });
    assert.ok(failing.completed() <= 2, `${failing.completed()} blobs were written for two`);
    assert.equal(failing.attempts(), failAt === 0 ? 2 : failAt, "the write that failed ended the add");
    if (result.status !== 0) await git("add", "-A");
    const native = (...args: string[]) =>
      spawnSync("git", args, { cwd: root, env: nativeEnvironment, encoding: "utf8" });
    for (const [name, content] of [["n1", "same\n"], ["n3", "own\n"]]) {
      const oid = native("hash-object", name).stdout.trim();
      assert.equal(native("cat-file", "-p", oid).stdout, content);
      const objects = await fs.readdir(`${root}/.git/objects/${oid.slice(0, 2)}`);
      assert.deepEqual(objects.filter((entry) => entry.startsWith("tmp_obj_")), [], "a temporary object was left");
    }
  });

async function addAll(engine: "waffle" | "native", root: string) {
  const env = nativeEnvironment;
  if (engine === "native") return spawnSync("git", ["add", "-A"], { cwd: root, env }).status;
  const invocation = { argv: ["add", "-A"], cwd: root, env };
  return (await captureGit((run) => runGit(filesystem, run), invocation)).status;
}

test("add -A that cannot read a file leaves the index as native Git does", async (context) => {
  if (process.getuid?.() === 0) return context.skip("root reads files without permission");
  const index = async (engine: "waffle" | "native") => {
    const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-add-"));
    context.after(() => fs.rm(root, { recursive: true, force: true }));
    await mixedChanges(root, commandOn(root, filesystem), 3);
    await fs.chmod(`${root}/new1`, 0);
    const before = await fs.readFile(`${root}/.git/index`);
    const status = await addAll(engine, root);
    return { status, unchanged: before.equals(await fs.readFile(`${root}/.git/index`)) };
  };
  assert.deepEqual(await index("waffle"), await index("native"));
  assert.deepEqual(await index("waffle"), { status: 128, unchanged: true });
});

/**
 * A file `d` deleted and replaced by a directory `d/x`. Before `add -A`, the deletion and `d/x`
 * are each staged or not.
 */
for (const [deletion, child] of [
  [true, true],
  [true, false],
  [false, false],
] as const)
  test(`add -A keeps a directory that replaced a deleted file, as native Git does (deletion staged: ${deletion}, d/x staged: ${child})`, async (context) => {
    const entries = async (engine: "waffle" | "native") => {
      const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-add-"));
      context.after(() => fs.rm(root, { recursive: true, force: true }));
      const native = (...argv: string[]) =>
        spawnSync("git", argv, { cwd: root, env: nativeEnvironment, encoding: "utf8" });
      native("init", "-q");
      await fs.writeFile(`${root}/d`, "d\n");
      await fs.writeFile(`${root}/k`, "k\n");
      native("add", "-A");
      native("commit", "-q", "-m", "base");
      await fs.rm(`${root}/d`);
      if (deletion) native("rm", "-q", "--cached", "d");
      await fs.mkdir(`${root}/d`);
      await fs.writeFile(`${root}/d/x`, "x\n");
      if (child) native("add", "d/x");
      const status = await addAll(engine, root);
      return { status, index: native("ls-files", "--stage").stdout };
    };
    assert.deepEqual(await entries("waffle"), await entries("native"));
  });

test("status keeps conflict stages once the index is older than the conflicted file", async (context) => {
  const { root, ok } = await repository(context);
  await ok("init");
  await fs.writeFile(`${root}/story`, "base\n");
  await ok("add", "story");
  await ok("commit", "-m", "base");
  await ok("checkout", "-b", "side");
  await fs.writeFile(`${root}/story`, "side\n");
  await ok("add", "story");
  await ok("commit", "-m", "side");
  await ok("checkout", "main");
  await fs.writeFile(`${root}/story`, "main\n");
  await ok("add", "story");
  await ok("commit", "-m", "main");
  const merged = await captureGit((invocation) => runGit(filesystem, invocation), {
    argv: ["merge", "side"],
    cwd: root,
    env: fixture.provenance.environment,
  });
  assert.equal(merged.status, 1, merged.stderr);
  // The base stage's content, with stats no stage recorded, in an index no longer just written.
  await fs.writeFile(`${root}/story`, "base\n");
  const old = new Date(Date.now() - 60_000);
  await fs.utimes(`${root}/.git/index`, old, old);
  assert.equal((await ok("status", "--porcelain")).stdout, "UU story\n");
  assert.equal((await ok("status", "--porcelain")).stdout, "UU story\n");
});

test("add force stages an explicitly ignored file", async (context) => {
  const { root, command } = await repository(context);
  await command(["init"]);
  await fs.writeFile(`${root}/.gitignore`, "secret\n");
  await fs.writeFile(`${root}/secret`, "local content\n");
  assert.equal((await command(["add", "secret"])).status, 1);
  const result = await command(["add", "-f", "secret"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match((await command(["status", "--porcelain"])).stdout, /^A  secret\n/m);
});

test("untracked-only stash preserves nested bytes, entries and colliding caller files", async (context) => {
  const { root, command, ok } = await repository(context);
  await ok("init");
  await ok("commit", "--allow-empty", "-m", "base");
  await fs.mkdir(`${root}/nested`);
  const bytes = new Uint8Array([0, 255, 128, 1]);
  await fs.writeFile(`${root}/nested/loose`, bytes);
  await ok("stash", "push", "-u", "-m", "first");
  assert.equal((await ok("status")).stdout, "");
  const oid = await git.resolveRef({ fs: filesystem, dir: root, ref: "refs/stash" });
  assert.equal((await git.readCommit({ fs: filesystem, dir: root, oid })).commit.parent.length, 3);
  // As in native Git, the push removes the directory its untracked file left empty.
  await assert.rejects(fs.stat(`${root}/nested`), { code: "ENOENT" });
  await fs.mkdir(`${root}/nested`);
  await fs.writeFile(`${root}/nested/loose`, "caller owns this");
  // As native's restore does, the pop leaves the caller's file, fails with exit 128 and keeps
  // the stash.
  assert.equal((await command(["stash", "pop", "--index"])).status, 128);
  assert.equal(await fs.readFile(`${root}/nested/loose`, "utf8"), "caller owns this");
  assert.equal((await ok("stash", "list", "--format=%gs")).stdout, "On main: first\n");
  await fs.unlink(`${root}/nested/loose`);
  await ok("stash", "apply", "--index");
  assert.deepEqual(new Uint8Array(await fs.readFile(`${root}/nested/loose`)), bytes);
  await fs.unlink(`${root}/nested/loose`);
  await fs.writeFile(`${root}/another`, "second");
  await ok("stash", "push", "-u", "-m", "second");
  await ok("stash", "drop", "stash@{1}");
  assert.equal((await ok("stash", "list", "--format=%gs")).stdout, "On main: second\n");
  await ok("stash", "pop");
  assert.equal(await fs.readFile(`${root}/another`, "utf8"), "second");
  assert.equal((await ok("stash", "list")).stdout, "");
});

test("stash restores staged deletion and leaves unrelated untracked files alone", async (context) => {
  const { root, ok } = await repository(context);
  await ok("init");
  await fs.writeFile(`${root}/gone`, "base");
  await ok("add", ".");
  await ok("commit", "-m", "base");
  await fs.unlink(`${root}/gone`);
  await ok("add", "-u");
  await fs.writeFile(`${root}/loose`, "keep");
  await ok("stash", "push", "-m", "delete");
  assert.equal(await fs.readFile(`${root}/gone`, "utf8"), "base");
  assert.equal(await fs.readFile(`${root}/loose`, "utf8"), "keep");
  await ok("stash", "pop", "--index");
  assert.equal((await ok("status")).stdout, "D  gone\n?? loose\n");
});

test("merge abort keeps binary bytes and unrelated unstaged edits", async (context) => {
  const { root, command, ok } = await repository(context);
  await ok("init");
  const binary = new Uint8Array([0, 255, 128]);
  await fs.writeFile(`${root}/binary`, binary);
  await fs.writeFile(`${root}/story`, "base\n");
  await fs.writeFile(`${root}/other`, "base\n");
  await ok("add", ".");
  await ok("commit", "-m", "base");
  await ok("checkout", "-b", "side");
  await fs.writeFile(`${root}/story`, "side\n");
  await ok("add", ".");
  await ok("commit", "-m", "side");
  await ok("checkout", "main");
  await fs.writeFile(`${root}/story`, "main\n");
  await ok("add", ".");
  await ok("commit", "-m", "main");
  assert.equal((await command(["merge", "side"])).status, 1);
  await fs.writeFile(`${root}/story`, "base\n");
  assert.equal((await ok("status")).stdout, "UU story\n");
  await fs.writeFile(`${root}/other`, "caller edit\n");
  await ok("merge", "--abort");
  assert.deepEqual(new Uint8Array(await fs.readFile(`${root}/binary`)), binary);
  assert.equal(await fs.readFile(`${root}/other`, "utf8"), "caller edit\n");
});

/** A repository with `k` new, `e` and `f` new but ignored, and `t` tracked, all on disk. */
async function ignoredOperands(root: string) {
  const native = (...args: string[]) =>
    spawnSync("git", args, { cwd: root, env: nativeEnvironment, encoding: "utf8" });
  native("init", "-q");
  await fs.writeFile(`${root}/t`, "t\n");
  native("add", "t");
  native("commit", "-q", "-m", "base");
  await fs.writeFile(`${root}/.gitignore`, "e\nf\nmissing\n");
  for (const name of ["k", "e", "f"]) await fs.writeFile(`${root}/${name}`, `${name}\n`);
  return native;
}

/**
 * Native lists an ignored operand only when it exists, so a missing path an ignore rule matches
 * fails the command before anything is staged. Named twice, an ignored path is listed once, and
 * the list is sorted.
 */
for (const argv of [
  ["add", "k", "missing"],
  ["add", "missing", "k"],
  ["add", "f", "k", "e", "f"],
])
  test(`git ${argv.join(" ")} with ignored operands matches native Git`, async (context) => {
    const run = async (engine: "waffle" | "native") => {
      const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-add-"));
      context.after(() => fs.rm(root, { recursive: true, force: true }));
      const native = await ignoredOperands(root);
      const result =
        engine === "native"
          ? spawnSync("git", argv, { cwd: root, env: nativeEnvironment, encoding: "utf8" })
          : await captureGit((invocation) => runGit(filesystem, invocation), { argv, cwd: root, env: nativeEnvironment });
      const k = native("hash-object", "k").stdout.trim();
      return {
        status: result.status,
        // Waffle words its own fatal errors; the ignored list is native's.
        stderr: result.status === 128 ? "" : result.stderr,
        index: native("ls-files", "--stage").stdout,
        k: native("cat-file", "-e", k).status,
      };
    };
    assert.deepEqual(await run("waffle"), await run("native"));
  });

/**
 * Native `add` stores changed tracked files (`add_files_to_cache`) before it adds new ones
 * (`add_files`), so a new file it cannot read comes after the tracked file's blob is written.
 * Native cannot open `a` once it is mode 000; Waffle's read of `a` fails the same way.
 */
test("add -A writes a changed tracked file's blob before a new file's, as native Git does", { skip: process.getuid?.() === 0 }, async (context) => {
  const run = async (engine: "waffle" | "native") => {
    const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-add-"));
    context.after(async () => {
      await fs.chmod(`${root}/a`, 0o644).catch(() => undefined);
      await fs.rm(root, { recursive: true, force: true });
    });
    const native = (...args: string[]) =>
      spawnSync("git", args, { cwd: root, env: nativeEnvironment, encoding: "utf8" });
    native("init", "-q");
    await fs.writeFile(`${root}/z`, "z\n");
    native("add", "z");
    native("commit", "-q", "-m", "base");
    await fs.writeFile(`${root}/z`, "z changed\n");
    await fs.writeFile(`${root}/a`, "a new\n");
    if (engine === "native") await fs.chmod(`${root}/a`, 0o000);
    const denied: GitFilesystem = {
      promises: {
        ...filesystem.promises,
        readFile: async (path, ...rest) => {
          if (!path.endsWith("/a")) return filesystem.promises.readFile(path, ...rest);
          throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: "EACCES" });
        },
      },
    };
    const status =
      engine === "native"
        ? spawnSync("git", ["add", "-A"], { cwd: root, env: nativeEnvironment }).status
        : (await captureGit((invocation) => runGit(denied, invocation), { argv: ["add", "-A"], cwd: root, env: nativeEnvironment })).status;
    const z = native("hash-object", "z").stdout.trim();
    return { status, index: native("ls-files", "--stage").stdout, z: native("cat-file", "-e", z).status };
  };
  assert.deepEqual(await run("waffle"), await run("native"));
});

/**
 * Native `create_tmpfile` creates its temporary name exclusively and tries another when the
 * name is taken. Here the first name `add` picks already holds another process's file, which
 * must survive while the object is still written.
 */
test("add keeps a file that already holds its temporary object name", async (context) => {
  const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-add-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = commandOn(root, filesystem);
  await git("init");
  await fs.writeFile(`${root}/n`, "new\n");
  const native = (...args: string[]) =>
    spawnSync("git", args, { cwd: root, env: nativeEnvironment, encoding: "utf8" });
  const oid = native("hash-object", "n").stdout.trim();
  const taken = 0.5;
  const foreign = `${root}/.git/objects/${oid.slice(0, 2)}/tmp_obj_${taken.toString(36).slice(2)}`;
  await fs.mkdir(dirname(foreign), { recursive: true });
  await fs.writeFile(foreign, "another process\n");
  const random = Math.random;
  let calls = 0;
  Math.random = () => (calls++ === 0 ? taken : random());
  try {
    await git("add", "n");
  } finally {
    Math.random = random;
  }
  assert.equal(await fs.readFile(foreign, "utf8"), "another process\n");
  assert.equal(native("cat-file", "-p", oid).stdout, "new\n");
});

/**
 * Native registers each temporary object file as a tempfile, so a signal removes it. Waffle has
 * no `git prune` to collect one either. Here the signal arrives while the object's rename is
 * pending, and the process never resumes.
 */
test("a signal during an object write leaves no temporary object", async (context) => {
  const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-add-"));
  context.after(async () => {
    for (const path of heldFiles) if (path.startsWith(root)) heldFiles.delete(path);
    await fs.rm(root, { recursive: true, force: true });
  });
  const git = commandOn(root, filesystem);
  await git("init");
  await fs.writeFile(`${root}/n`, "new\n");
  let signalled!: () => void;
  const signal = new Promise<void>((resolve) => (signalled = resolve));
  const interrupted: GitFilesystem = {
    promises: {
      ...filesystem.promises,
      rename: async (from, to) => {
        if (!from.includes("/tmp_obj_")) return filesystem.promises.rename(from, to);
        removeHeldFiles();
        signalled();
        return new Promise<void>(() => undefined);
      },
    },
  };
  void captureGit((invocation) => runGit(interrupted, invocation), {
    argv: ["add", "n"],
    cwd: root,
    env: fixture.provenance.environment,
  });
  await within(signal, 30_000, "the object rename never started");
  const native = (...args: string[]) =>
    spawnSync("git", args, { cwd: root, env: nativeEnvironment, encoding: "utf8" });
  const oid = native("hash-object", "n").stdout.trim();
  const objects = await fs.readdir(`${root}/.git/objects/${oid.slice(0, 2)}`);
  assert.deepEqual(objects.filter((name) => name.startsWith("tmp_obj_")), [], "a temporary object was left");
  await assert.rejects(fs.access(`${root}/.git/index.lock`));
});

/** A repository with no commits and an untracked file `n`, and `n`'s object ID. */
async function untrackedFile(context: TestContext) {
  const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-add-"));
  context.after(async () => {
    for (const path of heldFiles) if (path.startsWith(root)) heldFiles.delete(path);
    await fs.rm(root, { recursive: true, force: true });
  });
  await commandOn(root, filesystem)("init");
  await fs.writeFile(`${root}/n`, "new\n");
  const native = (...args: string[]) =>
    spawnSync("git", args, { cwd: root, env: nativeEnvironment, encoding: "utf8" });
  return { root, native, oid: native("hash-object", "n").stdout.trim() };
}

function addOn(root: string, filesystem: GitFilesystem, argv = ["add", "n"]) {
  return captureGit((invocation) => runGit(filesystem, invocation), {
    argv,
    cwd: root,
    env: nativeEnvironment,
  });
}

function failure(code: string) {
  return Object.assign(new Error(`${code}: injected`), { code });
}

/**
 * Native `create_tmpfile` claims a name only by creating it. Here another writer's file holds the
 * first name `add` picks, and the exclusive create fails with EIO instead of EEXIST: the file is
 * not this command's, so it stays, as native leaves it.
 */
test("add whose temporary object create fails keeps the file another writer made there", async (context) => {
  const { root, native, oid } = await untrackedFile(context);
  const taken = 0.5;
  const foreign = `${root}/.git/objects/${oid.slice(0, 2)}/tmp_obj_${taken.toString(36).slice(2)}`;
  await fs.mkdir(dirname(foreign), { recursive: true });
  await fs.writeFile(foreign, "another process\n");
  const failing: GitFilesystem = {
    promises: {
      ...filesystem.promises,
      writeFile: async (path, data, ...rest) => {
        if (path === foreign) throw failure("EIO");
        return filesystem.promises.writeFile(path, data, ...rest);
      },
    },
  };
  const random = Math.random;
  let calls = 0;
  Math.random = () => (calls++ === 0 ? taken : random());
  const result = await addOn(root, failing).finally(() => (Math.random = random));
  assert.equal(result.status, 128, result.stderr);
  assert.match(result.stderr, /EIO/u);
  assert.equal(await fs.readFile(foreign, "utf8"), "another process\n");
  assert.equal(native("ls-files", "--stage").stdout, "");
});

/**
 * Native `finalize_object_file_flags` reports the failed write or rename and only warns when the
 * temporary file cannot be removed (`unlink_or_warn`). Waffle reports the same first error.
 */
for (const [step, code] of [
  ["write", "ENOSPC"],
  ["rename", "EIO"],
] as const)
  test(`add whose temporary object ${step} fails reports ${code}, not the removal's EPERM`, async (context) => {
    const { root, native } = await untrackedFile(context);
    const temporary = (path: string) => path.includes("/tmp_obj_");
    const failing: GitFilesystem = {
      promises: {
        ...filesystem.promises,
        writeFile: async (path, data, ...rest) => {
          const bytes = typeof data === "string" ? data.length : data.length;
          if (step === "write" && temporary(path) && bytes > 0) {
            await filesystem.promises.writeFile(path, "ne", ...rest);
            throw failure(code);
          }
          return filesystem.promises.writeFile(path, data, ...rest);
        },
        rename: async (from, to) => {
          if (step === "rename" && temporary(from)) throw failure(code);
          return filesystem.promises.rename(from, to);
        },
        unlink: async (path) => {
          if (temporary(path)) throw failure("EPERM");
          return filesystem.promises.unlink(path);
        },
      },
    };
    const result = await addOn(root, failing);
    assert.equal(result.status, 128, result.stderr);
    assert.match(result.stderr, new RegExp(code, "u"));
    assert.doesNotMatch(result.stderr, /EPERM/u);
    assert.equal(native("ls-files", "--stage").stdout, "");
  });

/**
 * The temporary object is held from the moment it is created, before its bytes are written, so a
 * signal during the write removes it. Here the write completes, the signal arrives, and the
 * process never resumes.
 */
test("a signal while a temporary object's bytes are written leaves no temporary object", async (context) => {
  const { root, oid } = await untrackedFile(context);
  let signalled!: () => void;
  const signal = new Promise<void>((resolve) => (signalled = resolve));
  const interrupted: GitFilesystem = {
    promises: {
      ...filesystem.promises,
      writeFile: async (path, data, ...rest) => {
        await filesystem.promises.writeFile(path, data, ...rest);
        const bytes = typeof data === "string" ? data.length : data.length;
        if (!path.includes("/tmp_obj_") || bytes === 0) return;
        removeHeldFiles();
        signalled();
        return new Promise<void>(() => undefined);
      },
    },
  };
  void addOn(root, interrupted);
  await within(signal, 30_000, "the temporary object was never written");
  const objects = await fs.readdir(`${root}/.git/objects/${oid.slice(0, 2)}`);
  assert.deepEqual(objects.filter((name) => name.startsWith("tmp_obj_")), [], "a temporary object was left");
});

/**
 * Native `git_mkstemps_mode` tries up to TMP_MAX (16384) names, then fails with "unable to create
 * temporary file". Here the first `taken` exclusive creates find their name taken.
 */
for (const [taken, status] of [
  [101, 0],
  [16384, 128],
] as const)
  test(`add whose first ${taken} temporary object names are taken exits ${status}`, async (context) => {
    const { root, native, oid } = await untrackedFile(context);
    let collisions = 0;
    const crowded: GitFilesystem = {
      promises: {
        ...filesystem.promises,
        writeFile: async (path, data, options) => {
          const exclusive = typeof options === "object" && options?.flag === "wx";
          if (path.includes("/tmp_obj_") && exclusive && collisions < taken) {
            collisions += 1;
            throw Object.assign(new Error(`EEXIST: file already exists, open '${path}'`), { code: "EEXIST" });
          }
          return filesystem.promises.writeFile(path, data, options);
        },
      },
    };
    const result = await addOn(root, crowded);
    assert.equal(result.status, status, result.stderr);
    assert.equal(collisions, taken);
    if (status === 0) assert.equal(native("cat-file", "-p", oid).stdout, "new\n");
    else {
      assert.match(result.stderr, /unable to create temporary file: File exists/u);
      assert.equal(native("ls-files", "--stage").stdout, "");
    }
  });

/**
 * An operand ending in `/` matches only a directory, in the work tree or in the index. Native
 * refuses any other before it stages the other operands. `f` is a changed tracked file, `plain`
 * an ignored file, `u` an untracked file, `link` a link to the tracked directory `e`, `gone/x`
 * tracked and deleted with its directory, and `d/x` untracked.
 */
for (const operand of ["plain/", "f/", "u/", "link/", "missing/", "d/", "gone/", "e/"])
  test(`git add k ${operand} matches native Git`, async (context) => {
    const run = async (engine: "waffle" | "native") => {
      const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-add-"));
      context.after(() => fs.rm(root, { recursive: true, force: true }));
      const native = (...argv: string[]) =>
        spawnSync("git", argv, { cwd: root, env: nativeEnvironment, encoding: "utf8" });
      native("init", "-q");
      await fs.mkdir(`${root}/e`);
      await fs.mkdir(`${root}/gone`);
      for (const [path, text] of [["f", "f\n"], [".gitignore", "plain\n"], ["e/y", "y\n"], ["gone/x", "x\n"]])
        await fs.writeFile(`${root}/${path}`, text);
      native("add", "-A");
      native("commit", "-q", "-m", "base");
      await fs.rm(`${root}/gone`, { recursive: true });
      await fs.mkdir(`${root}/d`);
      for (const [path, text] of [["f", "f2\n"], ["plain", "p\n"], ["u", "u\n"], ["k", "k\n"], ["d/x", "x\n"]])
        await fs.writeFile(`${root}/${path}`, text);
      await fs.symlink("e", `${root}/link`);
      const argv = ["add", "k", operand];
      const result =
        engine === "native"
          ? native(...argv)
          : await captureGit((invocation) => runGit(filesystem, invocation), { argv, cwd: root, env: nativeEnvironment });
      const message = result.stderr.split("\n")[0]!.replace(/^(?:fatal|git): /u, "");
      return { status: result.status, message, index: native("ls-files", "--stage").stdout };
    };
    assert.deepEqual(await run("waffle"), await run("native"));
  });

/**
 * Native `add_files_to_cache` stores the changed tracked files before `add_files` lists the
 * ignored operands, so a tracked file it cannot read ends the command before the list.
 */
test("git add of an unreadable tracked file and an ignored one exits before the ignored list, as native Git does", async (context) => {
  if (process.getuid?.() === 0) return context.skip("root reads files without permission");
  const run = async (engine: "waffle" | "native") => {
    const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-add-"));
    context.after(() => fs.rm(root, { recursive: true, force: true }));
    const native = (...argv: string[]) =>
      spawnSync("git", argv, { cwd: root, env: nativeEnvironment, encoding: "utf8" });
    native("init", "-q");
    await fs.writeFile(`${root}/t`, "t\n");
    await fs.writeFile(`${root}/.gitignore`, "ig\n");
    native("add", "-A");
    native("commit", "-q", "-m", "base");
    await fs.writeFile(`${root}/t`, "t changed\n");
    await fs.writeFile(`${root}/ig`, "ig\n");
    if (engine === "native") await fs.chmod(`${root}/t`, 0o000);
    let reads = 0;
    const denied: GitFilesystem = {
      promises: {
        ...filesystem.promises,
        readFile: async (path, ...rest) => {
          if (!path.endsWith("/t") || ++reads < 2) return filesystem.promises.readFile(path, ...rest);
          throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: "EACCES" });
        },
      },
    };
    const argv = ["add", "t", "ig"];
    const result =
      engine === "native"
        ? native(...argv)
        : await captureGit((invocation) => runGit(denied, invocation), { argv, cwd: root, env: nativeEnvironment });
    const listed = result.stderr.includes("The following paths are ignored");
    return { status: result.status, listed, index: native("ls-files", "--stage").stdout };
  };
  assert.deepEqual(await run("waffle"), await run("native"));
});

/**
 * `add_files` adds new files in full-path byte order, so `a.c` (`.` is 0x2E) comes before `a/x`
 * (`/` is 0x2F), and its blob is written before `a/x` fails to read.
 */
test("add -A writes new files' blobs in byte order before one fails, as native Git does", async (context) => {
  if (process.getuid?.() === 0) return context.skip("root reads files without permission");
  const run = async (engine: "waffle" | "native") => {
    const root = await fs.mkdtemp(join(tmpdir(), "waffle-git-add-"));
    context.after(() => fs.rm(root, { recursive: true, force: true }));
    const native = (...argv: string[]) =>
      spawnSync("git", argv, { cwd: root, env: nativeEnvironment, encoding: "utf8" });
    native("init", "-q");
    await fs.writeFile(`${root}/base`, "base\n");
    native("add", "-A");
    native("commit", "-q", "-m", "base");
    await fs.mkdir(`${root}/a`);
    await fs.writeFile(`${root}/a/x`, "x\n");
    await fs.writeFile(`${root}/a.c`, "a.c\n");
    if (engine === "native") await fs.chmod(`${root}/a/x`, 0o000);
    const denied: GitFilesystem = {
      promises: {
        ...filesystem.promises,
        readFile: async (path, ...rest) => {
          if (!path.endsWith("/a/x")) return filesystem.promises.readFile(path, ...rest);
          throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: "EACCES" });
        },
      },
    };
    const status =
      engine === "native"
        ? native("add", "-A").status
        : (await captureGit((invocation) => runGit(denied, invocation), { argv: ["add", "-A"], cwd: root, env: nativeEnvironment })).status;
    const blob = native("hash-object", "a.c").stdout.trim();
    return { status, written: native("cat-file", "-e", blob).status === 0, index: native("ls-files", "--stage").stdout };
  };
  assert.deepEqual(await run("waffle"), await run("native"));
});
