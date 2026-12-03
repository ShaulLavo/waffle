import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as git from "isomorphic-git";
import { createRuntime, type Runtime } from "@waffle-os/runtime";
import { runGit } from "../src/git-command.ts";
import { gitFilesystem } from "../src/git-filesystem.ts";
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
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    ...environment,
  };
  const native: Native = (args) =>
    execFileSync("git", ["-C", join(host, "repo")].concat(args), { env, encoding: "buffer" });
  try {
    mkdirSync(join(host, "repo"));
    native(["init", "-q", "-b", "main"]);
    await check(join(host, "repo"), native);
  } finally {
    rmSync(host, { recursive: true, force: true });
  }
}
type Native = (args: readonly string[]) => Buffer;

/** Write a host file whose name is given as raw bytes. */
function writeHostRaw(directory: string, name: Uint8Array, content: string) {
  writeFileSync(Buffer.concat([Buffer.from(`${directory}/`), name]), content);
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

const raw = Uint8Array.of(0xff);
const hex = (name: string) => Buffer.from(name).toString("hex");

test("checkout refuses a native branch whose tree holds a name that is not valid UTF-8", async () => {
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
    assert.deepEqual(nativeTree(native, "incoming"), ["62617365", "ff"]);
    assert.deepEqual(nativeTree(native, "nested"), ["62617365", "7375622f61ff62"]);

    await withRepository(async (runtime) => {
      await importTree(runtime, join(host, ".git"), "/repo/.git");
      await runtime.filesystem.writeFile("/repo/base", "base\n");
      const run = command(runtime);
      assert.equal((await run(["status", "--porcelain"])).stdout, "");
      const before = await snapshot(runtime);

      const refusals = [
        { branch: "incoming", shown: "\\xff" },
        { branch: "nested", shown: "sub/a\\xffb" },
      ].flatMap(({ branch, shown }) =>
        [
          ["checkout", branch],
          ["switch", branch],
          ["checkout", "-b", "copy", branch],
          ["merge", branch],
        ].map((argv) => ({ argv, shown })),
      );
      for (const { argv, shown } of refusals) {
        const result = await run(argv);
        assert.equal(result.status, 128, argv.join(" "));
        assert.equal(
          result.stderr,
          `git: EILSEQ: ${shown}: name is not valid UTF-8, so Git cannot store it\n`,
          argv.join(" "),
        );
        assert.deepEqual(await snapshot(runtime), before, argv.join(" "));
      }
    });
  });
});

test("status, commit and add refuse an index entry whose name is not valid UTF-8", async () => {
  await withNativeRepository(async (host, native) => {
    mkdirSync(join(host, "dir"));
    writeHostRaw(join(host, "dir"), Uint8Array.of(0x61, 0xff), "raw\n");
    native(["add", "-A"]);

    await withRepository(async (runtime) => {
      await importTree(runtime, join(host, ".git"), "/repo/.git");
      await runtime.filesystem.writeFile("/repo/ordinary", "ordinary\n");
      const run = command(runtime);
      const before = await snapshot(runtime);
      for (const argv of [
        ["status", "--porcelain"],
        ["commit", "-m", "raw"],
        ["add", "ordinary"],
        ["diff", "--cached"],
        ["stash", "-u"],
      ]) {
        const result = await run(argv);
        assert.equal(result.status, 128, argv.join(" "));
        assert.equal(
          result.stderr,
          "git: EILSEQ: dir/a\\xff: name is not valid UTF-8, so Git cannot store it\n",
          argv.join(" "),
        );
        assert.deepEqual(await snapshot(runtime), before, argv.join(" "));
      }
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
