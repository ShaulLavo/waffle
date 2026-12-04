import { resolve } from "node:path";
import type { Page } from "playwright";
import { engines, runIsolatedPages } from "./isolated-page-runner.js";
import type { SilentExitCase, SilentExitReport } from "./vfs-silent-exit-browser.js";

// A kernel filesystem Worker that calls self.close() fires no error event. The page learns of
// the exit from the Worker's exit lock (vfs/worker/exit-lock.ts): pending calls reject with the
// exit, the filesystem fails, and dispose() settles. A same-origin steal of that lock fails the
// filesystem too, even while the taker keeps it (an accepted denial of service), and disposal
// releases every exit lock.
const EXITED = "rejected: VFS Kernel Worker exited";
const failedThenDisposed = { status: "failed", error: "VFS Kernel Worker exited" };
const disposedCleanly = { dispose: "resolved", final: "disposed" };
const released = "exit locks: held 0, pending 0";
const healthyRetry = ["resolved", "resolved", "exit locks: held 1, pending 1", "healthy"];
const retryDisposed = { status: "", error: "", dispose: "resolved", final: "" };

const expected: Record<SilentExitCase, SilentExitReport> = {
  exitAfterManyOperations: { calls: [EXITED, EXITED], ...failedThenDisposed, ...disposedCleanly },
  // A disposal the Worker never answered rejects with the exit: its flush is unproven.
  exitDuringDispose: { calls: [], status: "", error: "", dispose: EXITED, final: "disposed" },
  exitAtStartup: { calls: [EXITED], ...failedThenDisposed, ...disposedCleanly },
  exitDuringInit: { calls: [EXITED], ...failedThenDisposed, ...disposedCleanly },
  guestStealsExitLock: { calls: [EXITED, EXITED], ...failedThenDisposed, ...disposedCleanly },
  disposeReleasesLocks: {
    calls: ["resolved", released],
    status: "",
    error: "",
    ...disposedCleanly,
  },
  callerOwnedRetryStaysHealthy: {
    calls: ["refused", "resolved", "exit locks: held 1, pending 1", "healthy"],
    status: "",
    error: "",
    dispose: "resolved",
    final: "",
  },
  retryIgnoresEarlierOwnerLost: {
    calls: ["taken", "rejected: VFS Kernel Worker already initialized"].concat(
      healthyRetry.slice(1),
    ),
    ...retryDisposed,
  },
  retryIgnoresEarlierAcknowledgement: { calls: ["unsent"].concat(healthyRetry), ...retryDisposed },
  callerOwnedDisposeReleasesLocks: {
    calls: ["resolved", released],
    status: "",
    error: "",
    dispose: "resolved",
    final: "",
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
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name();
    // An unhandled rejection or page error fails the run even when every report matches.
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    let found: string[] = [];
    for (const name of Object.keys(expected) as SilentExitCase[]) {
      const report = await run(page, name);
      console.log(JSON.stringify({ engine, case: name, ...report }));
      if (JSON.stringify(report) !== JSON.stringify(expected[name]))
        found = found.concat(`${name}: ${JSON.stringify(report)}`);
    }
    if (found.length) throw new Error(`${engine}: ${found.join("; ")}`);
    if (pageErrors.length) throw new Error(`${engine} page errors: ${pageErrors.join("; ")}`);
    return { engine, cases: Object.keys(expected).length };
  },
});
