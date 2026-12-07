import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CommandCleanupError, confirmsRetirement, startOwned } from "../scripts/owned-command.ts";
import { runTarballPhases } from "../tooling/tarball-smoke.ts";

const tarballSmokeModule = resolve(import.meta.dir, "../tooling/tarball-smoke.ts");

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

async function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  const aborted = Promise.withResolvers<void>();
  signal.addEventListener("abort", () => aborted.resolve(), { once: true });
  await aborted.promise;
}

async function runSleepingSibling(
  pidFile: string,
  signal: AbortSignal,
  onSettled: () => void,
): Promise<void> {
  const script = `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
  const cmd = startOwned([process.execPath, "-e", script], {
    output: "pipe",
    signal,
    timeoutMs: 30_000,
  });
  try {
    await cmd.result;
  } finally {
    onSettled();
  }
}

async function captureRejection(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
    return undefined;
  } catch (error) {
    return error;
  }
}

test("runTarballPhases retires sibling owned commands before entering scratch removal", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "waffle-tarball-unit-"));
  const pidFile = join(scratch, "sibling.pid");
  let phase2Ran = false;
  let siblingPid = 0;
  let siblingSettled = false;
  let removedAfterRetirement = false;
  const failure = new Error("sibling suite failed");

  try {
    const running = runTarballPhases(
      scratch,
      [
        [
          (signal) =>
            runSleepingSibling(pidFile, signal, () => {
              siblingSettled = true;
            }),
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
      {
        retirementConfirmed: () => true,
        removeScratch: async (path) => {
          // Assert at the exact removal boundary that the sibling settled and exited first.
          expect(siblingSettled).toBe(true);
          expect(isAlive(siblingPid)).toBe(false);
          removedAfterRetirement = true;
          await rm(path, { recursive: true, force: true });
        },
      },
    );

    const caught = await captureRejection(running);
    expect(caught).toBe(failure);
    expect(phase2Ran).toBe(false);
    expect(removedAfterRetirement).toBe(true);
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
    const caught = await captureRejection(
      runTarballPhases(
        scratch,
        [
          [
            async () => {
              throw new Error("ordinary suite failure");
            },
            async (signal) => {
              await waitForAbort(signal);
              throw cleanupError;
            },
          ],
        ],
        {
          retirementConfirmed: () => true,
          onRetained: (path) => retained.push(path),
        },
      ),
    );

    expect(caught).toBeInstanceOf(Error);
    expect(retained).toEqual([scratch]);
    expect(existsSync(scratch)).toBe(true);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("runTarballPhases stops before and after phases when an external signal aborts without task throws", async () => {
  const preAbortedScratch = await mkdtemp(join(tmpdir(), "waffle-tarball-preabort-"));
  const midAbortedScratch = await mkdtemp(join(tmpdir(), "waffle-tarball-midabort-"));
  let prePhaseRan = false;
  let midPhase2Ran = false;
  try {
    const preAbort = new AbortController();
    const preReason = new Error("already aborted");
    preAbort.abort(preReason);
    const preCaught = await captureRejection(
      runTarballPhases(
        preAbortedScratch,
        [
          [
            async () => {
              prePhaseRan = true;
            },
          ],
        ],
        { signal: preAbort.signal, retirementConfirmed: () => true },
      ),
    );
    expect(preCaught).toBe(preReason);
    expect(prePhaseRan).toBe(false);

    const midAbort = new AbortController();
    const midReason = new Error("aborted mid-phase");
    const midCaught = await captureRejection(
      runTarballPhases(
        midAbortedScratch,
        [
          [
            async () => {
              midAbort.abort(midReason);
            },
          ],
          [
            async () => {
              midPhase2Ran = true;
            },
          ],
        ],
        { signal: midAbort.signal, retirementConfirmed: () => true },
      ),
    );
    expect(midCaught).toBe(midReason);
    expect(midPhase2Ran).toBe(false);
  } finally {
    await rm(preAbortedScratch, { recursive: true, force: true });
    await rm(midAbortedScratch, { recursive: true, force: true });
  }
});

test("runTarballPhases rejects if an external signal aborts during final scratch removal", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "waffle-tarball-cleanup-abort-"));
  const abortController = new AbortController();
  const reason = new Error("SIGTERM during scratch cleanup");
  let removed = false;
  try {
    const caught = await captureRejection(
      runTarballPhases(scratch, [[async () => {}]], {
        signal: abortController.signal,
        retirementConfirmed: () => true,
        removeScratch: async (path) => {
          abortController.abort(reason);
          await rm(path, { recursive: true, force: true });
          removed = true;
        },
      }),
    );
    expect(caught).toBe(reason);
    expect(removed).toBe(true);
    expect(existsSync(scratch)).toBe(false);
  } finally {
    if (existsSync(scratch)) await rm(scratch, { recursive: true, force: true });
  }
});

test("runTarballPhases retains scratch under a real nested owner via default confirmsRetirement", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "waffle-tarball-nested-"));
  try {
    const script = [
      `import { runTarballPhases } from ${JSON.stringify(tarballSmokeModule)};`,
      `const result = await runTarballPhases(${JSON.stringify(scratch)}, [[async () => {}]]);`,
      "console.log(JSON.stringify(result));",
    ].join("\n");
    const result = await startOwned([process.execPath, "-e", script], {
      output: "pipe",
      timeoutMs: 15_000,
      env: { ...process.env, WAFFLE_OWNED_COMMAND: "outer.nested.owner" },
    }).result;
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({ removed: false });
    expect(existsSync(scratch)).toBe(true);
    expect(result.stderr).toContain(`retained scratch: ${scratch}`);
  } finally {
    if (confirmsRetirement()) await rm(scratch, { recursive: true, force: true });
  }
});
