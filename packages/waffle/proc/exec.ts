import { EINTR } from "../core/control/errno.js";
import { ExecutionUnwind } from "../core/unwind.js";
import { controlLoad, controlWait, type ControlCells } from "./control.js";
import {
  Int32ArrayConstructor,
  Uint8ArrayConstructor,
  atomicsAdd,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  decodeUtf8,
  encodeUtf8Prefix,
  objectFreeze,
  stringIncludes,
  typedArraySet,
  typedArrayLength,
} from "./intrinsics.ts";
import { describeStartError, START_DIAGNOSTIC_BYTES } from "./start-diagnostic.ts";

/** Int32 words ahead of the diagnostic bytes of an exec completion buffer. */
const ExecCompletionWord = objectFreeze({ STATE: 0, RESULT: 1, LENGTH: 2 } as const);
const EXEC_COMPLETION_WORDS = 3;
/** Values of `ExecCompletionWord.STATE`. */
const ExecCompletionState = objectFreeze({ PENDING: 0, PUBLISHED: 1 } as const);
const EXEC_COMPLETION_DIAGNOSTIC_AT = 12;
const EXEC_COMPLETION_CLEAR = 0;
export const EXEC_COMPLETION_BYTES = EXEC_COMPLETION_DIAGNOSTIC_AT + START_DIAGNOSTIC_BYTES;
export const EXEC_ACCESS_COMPLETION_BYTES = 8;
export const EXEC_ACCESS_CELL = { STATE: 0, RESULT: 1 } as const;
/** `EXEC_ACCESS_CELL.RESULT` of a request not yet answered. */
export const EXEC_ACCESS_NO_RESULT = 0;
export const ExecAccessState = { PENDING: 0, DONE: 1, CANCELLED: 2 } as const;

export function isValidExecAccessInput(path: string, cwd: string): boolean {
  if (!path || stringIncludes(path, "\0")) return false;
  if (cwd === "") return true;
  return cwd[0] === "/" && !stringIncludes(cwd, "\0");
}

export interface ExecAccessWaitHooks {
  submit(): { poll(): number | undefined; cancel(): number | undefined };
  registerRevocation?(hook: () => void): () => void;
  checkFatal(): void;
  afterJobControlAction(): void;
  pending(): boolean;
  wait?(milliseconds: number, word: ControlCells, expected: number): void;
}

/** Sample-before-check wait for Worker `runtime_proc.exec_access` with zero timer backstop. */
export function waitForExecAccess(wake: Int32Array, hooks: ExecAccessWaitHooks): number {
  const unregister = hooks.registerRevocation?.(() => {
    atomicsAdd(wake, 0, 1);
    atomicsNotify(wake, 0);
  });
  let ticket: ReturnType<ExecAccessWaitHooks["submit"]> | undefined;
  let settled = false;
  try {
    ticket = hooks.submit();
    for (;;) {
      const sequence = controlLoad(wake, 0);
      hooks.checkFatal();
      hooks.afterJobControlAction();
      const ready = ticket.poll();
      if (ready !== undefined) {
        settled = true;
        return ready;
      }
      if (hooks.pending()) {
        const raced = ticket.cancel();
        settled = true;
        return raced ?? -EINTR;
      }
      if (hooks.wait) hooks.wait(Infinity, wake, sequence);
      else controlWait(wake, 0, sequence);
    }
  } finally {
    if (ticket && !settled) ticket.cancel();
    unregister?.();
  }
}

export class ProcessReplaced extends ExecutionUnwind {}

export function publishExecCompletion(
  buffer: SharedArrayBuffer,
  result: number,
  error?: unknown,
): void {
  const words = new Int32ArrayConstructor(buffer, 0, EXEC_COMPLETION_WORDS);
  if (atomicsLoad(words, ExecCompletionWord.STATE) !== ExecCompletionState.PENDING) return;
  const bytes = new Uint8ArrayConstructor(
    buffer,
    EXEC_COMPLETION_DIAGNOSTIC_AT,
    START_DIAGNOSTIC_BYTES,
  );
  const diagnostic = encodeUtf8Prefix(
    error === undefined ? "" : describeStartError(error),
    START_DIAGNOSTIC_BYTES,
  );
  typedArraySet(bytes, diagnostic);
  const length = typedArrayLength(diagnostic);
  atomicsStore(words, ExecCompletionWord.LENGTH, length);
  atomicsStore(words, ExecCompletionWord.RESULT, result);
  atomicsStore(words, ExecCompletionWord.STATE, ExecCompletionState.PUBLISHED);
}

/** Return a completion buffer to its pending state before the next fork-exec resolve. */
export function resetExecCompletion(buffer: SharedArrayBuffer): void {
  const words = new Int32ArrayConstructor(buffer, 0, EXEC_COMPLETION_WORDS);
  atomicsStore(words, ExecCompletionWord.STATE, ExecCompletionState.PENDING);
  atomicsStore(words, ExecCompletionWord.RESULT, EXEC_COMPLETION_CLEAR);
  atomicsStore(words, ExecCompletionWord.LENGTH, EXEC_COMPLETION_CLEAR);
}

export function readExecCompletion(
  buffer: SharedArrayBuffer,
): { readonly result: number; readonly diagnostic: string } | null {
  const words = new Int32ArrayConstructor(buffer, 0, EXEC_COMPLETION_WORDS);
  if (atomicsLoad(words, ExecCompletionWord.STATE) === ExecCompletionState.PENDING) return null;
  const length = atomicsLoad(words, ExecCompletionWord.LENGTH);
  const copy = new Uint8ArrayConstructor(length);
  typedArraySet(copy, new Uint8ArrayConstructor(buffer, EXEC_COMPLETION_DIAGNOSTIC_AT, length));
  return { result: atomicsLoad(words, ExecCompletionWord.RESULT), diagnostic: decodeUtf8(copy) };
}
