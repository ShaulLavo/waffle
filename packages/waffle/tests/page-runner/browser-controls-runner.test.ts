import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testCap } from "../subprocess-caps.ts";
import { type StallSession, stalledTest } from "./browser-controls-stall.js";

const runner = join(import.meta.dir, "browser-controls-runner.ts");

/**
 * Hang caps, not speed checks: each child is a Bun process that starts Bun processes of its own,
 * and a loaded host can take many seconds to start them. A child that outlives its cap is killed,
 * and the test then fails on the outcome it checks. A test's cap covers every child it runs in turn.
 */
const childCapMs = 30_000;
/** The nested timeout fixture runs a stalled test and the test after it, each under its own cap. */
const nestedFixtureCapMs = childCapMs * 2;
setDefaultTimeout(testCap(1, childCapMs));

/** The outer browser supervisor's shutdown grace for the CI suite, and for the orphan control. */
const ciSupervisorGraceMs = 65_000;
const orphanSupervisorGraceMs = 500;
/** How long the supervisor waits for detached descendants after its suite exits. */
const supervisorReapMs = 5_000;
/**
 * The cap for a test whose child is the outer supervisor: Bun sends it SIGTERM at the child cap,
 * the supervisor gives its suite `graceMs` to write results and exit, then reaps descendants.
 */
const supervisedCap = (graceMs: number) => testCap(1, childCapMs + graceMs + supervisorReapMs);

/**
 * Every child's environment. The stall checkpoint and the supervisor's suite deadline are set
 * only by the tests that want them, never inherited from whoever runs the suite.
 *
 * Bun prints an error's source preview by reading and transpiling the file again at print time,
 * and prints the error without it when that fails. The preview is off so that every assertion on
 * an error reads the printer's own lines, never the fixture's source text. Color is off because an
 * inherited `FORCE_COLOR` wraps those lines in escapes even when stderr is a pipe.
 */
function testEnv(extra: Record<string, string | undefined> = {}) {
  return {
    ...process.env,
    BUN_DISABLE_SOURCE_CODE_PREVIEW: "1",
    FORCE_COLOR: "0",
    BROWSER_CONTROLS_STALL_FIFO: undefined,
    BROWSER_CONTROLS_STALL_LINGER_MS: undefined,
    WAFFLE_BROWSER_TIMEOUT: undefined,
    ...extra,
  };
}

async function invoke(root: string, args: string[], supervised = false, resultBase?: string) {
  const scratch = join(root, "scratch");
  await mkdir(scratch, { recursive: true });
  const command = [process.execPath, runner].concat(args);
  const child = Bun.spawn(
    supervised
      ? [
          process.execPath,
          join(import.meta.dir, "../../scripts/browser-supervisor.ts"),
          String(ciSupervisorGraceMs),
        ].concat(command)
      : command,
    {
      cwd: root,
      env: testEnv({
        STORAGE_SCRATCH_ROOT: scratch,
        BROWSER_CONTROLS_RESULT:
          resultBase ?? (supervised ? join(root, "ci-results.json") : undefined),
        WAFFLE_BROWSER_PARENT: undefined,
        PAGE_RUNNER_CONTROL_FILTER: "__no_browser_control__",
      }),
      timeout: childCapMs,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(await readdir(scratch)).toEqual([]);
    return { code, stdout, stderr };
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
}

async function temporary(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir(), "w-bc-test-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test.concurrent("browser controls retain default results after removing owned scratch", async () => {
  await temporary(async (root) => {
    const { code } = await invoke(root, ["chromium"]);
    expect(code).toBe(1);
    const files = await readdir(join(root, ".browser-controls"));
    const result = files.find((file) => file.endsWith(".json") && !file.endsWith(".controls.json"));
    expect(result).toBeDefined();
    const summary = await Bun.file(join(root, ".browser-controls", result ?? "missing")).json();
    expect(summary.controls).toEqual([]);
    expect(summary.process.exitCode).toBe(code);
  });
});

test.concurrent("browser controls retain the process failure and original top-level exception", async () => {
  await temporary(async (root) => {
    const resultPath = join(root, "result.json");
    const { code, stderr } = await invoke(root, ["unsupported", "--result", resultPath]);
    expect(code).toBe(1);
    const summary = await Bun.file(resultPath).json();
    expect(summary.controls).toEqual([]);
    expect(summary.process.exitCode).toBe(code);
    expect(summary.process.signalCode).toBeNull();
    expect(await Bun.file(summary.stderrPath).text()).toBe(stderr);
    expect(stderr).toContain("Unsupported control engine unsupported");
    expect(stderr).toContain("at engineControls");
  });
});

test.concurrent.skipIf(process.platform !== "linux")(
  "CI results survive the outer browser supervisor's scratch teardown",
  async () => {
    await temporary(async (root) => {
      const { code } = await invoke(root, ["chromium"], true);
      expect(code).toBe(1);
      const summary = await Bun.file(join(root, "ci-results.json")).json();
      expect(summary.controls).toEqual([]);
      expect(summary.process.exitCode).toBe(code);
      expect(await Bun.file(summary.stderrPath).exists()).toBe(true);
      expect(await readdir(join(root, "scratch"))).toEqual([]);
    });
  },
  supervisedCap(ciSupervisorGraceMs),
);

const fixture = join(import.meta.dir, "browser-controls-process-fixture.ts");

interface Stall {
  readonly session: StallSession;
  readonly ms: number;
}

async function synthetic(root: string, mode: string, stall?: Stall) {
  const resultPath = join(root, "result.json");
  const stallEnv = stall?.session.open(resultPath);
  const child = Bun.spawn([process.execPath, fixture, "supervise", mode, resultPath], {
    env: testEnv({
      ...(mode === "native-diagnostics" ? { DEBUG: "pw:protocol", DEBUG_COLORS: "1" } : {}),
      ...stallEnv,
    }),
    timeout: childCapMs,
    stdout: "pipe",
    stderr: "pipe",
  });
  stall?.session.track(child);
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      stall?.session.hold(resultPath, stall.ms, child.exited),
    ]);
    const summary = await Bun.file(resultPath).json();
    expect(summary.process.exitCode).toBe(mode === "forwarded-signal" ? 0 : code);
    expect(summary.exitCode).toBe(code);
    expect(summary.supervisorError).toBeNull();
    expect(summary.signals).toEqual(mode === "forwarded-signal" ? ["SIGTERM"] : []);
    expect(await Bun.file(summary.stderrPath).text()).toBe(stderr);
    expect(await Bun.file(`${resultPath}.controls.json`).json()).toEqual(summary.controls);
    expect(summary.controls).toHaveLength(1);
    return { code, stdout, stderr, summary };
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
}

test.concurrent("native capture bounds browser output and keeps launcher and control diagnostics", async () => {
  await temporary(async (root) => {
    const { code, stderr } = await synthetic(root, "native-diagnostics");
    expect(code).toBe(0);
    expect(Buffer.byteLength(stderr)).toBeLessThan(64 * 1024);
    expect(stderr).toContain("PROTOCOL_BEFORE_CAPTURE");
    expect(stderr).toContain("NATIVE_RETAINED");
    expect(stderr).not.toContain("NATIVE_OVER_LIMIT");
    expect(stderr).not.toContain("NATIVE_DROPPED");
    expect(stderr.match(/native stdout\/stderr truncated/g)).toHaveLength(1);
    expect(stderr).toContain("<process did exit: exitCode=0, signal=null>");
    expect(stderr).toContain("NON_NATIVE_FAILURE");
    expect(stderr).not.toContain("BROWSER_LOGGING_RESTORED");
  });
});

async function assertProcessOutcome(mode: string, expected: number): Promise<void> {
  await temporary(async (root) => {
    const { code, stdout, stderr, summary } = await synthetic(root, mode);
    expect(code).toBe(expected);
    expect(summary.controls).toEqual([{ engine: "synthetic", control: mode, status: "pass" }]);
    if (mode === "top-level") {
      expect(stderr).toMatch(/^error: CONTROL_TOP_LEVEL$/m);
      expect(stderr).toMatch(/^error: ORIGINAL_CAUSE$/m);
    }
    if (mode === "cleanup") {
      expect(stderr).toContain("TypeError: CONTROL_PRIMARY");
      expect(stderr).toContain("RangeError: CONTROL_CLEANUP");
    }
    if (mode === "unhandled") {
      expect(stderr).toMatch(/^error: CONTROL_UNHANDLED$/m);
      expect(stderr).toMatch(/^error: UNHANDLED_CAUSE$/m);
      expect(stdout).toContain("CONTROL_EXIT_EVENT_");
    }
    if (mode === "signal") expect(summary.process.signalCode).toBe("SIGTERM");
    if (mode === "forwarded-signal") expect(stderr).toContain("CONTROL_SIGNAL_FORWARDED");
  });
}

for (const [mode, expected] of [
  ["pass", 0],
  ["inherited", 23],
  ["top-level", 1],
  ["cleanup", 1],
  ["unhandled", 1],
  ["abrupt", 17],
  ["signal", 143],
  ["forwarded-signal", 1],
] as const) {
  test.concurrent(`passing control verdicts do not hide ${mode} process outcome`, () =>
    assertProcessOutcome(mode, expected));
}

// A loaded host can stall the control process for seconds; its outcome must still be reported.
test.serial(
  "a control process stalled past four seconds still reports its passing outcome",
  stalledTest(childCapMs, (session) =>
    temporary(async (root) => {
      const { code, summary } = await synthetic(root, "pass", { session, ms: 5_000 });
      expect(code).toBe(0);
      expect(summary.process).toEqual({ kind: "exited", exitCode: 0, signalCode: null });
      expect(summary.controls).toEqual([{ engine: "synthetic", control: "pass", status: "pass" }]);
    }),
  ),
);

/** Runs the nested timeout fixture: a stalled test Bun times out, then the test after it. */
async function timedOutStall(startDelayMs: number): Promise<unknown> {
  let nextTest: unknown;
  await temporary(async (root) => {
    const child = Bun.spawn(
      [process.execPath, "test", "./browser-controls-stall-timeout-fixture.ts"],
      {
        cwd: import.meta.dir,
        env: testEnv({
          STALL_TIMEOUT_DIRECTORY: root,
          STALL_TIMEOUT_START_DELAY_MS: String(startDelayMs),
        }),
        timeout: nestedFixtureCapMs,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const output = stdout + stderr;
    expect(code).toBe(1);
    expect(output).toContain("(fail) a stalled test that Bun times out");
    expect(output).toMatch(/^ 1 pass\n 1 fail\n/m);
    expect(output).not.toContain("Unhandled error");
    nextTest = await Bun.file(join(root, "next-test.json")).json();
  });
  return nextTest;
}

// Bun timing out a stalled test reaps its control before the next test starts.
test.skipIf(process.platform !== "linux")(
  "a timed-out stall test releases and reaps its control before the next test",
  async () => {
    expect(await timedOutStall(0)).toEqual({
      stalled: true,
      atStart: { controlRunning: false, openStallWriters: 0 },
      lateStall: true,
      openStallWriters: 0,
    });
  },
  testCap(1, nestedFixtureCapMs),
);

// A test timed out before it opens its stall must not open one during the next test.
test.skipIf(process.platform !== "linux")(
  "a stall test timed out before its stall never starts a control later",
  async () => {
    expect(await timedOutStall(1_700)).toEqual({
      stalled: false,
      atStart: { controlRunning: false, openStallWriters: 0 },
      lateStall: false,
      openStallWriters: 0,
    });
  },
  testCap(1, nestedFixtureCapMs),
);

test.concurrent("failed control verdict and its original error remain blocking", async () => {
  await temporary(async (root) => {
    const { code, summary } = await synthetic(root, "verdict-failure");
    expect(code).toBe(1);
    expect(summary.controls).toEqual([
      {
        engine: "synthetic",
        control: "verdict-failure",
        status: "fail",
        error: "TypeError: CONTROL_ASSERTION",
      },
    ]);
  });
});

/** Runs the supervising fixture once for `mode`, joins it, and returns its exit and output. */
async function superviseOnce(mode: string, resultPath: string) {
  const child = Bun.spawn([process.execPath, fixture, "supervise", mode, resultPath], {
    env: testEnv(),
    timeout: childCapMs,
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
}

test.concurrent("a process spawn exception retains its original identity and a final report", async () => {
  await temporary(async (root) => {
    const resultPath = join(root, "result.json");
    const { code, stdout, stderr } = await superviseOnce("spawn-failure", resultPath);
    expect(code).toBe(1);
    const summary = await Bun.file(resultPath).json();
    expect(summary.controls).toEqual([]);
    expect(summary.exitCode).toBe(1);
    expect(summary.process).toEqual({ kind: "not-started" });
    expect(summary.supervisorError).toContain("ENOENT");
    expect(stderr).toContain("ENOENT");
    expect(stdout).toContain('"browserControls":');
  });
});

function expectStopped(pid: number): void {
  expect(() => process.kill(pid, 0)).toThrow();
}

/** The orphan-stderr control under the outer browser supervisor, optionally stalled. */
function orphanStderr(stall?: Stall): Promise<void> {
  return temporary(async (root) => {
    const resultPath = join(root, "result.json");
    const stallEnv = stall?.session.open(resultPath);
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "../../scripts/browser-supervisor.ts"),
        String(orphanSupervisorGraceMs),
        process.execPath,
        fixture,
        "supervise",
        "orphan-stderr",
        resultPath,
      ],
      {
        env: testEnv({
          WAFFLE_BROWSER_PARENT: String(process.pid),
          STORAGE_SCRATCH_ROOT: root,
          ...stallEnv,
        }),
        timeout: childCapMs,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    stall?.session.track(child);
    try {
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        stall?.session.hold(resultPath, stall.ms, child.exited),
      ]);
      expect(code).toBe(1);
      const summary = await Bun.file(resultPath).json();
      expect(summary.process).toEqual({ kind: "exited", exitCode: 23, signalCode: null });
      expect(summary.exitCode).toBe(1);
      expect(summary.controls).toEqual([
        { engine: "synthetic", control: "orphan-stderr", status: "pass" },
      ]);
      expect(summary.supervisorError).toContain("stderr did not close");
      expect(stdout).toContain('"browserControls":');
      expect(stderr).toContain("CONTROL_ORPHAN_EXIT_23");
      expect(await Bun.file(summary.stderrPath).text()).toBe("CONTROL_ORPHAN_EXIT_23\n");
      const descendant = Number(await Bun.file(`${resultPath}.controls.json.orphan-pid`).text());
      expect(Number.isSafeInteger(descendant) && descendant > 0).toBe(true);
      expectStopped(descendant);
      expect((await readdir(root)).some((name) => name.startsWith("wb-"))).toBe(false);
    } finally {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  });
}

test.concurrent.skipIf(process.platform !== "linux")(
  "a descendant-held stderr pipe cannot block final results and outer cleanup",
  () => orphanStderr(),
  supervisedCap(orphanSupervisorGraceMs),
);

// The outer supervisor's own deadline is not the test's: a stall must not turn the orphan's
// pipe outcome into a supervisor stop.
test.serial.skipIf(process.platform !== "linux")(
  "a stalled control under the outer supervisor still reports its descendant-held stderr pipe",
  stalledTest(childCapMs, (session) => orphanStderr({ session, ms: 5_000 })),
  supervisedCap(orphanSupervisorGraceMs),
);

test("one-time control preparation remains a successful reported process", async () => {
  await temporary(async (root) => {
    const resultPath = join(root, "prepare.json");
    const { code, stderr } = await invoke(root, ["--prepare", "--result", resultPath]);
    expect(code, stderr).toBe(0);
    expect(await Bun.file(resultPath).json()).toMatchObject({
      controls: [],
      exitCode: 0,
      process: { kind: "exited", exitCode: 0, signalCode: null },
    });
  });
});

test("prepared control engines do not admit the dispatcher flag as an engine", async () => {
  await temporary(async (root) => {
    const resultPath = join(root, "prepared.json");
    const { code, stderr } = await invoke(root, ["chromium", "--prepared", "--result", resultPath]);
    expect(code).toBe(1);
    expect(stderr).not.toContain("Unsupported control engine");
    expect(await Bun.file(resultPath).json()).toMatchObject({ controls: [], exitCode: 1 });
  });
});

async function phaseEvidence(root: string, flagFirst: boolean): Promise<void> {
  const base = join(root, "ci-results.json");
  const retained = new Map<string, string>();
  for (const phase of ["prepare", "chromium", "webkit"]) {
    const engineArgs = flagFirst ? ["--prepared", phase] : [phase, "--prepared"];
    const args = phase === "prepare" ? ["--prepare"] : engineArgs;
    const { code, stderr } = await invoke(root, args, false, base);
    expect(code, stderr).toBe(phase === "prepare" ? 0 : 1);
    const path = `${base}.${phase}.json`;
    const summary = await Bun.file(path).json();
    expect(summary.process.exitCode).toBe(code);
    expect(await Bun.file(`${path}.controls.json`).json()).toEqual(summary.controls);
    expect(await Bun.file(summary.stderrPath).text()).toBe(stderr);
    for (const file of [path, `${path}.controls.json`, summary.stderrPath])
      retained.set(file, await Bun.file(file).text());
  }
  expect(await Bun.file(base).exists()).toBe(false);
  for (const [path, original] of retained) expect(await Bun.file(path).text()).toBe(original);
}

// Each runs the prepare, chromium and webkit phases in turn.
test(
  "split control phases retain separate preparation and engine evidence",
  () => temporary((root) => phaseEvidence(root, false)),
  testCap(3, childCapMs),
);

test(
  "leading prepared flags keep each engine report and sidecars separate",
  () => temporary((root) => phaseEvidence(root, true)),
  testCap(3, childCapMs),
);

for (const signal of ["SIGINT", "SIGTERM"])
  test.concurrent(`retained control results cannot turn forwarded ${signal} into a negative pass`, async () => {
    await temporary(async (root) => {
      const resultPath = join(root, "interrupted.json");
      const mode = `interrupted-${signal}`;
      const { code, stdout, stderr } = await superviseOnce(mode, resultPath);
      expect(code).toBe(1);
      const summary = await Bun.file(resultPath).json();
      expect(summary.signals).toEqual([signal]);
      expect(summary.process).toEqual({ kind: "exited", exitCode: 1, signalCode: null });
      expect(summary.supervisorError).toBeNull();
      expect(summary.controls).toEqual([
        {
          engine: "synthetic",
          control: mode,
          status: "fail",
          error: "Error: Browser controls interrupted",
        },
      ]);
      expect(await Bun.file(`${resultPath}.controls.json`).json()).toEqual(summary.controls);
      expect(await Bun.file(summary.stderrPath).text()).toBe(stderr);
      expect(stderr).toContain("Browser controls interrupted");
      expect(stdout).not.toContain('"control":"later"');
    });
  });
