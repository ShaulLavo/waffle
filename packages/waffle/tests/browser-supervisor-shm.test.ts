import { expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  SCANS,
  SHM_ROOT,
  type Received,
  type ShmHost,
  pidNamespace,
  reclaimOrphanedShm,
  startTimeOf,
} from "../scripts/browser-shm.ts";
import { readPidFile } from "./pid-file.ts";
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.ts";

// A case runs up to three supervisors, one after another.
setDefaultTimeout(testCap(3));

interface FakeProcess {
  readonly pid: number;
  readonly start: bigint;
  readonly uid?: number;
  readonly received?: Received;
}

const me = 1000;
const namespace = "4026531836";
/** A creator that is gone: no process with this pid and start time exists. */
const orphan = `wb-${namespace}-41-500-AbC123`;

/** Each `pids()` call returns the next scan's processes; the last scan repeats. */
function fakeHost(
  entries: Record<string, { directory?: boolean; uid?: number }>,
  scans: readonly (readonly FakeProcess[])[],
): ShmHost & { removed: string[] } {
  const removed: string[] = [];
  const all = new Map(scans.flat().map((each) => [each.pid, each]));
  let scan = 0;
  return {
    uid: me,
    namespace,
    removed,
    names: () => Object.keys(entries),
    entry: (name) => ({
      directory: entries[name]!.directory ?? true,
      uid: entries[name]!.uid ?? me,
    }),
    pids: () => scans[Math.min(scan++, scans.length - 1)]!.map(({ pid }) => pid),
    startTime: (pid) => all.get(pid)?.start,
    owner: (pid) => all.get(pid)?.uid ?? me,
    received: (pid) => all.get(pid)?.received ?? { root: undefined },
    remove: (name) => removed.push(name),
  };
}

const holder = (pid: number, start: bigint, name = orphan): FakeProcess => ({
  pid,
  start,
  received: { root: `${SHM_ROOT}/${name}` },
});

test("an orphan no process uses is reclaimed; a live creator's directory is not", () => {
  const live = `wb-${namespace}-7-300-ZZZZZZ`;
  const host = fakeHost({ [orphan]: {}, [live]: {} }, [[{ pid: 7, start: 300n }]]);
  expect(reclaimOrphanedShm(host)).toEqual([orphan]);
  expect(host.removed).toEqual([orphan]);
});

test("a process that received the directory keeps it", () => {
  const host = fakeHost({ [orphan]: {} }, [[holder(90, 900n)]]);
  expect(reclaimOrphanedShm(host)).toEqual([]);
});

test("an unreadable process of ours started after the creator keeps the directory", () => {
  // As a non-dumpable suite's /proc/<pid>/environ reads EACCES.
  const newer = fakeHost({ [orphan]: {} }, [[{ pid: 90, start: 900n, received: "unreadable" }]]);
  expect(reclaimOrphanedShm(newer)).toEqual([]);
  const older = fakeHost({ [orphan]: {} }, [[{ pid: 90, start: 100n, received: "unreadable" }]]);
  expect(reclaimOrphanedShm(older)).toEqual([orphan]);
  const otherUser = fakeHost({ [orphan]: {} }, [
    [{ pid: 90, start: 900n, uid: 0, received: "unreadable" }],
  ]);
  expect(reclaimOrphanedShm(otherUser)).toEqual([orphan]);
});

test("a holder started while the scan ran is read on the next scan", () => {
  // The listed parent exits before its environment is read; its child is not in the first list.
  const parent: FakeProcess = { pid: 90, start: 900n, received: "gone" };
  const host = fakeHost({ [orphan]: {} }, [[parent], [holder(91, 901n)]]);
  expect(reclaimOrphanedShm(host)).toEqual([]);
});

test("scans that never settle reclaim nothing", () => {
  const churn = Array.from({ length: SCANS + 1 }, (_, index) => [
    { pid: 100 + index, start: 1000n },
  ]);
  expect(reclaimOrphanedShm(fakeHost({ [orphan]: {} }, churn))).toEqual([]);
});

test("only our well-formed directories from this PID namespace are candidates", () => {
  const host = fakeHost(
    {
      [`wb-${namespace}-41-500-not-a-mkdtemp-suffix`]: {},
      [`wb-${namespace}-41-500-AbC12`]: {},
      [`wb-${namespace}-41-500-AbC1234`]: {},
      [`wb-${namespace}-41-500-AbC12!`]: {},
      [`wb-${namespace}-41-500-file00`]: { directory: false },
      [`wb-${namespace}-41-500-other0`]: { uid: 0 },
      // Created in another PID namespace, whose creators and users this one cannot see.
      "wb-4026531999-41-500-AbC123": {},
      "wb-41-500-AbC123": {},
      "wb-AbC123": {},
    },
    [[]],
  );
  expect(reclaimOrphanedShm(host)).toEqual([]);
});

// Real processes, real /dev/shm.

const linuxTest = process.platform === "linux" ? test : test.skip;
const supervisorScript = resolve(import.meta.dir, "../scripts/browser-supervisor.ts");

/** Reports its shared scratch, pid and start time, then stalls until killed or told to stop. */
function stallingSuite(options: { nonDumpable?: boolean; receiptDelayMs?: number } = {}) {
  return `
import { readFileSync, writeFileSync } from "node:fs";
${
  options.nonDumpable
    ? `import { dlopen, FFIType } from "bun:ffi";
const libc = dlopen("libc.so.6", { prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 } });
// PR_SET_DUMPABLE 0: this user can no longer read /proc/<pid>/environ.
if (libc.symbols.prctl(4, 0, 0, 0, 0) !== 0) throw Error("prctl failed");`
    : ""
}
process.once("SIGTERM", () => process.exit(1));
setInterval(() => {}, 1000);
writeFileSync(process.env.PROBE + "/shm", process.env.WAFFLE_BROWSER_SHM_ROOT ?? "");
const stat = readFileSync("/proc/self/stat", "utf8");
writeFileSync(process.env.PROBE + "/start", stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
await Bun.sleep(${options.receiptDelayMs ?? 0});
writeFileSync(process.env.PROBE + "/suite", String(process.pid));
`;
}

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

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + CHILD_LIMIT_MS;
  while (!done()) {
    if (Date.now() >= deadline) throw Error(`${what} within ${CHILD_LIMIT_MS} ms`);
    await Bun.sleep(10);
  }
}

/** Resolves with the exit code, or undefined if the process outlives the child limit. */
function exitedWithin(child: Bun.Subprocess): Promise<number | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<undefined>((settle) => {
    timer = setTimeout(settle, CHILD_LIMIT_MS, undefined);
  });
  return Promise.race([child.exited, limit]).finally(() => clearTimeout(timer));
}

function probeFile(run: Run, file: string): string | undefined {
  const path = join(run.probe, file);
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/**
 * Every supervisor a case starts, and what its suite reported. Teardown first stops each live
 * supervisor with SIGTERM, its own cleanup path, so a suite whose receipt never arrived is still
 * retired by its owner; then it kills any suite that outlived that, by pid and start time, and
 * removes the shared scratch the suites reported.
 */
function owned() {
  const root = mkdtempSync(join(tmpdir(), "wss-"));
  const runs: Run[] = [];
  const supervise = (suite: string): Run => {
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
    const run = { probe, supervisor };
    runs.push(run);
    return run;
  };
  return {
    supervise,
    /** Waits for the suite's receipt: its pid, written last. */
    async started(run: Run): Promise<{ shm: string; suite: number }> {
      await until(() => readPidFile(join(run.probe, "suite")) !== undefined, "no suite receipt");
      return { shm: probeFile(run, "shm")!, suite: readPidFile(join(run.probe, "suite"))! };
    },
    /** A supervisor whose suite exits at once: its startup is what reclaims orphans. */
    async quick(): Promise<void> {
      const { supervisor } = supervise("");
      const code = await exitedWithin(supervisor);
      if (code === undefined) throw Error(`quick supervisor outlived ${CHILD_LIMIT_MS} ms`);
      expect(code).toBe(0);
    },
    async teardown(): Promise<void> {
      for (const { supervisor } of runs)
        if (supervisor.exitCode === null && supervisor.signalCode === null)
          signal(supervisor.pid, "SIGTERM");
      for (const { supervisor } of runs)
        if ((await exitedWithin(supervisor)) === undefined) signal(supervisor.pid, "SIGKILL");
      await Promise.all(runs.map(({ supervisor }) => supervisor.exited));
      for (const run of runs) await retireSuite(run);
      for (const run of runs) {
        const shm = probeFile(run, "shm");
        if (shm?.startsWith(`${SHM_ROOT}/wb-`)) rmSync(shm, { recursive: true, force: true });
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Kills a suite its supervisor did not retire, only while its pid still names that process. */
async function retireSuite(run: Run): Promise<void> {
  const start = probeFile(run, "start");
  const pid = Number(probeFile(run, "suite") ?? "");
  if (start === undefined || !Number.isSafeInteger(pid) || pid <= 1) return;
  if (startTimeOf(pid) !== BigInt(start)) return;
  signal(pid, "SIGKILL");
  await until(() => !alive(pid), `suite ${pid} outlived SIGKILL`);
}

// On the shared /proc, another lane's newer non-dumpable process rightly keeps an orphan, so these
// cases assert only what reclaim must never do. Reclaim itself is proven in a private namespace.

for (const nonDumpable of [false, true])
  linuxTest(
    `a killed supervisor's shared scratch stays while its ${nonDumpable ? "non-dumpable " : ""}suite runs`,
    async () => {
      const run = owned();
      try {
        const killed = run.supervise(stallingSuite({ nonDumpable }));
        const { shm, suite } = await run.started(killed);
        signal(killed.supervisor.pid, "SIGKILL");
        await killed.supervisor.exited;
        await run.quick();
        expect(existsSync(shm)).toBe(true);
        expect(alive(suite)).toBe(true);
      } finally {
        await run.teardown();
      }
    },
  );

linuxTest("a running supervisor keeps its shared scratch while another starts", async () => {
  const run = owned();
  try {
    const running = run.supervise(stallingSuite());
    const { shm } = await run.started(running);
    await run.quick();
    expect(existsSync(shm)).toBe(true);
    // Its own SIGTERM path still removes it.
    signal(running.supervisor.pid, "SIGTERM");
    await running.supervisor.exited;
    expect(existsSync(shm)).toBe(false);
  } finally {
    await run.teardown();
  }
});

linuxTest("reclaim leaves malformed names, regular files and symlinks alone", async () => {
  const run = owned();
  // pid 999999999 is above any pid_max, so each name's creator is gone.
  const creator = `wb-${pidNamespace()}-999999999-0`;
  const names = {
    malformed: `${creator}-not-a-mkdtemp-suffix`,
    file: `${creator}-${randomSuffix()}`,
    symlink: `${creator}-${randomSuffix()}`,
  };
  const target = mkdtempSync(join(tmpdir(), "wss-target-"));
  try {
    mkdirSync(join(SHM_ROOT, names.malformed));
    writeFileSync(join(SHM_ROOT, names.malformed, "marker"), "");
    writeFileSync(join(SHM_ROOT, names.file), "");
    writeFileSync(join(target, "marker"), "");
    symlinkSync(target, join(SHM_ROOT, names.symlink));
    await run.quick();
    expect(existsSync(join(SHM_ROOT, names.malformed, "marker"))).toBe(true);
    expect(existsSync(join(SHM_ROOT, names.file))).toBe(true);
    expect(existsSync(join(SHM_ROOT, names.symlink))).toBe(true);
    expect(existsSync(join(target, "marker"))).toBe(true);
  } finally {
    rmSync(join(SHM_ROOT, names.malformed), { recursive: true, force: true });
    rmSync(join(SHM_ROOT, names.file), { force: true });
    rmSync(join(SHM_ROOT, names.symlink), { force: true });
    rmSync(target, { recursive: true, force: true });
    await run.teardown();
  }
});

linuxTest("teardown retires a suite whose receipt never arrived, with its scratch", async () => {
  const run = owned();
  let shm: string | undefined;
  let probe: string | undefined;
  try {
    const late = run.supervise(stallingSuite({ receiptDelayMs: 600_000 }));
    probe = late.probe;
    await until(() => probeFile(late, "start") !== undefined, "suite never started");
    shm = probeFile(late, "shm");
  } finally {
    await run.teardown();
  }
  expect(shm?.startsWith(`${SHM_ROOT}/wb-`)).toBe(true);
  expect(existsSync(shm!)).toBe(false);
  expect(carrying(`PROBE=${probe}`)).toEqual([]);
});

/** This user's readable processes whose environment holds `entry`. */
function carrying(entry: string): number[] {
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/environ`, "latin1").split("\0").includes(entry);
      } catch {
        return false;
      }
    });
}

function randomSuffix(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 6);
}

const userNamespaces =
  process.platform === "linux" &&
  Bun.spawnSync(["unshare", "-Urpf", "--mount-proc", "true"]).exitCode === 0;

test.if(userNamespaces)(
  "in a private PID namespace, a killed supervisor's scratch stays while its suite runs and is reclaimed after",
  async () => {
    const probe = mkdtempSync(join(tmpdir(), "wss-ns-"));
    // --kill-child: if this test stops the scenario, its namespace's init dies and takes the rest.
    const scenario = Bun.spawn(
      [
        "unshare",
        "-Urpf",
        "--mount-proc",
        "--kill-child",
        process.execPath,
        resolve(import.meta.dir, "fixtures/shm-reclaim-scenario.ts"),
      ],
      {
        env: { ...process.env, PROBE: probe, SCENARIO_LIMIT_MS: String(CHILD_LIMIT_MS) },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    try {
      const [code, output, errors] = await Promise.all([
        exitedWithin(scenario),
        new Response(scenario.stdout).text(),
        new Response(scenario.stderr).text(),
      ]);
      expect({ code, errors }).toEqual({ code: 0, errors: "" });
      const outcome = JSON.parse(output);
      expect(outcome.keptWhileSuiteRuns).toBe(true);
      expect(outcome.reclaimedAfter).toBe(true);
    } finally {
      signal(scenario.pid, "SIGKILL");
      await scenario.exited;
      const shm = existsSync(join(probe, "shm")) ? readFileSync(join(probe, "shm"), "utf8") : "";
      if (shm.startsWith(`${SHM_ROOT}/wb-`)) rmSync(shm, { recursive: true, force: true });
      rmSync(probe, { recursive: true, force: true });
    }
  },
  testCap(4),
);
