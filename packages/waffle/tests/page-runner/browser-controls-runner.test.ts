import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runner = join(import.meta.dir, "browser-controls-runner.ts");

/**
 * Hang caps, not speed checks: each test starts two or three Bun processes, and a loaded host can
 * take many seconds to do so. A child that outlives its cap is killed, and the test then fails on
 * the outcome it checks.
 */
const childCapMs = 30_000;
setDefaultTimeout(120_000);

/**
 * Every child's environment. The stall checkpoint and the supervisor's suite deadline are set
 * only by the tests that want them, never inherited from whoever runs the suite.
 */
function testEnv(extra: Record<string, string | undefined> = {}) {
  return {
    ...process.env,
    BROWSER_CONTROLS_STALL: undefined,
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
          "65000",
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

test("browser controls retain default results after removing owned scratch", async () => {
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

test("browser controls retain the process failure and original top-level exception", async () => {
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

test.skipIf(process.platform !== "linux")(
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
);

const fixture = join(import.meta.dir, "browser-controls-process-fixture.ts");

/** The control process's pid once it has recorded its stall checkpoint. */
function recordedStall(resultPath: string): number | undefined {
  try {
    const pid = Number(readFileSync(`${resultPath}.controls.json.stalled-pid`, "utf8"));
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function isStopped(pid: number): boolean {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0] === "T";
  } catch {
    return false;
  }
}

/** Sends `signal`; a control that has already gone was reaped by its supervisor, not lost. */
function signalControl(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
  }
}

/**
 * Owns one control-process stall: holds the control at its checkpoint for `ms`, as a loaded host
 * would stall it, then resumes it. `dispose` runs on every exit path before the test stops its
 * own child, and kills a control still stopped there, which would ignore SIGTERM. Linux only: it
 * reads procfs. Without a stall it does nothing.
 */
function ownStall(resultPath: string, ms: number) {
  let disposed = false;
  const hold = async () => {
    if (ms <= 0) return;
    const start = performance.now();
    let pid = recordedStall(resultPath);
    while (pid === undefined || !isStopped(pid)) {
      if (disposed) return;
      if (performance.now() - start > childCapMs) throw new Error("Control process never stalled");
      await Bun.sleep(5);
      pid = recordedStall(resultPath);
    }
    await Bun.sleep(ms);
    signalControl(pid, "SIGCONT");
  };
  const held = hold();
  held.catch(() => {});
  return {
    held,
    dispose() {
      disposed = true;
      const pid = recordedStall(resultPath);
      if (pid !== undefined && isStopped(pid)) signalControl(pid, "SIGKILL");
    },
  };
}

function stallEnv(stallMs: number): Record<string, string> {
  return stallMs > 0 ? { BROWSER_CONTROLS_STALL: "1" } : {};
}

async function synthetic(root: string, mode: string, stallMs = 0) {
  const resultPath = join(root, "result.json");
  const child = Bun.spawn([process.execPath, fixture, "supervise", mode, resultPath], {
    env: testEnv({
      ...(mode === "native-diagnostics" ? { DEBUG: "pw:protocol", DEBUG_COLORS: "1" } : {}),
      ...stallEnv(stallMs),
    }),
    timeout: childCapMs,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stall = ownStall(resultPath, stallMs);
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      stall.held,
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
    stall.dispose();
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
}

test("native capture bounds browser output and keeps launcher and control diagnostics", async () => {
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
      expect(stderr).toContain("CONTROL_TOP_LEVEL");
      expect(stderr).toContain("ORIGINAL_CAUSE");
    }
    if (mode === "cleanup") {
      expect(stderr).toContain("TypeError: CONTROL_PRIMARY");
      expect(stderr).toContain("RangeError: CONTROL_CLEANUP");
    }
    if (mode === "unhandled") {
      expect(stderr).toContain("CONTROL_UNHANDLED");
      expect(stderr).toContain("UNHANDLED_CAUSE");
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
  test(`passing control verdicts do not hide ${mode} process outcome`, () =>
    assertProcessOutcome(mode, expected));
}

// A loaded host can stall the control process for seconds; its outcome must still be reported.
test.skipIf(process.platform !== "linux")(
  "a control process stalled past four seconds still reports its passing outcome",
  () =>
    temporary(async (root) => {
      const { code, summary } = await synthetic(root, "pass", 5_000);
      expect(code).toBe(0);
      expect(summary.process).toEqual({ kind: "exited", exitCode: 0, signalCode: null });
      expect(summary.controls).toEqual([{ engine: "synthetic", control: "pass", status: "pass" }]);
    }),
);

test("failed control verdict and its original error remain blocking", async () => {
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

test("a process spawn exception retains its original identity and a final report", async () => {
  await temporary(async (root) => {
    const resultPath = join(root, "result.json");
    const child = Bun.spawn([process.execPath, fixture, "supervise", "spawn-failure", resultPath], {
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
      expect(code).toBe(1);
      const summary = await Bun.file(resultPath).json();
      expect(summary.controls).toEqual([]);
      expect(summary.exitCode).toBe(1);
      expect(summary.process).toEqual({ kind: "not-started" });
      expect(summary.supervisorError).toContain("ENOENT");
      expect(stderr).toContain("ENOENT");
      expect(stdout).toContain('"browserControls":');
    } finally {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  });
});

function expectStopped(pid: number): void {
  expect(() => process.kill(pid, 0)).toThrow();
}

/** The orphan-stderr control under the outer browser supervisor, stalled for `stallMs`. */
function orphanStderr(stallMs: number): Promise<void> {
  return temporary(async (root) => {
    const resultPath = join(root, "result.json");
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "../../scripts/browser-supervisor.ts"),
        "500",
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
          ...stallEnv(stallMs),
        }),
        timeout: childCapMs,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const stall = ownStall(resultPath, stallMs);
    try {
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        stall.held,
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
      stall.dispose();
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  });
}

test.skipIf(process.platform !== "linux")(
  "a descendant-held stderr pipe cannot block final results and outer cleanup",
  () => orphanStderr(0),
);

// The outer supervisor's own deadline is not the test's: a stall must not turn the orphan's
// pipe outcome into a supervisor stop.
test.skipIf(process.platform !== "linux")(
  "a stalled control under the outer supervisor still reports its descendant-held stderr pipe",
  () => orphanStderr(5_000),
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

test("split control phases retain separate preparation and engine evidence", () =>
  temporary((root) => phaseEvidence(root, false)));

test("leading prepared flags keep each engine report and sidecars separate", () =>
  temporary((root) => phaseEvidence(root, true)));

for (const signal of ["SIGINT", "SIGTERM"])
  test(`retained control results cannot turn forwarded ${signal} into a negative pass`, async () => {
    await temporary(async (root) => {
      const resultPath = join(root, "interrupted.json");
      const mode = `interrupted-${signal}`;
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
      } finally {
        if (child.exitCode === null) child.kill();
        await child.exited;
      }
    });
  });
