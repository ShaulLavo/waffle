import { admitProcessObservation, captureNativeReturn } from "./observation.js";
import {
  directoryState,
  directoryHasProcessSibling,
  peekDirectoryJob,
  peekDirectoryProcess,
  probeDirectoryJob,
  probeDirectoryLogicalPid,
  probeDirectoryProcess,
} from "./directory.js";
import { allocateSharedControl } from "../memory/control.ts";
import {
  isInstance,
  isSharedArrayBuffer,
  isInt32Array,
  Int32ArrayConstructor,
  atomicsAdd,
  atomicsNotify,
  objectFreeze,
  typedArrayBuffer,
  typedArrayLength,
} from "./intrinsics.ts";
import {
  ExecutableFormatError,
  spawnError,
  startFailure,
  startFailureErrno,
} from "./start-failure.js";
import { describeStartError } from "./start-diagnostic.ts";
import { executableAccessResult, MAX_ACCESS_REQUESTS } from "./access.js";
import { TaggedCells, type ControlCells, controlLoad } from "./control.js";
import {
  checkedSignalNumber,
  defaultSignalTerminates,
  createSignalState,
  resetImageSignals,
  requestSignal,
} from "./signals.js";
import {
  DescriptorTable,
  MAX_DESCRIPTOR,
  OpenDescription,
  type Descriptor,
} from "../core/descriptors.js";
import { ExecutableRegistry, type CommandPrograms, type ResolvedExecutable } from "./registry.js";
import {
  ProcessTable,
  type ProcessJob,
  type ProcessRecord,
  type ProcessImage,
  type ProcessReplacement,
  createProcessImage,
} from "./table.js";
import {
  OutcomeCell,
  claimOutcome,
  outcomeWord,
  readOutcome,
  markStarted,
  startStatus,
  readStartDiagnostic,
} from "./outcome.js";
import {
  ProcessErrno,
  ProcessError,
  Signal,
  checkedKillSignal,
  checkedJobLifetime,
  checkedProcessCwd,
  snapshotSpawnWorker,
  checkedProcessKind,
  snapshotLogicalProcessIdentity,
  type AdmittedSpawnReservation,
  type JobLifetime,
  type ProcessKind,
  type LogicalProcessIdentity,
  type ChildExitEvent,
  type ProcessContext,
  type ProcessLifecycle,
  type CommandProcessContext,
  type ProcessExit,
  type DescriptorBinding,
  type ProcessHandle,
  type SpawnRequest,
  type ExecRequest,
  type SpawnReservation,
  type SharedJobIdentity,
} from "./types.js";

function addWakeListener(
  registry: Map<number, Set<() => void>>,
  id: number,
  wake: Int32Array,
): () => void {
  let listeners = registry.get(id);
  if (!listeners) registry.set(id, (listeners = new Set()));
  const listener = () => {
    atomicsAdd(wake, 0, 1);
    atomicsNotify(wake, 0);
  };
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) registry.delete(id);
  };
}

interface AccessRequest {
  result?: number;
  wake?: Int32Array;
}
interface ProcessAccesses {
  next: number;
  requests: Map<number, AccessRequest>;
}

export interface SupervisorOptions {
  registry: ExecutableRegistry;
  /** Defined for a page-owned command root: the programs its tree may run. Such a root also
   * joins its descendants' cleanup, so a descriptor disposal failure fails its fence. */
  commandPrograms?(rootPid: number | undefined): CommandPrograms | undefined;
  launch(context: ProcessContext): ProcessHandle | Promise<ProcessHandle>;
  launchCommand?(context: CommandProcessContext): ProcessHandle | Promise<ProcessHandle>;
  /** Emit while inherited output is owned; an asynchronous sink must stop when active is false.
   * Disposal cancels this ownership even if a custom sink never settles its promise. */
  startFailed?(pid: number, error: unknown, active: () => boolean): void | Promise<void>;
  table?: ProcessTable;
  /** Message-bearing hosts defer exits and startup failures until ordered output/error messages drain.
   * Signals, host-selected executor failures and explicit disposal never wait for this acknowledgement.
   */
  canConfirmExit?(pid: number): boolean;
  /** Fence admitted filesystem and adapter work after revocation. Every exit confirmation
   * waits for this hook, but never for physical worker termination.
   */
  quiesce?(pid: number): void | Promise<void>;
  /** Join physical adapter ownership not represented by a successfully returned launch handle. */
  retire?(pid: number): void | Promise<void>;
  /** The image owner joins its exact accepted adapter handle and native resources before release. */
  stopImage?(pid: number, generation: number, active: () => boolean): Promise<void>;
  /** Synchronous owner transition after full resolution, before irreversible signal reset. */
  commitReplacement?(
    pid: number,
    generation: number,
    resolved: ResolvedExecutable,
  ): { rollback(): void } | undefined;
  replacementFailed?(pid: number, error: unknown): void;
  staleImage?(pid: number, generation: number): void;
  /** Cleanup failures are diagnostics, never a reason to leave peers blocked or skip teardown. */
  onError?(error: unknown): void;
}
export interface RootProcessOptions extends SpawnReservation {
  /** Initial root cwd; omitted roots explicitly start at /. */
  cwd?: string;
  descriptors?: DescriptorTable;
  foreground?: boolean;
}
function signalWord(source?: ControlCells | SharedArrayBuffer): ControlCells {
  const word =
    isInstance(source, TaggedCells) || isInt32Array(source)
      ? source
      : new Int32ArrayConstructor(source ?? allocateSharedControl(4));
  if (
    !isSharedArrayBuffer(isInstance(word, TaggedCells) ? word.buffer : typedArrayBuffer(word)) ||
    (isInstance(word, TaggedCells) ? word.length : typedArrayLength(word)) !== 1
  )
    throw new TypeError("signal word must be one shared int32");
  return word;
}
function validFd(fd: number): boolean {
  return Number.isInteger(fd) && fd >= 0 && fd <= MAX_DESCRIPTOR;
}
function snapshot(
  spec: SpawnRequest,
  selection: Pick<SpawnRequest, "job" | "jobLifetime">,
): Readonly<SpawnRequest> {
  // Own all mutable request data before returning to the guest's synchronous spawn call.
  return {
    executable: spec.executable,
    processKind: checkedProcessKind(spec.processKind),
    argv: spec.argv.slice(),
    env: { ...spec.env },
    cwd: checkedProcessCwd(spec.cwd),
    job: selection.job,
    ...(selection.jobLifetime === undefined ? {} : { jobLifetime: selection.jobLifetime }),
    fds: spec.fds.map((binding) => ({ ...binding })),
    ...snapshotSpawnWorker(spec.worker),
  };
}

function checkInheritedDescriptor(table: DescriptorTable, fd: number): void {
  const source = table.get(fd);
  if (!source) throw new ProcessError(ProcessErrno.BADF, `missing parent descriptor ${fd}`);
  if (source.resource.kind === "socket")
    throw new ProcessError(ProcessErrno.NOTSUP, "socket inheritance is unsupported");
}

function descriptorForProcess(
  source: Descriptor,
  pid: number,
  revocations: Set<() => void>,
): Descriptor {
  const resource = source.resource;
  if ((resource.kind !== "pipe" && resource.kind !== "terminal") || !resource.forProcess)
    return source;
  const owned = resource.forProcess(pid);
  const target =
    owned === resource
      ? source
      : {
          ...source,
          resource: owned,
          description: new OpenDescription(owned, () => owned.close?.()),
        };
  if (owned.revoke) revocations.add(() => owned.revoke!());
  return target;
}

function inheritSpawnDescriptors(
  pid: number,
  bindings: readonly DescriptorBinding[],
  parentDescriptors: DescriptorTable,
  descriptors: DescriptorTable,
  revocations: Set<() => void>,
): void {
  const inherited = new Map<OpenDescription, Descriptor>();
  for (const binding of bindings) {
    const source = parentDescriptors.get(binding.parent)!;
    let target = inherited.get(source.description);
    if (!target) {
      target = descriptorForProcess(source, pid, revocations);
      inherited.set(source.description, target);
    }
    descriptors.inherit(binding.child, {
      ...target,
      rightsBase: source.rightsBase,
      rightsInheriting: source.rightsInheriting,
    });
  }
}

/** Responsive control plane. launch must hand execution to a worker, never run a guest inline. */
export class ProcessSupervisor {
  readonly table: ProcessTable;
  private readonly options: SupervisorOptions;
  private readonly listeners = new Set<(event: ChildExitEvent) => void>();
  private readonly jobReadiness = new Set<(job: number) => boolean>();
  private readonly jobReapListeners = new Set<(job: number) => void>();
  private readonly childAccess = new Set<(pid: number, consume: boolean) => boolean>();
  private readonly jobReapClaims = new Set<(job: number) => boolean>();
  private readonly quiescentListeners = new Set<(event: ChildExitEvent) => void>();
  private readonly jobListeners = new Map<number, Set<() => void>>();
  private readonly cleanupListeners = new Map<number, Set<() => void>>();
  private readonly startListeners = new Map<number, Set<() => void>>();
  private disposed = false;
  private readonly accesses = new WeakMap<ProcessImage, ProcessAccesses>();
  /** Retain revoked records and late handles if their safety fence rejects, even after disposal. */
  private readonly finishing = new Map<number, ProcessRecord>();
  private readonly startFailures = new WeakSet<ProcessRecord>();
  private readonly startupDrains = new Map<ProcessRecord, () => void>();
  private readonly consumers = new Map<number, Set<ProcessRecord>>();
  private readonly retireListeners = new Set<(job: number) => void>();
  private readonly ownedClosures = new WeakMap<ProcessJob, Promise<void>>();
  /** Caller-fatal jobs a legacy wait collected while their owner was undecided and a member's
   * physical stop was still pending. Their captured debt stays in the owner's fatal barrier. */
  private readonly collectedOwned = new Map<number, ProcessJob>();
  private readonly ownedCleanup = new Set<
    (pid: number, result: ProcessExit) => void | Promise<void>
  >();
  constructor(options: SupervisorOptions) {
    this.options = options;
    this.table = options.table ?? new ProcessTable();
  }
  get(pid: number): ProcessRecord | undefined {
    return this.table.get(pid);
  }
  job(id: number) {
    return this.table.job(id);
  }
  jobOf(pid: number): number {
    return this.table.require(pid).job;
  }
  registerOwnedJobCleanup(
    cleanup: (pid: number, result: ProcessExit) => void | Promise<void>,
  ): () => void {
    this.ownedCleanup.add(cleanup);
    return () => {
      this.ownedCleanup.delete(cleanup);
    };
  }
  onJobRetirement(listener: (job: number) => void): () => void {
    this.retireListeners.add(listener);
    return () => {
      this.retireListeners.delete(listener);
    };
  }
  /** Page-owner shutdown hook. The caller has already fenced every consumer's filesystem
   * and adapter work. Start physical stops without waiting for parent result publication. */
  retireFencedProcesses(): Promise<void> {
    if (!this.disposed) throw new ProcessError(ProcessErrno.INVAL, "process service is still live");
    const handles: Promise<void>[] = [];
    for (const records of this.consumers.values()) this.addFencedHandles(records, handles);
    return Promise.all(handles).then(() => {});
  }
  private addFencedHandles(records: ReadonlySet<ProcessRecord>, handles: Promise<void>[]): void {
    for (const record of records) if (record.revoked) handles.push(this.stopHandle(record).handle);
  }
  jobCleanupReady(callerPid: number, jobId: number): boolean {
    this.accessOwner(callerPid);
    const job = this.requireWaitJob(callerPid, jobId);
    if (this.table.get(callerPid)?.job === jobId)
      throw new ProcessError(ProcessErrno.INVAL, "cannot cleanup-wait the caller's job");
    const retired = this.jobRetired(jobId);
    return this.jobIsEmpty(job) && retired;
  }
  jobRetired(jobId: number): boolean {
    const consumers = this.consumers.get(jobId);
    if (!consumers) return true;
    let complete = true;
    for (const record of consumers) {
      if (record.image.request === null)
        throw new ProcessError(
          ProcessErrno.NOTSUP,
          "external root has no supervised physical-stop handle",
        );
      if (record.retirement?.kind === "failed")
        throw new ProcessError(29, "process physical retirement failed");
      if (!record.retirement) complete = false;
    }
    return complete;
  }
  /** A guest wait can consume its job while its physical stops remain in this owner. */
  rootConsumersRetired(rootPid: number): boolean {
    let complete = true;
    for (const records of this.consumers.values()) {
      for (const record of records) {
        if (record.rootPid !== rootPid || record.pid === rootPid) continue;
        if (record.retirement?.kind === "failed") throw record.retirement.error;
        if (!record.retirement) complete = false;
      }
    }
    return complete;
  }

  cwd(pid: number): string {
    return this.accessOwner(pid).image.cwd;
  }
  private accessOwner(pid: number): ProcessRecord {
    const record = this.table.get(pid);
    if (this.disposed || !record || record.revoked || readOutcome(record.outcome))
      throw new ProcessError(ProcessErrno.SRCH, "querying process has exited");
    return record;
  }
  /** Submission owns only metadata, never descriptors, workers or compiled modules. */
  accessStart(pid: number, path: string, cwd: string, wake?: Int32Array): number {
    const record = this.accessOwner(pid);
    const image = record.image;
    if (!path || path.includes("\0") || !cwd.startsWith("/") || cwd.includes("\0"))
      throw new ProcessError(ProcessErrno.INVAL, "invalid executable query");
    if (wake && (!isSharedArrayBuffer(typedArrayBuffer(wake)) || typedArrayLength(wake) !== 1))
      throw new TypeError("access wake must be one shared int32");
    let owner = this.accesses.get(image);
    if (!owner) {
      this.accesses.set(image, (owner = { next: 1, requests: new Map() }));
      this.registerImageRevocation(record, image, () => {
        owner!.requests.clear();
        this.accesses.delete(image);
      });
    }
    if (owner.requests.size >= MAX_ACCESS_REQUESTS || owner.next > 0x7fffffff)
      return -ProcessErrno.AGAIN;
    const id = owner.next++,
      request: AccessRequest = { wake };
    owner.requests.set(id, request);
    void this.checkAccess(pid, image, id, path, cwd, owner, request);
    return id;
  }
  private async checkAccess(
    pid: number,
    image: ProcessImage,
    id: number,
    path: string,
    cwd: string,
    owner: ProcessAccesses,
    request: AccessRequest,
  ): Promise<void> {
    const active = () => {
      if (this.accessOwner(pid).image !== image || image.phase !== "current")
        throw new ProcessError(ProcessErrno.BADF, "executable query image was replaced");
      if (owner.requests.get(id) !== request)
        throw new ProcessError(ProcessErrno.BADF, "executable query was cancelled");
    };
    let result = 0;
    try {
      active();
      await this.options.registry.check(path, cwd, active);
      active();
    } catch (error) {
      result = executableAccessResult(error);
    }
    // Revocation/cancel removes the exact request before a late lookup can publish.
    if (owner.requests.get(id) !== request) return;
    const record = this.table.get(pid);
    if (!record || record.image !== image || record.revoked || readOutcome(record.outcome)) {
      owner.requests.clear();
      this.accesses.delete(image);
      return;
    }
    request.result = result;
    if (request.wake) {
      atomicsAdd(request.wake, 0, 1);
      atomicsNotify(request.wake, 0);
    }
  }
  private access(pid: number, id: number): { owner: ProcessAccesses; request: AccessRequest } {
    const image = this.accessOwner(pid).image;
    const owner = this.accesses.get(image),
      request = owner?.requests.get(id);
    if (!owner || !request) throw new ProcessError(ProcessErrno.BADF, "unknown executable query");
    return { owner, request };
  }
  accessReady(pid: number, id: number): boolean {
    return this.access(pid, id).request.result !== undefined;
  }
  accessTake(pid: number, id: number): number {
    const { owner, request } = this.access(pid, id);
    if (request.result === undefined) return -ProcessErrno.AGAIN;
    owner.requests.delete(id);
    return request.result;
  }
  accessCancel(pid: number, id: number): number {
    this.access(pid, id).owner.requests.delete(id);
    return 0;
  }
  private requireLiveCaller(callerPid: number): ProcessRecord {
    const caller = this.table.require(callerPid);
    if (this.disposed || caller.result !== null || readOutcome(caller.outcome))
      throw new ProcessError(ProcessErrno.SRCH, "process has exited");
    return caller;
  }
  private callerDirectory(caller: ProcessRecord): SharedArrayBuffer | undefined {
    return isInstance(caller.outcome, OutcomeCell) ? caller.outcome.validity.buffer : undefined;
  }
  private isLiveDirectoryRecord(record: ProcessRecord): boolean {
    return (
      !isInstance(record.outcome, OutcomeCell) ||
      peekDirectoryProcess(record.outcome.validity.buffer, record.pid) !== undefined
    );
  }
  private isLiveDirectoryJob(jobId: number): boolean {
    const directory = this.table.jobDirectory(jobId);
    return !directory || peekDirectoryJob(directory, jobId) !== undefined;
  }
  private controls(callerPid: number, pid: number): boolean {
    let target: number | undefined = pid;
    while (target !== undefined && target !== 0) {
      if (target === callerPid) return true;
      target = this.table.parentOf(target);
    }
    return false;
  }
  /** Guest adapters may signal themselves and descendants, never a sibling or ancestor. */
  canSignal(callerPid: number, pid: number): boolean {
    const caller = this.requireLiveCaller(callerPid);
    const target = this.table.require(pid);
    if (caller.rootPid === undefined || target.rootPid !== caller.rootPid)
      throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
    return this.controls(callerPid, pid);
  }
  /** Signal 0 execution-handle probe: authoritative shared directory for directory-backed targets. */
  canProbe(callerPid: number, pid: number): boolean {
    const caller = this.requireLiveCaller(callerPid);
    const target = this.table.get(pid);
    if (target) {
      if (caller.rootPid === undefined || target.rootPid !== caller.rootPid)
        throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
      if (isInstance(target.outcome, OutcomeCell)) {
        if (!peekDirectoryProcess(target.outcome.validity.buffer, pid))
          throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
        return (
          this.controls(callerPid, pid) ||
          probeDirectoryProcess(target.outcome.validity.buffer, callerPid, pid)
        );
      }
      return this.controls(callerPid, pid);
    }
    const directory = this.callerDirectory(caller);
    if (directory) return probeDirectoryProcess(directory, callerPid, pid);
    throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
  }
  /** Probe a logical process PID P across live and uncollected zombie members. */
  canSignalProcess(callerPid: number, processId: number): boolean {
    const caller = this.requireLiveCaller(callerPid);
    if (
      caller.rootPid === undefined ||
      !Number.isInteger(processId) ||
      processId <= 0 ||
      processId > 0x7fffffff
    )
      throw new ProcessError(ProcessErrno.SRCH, `unknown process ${processId}`);
    let found = false;
    for (const record of this.table.values()) {
      if (
        record.rootPid !== caller.rootPid ||
        record.processIdentity.pid !== processId ||
        !this.isLiveDirectoryRecord(record)
      )
        continue;
      found = true;
      if (this.controls(callerPid, record.pid)) return true;
    }
    const directory = this.callerDirectory(caller);
    if (directory) {
      try {
        if (probeDirectoryLogicalPid(directory, callerPid, processId)) return true;
        found = true;
      } catch (error) {
        if (!(error instanceof ProcessError) || error.errno !== ProcessErrno.SRCH) throw error;
      }
    }
    if (!found) throw new ProcessError(ProcessErrno.SRCH, `unknown process ${processId}`);
    return false;
  }
  canSignalJob(callerPid: number, jobId: number): boolean {
    const caller = this.requireLiveCaller(callerPid);
    const job = this.table.job(jobId);
    if (!job || caller.rootPid === undefined || job.rootPid !== caller.rootPid)
      throw new ProcessError(ProcessErrno.SRCH, `unknown job ${jobId}`);
    return job.controlParent === callerPid;
  }
  /** Signal 0 job probe: authoritative shared directory for directory-backed jobs. */
  canProbeJob(callerPid: number, jobId: number): boolean {
    const caller = this.requireLiveCaller(callerPid);
    const job = this.table.job(jobId);
    if (job) {
      if (caller.rootPid === undefined || job.rootPid !== caller.rootPid)
        throw new ProcessError(ProcessErrno.SRCH, `unknown job ${jobId}`);
      const directory = this.table.jobDirectory(jobId);
      if (directory) {
        if (!peekDirectoryJob(directory, jobId))
          throw new ProcessError(ProcessErrno.SRCH, `unknown job ${jobId}`);
        return job.controlParent === callerPid || probeDirectoryJob(directory, callerPid, jobId);
      }
      return job.controlParent === callerPid;
    }
    const directory = this.callerDirectory(caller);
    if (directory) return probeDirectoryJob(directory, callerPid, jobId);
    throw new ProcessError(ProcessErrno.SRCH, `unknown job ${jobId}`);
  }
  /** A job is controlled by its owner and every live or retained ancestor of that owner. */
  canWaitJob(callerPid: number, jobId: number): boolean {
    // A synchronously accepted worker reap can reach the page after its caller was reaped
    // by an ancestor. Retained identities still authenticate that queued owner-chain action.
    if (this.table.parentOf(callerPid) === undefined)
      throw new ProcessError(ProcessErrno.SRCH, `unknown process ${callerPid}`);
    const job = this.table.job(jobId);
    if (!job)
      throw new ProcessError(
        this.table.wasJob(jobId) ? ProcessErrno.CHILD : ProcessErrno.SRCH,
        `unknown or reaped job ${jobId}`,
      );
    const seen = new Set<number>();
    let owner: number | undefined = job.controlParent;
    while (owner !== undefined && owner !== 0 && !seen.has(owner)) {
      if (owner === callerPid) return true;
      seen.add(owner);
      owner = this.table.parentOf(owner);
    }
    return false;
  }
  private requireWaitJob(callerPid: number, jobId: number) {
    const job = this.table.job(jobId);
    if (!job)
      throw new ProcessError(
        this.table.wasJob(jobId) ? ProcessErrno.CHILD : ProcessErrno.SRCH,
        `unknown or reaped job ${jobId}`,
      );
    if (!this.canWaitJob(callerPid, jobId))
      throw new ProcessError(63, `job ${jobId} is outside the caller's owner chain`);
    return job;
  }
  private jobIsEmpty(job: ProcessJob, internal = false): boolean {
    try {
      if (
        !Array.from(this.jobReadiness).every((check) => check(job.id)) ||
        job.pendingMembers !== 0
      )
        return false;
      return this.table.confirmJobOutcome(job.id) !== null;
    } catch (error) {
      // A blocked worker can claim the shared job immediately after safe publication.
      // Public waiters see CHILD; internal wake/cleanup bookkeeping must not fail for it.
      if (
        internal &&
        error instanceof ProcessError &&
        (error.errno === ProcessErrno.CHILD || error.errno === ProcessErrno.SRCH)
      )
        return false;
      throw error;
    }
  }
  /** Controller adapters include accepted reservations not yet admitted to the local table. */
  registerJobReadiness(check: (job: number) => boolean): () => void {
    this.jobReadiness.add(check);
    return () => {
      this.jobReadiness.delete(check);
    };
  }
  /** A shared controller atomically claims consumption before any local records are removed. */
  registerJobReapClaim(claim: (job: number) => boolean): () => void {
    this.jobReapClaims.add(claim);
    return () => {
      this.jobReapClaims.delete(claim);
    };
  }
  /** Shared adapters observe retained child authority or atomically claim its collection. */
  registerChildAccess(check: (pid: number, consume: boolean) => boolean): () => void {
    this.childAccess.add(check);
    return () => {
      this.childAccess.delete(check);
    };
  }
  onJobReap(listener: (job: number) => void): () => void {
    this.jobReapListeners.add(listener);
    return () => {
      this.jobReapListeners.delete(listener);
    };
  }
  jobEmpty(callerPid: number, jobId: number): boolean {
    const job = this.requireWaitJob(callerPid, jobId);
    return this.jobIsEmpty(job);
  }
  registerJobWake(callerPid: number, jobId: number, wake: Int32Array): () => void {
    if (!isSharedArrayBuffer(typedArrayBuffer(wake)) || typedArrayLength(wake) !== 1)
      throw new TypeError("job wake must be one shared int32");
    this.requireWaitJob(callerPid, jobId);
    return addWakeListener(this.jobListeners, jobId, wake);
  }
  registerJobCleanupWake(callerPid: number, jobId: number, wake: Int32Array): () => void {
    if (!isSharedArrayBuffer(typedArrayBuffer(wake)) || typedArrayLength(wake) !== 1)
      throw new TypeError("cleanup wake must be one shared int32");
    this.requireWaitJob(callerPid, jobId);
    return addWakeListener(this.cleanupListeners, jobId, wake);
  }
  createRoot(options: RootProcessOptions = {}): number {
    if (this.disposed) throw new ProcessError(ProcessErrno.SRCH, "supervisor is disposed");
    if (options.job !== undefined && this.table.job(options.job)?.jobLifetime === "caller-fatal")
      throw new ProcessError(ProcessErrno.NOTSUP, "external roots cannot join caller-fatal jobs");
    const initialCwd = options.cwd;
    const cwd = checkedProcessCwd(initialCwd === undefined ? "/" : initialCwd);
    const pid = options.pid ?? this.table.identities.pid();
    this.table.checkPid(pid, options.outcome);
    const interrupt = signalWord(options.interrupt),
      requestedSignal = signalWord(options.requestedSignal),
      outcome = outcomeWord(options.outcome),
      signalState = createSignalState(options.signalState);
    const observation = admitProcessObservation(pid, outcome, options.observation);
    // Explicit root ids may share an existing job, as with an externally reserved guest root.
    const job =
      options.job !== undefined && this.table.job(options.job)
        ? this.table.job(options.job)!
        : this.table.createJob(
            pid,
            options.foreground ?? true,
            options.job,
            isInstance(options.outcome, OutcomeCell)
              ? {
                  ownerPid: pid,
                  rootPid: pid,
                  leaderPid: pid,
                  outcome: options.outcome,
                  foreground: options.foreground ?? true,
                }
              : undefined,
            "independent",
            pid,
          );
    this.table.insert(
      {
        pid,
        parentPid: 0,
        processKind: "process",
        processIdentity: snapshotLogicalProcessIdentity({ pid, parentPid: 0 }),
        job: job.id,
        image: createProcessImage(1, cwd, options.descriptors ?? new DescriptorTable(), null),
        interrupt,
        requestedSignal,
        signalState,
        outcome,
        observation,
        state: "running",
        result: null,
        jobSafe: false,
        signal: 0,
        revoked: false,
        revocations: new Set(),
        waiters: new Set(),
      },
      isInstance(options.outcome, OutcomeCell),
    );
    this.trackConsumer(this.table.require(pid));
    return pid;
  }
  reserveSpawn(parentPid: number, spec: SpawnRequest, reservation: SpawnReservation = {}): number {
    try {
      return this.reserveProcess(parentPid, spec, reservation, false);
    } catch (error) {
      throw spawnError(error);
    }
  }
  /** Controller-only adoption of a spawn accepted before lazy supervisor activation.
   * Admission and descriptor retention must already have happened while the parent was live.
   * Shared state is adopted unchanged; a preclaimed child outcome still prevents launch.
   */
  reserveAdmittedSpawn(
    parentPid: number,
    spec: SpawnRequest,
    reservation: AdmittedSpawnReservation,
    retainedDescriptors?: DescriptorTable,
    jobIdentity?: SharedJobIdentity,
  ): number {
    return this.reserveProcess(
      parentPid,
      spec,
      reservation,
      true,
      retainedDescriptors,
      jobIdentity,
    );
  }
  private reserveProcess(
    parentPid: number,
    spec: SpawnRequest,
    reservation: SpawnReservation,
    admitted: boolean,
    retainedDescriptors?: DescriptorTable,
    jobIdentity?: SharedJobIdentity,
  ): number {
    if (this.disposed) throw new ProcessError(ProcessErrno.SRCH, "supervisor is disposed");
    const selector = spec.job;
    const requestedLifetime = spec.jobLifetime;
    const jobLifetime = checkedJobLifetime(selector, requestedLifetime);
    const processKind = checkedProcessKind(spec.processKind);
    if (!admitted && reservation.processIdentity !== undefined)
      throw new ProcessError(ProcessErrno.INVAL, "ordinary spawn cannot override process identity");
    const capturedIdentity = admitted
      ? this.admittedIdentity(parentPid, spec, reservation)
      : undefined;
    const parent = this.table.get(parentPid);
    const parentImage = parent?.image;
    this.checkSpawnParent(parentPid, parent, processKind, admitted, retainedDescriptors);
    const parentDescriptors = retainedDescriptors ?? parent!.image.descriptors;
    if (!Number.isInteger(selector) || selector < -1)
      throw new ProcessError(ProcessErrno.INVAL, "invalid job selection");
    const bindings = new Set<number>();
    for (const binding of spec.fds) {
      if (!validFd(binding.child) || !validFd(binding.parent) || bindings.has(binding.child)) {
        throw new ProcessError(ProcessErrno.INVAL, "invalid or duplicate descriptor binding");
      }
      checkInheritedDescriptor(parentDescriptors, binding.parent);
      bindings.add(binding.child);
    }
    const interrupt = signalWord(reservation.interrupt),
      requestedSignal = signalWord(reservation.requestedSignal),
      outcome = outcomeWord(reservation.outcome),
      signalState = createSignalState(reservation.signalState);
    const request = snapshot(
      { ...spec, processKind },
      { job: selector, jobLifetime: requestedLifetime },
    );
    const pid = reservation.pid ?? this.table.identities.pid();
    const processIdentity = this.spawnIdentity(pid, processKind, parent, capturedIdentity);
    this.table.checkPid(pid, admitted ? reservation.outcome : undefined);
    const observation = admitProcessObservation(pid, outcome, reservation.observation);
    const { job, createdJob } = this.resolveSpawnJob(
      parentPid,
      parent,
      selector,
      jobLifetime,
      reservation,
      jobIdentity,
    );
    if (jobIdentity) this.table.adoptJobIdentity(job, jobIdentity);
    this.checkJobAdmission(job, admitted);
    const descriptors = new DescriptorTable();
    const revocations = new Set<() => void>();
    try {
      inheritSpawnDescriptors(pid, request.fds, parentDescriptors, descriptors, revocations);
      this.checkThreadPublication(parent, parentImage, processKind, admitted);
      this.table.insert(
        {
          pid,
          parentPid,
          processKind,
          processIdentity,
          job,
          image: createProcessImage(1, request.cwd, descriptors, request, revocations),
          controlParent: reservation.controlParent,
          rootPid: reservation.rootPid,
          interrupt,
          requestedSignal,
          signalState,
          outcome,
          state: "reserved",
          result: null,
          jobSafe: false,
          signal: 0,
          observation,
          nativeReturn: reservation.nativeReturn ?? captureNativeReturn(observation),
          revoked: false,
          revocations: new Set(),
          waiters: new Set(),
        },
        admitted,
      );
      this.trackConsumer(this.table.require(pid));
    } catch (error) {
      this.disposeDescriptors(descriptors);
      if (createdJob) this.table.removeEmptyJob(job);
      throw error;
    }
    return pid;
  }
  private resolveSpawnJob(
    parentPid: number,
    parent: ProcessRecord | undefined,
    selector: number,
    jobLifetime: JobLifetime,
    reservation: SpawnReservation,
    jobIdentity?: SharedJobIdentity,
  ): { job: number; createdJob: boolean } {
    const rootPid = reservation.rootPid ?? parent?.rootPid;
    const job = reservation.job ?? (selector > 0 ? selector : undefined);
    if (job === undefined) {
      const group = this.table.createJob(
        parentPid,
        selector === 0,
        undefined,
        undefined,
        jobLifetime,
        rootPid,
      );
      group.controlParent = reservation.controlParent ?? parentPid;
      return { job: group.id, createdJob: true };
    }
    if (this.table.job(job)) return { job, createdJob: false };
    if (reservation.job === undefined)
      throw new ProcessError(ProcessErrno.SRCH, `unknown job ${job}`);
    this.table.createJob(
      jobIdentity?.ownerPid ?? parentPid,
      jobIdentity?.foreground ?? selector === 0,
      job,
      jobIdentity,
      jobLifetime,
      rootPid,
    );
    return { job, createdJob: true };
  }
  private checkSpawnParent(
    parentPid: number,
    parent: ProcessRecord | undefined,
    kind: ProcessKind,
    admitted: boolean,
    retained: DescriptorTable | undefined,
  ): void {
    // Accepted transfers keep their captured ancestry after their creator is collected.
    if (!parent && (!admitted || !retained))
      throw new ProcessError(ProcessErrno.SRCH, `unknown process ${parentPid}`);
    if (admitted) return;
    if (parent!.result || parent!.signal === Signal.SIGKILL || readOutcome(parent!.outcome))
      throw new ProcessError(ProcessErrno.SRCH, "parent process has exited or is being killed");
    if (kind === "thread") this.checkThreadImage(parent!, parent!.image);
  }
  private checkThreadPublication(
    parent: ProcessRecord | undefined,
    image: ProcessImage | undefined,
    kind: ProcessKind,
    admitted: boolean,
  ): void {
    if (admitted || kind !== "thread") return;
    if (
      this.table.get(parent!.pid) !== parent ||
      parent!.image !== image ||
      image!.phase !== "current" ||
      parent!.revoked ||
      readOutcome(parent!.outcome)
    )
      throw new ProcessError(ProcessErrno.SRCH, "spawning image is no longer current");
    this.checkThreadImage(parent!, image!);
  }
  private checkThreadImage(parent: ProcessRecord, image: ProcessImage): void {
    if (image.phase !== "current")
      throw new ProcessError(ProcessErrno.SRCH, "spawning image is retiring");
    if (parent.observation.kind !== "directory") return;
    if (controlLoad(directoryState(parent.observation).imageAdmission) !== image.generation)
      throw new ProcessError(ProcessErrno.SRCH, "spawning image admission is closed");
  }
  private spawnIdentity(
    pid: number,
    kind: ProcessKind,
    parent: ProcessRecord | undefined,
    captured: LogicalProcessIdentity | undefined,
  ): LogicalProcessIdentity {
    const pair =
      captured ??
      snapshotLogicalProcessIdentity(
        kind === "thread"
          ? parent!.processIdentity
          : { pid, parentPid: parent!.processIdentity.pid },
      );
    if (kind === "process" && pair.pid !== pid)
      throw new ProcessError(ProcessErrno.INVAL, "process leader must own its execution identity");
    return pair;
  }
  private admittedIdentity(parentPid: number, spec: SpawnRequest, reservation: SpawnReservation) {
    const pair = snapshotLogicalProcessIdentity(reservation.processIdentity!);
    const observation = reservation.observation;
    if (observation?.kind !== "directory")
      throw new ProcessError(
        ProcessErrno.INVAL,
        "admitted spawn requires a published directory row",
      );
    const state = directoryState(observation);
    if (
      state.parentPid !== parentPid ||
      reservation.pid !== state.pid ||
      checkedProcessKind(spec.processKind) !== state.processKind ||
      pair.pid !== state.processIdentity.pid ||
      pair.parentPid !== state.processIdentity.parentPid
    )
      throw new ProcessError(
        ProcessErrno.INVAL,
        "admitted process identity conflicts with published row",
      );
    return pair;
  }
  /** Existing consumer records survive logical collection until full physical retirement. */
  private hasProcessSibling(pid: number): boolean {
    const source = this.table.require(pid);
    if (
      source.observation.kind === "directory" &&
      directoryHasProcessSibling(source.observation, source.processIdentity.pid)
    )
      return true;
    for (const records of this.consumers.values()) {
      for (const record of records) {
        if (
          record.pid !== pid &&
          record.processIdentity.pid === source.processIdentity.pid &&
          record.retirement?.kind !== "complete"
        )
          return true;
      }
    }
    return false;
  }
  private checkJobAdmission(job: number, admitted: boolean): void {
    if (admitted) return;
    if (this.table.job(job)?.lifetimeState === "closing")
      throw new ProcessError(ProcessErrno.CHILD, "owned job is closing");
  }
  private trackConsumer(record: ProcessRecord): void {
    let consumers = this.consumers.get(record.job);
    if (!consumers) this.consumers.set(record.job, (consumers = new Set()));
    consumers.add(record);
  }
  spawn(parentPid: number, spec: SpawnRequest, reservation?: SpawnReservation): number {
    const pid = this.reserveSpawn(parentPid, spec, reservation);
    queueMicrotask(() => {
      void this.start(pid);
    });
    return pid;
  }
  /** Idempotent: direct spawn and the asynchronous activation stub may both request start. */
  start(pid: number): Promise<void> {
    const record = this.table.get(pid);
    if (!record || record.image.request === null) return Promise.resolve();
    if (record.image.starting) return record.image.starting;
    if (record.result || record.revoked) return Promise.resolve();
    const settled = readOutcome(record.outcome);
    if (settled) {
      this.finish(pid, settled);
      return Promise.resolve();
    }
    record.state = "starting";
    record.image.starting = this.launch(record);
    return record.image.starting;
  }
  private async launch(record: ProcessRecord): Promise<void> {
    const image = record.image;
    try {
      const executable = await this.options.registry.resolve(
        image.request!.executable,
        image.request!.cwd,
        () => {
          if (record.result || record.revoked || readOutcome(record.outcome))
            throw new Error("process exited before executable admission completed");
        },
        image.request!.argv,
        this.options.commandPrograms?.(record.rootPid),
      );
      if (record.result || record.revoked) return;
      const settled = readOutcome(record.outcome);
      if (settled) {
        this.finish(record.pid, settled);
        return;
      }
      await this.launchResolved(record, image, executable);
    } catch (error) {
      if (this.imageActive(record, image)) this.imageFailure(record, image, error);
    }
  }
  private async launchResolved(
    record: ProcessRecord,
    image: ProcessImage,
    executable: ResolvedExecutable,
  ): Promise<void> {
    try {
      const context = this.imageLifecycle(record, image, executable);
      let acquired!: () => void;
      image.acquiring = new Promise<void>((resolve) => {
        acquired = resolve;
      });
      try {
        image.handle = await this.launchExecutable(context, executable);
      } finally {
        image.acquiring = undefined;
        acquired();
      }
      if (record.result) this.stopHandle(record);
      else if (!record.revoked) record.state = "running";
    } catch (error) {
      if (image.nativeAcquisition.kind === "invoked" && !image.handle)
        image.nativeAcquisition = { kind: "failed", error };
      if (this.imageActive(record, image)) this.imageFailure(record, image, error);
    }
  }
  private imageLifecycle(
    record: ProcessRecord,
    image: ProcessImage,
    executable: ResolvedExecutable,
  ): ProcessLifecycle {
    return {
      generation: image.generation,
      pid: record.pid,
      parentPid: record.parentPid,
      processIdentity: snapshotLogicalProcessIdentity(record.processIdentity),
      job: record.job,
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
        image.phase === "current" && this.imageActive(record, image) && this.started(record.pid),
      exit: (code) => {
        if (image.phase === "current" && this.imageActive(record, image))
          this.exit(record.pid, code);
      },
      fail: (error) => this.failImage(record, image, error),
      startFailed: (error) => {
        if (this.imageActive(record, image)) this.imageFailure(record, image, error);
      },
      defaultSignal: (signal) => {
        if (this.imageActive(record, image)) this.defaultSignal(record.pid, signal);
      },
      registerRevocation: (hook) => this.registerImageRevocation(record, image, hook),
    };
  }
  private imageFailure(record: ProcessRecord, image: ProcessImage, error: unknown): void {
    if (image.generation === 1 && image.phase === "current") this.failStart(record.pid, error);
    else this.failImage(record, image, error);
  }
  private failImage(record: ProcessRecord, image: ProcessImage, error: unknown): void {
    if (!this.imageActive(record, image) || record.revoked) return;
    const selected = readOutcome(record.outcome);
    if (selected?.kind === "signaled") {
      this.finish(record.pid, selected);
      return;
    }
    if (image.generation > 1 || image.phase === "retiring")
      this.options.replacementFailed?.(record.pid, error);
    this.finish(record.pid, { kind: "exited", code: 126 }, undefined, true);
  }
  beginReplacement(
    pid: number,
    staged: {
      request: ExecRequest;
      descriptors: DescriptorTable;
      complete(result: number, error?: unknown): void;
      install(): void;
      discard(descriptors: DescriptorTable): void | Promise<void>;
    },
  ): ProcessReplacement {
    const record = this.accessOwner(pid);
    if (record.processKind === "thread" || this.hasProcessSibling(pid))
      throw new ProcessError(ProcessErrno.NOTSUP, "exec requires a sole process leader");
    if (!this.options.stopImage || record.image.phase !== "current" || record.replacement)
      throw new ProcessError(ProcessErrno.NOTSUP, "process image cannot be replaced");
    const image = record.image;
    let discarded: Promise<void> | undefined;
    let transferred = false;
    const replacement: ProcessReplacement = {
      image,
      request: snapshot({ ...staged.request, job: record.job }, { job: record.job }),
      descriptors: staged.descriptors,
      state: { phase: "resolving" },
      complete: staged.complete,
      install: (successor) => {
        staged.install();
        if (!this.replacementActive(record, replacement)) return false;
        record.image = successor;
        transferred = true;
        return true;
      },
      discard: () => {
        if (transferred) return Promise.resolve();
        return (discarded ??= Promise.resolve().then(() => staged.discard(staged.descriptors)));
      },
      cancel: async (error = new ProcessError(ProcessErrno.SRCH, "replacement cancelled")) => {
        if (replacement.state.phase === "done") return;
        if (replacement.state.phase === "resolving") replacement.admission?.rollback();
        replacement.state = { phase: "cancelled" };
        try {
          await replacement.discard();
        } finally {
          staged.complete(
            -(error instanceof ProcessError
              ? error.errno
              : startFailureErrno(startFailure(error).error)),
            error,
          );
          if (record.replacement === replacement) record.replacement = undefined;
        }
      },
    };
    record.replacement = replacement;
    void this.resolveReplacement(record, replacement).catch((error) => this.report(error));
    return replacement;
  }
  private replacementActive(record: ProcessRecord, replacement: ProcessReplacement): boolean {
    return (
      !this.disposed &&
      this.imageActive(record, replacement.image) &&
      !record.revoked &&
      !readOutcome(record.outcome) &&
      record.replacement === replacement &&
      replacement.state.phase !== "cancelled"
    );
  }
  private async resolveReplacement(
    record: ProcessRecord,
    replacement: ProcessReplacement,
  ): Promise<void> {
    const active = () => {
      if (!this.replacementActive(record, replacement))
        throw new ProcessError(ProcessErrno.SRCH, "process exited during replacement");
    };
    try {
      active();
      const resolved = await this.options.registry.resolve(
        replacement.request.executable,
        replacement.request.cwd,
        active,
        replacement.request.argv,
        this.options.commandPrograms?.(record.rootPid),
      );
      active();
      if (record.processKind === "thread")
        throw new ProcessError(ProcessErrno.NOTSUP, "exec requires a sole process leader");
      replacement.admission = this.options.commitReplacement?.(
        record.pid,
        replacement.image.generation,
        resolved,
      );
      // The owner closes this generation first. Earlier thread intents have published
      // their row; later intents cannot pass their final image-admission check.
      if (this.hasProcessSibling(record.pid))
        throw new ProcessError(ProcessErrno.NOTSUP, "exec requires a sole process leader");
      const signal = resetImageSignals(record.signalState, record.interrupt);
      if (signal) this.defaultSignal(record.pid, signal);
      active();
      replacement.image.phase = "retiring";
      replacement.state = { phase: "committed", resolved };
      replacement.complete(0);
    } catch (error) {
      await replacement.cancel(error);
      this.adoptReplacementOutcome(record);
    }
  }
  private adoptReplacementOutcome(record: ProcessRecord): void {
    if (record.revoked || this.table.get(record.pid) !== record) return;
    const selected = readOutcome(record.outcome);
    if (selected) this.finish(record.pid, selected);
  }
  async acknowledgeReplacement(pid: number, generation: number): Promise<void> {
    const record = this.table.get(pid);
    const replacement = record?.replacement;
    if (
      !record ||
      !replacement ||
      replacement.state.phase !== "committed" ||
      replacement.image.generation !== generation
    )
      return;
    const image = replacement.image;
    const resolved = replacement.state.resolved;
    try {
      await this.stopReplacementImage(record, replacement);
      if (!this.replacementActive(record, replacement)) {
        this.adoptReplacementOutcome(record);
        return;
      }
      const successor = createProcessImage(
        image.generation + 1,
        replacement.request.cwd,
        replacement.descriptors,
        replacement.request,
      );
      replacement.state = { phase: "launching" };
      if (!replacement.install(successor)) {
        await replacement.cancel();
        const outcome = readOutcome(record.outcome);
        if (outcome) this.finish(pid, outcome);
        return;
      }
      image.phase = "retired";
      replacement.state = { phase: "done" };
      record.replacement = undefined;
      successor.starting = this.launchResolved(record, successor, resolved);
      await successor.starting;
    } catch (error) {
      await replacement.cancel(error);
      this.options.replacementFailed?.(pid, error);
      this.finish(pid, { kind: "exited", code: 126 }, undefined, true);
    }
  }
  private stopReplacementImage(
    record: ProcessRecord,
    replacement: ProcessReplacement,
  ): Promise<void> {
    const image = replacement.image;
    if (image.stopping) return image.stopping;
    const stop = async () => {
      this.revokeImage(image);
      if (this.options.commandPrograms?.(record.rootPid)) image.descriptors.dispose();
      else this.disposeDescriptors(image.descriptors);
      await this.options.stopImage!(record.pid, image.generation, () =>
        this.replacementActive(record, replacement),
      );
      // The image owner joins the exact accepted adapter handle as well as its native resources.
      image.handle = undefined;
    };
    image.stopping = (image.acquiring ? image.acquiring.then(stop) : stop()).catch((error) => {
      image.phase = "failed";
      throw error;
    });
    return image.stopping;
  }
  private imageActive(record: ProcessRecord, image: ProcessImage): boolean {
    const active =
      this.table.get(record.pid) === record &&
      record.image === image &&
      (image.phase === "current" || image.phase === "retiring");
    if (!active) this.options.staleImage?.(record.pid, image.generation);
    return active;
  }
  registerCurrentImageRevocation(pid: number, hook: () => void): () => void {
    const record = this.table.require(pid);
    return this.registerImageRevocation(record, record.image, hook);
  }
  private registerImageRevocation(
    record: ProcessRecord,
    image: ProcessImage,
    hook: () => void,
  ): () => void {
    if (!this.imageActive(record, image) || record.revoked) this.safely(hook);
    else image.revocations.add(hook);
    return () => {
      image.revocations.delete(hook);
    };
  }
  private revokeImage(image: ProcessImage): void {
    const hooks = Array.from(image.revocations);
    image.revocations.clear();
    for (const hook of hooks) this.safely(hook);
  }
  private launchExecutable(
    context: ProcessLifecycle,
    executable: ResolvedExecutable,
  ): ProcessHandle | Promise<ProcessHandle> {
    if (executable.kind === "command") {
      if (!this.options.launchCommand)
        throw new ExecutableFormatError("Host commands are unavailable in this supervisor");
      this.table.require(context.pid).image.nativeAcquisition = { kind: "invoked" };
      return this.options.launchCommand({ ...context, command: executable });
    }
    this.table.require(context.pid).image.nativeAcquisition = { kind: "invoked" };
    this.table.require(context.pid).image.execution = executable.execution;
    return this.options.launch({
      ...context,
      module: executable.module,
      adapter: executable.adapter,
      ...(executable.execution ? { execution: executable.execution } : {}),
      interruptible: executable.interruptible,
    });
  }
  /** Launch handles do not prove entry; the executing host calls this at its entry boundary. */
  started(pid: number): boolean {
    const record = this.table.require(pid);
    if (record.revoked || !markStarted(record.outcome)) return false;
    record.state = "running";
    this.notifyStart(pid);
    return true;
  }
  startStatus(parentPid: number, pid: number): number {
    try {
      return startStatus(this.child(parentPid, pid).outcome);
    } catch (error) {
      if (
        error instanceof ProcessError &&
        (error.errno === ProcessErrno.SRCH || error.errno === ProcessErrno.CHILD)
      )
        throw new ProcessError(ProcessErrno.CHILD, "not a retained child process");
      throw error;
    }
  }
  spawnDiagnostic(parentPid: number, pid: number): string | null {
    this.cwd(parentPid);
    try {
      return readStartDiagnostic(this.child(parentPid, pid).outcome);
    } catch (error) {
      if (error instanceof ProcessError && error.errno === ProcessErrno.SRCH)
        throw new ProcessError(ProcessErrno.CHILD, "not a retained child process");
      throw error;
    }
  }
  registerChildStartWake(parentPid: number, pid: number, wake: Int32Array): () => void {
    if (!isSharedArrayBuffer(typedArrayBuffer(wake)) || typedArrayLength(wake) !== 1)
      throw new TypeError("startup wake must be one shared int32");
    this.child(parentPid, pid);
    return addWakeListener(this.startListeners, pid, wake);
  }
  private notifyStart(pid: number): void {
    const listeners = this.startListeners.get(pid);
    if (listeners) for (const listener of Array.from(listeners)) this.safely(listener);
  }
  failStart(pid: number, error: unknown): void {
    this.finish(pid, startFailure(error), error);
  }
  exit(pid: number, code: number): void {
    if (!Number.isInteger(code))
      throw new ProcessError(ProcessErrno.INVAL, "exit code must be an integer");
    this.finish(pid, { kind: "exited", code });
  }
  /** Default signals terminate immediately; registered handlers receive shared pending delivery. */
  kill(pid: number, signal: number): void {
    const sig = checkedKillSignal(signal),
      record = this.table.require(pid);
    if (sig === 0) {
      if (!this.isLiveDirectoryRecord(record))
        throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
      return;
    }
    if (record.result) return;
    this.recordSignal(record, sig);
    if (record.signal === Signal.SIGKILL || readOutcome(record.outcome))
      this.finish(pid, { kind: "signaled", code: Signal.SIGKILL });
  }
  /** Observe a request already published by a synchronous guest stub. Never redeliver a
   * catchable interrupt the guest may have consumed before this host notification arrived.
   */
  observeSignal(pid: number, signal: number): void {
    checkedSignalNumber(signal);
    const record = this.table.require(pid);
    if (record.result) return;
    const requested = controlLoad(record.requestedSignal, 0);
    if (requested === Signal.SIGKILL) this.recordSignal(record, Signal.SIGKILL);
    else if (record.signal !== Signal.SIGKILL && requested !== 0) record.signal = requested;
    if (record.signal === Signal.SIGKILL || readOutcome(record.outcome))
      this.finish(pid, { kind: "signaled", code: Signal.SIGKILL });
  }
  private recordSignal(record: ProcessRecord, signal: number): void {
    if (record.result) return;
    const delivery = requestSignal(record, signal);
    if (delivery.action !== "ignore" && delivery.action !== "settled") {
      record.signal = controlLoad(record.requestedSignal, 0);
    }
    if (delivery.outcome?.kind === "signaled" && delivery.outcome.code === Signal.SIGKILL)
      record.signal = Signal.SIGKILL;
  }
  private publishKill(record: ProcessRecord): void {
    record.signal = Signal.SIGKILL;
    requestSignal(record, Signal.SIGKILL);
  }
  /** Explicit guest default action. A random trap after a handled signal is not a signal exit. */
  defaultSignal(pid: number, signal?: number): void {
    const record = this.table.get(pid);
    if (!record || record.result) return;
    const settled = readOutcome(record.outcome);
    if (settled) {
      this.finish(pid, settled);
      return;
    }
    const sig = checkedSignalNumber(
      signal ?? (record.signal || controlLoad(record.requestedSignal, 0)),
    );
    const killed = controlLoad(record.requestedSignal, 0) === Signal.SIGKILL;
    if (!killed && !defaultSignalTerminates(sig)) return;
    const winner = claimOutcome(record.outcome, {
      kind: "signaled",
      code: killed ? Signal.SIGKILL : sig,
    });
    this.finish(pid, winner);
  }
  killJob(jobId: number, signal: number): void {
    const sig = checkedKillSignal(signal);
    const job = this.table.job(jobId);
    if (!job) throw new ProcessError(ProcessErrno.SRCH, `unknown job ${jobId}`);
    if (sig === 0) {
      if (!this.isLiveDirectoryJob(jobId))
        throw new ProcessError(ProcessErrno.SRCH, `unknown job ${jobId}`);
      return;
    }
    // New background jobs are independent, even when their parent belongs to this job.
    const targets = Array.from(job.members, (pid) => this.table.require(pid));
    // Record every target before callbacks: a dying process cannot spawn through an as-yet
    // unmarked sibling, or replace that sibling's SIGKILL with a handled exit.
    for (const record of targets) {
      try {
        this.recordSignal(record, sig);
      } catch (error) {
        if (
          !(error instanceof ProcessError) ||
          (error.errno !== ProcessErrno.SRCH && error.errno !== ProcessErrno.CHILD)
        )
          throw error;
      }
    }
    for (const record of targets) {
      try {
        if (
          this.table.get(record.pid) === record &&
          (record.signal === Signal.SIGKILL || readOutcome(record.outcome))
        ) {
          this.finish(record.pid, { kind: "signaled", code: Signal.SIGKILL });
        }
      } catch (error) {
        if (
          !(error instanceof ProcessError) ||
          (error.errno !== ProcessErrno.SRCH && error.errno !== ProcessErrno.CHILD)
        )
          throw error;
      }
    }
  }
  /** Observation for readiness polling; only wait/reap consumes a child. */
  childExited(parentPid: number, pid: number): boolean {
    return this.child(parentPid, pid).result !== null;
  }
  wait(parentPid: number, pid: number): ProcessExit | null {
    if (!this.child(parentPid, pid).result) return null;
    return this.reap(parentPid, pid);
  }
  /** Returns and reaps a completed job, retaining the leader's typed outcome even if it was reaped separately. */
  waitJob(parentPid: number, jobId: number): ProcessExit | null {
    const job = this.requireWaitJob(parentPid, jobId);
    if (!this.jobIsEmpty(job)) return null;
    return this.reapJob(parentPid, jobId);
  }
  reapJob(parentPid: number, jobId: number): ProcessExit {
    const job = this.requireWaitJob(parentPid, jobId);
    if (!this.jobIsEmpty(job))
      throw new ProcessError(ProcessErrno.AGAIN, "job has not become empty");
    const result = job.leaderResult;
    if (!result) throw new ProcessError(ProcessErrno.CHILD, "job leader has no final outcome");
    for (const claim of this.jobReapClaims) {
      if (!claim(jobId))
        throw new ProcessError(ProcessErrno.CHILD, "job was already reaped by another observer");
    }
    this.retireJobMetadata(jobId);
    return result;
  }
  /** The shared consuming claim is authoritative even when its worker never posts a receipt. */
  reconcileCollectedJob(jobId: number): void {
    const job = this.table.job(jobId);
    if (job && job.pendingMembers === 0 && this.table.jobClaimed(jobId))
      this.retireJobMetadata(jobId);
  }
  private retireJobMetadata(jobId: number): void {
    const job = this.table.job(jobId);
    for (const record of Array.from(this.table.values()))
      if (record.job === jobId) this.table.remove(record.pid);
    this.table.removeJob(jobId);
    for (const listener of Array.from(this.jobReapListeners)) this.safely(() => listener(jobId));
    this.jobListeners.delete(jobId);
    if (this.retirementSettled(jobId)) this.consumers.delete(jobId);
    else if (job?.lifetimeState === "attached") this.collectedOwned.set(jobId, job);
  }
  waitForExit(parentPid: number, pid: number): Promise<ProcessExit> {
    const record = this.child(parentPid, pid);
    if (record.result) return Promise.resolve(record.result);
    return new Promise((resolve) => record.waiters.add(resolve));
  }
  reap(parentPid: number, pid: number): ProcessExit {
    const record = this.child(parentPid, pid);
    if (!record.result) throw new ProcessError(ProcessErrno.AGAIN, "child has not exited");
    this.checkChildAccess(pid, true);
    this.table.remove(pid);
    return record.result;
  }
  private child(parentPid: number, pid: number): ProcessRecord {
    const record = this.table.get(pid);
    if (!record || record.parentPid !== parentPid)
      throw new ProcessError(ProcessErrno.CHILD, `process ${pid} is not a child of ${parentPid}`);
    this.checkChildAccess(pid, false);
    return record;
  }
  private checkChildAccess(pid: number, consume: boolean): void {
    for (const check of this.childAccess) {
      if (check(pid, consume)) continue;
      this.table.remove(pid);
      throw new ProcessError(ProcessErrno.CHILD, "child was already collected");
    }
  }
  onChildExit(listener: (event: ChildExitEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  onProcessQuiescent(listener: (event: ChildExitEvent) => void): () => void {
    this.quiescentListeners.add(listener);
    return () => {
      this.quiescentListeners.delete(listener);
    };
  }
  registerRevocation(pid: number, hook: () => void): () => void {
    const record = this.table.get(pid);
    if (!record || record.revoked) this.safely(hook);
    else record.revocations.add(hook);
    return () => {
      record?.revocations.delete(hook);
    };
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const cancel of Array.from(this.startupDrains.values())) cancel();
    const records = Array.from(this.table.values());
    const retained = Array.from(this.table.jobValues()).some(
      (job) => job.jobLifetime === "caller-fatal",
    );
    const drained = retained ? records.map((record) => this.waitRecordRetirement(record)) : [];
    for (const record of records) this.recordSignal(record, Signal.SIGKILL);
    for (const record of records) {
      if (this.table.get(record.pid) === record) {
        this.finish(record.pid, { kind: "signaled", code: Signal.SIGKILL });
        if (!retained) {
          this.table.remove(record.pid);
          this.table.removeJob(record.job);
        }
      }
    }
    if (!retained) this.table.clearJobs();
    else
      void Promise.all(drained).then(
        () => {
          for (const record of records) this.table.remove(record.pid);
          this.table.clearJobs();
        },
        (error) => this.report(error),
      );
    this.listeners.clear();
    this.jobReadiness.clear();
    this.jobReapListeners.clear();
    this.jobReapClaims.clear();
    this.childAccess.clear();
    this.quiescentListeners.clear();
    this.jobListeners.clear();
    this.startListeners.clear();
  }
  private async waitRecordRetirement(record: ProcessRecord): Promise<void> {
    if (!record.result) await new Promise<void>((resolve) => record.waiters.add(() => resolve()));
    await Promise.resolve();
    await record.stopping?.complete;
  }
  private finish(
    pid: number,
    result: Omit<ProcessExit, "status">,
    startError?: unknown,
    failedExecutor = false,
  ): void {
    const record = this.table.get(pid);
    if (!record || record.result || this.finishing.has(pid)) return;
    this.finishing.set(pid, record);
    // A synchronous guest-side kill publishes its word before the asynchronous broker message.
    if (controlLoad(record.requestedSignal, 0) === Signal.SIGKILL)
      this.recordSignal(record, Signal.SIGKILL);
    if (record.signal === Signal.SIGKILL) result = { kind: "signaled", code: Signal.SIGKILL };
    // Parent kill, worker completion and page failure all choose the same immutable outcome.
    // A signal published after our last read still competes at this atomic decision, rather
    // than overriding one observer's already-final result after the fact.
    let winner: ProcessExit,
      claimed = false;
    const ownClaim = () => {
      claimed = true;
    };
    try {
      winner = claimOutcome(
        record.outcome,
        result,
        ownClaim,
        result.kind === "start-failed" ? describeStartError(startError) : undefined,
      );
    } catch (error) {
      // Entry and a host-side setup error can race. Entry's CAS changes this into an
      // execution failure, never START_FAILED after observers saw successful entry.
      if (
        result.kind !== "start-failed" ||
        !(error instanceof ProcessError) ||
        error.errno !== ProcessErrno.INVAL ||
        startStatus(record.outcome) !== 0
      ) {
        this.finishing.delete(pid);
        throw error;
      }
      winner = claimOutcome(record.outcome, { kind: "exited", code: 126 }, ownClaim);
      failedExecutor = claimed;
    }
    this.notifyStart(pid);
    // Only a host-owned terminal claim can abandon an executor that cannot acknowledge.
    // If a worker exit wins instead, its queued output must still drain first.
    if (winner.kind !== "signaled" && !(failedExecutor && claimed) && !this.disposed) {
      let canConfirm: boolean;
      try {
        canConfirm = this.options.canConfirmExit?.(pid) !== false;
      } catch (error) {
        this.finishing.delete(pid);
        throw error;
      }
      if (!canConfirm) {
        this.finishing.delete(pid);
        return;
      }
    }
    if (winner.kind === "start-failed" && !this.startFailures.has(record)) {
      // Any producer can win the terminal CAS. Ordered acknowledgement supplies the error;
      // this supervisor alone owns its diagnostic, before revocation or descriptor release.
      this.startFailures.add(record);
      let active = true;
      const complete = () => {
        if (!active) return;
        active = false;
        this.startupDrains.delete(record);
        this.complete(record, winner);
      };
      const cancel = () => {
        if (!active) return;
        this.report(
          new ProcessError(
            ProcessErrno.CANCELED,
            "startup diagnostic delivery cancelled by supervisor disposal",
          ),
        );
        complete();
      };
      this.startupDrains.set(record, cancel);
      if (this.disposed) {
        cancel();
        return;
      }
      let pending: void | Promise<void> = undefined;
      try {
        pending = this.options.startFailed?.(
          pid,
          startError ?? winner.error,
          () => active && !this.disposed,
        );
      } catch (error) {
        if (active) this.report(error);
      }
      if (pending) {
        void pending.then(complete, (error) => {
          if (!active) return;
          this.report(error);
          complete();
        });
      } else complete();
      return;
    }
    this.complete(record, winner);
  }
  private complete(record: ProcessRecord, winner: ProcessExit): void {
    const pid = record.pid;
    if (winner.kind === "signaled" && winner.code === Signal.SIGKILL) this.publishKill(record);
    record.revoked = true;
    if (record.replacement) {
      record.replacementCleanup = record.replacement.cancel();
      void record.replacementCleanup.catch((error) => this.report(error));
    }
    let owned: Promise<void> | undefined;
    let fenceFailed = false;
    try {
      owned = this.closeOwnedJobs(record, winner);
    } catch (error) {
      fenceFailed = true;
      this.failRetirementFence(record, error);
    }
    const hooks = Array.from(record.revocations);
    record.revocations.clear();
    for (const hook of hooks) this.safely(hook);
    this.revokeImage(record.image);
    this.disposeDescriptors(record.image.descriptors, (error) => {
      if (!this.options.commandPrograms?.(record.rootPid)) {
        this.report(error);
        return;
      }
      fenceFailed = true;
      this.failRetirementFence(record, error);
    });
    // Invoke the fence while broker child/identity records are still present. Every observer
    // must wait for admitted filesystem and adapter work (for example a terminal section),
    // independently of the physical worker's potentially delayed termination.
    let quiescence: void | Promise<void> = undefined;
    try {
      quiescence = this.options.quiesce?.(pid);
      if (owned)
        quiescence = Promise.all([quiescence, owned]).then(() =>
          this.closeOwnedJobs(record, winner),
        );
    } catch (error) {
      fenceFailed = true;
      this.failRetirementFence(record, error);
    }
    const publish = () => {
      const event = objectFreeze({
        pid,
        parentPid: record.parentPid,
        job: record.job,
        result: winner,
      });
      // Publish shared collectibility before host waits or public exit observers can
      // consume the result and synchronously reserve replacement capacity.
      for (const listener of Array.from(this.quiescentListeners))
        this.safely(() => listener(event));
      record.result = winner;
      record.state = "exited";
      this.table.recordOutcome(record);
      this.finishing.delete(pid);
      this.table.markJobSafe(record);
      this.notifyCleanup(record.job);
      for (const resolve of record.waiters) resolve(winner);
      record.waiters.clear();
      for (const listener of Array.from(this.listeners)) this.safely(() => listener(event));
      const job = this.table.job(record.job);
      if (job && this.jobIsEmpty(job, true)) {
        const listeners = this.jobListeners.get(record.job);
        if (listeners) for (const listener of Array.from(listeners)) this.safely(listener);
      }
      this.stopHandle(record);
      // A dead parent cannot collect children. Retain only running descendants and compress
      // their control ancestry; late orphan completion collects after its own safety fence.
      for (const child of Array.from(this.table.values())) {
        if (child.parentPid === pid && child.result) this.table.remove(child.pid);
        else if (child.controlParent === pid) child.controlParent = record.controlParent ?? 0;
      }
      for (const group of Array.from(this.table.values(), (member) => this.table.job(member.job))) {
        if (group?.controlParent === pid) group.controlParent = record.controlParent ?? 0;
      }
      if (
        record.parentPid !== 0 &&
        (!this.table.get(record.parentPid) || this.table.get(record.parentPid)?.result)
      )
        this.table.remove(pid);
    };
    const safe = () => {
      try {
        const late = this.closeOwnedJobs(record, winner);
        if (late) void late.then(publish, (error) => this.failRetirementFence(record, error));
        else publish();
      } catch (error) {
        this.failRetirementFence(record, error);
      }
    };
    if (!fenceFailed) {
      if (quiescence)
        void quiescence.then(safe, (error) => this.failRetirementFence(record, error));
      else safe();
    }
  }
  private failRetirementFence(record: ProcessRecord, error: unknown): void {
    record.retirement = { kind: "failed", error };
    // Page shutdown can complete the physical stop before a late fence rejects. Keep the
    // failure visible to job waits exactly as if the completed record had never been dropped.
    if (this.table.job(record.job) || this.consumers.has(record.job)) this.trackConsumer(record);
    this.report(error);
    this.notifyRetirement(record.job);
  }
  private stopHandle(record: ProcessRecord): NonNullable<ProcessRecord["stopping"]> {
    if (record.stopping) return record.stopping;
    let complete!: () => void, failed!: (error: unknown) => void;
    const retired = new Promise<void>((resolve, reject) => {
      complete = resolve;
      failed = reject;
    });
    let handleDone!: () => void, handleFailed!: (error: unknown) => void;
    const handleStop = new Promise<void>((resolve, reject) => {
      handleDone = resolve;
      handleFailed = reject;
    });
    void handleStop.catch(() => {});
    record.stopping = { handle: handleStop, complete: retired };
    const stop = () =>
      this.invokePhysicalStop(record, { handleDone, handleFailed, complete, failed });
    if (record.image.acquiring) void record.image.acquiring.then(stop, failed);
    else stop();
    void retired.then(
      () => {
        record.stopping!.consumer = undefined;
        record.retirement =
          record.image.request === null ? { kind: "external" } : { kind: "complete" };
        this.releaseRetiredConsumer(record);
        this.notifyRetirement(record.job);
      },
      (error) => {
        record.retirement = { kind: "failed", error };
        this.report(error);
        this.notifyRetirement(record.job);
      },
    );
    return record.stopping;
  }
  private invokePhysicalStop(
    record: ProcessRecord,
    completion: {
      handleDone(): void;
      handleFailed(error: unknown): void;
      complete(): void;
      failed(error: unknown): void;
    },
  ): void {
    const consumer = record.image.handle;
    const completeNative = () => {
      if (!consumer && record.image.nativeAcquisition.kind === "failed" && !this.options.retire)
        throw record.image.nativeAcquisition.error;
      if (
        consumer ||
        (record.image.nativeAcquisition.kind === "not-invoked" &&
          record.observation.kind === "directory")
      )
        record.nativeReturn?.();
      completion.complete();
    };
    const afterHandle = () => {
      completion.handleDone();
      if (record.replacementCleanup)
        return record.replacementCleanup.then(() => {
          const retiring = this.options.retire?.(record.pid);
          return retiring ? retiring.then(completeNative) : completeNative();
        });
      const retiring = this.options.retire?.(record.pid);
      if (retiring) return retiring.then(completeNative);
      completeNative();
    };
    const handleFailed = (error: unknown): never => {
      completion.handleFailed(error);
      throw error;
    };
    try {
      record.stopping!.consumer = consumer;
      record.image.handle = undefined;
      const pending = record.image.stopping ?? consumer?.terminate();
      if (pending) {
        void pending.then(afterHandle, handleFailed).catch(completion.failed);
      } else {
        const retiring = afterHandle();
        if (retiring) void retiring.catch(completion.failed);
      }
    } catch (error) {
      completion.handleFailed(error);
      completion.failed(error);
    }
  }
  /** Every reader of a job's consumer set skips completely retired records: job waits and
   * retirement checks count only unsettled or failed stops, sibling checks only incomplete
   * ones, and page shutdown only stops still pending. Dropping the record here lets a
   * long-lived job's finished members (and their transferred pipe buffers) be collected at
   * reap instead of when the whole job ends. External roots and failed stops stay tracked. */
  private releaseRetiredConsumer(record: ProcessRecord): void {
    if (record.retirement?.kind !== "complete") return;
    const consumers = this.consumers.get(record.job);
    if (!consumers?.delete(record) || consumers.size !== 0) return;
    this.consumers.delete(record.job);
  }
  private notifyRetirement(job: number): void {
    for (const listener of this.retireListeners) this.safely(() => listener(job));
    this.notifyCleanup(job);
    if (this.table.job(job) || !this.retirementSettled(job)) return;
    this.consumers.delete(job);
    this.collectedOwned.delete(job);
  }
  private notifyCleanup(job: number): void {
    const listeners = this.cleanupListeners.get(job);
    if (listeners) for (const listener of Array.from(listeners)) this.safely(listener);
  }
  private retirementSettled(job: number): boolean {
    for (const record of this.consumers.get(job) ?? [])
      if (!record.retirement || record.retirement.kind === "failed") return false;
    return true;
  }
  private closeOwnedJobs(owner: ProcessRecord, result: ProcessExit): Promise<void> | undefined {
    this.settleOwnedJobs();
    const pending: Promise<void>[] = [];
    for (const job of this.table.jobValues()) {
      if (
        job.ownerPid !== owner.pid ||
        job.shared ||
        job.lifetimeState === "independent" ||
        job.lifetimeState === "disarmed"
      )
        continue;
      job.lifetimeState = result.kind === "signaled" ? "closing" : "disarmed";
      if (job.lifetimeState === "closing") pending.push(this.ownedClosure(owner.pid, job));
    }
    for (const job of this.collectedOwned.values()) {
      if (job.ownerPid !== owner.pid) continue;
      if (result.kind !== "signaled") {
        this.collectedOwned.delete(job.id);
        continue;
      }
      job.lifetimeState = "closing";
      pending.push(this.ownedClosure(owner.pid, job));
    }
    for (const cleanup of this.ownedCleanup) {
      const work = cleanup(owner.pid, result);
      if (work) pending.push(work);
    }
    this.settleOwnedJobs();
    return pending.length ? Promise.all(pending).then(() => {}) : undefined;
  }
  private settleOwnedJobs(): void {
    let changed: boolean;
    do {
      changed = false;
      for (const job of this.table.jobValues()) changed = this.settleOwnedJob(job) || changed;
    } while (changed);
  }
  private settleOwnedJob(job: ProcessJob): boolean {
    if (job.shared || job.lifetimeState !== "attached") return false;
    const owner = this.table.get(job.ownerPid) ?? this.finishing.get(job.ownerPid);
    if (!owner) throw new ProcessError(ProcessErrno.SRCH, "owned job lost its owner");
    const result = readOutcome(owner.outcome);
    if (!result) return false;
    job.lifetimeState = result.kind === "signaled" ? "closing" : "disarmed";
    if (job.lifetimeState !== "closing") return true;
    for (const pid of job.members) this.recordSignal(this.table.require(pid), Signal.SIGKILL);
    return true;
  }
  /** Completion rescans for late-adopted jobs; each captured job keeps one closure barrier. */
  private ownedClosure(owner: number, job: ProcessJob): Promise<void> {
    let closure = this.ownedClosures.get(job);
    if (!closure) this.ownedClosures.set(job, (closure = this.closeOwnedJob(owner, job)));
    return closure;
  }
  private async closeOwnedJob(owner: number, job: ProcessJob): Promise<void> {
    // Seal the complete owner batch before member callbacks run; avoid recursive
    // JS stacks when each dying member owns another independent job.
    await Promise.resolve();
    if (this.table.job(job.id) === job) this.killJob(job.id, Signal.SIGKILL);
    let complete!: () => void, failed!: (error: unknown) => void;
    const done = new Promise<void>((resolve, reject) => {
      complete = resolve;
      failed = reject;
    });
    const ready = () => {
      let retired: boolean;
      try {
        retired = job.pendingMembers === 0 && this.jobRetired(job.id);
      } catch (error) {
        failed(error);
        return;
      }
      if (retired) complete();
    };
    let listeners = this.jobListeners.get(job.id);
    if (!listeners) this.jobListeners.set(job.id, (listeners = new Set()));
    listeners.add(ready);
    const retired = (id: number) => {
      if (id === job.id) ready();
    };
    this.retireListeners.add(retired);
    ready();
    try {
      await done;
    } finally {
      listeners.delete(ready);
      this.retireListeners.delete(retired);
    }
    // The captured job cannot be reopened or reused. An authorized consuming wait may
    // already have retired it while its separately captured physical stop was pending.
    if (this.table.job(job.id) === job) this.reapJob(owner, job.id);
  }
  private disposeDescriptors(
    descriptors: DescriptorTable,
    onError?: (error: unknown) => void,
  ): void {
    // dispose drains every entry before reporting release errors. These errors are diagnostics,
    // not transient work: report once and continue to the explicit host quiescence fence.
    try {
      descriptors.dispose();
    } catch (error) {
      if (onError) onError(error);
      else this.report(error);
    }
  }
  private safely(operation: () => void): void {
    try {
      operation();
    } catch (error) {
      this.report(error);
    }
  }
  private report(error: unknown): void {
    try {
      this.options.onError?.(error);
    } catch {
      /* diagnostics must not break teardown */
    }
  }
}
