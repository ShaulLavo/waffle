import { ErrnoName } from "../core/control/errno-name.ts";
import { allocateSharedControl } from "../memory/control.ts";
import { requireBootstrapClaim, type BootstrapClaimed } from "../core/control/bootstrap-claim.ts";
import { startFailureName, startFailureErrno } from "./start-errno.ts";
import {
  ProcessExitKind,
  ProcessWaitStateKind,
  ProcessErrno,
  ProcessError,
  Signal,
  WaitFlag,
  checkedWaitFlags,
  type ProcessExit,
  type ProcessWaitStateEvent,
} from "./types.ts";
import {
  packedControl,
  type CellValidity,
  type ControlCells,
  TaggedCells,
  controlLoad,
  controlStore,
  controlCas,
  serializeTaggedCells,
  reviveTaggedCells,
  type TaggedCellsTransfer,
} from "./control.ts";
import { OUTCOME_TAG_MASK } from "./directory/admission.ts";
import { arbiterSelection, SELECTION_LIMIT, selectArbiterExit } from "./directory/arbiter.ts";
import {
  START_DIAGNOSTIC_TEXT_WORD,
  START_DIAGNOSTIC_WORDS,
  diagnosticBytes,
  diagnosticText,
} from "./start-diagnostic.ts";
import {
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  BigInt64ArrayConstructor,
  objectFreeze,
  typedArrayBuffer,
  typedArrayByteOffset,
  typedArrayLength,
  isSharedArrayBuffer,
  isBigInt64Array,
  isInstance,
  sharedArrayBufferByteLength,
  Int32ArrayConstructor,
  Uint8ArrayConstructor,
  numberIsSafeInteger,
  BigIntConstructor,
  NumberConstructor,
} from "./intrinsics.ts";

export interface OutcomeCellTransfer extends BootstrapClaimed {
  type: "outcome-cell";
  buffer: SharedArrayBuffer;
  byteOffset: number;
  pid: number;
  running: bigint;
  validity: CellValidity;
  diagnostic?: TaggedCellsTransfer;
  arbiter?: TaggedCellsTransfer;
}
export interface OutcomeWordTransfer extends BootstrapClaimed {
  type: "outcome-word";
  buffer: SharedArrayBuffer;
  byteOffset: number;
}
export type OutcomeTransfer = SharedArrayBuffer | OutcomeCellTransfer | OutcomeWordTransfer;

const STARTED = 4n;
const SIGNAL_CODE_MASK = 0xffn;
/** Bit 11 on a `signaled` (tag 2) outcome atomically marks a row-local thread death. */
const SIGNAL_SCOPE_LOCAL = 1n << 11n;
/** Live-only (tag === 0n) wait-event bits packed into unused high bits 35..42.
 * Terminal encodings (tag 1..3) are unchanged and never interpret these bits. */
const OUTCOME_STOP_SIG_SHIFT = 35n;
const OUTCOME_STOP_SIG_MASK = 0x7fn << OUTCOME_STOP_SIG_SHIFT;
const OUTCOME_CONT_EVENT = 1n << 42n;
const LIVE_EVENT_MASK = OUTCOME_STOP_SIG_MASK | OUTCOME_CONT_EVENT;
/** Bitmask of all non-PID live flags in a tag-0 outcome word (STARTED | stop signal | continued). */
export const OUTCOME_LIVE_FLAGS_MASK = STARTED | LIVE_EVENT_MASK;
/** An outcome's running sentinel and record identity are captured, never readopted. */
export class OutcomeCell {
  readonly running: bigint;
  readonly cells: BigInt64Array;
  readonly pid: number;
  readonly validity: CellValidity;
  readonly diagnostic?: TaggedCells;
  /** The row's process arbiter: a terminal claim moves it to `EXITING` before its own CAS. */
  readonly arbiter?: TaggedCells;
  private readonly identity: BigInt64Array;
  constructor(
    cells: BigInt64Array,
    pid: number,
    validity: CellValidity,
    diagnostic?: TaggedCells,
    arbiter?: TaggedCells,
  ) {
    this.cells = cells;
    this.pid = pid;
    this.validity = validity;
    this.diagnostic = diagnostic;
    this.arbiter = arbiter;
    this.running = BigIntConstructor(pid) << 3n;
    this.identity = new BigInt64ArrayConstructor(validity.buffer, validity.byteOffset, 1);
  }
  get buffer(): SharedArrayBuffer {
    return typedArrayBuffer(this.cells) as SharedArrayBuffer;
  }
  get byteOffset(): number {
    return typedArrayByteOffset(this.cells);
  }
  valid(): boolean {
    return atomicsLoad(this.identity, 0) === packedControl(this.validity.id, 1);
  }
  check(): void {
    if (!this.valid())
      throw new ProcessError(ProcessErrno.SRCH, "process incarnation was collected");
  }
}
export type OutcomeWord = BigInt64Array | OutcomeCell;
/** Word of a standalone outcome that starts its diagnostic cells, and their value once the
 * diagnostic is complete with no text. */
const STANDALONE_DIAGNOSTIC_WORD = 1;
const DIAGNOSTIC_COMPLETE_EMPTY = 1n;
const STANDALONE_WORDS =
  STANDALONE_DIAGNOSTIC_WORD +
  Math.ceil(
    (START_DIAGNOSTIC_WORDS * Int32ArrayConstructor.BYTES_PER_ELEMENT) /
      BigInt64ArrayConstructor.BYTES_PER_ELEMENT,
  );
function diagnosticCells(word: OutcomeWord): ControlCells | undefined {
  if (isInstance(word, OutcomeCell)) return word.diagnostic;
  return standaloneDiagnostic(word);
}
function standaloneDiagnostic(word: BigInt64Array): Int32Array {
  return new Int32ArrayConstructor(
    typedArrayBuffer(word),
    typedArrayByteOffset(word) +
      STANDALONE_DIAGNOSTIC_WORD * BigInt64ArrayConstructor.BYTES_PER_ELEMENT,
    START_DIAGNOSTIC_WORDS,
  );
}
function writeDiagnostic(word: OutcomeWord, text: string): void {
  const cells = diagnosticCells(word);
  if (!cells || controlCas(cells, 0, 0, -1) !== 0) return;
  const bytes = diagnosticBytes(text),
    length = typedArrayLength(bytes);
  for (let offset = 0; offset < length; offset += Int32ArrayConstructor.BYTES_PER_ELEMENT) {
    const value =
      (bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24);
    const cell = START_DIAGNOSTIC_TEXT_WORD + offset / Int32ArrayConstructor.BYTES_PER_ELEMENT;
    controlStore(cells, cell, value);
  }
  controlStore(cells, 0, length + 1);
}
function publishDiagnostic(word: OutcomeWord, text: string): void {
  try {
    writeDiagnostic(word, text);
  } catch {
    // A failed copy is complete with no text. Only a live producer may remain pending.
    settleUnavailableDiagnostic(word);
  }
}
function settleUnavailableDiagnostic(word: OutcomeWord): void {
  try {
    if (!isInstance(word, OutcomeCell)) {
      atomicsStore(word, STANDALONE_DIAGNOSTIC_WORD, DIAGNOSTIC_COMPLETE_EMPTY);
      return;
    }
    if (word.diagnostic) controlStore(word.diagnostic, 0, 1);
  } catch {
    // Collection revokes diagnostic writes along with the original process incarnation.
  }
}
/** Null means the winning producer is still copying its diagnostic. */
export function readStartDiagnostic(word: OutcomeWord): string | null {
  if (readOutcome(word)?.kind !== ProcessExitKind.START_FAILED) return "";
  const cells = diagnosticCells(word);
  if (!cells) return "";
  const published = controlLoad(cells);
  if (published <= 0) return null;
  const length = published - 1;
  const bytes = new Uint8ArrayConstructor(length);
  for (let offset = 0; offset < length; offset++) {
    const cell =
      START_DIAGNOSTIC_TEXT_WORD + ((offset / Int32ArrayConstructor.BYTES_PER_ELEMENT) | 0);
    bytes[offset] = controlLoad(cells, cell) >>> ((offset & 3) * 8);
  }
  return diagnosticText(bytes);
}
/** Standalone outcomes do not recycle and use the zero running sentinel. */
export function outcomeWord(source?: OutcomeWord | SharedArrayBuffer): OutcomeWord {
  if (isInstance(source, OutcomeCell)) return source;
  const buffer = isBigInt64Array(source)
    ? typedArrayBuffer(source)
    : (source ??
      allocateSharedControl(STANDALONE_WORDS * BigInt64ArrayConstructor.BYTES_PER_ELEMENT));
  const offset = isBigInt64Array(source) ? typedArrayByteOffset(source) : 0;
  if (
    !isSharedArrayBuffer(buffer) ||
    sharedArrayBufferByteLength(buffer) - offset <
      STANDALONE_WORDS * BigInt64ArrayConstructor.BYTES_PER_ELEMENT
  )
    throw new TypeError("standalone outcome requires its shared diagnostic storage");
  if (isBigInt64Array(source) && typedArrayLength(source) === STANDALONE_WORDS) return source;
  return new BigInt64ArrayConstructor(buffer, offset, STANDALONE_WORDS);
}
export function serializeOutcome(source: OutcomeWord): OutcomeCellTransfer | OutcomeWordTransfer {
  if (isInstance(source, OutcomeCell))
    return {
      type: "outcome-cell",
      buffer: source.buffer,
      byteOffset: source.byteOffset,
      pid: source.pid,
      running: source.running,
      validity: source.validity,
      diagnostic: source.diagnostic ? serializeTaggedCells(source.diagnostic) : undefined,
      arbiter: source.arbiter ? serializeTaggedCells(source.arbiter) : undefined,
    };
  outcomeWord(source);
  const word = source;
  return {
    type: "outcome-word",
    buffer: typedArrayBuffer(word) as SharedArrayBuffer,
    byteOffset: typedArrayByteOffset(word),
  };
}
export function reviveOutcome(source: OutcomeTransfer): OutcomeWord {
  if (isSharedArrayBuffer(source)) return outcomeWord(source);
  // Entry commits through this word, so a bootstrap's copy claims its Worker image first.
  requireBootstrapClaim(source);
  if (source.type === "outcome-word") {
    return outcomeWord(
      new BigInt64ArrayConstructor(source.buffer, source.byteOffset, STANDALONE_WORDS),
    );
  }
  if (source.type === "outcome-cell") {
    if (source.running !== BigIntConstructor(source.pid) << 3n)
      throw new TypeError("invalid outcome running sentinel");
    return new OutcomeCell(
      new BigInt64ArrayConstructor(source.buffer, source.byteOffset, 1),
      source.pid,
      source.validity,
      source.diagnostic ? reviveTaggedCells(source.diagnostic) : undefined,
      source.arbiter ? reviveTaggedCells(source.arbiter) : undefined,
    );
  }
  throw new TypeError("invalid outcome transfer");
}
export function processOutcome(result: Pick<ProcessExit, "kind" | "code">): ProcessExit {
  const { kind, code } = result;
  if (kind === ProcessExitKind.START_FAILED)
    return objectFreeze({ kind, code, error: startFailureName(code), status: null });
  return objectFreeze({
    kind,
    code,
    status: kind === ProcessExitKind.SIGNALED ? 128 + code : code,
  });
}
export function decodeOutcome(encoded: bigint): ProcessExit {
  const tag = encoded & OUTCOME_TAG_MASK;
  if (tag === 0n) throw new ProcessError(ProcessErrno.SRCH, "outcome incarnation changed");
  if (tag === 2n) {
    return processOutcome({
      kind: ProcessExitKind.SIGNALED,
      code: NumberConstructor((encoded >> 3n) & SIGNAL_CODE_MASK),
    });
  }
  return processOutcome({
    kind: tag === 1n ? ProcessExitKind.EXITED : ProcessExitKind.START_FAILED,
    code: NumberConstructor(encoded >> 3n),
  });
}
function cells(word: OutcomeWord): BigInt64Array {
  return isInstance(word, OutcomeCell) ? word.cells : word;
}
function running(word: OutcomeWord): bigint {
  return isInstance(word, OutcomeCell) ? word.running : 0n;
}
function load(word: OutcomeWord): bigint {
  if (isInstance(word, OutcomeCell)) word.check();
  const encoded = atomicsLoad(cells(word), 0);
  if (isInstance(word, OutcomeCell)) word.check();
  // Neither an old pending nor an old started producer may adopt a recycled row.
  if ((encoded & OUTCOME_TAG_MASK) === 0n && (encoded & ~OUTCOME_LIVE_FLAGS_MASK) !== running(word))
    throw new ProcessError(ProcessErrno.SRCH, "outcome incarnation changed");
  return encoded;
}
export function readOutcome(word: OutcomeWord): ProcessExit | null {
  const encoded = load(word);
  return (encoded & OUTCOME_TAG_MASK) === 0n ? null : decodeOutcome(encoded);
}
/** True when the winning outcome is a row-local signaled thread death. */
export function readOutcomeLocalSignal(word: OutcomeWord): boolean {
  const encoded = load(word);
  return (encoded & OUTCOME_TAG_MASK) === 2n && (encoded & SIGNAL_SCOPE_LOCAL) !== 0n;
}
/** Non-consuming startup observation, independent of exit cleanup and collection. */
export function startStatus(word: OutcomeWord): number {
  const encoded = load(word);
  if (encoded & STARTED) return 0;
  if ((encoded & OUTCOME_TAG_MASK) === 0n) return -ProcessErrno.AGAIN;
  const result = decodeOutcome(encoded);
  return result.kind === ProcessExitKind.START_FAILED
    ? startFailureErrno(result.error)
    : -ProcessErrno.CANCELED;
}
/** Commit executable entry against the same atomic winner as kill and startup failure.
 * The caller publishes its common wake after success, immediately before entering guest code.
 * False means a terminal winner prevented entry; a repeated live commit is harmless. */
export function markStarted(word: OutcomeWord): boolean {
  for (;;) {
    const previous = load(word);
    if ((previous & OUTCOME_TAG_MASK) !== 0n) return false;
    if (previous & STARTED) return true;
    // A result selected before entry wins: it is published now, so the caller's check sees it.
    if (publishSelected(word)) return false;
    const observed = atomicsCompareExchange(cells(word), 0, previous, previous | STARTED);
    if (isInstance(word, OutcomeCell)) word.check();
    if (observed !== previous) continue;
    const arbiter = arbiterOf(word);
    const selection = arbiter ? arbiterSelection(arbiter) : undefined;
    if (selection === undefined) return true;
    withdrawEntry(word, selection);
    return false;
  }
}
/**
 * A result `selection` made before an entry committed wins, and the image never enters. Publish it
 * as one selected before entry, in one CAS from the current live word that also clears STARTED,
 * so start status goes from started to the result and never reads pending in between, and a live
 * bit a job-control writer changes meanwhile only retries the CAS. An oversized selection's own
 * claimant publishes it and keeps STARTED: it is never a start failure, so it reads as a result
 * that followed entry. A claimant that publishes first leaves nothing to do: its result keeps
 * STARTED, so a start failure reads as exit 126.
 */
function withdrawEntry(word: OutcomeWord, selection: number): void {
  if (selection === OVERSIZED_SELECTION) return;
  const value = BigIntConstructor(selection);
  for (;;) {
    const current = load(word);
    if ((current & OUTCOME_TAG_MASK) !== 0n) return;
    const observed = atomicsCompareExchange(cells(word), 0, current, value);
    if (isInstance(word, OutcomeCell)) word.check();
    if (observed === current) return;
  }
}
function outcomeTag(kind: ProcessExit["kind"]): bigint {
  if (kind === ProcessExitKind.EXITED) return 1n;
  return kind === ProcessExitKind.SIGNALED ? 2n : 3n;
}
/**
 * The selection of a result too wide for the arbiter's payload (a negative or `2^26`+ exit
 * code): the claimant that made it publishes its own value, and a later claimant waits for that
 * publication. Every other selection is below it.
 */
const OVERSIZED_SELECTION = SELECTION_LIMIT - 1;
const START_FAILED_TAG = 3n;
/** `exited 126`: a startup failure that lost the race with executable entry. */
const ENTERED_FAILURE_OUTCOME = terminalValue({ kind: ProcessExitKind.EXITED, code: 126 }, false);
/**
 * How long a claimant waits for an oversized selection's own claimant to publish it. A bound for
 * a claimant whose realm ended between its selection and its publication, not a timing
 * expectation: the publication follows the selection in the same synchronous sequence.
 */
const OVERSIZED_PUBLICATION_WAIT_MS = 1000;
/** Published when that bound passes: the selecting realm ended as a killed one does. */
const ABANDONED_SELECTION_OUTCOME = terminalValue(
  { kind: ProcessExitKind.SIGNALED, code: Signal.SIGKILL },
  false,
);
const clock = performance.now.bind(performance);

function terminalValue(result: Pick<ProcessExit, "kind" | "code">, localSignal: boolean): bigint {
  if (!numberIsSafeInteger(result.code))
    throw new RangeError("process outcome code must be a safe integer");
  if (result.kind === ProcessExitKind.START_FAILED) startFailureName(result.code);
  if (result.kind === ProcessExitKind.SIGNALED && (result.code < 0 || result.code > 255))
    throw new RangeError("process signal outcome code must be between 0 and 255");
  const scopeBit =
    result.kind === ProcessExitKind.SIGNALED && localSignal ? SIGNAL_SCOPE_LOCAL : 0n;
  return (BigIntConstructor(result.code) << 3n) | outcomeTag(result.kind) | scopeBit;
}
/** The arbiter selection standing for terminal `value`. */
function selectionOf(value: bigint): number {
  return value > 0n && value < BigIntConstructor(OVERSIZED_SELECTION)
    ? NumberConstructor(value)
    : OVERSIZED_SELECTION;
}
/**
 * The published outcome of an oversized selection another claimant made. It publishes in the
 * same synchronous sequence as its selection and never blocks between them, so this waits out
 * at most that sequence, or publishes `SIGKILL` for a claimant that never finished it.
 */
function awaitOversized(word: OutcomeWord): bigint {
  const deadline = clock() + OVERSIZED_PUBLICATION_WAIT_MS;
  for (;;) {
    const current = load(word);
    if ((current & OUTCOME_TAG_MASK) !== 0n) return current;
    if (clock() >= deadline) return publishTerminal(word, ABANDONED_SELECTION_OUTCOME).encoded;
  }
}
function arbiterOf(word: OutcomeWord): ControlCells | undefined {
  return isInstance(word, OutcomeCell) ? word.arbiter : undefined;
}
/**
 * Publish a selected terminal `value` unless an outcome is already terminal. A start failure
 * selected while executable entry committed publishes `exited 126`: the image entered first,
 * so the failure is an ordinary execution failure, as the supervisor records one.
 */
function publishTerminal(
  word: OutcomeWord,
  value: bigint,
): { readonly encoded: bigint; readonly published: boolean } {
  for (;;) {
    const previous = load(word);
    if ((previous & OUTCOME_TAG_MASK) !== 0n) return { encoded: previous, published: false };
    const started = previous & STARTED;
    const entered = started !== 0n && (value & OUTCOME_TAG_MASK) === START_FAILED_TAG;
    const encoded = (entered ? ENTERED_FAILURE_OUTCOME : value) | started;
    const observed = atomicsCompareExchange(cells(word), 0, previous, encoded);
    if (isInstance(word, OutcomeCell)) word.check();
    if (observed === previous) return { encoded, published: true };
  }
}
/** Publish the row's selected result if the arbiter holds one. Returns whether it did or was. */
function publishSelected(word: OutcomeWord): boolean {
  const arbiter = arbiterOf(word);
  const selection = arbiter ? arbiterSelection(arbiter) : undefined;
  if (selection === undefined) return false;
  // An oversized selection's own claimant publishes it.
  if (selection !== OVERSIZED_SELECTION) publishTerminal(word, BigIntConstructor(selection));
  return true;
}
/**
 * Select `result` as the row's terminal result without publishing it, for a terminal writer
 * that must finish cleanup and drain output before observers see the outcome (`proc_exit`).
 * The first selection wins; returns the selected result, or null for a word without an arbiter.
 * Its codes fit the selection (`proc_exit` keeps the low byte), so no claimant waits out the
 * cleanup for an oversized one.
 */
export function selectOutcome(
  word: OutcomeWord,
  result: Pick<ProcessExit, "kind" | "code">,
): ProcessExit | null {
  const arbiter = arbiterOf(word);
  if (!arbiter) return null;
  const current = load(word);
  if ((current & OUTCOME_TAG_MASK) !== 0n) return decodeOutcome(current);
  const value = terminalValue(result, false);
  const { selection, own } = selectArbiterExit(arbiter, selectionOf(value));
  if (own) return decodeOutcome(value);
  return decodeOutcome(
    selection === OVERSIZED_SELECTION ? awaitOversized(word) : BigIntConstructor(selection),
  );
}
/**
 * Claim the terminal outcome. On a row with an arbiter, the arbiter's selection decides: the
 * first selection wins in one transition, and any claimant publishes it, so a caller that loses
 * the selection still sees the winner's result and never replaces it. A stale producer can only
 * CAS its captured running sentinel, not a new occupant's. STARTED stays set once entry commits,
 * unless a result selected just before entry withdraws it (`markStarted`), and is never itself a
 * terminal result. onClaim only runs for the claimant that made the selection (or, without an
 * arbiter, published it), so host failures need not await a failed executor.
 */
export function claimOutcome(
  word: OutcomeWord,
  result: Pick<ProcessExit, "kind" | "code">,
  onClaim?: () => void,
  diagnostic?: string,
  localSignal = false,
): ProcessExit {
  const value = terminalValue(result, localSignal);
  const current = load(word);
  if ((current & OUTCOME_TAG_MASK) !== 0n) return decodeOutcome(current);
  if (result.kind === ProcessExitKind.START_FAILED && current & STARTED)
    throw new ProcessError(ProcessErrno.INVAL, "startup failure after executable entry");
  const arbiter = arbiterOf(word);
  const selection = arbiter ? selectArbiterExit(arbiter, selectionOf(value)) : undefined;
  if (selection && !selection.own && selection.selection === OVERSIZED_SELECTION)
    return decodeOutcome(awaitOversized(word));
  const { encoded, published } = publishTerminal(
    word,
    selection && !selection.own ? BigIntConstructor(selection.selection) : value,
  );
  if (!(selection ? selection.own : published)) return decodeOutcome(encoded);
  // This claimant's own start failure lost to entry after all: refuse it as a late one.
  if ((value & OUTCOME_TAG_MASK) === START_FAILED_TAG && encoded !== value)
    throw new ProcessError(ProcessErrno.INVAL, "startup failure after executable entry");
  if ((encoded & OUTCOME_TAG_MASK) === START_FAILED_TAG) publishDiagnostic(word, diagnostic ?? "");
  onClaim?.();
  return decodeOutcome(encoded);
}

function updateLiveWaitEvent(word: OutcomeWord, transform: (previous: bigint) => bigint): boolean {
  for (;;) {
    const previous = load(word);
    if ((previous & OUTCOME_TAG_MASK) !== 0n) return false;
    const next = transform(previous);
    if (next === previous) return true;
    const observed = atomicsCompareExchange(cells(word), 0, previous, next);
    if (isInstance(word, OutcomeCell)) word.check();
    if (observed === previous) return true;
  }
}

/** Atomically publish a completed job-stop event onto a live outcome word.
 * Refuses (returns false) once a terminal outcome has been selected. */
export function publishWaitStopEvent(word: OutcomeWord, signal: number): boolean {
  const stopBits =
    (BigIntConstructor(signal & 0x7f) << OUTCOME_STOP_SIG_SHIFT) & OUTCOME_STOP_SIG_MASK;
  return updateLiveWaitEvent(word, (previous) => (previous & ~LIVE_EVENT_MASK) | stopBits);
}
/** Atomically publish a continue event onto a live outcome word, clearing any unreported stop.
 * Refuses (returns false) once a terminal outcome has been selected. */
export function publishWaitContEvent(word: OutcomeWord): boolean {
  return updateLiveWaitEvent(
    word,
    (previous) => (previous & ~OUTCOME_STOP_SIG_MASK) | OUTCOME_CONT_EVENT,
  );
}
/** Clear any unreported stop event while preserving any previously unconsumed continue event. */
export function clearWaitStopEvent(word: OutcomeWord): boolean {
  return updateLiveWaitEvent(word, (previous) => previous & ~OUTCOME_STOP_SIG_MASK);
}
/** Non-consuming readiness probe for WUNTRACED on a live outcome word. */
export function hasWaitStopEvent(word: OutcomeWord): boolean {
  const encoded = load(word);
  return (encoded & OUTCOME_TAG_MASK) === 0n && (encoded & OUTCOME_STOP_SIG_MASK) !== 0n;
}
/** Non-consuming readiness probe for WCONTINUED on a live outcome word. */
export function hasWaitContEvent(word: OutcomeWord): boolean {
  const encoded = load(word);
  return (encoded & OUTCOME_TAG_MASK) === 0n && (encoded & OUTCOME_CONT_EVENT) !== 0n;
}
function tryClaimWaitStop(
  word: OutcomeWord,
  previous: bigint,
): ProcessWaitStateEvent | null | undefined {
  const stopSig = NumberConstructor((previous & OUTCOME_STOP_SIG_MASK) >> OUTCOME_STOP_SIG_SHIFT);
  if (stopSig === 0) return undefined;
  const next = previous & ~OUTCOME_STOP_SIG_MASK;
  const observed = atomicsCompareExchange(cells(word), 0, previous, next);
  if (isInstance(word, OutcomeCell)) word.check();
  return observed === previous
    ? objectFreeze({ kind: ProcessWaitStateKind.STOPPED, code: stopSig })
    : null;
}
function tryClaimWaitCont(
  word: OutcomeWord,
  previous: bigint,
): ProcessWaitStateEvent | null | undefined {
  if ((previous & OUTCOME_CONT_EVENT) === 0n) return undefined;
  const next = previous & ~OUTCOME_CONT_EVENT;
  const observed = atomicsCompareExchange(cells(word), 0, previous, next);
  if (isInstance(word, OutcomeCell)) word.check();
  return observed === previous
    ? objectFreeze({ kind: ProcessWaitStateKind.CONTINUED, code: Signal.SIGCONT })
    : null;
}
/** Non-consuming generation-checked peek for WUNTRACED or WCONTINUED (`WNOWAIT`). */
export function peekWaitEvent(word: OutcomeWord, flags: number): ProcessWaitStateEvent | null {
  const checked = checkedWaitFlags(flags);
  if (checked === 0) return null;
  const previous = load(word);
  if ((previous & OUTCOME_TAG_MASK) !== 0n) return null;
  if ((checked & WaitFlag.UNTRACED) !== 0) {
    const stopSig = NumberConstructor((previous & OUTCOME_STOP_SIG_MASK) >> OUTCOME_STOP_SIG_SHIFT);
    if (stopSig !== 0) return objectFreeze({ kind: ProcessWaitStateKind.STOPPED, code: stopSig });
  }
  if ((checked & WaitFlag.CONTINUED) !== 0 && (previous & OUTCOME_CONT_EVENT) !== 0n) {
    return objectFreeze({ kind: ProcessWaitStateKind.CONTINUED, code: Signal.SIGCONT });
  }
  return null;
}
/** Atomically claim one live WUNTRACED or WCONTINUED wait event against the same 64-bit CAS
 * as terminal outcome selection. Returns null once a terminal outcome is selected. */
export function claimWaitEvent(word: OutcomeWord, flags: number): ProcessWaitStateEvent | null {
  const checked = checkedWaitFlags(flags);
  if (checked === 0) return null;
  for (;;) {
    const previous = load(word);
    if ((previous & OUTCOME_TAG_MASK) !== 0n) return null;
    if ((checked & WaitFlag.UNTRACED) !== 0) {
      const claimed = tryClaimWaitStop(word, previous);
      if (claimed) return claimed;
      if (claimed === null) continue;
    }
    if ((checked & WaitFlag.CONTINUED) !== 0) {
      const claimed = tryClaimWaitCont(word, previous);
      if (claimed) return claimed;
      if (claimed === null) continue;
    }
    return null;
  }
}
/** The POSIX wait status of a settled process: a start failure is 127 (not found) or 126. */
export function waitStatus(result: ProcessExit): number {
  if (result.kind !== ProcessExitKind.START_FAILED) return result.status;
  return result.error === ErrnoName.ENOENT ? 127 : 126;
}
