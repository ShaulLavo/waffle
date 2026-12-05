import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRuntime, type Runtime } from "@waffle-os/runtime";
import { runGit } from "../src/git-command.ts";
import { gitFilesystem } from "../src/git-filesystem.ts";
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
  GIT_AUTHOR_NAME: "Branch delete",
  GIT_AUTHOR_EMAIL: "branch@example.invalid",
  GIT_COMMITTER_NAME: "Branch delete",
  GIT_COMMITTER_EMAIL: "branch@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

function git(dir: string, ...args: string[]) {
  return execFileSync("git", ["-C", dir].concat(args), { env: environment, encoding: "utf8" });
}

/** `main` checked out, `merged` at it, and `unmerged` one commit ahead. */
function fixture(dir: string) {
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "base");
  git(dir, "branch", "merged");
  git(dir, "checkout", "-q", "-b", "unmerged");
  git(dir, "commit", "-q", "--allow-empty", "-m", "side");
  git(dir, "checkout", "-q", "main");
}

function upstream(dir: string, name: string, remote: string, merge: string) {
  git(dir, "config", `branch.${name}.remote`, remote);
  git(dir, "config", `branch.${name}.merge`, merge);
}

/** What a delete leaves: the named refs as stored, HEAD, and the repository's config. */
function state(dir: string, refs: readonly string[]) {
  const packed = existsSync(join(dir, ".git/packed-refs"))
    ? readFileSync(join(dir, ".git/packed-refs"), "utf8")
    : "";
  return {
    refs: refs.map((ref) => {
      const loose = join(dir, ".git", ref);
      if (existsSync(loose)) return readFileSync(loose, "utf8");
      return packed.split("\n").some((line) => line.slice(41) === ref) ? "packed" : "-";
    }),
    head: readFileSync(join(dir, ".git/HEAD"), "utf8"),
    config: git(dir, "config", "--list", "--local"),
  };
}

interface Options {
  /** Variables added to the environment both engines run in. */
  readonly env?: Readonly<Record<string, string>>;
  /** Whether to compare stderr, which a corrupt repository makes native word its own way. */
  readonly stderr?: boolean;
}

/**
 * Run `argv` through native Git and Waffle on two copies of one fixture, and compare the exit
 * status, stdout, stderr with the work tree's path replaced, and the refs, HEAD and config.
 */
async function compare(
  argv: readonly string[],
  setup: (dir: string) => void,
  refs: readonly string[] = [`refs/heads/${argv.at(-1)}`],
  options: Options = {},
) {
  const env = Object.assign({}, environment, options.env);
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-branch-delete-"));
  try {
    const source = join(scratch, "source");
    mkdirSync(source);
    fixture(source);
    setup(source);
    const run = async (engine: "native" | "waffle") => {
      const dir = join(scratch, engine);
      cpSync(source, dir, { recursive: true, verbatimSymlinks: true });
      const result =
        engine === "native"
          ? spawnSync("git", argv, { cwd: dir, env, encoding: "utf8" })
          : await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
              argv,
              cwd: dir,
              env,
            });
      return {
        status: result.status,
        stdout: result.stdout,
        stderr: options.stderr === false ? "" : result.stderr.replaceAll(dir, "<dir>"),
        ...state(dir, refs),
      };
    };
    assert.deepEqual(await run("waffle"), await run("native"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("branch -d of a merged branch reports its abbreviated commit, as native Git does", () =>
  compare(["branch", "-d", "merged"], () => undefined));

test("branch -d of a packed merged branch reports its abbreviated commit, as native Git does", () =>
  compare(["branch", "-d", "merged"], (dir) => git(dir, "pack-refs", "--all")));

test("branch -d of an unmerged branch prints native's error and hints", () =>
  compare(["branch", "-d", "unmerged"], () => undefined));

test("branch -d of an unmerged branch drops the hints when advice.forceDeleteBranch is false", () =>
  compare(["branch", "-d", "unmerged"], (dir) =>
    git(dir, "config", "advice.forceDeleteBranch", "false"),
  ));

test("branch -d of a missing branch prints native's error", () =>
  compare(["branch", "-d", "absent"], () => undefined));

test("branch -d of the checked-out branch names the worktree, as native Git does", () =>
  compare(["branch", "-d", "main"], () => undefined));

test("branch -d of a dangling symbolic branch reports its target, as native Git does", () =>
  compare(["branch", "-d", "alias"], (dir) =>
    git(dir, "symbolic-ref", "refs/heads/alias", "refs/heads/absent"),
  ));

/**
 * Native `branch_merged` checks a branch against its upstream when that resolves to a commit,
 * else HEAD, and warns when the two disagree.
 */
test("branch -d of a branch merged into its upstream but not HEAD deletes it with a warning", () =>
  compare(["branch", "-d", "unmerged"], (dir) => {
    git(dir, "branch", "upstream", "unmerged");
    upstream(dir, "unmerged", ".", "refs/heads/upstream");
  }));

test("branch -d of a branch merged into HEAD but not its upstream keeps it with a warning", () =>
  compare(["branch", "-d", "unmerged"], (dir) => {
    git(dir, "branch", "upstream");
    upstream(dir, "unmerged", ".", "refs/heads/upstream");
    git(dir, "merge", "-q", "--ff-only", "unmerged");
  }));

test("branch -d of a branch whose upstream is missing checks it against HEAD", () =>
  compare(["branch", "-d", "merged"], (dir) =>
    upstream(dir, "merged", ".", "refs/heads/absent"),
  ));

test("branch -d of a branch whose local upstream is a short name finds the ref it abbreviates", () =>
  compare(["branch", "-d", "unmerged"], (dir) => {
    git(dir, "branch", "upstream", "unmerged");
    upstream(dir, "unmerged", ".", "upstream");
  }));

test("branch -d names the end of a symbolic upstream's chain in its warning", () =>
  compare(["branch", "-d", "unmerged"], (dir) => {
    git(dir, "branch", "upstream", "unmerged");
    git(dir, "symbolic-ref", "refs/heads/up", "refs/heads/upstream");
    upstream(dir, "unmerged", ".", "refs/heads/up");
  }));

test("branch -d maps a remote upstream through the remote's fetch refspec", () =>
  compare(["branch", "-d", "unmerged"], (dir) => {
    git(dir, "config", "remote.origin.url", "https://example.invalid/repo.git");
    git(dir, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
    git(dir, "update-ref", "refs/remotes/origin/side", "unmerged");
    upstream(dir, "unmerged", "origin", "refs/heads/side");
  }));

test("branch -d of a branch whose remote upstream no refspec maps checks it against HEAD", () =>
  compare(["branch", "-d", "unmerged"], (dir) => {
    git(dir, "config", "remote.origin.url", "https://example.invalid/repo.git");
    git(dir, "update-ref", "refs/remotes/origin/side", "unmerged");
    upstream(dir, "unmerged", "origin", "refs/heads/side");
  }));

test("branch -d of a branch that names no commit fails as native Git does", () =>
  compare(["branch", "-d", "blob"], (dir) => {
    const blob = execFileSync("git", ["-C", dir, "hash-object", "-w", "--stdin"], {
      env: environment,
      input: "blob\n",
      encoding: "utf8",
    }).trim();
    // Native `update-ref` refuses a branch that names no commit, so write it directly.
    writeFileSync(join(dir, ".git/refs/heads/blob"), `${blob}\n`);
  }));

test("branch -d of a branch whose object is missing fails as native Git does", () =>
  compare(["branch", "-d", "missing"], (dir) =>
    writeFileSync(join(dir, ".git/refs/heads/missing"), `${"1234567890".repeat(4)}\n`),
  ));

test("branch -d of a branch at a tag of a blob names the tag as a blob, as native Git does", () =>
  compare(["branch", "-d", "tagged"], (dir) => {
    const blob = execFileSync("git", ["-C", dir, "hash-object", "-w", "--stdin"], {
      env: environment,
      input: "blob\n",
      encoding: "utf8",
    }).trim();
    git(dir, "tag", "-a", "-m", "blob", "blob-tag", blob);
    writeFileSync(join(dir, ".git/refs/heads/tagged"), git(dir, "rev-parse", "blob-tag"));
  }));

test("branch -d of a branch at a tag of a merged commit reports the tag, as native Git does", () =>
  compare(["branch", "-d", "tagged"], (dir) => {
    git(dir, "tag", "-a", "-m", "base", "base-tag", "main");
    writeFileSync(join(dir, ".git/refs/heads/tagged"), git(dir, "rev-parse", "base-tag"));
  }));

/** HEAD names `main` through the symbolic branch `alias`, so native has `main` checked out. */
function headThroughAlias(dir: string) {
  git(dir, "symbolic-ref", "refs/heads/alias", "refs/heads/main");
  git(dir, "symbolic-ref", "HEAD", "refs/heads/alias");
}

test("branch -D of the branch HEAD reaches through a symbolic branch refuses it", () =>
  compare(["branch", "-D", "main"], headThroughAlias, ["refs/heads/alias", "refs/heads/main"]));

test("branch -D of the symbolic branch HEAD names deletes it, as native Git does", () =>
  compare(["branch", "-D", "alias"], headThroughAlias, ["refs/heads/alias", "refs/heads/main"]));

/**
 * Native grafts a commit listed in `.git/shallow` as having no parents, so a branch behind the
 * shallow boundary is not merged into a tip above it.
 */
test("branch -d of a branch behind its upstream's shallow boundary keeps it, as native Git does", () =>
  compare(["branch", "-d", "unmerged"], (dir) => {
    git(dir, "checkout", "-q", "-b", "upstream", "unmerged");
    git(dir, "commit", "-q", "--allow-empty", "-m", "boundary");
    git(dir, "checkout", "-q", "main");
    upstream(dir, "unmerged", ".", "refs/heads/upstream");
    writeFileSync(join(dir, ".git/shallow"), git(dir, "rev-parse", "upstream"));
  }));

function origin(dir: string, ...fetch: string[]) {
  git(dir, "config", "remote.origin.url", "https://example.invalid/repo.git");
  for (const spec of fetch) git(dir, "config", "--add", "remote.origin.fetch", spec);
  git(dir, "update-ref", "refs/remotes/origin/side", "unmerged");
  upstream(dir, "unmerged", "origin", "refs/heads/side");
}

/**
 * Native `refspec_find_negative_match` maps the merge ref back through each positive refspec
 * and drops the upstream when a negative refspec matches the result. It compares a wildcard's
 * destination with the merge ref, so only an exact mapping is excluded.
 */
test("branch -d of a branch whose exact upstream mapping a negative refspec excludes checks HEAD", () =>
  compare(["branch", "-d", "unmerged"], (dir) =>
    origin(dir, "+refs/heads/side:refs/remotes/origin/side", "^refs/heads/side"),
  ));

test("branch -d keeps a wildcard upstream mapping a negative refspec names, as native Git does", () =>
  compare(["branch", "-d", "unmerged"], (dir) =>
    origin(dir, "+refs/heads/*:refs/remotes/origin/*", "^refs/heads/side"),
  ));

test("branch -d of a branch a negative pattern excludes from an exact mapping checks HEAD", () =>
  compare(["branch", "-d", "unmerged"], (dir) =>
    origin(dir, "^refs/heads/s*", "+refs/heads/side:refs/remotes/origin/side"),
  ));

/**
 * Native `query_refspecs` takes the first refspec that maps the merge ref, and an empty
 * destination maps it to "", which names no ref, so the branch is checked against HEAD. The
 * wildcard after it would map it to `origin/side`, which contains the branch.
 */
test("branch -d with an empty fetch destination first checks HEAD, as native Git does", () =>
  compare(["branch", "-d", "unmerged"], (dir) =>
    origin(dir, "refs/heads/side:", "+refs/heads/*:refs/remotes/origin/*"),
  ));

/**
 * Native `read_config` meets the remote keys in file order: a `fetch` without a value or a
 * refspec it refuses ends the command, `[remote.<name>]` names a remote as `[remote "<name>"]`
 * does, a name starting with `/` is skipped with a warning per key, and `[remote]` names none.
 */
for (const [label, text, stderr] of [
  // Waffle words a fatal error `git: ...`, not native's `fatal: ...`.
  ["a fetch without a value", '[remote "other"]\n\turl = x\n\tfetch\n', false],
  ["an invalid refspec under [remote.other]", "[remote.other]\n\tfetch = ^\n", false],
  [
    "an invalid refspec under a remote named /other",
    '[remote "/other"]\n\turl = x\n\tfetch = ^\n',
    true,
  ],
  ["an invalid refspec under [remote]", "[remote]\n\tfetch = ^\n", true],
] as const)
  test(`branch -d with ${label} in the config matches native Git`, () =>
    compare(
      ["branch", "-d", "merged"],
      (dir) => appendFileSync(join(dir, ".git/config"), text),
      undefined,
      { stderr },
    ));

/**
 * Native skips a pack whose index it cannot read while it looks for a unique abbreviation, and
 * describes the branch before it changes anything.
 */
test("branch -d with an unreadable pack index still reports the abbreviated commit", () =>
  compare(
    ["branch", "-d", "merged"],
    (dir) => {
      const blob = execFileSync("git", ["-C", dir, "hash-object", "-w", "--stdin"], {
        env: environment,
        input: "packed\n",
        encoding: "utf8",
      });
      const pack = execFileSync("git", ["-C", dir, "pack-objects", ".git/objects/pack/pack"], {
        env: environment,
        input: blob,
        encoding: "utf8",
      }).trim();
      // Git writes the index read-only, so replace it.
      const index = join(dir, `.git/objects/pack/pack-${pack}.idx`);
      rmSync(index);
      writeFileSync(index, "truncated");
    },
    undefined,
    { stderr: false },
  ));

for (const abbrev of ["12", "no"])
  test(`branch -d reports the commit abbreviated to core.abbrev=${abbrev}`, () =>
    compare(["branch", "-d", "merged"], (dir) => git(dir, "config", "core.abbrev", abbrev)));

test("branch -d of an unmerged branch gives no hints when GIT_ADVICE is false", () =>
  compare(["branch", "-d", "unmerged"], () => undefined, undefined, { env: { GIT_ADVICE: "0" } }));

test("branch -d of an unmerged branch keeps the hint but not how to disable it when advice is on", () =>
  compare(["branch", "-d", "unmerged"], (dir) =>
    git(dir, "config", "advice.forceDeleteBranch", "true"),
  ));

/** Native compares a branch with HEAD only when HEAD is a commit, so an unborn HEAD gives no
 * warning. */
test("branch -d with an unborn HEAD deletes a branch merged into its upstream without a warning", () =>
  compare(["branch", "-d", "unmerged"], (dir) => {
    git(dir, "branch", "upstream", "unmerged");
    upstream(dir, "unmerged", ".", "refs/heads/upstream");
    git(dir, "symbolic-ref", "HEAD", "refs/heads/unborn");
  }));

/**
 * A lone `@` in a refspec is `HEAD`, as native `parse_refspec` reads it, so `^@` excludes the
 * `HEAD` mapping an upstream of `HEAD` goes through, and the branch is checked against HEAD.
 */
test("branch -d of a branch whose HEAD upstream mapping ^@ excludes checks HEAD", () =>
  compare(["branch", "-d", "unmerged"], (dir) => {
    git(dir, "config", "remote.alpha.url", "https://example.invalid/repo.git");
    git(dir, "config", "--add", "remote.alpha.fetch", "+HEAD:refs/remotes/alpha/HEAD");
    git(dir, "config", "--add", "remote.alpha.fetch", "^@");
    git(dir, "update-ref", "refs/remotes/alpha/HEAD", "unmerged");
    upstream(dir, "unmerged", "alpha", "HEAD");
  }));

/**
 * Native parses every remote's fetch refspecs before `-d` reads an upstream, and exits 128 on one
 * it refuses, before deleting. `-D` reads no upstream. The valid ones are controls.
 */
for (const [spec, valid] of [
  ["+^refs/heads/topic", false],
  ["refs/heads/*", false],
  ["^refs/heads/a:b", false],
  ["^", false],
  [`^${"0".repeat(40)}`, false],
  ["refs/heads/a*b*:refs/r/*", false],
  ["refs/heads/*:refs/r/x", false],
  ["refs/heads/..x:refs/r/x", false],
  ["^@", true],
  ["@:refs/x", true],
  [":refs/x", true],
  ["HEAD", true],
  ["refs/heads/x", true],
] as const)
  for (const flag of valid ? ["-d"] : ["-d", "-D"])
    test(`branch ${flag} with fetch refspec '${spec}' on another remote matches native Git`, () =>
      compare(
        ["branch", flag, "merged"],
        (dir) => {
          git(dir, "config", "remote.other.url", "https://example.invalid/other.git");
          git(dir, "config", "--add", "remote.other.fetch", "+refs/heads/*:refs/remotes/other/*");
          git(dir, "config", "--add", "remote.other.fetch", spec);
        },
        undefined,
        { stderr: valid },
      ));

/** `unmerged`'s upstream reaches it only through `cut`, which a graft makes a root. */
function grafted(dir: string) {
  git(dir, "checkout", "-q", "-b", "upstream", "unmerged");
  git(dir, "commit", "-q", "--allow-empty", "-m", "cut");
  git(dir, "commit", "-q", "--allow-empty", "-m", "top");
  git(dir, "checkout", "-q", "main");
  upstream(dir, "unmerged", ".", "refs/heads/upstream");
  mkdirSync(join(dir, ".git/info"), { recursive: true });
  writeFileSync(join(dir, ".git/info/grafts"), `${git(dir, "rev-parse", "upstream~1").trim()}\n`);
}

/**
 * Native reads grafts as replacement parents, so the upstream above does not contain the branch
 * and native keeps it. Waffle's ancestry walk does not read grafts, so `-d` refuses before it
 * changes anything; `-D` deletes as native does.
 */
test("branch -d refuses while info/grafts exists and keeps the branch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "waffle-git-branch-delete-"));
  try {
    fixture(dir);
    grafted(dir);
    const before = state(dir, ["refs/heads/unmerged"]);
    const result = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
      argv: ["branch", "-d", "unmerged"],
      cwd: dir,
      env: environment,
    });
    assert.equal(result.status, 129, result.stderr);
    assert.deepEqual(state(dir, ["refs/heads/unmerged"]), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Native opens a relative `GIT_GRAFT_FILE` from the work tree's top, and the filesystem resolves
 * `link/..` to the link target's parent, `a`, where the grafts are. Collapsed lexically, or taken
 * from the subdirectory the command runs in, the path names no file. Native keeps the branch and
 * exits 1 (checked when this case was written); Waffle refuses with 129.
 */
test("branch -d finds a relative GIT_GRAFT_FILE from the top through a symbolic link", async () => {
  const dir = mkdtempSync(join(tmpdir(), "waffle-git-branch-delete-"));
  try {
    fixture(dir);
    grafted(dir);
    mkdirSync(join(dir, "a/b"), { recursive: true });
    symlinkSync("a/b", join(dir, "link"));
    renameSync(join(dir, ".git/info/grafts"), join(dir, "a/grafts"));
    const env = Object.assign({}, environment, { GIT_GRAFT_FILE: "link/../grafts" });
    const before = state(dir, ["refs/heads/unmerged"]);
    const result = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
      argv: ["branch", "-d", "unmerged"],
      cwd: join(dir, "a/b"),
      env,
    });
    assert.equal(result.status, 129, result.stderr);
    assert.deepEqual(state(dir, ["refs/heads/unmerged"]), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Native also hints that grafts are deprecated, which Waffle does not print. */
test("branch -D deletes while info/grafts exists, as native Git does", () =>
  compare(["branch", "-D", "unmerged"], grafted, undefined, { stderr: false }));

/**
 * `core.abbrev` as native reads it: automatic when `auto`, full IDs at 40 and beyond, a C integer
 * with a unit, and exit 128 before deleting for a length below 4 or a bad number.
 */
const validAbbrevs = ["auto", "AUTO", "41", "40", "4", "0x10", " 12", "1k", "", "off", "0b100", "0b1k"];
for (const abbrev of validAbbrevs)
  test(`branch -d reports the commit abbreviated to core.abbrev='${abbrev}'`, () =>
    compare(["branch", "-d", "merged"], (dir) => git(dir, "config", "core.abbrev", abbrev)));

for (const abbrev of ["3", "-1", "0", "true", "12x", "08", "99999999999", "0b", "0b12", "-0b101"])
  test(`branch -d with core.abbrev='${abbrev}' exits 128 and keeps the branch`, () =>
    compare(
      ["branch", "-d", "merged"],
      (dir) => git(dir, "config", "core.abbrev", abbrev),
      undefined,
      { stderr: false },
    ));

/** Native checks each assignment as it reads it, so an invalid one fails before a later one. */
test("branch -d with core.abbrev=3 before core.abbrev=12 exits 128 and keeps the branch", () =>
  compare(
    ["branch", "-d", "merged"],
    (dir) => {
      git(dir, "config", "core.abbrev", "3");
      git(dir, "config", "--add", "core.abbrev", "12");
    },
    undefined,
    { stderr: false },
  ));

/** The last assignment wins. */
test("branch -d with core.abbrev=12 then core.abbrev=auto reports the automatic length", () =>
  compare(["branch", "-d", "merged"], (dir) => {
    git(dir, "config", "core.abbrev", "12");
    git(dir, "config", "--add", "core.abbrev", "auto");
  }));

/** Native's automatic length grows to 8 digits once the packs hold 16384 objects. */
test("branch -d abbreviates to 8 digits with 16384 packed objects, as native auto does", () =>
  compare(["branch", "-d", "merged"], (dir) => {
    const blob = (index: number) => `blob\ndata ${`${index}`.length}\n${index}\n`;
    const blobs = Array.from({ length: 16384 }, (_, index) => blob(index));
    execFileSync("git", ["-C", dir, "fast-import", "--quiet"], {
      env: environment,
      input: blobs.join(""),
    });
  }));

/** The SHA-1 object ID of a blob holding `content`. */
function blobId(content: string) {
  return createHash("sha1").update(`blob ${Buffer.byteLength(content)}\0${content}`).digest("hex");
}

/**
 * A blob sharing `merged`'s first four digits, stored only in a version 1 pack. Upstream cannot
 * parse that index, so Waffle refuses it rather than miss the blob.
 */
function versionOnePack(dir: string) {
  const prefix = git(dir, "rev-parse", "merged").slice(0, 4);
  let content = "";
  for (let index = 0; !blobId(content).startsWith(prefix); index++) content = `twin ${index}\n`;
  const blob = execFileSync("git", ["-C", dir, "hash-object", "-w", "--stdin"], {
    env: environment,
    input: content,
    encoding: "utf8",
  });
  execFileSync("git", ["-C", dir, "pack-objects", "--index-version=1", ".git/objects/pack/pack"], {
    env: environment,
    input: blob,
  });
  rmSync(join(dir, ".git/objects", blob.slice(0, 2), blob.trim().slice(2)));
  git(dir, "config", "core.abbrev", "4");
  return prefix;
}

/** A Waffle run's status, stdout, and the named refs it leaves. */
async function waffleIn(dir: string, argv: readonly string[], refs: readonly string[] = []) {
  const result = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
    argv,
    cwd: dir,
    env: environment,
  });
  const { status, stdout, stderr } = result;
  return { status, stdout, stderr, ...state(dir, refs) };
}

test("branch -d with a version 1 pack index refuses before deleting", async () => {
  const dir = mkdtempSync(join(tmpdir(), "waffle-git-branch-delete-"));
  try {
    fixture(dir);
    versionOnePack(dir);
    const before = state(dir, ["refs/heads/merged"]);
    const result = await waffleIn(dir, ["branch", "-d", "merged"], ["refs/heads/merged"]);
    assert.equal(result.status, 128);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /version 1 pack index/u);
    assert.deepEqual(result.refs, before.refs);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Native calls the shared prefix ambiguous; Waffle refuses the index it cannot read. */
test("rev-parse --verify of a prefix a version 1 pack shares does not resolve", async () => {
  const dir = mkdtempSync(join(tmpdir(), "waffle-git-branch-delete-"));
  try {
    fixture(dir);
    const prefix = versionOnePack(dir);
    const argv = ["rev-parse", "--verify", prefix];
    const native = spawnSync("git", argv, { cwd: dir, env: environment });
    assert.equal(native.status, 128);
    const result = await waffleIn(dir, argv);
    assert.deepEqual({ status: result.status, stdout: result.stdout }, { status: 128, stdout: "" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** With full object IDs native reads no pack index, so the version 1 index is never read. */
test("branch -D with core.abbrev=40 and a version 1 pack deletes as native Git does", () =>
  compare(["branch", "-D", "merged"], (dir) => {
    versionOnePack(dir);
    git(dir, "config", "core.abbrev", "40");
  }));

/** Native registers a pack index only beside its `.pack`, so this one is never read. */
test("branch -d ignores a version 1 pack index without its pack, as native Git does", () =>
  compare(["branch", "-d", "merged"], (dir) => {
    versionOnePack(dir);
    const pack = readdirSync(join(dir, ".git/objects/pack")).find((name) => name.endsWith(".pack"));
    rmSync(join(dir, ".git/objects/pack", pack!));
  }));

/**
 * Native skips a pack whose index it cannot open, whatever the error. The pack holds only an
 * unrelated blob, so neither engine needs it. Each engine gets its own fixture, because a copy
 * cannot read the index either; the fixed dates make the two identical.
 */
test("branch -d skips a pack index it cannot open, as native Git does", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-branch-delete-"));
  const indexes: string[] = [];
  try {
    const run = async (engine: "native" | "waffle") => {
      const dir = join(scratch, engine);
      mkdirSync(dir);
      fixture(dir);
      const blob = execFileSync("git", ["-C", dir, "hash-object", "-w", "--stdin"], {
        env: environment,
        input: "packed\n",
        encoding: "utf8",
      });
      execFileSync("git", ["-C", dir, "pack-objects", "-q", ".git/objects/pack/pack"], {
        env: environment,
        input: blob,
      });
      const pack = join(dir, ".git/objects/pack");
      const index = join(pack, readdirSync(pack).find((name) => name.endsWith(".idx"))!);
      indexes.push(index);
      chmodSync(index, 0);
      const argv = ["branch", "-d", "merged"];
      if (engine === "waffle") return waffleIn(dir, argv, ["refs/heads/merged"]);
      const native = spawnSync("git", argv, { cwd: dir, env: environment, encoding: "utf8" });
      const { status, stdout, stderr } = native;
      return { status, stdout, stderr, ...state(dir, ["refs/heads/merged"]) };
    };
    const native = await run("native");
    assert.equal(native.status, 0, native.stderr);
    assert.deepEqual(await run("waffle"), native);
  } finally {
    for (const index of indexes) chmodSync(index, 0o444);
    rmSync(scratch, { recursive: true, force: true });
  }
});

/**
 * A truncated index that sorts before a healthy pack is skipped by every lookup, so reading the
 * packed commits still works, as native's skip of an index it refuses does.
 */
test("branch -d with a truncated pack index before a healthy pack deletes as native Git does", () =>
  compare(
    ["branch", "-d", "merged"],
    (dir) => {
      git(dir, "repack", "-q", "-a", "-d");
      // Native reads an index only beside its pack, so the truncated one gets a pack too.
      writeFileSync(join(dir, `.git/objects/pack/pack-${"0".repeat(40)}.idx`), "truncated");
      writeFileSync(join(dir, `.git/objects/pack/pack-${"0".repeat(40)}.pack`), "truncated");
    },
    undefined,
    { stderr: false },
  ));

/**
 * `unmerged` is merged into HEAD but not into its upstream, `refs/heads/side` of the remote the
 * config text names, which maps it to `refs/remotes/west/side` at `main`'s first commit. Native
 * keeps the branch with a warning only when it reads that upstream.
 */
function remoteUpstream(dir: string, text: string, remote: string) {
  appendFileSync(join(dir, ".git/config"), text);
  git(dir, "update-ref", "refs/remotes/west/side", "main");
  upstream(dir, "unmerged", remote, "refs/heads/side");
  git(dir, "merge", "-q", "--ff-only", "unmerged");
}

const WEST = "fetch = +refs/heads/*:refs/remotes/west/*";

/**
 * Native's config key keeps a quoted subsection's case and lowercases the section, so
 * `[remote.Origin "West"]` holds the remote `origin.West`, and a variable may follow a header on
 * its line.
 */
for (const [label, text, remote] of [
  ["[remote.Origin \"West\"]", `[remote.Origin "West"]\n\turl = x\n\t${WEST}\n`, "origin.West"],
  ["[remote.origin \"West\"] named in another case", `[remote.origin "West"]\n\t${WEST}\n`, "origin.west"],
  ["a fetch refspec on its section's header line", `[remote "west"] ${WEST}\n`, "west"],
  ["a fetch refspec after a header and a tab", `[remote "west"]\t${WEST} # c\n`, "west"],
] as const)
  test(`branch -d reads an upstream remote from ${label} as native Git does`, () =>
    compare(["branch", "-d", "unmerged"], (dir) => remoteUpstream(dir, text, remote)));

test("branch -d reads a branch's merge from its section's header line", () =>
  compare(["branch", "-d", "unmerged"], (dir) => {
    const text = `[branch "unmerged"] merge = refs/heads/upstream\n\tremote = .\n`;
    appendFileSync(join(dir, ".git/config"), text);
    git(dir, "branch", "upstream");
    git(dir, "merge", "-q", "--ff-only", "unmerged");
  }));

test("branch -D removes a branch section whose header line holds a variable", () =>
  compare(["branch", "-D", "unmerged"], (dir) =>
    appendFileSync(join(dir, ".git/config"), `[branch "unmerged"] remote = .\n\tmerge = x\n`),
  ));

/**
 * Native `parse_source` reads any number of headers on a line before its one variable, and the
 * last header owns it. Native's section removal works by line: a line starting with `[` begins
 * removal when its first header matches, and ends it otherwise.
 */
for (const [label, text] of [
  [
    "keeps the identity two headers on the next line hold",
    '[branch "unmerged"] remote = .\n[user][user] name = Keep\n\temail = keep@example.invalid\n',
  ],
  [
    "keeps a branch section a line's second header opens",
    '[user][branch "unmerged"] remote = .\n\tmerge = refs/heads/x\n',
  ],
  [
    "removes a line whose first header is the branch's",
    '[branch "unmerged"][user] name = Gone\n\temail = gone@example.invalid\n[core]\n',
  ],
] as const)
  test(`branch -D ${label}, as native Git does`, () =>
    compare(["branch", "-D", "unmerged"], (dir) => appendFileSync(join(dir, ".git/config"), text)));

test("branch -d reads an upstream whose section a line's second header opens", () =>
  compare(["branch", "-d", "unmerged"], (dir) => {
    const text = '[core][branch "unmerged"] remote = .\n\tmerge = refs/heads/base\n';
    appendFileSync(join(dir, ".git/config"), text);
    git(dir, "branch", "base");
    git(dir, "merge", "-q", "--ff-only", "unmerged");
  }));

/** Checkout's tracking setup rewrites a header line's variable with the header escaped. */
test("checkout writes a header line's escaped subsection back escaped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "waffle-git-branch-delete-"));
  try {
    fixture(dir);
    git(dir, "config", "remote.origin.url", "/nonexistent");
    git(dir, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
    git(dir, "update-ref", 'refs/remotes/origin/topic"x', "unmerged");
    const text = '[branch "topic\\"x"] merge = refs/heads/old\n';
    appendFileSync(join(dir, ".git/config"), text);
    const result = await waffleIn(dir, ["checkout", 'topic"x']);
    assert.equal(result.status, 0, result.stderr);
    const status = spawnSync("git", ["status", "--short"], { cwd: dir, env: environment });
    assert.equal(status.status, 0, String(status.stderr));
    assert.equal(git(dir, "config", 'branch.topic"x.merge'), 'refs/heads/topic"x\n');
    assert.equal(git(dir, "config", 'branch.topic"x.remote'), "origin\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** `-D` looks the commit up only to report a non-commit, so a version 1 pack cannot stop it. */
test("branch -D of a branch only in a version 1 pack deletes it, as native Git does", () =>
  compare(["branch", "-D", "unmerged"], (dir) => {
    git(dir, "-c", "pack.indexVersion=1", "repack", "-adq");
    git(dir, "config", "core.abbrev", "40");
  }));

/** Writing a variable that shares its header's line keeps the header and replaces the value. */
test("config replaces a variable on its section's header line and keeps the header", async () => {
  const dir = mkdtempSync(join(tmpdir(), "waffle-git-branch-delete-"));
  try {
    fixture(dir);
    appendFileSync(join(dir, ".git/config"), "[user] name = Old\n\temail = old@example.invalid\n");
    const result = await waffleIn(dir, ["config", "user.name", "New"]);
    assert.equal(result.status, 0);
    assert.equal(git(dir, "config", "--get-all", "user.name"), "New\n");
    assert.equal(git(dir, "config", "user.email"), "old@example.invalid\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Native `read_config` runs `handle_config` over the whole file before `-d` checks a branch, so
 * a string key without a value ends the command whichever branch, remote or URL it belongs to,
 * and an empty branch name does too, without an `error:` line. `-D` reads none of it.
 */
for (const [label, text] of [
  ["a merge without a value", '[branch "merged"]\n\tmerge\n'],
  ["a remote without a value", '[branch "merged"]\n\tremote\n'],
  ["a pushRemote without a value", '[branch "merged"]\n\tpushRemote\n'],
  ["another branch's remote without a value", '[branch "other"]\n\tremote\n'],
  ["an empty branch name", '[branch ""]\n\tremote = x\n'],
  ["a URL's insteadOf without a value", '[url "x"]\n\tinsteadOf\n'],
  ["a remote's pushurl without a value", '[remote "o"]\n\tpushurl\n'],
] as const) {
  // Waffle words a fatal error `git: ...`, not native's `fatal: ...`.
  test(`branch -d with ${label} exits 128 and keeps the branch`, () =>
    compare(
      ["branch", "-d", "merged"],
      (dir) => appendFileSync(join(dir, ".git/config"), text),
      undefined,
      { stderr: false },
    ));
  test(`branch -D with ${label} deletes the branch, as native Git does`, () =>
    compare(["branch", "-D", "merged"], (dir) => appendFileSync(join(dir, ".git/config"), text)));
}

test("branch -d with a valueless branch merge prints native's error line", async () => {
  const dir = mkdtempSync(join(tmpdir(), "waffle-git-branch-delete-"));
  try {
    fixture(dir);
    appendFileSync(join(dir, ".git/config"), '[branch "merged"]\n\tmerge\n');
    const result = await waffleIn(dir, ["branch", "-d", "merged"], ["refs/heads/merged"]);
    assert.equal(result.status, 128);
    assert.match(result.stderr, /^error: missing value for 'branch\.merged\.merge'\n/u);
    assert.match(result.stderr, /bad config variable 'branch\.merged\.merge' in file '\.git\/config' at line 7/u);
    assert.notEqual(result.refs[0], "-");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Native registers no pack for an index without its `.pack`, so it does not lower the count. */
test("branch -d abbreviates to 8 digits with 16384 packed objects beside an orphan index", () =>
  compare(["branch", "-d", "merged"], (dir) => {
    const blob = (index: number) => `blob\ndata ${`${index}`.length}\n${index}\n`;
    const blobs = Array.from({ length: 16384 }, (_, index) => blob(index));
    execFileSync("git", ["-C", dir, "fast-import", "--quiet"], {
      env: environment,
      input: blobs.join(""),
    });
    writeFileSync(join(dir, `.git/objects/pack/pack-${"0".repeat(40)}.idx`), "orphan");
  }));

/** Native reads core.abbrev before it parses arguments, so every `branch` command checks it. */
for (const argv of [
  ["branch", "-D", "alias"],
  ["branch", "-D", "merged"],
  ["branch"],
  ["branch", "--bogus"],
])
  test(`git ${argv.join(" ")} with core.abbrev=3 exits 128 and changes nothing`, () =>
    compare(
      argv,
      (dir) => {
        git(dir, "symbolic-ref", "refs/heads/alias", "refs/heads/main");
        git(dir, "config", "core.abbrev", "3");
      },
      ["refs/heads/alias", "refs/heads/merged"],
      { stderr: false },
    ));

/** Native looks up the branch's commit even with `-D`, reports what it is instead, and deletes. */
test("branch -D of a branch at a blob reports the blob and deletes it, as native Git does", () =>
  compare(["branch", "-D", "blob"], (dir) => {
    const blob = execFileSync("git", ["-C", dir, "hash-object", "-w", "--stdin"], {
      env: environment,
      input: "blob\n",
      encoding: "utf8",
    }).trim();
    writeFileSync(join(dir, ".git/refs/heads/blob"), `${blob}\n`);
  }));

test("branch -D of a branch whose object is missing deletes it silently, as native Git does", () =>
  compare(["branch", "-D", "missing"], (dir) =>
    writeFileSync(join(dir, ".git/refs/heads/missing"), `${"1234567890".repeat(4)}\n`),
  ));

/** Copy a native repository on disk into a Waffle filesystem, file by file. */
async function copyInto(filesystem: Runtime["filesystem"], from: string, to: string) {
  await filesystem.mkdirp(to);
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const target = `${to}/${entry.name}`;
    if (entry.isDirectory()) await copyInto(filesystem, source, target);
    else await filesystem.writeFile(target, readFileSync(source));
  }
}

/**
 * Whether a pack is registered is a metadata check, as native's `stat`: the in-page adapter's
 * `stat` reads no file bytes, so a pack that holds none of the objects is never read.
 */
test("branch -d reads no pack file through the Waffle filesystem adapter", async () => {
  const dir = mkdtempSync(join(tmpdir(), "waffle-git-branch-delete-"));
  const runtime = createRuntime({ filesystem: { storage: "memory" } });
  try {
    fixture(dir);
    const blob = execFileSync("git", ["-C", dir, "hash-object", "-w", "--stdin"], {
      env: environment,
      input: "x".repeat(1 << 20),
      encoding: "utf8",
    });
    execFileSync("git", ["-C", dir, "pack-objects", "-q", ".git/objects/pack/pack"], {
      env: environment,
      input: blob,
    });
    await copyInto(runtime.filesystem, dir, "/repo");
    const read: string[] = [];
    // The capability is frozen, and its methods are its own, so a copy can replace one.
    const filesystem: Runtime["filesystem"] = {
      ...runtime.filesystem,
      readFile(path) {
        read.push(path);
        return runtime.filesystem.readFile(path);
      },
    };
    const fs = gitFilesystem(filesystem);
    const result = await captureGit((invocation) => runGit(fs, invocation), {
      argv: ["branch", "-d", "merged"],
      cwd: "/repo",
      env: environment,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(read.filter((path) => path.endsWith(".pack")), []);
  } finally {
    await runtime.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
