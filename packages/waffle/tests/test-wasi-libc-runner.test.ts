import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CommandCleanupError, startOwned } from "../scripts/owned-command.ts";
import { publishFixtureCacheStaged, runBounded, runLibcPhases } from "../tooling/test-wasi-libc.ts";

const libcRunnerModule = resolve(import.meta.dir, "../tooling/test-wasi-libc.ts");

async function captureRejection(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
    return undefined;
  } catch (error) {
    return error;
  }
}

test("runLibcPhases rejects on abort at the setup-to-verification boundary without publishing cache", async () => {
  const controller = new AbortController();
  const reason = new Error("SIGTERM during setup");
  let verified = false;
  let published = false;

  const caught = await captureRejection(
    runLibcPhases({
      signal: controller.signal,
      setup: async () => {
        controller.abort(reason);
      },
      verify: async () => {
        verified = true;
      },
      publishCache: async () => {
        published = true;
      },
    }),
  );

  expect(caught).toBe(reason);
  expect(verified).toBe(false);
  expect(published).toBe(false);
});

// The kernel queues the signal; the runtime runs the JS handler on a later event-loop turn whose
// distance from process.kill is unbounded under load. The child therefore waits for the handler's
// abort before returning from the copy, so the test asserts the outcome of an observed SIGTERM
// instead of racing the handler against the publish rename.
test("publishFixtureCacheStaged observes real SIGTERM during staged copies and leaves no published or staging cache", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "waffle-libc-publish-sigterm-"));
  const sourceDir = join(scratch, "src");
  const cacheDir = join(scratch, "published-cache");
  try {
    const script = [
      'import { mkdirSync, writeFileSync } from "node:fs";',
      'import { copyFile } from "node:fs/promises";',
      'import { join } from "node:path";',
      `import { publishFixtureCacheStaged, runLibcPhases } from ${JSON.stringify(libcRunnerModule)};`,
      `mkdirSync(${JSON.stringify(sourceDir)}, { recursive: true });`,
      `writeFileSync(join(${JSON.stringify(sourceDir)}, "a.wasm"), "a");`,
      `writeFileSync(join(${JSON.stringify(sourceDir)}, "b.wasm"), "b");`,
      "const controller = new AbortController();",
      'const interrupt = () => controller.abort(new Error("SIGTERM during publish"));',
      'process.on("SIGTERM", interrupt);',
      "try {",
      "  await runLibcPhases({",
      "    signal: controller.signal,",
      "    setup: async () => {},",
      "    verify: async () => {},",
      "    publishCache: () => publishFixtureCacheStaged({",
      `      sourceDir: ${JSON.stringify(sourceDir)},`,
      `      cacheDir: ${JSON.stringify(cacheDir)},`,
      '      files: ["a.wasm", "b.wasm"],',
      "      signal: controller.signal,",
      "      copyEntry: async (src, dst) => {",
      "        await copyFile(src, dst);",
      '        if (!src.endsWith("b.wasm")) return;',
      "        const delivered = new Promise((resolveAbort) => {",
      '          controller.signal.addEventListener("abort", resolveAbort, { once: true });',
      "        });",
      '        process.kill(process.pid, "SIGTERM");',
      "        await delivered;",
      "      },",
      "    }),",
      "  });",
      "} finally {",
      '  process.removeListener("SIGTERM", interrupt);',
      "}",
    ].join("\n");

    const ran = await startOwned([process.execPath, "-e", script], {
      output: "pipe",
      timeoutMs: 15_000,
    }).result;

    expect(ran.exitCode).not.toBe(0);
    expect(existsSync(cacheDir)).toBe(false);
    expect(readdirSync(scratch).some((name) => name.includes(".staging."))).toBe(false);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("publishFixtureCacheStaged commits atomically on clean completion, nested bundles included", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "waffle-libc-publish-ok-"));
  const cacheDir = join(scratch, "cache");
  try {
    writeFileSync(join(scratch, "fixture.wasm"), "payload");
    mkdirSync(join(scratch, "bundle"));
    writeFileSync(join(scratch, "bundle/receipt.json"), "{}");
    const controller = new AbortController();
    await publishFixtureCacheStaged({
      sourceDir: scratch,
      cacheDir,
      files: ["fixture.wasm", "bundle/receipt.json"],
      signal: controller.signal,
      copyEntry: copyFile,
    });
    expect(existsSync(join(cacheDir, "fixture.wasm"))).toBe(true);
    expect(existsSync(join(cacheDir, "bundle/receipt.json"))).toBe(true);
    expect(readdirSync(scratch).some((name) => name.includes(".staging."))).toBe(false);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("runBounded drains started work, skips queued tasks, and rejects on abort without task throws", async () => {
  const controller = new AbortController();
  const reason = new Error("aborted mid-pool");
  let queuedRan = false;
  let drained = false;

  const caught = await captureRejection(
    runBounded(
      [
        async () => {
          controller.abort(reason);
          await Bun.sleep(20);
          drained = true;
        },
        async () => {
          queuedRan = true;
        },
      ],
      1,
      controller.signal,
      () => {},
    ),
  );

  expect(caught).toBe(reason);
  expect(drained).toBe(true);
  expect(queuedRan).toBe(false);
});

test("runBounded rethrows CommandCleanupError ahead of ordinary task failures", async () => {
  const controller = new AbortController();
  const cleanupError = new CommandCleanupError("unretired sibling");

  const caught = await captureRejection(
    runBounded(
      [
        async () => {
          throw new Error("ordinary failure");
        },
        async () => {
          await Bun.sleep(10);
          throw cleanupError;
        },
      ],
      2,
      controller.signal,
      () => controller.abort(),
    ),
  );

  expect(caught).toBe(cleanupError);
});
