import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { waitForPidFile } from "./pid-file.ts";
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.ts";

// Each case runs up to three supervisors, one after another.
setDefaultTimeout(testCap(3));

const linuxTest = process.platform === "linux" ? test : test.skip;
const supervisorScript = resolve(import.meta.dir, "../scripts/browser-supervisor.ts");

/** Reports its shared scratch, then stalls until killed or told to stop. */
const stallingSuite = `
import { writeFileSync } from "node:fs";
writeFileSync(process.env.PROBE + "/shm", process.env.WAFFLE_BROWSER_SHM_ROOT ?? "");
writeFileSync(process.env.PROBE + "/suite", String(process.pid));
process.once("SIGTERM", () => process.exit(1));
setInterval(() => {}, 1000);
`;

interface Run {
  readonly probe: string;
  readonly supervisor: Bun.Subprocess;
}

function signal(pid: number, kind: NodeJS.Signals): void {
  // pid 0, -1 and 1 would reach this test's own group, every process, or init.
  if (!Number.isSafeInteger(pid) || Math.abs(pid) <= 1) throw Error(`refusing to signal ${pid}`);
  try {
    process.kill(pid, kind);
  } catch {}
}

function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2)[0] !== "Z";
  } catch {
    return false;
  }
}

async function gone(pid: number): Promise<void> {
  const deadline = Date.now() + CHILD_LIMIT_MS;
  while (alive(pid)) {
    if (Date.now() >= deadline) throw Error(`process ${pid} outlived SIGKILL`);
    await Bun.sleep(10);
  }
}

function supervise(root: string, suite: string): Run {
  const probe = mkdtempSync(join(root, "probe-"));
  const script = join(probe, "suite.ts");
  writeFileSync(script, suite);
  const supervisor = Bun.spawn(
    [process.execPath, supervisorScript, "2000", process.execPath, script],
    {
      env: { ...process.env, PROBE: probe, STORAGE_SCRATCH_ROOT: join(root, "scratch") },
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  return { probe, supervisor };
}

/** A supervisor whose suite exits at once: its startup is what reclaims orphaned scratch. */
async function superviseQuickSuite(root: string): Promise<void> {
  const { supervisor } = supervise(root, "");
  expect(await supervisor.exited).toBe(0);
}

/** Tracks every process and shared directory a case starts, so teardown never depends on asserts. */
function owned() {
  const root = mkdtempSync(join(tmpdir(), "wss-"));
  const pids = new Set<number>();
  const shms = new Set<string>();
  return {
    root,
    async started(run: Run): Promise<{ shm: string; suite: number }> {
      pids.add(run.supervisor.pid);
      const suite = await waitForPidFile(join(run.probe, "suite"), CHILD_LIMIT_MS);
      pids.add(suite);
      const shm = readFileSync(join(run.probe, "shm"), "utf8");
      if (!shm.startsWith("/dev/shm/wb-")) throw Error(`unexpected shared scratch ${shm}`);
      shms.add(shm);
      return { shm, suite };
    },
    async teardown(): Promise<void> {
      for (const pid of pids) signal(pid, "SIGKILL");
      await Promise.all(Array.from(pids, gone));
      for (const shm of shms) rmSync(shm, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    },
  };
}

linuxTest(
  "a later supervisor reclaims the shared scratch of one killed with its suite",
  async () => {
    const run = owned();
    try {
      const killed = supervise(run.root, stallingSuite);
      const { shm, suite } = await run.started(killed);
      // As an owner's deadline does under load: SIGKILL, so the supervisor's finally never runs.
      signal(killed.supervisor.pid, "SIGKILL");
      signal(suite, "SIGKILL");
      await killed.supervisor.exited;
      await gone(suite);
      expect(existsSync(shm)).toBe(true);
      await superviseQuickSuite(run.root);
      expect(existsSync(shm)).toBe(false);
    } finally {
      await run.teardown();
    }
  },
);

linuxTest("a killed supervisor's shared scratch stays while its suite still runs", async () => {
  const run = owned();
  try {
    const killed = supervise(run.root, stallingSuite);
    const { shm, suite } = await run.started(killed);
    signal(killed.supervisor.pid, "SIGKILL");
    await killed.supervisor.exited;
    await superviseQuickSuite(run.root);
    expect(existsSync(shm)).toBe(true);
    signal(suite, "SIGKILL");
    await gone(suite);
    await superviseQuickSuite(run.root);
    expect(existsSync(shm)).toBe(false);
  } finally {
    await run.teardown();
  }
});

linuxTest("a running supervisor keeps its shared scratch while another starts", async () => {
  const run = owned();
  try {
    const running = supervise(run.root, stallingSuite);
    const { shm } = await run.started(running);
    await superviseQuickSuite(run.root);
    expect(existsSync(shm)).toBe(true);
    // Its own SIGTERM path still removes it.
    signal(running.supervisor.pid, "SIGTERM");
    await running.supervisor.exited;
    expect(existsSync(shm)).toBe(false);
  } finally {
    await run.teardown();
  }
});
