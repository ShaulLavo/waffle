import { expect, setDefaultTimeout, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  buildUnitTestArgs,
  defaultUnitParallelism,
  hasPositionalArg,
  parallelChildEnv,
} from "../scripts/test-unit.ts";
import {
  CommandCleanupError,
  confirmsRetirement,
  startOwned,
  type OwnedCommand,
  type OwnedResult,
} from "../scripts/owned-command.ts";
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.ts";

const packageRoot = resolve(import.meta.dir, "..");
const launcherScript = join(packageRoot, "scripts/test-unit.ts");
const ownedSubprocessPath = join(packageRoot, "tests/owned-subprocess.ts");
const ownedCommandPath = join(packageRoot, "scripts/owned-command.ts");
const FIXTURE_MARKER = "WAFFLE_TEST_UNIT_FIXTURE";

setDefaultTimeout(testCap(2, CHILD_LIMIT_MS));

function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.WAFFLE_OWNED_COMMAND;
  delete env.WAFFLE_TEST_PARALLEL;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForFile(path: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const content = readFileSync(path, "utf8").trim();
      if (content.length > 0) return content;
    }
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await Bun.sleep(10);
  }
  return !pidAlive(pid);
}

async function retireFixtureLaunches(
  launches: readonly { stop: AbortController; owned: OwnedCommand }[],
): Promise<CommandCleanupError | undefined> {
  for (const entry of launches) entry.stop.abort();
  let cleanupError: CommandCleanupError | undefined;
  for (const entry of launches) {
    try {
      await entry.owned.result;
    } catch (error) {
      if (error instanceof CommandCleanupError) cleanupError ??= error;
    }
  }
  return cleanupError;
}

/**
 * Runs a fixture callback with a temp root and tracks all owned launches started through
 * `start`. On exit or failure, aborts any live launch, awaits retirement, and deletes `root`
 * only when every launch retired cleanly without `CommandCleanupError`.
 */
async function withFixtureRoot(
  prefix: string,
  body: (context: {
    root: string;
    launch: (
      args: readonly string[],
      options?: { env?: NodeJS.ProcessEnv; marker?: string; signal?: AbortSignal },
    ) => OwnedCommand;
    run: (
      args: readonly string[],
      options?: { env?: NodeJS.ProcessEnv; marker?: string },
    ) => Promise<OwnedResult>;
  }) => Promise<void>,
  baseDir = tmpdir(),
): Promise<void> {
  const root = mkdtempSync(join(baseDir, prefix));
  const launches: { stop: AbortController; owned: OwnedCommand }[] = [];

  const launch = (
    args: readonly string[],
    options: { env?: NodeJS.ProcessEnv; marker?: string; signal?: AbortSignal } = {},
  ): OwnedCommand => {
    const stop = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
    const owned = startOwned(
      [process.execPath, join(root, "scripts", "test-unit.ts")].concat(args),
      {
        cwd: root,
        env: options.env ?? cleanEnv(),
        output: "pipe",
        timeoutMs: CHILD_LIMIT_MS,
        marker: options.marker,
        signal,
      },
    );
    launches.push({ stop, owned });
    return owned;
  };

  const run = (
    args: readonly string[],
    options: { env?: NodeJS.ProcessEnv; marker?: string } = {},
  ): Promise<OwnedResult> => launch(args, { marker: FIXTURE_MARKER, ...options }).result;

  let bodyFailed = false;
  let bodyError: unknown;
  let cleanupError: CommandCleanupError | undefined;
  try {
    mkdirSync(join(root, "scripts"), { recursive: true });
    copyFileSync(launcherScript, join(root, "scripts", "test-unit.ts"));
    await body({ root, launch, run });
  } catch (error) {
    bodyFailed = true;
    bodyError = error;
  } finally {
    cleanupError = await retireFixtureLaunches(launches);
    const safeToRemove =
      cleanupError === undefined && (launches.length === 0 || confirmsRetirement());
    if (safeToRemove) rmSync(root, { recursive: true, force: true });
    else {
      console.error(
        `Retained test-unit fixture scratch: ${root}`,
        cleanupError ?? "nested owner cannot confirm descendant retirement",
      );
    }
  }
  if (bodyFailed) throw bodyError;
  if (cleanupError) throw cleanupError;
}

test("defaultUnitParallelism adapts to CPU count and honors WAFFLE_TEST_PARALLEL", () => {
  expect(defaultUnitParallelism(28, {})).toBe(12);
  expect(defaultUnitParallelism(16, {})).toBe(8);
  expect(defaultUnitParallelism(8, {})).toBe(4);
  expect(defaultUnitParallelism(4, {})).toBe(2);
  expect(defaultUnitParallelism(1, {})).toBe(2);
  expect(defaultUnitParallelism(28, { WAFFLE_TEST_PARALLEL: "6" })).toBe(6);
  expect(defaultUnitParallelism(28, { WAFFLE_TEST_PARALLEL: "  3 " })).toBe(3);
  for (const bad of ["0", "-2", "abc", "2.5", "4x"]) {
    expect(() => defaultUnitParallelism(8, { WAFFLE_TEST_PARALLEL: bad })).toThrow(
      /Invalid WAFFLE_TEST_PARALLEL/,
    );
  }
});

test("hasPositionalArg matches Bun 1.4.4 required-value, alias, clustered, and optional-value flags", () => {
  expect(hasPositionalArg([])).toBe(false);
  expect(hasPositionalArg(["--parallel=4"])).toBe(false);
  expect(hasPositionalArg(["-t", "command input"])).toBe(false);
  expect(hasPositionalArg(["--grep", "match-me"])).toBe(false);
  expect(hasPositionalArg(["-r", "./hook.ts"])).toBe(false);
  expect(hasPositionalArg(["--require", "./hook.ts"])).toBe(false);
  expect(hasPositionalArg(["--import", "./hook.ts"])).toBe(false);
  expect(hasPositionalArg(["-ut", "match-me"])).toBe(false);
  expect(hasPositionalArg(["-utmatch"])).toBe(false);
  expect(hasPositionalArg(["--config=./bunfig.toml"])).toBe(false);
  expect(hasPositionalArg(["-c=./bunfig.toml"])).toBe(false);
  expect(hasPositionalArg(["--test-name-pattern", "foo", "--bail"])).toBe(false);
  expect(hasPositionalArg(["--changed=origin/main", "--pass-with-no-tests"])).toBe(false);
  expect(hasPositionalArg(["--timeout", "30000", "--retry", "2"])).toBe(false);
  expect(hasPositionalArg(["--stack-trace-limit", "20"])).toBe(false);
  expect(hasPositionalArg(["--trace-event-categories", "node"])).toBe(false);
  expect(hasPositionalArg(["--trace-event-file-pattern", "trace.json"])).toBe(false);
  expect(hasPositionalArg(["--"])).toBe(false);

  expect(hasPositionalArg(["./tests/command-input.test.ts"])).toBe(true);
  expect(hasPositionalArg(["-t", "foo", "./tests/command-input.test.ts"])).toBe(true);
  expect(hasPositionalArg(["--grep", "foo", "./tooling/outside.test.ts"])).toBe(true);
  expect(hasPositionalArg(["--config", "./tooling/outside.test.ts"])).toBe(true);
  expect(hasPositionalArg(["-c", "./tooling/outside.test.ts"])).toBe(true);
  expect(hasPositionalArg(["-ct", "./tooling/outside.test.ts"])).toBe(true);
  expect(hasPositionalArg(["--parallel", "./tests/command-input.test.ts"])).toBe(true);
  expect(hasPositionalArg(["--bail", "1"])).toBe(true);
  expect(hasPositionalArg(["--changed", "origin/main"])).toBe(true);
  expect(hasPositionalArg(["--", "-t"])).toBe(true);
});

test("buildUnitTestArgs applies parallel + timings only on zero-arg invocations and preserves ./tests scope", () => {
  const root = "/tmp/fake-waffle";
  const full = buildUnitTestArgs([], { packageRoot: root, cores: 28, env: {} });
  expect(full).toEqual({
    bunArgs: [
      "test",
      "./tests",
      "--parallel=12",
      "--timings=/tmp/fake-waffle/.build/unit-test-timings.json",
      "--update-timings",
    ],
    timingsDir: "/tmp/fake-waffle/.build",
  });

  expect(buildUnitTestArgs(["--parallel=4"], { packageRoot: root, cores: 28, env: {} })).toEqual({
    bunArgs: ["test", "./tests", "--parallel=4"],
  });
  expect(
    buildUnitTestArgs(["--grep", "match-me"], { packageRoot: root, cores: 28, env: {} }),
  ).toEqual({
    bunArgs: ["test", "./tests", "--grep", "match-me"],
  });
  expect(buildUnitTestArgs(["-r", "./hook.ts"], { packageRoot: root, cores: 28, env: {} })).toEqual(
    {
      bunArgs: ["test", "./tests", "-r", "./hook.ts"],
    },
  );
  expect(
    buildUnitTestArgs(["--config", "./tooling/outside.test.ts"], {
      packageRoot: root,
      cores: 28,
      env: {},
    }),
  ).toEqual({
    bunArgs: ["test", "--config", "./tooling/outside.test.ts"],
  });
  expect(
    buildUnitTestArgs(["./tests/command-input.test.ts", "--timeout", "10000"], {
      packageRoot: root,
      cores: 28,
      env: {},
    }),
  ).toEqual({
    bunArgs: ["test", "./tests/command-input.test.ts", "--timeout", "10000"],
  });
});

test("launcher runs ./tests in parallel, writes timings on zero-arg, and scopes options-only vs focused runs end-to-end", async () => {
  await withFixtureRoot("waffle-test-unit-", async ({ root, run }) => {
    const logPath = join(root, "executed.log");
    const hookPath = join(root, "hook.ts");
    mkdirSync(join(root, "tests"), { recursive: true });
    mkdirSync(join(root, "tooling"), { recursive: true });
    writeFileSync(
      hookPath,
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(logPath)}, "hook\\n");\n`,
    );
    writeFileSync(
      join(root, "tests", "inside.test.ts"),
      [
        'import { expect, test } from "bun:test";',
        'import { appendFileSync } from "node:fs";',
        `test("match-me inside", () => { appendFileSync(${JSON.stringify(logPath)}, "inside\\n"); expect(1 + 1).toBe(2); });`,
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "tooling", "outside.test.ts"),
      [
        'import { expect, test } from "bun:test";',
        'import { appendFileSync } from "node:fs";',
        `test("match-me outside", () => { appendFileSync(${JSON.stringify(logPath)}, "outside\\n"); expect(2 + 2).toBe(4); });`,
        "",
      ].join("\n"),
    );

    const readLog = (): string[] =>
      existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean) : [];
    const resetLog = (): void => {
      if (existsSync(logPath)) rmSync(logPath);
    };

    // Zero-arg: runs only ./tests and writes timings.
    const zero = await run([], { env: cleanEnv({ WAFFLE_TEST_PARALLEL: "2" }) });
    expect(zero.exitCode, zero.stdout + zero.stderr).toBe(0);
    expect(readLog()).toEqual(["inside"]);
    const timingsPath = join(root, ".build", "unit-test-timings.json");
    expect(existsSync(timingsPath)).toBe(true);
    expect(readFileSync(timingsPath, "utf8")).toContain("inside.test.ts");

    // Options-only runs stay scoped to ./tests and leave full-suite timings untouched.
    const sentinel = '{"version":1,"files":{"sentinel.test.ts":999}}\n';
    writeFileSync(timingsPath, sentinel);

    resetLog();
    const grep = await run(["--grep", "match-me"]);
    expect(grep.exitCode, grep.stdout + grep.stderr).toBe(0);
    expect(readLog()).toEqual(["inside"]);
    expect(readFileSync(timingsPath, "utf8")).toBe(sentinel);

    resetLog();
    const preload = await run(["-r", "./hook.ts"]);
    expect(preload.exitCode, preload.stdout + preload.stderr).toBe(0);
    expect(readLog()).toEqual(["hook", "inside"]);
    expect(readFileSync(timingsPath, "utf8")).toBe(sentinel);

    resetLog();
    const clustered = await run(["-ut", "match-me"]);
    expect(clustered.exitCode, clustered.stdout + clustered.stderr).toBe(0);
    expect(readLog()).toEqual(["inside"]);

    resetLog();
    const stackLimit = await run(["--stack-trace-limit", "20"]);
    expect(stackLimit.exitCode, stackLimit.stdout + stackLimit.stderr).toBe(0);
    expect(readLog()).toEqual(["inside"]);

    // Optional-value `--config` / `-c` followed by a path is a focused run and must NOT widen to ./tests.
    resetLog();
    const focusedConfig = await run(["--config", "./tooling/outside.test.ts"]);
    expect(focusedConfig.exitCode, focusedConfig.stdout + focusedConfig.stderr).toBe(0);
    expect(readLog()).toEqual(["outside"]);

    resetLog();
    const focusedShortConfig = await run(["-c", "./tooling/outside.test.ts"]);
    expect(focusedShortConfig.exitCode, focusedShortConfig.stdout + focusedShortConfig.stderr).toBe(
      0,
    );
    expect(readLog()).toEqual(["outside"]);
  });
});

test("launcher preserves signal-derived shell exit status for signals outside SIGINT/SIGTERM/SIGHUP", async () => {
  await withFixtureRoot("waffle-test-unit-sig-", async ({ root, run }) => {
    mkdirSync(join(root, "tests"), { recursive: true });
    writeFileSync(
      join(root, "tests", "inside.test.ts"),
      'import { test } from "bun:test";\ntest("noop", () => {});\n',
    );
    writeFileSync(join(root, "kill-self.ts"), 'process.kill(process.pid, "SIGUSR2");\n');

    const result = await run(["-r", "./kill-self.ts"]);
    expect(result.exitCode).toBe(128 + constants.signals.SIGUSR2);
  });
});

test("launcher forwards SIGTERM sent directly to its own PID to the bun test child", async () => {
  await withFixtureRoot("waffle-test-unit-fwd-", async ({ root, launch }) => {
    const pidFile = join(root, "child.pid");
    mkdirSync(join(root, "tests"), { recursive: true });
    writeFileSync(
      join(root, "tests", "sleep.test.ts"),
      [
        'import { test } from "bun:test";',
        'import { writeFileSync } from "node:fs";',
        'test("waits for forwarded signal", async () => {',
        `  writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        "  await new Promise(() => {});",
        "}, 60_000);",
        "",
      ].join("\n"),
    );

    const owned = launch(["./tests/sleep.test.ts"], {
      env: cleanEnv(),
      marker: FIXTURE_MARKER,
    });
    const workerPid = Number(await waitForFile(pidFile, 15_000));
    expect(Number.isInteger(workerPid) && workerPid > 0).toBe(true);
    expect(pidAlive(workerPid)).toBe(true);

    // Signal the launcher PID alone (not the whole process group) to prove direct forwarding.
    process.kill(owned.pid, "SIGTERM");
    const result = await owned.result;
    expect(result.stopped).toBe(false);
    expect(result.exitCode).toBe(128 + constants.signals.SIGTERM);
    expect(await waitForPidExit(workerPid, 5_000)).toBe(true);
  });
});

test("parallel launcher preserves SubprocessBudget scratch cleanup on normal completion", async () => {
  await withFixtureRoot("waffle-test-unit-budget-", async ({ root, run }) => {
    const scratchPath = join(root, "child-scratch");
    mkdirSync(join(root, "tests"), { recursive: true });
    writeFileSync(
      join(root, "tests", "budget-pass.test.ts"),
      [
        'import { expect, test } from "bun:test";',
        'import { existsSync, mkdirSync, writeFileSync } from "node:fs";',
        `import { confirmsRetirement } from ${JSON.stringify(ownedCommandPath)};`,
        `import { SubprocessBudget } from ${JSON.stringify(ownedSubprocessPath)};`,
        'test("retires child and removes scratch", async () => {',
        "  expect(confirmsRetirement()).toBe(true);",
        `  const scratch = ${JSON.stringify(scratchPath)};`,
        "  mkdirSync(scratch, { recursive: true });",
        '  writeFileSync(`${scratch}/marker.txt`, "ok");',
        '  const budget = new SubprocessBudget("budget-pass", 20_000);',
        '  const result = await budget.run([process.execPath, "-e", "process.exit(0)"], { limitMs: 10_000 });',
        "  expect(result.exitCode).toBe(0);",
        "  await budget.removeScratch(scratch);",
        "  expect(existsSync(scratch)).toBe(false);",
        "});",
        "",
      ].join("\n"),
    );

    const result = await run([], { env: cleanEnv({ WAFFLE_TEST_PARALLEL: "2" }) });
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(existsSync(scratchPath)).toBe(false);
  });
});

test("parallel launcher under an outer owner retires a running SubprocessBudget child on interruption and preserves outer scratch authority", async () => {
  await withFixtureRoot("waffle-test-unit-int-", async ({ root, launch }) => {
    const scratchPath = join(root, "interrupted-scratch");
    const pidFile = join(root, "grandchild.pid");
    const confirmFile = join(root, "confirms.txt");
    mkdirSync(join(root, "tests"), { recursive: true });
    writeFileSync(
      join(root, "tests", "budget-interrupt.test.ts"),
      [
        'import { test } from "bun:test";',
        'import { mkdirSync, writeFileSync } from "node:fs";',
        `import { confirmsRetirement } from ${JSON.stringify(ownedCommandPath)};`,
        `import { SubprocessBudget } from ${JSON.stringify(ownedSubprocessPath)};`,
        'test("runs long child under budget", async () => {',
        `  writeFileSync(${JSON.stringify(confirmFile)}, String(confirmsRetirement()));`,
        `  const scratch = ${JSON.stringify(scratchPath)};`,
        "  mkdirSync(scratch, { recursive: true });",
        '  const budget = new SubprocessBudget("budget-interrupt", 60_000);',
        "  try {",
        "    await budget.run(",
        "      [",
        "        process.execPath,",
        '        "-e",',
        `        'require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);',`,
        "      ],",
        "      { limitMs: 30_000 },",
        "    );",
        "  } finally {",
        "    await budget.removeScratch(scratch);",
        "  }",
        "}, 60_000);",
        "",
      ].join("\n"),
    );

    const stop = new AbortController();
    // Omit `marker` so the launcher inherits WAFFLE_OWNED_COMMAND from this outer owner.
    const owned = launch([], {
      env: cleanEnv({ WAFFLE_TEST_PARALLEL: "2" }),
      signal: stop.signal,
    });
    const grandchildPid = Number(await waitForFile(pidFile, 15_000));
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    expect(pidAlive(grandchildPid)).toBe(true);

    stop.abort();
    const result = await owned.result;
    expect(result.stopped).toBe(true);
    expect(await waitForPidExit(grandchildPid, 5_000)).toBe(true);
    // Inherited WAFFLE_OWNED_COMMAND stayed intact, so the nested test left scratch to the outer owner.
    expect(readFileSync(confirmFile, "utf8")).toBe("false");
    expect(existsSync(scratchPath)).toBe(true);
  });
});

const NESTED_CHILD_REPORT_ENV = "WAFFLE_TEST_UNIT_NESTED_CHILD_REPORT";

async function runNestedOwnerFailureChild(reportPath: string): Promise<void> {
  let capturedRoot: string | undefined;
  let workerPid: number | undefined;
  let caught: unknown;
  try {
    await withFixtureRoot(
      "waffle-test-unit-nested-",
      async ({ root, launch }) => {
        capturedRoot = root;
        const pidFile = join(root, "worker.pid");
        mkdirSync(join(root, "tests"), { recursive: true });
        writeFileSync(
          join(root, "tests", "hang.test.ts"),
          [
            'import { test } from "bun:test";',
            'import { writeFileSync } from "node:fs";',
            'test("waits for abort", async () => {',
            `  writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
            "  await new Promise(() => {});",
            "}, 60_000);",
            "",
          ].join("\n"),
        );
        launch(["./tests/hang.test.ts"]);
        workerPid = Number(await waitForFile(pidFile, 15_000));
        expect(Number.isInteger(workerPid) && workerPid > 0).toBe(true);
        throw new Error("simulated readiness failure");
      },
      dirname(reportPath),
    );
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toBe("simulated readiness failure");
  expect(capturedRoot).toBeDefined();
  expect(existsSync(capturedRoot!)).toBe(true);
  writeFileSync(reportPath, JSON.stringify({ capturedRoot, workerPid }));
}

test("fixture harness retains scratch on failure when running under a nested owner", async () => {
  const childReportPath = process.env[NESTED_CHILD_REPORT_ENV];
  if (childReportPath !== undefined) {
    await runNestedOwnerFailureChild(childReportPath);
    return;
  }
  const reportDir = mkdtempSync(join(tmpdir(), "waffle-test-unit-nested-parent-"));
  const reportPath = join(reportDir, "report.json");
  let bodyFailed = false;
  let bodyError: unknown;
  let cleanupError: CommandCleanupError | undefined;
  const stop = new AbortController();
  let owned: OwnedCommand | undefined;
  try {
    owned = startOwned(
      [
        process.execPath,
        "test",
        "./tests/test-unit-script.test.ts",
        "-t",
        "^fixture harness retains scratch on failure when running under a nested owner$",
      ],
      {
        cwd: packageRoot,
        env: cleanEnv({
          WAFFLE_OWNED_COMMAND: "outer.owner.sentinel",
          [NESTED_CHILD_REPORT_ENV]: reportPath,
        }),
        output: "pipe",
        timeoutMs: CHILD_LIMIT_MS,
        marker: FIXTURE_MARKER,
        signal: stop.signal,
      },
    );
    const result = await owned.result;
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
      capturedRoot: string;
      workerPid: number;
    };
    expect(report.capturedRoot.startsWith(`${reportDir}/`)).toBe(true);
    expect(existsSync(report.capturedRoot)).toBe(true);
    expect(await waitForPidExit(report.workerPid, 5_000)).toBe(true);
  } catch (error) {
    bodyFailed = true;
    bodyError = error;
  } finally {
    if (owned !== undefined) {
      cleanupError = await retireFixtureLaunches([{ stop, owned }]);
    }
    const safeToRemove = cleanupError === undefined && confirmsRetirement();
    if (safeToRemove) rmSync(reportDir, { recursive: true, force: true });
    else {
      console.error(
        `Retained nested-owner parent scratch: ${reportDir}`,
        cleanupError ?? "nested owner cannot confirm descendant retirement",
      );
    }
  }
  if (bodyFailed) throw bodyError;
  if (cleanupError) throw cleanupError;
});

test("parallelChildEnv defaults NO_COLOR=1 only for real parallel flags unless color is already configured", () => {
  expect(parallelChildEnv(["test", "./tests", "--parallel=4"], {})).toEqual({ NO_COLOR: "1" });
  expect(parallelChildEnv(["test", "./tests", "--parallel"], {})).toEqual({ NO_COLOR: "1" });
  expect(parallelChildEnv(["test", "./tests/foo.test.ts", "--parallel=2"], {})).toEqual({
    NO_COLOR: "1",
  });
  expect(parallelChildEnv(["test", "./tests/foo.test.ts"], {})).toEqual({});
  expect(parallelChildEnv(["test", "./tests", "--test-name-pattern", "--parallel"], {})).toEqual(
    {},
  );
  expect(parallelChildEnv(["test", "./tests", "-t", "--parallel=4"], {})).toEqual({});
  expect(parallelChildEnv(["test", "./tests", "-ut", "--parallel"], {})).toEqual({});
  expect(parallelChildEnv(["test", "--", "--parallel"], {})).toEqual({});
  expect(parallelChildEnv(["test", "./tests", "--parallel=4"], { FORCE_COLOR: "1" })).toEqual({
    FORCE_COLOR: "1",
  });
  expect(parallelChildEnv(["test", "./tests", "--parallel=4"], { NO_COLOR: "" })).toEqual({
    NO_COLOR: "",
  });
});
