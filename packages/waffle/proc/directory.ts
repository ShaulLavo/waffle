import {
  type TaggedCells,
  packedControl,
  controlCas,
  controlCasCommitted,
  controlLoad,
} from "./control.js"
import {
  OutcomeCell,
  OUTCOME_LIVE_FLAGS_MASK,
  claimOutcome,
  decodeOutcome,
  readOutcome,
} from "./outcome.js"
import {
  PROCESS_ID,
  PROCESS_PARENT,
  PROCESS_KIND,
  IMAGE_ADMISSION,
  PROCESS_PGID,
  PROCESS_SID,
  STAMP_WITNESS,
  PROCESS_SIGCHLD_INFO,
  PROCESS_SIGCHLD_FLAGS,
  NO_CONTEXT,
  PROCESS_CONTEXT,
  ProcessRow,
  JobRow,
  RowPhase,
  ROW_FREE,
  NO_SIGCHLD_INFO,
  JobLifetimeWord,
  SIGNAL_STATE_WORDS,
  phaseToken,
  DIRECTORY_MAX_ACTIVE,
  DIRECTORY_MAX_RESERVED,
  DIRECTORY_MAX_INTENT,
  directoryCapacity,
  directoryRow as row,
  wakeDirectory,
  directoryWake,
  directoryDomain,
  directoryDomainId,
  isDirectoryAdmissionExhausted,
  stampDirectoryAdmission,
  releaseUnarmedDirectoryActive,
  beginDirectoryAdmission,
  reserveDirectoryTerminalCredit,
  releaseDirectoryTerminalCredit,
  activateDirectoryTerminalCredit,
  armDirectoryStampUnit,
  releaseDirectoryStampUnit,
  directoryAdmissionVersion,
  idleDirectoryAdmission,
  commitDirectoryAdmission,
  type DirectoryStampUnit,
  ProcessKindWord,
  OUTCOME_TAG_MASK,
} from "./directory/admission.js"
import {
  type DirectoryHandle,
  type SlotTable,
  createDirectory,
  initializeDirectoryLifetime,
  createDirectoryLifetime,
  slotTable,
  markSlotUsed,
  slotToken,
  slotWord,
  validity,
  directoryProcessValidity,
  cells,
  identityOf,
  valid,
  directorySlots,
  directoryJobs,
  armedDirectoryStampUnits,
  directoryJob,
  directoryJobIdentity,
  directoryState,
  directoryHasProcessSibling,
  findDirectoryProcess,
  isCollectedProcess,
  rethrowUnlessCollected,
  directoryProcesses,
  peekDirectoryProcess,
  directoryLogicalMembers,
  directoryGroupMembers,
  directoryMembershipEligible,
  directoryMembershipSequence,
  updateDirectoryMembership,
  readDirectoryMembership,
  probeDirectoryProcess,
  probeDirectoryLogicalPid,
  probeDirectoryJob,
  peekDirectoryJob,
  directoryControls,
  directoryObservationLocation,
  freeReturnedProcess,
  returnDirectoryProcess,
} from "./directory/state.js"
export {
  DIRECTORY_MAX_ACTIVE,
  DIRECTORY_MAX_RESERVED,
  DIRECTORY_MAX_INTENT,
  directoryCapacity,
  wakeDirectory,
  directoryWake,
  directoryDomain,
  directoryDomainId,
  isDirectoryAdmissionExhausted,
  stampDirectoryAdmission,
  releaseUnarmedDirectoryActive,
  beginDirectoryAdmission,
  reserveDirectoryTerminalCredit,
  releaseDirectoryTerminalCredit,
  activateDirectoryTerminalCredit,
  armDirectoryStampUnit,
  releaseDirectoryStampUnit,
  directoryAdmissionVersion,
  idleDirectoryAdmission,
  commitDirectoryAdmission,
  type DirectoryStampUnit,
  type DirectoryHandle,
  createDirectory,
  initializeDirectoryLifetime,
  createDirectoryLifetime,
  directoryProcessValidity,
  directorySlots,
  directoryJobs,
  armedDirectoryStampUnits,
  directoryJob,
  directoryJobIdentity,
  directoryState,
  directoryHasProcessSibling,
  findDirectoryProcess,
  isCollectedProcess,
  directoryProcesses,
  peekDirectoryProcess,
  directoryLogicalMembers,
  directoryGroupMembers,
  directoryMembershipEligible,
  directoryMembershipSequence,
  updateDirectoryMembership,
  readDirectoryMembership,
  probeDirectoryProcess,
  probeDirectoryLogicalPid,
  probeDirectoryJob,
  peekDirectoryJob,
  directoryControls,
  directoryObservationLocation,
  returnDirectoryProcess,
}
import {
  ProcessExitKind,
  checkedProcessKind,
  type ProcessKind,
  ProcessErrno,
  ProcessError,
  type ProcessExit,
  JobLifetime,
} from "./types.js"
import {
  copyForkChildSignals,
  initializeSpawnSignals,
  requestSignal,
  SIGNAL_SEALED,
  signalMask,
  snapshotForkExecSignals,
  type SpawnSignalInit,
  SignalAction,
} from "./signals.js"
import {
  arrayAppend,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  BigIntConstructor,
  typedArraySubarray,
  MapConstructor,
  mapGet,
  mapSet,
  mapHas,
  mapForEach,
  typedArrayLength,
  objectFreeze,
} from "./intrinsics.ts"
import { ArbiterState, readArbiter } from "./directory/arbiter.js"
import { NodeKinds } from "../core/node-kinds.js"

function helpProcessCollection(directory: SharedArrayBuffer, slot: number, token: bigint): void {
  if ((token & 0xffffffffn) === RowPhase.RETIRING)
    finishCollection(directory, slot, Number(token >> 32n))
}
function allocate(
  directory: SharedArrayBuffer,
  id: number,
  job = false,
): { slot: number; raw: BigInt64Array } {
  helpDirectoryJobs(directory)
  const table = slotTable(directory, job)
  for (let slot = 0; slot < table.capacity; slot++) {
    if (!job) helpProcessCollection(directory, slot, slotToken(table, slot))
    const claimed = atomicsCompareExchange(
      table.words,
      table.base + slot * table.stride,
      ROW_FREE,
      phaseToken(id, RowPhase.RESERVED),
    )
    if (claimed !== ROW_FREE) continue
    const claimedRow = row(directory, slot, job)
    if (job) {
      atomicsStore(claimedRow, JobRow.OWNER, packedControl(id, 0))
      atomicsStore(claimedRow, JobRow.CONTROL_PARENT, packedControl(id, 0))
      atomicsStore(claimedRow, JobRow.LIFETIME, packedControl(id, 0))
    } else {
      atomicsStore(claimedRow, ProcessRow.CONTROL_PARENT, packedControl(id, 0))
      atomicsStore(claimedRow, STAMP_WITNESS, packedControl(id, 0))
    }
    markSlotUsed(table, job, slot)
    return { slot, raw: claimedRow }
  }
  throw new ProcessError(
    ProcessErrno.AGAIN,
    job ? "job directory is full" : "process directory is full",
  )
}
/** Claim a hidden process row for a fork reservation. */
export function reserveDirectoryForkRow(
  directory: SharedArrayBuffer,
  pid: number,
): { readonly slot: number } {
  const { slot } = allocate(directory, pid, false)
  return { slot }
}
/** The owner has proved rollback. Settle the converted stamp or return the unspent credit. */
export function abortDirectoryFork(child: DirectoryStampUnit): boolean {
  const { directory, slot, pid } = child
  const raw = row(directory, slot)
  if (atomicsLoad(raw, 0) !== phaseToken(pid, RowPhase.RESERVED)) return false
  const converted = releaseDirectoryStampUnit(child)
  releaseUncommittedProcessRow(raw, pid)
  if (!converted) releaseDirectoryTerminalCredit(directory)
  return true
}

/** Release an unpublished phase-2 process row after any armed witness has been settled. */
export function releaseReservedDirectoryRow(
  directory: SharedArrayBuffer,
  slot: number,
  pid: number,
): void {
  releaseUncommittedProcessRow(row(directory, slot), pid)
}
function releaseUncommittedProcessRow(raw: BigInt64Array, pid: number): void {
  atomicsStore(raw, ProcessRow.CONTROL_PARENT, packedControl(pid, 0))
  atomicsCompareExchange(raw, 0, phaseToken(pid, RowPhase.RESERVED), ROW_FREE)
}
function releaseUncommittedJobRow(raw: BigInt64Array, job: number): void {
  atomicsStore(raw, JobRow.LIFETIME, packedControl(job, 0))
  atomicsStore(raw, JobRow.CONTROL_PARENT, packedControl(job, 0))
  atomicsStore(raw, JobRow.OWNER, packedControl(job, 0))
  atomicsCompareExchange(raw, 0, phaseToken(job, RowPhase.RESERVED), ROW_FREE)
}
export function* directoryGroups(
  directory: SharedArrayBuffer,
): Generator<ReturnType<typeof directoryJob>> {
  const table = slotTable(directory, true)
  for (let slot = 0; slot < table.used; slot++) {
    const group = readDirectoryGroup(directory, table, slot)
    if (group === undefined) continue
    try {
      yield group
    } catch (error) {
      rethrowUnlessCollected(error)
    }
  }
}
export function findDirectoryJob(
  directory: SharedArrayBuffer,
  id: number,
): ReturnType<typeof directoryJob> | undefined {
  const expected = { id }
  const table = slotTable(directory, true)
  for (let slot = 0; slot < table.used; slot++) {
    const group = readDirectoryGroup(directory, table, slot, expected)
    if (group !== undefined) return group
  }
  return undefined
}
/** Recover an uncollected owned job by its leader PID even after the leader process row auto-reaped. */
export function findOwnedDirectoryJobByLeader(
  directory: SharedArrayBuffer,
  ownerPid: number,
  leaderPid: number,
): number | undefined {
  const table = slotTable(directory, true)
  for (let slot = 0; slot < table.used; slot++) {
    const group = readDirectoryGroup(directory, table, slot)
    if (!group || group.leaderPid !== leaderPid || group.ownerPid !== ownerPid) continue
    try {
      if (controlLoad(group.pending) >= 0) return group.id
    } catch (error) {
      rethrowUnlessCollected(error)
    }
  }
  return undefined
}
function readDirectoryGroup(
  directory: SharedArrayBuffer,
  table: SlotTable,
  slot: number,
  expected?: { id: number },
): ReturnType<typeof directoryJob> | undefined {
  const token = slotToken(table, slot)
  const id = Number(token >> 32n)
  if (!id) return undefined
  const phase = token & 0xffffffffn
  try {
    if (helpSealedJob(directory, slot, id, phase)) return undefined
    if (phase === RowPhase.LIVE && (expected === undefined || id === expected.id))
      return directoryJob(directory, slot, id)
  } catch (error) {
    rethrowUnlessCollected(error)
  }
  return undefined
}
function initializeDirectoryJob(
  raw: BigInt64Array,
  job: number,
  ownerPid: number,
  leaderPid: number,
  rootPid: number,
  foreground: boolean,
  jobLifetime: JobLifetime,
): void {
  for (let i = 1; i < typedArrayLength(raw); i++) atomicsStore(raw, i, packedControl(job, 0))
  atomicsStore(raw, JobRow.OWNER, packedControl(job, ownerPid))
  atomicsStore(raw, JobRow.LEADER, packedControl(job, leaderPid))
  atomicsStore(raw, JobRow.OUTCOME, BigInt(leaderPid) << 3n)
  atomicsStore(raw, JobRow.PENDING, packedControl(job, 1))
  atomicsStore(raw, JobRow.FOREGROUND, packedControl(job, Number(foreground)))
  atomicsStore(raw, JobRow.CONTROL_PARENT, packedControl(job, ownerPid))
  atomicsStore(raw, JobRow.ROOT, packedControl(job, rootPid))
  atomicsStore(
    raw,
    JobRow.LIFETIME,
    packedControl(
      job,
      jobLifetime === JobLifetime.CALLER_FATAL
        ? JobLifetimeWord.CALLER_FATAL
        : JobLifetimeWord.INDEPENDENT,
    ),
  )
}
function refuseCompletedDirectoryJob(count: number): void {
  if (count <= 0) throw new ProcessError(ProcessErrno.CHILD, "job has completed or been collected")
}
/** A known job's header can be collected, or recycled under its captured tag, while a spawn
 * reserves its row. Report that as spawn's collected-job error, not a stale process tag. */
function knownDirectoryJob(check: () => void): void {
  try {
    check()
  } catch (error) {
    if (!(error instanceof ProcessError) || error.errno !== ProcessErrno.SRCH) throw error
    throw new ProcessError(ProcessErrno.CHILD, "unknown or collected job", { cause: error })
  }
}
/** Refuse a closing, completed or collected job, so capacity cannot mask that terminal error.
 * Like every admission check, it first settles caller-fatal job lifetimes, which can close a
 * job, publish its SIGKILL and wake the directory. It leaves the job's count untouched. */
function checkDirectoryJobJoinable(
  directory: SharedArrayBuffer,
  existing: ReturnType<typeof directoryJob>,
): void {
  knownDirectoryJob(() => {
    checkDirectoryJobAdmission(directory, existing)
    refuseCompletedDirectoryJob(controlLoad(existing.pending))
  })
}
type DirectoryCaller = ReturnType<typeof directoryState> | undefined
function directoryCallerExited(caller: DirectoryCaller): boolean {
  if (!caller) return false
  try {
    return readOutcome(caller.signals.outcome) !== null
  } catch (error) {
    if (isCollectedProcess(error)) return true
    throw error
  }
}
/** An early join would have pinned the job, so the reservation would have succeeded and the
 * worker's final admission would have reported a caller that had already died before this
 * check. Keep that order at the join. */
function lateDirectoryJobRefusal(caller: DirectoryCaller, check: () => void): void {
  // Sample first: the check's own lifetime sweep can close a caller-fatal job and kill a
  // member caller, and that refusal must stay ECHILD as the worker's later check reports it.
  const exited = directoryCallerExited(caller)
  try {
    knownDirectoryJob(check)
  } catch (error) {
    const refused = error instanceof ProcessError && error.errno === ProcessErrno.CHILD
    if (!refused || !exited) throw error
    throw new ProcessError(ProcessErrno.SRCH, "process has exited", { cause: error })
  }
}
/** The target's own terminal state, without a directory-wide lifetime sweep. */
function refuseTerminalDirectoryJob(existing: ReturnType<typeof directoryJob>): void {
  refuseClosingDirectoryJob(existing)
  refuseCompletedDirectoryJob(controlLoad(existing.pending))
}
/** Capacity is retryable only while the target job can still accept the member. A job that
 * became terminal after the first check keeps its ECHILD over a full directory. */
function allocateDirectoryMember(
  directory: SharedArrayBuffer,
  pid: number,
  existing: ReturnType<typeof directoryJob> | undefined,
): ReturnType<typeof allocate> {
  try {
    return allocate(directory, pid)
  } catch (error) {
    const full = error instanceof ProcessError && error.errno === ProcessErrno.AGAIN
    if (existing && full) knownDirectoryJob(() => refuseTerminalDirectoryJob(existing))
    throw error
  }
}
/** The count increment linearizes the join for readers of the published job count. It runs
 * after every fallible step, so a refused or failed spawn never makes the job look occupied. */
function joinDirectoryJob(
  directory: SharedArrayBuffer,
  existing: ReturnType<typeof directoryJob>,
  caller: DirectoryCaller,
): void {
  lateDirectoryJobRefusal(caller, () => checkDirectoryJobAdmission(directory, existing))
  // If another caller-fatal job's closing sweep killed the caller while `existing` stayed open,
  // refuse with SRCH before incrementing `existing.pending`.
  if (directoryCallerExited(caller)) throw new ProcessError(ProcessErrno.SRCH, "process has exited")
  lateDirectoryJobRefusal(caller, () => {
    for (;;) {
      const count = controlLoad(existing.pending)
      refuseCompletedDirectoryJob(count)
      if (controlCas(existing.pending, 0, count, count + 1) === count) return
    }
  })
}
export interface DirectorySpawnOptions {
  /** The filesystem context the new image runs in; published with the row. */
  readonly contextKey?: number
  readonly armWitness?: boolean
  readonly onArmed?: (rollback: { readonly stamp: DirectoryStampUnit; releaseRow(): void }) => void
  readonly checkParent?: (parent: ReturnType<typeof directoryState>) => void
  readonly beforePublish?: () => void
  readonly signalInit?: SpawnSignalInit
}

/** A fork can publish an exit, a replacement image, or a restored copy of the caller. */
export const RowPublishKind = objectFreeze({
  PRESET_OUTCOME: "preset-outcome",
  RESTORE: "restore",
  EXEC: "exec",
} as const)

const RESTORE_FAILURE = { kind: ProcessExitKind.EXITED, code: 126 } as const

export type ReservedRowPublishMode =
  | {
      readonly kind: typeof RowPublishKind.RESTORE
      /** Sticky failure record, read on each side of publication. */
      readonly failed: () => boolean
      readonly beforeObservation?: () => void
    }
  | {
      readonly kind: typeof RowPublishKind.PRESET_OUTCOME
      readonly outcome: Pick<ProcessExit, "kind" | "code">
    }
  | {
      readonly kind: typeof RowPublishKind.EXEC
      readonly initializeSignals: (signalCells: TaggedCells) => {
        readonly fatal: number
        readonly stop: number
      }
    }

export interface PublishReservedRowOptions {
  /** The filesystem context the new image runs in; published with the row. */
  readonly contextKey?: number
  readonly armWitness?: boolean
  readonly checkParent?: (parent: ReturnType<typeof directoryState>) => void
  readonly beforePublish?: () => void
}

export function reserveDirectoryProcess(
  handle: DirectoryHandle,
  pid: number,
  parentPid: number,
  job: number,
  ownerPid: number,
  jobSlot?: number,
  foreground = true,
  jobLifetime: JobLifetime = JobLifetime.INDEPENDENT,
  processKind: ProcessKind = "process",
): DirectoryHandle & { readonly kind: "directory"; readonly lifetime: SharedArrayBuffer } {
  // Root bootstrap starts with a fresh directory. Descendants must own a live caller row
  // before even the admission stamp may change this shared directory.
  if (parentPid !== 0) directoryState(handle)
  const release = beginDirectoryAdmission(handle.directory)
  try {
    const lifetime = createDirectoryLifetime(handle.directory, pid)
    const reserved = reserveDirectoryProcessIntent(
      handle,
      pid,
      parentPid,
      job,
      ownerPid,
      jobSlot,
      foreground,
      jobLifetime,
      processKind,
    )
    return {
      kind: NodeKinds.DIRECTORY,
      directory: reserved.directory,
      slot: reserved.slot,
      pid: reserved.pid,
      lifetime,
    }
  } finally {
    release()
  }
}

export interface DirectoryMembership {
  readonly pgid: number
  readonly sid: number
}
function initialMembership(
  parentPid: number,
  logicalPid: number,
  parent: DirectoryCaller,
  membership?: DirectoryMembership,
): DirectoryMembership {
  if (membership) return membership
  if (parentPid === 0) return { pgid: logicalPid, sid: logicalPid }
  return { pgid: controlLoad(parent!.membership, 0), sid: controlLoad(parent!.membership, 1) }
}
/**
 * The process owner's commit turn. Allocates zero SharedArrayBuffers: when `options.armWitness`
 * is set, active-unit ownership transfers from the unarmed scope to the row's STAMP_WITNESS word.
 */
export function reserveDirectorySpawn(
  parent: DirectoryHandle,
  pid: number,
  job: number,
  ownerPid: number,
  jobSlot: number | undefined,
  foreground: boolean,
  jobLifetime: JobLifetime,
  processKind: ProcessKind,
  membership?: DirectoryMembership,
  options?: DirectorySpawnOptions,
): DirectoryHandle & { readonly kind: "directory"; readonly stamp: DirectoryStampUnit } {
  return reserveDirectoryProcessIntent(
    parent,
    pid,
    parent.pid,
    job,
    ownerPid,
    jobSlot,
    foreground,
    jobLifetime,
    processKind,
    membership,
    options,
  )
}

function signalPublishedIfClosing(
  directory: SharedArrayBuffer,
  slot: number,
  pid: number,
  lifetime: TaggedCells,
): void {
  try {
    if (controlLoad(lifetime) !== JobLifetimeWord.CLOSING) return
    requestSignal(directoryState({ directory, slot, pid }).signals, 9)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

function populateProcessRow(
  raw: BigInt64Array,
  pid: number,
  parentPid: number,
  job: number,
  rootPid: number,
  jobSlot: number,
  processIdentity: { readonly pid: number; readonly parentPid: number },
  kind: ProcessKind,
  membership: DirectoryMembership,
): void {
  atomicsStore(raw, ProcessRow.PARENT, packedControl(pid, parentPid))
  atomicsStore(raw, ProcessRow.JOB, packedControl(pid, job))
  atomicsStore(raw, ProcessRow.ROOT, packedControl(pid, rootPid))
  atomicsStore(raw, ProcessRow.JOB_SLOT, packedControl(pid, jobSlot))
  atomicsStore(raw, PROCESS_ID, packedControl(pid, processIdentity.pid))
  atomicsStore(raw, PROCESS_PARENT, packedControl(pid, processIdentity.parentPid))
  atomicsStore(
    raw,
    PROCESS_KIND,
    packedControl(pid, kind === "thread" ? ProcessKindWord.THREAD : ProcessKindWord.LEADER),
  )
  atomicsStore(raw, IMAGE_ADMISSION, packedControl(pid, 1))
  atomicsStore(raw, PROCESS_PGID, packedControl(pid, membership.pgid))
  atomicsStore(raw, PROCESS_SID, packedControl(pid, membership.sid))
}

/** Bind the row's image to its filesystem context, or to none, before the row turns live. */
function storeRowContext(raw: BigInt64Array, pid: number, contextKey: number | undefined): void {
  atomicsStore(raw, PROCESS_CONTEXT, packedControl(pid, contextKey ?? NO_CONTEXT))
}

function clearRowWords(raw: BigInt64Array, pid: number, preserveWitness: boolean): void {
  const zero = packedControl(pid, 0)
  const length = typedArrayLength(raw)
  for (let i = 1; i < length; i++) {
    if (preserveWitness && i === STAMP_WITNESS) continue
    atomicsStore(raw, i, i === PROCESS_SIGCHLD_INFO ? NO_SIGCHLD_INFO : zero)
  }
}

function armRowWitness(
  directory: SharedArrayBuffer,
  slot: number,
  raw: BigInt64Array,
  pid: number,
  options: DirectorySpawnOptions | undefined,
): { readonly stamp?: DirectoryStampUnit; readonly deferred: boolean } {
  if (!options?.armWitness) return { deferred: false }
  const stamp = armDirectoryStampUnit(directory, slot, pid)
  if (!options.onArmed) return { stamp, deferred: false }
  options.onArmed({ stamp, releaseRow: () => releaseUncommittedProcessRow(raw, pid) })
  return { stamp, deferred: true }
}

function unwindRowReservation(
  created: ReturnType<typeof allocate> | undefined,
  reserved: ReturnType<typeof allocate> | undefined,
  job: number,
  pid: number,
  armedStamp: DirectoryStampUnit | undefined,
  deferredRowRelease: boolean,
): void {
  if (created) releaseUncommittedJobRow(created.raw, job)
  if (!reserved || deferredRowRelease) return
  if (armedStamp) releaseDirectoryStampUnit(armedStamp)
  releaseUncommittedProcessRow(reserved.raw, pid)
}

/** A member can outlive its leader. A consuming wait can collect that leader even in
 * the middle of this turn, so finish all tagged reads before changing the child's cells. */
function inheritedSignalSets(
  handle: DirectoryHandle,
  parent: DirectoryCaller,
  init?: SpawnSignalInit,
) {
  const member = parent?.processKind === "thread"
  const source = member ? findDirectoryProcess(handle, parent.processIdentity.pid) : parent
  if (!source) return
  const state = source.signals.signalState
  const inheritIgnored = init?.inheritIgnored
  try {
    if (inheritIgnored) return snapshotForkExecSignals(state)
    return { signalMask: signalMask(state), signalIgnore: 0n }
  } catch (error) {
    if (!member || state.valid()) throw error
    rethrowUnlessCollected(error)
  }
}

/** Only leaders own catchable cells. Seal a member's unused range before publication. */
function initializeRowSignals(
  raw: BigInt64Array,
  pid: number,
  kind: ProcessKind,
  handle: DirectoryHandle,
  parent: DirectoryCaller,
  init?: SpawnSignalInit,
): void {
  if (kind === "thread") return sealDirectorySignals(raw, pid)
  const inherited = inheritedSignalSets(handle, parent, init)
  initializeSpawnSignals(
    cells(raw, pid, ProcessRow.SIGNAL_STATE, SIGNAL_STATE_WORDS),
    inherited?.signalMask ?? 0n,
    init,
    inherited?.signalIgnore,
  )
}

function reserveDirectoryProcessIntent(
  handle: DirectoryHandle,
  pid: number,
  parentPid: number,
  job: number,
  ownerPid: number,
  jobSlot?: number,
  foreground = true,
  jobLifetime: JobLifetime = JobLifetime.INDEPENDENT,
  processKind: ProcessKind = "process",
  membership?: DirectoryMembership,
  options?: DirectorySpawnOptions,
): DirectoryHandle & { readonly kind: "directory"; readonly stamp: DirectoryStampUnit } {
  const kind = checkedProcessKind(processKind)
  const parent = parentPid === 0 ? undefined : directoryState(handle)
  if (parentPid === 0 && kind === "thread")
    throw new ProcessError(ProcessErrno.INVAL, "root cannot be a thread")
  const processIdentity =
    kind === "thread"
      ? parent!.processIdentity
      : { pid, parentPid: parent?.processIdentity.pid ?? 0 }
  let created: ReturnType<typeof allocate> | undefined
  let reserved: ReturnType<typeof allocate> | undefined
  let armedStamp: DirectoryStampUnit | undefined
  let deferredRowRelease = false
  try {
    let group: { slot: number; rootPid: number }
    let existing: ReturnType<typeof directoryJob> | undefined
    if (jobSlot === undefined) {
      const rootPid = parentPid === 0 ? pid : parent!.rootPid
      created = allocate(handle.directory, job, true)
      // Write raw[1], raw[6], raw[8] strictly before the authoritative parent liveness check.
      initializeDirectoryJob(created.raw, job, ownerPid, pid, rootPid, foreground, jobLifetime)
      group = { slot: created.slot, rootPid }
    } else {
      existing = directoryJob(handle.directory, jobSlot, job)
      checkDirectoryJobJoinable(handle.directory, existing)
      group = existing
    }
    // Phase-2 rows are invisible to public readers until publication below.
    reserved = allocateDirectoryMember(handle.directory, pid, existing)
    const raw = reserved.raw
    clearRowWords(raw, pid, false)
    // Write raw[73] strictly before the authoritative parent phase-1 check; never overwrite it.
    atomicsStore(raw, ProcessRow.CONTROL_PARENT, packedControl(pid, parentPid))
    const armed = armRowWitness(handle.directory, reserved.slot, raw, pid, options)
    armedStamp = armed.stamp
    deferredRowRelease = armed.deferred
    const liveParent = parentPid === 0 ? undefined : directoryState(handle)
    if (liveParent) options?.checkParent?.(liveParent)
    const groupMembership = initialMembership(
      parentPid,
      processIdentity.pid,
      liveParent,
      membership,
    )
    populateProcessRow(
      raw,
      pid,
      parentPid,
      job,
      group.rootPid,
      group.slot,
      processIdentity,
      kind,
      groupMembership,
    )
    atomicsStore(raw, ProcessRow.OUTCOME, BigInt(pid) << 3n)
    initializeRowSignals(raw, pid, kind, handle, liveParent, options?.signalInit)
    // Last fallible step. Nothing after the count increment can throw, so it needs no undo.
    if (existing) joinDirectoryJob(handle.directory, existing, liveParent)
    storeRowContext(raw, pid, options?.contextKey)
    options?.beforePublish?.()
    // A new job stays private until its leader owns an initialized process row.
    // No fallible allocation remains once other workers can join the published job.
    if (created) atomicsStore(created.raw, 0, phaseToken(job, RowPhase.LIVE))
    atomicsStore(raw, 0, phaseToken(pid, RowPhase.LIVE))
    if (created && jobLifetime === JobLifetime.CALLER_FATAL)
      signalPublishedIfClosing(
        handle.directory,
        reserved.slot,
        pid,
        cells(created.raw, job, JobRow.LIFETIME),
      )
    else if (existing)
      signalPublishedIfClosing(handle.directory, reserved.slot, pid, existing.lifetime)
    return {
      kind: NodeKinds.DIRECTORY,
      directory: handle.directory,
      slot: reserved.slot,
      pid,
      stamp: { directory: handle.directory, slot: reserved.slot, pid },
    }
  } catch (error) {
    unwindRowReservation(created, reserved, job, pid, armedStamp, deferredRowRelease)
    throw error
  }
}

function encodePresetOutcome(outcome: Pick<ProcessExit, "kind" | "code">): bigint {
  let tag = 3n
  if (outcome.kind === ProcessExitKind.EXITED) tag = 1n
  else if (outcome.kind === ProcessExitKind.SIGNALED) tag = 2n
  // Fork children already ran inside the parent Worker, so STARTED (4n) is set.
  return (BigInt(outcome.code) << 3n) | 4n | tag
}

function initializeReservedRow(
  raw: BigInt64Array,
  pid: number,
  parent: ReturnType<typeof directoryState>,
  mode: ReservedRowPublishMode,
): number {
  if (mode.kind === RowPublishKind.PRESET_OUTCOME) {
    atomicsStore(raw, ProcessRow.OUTCOME, encodePresetOutcome(mode.outcome))
    return 0
  }
  const signals = cells(raw, pid, ProcessRow.SIGNAL_STATE, SIGNAL_STATE_WORDS)
  atomicsStore(raw, ProcessRow.OUTCOME, BigInt(pid) << 3n)
  if (mode.kind === RowPublishKind.RESTORE) {
    copyForkChildSignals(parent.signals.signalState, signals)
    atomicsStore(raw, PROCESS_SIGCHLD_FLAGS, packedControl(pid, controlLoad(parent.sigchldFlags)))
    return 0
  }
  const { fatal, stop } = mode.initializeSignals(signals)
  if (!fatal) return stop
  atomicsStore(raw, ProcessRow.OUTCOME, (BigInt(fatal) << 3n) | 2n)
  return 0
}

/**
 * A restored child owns the converted credit even on refusal. Its owner settles the
 * witness only after rollback proves that the staged resources have been released.
 */
export function publishReservedDirectoryRow(
  parent: DirectoryHandle,
  slot: number,
  pid: number,
  mode: ReservedRowPublishMode,
  options?: PublishReservedRowOptions,
): DirectoryHandle & {
  readonly kind: "directory"
  readonly stamp: DirectoryStampUnit
  readonly pendingStop: number
} {
  const raw = row(parent.directory, slot)
  if (atomicsLoad(raw, 0) !== phaseToken(pid, RowPhase.RESERVED))
    throw new ProcessError(ProcessErrno.SRCH, "reserved process row is missing")
  const restore = mode.kind === RowPublishKind.RESTORE
  if (restore) {
    if (atomicsLoad(raw, STAMP_WITNESS) === packedControl(pid, 1))
      throw new ProcessError(ProcessErrno.AGAIN, "fork credit was already converted")
    activateDirectoryTerminalCredit(parent.directory)
  }
  clearRowWords(raw, pid, true)
  if (restore || options?.armWitness) armDirectoryStampUnit(parent.directory, slot, pid)
  // Parent collection forwards this edge even while the child is hidden.
  atomicsStore(raw, ProcessRow.CONTROL_PARENT, packedControl(pid, parent.pid))
  let joined: ReturnType<typeof directoryState> | undefined
  let existing: ReturnType<typeof directoryJob>
  let pendingStop: number
  try {
    const parentState = directoryState(parent)
    settleDirectoryJobLifetimes(parent.directory)
    options?.checkParent?.(parentState)
    if (readOutcome(parentState.signals.outcome) !== null)
      throw new ProcessError(ProcessErrno.SRCH, "parent process has exited")
    existing = directoryJob(parent.directory, parentState.jobSlot, parentState.job)
    checkDirectoryJobJoinable(parent.directory, existing)
    const membership: DirectoryMembership = {
      pgid: controlLoad(parentState.membership, 0),
      sid: controlLoad(parentState.membership, 1),
    }
    populateProcessRow(
      raw,
      pid,
      parent.pid,
      parentState.job,
      parentState.rootPid,
      parentState.jobSlot,
      { pid, parentPid: parentState.processIdentity.pid },
      "process",
      membership,
    )
    pendingStop = initializeReservedRow(raw, pid, parentState, mode)
    storeRowContext(raw, pid, options?.contextKey)
    joinDirectoryJob(parent.directory, existing, parentState)
    joined = parentState
    if (restore) {
      mode.beforeObservation?.()
      if (readArbiter(parentState.signals.arbiter).kind !== ArbiterState.RUNNING)
        throw new ProcessError(ProcessErrno.SRCH, "fork parent is no longer running")
      if (mode.failed()) throw new ProcessError(ProcessErrno.AGAIN, "child restore failed")
    }
    options?.beforePublish?.()
  } catch (error) {
    if (joined) {
      releaseJobPending(joined)
      wakeDirectory(parent.directory)
    }
    if (!restore && options?.armWitness)
      releaseDirectoryStampUnit({ directory: parent.directory, slot, pid })
    atomicsStore(raw, ProcessRow.CONTROL_PARENT, packedControl(pid, 0))
    throw error
  }

  atomicsStore(raw, 0, phaseToken(pid, RowPhase.LIVE))
  if (mode.kind !== RowPublishKind.PRESET_OUTCOME)
    signalPublishedIfClosing(parent.directory, slot, pid, existing.lifetime)
  const stamp = { directory: parent.directory, slot, pid }
  if (restore && mode.failed()) claimOutcome(directoryState(stamp).signals.outcome, RESTORE_FAILURE)
  return { kind: NodeKinds.DIRECTORY, ...stamp, stamp, pendingStop }
}

function sealOneSignalCell(raw: BigInt64Array, index: number, pid: number, pidBits: bigint): void {
  for (;;) {
    const word = atomicsLoad(raw, index)
    if (word >> 32n !== pidBits) return
    const value = Number(word & 0xffffffffn)
    if (value & SIGNAL_SEALED) return
    if (
      atomicsCompareExchange(raw, index, word, packedControl(pid, value | SIGNAL_SEALED)) === word
    )
      return
  }
}
function sealDirectorySignals(raw: BigInt64Array, pid: number): void {
  const pidBits = BigIntConstructor(pid)
  for (let signal = 1; signal < SIGNAL_STATE_WORDS; signal++)
    sealOneSignalCell(raw, ProcessRow.SIGNAL_STATE + signal, pid, pidBits)
}
export interface ConfirmDirectoryOptions {
  readonly autoReap?: boolean
}
export interface ConfirmDirectoryResult {
  readonly newlyConfirmed: boolean
  readonly autoReaped: boolean
  readonly outcome: ProcessExit
}
/**
 * Confirm a safely exited process row. When `options.autoReap` is true (and the outcome is not
 * `start-failed`), skips publishing `confirmed = 1` completely, releases its job pending unit,
 * and directly retires phase 1 -> phase 3 so no concurrent waiter ever sees an auto-reaped
 * child as collectible.
 */
export function confirmDirectoryProcessWithPolicy(
  handle: DirectoryHandle,
  options?: ConfirmDirectoryOptions,
): ConfirmDirectoryResult {
  const state = directoryState(handle)
  const outcome = readOutcome(state.signals.outcome)
  if (!outcome) throw new Error("cannot confirm a running process")
  // Cache the typed leader outcome before a consuming wait or auto-reap can recycle its row.
  if (state.pid === state.jobLeaderPid) claimOutcome(state.jobOutcome, outcome)
  const raw = row(handle.directory, handle.slot)
  sealDirectorySignals(raw, handle.pid)
  if (
    options?.autoReap &&
    outcome.kind !== ProcessExitKind.START_FAILED &&
    controlLoad(state.confirmed) === 0
  ) {
    const jobNewlyConfirmed = controlCasCommitted(state.jobConfirmed, 0, 0, 1)
    if (jobNewlyConfirmed) releaseJobPending(state)
    const live = phaseToken(handle.pid, RowPhase.LIVE)
    const retiredHere =
      atomicsCompareExchange(raw, 0, live, phaseToken(handle.pid, RowPhase.RETIRING)) === live
    if (retiredHere) finishCollection(handle.directory, handle.slot, handle.pid)
    retireOrphans(handle)
    wakeDirectory(handle.directory)
    return { newlyConfirmed: retiredHere || jobNewlyConfirmed, autoReaped: true, outcome }
  }
  // Decrement job pending before `confirmed` makes the row individually collectible,
  // so a spinning waiter cannot collect it and skip `releaseJobPending` with SRCH.
  // Keep `jobNewlyConfirmed` in `newlyConfirmed` so a racing `wait_job` collecting the row
  // between `releaseJobPending` and `publishProcessConfirmed` never drops `SIGCHLD`.
  const jobNewlyConfirmed = controlCasCommitted(state.jobConfirmed, 0, 0, 1)
  if (jobNewlyConfirmed) releaseJobPending(state)
  const newlyConfirmed = publishProcessConfirmed(state) || jobNewlyConfirmed
  retireOrphans(handle)
  wakeDirectory(handle.directory)
  return { newlyConfirmed, autoReaped: false, outcome }
}
export function confirmDirectoryProcess(handle: DirectoryHandle): void {
  confirmDirectoryProcessWithPolicy(handle)
}
/**
 * Releasing the last pending job unit can let `collectDirectoryJob` retire this row before
 * `confirmed` is written; an already-collected incarnation still finishes orphan/wake cleanup.
 */
function publishProcessConfirmed(state: ReturnType<typeof directoryState>): boolean {
  try {
    return controlCasCommitted(state.confirmed, 0, 0, 1)
  } catch (error) {
    rethrowUnlessCollected(error)
    return false
  }
}
/**
 * The last pending decrement lets a waiter collect the job before `add` rechecks the header,
 * so a collected job here means the confirmation already counted.
 */
function releaseJobPending(state: ReturnType<typeof directoryState>): void {
  try {
    state.jobPending.add(0, -1)
  } catch (error) {
    rethrowUnlessCollected(error)
  }
}
function find(directory: SharedArrayBuffer, pid: number): DirectoryHandle | undefined {
  const table = slotTable(directory, false)
  for (let slot = 0; slot < table.used; slot++)
    if (identityOf(slotToken(table, slot)) === pid) return { directory, slot, pid }
  return undefined
}
function jobHeaderLiveOrStaging(raw: BigInt64Array, job: number): boolean {
  const token = atomicsLoad(raw, 0)
  return token === phaseToken(job, RowPhase.RESERVED) || token === phaseToken(job, RowPhase.LIVE)
}
/**
 * Private tagged terminal-outcome reader matching both live (phase 1) and frozen-retiring
 * (phase 3) owner rows. Public lookups and OutcomeCell.valid() remain strictly phase-1 only.
 */
function readTaggedProcessOutcome(
  directory: SharedArrayBuffer,
  pid: number,
): { readonly found: true; readonly outcome: ProcessExit | null } | { readonly found: false } {
  const table = slotTable(directory, false)
  const live = phaseToken(pid, RowPhase.LIVE)
  const retiring = phaseToken(pid, RowPhase.RETIRING)
  for (let slot = 0; slot < table.used; slot++) {
    const token = slotToken(table, slot)
    if (token !== live && token !== retiring) continue
    const ownerRaw = row(directory, slot)
    const before = atomicsLoad(ownerRaw, 0)
    if (before !== live && before !== retiring) continue
    const encoded = atomicsLoad(ownerRaw, ProcessRow.OUTCOME)
    const after = atomicsLoad(ownerRaw, 0)
    if (after !== live && after !== retiring) continue
    if ((encoded & OUTCOME_TAG_MASK) !== 0n) {
      return { found: true, outcome: decodeOutcome(encoded) }
    }
    if ((encoded & ~OUTCOME_LIVE_FLAGS_MASK) !== BigInt(pid) << 3n) continue
    return { found: true, outcome: null }
  }
  return { found: false }
}
function missingOwnerDecision(
  raw: BigInt64Array,
  job: number,
  lifetimeCells: TaggedCells,
): "ignore" | "retry" | "corrupt" {
  const token = atomicsLoad(raw, 0)
  // A still-staging (phase-2) row whose caller was already reaped is provisional:
  // the pending spawn's authoritative parent check will refuse with SRCH and unwind it.
  if (token !== phaseToken(job, RowPhase.LIVE)) return "ignore"
  if (controlLoad(lifetimeCells) !== 1) return "retry"
  if (controlLoad(cells(raw, job, JobRow.OWNER)) === 0) return "ignore"
  return "corrupt"
}
function settleJobLifetime(
  directory: SharedArrayBuffer,
  slot: number,
  job: number,
  signaled?: number[],
): boolean {
  try {
    const raw = row(directory, slot, true)
    if (!jobHeaderLiveOrStaging(raw, job)) return false
    const lifetimeCells = cells(raw, job, JobRow.LIFETIME)
    const lifetime = controlLoad(lifetimeCells)
    if (!jobHeaderLiveOrStaging(raw, job)) return false
    // Another sweep may have closed this job and not yet signalled its members: finish it.
    if (lifetime === JobLifetimeWord.CLOSING) return signalDirectoryJob(directory, job, signaled)
    if (lifetime !== JobLifetimeWord.CALLER_FATAL) return false
    const ownerPid = controlLoad(cells(raw, job, JobRow.OWNER))
    if (!jobHeaderLiveOrStaging(raw, job) || ownerPid === 0) return false
    const owner = readTaggedProcessOutcome(directory, ownerPid)
    if (!owner.found) {
      const decision = missingOwnerDecision(raw, job, lifetimeCells)
      if (decision === "ignore") return false
      if (decision === "retry") return settleJobLifetime(directory, slot, job, signaled)
      throw new Error("owned job lost its owner identity")
    }
    if (!owner.outcome) return false
    const next =
      owner.outcome.kind === ProcessExitKind.SIGNALED
        ? JobLifetimeWord.CLOSING
        : JobLifetimeWord.SETTLED
    if (
      controlCas(lifetimeCells, 0, JobLifetimeWord.CALLER_FATAL, next) !==
      JobLifetimeWord.CALLER_FATAL
    )
      return false
    if (next === JobLifetimeWord.CLOSING) signalDirectoryJob(directory, job, signaled)
    wakeDirectory(directory)
    return true
  } catch (error) {
    if (isCollectedProcess(error)) return false
    throw error
  }
}
/** True when this delivery chose a member's outcome; a repeated SIGKILL changes nothing. */
function signalDirectoryJob(
  directory: SharedArrayBuffer,
  job: number,
  signaled?: number[],
): boolean {
  const table = slotTable(directory, false)
  let changed = false
  for (let slot = 0; slot < table.used; slot++) {
    const pid = identityOf(slotToken(table, slot))
    if (!pid || slotWord(table, slot, ProcessRow.JOB, pid) !== job) continue
    changed = signalDirectoryMember(directory, slot, pid, job, signaled) || changed
  }
  return changed
}
function signalDirectoryMember(
  directory: SharedArrayBuffer,
  slot: number,
  pid: number,
  job: number,
  signaled?: number[],
): boolean {
  try {
    const state = directoryState({ directory, slot, pid })
    if (state.job !== job) return false
    const chosen = requestSignal(state.signals, 9).action !== SignalAction.SETTLED
    if (chosen && signaled) arrayAppend(signaled, pid)
    return chosen
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return false
  }
}
/**
 * Shared reservations must observe owner death even before their spawn notice is admitted.
 * Every closing job's members get SIGKILL, including a job another sweep closed and paused
 * before signalling, and the sweep repeats until nothing changes, so a killed member's own
 * caller-fatal jobs close too.
 */
export function settleDirectoryJobLifetimes(
  directory: SharedArrayBuffer,
  signaled?: number[],
): void {
  let changed: boolean
  do {
    changed = false
    const table = slotTable(directory, true)
    for (let slot = 0; slot < table.used; slot++) {
      const id = settlingLifetimeId(table, slot)
      if (id) changed = settleJobLifetime(directory, slot, id, signaled) || changed
    }
  } while (changed)
}
/** Only an open caller-fatal job (1, phase 1 or 2) or a closing live job (3, phase 1) can change. */
function settlingLifetimeId(table: SlotTable, slot: number): number {
  const token = slotToken(table, slot)
  const id = Number(token >> 32n)
  const phase = token & 0xffffffffn
  if (!id || (phase !== RowPhase.LIVE && phase !== RowPhase.RESERVED)) return 0
  const lifetime = slotWord(table, slot, JobRow.LIFETIME, id)
  if (lifetime === JobLifetimeWord.CALLER_FATAL) return id
  if (lifetime === JobLifetimeWord.CLOSING && phase === RowPhase.LIVE) return id
  return 0
}
export function checkDirectoryJobAdmission(
  directory: SharedArrayBuffer,
  group: ReturnType<typeof directoryJob>,
): void {
  settleDirectoryJobLifetimes(directory)
  refuseClosingDirectoryJob(group)
}
function refuseClosingDirectoryJob(group: ReturnType<typeof directoryJob>): void {
  if (controlLoad(group.lifetime) === JobLifetimeWord.CLOSING)
    throw new ProcessError(ProcessErrno.CHILD, "owned job is closing")
}
/** A collector freezes its forwarding edge before moving descendants. A frozen edge is
 * a shared, helpable dependency: its parent cannot be freed until that collection finishes.
 * Consequently a suspended helper cannot later reinstall a freed ancestor: all CAS sources
 * naming its collected child have already disappeared before that child's slot is freed. */
function finishCollection(directory: SharedArrayBuffer, slot: number, pid: number): void {
  // Explicit frames keep a full-capacity chain of suspended collectors off the JS stack.
  const pending = [{ slot, pid }]
  while (pending.length) {
    const frame = pending[pending.length - 1]!
    const dependency = finishCollectionStep(directory, frame.slot, frame.pid)
    if (dependency) arrayAppend(pending, dependency)
    else pending.length--
  }
}
function finishCollectionStep(
  directory: SharedArrayBuffer,
  slot: number,
  pid: number,
): { slot: number; pid: number } | undefined {
  const raw = row(directory, slot),
    retiring = phaseToken(pid, RowPhase.RETIRING)
  if (atomicsLoad(raw, 0) !== retiring) return
  const forwarding = cells(raw, pid, ProcessRow.CONTROL_PARENT)
  const parent = collectionParent(raw, pid, forwarding)
  if (parent === undefined) return
  for (;;) {
    if (atomicsLoad(raw, 0) !== retiring) return
    const forwarded = forwardProcessChildren(directory, slot, pid, parent)
    if (typeof forwarded !== "boolean") return forwarded
    forwardProcessJobs(directory, pid, parent)
    if (forwarded) continue
    // Settle any phase-2 or phase-1 caller-fatal jobs owned by this frozen caller before freeing.
    settleDirectoryJobLifetimes(directory)
    // No positive link or frozen forwarding dependency can now introduce a new link to pid.
    atomicsCompareExchange(raw, 0, retiring, phaseToken(pid, RowPhase.COLLECTED))
    freeReturnedProcess(raw, pid)
    wakeDirectory(directory)
    return
  }
}

function freezeCollectionParent(
  raw: BigInt64Array,
  pid: number,
  forwarding: TaggedCells,
): number | undefined {
  const retiring = phaseToken(pid, RowPhase.RETIRING)
  for (;;) {
    if (atomicsLoad(raw, 0) !== retiring) return undefined
    const previous = controlLoad(forwarding)
    if (previous < 0) return -previous - 1
    if (controlCas(forwarding, 0, previous, -(previous + 1)) === previous) return previous
  }
}
function collectionParent(
  raw: BigInt64Array,
  pid: number,
  forwarding: TaggedCells,
): number | undefined {
  try {
    return freezeCollectionParent(raw, pid, forwarding)
  } catch (error) {
    rethrowUnlessMissingProcess(error)
    return undefined
  }
}
function rethrowUnlessMissingProcess(error: unknown): void {
  if (!(error instanceof ProcessError) || error.errno !== ProcessErrno.SRCH) throw error
}
function forwardProcessChildren(
  directory: SharedArrayBuffer,
  slot: number,
  pid: number,
  parent: number,
): boolean | { slot: number; pid: number } {
  const table = slotTable(directory, false)
  let changed = false
  for (let childSlot = 0; childSlot < table.used; childSlot++) {
    if (childSlot === slot) continue
    const forwarded = forwardProcessChild(directory, table, childSlot, pid, parent)
    if (typeof forwarded !== "boolean") return forwarded
    changed = forwarded || changed
  }
  return changed
}
function forwardProcessChild(
  directory: SharedArrayBuffer,
  table: SlotTable,
  slot: number,
  pid: number,
  parent: number,
): boolean | { slot: number; pid: number } {
  const token = slotToken(table, slot)
  const child = Number(token >> 32n)
  const phase = token & 0xffffffffn
  if (
    !child ||
    (phase !== RowPhase.LIVE && phase !== RowPhase.RESERVED && phase !== RowPhase.RETIRING)
  )
    return false
  const current = slotWord(table, slot, ProcessRow.CONTROL_PARENT, child)
  // Help the descendant whose frozen forwarding edge pins this process row.
  // Check the current header token so a 2 -> 1 -> 3 transition never hides a frozen edge.
  if (current === -(pid + 1) && slotToken(table, slot) === phaseToken(child, RowPhase.RETIRING))
    return { slot, pid: child }
  if (current !== pid) return false
  try {
    controlCas(cells(row(directory, slot), child, ProcessRow.CONTROL_PARENT), 0, pid, parent)
    return true
  } catch (error) {
    rethrowUnlessMissingProcess(error)
  }
  return false
}
function forwardProcessJobs(directory: SharedArrayBuffer, pid: number, parent: number): void {
  const table = slotTable(directory, true)
  for (let slot = 0; slot < table.used; slot++) {
    const token = slotToken(table, slot)
    const id = Number(token >> 32n)
    const phase = token & 0xffffffffn
    if (
      !id ||
      (phase !== RowPhase.LIVE && phase !== RowPhase.RESERVED && phase !== RowPhase.RETIRING)
    )
      continue
    if (slotWord(table, slot, JobRow.CONTROL_PARENT, id) !== pid) continue
    try {
      controlCas(cells(row(directory, slot, true), id, JobRow.CONTROL_PARENT), 0, pid, parent)
    } catch (error) {
      rethrowUnlessMissingProcess(error)
    }
  }
}

/** Generation-checked non-consuming peek of a confirmed exited child (`WNOWAIT`). */
export function peekConfirmedDirectoryProcess(handle: DirectoryHandle): ProcessExit | null {
  settleDirectoryJobLifetimes(handle.directory)
  const raw = row(handle.directory, handle.slot)
  if (!valid(raw, handle.pid))
    throw new ProcessError(ProcessErrno.CHILD, "child was already collected")
  if (
    !controlLoad(cells(raw, handle.pid, ProcessRow.CONFIRMED)) ||
    !controlLoad(cells(raw, handle.pid, ProcessRow.JOB_CONFIRMED))
  ) {
    return null
  }
  const result = readOutcome(
    new OutcomeCell(
      typedArraySubarray(raw, ProcessRow.OUTCOME, ProcessRow.OUTCOME + 1),
      handle.pid,
      validity(raw, handle.pid),
    ),
  )
  if (!valid(raw, handle.pid))
    throw new ProcessError(ProcessErrno.CHILD, "child was already collected")
  return result
}

export function collectDirectoryProcess(handle: DirectoryHandle): ProcessExit {
  settleDirectoryJobLifetimes(handle.directory)
  // Individual collection can race an already-sealed job. Only this process's
  // captured identity and safety fences are needed; the job header may be retiring.
  const raw = row(handle.directory, handle.slot)
  if (!valid(raw, handle.pid))
    throw new ProcessError(ProcessErrno.CHILD, "child was already collected")
  if (
    !controlLoad(cells(raw, handle.pid, ProcessRow.CONFIRMED)) ||
    !controlLoad(cells(raw, handle.pid, ProcessRow.JOB_CONFIRMED))
  )
    throw new ProcessError(ProcessErrno.AGAIN, "child has not exited safely")
  const result = readOutcome(
    new OutcomeCell(
      typedArraySubarray(raw, ProcessRow.OUTCOME, ProcessRow.OUTCOME + 1),
      handle.pid,
      validity(raw, handle.pid),
    ),
  )!
  if (
    atomicsCompareExchange(
      raw,
      0,
      phaseToken(handle.pid, RowPhase.LIVE),
      phaseToken(handle.pid, RowPhase.RETIRING),
    ) !== phaseToken(handle.pid, RowPhase.LIVE)
  )
    throw new ProcessError(ProcessErrno.CHILD, "child was already collected")
  finishCollection(handle.directory, handle.slot, handle.pid)
  return result
}
/** Recover any sealed job, including a claimant suspended before publishing lifecycle 3. */
export function helpDirectoryJobs(directory: SharedArrayBuffer): void {
  const table = slotTable(directory, true)
  for (let slot = 0; slot < table.used; slot++) {
    const token = slotToken(table, slot),
      phase = token & 0xffffffffn
    if (!token || (phase !== RowPhase.LIVE && phase !== RowPhase.RETIRING)) continue
    const id = Number(token >> 32n)
    try {
      helpSealedJob(directory, slot, id, phase)
    } catch (error) {
      rethrowUnlessCollected(error)
    }
  }
}
function helpSealedJob(
  directory: SharedArrayBuffer,
  slot: number,
  id: number,
  phase: bigint,
): boolean {
  if (
    phase !== RowPhase.RETIRING &&
    (phase !== RowPhase.LIVE ||
      controlLoad(cells(row(directory, slot, true), id, JobRow.PENDING)) >= 0)
  )
    return false
  finishDirectoryJob(directory, slot, id)
  return true
}
/** The negative pending count is the durable consuming claim. Every subsequent step is
 * helpable without the original worker or its final notification to the host. */
function finishDirectoryJob(directory: SharedArrayBuffer, slot: number, job: number): void {
  const group = row(directory, slot, true),
    ready = phaseToken(job, RowPhase.LIVE),
    retiring = phaseToken(job, RowPhase.RETIRING)
  let token = atomicsLoad(group, 0)
  if (token === ready) {
    // A helper may have retired and reused the header after our lifecycle read.
    if (atomicsLoad(group, JobRow.PENDING) !== packedControl(job, -1)) return
    atomicsCompareExchange(group, 0, ready, retiring)
    token = atomicsLoad(group, 0)
  }
  if (token !== retiring) return
  const members = new MapConstructor<number, RetiringJobMember>()
  const processes = slotTable(directory, false)
  for (let processSlot = 0; processSlot < processes.used; processSlot++)
    freezeRetiringJobMember(directory, processes, processSlot, job, members)
  const forwarded = new MapConstructor<number, number>()
  const destination = (pid: number) => jobMemberDestination(members, forwarded, pid)
  // One pass forwards a whole retired job, rather than one full-directory scan per member.
  // Outside collectors whose frozen edges pin a member are helped before freeing that row.
  for (;;) {
    if (atomicsLoad(group, 0) !== retiring) return
    if (!forwardRetiringJobEdges(directory, members, destination)) break
  }
  // Once no outside incoming edge can recreate a member link, collapse the frozen
  // internal edges too. A helper resuming after partial freeing can then reconstruct
  // the same outside destination without any history of already-freed members.
  mapForEach(members, (member, pid) =>
    collapseJobMemberEdge(directory, member, pid, destination(pid)),
  )
  // Settle any phase-2 or phase-1 caller-fatal jobs owned by frozen members before freeing.
  settleDirectoryJobLifetimes(directory)
  mapForEach(members, (member, pid) => {
    const raw = row(directory, member.slot)
    atomicsCompareExchange(
      raw,
      0,
      phaseToken(pid, RowPhase.RETIRING),
      phaseToken(pid, RowPhase.COLLECTED),
    )
    freeReturnedProcess(raw, pid)
  })
  atomicsCompareExchange(group, 0, retiring, ROW_FREE)
  wakeDirectory(directory)
}
type RetiringJobMember = { slot: number; parent: number }

function freezeRetiringJobMember(
  directory: SharedArrayBuffer,
  table: SlotTable,
  slot: number,
  job: number,
  members: Map<number, RetiringJobMember>,
): void {
  const token = slotToken(table, slot)
  const pid = Number(token >> 32n)
  const phase = token & 0xffffffffn
  if (!pid || (phase !== RowPhase.LIVE && phase !== RowPhase.RETIRING)) return
  if (slotWord(table, slot, ProcessRow.JOB, pid) !== job) return
  const raw = row(directory, slot)
  try {
    if (
      phase === RowPhase.LIVE &&
      atomicsCompareExchange(raw, 0, token, phaseToken(pid, RowPhase.RETIRING)) !== token
    )
      return
    const parent = freezeCollectionParent(raw, pid, cells(raw, pid, ProcessRow.CONTROL_PARENT))
    if (parent !== undefined) mapSet(members, pid, { slot, parent })
  } catch (error) {
    rethrowUnlessCollected(error)
  }
}
function jobMemberDestination(
  members: ReadonlyMap<number, RetiringJobMember>,
  forwarded: Map<number, number>,
  pid: number,
): number {
  const trail: number[] = []
  while (mapHas(members, pid) && !mapHas(forwarded, pid)) {
    arrayAppend(trail, pid)
    pid = mapGet(members, pid)!.parent
  }
  const parent = mapGet(forwarded, pid) ?? pid
  for (let index = 0; index < trail.length; index++) mapSet(forwarded, trail[index]!, parent)
  return parent
}
function forwardRetiringJobEdges(
  directory: SharedArrayBuffer,
  members: ReadonlyMap<number, RetiringJobMember>,
  destination: (pid: number) => number,
): boolean {
  const processes = slotTable(directory, false)
  const jobs = slotTable(directory, true)
  let changed = false
  for (let slot = 0; slot < processes.used; slot++)
    changed = forwardOutsideProcess(directory, processes, slot, members, destination) || changed
  for (let slot = 0; slot < jobs.used; slot++)
    changed = forwardOutsideJob(directory, jobs, slot, members, destination) || changed
  return changed
}
function forwardOutsideProcess(
  directory: SharedArrayBuffer,
  table: SlotTable,
  slot: number,
  members: ReadonlyMap<number, RetiringJobMember>,
  destination: (pid: number) => number,
): boolean {
  const token = slotToken(table, slot)
  const pid = Number(token >> 32n)
  const phase = token & 0xffffffffn
  if (
    !pid ||
    mapHas(members, pid) ||
    (phase !== RowPhase.LIVE && phase !== RowPhase.RESERVED && phase !== RowPhase.RETIRING)
  )
    return false
  const parent = slotWord(table, slot, ProcessRow.CONTROL_PARENT, pid)
  if (parent === undefined) return false
  try {
    if (mapHas(members, parent)) {
      controlCas(
        cells(row(directory, slot), pid, ProcessRow.CONTROL_PARENT),
        0,
        parent,
        destination(parent),
      )
      return true
    }
    if (
      parent < 0 &&
      mapHas(members, -parent - 1) &&
      slotToken(table, slot) === phaseToken(pid, RowPhase.RETIRING)
    ) {
      finishCollection(directory, slot, pid)
      return true
    }
  } catch (error) {
    rethrowUnlessCollected(error)
  }
  return false
}
function forwardOutsideJob(
  directory: SharedArrayBuffer,
  table: SlotTable,
  slot: number,
  members: ReadonlyMap<number, RetiringJobMember>,
  destination: (pid: number) => number,
): boolean {
  const token = slotToken(table, slot)
  const id = Number(token >> 32n)
  const phase = token & 0xffffffffn
  if (
    !id ||
    (phase !== RowPhase.LIVE && phase !== RowPhase.RESERVED && phase !== RowPhase.RETIRING)
  )
    return false
  const parent = slotWord(table, slot, JobRow.CONTROL_PARENT, id)
  if (parent === undefined || !mapHas(members, parent)) return false
  try {
    controlCas(
      cells(row(directory, slot, true), id, JobRow.CONTROL_PARENT),
      0,
      parent,
      destination(parent),
    )
    return true
  } catch (error) {
    rethrowUnlessCollected(error)
    return false
  }
}
function collapseJobMemberEdge(
  directory: SharedArrayBuffer,
  member: RetiringJobMember,
  pid: number,
  parent: number,
): void {
  if (parent === member.parent) return
  try {
    controlCas(
      cells(row(directory, member.slot), pid, ProcessRow.CONTROL_PARENT),
      0,
      -(member.parent + 1),
      -(parent + 1),
    )
  } catch (error) {
    rethrowUnlessCollected(error)
  }
}
export function collectDirectoryJob(
  directory: SharedArrayBuffer,
  slot: number,
  job: number,
): ProcessExit {
  let result: ProcessExit
  try {
    const group = directoryJob(directory, slot, job)
    const outcome = readOutcome(group.outcome)
    const pending = controlLoad(group.pending)
    if (pending < 0) throw new ProcessError(ProcessErrno.CHILD, "job was already collected")
    if (!outcome || pending !== 0)
      throw new ProcessError(ProcessErrno.AGAIN, "job has not become empty")
    result = outcome
  } catch (error) {
    if (isCollectedProcess(error))
      throw new ProcessError(ProcessErrno.CHILD, "job was already collected")
    throw error
  }
  // This tagged CAS is the consuming linearization point. Once it succeeds, a
  // helper may immediately free/reuse the header, so a post-CAS live-row check
  // would discard our successful claim. The complete expected word rejects a
  // competing collector and every replacement incarnation without touching it.
  const pending = typedArraySubarray(row(directory, slot, true), JobRow.PENDING, JobRow.PENDING + 1)
  if (
    atomicsCompareExchange(pending, 0, packedControl(job, 0), packedControl(job, -1)) !==
    packedControl(job, 0)
  ) {
    throw new ProcessError(ProcessErrno.CHILD, "job was already collected")
  }
  finishDirectoryJob(directory, slot, job)
  return result
}

function retireOrphans(handle: DirectoryHandle): void {
  const table = slotTable(handle.directory, false)
  for (let slot = 0; slot < table.used; slot++) {
    const pid = identityOf(slotToken(table, slot))
    // Only a confirmed exit can be retired; skip running rows before building their state.
    if (
      !pid ||
      !slotWord(table, slot, ProcessRow.CONFIRMED, pid) ||
      !slotWord(table, slot, ProcessRow.JOB_CONFIRMED, pid)
    )
      continue
    retireOrphan({ directory: handle.directory, slot, pid })
  }
}
function retireOrphan(process: DirectoryHandle): void {
  try {
    const state = directoryState(process)
    if (!controlLoad(state.confirmed) || !controlLoad(state.jobConfirmed)) return
    if (!directoryParentLive(process.directory, state.parentPid) && state.parentPid !== 0)
      collectDirectoryProcess({ directory: process.directory, slot: state.slot, pid: state.pid })
  } catch (error) {
    rethrowUnlessCollected(error)
  }
}
function directoryParentLive(directory: SharedArrayBuffer, pid: number): boolean {
  const parent = find(directory, pid)
  if (!parent) return false
  try {
    return !readOutcome(directoryState(parent).signals.outcome)
  } catch (error) {
    rethrowUnlessCollected(error)
    return false
  }
}
