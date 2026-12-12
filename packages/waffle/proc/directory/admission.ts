import { packedControl } from "../control.ts"
import {
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  BigInt64ArrayConstructor,
  BigIntConstructor,
  Int32ArrayConstructor,
  objectFreeze,
  sharedArrayBufferByteLength,
  Uint32ArrayConstructor,
} from "../intrinsics.ts"
import { START_DIAGNOSTIC_WORDS } from "../start-diagnostic.ts"
import { ProcessErrno, ProcessError } from "../types.ts"

/* The directory is a header, then one row per process slot, then one row per job slot. */
export const HEADER_BYTES = 32
/** Bytes of one BigInt64 word, in the header and in every row. */
const WORD_BYTES = 8
/** BigInt64 words before the first row. */
export const HEADER_WORDS = HEADER_BYTES / WORD_BYTES
/** Header Int32 word at byte 0: seqlock bumped before (even -> odd) and after (odd -> even)
 * every process-owner membership write so lock-free readers always see a coherent snapshot. */
export const MEMBERSHIP_SEQ_OFFSET = 0
/** Header Int32 word bumped and notified on every change that a waiter may care about. */
const WAKE_OFFSET = 4
/** Header BigInt64 word holding the directory's random identity, written once at creation. */
const DOMAIN_OFFSET = 8
/** Header BigInt64 word packing the active, reserved and intent admission counts. */
const ADMISSION_OFFSET = 16
/** Header BigInt64 word whose low and high halves are one past the highest process and job slot
 * ever claimed. Both halves only grow. */
export const SLOTS_USED = 3
/** Int32 cells of one process's signal state, stored in `ProcessRow.SIGNAL_STATE`. */
export const SIGNAL_STATE_WORDS = 65

/** Word indexes of a process row. Word 0 is the row token. SLOT_USER_TICKS outlives the PID. */
export const ProcessRow = objectFreeze({
  PARENT: 1,
  JOB: 2,
  INTERRUPT: 3,
  REQUESTED_SIGNAL: 4,
  OUTCOME: 5,
  SIGNAL_STATE: 6,
  CONFIRMED: 71,
  JOB_CONFIRMED: 72,
  CONTROL_PARENT: 73,
  ROOT: 74,
  JOB_SLOT: 75,
  TERMINAL_ADMISSION: 76,
  TERMINAL_STOPPED: 77,
  NATIVE_RETURN: 78,
  DIAGNOSTIC: 79,
} as const)
/** Low bits of an outcome word: 0 while the process runs, its exit kind once it has exited. */
export const OUTCOME_TAG_MASK = 3n
/** Word indexes of a job row. Word 0 is the row token. */
export const JobRow = objectFreeze({
  OWNER: 1,
  LEADER: 2,
  OUTCOME: 3,
  PENDING: 4,
  FOREGROUND: 5,
  CONTROL_PARENT: 6,
  ROOT: 7,
  LIFETIME: 8,
  RETIREMENT: 9,
} as const)
/** Low half of a row token: where the row is in its life. */
export const RowPhase = objectFreeze({
  LIVE: 1n,
  RESERVED: 2n,
  RETIRING: 3n,
  COLLECTED: 4n,
} as const)
/** Row token of an unclaimed row. */
export const ROW_FREE = 0n
/** Row token of `id` in `phase`: the id in the high half, packed with captured intrinsics only. */
export function phaseToken(id: number, phase: bigint): bigint {
  return (BigIntConstructor(id) << 32n) | phase
}
/** Values of a job row's lifetime word. */
export const JobLifetimeWord = objectFreeze({
  INDEPENDENT: 0,
  CALLER_FATAL: 1,
  SETTLED: 2,
  CLOSING: 3,
} as const)
/** Words of a process observation lifetime cell: the directory domain, then the observation state. */
export const ObservationWord = objectFreeze({ DOMAIN: 0, STATE: 1 } as const)
export const ObservationState = objectFreeze({ ACTIVE: 1, TERMINATED: 2 } as const)
export const PROCESS_ID = ProcessRow.DIAGNOSTIC + START_DIAGNOSTIC_WORDS
export const PROCESS_PARENT = PROCESS_ID + 1
export const PROCESS_KIND = PROCESS_ID + 2
/** Values of the `PROCESS_KIND` word. */
export const ProcessKindWord = objectFreeze({ LEADER: 0, THREAD: 1 } as const)
export const IMAGE_ADMISSION = PROCESS_ID + 3
// POSIX membership: logical pids of the process group and session leaders.
// Only proc/owner/ writes them; guests only read them for getpgid and getsid.
export const PROCESS_PGID = PROCESS_ID + 4
export const PROCESS_SID = PROCESS_ID + 5
// Set to 1 by proc/owner/ when exec-commit succeeds; zeroed automatically on row reuse.
export const PROCESS_EXEC_COMMITTED = PROCESS_ID + 6
/** Row-backed release witness for active ADMISSION_WORD ownership: packedControl(pid, 0 | 1). */
export const STAMP_WITNESS = PROCESS_ID + 7
/** Per-row job-stop control word written by proc/owner/: 0 = running, else (sig & 0x7f) | (token << 7). */
export const PROCESS_JOB_STOP = PROCESS_ID + 8
/** Per-row job-stop quiescence ack written by worker: 0 = running, token = parked, -1 = native futex. */
export const PROCESS_JOB_STOP_ACK = PROCESS_ID + 9
/** ProcessOwner-owned SIGCHLD flags: `SigchldFlags.NOCLDSTOP | SigchldFlags.NOCLDWAIT`. Zeroed on exec and row reuse. */
export const PROCESS_SIGCHLD_FLAGS = PROCESS_ID + 10
/** ProcessOwner-owned tear-free 64-bit SIGCHLD info word: `(si_pid << 20) | (si_code << 16) | si_status`. */
export const PROCESS_SIGCHLD_INFO = PROCESS_ID + 11
/** SIGCHLD info word of a row that has reported no child state change. */
export const NO_SIGCHLD_INFO = 0n
/** The process arbiter (`proc/directory/arbiter.ts`): `RUNNING`, `EXECING(tid)` or `EXITING`. Zeroed on row reuse. */
export const PROCESS_ARBITER = PROCESS_ID + 12
/**
 * The logical process's run state, a `RunState` value. Only `publishRunState` in
 * `proc/owner/stop.ts` writes it, on the anchor row. Zeroed (`RUNNING`) on row reuse.
 */
export const PROCESS_RUN_STATE = PROCESS_ID + 13
/**
 * The filesystem context key the image on this row runs in, written by the owner turn that binds
 * it: spawn and fork commit, exec commit, root registration, and a fork child that exits without
 * exec, which names its own retired context. Every publication writes it, as
 * `NO_CONTEXT` for a row that names none. A change of this word marks a new image for `/proc`
 * readers.
 */
export const PROCESS_CONTEXT = PROCESS_ID + 14
/** The `PROCESS_CONTEXT` value of a row that names no filesystem context. */
export const NO_CONTEXT = 0
/** PID, image field and linear pages. The first image starts at zero on row publication. */
export const PROCESS_MEMORY_PAGES = PROCESS_ID + 15
/** One plus the controlling PTY slot. The zero value on publication means no terminal. */
export const PROCESS_CTTY = PROCESS_MEMORY_PAGES + 1
/** User ticks for this process and its reaped children. */
export const PROCESS_USER_TICKS = PROCESS_CTTY + 1
export const PROCESS_CHILD_TICKS = PROCESS_USER_TICKS + 1
/** Machine accounting for this slot across *all* occupants. Never cleared on reuse. */
export const SLOT_USER_TICKS = PROCESS_CHILD_TICKS + 1
/** Secondary images share the process row. Each has one owner-published task id. */
export const PROCESS_THREAD_IDS = SLOT_USER_TICKS + 1
export const MAX_PROCESS_THREADS = 4
export const NO_THREAD = 0
export const PROCESS_WORDS = PROCESS_THREAD_IDS + MAX_PROCESS_THREADS

/** Values of `PROCESS_RUN_STATE`. An exited process's state comes from its outcome instead. */
export const RunState = objectFreeze({
  RUNNING: 0,
  /** A job-control stop that not every image has acknowledged yet. */
  SLEEPING: 1,
  /** A completed job stop. */
  STOPPED: 2,
} as const)
export type RunState = (typeof RunState)[keyof typeof RunState]
export const JOB_WORDS = 10
/** Each unit of capacity is one process row and one job row. */
const SLOT_BYTES = (PROCESS_WORDS + JOB_WORDS) * WORD_BYTES

export const SigchldFlags = objectFreeze({
  NONE: 0,
  NOCLDSTOP: 1 << 0,
  NOCLDWAIT: 1 << 1,
} as const)

export const SigchldCode = objectFreeze({
  SI_USER: 0,
  CLD_EXITED: 1,
  CLD_KILLED: 2,
  CLD_DUMPED: 3,
  CLD_TRAPPED: 4,
  CLD_STOPPED: 5,
  CLD_CONTINUED: 6,
} as const)

export interface SigchldInfo {
  readonly pid: number
  readonly code: number
  readonly status: number
}

export function packSigchldInfo(info: SigchldInfo): bigint {
  return (
    (BigIntConstructor(info.pid >>> 0) << 20n) |
    (BigIntConstructor(info.code & 0xf) << 16n) |
    BigIntConstructor(info.status & 0xffff)
  )
}

export function unpackSigchldInfo(word: bigint): SigchldInfo {
  return {
    pid: Number((word >> 20n) & 0xffffffffn) | 0,
    code: Number((word >> 16n) & 0xfn),
    status: Number(word & 0xffffn),
  }
}

const ACTIVE_MASK = 0xffffn
const RESERVED_SHIFT = 16n
const RESERVED_MASK = 0xffffn
const RESERVED_STEP = 1n << RESERVED_SHIFT
const INTENT_SHIFT = 32n
const INTENT_STEP = 1n << INTENT_SHIFT

export const DIRECTORY_MAX_ACTIVE = 0xffffn
export const DIRECTORY_MAX_RESERVED = 0xffffn
export const DIRECTORY_MAX_INTENT = 0x7fffffffn

export function directoryBytes(capacity: number): number {
  return HEADER_BYTES + capacity * SLOT_BYTES
}

export function directoryCapacity(directory: SharedArrayBuffer): number {
  const capacity = (sharedArrayBufferByteLength(directory) - HEADER_BYTES) / SLOT_BYTES
  if (!Number.isInteger(capacity) || capacity < 1) throw new TypeError("invalid process directory")
  return capacity
}

export function directoryRow(
  directory: SharedArrayBuffer,
  slot: number,
  job = false,
): BigInt64Array {
  const capacity = directoryCapacity(directory)
  if (!Number.isInteger(slot) || slot < 0 || slot >= capacity)
    throw new TypeError("invalid process directory slot")
  return new BigInt64ArrayConstructor(
    directory,
    HEADER_BYTES +
      (job ? capacity * PROCESS_WORDS + slot * JOB_WORDS : slot * PROCESS_WORDS) * WORD_BYTES,
    job ? JOB_WORDS : PROCESS_WORDS,
  )
}

export function directoryWake(directory: SharedArrayBuffer): Int32Array {
  return new Int32ArrayConstructor(directory, WAKE_OFFSET, 1)
}

export function directoryDomain(directory: SharedArrayBuffer): bigint {
  return atomicsLoad(new BigInt64ArrayConstructor(directory, DOMAIN_OFFSET, 1), 0)
}

/** The domain word as its two Uint32 halves. */
export function directoryDomainWords(directory: SharedArrayBuffer): Uint32Array {
  return new Uint32ArrayConstructor(directory, DOMAIN_OFFSET, 2)
}

/** The domain as the string that keys a directory in host maps. */
export function directoryDomainId(directory: SharedArrayBuffer): string {
  const words = directoryDomainWords(directory)
  return `${words[0]}:${words[1]}`
}

export function wakeDirectory(directory: SharedArrayBuffer): void {
  const wake = directoryWake(directory)
  atomicsAdd(wake, 0, 1)
  atomicsNotify(wake, 0)
}

function admissionWord(directory: SharedArrayBuffer): BigInt64Array {
  return new BigInt64ArrayConstructor(directory, ADMISSION_OFFSET, 1)
}

function admissionActive(word: bigint): bigint {
  return word & ACTIVE_MASK
}

function admissionReserved(word: bigint): bigint {
  return (word >> RESERVED_SHIFT) & RESERVED_MASK
}

function admissionIntent(word: bigint): bigint {
  return word >> INTENT_SHIFT
}

/** True when ADMISSION_WORD is idle and permanently saturated with zero live fork reservations. */
export function isDirectoryAdmissionExhausted(version: bigint): boolean {
  return (
    version >= 0n &&
    admissionActive(version) === 0n &&
    admissionReserved(version) === 0n &&
    admissionIntent(version) === DIRECTORY_MAX_INTENT
  )
}

/** Acquire one unreserved active unit in ADMISSION_WORD, enforcing both capacity invariants. */
export function stampDirectoryAdmission(directory: SharedArrayBuffer): BigInt64Array {
  const word = admissionWord(directory)
  for (;;) {
    const before = atomicsLoad(word, 0)
    if (before < 0n)
      throw new ProcessError(ProcessErrno.NOTSUP, "process admission identity exhausted")
    const active = admissionActive(before)
    const reserved = admissionReserved(before)
    const intent = admissionIntent(before)
    if (intent + reserved >= DIRECTORY_MAX_INTENT || active + reserved >= DIRECTORY_MAX_ACTIVE)
      throw new ProcessError(ProcessErrno.NOTSUP, "process admission identity exhausted")
    if (atomicsCompareExchange(word, 0, before, before + INTENT_STEP + 1n) === before) return word
  }
}

/** Release one unarmed active unit acquired by `stampDirectoryAdmission` before witness arming. */
export function releaseUnarmedDirectoryActive(directory: SharedArrayBuffer): void {
  atomicsAdd(admissionWord(directory), 0, -1n)
  wakeDirectory(directory)
}

/** Stamp before spawn preparation can hide a reservation from the page owner. */
export function beginDirectoryAdmission(directory: SharedArrayBuffer): () => void {
  const word = stampDirectoryAdmission(directory)
  let active = true
  return () => {
    if (!active) return
    active = false
    atomicsAdd(word, 0, -1n)
    wakeDirectory(directory)
  }
}

/** Reserve one exclusive terminal admission credit for a Phase 1 fork child. */
export function reserveDirectoryTerminalCredit(directory: SharedArrayBuffer): void {
  const word = admissionWord(directory)
  for (;;) {
    const before = atomicsLoad(word, 0)
    if (before < 0n)
      throw new ProcessError(ProcessErrno.NOTSUP, "process admission identity exhausted")
    const active = admissionActive(before)
    const reserved = admissionReserved(before)
    const intent = admissionIntent(before)
    if (
      intent + reserved >= DIRECTORY_MAX_INTENT ||
      active + reserved >= DIRECTORY_MAX_ACTIVE ||
      reserved >= DIRECTORY_MAX_RESERVED
    )
      throw new ProcessError(ProcessErrno.NOTSUP, "process admission identity exhausted")
    if (atomicsCompareExchange(word, 0, before, before + RESERVED_STEP) === before) return
  }
}

/** Return an unused fork terminal credit and wake idle teardown observers waiting for headroom. */
export function releaseDirectoryTerminalCredit(directory: SharedArrayBuffer): void {
  atomicsAdd(admissionWord(directory), 0, -RESERVED_STEP)
  wakeDirectory(directory)
}

/** Atomically convert one reserved fork terminal credit into an active stamp without failing. */
export function activateDirectoryTerminalCredit(directory: SharedArrayBuffer): void {
  atomicsAdd(admissionWord(directory), 0, INTENT_STEP - RESERVED_STEP + 1n)
}

/**
 * Row-backed release witness for one active ADMISSION_WORD unit. Replaces the legacy
 * owner-allocated 4-byte SAB stamp across both ordinary spawn and fork.
 */
export interface DirectoryStampUnit {
  readonly directory: SharedArrayBuffer
  readonly slot: number
  readonly pid: number
}

/** Arm the row-backed release witness on a claimed phase-2 process row. */
export function armDirectoryStampUnit(
  directory: SharedArrayBuffer,
  slot: number,
  pid: number,
): DirectoryStampUnit {
  atomicsStore(directoryRow(directory, slot), STAMP_WITNESS, packedControl(pid, 1))
  return { directory, slot, pid }
}

/** One-shot tagged witness settlement; false when another holder already released this unit. */
export function releaseDirectoryStampUnit(unit: DirectoryStampUnit): boolean {
  const raw = directoryRow(unit.directory, unit.slot)
  const armed = packedControl(unit.pid, 1)
  if (atomicsCompareExchange(raw, STAMP_WITNESS, armed, packedControl(unit.pid, 0)) !== armed)
    return false
  atomicsAdd(admissionWord(unit.directory), 0, -1n)
  wakeDirectory(unit.directory)
  return true
}

/** A pending stamp is not a cancellable reservation or permission to wait for a child. */
export function directoryAdmissionVersion(directory: SharedArrayBuffer): bigint {
  const version = atomicsLoad(admissionWord(directory), 0)
  if (admissionActive(version) !== 0n)
    throw new ProcessError(ProcessErrno.NOTSUP, "process admission is unresolved")
  return version
}

/** The page scope can observe an idle stamp without treating an in-flight spawn as an error. */
export function idleDirectoryAdmission(directory: SharedArrayBuffer): bigint | undefined {
  const version = atomicsLoad(admissionWord(directory), 0)
  if (admissionActive(version) === 0n) return version
}

/** Linearize the owner decision against every concurrent earlier spawn intent. No freeze. */
export function commitDirectoryAdmission(directory: SharedArrayBuffer, version: bigint): void {
  if (version < 0n || isDirectoryAdmissionExhausted(version))
    throw new ProcessError(ProcessErrno.NOTSUP, "process admission identity exhausted")
  if (admissionActive(version) !== 0n)
    throw new ProcessError(ProcessErrno.NOTSUP, "process admission is unresolved")
  if (admissionIntent(version) + admissionReserved(version) >= DIRECTORY_MAX_INTENT)
    throw new ProcessError(ProcessErrno.NOTSUP, "process admission is unresolved")
  const word = admissionWord(directory)
  const observed = atomicsCompareExchange(word, 0, version, version + INTENT_STEP)
  if (observed === version) return
  if (observed < 0n || isDirectoryAdmissionExhausted(observed))
    throw new ProcessError(ProcessErrno.NOTSUP, "process admission identity exhausted")
  throw new ProcessError(ProcessErrno.NOTSUP, "process admission changed during exec")
}
