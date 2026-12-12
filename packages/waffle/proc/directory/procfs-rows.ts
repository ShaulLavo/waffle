/**
 * The read adapter `/proc` uses on a process directory. The filesystem kernel maps each root's
 * directory read-only and reads anchor rows here; it never writes a word, and nothing a guest
 * can call reaches it.
 */
import {
  OUTCOME_TAG_MASK,
  ProcessKindWord,
  MAX_PROCESS_THREADS,
  PROCESS_THREAD_IDS,
  NO_THREAD,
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
} from "./admission.js"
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
  /** The leader and live secondary tasks, in directory slot order. */
  readonly tids: readonly number[]
  readonly slot: number
  readonly pid: number
  readonly ppid: number
  readonly pgid: number
  readonly sid: number
  readonly state: ProcState
  /** The filesystem context key of the image the row runs; `NO_CONTEXT` when it names none. */
  readonly context: number
  /** Every word the capture read, compared whole by `sameProcRow`. */
  readonly words: readonly bigint[]
}

const CAPTURED_WORDS = [
  0,
  ProcessRow.OUTCOME,
  PROCESS_PARENT,
  PROCESS_PGID,
  PROCESS_SID,
  PROCESS_RUN_STATE,
  PROCESS_CONTEXT,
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

function decode(
  slot: number,
  pid: number,
  words: readonly bigint[],
  tids: number[],
): ProcRow | undefined {
  const [token, outcome, parent, pgid, sid, runState, context] = words as [
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
  ]
  if (token !== phaseToken(pid, RowPhase.LIVE)) return undefined
  const fields = [parent, pgid, sid, runState, context].map((word) => tagged(word, pid))
  if (fields.some((value) => value === undefined)) return undefined
  const [ppid, group, session, run, key] = fields as number[]
  return {
    slot,
    pid,
    tids,
    ppid: ppid!,
    pgid: group!,
    sid: session!,
    state: stateOf(outcome, run!),
    context: key!,
    words,
  }
}

export { NO_CONTEXT } from "./admission.js"

/** One live row can host several images. A typed thread also has its own row. */
function addTasks(table: SlotTable, slot: number, id: number, tids: number[]): void {
  const outcome = atomicsLoad(table.words, table.base + slot * table.stride + ProcessRow.OUTCOME)
  if ((outcome & OUTCOME_TAG_MASK) !== 0n) return
  if (slotWord(table, slot, PROCESS_KIND, id) === ProcessKindWord.THREAD) tids.push(id)
  for (let index = 0; index < MAX_PROCESS_THREADS; index++) {
    const tid = slotWord(table, slot, PROCESS_THREAD_IDS + index, id)
    if (tid !== undefined && tid !== NO_THREAD) tids.push(tid)
  }
}

/**
 * Walk the used slots once. A reused low slot can hold a thread of a leader later in the
 * table, so collect by logical pid independently of when its anchor appears.
 */
export function captureProcRows(directory: SharedArrayBuffer, onlyPid?: number): ProcRow[] {
  const table = slotTable(directory, false)
  const rows: ProcRow[] = []
  const groups = new Map<number, number[]>()
  for (let slot = 0; slot < table.used; slot++) {
    const token = slotToken(table, slot)
    const id = Number(token >> 32n)
    if (id <= 0 || token !== phaseToken(id, RowPhase.LIVE)) continue
    const pid = slotWord(table, slot, PROCESS_ID, id)
    if (pid === undefined || (onlyPid !== undefined && onlyPid !== pid)) continue
    let tids = groups.get(pid)
    if (!tids) {
      tids = [pid]
      groups.set(pid, tids)
    }
    addTasks(table, slot, id, tids)
    if (id !== pid || !isAnchor(table, slot, pid)) continue
    const row = decode(slot, pid, rowWords(table, slot), tids)
    if (row) rows.push(row)
  }
  for (const row of rows) {
    const tids = groups.get(row.pid)!
    if (row.state === ProcState.ZOMBIE) tids.length = 1
  }
  return rows
}

/** A task inode names a globally unique tid. A top-level lookup accepts leaders only. */
export function captureProcRow(
  directory: SharedArrayBuffer,
  id: number,
  task = false,
): ProcRow | undefined {
  if (!task) return captureProcRows(directory, id)[0]
  return captureProcRows(directory).find((row) => row.tids.includes(id))
}

/** Check membership as well as the leader. Even a new thread in a previously free slot matters. */
export function sameProcRow(row: ProcRow, now: ProcRow): boolean {
  return (
    now.slot === row.slot &&
    now.words.every((word, index) => word === row.words[index]) &&
    now.tids.length === row.tids.length &&
    now.tids.every((tid, index) => tid === row.tids[index])
  )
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
