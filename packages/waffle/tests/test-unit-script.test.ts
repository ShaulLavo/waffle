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
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildUnitTestArgs,
  defaultUnitParallelism,
  hasPositionalArg,
  runUnitTests,
} from "../scripts/test-unit.ts";
import { OWNED_CLEANUP_MS, startOwned } from "../scripts/owned-command.ts";
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.ts";

const packageRoot = resolve(import.meta.dir, "..");
const launcherScript = join(packageRoot, "scripts/test-unit.ts");
const ownedSubprocessPath = join(packageRoot, "tests/owned-subprocess.ts");
const ownedCommandPath = join(packageRoot, "scripts/owned-command.ts");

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

test("hasPositionalArg distinguishes options-only calls from positional filters", () => {
  expect(hasPositionalArg([])).toBe(false);
  expect(hasPositionalArg(["--parallel=4"])).toBe(false);
  expect(hasPositionalArg(["-t", "command input"])).toBe(false);
  expect(hasPositionalArg(["--test-name-pattern", "foo", "--bail"])).toBe(false);
  expect(hasPositionalArg(["--changed=origin/main", "--pass-with-no-tests"])).toBe(false);
  expect(hasPositionalArg(["--timeout", "30000", "--retry", "2"])).toBe(false);
  expect(hasPositionalArg(["--"])).toBe(false);

  expect(hasPositionalArg(["./tests/command-input.test.ts"])).toBe(true);
  expect(hasPositionalArg(["-t", "foo", "./tests/command-input.test.ts"])).toBe(true);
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

  const explicitParallel = buildUnitTestArgs(["--parallel=4"], {
    packageRoot: root,
    cores: 28,
    env: {},
  });
  expect(explicitParallel).toEqual({
    bunArgs: ["test", "./tests", "--parallel=4"],
  });

  const nameFiltered = buildUnitTestArgs(["-t", "smoke"], {
    packageRoot: root,
    cores: 28,
    env: {},
  });
  expect(nameFiltered).toEqual({
    bunArgs: ["test", "./tests", "-t", "smoke"],
  });

  const changedOnly = buildUnitTestArgs(["--changed=origin/main"], {
    packageRoot: root,
    cores: 28,
    env: {},
  });
  expect(changedOnly).toEqual({
    bunArgs: ["test", "./tests", "--changed=origin/main"],
  });

  const focused = buildUnitTestArgs(["./tests/command-input.test.ts", "--timeout", "10000"], {
    packageRoot: root,
    cores: 28,
    env: {},
  });
  expect(focused).toEqual({
    bunArgs: ["test", "./tests/command-input.test.ts", "--timeout", "10000"],
  });
});

test("launcher runs ./tests in parallel, writes timings on zero-arg, and scopes options-only runs without overwriting timings", async () => {
  const root = mkdtempSync(join(tmpdir(), "waffle-test-unit-"));
  try {
    mkdirSync(join(root, "scripts"), { recursive: true });
    copyFileSync(launcherScript, join(root, "scripts", "test-unit.ts"));
    mkdirSync(join(root, "tests"), { recursive: true });
    mkdirSync(join(root, "extra"), { recursive: true });
    writeFileSync(
      join(root, "tests", "alpha.test.ts"),
      'import { expect, test } from "bun:test";\ntest("alpha passes", () => { expect(1 + 1).toBe(2); });\n',
    );
    writeFileSync(
      join(root, "tests", "beta.test.ts"),
      'import { expect, test } from "bun:test";\ntest("beta passes", () => { expect(2 + 2).toBe(4); });\n',
    );
    // Must never be discovered by zero-arg or options-only invocations.
    writeFileSync(
      join(root, "extra", "outside.test.ts"),
      'import { test } from "bun:test";\ntest("outside fails", () => { throw new Error("outside ./tests discovered"); });\n',
    );

    const zeroExit = await runUnitTests([], {
      packageRoot: root,
      cores: 4,
      env: cleanEnv(),
    });
    expect(zeroExit).toBe(0);
    const timingsPath = join(root, ".build", "unit-test-timings.json");
    expect(existsSync(timingsPath)).toBe(true);
    const timingsBefore = readFileSync(timingsPath, "utf8");
    expect(timingsBefore).toContain("alpha.test.ts");
    expect(timingsBefore).toContain("beta.test.ts");

    // Options-only invocation stays scoped to ./tests and leaves full-suite timings untouched.
    const sentinel = '{"version":1,"files":{"sentinel.test.ts":999}}\n';
    writeFileSync(timingsPath, sentinel);
    const filteredExit = await runUnitTests(["-t", "alpha"], {
      packageRoot: root,
      cores: 4,
      env: cleanEnv(),
    });
    expect(filteredExit).toBe(0);
    expect(readFileSync(timingsPath, "utf8")).toBe(sentinel);

    // Explicit positional file propagates non-zero exit code.
    const failExit = await runUnitTests(["./extra/outside.test.ts"], {
      packageRoot: root,
      cores: 4,
      env: cleanEnv(),
    });
    expect(failExit).not.toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parallel launcher preserves SubprocessBudget scratch cleanup on normal completion", async () => {
  const root = mkdtempSync(join(tmpdir(), "waffle-test-unit-budget-"));
  const scratchPath = join(root, "child-scratch");
  try {
    mkdirSync(join(root, "scripts"), { recursive: true });
    copyFileSync(launcherScript, join(root, "scripts", "test-unit.ts"));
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

    const child = Bun.spawn([process.execPath, join(root, "scripts", "test-unit.ts")], {
      cwd: root,
      env: cleanEnv({ WAFFLE_TEST_PARALLEL: "2" }),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code, stdout + stderr).toBe(0);
    expect(existsSync(scratchPath)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parallel launcher under an outer owner retires a running SubprocessBudget child on interruption and preserves outer scratch authority", async () => {
  const root = mkdtempSync(join(tmpdir(), "waffle-test-unit-int-"));
  const scratchPath = join(root, "interrupted-scratch");
  const pidFile = join(root, "grandchild.pid");
  const confirmFile = join(root, "confirms.txt");
  try {
    mkdirSync(join(root, "scripts"), { recursive: true });
    copyFileSync(launcherScript, join(root, "scripts", "test-unit.ts"));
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
    const owned = startOwned([process.execPath, join(root, "scripts", "test-unit.ts")], {
      cwd: root,
      env: cleanEnv({ WAFFLE_TEST_PARALLEL: "2" }),
      output: "pipe",
      timeoutMs: CHILD_LIMIT_MS + OWNED_CLEANUP_MS,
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
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
