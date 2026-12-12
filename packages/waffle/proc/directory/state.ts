import { allocateSharedControl } from "../../memory/control.ts"
import { requireBootstrapClaim, type BootstrapClaimed } from "../../core/control/bootstrap-claim.ts"
import { TaggedCells, packedControl, controlLoad, type CellValidity } from "../control.js"
import {
  HEADER_WORDS,
  MEMBERSHIP_SEQ_OFFSET,
  SLOTS_USED,
  PROCESS_ID,
  PROCESS_PARENT,
  PROCESS_KIND,
  IMAGE_ADMISSION,
  PROCESS_PGID,
  PROCESS_EXEC_COMMITTED,
  STAMP_WITNESS,
  PROCESS_JOB_STOP,
  PROCESS_ARBITER,
  PROCESS_RUN_STATE,
  PROCESS_CONTEXT,
  PROCESS_CTTY,
  PROCESS_USER_TICKS,
  PROCESS_CHILD_TICKS,
  PROCESS_THREAD_IDS,
  MAX_PROCESS_THREADS,
  PROCESS_JOB_STOP_ACK,
  PROCESS_SIGCHLD_FLAGS,
  PROCESS_SIGCHLD_INFO,
  PROCESS_WORDS,
  JOB_WORDS,
  ProcessRow,
  JobRow,
  RowPhase,
  ROW_FREE,
  JobLifetimeWord,
  ObservationWord,
  ObservationState,
  SIGNAL_STATE_WORDS,
  phaseToken,
  directoryCapacity,
  directoryRow as row,
  wakeDirectory,
  directoryBytes,
  directoryDomain,
  directoryDomainWords,
  directoryWake,
  type DirectoryStampUnit,
  ProcessKindWord,
} from "./admission.js"
import { OutcomeCell, readOutcome } from "../outcome.js"
import { START_DIAGNOSTIC_WORDS } from "../start-diagnostic.ts"
import {
  JobLifetime,
  ProcessExitKind,
  checkedProcessKind,
  snapshotLogicalProcessIdentity,
  type ProcessKind,
  type SharedJobIdentity,
  ProcessErrno,
  ProcessError,
} from "../types.js"
import type { SignalTransport } from "../signals.js"
import {
  arrayAppend,
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  BigInt64ArrayConstructor,
  Int32ArrayConstructor,
  Uint32ArrayConstructor,
  cryptoGetRandomValues,
  typedArraySet,
  typedArraySubarray,
  SetConstructor,
  setHas,
  setAdd,
  typedArrayBuffer,
  typedArrayByteOffset,
} from "../intrinsics.ts"

export interface DirectoryHandle extends BootstrapClaimed {
  readonly directory: SharedArrayBuffer
  readonly slot: number
  readonly pid: number
}

export function createDirectory(capacity: number): SharedArrayBuffer {
  const directory = allocateSharedControl(directoryBytes(capacity))
  typedArraySet(
    directoryDomainWords(directory),
    cryptoGetRandomValues(new Uint32ArrayConstructor(2)),
  )
  return directory
}

/** Initialize a page-allocated 16-byte observation lifetime cell for `pid` in `directory`. */
export function initializeDirectoryLifetime(
  directory: SharedArrayBuffer,
  pid: number,
  lifetime: SharedArrayBuffer,
): SharedArrayBuffer {
  const observation = new BigInt64ArrayConstructor(lifetime)
  atomicsStore(observation, ObservationWord.DOMAIN, directoryDomain(directory))
  atomicsStore(observation, ObservationWord.STATE, packedControl(pid, ObservationState.ACTIVE))
  return lifetime
}

/** Allocate and initialize a 16-byte observation lifetime cell on the page. Never call in owner. */
export function createDirectoryLifetime(
  directory: SharedArrayBuffer,
  pid: number,
): SharedArrayBuffer {
  return initializeDirectoryLifetime(directory, pid, allocateSharedControl(16))
}

/**
 * One view over a whole process or job table. Scans read each slot's words here and build a
 * row view only for the slots they act on: a view per slot costs more than the atomic reads.
 * `used` bounds a scan by the table's high-water mark, since allocation fills the lowest free
 * slot and raises the mark before a claimed row can be published.
 */
export interface SlotTable {
  readonly capacity: number
  readonly used: number
  readonly stride: number
  /** Word index of slot 0's row in `words`, a view over the whole directory. */
  readonly base: number
  readonly words: BigInt64Array
}

export function slotTable(directory: SharedArrayBuffer, job: boolean): SlotTable {
  const capacity = directoryCapacity(directory)
  const words = new BigInt64ArrayConstructor(directory)
  const used = slotsUsed(atomicsLoad(words, SLOTS_USED), job)
  return {
    capacity,
    used: used < capacity ? used : capacity,
    stride: job ? JOB_WORDS : PROCESS_WORDS,
    base: HEADER_WORDS + (job ? capacity * PROCESS_WORDS : 0),
    words,
  }
}

function slotsUsed(marks: bigint, job: boolean): number {
  return Number(job ? marks >> 32n : marks & 0xffffffffn)
}

/** Marks only grow, so a stale read bounds a scan below rows published after it began. */
export function markSlotUsed(table: SlotTable, job: boolean, slot: number): void {
  for (;;) {
    const marks = atomicsLoad(table.words, SLOTS_USED)
    if (slotsUsed(marks, job) > slot) return
    const next = job
      ? (BigInt(slot + 1) << 32n) | (marks & 0xffffffffn)
      : (marks & ~0xffffffffn) | BigInt(slot + 1)
    if (atomicsCompareExchange(table.words, SLOTS_USED, marks, next) === marks) return
  }
}

export function slotToken(table: SlotTable, slot: number): bigint {
  return atomicsLoad(table.words, table.base + slot * table.stride)
}

/** A tagged word's value, or undefined once the row no longer carries this identity's tag. */
export function slotWord(
  table: SlotTable,
  slot: number,
  index: number,
  id: number,
): number | undefined {
  const word = atomicsLoad(table.words, table.base + slot * table.stride + index)
  if (Number(word >> 32n) !== id) return undefined
  return Number(BigInt.asIntN(32, word))
}

export function validity(raw: BigInt64Array, id: number): CellValidity {
  return {
    buffer: typedArrayBuffer(raw) as SharedArrayBuffer,
    byteOffset: typedArrayByteOffset(raw),
    id,
  }
}

export function directoryProcessValidity(handle: DirectoryHandle): CellValidity {
  return validity(row(handle.directory, handle.slot), handle.pid)
}

export function cells(raw: BigInt64Array, id: number, offset: number, count = 1): TaggedCells {
  return new TaggedCells(typedArraySubarray(raw, offset, offset + count), id)
}

// Escaping views require a live row; private retirement helpers intentionally retain
// their tagged access while forwarding lifecycle-3 ancestry.
function liveCells(raw: BigInt64Array, id: number, offset: number, count = 1): TaggedCells {
  return new TaggedCells(typedArraySubarray(raw, offset, offset + count), id, validity(raw, id))
}

function identity(raw: BigInt64Array): number {
  return identityOf(atomicsLoad(raw, 0))
}

export function identityOf(control: bigint): number {
  return (control & 0xffffffffn) === RowPhase.LIVE ? Number(control >> 32n) : 0
}

export function valid(raw: BigInt64Array, id: number): boolean {
  return atomicsLoad(raw, 0) === phaseToken(id, RowPhase.LIVE)
}

export function directorySlots(directory: SharedArrayBuffer): number[] {
  return liveSlots(directory, false)
}

export function directoryJobs(directory: SharedArrayBuffer): number[] {
  return liveSlots(directory, true)
}

/** Published process rows whose row-backed `STAMP_WITNESS` is still armed (`1`). */
export function armedDirectoryStampUnits(directory: SharedArrayBuffer): DirectoryStampUnit[] {
  const table = slotTable(directory, false)
  const units: DirectoryStampUnit[] = []
  for (let slot = 0; slot < table.used; slot++) {
    const pid = identityOf(slotToken(table, slot))
    if (!pid || slotWord(table, slot, STAMP_WITNESS, pid) !== 1) continue
    arrayAppend(units, { directory, slot, pid })
  }
  return units
}

/** Slots whose row holds a live identity. */
function liveSlots(directory: SharedArrayBuffer, job: boolean): number[] {
  const table = slotTable(directory, job)
  const slots: number[] = []
  for (let slot = 0; slot < table.used; slot++)
    if (identityOf(slotToken(table, slot))) arrayAppend(slots, slot)
  return slots
}

export function directoryJob(directory: SharedArrayBuffer, slot: number, expected?: number) {
  const raw = row(directory, slot, true),
    id = expected ?? identity(raw)
  if (!id || !valid(raw, id)) throw new ProcessError(ProcessErrno.CHILD, "job has been collected")
  const data = new TaggedCells(raw, id)
  const leaderPid = data.load(JobRow.LEADER)
  const state = {
    slot,
    id,
    ownerPid: data.load(JobRow.OWNER),
    leaderPid,
    foreground: data.load(JobRow.FOREGROUND) !== 0,
    jobLifetime:
      data.load(JobRow.LIFETIME) === JobLifetimeWord.INDEPENDENT
        ? JobLifetime.INDEPENDENT
        : JobLifetime.CALLER_FATAL,
    lifetime: liveCells(raw, id, JobRow.LIFETIME),
    retirement: liveCells(raw, id, JobRow.RETIREMENT),
    controlParent: liveCells(raw, id, JobRow.CONTROL_PARENT),
    rootPid: data.load(JobRow.ROOT),
    pending: liveCells(raw, id, JobRow.PENDING),
    outcome: new OutcomeCell(
      typedArraySubarray(raw, JobRow.OUTCOME, JobRow.OUTCOME + 1),
      leaderPid,
      validity(raw, id),
    ),
  }
  if (!valid(raw, id)) throw new ProcessError(ProcessErrno.CHILD, "job has been collected")
  return state
}

function directoryProcessKind(kind: number): ProcessKind {
  if (kind === ProcessKindWord.THREAD) return "thread"
  if (kind === ProcessKindWord.LEADER) return "process"
  return checkedProcessKind(kind)
}

export function directoryState(handle: DirectoryHandle, slot = handle.slot) {
  // A bootstrap's own handle yields no process authority once the broker retired its image.
  requireBootstrapClaim(handle)
  const raw = row(handle.directory, slot),
    pid = slot === handle.slot ? handle.pid : identity(raw)
  if (!pid || !valid(raw, pid))
    throw new ProcessError(ProcessErrno.SRCH, "process incarnation was collected")
  const data = new TaggedCells(raw, pid),
    job = data.load(ProcessRow.JOB),
    jobSlot = data.load(ProcessRow.JOB_SLOT)
  const group = directoryJob(handle.directory, jobSlot, job)
  const logicalPid = data.load(PROCESS_ID),
    logicalParent = data.load(PROCESS_PARENT),
    kind = data.load(PROCESS_KIND)
  const processIdentity = snapshotLogicalProcessIdentity({
    pid: logicalPid,
    parentPid: logicalParent,
  })
  const arbiter = liveCells(raw, pid, PROCESS_ARBITER)
  const state = {
    slot,
    pid,
    parentPid: data.load(ProcessRow.PARENT),
    processIdentity,
    processKind: directoryProcessKind(kind),
    // Spawn/exec alone need this view; ordinary lookup keeps its existing construction bound.
    get imageAdmission() {
      return liveCells(raw, pid, IMAGE_ADMISSION)
    },
    /** [pgid, sid]; written by proc/owner/ on publication and membership changes. */
    get membership() {
      return liveCells(raw, pid, PROCESS_PGID, 2)
    },
    /** Set to 1 by proc/owner/ on exec-commit; cleared on row publication/reuse. */
    get execCommitted() {
      return liveCells(raw, pid, PROCESS_EXEC_COMMITTED)
    },
    /** The logical process's `RunState`; only `publishRunState` writes it, on the anchor row. */
    get runState() {
      return liveCells(raw, pid, PROCESS_RUN_STATE)
    },
    /** The filesystem context key of the image on this row; `NO_CONTEXT` names none. */
    get context() {
      return liveCells(raw, pid, PROCESS_CONTEXT)
    },
    get userTicks() {
      return liveCells(raw, pid, PROCESS_USER_TICKS)
    },
    get childTicks() {
      return liveCells(raw, pid, PROCESS_CHILD_TICKS)
    },
    get controllingTty() {
      return liveCells(raw, pid, PROCESS_CTTY)
    },
    /** Public task ids of secondary images. Only OwnerThreads publishes these. */
    get threadIds() {
      return liveCells(raw, pid, PROCESS_THREAD_IDS, MAX_PROCESS_THREADS)
    },
    /** Owner-owned SIGCHLD flags (`SA_NOCLDSTOP | SA_NOCLDWAIT`); zeroed on exec and reuse. */
    get sigchldFlags() {
      return liveCells(raw, pid, PROCESS_SIGCHLD_FLAGS)
    },
    /** Owner-owned tear-free 64-bit SIGCHLD info word; zeroed on reuse and disposition discard. */
    get sigchldInfo() {
      return typedArraySubarray(raw, PROCESS_SIGCHLD_INFO, PROCESS_SIGCHLD_INFO + 1)
    },
    job,
    jobSlot,
    rootPid: data.load(ProcessRow.ROOT),
    controlParent: liveCells(raw, pid, ProcessRow.CONTROL_PARENT),
    jobOwner: group.ownerPid,
    jobLeaderPid: group.leaderPid,
    jobForeground: group.foreground,
    jobLifetime: group.jobLifetime,
    jobOutcome: group.outcome,
    jobControlParent: group.controlParent,
    jobPending: group.pending,
    confirmed: liveCells(raw, pid, ProcessRow.CONFIRMED),
    jobConfirmed: liveCells(raw, pid, ProcessRow.JOB_CONFIRMED),
    terminalAdmission: liveCells(raw, pid, ProcessRow.TERMINAL_ADMISSION),
    terminalStopped: liveCells(raw, pid, ProcessRow.TERMINAL_STOPPED),
    signals: {
      interrupt: liveCells(raw, pid, ProcessRow.INTERRUPT),
      requestedSignal: liveCells(raw, pid, ProcessRow.REQUESTED_SIGNAL),
      outcome: new OutcomeCell(
        typedArraySubarray(raw, ProcessRow.OUTCOME, ProcessRow.OUTCOME + 1),
        pid,
        validity(raw, pid),
        liveCells(raw, pid, ProcessRow.DIAGNOSTIC, START_DIAGNOSTIC_WORDS),
        arbiter,
      ),
      arbiter,
      signalState: liveCells(raw, pid, ProcessRow.SIGNAL_STATE, SIGNAL_STATE_WORDS),
      jobStop: liveCells(raw, pid, PROCESS_JOB_STOP),
      jobStopAck: liveCells(raw, pid, PROCESS_JOB_STOP_ACK),
      sigchldInfo: typedArraySubarray(raw, PROCESS_SIGCHLD_INFO, PROCESS_SIGCHLD_INFO + 1),
    } satisfies SignalTransport,
    wake: directoryWake(handle.directory),
  }
  if (!valid(raw, pid))
    throw new ProcessError(ProcessErrno.SRCH, "process incarnation was collected")
  return state
}

/** The shared job identity a published row carries for its job. */
export function directoryJobIdentity(state: ReturnType<typeof directoryState>): SharedJobIdentity {
  return {
    ownerPid: state.jobOwner,
    controlParent: controlLoad(state.jobControlParent),
    leaderPid: state.jobLeaderPid,
    outcome: state.jobOutcome,
    foreground: state.jobForeground,
    jobLifetime: state.jobLifetime,
  }
}

/** Collected incarnations retain their metadata until both cleanup and native return. */
export function directoryHasProcessSibling(handle: DirectoryHandle, processPid: number): boolean {
  directoryState(handle)
  const table = slotTable(handle.directory, false)
  for (let slot = 0; slot < table.used; slot++) {
    const token = slotToken(table, slot),
      pid = Number(token >> 32n)
    const phase = token & 0xffffffffn
    if (
      pid === handle.pid ||
      (phase !== RowPhase.LIVE && phase !== RowPhase.RETIRING && phase !== RowPhase.COLLECTED)
    )
      continue
    if (slotWord(table, slot, PROCESS_ID, pid) !== processPid) continue
    const complete =
      slotWord(table, slot, ProcessRow.CONFIRMED, pid) === 1 &&
      slotWord(table, slot, ProcessRow.NATIVE_RETURN, pid) === 1
    if (!complete && slotToken(table, slot) === token) return true
  }
  return false
}

/** Scan live identities without constructing state for unrelated process rows. */
export function findDirectoryProcess(handle: DirectoryHandle, pid: number) {
  const table = slotTable(handle.directory, false)
  for (let slot = 0; slot < table.used; slot++) {
    const token = slotToken(table, slot)
    if ((token & 0xffffffffn) !== RowPhase.LIVE || Number(token >> 32n) !== pid) continue
    // The caller's own physical slot must still belong to its captured incarnation.
    if (slot === handle.slot && pid !== handle.pid) continue
    try {
      return directoryState({ directory: handle.directory, slot, pid })
    } catch (error) {
      rethrowUnlessCollected(error)
    }
  }
  return undefined
}

/** Only generation-captured entries escape enumeration; unrelated collection is harmless. */
export function isCollectedProcess(error: unknown): error is ProcessError {
  return (
    error instanceof ProcessError &&
    (error.errno === ProcessErrno.SRCH || error.errno === ProcessErrno.CHILD)
  )
}

export function rethrowUnlessCollected(error: unknown): void {
  if (!isCollectedProcess(error)) throw error
}

export function* directoryProcesses(
  directory: SharedArrayBuffer,
): Generator<ReturnType<typeof directoryState>> {
  const table = slotTable(directory, false)
  for (let slot = 0; slot < table.used; slot++) {
    const pid = identityOf(slotToken(table, slot))
    if (!pid) continue
    try {
      yield directoryState({ directory, slot, pid })
    } catch (error) {
      rethrowUnlessCollected(error)
    }
  }
}

/** Read-only execution-handle lookup: ignores processes whose job was sealed/collected. */
export function peekDirectoryProcess(
  directory: SharedArrayBuffer,
  pid: number,
): ReturnType<typeof directoryState> | undefined {
  // Embedders can probe any number; one that is not an identity names no row.
  if (!Number.isInteger(pid)) return undefined
  const table = slotTable(directory, false)
  const live = phaseToken(pid, RowPhase.LIVE)
  for (let slot = 0; slot < table.used; slot++) {
    if (slotToken(table, slot) !== live) continue
    const state = readUnsealedDirectoryProcess({ directory, slot, pid })
    if (state) return state
  }
  return undefined
}

/** Read-only word-indexed scan: returns live/zombie members whose job is not sealed. */
function directoryRowsByWord(
  directory: SharedArrayBuffer,
  offset: number,
  value: number,
  callerSlot?: number,
  callerPid?: number,
): ReturnType<typeof directoryState>[] {
  const matches: ReturnType<typeof directoryState>[] = []
  if (!Number.isInteger(value) || value <= 0 || value > 0x7fffffff) return matches
  const table = slotTable(directory, false)
  for (let slot = 0; slot < table.used; slot++) {
    const token = slotToken(table, slot)
    if ((token & 0xffffffffn) !== RowPhase.LIVE) continue
    const pid = Number(token >> 32n)
    if (callerSlot !== undefined && slot === callerSlot && pid !== callerPid) continue
    if (slotWord(table, slot, offset, pid) !== value) continue
    const state = readUnsealedDirectoryProcess({ directory, slot, pid })
    if (state) arrayAppend(matches, state)
  }
  return matches
}

/** Live and zombie rows of one logical process, threads included, whose job is unsealed. */
export function directoryLogicalMembers(
  directory: SharedArrayBuffer,
  processId: number,
): ReturnType<typeof directoryState>[] {
  return directoryRowsByWord(directory, PROCESS_ID, processId)
}

/** Rows of process group `pgid`, threads and zombies included, whose job is unsealed. */
export function directoryGroupMembers(
  directory: SharedArrayBuffer,
  pgid: number,
): ReturnType<typeof directoryState>[] {
  return directoryRowsByWord(directory, PROCESS_PGID, pgid)
}

/**
 * Whether a process row participates in POSIX process groups and sessions.
 * In-flight reservations (`outcome === null`), running processes, and unreaped exited/signaled
 * zombies are eligible; `start-failed` rows never became a process and join no group.
 */
export function directoryMembershipEligible(row: ReturnType<typeof directoryState>): boolean {
  try {
    return readOutcome(row.signals.outcome)?.kind !== ProcessExitKind.START_FAILED
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return false
  }
}

/** Shared Int32 seqlock word guarding multi-word POSIX membership writes. */
export function directoryMembershipSequence(directory: SharedArrayBuffer): Int32Array {
  return new Int32ArrayConstructor(directory, MEMBERSHIP_SEQ_OFFSET, 1)
}

/** Bracket a single-writer (process-owner) membership mutation with an odd->even seqlock. */
export function updateDirectoryMembership(directory: SharedArrayBuffer, mutate: () => void): void {
  const seq = directoryMembershipSequence(directory)
  atomicsAdd(seq, 0, 1)
  try {
    mutate()
  } finally {
    atomicsAdd(seq, 0, 1)
  }
}

/** Read a coherent membership snapshot from a completed owner turn without locking the writer. */
export function readDirectoryMembership<T>(
  directory: SharedArrayBuffer,
  read: () => T,
  onRetry?: () => void,
): T {
  const seq = directoryMembershipSequence(directory)
  for (;;) {
    const before = atomicsLoad(seq, 0)
    if ((before & 1) !== 0) {
      onRetry?.()
      continue
    }
    const value = read()
    if (atomicsLoad(seq, 0) === before) return value
    onRetry?.()
  }
}

function readUnsealedDirectoryProcess(
  process: DirectoryHandle,
): ReturnType<typeof directoryState> | undefined {
  try {
    const state = directoryState(process)
    if (controlLoad(state.jobPending, 0) >= 0) return state
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
  return undefined
}

/** Read-only execution-handle probe against an authoritative shared directory. */
export function probeDirectoryProcess(
  directory: SharedArrayBuffer,
  callerPid: number,
  pid: number,
): boolean {
  const target = peekDirectoryProcess(directory, pid)
  if (!target) throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`)
  try {
    return directoryControls(
      directory,
      () => {
        controlLoad(target.controlParent)
        return target.pid
      },
      callerPid,
    )
  } catch (error) {
    if (isCollectedProcess(error))
      throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`)
    throw error
  }
}

/** Read-only logical-PID probe against an authoritative shared directory. */
export function probeDirectoryLogicalPid(
  directory: SharedArrayBuffer,
  callerPid: number,
  processId: number,
  callerSlot?: number,
): boolean {
  const matches = directoryRowsByWord(directory, PROCESS_ID, processId, callerSlot, callerPid)
  let found = false
  for (let index = 0; index < matches.length; index++) {
    const controlled = probeDirectoryMember(directory, matches[index]!, callerPid)
    if (controlled) return true
    if (controlled === false) found = true
  }
  if (!found) throw new ProcessError(ProcessErrno.SRCH, `unknown process ${processId}`)
  return false
}

function probeDirectoryMember(
  directory: SharedArrayBuffer,
  target: ReturnType<typeof directoryState>,
  callerPid: number,
): boolean | undefined {
  try {
    return directoryControls(
      directory,
      () => {
        controlLoad(target.controlParent)
        return target.pid
      },
      callerPid,
    )
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return undefined
  }
}

/** Read-only job probe against an authoritative shared directory. */
export function probeDirectoryJob(
  directory: SharedArrayBuffer,
  callerPid: number,
  job: number,
): boolean {
  const group = peekDirectoryJob(directory, job)
  if (!group) throw new ProcessError(ProcessErrno.SRCH, `unknown job ${job}`)
  try {
    return directoryControls(directory, () => controlLoad(group.controlParent), callerPid, true)
  } catch (error) {
    if (isCollectedProcess(error)) throw new ProcessError(ProcessErrno.SRCH, `unknown job ${job}`)
    throw error
  }
}

/** Read-only job lookup: never assists sealed collection or wakes the directory. */
export function peekDirectoryJob(
  directory: SharedArrayBuffer,
  id: number,
): ReturnType<typeof directoryJob> | undefined {
  if (!Number.isInteger(id)) return undefined
  const table = slotTable(directory, true)
  const live = phaseToken(id, RowPhase.LIVE)
  for (let slot = 0; slot < table.used; slot++) {
    if (slotToken(table, slot) !== live) continue
    try {
      const sealed = controlLoad(cells(row(directory, slot, true), id, JobRow.PENDING)) < 0
      return sealed ? undefined : directoryJob(directory, slot, id)
    } catch (error) {
      rethrowUnlessCollected(error)
    }
  }
  return undefined
}

/** Retiring ancestors remain traversable until every incoming link has been forwarded. */
function directoryParent(
  directory: SharedArrayBuffer,
  pid: number,
  retiringOnly = false,
): number | undefined {
  const table = slotTable(directory, false)
  for (let slot = 0; slot < table.used; slot++) {
    const token = slotToken(table, slot),
      phase = token & 0xffffffffn
    if (Number(token >> 32n) !== pid || (phase !== RowPhase.LIVE && phase !== RowPhase.RETIRING))
      continue
    if (retiringOnly && phase === RowPhase.LIVE) return 0
    const edge = slotWord(table, slot, ProcessRow.CONTROL_PARENT, pid)
    if (edge === undefined) continue
    const parent = edge < 0 ? -edge - 1 : edge
    return slotToken(table, slot) === token ? parent : undefined
  }
  return undefined
}

export function directoryControls(
  directory: SharedArrayBuffer,
  first: () => number,
  caller: number,
  retiringOnly = false,
): boolean {
  // A vanished intermediate row implies forwarding progress. Restart from a live source
  // rather than treating that transient gap as failed authorization.
  for (let attempt = 0; attempt <= directoryCapacity(directory); attempt++) {
    const controlled = directoryControlAttempt(directory, first(), caller, retiringOnly)
    if (controlled !== undefined) return controlled
  }
  return false
}

function directoryControlAttempt(
  directory: SharedArrayBuffer,
  pid: number,
  caller: number,
  retiringOnly: boolean,
): boolean | undefined {
  const seen = new SetConstructor<number>()
  while (pid !== 0 && !setHas(seen, pid)) {
    if (pid === caller) return true
    setAdd(seen, pid)
    const parent = directoryParent(directory, pid, retiringOnly)
    if (parent === undefined) return undefined
    pid = parent
  }
  return false
}

/** Exact captured storage, not ordinary live process authority. */
export function directoryObservationLocation(handle: DirectoryHandle): {
  readonly identity: BigInt64Array
  readonly outcome: BigInt64Array
  readonly nativeReturn: BigInt64Array
  readonly domain: bigint
} {
  const raw = row(handle.directory, handle.slot)
  return {
    identity: typedArraySubarray(raw, 0, 1),
    outcome: typedArraySubarray(raw, ProcessRow.OUTCOME, ProcessRow.OUTCOME + 1),
    nativeReturn: typedArraySubarray(raw, ProcessRow.NATIVE_RETURN, ProcessRow.NATIVE_RETURN + 1),
    domain: directoryDomain(handle.directory),
  }
}

export function freeReturnedProcess(raw: BigInt64Array, pid: number): void {
  if (atomicsLoad(raw, ProcessRow.NATIVE_RETURN) !== packedControl(pid, 1)) return
  atomicsCompareExchange(raw, 0, phaseToken(pid, RowPhase.COLLECTED), ROW_FREE)
}

/** Called only after the stable observation token has expired. */
export function returnDirectoryProcess(handle: DirectoryHandle): void {
  const raw = row(handle.directory, handle.slot)
  if (Number(atomicsLoad(raw, 0) >> 32n) !== handle.pid) return
  atomicsCompareExchange(
    raw,
    ProcessRow.NATIVE_RETURN,
    packedControl(handle.pid, 0),
    packedControl(handle.pid, 1),
  )
  freeReturnedProcess(raw, handle.pid)
  wakeDirectory(handle.directory)
}
