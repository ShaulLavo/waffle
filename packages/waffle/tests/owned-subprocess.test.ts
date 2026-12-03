import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CommandCleanupError, OWNED_CLEANUP_MS } from "../scripts/owned-command.ts";
import { generate } from "../tooling/gpu-stream.ts";
import { SubprocessBudget } from "./owned-subprocess.ts";

// Scaled-down probes for each way a subprocess used to outlive its test. Each uses its own
// budget, because the deadline it provokes on purpose would spend a shared one.
const ownedCommand = resolve(import.meta.dir, "../scripts/owned-command.ts");
const linux = process.platform === "linux";

/** A sleep whose argument names it, so the test can find it without a recorded PID. */
function marker(): string {
  return `2999.${Math.floor(Math.random() * 1e6)}`;
}
function running(name: string): number[] {
  return readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry))
    .filter((entry) => {
      try {
        return readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0").includes(name);
      } catch {
        return false;
      }
    })
    .map(Number);
}
/** Room for one short command after the budget reserves its cleanup. */
const probeBudget = (label: string, commandMs: number) =>
  new SubprocessBudget(label, OWNED_CLEANUP_MS + commandMs + 500);

test.skipIf(!linux)(
  "a builder killed before its compiler records a PID still retires the compiler",
  async () => {
    const stalled = marker();
    // The builder starts its compiler in a detached group of its own, as the GPU builder does,
    // and the compiler stalls before it writes anything.
    const builder = `
      import { startOwned } from ${JSON.stringify(ownedCommand)};
      await startOwned(["sleep", ${JSON.stringify(stalled)}], { timeoutMs: 600_000 }).result;
    `;
    const budget = probeBudget("stall before PID", 1500);
    const started = Date.now();
    const result = await budget.run([process.execPath, "-e", builder], { limitMs: 1500 });
    expect(result.timedOut).toBe(true);
    expect(running(stalled)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(OWNED_CLEANUP_MS + 1500);
  },
  30_000,
);

test.skipIf(!linux)(
  "a hung formatter stops at the generator's deadline",
  async () => {
    const fake = mkdtempSync(join(tmpdir(), "owned-formatter-"));
    const hung = marker();
    writeFileSync(join(fake, "bun"), `#!/bin/sh\nexec sleep ${hung}\n`);
    chmodSync(join(fake, "bun"), 0o755);
    // Long enough for the schema work before the first formatter launch, even on a loaded host.
    const budget = probeBudget("hung formatter", 4000);
    try {
      const started = Date.now();
      const generated = budget.track(
        generate(resolve(import.meta.dir, ".."), true, {
          signal: budget.signal(4000),
          env: { ...process.env, PATH: `${fake}:${process.env.PATH}` },
        }),
      );
      await expect(generated).rejects.toThrow("oxfmt stopped");
      expect(running(hung)).toEqual([]);
      expect(Date.now() - started).toBeLessThan(OWNED_CLEANUP_MS + 4000);
    } finally {
      await budget.removeScratch(fake);
    }
  },
  30_000,
);

test.skipIf(!linux)(
  "a compiler's hung linker child is retired, even in its own session",
  async () => {
    const linker = marker();
    const escaped = marker();
    const budget = probeBudget("hung linker", 1000);
    const result = await budget.run(
      ["sh", "-c", `sleep ${linker} & setsid sleep ${escaped} & wait`],
      { limitMs: 1000 },
    );
    expect(result.timedOut).toBe(true);
    expect(running(linker)).toEqual([]);
    expect(running(escaped)).toEqual([]);
  },
  30_000,
);

test.skipIf(!linux)(
  "serial hangs cost one limit, not one per case",
  async () => {
    const file = new SubprocessBudget("serial discovery", 12_000);
    const started = Date.now();
    const outcomes: string[] = [];
    for (const location of ["plain", "space", "percent", "unicode"]) {
      const hung = marker();
      try {
        const result = await file
          .child(location, OWNED_CLEANUP_MS + 2000)
          .run(["sleep", hung], { limitMs: 1500 });
        outcomes.push(result.timedOut ? "timed out" : "finished");
      } catch (error) {
        outcomes.push((error as Error).message.includes("budget spent") ? "skipped" : "failed");
      }
      expect(running(hung)).toEqual([]);
    }
    expect(outcomes).toEqual(["timed out", "skipped", "skipped", "skipped"]);
    expect(Date.now() - started).toBeLessThan(1500 + OWNED_CLEANUP_MS);
  },
  30_000,
);

test("a group that could not be retired keeps its scratch and fails teardown", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "owned-retained-"));
  const budget = new SubprocessBudget("retained scratch", 10_000);
  await expect(
    budget.track(Promise.reject(new CommandCleanupError("group 1 did not disappear"))),
  ).rejects.toThrow("did not disappear");
  await expect(budget.removeScratch(scratch)).rejects.toThrow(`Retained ${scratch}`);
  expect(existsSync(scratch)).toBe(true);
  // The probe's own scratch is empty and owned by no process: remove it directly.
  await new SubprocessBudget("probe cleanup", 1000).removeScratch(scratch);
}, 10_000);
