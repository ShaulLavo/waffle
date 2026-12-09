import { controlCas, controlLoad, type ControlCells } from "../control.ts";
import { numberIsSafeInteger, objectFreeze, RangeErrorConstructor } from "../intrinsics.ts";

/**
 * The process arbiter: one word per process row that orders exit against exec.
 *
 * `RUNNING` carries no payload: the running epoch is the image generation in the row's
 * `imageAdmission` word. `EXECING` carries the caller's thread id. `EXITING` may replace
 * `EXECING`; nothing replaces `EXITING` within an incarnation (row reuse zeroes it).
 */
export const ArbiterState = objectFreeze({
  RUNNING: 0,
  EXECING: 1 << 29,
  EXITING: 1 << 30,
} as const);

/** Thread ids are positive and below `2^29` (the wasi-threads limit), so they fit the payload. */
export const THREAD_ID_LIMIT = 1 << 29;
const PAYLOAD_MASK = THREAD_ID_LIMIT - 1;
const KIND_MASK = ArbiterState.EXECING | ArbiterState.EXITING;
/** The thread id of a process's initial thread; secondary threads count up from here. */
export const MAIN_THREAD_ID = 1;

type ArbiterKind = (typeof ArbiterState)[keyof typeof ArbiterState];

export interface ArbiterView {
  readonly kind: ArbiterKind;
  /** The thread id that sealed the exec while `kind` is `EXECING`, else `0`. */
  readonly tid: number;
}

export function readArbiter(arbiter: ControlCells): ArbiterView {
  const word = controlLoad(arbiter, 0);
  return { kind: (word & KIND_MASK) as ArbiterKind, tid: word & PAYLOAD_MASK };
}

export function isArbiterExiting(arbiter: ControlCells): boolean {
  return (controlLoad(arbiter, 0) & ArbiterState.EXITING) !== 0;
}

/**
 * Move the arbiter to `EXITING`. Every process-terminal writer calls this before any
 * destructive step. Returns whether this call made the transition (first claimant).
 */
export function claimArbiterExiting(arbiter: ControlCells): boolean {
  for (;;) {
    const previous = controlLoad(arbiter, 0);
    if ((previous & ArbiterState.EXITING) !== 0) return false;
    if (controlCas(arbiter, 0, previous, ArbiterState.EXITING) === previous) return true;
  }
}

function checkedThreadId(tid: number): number {
  if (!numberIsSafeInteger(tid) || tid <= 0 || tid >= THREAD_ID_LIMIT)
    throw new RangeErrorConstructor(`thread id out of range: ${tid}`);
  return tid;
}

/** Seal exec for `tid`: `RUNNING → EXECING(tid)`. Fails against `EXECING` or `EXITING`. */
export function claimArbiterExecing(arbiter: ControlCells, tid: number): boolean {
  const execing = ArbiterState.EXECING | checkedThreadId(tid);
  return controlCas(arbiter, 0, ArbiterState.RUNNING, execing) === ArbiterState.RUNNING;
}

/**
 * Leave `EXECING(tid)` for `RUNNING`: a rolled-back exec, or a committed one whose successor
 * generation is already installed in `imageAdmission`. Fails when an exit overrode the exec.
 */
export function releaseArbiterExecing(arbiter: ControlCells, tid: number): boolean {
  const execing = ArbiterState.EXECING | checkedThreadId(tid);
  return controlCas(arbiter, 0, execing, ArbiterState.RUNNING) === execing;
}
