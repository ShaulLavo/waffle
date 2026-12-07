import { spawnSync } from "node:child_process";
import { join } from "node:path";

interface QualityStep {
  readonly gate: string;
  readonly command: readonly string[];
  readonly standardsNative: boolean;
  readonly isolateReportDir?: boolean;
}

const packageRoot = join(import.meta.dir, "..");
const standardsBin = join(packageRoot, "..", "..", "node_modules", ".bin", "standards");

const steps: readonly QualityStep[] = [
  { gate: "check:gpu-stream", command: ["bun", "run", "check:gpu-stream"], standardsNative: false },
  { gate: "check:source", command: ["bun", "run", "check:source"], standardsNative: false },
  { gate: "check:exports", command: ["bun", "run", "check:exports"], standardsNative: false },
  { gate: "oxlint", command: ["bun", "run", "lint"], standardsNative: true },
  { gate: "check:owners", command: ["bun", "run", "check:owners"], standardsNative: false },
  { gate: "structure", command: ["bun", "run", "lint:structure"], standardsNative: true },
  { gate: "format:check", command: ["bun", "run", "format:check"], standardsNative: false },
  { gate: "check", command: ["bun", "run", "check"], standardsNative: false },
  { gate: "check:nodenext", command: ["bun", "run", "check:nodenext"], standardsNative: false },
  {
    gate: "check:dom-consumer",
    command: ["bun", "run", "check:dom-consumer"],
    standardsNative: false,
  },
  { gate: "check:tooling", command: ["bun", "run", "check:tooling"], standardsNative: false },
  { gate: "knip", command: ["bun", "run", "unused"], standardsNative: true },
  { gate: "dupes", command: ["bun", "run", "duplicates"], standardsNative: true },
  {
    gate: "quality-probes",
    command: ["bun", "tooling/quality-probes.ts"],
    standardsNative: false,
    isolateReportDir: true,
  },
];

function stepEnv(step: QualityStep): NodeJS.ProcessEnv {
  if (!step.isolateReportDir) return process.env;
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.STANDARDS_REPORT_DIR;
  return env;
}

function lastNonEmptyLine(text: string): string | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("$ "));
  return lines[lines.length - 1];
}

function summarizeOutput(gate: string, stdout: string, stderr: string, exitCode: number): string {
  if (exitCode !== 0) {
    return lastNonEmptyLine(`${stderr}\n${stdout}`) ?? `${gate} failed (exit ${exitCode})`;
  }
  if (gate === "quality-probes") {
    const passed = stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith("PASS quality probe:")).length;
    if (passed > 0) return `${passed} quality probes passed`;
  }
  return lastNonEmptyLine(stdout) ?? lastNonEmptyLine(stderr) ?? `${gate} passed`;
}

function recordCustomStep(
  step: QualityStep,
  exitCode: number,
  durationMs: number,
  stdout: string,
  stderr: string,
): void {
  const status = exitCode === 0 ? "pass" : "failed";
  const summary = summarizeOutput(step.gate, stdout, stderr, exitCode);
  const args = [
    "report",
    "record",
    "--gate",
    step.gate,
    "--status",
    status,
    "--summary",
    summary,
    "--duration-ms",
    String(Math.max(0, Math.round(durationMs))),
    "--exit-code",
    String(exitCode),
  ];
  const combined = `${stdout}\n${stderr}`.trim();
  if (exitCode !== 0 && combined.length > 0) {
    args.push("--excerpt", combined);
  }
  const recorded = spawnSync(standardsBin, args, {
    cwd: packageRoot,
    env: process.env,
    stdio: "inherit",
  });
  if (recorded.status !== 0) {
    process.stderr.write(`quality: warning: failed to record ${step.gate} in standards report\n`);
  }
}

function runInherited(step: QualityStep): number {
  const result = spawnSync(step.command[0]!, step.command.slice(1), {
    cwd: packageRoot,
    env: stepEnv(step),
    stdio: "inherit",
  });
  return result.status ?? 1;
}

function runRecorded(step: QualityStep): number {
  const startedAt = Date.now();
  const result = spawnSync(step.command[0]!, step.command.slice(1), {
    cwd: packageRoot,
    env: stepEnv(step),
    encoding: "utf8",
  });
  const durationMs = Date.now() - startedAt;
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  if (stdout.length > 0) process.stdout.write(stdout);
  if (stderr.length > 0) process.stderr.write(stderr);
  const exitCode = result.status ?? 1;
  recordCustomStep(step, exitCode, durationMs, stdout, stderr);
  return exitCode;
}

function main(): number {
  const reportDir = process.env.STANDARDS_REPORT_DIR?.trim();
  const recording = Boolean(reportDir);
  for (const step of steps) {
    const exitCode = recording && !step.standardsNative ? runRecorded(step) : runInherited(step);
    if (exitCode !== 0) return exitCode;
  }
  return 0;
}

process.exitCode = main();
