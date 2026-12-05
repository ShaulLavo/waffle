import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as isomorphic from "#isomorphic-git";
import { runGit } from "../src/git-command.ts";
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
  GIT_AUTHOR_NAME: "Revisions",
  GIT_AUTHOR_EMAIL: "revisions@example.invalid",
  GIT_COMMITTER_NAME: "Revisions",
  GIT_COMMITTER_EMAIL: "revisions@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};
const NBSP = "release candidate";

type Native = (...args: string[]) => string;

function nativeIn(dir: string): Native {
  return (...args) => execFileSync("git", args, { cwd: dir, env: environment, encoding: "utf8" });
}

/** Each fixture commit has a unique subject, so a subject names its commit in failures. */
function commit(git: Native, dir: string, name: string) {
  writeFileSync(join(dir, name), `${name}\n`);
  git("add", name);
  git("commit", "-q", "-m", name);
}

/** `main` at `base`, with `side1` and `side2` each one commit ahead of it. */
function sides(git: Native, dir: string) {
  commit(git, dir, "base");
  git("checkout", "-q", "-b", "side1");
  commit(git, dir, "one");
  git("checkout", "-q", "-b", "side2", "main");
  commit(git, dir, "two");
  git("checkout", "-q", "main");
}

/** Write an object whose ID starts with `prefix`, so the prefix names it and a commit. */
function collidingObject(dir: string, prefix: string, type: "blob" | "tag", body: (index: number) => string) {
  for (let index = 0; ; index++) {
    const content = body(index);
    const header = `${type} ${Buffer.byteLength(content)}\0`;
    const oid = createHash("sha1").update(header + content).digest("hex");
    if (!oid.startsWith(prefix)) continue;
    const argv = ["hash-object", "-t", type, "-w", "--stdin"];
    execFileSync("git", argv, { cwd: dir, env: environment, input: content });
    return;
  }
}

function collidingBlob(dir: string, prefix: string) {
  collidingObject(dir, prefix, "blob", (index) => `collide ${index}\n`);
}

/** An annotated tag object, named by no ref, for `target` with an ID that starts with `prefix`. */
function collidingTag(dir: string, prefix: string, target: string) {
  collidingObject(
    dir,
    prefix,
    "tag",
    (index) =>
      `object ${target}\ntype commit\ntag collide${index}\n` +
      "tagger Revisions <revisions@example.invalid> 1700000000 +0000\n\ncollide\n",
  );
}

/** `main` at `base` and `origin/<name>` at `side1`, with one `checkout.guess` entry for each
 * value, in order. */
function guessRecipe(...values: string[]): Recipe {
  return {
    setup(git, dir) {
      sides(git, dir);
      git("remote", "add", "origin", "https://example.invalid/origin.git");
      git("update-ref", "refs/remotes/origin/feat", "side1");
      for (const value of values) git("config", "--add", "checkout.guess", value);
    },
    // Native reads the setting before any checkout or switch, so a bad value fails them all.
    commands: [
      ["checkout", "feat"],
      ["checkout", "side1"],
      ["switch", "-c", "fresh"],
    ],
  };
}

/** `main` at `base` and `origin/feat` at `side1`, with `before` written ahead of the config
 * file's text and `after` behind it, raw. */
function rawConfigRecipe(before: string, after = ""): Recipe {
  return {
    setup(git, dir) {
      sides(git, dir);
      git("remote", "add", "origin", "https://example.invalid/origin.git");
      git("update-ref", "refs/remotes/origin/feat", "side1");
      const path = join(dir, ".git/config");
      writeFileSync(path, `${before}${readFileSync(path, "utf8")}${after}`);
    },
    commands: [
      ["checkout", "feat"],
      ["switch", "feat"],
      ["config", "user.name"],
    ],
  };
}

/** A loose ref file holding `contents`, as another Git implementation or an editor may write it. */
function looseRef(dir: string, ref: string, contents: string) {
  writeFileSync(join(dir, ".git", ref), contents);
}

/**
 * `sides`, with every ref packed, then `packed-refs` rewritten by `edit`, which receives its
 * text. By default, lookups, listing, creating, deleting and the commands that resolve a branch.
 */
function packedRecipe(
  edit: (text: string) => string | Buffer,
  commands: Recipe["commands"] = PACKED_COMMANDS,
): Recipe {
  return {
    setup(git, dir) {
      sides(git, dir);
      git("pack-refs", "--all");
      const path = join(dir, ".git/packed-refs");
      writeFileSync(path, edit(readFileSync(path, "utf8")));
    },
    commands,
  };
}

const PACKED_COMMANDS = [
  ["rev-parse", "side1"],
  ["rev-parse", "side2"],
  ["checkout", "side1"],
  ["checkout", "side2"],
  ["merge", "side2"],
  ["branch"],
  ["branch", "fresh"],
  ["branch", "-D", "side2"],
];

/** `line` is `base`, `one`, `two`, with a shallow boundary at `one` written as `shallow`
 * makes it from that commit's ID. */
function shallowRecipe(shallow: (oid: string) => string): Recipe {
  return {
    setup(git, dir) {
      commit(git, dir, "base");
      git("checkout", "-q", "-b", "line");
      commit(git, dir, "one");
      commit(git, dir, "two");
      git("checkout", "-q", "main");
      writeFileSync(join(dir, ".git/shallow"), shallow(git("rev-parse", "line~1").trim()));
    },
    commands: [
      ["merge", "line~1"],
      ["checkout", "line~2"],
      ["checkout", "line"],
      ["switch", "line"],
    ],
  };
}

/** A remote-only branch `name`, and `decoy`, a branch the name would become after a wrong
 * substitution. */
function remoteOnly(name: string, decoy?: string): Recipe {
  return {
    setup(git, dir) {
      sides(git, dir);
      git("remote", "add", "origin", "https://example.invalid/origin.git");
      git("update-ref", `refs/remotes/origin/${name}`, "side1");
      if (decoy) git("update-ref", `refs/remotes/origin/${decoy}`, "side2");
    },
    commands: [
      ["switch", name],
      ["checkout", name],
    ],
  };
}

interface Recipe {
  setup(git: Native, dir: string): void;
  /** Commands to compare; a function receives native Git in the fixture to name objects. */
  commands: readonly (readonly string[] | ((git: Native) => readonly string[]))[];
}

/** `main` and a branch `name` at it, both packed, so `name` is the last packed-refs record. */
function packedBranch(git: Native, dir: string, name: string) {
  commit(git, dir, "base");
  git("branch", name, "main");
  git("pack-refs", "--all");
  // Split on LF alone: `trim` would also strip the U+2029 these names end in.
  const records = readFileSync(join(dir, ".git/packed-refs"), "utf8").split("\n").filter(Boolean);
  if (!records.at(-1)!.endsWith(` refs/heads/${name}`)) throw new Error(`${name} is not the last record`);
}

/** Put a record whose object ID is 40 `z` bytes first in the sorted `packed-refs`. */
function malformedFirstRecord(dir: string) {
  const path = join(dir, ".git/packed-refs");
  const [header, ...records] = readFileSync(path, "utf8").split(/(?<=\n)/u);
  writeFileSync(path, [header, `${"z".repeat(40)} refs/heads/aaa\n`].concat(records).join(""));
}

const recipes: Record<string, Recipe> = {
  // Native deletes `refs/heads/<name>` whatever else the name could mean.
  "deleting a branch that a tag of the same name would hide": {
    setup(git, dir) {
      sides(git, dir);
      git("tag", "side1", "main");
    },
    commands: [
      ["branch", "-d", "side1"],
      ["branch", "-D", "side1"],
    ],
  },
  "deleting a branch named like another branch's full ref": {
    setup(git, dir) {
      sides(git, dir);
      git("branch", "refs/heads/side1", "side2");
      git("branch", "refs/heads/main", "side2");
    },
    commands: [
      ["branch", "-d", "refs/heads/side1"],
      ["branch", "-D", "refs/heads/side1"],
      ["branch", "-D", "side1"],
      ["branch", "-d", "refs/heads/main"],
      ["branch", "-D", "refs/heads/main"],
    ],
  },
  // Upstream's delete expanded a missing `refs/heads/<name>` and removed whatever it found.
  "deleting a branch whose exact ref is missing": {
    setup(git, dir) {
      sides(git, dir);
      git("branch", "drop", "side1");
      git("tag", "refs/heads/refs/heads/side1", "side1");
      git("branch", "refs/heads/refs/heads/drop", "side2");
      git("update-ref", "refs/remotes/refs/heads/refs/heads/main", "side2");
    },
    commands: [
      ["branch", "-d", "refs/heads/side1"],
      ["branch", "-D", "refs/heads/side1"],
      ["branch", "-D", "refs/heads/drop"],
      ["branch", "-d", "refs/heads/drop"],
      ["branch", "-D", "drop"],
      ["branch", "-D", "refs/heads/main"],
      ["branch", "-d", "refs/heads/main"],
    ],
  },
  // Upstream's packed-refs reader trims the file, so the last record's U+2029 was lost, and
  // its delete then expanded the name to a loose tag spelled like the branch's full ref.
  "deleting a packed branch whose name ends in U+2029": {
    setup(git, dir) {
      packedBranch(git, dir, "zz\u2029");
    },
    commands: [
      ["branch", "-d", "zz\u2029"],
      ["branch", "-D", "zz\u2029"],
    ],
  },
  "deleting a packed branch whose name ends in U+2029 beside a tag of its full ref": {
    setup(git, dir) {
      packedBranch(git, dir, "zz\u2029");
      git("tag", "refs/heads/zz\u2029", "main");
    },
    commands: [
      ["branch", "-d", "zz\u2029"],
      ["branch", "-D", "zz\u2029"],
    ],
  },
  "deleting a packed branch named refs/heads/zz U+2029 beside a tag of its full ref": {
    setup(git, dir) {
      packedBranch(git, dir, "refs/heads/zz\u2029");
      git("tag", "refs/heads/refs/heads/zz\u2029", "main");
    },
    commands: [
      ["branch", "-d", "refs/heads/zz\u2029"],
      ["branch", "-D", "refs/heads/zz\u2029"],
    ],
  },
  "deleting a packed branch whose record has a tab": packedRecipe(
    (text) => text.replace(" refs/heads/side2\n", "\trefs/heads/side2\n"),
    [
      ["branch", "-d", "side2"],
      ["branch", "-D", "side2"],
    ],
  ),
  "deleting a packed branch whose object ID is uppercase": packedRecipe(
    (text) => text.replace(/^([0-9a-f]{40}) refs\/heads\/side2$/mu, (_, oid: string) => `${oid.toUpperCase()} refs/heads/side2`),
    [
      ["branch", "-d", "side2"],
      ["branch", "-D", "side2"],
    ],
  ),
  "a tag named like the current branch": {
    setup(git, dir) {
      commit(git, dir, "base");
      git("checkout", "-q", "-b", "other");
      commit(git, dir, "other");
      git("tag", "main");
      git("checkout", "-q", "-b", "incoming", "refs/heads/main");
      commit(git, dir, "next");
      git("checkout", "-q", "refs/heads/main");
      git("symbolic-ref", "HEAD", "refs/heads/main");
    },
    commands: [["merge", "incoming"]],
  },
  "an annotated tag": {
    setup(git, dir) {
      commit(git, dir, "base");
      git("checkout", "-q", "-b", "incoming");
      commit(git, dir, "next");
      git("checkout", "-q", "main");
      git("tag", "-a", "annotated", "incoming", "-m", "annotated");
    },
    commands: [
      ["merge", "annotated"],
      ["checkout", "annotated"],
      ["checkout", "-b", "fresh", "annotated"],
    ],
  },
  "a remote HEAD alias": {
    setup(git, dir) {
      commit(git, dir, "base");
      git("checkout", "-q", "-b", "release");
      commit(git, dir, "next");
      git("checkout", "-q", "main");
      git("update-ref", "refs/remotes/origin/release", "release");
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/release");
    },
    commands: [
      ["checkout", "origin"],
      ["checkout", "-b", "fresh", "origin"],
      ["switch", "-c", "fresh", "origin"],
      ["merge", "origin"],
    ],
  },
  "a tag and a branch with one name": {
    setup(git, dir) {
      commit(git, dir, "base");
      git("tag", "incoming");
      commit(git, dir, "two");
      git("branch", "incoming");
      git("reset", "-q", "--hard", "refs/tags/incoming");
    },
    commands: [
      ["checkout", "incoming"],
      ["switch", "incoming"],
      ["checkout", "-b", "fresh", "incoming"],
      ["switch", "-c", "fresh", "incoming"],
      ["merge", "incoming"],
    ],
  },
  "a packed branch and a tag whose name has a no-break space": {
    setup(git, dir) {
      sides(git, dir);
      git("branch", NBSP, "side1");
      git("pack-refs", "--all", "--prune");
      git("tag", NBSP, "side2");
    },
    commands: [
      ["checkout", NBSP],
      ["switch", NBSP],
      ["checkout", "-b", "fresh", NBSP],
      ["switch", "-c", "fresh", NBSP],
      ["rev-parse", `refs/heads/${NBSP}`],
    ],
  },
  "a branch named like another commit's object ID": {
    setup(git, dir) {
      sides(git, dir);
      git("branch", git("rev-parse", "side1").trim(), "side2");
    },
    commands: ["checkout", "switch", "checkout -b fresh", "switch -c fresh", "merge"].map(
      (command) => (git: Native) => command.split(" ").concat(git("rev-parse", "side1").trim()),
    ),
  },
  "a dangling remote HEAD beside a branch": {
    setup(git, dir) {
      sides(git, dir);
      git("branch", "x", "side1");
      git("symbolic-ref", "refs/remotes/x/HEAD", "refs/remotes/x/missing");
    },
    commands: [
      ["checkout", "x"],
      ["checkout", "-b", "fresh", "x"],
      ["switch", "-c", "fresh", "x"],
      ["merge", "x"],
      ["rev-parse", "x"],
    ],
  },
  "a lowercase root ref": {
    setup(git, dir) {
      sides(git, dir);
      git("update-ref", "x", "side1");
    },
    commands: [
      ["checkout", "x"],
      ["checkout", "-b", "fresh", "x"],
      ["switch", "-c", "fresh", "x"],
      ["merge", "x"],
      ["rev-parse", "x"],
    ],
  },
  "ancestry steps and object ID prefixes": {
    setup(git, dir) {
      commit(git, dir, "base");
      commit(git, dir, "more");
      git("checkout", "-q", "-b", "line");
      commit(git, dir, "one");
      commit(git, dir, "two");
      git("checkout", "-q", "main");
    },
    commands: [
      ["merge", "HEAD~1"],
      ["merge", "line~1"],
      ["merge", "line^"],
      ["merge", "line^0"],
      ["merge", "line~3"],
      ["checkout", "line~1"],
      ["checkout", "-b", "fresh", "line^"],
      ["switch", "-c", "fresh", "@~1"],
      (git) => ["merge", git("rev-parse", "--short=7", "line~1").trim()],
      (git) => ["checkout", git("rev-parse", "--short=7", "line").trim()],
    ],
  },
  "a tag directory named like a branch": {
    setup(git, dir) {
      commit(git, dir, "base");
      git("tag", "release/v1");
      git("checkout", "-q", "-b", "release");
      commit(git, dir, "next");
      git("checkout", "-q", "main");
    },
    commands: [
      ["merge", "release"],
      ["checkout", "release"],
      ["checkout", "-b", "fresh", "release"],
      ["rev-parse", "release"],
    ],
  },
  "a branch only one remote has": {
    setup(git, dir) {
      sides(git, dir);
      git("remote", "add", "origin", "https://example.invalid/origin.git");
      git("remote", "add", "upstream", "https://example.invalid/upstream.git");
      git("update-ref", "refs/remotes/origin/feat", "side1");
      git("update-ref", "refs/remotes/origin/both", "side1");
      git("update-ref", "refs/remotes/upstream/both", "side2");
      git("update-ref", "refs/remotes/unconfigured/lost", "side2");
    },
    commands: [
      ["checkout", "feat"],
      ["switch", "feat"],
      ["checkout", "both"],
      ["switch", "both"],
      ["checkout", "lost"],
      ["switch", "lost"],
    ],
  },
  "a remote-only branch whose name has a quote": {
    setup(git, dir) {
      sides(git, dir);
      git("remote", "add", "origin", "https://example.invalid/origin.git");
      git("update-ref", 'refs/remotes/origin/feat"quote', "side1");
    },
    commands: [
      ["switch", 'feat"quote'],
      ["checkout", 'feat"quote'],
    ],
  },
  "HEAD spelled @ with an unstaged edit": {
    setup(git, dir) {
      commit(git, dir, "base");
      writeFileSync(join(dir, "base"), "changed\n");
    },
    commands: [
      ["checkout", "@"],
      ["checkout", "HEAD"],
    ],
  },
  "HEAD in a repository with no commits": {
    setup() {},
    commands: [
      ["checkout", "HEAD"],
      ["checkout", "@"],
    ],
  },
  "ancestry steps after a prefix that a commit and a blob share": {
    setup(git, dir) {
      commit(git, dir, "base");
      git("checkout", "-q", "-b", "line");
      commit(git, dir, "one");
      commit(git, dir, "two");
      git("checkout", "-q", "main");
      collidingBlob(dir, git("rev-parse", "line").trim().slice(0, 4));
    },
    commands: [
      (git) => ["merge", `${git("rev-parse", "line").trim().slice(0, 4)}~1`],
      (git) => ["checkout", `${git("rev-parse", "line").trim().slice(0, 4)}^`],
      (git) => ["checkout", "-b", "fresh", `${git("rev-parse", "line").trim().slice(0, 4)}~1`],
      (git) => ["merge", git("rev-parse", "line").trim().slice(0, 4)],
      (git) => ["checkout", git("rev-parse", "line").trim().slice(0, 4)],
      ["merge", `${"1".repeat(40)}~1`],
      ["checkout", `${"1".repeat(40)}~1`],
    ],
  },
  "a remote-only branch with checkout.guess off": {
    setup(git, dir) {
      sides(git, dir);
      git("remote", "add", "origin", "https://example.invalid/origin.git");
      git("update-ref", "refs/remotes/origin/feat", "side1");
      git("config", "checkout.guess", "false");
    },
    commands: [
      ["checkout", "feat"],
      ["switch", "feat"],
    ],
  },
  "a remote-only branch whose name has $$": remoteOnly("feat$$tail", "feat$tail"),
  "a remote-only branch whose name has $&": remoteOnly("feat$&tail"),
  "a remote-only branch whose name has U+2028": remoteOnly("feat\u2028line"),
  "a remote-only branch whose name has U+2029": remoteOnly("feat\u2029para"),
  // The symbolic-ref writer and the config reader both trimmed a trailing separator.
  "a remote-only branch whose name ends in U+2029": remoteOnly("tail\u2029", "tail"),
  "a remote-only branch whose name ends in U+2028": remoteOnly("tail\u2028", "tail"),
  "a new branch whose name ends in U+2029": {
    setup: sides,
    commands: [
      ["checkout", "-b", "tail\u2029"],
      ["switch", "-c", "tail\u2029", "side1"],
      ["checkout", "-b", "tail\u2028", "side2"],
    ],
  },
  "a remote-tracking ref whose name has U+2028": {
    setup(git, dir) {
      sides(git, dir);
      git("update-ref", "refs/remotes/origin/line\u2028sep", "side1");
    },
    commands: [
      ["checkout", "origin/line\u2028sep"],
      ["checkout", "origin/line\u2028sep~1"],
      ["merge", "origin/line\u2028sep"],
      ["checkout", "-b", "fresh", "origin/line\u2028sep^"],
    ],
  },
  "loose refs that end in CRLF, and symbolic refs spaced as native allows": {
    setup(git, dir) {
      sides(git, dir);
      looseRef(dir, "refs/heads/crlf", `${git("rev-parse", "side1").trim()}\r\n`);
      looseRef(dir, "refs/heads/spaced", `${git("rev-parse", "side2").trim()} \t\n`);
      looseRef(dir, "refs/heads/tight", "ref:refs/heads/side1\n");
      looseRef(dir, "refs/heads/loose", "ref: \t refs/heads/crlf\r\n");
    },
    commands: [
      ["checkout", "crlf"],
      ["checkout", "crlf~1"],
      ["merge", "crlf"],
      ["checkout", "-b", "fresh", "crlf"],
      ["switch", "spaced"],
      ["checkout", "spaced^"],
      ["checkout", "tight~1"],
      ["merge", "loose"],
    ],
  },
  "a shallow file with CRLF lines and an uppercase object ID": shallowRecipe(
    (oid) => `${oid.toUpperCase()}\r\n`,
  ),
  "a shallow file with text after the object ID and no final newline": shallowRecipe(
    (oid) => `${oid} trailing`,
  ),
  ...Object.fromEntries(
    [
      ["an empty line", (oid: string) => `${oid}\n\n`],
      ["a short object ID", (oid: string) => `${oid.slice(0, 39)}\n`],
      ["a line that is not an object ID", () => "shallow\n"],
    ].map(([name, shallow]) => [
      `a shallow file with ${name}`,
      shallowRecipe(shallow as (oid: string) => string),
    ]),
  ),
  ...Object.fromEntries(
    ["FALSE", "Off", "00", "0k", "0x0", "-0", "Yes", "1g", "2g", "nope"]
      .concat(["0b1", "0B1", "0b0", "0b", "0b2", "0b1k"])
      .map((guess) => [`a remote-only branch with checkout.guess ${guess}`, guessRecipe(guess)]),
  ),
  ...Object.fromEntries(
    [
      ["nope", "true"],
      ["true", "nope"],
      ["false", "true"],
      ["true", "false"],
      ["0b1", "off"],
    ].map((values) => [
      `a remote-only branch with checkout.guess entries ${values.join(", ")}`,
      guessRecipe(...values),
    ]),
  ),
  // Native skips a UTF-8 BOM at the start of the file, so the first section still counts.
  "a config file that starts with a BOM before checkout.guess": rawConfigRecipe(
    "\uFEFF[checkout]\n\tguess = false\n",
  ),
  "a config file that starts with a BOM before user.name": rawConfigRecipe(
    "\uFEFF[user]\n\tname = Bom\n",
  ),
  // A section header's comment runs to the end of the line, U+2028 and U+2029 included.
  ...Object.fromEntries(
    ["\u2028", "\u2029"].map((separator) => [
      `a checkout section whose comment holds U+${separator.codePointAt(0)!.toString(16)}`,
      rawConfigRecipe("", `[checkout] # a${separator}b\n\tguess = false\n`),
    ]),
  ),
  // Git's isspace is space, tab, CR and LF, so a form feed or vertical tab stays in the value.
  ...Object.fromEntries(
    ["true\f", "true\v", "\ftrue", "\f1"].map((value) => [
      `checkout.guess ${JSON.stringify(value)}`,
      rawConfigRecipe("", `[checkout]\n\tguess = ${value}\n`),
    ]),
  ),
  // Native reads each record with fgets into 1024 bytes, so a longer line is two records.
  ...Object.fromEntries(
    [982, 983, 1024].map((length) => [
      `a shallow line of an object ID and ${length} more bytes`,
      shallowRecipe((oid) => `${oid}${"z".repeat(length)}\n`),
    ]),
  ),
  // Native reads `.git/shallow` when it first parses a commit, so a name that resolves to
  // nothing fails as it would without the file, except in merge, which parses HEAD first.
  "a bad shallow file and names that do or do not resolve": {
    setup(git, dir) {
      sides(git, dir);
      git("remote", "add", "origin", "https://example.invalid/origin.git");
      git("update-ref", "refs/remotes/origin/feat", "side1");
      writeFileSync(join(dir, ".git/shallow"), "bad\n");
    },
    commands: [
      ["checkout", "no-such-ref"],
      ["switch", "no-such-ref"],
      ["checkout", "-b", "fresh", "no-such-ref"],
      ["merge", "no-such-ref"],
      ["checkout", "feat"],
      ["checkout", "side1"],
      ["switch", "side1"],
      ["checkout", "side1~1"],
      ["checkout", "-b", "fresh", "side1"],
      ["checkout", "HEAD"],
      ["merge", "side1"],
    ],
  },
  "ancestry steps after a prefix that a commit and its annotated tag share": {
    setup(git, dir) {
      commit(git, dir, "base");
      git("checkout", "-q", "-b", "line");
      commit(git, dir, "one");
      commit(git, dir, "two");
      git("checkout", "-q", "main");
      const line = git("rev-parse", "line").trim();
      collidingTag(dir, line.slice(0, 4), line);
    },
    commands: [
      (git) => ["merge", `${git("rev-parse", "line").trim().slice(0, 4)}~1`],
      (git) => ["checkout", `${git("rev-parse", "line").trim().slice(0, 4)}^`],
      (git) => ["checkout", "-b", "fresh", `${git("rev-parse", "line").trim().slice(0, 4)}~1`],
    ],
  },
  "ancestry steps past a shallow boundary": {
    setup(git, dir) {
      commit(git, dir, "base");
      git("checkout", "-q", "-b", "line");
      commit(git, dir, "one");
      commit(git, dir, "two");
      git("checkout", "-q", "main");
      writeFileSync(join(dir, ".git/shallow"), git("rev-parse", "line~1"));
    },
    commands: [
      ["merge", "line~1"],
      ["merge", "line~2"],
      ["checkout", "line^2"],
      ["checkout", "line~2"],
      ["checkout", "-b", "fresh", "line~2"],
    ],
  },
  "a remote whose two fetch refspecs both map a branch": {
    setup(git, dir) {
      sides(git, dir);
      git("remote", "add", "origin", "https://example.invalid/origin.git");
      git("config", "--add", "remote.origin.fetch", "+refs/heads/feat:refs/remotes/mirror/feat");
      git("update-ref", "refs/remotes/origin/feat", "side1");
      git("update-ref", "refs/remotes/mirror/feat", "side2");
    },
    commands: [
      ["checkout", "feat"],
      ["switch", "feat"],
    ],
  },
  "a packed branch whose name ends in U+2029, last in packed-refs": {
    setup(git, dir) {
      sides(git, dir);
      git("branch", "zz", "side1");
      git("branch", "zz ", "side2");
      git("pack-refs", "--all");
    },
    commands: [
      ["checkout", "zz"],
      ["rev-parse", "zz"],
      ["merge", "zz"],
      ["checkout", "zz "],
    ],
  },
  "loose refs in each form native reads": {
    setup(git, dir) {
      sides(git, dir);
      const two = git("rev-parse", "side2").trim();
      looseRef(dir, "FETCH_HEAD", `${two}\t\tbranch 'side2' of https://example.invalid/origin\n`);
      looseRef(dir, "refs/heads/nul", `${two}\0junk\n`);
      looseRef(dir, "refs/heads/symnul", "ref: refs/heads/side1\0junk\n");
      looseRef(dir, "refs/heads/upper", `${two.toUpperCase()}\n`);
    },
    commands: [
      ["rev-parse", "FETCH_HEAD"],
      ["merge", "FETCH_HEAD"],
      ["checkout", "nul"],
      ["rev-parse", "symnul"],
      ["merge", "symnul"],
      ["checkout", "upper"],
      ["switch", "upper"],
      ["rev-parse", "upper"],
    ],
  },
  "symbolic refs four and five deep": {
    setup(git, dir) {
      sides(git, dir);
      looseRef(dir, "refs/heads/s1", "ref: refs/heads/side1\n");
      for (const depth of [2, 3, 4, 5])
        looseRef(dir, `refs/heads/s${depth}`, `ref: refs/heads/s${depth - 1}\n`);
    },
    commands: [
      ["rev-parse", "s4"],
      ["rev-parse", "s5"],
      ["merge", "s4"],
      ["merge", "s5"],
      ["checkout", "s5"],
    ],
  },
  "a symbolic ref whose target is spelled like an object ID": {
    setup(git, dir) {
      sides(git, dir);
      const one = git("rev-parse", "side1").trim();
      const two = git("rev-parse", "side2").trim();
      // A one-level ref named after side2's commit, pointing at side1's.
      looseRef(dir, two, `${one}\n`);
      looseRef(dir, "refs/heads/probe", `ref: ${two}\0\n`);
      looseRef(dir, "refs/heads/plain", `ref: ${two}\n`);
    },
    commands: [
      ["rev-parse", "probe"],
      ["checkout", "probe"],
      ["merge", "probe"],
      ["rev-parse", "plain"],
      ["checkout", "plain"],
    ],
  },
  "a symbolic ref whose target is a short branch name": {
    setup(git, dir) {
      sides(git, dir);
      looseRef(dir, "refs/heads/short", "ref: side1\0\n");
      looseRef(dir, "refs/heads/bare", "ref: side2\n");
    },
    commands: [
      ["rev-parse", "short"],
      ["checkout", "short"],
      ["branch", "fresh", "short"],
      ["merge", "bare"],
    ],
  },
  "packed-refs without a final newline": packedRecipe((text) => text.slice(0, -1)),
  "packed-refs with a tab between object and name": packedRecipe((text) =>
    text.replace(" refs/heads/side1\n", "\trefs/heads/side1\n"),
  ),
  "packed-refs with a comment after the header": packedRecipe((text) =>
    text.replace("\n", "\n# comment\n"),
  ),
  // Native finds refs past the comment by binary search, but `checkout` dies after switching.
  "packed-refs with a long comment after the header": packedRecipe(
    (text) => text.replace("\n", "\n# a comment long enough to fill a whole packed-refs record\n"),
    [["rev-parse", "side1"], ["rev-parse", "side2"], ["branch"], ["branch", "fresh"]],
  ),
  "unsorted packed-refs with a comment": packedRecipe((text) =>
    text.replace(/^.*\n/u, "# pack-refs with: peeled\n# comment\n"),
  ),
  "packed-refs whose first line is another comment": packedRecipe((text) =>
    text.replace(/^.*\n/u, "# hello\n"),
  ),
  "packed-refs with a CRLF line": packedRecipe((text) =>
    text.replace(" refs/heads/side2\n", " refs/heads/side2\r\n"),
  ),
  "packed-refs with a raw byte in an unknown header trait": packedRecipe((text) =>
    Buffer.concat([
      Buffer.from(text.replace(/^(.*)\n/u, "$1")),
      Buffer.from([0xff, 0x0a]),
      Buffer.from(text.replace(/^.*\n/u, "")),
    ]),
  ),
  // Native rewrites packed-refs before it removes a loose ref, so a file it cannot read fails
  // the delete with the loose branch kept. (`branch -d` dies earlier in native, when parsing a
  // commit lists `refs/replace/` and reads the record after it; Waffle has no replace refs.)
  // Native reads the packed record a delete names, and every record only when it rewrites the
  // file, so a malformed record fails only a delete that rewrites packed-refs.
  "deleting a packed branch beside an unreadable packed-refs record": {
    setup(git, dir) {
      sides(git, dir);
      git("branch", "drop", "side2");
      git("pack-refs", "--all");
      git("update-ref", "refs/heads/drop", "side1");
      malformedFirstRecord(dir);
    },
    commands: [
      ["branch", "-D", "drop"],
      ["branch", "-d", "drop"],
    ],
  },
  // Native locks `<ref>.lock` and `packed-refs.lock` before it publishes anything, and rewrites
  // packed-refs through `packed-refs.new`, so a delete that cannot finish changes nothing.
  "deleting a packed branch with an empty directory in its loose place": {
    setup(git, dir) {
      sides(git, dir);
      git("branch", "drop", "side1");
      git("pack-refs", "--all");
      mkdirSync(join(dir, ".git/refs/heads/drop"));
    },
    commands: [
      ["branch", "-D", "drop"],
      ["branch", "-d", "drop"],
    ],
  },
  "deleting a branch whose loose ref is locked": {
    setup(git, dir) {
      sides(git, dir);
      git("branch", "drop", "side1");
      git("pack-refs", "--all");
      git("update-ref", "refs/heads/drop", "side2");
      writeFileSync(join(dir, ".git/refs/heads/drop.lock"), "");
    },
    commands: [["branch", "-D", "drop"]],
  },
  "deleting a branch while packed-refs is locked": {
    setup(git, dir) {
      sides(git, dir);
      git("config", "core.packedRefsTimeout", "0");
      git("branch", "drop", "side1");
      git("pack-refs", "--all");
      git("update-ref", "refs/heads/drop", "side2");
      git("branch", "loose", "side1");
      writeFileSync(join(dir, ".git/packed-refs.lock"), "");
    },
    commands: [
      ["branch", "-D", "drop"],
      ["branch", "-D", "loose"],
    ],
  },
  "deleting nested branches removes the directories they emptied": {
    setup(git, dir) {
      sides(git, dir);
      git("branch", "a/b/packed", "side1");
      git("branch", "a/b/kept", "side1");
      git("pack-refs", "--all");
      git("branch", "x/y/loose", "side1");
      git("branch", "x/kept", "side1");
      git("branch", "p/q/alone", "side1");
    },
    commands: [
      ["branch", "-D", "a/b/packed"],
      ["branch", "-D", "x/y/loose"],
      ["branch", "-D", "p/q/alone"],
    ],
  },
  "deleting a loose branch beside an unreadable packed-refs record": {
    setup(git, dir) {
      sides(git, dir);
      git("pack-refs", "--all");
      git("branch", "drop", "side1");
      malformedFirstRecord(dir);
    },
    commands: [["branch", "-D", "drop"]],
  },
  "deleting a symbolic branch": {
    setup(git, dir) {
      sides(git, dir);
      looseRef(dir, "refs/heads/drop", "ref: refs/heads/missing\n");
      looseRef(dir, "refs/heads/alias", "ref: refs/heads/side2\n");
    },
    commands: [
      ["branch", "-D", "drop"],
      ["branch", "-d", "drop"],
      ["branch", "-d", "alias"],
    ],
  },
  // Native copies the header as a C string, so its traits end at a NUL: this file is unsorted.
  "packed-refs whose sorted trait follows a NUL": packedRecipe(
    (text) => {
      const records = text.replace(/^.*\n/u, "");
      return `# pack-refs with: ignored\0 sorted \n${records.slice(0, 40)} refs/heads/zz\n${records}`;
    },
    [["rev-parse", "zz"], ["checkout", "zz"], ["branch", "-D", "zz"], ["branch", "-D", "side2"]],
  ),
  "packed-refs with no space after the header's colon": packedRecipe((text) =>
    text.replace("# pack-refs with: ", "# pack-refs with:"),
  ),
  // Native writes every kept record anew: a lowercase object ID, a space, a zero object ID and
  // no peeled line for a broken name, and a tag's peeled line.
  "deleting from packed-refs that native writes differently": {
    setup(git, dir) {
      sides(git, dir);
      git("tag", "-a", "-m", "annotated", "annotated", "side1");
      git("pack-refs", "--all");
      const path = join(dir, ".git/packed-refs");
      const text = readFileSync(path, "utf8");
      const oid = git("rev-parse", "side1").trim();
      const broken = `${oid.toUpperCase()} refs/heads/keep..bad\n^${oid}\n`;
      writeFileSync(
        path,
        text
          .replace(`${oid} refs/heads/side1\n`, `${oid.toUpperCase()}\trefs/heads/side1\n`)
          .replace(/(.* refs\/heads\/main\n)/u, `${broken}$1`),
      );
    },
    commands: [
      ["branch", "-D", "side2"],
      ["rev-parse", "side1"],
      ["rev-parse", "annotated"],
    ],
  },
  "checkout.defaultRemote choosing among remotes that have a branch": {
    setup(git, dir) {
      sides(git, dir);
      for (const remote of ["origin", "mirror"])
        git("remote", "add", remote, `https://example.invalid/${remote}.git`);
      git("update-ref", "refs/remotes/origin/feat", "side1");
      git("update-ref", "refs/remotes/mirror/feat", "side2");
      git("update-ref", "refs/remotes/origin/solo", "side1");
      git("config", "checkout.defaultRemote", "mirror");
    },
    commands: [
      ["checkout", "feat"],
      ["switch", "feat"],
      ["checkout", "solo"],
    ],
  },
  "checkout.defaultRemote with no value": {
    setup(git, dir) {
      sides(git, dir);
      git("remote", "add", "origin", "https://example.invalid/origin.git");
      git("update-ref", "refs/remotes/origin/solo", "side1");
      writeFileSync(join(dir, ".git/config"), `${readFileSync(join(dir, ".git/config"), "utf8")}[checkout]\n\tdefaultRemote\n`);
    },
    commands: [
      ["checkout", "solo"],
      ["switch", "solo"],
      ["checkout", "side1"],
    ],
  },
  "branch with a start point that names nothing, and deleting a missing branch": {
    setup(git, dir) {
      sides(git, dir);
    },
    commands: [
      ["branch", "fresh", "missing"],
      ["branch", "fresh", "side1"],
      ["branch", "-D", "missing"],
      ["branch", "-d", "missing"],
    ],
  },
  "checkout.defaultRemote naming a remote without the branch": {
    setup(git, dir) {
      sides(git, dir);
      for (const remote of ["origin", "mirror"])
        git("remote", "add", remote, `https://example.invalid/${remote}.git`);
      git("update-ref", "refs/remotes/origin/feat", "side1");
      git("update-ref", "refs/remotes/mirror/feat", "side2");
      git("config", "checkout.defaultRemote", "elsewhere");
    },
    commands: [
      ["checkout", "feat"],
      ["switch", "feat"],
    ],
  },
  "HEAD and names that match nothing": {
    setup(git, dir) {
      commit(git, dir, "base");
      writeFileSync(join(dir, "base"), "changed\n");
    },
    commands: [
      ["checkout", "HEAD"],
      ["switch", "HEAD"],
      ["checkout", "missing"],
      ["switch", "missing"],
      ["checkout", "-b", "fresh", "missing"],
      ["switch", "-c", "fresh", "missing"],
      ["merge", "missing"],
    ],
  },
};

/** What a command left behind, read by native Git: HEAD, every ref, branch config, status. */
function state(dir: string) {
  const read = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: dir, env: environment, encoding: "utf8" });
    return result.stdout;
  };
  return {
    head: read("symbolic-ref", "-q", "HEAD") || "detached\n",
    commit: read("log", "-1", "--format=%s", "HEAD"),
    refs: read("for-each-ref", "--format=%(refname) %(objectname) %(symref)"),
    config: read("config", "--get-regexp", "^branch\\."),
    worktree: read("status", "--porcelain", "--untracked-files=all"),
    // Read directly, since `for-each-ref` fails on a packed-refs file native cannot read.
    loose: looseRefs(dir),
    locks: readdirSync(join(dir, ".git")).filter((name) => /\.(lock|new)$/u.test(name)),
    packed: existsSync(join(dir, ".git/packed-refs"))
      ? readFileSync(join(dir, ".git/packed-refs")).toString("latin1")
      : undefined,
  };
}

/** Every loose ref file under `.git/refs` with its bytes, and every directory. */
function looseRefs(dir: string) {
  const root = join(dir, ".git/refs");
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .sort()
    .map((path) =>
      statSync(join(root, path)).isFile()
        ? `${path} ${readFileSync(join(root, path)).toString("latin1")}`
        : `${path}/`,
    );
}

/** Commands whose output is the result, so the comparison includes stdout. */
const PRINTS = new Set(["rev-parse", "config"]);

/** The exit status, and for `rev-parse` and `config`, stdout too. */
async function waffle(dir: string, argv: readonly string[]) {
  const result = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
    argv,
    cwd: dir,
    env: environment,
  });
  return { exit: result.status, stdout: PRINTS.has(argv[0]!) ? result.stdout : "" };
}

function native(dir: string, argv: readonly string[]) {
  const result = spawnSync("git", argv, { cwd: dir, env: environment, encoding: "utf8" });
  if (result.error) throw result.error;
  return { exit: result.status, stdout: PRINTS.has(argv[0]!) ? result.stdout : "" };
}

for (const [name, recipe] of Object.entries(recipes))
  test(`checkout, switch and merge resolve names like native Git: ${name}`, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-git-revisions-"));
    try {
      const fixture = join(scratch, "fixture");
      mkdirSync(fixture);
      const git = nativeIn(fixture);
      git("init", "-q", "-b", "main");
      recipe.setup(git, fixture);
      for (const [index, command] of recipe.commands.entries()) {
        const argv = typeof command === "function" ? command(git) : command;
        const ours = join(scratch, `waffle-${index}`);
        const theirs = join(scratch, `native-${index}`);
        cpSync(fixture, ours, { recursive: true });
        cpSync(fixture, theirs, { recursive: true });
        const label = `git ${argv.join(" ")}`;
        const before = state(fixture);
        const actual = { ...(await waffle(ours, argv)), ...state(ours) };
        const expected = { ...native(theirs, argv), ...state(theirs) };
        // Native can update the index and worktree before refusing an ambiguous start point;
        // Waffle refuses first, so a failed command leaves them as they were.
        if (expected.exit !== 0) expected.worktree = before.worktree;
        assert.deepEqual(actual, expected, label);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

/** Native reads a config value up to the newline, U+2028 and U+2029 included; so must Waffle,
 * both for `git config` and for the tracking config a guessed branch writes. */
test("config values with U+2028 or U+2029 read back as native Git reads them", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-revisions-"));
  try {
    const git = nativeIn(scratch);
    git("init", "-q", "-b", "main");
    remoteOnly("feat line").setup(git, scratch);
    git("config", "user.name", "Line Para Graph");
    const name = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
      argv: ["config", "user.name"],
      cwd: scratch,
      env: environment,
    });
    assert.deepEqual(name, { status: 0, stdout: git("config", "user.name"), stderr: "" });
    assert.equal((await waffle(scratch, ["switch", "feat line"])).exit, 0);
    const path = "branch.feat line.merge";
    const merge = await isomorphic.getConfig({ fs: nodeGitFilesystem, dir: scratch, path });
    assert.equal(`${merge}\n`, git("config", path));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
