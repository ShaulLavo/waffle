import { validateWorkerBindings } from "./filesystem-codec.js"
import { commandExecTransfer } from "./command-transfer.js"
import { captureNativeReturn } from "./observation.js"
import { EXEC_COMPLETION_BYTES, publishExecCompletion } from "./exec.js"
import { JobLifetimeWord } from "./directory/admission.js"
import { atomicsWaitAsync, isSharedArrayBuffer } from "./intrinsics/host.js"
import { rejectExecAccess } from "./exec-access.js"
import { startFailure, spawnError } from "./start-failure.js"
import { describeStartError } from "./start-diagnostic.ts"
import {
  collectDirectoryProcess,
  collectWaitedProcess,
  collectDirectoryJob,
  directoryJobIdentity,
  directoryProcesses,
  directoryGroups,
  directoryState,
  directoryWake,
  findDirectoryJob,
  isCollectedProcess,
  releaseDirectoryStampUnit,
  returnDirectoryProcess,
  settleDirectoryJobLifetimes,
  type DirectoryHandle,
  type DirectoryStampUnit,
} from "./directory.js"
import { SpawnFinalizerState, SpawnFinalizer } from "./supervisor/spawn-finalizer.js"
import { controlLoad, controlStore, controlCas } from "./control.js"
import { DescriptorTable, type Resource } from "../core/descriptors.js"
import { FilesystemError } from "../core/filesystem.js"
import type { ExecutableCwdContext } from "../vfs/types.js"
import { claimOutcome, readOutcome } from "./outcome.js"
import type { ExecCaller } from "./table.js"
import { epochAdmits } from "./directory/arbiter.js"
import {
  reportProcessAdmission,
  type ProcessAdmissionEvent,
  type ProcessAdmissionObserver,
} from "./admission.js"
import { pruneSupervisorFatalSignals, requestSignal } from "./signals.js"
import type { ResolvedExecutable } from "./registry.js"
import type { ProcessSupervisor } from "./supervisor.js"
import {
  ProcessErrno,
  ProcessError,
  checkedProcessCwd,
  type ProcessExit,
  type SpawnRequest,
} from "./types.js"
import {
  confirmWorkerProcessJob,
  installWorkerBindings,
  wakeWorkerProcess,
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerDescriptorCodec,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "./worker-client.js"
import {
  attemptEach,
  bindingHandle,
  closedError,
  collectUnlessCollected,
  combineCleanupErrors,
  confirmDisposedProcess,
  confirmRejectedDirectory,
  createBrokerAccesses,
  loadUnlessCollected,
  observeSharedOutcome,
  preselectedReason,
  sharedJobConsumed,
  sharedLifetimeState,
  throwFailures,
  type BrokerProcessBinding,
  type RejectedCleanup,
  type SpawnRefusal,
} from "./supervisor/worker-broker-helpers.js"
import { NodeKinds } from "../core/node-kinds.js"
import { ProcOperation } from "./owner/proc-operation.js"
import { requestedImage, type ImageRecord } from "../vfs/kernel/image-record.js"

export { attemptEach, throwFailures }

export interface ReservedExec {
  populate(): Promise<string | null | undefined>
  /** Retained live kernel cwd for exact exec (`string` = canonical path, `null` = unlinked). */
  readonly stagedCwd?: string | null
  /** Retained kernel process identity whose live `cwdRef` resolves relative exec paths. */
  readonly cwdContext?: ExecutableCwdContext
}

export interface WorkerProcessBrokerOptions {
  /** Reuse the host's supervisor and executable registry, including its legacy Bun children. */
  supervisor(): Promise<ProcessSupervisor>
  /** The admitted transport for `pid` was replaced or dropped, such as when it was reaped. */
  onTransportChanged?(pid: number): void
  codec: WorkerDescriptorCodec | ((transport: WorkerProcessTransport) => WorkerDescriptorCodec)
  /** Releases transferred lifetimes even if constructing the importing codec fails. */
  discard?(token: unknown): void
  /** Optional pipe layer hook; the ownership transport has no dependency on pipe primitives. */
  pumpPipes?(): void
  /** Fence host work for an identity whose spawn failed before supervisor admission. */
  quiesce?(pid: number, transport: WorkerProcessTransport): void | Promise<void>
  onError?(error: unknown): void
  /** Transport admission only; the host owns adapter launch and startup-failure diagnostics. */
  onAdmission?: ProcessAdmissionObserver
  /** Captures the exact lifetime once the supervisor owns its process record. */
  nativeReturn?(transport: WorkerProcessTransport, deferred?: boolean): () => void
  /** Live launch boundary: clear deferred native return on `NativeObservationOwner`. */
  clearDeferredObservation?(pid: number): void
  /** Closed-root abandonment: remove drained `NativeObservationOwner` without writing word 78. */
  abandonObservation?(pid: number): void
  /** Track a no-Worker `SpawnFinalizer` for disposal settlement; returns an untrack callback. */
  trackNoWorkerFinalizer?(finalizer: SpawnFinalizer): () => void
  onAdmitted?(transport: WorkerProcessTransport): void
  beforeAdmit?(transport: WorkerProcessTransport): void
  transferCleanup?(transport: WorkerProcessTransport, cleanup: () => Promise<void>): Promise<void>
  retireRejected?(transport: WorkerProcessTransport): Promise<void> | undefined
  canExec?(transport: WorkerProcessTransport, caller?: ExecCaller): boolean
  /**
   * The filesystem context key `transport`'s process runs in, which an exec-access query for a
   * relative path with an empty cwd resolves against. Without it such a query is unsupported.
   */
  filesystemContextKey?(transport: WorkerProcessTransport): number | undefined
  /**
   * Exec admission, before the commit: give the successor its own holds on the described
   * descriptors and its own attached filesystem lane. Write the resources into the transport. A
   * rejection has already released whatever it took. `active` turns false once the source dies.
   */
  reserveExec?(
    transport: WorkerProcessTransport,
    source: WorkerProcessTransport,
    described: readonly unknown[],
    active: () => boolean,
    /** The program the exec asked for, which `/proc` shows until the page resolves it. */
    image: ImageRecord,
  ): Promise<ReservedExec>
  /** The exec committed: the staged successor may become visible. */
  publishExec?(transport: WorkerProcessTransport): void | Promise<void>
  /** Release what `reserveExec` staged for an exec that did not commit. */
  discardExec?(transport: WorkerProcessTransport): void | Promise<void>
  /** Route safe child exit confirmation through ProcessOwner (`SIGCHLD` + zero-window auto-reap). */
  confirmProcess?(
    handle: DirectoryHandle,
    retire?: boolean,
  ): Promise<{ readonly pid: number; readonly job: number; readonly autoReaped: boolean }> | null
  /** Called after owner-side child auto-reap reconciliation drops host bookkeeping. */
  onAutoReaped?(): void
}

/** The page's side of one owner-committed spawn while admission runs. */
export interface SpawnReceipt {
  /** The child's filesystem attach; a rejection rejects the spawn as a start failure. */
  readonly attached: Promise<void>
  /** False once the page closed process admission, as a process-owner fault does. */
  open(): boolean
  /**
   * Join the filesystem attach and undo it, unless the child registered. A refusal joins it
   * before it confirms the child, so no wait sees the child while the attach still holds its
   * kernel record; a rejection is a cleanup failure.
   */
  rollback(): Promise<void>
  /** The child is registered: publish its kernel record. */
  registered(): void
  /** True when this receipt commits a `FORK_EXEC` (requires `preparedExecutable`, never falls back). */
  readonly forkExec?: true
  /** Single-use prepared target from precommit `FORK_EXEC` resolution, transferred on reservation. */
  takePreparedExecutable?(): ResolvedExecutable | undefined
  /** Link the universal one-shot finalizer to this receipt before any fallible/awaitable step. */
  installFinalizer?(finalizer: SpawnFinalizer): void
  /** One-shot `STAMP_WITNESS` settlement (`1 -> 0` + `active - 1`). */
  settleStamp?(): void
  /** Remove this receipt from the received map once its finalizer completes or abandons. */
  untrack?(): void
}

/** Page-side admission over an existing supervisor. Spawns arrive from the process owner
 * already committed; guest messages are notices and exec requests.
 */
export class WorkerProcessBroker {
  private readonly bindings = new Map<number, BrokerProcessBinding>()
  private readonly queued = new Map<string, WorkerProcessTransport>()
  /** One root per active directory, not one tombstone per historical process. */
  private readonly directories = new Map<string, WorkerProcessTransport>()
  private readonly failedCleanup = new Set<number>()
  private readonly autoReapedPids = new Set<number>()
  /** Reserved children whose post-reservation failure cleanup owns rollback and resource discard. */
  private readonly pendingAdmittedCleanup = new Set<number>()
  /**
   * The admitted exec request that owns each process's command handoff, until that request
   * confirms it or settles without a replacement. A replayed or refused request for the same
   * generation never confirms a handoff another request owns.
   */
  private readonly execOwners = new Map<number, WorkerProcessTransport>()
  private readonly rejectedCleanup = new Map<number, RejectedCleanup>()
  private readonly ownedJobs = new Map<string, Promise<void>>()
  private acknowledgingJob?: number
  private supervisor?: ProcessSupervisor
  private activation?: Promise<ProcessSupervisor>
  private stopListening?: () => void
  private disposed = false
  // Preserve admission ordering while the optional supervisor chunk is still loading.
  private admission: Promise<void> = Promise.resolve()
  /** Owner-committed spawns from receipt to settlement, including their rejection cleanup. */
  private readonly spawning = new Set<Promise<void>>()
  private readonly heldJobs = new Map<number, number>()
  private readonly accesses = createBrokerAccesses(
    (sender) => !this.disposed && this.get(sender.pid) !== undefined,
    () => this.ready(),
    (sender) => this.options.filesystemContextKey?.(sender),
  )
  constructor(private readonly options: WorkerProcessBrokerOptions) {}
  adoptRoot(transport: WorkerProcessTransport): void {
    if (transport.generation !== 1)
      throw new ProcessError(ProcessErrno.INVAL, "root image generation must be one")
    checkedProcessCwd(transport.cwd)
    const state = workerProcessState(transport)
    if (state.parentPid !== 0) throw new TypeError("root process has a parent")
    const existing = this.get(state.pid)
    if (existing && workerProcessDirectoryId(existing) !== workerProcessDirectoryId(transport))
      throw new TypeError("process identity is already registered")
    this.setTransport(state.pid, transport)
    this.directories.set(workerProcessDirectoryId(transport), transport)
  }
  /** Drop one completed root directory only after all descendant consumers and jobs retire. */
  releaseRoot(pid: number): void {
    const root = this.get(pid)
    if (!root) return
    const state = workerProcessState(root)
    let outstanding = state.parentPid !== 0 || controlLoad(state.confirmed, 0) === 0
    for (const group of directoryGroups(root.directory))
      if (group.id !== state.job) outstanding = true
    for (const child of directoryProcesses(root.directory)) {
      try {
        if (
          child.job !== state.job ||
          (child.pid !== pid &&
            (controlLoad(child.confirmed, 0) === 0 || this.supervisor?.get(child.pid)))
        )
          outstanding = true
      } catch (error) {
        if (!isCollectedProcess(error)) throw error
      }
    }
    if (outstanding) throw new Error("Root directory still has unconfirmed or unreaped processes")
    const directory = workerProcessDirectoryId(root)
    const ownJob = this.sharedJob(state.job)
    if (ownJob && controlLoad(ownJob.group.pending) === 0)
      collectDirectoryJob(root.directory, ownJob.group.slot, state.job)
    for (const [member, binding] of this.bindings) {
      if (workerProcessDirectoryId(bindingHandle(binding)) !== directory) continue
      this.dropBinding(member)
      this.failedCleanup.delete(member)
    }
    this.directories.delete(directory)
  }
  get(pid: number): WorkerProcessTransport | undefined {
    const binding = this.bindings.get(pid)
    return binding?.kind === "worker" ? binding.transport : undefined
  }
  hasBinding(pid: number): boolean {
    return this.bindings.has(pid)
  }
  private setTransport(
    pid: number,
    transport: WorkerProcessTransport,
    finalizer?: SpawnFinalizer,
  ): void {
    this.bindings.set(pid, { kind: "worker", transport, ...(finalizer ? { finalizer } : {}) })
    this.options.onTransportChanged?.(pid)
  }
  private dropBinding(pid: number): void {
    if (!this.bindings.delete(pid)) return
    this.options.onTransportChanged?.(pid)
  }
  getIdentity(pid: number, directory?: string): WorkerProcessTransport | undefined {
    const existing = this.get(pid)
    if (existing && (directory === undefined || workerProcessDirectoryId(existing) === directory))
      return existing
    if (directory !== undefined) return this.queued.get(`${directory}:${pid}`)
    return Array.from(this.queued.values()).find((transport) => transport.pid === pid)
  }
  /** Includes every spawn in progress and its rejection cleanup, not only activation. */
  async settled(): Promise<void> {
    await Promise.allSettled(Array.from(this.spawning).concat(this.admission))
  }
  private sharedJob(job: number) {
    for (const root of this.directories.values()) {
      const group = findDirectoryJob(root.directory, job)
      if (group) return { root, group }
    }
    return undefined
  }
  private reapTransports(job: number): void {
    const shared = this.sharedJob(job)
    if (shared && controlLoad(shared.group.pending) === 0)
      collectDirectoryJob(shared.root.directory, shared.group.slot, job)
    for (const [pid, binding] of this.bindings) {
      if (this.bindingJob(pid, binding, job) !== job) continue
      this.dropBinding(pid)
      this.failedCleanup.delete(pid)
    }
  }
  /** A directly reaped row no longer names its job, but its host record does until pump()
   * removes both. Dropping that transport for another job's reap would orphan the record. */
  private bindingJob(pid: number, binding: BrokerProcessBinding, reaped: number): number {
    try {
      return directoryState(bindingHandle(binding)).job
    } catch (error) {
      if (!(error instanceof ProcessError)) throw error
      return this.supervisor?.get(pid)?.job ?? reaped
    }
  }
  private codec(transport: WorkerProcessTransport): WorkerDescriptorCodec {
    return typeof this.options.codec === "function"
      ? this.options.codec(transport)
      : this.options.codec
  }
  private ready(): Promise<ProcessSupervisor> {
    return (this.activation ??= this.options.supervisor().then((supervisor) => {
      this.supervisor = supervisor
      supervisor.registerOwnedJobCleanup((pid) => this.closeOwnedJobs(pid))
      supervisor.onJobRetirement((job) => {
        this.releaseRetiredResources(supervisor, job)
        this.publishRetirement(job)
      })
      if (!this.disposed) {
        const stopQuiescent = supervisor.onProcessQuiescent((event) =>
          this.confirmQuiescentTransport(supervisor, event.pid),
        )
        const stopChildExit = supervisor.onChildExit((event) => {
          if (!this.autoReapedPids.delete(event.pid)) return
          this.reconcileAutoReaped(event.pid, event.job)
          this.options.onAutoReaped?.()
        })
        const stopReadiness = supervisor.registerJobReadiness((job) => {
          const shared = this.sharedJob(job)
          if (!shared) {
            if (supervisor.table.jobClaimed(job) && this.acknowledgingJob !== job)
              throw new ProcessError(ProcessErrno.CHILD, "job was already collected")
            return true
          }
          const pending = controlLoad(shared.group.pending)
          if (pending === -1 && this.acknowledgingJob !== job)
            throw new ProcessError(ProcessErrno.CHILD, "job was already reaped by another observer")
          return pending === 0 || (pending === -1 && this.acknowledgingJob === job)
        })
        const stopClaim = supervisor.registerJobReapClaim((job) => {
          const shared = this.sharedJob(job)
          if (!shared) return this.acknowledgingJob === job || !supervisor.table.jobClaimed(job)
          if (controlLoad(shared.group.pending) !== 0) return false
          collectDirectoryJob(shared.root.directory, shared.group.slot, job)
          return true
        })
        const stopChildAccess = supervisor.registerChildAccess((pid, consume) => {
          const binding = this.bindings.get(pid)
          if (!binding) return true
          const handle = bindingHandle(binding)
          try {
            if (consume) collectWaitedProcess(handle)
            else directoryState(handle)
            return true
          } catch (error) {
            if (!isCollectedProcess(error)) throw error
            return false
          }
        })
        const stopRemove = supervisor.table.onRemove((record) => {
          const binding = this.bindings.get(record.pid)
          if (!binding || !record.result) return
          try {
            collectDirectoryProcess(bindingHandle(binding))
          } catch (error) {
            if (
              !(error instanceof ProcessError) ||
              (error.errno !== ProcessErrno.SRCH &&
                error.errno !== ProcessErrno.CHILD &&
                error.errno !== ProcessErrno.AGAIN)
            )
              throw error
            if (error.errno === ProcessErrno.AGAIN) return
          }
          this.dropBinding(record.pid)
          this.failedCleanup.delete(record.pid)
        })
        const stopReap = supervisor.onJobReap((job) => this.reapTransports(job))
        this.stopListening = () => {
          stopQuiescent()
          stopChildExit()
          stopReadiness()
          stopClaim()
          stopChildAccess()
          stopReap()
          stopRemove()
        }
      }
      return supervisor
    }))
  }
  private confirmDirectoryFallback(handle: DirectoryHandle, retire: boolean): void {
    try {
      confirmWorkerProcessJob(handle)
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
    }
    if (!retire) return
    try {
      collectDirectoryProcess(handle)
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
    }
  }
  private confirmDirectory(handle: DirectoryHandle, retire = false): Promise<boolean> | false {
    const pending = this.options.confirmProcess?.(handle, retire)
    if (!pending) {
      this.confirmDirectoryFallback(handle, retire)
      return false
    }
    return pending.then(
      (result) => result.autoReaped,
      () => {
        this.confirmDirectoryFallback(handle, retire)
        return false
      },
    )
  }
  /** Drop host-side supervisor and transport bookkeeping after ProcessOwner auto-reaps a child. */
  reconcileAutoReaped(pid: number, job: number): void {
    if (this.disposed) return
    this.pump()
    const record = this.supervisor?.get(pid)
    if (record) this.supervisor?.table.remove(pid)
    this.dropBinding(pid)
    this.failedCleanup.delete(pid)
    if (job > 0) this.publishRetirement(job)
  }
  private confirmQuiescentTransport(
    supervisor: ProcessSupervisor,
    pid: number,
  ): Promise<void> | void {
    if (this.disposed) return
    const binding = this.bindings.get(pid)
    if (!binding || binding.kind !== "worker" || this.failedCleanup.has(pid)) return
    const { transport, finalizer } = binding
    const removed = !supervisor.get(pid)
    if (finalizer && finalizer.state !== SpawnFinalizerState.LIVE) {
      // No-Worker finalizer already confirmed in ProcessRetirement.publish() (or abandoned/failed).
      if (finalizer.state !== SpawnFinalizerState.DONE) return
    } else {
      const ownerPending = this.confirmDirectory(transport, removed)
      if (ownerPending) {
        return ownerPending.then((autoReaped) => {
          finalizer?.untrackLive()
          if (autoReaped) this.autoReapedPids.add(pid)
          if (removed) {
            this.dropBinding(pid)
            this.failedCleanup.delete(pid)
          }
        })
      }
      finalizer?.untrackLive()
    }
    // Disposal may have removed the host process record while its asynchronous
    // fence was pending. Honor that retirement after safe shared confirmation.
    if (!removed) return
    try {
      collectDirectoryProcess(transport)
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
    }
    this.dropBinding(pid)
    this.failedCleanup.delete(pid)
  }
  /**
   * 6-step synchronous preset-outcome & no-lifetime fallback admission: zero Worker, zero SAB,
   * zero callbacks between Step 2 and Step 5.
   */
  async admitPresetOutcome(
    handle: DirectoryHandle,
    outcome: ProcessExit,
    stamp: DirectoryStampUnit,
    untrack: () => void,
    open: () => boolean,
  ): Promise<void> {
    const supervisor = this.supervisor ?? (await this.ready())
    if (this.disposed || !open()) {
      releaseDirectoryStampUnit(stamp)
      untrack()
      return
    }
    let admitted: ReturnType<ProcessSupervisor["admitPresetRecord"]>
    try {
      admitted = supervisor.admitPresetRecord(handle)
    } catch (error) {
      releaseDirectoryStampUnit(stamp)
      untrack()
      if (isCollectedProcess(error)) return
      throw error
    }
    const { record, state } = admitted
    this.bindings.set(state.pid, { kind: "preset", handle })
    returnDirectoryProcess(handle)
    releaseDirectoryStampUnit(stamp)
    let autoReaped = false
    try {
      autoReaped = await this.confirmDirectory(handle, false)
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
    }
    if (autoReaped) this.autoReapedPids.add(state.pid)
    supervisor.finalizePresetRecord(record, outcome, autoReaped)
    if (this.autoReapedPids.delete(state.pid)) {
      this.reconcileAutoReaped(state.pid, state.job)
      this.options.onAutoReaped?.()
    } else {
      if (!supervisor.get(state.pid)) this.dropBinding(state.pid)
      this.publishRetirement(state.job)
    }
    untrack()
  }
  /**
   * A spawn the process owner committed. The child is already published in its directory,
   * so a refusal here is its start failure. `receipt.attached` is the child's filesystem
   * attach and launch attachment, started before this admission; `receipt.registered` runs
   * once the child is registered, before it launches.
   */
  admitSpawned(
    transport: WorkerProcessTransport,
    request: SpawnRequest,
    receipt: SpawnReceipt,
  ): Promise<void> {
    const key = `${workerProcessDirectoryId(transport)}:${transport.pid}`
    this.queued.set(key, transport)
    this.trace(transport, "queued")
    const pending = this.spawn(transport, request, receipt).finally(() => this.queued.delete(key))
    const tracked = pending.catch((error) => this.report(error))
    this.spawning.add(tracked)
    void tracked.finally(() => this.spawning.delete(tracked))
    return pending
  }
  /**
   * One turn on the shared admission queue. A spawn's turns never wait on its attach or its
   * rejection cleanup, so one child's filesystem never holds another's admission.
   */
  private turn<T>(body: () => T | Promise<T>): Promise<T> {
    const pending = this.admission.then(body)
    this.admission = pending.then(
      () => {},
      () => {},
    )
    return pending
  }
  handle(message: WorkerProcessMessage, senderPid?: number, caller?: ExecCaller): Promise<void> {
    if (message.operation === ProcOperation.EXEC) {
      const pending = this.admission.then(() => this.exec(message, senderPid, caller))
      this.admission = pending.catch((error) => this.report(error))
      return pending
    }
    if (message.operation === ProcOperation.FORK_EXEC_RESOLVE) {
      if (
        isSharedArrayBuffer(message.completion) &&
        message.completion.byteLength === EXEC_COMPLETION_BYTES
      ) {
        publishExecCompletion(
          message.completion,
          -ProcessErrno.NOTSUP,
          new ProcessError(ProcessErrno.NOTSUP, "fork-exec precommit requires browser broker"),
        )
      }
      wakeWorkerProcess(message.transport)
      return Promise.resolve()
    }
    if (message.operation === ProcOperation.EXEC_ACCESS) {
      const sender = this.get(senderPid ?? message.transport.pid)
      let authenticated = false
      try {
        authenticated =
          sender !== undefined &&
          !this.disposed &&
          sender.pid === message.transport.pid &&
          sender.generation === message.transport.generation &&
          workerProcessDirectoryId(sender) === workerProcessDirectoryId(message.transport) &&
          !readOutcome(workerProcessState(sender).signals.outcome) &&
          workerProcessState(message.transport).pid === sender.pid
      } catch (error) {
        if (!isCollectedProcess(error)) throw error
      }
      if (!authenticated) {
        rejectExecAccess(message)
        return Promise.resolve()
      }
      // Query completion must not hold the spawn admission queue, including while its
      // metadata lookup is deferred.
      return this.admission.then(() => this.accesses.handle(message, sender!))
    }
    let state: ReturnType<typeof workerProcessState>
    try {
      state = workerProcessState(message.transport)
    } catch {
      if (
        message.operation !== ProcOperation.REAP_JOB &&
        message.operation !== ProcOperation.REAP_PROCESS
      )
        return Promise.resolve()
      if (!this.directories.has(workerProcessDirectoryId(message.transport)))
        return Promise.resolve()
      state = { pid: message.transport.pid } as ReturnType<typeof workerProcessState>
    }
    if (senderPid !== undefined && state.pid !== senderPid)
      return Promise.reject(
        new ProcessError(ProcessErrno.SRCH, "process message has the wrong sender"),
      )
    // The signal and immutable outcome were published synchronously in the directory. Never
    // request the signal again: a guest may have already consumed a handled delivery.
    return this.admission.then(async () => {
      if (this.disposed) return
      const supervisor = await this.ready()
      this.pump()
      if (message.operation === ProcOperation.REAP_JOB) {
        const previous = this.acknowledgingJob
        this.acknowledgingJob = message.job
        try {
          const job = supervisor.job(message.job)
          if (!job || this.sharedJob(message.job)) return
          if (!supervisor.waitJob(job.controlParent, message.job)) return
        } catch (error) {
          // A wholly rejected transfer has only a shared directory record. A host-side
          // consumer may also have reaped first; neither notice should recreate a job.
          if (
            !(error instanceof ProcessError) ||
            (error.errno !== ProcessErrno.SRCH && error.errno !== ProcessErrno.CHILD)
          )
            throw error
        } finally {
          this.acknowledgingJob = previous
        }
        this.reapTransports(message.job)
      }
    })
  }
  rejectExec(
    message: Extract<WorkerProcessMessage, { operation: typeof ProcOperation.EXEC }>,
    error: unknown,
  ): Promise<void> {
    // The guest's descriptions hold no references; only staged successor holds are released.
    message.transport.resources = []
    const pending = this.admission.then(() => this.discardExec(message, error))
    this.admission = pending.catch((error) => this.report(error))
    return pending
  }
  private completeExec(
    message: Extract<WorkerProcessMessage, { operation: typeof ProcOperation.EXEC }>,
    result: number,
    error?: unknown,
  ): void {
    // A competing request can finish its rollback while another exec seals the process.
    // The old image stays parked once the owner stops admitting this generation.
    try {
      const row = workerProcessState(message.transport)
      const generation = message.transport.generation - 1
      if (!epochAdmits(row.signals.arbiter, row.imageAdmission, generation)) return
    } catch (retired) {
      if (isCollectedProcess(retired)) return
      throw retired
    }
    if (
      !isSharedArrayBuffer(message.completion) ||
      message.completion.byteLength !== EXEC_COMPLETION_BYTES
    )
      return
    publishExecCompletion(message.completion, result, error)
    wakeWorkerProcess(message.transport)
  }
  private async discardExec(
    message: Extract<WorkerProcessMessage, { operation: typeof ProcOperation.EXEC }>,
    error: unknown,
    descriptors?: DescriptorTable,
  ): Promise<void> {
    try {
      if (this.currentExecTransfer(message.transport))
        await this.cleanupTransfer(message.transport, () =>
          this.releaseExec(message.transport, descriptors),
        )
    } finally {
      const errno = error instanceof FilesystemError ? error.errno : spawnError(error).errno
      this.completeExec(message, -errno, error)
    }
  }
  private currentExecTransfer(transport: WorkerProcessTransport): boolean {
    if (!this.ownsExec(transport)) return false
    try {
      const handoff = commandExecTransfer(transport)
      return !handoff || controlLoad(handoff) === transport.generation
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
      return false
    }
  }
  /**
   * The transport `pid`'s exec staged its successor into, from staging until the successor
   * installs or the exec is released. It carries the successor's filesystem identity.
   */
  execSuccessor(pid: number): WorkerProcessTransport | undefined {
    return this.execOwners.get(pid)
  }
  private ownsExec(transport: WorkerProcessTransport): boolean {
    const owner = this.execOwners.get(transport.pid)
    return !owner || owner === transport
  }
  private releaseExecOwner(transport: WorkerProcessTransport): void {
    if (this.execOwners.get(transport.pid) === transport) this.execOwners.delete(transport.pid)
  }
  private confirmExec(transport: WorkerProcessTransport): void {
    if (!this.ownsExec(transport)) return
    this.execOwners.delete(transport.pid)
    const handoff = commandExecTransfer(transport)
    if (!handoff) return
    controlCas(handoff, 0, transport.generation, 0)
    wakeWorkerProcess(transport)
  }
  private async releaseExec(
    transport: WorkerProcessTransport,
    descriptors?: DescriptorTable,
    codec?: WorkerDescriptorCodec,
  ) {
    const errors = this.discardResources(transport, codec)
    try {
      descriptors?.dispose()
    } catch (error) {
      errors.push(error)
    }
    try {
      await this.options.discardExec?.(transport)
    } catch (error) {
      errors.push(error)
    }
    this.throwCleanupErrors(errors, "Exec transfer cleanup failed")
    this.confirmExec(transport)
  }
  private cleanupTransfer(transport: WorkerProcessTransport, cleanup: () => Promise<void>) {
    return this.options.transferCleanup?.(transport, cleanup) ?? cleanup()
  }
  private throwCleanupErrors(errors: unknown[], message: string): void {
    if (errors.length === 1) throw errors[0]
    if (errors.length) throw new AggregateError(errors, message)
  }
  private async exec(
    message: Extract<WorkerProcessMessage, { operation: typeof ProcOperation.EXEC }>,
    senderPid?: number,
    caller?: ExecCaller,
  ): Promise<void> {
    const transport = message.transport
    // Until staging succeeds the transport holds nothing a rejection may release: the guest's
    // descriptions borrow the source's own references.
    const described = transport.resources
    transport.resources = []
    let descriptors: DescriptorTable | undefined
    let codec: WorkerDescriptorCodec | undefined
    // Settles once the staged holds belong to the replacement or have been released, and
    // rejects with a failed release so a joined retirement reports it.
    const staging = Promise.withResolvers<void>()
    staging.promise.catch(() => {})
    let release: (() => void) | undefined
    let begun = false
    try {
      const sender = this.get(senderPid ?? transport.pid)
      const live = () =>
        !this.disposed &&
        sender !== undefined &&
        sender.pid === transport.pid &&
        workerProcessDirectoryId(sender) === workerProcessDirectoryId(transport) &&
        !readOutcome(workerProcessState(sender).signals.outcome)
      if (!sender || !live()) throw new ProcessError(ProcessErrno.SRCH, "exec sender has exited")
      const state = workerProcessState(transport)
      if (
        (caller && caller.generation !== sender.generation) ||
        transport.generation !== sender.generation + 1
      )
        throw new ProcessError(ProcessErrno.INVAL, "exec image generation differs from sender")
      if (
        state.pid !== sender.pid ||
        state.parentPid === 0 ||
        !this.options.canExec?.(sender, caller)
      )
        throw new ProcessError(ProcessErrno.NOTSUP, "exec requires an owned worker image")
      const supervisor = await this.ready()
      this.options.beforeAdmit?.(transport)
      const handoff = commandExecTransfer(transport)
      if (handoff && controlLoad(handoff) !== transport.generation)
        throw new ProcessError(ProcessErrno.INVAL, "exec transfer is not current")
      if (!this.options.reserveExec)
        throw new ProcessError(ProcessErrno.NOTSUP, "exec requires successor staging")
      // One exec per image stages at a time; a source retired during staging finishes
      // retiring only after the staged holds settle.
      release = supervisor.stageReplacement(transport.pid, staging.promise)
      this.execOwners.set(transport.pid, transport)
      const reservedExec = await this.options.reserveExec(
        transport,
        sender,
        described,
        live,
        requestedImage(message.request.executable, message.request.argv),
      )
      // A kill during the staging waits rolls the staged holds back through discardExec.
      if (!live()) throw new ProcessError(ProcessErrno.SRCH, "exec sender has exited")
      codec = this.codec(transport)
      descriptors = new DescriptorTable()
      if (transport.exactDescriptors)
        validateWorkerBindings(transport, descriptors.highestDescriptor)
      else installWorkerBindings(transport, descriptors, codec)
      const execRequest = {
        executable: message.request.executable,
        argv: message.request.argv,
        env: message.request.env,
        cwd:
          typeof reservedExec.stagedCwd === "string" ? reservedExec.stagedCwd : message.request.cwd,
        fds: message.request.fds,
        ...(message.request.exactDescriptors ? { exactDescriptors: true } : {}),
        ...(reservedExec.stagedCwd === null ? { unresolvedCwd: true } : {}),
        ...(reservedExec.cwdContext ? { cwdContext: reservedExec.cwdContext } : {}),
      }
      supervisor.beginReplacement(transport.pid, {
        caller,
        request: execRequest,
        descriptors,
        populate: async () => {
          const cwd = await reservedExec.populate()
          if (!live()) throw new ProcessError(ProcessErrno.SRCH, "exec sender has exited")
          if (transport.exactDescriptors) installWorkerBindings(transport, descriptors!, codec!)
          return cwd
        },
        complete: (result, error) => this.completeExec(message, result, error),
        publish: () => this.options.publishExec?.(transport),
        install: () => {
          this.accesses.revoke(
            transport.pid,
            workerProcessDirectoryId(transport),
            transport.generation - 1,
          )
          this.setTransport(transport.pid, transport)
          this.confirmExec(transport)
        },
        discard: (staged) =>
          this.cleanupTransfer(transport, () => this.releaseExec(transport, staged, codec)).finally(
            () => this.releaseExecOwner(transport),
          ),
      })
      begun = true
    } catch (error) {
      await this.discardExec(message, error, descriptors).catch((cleanup: unknown) => {
        staging.reject(cleanup)
        throw cleanup
      })
    } finally {
      release?.()
      if (!begun) this.releaseExecOwner(transport)
      staging.resolve()
    }
  }
  /**
   * Two short turns around the receipt's attach. The first refuses at once a child whose
   * gate is already closed, publishing the refusal before its attach settles; the second
   * rechecks the gate and registers the child synchronously. A refusal's rollback, quiesce
   * and confirmation run off the queue, and confirm the child only after its cleanup.
   */
  private async spawn(
    transport: WorkerProcessTransport,
    request: SpawnRequest,
    receipt: SpawnReceipt,
  ): Promise<void> {
    const early = await this.turn(() => this.spawnGate(transport, receipt))
    if (early) return this.refused(early)
    let attachFailure: { readonly error: unknown } | undefined
    await receipt.attached.catch((error: unknown) => (attachFailure = { error }))
    if (attachFailure) {
      const failure = attachFailure.error
      return this.refused(
        await this.turn(() => this.refuse(transport, receipt, failure, "attach-failed")),
      )
    }
    const late = await this.turn(() => this.registerSpawn(transport, request, receipt))
    if (late) return this.refused(late)
  }
  /** The first turn: undefined when the child may wait for its attach. */
  private async spawnGate(
    transport: WorkerProcessTransport,
    receipt: SpawnReceipt,
  ): Promise<SpawnRefusal | undefined> {
    const closed = this.closedReason(transport, receipt)
    if (closed) return this.refuse(transport, receipt, closedError(closed), closed)
    try {
      await this.ready()
    } catch (error) {
      return this.refuse(transport, receipt, error, "activation-failed")
    }
    return this.checkGate(transport, receipt)
  }
  /** The gate both turns check: admission open and the command's admission check passing. */
  private checkGate(
    transport: WorkerProcessTransport,
    receipt: SpawnReceipt,
  ): SpawnRefusal | undefined {
    const closed = this.closedReason(transport, receipt)
    if (closed) return this.refuse(transport, receipt, closedError(closed), closed)
    try {
      this.options.beforeAdmit?.(transport)
      return undefined
    } catch (error) {
      return this.refuse(transport, receipt, error, "activation-failed")
    }
  }
  /** Why admission is closed to this child now, if it is. */
  private closedReason(
    transport: WorkerProcessTransport,
    receipt: SpawnReceipt,
  ): ProcessAdmissionEvent["reason"] | undefined {
    if (this.disposed || !receipt.open()) return "broker-disposed"
    if (!this.directories.has(workerProcessDirectoryId(transport))) return "unknown-parent"
    return undefined
  }
  private createFinalizer(
    transport: WorkerProcessTransport,
    pid: number,
    receipt: SpawnReceipt,
  ): { readonly finalizer: SpawnFinalizer; readonly publishNativeReturn: () => void } {
    const publishNativeReturn =
      this.options.nativeReturn?.(transport, true) ?? captureNativeReturn(transport)
    let untrackBroker: (() => void) | undefined
    const finalizer = new SpawnFinalizer({
      publishNativeReturn,
      clearDeferred: () => this.options.clearDeferredObservation?.(pid),
      abandonObservation: () => this.options.abandonObservation?.(pid),
      settleStamp: () => receipt.settleStamp?.(),
      untrack: () => receipt.untrack?.(),
      onSettled: () => {
        untrackBroker?.()
        untrackBroker = undefined
      },
    })
    untrackBroker = this.options.trackNoWorkerFinalizer?.(finalizer)
    receipt.installFinalizer?.(finalizer)
    return { finalizer, publishNativeReturn }
  }
  /** The second turn, after the attach: synchronous from the recheck to the launch. */
  private registerSpawn(
    transport: WorkerProcessTransport,
    request: SpawnRequest,
    receipt: SpawnReceipt,
  ): SpawnRefusal | undefined {
    const gate = this.checkGate(transport, receipt)
    if (gate) return gate
    const state = workerProcessState(transport)
    const supervisor = this.supervisor!
    // Reconcile pending guest-side fatal outcomes before reserving an admitted thread so
    // process-wide retirement is recorded in fatalLogicalSignals before start() runs.
    this.pump()
    let codec: WorkerDescriptorCodec | undefined
    let reason: ProcessAdmissionEvent["reason"] = "admission-failed"
    let finalizer: SpawnFinalizer | undefined
    try {
      codec = this.codec(transport)
      const created = this.createFinalizer(transport, state.pid, receipt)
      finalizer = created.finalizer
      // Transferred endpoints belong to this child, not the parent's mutable or reaped table.
      this.setTransport(state.pid, transport, finalizer)
      reason = "reservation-failed"
      const preparedExecutable = receipt.takePreparedExecutable?.()
      supervisor.reserveAdmittedSpawn(
        state.parentPid,
        { ...request, fds: [] },
        {
          pid: state.pid,
          processIdentity: state.processIdentity,
          nativeReturn: created.publishNativeReturn,
          observation: transport,
          job: state.job,
          controlParent: controlLoad(state.controlParent),
          rootPid: state.rootPid,
          ...state.signals,
        },
        directoryJobIdentity(state),
        {
          finalizer,
          confirmDirect: () => {
            const pending = this.confirmDirectory(transport, false)
            if (!pending) return
            return pending.then((autoReaped) => {
              if (autoReaped) this.autoReapedPids.add(state.pid)
            })
          },
          ...(receipt.forkExec ? { forkExec: true as const } : {}),
          ...(preparedExecutable ? { preparedExecutable } : {}),
        },
      )
    } catch (error) {
      return this.refuse(transport, receipt, error, reason, codec, finalizer)
    }
    try {
      this.options.onAdmitted?.(transport)
      this.trace(transport, "reserved")
      const descriptors = supervisor.get(state.pid)!.image.descriptors
      reason = "binding-failed"
      installWorkerBindings(transport, descriptors, codec)
      this.trace(transport, "bound")
      this.registerPipeRevocations(supervisor, state.pid, transport, descriptors)
      receipt.registered()
    } catch (error) {
      return this.failAdmitted(transport, error, reason, codec, receipt, finalizer)
    }
    // A kill may have won before admission, including after the parent already exited.
    // start() adopts the shared decision and never launches an already-dead worker.
    if (this.options.onAdmission) {
      const selected = readOutcome(state.signals.outcome)
      this.trace(transport, selected ? "skipped" : "starting", preselectedReason(selected))
    }
    void supervisor.start(state.pid).catch((error) => this.report(error))
    this.pump()
    return undefined
  }
  /**
   * A reserved child that failed after reservation. Mark it against launch and premature
   * confirmation synchronously inside the turn, then run rollback and retirement off-queue.
   */
  private failAdmitted(
    transport: WorkerProcessTransport,
    error: unknown,
    reason: ProcessAdmissionEvent["reason"],
    codec: WorkerDescriptorCodec | undefined,
    receipt: SpawnReceipt,
    finalizer: SpawnFinalizer,
  ): SpawnRefusal {
    this.trace(transport, "rejected", reason)
    const state = workerProcessState(transport)
    const ready = Promise.withResolvers<void>()
    ready.promise.catch(() => {})
    this.pendingAdmittedCleanup.add(state.pid)
    this.supervisor!.registerProcessQuiescence(state.pid, ready.promise)
    const cleanup = this.cleanupTransfer(transport, () =>
      this.rejectAdmitted(transport, error, codec, receipt, ready, finalizer),
    )
    cleanup.catch(() => {})
    return { error, cleanup }
  }
  /**
   * Publish an unadmitted child's refusal inside a turn, and start its cleanup without holding
   * the queue. The cleanup joins the attach and confirms the child only after it.
   */
  private refuse(
    transport: WorkerProcessTransport,
    receipt: SpawnReceipt,
    error: unknown,
    reason: ProcessAdmissionEvent["reason"],
    codec?: WorkerDescriptorCodec,
    existingFinalizer?: SpawnFinalizer,
  ): SpawnRefusal {
    this.trace(transport, "rejected", reason)
    const state = workerProcessState(transport)
    const finalizer =
      existingFinalizer ?? this.createFinalizer(transport, state.pid, receipt).finalizer
    const rejected: RejectedCleanup = {
      resourcesReleased: false,
      fenced: false,
      discardPending: true,
      finalizer,
      transport,
      job: state.job,
    }
    this.rejectedCleanup.set(state.pid, rejected)
    this.setTransport(state.pid, transport, finalizer)
    this.failedCleanup.add(state.pid)
    claimOutcome(state.signals.outcome, startFailure(error), undefined, describeStartError(error))
    wakeWorkerProcess(transport)
    const cleanup = this.cleanupTransfer(transport, () =>
      this.rejectSpawn(transport, codec, receipt, rejected),
    )
    cleanup.catch(() => {})
    return { error, cleanup }
  }
  private async refused(refusal: SpawnRefusal): Promise<never> {
    await refusal.cleanup
    throw refusal.error
  }
  private registerPipeRevocations(
    supervisor: ProcessSupervisor,
    pid: number,
    transport: WorkerProcessTransport,
    descriptors: DescriptorTable,
  ): void {
    if (this.options.canExec) return
    const resources = new Set<Resource>()
    for (const binding of transport.bindings) {
      const resource = descriptors.get(binding.fd)!.resource
      if (resources.has(resource)) continue
      resources.add(resource)
      if (
        (resource.kind === NodeKinds.PIPE || resource.kind === NodeKinds.TERMINAL) &&
        resource.revoke
      )
        supervisor.registerCurrentImageRevocation(pid, () => resource.revoke!())
    }
  }
  /** Defers pump observation for `job` while a mixed-target job signal is being published. */
  holdJobObservation(job: number): () => void {
    this.heldJobs.set(job, (this.heldJobs.get(job) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (this.heldJobs.get(job) ?? 0) - 1
      if (next > 0) this.heldJobs.set(job, next)
      else this.heldJobs.delete(job)
    }
  }
  /** Deterministic host pump, also useful when the embedding owns a single relay loop. */
  pump(): void {
    this.options.pumpPipes?.()
    const supervisor = this.supervisor
    if (!supervisor) return
    for (const root of this.directories.values()) {
      settleDirectoryJobLifetimes(root.directory)
      // The group walk also finishes every job already sealed when it passes, claimant or not.
      for (const group of directoryGroups(root.directory)) {
        const local = supervisor.job(group.id)
        const lifetime = local ? loadUnlessCollected(group.lifetime) : undefined
        if (local && lifetime !== undefined) local.lifetimeState = sharedLifetimeState(lifetime)
      }
    }
    for (const job of Array.from(supervisor.table.jobValues())) {
      if (this.heldJobs.has(job.id)) continue
      supervisor.reconcileCollectedJob(job.id)
    }
    for (const [pid, binding] of this.bindings) {
      const record = supervisor.get(pid)
      try {
        const state = directoryState(bindingHandle(binding))
        // Preset-outcome rows are published exclusively by `admitPresetOutcome` after owner confirmation,
        // while still allowing the `catch` path below to reconcile records reaped by a guest.
        if (binding.kind === "preset" || !record || record.result || this.heldJobs.has(record.job))
          continue
        observeSharedOutcome(supervisor, pid, state.signals)
      } catch (error) {
        if (!isCollectedProcess(error)) throw error
        if (record?.result) supervisor.table.remove(pid)
        if (!record || record.result) {
          this.dropBinding(pid)
          this.failedCleanup.delete(pid)
        }
      }
    }
    pruneSupervisorFatalSignals(supervisor)
  }
  /** A retired process has disposed its descriptors and stopped its worker, so the descriptor
   * tokens its spawn transferred are dead weight (each pipe token pins that pipe's shared
   * buffer). Drop them now, like a kernel closing an exiting task's files before its parent
   * waits, so an unwaited zombie keeps only its identity and exit status. Tokens whose
   * discard failed stay for disposal to retry. */
  private releaseRetiredResources(supervisor: ProcessSupervisor, job: number): void {
    for (const [pid, binding] of this.bindings) {
      if (binding.kind !== "worker") continue
      const transport = binding.transport
      if (transport.resources.length === 0 || this.failedCleanup.has(pid)) continue
      const record = supervisor.get(pid)
      if (record?.job !== job || record.retirement?.kind !== "complete") continue
      transport.bindings = []
      transport.resources = []
    }
  }
  private publishRetirement(job: number): void {
    const shared = this.sharedJob(job)
    if (shared) {
      let state = 0
      try {
        if (
          (!this.supervisor || this.supervisor.jobRetired(job)) &&
          controlLoad(shared.group.pending) === 0
        )
          state = 1
      } catch (error) {
        state = error instanceof ProcessError ? -error.errno : -29
      }
      if (state) this.storeRetirement(shared.group.retirement, state)
    }
    for (const root of this.directories.values()) wakeWorkerProcess(root)
  }
  private storeRetirement(cell: import("./control.js").TaggedCells, state: number): void {
    try {
      controlStore(cell, 0, state)
    } catch (error) {
      // A public wait may collect and reuse this job after the pending check. Its
      // tagged store cannot touch the replacement, which needs no old notification.
      if (!isCollectedProcess(error) || cell.valid()) throw error
    }
  }
  private closeOwnedJobs(owner: number): Promise<void> | undefined {
    const pending: Promise<void>[] = []
    for (const root of this.directories.values()) {
      settleDirectoryJobLifetimes(root.directory)
      this.closeDirectoryJobs(root, owner, pending)
    }
    return pending.length ? Promise.all(pending).then(() => {}) : undefined
  }
  private closeDirectoryJobs(
    root: WorkerProcessTransport,
    owner: number,
    pending: Promise<void>[],
  ): void {
    for (const group of directoryGroups(root.directory)) {
      if (
        group.ownerPid !== owner ||
        loadUnlessCollected(group.lifetime) !== JobLifetimeWord.CLOSING
      )
        continue
      pending.push(this.ownedJobWork(root, group))
    }
  }
  private ownedJobWork(
    root: WorkerProcessTransport,
    group: NonNullable<ReturnType<typeof findDirectoryJob>>,
  ): Promise<void> {
    const key = `${workerProcessDirectoryId(root)}:${group.id}`
    const previous = this.ownedJobs.get(key)
    if (previous) return previous
    const work = this.closeSharedJob(root, group)
    this.ownedJobs.set(key, work)
    // Settled work leaves the map either way. Its callers still see a failure, and a later
    // cleanup of the same job starts afresh instead of replaying that failure.
    const settle = () => {
      if (this.ownedJobs.get(key) === work) this.ownedJobs.delete(key)
    }
    void work.then(settle, settle)
    return work
  }
  private async closeSharedJob(
    root: WorkerProcessTransport,
    group: NonNullable<ReturnType<typeof findDirectoryJob>>,
  ): Promise<void> {
    await Promise.resolve()
    const stop = this.supervisor!.onJobRetirement((job) => {
      if (job === group.id) wakeWorkerProcess(root)
    })
    let live: boolean
    try {
      live = await this.waitSharedRetirement(root, group)
    } finally {
      stop()
    }
    // Another worker's wait may collect the job at any step below. That job is done.
    if (!live) return
    this.storeRetirement(group.retirement, 1)
    this.reapSharedJob(group)
    if (group.outcome.valid()) collectUnlessCollected(root.directory, group)
  }
  /** When another worker's wait claimed or collected the job first, its host record retires
   * through reconcileCollectedJob instead. A reap failure while the job is unclaimed escapes. */
  private reapSharedJob(group: NonNullable<ReturnType<typeof findDirectoryJob>>): void {
    const job = this.supervisor!.job(group.id)
    if (!job) return
    try {
      this.supervisor!.reapJob(job.controlParent, job.id)
    } catch (error) {
      if (!isCollectedProcess(error) || !sharedJobConsumed(group)) throw error
    }
  }
  /** False when another worker collected the job first. */
  private async waitSharedRetirement(
    root: WorkerProcessTransport,
    group: NonNullable<ReturnType<typeof findDirectoryJob>>,
  ): Promise<boolean> {
    const wake = directoryWake(root.directory)
    for (;;) {
      const expected = Atomics.load(wake, 0)
      this.pump()
      if (this.supervisor!.jobRetired(group.id)) {
        const pending = loadUnlessCollected(group.pending)
        if (pending === undefined) return false
        if (pending === 0) return true
      }
      await atomicsWaitAsync(wake, 0, expected).value
    }
  }
  private async rejectAdmitted(
    transport: WorkerProcessTransport,
    error: unknown,
    codec: WorkerDescriptorCodec | undefined,
    receipt: SpawnReceipt,
    ready: { resolve(): void; reject(error: unknown): void },
    finalizer: SpawnFinalizer,
  ): Promise<void> {
    const state = workerProcessState(transport)
    // Discard is idempotent with imported descriptions released by failStart.
    const errors = (await this.rollbackAttach(receipt)).concat(
      this.discardResources(transport, codec),
    )
    this.pendingAdmittedCleanup.delete(state.pid)
    const cleanupError = combineCleanupErrors(errors, "Spawn transfer cleanup failed")
    if (errors.length === 0) {
      transport.bindings = []
      transport.resources = []
      ready.resolve()
    } else {
      this.failedCleanup.add(state.pid)
      ready.reject(cleanupError)
    }
    this.supervisor!.failStart(state.pid, error)
    if (finalizer.state === SpawnFinalizerState.ABANDONED) {
      if (this.supervisor?.hasPendingRetirement(state.pid)) {
        for (const err of errors) finalizer.recordAbandonedError(err)
        return
      }
      finalizer.settleAbandoned(cleanupError)
      return
    }
    if (transport.commandTransfer) this.throwCleanupErrors(errors, "Spawn transfer cleanup failed")
  }
  /** An unadmitted child's cleanup, after its refusal was published. */
  private async rejectSpawn(
    transport: WorkerProcessTransport,
    codec: WorkerDescriptorCodec | undefined,
    receipt: SpawnReceipt,
    cleanup: RejectedCleanup,
  ): Promise<void> {
    const state = workerProcessState(transport)
    const rollbackErrors = await this.rollbackAttach(receipt)
    if (rollbackErrors.length > 0) cleanup.rollbackFailure = { error: rollbackErrors[0] }
    const errors = rollbackErrors.concat(this.discardResources(transport, codec))
    cleanup.discardPending = false
    cleanup.resourcesReleased = errors.length === 0
    if (cleanup.resourcesReleased) {
      transport.bindings = []
      transport.resources = []
    }
    const cleanupError = combineCleanupErrors(errors, "Spawn transfer cleanup failed")
    if (cleanup.finalizer.abandoned) {
      this.finishAbandonedRejected(state.pid, cleanup.finalizer, cleanupError)
      return
    }
    if (transport.commandTransfer) {
      await this.fenceRejectedCommand(transport, state.pid, errors, cleanup.finalizer)
    } else {
      await this.fenceRejectedNonCommand(transport, state.pid, errors, cleanup.finalizer)
    }
    if (cleanup.finalizer.abandoned) {
      this.finishAbandonedRejected(state.pid, cleanup.finalizer, cleanupError)
      return
    }
    cleanup.fenced = true
    if (!cleanup.resourcesReleased) {
      if (this.disposed) cleanup.finalizer.fail(cleanupError)
      return
    }
    await this.finishRejectedProcess(transport, state.pid, state.job, cleanup)
  }
  private finishAbandonedRejected(pid: number, finalizer: SpawnFinalizer, error: unknown): void {
    this.dropBinding(pid)
    this.failedCleanup.delete(pid)
    this.rejectedCleanup.delete(pid)
    finalizer.settleAbandoned(error)
  }
  private failOrAbandonRejected(pid: number, finalizer: SpawnFinalizer, error: unknown): void {
    if (finalizer.abandoned) {
      this.finishAbandonedRejected(pid, finalizer, error)
      return
    }
    finalizer.fail(error)
  }
  private async fenceRejectedNonCommand(
    transport: WorkerProcessTransport,
    pid: number,
    errors: unknown[],
    finalizer: SpawnFinalizer,
  ): Promise<void> {
    try {
      await this.options.quiesce?.(pid, transport)
      await this.options.retireRejected?.(transport)
    } catch (error) {
      const failure = combineCleanupErrors(errors.concat(error), "Spawn transfer cleanup failed")
      this.failOrAbandonRejected(pid, finalizer, failure)
      throw failure
    }
  }
  private async fenceRejectedCommand(
    transport: WorkerProcessTransport,
    pid: number,
    errors: unknown[],
    finalizer: SpawnFinalizer,
  ): Promise<void> {
    try {
      await this.options.quiesce?.(pid, transport)
    } catch (error) {
      errors.push(error)
    }
    const failure = combineCleanupErrors(errors, "Spawn transfer cleanup failed")
    if (failure !== undefined) {
      this.failOrAbandonRejected(pid, finalizer, failure)
      throw failure
    }
    try {
      await this.options.retireRejected?.(transport)
    } catch (error) {
      this.failOrAbandonRejected(pid, finalizer, error)
      throw error
    }
  }
  private finishRejectedProcess(
    transport: WorkerProcessTransport,
    pid: number,
    job: number,
    cleanup: RejectedCleanup,
  ): Promise<void> | void {
    const confirm = (): void | Promise<void> => {
      if (cleanup.finalizer.state === SpawnFinalizerState.DISPOSAL) {
        confirmRejectedDirectory(transport)
        return
      }
      const pending = this.confirmDirectory(transport, false)
      if (!pending) return
      return pending.then((autoReaped) => {
        if (autoReaped) this.options.onAutoReaped?.()
      })
    }
    const afterTurn = () => {
      this.dropBinding(pid)
      this.failedCleanup.delete(pid)
      this.rejectedCleanup.delete(pid)
      this.publishRetirement(job)
    }
    if (cleanup.finalizer.state === SpawnFinalizerState.DISPOSAL) {
      cleanup.finalizer.finishDisposal(confirm, afterTurn)
      return
    }
    cleanup.finalizer.finishNormal(confirm, afterTurn)
    return cleanup.finalizer.done
  }
  /** The receipt's attach rollback, with its failure as a cleanup error. */
  private async rollbackAttach(receipt: SpawnReceipt): Promise<unknown[]> {
    try {
      await receipt.rollback()
      return []
    } catch (error) {
      this.report(error)
      return [error]
    }
  }
  private discardResources(
    transport: WorkerProcessTransport,
    codec?: WorkerDescriptorCodec,
  ): unknown[] {
    const errors: unknown[] = []
    for (const token of transport.resources) {
      try {
        if (this.options.discard) this.options.discard(token)
        else (codec ??= this.codec(transport)).discard(token)
      } catch (error) {
        errors.push(error)
        this.report(error)
      }
    }
    return errors
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.heldJobs.clear()
    this.accesses.dispose()
    const cleanup = new Map<number, { complete: boolean; finalizer?: SpawnFinalizer }>()
    for (const [pid, binding] of this.bindings) this.prepareDisposalBinding(pid, binding, cleanup)
    for (const handle of Array.from(this.bindings.values(), bindingHandle).concat(
      Array.from(this.queued.values()),
    )) {
      try {
        requestSignal(directoryState(handle).signals, 9)
      } catch (error) {
        if (!(error instanceof ProcessError)) throw error
      }
    }
    // A listener that throws while the pump drops a transport still leaves the rest of disposal.
    const failures = attemptEach([() => this.pump()])
    for (const [pid, binding] of this.bindings) this.disposeBindingResources(pid, binding, cleanup)
    this.rejectedCleanup.clear()
    this.execOwners.clear()
    // Through dropBinding, as a reap does, so every holder of a transport's lanes hears it. A
    // listener that throws still leaves every transport dropped and the broker unsubscribed.
    const dropped = attemptEach(
      Array.from(this.bindings.keys(), (pid) => () => this.dropBinding(pid)),
    )
    this.directories.clear()
    this.failedCleanup.clear()
    this.pendingAdmittedCleanup.clear()
    this.stopListening?.()
    this.stopListening = undefined
    throwFailures(failures.concat(dropped), "Process transport listeners failed during disposal")
  }
  private prepareDisposalBinding(
    pid: number,
    binding: BrokerProcessBinding,
    cleanup: Map<number, { complete: boolean; finalizer?: SpawnFinalizer }>,
  ): void {
    if (binding.kind !== "worker") return
    const { transport, finalizer } = binding
    const record = this.supervisor?.get(pid)
    if (!record) {
      if (finalizer?.state === "live") finalizer.untrackLive()
      else finalizer?.claimDisposal()
      return
    }
    const claimedDisposal = finalizer?.claimDisposal() ?? false
    if (finalizer && !claimedDisposal && finalizer.state !== SpawnFinalizerState.LIVE) return
    const gate = {
      complete: !this.failedCleanup.has(pid),
      finalizer: claimedDisposal ? finalizer : undefined,
    }
    cleanup.set(pid, gate)
    // Exit waiters resolve at the host-work fence even if the embedding immediately
    // disposes the supervisor and clears its event listeners. Retain shared identity
    // only, never descriptor tokens, adapter payloads, or the broker itself.
    const identity: WorkerProcessTransport = {
      kind: NodeKinds.DIRECTORY,
      generation: transport.generation,
      directory: transport.directory,
      lifetime: transport.lifetime,
      identity: transport.identity,
      slot: transport.slot,
      pid: transport.pid,
      bindings: [],
      resources: [],
      cwd: transport.cwd,
    }
    const supervisor = this.supervisor!
    try {
      confirmDisposedProcess(
        supervisor.waitForExit(record.parentPid, pid),
        identity,
        gate,
        this.options.onError,
        claimedDisposal ? finalizer : undefined,
        claimedDisposal ? () => supervisor.completeDisposedNoWorkerRetirement(pid) : undefined,
        finalizer?.state === "live" ? finalizer : undefined,
      )
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
      if (claimedDisposal) finalizer?.fail(error)
      else if (finalizer?.state === "live") finalizer.untrackLive()
    }
  }
  private disposeBindingResources(
    pid: number,
    binding: BrokerProcessBinding,
    cleanup: Map<number, { complete: boolean; finalizer?: SpawnFinalizer }>,
  ): void {
    if (binding.kind !== "worker") return
    const { transport, finalizer } = binding
    const rejected = this.rejectedCleanup.get(pid)
    if (this.pendingAdmittedCleanup.has(pid) || rejected?.discardPending) {
      wakeWorkerProcess(transport)
      return
    }
    const discardErrors = transport.resources.length ? this.discardResources(transport) : []
    const discardFailure = combineCleanupErrors(
      discardErrors,
      "Process transport disposal discard failed",
    )
    const released = discardErrors.length === 0
    if (released) {
      transport.bindings = []
      transport.resources = []
    }
    if (finalizer?.state === "abandoned") {
      this.disposeAbandonedBinding(pid, finalizer, rejected, discardErrors)
      wakeWorkerProcess(transport)
      return
    }
    const gate = cleanup.get(pid)
    if (gate && !released) {
      gate.complete = false
      gate.finalizer?.fail(discardFailure)
    }
    if (rejected) this.disposeRejectedBinding(pid, transport, rejected, released, discardFailure)
    wakeWorkerProcess(transport)
  }
  private disposeAbandonedBinding(
    pid: number,
    finalizer: SpawnFinalizer,
    rejected: RejectedCleanup | undefined,
    discardErrors: readonly unknown[],
  ): void {
    if ((rejected && !rejected.fenced) || this.supervisor?.hasPendingRetirement(pid)) {
      for (const error of discardErrors) finalizer.recordAbandonedError(error)
      return
    }
    const abandonErrors = rejected?.rollbackFailure
      ? [rejected.rollbackFailure.error].concat(discardErrors)
      : discardErrors
    finalizer.settleAbandoned(
      combineCleanupErrors(abandonErrors, "Process transport disposal discard failed"),
    )
  }
  private disposeRejectedBinding(
    pid: number,
    transport: WorkerProcessTransport,
    rejected: RejectedCleanup,
    released: boolean,
    discardFailure: unknown,
  ): void {
    if (rejected.rollbackFailure) {
      rejected.finalizer.fail(rejected.rollbackFailure.error)
      return
    }
    if (!released) {
      rejected.finalizer.fail(discardFailure)
      return
    }
    rejected.resourcesReleased = true
    // The finalizer observes its own `done`, which is all this returns.
    if (rejected.fenced) void this.finishRejectedProcess(transport, pid, rejected.job, rejected)
  }
  private trace(
    transport: WorkerProcessTransport,
    stage: ProcessAdmissionEvent["stage"],
    reason?: ProcessAdmissionEvent["reason"],
  ): void {
    if (this.options.onAdmission)
      reportProcessAdmission(
        this.options.onAdmission,
        workerProcessState(transport),
        stage,
        reason,
        workerProcessDirectoryId(transport),
      )
  }
  private report(error: unknown): void {
    try {
      this.options.onError?.(error)
    } catch {
      /* Diagnostics never own cleanup. */
    }
  }
}
