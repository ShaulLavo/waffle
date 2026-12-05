import { expect, test, setDefaultTimeout } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startOwned } from "../scripts/owned-command.ts";
import { waitForPidFile } from "./pid-file.ts";
import { installStorageBudget } from "./browser-matrix-fixture.ts";
import { testCap, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const realTest =
  process.platform === "linux" && process.env.WAFFLE_REAL_BROWSER_CLEANUP === "1"
    ? test
    : test.skip;
function signal(pid: number, kind: NodeJS.Signals): void {
  // pid 0, -1 and 1 would reach this test's own group, every process, or init.
  if (!Number.isSafeInteger(pid) || Math.abs(pid) <= 1) throw Error(`refusing to signal ${pid}`);
  try {
    process.kill(pid, kind);
  } catch {}
}
function parentAndGroup(pid: number): { parent: number; group: number; state: string } | undefined {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
    return { parent: Number(fields[1]), group: Number(fields[2]), state: fields[0]! };
  } catch {
    return undefined;
  }
}
/** The suite's bound on closing its stopped Chromium's contexts and browser. */
const contextClosureMs = 10_000;
/**
 * The supervisor's cleanup grace for the killed-owner case, injected into its copy of the launcher.
 * A killed suite has nothing to wait for, so this grace must never expire; it is shorter than the
 * launcher limit, so a supervisor that waited it out is seen in its log, not only as a hang.
 */
const killedOwnerGraceMs = 10_000;
/** The launcher's own limit: Chromium start, the suite's closure bound and the supervisor's reap. */
const launcherLimitMs = 45_000;
const graceExpired = "cleanup grace; killing it";
/** What the suite's bounded closure reports for the context its stopped Chromium never closes. */
const closureTimedOut = "Error: Process browser resource closure did not settle during teardown";

/** Processes that inherited this run's probe root: the launcher's whole tree, in any group. */
function holdersOf(root: string): number[] {
  const marker = `\0PROBE=${root}\0`;
  return readdirSync("/proc")
    .map(Number)
    .filter((pid) => Number.isSafeInteger(pid) && pid !== process.pid)
    .filter((pid) => {
      try {
        return `\0${readFileSync(`/proc/${pid}/environ`, "latin1")}`.includes(marker);
      } catch {
        return false;
      }
    });
}

interface Scenario {
  /** The killed-owner case: SIGKILL the suite before the launcher's SIGTERM. */
  readonly forced: boolean;
  /** How long the suite holds back its readiness after Chromium opened its page. */
  readonly readyDelayMs?: number;
  /** How long the test waits for that readiness once Chromium is up. */
  readonly readyWithinMs?: number;
  /** Receives the probe root, so a caller can audit what teardown left behind. */
  readonly onRoot?: (root: string) => void;
}

async function stoppedChromiumCleanup({
  forced,
  readyDelayMs = 0,
  readyWithinMs = 15_000,
  onRoot,
}: Scenario): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "wr-"));
  onRoot?.(root);
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "tests"));
  mkdirSync(join(root, "testing"));
  mkdirSync(join(root, "supervisor"));
  await installStorageBudget(root);
  for (const file of [
    "test-browser.ts",
    "browser-supervisor.ts",
    "browser-shm.ts",
    "owned-command.ts",
  ])
    copyFileSync(resolve(import.meta.dir, "../scripts", file), join(root, "scripts", file));
  const command = readFileSync(resolve(import.meta.dir, "../scripts/browser-command.ts"), "utf8");
  const grace = forced ? String(killedOwnerGraceMs) : "65000";
  if (!command.includes('"65000"'))
    throw Error("browser-command.ts no longer passes a 65000 ms grace");
  writeFileSync(join(root, "scripts/browser-command.ts"), command.replace('"65000"', `"${grace}"`));
  for (const runner of ["storage-lock", "process-recycling"])
    writeFileSync(
      join(root, "tests", `${runner}-browser-runner.ts`),
      'process.once("SIGTERM", () => process.exit(1)); setInterval(() => {}, 1000);',
    );
  const suite = join(root, "testing/storage-browser-runner.ts");
  const dependencies = resolve(import.meta.dir, "../node_modules/playwright/index.mjs");
  const control = resolve(
    import.meta.dir,
    "../testing/process-recycling-browser-runner-control.ts",
  );
  writeFileSync(
    suite,
    `
import {writeFileSync} from "node:fs";
import {chromium} from ${JSON.stringify(dependencies)};
import {closeBrowserResources} from ${JSON.stringify(control)};
// The launcher runs this suite once per engine; only the Chromium copy owns the probe files.
if (!process.argv.includes("chromium")) process.exit(0);
writeFileSync(process.env.PROBE + "/shm", process.env.WAFFLE_BROWSER_SHM_ROOT ?? "");
const contexts = new Set(), browsers = new Set();
const owner = {creation: chromium.launch({headless:true}), stopped:false}; browsers.add(owner);
let cleaning;
const cleanup = () => cleaning ??= closeBrowserResources(contexts, browsers, ${contextClosureMs});
// \`cleaned\` records what the bounded closure reported, so a skipped closure cannot pass as one.
process.once("SIGTERM", () => { void cleanup().then((errors) => errors.map(String), (error) => [String(error)]).then((errors) => {writeFileSync(process.env.PROBE + "/cleaned", JSON.stringify(errors)); process.exit(1);}); });
const browser = await owner.creation;
const context = {creation: browser.newContext(), stopped:false}; contexts.add(context);
await (await context.creation).newPage();
writeFileSync(process.env.PROBE + "/launched", String(process.pid));
await Bun.sleep(${readyDelayMs});
writeFileSync(process.env.PROBE + "/ready", String(process.pid));
setInterval(() => {}, 1000);
`,
  );
  // The supervisor's scratch lands under this test's root. The launcher is an owned command,
  // so teardown retires every process it started, in any group, before that root is removed.
  const stop = new AbortController();
  const launcher = startOwned([process.execPath, "scripts/test-browser.ts"], {
    cwd: root,
    env: {
      ...process.env,
      PROBE: root,
      STORAGE_SCRATCH_ROOT: join(root, "supervisor"),
      PROCESS_SCRATCH_ROOT: undefined,
    },
    output: "pipe",
    signal: stop.signal,
    timeoutMs: launcherLimitMs,
  });
  const retired = launcher.result.then(
    (result) => ({ result }),
    (error: unknown) => ({ error }),
  );
  try {
    await waitForPidFile(join(root, "launched"), 15_000);
    const suitePid = await waitForPidFile(join(root, "ready"), readyWithinMs);
    const browser = readdirSync("/proc")
      .map(Number)
      .filter(Number.isFinite)
      .find((pid) => parentAndGroup(pid)?.parent === suitePid);
    if (!browser) throw Error("missing owned Chromium child");
    const group = parentAndGroup(browser)!.group;
    signal(-group, "SIGSTOP");
    if (forced) signal(suitePid, "SIGKILL");
    signal(launcher.pid, "SIGTERM");
    const code = await launcher.exited;
    // Taken before the owner retires what is left: the launcher's own supervisor reaps Chromium.
    const survivors = readdirSync("/proc")
      .map(Number)
      .filter(Number.isFinite)
      .filter((pid) => {
        const info = parentAndGroup(pid);
        return info !== undefined && info.group === group && info.state !== "Z";
      });
    const outcome = await retired;
    if ("error" in outcome) throw outcome.error;
    if (outcome.result.timedOut) throw Error(`launcher outlived its ${launcherLimitMs} ms limit`);
    expect(code).not.toBe(0);
    // Order, not elapsed time. A live suite writes `cleaned` from its own SIGTERM cleanup, after
    // its bounded context closure timed out on the stopped Chromium, and the launcher returns
    // only after that. A killed suite runs no cleanup, and its supervisor reaps it without
    // waiting out its cleanup grace.
    const cleaned = join(root, "cleaned");
    if (forced) expect(existsSync(cleaned)).toBe(false);
    else expect(JSON.parse(readFileSync(cleaned, "utf8"))).toContain(closureTimedOut);
    expect(outcome.result.stderr).not.toContain(graceExpired);
    expect(survivors).toEqual([]);
  } finally {
    stop.abort();
    const outcome = await retired;
    if ("error" in outcome) {
      console.error(`Retained real Chromium scratch: ${root}`, outcome.error);
    } else {
      const shm = existsSync(join(root, "shm")) ? readFileSync(join(root, "shm"), "utf8") : "";
      if (shm.startsWith("/dev/shm/wb-")) rmSync(shm, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  }
}

for (const forced of [false, true])
  realTest(
    `stopped real Chromium cleanup ${forced ? "survives killed owner" : "waits for bounded context closure"}`,
    () => stoppedChromiumCleanup({ forced }),
    testCap(1, launcherLimitMs),
  );

realTest(
  "teardown retires the launcher's whole tree when readiness never arrives",
  async () => {
    let root = "";
    const failure = await stoppedChromiumCleanup({
      forced: false,
      readyDelayMs: 600_000,
      readyWithinMs: 500,
      onRoot: (owned) => (root = owned),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(String(failure)).toContain("no process id in");
    // Chromium, its suite and the supervisor sit outside the launcher's process group.
    expect(holdersOf(root)).toEqual([]);
    expect(existsSync(root)).toBe(false);
  },
  testCap(1, launcherLimitMs),
);
