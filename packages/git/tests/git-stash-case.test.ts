import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { runGit } from "../src/git-command.ts";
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
  GIT_AUTHOR_NAME: "Casing",
  GIT_AUTHOR_EMAIL: "casing@example.invalid",
  GIT_COMMITTER_NAME: "Casing",
  GIT_COMMITTER_EMAIL: "casing@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

type Git = (...args: string[]) => string;

function nativeIn(dir: string): Git {
  return (...args) =>
    execFileSync("git", args, { cwd: dir, env: environment, encoding: "utf8", stdio: "pipe" });
}

/**
 * The name the wrapper below compares: upper then lower case, canonically decomposed. For the
 * names these tests use, ASCII letters and `Ä`/`ä`, it agrees with ext4's `utf8` casefolding,
 * which is what the expected results come from. It is not that folding: it differs for some
 * other names, such as a dotless `ı` or one holding a zero-width joiner, which no test uses.
 */
function folded(name: string) {
  return name.toUpperCase().toLowerCase().normalize("NFD");
}

/**
 * `nodeGitFilesystem` below `root` as a filesystem that folds names in some directories shows
 * it, such as an ext4 directory with `+F`: a name finds the entry stored under any folding of it
 * (see `folded`), and a new entry keeps the name it was created with. `folds` says which
 * directories, by stored name relative to `root` (`""` for `root`), fold. Native Git cannot run
 * on it, so the expected results below are native Git 2.56's on real ext4 casefold directories.
 * It relies on the host keeping names apart, which `hostKeepsCase` checks.
 */
function caseFolding(root: string, folds: (dir: string) => boolean): GitFilesystem {
  const stored = (path: string) => {
    if (!path.startsWith(`${root}/`)) return path;
    let found = "";
    for (const name of path.slice(root.length + 1).split("/")) {
      const parent = join(root, found);
      const exact = existsSync(join(parent, name)) || !folds(found);
      const match = exact
        ? name
        : (readdirOrNone(parent).find((entry) => folded(entry) === folded(name)) ?? name);
      found = found ? `${found}/${match}` : match;
    }
    return join(root, found);
  };
  const node = nodeGitFilesystem.promises;
  // Every method returns a promise, as upstream's probe of a promise filesystem expects.
  return {
    caller: nodeGitFilesystem.caller,
    promises: {
      readFile: async (path, encoding) => node.readFile(stored(path), encoding),
      writeFile: async (path, data, options) => node.writeFile(stored(path), data, options),
      rename: async (from, to) => node.rename(stored(from), stored(to)),
      unlink: async (path) => node.unlink(stored(path)),
      readdir: async (path) => node.readdir(stored(path)),
      mkdir: async (path) => node.mkdir(stored(path)),
      rmdir: async (path) => node.rmdir(stored(path)),
      stat: async (path) => node.stat(stored(path)),
      lstat: async (path) => node.lstat(stored(path)),
      readlink: async (path) => node.readlink(stored(path)),
      symlink: async (target, path) => node.symlink(target, stored(path)),
      realpath: async (path) => node.realpath(stored(path)),
    },
  };
}

function readdirOrNone(path: string) {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

/** Whether `dir` keeps names apart that differ only in case, as most Linux filesystems do. */
function keepsCase(dir: string) {
  writeFileSync(join(dir, "case-probe"), "");
  const apart = !existsSync(join(dir, "CASE-PROBE"));
  rmSync(join(dir, "case-probe"));
  return apart;
}

const hostKeepsCase = keepsCase(tmpdir());

const write = (dir: string, files: Record<string, string>) => {
  for (const [path, bytes] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), bytes);
  }
};

/** Rename through another name, as a case-only rename needs on a filesystem that folds names. */
const renameCase = (dir: string, from: string, to: string) => {
  renameSync(join(dir, from), join(dir, `${to}.renaming`));
  renameSync(join(dir, `${to}.renaming`), join(dir, to));
};

const overwritten = (path: string) =>
  `error: The following untracked working tree files would be overwritten by merge:\n\t${path}\nPlease move or remove them before you merge.\nAborting\n`;

const lost = (path: string) =>
  `error: Updating the following directories would lose untracked files in them:\n\t${path}\n\nAborting\n`;

const localChanges = (path: string) =>
  `error: Your local changes to the following files would be overwritten by merge:\n\t${path}\nPlease commit your changes or stash them before you merge.\nAborting\n`;

const everywhere = () => true;

interface Case {
  readonly name: string;
  /** Which directories fold names, by stored name; the work tree is `""`. */
  readonly folds?: (dir: string) => boolean;
  readonly ignoreCase?: boolean;
  /** Run in a repository whose `main` holds `f`; it ends with a stash. */
  readonly setup: (dir: string, git: Git) => void;
  readonly argv?: string[];
  readonly status: number;
  readonly stderr: string;
  /** The work tree's files afterwards, by stored name, a link as `-> <target>`. */
  readonly files: Record<string, string>;
  /** The index's paths afterwards. */
  readonly index: string[];
  readonly kept: boolean;
  /** Whether `AUTO_MERGE` is left, when the case checks it. */
  readonly autoMerge?: boolean;
  /** Where the command runs, by stored name; the work tree is `""`. */
  readonly at?: string;
}

const addN = (dir: string, git: Git) => {
  write(dir, { n: "n stashed\n" });
  git("add", "n");
  git("stash", "-q");
};

/** Commit `d/keep`, stash a new `d/n`, and rename `d` to `D`. */
const addDn = (dir: string, git: Git) => {
  write(dir, { "d/keep": "keep\n" });
  git("add", "d");
  git("commit", "-q", "-m", "d");
  write(dir, { "d/n": "n stashed\n" });
  git("add", "d/n");
  git("stash", "-q");
  renameCase(dir, "d", "D");
};

/** Commit `n`, stash a change to it, and rename it to `N`. */
const changeN = (dir: string, git: Git) => {
  write(dir, { n: "n\n" });
  git("add", "n");
  git("commit", "-q", "-m", "n");
  write(dir, { n: "n\nstashed\n" });
  git("stash", "-q");
  renameCase(dir, "n", "N");
};

/** Stash a new `nn`, then stage `NN`. */
const stageNN = (dir: string, git: Git) => {
  write(dir, { nn: "nn stashed\n" });
  git("add", "nn");
  git("stash", "-q");
  write(dir, { NN: "NN staged\n" });
  git("add", "NN");
};

/**
 * Commit `n`, stash a change to it and a new `m`, then replace `n` with a directory `dir` holding
 * `x` and leave an ignored `m` where the stash adds one.
 */
const directoryForN = (dir: string, git: Git, name: string) => {
  write(dir, { n: "n\n" });
  git("add", "n");
  git("commit", "-q", "-m", "n");
  write(dir, { n: "n stashed\n", m: "m stashed\n" });
  git("add", "m");
  git("stash", "-q");
  rmSync(join(dir, "n"));
  write(dir, { [`${name}/x`]: "x\n", ".git/info/exclude": "m\n", m: "ignored m\n" });
};

const cases: Case[] = [
  {
    name: "a directory N where a tracked n was, which the stash deletes, run from N",
    setup: (dir, git) => {
      write(dir, { n: "n\n" });
      git("add", "n");
      git("commit", "-q", "-m", "n");
      git("rm", "-q", "n");
      git("stash", "-q");
      rmSync(join(dir, "n"));
      mkdirSync(join(dir, "N"));
    },
    at: "N",
    status: 128,
    // Native compares its working directory, `N` as stored, with the index name `n`.
    stderr: localChanges("n"),
    files: { f: "f\n" },
    index: ["f", "n"],
    kept: true,
    autoMerge: false,
  },
  {
    name: "a directory N/x where a tracked n was, which the stash deletes",
    setup: (dir, git) => {
      write(dir, { n: "n\n" });
      git("add", "n");
      git("commit", "-q", "-m", "n");
      git("rm", "-q", "n");
      git("stash", "-q");
      rmSync(join(dir, "n"));
      write(dir, { "N/x": "x\n" });
    },
    status: 128,
    stderr: lost("n"),
    files: { "N/x": "x\n", f: "f\n" },
    index: ["f", "n"],
    kept: true,
    autoMerge: false,
  },
  {
    name: "a directory N/x where a tracked n was, with an ignored m the stash adds",
    setup: (dir, git) => directoryForN(dir, git, "N"),
    status: 128,
    stderr: localChanges("n"),
    files: { "N/x": "x\n", f: "f\n", m: "ignored m\n" },
    index: ["f", "n"],
    kept: true,
    autoMerge: false,
  },
  {
    name: "a directory N/x where a tracked n was, without core.fileMode",
    setup: (dir, git) => {
      git("config", "core.filemode", "false");
      directoryForN(dir, git, "N");
    },
    argv: ["stash", "apply", "--index"],
    status: 128,
    stderr: `${localChanges("n")}Index was not unstashed.\n`,
    files: { "N/x": "x\n", f: "f\n", m: "ignored m\n" },
    index: ["f", "n"],
    kept: true,
    autoMerge: false,
  },
  {
    name: "an untracked N where the stash adds n",
    setup: (dir, git) => {
      addN(dir, git);
      write(dir, { N: "unique\n" });
    },
    status: 128,
    stderr: overwritten("n"),
    files: { N: "unique\n", f: "f\n" },
    index: ["f"],
    kept: true,
  },
  {
    name: "an untracked N where the stash adds n and its index",
    setup: (dir, git) => {
      addN(dir, git);
      write(dir, { N: "unique\n" });
    },
    argv: ["stash", "pop", "--index"],
    status: 128,
    stderr: `${overwritten("n")}Index was not unstashed.\n`,
    files: { N: "unique\n", f: "f\n" },
    index: ["f"],
    kept: true,
  },
  {
    name: "an untracked N where the stash adds n, without core.ignoreCase",
    ignoreCase: false,
    setup: (dir, git) => {
      addN(dir, git);
      write(dir, { N: "unique\n" });
    },
    status: 128,
    stderr: overwritten("n"),
    files: { N: "unique\n", f: "f\n" },
    index: ["f"],
    kept: true,
  },
  {
    name: "an N excluded without core.ignoreCase, where the stash adds n",
    ignoreCase: false,
    setup: (dir, git) => {
      addN(dir, git);
      write(dir, { ".git/info/exclude": "N\n", N: "unique\n" });
    },
    status: 128,
    stderr: overwritten("n"),
    files: { N: "unique\n", f: "f\n" },
    index: ["f"],
    kept: true,
  },
  {
    name: "an untracked N where the stash adds n/x",
    setup: (dir, git) => {
      write(dir, { "n/x": "x stashed\n" });
      git("add", "n");
      git("stash", "-q");
      write(dir, { N: "unique\n" });
    },
    status: 128,
    stderr: overwritten("n"),
    files: { N: "unique\n", f: "f\n" },
    index: ["f"],
    kept: true,
  },
  {
    name: "an untracked directory N where the stash adds n",
    setup: (dir, git) => {
      addN(dir, git);
      write(dir, { "N/inside": "unique\n" });
    },
    status: 128,
    stderr: lost("n"),
    files: { "N/inside": "unique\n", f: "f\n" },
    index: ["f"],
    kept: true,
  },
  {
    name: "an untracked Ä where the stash adds ä",
    setup: (dir, git) => {
      write(dir, { ä: "ä stashed\n" });
      git("add", "ä");
      git("stash", "-q");
      write(dir, { Ä: "unique\n" });
    },
    status: 128,
    stderr: overwritten("ä"),
    files: { Ä: "unique\n", f: "f\n" },
    index: ["f"],
    kept: true,
  },
  {
    name: "an untracked D/n where the stash adds d/n",
    setup: (dir, git) => {
      addDn(dir, git);
      write(dir, { "D/n": "unique\n" });
    },
    status: 128,
    stderr: overwritten("d/n"),
    files: { "D/keep": "keep\n", "D/n": "unique\n", f: "f\n" },
    index: ["d/keep", "f"],
    kept: true,
  },
  {
    name: "a link D/n where the stash adds d/n",
    setup: (dir, git) => {
      addDn(dir, git);
      symlinkSync("target", join(dir, "D/n"));
    },
    status: 128,
    stderr: overwritten("d/n"),
    files: { "D/keep": "keep\n", "D/n": "-> target", f: "f\n" },
    index: ["d/keep", "f"],
    kept: true,
  },
  {
    name: "a tracked, edited D/n where the stash adds d/n",
    setup: (dir, git) => {
      write(dir, { "D/keep": "keep\n", "D/n": "D/n\n" });
      git("add", "D");
      git("commit", "-q", "-m", "D");
      // With core.ignoreCase, native's add would stage d/n under the indexed D.
      write(dir, { "d/n": "n stashed\n" });
      git("-c", "core.ignorecase=false", "add", "d/n");
      git("-c", "core.ignorecase=false", "stash", "-q");
      write(dir, { "D/n": "unique\n" });
    },
    status: 128,
    stderr: overwritten("d/n"),
    files: { "D/keep": "keep\n", "D/n": "unique\n", f: "f\n" },
    index: ["D/keep", "D/n", "f"],
    kept: true,
  },
  {
    name: "an untracked d/N where the stash adds d/n, in a folding d",
    folds: (dir) => dir === "d",
    setup: (dir, git) => {
      write(dir, { "d/keep": "keep\n" });
      git("add", "d");
      git("commit", "-q", "-m", "d");
      write(dir, { "d/n": "n stashed\n" });
      git("add", "d/n");
      git("stash", "-q");
      write(dir, { "d/N": "unique\n" });
    },
    status: 128,
    stderr: overwritten("d/n"),
    files: { "d/N": "unique\n", "d/keep": "keep\n", f: "f\n" },
    index: ["d/keep", "f"],
    kept: true,
  },
  {
    name: "an untracked d/N where the stash adds d/n, in a d that keeps names apart",
    folds: (dir) => dir !== "d",
    setup: (dir, git) => {
      write(dir, { "d/keep": "keep\n" });
      git("add", "d");
      git("commit", "-q", "-m", "d");
      write(dir, { "d/n": "n stashed\n" });
      git("add", "d/n");
      git("stash", "-q");
      write(dir, { "d/N": "unique\n" });
    },
    status: 0,
    stderr: "",
    files: { "d/N": "unique\n", "d/keep": "keep\n", "d/n": "n stashed\n", f: "f\n" },
    index: ["d/keep", "d/n", "f"],
    kept: false,
  },
  {
    name: "an ignored N where the stash adds n",
    setup: (dir, git) => {
      addN(dir, git);
      write(dir, { ".git/info/exclude": "N\n", N: "unique\n" });
    },
    status: 0,
    stderr: "",
    files: { f: "f\n", n: "n stashed\n" },
    index: ["f", "n"],
    kept: false,
  },
  {
    name: "a staged, unchanged N where the stash adds n",
    setup: (dir, git) => {
      addN(dir, git);
      write(dir, { N: "N staged\n" });
      git("add", "N");
    },
    status: 0,
    stderr: "",
    files: { f: "f\n", n: "n stashed\n" },
    index: ["N", "f", "n"],
    kept: false,
  },
  {
    name: "a staged NN renamed to Nn, where the stash adds nn",
    setup: (dir, git) => {
      stageNN(dir, git);
      renameCase(dir, "NN", "Nn");
    },
    status: 0,
    stderr: "",
    files: { f: "f\n", nn: "nn stashed\n" },
    index: ["NN", "f", "nn"],
    kept: false,
  },
  {
    name: "a staged NN that a staged Nn differs from, where the stash adds nn",
    setup: (dir, git) => {
      stageNN(dir, git);
      const other = execFileSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: dir,
        env: environment,
        input: "other\n",
        encoding: "utf8",
      }).trim();
      git("update-index", "--add", "--cacheinfo", `100644,${other},Nn`);
    },
    status: 128,
    stderr: overwritten("nn"),
    files: { NN: "NN staged\n", f: "f\n" },
    index: ["NN", "Nn", "f"],
    kept: true,
  },
  {
    name: "a tracked n renamed to N and edited, where the stash changes n",
    setup: (dir, git) => {
      changeN(dir, git);
      write(dir, { N: "n\nedited\n" });
    },
    status: 128,
    stderr: localChanges("n"),
    files: { N: "n\nedited\n", f: "f\n" },
    index: ["f", "n"],
    kept: true,
  },
  {
    name: "a tracked n renamed to N and written with CRLF, where the stash changes n",
    setup: (dir, git) => {
      git("config", "core.autocrlf", "input");
      changeN(dir, git);
      write(dir, { N: "n\r\n" });
    },
    status: 128,
    stderr: localChanges("n"),
    files: { N: "n\r\n", f: "f\n" },
    index: ["f", "n"],
    kept: true,
  },
  {
    name: "a tracked n renamed to N, where the stash changes n",
    setup: changeN,
    status: 0,
    stderr: "",
    files: { f: "f\n", n: "n\nstashed\n" },
    index: ["f", "n"],
    kept: false,
  },
  {
    name: "an untracked N where the stash restores an untracked n",
    setup: (dir, git) => {
      write(dir, { f: "f stashed\n", n: "n stashed\n" });
      git("stash", "-q", "-u");
      write(dir, { N: "unique\n" });
    },
    status: 128,
    stderr: "n already exists, no checkout\nerror: could not restore untracked files from stash\n",
    files: { N: "unique\n", f: "f stashed\n" },
    index: ["f"],
    kept: true,
  },
];

/** Every file below `dir`, by the name it is stored under, a link as `-> <target>`, `.git` left out. */
function filesIn(dir: string, prefix = ""): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of readdirSync(join(dir, prefix)).toSorted()) {
    const path = prefix ? `${prefix}/${name}` : name;
    if (path === ".git") continue;
    const stats = lstatSync(join(dir, path));
    if (stats.isDirectory()) Object.assign(found, filesIn(dir, path));
    else if (stats.isSymbolicLink()) found[path] = `-> ${readlinkSync(join(dir, path))}`;
    else found[path] = readFileSync(join(dir, path), "utf8");
  }
  return found;
}

/**
 * Native's merge decides with `lstat`, which a folding directory answers with the entry stored
 * under another name, in the last name or a directory above it, and refuses to overwrite local
 * work it finds there, whatever `core.ignoreCase` says. That setting only lets an index entry
 * named but for ASCII case, whose file still holds it, count as the file found, and makes
 * exclude patterns match without case. Waffle compared names exactly: it deleted the untracked or
 * edited file, wrote the stash's, and dropped the stash.
 */
for (const {
  name,
  folds = everywhere,
  ignoreCase = true,
  setup,
  argv = ["stash", "pop"],
  at = "",
  ...expected
} of cases)
  test(`git ${argv.join(" ")} over ${name} matches native on a folding filesystem`, async (t) => {
    if (!hostKeepsCase)
      return t.skip("the temporary directory folds names, which the wrapper models");
    const dir = mkdtempSync(join(tmpdir(), "waffle-git-stash-case-"));
    try {
      const git = nativeIn(dir);
      git("init", "-q", "-b", "main");
      git("config", "core.ignorecase", String(ignoreCase));
      write(dir, { f: "f\n" });
      git("add", "f");
      git("commit", "-q", "-m", "base");
      setup(dir, git);
      const stashes = git("stash", "list");
      const actual = await captureGit((invocation) => runGit(caseFolding(dir, folds), invocation), {
        argv,
        cwd: join(dir, at),
        env: environment,
      });
      assert.deepEqual([actual.status, actual.stderr], [expected.status, expected.stderr]);
      assert.deepEqual(filesIn(dir), expected.files);
      assert.deepEqual(git("ls-files", "-z").split("\0").filter(Boolean), expected.index);
      assert.equal(git("stash", "list"), expected.kept ? stashes : "");
      if (expected.autoMerge !== undefined)
        assert.equal(existsSync(join(dir, ".git/AUTO_MERGE")), expected.autoMerge);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

/**
 * `core.ignoreCase` does not fold names a filesystem keeps apart: native's `lstat` finds nothing
 * at the stash's `n`, so it writes `n` beside the untracked `N` and drops the stash.
 */
test("git stash pop with core.ignoreCase on a case-sensitive filesystem writes n beside N", async (t) => {
  if (!hostKeepsCase) return t.skip("the temporary directory folds names");
  const root = mkdtempSync(join(tmpdir(), "waffle-git-stash-case-"));
  try {
    const [waffle, native] = [join(root, "waffle"), join(root, "native")];
    mkdirSync(waffle);
    const git = nativeIn(waffle);
    git("init", "-q", "-b", "main");
    git("config", "core.ignorecase", "true");
    write(waffle, { f: "f\n" });
    git("add", "f");
    git("commit", "-q", "-m", "base");
    addN(waffle, git);
    write(waffle, { N: "unique\n" });
    cpSync(waffle, native, { recursive: true });
    const expected = spawnSync("git", ["stash", "pop"], {
      cwd: native,
      env: environment,
      encoding: "utf8",
    });
    const actual = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
      argv: ["stash", "pop"],
      cwd: waffle,
      env: environment,
    });
    assert.deepEqual([actual.status, actual.stderr], [0, ""]);
    assert.deepEqual([expected.status, expected.stderr], [0, ""]);
    for (const dir of [waffle, native]) {
      assert.deepEqual(filesIn(dir), { N: "unique\n", f: "f\n", n: "n stashed\n" });
      assert.equal(nativeIn(dir)("stash", "list"), "");
      assert.equal(nativeIn(dir)("status", "--porcelain"), "A  n\n");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Native's `verify_uptodate` finds a directory where a tracked file was changed, whatever it
 * holds and whatever `core.fileMode` says, and refuses before the merge writes anything. Waffle
 * left it to the checkout, which failed after `AUTO_MERGE` was written and the ignored `m` the
 * stash adds was removed.
 */
const directoryVariants = [
  { name: "holding a file", argv: ["stash", "apply"], inside: { "n/x": "x\n" } },
  { name: "that is empty", argv: ["stash", "apply"], inside: {} },
  { name: "that is ignored", argv: ["stash", "apply"], inside: { "n/x": "x\n" }, exclude: "n\n" },
  {
    name: "holding a file",
    argv: ["stash", "apply", "--index"],
    inside: { "n/x": "x\n" },
  },
  { name: "holding a file", argv: ["stash", "pop"], inside: { "n/x": "x\n" } },
  {
    name: "holding a file, without core.fileMode",
    argv: ["stash", "apply"],
    inside: { "n/x": "x\n" },
    fileMode: false,
  },
];

for (const { name, argv, inside, exclude = "", fileMode = true } of directoryVariants)
  test(`git ${argv.join(" ")} over a directory ${name} where a tracked n was matches native`, async () => {
    const root = mkdtempSync(join(tmpdir(), "waffle-git-stash-case-"));
    try {
      const [waffle, native] = [join(root, "waffle"), join(root, "native")];
      mkdirSync(waffle);
      const git = nativeIn(waffle);
      git("init", "-q", "-b", "main");
      git("config", "core.filemode", String(fileMode));
      write(waffle, { f: "f\n" });
      git("add", "f");
      git("commit", "-q", "-m", "base");
      directoryForN(waffle, git, "n");
      rmSync(join(waffle, "n/x"));
      write(waffle, { ...inside, ".git/info/exclude": `m\n${exclude}` });
      cpSync(waffle, native, { recursive: true });
      const expected = spawnSync("git", argv, { cwd: native, env: environment, encoding: "utf8" });
      const actual = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
        argv,
        cwd: waffle,
        env: environment,
      });
      const index = argv.includes("--index") ? "Index was not unstashed.\n" : "";
      for (const { status, stderr } of [expected, actual])
        assert.deepEqual([status, stderr], [128, `${localChanges("n")}${index}`]);
      for (const dir of [waffle, native]) {
        assert.deepEqual(filesIn(dir), { ...inside, f: "f\n", m: "ignored m\n" });
        assert.equal(existsSync(join(dir, ".git/AUTO_MERGE")), false);
        assert.equal(nativeIn(dir)("stash", "list").split("\n").filter(Boolean).length, 1);
        assert.equal(nativeIn(dir)("ls-files"), "f\nn\n");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

/**
 * A directory where a tracked file was, which the stash deletes: native's `deleted_entry` runs
 * `verify_absent_if_directory` before `verify_uptodate`, so a directory holding untracked files
 * or a Git repository loses them, and the directory the command runs in is refused as such.
 */
const deletedVariants = [
  {
    name: "holding an untracked file",
    make: (dir: string) => write(dir, { "n/x": "x\n" }),
    at: "",
    stderr: lost("n"),
  },
  {
    name: "holding a Git repository",
    make: (dir: string) => nativeIn(dir)("init", "-q", "n/r"),
    at: "",
    stderr: lost("n"),
  },
  {
    name: "that the command runs in",
    make: (dir: string) => mkdirSync(join(dir, "n")),
    at: "n",
    stderr: "error: Refusing to remove the current working directory:\n\tn\n\nAborting\n",
  },
  {
    name: "holding a Git repository, excluded by n/",
    make: (dir: string) => {
      nativeIn(dir)("init", "-q", "n/r");
      write(dir, { ".git/info/exclude": "n/\n" });
    },
    at: "",
    stderr: localChanges("n"),
  },
  {
    name: "that the command runs in, excluded by n/",
    make: (dir: string) => {
      mkdirSync(join(dir, "n"));
      write(dir, { ".git/info/exclude": "n/\n" });
    },
    at: "n",
    stderr: localChanges("n"),
  },
];

for (const { name, make, at, stderr } of deletedVariants)
  test(`git stash apply that deletes a tracked n over a directory ${name} matches native`, async () => {
    const root = mkdtempSync(join(tmpdir(), "waffle-git-stash-case-"));
    try {
      const [waffle, native] = [join(root, "waffle"), join(root, "native")];
      mkdirSync(waffle);
      const git = nativeIn(waffle);
      git("init", "-q", "-b", "main");
      write(waffle, { f: "f\n", n: "n\n" });
      git("add", "f", "n");
      git("commit", "-q", "-m", "base");
      git("rm", "-q", "n");
      git("stash", "-q");
      rmSync(join(waffle, "n"));
      make(waffle);
      cpSync(waffle, native, { recursive: true });
      const argv = ["stash", "apply"];
      const expected = spawnSync("git", argv, {
        cwd: join(native, at),
        env: environment,
        encoding: "utf8",
      });
      const actual = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
        argv,
        cwd: join(waffle, at),
        env: environment,
      });
      for (const result of [expected, actual])
        assert.deepEqual([result.status, result.stderr], [128, stderr]);
      for (const dir of [waffle, native]) {
        assert.equal(lstatSync(join(dir, "n")).isDirectory(), true);
        assert.equal(existsSync(join(dir, ".git/AUTO_MERGE")), false);
        assert.equal(nativeIn(dir)("stash", "list").split("\n").filter(Boolean).length, 1);
        assert.equal(nativeIn(dir)("ls-files"), "f\nn\n");
      }
      assert.deepEqual(
        readdirSync(join(waffle, "n")).toSorted(),
        readdirSync(join(native, "n")).toSorted(),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

/**
 * Native matches exclude patterns without case only with `core.ignoreCase` (`WM_CASEFOLD`).
 * Upstream's matcher always ignored case, so an exclude `N` hid an untracked `n`.
 */
for (const ignoreCase of [false, true])
  test(`git status matches an exclude N against n as native does with core.ignoreCase=${ignoreCase}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "waffle-git-stash-case-"));
    try {
      const git = nativeIn(dir);
      git("init", "-q", "-b", "main");
      git("config", "core.ignorecase", String(ignoreCase));
      write(dir, { ".git/info/exclude": "N\n", n: "n\n" });
      const actual = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
        argv: ["status", "--porcelain"],
        cwd: dir,
        env: environment,
      });
      assert.deepEqual([actual.status, actual.stderr], [0, ""]);
      assert.equal(actual.stdout, git("status", "--porcelain"));
      assert.equal(actual.stdout, ignoreCase ? "" : "?? n\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

interface PushCase {
  readonly name: string;
  /** Run in a repository whose `main` holds `f`, with `core.ignoreCase`. */
  readonly setup: (dir: string, git: Git) => void;
  /** What `status --porcelain` prints first. */
  readonly status: string;
  /** The work tree's files after `stash push`, by stored name. */
  readonly files: Record<string, string>;
  readonly index: string[];
  /** `git diff --name-status` from HEAD to the stash's work-tree commit, or no stash. */
  readonly work?: string;
}

/** Commit `from`, then rename it to `to`, which a folding filesystem stores as the same file. */
const renameCommitted = (from: string, to: string) => (dir: string, git: Git) => {
  write(dir, { [from]: "n\n" });
  git("add", from);
  git("commit", "-q", "-m", "n");
  renameCase(dir, from, to);
};

const renameN = renameCommitted("N", "n");

const pushCases: PushCase[] = [
  {
    name: "a tracked N stored as n and edited",
    setup: (dir, git) => {
      renameN(dir, git);
      write(dir, { n: "n\nedited\n" });
    },
    status: " M N\n",
    files: { N: "n\n", f: "f\n" },
    index: ["N", "f"],
    work: "M\tN\n",
  },
  {
    name: "a tracked N stored as n",
    setup: renameN,
    status: "",
    files: { f: "f\n", n: "n\n" },
    index: ["N", "f"],
  },
  {
    name: "a tracked D/a stored as d/a and edited",
    setup: (dir, git) => {
      write(dir, { "D/a": "a\n" });
      git("add", "D");
      git("commit", "-q", "-m", "d");
      renameCase(dir, "D", "d");
      write(dir, { "d/a": "a\nedited\n" });
    },
    status: " M D/a\n",
    files: { "d/a": "a\n", f: "f\n" },
    index: ["D/a", "f"],
    work: "M\tD/a\n",
  },
];

/** A repository on the folding wrapper whose `main` holds `f`, prepared by `setup`. */
function foldingRepository(ignoreCase: boolean, setup: (dir: string, git: Git) => void) {
  const dir = mkdtempSync(join(tmpdir(), "waffle-git-stash-case-"));
  const git = nativeIn(dir);
  git("init", "-q", "-b", "main");
  git("config", "core.ignorecase", String(ignoreCase));
  write(dir, { f: "f\n" });
  git("add", "f");
  git("commit", "-q", "-m", "base");
  setup(dir, git);
  const fs = caseFolding(dir, everywhere);
  const run = (argv: string[], at = "") =>
    captureGit((invocation) => runGit(fs, invocation), {
      argv,
      cwd: join(dir, at),
      env: environment,
    });
  return { dir, git, run };
}

const indexOf = (git: Git) => git("ls-files", "-z").split("\0").filter(Boolean);

/**
 * Native lstats each index entry by its own name, which a folding directory finds under the
 * name it stores, and its untracked walk skips a name the index has under other ASCII case, so a
 * case-only rename is a tracked file. Waffle listed the stored name, so `status` showed `D N` and
 * `?? n`, `stash push` saved a deletion instead of the edit, and `stash push -u` saved `n` as
 * untracked and then unlinked it after its reset had restored `N` there. Like native, the reset
 * unlinks the stored `n` and creates `N`.
 */
for (const { name, setup, ...expected } of pushCases)
  for (const argv of [["status", "--porcelain"], ["stash", "push"], ["stash", "push", "-u"]])
    test(`git ${argv.join(" ")} over ${name} matches native on a folding filesystem`, async (t) => {
      if (!hostKeepsCase)
        return t.skip("the temporary directory folds names, which the wrapper models");
      const { dir, git, run } = foldingRepository(true, setup);
      try {
        const before = filesIn(dir);
        const actual = await run(argv);
        assert.deepEqual([actual.status, actual.stderr], [0, ""]);
        if (argv[0] === "status") {
          assert.equal(actual.stdout, expected.status);
          assert.deepEqual(filesIn(dir), before);
          return;
        }
        assert.deepEqual(filesIn(dir), expected.files);
        assert.deepEqual(indexOf(git), expected.index);
        if (expected.work === undefined) return assert.equal(git("stash", "list"), "");
        assert.equal(git("diff", "--name-status", "HEAD", "stash@{0}"), expected.work);
        if (argv.includes("-u")) assert.equal(git("ls-tree", "-r", "stash@{0}^3"), "");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

/**
 * Native's `update-index` reads each changed path by its own name. With an index entry `N`
 * deleted and its file stored as an untracked `n`, it finds `n` and saves HEAD's `N` in the
 * work-tree commit; `-u` also saves `n`, removes it, then resets and writes `N`. Waffle's
 * work-tree commit deleted `N`, and with `-u` it removed `n` after its reset had written `N`
 * there, so the work tree lost the tracked file. With `core.ignoreCase` false, which `git init`
 * never sets on such a directory, native still finds the edited `N` that way and lists `n` as
 * untracked too, where Waffle saved a deletion and its reset wrote over the edit.
 */
const foundByName = [
  {
    name: "an untracked n where N was staged as deleted",
    ignoreCase: true,
    setup: (dir: string, git: Git) => {
      renameN(dir, git);
      git("rm", "-q", "--cached", "N");
    },
    status: "D  N\n?? n\n",
    work: "",
    index: "D\tN\n",
  },
  {
    name: "a tracked N stored as n and edited, without core.ignoreCase",
    ignoreCase: false,
    setup: (dir: string, git: Git) => {
      renameN(dir, git);
      write(dir, { n: "n\nedited\n" });
    },
    status: " M N\n?? n\n",
    work: "M\tN\n",
    index: "",
  },
];

for (const { name, ignoreCase, setup, status, work, index } of foundByName)
  for (const argv of [["stash", "push"], ["stash", "push", "-u"]])
    test(`git ${argv.join(" ")} over ${name} saves what native does`, async (t) => {
      if (!hostKeepsCase)
        return t.skip("the temporary directory folds names, which the wrapper models");
      const { dir, git, run } = foldingRepository(ignoreCase, setup);
      try {
        const listed = await run(["status", "--porcelain"]);
        assert.deepEqual([listed.status, listed.stdout, listed.stderr], [0, status, ""]);
        const actual = await run(argv);
        assert.deepEqual([actual.status, actual.stderr], [0, ""]);
        assert.deepEqual(filesIn(dir), { N: "n\n", f: "f\n" });
        assert.deepEqual(indexOf(git), ["N", "f"]);
        assert.equal(git("diff", "--name-status", "HEAD", "stash@{0}"), work);
        assert.equal(git("diff", "--name-status", "HEAD", "stash@{0}^2"), index);
        if (argv.includes("-u"))
          assert.equal(git("ls-tree", "-r", "--name-only", "stash@{0}^3"), "n\n");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

const renameD = (dir: string, git: Git) => {
  write(dir, { "D/a": "a\n" });
  git("add", "D");
  git("commit", "-q", "-m", "d");
  renameCase(dir, "D", "d");
  write(dir, { "d/a": "a\nedited\n" });
};

const edited = (from: string, to: string) => (dir: string, git: Git) => {
  renameCommitted(from, to)(dir, git);
  write(dir, { [to]: "n\nedited\n" });
};

/**
 * With `core.ignoreCase`, native `add` matches an operand against index names exactly, so the
 * work tree's spelling of a case-only rename stages nothing, and it exists, so `add` exits 0;
 * the index's spelling stages the edit. Waffle refused the stored spelling with `pathspec 'n'
 * did not match any files`, since the status walk drops it as the index entry's alias. The
 * staged paths are native Git 2.56's on ext4 casefold.
 */
type CaseOperand = readonly [string, (dir: string, git: Git) => void, string, string];

const caseOperands: readonly CaseOperand[] = [
  ["N stored as n", edited("N", "n"), "n", ""],
  ["N stored as n", edited("N", "n"), "N", "N\n"],
  ["n stored as N", edited("n", "N"), "N", ""],
  ["n stored as N", edited("n", "N"), "n", "n\n"],
  ["D/a stored as d/a", renameD, "d/a", ""],
  ["D/a stored as d/a", renameD, "d", ""],
  ["D/a stored as d/a", renameD, "D/a", "D/a\n"],
  ["D/a stored as d/a", renameD, "D", "D/a\n"],
];

for (const [name, setup, operand, staged] of caseOperands)
  test(`git add -- ${operand} over ${name} stages what native does`, async (t) => {
    if (!hostKeepsCase)
      return t.skip("the temporary directory folds names, which the wrapper models");
    const { dir, git, run } = foldingRepository(true, setup);
    try {
      const added = await run(["add", "--", operand]);
      assert.deepEqual([added.status, added.stdout, added.stderr], [0, "", ""]);
      assert.equal(git("diff", "--cached", "--name-only"), staged);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

/**
 * Native lstats a tracked file the listing lacks by its own name, and an error other than a
 * missing file, here a directory that can be listed but not searched, prints `perror`'s line
 * and lists no row for it, while a file deleted from a searchable directory stays deleted.
 * It reports them in index order, by bytes, so `D.note/f` comes before `D/f`, though the walk
 * reaches `D` first. Files under `A/B` and `A/C`, gone with their directories, are reported
 * for the unsearchable `A` they were in. Waffle's lookup by name failed the whole command.
 */
test("git status over deleted files in an unsearchable directory matches native", {
  skip: process.getuid?.() === 0,
}, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-status-search-"));
  const searchless = ["A", "D", "D.note"];
  const repository = (who: string) => {
    const dir = join(scratch, who);
    mkdirSync(dir);
    const git = nativeIn(dir);
    git("init", "-q", "-b", "main");
    write(dir, { "D/f": "f\n", "D/g": "g\n", "D/h": "h\n", "D.note/f": "f\n", "E/f": "f\n" });
    write(dir, { "E/g": "g\n", "A/B/f": "f\n", "A/C/g": "g\n" });
    git("add", "A", "D", "D.note", "E");
    git("commit", "-q", "-m", "d");
    for (const path of ["A/B", "A/C", "D/f", "D/g", "D/h", "D.note/f", "E/g"])
      rmSync(join(dir, path), { recursive: true });
    for (const unsearchable of searchless) chmodSync(join(dir, unsearchable), 0o444);
    return dir;
  };
  const argv = ["status", "--porcelain", "--untracked-files=all"];
  try {
    const native = spawnSync("git", argv, {
      cwd: repository("native"),
      env: environment,
      encoding: "utf8",
    });
    const unreadable = ["A/B/f", "A/C/g", "D.note/f", "D/f", "D/g", "D/h"];
    const denied = unreadable.map((path) => `${path}: Permission denied\n`).join("");
    const expected = [0, " D E/g\n", denied];
    assert.deepEqual([native.status, native.stdout, native.stderr], expected);
    const ours = repository("waffle");
    const actual = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
      argv,
      cwd: ours,
      env: environment,
    });
    assert.deepEqual([actual.status, actual.stdout, actual.stderr], expected);
  } finally {
    for (const who of ["native", "waffle"])
      for (const unsearchable of searchless)
        if (existsSync(join(scratch, who, unsearchable)))
          chmodSync(join(scratch, who, unsearchable), 0o755);
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** A repository whose `D` can be listed but not searched, after `setup` ran in it. */
interface Unsearchable {
  readonly name: string;
  readonly setup: (dir: string, git: Git) => void;
  readonly argv: string[];
  readonly expected: [number, string, string];
  /** `git diff --cached --name-status` afterwards; the failing pushes leave the index alone. */
  readonly index: string;
}

interface Run {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const denied = (...paths: string[]) => paths.map((path) => `${path}: Permission denied\n`).join("");
const cannotProcess = (path: string) =>
  `error: lstat("${path}"): Permission denied\nfatal: Unable to process path ${path}\n` +
  "Cannot save the current worktree state\n";

/** `D/a` edited and `D/new` added, both staged, then removed with `D/f`. */
function stagedInUnsearchable(dir: string, git: Git) {
  write(dir, { "D/a": "a\n", "D/f": "f\n" });
  git("add", "D");
  git("commit", "-q", "-m", "d");
  write(dir, { "D/a": "a2\n", "D/new": "new\n" });
  git("add", "D");
  for (const path of ["D/a", "D/new", "D/f"]) rmSync(join(dir, path));
}

/** `D/f` and `D/g` removed, and `x` edited but not staged. */
function editedBesideUnsearchable(dir: string, git: Git) {
  write(dir, { "D/f": "f\n", "D/g": "g\n", x: "x\n" });
  git("add", "D", "x");
  git("commit", "-q", "-m", "d");
  write(dir, { x: "x2\n" });
  for (const path of ["D/f", "D/g"]) rmSync(join(dir, path));
}

const stagedIndex = "M\tD/a\nA\tD/new\n";
const unsearchables: Unsearchable[] = [
  {
    name: "status keeps staged files",
    setup: stagedInUnsearchable,
    argv: ["status", "--porcelain", "--untracked-files=all"],
    expected: [0, "M  D/a\nA  D/new\n", denied("D/a", "D/f", "D/new")],
    index: stagedIndex,
  },
  {
    name: "stash push with staged files fails quietly",
    setup: stagedInUnsearchable,
    argv: ["stash", "push"],
    expected: [128, "", cannotProcess("D/a")],
    index: stagedIndex,
  },
  {
    name: "stash with staged files fails quietly",
    setup: stagedInUnsearchable,
    argv: ["stash"],
    expected: [1, "", cannotProcess("D/a")],
    index: stagedIndex,
  },
  {
    name: "stash push with an unstaged edit fails",
    setup: editedBesideUnsearchable,
    argv: ["stash", "push"],
    expected: [128, "", denied("D/f", "D/g") + denied("D/f", "D/g") + cannotProcess("D/f")],
    index: "",
  },
];

/**
 * Native looks up each tracked file the listing lacks by name; one in a directory that can be
 * listed but not searched has no work-tree side, so `status` keeps only its staged change and
 * `stash push` refuses before saving anything. Its quiet check of the index against HEAD comes
 * first, so with staged changes it fails without the `perror` lines.
 */
for (const { name, setup, argv, expected, index } of unsearchables)
  test(`git ${name} when D cannot be searched, as native`, {
    skip: process.getuid?.() === 0,
  }, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-git-unsearchable-"));
    const repository = (who: string) => {
      const dir = join(scratch, who);
      mkdirSync(dir);
      const git = nativeIn(dir);
      git("init", "-q", "-b", "main");
      setup(dir, git);
      chmodSync(join(dir, "D"), 0o444);
      return { dir, git };
    };
    const outcome = (dir: string, git: Git, run: Run) => {
      chmodSync(join(dir, "D"), 0o755);
      const stashed = spawnSync("git", ["rev-parse", "-q", "--verify", "refs/stash"], {
        cwd: dir,
        env: environment,
      }).status;
      const cached = git("diff", "--cached", "--name-status");
      return [run.status, run.stdout, run.stderr, cached, stashed];
    };
    try {
      const native = repository("native");
      const nativeRun = spawnSync("git", argv, {
        cwd: native.dir,
        env: environment,
        encoding: "utf8",
      });
      const wanted = [...expected, index, 1];
      assert.deepEqual(outcome(native.dir, native.git, nativeRun), wanted);
      const ours = repository("waffle");
      const actual = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
        argv,
        cwd: ours.dir,
        env: environment,
      });
      assert.deepEqual(outcome(ours.dir, ours.git, actual), wanted);
    } finally {
      for (const who of ["native", "waffle"])
        if (existsSync(join(scratch, who, "D"))) chmodSync(join(scratch, who, "D"), 0o755);
      rmSync(scratch, { recursive: true, force: true });
    }
  });

interface RoundTrip {
  readonly name: string;
  readonly setup: (dir: string, git: Git) => void;
  /** What `status --porcelain` prints before the push and after the pop. */
  readonly status: string;
  /** The work tree's files after `stash push -u`, by stored name. */
  readonly pushed: Record<string, string>;
  readonly index: string[];
  /** `git diff --name-status` from HEAD to the stash's work-tree commit. */
  readonly work: string;
  /** The work tree's files after `stash pop`, by stored name. */
  readonly popped: Record<string, string>;
}

const roundTrips: RoundTrip[] = [
  {
    name: "a tracked n stored as N and edited",
    setup: (dir, git) => {
      renameCommitted("n", "N")(dir, git);
      write(dir, { N: "n\nedited\n" });
    },
    status: " M n\n",
    pushed: { f: "f\n", n: "n\n" },
    index: ["f", "n"],
    work: "M\tn\n",
    popped: { f: "f\n", n: "n\nedited\n" },
  },
  {
    name: "a tracked N stored as n and edited",
    setup: (dir, git) => {
      renameN(dir, git);
      write(dir, { n: "n\nedited\n" });
    },
    status: " M N\n",
    pushed: { N: "n\n", f: "f\n" },
    index: ["N", "f"],
    work: "M\tN\n",
    popped: { N: "n\nedited\n", f: "f\n" },
  },
  {
    name: "an edited d/b beside D/a, both stored in d",
    setup: (dir, git) => {
      write(dir, { "d/a": "a\n", "d/b": "b\n" });
      const a = git("hash-object", "-w", "d/a").trim();
      const b = git("hash-object", "-w", "d/b").trim();
      git("update-index", "--add", "--cacheinfo", `100644,${a},D/a`);
      git("update-index", "--add", "--cacheinfo", `100644,${b},d/b`);
      git("commit", "-q", "-m", "d");
      write(dir, { "d/b": "b\nedited\n" });
    },
    status: " M d/b\n",
    pushed: { "d/a": "a\n", "d/b": "b\n", f: "f\n" },
    index: ["D/a", "d/b", "f"],
    work: "M\td/b\n",
    popped: { "d/a": "a\n", "d/b": "b\nedited\n", f: "f\n" },
  },
];

/**
 * A case-only rename survives `stash push -u` and `stash pop` as it does in native Git 2.56 on
 * ext4 casefold: the index's spelling finds the file whichever way the case changed, and a
 * directory the index spells two ways keeps both. Waffle respelled a listed name, or a whole
 * directory, to the index's, which missed a lower-case index name and turned `d/b` under a
 * respelled `D` into an untracked `D/b`, so the pop refused and kept the stash.
 */
for (const { name, setup, ...expected } of roundTrips)
  test(`git stash push -u and pop over ${name} match native on a folding filesystem`, async (t) => {
    if (!hostKeepsCase)
      return t.skip("the temporary directory folds names, which the wrapper models");
    const { dir, git, run } = foldingRepository(true, setup);
    try {
      const before = await run(["status", "--porcelain"]);
      assert.deepEqual([before.status, before.stdout, before.stderr], [0, expected.status, ""]);
      const pushed = await run(["stash", "push", "-u"]);
      assert.deepEqual([pushed.status, pushed.stderr], [0, ""]);
      assert.deepEqual(filesIn(dir), expected.pushed);
      assert.deepEqual(indexOf(git), expected.index);
      assert.equal(git("diff", "--name-status", "HEAD", "stash@{0}"), expected.work);
      assert.equal(git("ls-tree", "-r", "stash@{0}^3"), "");
      const popped = await run(["stash", "pop"]);
      assert.deepEqual([popped.status, popped.stderr], [0, ""]);
      assert.deepEqual(filesIn(dir), expected.popped);
      assert.equal(git("stash", "list"), "");
      const after = await run(["status", "--porcelain"]);
      assert.deepEqual([after.status, after.stdout, after.stderr], [0, expected.status, ""]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

/**
 * Run from `d`, which a folding directory finds for HEAD's `D`, `stash push -u` saves the
 * untracked `d/loose` and keeps the working directory, as native does: its cleanup removes
 * only directories that are not the working directory, whatever name reaches them. Waffle
 * protected it only by spelling, so it removed `d` and its reset created a new one, and the
 * shell's working directory was gone.
 */
test("git stash push -u run from a directory stored as d for HEAD's D keeps it", async (t) => {
  if (!hostKeepsCase)
    return t.skip("the temporary directory folds names, which the wrapper models");
  const { dir, git, run } = foldingRepository(true, (dir, git) => {
    write(dir, { "D/x": "x\n" });
    git("add", "D");
    git("commit", "-q", "-m", "d");
    renameCase(dir, "D", "d");
    rmSync(join(dir, "d/x"));
    write(dir, { "d/loose": "l\n" });
  });
  try {
    const inode = lstatSync(join(dir, "d")).ino;
    const pushed = await run(["stash", "push", "-u"], "d");
    assert.deepEqual([pushed.status, pushed.stderr], [0, ""]);
    assert.equal(lstatSync(join(dir, "d")).ino, inode);
    assert.deepEqual(filesIn(dir), { "d/x": "x\n", f: "f\n" });
    assert.deepEqual(indexOf(git), ["D/x", "f"]);
    assert.equal(git("ls-tree", "-r", "--name-only", "stash@{0}^3"), "d/loose\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
