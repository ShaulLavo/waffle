import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRuntime } from "@waffle-os/runtime";
import { runGit } from "../src/git-command.ts";
import type { GitContext } from "../src/git-context.ts";
import { commandFilesystem, recordIndex } from "../src/git-convert.ts";
import { gitFilesystem } from "../src/git-filesystem.ts";
import { stagePaths } from "../src/git-index.ts";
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
  GIT_AUTHOR_NAME: "Stash",
  GIT_AUTHOR_EMAIL: "stash@example.invalid",
  GIT_COMMITTER_NAME: "Stash",
  GIT_COMMITTER_EMAIL: "stash@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

type Native = (...args: string[]) => string;

function nativeIn(dir: string): Native {
  return (...args) => execFileSync("git", args, { cwd: dir, env: environment, encoding: "utf8" });
}

function write(dir: string, path: string, contents: string) {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), contents);
}

/** Every work-tree entry: a directory, a file's mode and bytes, or a link's target bytes. */
function worktree(dir: string, base = ""): string[] {
  return readdirSync(join(dir, base))
    .sort()
    .flatMap((name) => {
      const path = base ? `${base}/${name}` : name;
      return path === ".git" ? [] : worktreeEntry(dir, path);
    });
}

function worktreeEntry(dir: string, path: string): string[] {
  const full = join(dir, path);
  const stats = lstatSync(full);
  if (stats.isSymbolicLink())
    return [`${path} -> ${readlinkSync(full, { encoding: "buffer" }).toString("hex")}`];
  if (stats.isDirectory()) return [`${path}/`].concat(worktree(dir, path));
  const digest = createHash("sha1").update(readFileSync(full)).digest("hex");
  return [`${path} ${(stats.mode & 0o777).toString(8)} ${digest}`];
}

/**
 * The warnings, `--index`'s `apply --cached` refusals in order, and the conversion refusal without
 * its `fatal:` or `git:` prefix. Other messages differ in wording and are not compared.
 */
function comparedMessages(stderr: string) {
  return stderr.split("\n").flatMap((line) => {
    if (line.startsWith("warning: ") || CACHED_REFUSAL.test(line)) return [line];
    return line.includes(" would be replaced by ") ? [line.slice(line.indexOf(": ") + 2)] : [];
  });
}

const CACHED_REFUSAL = new RegExp(
  [
    "^error: (?:.+: (?:wrong type|does not exist in index|already exists in index|patch does not apply)",
    "patch failed: .+:\\d+",
    "the patch applies to '.+' \\([0-9a-f]{40}\\), which does not match the current contents\\.",
    "removal patch leaves file contents",
    "conflicts in index\\. Try without --index\\.)$",
  ].join("|"),
  "u",
);

/** What a command left behind, read by native Git and from the work tree. */
function state(dir: string, exit: number | null, stderr: string) {
  const read = (...args: string[]) =>
    spawnSync("git", args, { cwd: dir, env: environment, encoding: "utf8" }).stdout;
  return {
    exit,
    messages: comparedMessages(stderr),
    worktree: worktree(dir),
    index: read("ls-files", "--stage"),
    stash: read("rev-parse", "-q", "--verify", "stash@{0}^{tree}"),
    head: read("rev-parse", "HEAD"),
    parents: read("rev-list", "--no-walk", "--parents", "stash@{0}").split(" ").length,
  };
}

function waffle(dir: string, argv: readonly string[], filesystem = nodeGitFilesystem) {
  return captureGit((invocation) => runGit(filesystem, invocation), { argv, cwd: dir, env: environment });
}

interface Case {
  readonly setup: (git: Native, dir: string) => void;
  readonly argv: readonly string[];
  /** Where the command runs, relative to the work tree. */
  readonly cwd?: string;
  /** Run on each copy just before the command, and undone after it. */
  readonly around?: { readonly before: (dir: string) => void; readonly after: (dir: string) => void };
  /** State that Waffle does not yet match, left out of the comparison. */
  readonly ignore?: "worktree";
  /** Compare the command's stdout too. */
  readonly stdout?: boolean;
  readonly skip?: boolean;
}

const asRoot = process.getuid?.() === 0;

/** `f` and `g` committed, plus whatever `extra` adds before the commit. */
function base(git: Native, dir: string, extra = () => {}) {
  write(dir, "f", "f\n");
  write(dir, "g", "g\n");
  extra();
  git("add", "-A");
  git("commit", "-q", "-m", "base");
}

/**
 * `f` committed as `old\n` with `f text eol=lf`, and a branch `other` without the attribute where
 * `f` is `new\n`; then `f` is `old\r\n` on `main`. The converted content matches the index, but
 * the size does not, so native calls `f` modified without reading it (read-cache.c ie_match_stat).
 */
function crlfEdit(git: Native, dir: string) {
  write(dir, ".gitattributes", "f text eol=lf\n");
  base(git, dir, () => write(dir, "f", "old\n"));
  git("checkout", "-q", "-b", "other");
  git("rm", "-q", ".gitattributes");
  write(dir, "f", "new\n");
  git("commit", "-q", "-am", "other");
  git("checkout", "-q", "main");
  write(dir, "f", "old\r\n");
}

/** `f` committed with mode `from`, a stash of an edit to it, then `f` staged with mode `to`. */
function stagedModeOver(git: Native, dir: string, from: number, to: number) {
  base(git, dir, () => chmodSync(join(dir, "f"), from));
  write(dir, "f", "f\nstashed\n");
  git("stash", "-q");
  chmodSync(join(dir, "f"), to);
  git("add", "f");
}

/**
 * `f` committed as `committed`, a stash whose index holds `stashed` there, then `staged` staged.
 * Without `committed`, `base`'s own `f`.
 */
function stagedOverIndexPatch(git: Native, dir: string, stashed: string, staged: string, committed?: string) {
  base(git, dir, () => committed !== undefined && write(dir, "f", committed));
  write(dir, "f", stashed);
  git("add", "f");
  git("stash", "-q");
  write(dir, "f", staged);
  git("add", "f");
}

/** Twenty numbered lines, with `edits` replacing some by line number. */
function numbered(edits: Readonly<Record<number, string>>) {
  return Array.from({ length: 20 }, (_, at) => `${edits[at + 1] ?? at + 1}\n`).join("");
}

/** Each word on a line of its own. */
function lines(words: readonly string[]) {
  return words.map((word) => `${word}\n`).join("");
}

const cases: Record<string, Case> = {
  "status lists a CRLF edit whose converted content matches the index": {
    setup: crlfEdit,
    argv: ["status", "--porcelain"],
    stdout: true,
  },
  "checkout keeps a CRLF edit whose converted content matches the index": {
    setup: crlfEdit,
    argv: ["checkout", "other"],
  },
  "stash push resets a CRLF edit whose converted content matches the index": {
    setup: crlfEdit,
    argv: ["stash", "push"],
  },
  "add -A that core.safecrlf refuses leaves the index unchanged": {
    setup(git, dir) {
      base(git, dir);
      git("config", "core.autocrlf", "input");
      git("config", "core.safecrlf", "true");
      write(dir, "f", "edited\n");
      write(dir, "z", "mixed\r\nlines\n");
    },
    argv: ["add", "-A"],
  },
  ...Object.fromEntries(
    ["true", "warn"].map((safecrlf) => [
      `stash push with core.safecrlf ${safecrlf} leaves an untouched LF file alone`,
      {
        setup(git: Native, dir: string) {
          base(git, dir);
          git("config", "core.autocrlf", "true");
          git("config", "core.safecrlf", safecrlf);
          write(dir, "g", "edited\r\n");
        },
        // Waffle's checkout writes LF where core.autocrlf true writes CRLF (docs/bun-patches.md).
        ignore: "worktree" as const,
        argv: ["stash", "push"],
      },
    ]),
  ),
  "add -A keeps CRLF in a file whose name starts with a BOM and whose indexed blob has CRLF": {
    setup(git, dir) {
      base(git, dir, () => write(dir, "\ufeffb", "x\r\n"));
      git("config", "core.autocrlf", "input");
      write(dir, "\ufeffb", "y\r\n");
    },
    argv: ["add", "-A"],
  },
  "add -A ignores a .gitattributes that is a symbolic link, with native's warning": {
    setup(git, dir) {
      base(git, dir);
      write(dir, "rules", "*.txt text\n");
      symlinkSync("rules", join(dir, ".gitattributes"));
      write(dir, "m.txt", "x\r\n");
    },
    argv: ["add", "-A"],
  },
  "add -A finds no character class named toString": {
    setup(git, dir) {
      base(git, dir);
      git("config", "core.autocrlf", "input");
      write(dir, ".gitattributes", "[[:toString:]] -text\n");
      write(dir, "t", "x\r\n");
    },
    argv: ["add", "-A"],
  },
  "status lists nothing for a file only its group may execute": {
    setup(git, dir) {
      base(git, dir);
      chmodSync(join(dir, "f"), 0o654);
    },
    argv: ["status", "--porcelain"],
    stdout: true,
  },
  "stash push keeps the group execute bit of a file its owner may not execute": {
    setup(git, dir) {
      base(git, dir);
      chmodSync(join(dir, "f"), 0o654);
      write(dir, "g", "edited\n");
    },
    argv: ["stash", "push"],
  },
  "stash push resets a CRLF edit made under attributes it also resets": {
    setup(git, dir) {
      write(dir, ".gitattributes", "f -text\n");
      base(git, dir);
      write(dir, ".gitattributes", "f text eol=lf\n");
      write(dir, "f", "f\r\n");
    },
    argv: ["stash", "push"],
  },
  "stash push resets a stashed mode change": {
    setup(git, dir) {
      base(git, dir);
      chmodSync(join(dir, "f"), 0o755);
      write(dir, "g", "edited\n");
    },
    argv: ["stash", "push"],
  },
  // Native's merge takes a path's mode and content apart: a mode the index changed since the
  // stash's base stays staged, and the stash's content is written with it.
  "stash pop keeps a staged chmod +x and writes the stash's content with it": {
    setup(git, dir) {
      stagedModeOver(git, dir, 0o644, 0o755);
    },
    argv: ["stash", "pop"],
  },
  "stash apply --index keeps a staged chmod +x and writes the stash's content with it": {
    setup(git, dir) {
      stagedModeOver(git, dir, 0o644, 0o755);
    },
    argv: ["stash", "apply", "--index"],
  },
  "stash pop keeps a staged chmod -x over a file the stash edits": {
    setup(git, dir) {
      stagedModeOver(git, dir, 0o755, 0o644);
    },
    argv: ["stash", "pop"],
  },
  "stash pop keeps a chmod staged with update-index under core.fileMode false": {
    setup(git, dir) {
      base(git, dir);
      git("config", "core.filemode", "false");
      write(dir, "f", "f\nstashed\n");
      git("stash", "-q");
      git("update-index", "--chmod=+x", "f");
    },
    argv: ["stash", "pop"],
  },
  // Native's `--index` applies the stash's index first, which deletes `f` with a warning that its
  // mode is not the one expected, then resets the index to HEAD; its merge then refuses `f`, whose
  // file is no longer the index's.
  "stash pop --index refuses a stashed deletion of a file whose mode is staged": {
    setup(git, dir) {
      base(git, dir);
      git("rm", "-q", "f");
      git("stash", "-q");
      chmodSync(join(dir, "f"), 0o755);
      git("add", "f");
    },
    argv: ["stash", "pop", "--index"],
  },
  // Native's `apply --cached` checks each path the stash's index changes against its index entry
  // and fails before the reset, so the index keeps what it holds.
  // Native's `apply --cached` applies the stash's index patch to what the index holds, three lines
  // of context to a hunk and no fuzz, and refuses with the index kept when a hunk does not apply.
  "stash pop --index refuses a staged edit the stash's index patch does not apply to": {
    setup(git, dir) {
      stagedOverIndexPatch(git, dir, "f\nstashed\n", "f\nstaged\n");
    },
    argv: ["stash", "pop", "--index"],
  },
  "stash pop --index refuses a staged edit the patch does not apply to and keeps the untracked files stashed": {
    setup(git, dir) {
      base(git, dir);
      write(dir, "f", "f\nstashed\n");
      git("add", "f");
      write(dir, "n", "n\n");
      git("stash", "-q", "--include-untracked");
      write(dir, "f", "f\nstaged\n");
      git("add", "f");
    },
    argv: ["stash", "pop", "--index"],
  },
  "stash pop --index applies its index patch over a staged edit elsewhere, then refuses as native's merge does": {
    setup(git, dir) {
      stagedOverIndexPatch(git, dir, numbered({ 2: "two" }), numbered({ 18: "eighteen" }), numbered({}));
    },
    argv: ["stash", "pop", "--index"],
  },
  "stash pop --index applies its index patch where staged lines moved it": {
    setup(git, dir) {
      stagedOverIndexPatch(git, dir, numbered({ 10: "ten" }), `a\nb\nc\n${numbered({})}`, numbered({}));
    },
    argv: ["stash", "pop", "--index"],
  },
  "stash pop --index refuses a hunk at the first line that staged lines moved": {
    setup(git, dir) {
      stagedOverIndexPatch(git, dir, numbered({ 1: "one" }), `top\n${numbered({})}`, numbered({}));
    },
    argv: ["stash", "pop", "--index"],
  },
  "stash pop --index names the hunk of its index patch that does not apply": {
    setup(git, dir) {
      stagedOverIndexPatch(git, dir, numbered({ 2: "two", 15: "fifteen" }), numbered({ 16: "sixteen" }), numbered({}));
    },
    argv: ["stash", "pop", "--index"],
  },
  "stash pop --index refuses a staged binary file the stash's index changed from another": {
    setup(git, dir) {
      stagedOverIndexPatch(git, dir, "a\0c", "a\0d", "a\0b");
    },
    argv: ["stash", "pop", "--index"],
  },
  // Among repeated lines, the hunk's context is where xdiff's Myers and its sliding place the change.
  "stash pop --index refuses an edit among repeated lines whose context a staged edit changed": {
    setup(git, dir) {
      const committed = ["p", "q", "r"].concat(Array<string>(8).fill("x"), ["s", "t", "u", "v"]);
      const edit = (line: number, word: string) => lines(committed.with(line - 1, word));
      stagedOverIndexPatch(git, dir, edit(4, "NEW"), edit(7, "STAGED"), lines(committed));
    },
    argv: ["stash", "pop", "--index"],
  },
  "stash pop --index applies an edit among repeated lines past a staged edit outside its context": {
    setup(git, dir) {
      const committed = ["p", "q", "r", "x", "x", "x", "y", "s", "t", "u", "v"];
      const edit = (line: number, word: string) => lines(committed.with(line - 1, word));
      stagedOverIndexPatch(git, dir, edit(4, "NEW"), edit(8, "STAGED"), lines(committed));
    },
    argv: ["stash", "pop", "--index"],
  },
  "stash pop --index refuses a text file the diff attribute makes binary": {
    setup(git, dir) {
      write(dir, ".gitattributes", "f -diff\n");
      stagedOverIndexPatch(git, dir, numbered({ 5: "five" }), numbered({ 17: "seventeen" }), numbered({}));
    },
    argv: ["stash", "pop", "--index"],
  },
  "stash pop --index applies a text patch to a file with a NUL that the diff attribute makes text": {
    setup(git, dir) {
      write(dir, ".gitattributes", "f diff\n");
      const nul = { 11: "z\0z" };
      stagedOverIndexPatch(git, dir, numbered({ ...nul, 3: "three" }), numbered({ ...nul, 17: "seventeen" }), numbered(nul));
    },
    argv: ["stash", "pop", "--index"],
  },
  "stash pop --index refuses a staged edit to a file the stash's index deletes": {
    setup(git, dir) {
      base(git, dir);
      git("rm", "-q", "f");
      git("stash", "-q");
      write(dir, "f", "f\nstaged\n");
      git("add", "f");
    },
    argv: ["stash", "pop", "--index"],
  },
  "stash pop --index refuses a staged gitlink other than its index patch's": {
    setup(git, dir) {
      const gitlink = (oid: string) => git("update-index", "--add", "--cacheinfo", `160000,${oid},sub`);
      base(git, dir);
      gitlink("1".repeat(40));
      git("commit", "-qm", "submodule");
      gitlink("2".repeat(40));
      write(dir, "f", "f\nstashed\n");
      git("stash", "-q");
      gitlink("3".repeat(40));
    },
    argv: ["stash", "pop", "--index"],
  },
  "stash pop --index refuses a staged gitlink where the stash's index edits a file": {
    setup(git, dir) {
      base(git, dir);
      write(dir, "f", "f\nstaged\n");
      git("add", "f");
      git("stash", "-q");
      git("rm", "-q", "--cached", "f");
      git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD").trim()},f`);
    },
    argv: ["stash", "pop", "--index"],
  },
  "stash pop --index refuses a staged gitlink where the stash's index adds a file": {
    setup(git, dir) {
      base(git, dir);
      write(dir, "n", "n\n");
      git("add", "n");
      git("stash", "-q");
      git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD").trim()},n`);
    },
    argv: ["stash", "pop", "--index"],
  },
  "stash pop --index refuses a staged symbolic link where the stash's index edits a file": {
    setup(git, dir) {
      base(git, dir);
      write(dir, "f", "f\nstaged\n");
      git("add", "f");
      git("stash", "-q");
      rmSync(join(dir, "f"));
      symlinkSync("g", join(dir, "f"));
      git("add", "f");
    },
    argv: ["stash", "pop", "--index"],
  },
  "stash pop --index refuses a staged deletion where the stash's index edits a file": {
    setup(git, dir) {
      base(git, dir);
      write(dir, "f", "f\nstaged\n");
      git("add", "f");
      git("stash", "-q");
      git("rm", "-q", "f");
    },
    argv: ["stash", "pop", "--index"],
  },
  // Native's patch, and so its refusals, list `d.b` before `d/a`, in the index's byte order.
  "stash pop --index refuses staged deletions in the order of native's patch": {
    setup(git, dir) {
      base(git, dir, () => {
        write(dir, "d.b", "b\n");
        write(dir, "d/a", "a\n");
      });
      write(dir, "d.b", "b\nstaged\n");
      write(dir, "d/a", "a\nstaged\n");
      git("add", "d.b", "d/a");
      git("stash", "-q");
      git("rm", "-q", "d.b", "d/a");
    },
    argv: ["stash", "pop", "--index"],
  },
  "stash pop leaves alone a file whose stashed mode change is staged, keeping its unstaged edit": {
    setup(git, dir) {
      base(git, dir);
      chmodSync(join(dir, "f"), 0o755);
      git("stash", "-q");
      chmodSync(join(dir, "f"), 0o755);
      git("add", "f");
      write(dir, "f", "f\nunstaged\n");
    },
    argv: ["stash", "pop"],
  },
  // Both sides deleted the gitlink, so native's merge leaves the deletion staged and applies `f`.
  "stash pop keeps a gitlink deletion staged that the stash made too": {
    setup(git, dir) {
      base(git, dir);
      git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD").trim()},sub`);
      git("commit", "-qm", "submodule");
      git("rm", "-q", "--cached", "sub");
      write(dir, "f", "f\nstashed\n");
      git("stash", "-q");
      git("rm", "-q", "--cached", "sub");
    },
    argv: ["stash", "pop"],
  },
  "stash push resets a retargeted symbolic link": {
    setup(git, dir) {
      base(git, dir, () => symlinkSync("f", join(dir, "link")));
      rmSync(join(dir, "link"));
      symlinkSync("g", join(dir, "link"));
    },
    argv: ["stash", "push"],
  },
  "stash push removes the directories of a staged new file": {
    setup(git, dir) {
      base(git, dir);
      write(dir, "n/m/x", "x\n");
      git("add", "n");
    },
    argv: ["stash", "push"],
  },
  "stash push -u removes the directories of untracked files": {
    setup(git, dir) {
      base(git, dir, () => write(dir, ".gitignore", "*.log\n"));
      write(dir, "f", "edited\n");
      write(dir, "u/v/y", "y\n");
      write(dir, "kept/z", "z\n");
      write(dir, "kept/ignored.log", "log\n");
    },
    argv: ["stash", "push", "-u"],
  },
  "stash push with core.autocrlf input": {
    setup(git, dir) {
      git("config", "core.autocrlf", "input");
      base(git, dir);
      write(dir, "f", "x\r\ny\r\n");
    },
    argv: ["stash", "push"],
  },
  "add with core.autocrlf input": {
    setup(git, dir) {
      git("config", "core.autocrlf", "input");
      base(git, dir);
      write(dir, "f", "x\r\ny\r\n");
    },
    argv: ["add", "f"],
  },
  "checkout removes a directory it emptied": {
    setup(git, dir) {
      base(git, dir);
      git("checkout", "-q", "-b", "deep");
      write(dir, "n/m/x", "x\n");
      git("add", "n");
      git("commit", "-q", "-m", "deep");
    },
    argv: ["checkout", "main"],
  },
  "stash push with core.autocrlf input keeps a binary file's CRLF": {
    setup(git, dir) {
      base(git, dir, () => write(dir, "bin", "old\0\n"));
      git("config", "core.autocrlf", "input");
      write(dir, "bin", "new\0\r\n");
    },
    argv: ["stash", "push"],
  },
  "stash push with core.autocrlf input keeps a byte order mark and a -text file's CRLF": {
    setup(git, dir) {
      base(git, dir, () => {
        write(dir, ".gitattributes", "*.dat -text\n");
        write(dir, "raw.dat", "old\n");
        write(dir, "bom.txt", "old\n");
      });
      git("config", "core.autocrlf", "input");
      write(dir, "raw.dat", "x\r\ny\r\n");
      write(dir, "bom.txt", "\ufeffx\r\ny\r\n");
    },
    argv: ["stash", "push"],
  },
  "add -A converts line endings by attribute": {
    setup(git, dir) {
      base(git, dir);
      git("config", "core.autocrlf", "input");
      write(
        dir,
        ".gitattributes",
        [
          "[attr]keep -text",
          "*.bin binary",
          "*.dat text",
          "/top.md -text",
          "deep/**/*.md -text",
          '"sp ace.txt" -text',
          "k.txt keep",
          "x/ -text",
          "!neg.txt -text",
          "",
        ].join("\n"),
      );
      write(dir, ".git/info/attributes", "info.txt -text\n");
      write(dir, "sub/.gitattributes", "*.txt -text\nre.txt text\n");
      const crlf = "x\r\ny\r\n";
      for (const path of ["plain.txt", "a.bin", "top.md", "inner/top.md", "deep/a/b/c.md"])
        write(dir, path, crlf);
      for (const path of ["sp ace.txt", "k.txt", "info.txt", "sub/c.txt", "sub/re.txt", "neg.txt"])
        write(dir, path, crlf);
      write(dir, "x/y.txt", crlf);
      write(dir, "forced.dat", "x\0\r\ny\r\n");
      write(dir, "nul.txt", "x\0\r\ny\r\n");
      write(dir, "lone.txt", "x\ry\r\n");
      write(dir, "control.txt", "\x01\x02\x03\r\n");
      write(dir, "eof.txt", "x\r\n\x1a");
    },
    argv: ["add", "-A"],
  },
  "add -A converts for text=auto without core.autocrlf": {
    setup(git, dir) {
      base(git, dir);
      write(dir, ".gitattributes", "* text=auto\n*.lf eol=lf\n*.raw -text eol=lf\n");
      write(dir, "a.txt", "x\r\ny\r\n");
      write(dir, "b.lf", "x\0\r\n");
      write(dir, "c.raw", "x\r\n");
    },
    argv: ["add", "-A"],
  },
  ...Object.fromEntries(
    ["0x1", "1k", "bad", "008", "2147483648"].map((value) => [
      `add with core.autocrlf ${value}`,
      {
        setup(git: Native, dir: string) {
          base(git, dir);
          git("config", "core.autocrlf", value);
          write(dir, "f", "x\r\ny\r\n");
        },
        // Native's own state reads would refuse the value too, so it goes once the command ran.
        around: { before() {}, after: (dir: string) => dropConfig(dir, "autocrlf") },
        argv: ["add", "f"],
      },
    ]),
  ),
  "add reads an index written with index.skipHash": {
    setup(git, dir) {
      git("config", "index.skipHash", "true");
      base(git, dir);
      write(dir, "f", "edited\n");
    },
    argv: ["add", "f"],
  },
  "checkout keeps a directory it may not change": {
    setup(git, dir) {
      base(git, dir);
      git("checkout", "-q", "-b", "deep");
      write(dir, "d/sub/x", "x\n");
      git("add", "d");
      git("commit", "-q", "-m", "deep");
    },
    around: {
      before: (dir) => chmodSync(join(dir, "d"), 0o555),
      after: (dir) => chmodSync(join(dir, "d"), 0o755),
    },
    argv: ["checkout", "main"],
    skip: asRoot,
  },
  "checkout keeps the directory it runs in": {
    setup(git, dir) {
      base(git, dir);
      git("checkout", "-q", "-b", "deep");
      write(dir, "d/sub/x", "x\n");
      git("add", "d");
      git("commit", "-q", "-m", "deep");
    },
    cwd: "d/sub",
    argv: ["checkout", "main"],
  },
  "stash push -u with no untracked files": {
    setup(git, dir) {
      base(git, dir);
      write(dir, "f", "edited\n");
    },
    argv: ["stash", "push", "-u"],
  },
  "stash push with a staged new file deleted from the work tree": {
    setup(git, dir) {
      base(git, dir);
      write(dir, "n/new", "new\n");
      git("add", "n/new");
      rmSync(join(dir, "n/new"));
    },
    argv: ["stash", "push"],
  },
  "stash push -u keeps the directory it runs in": {
    setup(git, dir) {
      base(git, dir);
      write(dir, "d/sub/u", "u\n");
    },
    cwd: "d/sub",
    argv: ["stash", "push", "-u"],
  },
  "stash push with core.fileMode false keeps the executable bit": {
    setup(git, dir) {
      base(git, dir);
      git("config", "core.fileMode", "false");
      chmodSync(join(dir, "f"), 0o755);
      write(dir, "g", "edited\n");
    },
    argv: ["stash", "push"],
  },
  ...Object.fromEntries(
    [["stash", "push"], ["add", "f"]].flatMap((argv) => [
      [
        `${argv.join(" ")} with core.safecrlf true refuses a mixed file and writes nothing`,
        {
          setup(git: Native, dir: string) {
            base(git, dir);
            git("config", "core.autocrlf", "input");
            git("config", "core.safecrlf", "true");
            write(dir, "f", "a\r\nb\n");
          },
          argv,
        },
      ],
      [
        `${argv.join(" ")} keeps CRLF in a file whose index blob has CRLF`,
        {
          setup(git: Native, dir: string) {
            base(git, dir, () => write(dir, "f", "old\r\n"));
            git("config", "core.autocrlf", "input");
            write(dir, "f", "changed\r\n");
          },
          argv,
        },
      ],
    ]),
  ),
  "add with core.autocrlf true warns about a file with LF": {
    setup(git, dir) {
      base(git, dir);
      git("config", "core.autocrlf", "true");
      write(dir, "f", "x\ny\n");
    },
    argv: ["add", "f"],
  },
  "add -A matches attribute patterns over bytes": {
    setup(git, dir) {
      base(git, dir);
      git("config", "core.autocrlf", "input");
      write(dir, ".gitattributes", "?.txt -text\nsub/***/f -text\n[a\\-z].c -text\n");
      for (const path of ["\u00e9.txt", "a.txt", "sub/f", "sub/x/y/f", "-.c", "b.c"]) write(dir, path, "x\r\n");
    },
    argv: ["add", "-A"],
  },
  ...Object.fromEntries(
    [["log", "--oneline"], ["add", "-A"]].map((argv) => [
      `${argv[0]} with a reversed range in .gitattributes`,
      {
        setup(git: Native, dir: string) {
          base(git, dir, () => write(dir, ".gitattributes", "[z-a].txt -text\n"));
          git("config", "core.autocrlf", "input");
          write(dir, "m.txt", "x\r\n");
        },
        argv,
      },
    ]),
  ),
  "add -A takes the highest-precedence attribute state": {
    setup(git, dir) {
      base(git, dir);
      git("config", "core.autocrlf", "input");
      write(
        dir,
        ".gitattributes",
        [
          "[attr]m1 m2 -text",
          "[attr]m2 m1",
          "[attr]keep -text",
          "p.txt text",
          "p.txt binary",
          "p.txt -binary",
          "q.txt m1",
          "r.txt keep",
          "r.txt -keep",
          "s.txt -text",
          "",
        ].join("\n"),
      );
      write(dir, "sub/.gitattributes", "s.txt text\n");
      for (const path of ["p.txt", "q.txt", "r.txt", "sub/s.txt"]) write(dir, path, "x\r\n");
    },
    argv: ["add", "-A"],
  },
  "add -A warns about the attribute lines native ignores": {
    setup(git, dir) {
      base(git, dir);
      const long = "x".repeat(2100);
      write(dir, ".gitattributes", `!neg.txt -text\n# ${long}\n${long} -text\n"!q.txt" -text\n`);
      write(dir, "neg.txt", "x\n");
    },
    argv: ["add", "-A"],
  },
  "add refuses core.autocrlf set to a bad value before a good one": {
    setup(git, dir) {
      base(git, dir);
      git("config", "core.autocrlf", "bogus");
      git("config", "--add", "core.autocrlf", "input");
      write(dir, "f", "x\r\n");
    },
    around: { before() {}, after: (dir: string) => dropConfig(dir, "autocrlf") },
    argv: ["add", "f"],
  },
  "stash push with core.fileMode 0": {
    setup(git, dir) {
      base(git, dir);
      git("config", "core.fileMode", "0");
      chmodSync(join(dir, "f"), 0o755);
      write(dir, "g", "edited\n");
    },
    argv: ["stash", "push"],
  },
  "stash push with core.fileMode false restores a file a symbolic link replaced": {
    setup(git, dir) {
      base(git, dir);
      git("config", "core.fileMode", "false");
      rmSync(join(dir, "f"));
      // The link's blob is the file's, so only the mode tells them apart.
      symlinkSync("f\n", join(dir, "f"));
      write(dir, "g", "edited\n");
    },
    argv: ["stash", "push"],
  },
  "checkout writes a symbolic link target that is not UTF-8": {
    setup(git, dir) {
      base(git, dir);
      git("checkout", "-q", "-b", "raw");
      symlinkSync(Buffer.from("lost\xff", "latin1"), join(dir, "link"));
      git("add", "link");
      git("commit", "-q", "-m", "raw");
      git("checkout", "-q", "main");
    },
    argv: ["checkout", "raw"],
  },
  ...Object.fromEntries(
    ["filemode", "autocrlf", "safecrlf", "eol"].map((key) => [
      `status reads a [core] ${key} written without a value`,
      {
        setup(git: Native, dir: string) {
          base(git, dir);
          writeFileSync(join(dir, ".git/config"), `${readFileSync(join(dir, ".git/config"), "utf8")}[core]\n\t${key}\n`);
          write(dir, "g", "edited\r\n");
        },
        argv: ["status", "--short"],
        stdout: true,
      },
    ]),
  ),
  "checkout switches past an unrelated CRLF edit whose converted content matches the index": {
    setup(git, dir) {
      write(dir, ".gitattributes", "f text eol=lf\n");
      base(git, dir);
      git("checkout", "-q", "-b", "other");
      write(dir, "g", "other\n");
      git("commit", "-q", "-am", "other");
      git("checkout", "-q", "main");
      write(dir, "f", "f\r\n");
    },
    argv: ["checkout", "other"],
  },
  "add -A leaves an LF file whose stats match the index alone under core.safecrlf": {
    setup(git, dir) {
      base(git, dir);
      git("config", "core.autocrlf", "true");
      git("config", "core.safecrlf", "true");
    },
    // A copy's stats differ from the index, so native would read `f` again; refresh them, with
    // times old enough that no entry is racy, before `g` changes.
    around: {
      before(dir) {
        for (const name of ["f", "g"]) utimesSync(join(dir, name), 1_600_000_000, 1_600_000_000);
        nativeIn(dir)("update-index", "-q", "--refresh");
        write(dir, "g", "edited\r\n");
      },
      after() {},
    },
    argv: ["add", "-A"],
  },
  "stash push leaves a chmod alone with core.fileMode false under core.safecrlf": {
    setup(git, dir) {
      base(git, dir);
      git("config", "core.fileMode", "false");
      git("config", "core.autocrlf", "true");
      git("config", "core.safecrlf", "true");
      chmodSync(join(dir, "f"), 0o755);
      write(dir, "g", "edited\r\n");
    },
    // Waffle's checkout writes LF where core.autocrlf true writes CRLF (docs/bun-patches.md).
    ignore: "worktree",
    argv: ["stash", "push"],
  },
  "merge --ff-only refuses with exit 1 over a CRLF edit to a file it changes": {
    setup: crlfEdit,
    argv: ["merge", "--ff-only", "other"],
  },
  "add of a conflicted file restored to the merge base's bytes resolves the conflict": {
    setup(git, dir) {
      base(git, dir);
      git("checkout", "-q", "-b", "side");
      write(dir, "f", "side\n");
      git("commit", "-q", "-am", "side");
      git("checkout", "-q", "main");
      write(dir, "f", "main\n");
      git("commit", "-q", "-am", "main");
      spawnSync("git", ["merge", "-q", "side"], { cwd: dir, env: environment });
      write(dir, "f", "f\n");
    },
    argv: ["add", "f"],
  },
  "add -A stages a chmod that leaves the blob alone, with core.fileMode true": {
    setup(git, dir) {
      base(git, dir);
      git("config", "core.fileMode", "true");
      chmodSync(join(dir, "f"), 0o755);
    },
    around: {
      // Stats native has refreshed, so only the mode tells the file changed.
      before(dir) {
        chmodSync(join(dir, "f"), 0o644);
        nativeIn(dir)("update-index", "-q", "--refresh");
        chmodSync(join(dir, "f"), 0o755);
      },
      after() {},
    },
    argv: ["add", "-A"],
  },
  "add -A stages a symbolic link that replaced a file holding its target": {
    setup(git, dir) {
      write(dir, "f", "target");
      write(dir, "g", "g\n");
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      rmSync(join(dir, "f"));
      symlinkSync("target", join(dir, "f"));
    },
    argv: ["add", "-A"],
  },
  "add -A refuses under core.safecrlf an LF file whose mtime alone changed": {
    setup(git, dir) {
      base(git, dir);
      git("config", "core.autocrlf", "true");
      git("config", "core.safecrlf", "true");
    },
    around: {
      before(dir) {
        for (const name of ["f", "g"]) utimesSync(join(dir, name), 1_600_000_000, 1_600_000_000);
        nativeIn(dir)("update-index", "-q", "--refresh");
        utimesSync(join(dir, "f"), 1_600_000_100, 1_600_000_100);
        write(dir, "g", "edited\r\n");
      },
      after() {},
    },
    argv: ["add", "-A"],
  },
  "add -A stages a file under a directory that replaced a removed file": {
    setup(git, dir) {
      base(git, dir);
      git("rm", "-q", "f");
      mkdirSync(join(dir, "f"));
      write(dir, "f/x", "x\n");
    },
    argv: ["add", "-A"],
  },
  "add -A stages a file under a directory that replaced a deleted tracked file": {
    setup(git, dir) {
      base(git, dir);
      rmSync(join(dir, "f"));
      mkdirSync(join(dir, "f"));
      write(dir, "f/x", "x\n");
    },
    argv: ["add", "-A"],
  },
  "stash push keeps the indexed mode of an edited file with core.fileMode false": {
    setup(git, dir) {
      base(git, dir);
      git("config", "core.fileMode", "false");
      write(dir, "f", "edited\n");
      chmodSync(join(dir, "f"), 0o755);
    },
    argv: ["stash", "push"],
  },
  "stash push saves a change of mode alone": {
    setup(git, dir) {
      base(git, dir);
      chmodSync(join(dir, "f"), 0o755);
    },
    argv: ["stash", "push"],
  },
  "stash push saves nothing for a change of mode alone with core.fileMode false": {
    setup(git, dir) {
      base(git, dir);
      git("config", "core.fileMode", "false");
      chmodSync(join(dir, "f"), 0o755);
    },
    argv: ["stash", "push"],
  },
  "stash pop leaves a stashed change of mode alone unstaged": {
    setup(git, dir) {
      base(git, dir);
      chmodSync(join(dir, "f"), 0o755);
      git("stash", "-q");
    },
    argv: ["stash", "pop"],
  },
  "stash push saves a staged change of mode alone": {
    setup(git, dir) {
      base(git, dir);
      chmodSync(join(dir, "f"), 0o755);
      git("add", "f");
    },
    argv: ["stash", "push"],
  },
  "stash push saves a staged change of mode alone after core.fileMode is turned off": {
    setup(git, dir) {
      base(git, dir);
      chmodSync(join(dir, "f"), 0o755);
      git("add", "f");
      git("config", "core.fileMode", "false");
    },
    argv: ["stash", "push"],
  },
  "stash push without -u saves a staged new file whose directory is now an untracked file": {
    setup(git, dir) {
      base(git, dir);
      write(dir, "d/x", "x\n");
      git("add", "d/x");
      rmSync(join(dir, "d"), { recursive: true });
      write(dir, "d", "untracked\n");
    },
    argv: ["stash", "push"],
  },
  "stash pop --index restores a staged change of mode alone": {
    setup(git, dir) {
      base(git, dir);
      chmodSync(join(dir, "f"), 0o755);
      git("add", "f");
      git("stash", "-q");
    },
    argv: ["stash", "pop", "--index"],
  },
};

for (const [name, { setup, argv, cwd = "", around, ignore, skip, stdout }] of Object.entries(cases))
  test(`${name}, as native Git does`, { skip }, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-git-stash-parity-"));
    const ours = join(scratch, "waffle");
    const theirs = join(scratch, "native");
    try {
      const fixture = join(scratch, "fixture");
      mkdirSync(fixture);
      const git = nativeIn(fixture);
      git("init", "-q", "-b", "main");
      setup(git, fixture);
      cpSync(fixture, ours, { recursive: true, verbatimSymlinks: true });
      cpSync(fixture, theirs, { recursive: true, verbatimSymlinks: true });
      around?.before(ours);
      around?.before(theirs);
      const result = await waffle(join(ours, cwd), argv);
      const native = spawnSync("git", argv, { cwd: join(theirs, cwd), env: environment, encoding: "utf8" });
      around?.after(ours);
      around?.after(theirs);
      const actual = state(ours, result.status, result.stderr);
      const expected = state(theirs, native.status, native.stderr);
      if (stdout) assert.equal(result.stdout, native.stdout, `git ${argv.join(" ")} stdout`);
      if (ignore) delete (actual as Partial<typeof actual>)[ignore];
      if (ignore) delete (expected as Partial<typeof expected>)[ignore];
      assert.deepEqual(actual, expected, `git ${argv.join(" ")}`);
    } finally {
      for (const dir of around ? [ours, theirs] : []) chmodSafely(dir, around!.after);
      rmSync(scratch, { recursive: true, force: true });
    }
  });

/**
 * A stash that deletes `f` while the index has staged a change of its mode: native's merge
 * records a modify/delete conflict and exits 1. Waffle refuses it as a real merge before writing
 * anything, with exit 1, and keeps the staged mode, the file and the stash; it used to delete
 * `f`, and the staged mode with it, and drop the stash.
 */
test("stash pop that deletes a file whose mode is staged keeps it, the mode and the stash", async () => {
  const dir = mkdtempSync(join(tmpdir(), "waffle-git-stash-parity-"));
  try {
    const git = nativeIn(dir);
    git("init", "-q", "-b", "main");
    base(git, dir);
    git("rm", "-q", "f");
    git("stash", "-q");
    chmodSync(join(dir, "f"), 0o755);
    git("add", "f");
    const stash = git("rev-parse", "stash@{0}");
    const result = await waffle(dir, ["stash", "pop"]);
    assert.deepEqual([result.status, result.stderr], [1, "git: local changes would be overwritten: f\n"]);
    assert.equal(git("ls-files", "--stage", "f"), "100755 6a69f92020f5df77af6e8813ff1232493383b708 0\tf\n");
    assert.equal(lstatSync(join(dir, "f")).mode & 0o777, 0o755);
    assert.equal(readFileSync(join(dir, "f"), "utf8"), "f\n");
    assert.equal(git("rev-parse", "stash@{0}"), stash);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A stash whose own `chmod +x` the index has staged again: native's merge finds `f` already as it
 * merges it and leaves the file alone, so a hard link to it stays one and, with `core.fileMode`
 * false, its physical mode stays 0644.
 */
for (const [name, setup] of [
  [
    "the same chmod +x staged again",
    (git: Native, dir: string) => {
      base(git, dir);
      chmodSync(join(dir, "f"), 0o755);
      git("add", "f");
      git("stash", "-q");
      chmodSync(join(dir, "f"), 0o755);
      git("add", "f");
    },
  ],
  [
    "the same chmod +x staged again under core.fileMode false",
    (git: Native, dir: string) => {
      base(git, dir);
      git("config", "core.filemode", "false");
      git("update-index", "--chmod=+x", "f");
      git("stash", "-q");
      git("update-index", "--chmod=+x", "f");
    },
  ],
] as const)
  test(`stash apply --index over ${name} leaves the file as native Git does`, async () => {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "waffle-git-stash-parity-")));
    try {
      const fixture = join(scratch, "fixture");
      mkdirSync(fixture);
      const git = nativeIn(fixture);
      git("init", "-q", "-b", "main");
      setup(git, fixture);
      const ours = join(scratch, "waffle");
      const theirs = join(scratch, "native");
      cpSync(fixture, ours, { recursive: true });
      cpSync(fixture, theirs, { recursive: true });
      linkSync(join(ours, "f"), join(scratch, "waffle-link"));
      linkSync(join(theirs, "f"), join(scratch, "native-link"));
      const argv = ["stash", "apply", "--index"];
      const result = await waffle(ours, argv);
      const native = spawnSync("git", argv, { cwd: theirs, env: environment, encoding: "utf8" });
      const file = (dir: string) => {
        const stats = lstatSync(join(dir, "f"));
        return { links: stats.nlink, mode: stats.mode & 0o777 };
      };
      assert.deepEqual(file(ours), file(theirs));
      assert.equal(file(theirs).links, 2);
      assert.deepEqual(state(ours, result.status, result.stderr), state(theirs, native.status, native.stderr));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

/**
 * Native's plain apply writes the index's tree only when it is not already stored. Waffle reads
 * the index's differences from HEAD without writing one, so popping a stash of untracked files
 * in a repository whose objects are packed and read-only works, as natively, and writes no
 * object.
 */
test("stash pop of untracked files writes no object, as with a read-only object store", async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "waffle-git-stash-parity-")));
  const stores: string[] = [];
  try {
    const fixture = join(scratch, "fixture");
    mkdirSync(fixture);
    const git = nativeIn(fixture);
    git("init", "-q", "-b", "main");
    base(git, fixture, () => write(fixture, "d/h", "h\n"));
    write(fixture, "n", "n\n");
    git("stash", "push", "-q", "--include-untracked");
    git("gc", "-q");
    const ours = join(scratch, "waffle");
    const theirs = join(scratch, "native");
    const writable = join(scratch, "writable");
    for (const copy of [ours, theirs, writable]) cpSync(fixture, copy, { recursive: true });
    const loose = (dir: string) => worktree(join(dir, ".git/objects")).filter((line) => !line.startsWith("pack"));
    const before = loose(writable);
    const counted = await waffle(writable, ["stash", "pop"]);
    assert.equal(counted.status, 0, counted.stderr);
    assert.deepEqual(loose(writable), before);
    for (const copy of [ours, theirs]) stores.push(readOnly(join(copy, ".git/objects")));
    const result = await waffle(ours, ["stash", "pop"]);
    const native = spawnSync("git", ["stash", "pop"], { cwd: theirs, env: environment, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(state(ours, result.status, result.stderr), state(theirs, native.status, native.stderr));
  } finally {
    for (const store of stores) chmodTree(store, 0o755);
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** Make the directories under `dir`, and `dir`, unwritable. Returns `dir`. */
function readOnly(dir: string) {
  chmodTree(dir, 0o555);
  return dir;
}

function chmodTree(dir: string, mode: number) {
  for (const entry of readdirSync(dir, { withFileTypes: true }))
    if (entry.isDirectory()) chmodTree(join(dir, entry.name), mode);
  chmodSync(dir, mode);
}

/**
 * A stash that moves a submodule while the index has staged its deletion: native's merge records
 * a modify/delete conflict, exits 1 and keeps the stash. Upstream's status lists no gitlink, so
 * the deletion is read from the stash's base. Waffle refuses it as a real merge before writing
 * anything, with exit 1, and keeps the index and the stash; it used to drop the stash and stage
 * the old gitlink again.
 */
test("stash pop over a staged submodule deletion keeps the index and the stash, exiting as native Git does", async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "waffle-git-stash-parity-")));
  try {
    const fixture = join(scratch, "fixture");
    mkdirSync(fixture);
    const git = nativeIn(fixture);
    git("init", "-q", "-b", "main");
    git("init", "-q", "sub");
    git("-C", "sub", "commit", "--allow-empty", "-qm", "first");
    write(fixture, "f", "base\n");
    git("add", "f", "sub");
    git("commit", "-qm", "base");
    git("-C", "sub", "commit", "--allow-empty", "-qm", "next");
    git("add", "sub");
    write(fixture, "f", "stashed\n");
    git("stash", "push", "-qm", "review");
    git("rm", "-q", "--cached", "sub");
    rmSync(join(fixture, "sub"), { recursive: true, force: true });
    const ours = join(scratch, "waffle");
    const theirs = join(scratch, "native");
    cpSync(fixture, ours, { recursive: true });
    cpSync(fixture, theirs, { recursive: true });
    const before = { index: nativeIn(ours)("ls-files", "--stage"), worktree: worktree(ours) };
    const result = await waffle(ours, ["stash", "pop"]);
    const native = spawnSync("git", ["stash", "pop"], { cwd: theirs, env: environment, encoding: "utf8" });
    assert.deepEqual([result.status, result.stderr], [native.status, "git: local changes would be overwritten: sub\n"]);
    assert.equal(nativeIn(ours)("stash", "list"), nativeIn(theirs)("stash", "list"));
    assert.deepEqual({ index: nativeIn(ours)("ls-files", "--stage"), worktree: worktree(ours) }, before);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/**
 * Native's checkout writes a path whose mode the merge takes from the index once, unlinked and
 * created with that mode. Waffle checks the merged tree out the same way, so an error on a second
 * write of the file, which it used to make, cannot leave the file missing or unstage its mode.
 */
test("stash pop over a staged chmod +x writes the file once, as native Git does", async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "waffle-git-stash-parity-")));
  try {
    const fixture = join(scratch, "fixture");
    mkdirSync(fixture);
    const git = nativeIn(fixture);
    git("init", "-q", "-b", "main");
    stagedModeOver(git, fixture, 0o644, 0o755);
    const ours = join(scratch, "waffle");
    const theirs = join(scratch, "native");
    cpSync(fixture, ours, { recursive: true });
    cpSync(fixture, theirs, { recursive: true });
    const failing = failingSecondWrite(join(ours, "f"));
    const result = await waffle(ours, ["stash", "pop"], failing.filesystem);
    const native = spawnSync("git", ["stash", "pop"], { cwd: theirs, env: environment, encoding: "utf8" });
    assert.equal(failing.written.count, 1);
    assert.deepEqual(state(ours, result.status, result.stderr), state(theirs, native.status, native.stderr));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** `nodeGitFilesystem` failing a second write of `file` with EIO, counting the writes. */
function failingSecondWrite(file: string) {
  const written = { count: 0 };
  const promises = { ...nodeGitFilesystem.promises };
  promises.writeFile = (path, data, options) => {
    if (path !== file) return nodeGitFilesystem.promises.writeFile(path, data, options);
    written.count++;
    if (written.count > 1) return Promise.reject(Object.assign(new Error(`EIO: ${path}`), { code: "EIO" }));
    return nodeGitFilesystem.promises.writeFile(path, data, options);
  };
  return { written, filesystem: { ...nodeGitFilesystem, promises } };
}

/** `nodeGitFilesystem` counting its `lstat` calls. */
function countingLstat() {
  const counted = { calls: 0 };
  const promises = { ...nodeGitFilesystem.promises };
  promises.lstat = (path) => {
    counted.calls++;
    return nodeGitFilesystem.promises.lstat(path);
  };
  return { counted, filesystem: { ...nodeGitFilesystem, promises } };
}

/**
 * A clean `stash push` stats each work-tree file once, in the status scan that also finds a mode
 * change: it takes no more `lstat` calls than `git status`, whose scan is the same, beyond a few
 * for the repository itself.
 */
test("stash push with nothing to save stats the work tree once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "waffle-git-stash-parity-"));
  try {
    const git = nativeIn(dir);
    git("init", "-q", "-b", "main");
    for (let file = 0; file < 120; file++) write(dir, `d${file % 6}/f${file}`, `${file}\n`);
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const status = countingLstat();
    assert.equal((await waffle(dir, ["status", "--porcelain"], status.filesystem)).status, 0);
    const push = countingLstat();
    const result = await waffle(dir, ["stash", "push"], push.filesystem);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(git("stash", "list"), "");
    assert.ok(push.counted.calls <= status.counted.calls + 8, `${push.counted.calls} > ${status.counted.calls} + 8`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** `f` and `d/x` committed, then `d` replaced by a staged file holding bytes found nowhere else. */
function directoryToFile(git: Native, dir: string) {
  write(dir, "d/x", "x\n");
  base(git, dir);
  git("rm", "-r", "-q", "d");
  write(dir, "d", "unique\n");
  git("add", "d");
}

/** `f` committed, then replaced by a staged directory holding `f/y`. */
function fileToDirectory(git: Native, dir: string) {
  base(git, dir);
  git("rm", "-q", "f");
  write(dir, "f/y", "y\n");
  git("add", "f");
}

/** `f` and `a` committed, `f` replaced by an empty directory and `a` edited. */
function emptyDirectoryForFile(git: Native, dir: string) {
  base(git, dir, () => write(dir, "a", "a\n"));
  rmSync(join(dir, "f"));
  mkdirSync(join(dir, "f"));
  write(dir, "a", "edited\n");
}

/** `emptyDirectoryForFile` with only an ignored file in the directory. */
function ignoredDirectoryForFile(git: Native, dir: string) {
  emptyDirectoryForFile(git, dir);
  write(dir, "f/ignored", "ignored\n");
  write(dir, ".git/info/exclude", "f/ignored\n");
}

/**
 * A new `d/x` staged, then `d` replaced by an untracked file and `f` edited, stashed by native
 * `stash push -u`: the index tree has `d/x`, the untracked tree has `d`, and HEAD has neither.
 */
function stagedDirectoryForUntrackedFile(git: Native, dir: string) {
  base(git, dir);
  write(dir, "d/x", "x\n");
  git("add", "d/x");
  rmSync(join(dir, "d"), { recursive: true });
  write(dir, "d", "untracked\n");
  write(dir, "f", "edited\n");
  git("stash", "-q", "-u");
}

/** A new `d` staged, then replaced by an empty directory, and `f` edited. */
function stagedFileToEmptyDirectory(git: Native, dir: string) {
  base(git, dir);
  write(dir, "d", "d\n");
  git("add", "d");
  rmSync(join(dir, "d"));
  mkdirSync(join(dir, "d"));
  write(dir, "f", "edited\n");
}

/** `setup`, then stashed by native Git. */
function stashed(setup: (git: Native, dir: string) => void) {
  return (git: Native, dir: string) => {
    setup(git, dir);
    git("stash", "-q");
  };
}

/**
 * Native replaces a directory with a file, or a file with a directory, when it saves or applies
 * a stash. Upstream's checkout cannot, so Waffle refuses before it writes anything: the work
 * tree, the index and the stash list stay, and a popped entry is kept.
 */
for (const [name, setup, argv] of [
  ["a directory replaced by a file", directoryToFile, ["stash", "push"]],
  ["a file replaced by a directory", fileToDirectory, ["stash", "push"]],
  ["a stashed directory replaced by a file", stashed(directoryToFile), ["stash", "pop"]],
  ["a stashed directory replaced by a file", stashed(directoryToFile), ["stash", "apply", "--index"]],
  ["a stashed file replaced by a directory", stashed(fileToDirectory), ["stash", "pop"]],
  ["a file replaced by an empty directory", emptyDirectoryForFile, ["stash", "push"]],
  ["a file replaced by a directory of ignored files", ignoredDirectoryForFile, ["stash", "push"]],
  ["a staged directory replaced by an untracked file", stagedDirectoryForUntrackedFile, ["stash", "pop", "--index"]],
  ["a staged new file replaced by an empty directory", stagedFileToEmptyDirectory, ["stash", "push"]],
] as const)
  test(`git ${argv.join(" ")} of ${name} is refused before anything changes`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "waffle-git-stash-parity-"));
    try {
      const git = nativeIn(dir);
      git("init", "-q", "-b", "main");
      setup(git, dir);
      const read = () => ({ ...state(dir, null, ""), stashes: git("stash", "list") });
      const before = read();
      const result = await waffle(dir, argv);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /stash cannot replace a file with a directory or a directory with a file: '[df]'/u);
      assert.deepEqual(read(), before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

/** `nodeGitFilesystem` with `root` as its `/`, as a Waffle filesystem whose work tree is its root. */
function rooted(root: string): GitFilesystem {
  const at = (path: string) => `${root}${path === "/" ? "" : path}`;
  const node = nodeGitFilesystem.promises;
  return {
    caller: nodeGitFilesystem.caller,
    promises: {
      readFile: (path, encoding) => node.readFile(at(path), encoding),
      writeFile: (path, data, options) => node.writeFile(at(path), data, options),
      rename: (from, to) => node.rename(at(from), at(to)),
      unlink: (path) => node.unlink(at(path)),
      readdir: (path) => node.readdir(at(path)),
      mkdir: (path) => node.mkdir(at(path)),
      rmdir: (path) => node.rmdir(at(path)),
      stat: (path) => node.stat(at(path)),
      lstat: (path) => node.lstat(at(path)),
      readlink: (path) => node.readlink(at(path)),
      symlink: (target, path) => node.symlink(target, at(path)),
      async realpath(path) {
        const real = await node.realpath(at(path));
        return real === root ? "/" : real.slice(root.length);
      },
    },
  };
}

test("checkout keeps the directory it runs in when the work tree is the filesystem root", async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "waffle-git-stash-parity-")));
  try {
    const git = nativeIn(scratch);
    git("init", "-q", "-b", "main");
    base(git, scratch);
    git("checkout", "-q", "-b", "deep");
    write(scratch, "d/sub/x", "x\n");
    git("add", "d");
    git("commit", "-q", "-m", "deep");
    const result = await waffle("/d/sub", ["checkout", "main"], rooted(scratch));
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(worktree(scratch), ["d/", "d/sub/", `f 644 ${sha1("f\n")}`, `g 644 ${sha1("g\n")}`]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/**
 * Native's merge refuses to replace the directory the command runs in. With the work tree at `/`
 * that directory is still found below it, and kept.
 */
test("stash pop keeps the directory it runs in when the work tree is the filesystem root", async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "waffle-git-stash-parity-")));
  try {
    const fixture = join(scratch, "fixture");
    mkdirSync(fixture);
    const git = nativeIn(fixture);
    git("init", "-q", "-b", "main");
    base(git, fixture);
    write(fixture, "n", "n stashed\n");
    git("add", "n");
    git("stash", "-q");
    mkdirSync(join(fixture, "n"));
    const ours = join(scratch, "waffle");
    const theirs = join(scratch, "native");
    cpSync(fixture, ours, { recursive: true });
    cpSync(fixture, theirs, { recursive: true });
    const result = await waffle("/n", ["stash", "pop"], rooted(ours));
    const native = spawnSync("git", ["stash", "pop"], { cwd: join(theirs, "n"), env: environment, encoding: "utf8" });
    assert.equal(result.stderr, native.stderr);
    assert.deepEqual(state(ours, result.status, result.stderr), state(theirs, native.status, native.stderr));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/**
 * Upstream joins `${dir}/${path}`, so a work tree at `/` gives the conversion `//sub/f`. Its
 * repository path must still be `sub/f`, for anchored attributes and the index's CRLF check.
 */
test("add -A at a work tree that is the filesystem root converts as native Git does", async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "waffle-git-stash-parity-")));
  try {
    const fixture = join(scratch, "fixture");
    mkdirSync(fixture);
    const git = nativeIn(fixture);
    git("init", "-q", "-b", "main");
    base(git, fixture, () => {
      write(fixture, "c", "x\r\n");
      write(fixture, "sub/f", "x\r\n");
    });
    write(fixture, ".gitattributes", "/sub/f text\n");
    git("config", "core.autocrlf", "input");
    write(fixture, "c", "y\r\n");
    write(fixture, "sub/f", "y\r\n");
    write(fixture, "d", "z\r\n");
    const ours = join(scratch, "waffle");
    const theirs = join(scratch, "native");
    cpSync(fixture, ours, { recursive: true });
    cpSync(fixture, theirs, { recursive: true });
    const result = await waffle("/", ["add", "-A"], rooted(ours));
    const native = spawnSync("git", ["add", "-A"], { cwd: theirs, env: environment, encoding: "utf8" });
    assert.deepEqual(state(ours, result.status, result.stderr), state(theirs, native.status, native.stderr));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

function sha1(text: string) {
  return createHash("sha1").update(text).digest("hex");
}

/** Remove a `core` key from the repository's config file. */
function dropConfig(dir: string, key: string) {
  const path = join(dir, ".git/config");
  const lines = readFileSync(path, "utf8").split("\n");
  writeFileSync(path, lines.filter((line) => !new RegExp(`^\\s*${key}\\s*=`, "iu").test(line)).join("\n"));
}

/** Undo a case's change to a copy that may not exist, so the scratch directory can go. */
function chmodSafely(dir: string, after: (dir: string) => void) {
  try {
    after(dir);
  } catch {
    // The copy was never made, or is already restored.
  }
}

/** Indexes Waffle cannot read or compare as native does are refused before any write. */
for (const [name, prepare, expected] of [
  ["skip-worktree entries", (git: Native) => git("update-index", "--skip-worktree", "g"), "index version 3 is not supported"],
  [
    "assume-unchanged entries",
    (git: Native) => git("update-index", "--assume-unchanged", "g"),
    "assume-unchanged index entries are not supported",
  ],
  [
    "a split index",
    (git: Native, dir: string) => {
      git("update-index", "--split-index");
      git("status", "--short");
      write(dir, "h", "h\n");
      git("add", "h");
    },
    "index uses the link extension, which Waffle's Git does not support",
  ],
  [
    "feature.manyFiles",
    (git: Native, dir: string) => {
      git("config", "feature.manyFiles", "true");
      // Rewrite the index from scratch: version 4 with an all-zero checksum.
      rmSync(join(dir, ".git/index"));
      git("reset", "-q", "--mixed");
    },
    "index version 4 is not supported",
  ],
] as const)
  for (const argv of [["stash", "push"], ["status", "--short"]])
    test(`${argv.join(" ")} refuses an index with ${name} and changes nothing`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "waffle-git-stash-parity-"));
      try {
        const git = nativeIn(dir);
        git("init", "-q", "-b", "main");
        base(git, dir);
        prepare(git, dir);
        write(dir, "f", "edited\n");
        const before = { files: worktree(dir), git: gitFiles(dir) };
        const result = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
          argv,
          cwd: dir,
          env: environment,
        });
        assert.equal(result.status, 128);
        assert.match(result.stderr, new RegExp(`^git: ${expected}`));
        assert.deepEqual({ files: worktree(dir), git: gitFiles(dir) }, before);
        const stash = spawnSync("git", ["rev-parse", "-q", "--verify", "refs/stash"], { cwd: dir });
        assert.equal(stash.status, 1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

/** The index and every shared index file, by name and bytes. */
function gitFiles(dir: string) {
  return readdirSync(join(dir, ".git"))
    .filter((name) => name === "index" || name.startsWith("sharedindex."))
    .sort()
    .map((name) => `${name} ${createHash("sha1").update(readFileSync(join(dir, ".git", name))).digest("hex")}`);
}

/** `nodeGitFilesystem`, running `run` once just before the first write to a path `match` picks. */
function beforeFirstWrite(match: (path: string) => boolean, run: () => void) {
  const node = nodeGitFilesystem.promises;
  const writes: string[] = [];
  let fired = false;
  const filesystem: GitFilesystem = {
    caller: nodeGitFilesystem.caller,
    promises: {
      ...node,
      writeFile(path, data, options) {
        writes.push(path);
        if (!fired && match(path)) {
          fired = true;
          run();
        }
        return node.writeFile(path, data, options);
      },
    },
  };
  return { filesystem, writes };
}

/** A repository with `f` and `g` committed, for a test that runs in place. */
function repository() {
  const dir = mkdtempSync(join(tmpdir(), "waffle-git-stash-parity-"));
  const git = nativeIn(dir);
  git("init", "-q", "-b", "main");
  base(git, dir);
  return { dir, git };
}

test("add -A stores only bytes core.safecrlf passed, and writes the index once", async () => {
  const { dir, git } = repository();
  try {
    git("config", "core.autocrlf", "input");
    git("config", "core.safecrlf", "true");
    write(dir, "f", "edited\n");
    write(dir, "g", "checked\n");
    // The second file turns into mixed line endings once the first blob is being stored.
    const { filesystem, writes } = beforeFirstWrite(
      (path) => path.includes("/.git/objects/"),
      () => write(dir, "g", "mixed\r\nlines\n"),
    );
    const result = await waffle(dir, ["add", "-A"], filesystem);
    const indexWrites = writes.filter((path) => /\/\.git\/index[^/]*$/u.test(path) && !path.endsWith(".lock"));
    assert.ok(indexWrites.length <= 1, `index written ${indexWrites.length} times`);
    const staged = spawnSync("git", ["show", ":g"], { cwd: dir, env: environment, encoding: "utf8" });
    assert.notEqual(staged.stdout, "mixed\nlines\n", "a blob core.safecrlf would refuse was staged");
    if (result.status === 0) assert.equal(staged.stdout, "checked\n");
    else assert.equal(staged.stdout, "g\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("add -A publishes deletions and additions in one index write", async () => {
  const { dir, git } = repository();
  try {
    write(dir, "h", "h\n");
    git("add", "h");
    git("commit", "-q", "-m", "h");
    rmSync(join(dir, "f"));
    rmSync(join(dir, "g"));
    write(dir, "n", "n\n");
    const { filesystem, writes } = beforeFirstWrite(() => false, () => {});
    const result = await waffle(dir, ["add", "-A"], filesystem);
    assert.equal(result.status, 0, result.stderr);
    // Under the command's index lock, each publication writes `index.waffle-new` and renames it.
    const published = writes.filter((path) => path.endsWith("/.git/index.waffle-new"));
    assert.equal(published.length, 1, `index published ${published.length} times`);
    assert.equal(git("ls-files"), "h\nn\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Waffle filesystem adapter's index matches its own files, so add reads none again", async () => {
  // The adapter reports whole-millisecond times and no exact seconds and nanoseconds, so the
  // entries Waffle writes and the stats it compares come from the same milliseconds.
  const runtime = createRuntime({ filesystem: { storage: "memory" } });
  try {
    await runtime.filesystem.mkdirp("/repo");
    const adapter = gitFilesystem(runtime.filesystem);
    const read: string[] = [];
    const fs: GitFilesystem = {
      promises: {
        ...adapter.promises,
        readFile(path, encoding) {
          // Upstream probes the filesystem with a call that names no path.
          if (typeof path === "string" && !path.includes("/.git/")) read.push(path);
          return adapter.promises.readFile(path, encoding);
        },
      },
    };
    const run = (argv: readonly string[]) =>
      captureGit((invocation) => runGit(fs, invocation), { argv, cwd: "/repo", env: environment });
    assert.equal((await run(["init", "-b", "main"])).status, 0);
    await runtime.filesystem.writeFile("/repo/f", "a\n");
    await runtime.filesystem.writeFile("/repo/g", "b\n");
    // A later index write keeps the entries out of the racy window, which compares content.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal((await run(["add", "-A"])).status, 0);
    assert.equal((await run(["commit", "-q", "-m", "a"])).status, 0);
    read.length = 0;
    assert.equal((await run(["add", "-A"])).status, 0);
    assert.equal((await run(["add", "f", "g"])).status, 0);
    assert.deepEqual(read, []);
    assert.equal((await run(["status", "--porcelain"])).stdout, "");
  } finally {
    await runtime.dispose();
  }
});

test("add's staging refuses under core.safecrlf the bytes it would store, as native add does", async () => {
  const { dir, git } = repository();
  try {
    git("config", "core.autocrlf", "input");
    git("config", "core.safecrlf", "true");
    write(dir, "g", "mixed\r\nlines\n");
    const before = gitFiles(dir);
    const fs = await commandFilesystem({
      fs: nodeGitFilesystem,
      dir,
      gitdir: join(dir, ".git"),
      warn: async () => {},
    });
    // What the command's preflight records, for `has_crlf_in_index`.
    recordIndex(fs, new Map([["g", git("rev-parse", ":g").trim()]]));
    // Staging alone, as when the file changed after `add` checked it: the read it stores refuses.
    // `stagePaths` uses no invocation.
    const context = { fs, dir, gitdir: join(dir, ".git"), cache: {} } as unknown as GitContext;
    const staged = stagePaths(context, { tracked: ["g"], created: [], removed: [] }, async () => {});
    await assert.rejects(staged, /CRLF would be replaced by LF in g/u);
    assert.deepEqual(gitFiles(dir), before);
    const native = spawnSync("git", ["add", "g"], { cwd: dir, env: environment, encoding: "utf8" });
    assert.equal(native.status, 128);
    assert.match(native.stderr, /CRLF would be replaced by LF in g/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a status refresh never replaces an index another Git wrote with index.skipHash after the read", async () => {
  const { dir, git } = repository();
  try {
    git("config", "index.skipHash", "true");
    // Rewrite the index from scratch, with index.skipHash's all-zero trailer.
    rmSync(join(dir, ".git/index"));
    git("reset", "-q", "--mixed");
    // A new mtime makes the refresh worth writing.
    utimesSync(join(dir, "f"), 1_600_000_000, 1_600_000_000);
    // Another Git stages `n` just before the refresh takes the lock. Its index has an all-zero
    // trailer too, as a split index can, so only the bytes tell the two apart. (Native Git
    // 2.56 itself cannot write a split index under index.skipHash.)
    let installed: string[] = [];
    const { filesystem } = beforeFirstWrite(
      (path) => path.endsWith("/.git/index.lock"),
      () => {
        write(dir, "n", "n\n");
        git("add", "n");
        installed = gitFiles(dir);
      },
    );
    const result = await waffle(dir, ["status", "--short"], filesystem);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(installed.length, "the other index was written");
    assert.deepEqual(gitFiles(dir), installed);
    assert.match(git("ls-files", "--stage", "n"), /\tn\n$/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
