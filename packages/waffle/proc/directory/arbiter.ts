import { controlCas, controlLoad, type ControlCells } from "../control.ts";
import { numberIsSafeInteger, objectFreeze, RangeErrorConstructor } from "../intrinsics.ts";

/**
 * The process arbiter: one word per process row that orders exit against exec and selects the
 * terminal result.
 *
 * `RUNNING` carries no payload: the running epoch is the image generation in the row's
 * `imageAdmission` word. `EXECING` carries the caller's thread id. `EXITING` carries the selected
 * terminal result (an outcome value, `outcome.ts`) and may replace `EXECING`; nothing replaces
 * `EXITING` within an incarnation (row reuse zeroes it).
 */
export const ArbiterState = objectFreeze({
  RUNNING: 0,
  EXECING: 1 << 29,
  EXITING: 1 << 30,
} as const);

/** Bits below the state bits: `EXECING`'s thread id or `EXITING`'s selection. */
const PAYLOAD_BITS = 29;
/** Thread ids are positive and below `2^29` (the wasi-threads limit), so they fit the payload. */
export const THREAD_ID_LIMIT = 1 << PAYLOAD_BITS;
/** Selections are nonzero and below `2^29`: `EXITING`'s payload. */
export const SELECTION_LIMIT = 1 << PAYLOAD_BITS;
const PAYLOAD_MASK = (1 << PAYLOAD_BITS) - 1;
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
  const kind = (word & KIND_MASK) as ArbiterKind;
  return { kind, tid: kind === ArbiterState.EXECING ? word & PAYLOAD_MASK : 0 };
}

export function isArbiterExiting(arbiter: ControlCells): boolean {
  return (controlLoad(arbiter, 0) & ArbiterState.EXITING) !== 0;
}

/** The terminal result selected under `EXITING`, or undefined while the process runs or execs. */
export function arbiterSelection(arbiter: ControlCells): number | undefined {
  const word = controlLoad(arbiter, 0);
  return (word & ArbiterState.EXITING) === 0 ? undefined : word & PAYLOAD_MASK;
}

export interface ArbiterSelection {
  /** The selected result: this caller's, or the earlier selection that won. */
  readonly selection: number;
  /** Whether this call made the selection. */
  readonly own: boolean;
}

/**
 * Select the terminal result: move the arbiter to `EXITING(selection)`, which also refuses any
 * later exec seal and image start. The first selection wins in this one transition; later
 * callers get it back. Every process-terminal writer selects before any destructive step.
 */
export function selectArbiterExit(arbiter: ControlCells, selection: number): ArbiterSelection {
  if (!numberIsSafeInteger(selection) || selection <= 0 || selection >= SELECTION_LIMIT)
    throw new RangeErrorConstructor(`terminal selection out of range: ${selection}`);
  for (;;) {
    const previous = controlLoad(arbiter, 0);
    if ((previous & ArbiterState.EXITING) !== 0)
      return { selection: previous & PAYLOAD_MASK, own: false };
    if (controlCas(arbiter, 0, previous, ArbiterState.EXITING | selection) === previous)
      return { selection, own: true };
  }
}

/**
 * Whether images of `generation` may start: the arbiter is `RUNNING` and `imageAdmission` still
 * names `generation`. The owner reads it before granting a start permit and the image's Worker
 * reads it again after observing the grant: the Worker's read orders the start against exit and
 * exec seals written from other realms.
 */
export function epochAdmits(
  arbiter: ControlCells,
  admission: ControlCells,
  generation: number,
): boolean {
  // Arbiter first: an exec installs its successor generation before it releases `EXECING`.
  if (controlLoad(arbiter, 0) !== ArbiterState.RUNNING) return false;
  return controlLoad(admission, 0) === generation;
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
