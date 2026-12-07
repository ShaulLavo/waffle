import { expect, test } from "bun:test";
import { CommandCleanupError } from "../scripts/owned-command.ts";
import { runBounded, runLibcPhases } from "../tooling/test-wasi-libc.ts";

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
      publishCache: () => {
        published = true;
      },
    }),
  );

  expect(caught).toBe(reason);
  expect(verified).toBe(false);
  expect(published).toBe(false);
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
