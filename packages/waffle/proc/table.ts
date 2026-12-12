import type { ProcessObservationSource } from "./observation.js"
import type { SpawnFinalizer } from "./supervisor/spawn-finalizer.js"
import type { ExecutableLeaseHandle, ResolvedExecutable } from "./registry.js"
import type { ControlCells } from "./control.js"
import { type OutcomeWord, OutcomeCell, outcomeWord, readOutcome } from "./outcome.js"
import type { DescriptorTable } from "../core/descriptors.js"
import { objectFreeze } from "./intrinsics.ts"
import { ProcessIdentityAllocator } from "./identity.js"

import {
  type CommandPrograms,
  ProcessErrno,
  ProcessError,
  type ProcessExit,
  type ProcessHandle,
  type SpawnRequest,
  type SharedJobIdentity,
  JobLifetime,
  type LogicalProcessIdentity,
  type ProcessKind,
} from "./types.js"

/** Lifecycle of a process image: live, being replaced, retired, or failed to start. */
export const ImagePhase = objectFreeze({
  CURRENT: "current",
  RETIRING: "retiring",
  RETIRED: "retired",
  FAILED: "failed",
})
export type ImagePhase = (typeof ImagePhase)[keyof typeof ImagePhase]

export interface ProcessImage {
  /** Exact resolved registration for this image. Never supplied by a spawn request. */
  execution?: import("./registry.js").AdapterExecution
  /** Single-use prepared target from precommit `FORK_EXEC` resolution; consumed on launch. */
  preparedExecutable?: ResolvedExecutable
  /** Page-owned VFS executable lease held until this image retires or fails. */
  executableLease?: ExecutableLeaseHandle
  /** True when this image came from a committed `FORK_EXEC` receipt (must never fall back to registry). */
  forkExec?: true
  readonly generation: number
  readonly cwd: string
  readonly descriptors: DescriptorTable
  readonly request: Readonly<SpawnRequest> | null
  nativeAcquisition:
    | { kind: "not-invoked" }
    | { kind: "invoked" }
    | { kind: "failed"; error: unknown }
  handle?: ProcessHandle
  starting?: Promise<void>
  acquiring?: Promise<void>
  stopping?: Promise<void>
  phase: ImagePhase
  readonly revocations: Set<() => void>
}

/**
 * Join one exec cleanup into the record's retirement. A failure is sticky: a later exec, whether
 * it succeeds or is refused, cannot replace an earlier cleanup that failed, so retirement
 * reports it the same way whatever the source did after it.
 */
export function retainReplacementCleanup(record: ProcessRecord, cleanup: Promise<void>): void {
  const earlier = record.replacementCleanup
  const joined = earlier ? Promise.allSettled([earlier, cleanup]).then(throwFirstFailure) : cleanup
  // Retirement joins it; until then the failure has already gone to the error report.
  joined.catch(() => {})
  record.replacementCleanup = joined
}

function throwFirstFailure(results: readonly PromiseSettledResult<void>[]): void {
  for (const result of results) if (result.status === "rejected") throw result.reason
}

export function createProcessImage(
  generation: number,
  cwd: string,
  descriptors: DescriptorTable,
  request: Readonly<SpawnRequest> | null,
  revocations = new Set<() => void>(),
): ProcessImage {
  return {
    generation,
    cwd,
    descriptors,
    request,
    revocations,
    phase: ImagePhase.CURRENT,
    nativeAcquisition: { kind: "not-invoked" },
  }
}

export interface ProcessRecord {
  readonly processIdentity: LogicalProcessIdentity
  readonly processKind: ProcessKind
  readonly observation: ProcessObservationSource
  readonly pid: number
  readonly parentPid: number
  controlParent?: number
  rootPid?: number
  readonly job: number
  /** Fixed at spawn; see `inheritedCgroup`. */
  readonly cgroup?: string
  /** Per-command program admission policy, inherited by descendants and preserved across exec. */
  readonly commandPrograms?: CommandPrograms
  image: ProcessImage
  replacement?: ProcessReplacement
  replacementCleanup?: Promise<void>
  /** The image one exec is staging to replace, until that exec begins or rolls back. */
  staging?: ProcessImage
  readonly interrupt: ControlCells
  readonly requestedSignal: ControlCells
  readonly signalState: ControlCells
  readonly jobStop?: ControlCells
  readonly jobStopAck?: ControlCells
  readonly outcome: OutcomeWord
  /** Optional per-lane non-recycled park word woken on signal delivery (e.g. socket lane). */
  park?: Int32Array
  nativeReturn?: () => void
  /** One-shot no-Worker finalizer installed for owner-published directory rows. */
  finalizer?: SpawnFinalizer
  /** Direct directory confirmation invoked before quiescentListeners on no-Worker exit. */
  confirmDirect?: () => void | Promise<void>
  state: "reserved" | "starting" | "running" | "exited"
  result: ProcessExit | null
  /** Job completion additionally waits for filesystem admission fences. */
  jobSafe: boolean
  /** Host-owned signal record; unlike shared words, a dying guest cannot overwrite it. */
  signal: number
  revoked: boolean
  /** First synchronous revocation error thrown during retirement (tagged so `undefined` is distinct). */
  revocationFailure?: { readonly error: unknown }
  stopping?: {
    readonly handle: Promise<void>
    readonly complete: Promise<void>
    consumer?: ProcessHandle
  }
  retirement?: { kind: "complete" } | { kind: "external" } | { kind: "failed"; error: unknown }
  revocations: Set<() => void>
  waiters: Set<(result: ProcessExit) => void>
}
/** Page-captured identity of the Worker which sent an exec. Never part of the guest request. */
export interface ExecCaller {
  readonly key: number
  readonly generation: number
}

export interface ReplacementAdmission {
  rollback(): void
  seal(): Promise<void>
  sealed(): boolean
  stopSiblings(): Promise<void>
}

export const ReplacementPhase = objectFreeze({
  RESOLVING: "resolving",
  COMMITTED: "committed",
  DONE: "done",
  CANCELLED: "cancelled",
} as const)

export interface ProcessReplacement {
  readonly caller?: ExecCaller
  releaseImage?: () => Promise<void> | void
  admission?: ReplacementAdmission
  readonly image: ProcessImage
  request: Readonly<SpawnRequest>
  populate(): Promise<string | null | undefined>
  publish(): Promise<void>
  readonly descriptors: DescriptorTable
  state: { phase: (typeof ReplacementPhase)[keyof typeof ReplacementPhase] }
  install(successor: ProcessImage): boolean
  discard(): Promise<void>
  cancel(error?: unknown): Promise<void>
  releaseLease(): void
}
/** Where a job stands against its owner's death: whether the owner's exit closes it, and how far that has gone. */
export const JobLifetimeState = objectFreeze({
  INDEPENDENT: "independent",
  ATTACHED: "attached",
  DISARMED: "disarmed",
  CLOSING: "closing",
})
export type JobLifetimeState = (typeof JobLifetimeState)[keyof typeof JobLifetimeState]
export interface ProcessJob {
  readonly id: number
  readonly ownerPid: number
  readonly rootPid: number
  controlParent: number
  readonly foreground: boolean
  readonly jobLifetime: JobLifetime
  lifetimeState: JobLifetimeState
  readonly shared: boolean
  /** The first member is the job leader; its outcome remains available after ordinary child reap. */
  readonly leaderPid: number | undefined
  readonly leaderResult: ProcessExit | null
  readonly pendingMembers: number
  /** Descendants inherit a job unless spawn explicitly creates/joins another one. */
  readonly members: ReadonlySet<number>
}
interface MutableProcessJob extends Omit<
  ProcessJob,
  "members" | "leaderPid" | "leaderResult" | "pendingMembers"
> {
  leaderPid: number | undefined
  leaderResult: ProcessExit | null
  pendingMembers: number
  members: Set<number>
  leaderOutcome: OutcomeWord | null
}
function sameOutcomeLocation(left: OutcomeWord, right: OutcomeWord): boolean {
  const leftBuffer = left instanceof OutcomeCell ? left.buffer : (left.buffer as SharedArrayBuffer)
  const rightBuffer =
    right instanceof OutcomeCell ? right.buffer : (right.buffer as SharedArrayBuffer)
  return left.byteOffset === right.byteOffset && leftBuffer.byteLength === rightBuffer.byteLength
}
/** Host-owned records. Neither guest workers nor their blocked WASM own this table. */
export class ProcessTable {
  readonly identities: ProcessIdentityAllocator
  private readonly records = new Map<number, ProcessRecord>()
  private readonly jobs = new Map<number, MutableProcessJob>()
  private readonly removeListeners = new Set<(record: ProcessRecord) => void>()
  onRemove(listener: (record: ProcessRecord) => void): () => void {
    this.removeListeners.add(listener)
    return () => {
      this.removeListeners.delete(listener)
    }
  }
  private highestRetiredPid = 0
  private highestJob = 0
  constructor(identities = new ProcessIdentityAllocator()) {
    this.identities = identities
  }
  get(pid: number): ProcessRecord | undefined {
    return this.records.get(pid)
  }
  parentOf(pid: number): number | undefined {
    return this.records.get(pid)?.controlParent
  }
  job(id: number): ProcessJob | undefined {
    return this.jobs.get(id)
  }
  /** Job ids are never reused, so callers can distinguish an already-reaped job from an unknown id. */
  wasJob(id: number): boolean {
    return id > 0 && id <= this.highestJob
  }
  jobClaimed(id: number): boolean {
    const outcome = this.jobs.get(id)?.leaderOutcome
    return outcome instanceof OutcomeCell && !outcome.valid()
  }
  jobDirectory(id: number): SharedArrayBuffer | undefined {
    const job = this.jobs.get(id)
    if (!job) return undefined
    const outcome =
      job.leaderOutcome ??
      (job.leaderPid === undefined ? undefined : this.records.get(job.leaderPid)?.outcome)
    return outcome instanceof OutcomeCell ? outcome.validity.buffer : undefined
  }
  values(): IterableIterator<ProcessRecord> {
    return this.records.values()
  }
  jobValues(): IterableIterator<ProcessJob> {
    return this.jobs.values()
  }
  require(pid: number): ProcessRecord {
    const record = this.get(pid)
    if (!record) throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`)
    return record
  }
  createJob(
    ownerPid: number,
    foreground: boolean,
    id = this.identities.job(),
    identity?: SharedJobIdentity,
    jobLifetime: JobLifetime = JobLifetime.INDEPENDENT,
    rootPid?: number,
  ): ProcessJob {
    if (identity?.outcome instanceof OutcomeCell) identity.outcome.check()
    const captured = identity?.outcome instanceof OutcomeCell
    if (this.jobs.has(id) || (!captured && id <= this.highestJob))
      throw new ProcessError(ProcessErrno.INVAL, `job ${id} was already reserved`)
    this.identities.observeJob(id)
    const job: MutableProcessJob = {
      id,
      ownerPid,
      rootPid: rootPid ?? identity?.rootPid ?? this.records.get(ownerPid)?.rootPid ?? ownerPid,
      controlParent: identity?.controlParent ?? ownerPid,
      foreground,
      jobLifetime: identity?.jobLifetime ?? jobLifetime,
      lifetimeState:
        (identity?.jobLifetime ?? jobLifetime) === JobLifetime.CALLER_FATAL
          ? JobLifetimeState.ATTACHED
          : JobLifetimeState.INDEPENDENT,
      shared: identity !== undefined,
      leaderPid: identity?.leaderPid,
      leaderResult: null,
      pendingMembers: 0,
      members: new Set(),
      leaderOutcome: identity ? outcomeWord(identity.outcome) : null,
    }
    this.highestJob = Math.max(this.highestJob, id)
    this.jobs.set(id, job)
    return job
  }
  /** The directory's first member, not the first delivered spawn message, owns the outcome. */
  adoptJobIdentity(id: number, identity: SharedJobIdentity): void {
    const job = this.jobs.get(id)
    if (!job) throw new ProcessError(ProcessErrno.SRCH, `unknown job ${id}`)
    const outcome = outcomeWord(identity.outcome)
    const previous =
      job.leaderOutcome ??
      (job.leaderPid === undefined ? null : this.records.get(job.leaderPid)?.outcome)
    // A root is created from its process outcome before the broker attaches its independent
    // job header. Bind that one captured source once; subsequent admissions must agree.
    const leader = job.leaderPid === undefined ? undefined : this.records.get(job.leaderPid)
    const rootSource =
      leader?.parentPid === 0 &&
      previous === leader.outcome &&
      previous instanceof OutcomeCell &&
      outcome instanceof OutcomeCell &&
      previous.pid === outcome.pid &&
      previous.valid() &&
      outcome.valid()
    // Structured cloning creates different SAB wrappers; offsets still identify the cell.
    if (
      job.ownerPid !== identity.ownerPid ||
      job.foreground !== identity.foreground ||
      job.jobLifetime !== (identity.jobLifetime ?? JobLifetime.INDEPENDENT) ||
      (job.leaderPid !== undefined && job.leaderPid !== identity.leaderPid) ||
      (previous && !rootSource && !sameOutcomeLocation(previous, outcome))
    ) {
      throw new ProcessError(ProcessErrno.INVAL, `job ${id} identity changed`)
    }
    job.leaderPid = identity.leaderPid
    if (!job.leaderOutcome || rootSource) job.leaderOutcome = outcome
  }
  /** Call only after every local member and shared-directory reservation is safely complete. */
  confirmJobOutcome(id: number): ProcessExit | null {
    const job = this.jobs.get(id)
    if (!job) return null
    if (!job.leaderResult && job.leaderOutcome) job.leaderResult = readOutcome(job.leaderOutcome)
    return job.leaderResult
  }
  /** Roll back a reservation without deleting a job that a reentrant hook populated. */
  removeEmptyJob(id: number): void {
    if (this.jobs.get(id)?.members.size === 0) this.jobs.delete(id)
  }
  checkPid(pid: number, authority?: OutcomeWord | SharedArrayBuffer): void {
    if (authority instanceof OutcomeCell) {
      authority.check()
      if (authority.pid !== pid)
        throw new ProcessError(ProcessErrno.INVAL, "process outcome identity differs from pid")
    }
    const captured = authority instanceof OutcomeCell
    if (
      !Number.isInteger(pid) ||
      pid <= 0 ||
      pid > 0x7fffffff ||
      this.records.has(pid) ||
      (!captured && pid <= this.highestRetiredPid)
    ) {
      throw new ProcessError(ProcessErrno.INVAL, `pid ${pid} is invalid or was already reserved`)
    }
  }
  insert(record: ProcessRecord, admitted = false): void {
    this.checkPid(record.pid, admitted ? record.outcome : undefined)
    const job = this.jobs.get(record.job)
    if (!job) throw new ProcessError(ProcessErrno.SRCH, `unknown job ${record.job}`)
    // Worker transports reserve membership synchronously before posting admission. The host
    // may already have confirmed the previous member while that accepted spawn was queued.
    if (!admitted && job.leaderPid !== undefined && job.pendingMembers === 0) {
      throw new ProcessError(ProcessErrno.CHILD, `completed job ${job.id} cannot be joined`)
    }
    this.identities.observePid(record.pid)
    record.controlParent ??=
      this.records.get(record.parentPid)?.controlParent === 0 &&
      this.records.get(record.parentPid)?.result
        ? 0
        : record.parentPid
    record.rootPid ??=
      record.parentPid === 0 ? record.pid : this.records.get(record.parentPid)?.rootPid

    this.records.set(record.pid, record)
    job.leaderPid ??= record.pid
    job.members.add(record.pid)
    job.pendingMembers++
  }
  recordOutcome(record: ProcessRecord): void {
    const job = this.jobs.get(record.job)
    if (job?.leaderPid === record.pid) job.leaderResult = record.result
  }
  markJobSafe(record: ProcessRecord): void {
    if (record.jobSafe) return
    record.jobSafe = true
    const job = this.jobs.get(record.job)
    if (job) {
      job.pendingMembers--
      job.members.delete(record.pid)
    }
  }
  clearJobs(): void {
    this.jobs.clear()
  }
  removeJob(id: number): void {
    this.jobs.delete(id)
  }
  remove(pid: number): void {
    const record = this.records.get(pid)
    if (!record) return
    this.records.delete(pid)
    this.highestRetiredPid = Math.max(this.highestRetiredPid, pid)
    for (const child of this.records.values())
      if (child.controlParent === pid) child.controlParent = record.controlParent ?? 0
    for (const group of this.jobs.values())
      if (group.controlParent === pid) group.controlParent = record.controlParent ?? 0

    const job = this.jobs.get(record.job)
    job?.members.delete(pid)
    for (const listener of this.removeListeners) listener(record)
    // Completion metadata outlives individual child reap until wait_job consumes it.
  }
}
