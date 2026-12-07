import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { confirmsRetirement, retireCommandGroup, startOwned } from "./owned-command.ts";

export interface QualityStep {
  readonly gate: string;
  readonly command: readonly string[];
  readonly standardsNative: boolean;
  readonly isolateReportDir?: boolean;
  /** Runs alone in its own serial phase after all preceding phases complete and drain. */
  readonly exclusive?: boolean;
}

export interface RunQualityOptions {
  readonly steps?: readonly QualityStep[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly standardsBin?: string;
  readonly recordTimeoutMs?: number;
  readonly concurrency?: number;
  readonly signal?: AbortSignal;
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly stderr?: Pick<NodeJS.WriteStream, "write">;
}

interface ResolvedOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly standardsBin: string;
  readonly recordTimeoutMs: number;
  readonly concurrency: number;
  readonly stdout: Pick<NodeJS.WriteStream, "write">;
  readonly stderr: Pick<NodeJS.WriteStream, "write">;
}

const packageRoot = join(import.meta.dir, "..");
const defaultStandardsBin = join(packageRoot, "..", "..", "node_modules", ".bin", "standards");

const MAX_TAIL_LINES = 30;
const MAX_TAIL_CHARS = 2000;
const MAX_SUMMARY_LINE_CHARS = 512;
const DEFAULT_RECORD_TIMEOUT_MS = 15_000;
const DEFAULT_CONCURRENCY = 6;
const INTERRUPT_GRACE_MS = 2000;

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
    exclusive: true,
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

class BufferedOutput {
  private readonly chunks: {
    readonly stream: "stdout" | "stderr";
    readonly data: Uint8Array | string;
  }[] = [];

  readonly stdout: Pick<NodeJS.WriteStream, "write"> = {
    write: (data: Uint8Array | string): boolean => {
      this.chunks.push({ stream: "stdout", data });
      return true;
    },
  };

  readonly stderr: Pick<NodeJS.WriteStream, "write"> = {
    write: (data: Uint8Array | string): boolean => {
      this.chunks.push({ stream: "stderr", data });
      return true;
    },
  };

  flushTo(
    stdout: Pick<NodeJS.WriteStream, "write">,
    stderr: Pick<NodeJS.WriteStream, "write">,
  ): void {
    for (const chunk of this.chunks) {
      if (chunk.stream === "stdout") stdout.write(chunk.data);
      else stderr.write(chunk.data);
    }
    this.chunks.length = 0;
  }
}

function signalProcess(pid: number, detached: boolean, signal: NodeJS.Signals): void {
  try {
    process.kill(detached ? -pid : pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function spawnStep(
  step: QualityStep,
  options: ResolvedOptions,
  capture: OutputCapture | undefined,
  signal: AbortSignal,
): Promise<number> {
  return new Promise((resolve) => {
    const command = step.command[0];
    if (!command) {
      capture?.pushError(`${step.gate}: empty command`);
      resolve(1);
      return;
    }
    if (signal.aborted) {
      resolve(1);
      return;
    }
    const detached = confirmsRetirement();
    const child = spawn(command, step.command.slice(1), {
      cwd: options.cwd,
      env: stepEnv(step, options.env),
      detached,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let settled = false;
    let aborted = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      if (settled || aborted || child.pid === undefined) return;
      aborted = true;
      signalProcess(child.pid, detached, "SIGTERM");
      escalation = setTimeout(() => {
        if (child.pid !== undefined) signalProcess(child.pid, detached, "SIGKILL");
      }, INTERRUPT_GRACE_MS);
    };
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(escalation);
      signal.removeEventListener("abort", onAbort);
      const pid = child.pid;
      const done = (): void => {
        capture?.flush();
        resolve(aborted ? 1 : code);
      };
      if (aborted && detached && pid !== undefined) {
        void retireCommandGroup(pid).then(done, done);
        return;
      }
      done();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    child.stdout.on("data", (chunk: Uint8Array) => {
      options.stdout.write(chunk);
      capture?.pushStdout(chunk);
    });
    child.stderr.on("data", (chunk: Uint8Array) => {
      options.stderr.write(chunk);
      capture?.pushStderr(chunk);
    });
    child.on("error", (error: Error) => {
      const detail = `${step.gate}: ${error.message}`;
      options.stderr.write(`${detail}\n`);
      capture?.pushError(detail);
      finish(1);
    });
    child.on("close", (code, closeSignal) => {
      const exitCode = closeSignal ? 128 + constants.signals[closeSignal] : (code ?? 1);
      finish(exitCode);
    });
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
  signal: AbortSignal,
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
      signal,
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

interface StepOutcome {
  readonly exitCode: number;
  readonly buffer?: BufferedOutput;
}

async function runSingleStep(
  step: QualityStep,
  options: ResolvedOptions,
  recording: boolean,
  signal: AbortSignal,
  buffered: boolean,
): Promise<StepOutcome> {
  const buffer = buffered ? new BufferedOutput() : undefined;
  const stepOptions = buffer
    ? { ...options, stdout: buffer.stdout, stderr: buffer.stderr }
    : options;
  if (!recording || step.standardsNative) {
    const exitCode = await spawnStep(step, stepOptions, undefined, signal);
    return { exitCode, buffer };
  }
  const startedAt = Date.now();
  const capture = new OutputCapture();
  const exitCode = await spawnStep(step, stepOptions, capture, signal);
  const durationMs = Date.now() - startedAt;
  if (!signal.aborted) {
    await recordCustomStep(step, exitCode, durationMs, capture, stepOptions, signal);
  }
  return { exitCode, buffer };
}

function partitionPhases(steps: readonly QualityStep[]): QualityStep[][] {
  const phases: QualityStep[][] = [];
  let current: QualityStep[] = [];
  for (const step of steps) {
    if (step.exclusive) {
      if (current.length > 0) {
        phases.push(current);
        current = [];
      }
      phases.push([step]);
      continue;
    }
    current.push(step);
  }
  if (current.length > 0) phases.push(current);
  return phases;
}

async function runPhase(
  steps: readonly QualityStep[],
  options: ResolvedOptions,
  recording: boolean,
  signal: AbortSignal,
): Promise<number> {
  const limit = Math.max(1, Math.min(options.concurrency, steps.length));
  const buffered = limit > 1;
  const outcomes: (StepOutcome | undefined)[] = Array.from({ length: steps.length });
  let nextIndex = 0;
  let nextFlush = 0;
  let failed = false;

  const flushReady = (): void => {
    while (nextFlush < outcomes.length && outcomes[nextFlush] !== undefined) {
      outcomes[nextFlush]!.buffer?.flushTo(options.stdout, options.stderr);
      nextFlush += 1;
    }
  };

  const worker = async (): Promise<void> => {
    while (!failed && !signal.aborted && nextIndex < steps.length) {
      const index = nextIndex;
      nextIndex += 1;
      const outcome = await runSingleStep(steps[index]!, options, recording, signal, buffered);
      outcomes[index] = outcome;
      if (outcome.exitCode !== 0) failed = true;
      flushReady();
    }
  };

  await Promise.all(Array.from({ length: limit }, () => worker()));
  for (let index = nextFlush; index < outcomes.length; index += 1) {
    outcomes[index]?.buffer?.flushTo(options.stdout, options.stderr);
  }
  const firstFailure = outcomes.find((outcome) => outcome !== undefined && outcome.exitCode !== 0);
  return firstFailure?.exitCode ?? 0;
}

function interruptedExitCode(signal: NodeJS.Signals | undefined, fallback: number): number {
  return signal !== undefined ? 128 + constants.signals[signal] : fallback;
}

export async function runQualitySteps(options: RunQualityOptions = {}): Promise<number> {
  const resolved: ResolvedOptions = {
    cwd: options.cwd ?? packageRoot,
    env: options.env ?? process.env,
    standardsBin: options.standardsBin ?? defaultStandardsBin,
    recordTimeoutMs: options.recordTimeoutMs ?? DEFAULT_RECORD_TIMEOUT_MS,
    concurrency: options.concurrency ?? DEFAULT_CONCURRENCY,
    stdout: options.stdout ?? process.stdout,
    stderr: options.stderr ?? process.stderr,
  };
  const stepList = options.steps ?? defaultSteps;
  const recording = Boolean(resolved.env.STANDARDS_REPORT_DIR?.trim());
  const controller = new AbortController();
  let interruptedSignal: NodeJS.Signals | undefined;
  const onInt = (): void => {
    interruptedSignal ??= "SIGINT";
    controller.abort();
  };
  const onTerm = (): void => {
    interruptedSignal ??= "SIGTERM";
    controller.abort();
  };
  const onExternalAbort = (): void => controller.abort();
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  if (options.signal?.aborted) controller.abort();

  try {
    for (const phase of partitionPhases(stepList)) {
      if (controller.signal.aborted) break;
      const exitCode = await runPhase(phase, resolved, recording, controller.signal);
      if (exitCode !== 0) return interruptedExitCode(interruptedSignal, exitCode);
    }
    return interruptedExitCode(interruptedSignal, controller.signal.aborted ? 1 : 0);
  } finally {
    process.removeListener("SIGINT", onInt);
    process.removeListener("SIGTERM", onTerm);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}

if (import.meta.main) {
  process.exitCode = await runQualitySteps();
}
