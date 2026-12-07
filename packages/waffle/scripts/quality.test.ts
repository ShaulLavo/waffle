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
import { constants, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import manifest from "../package.json" with { type: "json" };
import { confirmsRetirement, retireCommandGroup } from "./owned-command.ts";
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
}, 20_000);

test("phase 1 failure closes admission before report recording finishes and returns first failing exit code in step order", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-fail-barrier-"));
  const reportDir = join(scratch, "report");
  const tempRoot = join(scratch, "tmp");
  const recordStarted = join(scratch, "record-started.txt");
  const recordRelease = join(scratch, "record-release.txt");
  const step0Done = join(scratch, "step0-done.txt");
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
        `exec "${realStandardsBin}" "$@"`,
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
              'import { existsSync, writeFileSync } from "node:fs";',
              `while (!existsSync(${JSON.stringify(recordStarted)})) await Bun.sleep(5);`,
              'console.log("fail-first-declared");',
              `writeFileSync(${JSON.stringify(step0Done)}, "done");`,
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

    // Wait until step 1 is blocked inside report recording and step 0 has finished and freed its slot.
    await waitForFile(step0Done, 10_000);
    await Bun.sleep(50);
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
}, 20_000);

test("runQualitySteps rejects invalid concurrency values before running any gate", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-bad-concurrency-"));
  const ranMarker = join(scratch, "ran.txt");
  try {
    for (const invalid of [Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY]) {
      let caught: unknown;
      try {
        await runQualitySteps({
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
        });
      } catch (error) {
        caught = error;
      }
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

test("SIGTERM on an outer quality runner retires a nested runQualitySteps TERM-ignoring grandchild and cleans spool scratch", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-signal-grandchild-"));
  const tempRoot = join(scratch, "tmp");
  const leafPidFile = join(scratch, "leaf.pid");
  const peerPidFile = join(scratch, "peer.pid");
  const phase2Marker = join(scratch, "phase2.txt");
  const outerScript = join(scratch, "outer.ts");
  let outerChild: Bun.Subprocess | undefined;
  let leafPid: number | undefined;
  let peerPid: number | undefined;
  try {
    mkdirSync(tempRoot, { recursive: true });
    const { nestedScript, qualityModule } = writeNestedTermIgnoringFixture(scratch, leafPidFile);
    writeFileSync(
      outerScript,
      [
        `import { runQualitySteps } from ${JSON.stringify(qualityModule)};`,
        "process.exitCode = await runQualitySteps({",
        `  cwd: ${JSON.stringify(packageRoot)},`,
        "  concurrency: 2,",
        "  steps: [",
        `    { gate: "nested-runner", command: [process.execPath, ${JSON.stringify(nestedScript)}], standardsNative: true },`,
        `    { gate: "peer-hang", command: [process.execPath, "-e", 'import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(peerPidFile)}, String(process.pid)); await new Promise(() => {});'], standardsNative: true },`,
        `    { gate: "exclusive-phase-2", command: [process.execPath, "-e", 'import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(phase2Marker)}, "ran");'], standardsNative: true, exclusive: true },`,
        "  ],",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );

    const env: NodeJS.ProcessEnv = { ...baseEnv(undefined), TMPDIR: tempRoot };
    delete env.WAFFLE_OWNED_COMMAND;
    outerChild = Bun.spawn([process.execPath, outerScript], {
      cwd: packageRoot,
      detached: true,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });

    leafPid = Number(await waitForFile(leafPidFile, 10_000));
    peerPid = Number(await waitForFile(peerPidFile, 10_000));
    expect(leafPid).toBeGreaterThan(0);
    expect(peerPid).toBeGreaterThan(0);
    expect(() => process.kill(leafPid!, 0)).not.toThrow();
    expect(() => process.kill(peerPid!, 0)).not.toThrow();

    outerChild.kill("SIGTERM");
    const exitCode = await outerChild.exited;
    expect(exitCode).toBe(128 + constants.signals.SIGTERM);
    expect(existsSync(phase2Marker)).toBe(false);
    // Both the TERM-ignoring grandchild and peer must already be retired before the runner returns.
    expect(() => process.kill(leafPid!, 0)).toThrow();
    expect(() => process.kill(peerPid!, 0)).toThrow();
    expect(readdirSync(tempRoot)).toEqual([]);
  } finally {
    if (outerChild !== undefined) await retireCommandGroup(outerChild.pid);
    if (leafPid !== undefined) {
      try {
        process.kill(leafPid, "SIGKILL");
      } catch {
        // Already retired.
      }
    }
    if (peerPid !== undefined) {
      try {
        process.kill(peerPid, "SIGKILL");
      } catch {
        // Already retired.
      }
    }
    if (confirmsRetirement()) rmSync(scratch, { recursive: true, force: true });
  }
}, 20_000);

test("aborting runQualitySteps retires a nested TERM-ignoring grandchild and blocks exclusive phase 2", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-abort-"));
  const tempRoot = join(scratch, "tmp");
  const leafPidFile = join(scratch, "leaf.pid");
  const phase2Marker = join(scratch, "phase2.txt");
  const controller = new AbortController();
  let runPromise: Promise<number> | undefined;
  let settled = false;
  let leafPid: number | undefined;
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

    leafPid = Number(await waitForFile(leafPidFile, 10_000));
    expect(leafPid).toBeGreaterThan(0);
    expect(() => process.kill(leafPid!, 0)).not.toThrow();

    controller.abort();
    const exitCode = await runPromise;
    settled = true;
    expect(exitCode).not.toBe(0);
    expect(existsSync(phase2Marker)).toBe(false);
    expect(() => process.kill(leafPid!, 0)).toThrow();
    expect(readdirSync(tempRoot)).toEqual([]);
  } finally {
    controller.abort();
    if (runPromise !== undefined && !settled) {
      await runPromise.catch(() => undefined);
      settled = true;
    }
    if (leafPid !== undefined) {
      try {
        process.kill(leafPid, "SIGKILL");
      } catch {
        // Already retired.
      }
    }
    if (settled && confirmsRetirement()) rmSync(scratch, { recursive: true, force: true });
  }
}, 20_000);
