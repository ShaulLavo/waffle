import assert from "node:assert/strict";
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
