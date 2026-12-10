/**
 * The read adapter `/proc` uses on a process directory. The filesystem kernel maps each root's
 * directory read-only and reads anchor rows here; it never writes a word, and nothing a guest
 * can call reaches it.
 */
import {
  ProcessRow,
  PROCESS_CONTEXT,
  PROCESS_ID,
  PROCESS_KIND,
  PROCESS_PARENT,
  PROCESS_PGID,
  PROCESS_RUN_STATE,
  PROCESS_SID,
  RowPhase,
  RunState,
  phaseToken,
} from "./directory/admission.js";
import { slotTable, slotToken, slotWord, type SlotTable } from "./directory/state.js";
import { atomicsLoad, objectFreeze } from "./intrinsics.ts";

/** The state letters `/proc` reports. */
export const ProcState = objectFreeze({
  RUNNING: "R",
  SLEEPING: "S",
  STOPPED: "T",
  ZOMBIE: "Z",
} as const);
export type ProcState = (typeof ProcState)[keyof typeof ProcState];

/** Low bits of the outcome word: 0 while the process runs, its exit kind once it has exited. */
const OUTCOME_TAG_MASK = 3n;
/** `PROCESS_KIND` of a process leader; a thread's row carries another kind. */
const PROCESS_KIND_LEADER = 0;

/** One capture of a process's anchor row. */
export interface ProcRow {
  readonly slot: number;
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly sid: number;
  readonly state: ProcState;
  /** The filesystem context key of the image the row runs; 0 when it names none. */
  readonly context: number;
  /** Every word the capture read, compared whole by `procRowCurrent`. */
  readonly words: readonly bigint[];
}

const CAPTURED_WORDS = [
  0,
  ProcessRow.OUTCOME,
  PROCESS_PARENT,
  PROCESS_PGID,
  PROCESS_SID,
  PROCESS_RUN_STATE,
  PROCESS_CONTEXT,
] as const;

function rowWords(table: SlotTable, slot: number): bigint[] {
  const base = table.base + slot * table.stride;
  return CAPTURED_WORDS.map((index) => atomicsLoad(table.words, base + index));
}

function isAnchor(table: SlotTable, slot: number, pid: number): boolean {
  return (
    slotToken(table, slot) === phaseToken(pid, RowPhase.LIVE) &&
    slotWord(table, slot, PROCESS_ID, pid) === pid &&
    slotWord(table, slot, PROCESS_KIND, pid) === PROCESS_KIND_LEADER
  );
}

/** A tagged word's value, or undefined when the word no longer carries `pid`'s tag. */
function tagged(word: bigint, pid: number): number | undefined {
  if (Number(word >> 32n) !== pid) return undefined;
  return Number(BigInt.asIntN(32, word));
}

function stateOf(outcome: bigint, runState: number): ProcState {
  if ((outcome & OUTCOME_TAG_MASK) !== 0n) return ProcState.ZOMBIE;
  if (runState === RunState.STOPPED) return ProcState.STOPPED;
  if (runState === RunState.SLEEPING) return ProcState.SLEEPING;
  return ProcState.RUNNING;
}

function decode(slot: number, pid: number, words: readonly bigint[]): ProcRow | undefined {
  const [token, outcome, parent, pgid, sid, runState, context] = words as [
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
  ];
  if (token !== phaseToken(pid, RowPhase.LIVE)) return undefined;
  const fields = [parent, pgid, sid, runState, context].map((word) => tagged(word, pid));
  if (fields.some((value) => value === undefined)) return undefined;
  const [ppid, group, session, run, key] = fields as number[];
  return {
    slot,
    pid,
    ppid: ppid!,
    pgid: group!,
    sid: session!,
    state: stateOf(outcome, run!),
    context: key!,
    words,
  };
}

/** The pids of every published process, zombies included, in slot order. */
export function procRowPids(directory: SharedArrayBuffer): number[] {
  const table = slotTable(directory, false);
  const pids: number[] = [];
  for (let slot = 0; slot < table.used; slot++) {
    const pid = Number(slotToken(table, slot) >> 32n);
    if (pid > 0 && isAnchor(table, slot, pid)) pids.push(pid);
  }
  return pids;
}

/** The filesystem contexts every published process's row names, zombies included. */
export function procRowContexts(directory: SharedArrayBuffer): number[] {
  const table = slotTable(directory, false);
  const contexts: number[] = [];
  for (let slot = 0; slot < table.used; slot++) {
    const pid = Number(slotToken(table, slot) >> 32n);
    if (pid <= 0 || !isAnchor(table, slot, pid)) continue;
    const row = decode(slot, pid, rowWords(table, slot));
    if (row) contexts.push(row.context);
  }
  return contexts;
}

/** Capture `pid`'s anchor row, or undefined when no published process has that pid. */
export function captureProcRow(directory: SharedArrayBuffer, pid: number): ProcRow | undefined {
  const table = slotTable(directory, false);
  for (let slot = 0; slot < table.used; slot++) {
    if (!isAnchor(table, slot, pid)) continue;
    return decode(slot, pid, rowWords(table, slot));
  }
  return undefined;
}

/** Whether every word `row` captured still holds the value it read. */
export function procRowCurrent(directory: SharedArrayBuffer, row: ProcRow): boolean {
  const now = rowWords(slotTable(directory, false), row.slot);
  return now.every((word, index) => word === row.words[index]);
}
