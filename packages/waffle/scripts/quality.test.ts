import { Glob } from "bun";
import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import manifest from "../package.json" with { type: "json" };
import { CommandCleanupError, startOwned, type OwnedCommand } from "./owned-command.ts";
import { runQualitySteps } from "./quality.ts";
import { CHILD_LIMIT_MS, testCap } from "../tests/subprocess-caps.ts";

// Each test runs a gate child and then its report recorder, one after the other.
setDefaultTimeout(testCap(2));

const packageRoot = join(import.meta.dir, "..");
const realStandardsBin = join(packageRoot, "..", "..", "node_modules", ".bin", "standards");

interface RecordedGate {
  readonly kind: string;
  readonly gate: string;
  readonly status: string;
  readonly exitCode: number;
  readonly summary?: string;
  readonly excerpt?: string;
}

function readRecords(dir: string): RecordedGate[] {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .toSorted();
  return files.map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as RecordedGate);
}

function sink(): {
  readonly stream: { write(chunk: Uint8Array | string): boolean };
  text(): string;
} {
  const chunks: string[] = [];
  const decoder = new TextDecoder("utf-8");
  return {
    stream: {
      write(chunk: Uint8Array | string): boolean {
        chunks.push(typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }));
        return true;
      },
    },
    text(): string {
      return chunks.join("");
    },
  };
}

function baseEnv(reportDir: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (reportDir === undefined) {
    delete env.STANDARDS_REPORT_DIR;
  } else {
    env.STANDARDS_REPORT_DIR = reportDir;
  }
  return env;
}

test("passing child emitting over 2 MiB of stdout exits 0 and records a passing row", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-pass-"));
  const reportDir = join(scratch, "report");
  try {
    const out = sink();
    const err = sink();
    const childCode = [
      'const line = "a".repeat(1023) + "\\n";',
      "for (let i = 0; i < 2600; i += 1) process.stdout.write(line);",
      'process.stdout.write("final-noisy-pass-summary\\n");',
    ].join("\n");
    const exitCode = await runQualitySteps({
      cwd: packageRoot,
      env: baseEnv(reportDir),
      standardsBin: realStandardsBin,
      stdout: out.stream,
      stderr: err.stream,
      steps: [
        {
          gate: "noisy-pass",
          command: [process.execPath, "-e", childCode],
          standardsNative: false,
        },
      ],
    });
    expect(exitCode).toBe(0);
    expect(out.text().length).toBeGreaterThan(2 * 1024 * 1024);
    expect(err.text()).toBe("");
    const records = readRecords(reportDir);
    expect(records).toHaveLength(1);
    expect(records[0]?.gate).toBe("noisy-pass");
    expect(records[0]?.status).toBe("pass");
    expect(records[0]?.exitCode).toBe(0);
    expect(records[0]?.summary).toBe("final-noisy-pass-summary");
    expect(records[0]?.excerpt).toBeUndefined();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("failing child emitting over 2 MiB preserves exit code 37 and records bounded excerpt via --excerpt-file", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-fail-"));
  const reportDir = join(scratch, "report");
  const argvLog = join(scratch, "argv.json");
  const spyBin = join(scratch, "standards-spy.sh");
  try {
    const spyScript = [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      `bun -e 'import { writeFileSync } from "node:fs"; writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)));' "${argvLog}" "$@"`,
      `exec "${realStandardsBin}" "$@"`,
      "",
    ].join("\n");
    writeFileSync(spyBin, spyScript, "utf8");
    chmodSync(spyBin, 0o755);

    const out = sink();
    const err = sink();
    const childCode = [
      'process.stdout.write("VERY_EARLY_LINE_SHOULD_BE_DROPPED\\n");',
      'const line = "b".repeat(1023) + "\\n";',
      "for (let i = 0; i < 2600; i += 1) process.stdout.write(line);",
      'process.stderr.write("tail-error-line-1\\n");',
      'process.stderr.write("tail-error-final\\n");',
      "process.exitCode = 37;",
    ].join("\n");
    const exitCode = await runQualitySteps({
      cwd: packageRoot,
      env: baseEnv(reportDir),
      standardsBin: spyBin,
      stdout: out.stream,
      stderr: err.stream,
      steps: [
        {
          gate: "noisy-fail",
          command: [process.execPath, "-e", childCode],
          standardsNative: false,
        },
      ],
    });
    expect(exitCode).toBe(37);
    expect(out.text().length).toBeGreaterThan(2 * 1024 * 1024);

    const recordedArgs = JSON.parse(readFileSync(argvLog, "utf8")) as string[];
    expect(recordedArgs).toContain("--excerpt-file");
    expect(recordedArgs).not.toContain("--excerpt");
    const excerptFlagIndex = recordedArgs.indexOf("--excerpt-file");
    const excerptPath = recordedArgs[excerptFlagIndex + 1];
    expect(excerptPath).toBeDefined();
    expect(existsSync(excerptPath!)).toBe(false);

    const records = readRecords(reportDir);
    expect(records).toHaveLength(1);
    expect(records[0]?.gate).toBe("noisy-fail");
    expect(records[0]?.status).toBe("failed");
    expect(records[0]?.exitCode).toBe(37);
    expect(records[0]?.summary).toBe("tail-error-final");
    expect(records[0]?.excerpt).toContain("tail-error-line-1");
    expect(records[0]?.excerpt).toContain("tail-error-final");
    expect(records[0]?.excerpt).not.toContain("VERY_EARLY_LINE_SHOULD_BE_DROPPED");
    expect((records[0]?.excerpt ?? "").length).toBeLessThanOrEqual(8192);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("failing standards report record never alters the child exit code", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-record-fail-"));
  const reportDir = join(scratch, "report");
  const failingBin = join(scratch, "standards-fail.sh");
  try {
    writeFileSync(failingBin, "#!/usr/bin/env bash\nexit 9\n", "utf8");
    chmodSync(failingBin, 0o755);

    for (const bin of [failingBin, join(scratch, "nonexistent-standards-bin")]) {
      const passErr = sink();
      const passExit = await runQualitySteps({
        cwd: packageRoot,
        env: baseEnv(reportDir),
        standardsBin: bin,
        stdout: sink().stream,
        stderr: passErr.stream,
        steps: [
          {
            gate: "pass-with-broken-recorder",
            command: [process.execPath, "-e", 'console.log("ok")'],
            standardsNative: false,
          },
        ],
      });
      expect(passExit, bin).toBe(0);
      expect(passErr.text(), bin).toContain("quality: warning: failed to record");

      const failErr = sink();
      const failExit = await runQualitySteps({
        cwd: packageRoot,
        env: baseEnv(reportDir),
        standardsBin: bin,
        stdout: sink().stream,
        stderr: failErr.stream,
        steps: [
          {
            gate: "fail-with-broken-recorder",
            command: [process.execPath, "-e", 'console.error("boom"); process.exit(37)'],
            standardsNative: false,
          },
        ],
      });
      expect(failExit, bin).toBe(37);
      expect(failErr.text(), bin).toContain("quality: warning: failed to record");
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("hanging standards report record is terminated, warns, preserves exit codes, and runs later steps", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-record-hang-"));
  const reportDir = join(scratch, "report");
  const tempRoot = join(scratch, "tmp");
  const pidFile = join(scratch, "recorder.pids");
  const excerptLog = join(scratch, "excerpt-path.txt");
  const nextStepMarker = join(scratch, "next-step.txt");
  const hangingBin = join(scratch, "standards-hang.sh");
  const termIgnoringBin = join(scratch, "standards-ignore-term.sh");
  try {
    mkdirSync(tempRoot, { recursive: true });
    writeFileSync(
      hangingBin,
      [
        "#!/usr/bin/env bash",
        "sleep 300 &",
        `printf '%s %s\\n' "$$" "$!" > "${pidFile}"`,
        "wait",
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(hangingBin, 0o755);

    const passErr = sink();
    const passExit = await runQualitySteps({
      cwd: packageRoot,
      env: { ...baseEnv(reportDir), TMPDIR: tempRoot },
      standardsBin: hangingBin,
      recordTimeoutMs: 200,
      stdout: sink().stream,
      stderr: passErr.stream,
      steps: [
        {
          gate: "pass-with-hung-recorder",
          command: [process.execPath, "-e", 'console.log("ok")'],
          standardsNative: false,
        },
        {
          gate: "step-after-hung-recorder",
          command: [
            process.execPath,
            "-e",
            `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(nextStepMarker)}, "ran");`,
          ],
          standardsNative: true,
        },
      ],
    });
    expect(passExit).toBe(0);
    expect(passErr.text()).toContain("quality: warning: timed out recording");
    expect(existsSync(nextStepMarker)).toBe(true);
    const [recorderPid, childPid] = readFileSync(pidFile, "utf8").trim().split(" ").map(Number);
    expect(recorderPid).toBeGreaterThan(0);
    expect(childPid).toBeGreaterThan(0);
    expect(processRunning(recorderPid!)).toBe(false);
    expect(processRunning(childPid!)).toBe(false);

    writeFileSync(
      termIgnoringBin,
      [
        "#!/usr/bin/env bash",
        "trap '' TERM",
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "--excerpt-file" ]; then',
        `    printf '%s' "$2" > "${excerptLog}"`,
        "    break",
        "  fi",
        "  shift",
        "done",
        "sleep 300 &",
        `printf '%s %s\\n' "$$" "$!" > "${pidFile}"`,
        "wait",
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(termIgnoringBin, 0o755);

    const failErr = sink();
    const failExit = await runQualitySteps({
      cwd: packageRoot,
      env: { ...baseEnv(reportDir), TMPDIR: tempRoot },
      standardsBin: termIgnoringBin,
      recordTimeoutMs: 200,
      stdout: sink().stream,
      stderr: failErr.stream,
      steps: [
        {
          gate: "fail-with-term-ignoring-recorder",
          command: [process.execPath, "-e", 'console.error("boom"); process.exit(37)'],
          standardsNative: false,
        },
      ],
    });
    expect(failExit).toBe(37);
    expect(failErr.text()).toContain("quality: warning: timed out recording");
    const excerptPath = readFileSync(excerptLog, "utf8");
    expect(excerptPath).toContain("waffle-quality-excerpt-");
    expect(existsSync(excerptPath)).toBe(false);
    expect(existsSync(dirname(excerptPath))).toBe(false);
    const [ignoredPid, ignoredChildPid] = readFileSync(pidFile, "utf8")
      .trim()
      .split(" ")
      .map(Number);
    expect(processRunning(ignoredPid!)).toBe(false);
    expect(processRunning(ignoredChildPid!)).toBe(false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("excerpt cleanup failures are fail-open and preserve the child exit code", async () => {
  if (process.getuid?.() === 0) return;
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-cleanup-fail-"));
  const reportDir = join(scratch, "report");
  const tempRoot = join(scratch, "tmp");
  const lockedDirLog = join(scratch, "locked-dir.txt");
  const lockingBin = join(scratch, "standards-lock-excerpt.sh");
  let lockedDir: string | undefined;
  try {
    mkdirSync(tempRoot, { recursive: true });
    writeFileSync(
      lockingBin,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "--excerpt-file" ]; then',
        '    dir=$(dirname "$2")',
        `    printf '%s' "$dir" > "${lockedDirLog}"`,
        '    chmod 0555 "$dir"',
        "    break",
        "  fi",
        "  shift",
        "done",
        "exit 0",
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(lockingBin, 0o755);

    const failErr = sink();
    const failExit = await runQualitySteps({
      cwd: packageRoot,
      env: { ...baseEnv(reportDir), TMPDIR: tempRoot },
      standardsBin: lockingBin,
      stdout: sink().stream,
      stderr: failErr.stream,
      steps: [
        {
          gate: "fail-with-locked-excerpt-dir",
          command: [process.execPath, "-e", 'console.error("boom"); process.exit(37)'],
          standardsNative: false,
        },
      ],
    });
    expect(failExit).toBe(37);
    expect(failErr.text()).toContain("quality: warning: failed to clean up excerpt directory");
    lockedDir = readFileSync(lockedDirLog, "utf8");
    expect(existsSync(lockedDir)).toBe(true);
  } finally {
    if (lockedDir !== undefined && existsSync(lockedDir)) {
      chmodSync(lockedDir, 0o755);
    }
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("isolateReportDir hides STANDARDS_REPORT_DIR from isolated probes", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-isolate-"));
  const reportDir = join(scratch, "report");
  try {
    const out = sink();
    const exitCode = await runQualitySteps({
      cwd: packageRoot,
      env: baseEnv(reportDir),
      standardsBin: realStandardsBin,
      stdout: out.stream,
      stderr: sink().stream,
      steps: [
        {
          gate: "quality-probes",
          command: [
            process.execPath,
            "-e",
            [
              "if (process.env.STANDARDS_REPORT_DIR) process.exit(42);",
              'console.log("PASS quality probe: one");',
              'console.log("PASS quality probe: two");',
            ].join("\n"),
          ],
          standardsNative: false,
          isolateReportDir: true,
        },
      ],
    });
    expect(exitCode).toBe(0);
    const records = readRecords(reportDir);
    expect(records).toHaveLength(1);
    expect(records[0]?.summary).toBe("2 quality probes passed");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("standards.json knip ignoreIssues covers exactly the 26 manifest type targets", () => {
  const manifestTargets = Array.from(
    new Set(Object.values(manifest.exports).map((entry) => entry.types.replace(/^\.\//, ""))),
  ).toSorted();
  expect(manifestTargets).toHaveLength(26);

  const repoRoot = join(packageRoot, "..", "..");
  const standards = Bun.JSONC.parse(readFileSync(join(repoRoot, "standards.json"), "utf8")) as {
    readonly knip?: { readonly ignoreIssues?: Readonly<Record<string, readonly string[]>> };
  };
  // Public API keys ignore unused exports and types; fixtures reached by path ignore exports only.
  const apiPatterns = Object.entries(standards.knip?.ignoreIssues ?? {})
    .filter(([, issues]) => issues.join() === "exports,types")
    .map(([pattern]) => pattern);
  const covered = new Set(
    apiPatterns.flatMap((pattern) => Array.from(new Glob(pattern).scanSync(repoRoot))),
  );
  const nonManifestApi = ["browser/net/network.buffer.d.ts", "core/index.ts"];
  const expected = manifestTargets
    .concat(nonManifestApi)
    .map((target) => `packages/waffle/${target}`);
  expect(Array.from(covered).toSorted()).toEqual(expected.toSorted());
});

async function waitForFile(path: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8").trim();
      if (text.length > 0) return text;
    }
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

test("parallel phase overlaps read-only steps via barrier, spools large output in order, and matches serial reports", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-parallel-"));
  const parallelReport = join(scratch, "parallel-report");
  const serialReport = join(scratch, "serial-report");
  const tempRoot = join(scratch, "tmp");
  const slowReady = join(scratch, "slow.ready");
  const fastReady = join(scratch, "fast.ready");
  const activeLog = join(scratch, "events.log");
  try {
    mkdirSync(tempRoot, { recursive: true });
    const waitSnippet = (path: string): string =>
      `while (!existsSync(${JSON.stringify(path)})) await Bun.sleep(5);`;
    const steps = [
      {
        gate: "gate-slow-custom",
        command: [
          process.execPath,
          "-e",
          [
            'import { appendFileSync, existsSync, writeFileSync } from "node:fs";',
            `appendFileSync(${JSON.stringify(activeLog)}, "start:gate-slow-custom\\n");`,
            `writeFileSync(${JSON.stringify(slowReady)}, "1");`,
            `if (process.env.EXPECT_OVERLAP === "1") { ${waitSnippet(fastReady)} }`,
            'console.log("out:gate-slow-custom");',
            `appendFileSync(${JSON.stringify(activeLog)}, "end:gate-slow-custom\\n");`,
          ].join("\n"),
        ],
        standardsNative: false,
      },
      {
        gate: "gate-noisy-custom",
        command: [
          process.execPath,
          "-e",
          [
            'import { appendFileSync } from "node:fs";',
            `appendFileSync(${JSON.stringify(activeLog)}, "start:gate-noisy-custom\\n");`,
            'const line = "N".repeat(1024) + "\\n";',
            "for (let i = 0; i < 2100; i += 1) process.stdout.write(line);",
            'process.stdout.write("out:gate-noisy-custom\\n");',
            `appendFileSync(${JSON.stringify(activeLog)}, "end:gate-noisy-custom\\n");`,
          ].join("\n"),
        ],
        standardsNative: false,
      },
      {
        gate: "gate-fast-native",
        command: [
          process.execPath,
          "-e",
          [
            'import { appendFileSync, existsSync, writeFileSync } from "node:fs";',
            `appendFileSync(${JSON.stringify(activeLog)}, "start:gate-fast-native\\n");`,
            `if (process.env.EXPECT_OVERLAP === "1") { ${waitSnippet(slowReady)} }`,
            `writeFileSync(${JSON.stringify(fastReady)}, "1");`,
            "const dir = process.env.STANDARDS_REPORT_DIR;",
            `const recorded = Bun.spawnSync([${JSON.stringify(realStandardsBin)}, "report", "record", "--gate", "gate-fast-native", "--status", "pass", "--summary", "native ok", "--duration-ms", "1", "--exit-code", "0"], { env: { ...process.env, STANDARDS_REPORT_DIR: dir } });`,
            "if (recorded.exitCode !== 0) process.exit(recorded.exitCode);",
            'console.log("out:gate-fast-native");',
            `appendFileSync(${JSON.stringify(activeLog)}, "end:gate-fast-native\\n");`,
          ].join("\n"),
        ],
        standardsNative: true,
      },
      {
        gate: "gate-exclusive",
        command: [
          process.execPath,
          "-e",
          [
            'import { appendFileSync } from "node:fs";',
            `appendFileSync(${JSON.stringify(activeLog)}, "start:gate-exclusive\\n");`,
            'console.log("out:gate-exclusive");',
          ].join("\n"),
        ],
        standardsNative: false,
        exclusive: true,
      },
    ];

    const parallelOut = sink();
    const parallelExit = await runQualitySteps({
      cwd: packageRoot,
      env: { ...baseEnv(parallelReport), TMPDIR: tempRoot, EXPECT_OVERLAP: "1" },
      standardsBin: realStandardsBin,
      concurrency: 3,
      stdout: parallelOut.stream,
      stderr: sink().stream,
      steps,
    });
    expect(parallelExit).toBe(0);
    expect(readdirSync(tempRoot)).toEqual([]);

    const parallelText = parallelOut.text();
    expect(parallelText.length).toBeGreaterThan(2 * 1024 * 1024);
    expect(parallelText.startsWith("out:gate-slow-custom\n")).toBe(true);
    expect(
      parallelText.endsWith("out:gate-noisy-custom\nout:gate-fast-native\nout:gate-exclusive\n"),
    ).toBe(true);

    const events = readFileSync(activeLog, "utf8").trim().split("\n");
    expect(events.indexOf("start:gate-fast-native")).toBeLessThan(
      events.indexOf("end:gate-slow-custom"),
    );
    const exclusiveStart = events.indexOf("start:gate-exclusive");
    expect(exclusiveStart).toBeGreaterThan(-1);
    for (const gate of ["gate-slow-custom", "gate-noisy-custom", "gate-fast-native"]) {
      expect(events.indexOf(`end:${gate}`)).toBeLessThan(exclusiveStart);
    }

    const serialOut = sink();
    const serialExit = await runQualitySteps({
      cwd: packageRoot,
      env: { ...baseEnv(serialReport), TMPDIR: tempRoot },
      standardsBin: realStandardsBin,
      concurrency: 1,
      stdout: serialOut.stream,
      stderr: sink().stream,
      steps,
    });
    expect(serialExit).toBe(0);
    expect(serialOut.text()).toBe(parallelText);

    const normalize = (records: RecordedGate[]) =>
      records
        .map(({ kind, gate, status, exitCode, summary, excerpt }) => ({
          kind,
          gate,
          status,
          exitCode,
          summary,
          excerpt,
        }))
        .toSorted((left, right) => left.gate.localeCompare(right.gate));
    const parallelRows = normalize(readRecords(parallelReport));
    expect(parallelRows).toEqual(normalize(readRecords(serialReport)));
    expect(parallelRows).toEqual([
      {
        kind: "gate",
        gate: "gate-exclusive",
        status: "pass",
        exitCode: 0,
        summary: "out:gate-exclusive",
        excerpt: undefined,
      },
      {
        kind: "gate",
        gate: "gate-fast-native",
        status: "pass",
        exitCode: 0,
        summary: "native ok",
        excerpt: undefined,
      },
      {
        kind: "gate",
        gate: "gate-noisy-custom",
        status: "pass",
        exitCode: 0,
        summary: "out:gate-noisy-custom",
        excerpt: undefined,
      },
      {
        kind: "gate",
        gate: "gate-slow-custom",
        status: "pass",
        exitCode: 0,
        summary: "out:gate-slow-custom",
        excerpt: undefined,
      },
    ]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** `/proc/<pid>/stat` states of a process that has exited and waits for, or is in, reaping. */
const EXITED_STATES = new Set(["Z", "X", "x"]);

/**
 * Whether `pid` is still running. A retired process orphaned to a reaper stays a zombie until that
 * reaper collects it, and `kill(pid, 0)` succeeds on a zombie, so on Linux this reads its state.
 */
function processRunning(pid: number): boolean {
  if (process.platform !== "linux") return signalReaches(pid);
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    // Only a missing entry proves the process is gone; any other read failure is surfaced.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  // The state follows the parenthesized command name, which may itself contain ") ".
  return !EXITED_STATES.has(stat.charAt(stat.lastIndexOf(")") + 2));
}

function signalReaches(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Only ESRCH means no such process; EPERM and anything else count as still running.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function killIgnoreMissing(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already retired.
  }
}

async function captureError(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
    return undefined;
  } catch (error) {
    return error;
  }
}

test("phase 1 failure closes admission before report recording finishes and returns first failing exit code in step order", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-fail-barrier-"));
  const reportDir = join(scratch, "report");
  const tempRoot = join(scratch, "tmp");
  const recordStarted = join(scratch, "record-started.txt");
  const recordRelease = join(scratch, "record-release.txt");
  const step0Recorded = join(scratch, "step0-recorded.txt");
  const unstarted = join(scratch, "unstarted.txt");
  const phase2Marker = join(scratch, "phase2.txt");
  const gatedRecorder = join(scratch, "gated-standards.sh");
  try {
    mkdirSync(tempRoot, { recursive: true });
    writeFileSync(
      gatedRecorder,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'gate=""',
        'args=("$@")',
        "for ((i = 0; i < ${#args[@]}; i++)); do",
        '  if [ "${args[$i]}" = "--gate" ]; then gate="${args[$((i + 1))]}"; break; fi',
        "done",
        'if [ "$gate" = "fail-second-declared" ]; then',
        `  printf 'recording' > "${recordStarted}"`,
        `  while [ ! -f "${recordRelease}" ]; do sleep 0.01; done`,
        "fi",
        `"${realStandardsBin}" "$@"`,
        'if [ "$gate" = "fail-first-declared" ]; then',
        `  printf 'recorded' > "${step0Recorded}"`,
        "fi",
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(gatedRecorder, 0o755);

    const out = sink();
    const runPromise = runQualitySteps({
      cwd: packageRoot,
      env: { ...baseEnv(reportDir), TMPDIR: tempRoot },
      standardsBin: gatedRecorder,
      concurrency: 2,
      stdout: out.stream,
      stderr: sink().stream,
      steps: [
        {
          gate: "fail-first-declared",
          command: [
            process.execPath,
            "-e",
            [
              'import { existsSync } from "node:fs";',
              `while (!existsSync(${JSON.stringify(recordStarted)})) await Bun.sleep(5);`,
              'console.log("fail-first-declared");',
              "process.exit(23);",
            ].join("\n"),
          ],
          standardsNative: false,
        },
        {
          gate: "fail-second-declared",
          command: [
            process.execPath,
            "-e",
            'console.log("fail-second-declared"); process.exit(41);',
          ],
          standardsNative: false,
        },
        {
          gate: "never-started",
          command: [
            process.execPath,
            "-e",
            `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(unstarted)}, "ran");`,
          ],
          standardsNative: true,
        },
        {
          gate: "exclusive-phase-2",
          command: [
            process.execPath,
            "-e",
            `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(phase2Marker)}, "ran");`,
          ],
          standardsNative: true,
          exclusive: true,
        },
      ],
    });

    // Wait until step 0 has finished BOTH its process AND its recording while step 1 is still recording.
    await waitForFile(step0Recorded, CHILD_LIMIT_MS);
    expect(existsSync(unstarted)).toBe(false);
    writeFileSync(recordRelease, "go");

    const exitCode = await runPromise;
    // Declared step order wins: step 0 (exit 23) beats step 1 (exit 41) even though step 1 finished first.
    expect(exitCode).toBe(23);
    expect(existsSync(unstarted)).toBe(false);
    expect(existsSync(phase2Marker)).toBe(false);
    expect(out.text()).toBe("fail-first-declared\nfail-second-declared\n");
    expect(readdirSync(tempRoot)).toEqual([]);
    const gates = readRecords(reportDir)
      .map((row) => ({ gate: row.gate, exitCode: row.exitCode, status: row.status }))
      .toSorted((left, right) => left.gate.localeCompare(right.gate));
    expect(gates).toEqual([
      { gate: "fail-first-declared", exitCode: 23, status: "failed" },
      { gate: "fail-second-declared", exitCode: 41, status: "failed" },
    ]);
  } finally {
    writeFileSync(recordRelease, "go");
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("phase 1 closes admission on nonzero leader exit even while a descendant is still retiring", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-retire-gate-"));
  const leaderPidFile = join(scratch, "leader.pid");
  const queuedMarker = join(scratch, "queued.txt");
  const failingScript = join(scratch, "fail-with-child.sh");
  try {
    writeFileSync(
      failingScript,
      [
        "#!/usr/bin/env bash",
        "sleep 0.4 >/dev/null 2>&1 &",
        `printf '%s\\n' "$$" > "${leaderPidFile}"`,
        "exit 41",
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(failingScript, 0o755);

    const peerCode = [
      'import { existsSync, readFileSync } from "node:fs";',
      `while (!existsSync(${JSON.stringify(leaderPidFile)})) await Bun.sleep(5);`,
      `const pid = Number(readFileSync(${JSON.stringify(leaderPidFile)}, "utf8").trim());`,
      "for (;;) {",
      "  try { process.kill(pid, 0); await Bun.sleep(5); } catch { break; }",
      "}",
      'console.log("peer-saw-leader-exit");',
    ].join("\n");

    const exitCode = await runQualitySteps({
      cwd: packageRoot,
      env: baseEnv(undefined),
      concurrency: 2,
      stdout: sink().stream,
      stderr: sink().stream,
      steps: [
        { gate: "fail-retiring", command: [failingScript], standardsNative: true },
        { gate: "peer-finish", command: [process.execPath, "-e", peerCode], standardsNative: true },
        {
          gate: "queued-never",
          command: [
            process.execPath,
            "-e",
            `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(queuedMarker)}, "ran");`,
          ],
          standardsNative: true,
        },
      ],
    });
    expect(exitCode).toBe(41);
    expect(existsSync(queuedMarker)).toBe(false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

function createAsyncDestroyWritable(failure: Error): Writable {
  return new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback) {
      callback(failure);
    },
    destroy(error, callback) {
      setTimeout(() => callback(error), 20);
    },
  });
}

function createPendingErrorWritable(failure: Error): Writable {
  return new Writable({
    highWaterMark: 1024,
    write(_chunk, _encoding, callback) {
      setTimeout(() => callback(failure), 20);
    },
  });
}

function createDeferredFinishWritable(): { stream: Writable; finished: () => boolean } {
  let sawFinish = false;
  const stream = new Writable({
    autoDestroy: false,
    highWaterMark: 1,
    write(_chunk, _encoding, callback) {
      setImmediate(() => {
        stream.end();
        callback();
      });
    },
  });
  stream.once("finish", () => {
    sawFinish = true;
  });
  return { stream, finished: () => sawFinish };
}

function createEpipeThenDestroyErrorWritable(destroyFailure: Error): Writable {
  return new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback) {
      callback(Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
    },
    destroy(_error, callback) {
      setTimeout(() => callback(destroyFailure), 20);
    },
  });
}

function createCorkedDestroyWriteStream(filePath: string): {
  stream: Writable;
  destroyedAfterBuffering: () => boolean;
} {
  const stream = createWriteStream(filePath, { emitClose: false });
  stream.cork();
  let triggered = false;
  let bufferedBeforeDestroy = false;
  const originalWrite = stream.write.bind(stream) as (...args: unknown[]) => boolean;
  stream.write = ((...args: unknown[]): boolean => {
    const ok = originalWrite(...args);
    if (!triggered && stream.writableLength > 0) {
      triggered = true;
      bufferedBeforeDestroy = true;
      setImmediate(() => stream.destroy());
    }
    return ok;
  }) as typeof stream.write;
  return { stream, destroyedAfterBuffering: () => bufferedBeforeDestroy };
}

test("spool replay respects destination backpressure, verifies exact digest, and handles closed/throwing sinks and callback errors", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-backpressure-"));
  const tempRoot = join(scratch, "tmp");
  try {
    mkdirSync(tempRoot, { recursive: true });
    let maxBuffered = 0;
    let totalBytes = 0;
    const digest = createHash("sha256");
    const slowOut = new Writable({
      highWaterMark: 8 * 1024,
      write(chunk: Uint8Array, _encoding, callback) {
        maxBuffered = Math.max(maxBuffered, slowOut.writableLength);
        totalBytes += chunk.byteLength;
        digest.update(chunk);
        setTimeout(callback, 1);
      },
    });

    const emitBlock = (char: string): string =>
      [
        `const chunk = ${JSON.stringify(char)}.repeat(65536);`,
        "for (let i = 0; i < 16; i += 1) process.stdout.write(chunk);",
      ].join("\n");

    const exitCode = await runQualitySteps({
      cwd: packageRoot,
      env: { ...baseEnv(undefined), TMPDIR: tempRoot },
      concurrency: 2,
      stdout: slowOut,
      stderr: sink().stream,
      steps: [
        {
          gate: "emit-a",
          command: [process.execPath, "-e", emitBlock("A")],
          standardsNative: true,
        },
        {
          gate: "emit-b",
          command: [process.execPath, "-e", emitBlock("B")],
          standardsNative: true,
        },
      ],
    });
    const ended = Promise.withResolvers<void>();
    slowOut.end(() => ended.resolve());
    await ended.promise;

    const expectedHash = createHash("sha256")
      .update("A".repeat(16 * 65536))
      .update("B".repeat(16 * 65536))
      .digest("hex");
    expect(exitCode).toBe(0);
    expect(totalBytes).toBe(2 * 16 * 65536);
    expect(digest.digest("hex")).toBe(expectedHash);
    // Replay pauses on `write() === false`, so queued bytes stay near one 64 KiB read chunk instead of 2 MiB.
    expect(maxBuffered).toBeLessThan(256 * 1024);
    expect(readdirSync(tempRoot)).toEqual([]);

    // Destroying stdout on its first write must still replay subsequent stderr diagnostics from the
    // same failing step and peer steps, then settle cleanly with an empty scratch directory.
    const destroyedOut = new Writable({
      highWaterMark: 1024,
      write(_chunk, _encoding, callback) {
        this.destroy();
        callback();
      },
    });
    const preservedStderr = sink();
    const closedExit = await runQualitySteps({
      cwd: packageRoot,
      env: { ...baseEnv(undefined), TMPDIR: tempRoot },
      concurrency: 2,
      stdout: destroyedOut,
      stderr: preservedStderr.stream,
      steps: [
        {
          gate: "emit-c",
          command: [
            process.execPath,
            "-e",
            `${emitBlock("C")}\nprocess.stderr.write("gate-c-stderr-diagnostic\\n");\nprocess.exit(23);`,
          ],
          standardsNative: true,
        },
        {
          gate: "emit-d",
          command: [
            process.execPath,
            "-e",
            `${emitBlock("D")}\nprocess.stderr.write("gate-d-stderr-diagnostic\\n");`,
          ],
          standardsNative: true,
        },
      ],
    });
    expect(closedExit).toBe(23);
    expect(preservedStderr.text()).toContain("gate-c-stderr-diagnostic");
    expect(preservedStderr.text()).toContain("gate-d-stderr-diagnostic");
    expect(readdirSync(tempRoot)).toEqual([]);

    // Sync callback error with async `_destroy`, and async callback error while under
    // `highWaterMark`, must both reject with the stream error without emitting an uncaught error.
    const asyncDestroyError = new Error("writable sync callback with async destroy");
    const caughtAsyncDestroy = await captureError(
      runQualitySteps({
        cwd: packageRoot,
        env: { ...baseEnv(undefined), TMPDIR: tempRoot },
        concurrency: 2,
        stdout: createAsyncDestroyWritable(asyncDestroyError),
        stderr: sink().stream,
        steps: [
          {
            gate: "emit-err-1",
            command: [process.execPath, "-e", 'console.log("err-1");'],
            standardsNative: true,
          },
          {
            gate: "emit-err-2",
            command: [process.execPath, "-e", 'console.log("err-2");'],
            standardsNative: true,
          },
        ],
      }),
    );
    expect(caughtAsyncDestroy).toBe(asyncDestroyError);
    expect(readdirSync(tempRoot)).toEqual([]);

    const pendingWriteError = new Error("writable pending callback failed");
    const caughtPendingError = await captureError(
      runQualitySteps({
        cwd: packageRoot,
        env: { ...baseEnv(undefined), TMPDIR: tempRoot },
        concurrency: 2,
        stdout: createPendingErrorWritable(pendingWriteError),
        stderr: sink().stream,
        steps: [
          {
            gate: "emit-pending-1",
            command: [process.execPath, "-e", 'process.stdout.write("pending-bytes");'],
            standardsNative: true,
          },
          {
            gate: "emit-pending-2",
            command: [process.execPath, "-e", 'process.stdout.write("peer-bytes");'],
            standardsNative: true,
          },
        ],
      }),
    );
    expect(caughtPendingError).toBe(pendingWriteError);
    expect(readdirSync(tempRoot)).toEqual([]);

    // Ending a backpressured Writable with `autoDestroy: false` asynchronously emits `finish`
    // without `close` or `drain`; replay must wait through completion and stop cleanly.
    const finishingOut = createDeferredFinishWritable();
    const finishExit = await runQualitySteps({
      cwd: packageRoot,
      env: { ...baseEnv(undefined), TMPDIR: tempRoot },
      concurrency: 2,
      stdout: finishingOut.stream,
      stderr: sink().stream,
      steps: [
        {
          gate: "emit-finish-1",
          command: [process.execPath, "-e", 'process.stdout.write("1234567890");'],
          standardsNative: true,
        },
        {
          gate: "emit-finish-2",
          command: [process.execPath, "-e", 'process.stdout.write("abcdefghij");'],
          standardsNative: true,
        },
      ],
    });
    expect(finishExit).toBe(0);
    expect(finishingOut.finished()).toBe(true);
    expect(readdirSync(tempRoot)).toEqual([]);

    // Destroying a corked `fs.WriteStream` with `emitClose: false` after a replay write is buffered
    // reports `ERR_STREAM_DESTROYED` to the callback without `error` or `close`; replay must settle
    // cleanly without abort and still deliver stderr diagnostics from peer steps.
    const corkedPath = join(scratch, "corked-stdout.log");
    const corked = createCorkedDestroyWriteStream(corkedPath);
    const corkedStderr = sink();
    const corkedExit = await runQualitySteps({
      cwd: packageRoot,
      env: { ...baseEnv(undefined), TMPDIR: tempRoot },
      concurrency: 2,
      stdout: corked.stream,
      stderr: corkedStderr.stream,
      steps: [
        {
          gate: "emit-corked-1",
          command: [
            process.execPath,
            "-e",
            'process.stdout.write("corked-a\\n"); process.stderr.write("corked-stderr-1\\n");',
          ],
          standardsNative: true,
        },
        {
          gate: "emit-corked-2",
          command: [
            process.execPath,
            "-e",
            'process.stdout.write("corked-b\\n"); process.stderr.write("corked-stderr-2\\n");',
          ],
          standardsNative: true,
        },
      ],
    });
    expect(corked.destroyedAfterBuffering()).toBe(true);
    expect(corkedExit).toBe(0);
    expect(corkedStderr.text()).toContain("corked-stderr-1");
    expect(corkedStderr.text()).toContain("corked-stderr-2");
    expect(readdirSync(tempRoot)).toEqual([]);

    // A write callback returning `EPIPE` followed by a different async `_destroy` error must still
    // observe and propagate the `_destroy` error without leaving it uncaught.
    const destroyAfterEpipeError = new Error("destroy failed after epipe");
    const caughtEpipeDestroy = await captureError(
      runQualitySteps({
        cwd: packageRoot,
        env: { ...baseEnv(undefined), TMPDIR: tempRoot },
        concurrency: 2,
        stdout: createEpipeThenDestroyErrorWritable(destroyAfterEpipeError),
        stderr: sink().stream,
        steps: [
          {
            gate: "emit-epipe-destroy-1",
            command: [process.execPath, "-e", 'process.stdout.write("epipe-1\\n");'],
            standardsNative: true,
          },
          {
            gate: "emit-epipe-destroy-2",
            command: [process.execPath, "-e", 'process.stdout.write("epipe-2\\n");'],
            standardsNative: true,
          },
        ],
      }),
    );
    expect(caughtEpipeDestroy).toBe(destroyAfterEpipeError);
    expect(readdirSync(tempRoot)).toEqual([]);

    // A throwing replay writer must NOT trigger an unhandledRejection while a peer gate is running.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const writeFailure = new Error("destination write failed");
    const peerDone = join(scratch, "peer-done.txt");
    let caughtReplay: unknown;
    try {
      caughtReplay = await captureError(
        runQualitySteps({
          cwd: packageRoot,
          env: { ...baseEnv(undefined), TMPDIR: tempRoot },
          concurrency: 2,
          stdout: {
            write() {
              throw writeFailure;
            },
          },
          stderr: sink().stream,
          steps: [
            {
              gate: "fast-writer",
              command: [process.execPath, "-e", 'console.log("trigger-replay");'],
              standardsNative: true,
            },
            {
              gate: "slower-peer",
              command: [
                process.execPath,
                "-e",
                `import { writeFileSync } from "node:fs"; await Bun.sleep(120); writeFileSync(${JSON.stringify(peerDone)}, "done");`,
              ],
              standardsNative: true,
            },
          ],
        }),
      );
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
    expect(caughtReplay).toBe(writeFailure);
    expect(unhandled).toEqual([]);
    expect(existsSync(peerDone)).toBe(true);
    expect(readdirSync(tempRoot)).toEqual([]);

    // A stream callback exception (e.g. ENOSPC writing to spool) must stop and retire a noisy child
    // before the command deadline fires, preserving the original error.
    let deadlineFired = false;
    const callbackError = new Error("simulated ENOSPC");
    const noisyChild = startOwned(
      [
        process.execPath,
        "-e",
        'const b = "X".repeat(65536); for (let i = 0; i < 64; i += 1) process.stdout.write(b);',
      ],
      {
        cwd: packageRoot,
        output: "pipe",
        timeoutMs: CHILD_LIMIT_MS,
        onDeadline: () => {
          deadlineFired = true;
        },
        onStdout: () => {
          throw callbackError;
        },
      },
    );
    const caughtCallback = await captureError(noisyChild.result);
    expect(caughtCallback).toBe(callbackError);
    expect(deadlineFired).toBe(false);
    expect(processRunning(noisyChild.pid)).toBe(false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("runQualitySteps rejects invalid concurrency values before running any gate", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-bad-concurrency-"));
  const ranMarker = join(scratch, "ran.txt");
  try {
    for (const invalid of [Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY]) {
      const caught = await captureError(
        runQualitySteps({
          cwd: packageRoot,
          env: baseEnv(undefined),
          concurrency: invalid,
          stdout: sink().stream,
          stderr: sink().stream,
          steps: [
            {
              gate: "must-not-run",
              command: [
                process.execPath,
                "-e",
                `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(ranMarker)}, "ran"); process.exit(23);`,
              ],
              standardsNative: true,
            },
          ],
        }),
      );
      expect(caught, String(invalid)).toBeInstanceOf(RangeError);
    }
    expect(existsSync(ranMarker)).toBe(false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

function writeNestedTermIgnoringFixture(
  scratch: string,
  leafPidFile: string,
): { readonly nestedScript: string; readonly qualityModule: string } {
  const nestedScript = join(scratch, "nested.ts");
  const termIgnoringLeaf = join(scratch, "leaf.sh");
  const qualityModule = join(import.meta.dir, "quality.ts");
  writeFileSync(
    termIgnoringLeaf,
    [
      "#!/usr/bin/env bash",
      "trap '' TERM",
      `printf '%s\\n' "$$" > "${leafPidFile}"`,
      "while true; do sleep 60; done",
      "",
    ].join("\n"),
    "utf8",
  );
  chmodSync(termIgnoringLeaf, 0o755);
  writeFileSync(
    nestedScript,
    [
      `import { runQualitySteps } from ${JSON.stringify(qualityModule)};`,
      "process.exitCode = await runQualitySteps({",
      `  cwd: ${JSON.stringify(packageRoot)},`,
      "  concurrency: 1,",
      "  steps: [",
      `    { gate: "term-ignoring-leaf", command: [${JSON.stringify(termIgnoringLeaf)}], standardsNative: true },`,
      "  ],",
      "});",
      "",
    ].join("\n"),
    "utf8",
  );
  return { nestedScript, qualityModule };
}

async function waitForActiveGrandchildAndSpool(
  leafPidFile: string,
  peerPidFile: string,
  tempRoot: string,
): Promise<{ readonly leafPid: number; readonly peerPid: number }> {
  const leafPid = Number(await waitForFile(leafPidFile, CHILD_LIMIT_MS));
  const peerPid = Number(await waitForFile(peerPidFile, CHILD_LIMIT_MS));
  expect(leafPid).toBeGreaterThan(0);
  expect(peerPid).toBeGreaterThan(0);
  expect(readdirSync(tempRoot).some((name) => name.startsWith("waffle-quality-output-"))).toBe(
    true,
  );
  expect(processRunning(leafPid)).toBe(true);
  expect(processRunning(peerPid)).toBe(true);
  return { leafPid, peerPid };
}

test("SIGTERM on an outer quality runner retires a nested runQualitySteps TERM-ignoring grandchild and cleans spool scratch", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-signal-grandchild-"));
  const tempRoot = join(scratch, "tmp");
  const leafPidFile = join(scratch, "leaf.pid");
  const peerPidFile = join(scratch, "peer.pid");
  const phase2Marker = join(scratch, "phase2.txt");
  const outerScript = join(scratch, "outer.ts");
  const stopOuter = new AbortController();
  let outerOwned: OwnedCommand | undefined;
  let outerSettled = false;
  let cleanupError: CommandCleanupError | undefined;
  let leafPid: number | undefined;
  let peerPid: number | undefined;
  try {
    mkdirSync(tempRoot, { recursive: true });
    const { nestedScript, qualityModule } = writeNestedTermIgnoringFixture(scratch, leafPidFile);
    const peerHangCode = `import { writeFileSync } from "node:fs"; process.stdout.write("peer-started\\n"); writeFileSync(${JSON.stringify(peerPidFile)}, String(process.pid)); await new Promise(() => {});`;
    writeFileSync(
      outerScript,
      [
        `import { runQualitySteps } from ${JSON.stringify(qualityModule)};`,
        "process.exitCode = await runQualitySteps({",
        `  cwd: ${JSON.stringify(packageRoot)},`,
        "  concurrency: 2,",
        "  steps: [",
        `    { gate: "nested-runner", command: [process.execPath, ${JSON.stringify(nestedScript)}], standardsNative: true },`,
        `    { gate: "peer-hang", command: [process.execPath, "-e", ${JSON.stringify(peerHangCode)}], standardsNative: true },`,
        `    { gate: "exclusive-phase-2", command: [process.execPath, "-e", 'import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(phase2Marker)}, "ran");'], standardsNative: true, exclusive: true },`,
        "  ],",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );

    outerOwned = startOwned([process.execPath, outerScript], {
      cwd: packageRoot,
      env: { ...baseEnv(undefined), TMPDIR: tempRoot },
      output: "pipe",
      timeoutMs: CHILD_LIMIT_MS,
      signal: stopOuter.signal,
      marker: "WAFFLE_QUALITY_TEST_MARKER",
    });

    ({ leafPid, peerPid } = await waitForActiveGrandchildAndSpool(
      leafPidFile,
      peerPidFile,
      tempRoot,
    ));

    process.kill(outerOwned.pid, "SIGTERM");
    const result = await outerOwned.result;
    outerSettled = true;
    expect(result.exitCode).toBe(128 + constants.signals.SIGTERM);
    expect(existsSync(phase2Marker)).toBe(false);
    // Both the TERM-ignoring grandchild and peer must already be retired before the runner returns.
    expect(processRunning(leafPid!)).toBe(false);
    expect(processRunning(peerPid!)).toBe(false);
    expect(readdirSync(tempRoot)).toEqual([]);
  } catch (error) {
    if (error instanceof CommandCleanupError) cleanupError = error;
    throw error;
  } finally {
    stopOuter.abort();
    if (outerOwned !== undefined && !outerSettled) {
      const err = await captureError(outerOwned.result);
      if (err instanceof CommandCleanupError) cleanupError ??= err;
      outerSettled = true;
    }
    killIgnoreMissing(leafPid);
    killIgnoreMissing(peerPid);
    if (outerSettled && cleanupError === undefined) {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
});

test("aborting runQualitySteps retires a nested TERM-ignoring grandchild, cleans real spool scratch, and blocks exclusive phase 2", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-abort-"));
  const tempRoot = join(scratch, "tmp");
  const leafPidFile = join(scratch, "leaf.pid");
  const peerPidFile = join(scratch, "peer.pid");
  const phase2Marker = join(scratch, "phase2.txt");
  const controller = new AbortController();
  let runPromise: Promise<number> | undefined;
  let settled = false;
  let cleanupError: CommandCleanupError | undefined;
  let leafPid: number | undefined;
  let peerPid: number | undefined;
  try {
    mkdirSync(tempRoot, { recursive: true });
    const { nestedScript } = writeNestedTermIgnoringFixture(scratch, leafPidFile);

    runPromise = runQualitySteps({
      cwd: packageRoot,
      env: { ...baseEnv(undefined), TMPDIR: tempRoot },
      concurrency: 2,
      signal: controller.signal,
      stdout: sink().stream,
      stderr: sink().stream,
      steps: [
        {
          gate: "nested-runner",
          command: [process.execPath, nestedScript],
          standardsNative: true,
        },
        {
          gate: "peer-hang",
          command: [
            process.execPath,
            "-e",
            `import { writeFileSync } from "node:fs"; process.stdout.write("peer-started\\n"); writeFileSync(${JSON.stringify(peerPidFile)}, String(process.pid)); await new Promise(() => {});`,
          ],
          standardsNative: true,
        },
        {
          gate: "exclusive-after-abort",
          command: [
            process.execPath,
            "-e",
            `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(phase2Marker)}, "ran");`,
          ],
          standardsNative: true,
          exclusive: true,
        },
      ],
    });

    ({ leafPid, peerPid } = await waitForActiveGrandchildAndSpool(
      leafPidFile,
      peerPidFile,
      tempRoot,
    ));

    controller.abort();
    const exitCode = await runPromise;
    settled = true;
    expect(exitCode).not.toBe(0);
    expect(existsSync(phase2Marker)).toBe(false);
    expect(processRunning(leafPid!)).toBe(false);
    expect(processRunning(peerPid!)).toBe(false);
    expect(readdirSync(tempRoot)).toEqual([]);
  } catch (error) {
    if (error instanceof CommandCleanupError) cleanupError = error;
    throw error;
  } finally {
    controller.abort();
    if (runPromise !== undefined && !settled) {
      const err = await captureError(runPromise);
      if (err instanceof CommandCleanupError) cleanupError ??= err;
      settled = true;
    }
    killIgnoreMissing(leafPid);
    killIgnoreMissing(peerPid);
    if (settled && cleanupError === undefined) {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
});
