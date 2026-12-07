import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startOwned } from "./owned-command.ts";

export interface QualityStep {
  readonly gate: string;
  readonly command: readonly string[];
  readonly standardsNative: boolean;
  readonly isolateReportDir?: boolean;
}

export interface RunQualityOptions {
  readonly steps?: readonly QualityStep[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly standardsBin?: string;
  readonly recordTimeoutMs?: number;
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly stderr?: Pick<NodeJS.WriteStream, "write">;
}

interface ResolvedOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly standardsBin: string;
  readonly recordTimeoutMs: number;
  readonly stdout: Pick<NodeJS.WriteStream, "write">;
  readonly stderr: Pick<NodeJS.WriteStream, "write">;
}

const packageRoot = join(import.meta.dir, "..");
const defaultStandardsBin = join(packageRoot, "..", "..", "node_modules", ".bin", "standards");

const MAX_TAIL_LINES = 30;
const MAX_TAIL_CHARS = 2000;
const MAX_SUMMARY_LINE_CHARS = 512;
const DEFAULT_RECORD_TIMEOUT_MS = 15_000;

export const defaultSteps: readonly QualityStep[] = [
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

class RollingTail {
  private readonly lines: string[] = [];
  private totalChars = 0;

  pushLine(line: string): void {
    const clipped = line.length > MAX_TAIL_CHARS ? line.slice(-MAX_TAIL_CHARS) : line;
    const sep = this.lines.length > 0 ? 1 : 0;
    this.lines.push(clipped);
    this.totalChars += clipped.length + sep;
    this.trim();
  }

  text(): string {
    return this.lines.join("\n").trim();
  }

  snapshot(): readonly string[] {
    return this.lines;
  }

  private trim(): void {
    while (this.lines.length > MAX_TAIL_LINES || this.totalChars > MAX_TAIL_CHARS) {
      if (this.lines.length <= 1) break;
      const dropped = this.lines.shift();
      if (dropped !== undefined) this.totalChars -= dropped.length + 1;
    }
    const only = this.lines[0];
    if (this.lines.length === 1 && only !== undefined && only.length > MAX_TAIL_CHARS) {
      this.lines[0] = only.slice(-MAX_TAIL_CHARS);
      this.totalChars = this.lines[0].length;
    }
  }
}

class StreamScanner {
  private readonly decoder = new TextDecoder("utf-8");
  private pending = "";
  private truncated = false;
  lastLine: string | undefined;
  passedProbes = 0;

  constructor(
    private readonly tail: RollingTail,
    private readonly countProbes: boolean,
  ) {}

  push(chunk: Uint8Array): void {
    const text = this.decoder.decode(chunk, { stream: true });
    this.consume(text);
  }

  flush(): void {
    const rest = this.decoder.decode();
    if (rest.length > 0) this.consume(rest);
    if (this.pending.length === 0) return;
    this.commitLine(this.pending, this.truncated);
    this.pending = "";
    this.truncated = false;
  }

  private consume(text: string): void {
    const parts = text.split(/\r?\n/);
    if (parts.length === 1) {
      this.appendPending(parts[0] ?? "");
      return;
    }
    this.appendPending(parts[0] ?? "");
    this.commitLine(this.pending, this.truncated);
    this.pending = "";
    this.truncated = false;
    for (let index = 1; index < parts.length - 1; index += 1) {
      this.commitLine(parts[index] ?? "", false);
    }
    this.appendPending(parts[parts.length - 1] ?? "");
  }

  private appendPending(segment: string): void {
    if (segment.length === 0) return;
    const combined = this.pending + segment;
    if (combined.length <= MAX_TAIL_CHARS) {
      this.pending = combined;
      return;
    }
    this.pending = combined.slice(-MAX_TAIL_CHARS);
    this.truncated = true;
  }

  private commitLine(rawLine: string, wasTruncated: boolean): void {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    this.tail.pushLine(line);
    if (this.countProbes && !wasTruncated && line.startsWith("PASS quality probe:")) {
      this.passedProbes += 1;
    }
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("$ ")) return;
    this.lastLine =
      trimmed.length > MAX_SUMMARY_LINE_CHARS ? trimmed.slice(0, MAX_SUMMARY_LINE_CHARS) : trimmed;
  }
}

class OutputCapture {
  private readonly stdoutTail = new RollingTail();
  private readonly stderrTail = new RollingTail();
  private readonly stdoutScanner = new StreamScanner(this.stdoutTail, true);
  private readonly stderrScanner = new StreamScanner(this.stderrTail, false);

  pushStdout(chunk: Uint8Array): void {
    this.stdoutScanner.push(chunk);
  }

  pushStderr(chunk: Uint8Array): void {
    this.stderrScanner.push(chunk);
  }

  pushError(message: string): void {
    this.stderrScanner.push(new TextEncoder().encode(`${message}\n`));
  }

  flush(): void {
    this.stdoutScanner.flush();
    this.stderrScanner.flush();
  }

  summarize(gate: string, exitCode: number): string {
    if (exitCode !== 0) {
      return (
        this.stderrScanner.lastLine ??
        this.stdoutScanner.lastLine ??
        `${gate} failed (exit ${exitCode})`
      );
    }
    if (gate === "quality-probes" && this.stdoutScanner.passedProbes > 0) {
      return `${this.stdoutScanner.passedProbes} quality probes passed`;
    }
    return this.stdoutScanner.lastLine ?? this.stderrScanner.lastLine ?? `${gate} passed`;
  }

  excerpt(): string {
    const stderrText = this.stderrTail.text();
    const stdoutLines = this.stdoutTail.snapshot();
    if (stderrText.length === 0) return this.stdoutTail.text();
    if (stdoutLines.length === 0) return stderrText;
    const stderrLines = stderrText.split("\n");
    const maxPrefixLines = MAX_TAIL_LINES - stderrLines.length;
    const maxPrefixChars = MAX_TAIL_CHARS - stderrText.length - 1;
    if (maxPrefixLines <= 0 || maxPrefixChars <= 0) return stderrText;
    const prefix = takeTrailingLines(stdoutLines, maxPrefixLines, maxPrefixChars);
    if (prefix.length === 0) return stderrText;
    return `${prefix.join("\n")}\n${stderrText}`.trim();
  }
}

function takeTrailingLines(lines: readonly string[], maxLines: number, maxChars: number): string[] {
  const picked: string[] = [];
  let chars = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (picked.length >= maxLines) break;
    const line = lines[index]!;
    const added = line.length + (picked.length > 0 ? 1 : 0);
    if (chars + added > maxChars) break;
    picked.push(line);
    chars += added;
  }
  picked.reverse();
  return picked;
}

function stepEnv(step: QualityStep, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!step.isolateReportDir) return baseEnv;
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  delete env.STANDARDS_REPORT_DIR;
  return env;
}

function spawnExitCode(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: "inherit" });
    let settled = false;
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    child.on("error", () => finish(1));
    child.on("close", (code) => finish(code ?? 1));
  });
}

function spawnStreaming(
  step: QualityStep,
  options: ResolvedOptions,
  capture: OutputCapture,
): Promise<number> {
  return new Promise((resolve) => {
    const command = step.command[0];
    if (!command) {
      capture.pushError(`${step.gate}: empty command`);
      resolve(1);
      return;
    }
    const child = spawn(command, step.command.slice(1), {
      cwd: options.cwd,
      env: stepEnv(step, options.env),
      stdio: ["inherit", "pipe", "pipe"],
    });
    let settled = false;
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      capture.flush();
      resolve(code);
    };
    child.stdout.on("data", (chunk: Uint8Array) => {
      options.stdout.write(chunk);
      capture.pushStdout(chunk);
    });
    child.stderr.on("data", (chunk: Uint8Array) => {
      options.stderr.write(chunk);
      capture.pushStderr(chunk);
    });
    child.on("error", (error: Error) => {
      const detail = `${step.gate}: ${error.message}`;
      options.stderr.write(`${detail}\n`);
      capture.pushError(detail);
      finish(1);
    });
    child.on("close", (code) => finish(code ?? 1));
  });
}

function cleanupExcerptDir(
  dir: string | undefined,
  gate: string,
  stderr: Pick<NodeJS.WriteStream, "write">,
): void {
  if (dir === undefined) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    stderr.write(
      `quality: warning: failed to clean up excerpt directory for ${gate} (${detail})\n`,
    );
  }
}

async function recordCustomStep(
  step: QualityStep,
  exitCode: number,
  durationMs: number,
  capture: OutputCapture,
  options: ResolvedOptions,
): Promise<void> {
  const status = exitCode === 0 ? "pass" : "failed";
  const summary = capture.summarize(step.gate, exitCode);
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
  let excerptDir: string | undefined;
  try {
    const excerpt = exitCode !== 0 ? capture.excerpt() : "";
    if (excerpt.length > 0) {
      const tempRoot = options.env.TMPDIR?.trim() || tmpdir();
      excerptDir = mkdtempSync(join(tempRoot, "waffle-quality-excerpt-"));
      const excerptPath = join(excerptDir, "excerpt.txt");
      writeFileSync(excerptPath, excerpt, "utf8");
      args.push("--excerpt-file", excerptPath);
    }
    const result = await startOwned([options.standardsBin].concat(args), {
      cwd: options.cwd,
      env: options.env,
      timeoutMs: options.recordTimeoutMs,
    }).result;
    if (result.timedOut) {
      options.stderr.write(
        `quality: warning: timed out recording ${step.gate} in standards report after ${options.recordTimeoutMs}ms\n`,
      );
      return;
    }
    if (result.exitCode !== 0 || result.stopped) {
      options.stderr.write(`quality: warning: failed to record ${step.gate} in standards report\n`);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    options.stderr.write(
      `quality: warning: failed to record ${step.gate} in standards report (${detail})\n`,
    );
  } finally {
    cleanupExcerptDir(excerptDir, step.gate, options.stderr);
  }
}

function runInherited(step: QualityStep, options: ResolvedOptions): Promise<number> {
  const command = step.command[0];
  if (!command) return Promise.resolve(1);
  return spawnExitCode(command, step.command.slice(1), options.cwd, stepEnv(step, options.env));
}

async function runRecorded(step: QualityStep, options: ResolvedOptions): Promise<number> {
  const startedAt = Date.now();
  const capture = new OutputCapture();
  const exitCode = await spawnStreaming(step, options, capture);
  const durationMs = Date.now() - startedAt;
  await recordCustomStep(step, exitCode, durationMs, capture, options);
  return exitCode;
}

export async function runQualitySteps(options: RunQualityOptions = {}): Promise<number> {
  const resolved: ResolvedOptions = {
    cwd: options.cwd ?? packageRoot,
    env: options.env ?? process.env,
    standardsBin: options.standardsBin ?? defaultStandardsBin,
    recordTimeoutMs: options.recordTimeoutMs ?? DEFAULT_RECORD_TIMEOUT_MS,
    stdout: options.stdout ?? process.stdout,
    stderr: options.stderr ?? process.stderr,
  };
  const stepList = options.steps ?? defaultSteps;
  const recording = Boolean(resolved.env.STANDARDS_REPORT_DIR?.trim());
  for (const step of stepList) {
    const exitCode =
      recording && !step.standardsNative
        ? await runRecorded(step, resolved)
        : await runInherited(step, resolved);
    if (exitCode !== 0) return exitCode;
  }
  return 0;
}

if (import.meta.main) {
  process.exitCode = await runQualitySteps();
}
