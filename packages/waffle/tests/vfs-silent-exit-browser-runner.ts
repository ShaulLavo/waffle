import { resolve } from "node:path";
import type { Page } from "playwright";
import { engines, runIsolatedPages } from "./isolated-page-runner.js";
import type { SilentExitCase, SilentExitReport } from "./vfs-silent-exit-browser.js";

// A kernel filesystem Worker that calls self.close() fires no error event. The exit lock's grant
// prompts the page to check the Worker's lifetime anchors (core/lifetime.ts), which prove the
// exit: pending calls reject with it, the filesystem fails, and dispose() settles. A same-origin
// steal of both anchors makes the exit unprovable, which fails the filesystem and keeps disposal
// from returning its charges (an accepted denial of service), and disposal releases every lock.
const EXITED = "rejected: VFS Kernel Worker exited";
const UNPROVEN = "rejected: Kernel Worker exit is unproven";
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
  guestStealsExitAnchors: {
    calls: [UNPROVEN, UNPROVEN],
    status: "failed",
    error: "Kernel Worker exit is unproven",
    dispose: UNPROVEN,
    final: "disposed",
  },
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

async function checkBusyWorkerExits(page: Page): Promise<void> {
  const reports: Record<string, boolean>[] = await page.evaluate(async () => {
    const path = "/worker-exit.js";
    const fixture: typeof import("./process-owner-exit-browser.js") = await import(path);
    return [
      await fixture.ownerExit(),
      await fixture.ownerExit({ retry: true }),
      await fixture.kernelExit(),
      await fixture.ownerExit({ exitProof: false }),
      await fixture.ownerStartupWithQueuedBacking(),
      await fixture.brokerPreHandshakeDisposal(),
      await fixture.ownerExit({ lateRefund: true }),
      await fixture.ownerExit({ forgedHint: true }),
      await fixture.kernelExit({ forgedHint: true }),
      await fixture.kernelExit({ embedder: true }),
      await fixture.kernelStartupWithoutHandshake(),
      await fixture.refusedStartupDisposal(),
      await fixture.guestExit(),
      await fixture.guestExit({ forgedHint: true }),
      await fixture.guestExit({ lateRefund: true }),
      await fixture.opfsRetireExit(),
      fixture.kernelStartupWithoutExitProof(),
    ];
  });
  const cases = [
    "first owner stop",
    "owner retry",
    "kernel stop",
    "owner without exit proof",
    "stop before owner admission",
    "broker pre-handshake disposal",
    "owner refunds after runtime disposal",
    "forged owner exit hint",
    "forged kernel exit hint",
    "embedder kernel keeps its lanes",
    "cancel kernel admission",
    "refused startup disposal",
    "busy non-group guest stop",
    "forged guest exit hint",
    "guest refunds after runtime disposal",
    "OPFS I/O worker retire exit proof",
    "kernel startup without exit proof",
    "kernel exit proof deadline",
    "shutdown deadline waits for exit proof",
    "cancel kernel admission before lifetime reply",
    "cancel kernel admission after lifetime reply",
    "refused startup without exit proof",
  ];
  await page.reload();
  reports.push(
    ...(await page.evaluate(async () => {
      const path = "/worker-exit.js";
      const fixture: typeof import("./process-owner-exit-browser.js") = await import(path);
      return [
        await fixture.kernelExitWithoutProof(),
        await fixture.kernelShutdownDeadlineWaitsForExitProof(),
        await fixture.kernelStartupCancelAtLifetimeReply({ afterReply: false }),
        await fixture.kernelStartupCancelAtLifetimeReply({ afterReply: true }),
      ];
    })),
  );
  await page.reload();
  reports.push(
    await page.evaluate(async () => {
      const path = "/worker-exit.js";
      const fixture: typeof import("./process-owner-exit-browser.js") = await import(path);
      return fixture.refusedStartupWithoutExitProof();
    }),
  );
  const failures = reports.flatMap((report, index) =>
    Object.entries(report)
      .filter(([, passed]) => !passed)
      .map(([name]) => `${cases[index]}: ${name}`),
  );
  if (failures.length) throw new Error(failures.join("; "));
  console.log(JSON.stringify({ engine: "chromium", busyWorkerExits: reports }));
}

await runIsolatedPages({
  label: "vfs-silent-exit-browser",
  scratchRoot: resolve(process.env.STORAGE_SCRATCH_ROOT ?? "/work/tmp"),
  scratchPrefix: "wsilent-exit-",
  port: 0,
  sources: {
    "/tests.js": "vfs-silent-exit-browser.ts",
    "/silent-exit-fs-worker.js": "fixtures/silent-exit-fs-worker.ts",
    "/worker-exit.js": "process-owner-exit-browser.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
    "/process-owner-worker.ts": "fixtures/process-owner-exit-worker.ts",
    "/busy-exit-fs-worker.js": "fixtures/busy-exit-fs-worker.ts",
    "/busy-exit-guest-worker.js": "fixtures/busy-exit-guest-worker.ts",
    "/busy-exit-opfs-worker.js": "fixtures/busy-exit-opfs-worker.ts",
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
    if (engine === "chromium") await checkBusyWorkerExits(page);
    if (pageErrors.length) throw new Error(`${engine} page errors: ${pageErrors.join("; ")}`);
    return { engine, cases: Object.keys(expected).length };
  },
});
