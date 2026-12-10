import assert from "node:assert/strict";
import { dirname } from "node:path";
import { test } from "bun:test";
import { createRuntime, type Runtime } from "@waffle-os/runtime";
import {
  withProgramAcceptance,
  type FamilyAcceptanceSession,
} from "../../../tools/family-acceptance.ts";
import { departedThreads, threadBaseline } from "../../../tools/thread-diagnostics.ts";
import { ripgrep } from "../src/index.ts";
import {
  rgThreadRecording,
  rgThreadTree,
  sortedLines,
  spawnedThreads,
} from "./helpers/rg-thread-cases.ts";

const workerUrl = new URL("../../waffle/browser/preview1-worker.ts", import.meta.url);
const tree = "/workspace/tree";
const decoder = new TextDecoder();

async function seedTree(session: FamilyAcceptanceSession) {
  for (const [path, content] of Object.entries(rgThreadTree())) {
    const full = `${tree}/${path}`;
    await session.filesystem.mkdirp(dirname(full));
    await session.filesystem.writeFile(full, content);
  }
}

async function searchMatchesNative(session: FamilyAcceptanceSession, runtime: Runtime) {
  await seedTree(session);
  for (const recorded of rgThreadRecording().cases) {
    const baseline = threadBaseline(runtime);
    const stdin = session.filledPipe("");
    try {
      const result = await session.exec({
        executable: "/usr/bin/rg",
        argv: ["rg"].concat(recorded.args),
        cwd: tree,
        env: { PATH: "/usr/bin:/bin" },
        fds: [
          { child: 0, parent: stdin },
          { child: 1, parent: 1 },
          { child: 2, parent: 2 },
        ],
      });
      const stderr = decoder.decode(result.stderr);
      assert.equal(result.exit.kind, "exited", recorded.name);
      assert.equal(result.exit.code, recorded.status, stderr);
      assert.deepEqual(sortedLines(decoder.decode(result.stdout)), recorded.sortedLines);
      assert.equal(stderr, recorded.stderr, recorded.name);
      // The parallel walker's sibling threads all start and exit within the search.
      const { tids } = departedThreads(runtime, baseline);
      assert.equal(tids.length, spawnedThreads(recorded.args), recorded.name);
    } finally {
      session.descriptors.close(stdin);
    }
  }
}

test("rg --threads 4 prints the native line set from sibling threads", async () => {
  const runtime = createRuntime({
    workers: { fs: new URL("../../waffle/browser/fs-worker.ts", import.meta.url) },
    filesystem: { storage: "memory" },
    observeOperations: true,
  });
  try {
    await withProgramAcceptance({ runtime, workerUrl, packages: [ripgrep] }, (session) =>
      searchMatchesNative(session, runtime),
    );
  } finally {
    await runtime.dispose();
  }
}, 120_000);
