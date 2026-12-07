import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import manifest from "../package.json" with { type: "json" };
import { confirmsRetirement } from "./owned-command.ts";
import { runQualitySteps } from "./quality.ts";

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
    expect(() => process.kill(recorderPid!, 0)).toThrow();
    expect(() => process.kill(childPid!, 0)).toThrow();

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
    expect(() => process.kill(ignoredPid!, 0)).toThrow();
    expect(() => process.kill(ignoredChildPid!, 0)).toThrow();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 20_000);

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

test("knip.jsonc ignoreIssues matches all 26 manifest type targets in package.json", () => {
  const manifestTargets = Array.from(
    new Set(Object.values(manifest.exports).map((entry) => entry.types.replace(/^\.\//, ""))),
  ).toSorted();
  expect(manifestTargets).toHaveLength(26);

  const knipRaw = readFileSync(join(packageRoot, "knip.jsonc"), "utf8");
  const knip = Bun.JSONC.parse(knipRaw) as {
    readonly ignoreIssues?: Readonly<Record<string, readonly string[]>>;
  };
  const ignoreIssues = knip.ignoreIssues ?? {};
  const nonManifestIgnores = new Set([
    "browser/net/network.buffer.d.ts",
    "core/index.ts",
    "tests/network-browser-service-worker.ts",
    "tests/fixtures/gpu/async-native.ts",
    "tests/fixtures/size-flows/entry.ts",
    "tests/gpu-async-browser-runner.ts",
    "tests/fixtures/spawn-latency.ts",
  ]);

  const knipManifestKeys = Object.keys(ignoreIssues)
    .filter((key) => !nonManifestIgnores.has(key))
    .toSorted();
  expect(knipManifestKeys).toEqual(manifestTargets);
  for (const target of manifestTargets) {
    expect(ignoreIssues[target], target).toEqual(["exports", "types"]);
  }
});

test("parallel phase runs read-only steps concurrently, flushes output in step order, and matches serial reports", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-parallel-"));
  const parallelReport = join(scratch, "parallel-report");
  const serialReport = join(scratch, "serial-report");
  const activeLog = join(scratch, "events.log");
  try {
    const delayedStep = (gate: string, delayMs: number): string =>
      [
        'import { appendFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(activeLog)}, ${JSON.stringify(`start:${gate}\n`)});`,
        `await Bun.sleep(${delayMs});`,
        `console.log(${JSON.stringify(`out:${gate}`)});`,
        `appendFileSync(${JSON.stringify(activeLog)}, ${JSON.stringify(`end:${gate}\n`)});`,
      ].join("\n");
    const steps = [
      {
        gate: "gate-slow",
        command: [process.execPath, "-e", delayedStep("gate-slow", 180)],
        standardsNative: false,
      },
      {
        gate: "gate-mid",
        command: [process.execPath, "-e", delayedStep("gate-mid", 60)],
        standardsNative: false,
      },
      {
        gate: "gate-fast",
        command: [process.execPath, "-e", delayedStep("gate-fast", 10)],
        standardsNative: false,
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
      env: baseEnv(parallelReport),
      standardsBin: realStandardsBin,
      concurrency: 3,
      stdout: parallelOut.stream,
      stderr: sink().stream,
      steps,
    });
    expect(parallelExit).toBe(0);
    // Output must flush in deterministic step order even though gate-fast finished before gate-slow.
    expect(parallelOut.text()).toBe(
      "out:gate-slow\nout:gate-mid\nout:gate-fast\nout:gate-exclusive\n",
    );

    const events = readFileSync(activeLog, "utf8").trim().split("\n");
    expect(events.indexOf("start:gate-fast")).toBeLessThan(events.indexOf("end:gate-slow"));
    const exclusiveStart = events.indexOf("start:gate-exclusive");
    expect(exclusiveStart).toBeGreaterThan(-1);
    for (const gate of ["gate-slow", "gate-mid", "gate-fast"]) {
      expect(events.indexOf(`end:${gate}`)).toBeLessThan(exclusiveStart);
    }

    const serialOut = sink();
    const serialExit = await runQualitySteps({
      cwd: packageRoot,
      env: baseEnv(serialReport),
      standardsBin: realStandardsBin,
      concurrency: 1,
      stdout: serialOut.stream,
      stderr: sink().stream,
      steps,
    });
    expect(serialExit).toBe(0);
    expect(serialOut.text()).toBe(parallelOut.text());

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
    expect(normalize(readRecords(parallelReport))).toEqual(normalize(readRecords(serialReport)));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("phase 1 failure drains running siblings, preserves first failing exit code, and blocks exclusive phase 2", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-fail-barrier-"));
  const siblingDone = join(scratch, "sibling-done.txt");
  const unstarted = join(scratch, "unstarted.txt");
  const phase2Marker = join(scratch, "phase2.txt");
  try {
    const out = sink();
    const exitCode = await runQualitySteps({
      cwd: packageRoot,
      env: baseEnv(undefined),
      concurrency: 2,
      stdout: out.stream,
      stderr: sink().stream,
      steps: [
        {
          gate: "fail-fast",
          command: [process.execPath, "-e", 'console.log("fail-fast"); process.exit(23);'],
          standardsNative: true,
        },
        {
          gate: "slow-sibling",
          command: [
            process.execPath,
            "-e",
            [
              'import { writeFileSync } from "node:fs";',
              "await Bun.sleep(150);",
              `writeFileSync(${JSON.stringify(siblingDone)}, "done");`,
              'console.log("slow-sibling");',
            ].join("\n"),
          ],
          standardsNative: true,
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
    expect(exitCode).toBe(23);
    // In-flight sibling drained cleanly before returning; unstarted phase-1 and phase-2 steps never ran.
    expect(existsSync(siblingDone)).toBe(true);
    expect(existsSync(unstarted)).toBe(false);
    expect(existsSync(phase2Marker)).toBe(false);
    expect(out.text()).toBe("fail-fast\nslow-sibling\n");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

async function waitForPids(path: string, count: number, timeoutMs: number): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const pids = readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(Number);
      if (pids.length >= count) return pids;
    }
    await Bun.sleep(10);
  }
  return existsSync(path)
    ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(Number)
    : [];
}

test("aborting runQualitySteps retires concurrent children and blocks exclusive phase 2", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-abort-"));
  const pidsLog = join(scratch, "pids.log");
  const phase2Marker = join(scratch, "phase2.txt");
  const controller = new AbortController();
  let runPromise: Promise<number> | undefined;
  let settled = false;
  try {
    const hangScript = [
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(pidsLog)}, String(process.pid) + "\\n");`,
      "await new Promise(() => {});",
    ].join("\n");

    runPromise = runQualitySteps({
      cwd: packageRoot,
      env: baseEnv(undefined),
      concurrency: 2,
      signal: controller.signal,
      stdout: sink().stream,
      stderr: sink().stream,
      steps: [
        { gate: "hang-1", command: [process.execPath, "-e", hangScript], standardsNative: true },
        { gate: "hang-2", command: [process.execPath, "-e", hangScript], standardsNative: true },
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

    const pids = await waitForPids(pidsLog, 2, 10_000);
    expect(pids).toHaveLength(2);

    controller.abort();
    const exitCode = await runPromise;
    settled = true;
    expect(exitCode).not.toBe(0);
    expect(existsSync(phase2Marker)).toBe(false);
    for (const pid of pids) {
      expect(() => process.kill(pid, 0)).toThrow();
    }
  } finally {
    controller.abort();
    if (runPromise !== undefined && !settled) {
      await runPromise.catch(() => undefined);
      settled = true;
    }
    if (settled && confirmsRetirement()) rmSync(scratch, { recursive: true, force: true });
  }
});
