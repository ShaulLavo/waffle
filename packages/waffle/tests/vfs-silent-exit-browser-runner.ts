import { resolve } from "node:path";
import type { Page } from "playwright";
import { engines, runIsolatedPages } from "./isolated-page-runner.js";
import type { SilentExitCase, SilentExitReport } from "./vfs-silent-exit-browser.js";

// A kernel filesystem Worker that calls self.close() fires no error event. The page learns of
// the exit from the Worker's lifetime locks (core/lifetime-lock.ts): pending calls reject with
// the exit, the filesystem fails, and dispose() settles. A same-origin guest that steals or holds
// those locks must cause at most a re-check, never a false failure.
const EXITED = "rejected: VFS Kernel Worker exited";
const failedThenDisposed = { status: "failed", error: "VFS Kernel Worker exited" };
const disposedCleanly = { dispose: "resolved", final: "disposed" };
const afterAttack = ["touched", "rearmed", "resolved", "ready", EXITED];

const expected: Record<SilentExitCase, SilentExitReport> = {
  exitWhileRequestsPend: { calls: [EXITED, EXITED], ...failedThenDisposed, ...disposedCleanly },
  // A disposal the Worker never answered rejects with the exit: its flush is unproven.
  exitDuringDispose: { calls: [], status: "", error: "", dispose: EXITED, final: "disposed" },
  exitDuringStartup: { calls: [EXITED], ...failedThenDisposed, ...disposedCleanly },
  guestStealsExitLock: { calls: afterAttack, ...failedThenDisposed, ...disposedCleanly },
  guestHoldsExitLock: {
    calls: ["resolved", "ready"].concat(afterAttack),
    ...failedThenDisposed,
    ...disposedCleanly,
  },
  guestStealsAnchor: { calls: afterAttack, ...failedThenDisposed, ...disposedCleanly },
  guestStealsBoth: { calls: afterAttack, ...failedThenDisposed, ...disposedCleanly },
  exitDuringExitLockRearm: {
    calls: ["touched", EXITED],
    ...failedThenDisposed,
    ...disposedCleanly,
  },
  exitDuringAnchorRearm: { calls: ["touched", EXITED], ...failedThenDisposed, ...disposedCleanly },
  exitWhileGuestQueues: { calls: ["touched", EXITED], ...failedThenDisposed, ...disposedCleanly },
  exitWhileGuestKeepsExitLock: {
    calls: ["touched", EXITED],
    ...failedThenDisposed,
    ...disposedCleanly,
  },
  boundedAfterSteals: {
    calls: ["bounded (held 3, pending 3)"].concat(afterAttack),
    ...failedThenDisposed,
    ...disposedCleanly,
  },
};

function run(page: Page, name: SilentExitCase): Promise<SilentExitReport> {
  return page.evaluate(async (name) => {
    const path = "/tests.js";
    const fixture: typeof import("./vfs-silent-exit-browser.js") = await import(path);
    return fixture.silentExitCase(name);
  }, name);
}

await runIsolatedPages({
  label: "vfs-silent-exit-browser",
  scratchRoot: resolve(process.env.STORAGE_SCRATCH_ROOT ?? "/work/tmp"),
  scratchPrefix: "wsilent-exit-",
  port: 0,
  sources: {
    "/tests.js": "vfs-silent-exit-browser.ts",
    "/silent-exit-fs-worker.js": "fixtures/silent-exit-fs-worker.ts",
    "/lock-attacker-worker.js": "fixtures/lock-attacker-worker.ts",
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name();
    let found: string[] = [];
    for (const name of Object.keys(expected) as SilentExitCase[]) {
      const report = await run(page, name);
      console.log(JSON.stringify({ engine, case: name, ...report }));
      if (JSON.stringify(report) !== JSON.stringify(expected[name]))
        found = found.concat(`${name}: ${JSON.stringify(report)}`);
    }
    if (found.length) throw new Error(`${engine}: ${found.join("; ")}`);
    return { engine, cases: Object.keys(expected).length };
  },
});
