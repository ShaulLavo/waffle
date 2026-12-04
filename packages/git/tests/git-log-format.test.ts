import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { runGit } from "../src/git-command.ts";
import { nodeGitFilesystem } from "../src/node-filesystem.ts";
import type { GitFilesystem } from "../src/git-types.ts";
import { captureGit } from "./helpers/git-output.ts";

const environment = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_AUTHOR_NAME: "Log format",
  GIT_AUTHOR_EMAIL: "log@example.invalid",
  GIT_COMMITTER_NAME: "Log format",
  GIT_COMMITTER_EMAIL: "log@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

/**
 * Messages whose subjects a careless renderer gets wrong: replacement patterns, a subject that
 * wraps onto a second line, leading blank lines, trailing whitespace and CR, a literal
 * placeholder, and an empty message.
 */
const MESSAGES = [
  "cost $& and $$ and $` and $' x\n",
  "first line\nsecond line\n\nbody\n",
  "\n\nleading blank\n",
  "trailing spaces   \n  indented second\n",
  "tab\there\r\nwith cr\n",
  "subject %s %H literal\n",
  "",
];

let repository = "";

before(() => {
  repository = mkdtempSync(join(tmpdir(), "waffle-git-log-format-"));
  execFileSync("git", ["-C", repository, "init", "-q", "-b", "main"], { env: environment });
  for (const message of MESSAGES)
    execFileSync(
      "git",
      ["-C", repository, "commit", "-q", "--allow-empty", "--allow-empty-message", "--cleanup=verbatim", "-F", "-"],
      { env: environment, input: message },
    );
});

after(() => rmSync(repository, { recursive: true, force: true }));

async function waffle(argv: readonly string[]) {
  const result = await captureGit((invocation) => runGit(nodeGitFilesystem, invocation), {
    argv,
    cwd: repository,
    env: environment,
  });
  return { status: result.status, stdout: result.stdout };
}

function native(argv: readonly string[]) {
  const result = spawnSync("git", argv, { cwd: repository, env: environment, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout };
}

for (const argv of [
  ["log", "--format=%s"],
  ["log", "--format=%h %s"],
  ["log", "--format=%H %s"],
  ["log", "--oneline"],
  ["log", "--format=%h"],
  ["log", "--format=%s%n%H%%"],
  ["log", "--format="],
  ["log", "--pretty=format:%s"],
  ["log", "--pretty=format:"],
  ["log", "--pretty=tformat:%h"],
  ["log", "--format=format:%s"],
  ["log", "-n", "2", "--format=%s"],
])
  test(`git ${argv.join(" ")} prints what native Git prints`, async () =>
    assert.deepEqual(await waffle(argv), native(argv)));

/** Native prints `%an` and the like; Waffle refuses a placeholder it does not render. */
for (const format of ["%an", "100%"])
  test(`git log --format=${format} is refused`, async () =>
    assert.deepEqual(await waffle(["log", `--format=${format}`]), { status: 129, stdout: "" }));

/**
 * Bare text names a format, matched as native `find_commit_format` does: a case-insensitive
 * prefix, the shortest name winning. An unknown name exits 128, even before a valid layout.
 */
for (const argv of [
  ["log", "--format=oneline"],
  ["log", "--pretty=ONE"],
  ["log", "--pretty=o"],
  ["log", "--oneline", "--pretty=oneline"],
  ["log", "--format=hello"],
  ["log", "--pretty=bogus", "--pretty=%H"],
  ["log", "--pretty=%H", "--pretty=bogus"],
])
  test(`git ${argv.join(" ")} matches native Git`, async () =>
    assert.deepEqual(await waffle(argv), native(argv)));

/** `m` names `medium`, the shortest of `medium` and `mboxrd` and the earlier on the tie. */
for (const name of ["m", "MED"])
  test(`git log --pretty=${name} prints native's medium layout`, async (context) => {
    const { dir, native } = scratch(context);
    commitBytes(native, Buffer.from("one\n\nbody\n"));
    const { waffle, native: expected } = await both(dir, ["log", `--pretty=${name}`]);
    assert.deepEqual(waffle, expected);
  });

/** A built-in format Waffle does not render is refused, not printed as another. */
for (const name of ["full", "f", "raw", "reference"])
  test(`git log --pretty=${name} is refused`, async () =>
    assert.deepEqual(await waffle(["log", `--pretty=${name}`]), { status: 129, stdout: "" }));

/**
 * `pretty.<name>` aliases join the lookup after the built-in formats: one naming a format, one
 * naming another alias, a short one that wins the prefix `o` over `oneline`, one named like a
 * built-in format, which is ignored, and a loop, which exits 128.
 */
for (const [label, argv] of [
  ["a user format", ["log", "--pretty=my"]],
  ["an alias of an alias", ["log", "--pretty=al"]],
  ["a short alias that wins a prefix", ["log", "--pretty=o"]],
  ["a format: alias", ["log", "--pretty=on"]],
  ["an alias named like a built-in format", ["log", "--pretty=medium", "-n", "1"]],
  ["an alias loop", ["log", "--pretty=loop"]],
] as const)
  test(`git log with ${label} matches native Git`, async (context) => {
    const { dir, native } = scratch(context);
    commitBytes(native, Buffer.from("one\n"));
    native(["config", "pretty.my", "%h|%s"]);
    native(["config", "pretty.on", "format:ON %s"]);
    native(["config", "pretty.al", "my"]);
    native(["config", "pretty.loop", "loop2"]);
    native(["config", "pretty.loop2", "loop"]);
    native(["config", "pretty.medium", "%s"]);
    const { waffle, native: expected } = await both(dir, argv);
    assert.deepEqual(waffle, expected);
  });

/** A `pretty.<name>` without a value ends the command when a named format is looked up. */
test("git log --pretty=<name> with a valueless pretty alias exits 128", async (context) => {
  const { dir, native } = scratch(context);
  commitBytes(native, Buffer.from("one\n"));
  appendFileSync(join(dir, ".git/config"), "[pretty]\n\tbare\n");
  const named = await both(dir, ["log", "--pretty=oneline"]);
  assert.deepEqual(named.waffle, named.native);
  assert.equal(named.waffle.status, 128);
  const user = await both(dir, ["log", "--format=%s"]);
  assert.deepEqual(user.waffle, user.native);
});

/** A new repository, removed when the test ends, and a native Git runner in it. */
function scratch(context: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "waffle-git-log-format-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const native = (args: readonly string[], input?: Buffer | string) =>
    execFileSync("git", ["-C", dir].concat(args), { env: environment, input });
  native(["init", "-q", "-b", "main"]);
  return { dir, native };
}

/** Commit `message` as raw bytes, with `encoding` recorded in the commit when given. */
function commitBytes(
  native: ReturnType<typeof scratch>["native"],
  message: Buffer,
  encoding?: string,
) {
  const config = encoding ? ["-c", `i18n.commitEncoding=${encoding}`] : [];
  const commit = ["commit", "-q", "--allow-empty", "--cleanup=verbatim", "-F", "-"];
  native(config.concat(commit), message);
}

/** Waffle's and native's exit status and stdout bytes for `argv` in `dir`. */
async function both(dir: string, argv: readonly string[], fs: GitFilesystem = nodeGitFilesystem) {
  const chunks: Uint8Array[] = [];
  const status = await runGit(fs, {
    argv,
    cwd: dir,
    env: environment,
    stdout: (bytes) => void chunks.push(bytes),
    stderr: () => undefined,
  });
  const result = spawnSync("git", argv, { cwd: dir, env: environment });
  return {
    waffle: { status, stdout: Buffer.concat(chunks).toString("hex") },
    native: { status: result.status, stdout: result.stdout.toString("hex") },
  };
}

/**
 * `%s` prints the subject's own bytes: an interior CR, bytes that are not UTF-8 in a commit
 * that names no encoding, and a commit in ISO-8859-1 or Shift_JIS, which native re-encodes to
 * UTF-8, as `i18n.logOutputEncoding` set to UTF-8 also asks.
 */
for (const [name, message, encoding, config] of [
  ["an interior CR", Buffer.from("a\rb  \r\nmore\n"), undefined, []],
  ["bytes that are not UTF-8", Buffer.from([0x63, 0xe9, 0xff, 0x0a]), undefined, []],
  ["an ISO-8859-1 commit", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x80, 0x0a]), "ISO-8859-1", []],
  [
    "an ISO-8859-1 commit with UTF-8 output",
    Buffer.from([0xe9, 0x0a]),
    "ISO-8859-1",
    ["i18n.logOutputEncoding", "utf8"],
  ],
] as const)
  test(`git log --format=%s keeps the subject bytes of ${name}`, async (context) => {
    const { dir, native } = scratch(context);
    if (config.length) native(["config"].concat(config));
    commitBytes(native, message, encoding);
    const { waffle, native: expected } = await both(dir, ["log", "--format=%s"]);
    assert.deepEqual(waffle, expected);
  });

/**
 * glibc's names for ISO-8859-1, which native converts from byte for byte, 0x80 to 0x9F included,
 * where WHATWG's Windows-1252 would not.
 */
const LATIN1 = ["latin1", "LATIN1", "ISO-IR-100", "l1", "8859_1", "IBM819", "iso_8859-1:1987"];
for (const encoding of LATIN1)
  test(`git log --format=%s converts a commit in ${encoding} like native Git`, async (context) => {
    const { dir, native } = scratch(context);
    commitBytes(native, Buffer.from([0x63, 0xe9, 0x80, 0x9f, 0x0a, 0x0a, 0xff, 0x0a]), encoding);
    const { waffle, native: expected } = await both(dir, ["log", "--format=%s"]);
    assert.deepEqual(waffle, expected);
  });

/** Native converts from any encoding iconv has; Waffle refuses one it cannot convert. */
for (const encoding of ["Shift_JIS", "windows-1252", "UTF-16", "no-such-encoding"])
  test(`git log --format=%s refuses a commit in ${encoding}`, async (context) => {
    const { dir, native } = scratch(context);
    commitBytes(native, Buffer.from([0x93, 0xfa, 0x0a]), encoding);
    const { waffle } = await both(dir, ["log", "--format=%s"]);
    assert.deepEqual(waffle, { status: 128, stdout: "" });
  });

/** A commit object written byte for byte, which `commit` would not write. */
function rawCommit(native: ReturnType<typeof scratch>["native"], object: Buffer) {
  const oid = native(["hash-object", "-t", "commit", "--literally", "-w", "--stdin"], object);
  native(["update-ref", "HEAD", oid.toString().trim()]);
}

const TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const PEOPLE = "author A <a@x> 1700000000 +0000\ncommitter A <a@x> 1700000000 +0000\n";

/**
 * Native reads the commit buffer as a C string: a NUL ends the subject, and one before the
 * `encoding` header hides it, so the message is not converted.
 */
for (const [label, object] of [
  ["a NUL in the subject", `tree ${TREE}\n${PEOPLE}\nab\0cd\nmore\n`],
  ["a NUL before the encoding header", `tree ${TREE}\n${PEOPLE}x\0y\nencoding l1\n\n\xe9\n`],
  ["a NUL after a Latin-1 subject", `tree ${TREE}\n${PEOPLE}encoding l1\n\n\xe9\0\xe8\n`],
  ["a NUL that starts a header line", `tree ${TREE}\n${PEOPLE}\0x\n\nsubject\n`],
  ["an encoding header after an empty line", `tree ${TREE}\n${PEOPLE}\nencoding latin1\n\xe9\n`],
] as const)
  test(`git log --format=%s with ${label} matches native Git`, async (context) => {
    const { dir, native } = scratch(context);
    rawCommit(native, Buffer.from(object, "latin1"));
    const { waffle, native: expected } = await both(dir, ["log", "--format=%s"]);
    assert.deepEqual(waffle, expected);
  });

/** UTF-8 output is checked for every layout, `medium` included. */
for (const format of ["medium", "%H"])
  test(`git log --pretty=${format} with another output encoding is refused`, async (context) => {
    const { dir, native } = scratch(context);
    native(["config", "i18n.commitEncoding", "ISO-8859-1"]);
    commitBytes(native, Buffer.from("subject\n"));
    const { waffle } = await both(dir, ["log", `--pretty=${format}`]);
    assert.deepEqual(waffle, { status: 129, stdout: "" });
  });

/** Native converts to another output encoding; Waffle writes only UTF-8 and refuses first. */
test("git log --format=%s with another output encoding is refused", async (context) => {
  const { dir, native } = scratch(context);
  native(["config", "i18n.logOutputEncoding", "ISO-8859-1"]);
  commitBytes(native, Buffer.from("subject\n"));
  const { waffle } = await both(dir, ["log", "--format=%s"]);
  assert.deepEqual(waffle, { status: 129, stdout: "" });
});

/** `%h` and `--oneline` abbreviate to `core.abbrev`. */
for (const abbrev of ["12", "no"])
  for (const argv of [["log", "--format=%h"], ["log", "--oneline"]])
    test(`git ${argv.join(" ")} with core.abbrev=${abbrev} matches native Git`, async (context) => {
      const { dir, native } = scratch(context);
      native(["config", "core.abbrev", abbrev]);
      commitBytes(native, Buffer.from("one\n"));
      commitBytes(native, Buffer.from("two\n"));
      const { waffle, native: expected } = await both(dir, argv);
      assert.deepEqual(waffle, expected);
    });

/** Native keeps the last of `--oneline`, `--format` and `--pretty`. */
for (const argv of [
  ["log", "--format=%s", "--oneline"],
  ["log", "--oneline", "--format=%s"],
  ["log", "--format=%s", "--pretty=%H"],
  ["log", "--pretty=tformat:%H", "--format=%s"],
  ["log", "-n", "1", "--format=%H", "--oneline"],
])
  test(`git ${argv.join(" ")} uses the last layout, as native Git does`, async () => {
    const { waffle, native: expected } = await both(repository, argv);
    assert.deepEqual(waffle, expected);
  });

/**
 * A bare `--pretty` is the default layout and takes no value, and a bare `--format` is not an
 * option at all, whatever follows it.
 */
for (const argv of [
  ["log", "--pretty", "--format=%s"],
  ["log", "--format=%s", "--pretty"],
  ["log", "--pretty"],
  ["log", "--format"],
  ["log", "--format", "%s"],
  ["log", "--format=%s", "--format"],
  ["log", "--pretty=bogus", "--format"],
])
  test(`git ${argv.join(" ")} matches native Git`, async (context) => {
    const { dir, native } = scratch(context);
    commitBytes(native, Buffer.from("one\n\nbody\n"));
    commitBytes(native, Buffer.from("two\n"));
    const { waffle, native: expected } = await both(dir, argv);
    assert.deepEqual(waffle, expected);
  });

/**
 * `--oneline` abbreviates commit IDs for the rest of the command, so `medium` after it prints an
 * abbreviated `commit` line; `log.abbrevCommit` does the same for every layout but `%H`, and a
 * value that is not a boolean exits 128 before any layout is read.
 */
for (const [argv, config] of [
  [["log", "--oneline", "--pretty=medium"], []],
  [["log", "--pretty=medium", "--oneline"], []],
  [["log", "--oneline", "--pretty"], []],
  [["log", "--pretty=oneline"], ["log.abbrevCommit", "true"]],
  [["log"], ["log.abbrevCommit", "yes"]],
  [["log", "--format=%H %h"], ["log.abbrevCommit", "1"]],
  [["log", "--format=%H"], ["log.abbrevCommit", "maybe"]],
  [["log", "--pretty=bogus"], ["log.abbrevCommit", "maybe"]],
] as const)
  test(`git ${argv.join(" ")} with ${config.join("=") || "defaults"} matches native`, async (t) => {
    const { dir, native } = scratch(t);
    if (config.length) native(["config"].concat(config));
    commitBytes(native, Buffer.from("one\n"));
    commitBytes(native, Buffer.from("two\n"));
    const { waffle, native: expected } = await both(dir, argv);
    assert.deepEqual(waffle, expected);
  });

/**
 * `pretty.<name>` keeps native's quirks: a name once an alias stays one, so a later user format
 * becomes the alias's target; prefixes ignore ASCII case only; and the shortest name is counted
 * in bytes, the earlier one winning a tie. `--oneline` looks its format up too, so a valueless
 * alias ends it.
 */
for (const [label, text, argv] of [
  ["an alias redefined as a user format", "[pretty]\n\tx = oneline\n\tx = %s\n", "--pretty=x"],
  ["a user format redefined as an alias", "[pretty]\n\tx = %s\n\tx = oneline\n", "--pretty=x"],
  ["a user format redefined as another", "[pretty]\n\tx = %H\n\tx = %s\n", "--pretty=x"],
  ["a non-ASCII name in another case", '[pretty "\u00c9"]\n\tx = %s\n', "--pretty=\u00e9"],
  [
    "names of equal byte length",
    '[pretty "zab"]\n\tx = %H\n[pretty "z\u00e9"]\n\tx = %s\n',
    "--pretty=z",
  ],
  ["a valueless alias", "[pretty]\n\tbare\n", "--oneline"],
] as const)
  test(`git log ${argv} with ${label} matches native Git`, async (context) => {
    const { dir, native } = scratch(context);
    commitBytes(native, Buffer.from("one\n"));
    appendFileSync(join(dir, ".git/config"), text);
    const { waffle, native: expected } = await both(dir, ["log", argv]);
    assert.deepEqual(waffle, expected);
  });

/**
 * An empty output encoding turns off conversion for built-in `oneline`, which prints the raw
 * bytes, but a user format still converts the message to UTF-8. Waffle still refuses a commit
 * encoding it cannot convert when a user format asks for UTF-8.
 */
for (const argv of [
  ["log", "--format=%s"],
  ["log", "--oneline"],
  ["log", "--pretty=oneline"],
])
  test(`git ${argv.join(" ")} with an empty output encoding matches native Git`, async (t) => {
    const { dir, native } = scratch(t);
    commitBytes(native, Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]), "ISO-8859-1");
    native(["config", "i18n.logOutputEncoding", ""]);
    const { waffle, native: expected } = await both(dir, argv);
    assert.deepEqual(waffle, expected);
  });

test("git log --format=%s with an empty output encoding refuses Shift_JIS", async (context) => {
  const { dir, native } = scratch(context);
  commitBytes(native, Buffer.from([0x93, 0xfa, 0x0a]), "Shift_JIS");
  native(["config", "i18n.logOutputEncoding", ""]);
  const { waffle } = await both(dir, ["log", "--format=%s"]);
  assert.deepEqual(waffle, { status: 128, stdout: "" });
  const oneline = await both(dir, ["log", "--oneline"]);
  assert.deepEqual(oneline.waffle, oneline.native);
});

/**
 * Built-in `oneline` scans the header as native `pp_header` does: a NUL anywhere in it leaves the
 * subject empty, where `%s`'s `parse_commit_header` reads past it.
 */
for (const [label, object] of [
  ["a one-byte header line before a NUL", `tree ${TREE}\n${PEOPLE}x\0y\n\nsubject\n`],
  ["a NUL inside a header line", `tree ${TREE}\n${PEOPLE}xy\0z\n\nsubject\n`],
  ["a NUL that starts a header line", `tree ${TREE}\n${PEOPLE}\0x\n\nsubject\n`],
  ["a NUL in the subject", `tree ${TREE}\n${PEOPLE}\nab\0cd\nmore\n`],
  ["a padded two-line subject", `tree ${TREE}\n${PEOPLE}\n  sub  \n line2\t\n\nbody\n`],
] as const)
  for (const argv of [["log", "--oneline"], ["log", "--pretty=oneline"]])
    test(`git ${argv.join(" ")} with ${label} matches native Git`, async (context) => {
      const { dir, native } = scratch(context);
      rawCommit(native, Buffer.from(object, "latin1"));
      const { waffle, native: expected } = await both(dir, argv);
      assert.deepEqual(waffle, expected);
    });

/** Reads under `.git/objects`, by path: directory listings and file reads. */
function countingObjects() {
  const listed = new Map<string, number>();
  const read = new Map<string, number>();
  const loose = new Map<string, number>();
  const count = (map: Map<string, number>, path: string) => map.set(path, (map.get(path) ?? 0) + 1);
  const fs: GitFilesystem = {
    promises: {
      ...nodeGitFilesystem.promises,
      readdir: (path, ...rest) => {
        if (String(path).includes("/.git/objects")) count(listed, path);
        return nodeGitFilesystem.promises.readdir(path, ...rest);
      },
      readFile: (path, ...rest) => {
        if (String(path).endsWith(".idx")) count(read, path);
        if (LOOSE.test(String(path))) count(loose, path);
        return nodeGitFilesystem.promises.readFile(path, ...rest);
      },
    },
  };
  return { fs, listed, read, loose };
}

/** A loose object file. */
const LOOSE = /\/objects\/[0-9a-f]{2}\/[0-9a-f]{38}$/u;

/** A loose object fan-out directory. */
const FANOUT = /\/objects\/[0-9a-f]{2}$/u;

/** A log of 40 commits, half packed and half loose, so the lookups cover both stores. */
function history(context: TestContext) {
  const { dir, native } = scratch(context);
  for (let index = 0; index < 40; index++) {
    commitBytes(native, Buffer.from(`commit ${index}\n`));
    if (index === 19) native(["repack", "-q", "-a", "-d"]);
  }
  return dir;
}

/**
 * `%h` makes one lookup per command: each loose fan-out directory and each pack index read once,
 * beyond what reading the commits themselves takes, which a `%H` log measures.
 */
test("git log --format=%h reads each object directory and pack index once", async (context) => {
  const dir = history(context);
  const plain = countingObjects();
  const abbreviated = countingObjects();
  const full = await both(dir, ["log", "--format=%H %s"], plain.fs);
  assert.deepEqual(full.waffle, full.native);
  const short = await both(dir, ["log", "--format=%h %s"], abbreviated.fs);
  assert.deepEqual(short.waffle, short.native);
  const fanouts = Array.from(abbreviated.listed).filter(([path]) => FANOUT.test(path));
  assert.ok(fanouts.length > 0, "no loose fan-out directory was listed");
  for (const [path, times] of fanouts) assert.equal(times, 1, `${path} was listed ${times} times`);
  const pack = `${dir}/.git/objects/pack`;
  const packListings = (abbreviated.listed.get(pack) ?? 0) - (plain.listed.get(pack) ?? 0);
  assert.equal(packListings, 1, `%h listed objects/pack ${packListings} more times than %H`);
  assert.ok(abbreviated.read.size > 0, "no pack index was read");
  // The walk and the abbreviation share upstream's pack index cache: one read in all.
  for (const [path, times] of abbreviated.read)
    assert.equal(times, 1, `${path} was read ${times} times`);
});

/** A format without `%h` makes no abbreviation lookup: no loose fan-out directory is listed. */
test("git log --format=%H %s lists no loose object directory", async (context) => {
  const dir = history(context);
  const { fs, listed } = countingObjects();
  const { waffle, native: expected } = await both(dir, ["log", "--format=%H %s"], fs);
  assert.deepEqual(waffle, expected);
  assert.deepEqual(Array.from(listed.keys()).filter((path) => FANOUT.test(path)), []);
});

/** `%s` comes from the bytes the walk read: however often it appears, no object is read again. */
test("git log --format=%s%s%s reads no object the walk did not", async (context) => {
  const dir = history(context);
  const plain = countingObjects();
  const subjects = countingObjects();
  const full = await both(dir, ["log", "--format=%H"], plain.fs);
  assert.deepEqual(full.waffle, full.native);
  const repeated = await both(dir, ["log", "--format=%s%s%s"], subjects.fs);
  assert.deepEqual(repeated.waffle, repeated.native);
  assert.ok(plain.loose.size > 0, "the walk read no loose object");
  assert.deepEqual(subjects.loose, plain.loose);
});

/** A packed history with a file in `objects/pack` whose name is not UTF-8. */
function strayPackEntry(context: TestContext) {
  const { dir, native } = scratch(context);
  commitBytes(native, Buffer.from("one\n"));
  commitBytes(native, Buffer.from("two\n"));
  native(["repack", "-q", "-a", "-d"]);
  const pack = Buffer.from(join(dir, ".git/objects/pack/ignored-"));
  writeFileSync(Buffer.concat([pack, Buffer.from([0xff])]), "");
  return dir;
}

/**
 * Waffle cannot list a directory holding a name that is not UTF-8. `%h` then refuses before
 * output, and never abbreviates as if the packed objects were missing.
 */
test("git log --format=%h refuses a pack directory it cannot list", async (context) => {
  const dir = strayPackEntry(context);
  const { waffle } = await both(dir, ["log", "--format=%h"]);
  assert.deepEqual(waffle, { status: 128, stdout: "" });
});
