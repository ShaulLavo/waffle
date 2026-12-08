import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gitWasiPackageRoot, nativeGitBinary } from "../scripts/build-git-wasi.ts";
import { buildTestFixtures, type BuiltFixtures } from "./fixtures.ts";
import {
  MaintenanceMode,
  parseTrace2Launches,
  runNativePtyCommand,
  verifyScenarioAgainstOracle,
} from "./harness.ts";
import { ADDED_SCENARIOS, LOCAL_SCENARIOS } from "./scenarios.ts";

const stagedGitWasm = resolve(gitWasiPackageRoot, "dist/git.wasm");
const artifactsReady = existsSync(stagedGitWasm) && existsSync(nativeGitBinary);
const requireArtifacts = Boolean(process.env.GIT_WASI_CHECK_ARTIFACTS);

if (requireArtifacts && !artifactsReady) {
  throw new Error(
    `GIT_WASI_CHECK_ARTIFACTS is set but git-wasi artifacts are missing (staged=${existsSync(stagedGitWasm)}, native=${existsSync(nativeGitBinary)})`,
  );
}

const SCENARIO_TIMEOUT_MS = 120_000;

describe("trace2 subprocess PID correlation", () => {
  test("joins same-argv children by child_exit PID even when child event order differs from launch order", () => {
    const parentSid = "20261208T100000.000000Z-H00000000-P00000001";
    const childOneSid = `${parentSid}/20261208T100000.000100Z-H00000000-P0000000a`;
    const childTwoSid = `${parentSid}/20261208T100000.000200Z-H00000000-P00000014`;
    const argv = ["git", "maintenance", "run", "--auto", "--quiet", "--no-detach"];
    const jsonl = [
      { event: "child_start", sid: parentSid, child_id: 0, use_shell: false, argv },
      { event: "child_start", sid: parentSid, child_id: 1, use_shell: false, argv },
      // Child 2 (PID 0x14 = 20) emits events BEFORE Child 1 (PID 0x0a = 10).
      { event: "start", sid: childTwoSid, argv },
      { event: "cmd_name", sid: childTwoSid, name: "maintenance" },
      { event: "exit", sid: childTwoSid, code: 0 },
      { event: "start", sid: childOneSid, argv },
      { event: "cmd_name", sid: childOneSid, name: "maintenance" },
      { event: "exit", sid: childOneSid, code: 1 },
      { event: "child_exit", sid: parentSid, child_id: 1, pid: 20, code: 0 },
      { event: "child_exit", sid: parentSid, child_id: 0, pid: 10, code: 1 },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n");

    const launches = parseTrace2Launches(jsonl);
    expect(launches).toHaveLength(2);
    expect(launches[0]?.childId).toBe(0);
    expect(launches[0]?.childPid).toBe(10);
    expect(launches[0]?.childExitCode).toBe(1);
    expect(launches[0]?.childProcess?.sid).toBe(childOneSid);
    expect(launches[0]?.childProcess?.exitCode).toBe(1);

    expect(launches[1]?.childId).toBe(1);
    expect(launches[1]?.childPid).toBe(20);
    expect(launches[1]?.childExitCode).toBe(0);
    expect(launches[1]?.childProcess?.sid).toBe(childTwoSid);
    expect(launches[1]?.childProcess?.exitCode).toBe(0);
  });

  test("does not pair a same-argv child whose SID PID disagrees with child_exit.pid", () => {
    const parentSid = "20261208T100000.000000Z-H00000000-P00000001";
    const unrelatedChildSid = `${parentSid}/20261208T100000.000100Z-H00000000-P00000063`;
    const argv = ["git", "refs", "verify"];
    const jsonl = [
      { event: "child_start", sid: parentSid, child_id: 0, use_shell: false, argv },
      { event: "start", sid: unrelatedChildSid, argv },
      { event: "cmd_name", sid: unrelatedChildSid, name: "refs" },
      { event: "exit", sid: unrelatedChildSid, code: 0 },
      { event: "child_exit", sid: parentSid, child_id: 0, pid: 42, code: 0 },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n");

    const launches = parseTrace2Launches(jsonl);
    expect(launches).toHaveLength(1);
    expect(launches[0]?.childPid).toBe(42);
    expect(launches[0]?.childProcess).toBeUndefined();
  });
});

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function forceKillRecordedPid(pidFile: string): void {
  if (!existsSync(pidFile)) return;
  const parsed = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
  if (!Number.isInteger(parsed) || parsed <= 0) return;
  try {
    process.kill(parsed, "SIGKILL");
  } catch {
    // Already exited.
  }
}

describe("native PTY helper lifecycle", () => {
  test("escalates to SIGKILL for a same-group child ignoring SIGTERM after the leader exits on timeout", () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-pty-group-"));
    const childPidFile = join(scratch, "child.pid");
    try {
      const childScript =
        "import signal, sys, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); sys.stdout.write('READY\\n'); sys.stdout.flush(); time.sleep(60)";
      const leaderScript = [
        "import os, pathlib, subprocess, sys, time",
        `child = subprocess.Popen([sys.executable, '-c', ${JSON.stringify(childScript)}], stdout=subprocess.PIPE)`,
        "assert child.stdout is not None and child.stdout.readline() == b'READY\\n'",
        `tmp = pathlib.Path(${JSON.stringify(`${childPidFile}.tmp`)})`,
        "tmp.write_text(str(child.pid))",
        `os.replace(tmp, ${JSON.stringify(childPidFile)})`,
        "time.sleep(60)",
      ].join("\n");

      expect(() =>
        runNativePtyCommand(
          ["python3", "-c", leaderScript],
          scratch,
          { PATH: process.env.PATH ?? "/usr/bin:/bin" },
          1_500,
        ),
      ).toThrow(/timed out/);

      expect(existsSync(childPidFile)).toBe(true);
      const childPid = Number.parseInt(readFileSync(childPidFile, "utf8").trim(), 10);
      expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
      expect(isProcessAlive(childPid)).toBe(false);
    } finally {
      forceKillRecordedPid(childPidFile);
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("retires a surviving same-group child in finally even when the leader exits 0 first", () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-pty-group-clean-"));
    const childPidFile = join(scratch, "child.pid");
    try {
      const childScript =
        "import signal, sys, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); sys.stdout.write('READY\\n'); sys.stdout.flush(); time.sleep(60)";
      const leaderScript = [
        "import os, pathlib, subprocess, sys",
        `child = subprocess.Popen([sys.executable, '-c', ${JSON.stringify(childScript)}], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)`,
        "assert child.stdout is not None and child.stdout.readline() == b'READY\\n'",
        `tmp = pathlib.Path(${JSON.stringify(`${childPidFile}.tmp`)})`,
        "tmp.write_text(str(child.pid))",
        `os.replace(tmp, ${JSON.stringify(childPidFile)})`,
      ].join("\n");

      const output = runNativePtyCommand(
        ["python3", "-c", leaderScript],
        scratch,
        { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        5_000,
      );
      expect(output.exit).toBe(0);
      expect(existsSync(childPidFile)).toBe(true);
      const childPid = Number.parseInt(readFileSync(childPidFile, "utf8").trim(), 10);
      expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
      expect(isProcessAlive(childPid)).toBe(false);
    } finally {
      forceKillRecordedPid(childPidFile);
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!artifactsReady)("unmodified Git 2.56.0 local S3 verification", () => {
  let fixtures: BuiltFixtures;

  beforeAll(() => {
    fixtures = buildTestFixtures();
  });

  afterAll(() => {
    fixtures?.cleanup();
  });

  test("scenario inventory contains the exact 50 named local scenarios and 4 added scenarios", () => {
    expect(LOCAL_SCENARIOS).toHaveLength(50);
    expect(new Set(LOCAL_SCENARIOS.map((s) => s.name)).size).toBe(50);
    expect(ADDED_SCENARIOS).toHaveLength(4);
    expect(new Set(ADDED_SCENARIOS.map((s) => s.name)).size).toBe(4);
  });

  describe("50 named local scenarios (foreground auto-maintenance with trace2 verification)", () => {
    let totalMaintenanceLaunches = 0;

    for (const scenario of LOCAL_SCENARIOS) {
      test(
        scenario.name,
        async () => {
          const result = await verifyScenarioAgainstOracle(
            scenario,
            fixtures,
            MaintenanceMode.FOREGROUND,
          );
          totalMaintenanceLaunches += result.maintenanceLaunches;
        },
        SCENARIO_TIMEOUT_MS,
      );
    }

    test("foreground auto-maintenance verified completed maintenance child processes across the suite", () => {
      expect(totalMaintenanceLaunches).toBeGreaterThan(0);
    });
  });

  describe("50 named local scenarios (maintenance.auto=false)", () => {
    for (const scenario of LOCAL_SCENARIOS) {
      test(
        scenario.name,
        async () => {
          await verifyScenarioAgainstOracle(scenario, fixtures, MaintenanceMode.DISABLED);
        },
        SCENARIO_TIMEOUT_MS,
      );
    }
  });

  describe("4 added S3 scenarios (foreground auto-maintenance)", () => {
    for (const scenario of ADDED_SCENARIOS) {
      test(
        scenario.name,
        async () => {
          await verifyScenarioAgainstOracle(scenario, fixtures, MaintenanceMode.FOREGROUND);
        },
        SCENARIO_TIMEOUT_MS,
      );
    }
  });

  describe("4 added S3 scenarios (maintenance.auto=false)", () => {
    for (const scenario of ADDED_SCENARIOS) {
      test(
        scenario.name,
        async () => {
          await verifyScenarioAgainstOracle(scenario, fixtures, MaintenanceMode.DISABLED);
        },
        SCENARIO_TIMEOUT_MS,
      );
    }
  });
});
