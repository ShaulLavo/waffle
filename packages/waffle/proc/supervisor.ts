import { omittedOr } from "../core/control/omitted.js"
import { admitProcessObservation } from "./observation.js"
import { wakeDirectory, type DirectoryHandle } from "./directory.js"
import {
  canProbeJobTarget,
  canProbeTarget,
  canSignalJobTarget,
  canSignalLogicalProcess,
  canSignalTarget,
  canWaitJobTarget,
  isLiveDirectoryJob,
  isLiveDirectoryRecord,
} from "./supervisor/authorization.js"
import type { SpawnFinalization } from "./supervisor/spawn-finalizer.js"
import { isInt32Array, isSharedArrayBuffer } from "./intrinsics/host.js"
import { ExecutableFormatError, startFailure, startFailureErrno } from "./start-failure.js"
import { ProcessRetirement } from "./supervisor/retirement.js"
import { controlLoad } from "./control.js"
import {
  checkedSignalNumber,
  createSignalState,
  registerLocalSignalScope,
  registerSupervisorFatalPruner,
  terminateSignal,
} from "./signals.js"
import { DescriptorTable } from "../core/descriptors.js"
import {
  ExecutableLeaseHolder,
  ExecutionKind,
  type ExecutableLeaseHandle,
  type ResolvedExecutable,
} from "./registry.js"
import {
  createSupervisorExecAccess,
  type SupervisorExecAccess,
  type SupervisorExecAccessOptions,
} from "./supervisor/access.js"
import {
  admitPresetRecordInto,
  adoptSharedJob,
  allocateRecordSignals,
  buildRootRecord,
  checkAdmittedIdentity,
  claimSupervisorDefaultSignal,
  commitStandaloneExecSignals,
  disposeSupervisorTable,
  isMissingRecordError,
  prepareReservedControls,
  recordSupervisorSignal,
  resolveJobOf,
  resolveSpawnCommandPrograms,
  snapshot,
  type RootProcessOptions,
  type SupervisorOptions,
} from "./supervisor/helpers.js"
import {
  ImagePhase,
  ProcessTable,
  type ProcessJob,
  type ProcessRecord,
  type ProcessImage,
  type ProcessReplacement,
  type ExecCaller,
  ReplacementPhase,
  createProcessImage,
  retainReplacementCleanup,
} from "./table.js"
import {
  OutcomeCell,
  claimWaitEvent,
  hasWaitContEvent,
  hasWaitStopEvent,
  outcomeWord,
  readOutcome,
  markStarted,
  startStatus,
  readStartDiagnostic,
} from "./outcome.js"
import {
  FIRST_IMAGE_GENERATION,
  ProcessExitKind,
  ProcessErrno,
  ProcessError,
  Signal,
  checkedKillSignal,
  checkedJobLifetime,
  checkedWaitFlags,
  inheritedCgroup,
  checkedCgroup,
  ownCgroup,
  checkedProcessCwd,
  ROOT_PROCESS_CWD,
  checkedProcessKind,
  snapshotLogicalProcessIdentity,
  type AdmittedSpawnReservation,
  JobLifetime,
  type ChildExitEvent,
  type ProcessLifecycle,
  type ProcessExit,
  type ProcessWaitResult,
  type ProcessHandle,
  type SpawnRequest,
  type ExecRequest,
  type SharedJobIdentity,
  type WaitIdResult,
  ObservationSourceKind,
} from "./types.js"
import { waitIdSupervisor } from "./abi/waitid.js"
import { NodeKinds } from "../core/node-kinds.js"

export type { RootProcessOptions, SupervisorOptions }

/** Responsive control plane. launch must hand execution to a worker, never run a guest inline. */
export class ProcessSupervisor {
  readonly table: ProcessTable
  private readonly options: SupervisorOptions
  private readonly jobReadiness = new Set<(job: number) => boolean>()
  private readonly jobReapListeners = new Set<(job: number) => void>()
  private readonly childAccess = new Set<(pid: number, consume: boolean) => boolean>()
  private readonly jobReapClaims = new Set<(job: number) => boolean>()
  private readonly retirement: ProcessRetirement
  private readonly accesses: SupervisorExecAccess
  private disposed = false
  constructor(options: SupervisorOptions) {
    this.options = options
    this.table = options.table ?? new ProcessTable()
    this.accesses = createSupervisorExecAccess({
      table: this.table,
      registry: options.registry,
      commandPrograms: options.commandPrograms,
      accessOwner: (pid) => this.accessOwner(pid),
      registerImageRevocation: (record, image, hook) =>
        this.registerImageRevocation(record, image, hook),
    })
    this.retirement = new ProcessRetirement(this.table, options, {
      disposed: () => this.disposed,
      recordKill: (record) => this.recordSignal(record, Signal.SIGKILL),
      releaseImage: (record, onError) => {
        if (record.replacement && record.replacement.state.phase !== ReplacementPhase.DONE) {
          this.safely(() => record.replacement!.releaseLease(), onError)
        }
        this.revokeImage(record.image, (error) => {
          record.revocationFailure ??= { error }
        })
        this.disposeDescriptors(record.image.descriptors, onError)
      },
      jobIsEmpty: (job) => this.jobIsEmpty(job, true),
      killJob: (job) => this.killJob(job, Signal.SIGKILL),
      reapJob: (owner, job) => this.reapJob(owner, job),
      safely: (operation) => this.safely(operation),
      report: (error) => this.report(error),
    })
    registerSupervisorFatalPruner(this, () => this.retirement.pruneFatalLogicalSignals())
    registerLocalSignalScope(this, (pid) => {
      const record = this.table.get(pid)
      return record ? this.retirement.isLocalSignalScope(record) : false
    })
  }
  get(pid: number): ProcessRecord | undefined {
    return this.table.get(pid)
  }
  job(id: number) {
    return this.table.job(id)
  }
  jobOf(pid: number): number {
    return resolveJobOf(this.table, pid)
  }
  registerOwnedJobCleanup(
    cleanup: (pid: number, result: ProcessExit) => void | Promise<void>,
  ): () => void {
    return this.retirement.registerOwnedJobCleanup(cleanup)
  }
  onJobRetirement(listener: (job: number) => void): () => void {
    return this.retirement.onJobRetirement(listener)
  }
  /** True while `pid` has an in-flight retirement fence or physical stop owned by `ProcessRetirement`. */
  hasPendingRetirement(pid: number): boolean {
    return this.retirement.hasPendingRetirement(pid)
  }
  /** Page-owner shutdown hook. The caller has already fenced every consumer's filesystem
   * and adapter work. Start physical stops without waiting for parent result publication. */
  retireFencedProcesses(): Promise<void> {
    if (!this.disposed) throw new ProcessError(ProcessErrno.INVAL, "process service is still live")
    return this.retirement.retireFencedProcesses()
  }
  jobCleanupReady(callerPid: number, jobId: number): boolean {
    this.accessOwner(callerPid)
    const job = this.requireWaitJob(callerPid, jobId)
    if (this.table.get(callerPid)?.job === jobId)
      throw new ProcessError(ProcessErrno.INVAL, "cannot cleanup-wait the caller's job")
    const retired = this.jobRetired(jobId)
    return this.jobIsEmpty(job) && retired
  }
  jobRetired(jobId: number): boolean {
    return this.retirement.jobRetired(jobId)
  }
  /** A guest wait can consume its job while its physical stops remain in this owner. */
  rootConsumersRetired(rootPid: number): boolean {
    return this.retirement.rootConsumersRetired(rootPid)
  }

  cwd(pid: number): string {
    return this.accessOwner(pid).image.cwd
  }
  private accessOwner(pid: number): ProcessRecord {
    const record = this.table.get(pid)
    if (this.disposed || !record || record.revoked || readOutcome(record.outcome))
      throw new ProcessError(ProcessErrno.SRCH, "querying process has exited")
    return record
  }
  execAccess(
    pid: number,
    path: string,
    cwd = "",
    options?: SupervisorExecAccessOptions,
  ): Promise<number> {
    return this.accesses.check(pid, path, cwd, options)
  }
  execAccessSync(pid: number, path: string, cwd = ""): number {
    return this.accesses.checkSync(pid, path, cwd)
  }
  private requireLiveCaller(callerPid: number): ProcessRecord {
    const caller = this.table.require(callerPid)
    if (this.disposed || caller.result !== null || caller.revoked || readOutcome(caller.outcome))
      throw new ProcessError(ProcessErrno.SRCH, "process has exited")
    return caller
  }
  /** Guest adapters may signal themselves and descendants, never a sibling or ancestor. */
  canSignal(callerPid: number, pid: number): boolean {
    return canSignalTarget(this.table, this.requireLiveCaller(callerPid), callerPid, pid)
  }
  /** Signal 0 execution-handle probe: authoritative shared directory for directory-backed targets. */
  canProbe(callerPid: number, pid: number): boolean {
    return canProbeTarget(this.table, this.requireLiveCaller(callerPid), callerPid, pid)
  }
  /** Probe a logical process PID P across live and uncollected zombie members. */
  canSignalProcess(callerPid: number, processId: number): boolean {
    return canSignalLogicalProcess(
      this.table,
      this.requireLiveCaller(callerPid),
      callerPid,
      processId,
    )
  }
  canSignalJob(callerPid: number, jobId: number): boolean {
    return canSignalJobTarget(this.table, this.requireLiveCaller(callerPid), callerPid, jobId)
  }
  /** Signal 0 job probe: authoritative shared directory for directory-backed jobs. */
  canProbeJob(callerPid: number, jobId: number): boolean {
    return canProbeJobTarget(this.table, this.requireLiveCaller(callerPid), callerPid, jobId)
  }
  /** A job is controlled by its owner and every live or retained ancestor of that owner. */
  canWaitJob(callerPid: number, jobId: number): boolean {
    return canWaitJobTarget(this.table, callerPid, jobId)
  }
  private requireWaitJob(callerPid: number, jobId: number) {
    const job = this.table.job(jobId)
    if (!job)
      throw new ProcessError(
        this.table.wasJob(jobId) ? ProcessErrno.CHILD : ProcessErrno.SRCH,
        `unknown or reaped job ${jobId}`,
      )
    if (!this.canWaitJob(callerPid, jobId))
      throw new ProcessError(63, `job ${jobId} is outside the caller's owner chain`)
    return job
  }
  private jobIsEmpty(job: ProcessJob, internal = false): boolean {
    try {
      if (
        !Array.from(this.jobReadiness).every((check) => check(job.id)) ||
        job.pendingMembers !== 0
      )
        return false
      return this.table.confirmJobOutcome(job.id) !== null
    } catch (error) {
      // A blocked worker can claim the shared job immediately after safe publication.
      // Public waiters see CHILD; internal wake/cleanup bookkeeping must not fail for it.
      if (
        internal &&
        error instanceof ProcessError &&
        (error.errno === ProcessErrno.CHILD || error.errno === ProcessErrno.SRCH)
      )
        return false
      throw error
    }
  }
  /** Controller adapters include accepted reservations not yet admitted to the local table. */
  registerJobReadiness(check: (job: number) => boolean): () => void {
    this.jobReadiness.add(check)
    return () => {
      this.jobReadiness.delete(check)
    }
  }
  /** A shared controller atomically claims consumption before any local records are removed. */
  registerJobReapClaim(claim: (job: number) => boolean): () => void {
    this.jobReapClaims.add(claim)
    return () => {
      this.jobReapClaims.delete(claim)
    }
  }
  /** Shared adapters observe retained child authority or atomically claim its collection. */
  registerChildAccess(check: (pid: number, consume: boolean) => boolean): () => void {
    this.childAccess.add(check)
    return () => {
      this.childAccess.delete(check)
    }
  }
  onJobReap(listener: (job: number) => void): () => void {
    this.jobReapListeners.add(listener)
    return () => {
      this.jobReapListeners.delete(listener)
    }
  }
  jobEmpty(callerPid: number, jobId: number): boolean {
    const job = this.requireWaitJob(callerPid, jobId)
    return this.jobIsEmpty(job)
  }
  registerJobWake(callerPid: number, jobId: number, wake: Int32Array): () => void {
    if (!isInt32Array(wake) || !isSharedArrayBuffer(wake.buffer) || wake.length !== 1)
      throw new TypeError("job wake must be one shared int32")
    this.requireWaitJob(callerPid, jobId)
    return this.retirement.registerJobWake(jobId, wake)
  }
  registerJobCleanupWake(callerPid: number, jobId: number, wake: Int32Array): () => void {
    if (!isInt32Array(wake) || !isSharedArrayBuffer(wake.buffer) || wake.length !== 1)
      throw new TypeError("cleanup wake must be one shared int32")
    this.requireWaitJob(callerPid, jobId)
    return this.retirement.registerCleanupWake(jobId, wake)
  }
  createRoot(options: RootProcessOptions = {}): number {
    if (this.disposed) throw new ProcessError(ProcessErrno.SRCH, "supervisor is disposed")
    this.options.assertProgramsCoherent?.()
    if (
      options.job !== undefined &&
      this.table.job(options.job)?.jobLifetime === JobLifetime.CALLER_FATAL
    )
      throw new ProcessError(ProcessErrno.NOTSUP, "external roots cannot join caller-fatal jobs")
    const cwd = checkedProcessCwd(omittedOr(options.cwd, ROOT_PROCESS_CWD))
    const pid = options.pid ?? this.table.identities.pid()
    this.table.checkPid(pid, options.outcome)
    const { interrupt, requestedSignal, jobStop, jobStopAck } = allocateRecordSignals(options),
      outcome = outcomeWord(options.outcome),
      signalState = createSignalState(options.signalState)
    const observation = admitProcessObservation(pid, outcome, options.observation)
    // Explicit root ids may share an existing job, as with an externally reserved guest root.
    const job =
      options.job !== undefined && this.table.job(options.job)
        ? this.table.job(options.job)!
        : this.table.createJob(
            pid,
            options.foreground ?? true,
            options.job,
            options.outcome instanceof OutcomeCell
              ? {
                  ownerPid: pid,
                  rootPid: pid,
                  leaderPid: pid,
                  outcome: options.outcome,
                  foreground: options.foreground ?? true,
                }
              : undefined,
            JobLifetime.INDEPENDENT,
            pid,
          )
    this.table.insert(
      buildRootRecord(
        pid,
        job.id,
        cwd,
        options,
        { interrupt, requestedSignal, signalState, jobStop, jobStopAck, outcome },
        observation,
      ),
      options.outcome instanceof OutcomeCell,
    )
    this.retirement.trackConsumer(this.table.require(pid))
    this.retirement.clearLogicalFatal(pid)
    return pid
  }
  /** Controller-only adoption of a spawn its owner admitted and published as a directory row.
   * The owner already checked the parent, staged the child's descriptors, resolved its job and
   * initialized its signal cells, which may already hold a delivery: adoption takes them
   * unchanged. A preclaimed child outcome still prevents launch, and `start` re-checks the
   * program latch before it launches.
   */
  reserveAdmittedSpawn(
    parentPid: number,
    spec: SpawnRequest,
    reservation: AdmittedSpawnReservation,
    jobIdentity: SharedJobIdentity,
    finalization: SpawnFinalization,
  ): number {
    const preparedLease = new ExecutableLeaseHolder(finalization.preparedExecutable?.lease)
    try {
      return this.adoptSpawn(parentPid, spec, reservation, jobIdentity, finalization, preparedLease)
    } finally {
      preparedLease.release()
    }
  }
  /** Adopt an already-settled directory row (preset-outcome / no-lifetime fallback) with zero Worker. */
  admitPresetRecord(handle: DirectoryHandle) {
    if (this.disposed) throw new ProcessError(ProcessErrno.SRCH, "supervisor is disposed")
    return admitPresetRecordInto(this.table, handle)
  }
  finalizePresetRecord(record: ProcessRecord, result: ProcessExit, autoReaped = false): void {
    this.retirement.publishPresetExit(record, result, autoReaped)
  }
  completeDisposedNoWorkerRetirement(pid: number): void {
    this.retirement.completeDisposedNoWorkerRetirement(pid)
  }
  private adoptSpawn(
    parentPid: number,
    spec: SpawnRequest,
    reservation: AdmittedSpawnReservation,
    jobIdentity: SharedJobIdentity,
    finalization: SpawnFinalization,
    preparedLease: ExecutableLeaseHolder,
  ): number {
    if (this.disposed) throw new ProcessError(ProcessErrno.SRCH, "supervisor is disposed")
    const selector = spec.job
    const requestedLifetime = spec.jobLifetime
    const jobLifetime = checkedJobLifetime(selector, requestedLifetime)
    const processKind = checkedProcessKind(spec.processKind)
    const processIdentity = checkAdmittedIdentity(parentPid, spec, reservation)
    // Accepted transfers keep their captured ancestry after their creator is collected.
    const parent = this.table.get(parentPid)
    if (!Number.isInteger(selector) || selector < -1)
      throw new ProcessError(ProcessErrno.INVAL, "invalid job selection")
    const request = snapshot(
      { ...spec, processKind },
      { job: selector, jobLifetime: requestedLifetime },
    )
    const { interrupt, requestedSignal, jobStop, jobStopAck, outcome, signalState } =
      prepareReservedControls(reservation)
    // Accepted transfers whose parent was collected keep the cgroup their sender resolved.
    const cgroup = parent
      ? inheritedCgroup(parent.cgroup, spec, processKind)
      : checkedCgroup(ownCgroup(spec))
    const pid = reservation.pid
    this.table.checkPid(pid, reservation.outcome)
    const observation = admitProcessObservation(pid, outcome, reservation.observation)
    const { job, createdJob } = adoptSharedJob(
      this.table,
      parentPid,
      reservation.job,
      reservation.rootPid,
      reservation.controlParent,
      selector === 0,
      jobLifetime,
      jobIdentity,
    )
    try {
      const image = createProcessImage(
        FIRST_IMAGE_GENERATION,
        request.cwd,
        new DescriptorTable(),
        request,
      )
      if (finalization.forkExec) image.forkExec = true
      if (finalization.preparedExecutable)
        image.preparedExecutable = finalization.preparedExecutable
      const commandPrograms = resolveSpawnCommandPrograms(
        parent,
        parentPid,
        reservation.rootPid,
        request,
        this.options.commandPrograms,
      )
      this.table.insert(
        {
          pid,
          parentPid,
          processKind,
          processIdentity,
          job,
          cgroup,
          ...(commandPrograms === undefined ? {} : { commandPrograms }),
          image,
          controlParent: reservation.controlParent,
          rootPid: reservation.rootPid,
          interrupt,
          requestedSignal,
          signalState,
          jobStop,
          jobStopAck,
          outcome,
          state: "reserved",
          result: null,
          jobSafe: false,
          signal: 0,
          observation,
          nativeReturn: reservation.nativeReturn,
          finalizer: finalization.finalizer,
          confirmDirect: finalization.confirmDirect,
          revoked: false,
          revocations: new Set(),
          waiters: new Set(),
        },
        true,
      )
      // Table now owns `image.preparedExecutable` (and its lease) through launch or revokeImage.
      preparedLease.take()
      const inserted = this.table.require(pid)
      this.retirement.trackConsumer(inserted)
      if (processKind === "process") this.retirement.clearLogicalFatal(processIdentity.pid)
      else {
        const fatal = this.retirement.fatalLogicalSignal(processIdentity.pid)
        if (fatal !== undefined) terminateSignal(inserted, fatal)
      }
    } catch (error) {
      if (createdJob) this.table.removeEmptyJob(job)
      throw error
    }
    return pid
  }
  /** Idempotent: a reservation's starter and the asynchronous activation stub may both request start. */
  start(pid: number): Promise<void> {
    const record = this.table.get(pid)
    if (!record || record.image.request === null) return Promise.resolve()
    if (record.image.starting) return record.image.starting
    if (record.result || record.revoked) return Promise.resolve()
    const settled = readOutcome(record.outcome)
    if (settled) {
      this.retirement.finish(pid, settled)
      return Promise.resolve()
    }
    if (record.processKind === "thread") {
      const fatal = this.retirement.fatalLogicalSignal(record.processIdentity.pid)
      if (fatal !== undefined) {
        terminateSignal(record, fatal)
        this.retirement.finish(
          pid,
          readOutcome(record.outcome) ?? { kind: ProcessExitKind.SIGNALED, code: fatal },
        )
        return Promise.resolve()
      }
    }
    try {
      this.options.assertProgramsCoherent?.()
    } catch (error) {
      this.failStart(pid, error)
      return Promise.resolve()
    }
    record.state = "starting"
    record.image.starting = this.launch(record)
    return record.image.starting
  }
  private async launch(record: ProcessRecord): Promise<void> {
    const image = record.image
    const prepared = image.preparedExecutable
    image.preparedExecutable = undefined
    let leaseHolder = new ExecutableLeaseHolder(prepared?.lease)
    const abort = new AbortController()
    const stopAbort = this.registerImageRevocation(record, image, () => {
      abort.abort(
        new ProcessError(ProcessErrno.SRCH, "process exited before executable admission completed"),
      )
    })
    try {
      this.options.assertProgramsCoherent?.()
      if (image.forkExec && !prepared) {
        throw new ProcessError(
          ProcessErrno.SRCH,
          "committed fork-exec receipt is missing its prepared executable",
        )
      }
      const executable =
        prepared ??
        (await this.options.registry.resolve(
          image.request!.executable,
          image.request!.unresolvedCwd ? null : image.request!.cwd,
          () => {
            this.options.assertProgramsCoherent?.()
            if (record.result || record.revoked || readOutcome(record.outcome))
              throw new Error("process exited before executable admission completed")
          },
          image.request!.argv,
          record.commandPrograms ?? this.options.commandPrograms?.(record.rootPid),
          image.request!.searchPath,
          image.request!.cwdContext,
          { signal: abort.signal },
        ))
      if (!prepared && executable.lease) leaseHolder = new ExecutableLeaseHolder(executable.lease)
      if (record.result || record.revoked || !this.imageActive(record, image)) return
      const settled = readOutcome(record.outcome)
      if (settled) {
        this.retirement.finish(record.pid, settled)
        return
      }
      this.options.assertProgramsCoherent?.()
      image.executableLease = leaseHolder.take()
      await this.launchResolved(record, image, executable)
    } catch (error) {
      if (this.imageActive(record, image)) this.imageFailure(record, image, error)
    } finally {
      stopAbort()
      leaseHolder.release()
    }
  }
  private async launchResolved(
    record: ProcessRecord,
    image: ProcessImage,
    executable: ResolvedExecutable,
  ): Promise<void> {
    try {
      const context = this.imageLifecycle(record, image, executable)
      this.options.imageResolved?.(
        record.pid,
        image.generation,
        context.request.argv,
        executable.lease?.path,
      )
      let acquired!: () => void
      image.acquiring = new Promise<void>((resolve) => {
        acquired = resolve
      })
      try {
        image.handle = await this.launchExecutable(context, executable)
      } finally {
        image.acquiring = undefined
        acquired()
      }
      if (record.result) this.retirement.stopHandle(record)
      else if (!record.revoked) record.state = "running"
    } catch (error) {
      if (image.nativeAcquisition.kind === "invoked" && !image.handle)
        image.nativeAcquisition = { kind: "failed", error }
      if (!this.imageActive(record, image)) return
      if (image.generation === FIRST_IMAGE_GENERATION)
        return this.imageFailure(record, image, error)
      // A launcher refused to acquire the successor. Errors from a running program
      // still arrive through its ProcessContext and follow the normal image path.
      this.options.replacementFailed?.(record.pid, error)
      this.defaultSignal(record.pid, Signal.SIGKILL)
    }
  }
  private imageLifecycle(
    record: ProcessRecord,
    image: ProcessImage,
    executable: ResolvedExecutable,
  ): ProcessLifecycle {
    if (record.observation.kind === ObservationSourceKind.DIRECTORY_PRESET)
      throw new TypeError("preset-outcome record cannot launch an image")
    return {
      generation: image.generation,
      pid: record.pid,
      parentPid: record.parentPid,
      processIdentity: snapshotLogicalProcessIdentity(record.processIdentity),
      job: record.job,
      cgroup: record.cgroup,
      request:
        executable.argv === undefined
          ? image.request!
          : { ...image.request!, argv: executable.argv.slice() },
      descriptors: image.descriptors,
      interrupt: record.interrupt,
      requestedSignal: record.requestedSignal,
      signalState: record.signalState,
      outcome: record.outcome,
      observation: record.observation,
      started: () =>
        image.phase === ImagePhase.CURRENT &&
        this.imageActive(record, image) &&
        this.started(record.pid),
      exit: (code) => {
        if (image.phase === ImagePhase.CURRENT && this.imageActive(record, image))
          this.exit(record.pid, code)
      },
      fail: (error) => this.failImage(record, image, error),
      startFailed: (error) => {
        if (this.imageActive(record, image)) this.imageFailure(record, image, error)
      },
      defaultSignal: (signal) => {
        if (this.imageActive(record, image)) this.defaultSignal(record.pid, signal)
      },
      registerRevocation: (hook) => this.registerImageRevocation(record, image, hook),
    }
  }
  private imageFailure(record: ProcessRecord, image: ProcessImage, error: unknown): void {
    if (image.generation === 1 && image.phase === ImagePhase.CURRENT)
      this.failStart(record.pid, error)
    else this.failImage(record, image, error)
  }
  private failImage(record: ProcessRecord, image: ProcessImage, error: unknown): void {
    if (!this.imageActive(record, image) || record.revoked) return
    const selected = readOutcome(record.outcome)
    if (selected?.kind === ProcessExitKind.SIGNALED) {
      this.retirement.finish(record.pid, selected)
      return
    }
    if (image.phase === ImagePhase.RETIRING) {
      this.options.replacementFailed?.(record.pid, error)
      this.defaultSignal(record.pid, Signal.SIGKILL)
      return
    }
    if (image.generation > FIRST_IMAGE_GENERATION)
      this.options.replacementFailed?.(record.pid, error)
    this.retirement.finish(record.pid, { kind: ProcessExitKind.EXITED, code: 126 }, undefined, true)
  }
  /**
   * Reserve the replacement of `pid`'s current image for one exec, before its staging first
   * waits. Another exec of the process is refused until this one rolls back or begins, so the
   * staged holds have a single cleanup owner. Until then they are not a replacement retirement
   * could cancel: a retirement joins `settled` after the source's physical stop instead.
   * Returns the release for a staging that did not begin.
   */
  stageReplacement(pid: number, settled: Promise<void>): () => void {
    const record = this.accessOwner(pid)
    if (record.staging || record.replacement)
      throw new ProcessError(ProcessErrno.NOTSUP, "process image is already being replaced")
    const image = (record.staging = record.image)
    retainReplacementCleanup(record, settled)
    return () => {
      if (record.staging === image) record.staging = undefined
    }
  }
  beginReplacement(
    pid: number,
    staged: {
      caller?: ExecCaller
      request: ExecRequest
      populate(): Promise<string | null | undefined>
      descriptors: DescriptorTable
      complete(result: number, error?: unknown): void
      publish?(): void | Promise<void>
      install(): void
      discard(descriptors: DescriptorTable): void | Promise<void>
    },
  ): ProcessReplacement {
    this.options.assertProgramsCoherent?.()
    const record = this.accessOwner(pid)
    if (record.processKind === "thread" || this.retirement.hasProcessSibling(pid))
      throw new ProcessError(ProcessErrno.NOTSUP, "exec requires a sole process leader")
    if (!this.options.stopImage || record.image.phase !== ImagePhase.CURRENT || record.replacement)
      throw new ProcessError(ProcessErrno.NOTSUP, "process image cannot be replaced")
    // Only the exec that reserved this exact image hands its staged holds to a replacement.
    if (record.staging !== record.image)
      throw new ProcessError(ProcessErrno.SRCH, "exec staging is not for the current image")
    record.staging = undefined
    const image = record.image
    let discarded: Promise<void> | undefined
    let population: Promise<string | null | undefined> | undefined
    let publication: Promise<void> | undefined
    let transferred = false
    const abort = new AbortController()
    let replacementLease: ExecutableLeaseHandle | undefined
    const releaseReplacementLease = () => {
      abort.abort(new ProcessError(ProcessErrno.SRCH, "replacement cancelled"))
      const held = replacementLease
      replacementLease = undefined
      held?.release()
    }
    const discardReservedImage = async () => {
      // Resolution reports the snapshot failure. Cancellation still joins it before cleanup.
      await (publication ?? population)?.catch(() => {})
      try {
        await replacement.releaseImage?.()
      } finally {
        await staged.discard(staged.descriptors)
      }
    }
    const replacement: ProcessReplacement = {
      image,
      request: snapshot({ ...staged.request, job: record.job }, { job: record.job }),
      descriptors: staged.descriptors,
      populate: () => (population ??= staged.populate()),
      publish: () => (publication ??= Promise.resolve(staged.publish?.())),
      state: { phase: ReplacementPhase.RESOLVING },
      caller: staged.caller,
      install: (successor) => {
        if (!this.replacementActive(record, replacement)) return false
        staged.install()
        successor.executableLease = replacementLease
        replacementLease = undefined
        record.image = successor
        transferred = true
        return true
      },
      discard: () => {
        if (transferred) return Promise.resolve()
        return (discarded ??= discardReservedImage())
      },
      releaseLease: releaseReplacementLease,
      cancel: async (error = new ProcessError(ProcessErrno.SRCH, "replacement cancelled")) => {
        if (replacement.state.phase === ReplacementPhase.DONE) return
        if (replacement.state.phase === ReplacementPhase.CANCELLED) return replacement.discard()
        releaseReplacementLease()
        const refused =
          replacement.state.phase === ReplacementPhase.RESOLVING &&
          !record.revoked &&
          !replacement.admission?.sealed()
        if (refused) replacement.admission?.rollback()
        replacement.state = { phase: ReplacementPhase.CANCELLED }
        const discarding = replacement.discard()
        // A discard that fails while the source lives stays owed to the source's retirement.
        retainReplacementCleanup(record, discarding)
        try {
          await discarding
        } finally {
          if (refused)
            staged.complete(
              -(error instanceof ProcessError
                ? error.errno
                : startFailureErrno(startFailure(error).error)),
              error,
            )
          if (record.replacement === replacement) record.replacement = undefined
        }
      },
    }
    record.replacement = replacement
    void this.resolveReplacement(record, replacement, abort.signal, (lease) => {
      if (
        replacement.state.phase === ReplacementPhase.CANCELLED ||
        !this.replacementActive(record, replacement)
      ) {
        lease?.release()
        return
      }
      replacementLease = lease
    }).catch((error) => this.report(error))
    return replacement
  }
  private replacementActive(record: ProcessRecord, replacement: ProcessReplacement): boolean {
    return (
      !this.disposed &&
      this.imageActive(record, replacement.image) &&
      !record.revoked &&
      !readOutcome(record.outcome) &&
      record.replacement === replacement &&
      replacement.state.phase !== ReplacementPhase.CANCELLED
    )
  }
  private async resolveReplacement(
    record: ProcessRecord,
    replacement: ProcessReplacement,
    abortSignal: AbortSignal,
    adoptLease: (lease: ExecutableLeaseHandle | undefined) => void,
  ): Promise<void> {
    const active = () => {
      if (!this.replacementActive(record, replacement))
        throw new ProcessError(ProcessErrno.SRCH, "process exited during replacement")
    }
    try {
      active()
      const resolved = await this.options.registry.resolve(
        replacement.request.executable,
        replacement.request.unresolvedCwd ? null : replacement.request.cwd,
        active,
        replacement.request.argv,
        record.commandPrograms ?? this.options.commandPrograms?.(record.rootPid),
        undefined,
        replacement.request.cwdContext,
        { signal: abortSignal },
      )
      adoptLease(resolved.lease)
      active()
      if (record.processKind === "thread")
        throw new ProcessError(ProcessErrno.NOTSUP, "exec requires a sole process leader")
      replacement.releaseImage = this.options.reserveReplacement?.(
        record.pid,
        replacement.request.executable,
        resolved,
      )
      const admission = this.options.commitReplacement?.(
        record.pid,
        replacement.image.generation,
        resolved,
        replacement.caller,
      )
      replacement.admission = admission
      if (this.retirement.hasProcessSibling(record.pid))
        throw new ProcessError(ProcessErrno.NOTSUP, "exec requires a sole process leader")
      await admission?.seal()
      active()
      replacement.state = { phase: ReplacementPhase.COMMITTED }
      replacement.admission = undefined
      replacement.image.phase = ImagePhase.RETIRING
      await admission?.stopSiblings()
      active()
      const cwd = await replacement.populate()
      active()
      if (cwd !== undefined) {
        replacement.request = {
          ...replacement.request,
          cwd: cwd ?? replacement.request.cwd,
          unresolvedCwd: cwd === null,
        }
      }
      await this.stopReplacementImage(record, replacement, abortSignal)
      active()
      const guest = resolved.kind === "module" && resolved.execution?.kind !== ExecutionKind.HOST
      const signal = this.options.commitExec
        ? await this.options.commitExec(record.pid, replacement.image.generation, guest)
        : commitStandaloneExecSignals(record)
      if (signal) this.defaultSignal(record.pid, signal)
      active()
      await replacement.publish()
      active()
      await this.launchReplacement(record, replacement, resolved)
    } catch (error) {
      // A lost acknowledgement can hide a successful seal. Never reopen that epoch or
      // return a recoverable error once the owner has taken it.
      if (
        !record.revoked &&
        !readOutcome(record.outcome) &&
        (replacement.state.phase === ReplacementPhase.COMMITTED || replacement.admission?.sealed())
      ) {
        this.recordKill(record)
        this.options.replacementFailed?.(record.pid, error)
      }
      try {
        await replacement.cancel(error)
      } finally {
        this.adoptReplacementOutcome(record)
      }
    }
  }

  private adoptReplacementOutcome(record: ProcessRecord): void {
    if (record.revoked || this.table.get(record.pid) !== record) return
    const selected = readOutcome(record.outcome)
    if (selected) this.retirement.finish(record.pid, selected)
  }

  private async launchReplacement(
    record: ProcessRecord,
    replacement: ProcessReplacement,
    resolved: ResolvedExecutable,
  ): Promise<void> {
    const image = replacement.image
    const successor = createProcessImage(
      image.generation + 1,
      replacement.request.cwd,
      replacement.descriptors,
      replacement.request,
    )
    if (!replacement.install(successor))
      throw new ProcessError(ProcessErrno.SRCH, "process exited before exec installation")
    image.phase = ImagePhase.RETIRED
    replacement.state = { phase: ReplacementPhase.DONE }
    record.replacement = undefined
    successor.starting = this.launchResolved(record, successor, resolved)
    try {
      await successor.starting
    } finally {
      await replacement.releaseImage?.()
    }
  }
  private stopReplacementImage(
    record: ProcessRecord,
    replacement: ProcessReplacement,
    abortSignal: AbortSignal,
  ): Promise<void> {
    const image = replacement.image
    if (image.stopping) return image.stopping
    const stop = async () => {
      this.revokeImage(image)
      if (this.options.commandPrograms?.(record.rootPid)) image.descriptors.dispose()
      else this.disposeDescriptors(image.descriptors)
      await this.options.stopImage!(record.pid, image.generation, abortSignal)
      // The image owner joins the exact accepted adapter handle as well as its native resources.
      image.handle = undefined
    }
    image.stopping = (image.acquiring ? image.acquiring.then(stop) : stop()).catch((error) => {
      image.phase = ImagePhase.FAILED
      throw error
    })
    return image.stopping
  }
  private imageActive(record: ProcessRecord, image: ProcessImage): boolean {
    const active =
      this.table.get(record.pid) === record &&
      record.image === image &&
      (image.phase === ImagePhase.CURRENT || image.phase === ImagePhase.RETIRING)
    if (!active) this.options.staleImage?.(record.pid, image.generation)
    return active
  }
  registerCurrentImageRevocation(pid: number, hook: () => void): () => void {
    const record = this.table.require(pid)
    return this.registerImageRevocation(record, record.image, hook)
  }
  private registerImageRevocation(
    record: ProcessRecord,
    image: ProcessImage,
    hook: () => void,
  ): () => void {
    if (!this.imageActive(record, image) || record.revoked) this.safely(hook)
    else image.revocations.add(hook)
    return () => {
      image.revocations.delete(hook)
    }
  }
  private revokeImage(image: ProcessImage, onError?: (error: unknown) => void): void {
    const hooks = Array.from(image.revocations)
    image.revocations.clear()
    for (const hook of hooks) this.safely(hook, onError)
    const prepared = image.preparedExecutable
    image.preparedExecutable = undefined
    if (prepared?.lease) this.safely(() => prepared.lease!.release(), onError)
    const lease = image.executableLease
    image.executableLease = undefined
    if (lease) this.safely(() => lease.release(), onError)
  }
  private launchExecutable(
    context: ProcessLifecycle,
    executable: ResolvedExecutable,
  ): ProcessHandle | Promise<ProcessHandle> {
    if (executable.kind === "command") {
      if (!this.options.launchCommand)
        throw new ExecutableFormatError("Host commands are unavailable in this supervisor")
      const record = this.table.require(context.pid)
      record.image.nativeAcquisition = { kind: "invoked" }
      record.finalizer?.markLive()
      return this.options.launchCommand({ ...context, command: executable })
    }
    const record = this.table.require(context.pid)
    record.image.nativeAcquisition = { kind: "invoked" }
    record.image.execution = executable.execution
    record.finalizer?.markLive()
    return this.options.launch({
      ...context,
      module: executable.module,
      adapter: executable.adapter,
      ...(executable.execution ? { execution: executable.execution } : {}),
      ...(executable.interpreter ? { interpreter: executable.interpreter } : {}),
      interruptible: executable.interruptible,
    })
  }
  /** Launch handles do not prove entry; the executing host calls this at its entry boundary. */
  started(pid: number): boolean {
    const record = this.table.require(pid)
    if (record.revoked || !markStarted(record.outcome)) return false
    record.state = "running"
    if (record.observation.kind === NodeKinds.DIRECTORY) wakeDirectory(record.observation.directory)
    this.retirement.notifyStart(pid)
    return true
  }
  startStatus(parentPid: number, pid: number): number {
    try {
      return startStatus(this.child(parentPid, pid).outcome)
    } catch (error) {
      if (
        error instanceof ProcessError &&
        (error.errno === ProcessErrno.SRCH || error.errno === ProcessErrno.CHILD)
      )
        throw new ProcessError(ProcessErrno.CHILD, "not a retained child process")
      throw error
    }
  }
  spawnDiagnostic(parentPid: number, pid: number): string | null {
    this.cwd(parentPid)
    try {
      return readStartDiagnostic(this.child(parentPid, pid).outcome)
    } catch (error) {
      if (error instanceof ProcessError && error.errno === ProcessErrno.SRCH)
        throw new ProcessError(ProcessErrno.CHILD, "not a retained child process")
      throw error
    }
  }
  registerChildStartWake(parentPid: number, pid: number, wake: Int32Array): () => void {
    if (!isInt32Array(wake) || !isSharedArrayBuffer(wake.buffer) || wake.length !== 1)
      throw new TypeError("startup wake must be one shared int32")
    this.child(parentPid, pid)
    return this.retirement.registerStartWake(pid, wake)
  }
  failStart(pid: number, error: unknown): void {
    this.retirement.finish(pid, startFailure(error), error)
  }
  exit(pid: number, code: number): void {
    if (!Number.isInteger(code))
      throw new ProcessError(ProcessErrno.INVAL, "exit code must be an integer")
    this.retirement.finish(pid, { kind: ProcessExitKind.EXITED, code })
  }
  /** Default signals terminate immediately; registered handlers receive shared pending delivery. */
  kill(pid: number, signal: number): void {
    const sig = checkedKillSignal(signal),
      record = this.table.require(pid)
    if (sig === 0) {
      if (!isLiveDirectoryRecord(record))
        throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`)
      return
    }
    if (record.result) return
    if (record.revoked) {
      if (!isLiveDirectoryRecord(record))
        throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`)
      return
    }
    if (
      sig !== Signal.SIGKILL &&
      record.outcome instanceof OutcomeCell &&
      this.options.deliverSignal
    )
      return this.options.deliverSignal(pid, sig)
    this.recordSignal(record, sig)
    if (record.signal === Signal.SIGKILL || readOutcome(record.outcome))
      this.retirement.finish(pid, { kind: ProcessExitKind.SIGNALED, code: Signal.SIGKILL })
  }
  /** Observe a request already published by the owner or guest. Never redeliver a
   * catchable interrupt the guest may have consumed before this host notification arrived.
   */
  observeSignal(pid: number, signal: number, onRevocationFailure?: (error: unknown) => void): void {
    checkedSignalNumber(signal)
    const record = this.table.require(pid)
    if (!record.result && !record.revoked) {
      const requested = controlLoad(record.requestedSignal, 0)
      if (requested === Signal.SIGKILL) this.recordKill(record)
      else if (record.signal !== Signal.SIGKILL && requested !== 0) record.signal = requested
      if (record.signal === Signal.SIGKILL || readOutcome(record.outcome))
        this.retirement.finish(pid, { kind: ProcessExitKind.SIGNALED, code: Signal.SIGKILL })
    }
    if (record.revocationFailure && onRevocationFailure)
      onRevocationFailure(record.revocationFailure.error)
  }
  private recordKill(record: ProcessRecord): void {
    this.recordSignal(record, Signal.SIGKILL)
  }
  private recordSignal(
    record: ProcessRecord,
    signal: number,
    localSignal = this.retirement.isLocalSignalScope(record),
  ): void {
    recordSupervisorSignal(record, signal, localSignal)
  }
  /** Explicit guest default action. A random trap after a handled signal is not a signal exit. */
  defaultSignal(pid: number, signal?: number): void {
    const record = this.table.get(pid)
    if (!record || record.result || record.revoked) return
    const winner = claimSupervisorDefaultSignal(
      record,
      signal,
      this.retirement.isLocalSignalScope(record),
    )
    if (winner) this.retirement.finish(pid, winner)
  }
  killJob(jobId: number, signal: number): void {
    const sig = checkedKillSignal(signal)
    const job = this.table.job(jobId)
    if (!job) throw new ProcessError(ProcessErrno.SRCH, `unknown job ${jobId}`)
    if (sig === 0) {
      if (!isLiveDirectoryJob(this.table, jobId))
        throw new ProcessError(ProcessErrno.SRCH, `unknown job ${jobId}`)
      return
    }
    // New background jobs are independent, even when their parent belongs to this job.
    const targets = Array.from(job.members, (pid) => this.table.require(pid))
    const directoryBacked =
      job.shared || targets.some((record) => record.outcome instanceof OutcomeCell)
    if (!this.disposed && directoryBacked && this.options.deliverJobSignal)
      return this.options.deliverJobSignal(jobId, sig)
    for (const record of targets) this.recordJobTarget(record, sig)
    for (const record of targets) this.finishJobTarget(record)
  }
  private recordJobTarget(record: ProcessRecord, signal: number): void {
    try {
      this.recordSignal(record, signal, false)
    } catch (error) {
      if (!isMissingRecordError(error)) throw error
    }
  }
  private finishJobTarget(record: ProcessRecord): void {
    try {
      if (
        this.table.get(record.pid) === record &&
        (record.signal === Signal.SIGKILL || readOutcome(record.outcome))
      ) {
        this.retirement.finish(record.pid, {
          kind: ProcessExitKind.SIGNALED,
          code: Signal.SIGKILL,
        })
      }
    } catch (error) {
      if (!isMissingRecordError(error)) throw error
    }
  }
  /** Observation for readiness polling; only wait/reap consumes a child. */
  childExited(parentPid: number, pid: number): boolean {
    return this.child(parentPid, pid).result !== null
  }
  childStopped(parentPid: number, pid: number): boolean {
    return hasWaitStopEvent(this.child(parentPid, pid).outcome)
  }
  childContinued(parentPid: number, pid: number): boolean {
    return hasWaitContEvent(this.child(parentPid, pid).outcome)
  }
  releaseStartStatus(parentPid: number, _pid: number): number {
    this.table.require(parentPid)
    return 0
  }
  registerWaitWake(parentPid: number, wake: Int32Array): () => void {
    this.table.require(parentPid)
    return this.onChildExit((event) => {
      if (event.parentPid !== parentPid) return
      Atomics.add(wake, 0, 1)
      Atomics.notify(wake, 0)
    })
  }
  waitid(parentPid: number, idtype: number, id: number, options: number): WaitIdResult | null {
    const parent = this.table.require(parentPid)
    return waitIdSupervisor(
      {
        records: Array.from(this.table.values()),
        parentRecord: parent,
        checkChildAccess: (pid) => {
          try {
            this.checkChildAccess(pid, false)
            return true
          } catch (error) {
            if (error instanceof ProcessError && error.errno === ProcessErrno.CHILD) return false
            throw error
          }
        },
        reap: (pid) => this.reap(parentPid, pid),
      },
      parentPid,
      idtype,
      id,
      options,
    )
  }
  wait(parentPid: number, pid: number): ProcessExit | null
  wait(parentPid: number, pid: number, flags: number): ProcessWaitResult | null
  wait(parentPid: number, pid: number, flags = 0): ProcessWaitResult | null {
    const checked = checkedWaitFlags(flags)
    const record = this.child(parentPid, pid)
    if (record.result) return this.reap(parentPid, pid)
    if (checked !== 0) return claimWaitEvent(record.outcome, checked)
    return null
  }
  /** Returns and reaps a completed job, retaining the leader's typed outcome even if it was reaped separately. */
  waitJob(parentPid: number, jobId: number): ProcessExit | null {
    const job = this.requireWaitJob(parentPid, jobId)
    if (!this.jobIsEmpty(job)) return null
    return this.reapJob(parentPid, jobId)
  }
  reapJob(parentPid: number, jobId: number): ProcessExit {
    const job = this.requireWaitJob(parentPid, jobId)
    if (!this.jobIsEmpty(job))
      throw new ProcessError(ProcessErrno.AGAIN, "job has not become empty")
    const result = job.leaderResult
    if (!result) throw new ProcessError(ProcessErrno.CHILD, "job leader has no final outcome")
    for (const claim of this.jobReapClaims) {
      if (!claim(jobId))
        throw new ProcessError(ProcessErrno.CHILD, "job was already reaped by another observer")
    }
    this.retireJobMetadata(jobId)
    return result
  }
  /** The shared consuming claim is authoritative even when its worker never posts a receipt. */
  reconcileCollectedJob(jobId: number): void {
    const job = this.table.job(jobId)
    if (job && job.pendingMembers === 0 && this.table.jobClaimed(jobId))
      this.retireJobMetadata(jobId)
  }
  private retireJobMetadata(jobId: number): void {
    const job = this.table.job(jobId)
    for (const record of Array.from(this.table.values()))
      if (record.job === jobId) this.table.remove(record.pid)
    this.table.removeJob(jobId)
    for (const listener of Array.from(this.jobReapListeners)) this.safely(() => listener(jobId))
    this.retirement.collectJob(jobId, job)
  }
  waitForExit(parentPid: number, pid: number): Promise<ProcessExit> {
    const record = this.child(parentPid, pid)
    if (record.result) return Promise.resolve(record.result)
    return new Promise((resolve) => record.waiters.add(resolve))
  }
  reap(parentPid: number, pid: number): ProcessExit {
    const record = this.child(parentPid, pid)
    if (!record.result) throw new ProcessError(ProcessErrno.AGAIN, "child has not exited")
    this.checkChildAccess(pid, true)
    this.table.remove(pid)
    return record.result
  }
  private child(parentPid: number, pid: number): ProcessRecord {
    const record = this.table.get(pid)
    if (!record || record.parentPid !== parentPid)
      throw new ProcessError(ProcessErrno.CHILD, `process ${pid} is not a child of ${parentPid}`)
    this.checkChildAccess(pid, false)
    return record
  }
  private checkChildAccess(pid: number, consume: boolean): void {
    for (const check of this.childAccess) {
      if (check(pid, consume)) continue
      this.table.remove(pid)
      throw new ProcessError(ProcessErrno.CHILD, "child was already collected")
    }
  }
  onChildExit(listener: (event: ChildExitEvent) => void): () => void {
    return this.retirement.onChildExit(listener)
  }
  onProcessQuiescent(listener: (event: ChildExitEvent) => void | Promise<void>): () => void {
    return this.retirement.onProcessQuiescent(listener)
  }
  /** Require `dependency` to fulfill before `pid`'s exit publishes to any observer. */
  registerProcessQuiescence(pid: number, dependency: Promise<void>): void {
    this.retirement.registerProcessQuiescence(pid, dependency)
  }
  registerRevocation(pid: number, hook: () => void): () => void {
    const record = this.table.get(pid)
    if (!record || record.revoked) this.safely(hook)
    else record.revocations.add(hook)
    return () => {
      record?.revocations.delete(hook)
    }
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.retirement.cancelStartupDrains()
    disposeSupervisorTable(
      this.table,
      (record) => this.recordKill(record),
      (pid) =>
        this.retirement.finish(pid, { kind: ProcessExitKind.SIGNALED, code: Signal.SIGKILL }),
      (error) => this.report(error),
    )
    this.retirement.clearLogicalListeners()
    this.jobReadiness.clear()
    this.jobReapListeners.clear()
    this.jobReapClaims.clear()
    this.childAccess.clear()
  }
  private disposeDescriptors(
    descriptors: DescriptorTable,
    onError?: (error: unknown) => void,
  ): void {
    // dispose drains every entry before reporting release errors. These errors are diagnostics,
    // not transient work: report once and continue to the explicit host quiescence fence.
    try {
      descriptors.dispose()
    } catch (error) {
      if (onError) onError(error)
      else this.report(error)
    }
  }
  private safely(operation: () => void, onError?: (error: unknown) => void): void {
    try {
      operation()
    } catch (error) {
      onError?.(error)
      this.report(error)
    }
  }
  private report(error: unknown): void {
    try {
      this.options.onError?.(error)
    } catch {
      /* diagnostics must not break teardown */
    }
  }
}
