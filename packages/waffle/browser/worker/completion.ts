import { drainDiagnostic } from "../diagnostic.js";
import type { Wasi } from "../../core/index.js";
import { waitStatus } from "../../proc/outcome.js";
import { describeStartError } from "../../proc/start-diagnostic.ts";
import { startFailure } from "../../proc/start-failure.js";
import { ProcessExitKind, type ProcessExit } from "../../proc/types.js";
import type { VfsRuntimeClient as FilesystemClient } from "../../vfs/runtime-bridge.js";
import type { RuntimeWorkerMessage, SleepMode, WorkerResult } from "./contracts.js";
import { WorkerMessageType } from "./message-types.js";

// How a finished runtime Worker reports: its exit or start-failure message to the page, and the
// error text it writes as a diagnostic.

/** The generation of a process's first image; exec replacements count up from it. */
const FIRST_IMAGE_GENERATION = 1;
/** The exit status of a first image that failed after entering its program. */
const EXIT_STATUS_FAILURE = 1;
/** The exit status of a failure before entry, or of a replacement image that failed. */
const EXIT_STATUS_CANNOT_EXECUTE = 126;

export function workerFinishResult(
  result: WorkerResult,
  started: boolean,
  generation = FIRST_IMAGE_GENERATION,
) {
  const firstImageEntered = started && generation === FIRST_IMAGE_GENERATION;
  const errorCode = firstImageEntered ? EXIT_STATUS_FAILURE : EXIT_STATUS_CANNOT_EXECUTE;
  const ownCode = "code" in result ? result.code : errorCode;
  const replacementFailure = generation > FIRST_IMAGE_GENERATION && "error" in result;
  const ownSignal = "signal" in result ? result.signal : undefined;
  const startupFailure = "error" in result && !started;
  const exit: Pick<ProcessExit, "kind" | "code"> =
    ownSignal === undefined
      ? { kind: ProcessExitKind.EXITED, code: ownCode }
      : { kind: ProcessExitKind.SIGNALED, code: ownSignal };
  const ownResult = startupFailure && !replacementFailure ? startFailure(result.error) : exit;
  const startupDiagnostic = startupFailure ? describeStartError(result.error) : undefined;
  return { ownCode, ownSignal, startupFailure, ownResult, startupDiagnostic, replacementFailure };
}
export function workerCompletionMessage(
  result: WorkerResult,
  completed: ProcessExit,
  state: {
    legacy: boolean;
    settled: boolean;
    runtime: boolean;
    startupFailure: boolean;
    replacementFailure: boolean;
    startupDiagnostic?: string;
    sleep: SleepMode;
    cleanupErrors: string[];
  },
): RuntimeWorkerMessage {
  const code = waitStatus(completed);
  const signal = completed.kind === ProcessExitKind.SIGNALED ? completed.code : undefined;
  const diagnostics = state.cleanupErrors.length ? { cleanupErrors: state.cleanupErrors } : {};
  if (
    "error" in result &&
    (state.replacementFailure ||
      (!state.legacy && !state.settled && completed.kind !== ProcessExitKind.SIGNALED) ||
      (state.runtime && state.startupFailure && completed.kind === ProcessExitKind.START_FAILED))
  ) {
    return {
      type: WorkerMessageType.ERROR,
      code,
      errno: completed.kind === ProcessExitKind.START_FAILED ? completed.error : undefined,
      message: describeStartError(result.error, false),
      diagnostic: state.startupDiagnostic ?? describeStartError(result.error),
      sleep: state.sleep,
      ...diagnostics,
    };
  }
  return { type: WorkerMessageType.EXIT, code, signal, sleep: state.sleep, ...diagnostics };
}

/** `Name: message` plus the first stack frames. */
export function describeWorkerError(err: unknown): string {
  try {
    return workerErrorText(err);
  } catch {
    return describeStartError(err);
  }
}
function stripErrorHeader(stack: string, err: Error, head: string): string {
  if (stack === head || (err.message === "" && stack === err.name)) return "";
  if (stack.startsWith(`${head}\n`)) return stack.slice(head.length + 1);
  if (stack.startsWith(`${head}\r\n`)) return stack.slice(head.length + 2);
  if (err.message === "" && stack.startsWith(`${err.name}\n`))
    return stack.slice(err.name.length + 1);
  if (err.message === "" && stack.startsWith(`${err.name}\r\n`))
    return stack.slice(err.name.length + 2);
  return stack;
}
function workerErrorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const head = `${err.name}: ${err.message}`;
  const body = stripErrorHeader(err.stack ?? "", err, head);
  const frames = body
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 15);
  return frames.length ? `${head}\n${frames.map((frame) => `    ${frame}`).join("\n")}` : head;
}

export function writeRuntimeDiagnostic(
  error: unknown,
  _wasi: Wasi | null,
  _fs: FilesystemClient,
  write: (data: Uint8Array) => number,
): void | Promise<void> {
  const bytes = new TextEncoder().encode(`${describeWorkerError(error)}\n`);
  return drainDiagnostic(bytes, write);
}
