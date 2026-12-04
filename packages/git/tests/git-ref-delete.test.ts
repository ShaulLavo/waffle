import { expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../src/git-command.ts";
import { heldFiles } from "../src/git-index.ts";
import { removeHeldFiles } from "../src/signals.ts";
import type { GitFilesystem } from "../src/git-types.ts";
import { nodeGitFilesystem } from "../src/node-filesystem.ts";
import { captureGit } from "./helpers/git-output.ts";

const environment = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_AUTHOR_NAME: "Refs",
  GIT_AUTHOR_EMAIL: "refs@example.invalid",
  GIT_COMMITTER_NAME: "Refs",
  GIT_COMMITTER_EMAIL: "refs@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

/** `main` and `keep` packed, and `drop` both packed and loose at different commits. */
function fixture(dir: string) {
  mkdirSync(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: environment });
  git("init", "-q", "-b", "main");
  for (const name of ["a", "b", "c", "d", "e"]) {
    writeFileSync(join(dir, name), `${name}\n`);
    git("add", name);
    git("commit", "-q", "-m", name);
  }
  git("branch", "drop", "HEAD~2");
  git("branch", "keep", "HEAD~1");
  git("pack-refs", "--all");
  git("update-ref", "refs/heads/drop", "HEAD~3");
}

/** Every ref file and directory, the packed bytes and any lock or staging file left behind. */
function refState(dir: string) {
  const refs = join(dir, ".git/refs");
  return {
    loose: readdirSync(refs, { recursive: true, encoding: "utf8" })
      .sort()
      .map((path) =>
        statSync(join(refs, path)).isFile() ? `${path} ${readFileSync(join(refs, path))}` : `${path}/`,
      ),
    packed: readFileSync(join(dir, ".git/packed-refs")).toString("latin1"),
    left: readdirSync(join(dir, ".git")).filter((name) => /\.(lock|new)$/u.test(name)),
  };
}

function waffle(dir: string, fs: GitFilesystem = nodeGitFilesystem, argv = ["branch", "-D", "drop"]) {
  return captureGit((invocation) => runGit(fs, invocation), { argv, cwd: dir, env: environment });
}

/** Every entry below `.git/<root>` as `lstat` sees it: a link's target, with `dir` written as
 * `<dir>`, a file's bytes, or a directory. Lock and staging files count. */
function tree(dir: string, root: string) {
  const top = join(dir, ".git", root);
  if (!existsSync(top)) return [];
  return readdirSync(top, { recursive: true, encoding: "utf8" })
    .sort()
    .map((path) => {
      const full = join(top, path);
      const stats = lstatSync(full);
      if (stats.isSymbolicLink()) return `${path} -> ${readlinkSync(full).replace(dir, "<dir>")}`;
      if (stats.isDirectory()) return `${path}/`;
      return `${path} ${readFileSync(full).toString("latin1")}`;
    });
}

/** The same command through Waffle and native Git on two copies of one fixture. */
async function compare(
  setup: (dir: string) => void,
  argv: string[],
  roots: string[],
  stdout = false,
  after: readonly string[][] = [],
) {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-ref-delete-"));
  const ours = join(scratch, "waffle");
  const theirs = join(scratch, "native");
  try {
    fixture(ours);
    setup(ours);
    fixture(theirs);
    setup(theirs);
    const actual = await waffle(ours, nodeGitFilesystem, argv);
    const native = spawnSync("git", argv, { cwd: theirs, env: environment, encoding: "utf8" });
    const label = `git ${argv.join(" ")}`;
    expect(`${label}: ${actual.status}`).toBe(`${label}: ${native.status}`);
    if (stdout) expect(actual.stdout).toBe(native.stdout);
    for (const root of roots) expect(tree(ours, root)).toEqual(tree(theirs, root));
    expect(packedFile(ours)).toEqual(packedFile(theirs));
    for (const next of after) {
      const run = (dir: string) => spawnSync("git", next, { cwd: dir, env: environment }).status;
      expect(`git ${next.join(" ")}: ${run(ours)}`).toBe(`git ${next.join(" ")}: ${run(theirs)}`);
    }
    const rev = (dir: string) =>
      spawnSync("git", ["rev-parse", "--verify", "-q", "refs/heads/main"], { cwd: dir }).stdout;
    expect(String(rev(ours))).toBe(String(rev(theirs)));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** `.git/packed-refs` as `lstat` sees it, and any lock or staging file beside it. */
function packedFile(dir: string) {
  return readdirSync(join(dir, ".git"))
    .filter((name) => name.startsWith("packed-refs"))
    .sort()
    .map((name) => {
      const path = join(dir, ".git", name);
      if (lstatSync(path).isSymbolicLink()) return `${name} -> ${readlinkSync(path).replace(dir, "<dir>")}`;
      return `${name} ${readFileSync(path).toString("latin1")}`;
    });
}

/** `packed-refs` moved to `packed/real` (or along a chain of links) and linked back. */
function linkedPackedRefs(...links: string[]) {
  return (dir: string) => {
    mkdirSync(join(dir, ".git/packed"));
    renameSync(join(dir, ".git/packed-refs"), join(dir, ".git/packed/real"));
    for (const [from, to] of links.map((link) => link.split(" > ")))
      symlinkSync(to!.replace("<dir>", dir), join(dir, ".git", from!));
  };
}

/** Native locks the loose ref before it publishes anything, so a ref it cannot lock keeps both
 * its loose and packed values. */
test.skipIf(process.getuid?.() === 0)(
  "branch -D of a ref whose directory is read-only changes nothing, as native Git does",
  async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-git-ref-delete-"));
    const ours = join(scratch, "waffle");
    const theirs = join(scratch, "native");
    try {
      fixture(ours);
      cpSync(ours, theirs, { recursive: true });
      const before = refState(ours);
      for (const dir of [ours, theirs]) chmodSync(join(dir, ".git/refs/heads"), 0o555);
      const actual = await waffle(ours);
      const native = spawnSync("git", ["branch", "-D", "drop"], { cwd: theirs, env: environment });
      for (const dir of [ours, theirs]) chmodSync(join(dir, ".git/refs/heads"), 0o755);
      expect(actual.status).toBe(native.status ?? -1);
      expect(actual.status).toBe(1);
      expect(actual.stderr).toStartWith("git: could not delete reference refs/heads/drop: cannot lock ref");
      expect(refState(ours)).toEqual(refState(theirs));
      expect(refState(ours)).toEqual(before);
    } finally {
      for (const dir of [ours, theirs])
        if (existsSync(dir)) chmodSync(join(dir, ".git/refs/heads"), 0o755);
      rmSync(scratch, { recursive: true, force: true });
    }
  },
);

/** A filesystem whose writes to `packed-refs.new` stop after `limit` bytes, as a full disk or
 * `RLIMIT_FSIZE` stops them. */
function shortWrites(limit: number): GitFilesystem {
  const { promises } = nodeGitFilesystem;
  return {
    ...nodeGitFilesystem,
    promises: {
      ...promises,
      async writeFile(path, data, options) {
        if (!path.endsWith("/packed-refs.new") || data.length <= limit)
          return promises.writeFile(path, data, options);
        await promises.writeFile(path, typeof data === "string" ? data.slice(0, limit) : data.subarray(0, limit));
        throw Object.assign(new Error(`EFBIG: file too large, write '${path}'`), { code: "EFBIG" });
      },
    },
  };
}

/** Native writes `packed-refs.new` and renames it over `packed-refs`, so a short write leaves
 * the old file whole. Native runs under `prlimit --fsize` where the host has it. */
test("branch -D whose packed-refs write is cut short changes nothing, as native Git does", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-ref-delete-"));
  const ours = join(scratch, "waffle");
  const theirs = join(scratch, "native");
  try {
    fixture(ours);
    cpSync(ours, theirs, { recursive: true });
    const before = refState(ours);
    const actual = await waffle(ours, shortWrites(120));
    expect(actual.status).toBe(1);
    expect(actual.stderr).toStartWith("git: could not delete reference refs/heads/drop: EFBIG");
    expect(refState(ours)).toEqual(before);
    if (spawnSync("prlimit", ["--version"]).status !== 0) return;
    const native = spawnSync(
      "sh",
      ["-c", `trap '' XFSZ; exec prlimit --fsize=120:120 git branch -D drop`],
      { cwd: theirs, env: environment },
    );
    expect(native.status).toBe(1);
    expect(refState(theirs)).toEqual(before);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** Native locks `packed-refs` through its symbolic links (`resolve_symlink`): the lock, the
 * staging file and the rename are beside the file the links name, so the links stay. */
for (const links of [
  ["packed-refs > packed/real"],
  ["packed-refs > <dir>/.git/packed/real"],
  ["packed-refs > packed/hop", "packed/hop > real"],
])
  test(`branch -D through a packed-refs link keeps the link, as native Git does: ${links.join(", ")}`, async () => {
    const linked = linkedPackedRefs(...links);
    await compare(linked, ["branch", "-D", "keep"], ["packed", "refs"]);
    await compare(linked, ["branch", "-D", "drop"], ["packed", "refs"]);
    // Another command holds the lock on the file the links name: native exits 1, keeps both refs.
    const held = (dir: string) => {
      linked(dir);
      writeFileSync(join(dir, ".git/packed/real.lock"), "");
    };
    await compare(held, ["branch", "-D", "drop"], ["packed", "refs"]);
    await compare(held, ["branch", "-D", "keep"], ["packed", "refs"]);
  });

/** Native removes a deleted ref's reflog, then the reflog directories that emptied. */
test("branch -D removes the reflog and its emptied directories, as native Git does", async () => {
  const nested = (dir: string) => {
    execFileSync("git", ["branch", "nest/deep/x", "HEAD~1"], { cwd: dir, env: environment });
    execFileSync("git", ["branch", "nest/kept", "HEAD~1"], { cwd: dir, env: environment });
  };
  await compare(nested, ["branch", "-D", "nest/deep/x"], ["logs", "refs"]);
  await compare(nested, ["branch", "-D", "drop"], ["logs", "refs"], false, [["branch", "drop/sub"]]);
  await compare(
    (dir) => {
      nested(dir);
      execFileSync("git", ["branch", "-D", "nest/kept"], { cwd: dir, env: environment });
    },
    ["branch", "-D", "nest/deep/x"],
    ["logs", "refs"],
  );
});

/** Native reads a symbolic link whose target is a ref name under `refs/` as a symbolic ref to
 * it (`files_read_raw_ref`), and reads through any other link. */
for (const [name, target] of [
  ["drop", "refs/heads/keep"],
  ["drop", "refs/heads/missing"],
  ["alias", "refs/heads/main"],
  ["dangling", "refs/heads/missing"],
  ["through", "keep"],
  ["unmerged", "drop"],
  // A dangling link that is not a ref name is a broken loose ref, which hides the packed one.
  ["drop", "missing"],
  ["keep", "missing"],
  ["keep", "../keep-dir"],
])
  test(`branch -d of a branch ${name} stored as a link to ${target} matches native Git`, async () => {
    const link = (dir: string) => {
      rmSync(join(dir, ".git/refs/heads", name!), { force: true });
      symlinkSync(target!, join(dir, ".git/refs/heads", name!));
    };
    await compare(link, ["branch", "-d", name], ["refs"]);
    await compare(link, ["branch", "-D", name], ["refs"]);
    await compare(link, ["rev-parse", `refs/heads/${name}`], ["refs"], true);
  });

/** Native stages `packed-refs.new` before it removes the reflog, so a staging file it cannot
 * create fails the delete with the reflog kept. */
test("branch -D that cannot stage packed-refs keeps the reflog, as native Git does", async () => {
  const blocked = (dir: string) => writeFileSync(join(dir, ".git/packed-refs.new"), "someone else's\n");
  for (const name of ["drop", "keep"]) await compare(blocked, ["branch", "-D", name], ["logs", "refs"]);
});

/** Native `unlink_or_warn` treats a missing reflog as removed, so its empty directories go. */
test("branch -D with a missing reflog removes its emptied reflog directories, as native Git does", async () => {
  const missing = (dir: string) => {
    execFileSync("git", ["branch", "nest/deep/x", "HEAD~1"], { cwd: dir, env: environment });
    rmSync(join(dir, ".git/logs/refs/heads/nest/deep/x"));
  };
  await compare(missing, ["branch", "-D", "nest/deep/x"], ["logs", "refs"]);
});

/** Native merges the sorted records with the sorted deletions, so one delete removes one of two
 * identical records. */
test("branch -D of a branch packed twice leaves one record, as native Git does", async () => {
  const twice = (dir: string) => {
    const path = join(dir, ".git/packed-refs");
    const lines = readFileSync(path, "latin1").split("\n");
    const record = lines.findIndex((line) => line.endsWith(" refs/heads/keep"));
    lines.splice(record, 0, lines[record]!);
    writeFileSync(path, lines.join("\n"), "latin1");
  };
  await compare(twice, ["branch", "-D", "keep"], ["refs"]);
});

/**
 * `alias` is a link whose literal target is `refs/heads/drop`, which native reads as a symbolic
 * ref to `drop`, while the path it names on disk is a branch literally called `refs/heads/drop`.
 * Checkout must install the commit native does, in HEAD, the index and the work tree.
 */
test("checkout of a branch stored as a link installs the commit native Git does", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-ref-delete-"));
  try {
    const setup = (dir: string) => {
      fixture(dir);
      execFileSync("git", ["branch", "refs/heads/drop", "HEAD~1"], { cwd: dir, env: environment });
      symlinkSync("refs/heads/drop", join(dir, ".git/refs/heads/alias"));
    };
    const ours = join(scratch, "waffle");
    const theirs = join(scratch, "native");
    setup(ours);
    setup(theirs);
    const result = await waffle(ours, nodeGitFilesystem, ["checkout", "alias"]);
    const native = spawnSync("git", ["checkout", "alias"], { cwd: theirs, env: environment });
    const state = (dir: string, status: number | null) => {
      const read = (...args: string[]) => spawnSync("git", args, { cwd: dir, env: environment }).stdout.toString();
      const files = readdirSync(dir).filter((name) => name !== ".git").sort();
      return {
        status,
        head: read("rev-parse", "HEAD"),
        branch: read("symbolic-ref", "-q", "HEAD"),
        index: read("ls-files", "--stage"),
        files: files.map((name) => `${name} ${readFileSync(join(dir, name), "utf8")}`),
      };
    };
    expect(state(ours, result.status)).toEqual(state(theirs, native.status));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** The staging file is held once its exclusive create returns, never before, and a signal
 * removes it before the lock that guards its name. */
test("packed-refs.new is held once it is created and removed before its lock", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-ref-delete-"));
  try {
    const dir = join(scratch, "repo");
    fixture(dir);
    const { promises } = nodeGitFilesystem;
    const writes: string[] = [];
    const watched: GitFilesystem = {
      ...nodeGitFilesystem,
      promises: {
        ...promises,
        async writeFile(path, data, options) {
          if (path.endsWith("/packed-refs.new"))
            writes.push(`${options?.flag ?? "w"} ${heldFiles.has(path)} ${heldFiles.has(`${dir}/.git/packed-refs.lock`)}`);
          return promises.writeFile(path, data, options);
        },
      },
    };
    expect((await waffle(dir, watched, ["branch", "-D", "keep"])).status).toBe(0);
    expect(writes).toEqual(["wx false true", "w true true"]);
    expect(Array.from(heldFiles)).toEqual([]);
    heldFiles.add("/lock");
    heldFiles.add("/lock-guarded.new");
    const removed: string[] = [];
    removeHeldFiles((path) => removed.push(path));
    heldFiles.clear();
    expect(removed).toEqual(["/lock-guarded.new", "/lock"]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

const signalCases = [
  [".git/refs/heads/drop.lock", ["branch", "-D", "drop"]],
  [".git/packed-refs.lock", ["branch", "-D", "drop"]],
  [".git/packed-refs.new", ["branch", "-D", "drop"]],
  [".git/index.lock", ["add", "a"]],
] as const;

/** Run the probe until it stalls, then end it with `signal` once `meanwhile` has run. */
async function signalProbe(
  dir: string,
  mode: "created" | "before",
  suffix: string,
  argv: readonly string[],
  signal: NodeJS.Signals,
  meanwhile = () => {},
) {
  const probe = join(import.meta.dirname, "helpers/signal-create-probe.ts");
  const child = spawn("bun", [probe, mode, suffix].concat(argv), { cwd: dir, env: environment });
  const exited = new Promise<NodeJS.Signals | null>((resolve) =>
    child.on("exit", (_, received) => resolve(received)),
  );
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
    child.once("exit", () => reject(new Error("the probe ended before it stalled")));
  });
  meanwhile();
  child.kill(signal);
  expect(await exited).toBe(signal);
}

/**
 * Native activates a lock or staging file once `open` returns. The probe lets the create return
 * and stalls the next filesystem call, and a signal must remove the file.
 */
for (const [suffix, argv] of signalCases)
  test(`a signal after the create of ${suffix} removes it`, async () => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
      const scratch = mkdtempSync(join(tmpdir(), "waffle-git-ref-delete-"));
      try {
        const dir = join(scratch, "repo");
        fixture(dir);
        writeFileSync(join(dir, "a"), "changed\n");
        const before = refState(dir);
        const path = join(dir, suffix);
        await signalProbe(dir, "created", suffix, argv, signal, () => expect(existsSync(path)).toBe(true));
        expect(`${signal} ${existsSync(path)}`).toBe(`${signal} false`);
        expect(refState(dir)).toEqual(before);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
  });

/**
 * A file is ours only once our exclusive create returns. The probe stalls before its create,
 * another command creates the file meanwhile, and a signal must leave that command's file alone.
 */
for (const [suffix, argv] of signalCases)
  test(`a signal before the create of ${suffix} leaves another command's file`, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-git-ref-delete-"));
    try {
      const dir = join(scratch, "repo");
      fixture(dir);
      writeFileSync(join(dir, "a"), "changed\n");
      const path = join(dir, suffix);
      await signalProbe(dir, "before", suffix, argv, "SIGTERM", () => writeFileSync(path, "theirs\n"));
      expect(existsSync(path) ? readFileSync(path, "utf8") : "removed").toBe("theirs\n");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
