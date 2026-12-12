/**
 * The read adapter `/proc` uses on a process directory. The filesystem kernel maps each root's
 * directory read-only and reads anchor rows here; it never writes a word, and nothing a guest
 * can call reaches it.
 */
import {
  OUTCOME_TAG_MASK,
  SLOT_USER_TICKS,
  ProcessKindWord,
  ProcessRow,
  PROCESS_CONTEXT,
  PROCESS_MEMORY_PAGES,
  PROCESS_CTTY,
  PROCESS_USER_TICKS,
  PROCESS_CHILD_TICKS,
  PROCESS_ID,
  PROCESS_KIND,
  PROCESS_PARENT,
  PROCESS_PGID,
  PROCESS_RUN_STATE,
  PROCESS_SID,
  RowPhase,
  RunState,
  phaseToken,
} from "./admission.js"
import { readMemoryPages } from "./memory-pages.js"
import { slotTable, slotToken, slotWord, type SlotTable } from "./state.js"
import { atomicsLoad, objectFreeze } from "../intrinsics.ts"

/** The state letters `/proc` reports. */
export const ProcState = objectFreeze({
  RUNNING: "R",
  SLEEPING: "S",
  STOPPED: "T",
  ZOMBIE: "Z",
} as const)
export type ProcState = (typeof ProcState)[keyof typeof ProcState]

/** One capture of a process's anchor row. */
export interface ProcRow {
  readonly slot: number
  readonly pid: number
  readonly ppid: number
  readonly pgid: number
  readonly sid: number
  readonly state: ProcState
  /** The filesystem context key of the image the row runs; `NO_CONTEXT` when it names none. */
  readonly context: number
  readonly userTicks: number
  readonly childTicks: number
  readonly memoryPages: number
  readonly ttySlot: number | undefined
  /** Every word the capture read, compared whole by `procRowCurrent`. */
  readonly words: readonly bigint[]
}

/** Token and outcome precede the PID-tagged fields. */
const CAPTURE_HEADER_WORDS = 2
const CAPTURED_WORDS = [
  0,
  ProcessRow.OUTCOME,
  PROCESS_PARENT,
  PROCESS_PGID,
  PROCESS_SID,
  PROCESS_RUN_STATE,
  PROCESS_CONTEXT,
  PROCESS_MEMORY_PAGES,
  PROCESS_CTTY,
  PROCESS_USER_TICKS,
  PROCESS_CHILD_TICKS,
] as const

function rowWords(table: SlotTable, slot: number): bigint[] {
  const base = table.base + slot * table.stride
  return CAPTURED_WORDS.map((index) => atomicsLoad(table.words, base + index))
}

function isAnchor(
  table: SlotTable,
  slot: number,
  pid: number,
  token = slotToken(table, slot),
): boolean {
  return (
    token === phaseToken(pid, RowPhase.LIVE) &&
    slotWord(table, slot, PROCESS_ID, pid) === pid &&
    slotWord(table, slot, PROCESS_KIND, pid) === ProcessKindWord.LEADER
  )
}

/** A tagged word's value, or undefined when the word no longer carries `pid`'s tag. */
function tagged(word: bigint, pid: number): number | undefined {
  if (Number(word >> 32n) !== pid) return undefined
  return Number(BigInt.asIntN(32, word))
}

function stateOf(outcome: bigint, runState: number): ProcState {
  if ((outcome & OUTCOME_TAG_MASK) !== 0n) return ProcState.ZOMBIE
  if (runState === RunState.STOPPED) return ProcState.STOPPED
  if (runState === RunState.SLEEPING) return ProcState.SLEEPING
  return ProcState.RUNNING
}

function decode(slot: number, pid: number, words: readonly bigint[]): ProcRow | undefined {
  const [token, outcome] = words
  if (token !== phaseToken(pid, RowPhase.LIVE) || outcome === undefined) return undefined
  const fields: number[] = []
  for (let i = CAPTURE_HEADER_WORDS; i < words.length; i++) {
    const value =
      CAPTURED_WORDS[i] === PROCESS_MEMORY_PAGES
        ? readMemoryPages(words[i]!, pid)
        : tagged(words[i]!, pid)
    if (value === undefined) return undefined
    fields.push(value)
  }
  const [ppid, group, session, run, key, pages, terminal, user, children] = fields
  return {
    slot,
    pid,
    ppid: ppid!,
    pgid: group!,
    sid: session!,
    state: stateOf(outcome, run!),
    context: key!,
    userTicks: user! >>> 0,
    childTicks: children! >>> 0,
    memoryPages: pages!,
    ttySlot: terminal ? terminal - 1 : undefined,
    words,
  }
}

export { NO_CONTEXT } from "./admission.js"

/** A capture of every published process's row, zombies included, in slot order; one table walk. */
export function captureProcRows(directory: SharedArrayBuffer, includeThreads = false): ProcRow[] {
  const table = slotTable(directory, false)
  const rows: ProcRow[] = []
  for (let slot = 0; slot < table.used; slot++) {
    const pid = Number(slotToken(table, slot) >> 32n)
    if (pid <= 0 || (!includeThreads && !isAnchor(table, slot, pid))) continue
    const row = decode(slot, pid, rowWords(table, slot))
    if (row) rows.push(row)
  }
  return rows
}

/** Capture `pid`'s anchor row, or undefined when no published process has that pid. */
export function captureProcRow(directory: SharedArrayBuffer, pid: number): ProcRow | undefined {
  const table = slotTable(directory, false)
  for (let slot = 0; slot < table.used; slot++) {
    if (!isAnchor(table, slot, pid)) continue
    return decode(slot, pid, rowWords(table, slot))
  }
  return undefined
}

/** Whether every word `row` captured still holds the value it read. */
export function procRowCurrent(directory: SharedArrayBuffer, row: ProcRow): boolean {
  const now = rowWords(slotTable(directory, false), row.slot)
  return now.every((word, index) => word === row.words[index])
}

/**
 * A fork child leaves the filesystem before its reserved row goes live. Read the token once:
 * the reservation protects the child's pid, then publication protects its context. Scanning
 * the two phases separately could miss both during that transition.
 */
export function collectProcIdentities(
  directory: SharedArrayBuffer,
  contexts: Set<number>,
  reserved: Set<number>,
): void {
  const table = slotTable(directory, false)
  for (let slot = 0; slot < table.used; slot++) {
    const token = slotToken(table, slot)
    const pid = Number(token >> 32n)
    if (pid <= 0) continue
    if (token === phaseToken(pid, RowPhase.RESERVED)) reserved.add(pid)
    // Only a published leader supplies a process identity. Thread rows cannot keep one.
    if (!isAnchor(table, slot, pid, token)) continue
    const context = slotWord(table, slot, PROCESS_CONTEXT, pid)
    if (context !== undefined) contexts.add(context)
  }
}

/** Include every slot ever used. Reaping a process leaves its contribution on the machine. */
export function addSlotTicks(directory: SharedArrayBuffer, totals: number[], cpus?: number): void {
  const table = slotTable(directory, false)
  for (let slot = 0; slot < table.used; slot++) {
    const ticks = atomicsLoad(table.words, table.base + slot * table.stride + SLOT_USER_TICKS)
    const cpu = cpus === undefined ? slot : slot % cpus
    totals[cpu] = (totals[cpu] ?? 0) + Number(ticks)
  }
}
