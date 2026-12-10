import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The child run is killed well before the outer test's own timeout, so its `finally` always runs. */
const CHILD_BOUND_MS = 10_000;
const OUTER_BOUND_MS = 20_000;

/** A test file whose first test holds the clock and times out; Bun cannot pass it in place. */
function timedOutHold(helper: string): string {
  return `import { afterEach, expect, test } from "bun:test";
import { heldClock, restoreHeldClocks } from ${JSON.stringify(helper)};
restoreHeldClocks(afterEach);
const realNow = performance.now;
test("a held clock whose test times out", async () => {
  heldClock();
  await new Promise<never>(() => {});
}, 50);
test("the next test reads the real clock", () => {
  expect(performance.now).toBe(realNow);
});
`;
}

test(
  "a held clock is restored after Bun times out the test that held it",
  async () => {
    const root = await mkdtemp(join(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir(), "held-clock-"));
    try {
      await writeFile(
        join(root, "timed-out-hold.test.ts"),
        timedOutHold(join(import.meta.dir, "held-clock.ts")),
      );
      const child = Bun.spawn([process.execPath, "test", "./timed-out-hold.test.ts"], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        timeout: CHILD_BOUND_MS,
        killSignal: "SIGKILL",
      });
      const [stdout, stderr, exit] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const output = stdout + stderr;
      expect(child.signalCode).toBeNull();
      expect(output).toContain("(fail) a held clock whose test times out");
      expect(output).toContain("this test timed out after 50ms");
      expect(output).toMatch(/^ 1 pass$/m);
      expect(output).toMatch(/^ 1 fail$/m);
      expect(exit).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  OUTER_BOUND_MS,
);
