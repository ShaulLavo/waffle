import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

test("native Bun embedders use lookup through prepared Node package exports", () => {
  const script = `
    import assert from "node:assert/strict";
    import manifest from "./package.json" with { type: "json" };
    const { createRuntime, declareSharedMemoryPlatform, RuntimeNetworkLookupError } = await import(manifest.exports["."].node);
    const runtime = createRuntime({
      sharedMemory: declareSharedMemoryPlatform({ kind: "unbounded" }),
      workers: { fs: new URL("./dist/browser/fs-worker.js", import.meta.url) },
      processHost() { throw Error("Lookup activated processes"); },
    });
    const network = await runtime.network();
    try {
      assert.deepEqual(await network.lookup("localhost", { family: 0, hints: 0 }), [{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }]);
      assert.deepEqual(await network.lookup("::1"), [{ address: "::1", family: 6 }]);
      const resolve = async (query) => { const reply = query.slice(); reply[2] |= 0x80; reply[3] = 0x83; return reply; };
      await assert.rejects(network.lookup("example.com", { egress: { resolve } }), error => error instanceof RuntimeNetworkLookupError &&
        error.code === "EAI_NONAME" && error.syscall === "getaddrinfo" && error.hostname === "example.com");
      await assert.rejects(network.lookup("example.com"), error => error instanceof RuntimeNetworkLookupError && error.code === "EAI_AGAIN");
    } finally { await runtime.dispose(); }
    await assert.rejects(network.lookup("localhost"), /Runtime is disposed/);
    console.log("prepared Node lookup, hosts, DNS, structured errors and disposal passed");
  `;
  expect(
    execFileSync(process.execPath, ["--eval", script], {
      cwd: resolve(import.meta.dir, ".."),
      encoding: "utf8",
      timeout: CHILD_LIMIT_MS,
    }),
  ).toContain("prepared Node lookup");
});
