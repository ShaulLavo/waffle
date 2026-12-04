import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

test("an unmatched storage filter fails even with a huge repeat count", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--preload",
      fileURLToPath(new URL("./fixtures/storage-empty-filter-preload.ts", import.meta.url)),
      resolve(import.meta.dir, "../testing/storage-browser-runner.ts"),
      "chromium",
    ],
    {
      env: {
        ...process.env,
        STORAGE_TEST_FILTER: "no such case",
        STORAGE_TEST_REPEAT: "1000000000000",
      },
      stdout: "ignore",
      stderr: "pipe",
      signal: AbortSignal.timeout(15_000),
    },
  );
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(code).not.toBe(0);
  expect(stderr).toContain('No storage cases match "no such case"');
}, 30_000);
