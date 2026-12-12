import { atomicsWaitAsync } from "../intrinsics/host.js"
import { controlLoad } from "../control.js"
import {
  directoryHasProcessSibling,
  directoryLogicalMembers,
  directoryWake,
  idleDirectoryAdmission,
  isCollectedProcess,
  wakeDirectory,
} from "../directory.js"
import {
  claimOutcome,
  readOutcome,
  readOutcomeLocalSignal,
  startStatus,
  type OutcomeWord,
} from "../outcome.js"
import { requestSignal, terminateSignal } from "../signals.js"
import { describeStartError } from "../start-diagnostic.ts"
import { joinStarted, type StartedPart } from "./join-started.js"
import { SpawnFinalizerState, appendDistinctErrors } from "./spawn-finalizer.js"
import {
  JobLifetimeState,
  retainReplacementCleanup,
  type ProcessJob,
  type ProcessRecord,
  type ProcessTable,
} from "../table.js"
import {
  type CommandPrograms,
  ProcessExitKind,
  ProcessErrno,
  ProcessError,
  Signal,
  type ChildExitEvent,
  type ProcessExit,
} from "../types.js"
import { NodeKinds } from "../../core/node-kinds.js"

export interface ProcessRetirementOptions {
  /** Defined for a page-owned command root: the programs its tree may run. Such a root also
   * joins its descendants' cleanup, so a descriptor disposal failure fails its fence. */
  commandPrograms?(rootPid: number | undefined): CommandPrograms | undefined
  /** Emit while inherited output is owned; an asynchronous sink must stop when active is false.
   * Disposal cancels this ownership even if a custom sink never settles its promise. */
  startFailed?(pid: number, error: unknown, active: () => boolean): void | Promise<void>
  /** Message-bearing hosts defer exits and startup failures until ordered output/error messages drain.
   * Signals, host-selected executor failures and explicit disposal never wait for this acknowledgement.
   */
  canConfirmExit?(pid: number): boolean
  /** Fence admitted filesystem and adapter work after revocation. Every exit confirmation
   * waits for this hook, but never for physical worker termination.
   */
  quiesce?(pid: number): void | Promise<void>
  /** Join physical adapter ownership not represented by a successfully returned launch handle. */
  retire?(pid: number): void | Promise<void>
}

interface RetirementHost {
  disposed(): boolean
  recordKill(record: ProcessRecord): void
  releaseImage(record: ProcessRecord, onError: (error: unknown) => void): void
  jobIsEmpty(job: ProcessJob): boolean
  killJob(job: number): void
  reapJob(owner: number, job: number): void
  safely(operation: () => void): void
  report(error: unknown): void
}

function addWakeListener(
  registry: Map<number, Set<() => void>>,
  id: number,
  wake: Int32Array,
): () => void {
  let listeners = registry.get(id)
  if (!listeners) registry.set(id, (listeners = new Set()))
  const listener = () => {
    Atomics.add(wake, 0, 1)
    Atomics.notify(wake, 0)
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) registry.delete(id)
  }
}

function isAuthoritativelyLive(outcome: OutcomeWord): boolean {
  try {
    return readOutcome(outcome) === null
  } catch (error) {
    if (isCollectedProcess(error)) return false
    throw error
  }
}

function terminateDirectoryRow(
  member: ReturnType<typeof directoryLogicalMembers>[number],
  signal: number,
): void {
  try {
    terminateSignal(member.signals, signal)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

function readRecordLocalSignal(record: ProcessRecord): boolean {
  try {
    return readOutcomeLocalSignal(record.outcome)
  } catch (error) {
    if (isCollectedProcess(error)) return false
    throw error
  }
}

async function joinQuiescence(pending: readonly Promise<void>[]): Promise<void> {
  const results = await Promise.allSettled(pending)
  const errors: unknown[] = []
  let rejected = false
  for (const result of results) {
    if (result.status !== "rejected") continue
    rejected = true
    const reason =
      result.reason === undefined
        ? new Error("Process retirement quiescence rejected")
        : result.reason
    appendDistinctErrors(errors, reason)
  }
  if (rejected && errors.length === 0)
    errors.push(new Error("Process retirement quiescence rejected"))
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, "Process retirement quiescence failed")
}

/** Owns exit confirmation and consumer retirement through the last physical stop. */
export class ProcessRetirement {
  private readonly listeners = new Set<(event: ChildExitEvent) => void>()
  private readonly quiescentListeners = new Set<(event: ChildExitEvent) => void | Promise<void>>()
  private readonly jobListeners = new Map<number, Set<() => void>>()
  private readonly cleanupListeners = new Map<number, Set<() => void>>()
  /** Retain revoked records and late handles if their safety fence rejects, even after disposal. */
  private readonly finishing = new Map<number, ProcessRecord>()
  private readonly startFailures = new WeakSet<ProcessRecord>()
  private readonly startupDrains = new Map<ProcessRecord, () => void>()
  private readonly consumers = new Map<number, Set<ProcessRecord>>()
  private readonly retireListeners = new Set<(job: number) => void>()
  private readonly ownedClosures = new WeakMap<ProcessJob, Promise<void>>()
  /** Caller-fatal jobs a legacy wait collected while their owner was undecided and a member's
   * physical stop was still pending. Their captured debt stays in the owner's fatal barrier. */
  private readonly collectedOwned = new Map<number, ProcessJob>()
  private readonly ownedCleanup = new Set<
    (pid: number, result: ProcessExit) => void | Promise<void>
  >()
  private readonly startListeners = new Map<number, Set<() => void>>()
  /** Per-process cleanup fences registered before exit publication (e.g. failed admission rollback). */
  private readonly processQuiescence = new Map<number, Promise<void>>()
  private readonly fatalWatches = new Map<SharedArrayBuffer, Int32Array>()
  /** Process-wide fatal signal for each retired logical PID, kept across row collection and slot
   * reuse until consumers retire and directory admission is idle. */
  private readonly fatalLogicalSignals = new Map<
    number,
    { readonly signal: number; readonly directory: SharedArrayBuffer | undefined }
  >()

  constructor(
    private readonly table: ProcessTable,
    private readonly options: ProcessRetirementOptions,
    private readonly host: RetirementHost,
  ) {
    this.table.onRemove(() => this.pruneFatalLogicalSignals())
  }

  registerOwnedJobCleanup(
    cleanup: (pid: number, result: ProcessExit) => void | Promise<void>,
  ): () => void {
    this.ownedCleanup.add(cleanup)
    return () => {
      this.ownedCleanup.delete(cleanup)
    }
  }
  onJobRetirement(listener: (job: number) => void): () => void {
    this.retireListeners.add(listener)
    return () => {
      this.retireListeners.delete(listener)
    }
  }
  /** True while `pid` has an in-flight retirement fence or physical stop that will settle its finalizer. */
  hasPendingRetirement(pid: number): boolean {
    const finishing = this.finishing.get(pid)
    if (finishing && !finishing.retirement) return true
    for (const records of this.consumers.values()) {
      for (const record of records) {
        if (record.pid === pid && record.stopping && !record.retirement) return true
      }
    }
    return false
  }
  retireFencedProcesses(): Promise<void> {
    const handles: Promise<void>[] = []
    for (const records of this.consumers.values()) this.addFencedHandles(records, handles)
    return Promise.all(handles).then(() => {})
  }
  private addFencedHandles(records: ReadonlySet<ProcessRecord>, handles: Promise<void>[]): void {
    for (const record of records) if (record.revoked) handles.push(this.stopHandle(record).handle)
  }
  jobRetired(jobId: number): boolean {
    const consumers = this.consumers.get(jobId)
    if (!consumers) return true
    let complete = true
    for (const record of consumers) {
      if (record.image.request === null)
        throw new ProcessError(
          ProcessErrno.NOTSUP,
          "external root has no supervised physical-stop handle",
        )
      // The first failed stop decides the errno, as before; its error rides along as the cause.
      if (record.retirement?.kind === "failed")
        throw new ProcessError(29, "process physical retirement failed", {
          cause: record.retirement.error,
        })
      if (!record.retirement) complete = false
    }
    return complete
  }
  /** A guest wait can consume its job while its physical stops remain in this owner. */
  rootConsumersRetired(rootPid: number): boolean {
    let complete = true
    for (const records of this.consumers.values()) {
      for (const record of records) {
        if (record.rootPid !== rootPid || record.pid === rootPid) continue
        if (record.retirement?.kind === "failed") throw record.retirement.error
        if (!record.retirement) complete = false
      }
    }
    return complete
  }

  /** Existing consumer records survive logical collection until full physical retirement. */
  hasProcessSibling(pid: number): boolean {
    const source = this.table.require(pid)
    if (
      source.observation.kind === NodeKinds.DIRECTORY &&
      directoryHasProcessSibling(source.observation, source.processIdentity.pid)
    )
      return true
    for (const records of this.consumers.values()) {
      for (const record of records) {
        if (
          record.pid !== pid &&
          record.processIdentity.pid === source.processIdentity.pid &&
          record.retirement?.kind !== "complete"
        )
          return true
      }
    }
    return false
  }
  trackConsumer(record: ProcessRecord): void {
    let consumers = this.consumers.get(record.job)
    if (!consumers) this.consumers.set(record.job, (consumers = new Set()))
    consumers.add(record)
  }
  onChildExit(listener: (event: ChildExitEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  onProcessQuiescent(listener: (event: ChildExitEvent) => void | Promise<void>): () => void {
    this.quiescentListeners.add(listener)
    return () => {
      this.quiescentListeners.delete(listener)
    }
  }
  registerJobWake(jobId: number, wake: Int32Array): () => void {
    return addWakeListener(this.jobListeners, jobId, wake)
  }
  registerCleanupWake(jobId: number, wake: Int32Array): () => void {
    return addWakeListener(this.cleanupListeners, jobId, wake)
  }
  registerStartWake(pid: number, wake: Int32Array): () => void {
    return addWakeListener(this.startListeners, pid, wake)
  }
  registerProcessQuiescence(pid: number, dependency: Promise<void>): void {
    const existing = this.processQuiescence.get(pid)
    const combined = existing ? joinQuiescence([existing, dependency]) : dependency
    void combined.catch(() => {})
    this.processQuiescence.set(pid, combined)
  }
  cancelStartupDrains(): void {
    for (const cancel of Array.from(this.startupDrains.values())) cancel()
  }
  fatalLogicalSignal(logicalPid: number): number | undefined {
    return this.fatalLogicalSignals.get(logicalPid)?.signal
  }
  clearLogicalFatal(logicalPid: number): void {
    this.fatalLogicalSignals.delete(logicalPid)
    this.pruneFatalLogicalSignals()
  }
  clearLogicalListeners(): void {
    this.listeners.clear()
    this.quiescentListeners.clear()
    this.jobListeners.clear()
    this.startListeners.clear()
    this.fatalLogicalSignals.clear()
    for (const wake of this.fatalWatches.values()) Atomics.notify(wake, 0)
    this.fatalWatches.clear()
  }
  notifyStart(pid: number): void {
    const listeners = this.startListeners.get(pid)
    if (listeners) for (const listener of Array.from(listeners)) this.host.safely(listener)
  }
  collectJob(jobId: number, job: ProcessJob | undefined): void {
    this.jobListeners.delete(jobId)
    if (this.retirementSettled(jobId)) this.consumers.delete(jobId)
    else if (job?.lifetimeState === JobLifetimeState.ATTACHED) this.collectedOwned.set(jobId, job)
  }
  isLocalSignalScope(record: ProcessRecord): boolean {
    if (record.processKind !== "thread") return false
    const directory =
      record.observation.kind === NodeKinds.DIRECTORY ? record.observation.directory : undefined
    const directoryMembers = directory
      ? directoryLogicalMembers(directory, record.processIdentity.pid)
      : []
    return this.hasLiveProcessLeader(record, directoryMembers)
  }
  private publishKill(record: ProcessRecord): void {
    record.signal = Signal.SIGKILL
    requestSignal(record, Signal.SIGKILL, this.isLocalSignalScope(record))
  }
  finish(
    pid: number,
    result: Omit<ProcessExit, "status">,
    startError?: unknown,
    failedExecutor = false,
  ): void {
    const record = this.table.get(pid)
    if (!record || record.result || this.finishing.has(pid)) return
    this.finishing.set(pid, record)
    // A synchronous guest-side kill publishes its word before the asynchronous broker message.
    if (controlLoad(record.requestedSignal, 0) === Signal.SIGKILL) this.host.recordKill(record)
    if (record.signal === Signal.SIGKILL)
      result = { kind: ProcessExitKind.SIGNALED, code: Signal.SIGKILL }
    // Parent kill, worker completion and page failure all choose the same immutable outcome.
    // A signal published after our last read still competes at this atomic decision, rather
    // than overriding one observer's already-final result after the fact.
    let winner: ProcessExit,
      claimed = false
    const ownClaim = () => {
      claimed = true
    }
    const localSignal =
      result.kind === ProcessExitKind.SIGNALED ? this.isLocalSignalScope(record) : false
    try {
      winner = claimOutcome(
        record.outcome,
        result,
        ownClaim,
        result.kind === ProcessExitKind.START_FAILED ? describeStartError(startError) : undefined,
        localSignal,
      )
    } catch (error) {
      // Entry and a host-side setup error can race. Entry's CAS changes this into an
      // execution failure, never START_FAILED after observers saw successful entry.
      if (
        result.kind !== ProcessExitKind.START_FAILED ||
        !(error instanceof ProcessError) ||
        error.errno !== ProcessErrno.INVAL ||
        startStatus(record.outcome) !== 0
      ) {
        this.finishing.delete(pid)
        throw error
      }
      winner = claimOutcome(record.outcome, { kind: ProcessExitKind.EXITED, code: 126 }, ownClaim)
      failedExecutor = claimed
    }
    this.wakeClaimedDirectory(record, claimed)
    this.notifyStart(pid)
    // Only a host-owned terminal claim can abandon an executor that cannot acknowledge.
    // If a worker exit wins instead, its queued output must still drain first.
    if (
      winner.kind !== ProcessExitKind.SIGNALED &&
      !(failedExecutor && claimed) &&
      !this.host.disposed()
    ) {
      let canConfirm: boolean
      try {
        canConfirm = this.options.canConfirmExit?.(pid) !== false
      } catch (error) {
        this.finishing.delete(pid)
        throw error
      }
      if (!canConfirm) {
        this.finishing.delete(pid)
        return
      }
    }
    if (winner.kind === ProcessExitKind.START_FAILED && !this.startFailures.has(record)) {
      // Any producer can win the terminal CAS. Ordered acknowledgement supplies the error;
      // this supervisor alone owns its diagnostic, before revocation or descriptor release.
      this.startFailures.add(record)
      let active = true
      const complete = () => {
        if (!active) return
        active = false
        this.startupDrains.delete(record)
        this.complete(record, winner)
      }
      const cancel = () => {
        if (!active) return
        this.host.report(
          new ProcessError(
            ProcessErrno.CANCELED,
            "startup diagnostic delivery cancelled by supervisor disposal",
          ),
        )
        complete()
      }
      this.startupDrains.set(record, cancel)
      if (this.host.disposed()) {
        cancel()
        return
      }
      let pending: void | Promise<void> = undefined
      try {
        pending = this.options.startFailed?.(
          pid,
          startError ?? winner.error,
          () => active && !this.host.disposed(),
        )
      } catch (error) {
        if (active) this.host.report(error)
      }
      if (pending) {
        void pending.then(complete, (error) => {
          if (!active) return
          this.host.report(error)
          complete()
        })
      } else complete()
      return
    }
    this.complete(record, winner)
  }
  private wakeClaimedDirectory(record: ProcessRecord, claimed: boolean): void {
    if (claimed && record.observation.kind === NodeKinds.DIRECTORY) {
      wakeDirectory(record.observation.directory)
    }
  }

  private complete(record: ProcessRecord, winner: ProcessExit): void {
    const pid = record.pid
    if (winner.kind === ProcessExitKind.SIGNALED && winner.code === Signal.SIGKILL)
      this.publishKill(record)
    const siblings =
      winner.kind === ProcessExitKind.SIGNALED
        ? this.terminateLogicalSiblings(record, winner.code)
        : []
    record.revoked = true
    if (record.replacement) {
      const cancelled = record.replacement.cancel()
      retainReplacementCleanup(record, cancelled)
      void cancelled.catch((error) => this.host.report(error))
    }
    let fenceFailed = false
    const owned = this.closeOwnedJobs(record, winner)
    // The quiescence fence reports a failure; until it joins `owned`, a later synchronous throw
    // here must not leave that rejection unhandled.
    void owned?.catch(() => {})
    const hooks = Array.from(record.revocations)
    record.revocations.clear()
    for (const hook of hooks) this.runRevocation(record, hook)
    for (const sibling of siblings) this.finish(sibling.pid, winner)
    this.host.releaseImage(record, (error) => {
      if (!this.options.commandPrograms?.(record.rootPid)) {
        this.host.report(error)
        return
      }
      fenceFailed = true
      this.failRetirementFence(record, error)
    })
    // Invoke the fence while broker child/identity records are still present. Every observer
    // must wait for admitted filesystem and adapter work (for example a terminal section),
    // independently of the physical worker's potentially delayed termination.
    let quiescence: void | Promise<void> = undefined
    try {
      quiescence = this.quiescenceFence(record, winner, owned)
    } catch (error) {
      fenceFailed = true
      this.failRetirementFence(record, error)
    }
    const runQuiescent = (event: ChildExitEvent, after: () => void) => {
      const pending: Promise<void>[] = []
      for (const listener of Array.from(this.quiescentListeners)) {
        this.host.safely(() => {
          const result = listener(event)
          if (result) pending.push(result)
        })
      }
      if (pending.length === 0) {
        after()
        return
      }
      void joinQuiescence(pending).then(after, (error) => {
        this.host.report(error)
        after()
      })
    }
    const publishStandard = () => {
      const event = Object.freeze({
        pid,
        parentPid: record.parentPid,
        job: record.job,
        result: winner,
      })
      // Publish shared collectibility before host waits or public exit observers can
      // consume the result and synchronously reserve replacement capacity.
      runQuiescent(event, () => this.finalizePublishedRecord(record, winner, event, true))
    }
    const publishNoWorker = () => {
      const event = Object.freeze({
        pid,
        parentPid: record.parentPid,
        job: record.job,
        result: winner,
      })
      const finalizer = record.finalizer!
      const directConfirm = () => record.confirmDirect?.()
      if (finalizer.state === SpawnFinalizerState.PENDING) {
        // Single turn: publishNativeReturn -> settleStamp -> directConfirm -> untrack,
        // then retirement bookkeeping + remaining listeners once after confirmation settles.
        finalizer.finishNormal(directConfirm, () => {
          this.finalizePublishedRecord(record, winner, event, false)
          this.completeNoWorkerRetirement(record)
          for (const listener of Array.from(this.quiescentListeners)) {
            this.host.safely(() => {
              const res = listener(event)
              if (res) void res.catch((error) => this.host.report(error))
            })
          }
        })
        return
      }
      // Disposal, abandoned, failed, or done: skip all 3 publication writes, still resolve
      // record state and waiters so confirmDisposedProcess or retirement callers wake cleanly.
      if (finalizer.state === SpawnFinalizerState.ABANDONED) {
        record.retirement = { kind: "complete" }
        this.releaseRetiredConsumer(record)
        finalizer.settleAbandoned()
      }
      runQuiescent(event, () => this.finalizePublishedRecord(record, winner, event, false))
    }
    const publish = () => {
      if (record.finalizer && record.image.nativeAcquisition.kind === "not-invoked") {
        const stop = this.stopHandle(record)
        void stop.complete.then(publishNoWorker, (error) => this.failRetirementFence(record, error))
        return
      }
      publishStandard()
    }
    const safe = () => {
      try {
        const late = this.closeOwnedJobs(record, winner)
        if (late) void late.then(publish, (error) => this.failRetirementFence(record, error))
        else publish()
      } catch (error) {
        this.failRetirementFence(record, error)
      }
    }
    if (fenceFailed) {
      // The retirement already failed closed. Its fence can still fail for another reason, which
      // is reported; the recorded failure is not.
      if (quiescence) void quiescence.catch((error) => this.reportLateFenceFailure(record, error))
      return
    }
    if (quiescence) void quiescence.then(safe, (error) => this.failRetirementFence(record, error))
    else safe()
  }
  private finalizePublishedRecord(
    record: ProcessRecord,
    winner: ProcessExit,
    event: Readonly<ChildExitEvent>,
    startStop: boolean,
  ): void {
    const pid = record.pid
    record.result = winner
    record.state = "exited"
    this.table.recordOutcome(record)
    this.finishing.delete(pid)
    this.table.markJobSafe(record)
    this.notifyCleanup(record.job)
    for (const resolve of record.waiters) resolve(winner)
    record.waiters.clear()
    for (const listener of Array.from(this.listeners)) this.host.safely(() => listener(event))
    const job = this.table.job(record.job)
    if (job && this.host.jobIsEmpty(job)) {
      const listeners = this.jobListeners.get(record.job)
      if (listeners) for (const listener of Array.from(listeners)) this.host.safely(listener)
    }
    if (startStop) this.stopHandle(record)
    // A dead parent cannot collect children. Retain only running descendants and compress
    // their control ancestry; late orphan completion collects after its own safety fence.
    for (const child of Array.from(this.table.values())) {
      if (child.parentPid === pid && child.result) this.table.remove(child.pid)
      else if (child.controlParent === pid) child.controlParent = record.controlParent ?? 0
    }
    for (const group of Array.from(this.table.values(), (member) => this.table.job(member.job))) {
      if (group?.controlParent === pid) group.controlParent = record.controlParent ?? 0
    }
    if (
      record.parentPid !== 0 &&
      (!this.table.get(record.parentPid) || this.table.get(record.parentPid)?.result)
    )
      this.table.remove(pid)
  }
  private completeNoWorkerRetirement(record: ProcessRecord): void {
    if (record.retirement) return
    record.retirement = { kind: "complete" }
    this.releaseRetiredConsumer(record)
    this.notifyRetirement(record.job)
  }
  /** Step 6 of preset-outcome / no-lifetime fallback: publish outcome (removing before any
   * host-visible wait/listener when auto-reaped), notify waiters/listeners, and drop orphans. */
  publishPresetExit(record: ProcessRecord, winner: ProcessExit, autoReaped = false): void {
    record.state = "exited"
    record.result = winner
    record.signal = winner.kind === ProcessExitKind.SIGNALED ? winner.code : 0
    const event = Object.freeze({
      pid: record.pid,
      parentPid: record.parentPid,
      job: record.job,
      result: winner,
    })
    this.table.recordOutcome(record)
    this.table.markJobSafe(record)
    if (autoReaped) this.table.remove(record.pid)
    for (const resolve of Array.from(record.waiters)) resolve(winner)
    record.waiters.clear()
    this.notifyRetirement(record.job)
    for (const listener of Array.from(this.listeners)) this.host.safely(() => listener(event))
    const job = this.table.job(record.job)
    if (job && this.host.jobIsEmpty(job)) {
      const listeners = this.jobListeners.get(record.job)
      if (listeners) for (const listener of Array.from(listeners)) this.host.safely(listener)
    }
    if (
      !autoReaped &&
      record.parentPid !== 0 &&
      (!this.table.get(record.parentPid) || this.table.get(record.parentPid)?.result)
    )
      this.table.remove(record.pid)
  }
  /** Complete retirement bookkeeping once after a disposal-owned no-Worker 3-step turn. */
  completeDisposedNoWorkerRetirement(pid: number): void {
    for (const records of this.consumers.values()) {
      for (const record of records) {
        if (record.pid !== pid) continue
        this.completeNoWorkerRetirement(record)
        return
      }
    }
  }
  private collectHostQuiescence(pid: number, hasOther: boolean, pending: Promise<void>[]): void {
    let hostQuiesce: void | Promise<void>
    try {
      hostQuiesce = this.options.quiesce?.(pid)
    } catch (error) {
      if (!hasOther) throw error
      pending.push(Promise.reject(error))
      return
    }
    if (hostQuiesce) pending.push(hostQuiesce)
  }
  private quiescenceFence(
    record: ProcessRecord,
    winner: ProcessExit,
    owned: Promise<void> | undefined,
  ): void | Promise<void> {
    const processQuiesce = this.processQuiescence.get(record.pid)
    this.processQuiescence.delete(record.pid)
    const pending: Promise<void>[] = []
    this.collectHostQuiescence(
      record.pid,
      processQuiesce !== undefined || owned !== undefined,
      pending,
    )
    if (processQuiesce) pending.push(processQuiesce)
    if (owned) pending.push(owned)
    if (pending.length === 0) return undefined
    const base = pending.length === 1 ? pending[0]! : joinQuiescence(pending)
    return owned ? base.then(() => this.closeOwnedJobs(record, winner)) : base
  }
  private hasLiveProcessLeader(
    record: ProcessRecord,
    directoryMembers: ReturnType<typeof directoryLogicalMembers>,
  ): boolean {
    if (record.processKind !== "thread") return false
    for (const member of directoryMembers) {
      if (
        member.pid !== record.pid &&
        member.processKind === "process" &&
        isAuthoritativelyLive(member.signals.outcome)
      )
        return true
    }
    for (const candidate of this.table.values()) {
      if (
        candidate.pid !== record.pid &&
        candidate.processIdentity.pid === record.processIdentity.pid &&
        candidate.processKind === "process" &&
        !candidate.result &&
        isAuthoritativelyLive(candidate.outcome)
      )
        return true
    }
    return false
  }
  private terminateLogicalSiblings(record: ProcessRecord, signal: number): ProcessRecord[] {
    if (record.processKind === "thread" && readRecordLocalSignal(record)) return []
    const directory =
      record.observation.kind === NodeKinds.DIRECTORY ? record.observation.directory : undefined
    const directoryMembers = directory
      ? directoryLogicalMembers(directory, record.processIdentity.pid)
      : []
    if (!this.fatalLogicalSignals.has(record.processIdentity.pid)) {
      this.fatalLogicalSignals.set(record.processIdentity.pid, { signal, directory })
    }
    const siblings: ProcessRecord[] = []
    for (const candidate of this.table.values()) {
      if (
        candidate.pid === record.pid ||
        candidate.processIdentity.pid !== record.processIdentity.pid ||
        candidate.result ||
        this.finishing.has(candidate.pid) ||
        !isAuthoritativelyLive(candidate.outcome)
      )
        continue
      siblings.push(candidate)
    }
    for (const member of directoryMembers) {
      if (member.pid === record.pid || !isAuthoritativelyLive(member.signals.outcome)) continue
      terminateDirectoryRow(member, signal)
    }
    for (const sibling of siblings) terminateSignal(sibling, signal)
    return siblings
  }
  private runRevocation(record: ProcessRecord, operation: () => void): void {
    try {
      operation()
    } catch (error) {
      record.revocationFailure ??= { error }
      this.host.report(error)
    }
  }
  /** Reports each failure in `error` that the record's failed retirement has not reported. */
  private reportLateFenceFailure(record: ProcessRecord, error: unknown): void {
    const reported: unknown[] = []
    if (record.retirement?.kind === "failed")
      appendDistinctErrors(reported, record.retirement.error)
    const late: unknown[] = []
    appendDistinctErrors(late, error)
    for (const failure of late) if (!reported.includes(failure)) this.host.report(failure)
  }
  private failRetirementFence(record: ProcessRecord, error: unknown): void {
    record.retirement = { kind: "failed", error }
    // Page shutdown can complete the physical stop before a late fence rejects. Keep the
    // failure visible to job waits exactly as if the completed record had never been dropped.
    if (this.table.job(record.job) || this.consumers.has(record.job)) this.trackConsumer(record)
    if (record.finalizer?.abandoned) record.finalizer.settleAbandoned(error)
    else record.finalizer?.fail(error)
    this.host.report(error)
    this.notifyRetirement(record.job)
  }
  stopHandle(record: ProcessRecord): NonNullable<ProcessRecord["stopping"]> {
    if (record.stopping) return record.stopping
    let complete!: () => void, failed!: (error: unknown) => void
    const retired = new Promise<void>((resolve, reject) => {
      complete = resolve
      failed = reject
    })
    void retired.catch(() => {})
    let handleDone!: () => void, handleFailed!: (error: unknown) => void
    const handleStop = new Promise<void>((resolve, reject) => {
      handleDone = resolve
      handleFailed = reject
    })
    void handleStop.catch(() => {})
    record.stopping = { handle: handleStop, complete: retired }
    const stop = () =>
      this.invokePhysicalStop(record, { handleDone, handleFailed, complete, failed })
    if (record.image.acquiring) void record.image.acquiring.then(stop, failed)
    else stop()
    const deferredNoWorker =
      record.finalizer !== undefined && record.image.nativeAcquisition.kind === "not-invoked"
    void retired.then(
      () => {
        record.stopping!.consumer = undefined
        // For no-Worker finalized records, retirement bookkeeping runs strictly AFTER step (3)
        // of the selected finalizer's synchronous 3-step turn (never before confirmation).
        if (deferredNoWorker) return
        record.retirement =
          record.image.request === null ? { kind: "external" } : { kind: "complete" }
        this.releaseRetiredConsumer(record)
        if (record.finalizer?.abandoned) record.finalizer.settleAbandoned()
        this.notifyRetirement(record.job)
      },
      (error) => {
        record.retirement = { kind: "failed", error }
        if (record.finalizer?.abandoned) record.finalizer.settleAbandoned(error)
        else record.finalizer?.fail(error)
        this.host.report(error)
        this.notifyRetirement(record.job)
      },
    )
    return record.stopping
  }
  private invokePhysicalStop(
    record: ProcessRecord,
    completion: {
      handleDone(): void
      handleFailed(error: unknown): void
      complete(): void
      failed(error: unknown): void
    },
  ): void {
    const consumer = record.image.handle
    const deferredNoWorker =
      record.finalizer !== undefined && record.image.nativeAcquisition.kind === "not-invoked"
    const completeNative = () => {
      if (!consumer && record.image.nativeAcquisition.kind === "failed" && !this.options.retire)
        throw record.image.nativeAcquisition.error
      if (
        !deferredNoWorker &&
        (consumer ||
          (record.image.nativeAcquisition.kind === "not-invoked" &&
            record.observation.kind === NodeKinds.DIRECTORY))
      )
        record.nativeReturn?.()
      completion.complete()
    }
    const afterHandle = () => {
      completion.handleDone()
      if (record.replacementCleanup)
        return record.replacementCleanup.then(() => {
          const retiring = this.options.retire?.(record.pid)
          return retiring ? retiring.then(completeNative) : completeNative()
        })
      const retiring = this.options.retire?.(record.pid)
      if (retiring) return retiring.then(completeNative)
      completeNative()
    }
    const handleFailed = (error: unknown): never => {
      completion.handleFailed(error)
      throw error
    }
    try {
      record.stopping!.consumer = consumer
      record.image.handle = undefined
      const pending = record.image.stopping ?? consumer?.terminate()
      if (pending) {
        void pending.then(afterHandle, handleFailed).catch(completion.failed)
      } else {
        const retiring = afterHandle()
        if (retiring) void retiring.catch(completion.failed)
      }
    } catch (error) {
      completion.handleFailed(error)
      completion.failed(error)
    }
  }
  /** Every reader of a job's consumer set skips completely retired records: job waits and
   * retirement checks count only unsettled or failed stops, sibling checks only incomplete
   * ones, and page shutdown only stops still pending. Dropping the record here lets a
   * long-lived job's finished members (and their transferred pipe buffers) be collected at
   * reap instead of when the whole job ends. External roots and failed stops stay tracked. */
  private hasLogicalConsumer(logicalPid: number): boolean {
    for (const record of this.table.values()) {
      if (record.processIdentity.pid === logicalPid) return true
    }
    for (const records of this.consumers.values()) {
      for (const record of records) {
        if (record.processIdentity.pid === logicalPid) return true
      }
    }
    return false
  }
  pruneFatalLogicalSignals(): void {
    if (this.fatalLogicalSignals.size === 0) return
    for (const [logicalPid, entry] of Array.from(this.fatalLogicalSignals)) {
      if (this.hasLogicalConsumer(logicalPid)) continue
      if (entry.directory && this.awaitingAdmission(entry.directory)) continue
      this.fatalLogicalSignals.delete(logicalPid)
    }
  }
  /** A spawn may roll back without publishing a row or prompting another broker pump. */
  private awaitingAdmission(directory: SharedArrayBuffer): boolean {
    const wake = directoryWake(directory)
    const seen = Atomics.load(wake, 0)
    if (idleDirectoryAdmission(directory) !== undefined) return false
    if (this.fatalWatches.has(directory)) return true
    this.fatalWatches.set(directory, wake)
    void Promise.resolve(atomicsWaitAsync(wake, 0, seen).value)
      .then(() => {
        if (this.fatalWatches.get(directory) !== wake) return
        this.fatalWatches.delete(directory)
        this.pruneFatalLogicalSignals()
      })
      .catch((error) => this.host.report(error))
    return true
  }

  private releaseRetiredConsumer(record: ProcessRecord): void {
    if (record.retirement?.kind !== "complete") return
    const consumers = this.consumers.get(record.job)
    if (consumers?.delete(record) && consumers.size === 0) this.consumers.delete(record.job)
    this.pruneFatalLogicalSignals()
  }
  private notifyRetirement(job: number): void {
    for (const listener of this.retireListeners) this.host.safely(() => listener(job))
    this.notifyCleanup(job)
    if (this.table.job(job) || !this.retirementSettled(job)) return
    this.consumers.delete(job)
    this.collectedOwned.delete(job)
  }
  private notifyCleanup(job: number): void {
    const listeners = this.cleanupListeners.get(job)
    if (listeners) for (const listener of Array.from(listeners)) this.host.safely(listener)
  }
  private retirementSettled(job: number): boolean {
    for (const record of this.consumers.get(job) ?? [])
      if (!record.retirement || record.retirement.kind === "failed") return false
    return true
  }
  /** Every live owned job is shared: its directory owner closes or disarms it, and the page pump
   * mirrors that state here. The supervisor still closes collected jobs it captured attached. */
  private closeOwnedJobs(owner: ProcessRecord, result: ProcessExit): Promise<void> | undefined {
    // A cleanup that throws still leaves every closure and cleanup begun before it joined.
    return joinStarted((pending) => {
      this.startOwnedClosures(owner, result, pending)
      for (const cleanup of this.ownedCleanup) pending.push(cleanup(owner.pid, result))
    })
  }
  private startOwnedClosures(
    owner: ProcessRecord,
    result: ProcessExit,
    pending: StartedPart[],
  ): void {
    for (const job of this.collectedOwned.values()) {
      if (job.ownerPid !== owner.pid) continue
      if (result.kind !== ProcessExitKind.SIGNALED) {
        this.collectedOwned.delete(job.id)
        continue
      }
      job.lifetimeState = JobLifetimeState.CLOSING
      pending.push(this.ownedClosure(owner.pid, job))
    }
  }
  /** Completion rescans for late-adopted jobs; each captured job keeps one closure barrier. */
  private ownedClosure(owner: number, job: ProcessJob): Promise<void> {
    let closure = this.ownedClosures.get(job)
    if (!closure) this.ownedClosures.set(job, (closure = this.closeOwnedJob(owner, job)))
    return closure
  }
  private async closeOwnedJob(owner: number, job: ProcessJob): Promise<void> {
    // Seal the complete owner batch before member callbacks run; avoid recursive
    // JS stacks when each dying member owns another independent job.
    await Promise.resolve()
    if (this.table.job(job.id) === job) this.host.killJob(job.id)
    let complete!: () => void, failed!: (error: unknown) => void
    const done = new Promise<void>((resolve, reject) => {
      complete = resolve
      failed = reject
    })
    const ready = () => {
      let retired: boolean
      try {
        retired = job.pendingMembers === 0 && this.jobRetired(job.id)
      } catch (error) {
        failed(error)
        return
      }
      if (retired) complete()
    }
    let listeners = this.jobListeners.get(job.id)
    if (!listeners) this.jobListeners.set(job.id, (listeners = new Set()))
    listeners.add(ready)
    const retired = (id: number) => {
      if (id === job.id) ready()
    }
    this.retireListeners.add(retired)
    ready()
    try {
      await done
    } finally {
      listeners.delete(ready)
      this.retireListeners.delete(retired)
    }
    // The captured job cannot be reopened or reused. An authorized consuming wait may
    // already have retired it while its separately captured physical stop was pending.
    if (this.table.job(job.id) === job) this.host.reapJob(owner, job.id)
  }
}
