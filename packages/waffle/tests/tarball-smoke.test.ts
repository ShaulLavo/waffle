import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandCleanupError, confirmsRetirement, startOwned } from "../scripts/owned-command.ts";
import { runTarballPhases } from "../tooling/tarball-smoke.ts";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForFile(path: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const text = (await readFile(path, "utf8")).trim();
      if (text) return text;
    }
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

test("runTarballPhases cancels and retires sibling owned commands on failure before removing scratch", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "waffle-tarball-unit-"));
  const pidFile = join(scratch, "sibling.pid");
  let phase2Ran = false;
  let siblingPid = 0;
  let siblingSettled = false;
  const failure = new Error("sibling suite failed");

  try {
    const running = runTarballPhases(
      scratch,
      [
        [
          async (signal) => {
            const cmd = startOwned(
              [
                process.execPath,
                "-e",
                `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
              ],
              { output: "pipe", signal, timeoutMs: 30_000 },
            );
            try {
              await cmd.result;
            } finally {
              siblingSettled = true;
            }
          },
          async () => {
            siblingPid = Number(await waitForFile(pidFile));
            expect(siblingPid).toBeGreaterThan(0);
            expect(isAlive(siblingPid)).toBe(true);
            throw failure;
          },
        ],
        [
          async () => {
            phase2Ran = true;
          },
        ],
      ],
      { retirementConfirmed: () => true },
    );

    let caught: unknown;
    try {
      await running;
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(failure);
    expect(phase2Ran).toBe(false);
    expect(siblingSettled).toBe(true);
    expect(isAlive(siblingPid)).toBe(false);
    expect(existsSync(scratch)).toBe(false);
  } finally {
    if (existsSync(scratch)) await rm(scratch, { recursive: true, force: true });
  }
});

test("runTarballPhases retains scratch when a sibling rejects with CommandCleanupError", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "waffle-tarball-cleanup-"));
  const retained: string[] = [];
  const cleanupError = new CommandCleanupError("descendant survived SIGKILL");

  try {
    let caught: unknown;
    try {
      await runTarballPhases(
        scratch,
        [
          [
            async () => {
              throw new Error("ordinary suite failure");
            },
            async (signal) => {
              if (!signal.aborted) {
                await new Promise<void>((resolve) =>
                  signal.addEventListener("abort", () => resolve(), { once: true }),
                );
              }
              throw cleanupError;
            },
          ],
        ],
        {
          retirementConfirmed: () => true,
          onRetained: (path) => retained.push(path),
        },
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(retained).toEqual([scratch]);
    expect(existsSync(scratch)).toBe(true);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("runTarballPhases retains scratch when retirement cannot be confirmed under a nested owner", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "waffle-tarball-nested-"));
  const retained: string[] = [];

  try {
    const result = await runTarballPhases(scratch, [[async () => {}]], {
      retirementConfirmed: () => false,
      onRetained: (path) => retained.push(path),
    });

    expect(result).toEqual({ removed: false });
    expect(retained).toEqual([scratch]);
    expect(existsSync(scratch)).toBe(true);
    expect(typeof confirmsRetirement()).toBe("boolean");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
