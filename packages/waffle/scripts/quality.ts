import {
  closeSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { CommandCleanupError, startOwned } from "./owned-command.ts";

export interface QualityStep {
  readonly gate: string;
  readonly command: readonly string[];
  readonly standardsNative: boolean;
  readonly isolateReportDir?: boolean;
  /** Runs alone in its own serial phase after all preceding phases complete and drain. */
  readonly exclusive?: boolean;
}

type WritableLike = Pick<NodeJS.WriteStream, "write"> & {
  readonly destroyed?: boolean;
  readonly writableEnded?: boolean;
  readonly errored?: unknown;
};

export interface RunQualityOptions {
  readonly steps?: readonly QualityStep[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly standardsBin?: string;
  readonly recordTimeoutMs?: number;
  readonly concurrency?: number;
  readonly signal?: AbortSignal;
  readonly stdout?: WritableLike;
  readonly stderr?: WritableLike;
}

interface ResolvedOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly standardsBin: string;
  readonly recordTimeoutMs: number;
  readonly concurrency: number;
  readonly stdout: WritableLike;
  readonly stderr: WritableLike;
}

const packageRoot = join(import.meta.dir, "..");
const defaultStandardsBin = join(packageRoot, "..", "..", "node_modules", ".bin", "standards");

const MAX_TAIL_LINES = 30;
const MAX_TAIL_CHARS = 2000;
const MAX_SUMMARY_LINE_CHARS = 512;
const DEFAULT_RECORD_TIMEOUT_MS = 15_000;
const DEFAULT_CONCURRENCY = 6;
const DEFAULT_STEP_TIMEOUT_MS = 60 * 60 * 1000;
const SPOOL_READ_CHUNK_BYTES = 64 * 1024;
const STREAM_STDOUT = 0;
const STREAM_STDERR = 1;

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

function readExact(fd: number, target: Uint8Array): number {
  let offset = 0;
  while (offset < target.byteLength) {
    const bytes = readSync(fd, target, offset, target.byteLength - offset, null);
    if (bytes === 0) break;
    offset += bytes;
  }
  return offset;
}

function isTerminalStream(target: WritableLike): boolean {
  return Boolean(target.destroyed || target.writableEnded || target.errored);
}

function isBrokenPipeError(error: unknown): boolean {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return code === "EPIPE" || code === "ERR_STREAM_DESTROYED";
}

function isCleanDestroyCallback(target: Writable, error: unknown): boolean {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return code === "ERR_STREAM_DESTROYED" && target.errored === null && target.destroyed;
}

/**
 * Session-scoped destination wrapper for spool replay. Keeps one error/close/finish subscription
 * attached to a Node/Bun `Writable` across the replay phase and awaits each write callback through
 * terminal error/close settlement, while falling back to direct `write()` on minimal test doubles.
 */
class ReplaySink {
  closed: boolean;
  private readonly stream: Writable | undefined;
  private readonly waiters = new Set<() => void>();
  private sawErrorEvent = false;
  private sawCloseEvent = false;
  private hasFatalError = false;
  private fatalError: unknown;

  private readonly onError = (error: unknown): void => {
    this.sawErrorEvent = true;
    this.closed = true;
    if (!isBrokenPipeError(error) && !this.hasFatalError) {
      this.hasFatalError = true;
      this.fatalError = error;
    }
    this.notify();
  };

  private readonly onClose = (): void => {
    this.sawCloseEvent = true;
    this.closed = true;
    this.notify();
  };

  private readonly onFinish = (): void => {
    this.closed = true;
    this.notify();
  };

  constructor(private readonly target: WritableLike) {
    this.closed = isTerminalStream(target);
    if (target.errored && !isBrokenPipeError(target.errored)) {
      this.hasFatalError = true;
      this.fatalError = target.errored;
    }
    if (target instanceof Writable) {
      this.stream = target;
      target.on("error", this.onError);
      target.on("close", this.onClose);
      target.on("finish", this.onFinish);
    }
  }

  dispose(): void {
    if (this.stream === undefined) return;
    this.stream.off("error", this.onError);
    this.stream.off("close", this.onClose);
    this.stream.off("finish", this.onFinish);
    this.waiters.clear();
  }

  async write(chunk: Uint8Array, signal: AbortSignal): Promise<boolean> {
    if (this.hasFatalError) throw this.fatalError;
    if (this.closed || signal.aborted) return false;
    if (isTerminalStream(this.target)) {
      this.closed = true;
      if (this.target.errored && !isBrokenPipeError(this.target.errored)) {
        throw this.target.errored;
      }
      return false;
    }
    if (this.stream === undefined) return this.writeMinimal(chunk);
    return this.writeWritable(this.stream, chunk, signal);
  }

  private notify(): void {
    for (const waiter of this.waiters) waiter();
  }

  private writeMinimal(chunk: Uint8Array): boolean {
    try {
      this.target.write(chunk);
    } catch (error) {
      this.closed = true;
      if (isBrokenPipeError(error)) return false;
      throw error;
    }
    if (isTerminalStream(this.target)) {
      this.closed = true;
      return false;
    }
    return true;
  }

  private writeWritable(
    target: Writable,
    chunk: Uint8Array,
    signal: AbortSignal,
  ): Promise<boolean> {
    const done = Promise.withResolvers<boolean>();
    let settled = false;
    let callbackDone = false;
    let hasCallbackError = false;
    let callbackError: unknown;

    const settle = (canContinue: boolean, error?: unknown): void => {
      if (settled) return;
      settled = true;
      this.waiters.delete(tryFinish);
      signal.removeEventListener("abort", onAbort);
      if (error !== undefined && !isBrokenPipeError(error)) {
        done.reject(error);
        return;
      }
      done.resolve(canContinue);
    };

    const tryFinish = (): void => {
      if (settled) return;
      if (this.hasFatalError) {
        settle(false, this.fatalError);
        return;
      }
      const callbackSettled =
        this.sawErrorEvent || this.sawCloseEvent || isCleanDestroyCallback(target, callbackError);
      if (hasCallbackError && callbackSettled) {
        settle(false, callbackError);
        return;
      }
      if (hasCallbackError) return;
      if (this.closed) {
        settle(false);
        return;
      }
      if (!callbackDone) return;
      if (isTerminalStream(target)) {
        this.closed = true;
        settle(false);
        return;
      }
      settle(true);
    };

    const onAbort = (): void => settle(false);
    const onWriteComplete = (error: Error | null | undefined): void => {
      callbackDone = true;
      if (error !== null && error !== undefined) {
        hasCallbackError = true;
        callbackError = error;
        this.closed = true;
      }
      tryFinish();
    };
    this.waiters.add(tryFinish);
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      target.write(chunk, onWriteComplete);
    } catch (error) {
      this.waiters.delete(tryFinish);
      signal.removeEventListener("abort", onAbort);
      this.closed = true;
      if (isBrokenPipeError(error)) return Promise.resolve(false);
      return Promise.reject(error);
    }
    tryFinish();
    return done.promise;
  }
}

async function pumpFrame(
  readFd: number,
  sink: ReplaySink,
  length: number,
  scratch: Uint8Array,
  signal: AbortSignal,
): Promise<boolean> {
  let remaining = length;
  while (remaining > 0) {
    if (signal.aborted) return false;
    const slice = scratch.subarray(0, Math.min(remaining, scratch.byteLength));
    const readBytes = readExact(readFd, slice);
    if (readBytes === 0) return false;
    remaining -= readBytes;
    if (sink.closed) continue;
    await sink.write(slice.slice(0, readBytes), signal);
  }
  return true;
}
function writeAll(fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.byteLength) {
    offset += writeSync(fd, bytes, offset, bytes.byteLength - offset);
  }
}

/**
 * Disk-backed ordered output spool for a single parallel step. Streams framed chunks straight to
 * an owned temp file so noisy completed gates never hold unbounded output in heap memory while
 * waiting for an earlier step to finish.
 */
class SpoolOutput {
  private readonly header = new Uint8Array(5);
  private readonly headerView = new DataView(this.header.buffer);
  private fd: number | undefined;
  private hasData = false;

  constructor(private readonly path: string) {}

  readonly stdout: Pick<NodeJS.WriteStream, "write"> = {
    write: (data: Uint8Array | string): boolean => {
      this.append(STREAM_STDOUT, data);
      return true;
    },
  };

  readonly stderr: Pick<NodeJS.WriteStream, "write"> = {
    write: (data: Uint8Array | string): boolean => {
      this.append(STREAM_STDERR, data);
      return true;
    },
  };

  close(): void {
    if (this.fd === undefined) return;
    closeSync(this.fd);
    this.fd = undefined;
  }

  async flushTo(stdout: ReplaySink, stderr: ReplaySink, signal: AbortSignal): Promise<void> {
    this.close();
    if (!this.hasData) return;
    const readFd = openSync(this.path, "r");
    const header = new Uint8Array(5);
    const view = new DataView(header.buffer);
    const scratch = new Uint8Array(SPOOL_READ_CHUNK_BYTES);
    try {
      for (;;) {
        if (signal.aborted || (stdout.closed && stderr.closed)) break;
        const readHeader = readExact(readFd, header);
        if (readHeader < 5) break;
        const target = header[0] === STREAM_STDOUT ? stdout : stderr;
        const ok = await pumpFrame(readFd, target, view.getUint32(1, false), scratch, signal);
        if (!ok) break;
      }
    } finally {
      closeSync(readFd);
      unlinkSync(this.path);
      this.hasData = false;
    }
  }

  private append(streamId: number, data: Uint8Array | string): void {
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    if (bytes.byteLength === 0) return;
    this.fd ??= openSync(this.path, "w");
    this.header[0] = streamId;
    this.headerView.setUint32(1, bytes.byteLength, false);
    writeAll(this.fd, this.header);
    writeAll(this.fd, bytes);
    this.hasData = true;
  }
}

async function spawnStep(
  step: QualityStep,
  options: ResolvedOptions,
  capture: OutputCapture | undefined,
  signal: AbortSignal,
  onFailure: () => void,
): Promise<number> {
  const command = step.command[0];
  if (!command) {
    capture?.pushError(`${step.gate}: empty command`);
    onFailure();
    return 1;
  }
  if (signal.aborted) return 1;
  let owned;
  try {
    owned = startOwned(step.command, {
      cwd: options.cwd,
      env: stepEnv(step, options.env),
      output: "pipe",
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      signal,
      onStdout: (chunk) => {
        options.stdout.write(chunk);
        capture?.pushStdout(chunk);
      },
      onStderr: (chunk) => {
        options.stderr.write(chunk);
        capture?.pushStderr(chunk);
      },
    });
  } catch (error) {
    onFailure();
    if (signal.aborted) {
      capture?.flush();
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    const detail = `${step.gate}: ${message}`;
    options.stderr.write(`${detail}\n`);
    capture?.pushError(detail);
    capture?.flush();
    return 1;
  }
  // Close Phase 1 admission as soon as the leader exits nonzero, even while descendants retire.
  void owned.exited.then(
    (code) => {
      if (code !== 0) onFailure();
    },
    () => onFailure(),
  );
  try {
    const result = await owned.result;
    capture?.flush();
    const exitCode = result.stopped ? 1 : result.exitCode;
    if (exitCode !== 0) onFailure();
    return exitCode;
  } catch (error) {
    onFailure();
    throw error;
  }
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
  let cleanupError: CommandCleanupError | undefined;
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
    if (error instanceof CommandCleanupError) {
      cleanupError = error;
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    options.stderr.write(
      `quality: warning: failed to record ${step.gate} in standards report (${detail})\n`,
    );
  } finally {
    if (cleanupError === undefined) {
      cleanupExcerptDir(excerptDir, step.gate, options.stderr);
    } else if (excerptDir !== undefined) {
      options.stderr.write(
        `quality: retained excerpt directory for ${step.gate} after failed recorder retirement: ${excerptDir}\n`,
      );
    }
  }
}

interface StepOutcome {
  readonly exitCode: number;
  readonly spool?: SpoolOutput;
}

async function runSingleStep(
  step: QualityStep,
  options: ResolvedOptions,
  recording: boolean,
  signal: AbortSignal,
  spool: SpoolOutput | undefined,
  onFailure: () => void,
): Promise<StepOutcome> {
  const stepOptions = spool ? { ...options, stdout: spool.stdout, stderr: spool.stderr } : options;
  try {
    if (!recording || step.standardsNative) {
      const exitCode = await spawnStep(step, stepOptions, undefined, signal, onFailure);
      return { exitCode, spool };
    }
    const startedAt = Date.now();
    const capture = new OutputCapture();
    const exitCode = await spawnStep(step, stepOptions, capture, signal, onFailure);
    const durationMs = Date.now() - startedAt;
    if (!signal.aborted) {
      await recordCustomStep(step, exitCode, durationMs, capture, stepOptions, signal);
    }
    return { exitCode, spool };
  } catch (error) {
    onFailure();
    throw error;
  } finally {
    spool?.close();
  }
}

function partitionPhases(steps: readonly QualityStep[]): QualityStep[][] {
  const phases: QualityStep[][] = [];
  let current: QualityStep[] = [];
  for (const step of steps) {
    if (!step.exclusive) {
      current.push(step);
      continue;
    }
    if (current.length > 0) {
      phases.push(current);
      current = [];
    }
    phases.push([step]);
  }
  if (current.length > 0) phases.push(current);
  return phases;
}

function resolveConcurrency(value: number | undefined): number {
  const raw = value ?? DEFAULT_CONCURRENCY;
  if (!Number.isInteger(raw) || raw < 1) {
    throw new RangeError(`Invalid quality concurrency: ${String(raw)}`);
  }
  return raw;
}

function cleanupSpoolDir(
  spoolDir: string | undefined,
  stderr: Pick<NodeJS.WriteStream, "write">,
): void {
  if (spoolDir === undefined) return;
  try {
    rmSync(spoolDir, { recursive: true, force: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    stderr.write(`quality: warning: failed to clean up output spool directory (${detail})\n`);
  }
}

function firstWorkerError(settled: readonly PromiseSettledResult<void>[]): unknown {
  let cleanupError: CommandCleanupError | undefined;
  let firstError: unknown;
  let hasError = false;
  for (const item of settled) {
    if (item.status === "fulfilled") continue;
    if (item.reason instanceof CommandCleanupError) cleanupError ??= item.reason;
    if (!hasError) {
      hasError = true;
      firstError = item.reason;
    }
  }
  return cleanupError ?? (hasError ? firstError : undefined);
}

async function runPhase(
  steps: readonly QualityStep[],
  options: ResolvedOptions,
  recording: boolean,
  signal: AbortSignal,
): Promise<number> {
  const limit = Math.min(options.concurrency, steps.length);
  const tempRoot = options.env.TMPDIR?.trim() || tmpdir();
  const spoolDir = limit > 1 ? mkdtempSync(join(tempRoot, "waffle-quality-output-")) : undefined;
  const spools: (SpoolOutput | undefined)[] = Array.from({ length: steps.length });
  const outcomes: (StepOutcome | undefined)[] = Array.from({ length: steps.length });
  let nextIndex = 0;
  let nextFlush = 0;
  let failed = false;

  const stdoutSink = spoolDir ? new ReplaySink(options.stdout) : undefined;
  let stderrSink = stdoutSink;
  if (spoolDir && options.stderr !== options.stdout) {
    stderrSink = new ReplaySink(options.stderr);
  }
  let flushChain: Promise<void> = Promise.resolve();
  let flushError: unknown;
  let hasFlushError = false;
  const recordFlushError = (error: unknown): void => {
    if (!hasFlushError) {
      hasFlushError = true;
      flushError = error;
    }
    failed = true;
  };
  const flushSpool = async (spool: SpoolOutput | undefined): Promise<void> => {
    if (spool === undefined || stdoutSink === undefined || stderrSink === undefined) return;
    await spool.flushTo(stdoutSink, stderrSink, signal);
  };
  const drainReady = async (): Promise<void> => {
    while (!hasFlushError && nextFlush < outcomes.length && outcomes[nextFlush] !== undefined) {
      const target = outcomes[nextFlush]!;
      nextFlush += 1;
      await flushSpool(target.spool);
    }
  };
  const scheduleFlush = (): Promise<void> => {
    flushChain = flushChain.then(drainReady).catch(recordFlushError);
    return flushChain;
  };

  const worker = async (): Promise<void> => {
    while (!failed && !signal.aborted && nextIndex < steps.length) {
      const index = nextIndex;
      nextIndex += 1;
      const spool = spoolDir ? new SpoolOutput(join(spoolDir, `step-${index}.spool`)) : undefined;
      spools[index] = spool;
      const outcome = await runSingleStep(steps[index]!, options, recording, signal, spool, () => {
        failed = true;
      });
      outcomes[index] = outcome;
      void scheduleFlush();
    }
  };

  try {
    const settled = await Promise.allSettled(Array.from({ length: limit }, () => worker()));
    await flushChain;
    for (let index = nextFlush; !hasFlushError && index < outcomes.length; index += 1) {
      await flushSpool(outcomes[index]?.spool).catch(recordFlushError);
    }
    const workerError = firstWorkerError(settled);
    if (workerError !== undefined) throw workerError;
    if (hasFlushError) throw flushError;
    const firstFailure = outcomes.find(
      (outcome) => outcome !== undefined && outcome.exitCode !== 0,
    );
    return firstFailure?.exitCode ?? 0;
  } finally {
    for (const spool of spools) spool?.close();
    stdoutSink?.dispose();
    if (stderrSink !== stdoutSink) stderrSink?.dispose();
    cleanupSpoolDir(spoolDir, options.stderr);
  }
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
    concurrency: resolveConcurrency(options.concurrency),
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
