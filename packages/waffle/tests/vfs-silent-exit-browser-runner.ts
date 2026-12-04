import { resolve } from "node:path";
import type { Page } from "playwright";
import { engines, runIsolatedPages } from "./isolated-page-runner.js";
import type { SilentExitReport } from "./vfs-silent-exit-browser.js";

// A kernel filesystem Worker that calls self.close() fires no error event. The page learns of
// the exit from the Worker's lifetime Web Lock (core/lifetime-lock.ts): pending requests reject,
// the filesystem leaves `ready`, and dispose() settles instead of waiting forever.
type Case = "exitWhileRequestsPend" | "exitDuringDispose";

async function run(page: Page, name: Case): Promise<SilentExitReport> {
  return page.evaluate(async (name) => {
    const path = "/tests.js";
    const fixture: typeof import("./vfs-silent-exit-browser.js") = await import(path);
    return fixture[name]();
  }, name);
}

function failures(name: Case, report: SilentExitReport): string[] {
  const found: string[] = [];
  for (const [index, pending] of report.pending.entries()) {
    if (!pending.startsWith("rejected")) found.push(`request ${index} ${pending}`);
  }
  if (name === "exitWhileRequestsPend") {
    if (report.statusAfterExit !== "failed") found.push(`status ${report.statusAfterExit}`);
    if (report.dispose !== "resolved") found.push(`dispose ${report.dispose}`);
  }
  // A disposal the Worker never answered rejects with the loss: its flush is unproven.
  if (name === "exitDuringDispose" && !report.dispose.startsWith("rejected"))
    found.push(`dispose ${report.dispose}`);
  if (report.statusAfterDispose !== "disposed") found.push(`final ${report.statusAfterDispose}`);
  return found.map((failure) => `${name}: ${failure}`);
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
    let found: string[] = [];
    for (const name of ["exitWhileRequestsPend", "exitDuringDispose"] as const) {
      const report = await run(page, name);
      console.log(JSON.stringify({ engine, case: name, ...report }));
      found = found.concat(failures(name, report));
    }
    if (found.length) throw new Error(`${engine}: ${found.join("; ")}`);
    return { engine, cases: 2 };
  },
});
