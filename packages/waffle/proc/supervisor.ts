import { admitProcessObservation, captureNativeReturn } from "./observation.js";
import {
  directoryState,
  peekDirectoryJob,
  peekDirectoryProcess,
  probeDirectoryJob,
  probeDirectoryLogicalPid,
  probeDirectoryProcess,
} from "./directory.js";
import { allocateSharedControl } from "../memory/control.ts";
import { isInt32Array, isSharedArrayBuffer } from "./intrinsics/host.js";
import {
  ExecutableFormatError,
  spawnError,
  startFailure,
  startFailureErrno,
} from "./start-failure.js";
import { ProcessRetirement, type ProcessRetirementOptions } from "./process-retirement.js";
import { executableAccessResult, MAX_ACCESS_REQUESTS } from "./access.js";
import { TaggedCells, type ControlCells, controlLoad } from "./control.js";
import {
  checkedSignalNumber,
  defaultSignalTerminates,
  createSignalState,
  initializeSpawnSignals,
  signalMask,
  resetImageSignals,
  requestSignal,
} from "./signals.js";
import {
  DescriptorTable,
  MAX_DESCRIPTOR,
  OpenDescription,
  type Descriptor,
} from "../core/descriptors.js";
import { ExecutableRegistry, type ResolvedExecutable } from "./registry.js";
import {
  ProcessTable,
  type ProcessJob,
  type ProcessRecord,
  type ProcessImage,
  type ProcessReplacement,
  createProcessImage,
  retainReplacementCleanup,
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
  inheritedCgroup,
  checkedCgroup,
  ownCgroup,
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

interface AccessRequest {
  result?: number;
  wake?: Int32Array;
}
interface ProcessAccesses {
  next: number;
  requests: Map<number, AccessRequest>;
}

export interface SupervisorOptions extends ProcessRetirementOptions {
  registry: ExecutableRegistry;
  launch(context: ProcessContext): ProcessHandle | Promise<ProcessHandle>;
  launchCommand?(context: CommandProcessContext): ProcessHandle | Promise<ProcessHandle>;
  table?: ProcessTable;
  /** The image owner joins its exact accepted adapter handle and native resources before release. */
  stopImage?(pid: number, generation: number, active: () => boolean): Promise<void>;
  /** Synchronous owner transition after full resolution, before irreversible signal reset. */
  commitReplacement?(
    pid: number,
    generation: number,
    resolved: ResolvedExecutable,
  ): { rollback(): void } | undefined;
  /** Owner-serialized exec-commit for a fenced generation; resolves to fatal signal or 0. */
  commitExec?(pid: number, generation: number): Promise<number>;
  /** Owner-serialized catchable signal delivery for a managed directory-backed process. */
  deliverSignal?(pid: number, signal: number): void;
  /** Owner-serialized job-wide signal delivery (including SIGKILL) for a directory-backed job. */
  deliverJobSignal?(jobId: number, signal: number): void;
  replacementFailed?(pid: number, error: unknown): void;
  staleImage?(pid: number, generation: number): void;
  /** Cleanup failures are diagnostics, never a reason to leave peers blocked or skip teardown. */
  onError?(error: unknown): void;
  /** Fails closed on new process admission once program rollback/uninstall leaves dirty state. */
  assertProgramsCoherent?(): void;
}
export interface RootProcessOptions extends SpawnReservation {
  /** Initial root cwd; omitted roots explicitly start at /. */
  cwd?: string;
  descriptors?: DescriptorTable;
  foreground?: boolean;
}
function signalWord(source?: ControlCells | SharedArrayBuffer): ControlCells {
  const word =
    source instanceof TaggedCells || isInt32Array(source)
      ? source
      : new Int32Array(source ?? allocateSharedControl(4));
  if (!isSharedArrayBuffer(word.buffer) || word.length !== 1)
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
  private readonly jobReadiness = new Set<(job: number) => boolean>();
  private readonly jobReapListeners = new Set<(job: number) => void>();
  private readonly childAccess = new Set<(pid: number, consume: boolean) => boolean>();
  private readonly jobReapClaims = new Set<(job: number) => boolean>();
  private readonly retirement: ProcessRetirement;
  private disposed = false;
  private readonly accesses = new WeakMap<ProcessImage, ProcessAccesses>();
  constructor(options: SupervisorOptions) {
    this.options = options;
    this.table = options.table ?? new ProcessTable();
    this.retirement = new ProcessRetirement(this.table, options, {
      disposed: () => this.disposed,
      recordKill: (record) => this.recordSignal(record, Signal.SIGKILL),
      releaseImage: (record, onError) => {
        this.revokeImage(record.image);
        this.disposeDescriptors(record.image.descriptors, onError);
      },
      jobIsEmpty: (job) => this.jobIsEmpty(job, true),
      killJob: (job) => this.killJob(job, Signal.SIGKILL),
      reapJob: (owner, job) => this.reapJob(owner, job),
      safely: (operation) => this.safely(operation),
      report: (error) => this.report(error),
    });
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
    return this.retirement.registerOwnedJobCleanup(cleanup);
  }
  onJobRetirement(listener: (job: number) => void): () => void {
    return this.retirement.onJobRetirement(listener);
  }
  /** Page-owner shutdown hook. The caller has already fenced every consumer's filesystem
   * and adapter work. Start physical stops without waiting for parent result publication. */
  retireFencedProcesses(): Promise<void> {
    if (!this.disposed) throw new ProcessError(ProcessErrno.INVAL, "process service is still live");
    return this.retirement.retireFencedProcesses();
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
    return this.retirement.jobRetired(jobId);
  }
  /** A guest wait can consume its job while its physical stops remain in this owner. */
  rootConsumersRetired(rootPid: number): boolean {
    return this.retirement.rootConsumersRetired(rootPid);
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
    if (wake && (!isInt32Array(wake) || !isSharedArrayBuffer(wake.buffer) || wake.length !== 1))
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
      Atomics.add(request.wake, 0, 1);
      Atomics.notify(request.wake, 0);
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
    return caller.outcome instanceof OutcomeCell ? caller.outcome.validity.buffer : undefined;
  }
  private isLiveDirectoryRecord(record: ProcessRecord): boolean {
    return (
      !(record.outcome instanceof OutcomeCell) ||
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
      if (target.outcome instanceof OutcomeCell) {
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
    if (!isInt32Array(wake) || !isSharedArrayBuffer(wake.buffer) || wake.length !== 1)
      throw new TypeError("job wake must be one shared int32");
    this.requireWaitJob(callerPid, jobId);
    return this.retirement.registerJobWake(jobId, wake);
  }
  registerJobCleanupWake(callerPid: number, jobId: number, wake: Int32Array): () => void {
    if (!isInt32Array(wake) || !isSharedArrayBuffer(wake.buffer) || wake.length !== 1)
      throw new TypeError("cleanup wake must be one shared int32");
    this.requireWaitJob(callerPid, jobId);
    return this.retirement.registerCleanupWake(jobId, wake);
  }
  createRoot(options: RootProcessOptions = {}): number {
    if (this.disposed) throw new ProcessError(ProcessErrno.SRCH, "supervisor is disposed");
    this.options.assertProgramsCoherent?.();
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
            options.outcome instanceof OutcomeCell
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
        cgroup: undefined,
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
      options.outcome instanceof OutcomeCell,
    );
    this.retirement.trackConsumer(this.table.require(pid));
    return pid;
  }
  reserveSpawn(parentPid: number, spec: SpawnRequest, reservation: SpawnReservation = {}): number {
    this.options.assertProgramsCoherent?.();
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
    this.options.assertProgramsCoherent?.();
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
    // An admitted child's cells were initialized and published by its directory owner, and
    // may already hold a delivery: adoption takes them unchanged.
    if (!admitted)
      initializeSpawnSignals(signalState, parent ? signalMask(parent.signalState) : 0n);
    // Accepted transfers whose parent was collected keep the cgroup their sender resolved.
    const cgroup = parent
      ? inheritedCgroup(parent.cgroup, spec, processKind)
      : checkedCgroup(ownCgroup(spec));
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
          cgroup,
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
      this.retirement.trackConsumer(this.table.require(pid));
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
  private checkJobAdmission(job: number, admitted: boolean): void {
    if (admitted) return;
    if (this.table.job(job)?.lifetimeState === "closing")
      throw new ProcessError(ProcessErrno.CHILD, "owned job is closing");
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
      this.retirement.finish(pid, settled);
      return Promise.resolve();
    }
    try {
      this.options.assertProgramsCoherent?.();
    } catch (error) {
      this.failStart(pid, error);
      return Promise.resolve();
    }
    record.state = "starting";
    record.image.starting = this.launch(record);
    return record.image.starting;
  }
  private async launch(record: ProcessRecord): Promise<void> {
    const image = record.image;
    try {
      this.options.assertProgramsCoherent?.();
      const executable = await this.options.registry.resolve(
        image.request!.executable,
        image.request!.cwd,
        () => {
          this.options.assertProgramsCoherent?.();
          if (record.result || record.revoked || readOutcome(record.outcome))
            throw new Error("process exited before executable admission completed");
        },
        image.request!.argv,
        this.options.commandPrograms?.(record.rootPid),
      );
      if (record.result || record.revoked) return;
      const settled = readOutcome(record.outcome);
      if (settled) {
        this.retirement.finish(record.pid, settled);
        return;
      }
      this.options.assertProgramsCoherent?.();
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
      if (record.result) this.retirement.stopHandle(record);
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
      this.retirement.finish(record.pid, selected);
      return;
    }
    if (image.generation > 1 || image.phase === "retiring")
      this.options.replacementFailed?.(record.pid, error);
    this.retirement.finish(record.pid, { kind: "exited", code: 126 }, undefined, true);
  }
  /**
   * Reserve the replacement of `pid`'s current image for one exec, before its staging first
   * waits. Another exec of the process is refused until this one rolls back or begins, so the
   * staged holds have a single cleanup owner. Until then they are not a replacement retirement
   * could cancel: a retirement joins `settled` after the source's physical stop instead.
   * Returns the release for a staging that did not begin.
   */
  stageReplacement(pid: number, settled: Promise<void>): () => void {
    const record = this.accessOwner(pid);
    if (record.staging || record.replacement)
      throw new ProcessError(ProcessErrno.NOTSUP, "process image is already being replaced");
    const image = (record.staging = record.image);
    retainReplacementCleanup(record, settled);
    return () => {
      if (record.staging === image) record.staging = undefined;
    };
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
    this.options.assertProgramsCoherent?.();
    const record = this.accessOwner(pid);
    if (record.processKind === "thread" || this.retirement.hasProcessSibling(pid))
      throw new ProcessError(ProcessErrno.NOTSUP, "exec requires a sole process leader");
    if (!this.options.stopImage || record.image.phase !== "current" || record.replacement)
      throw new ProcessError(ProcessErrno.NOTSUP, "process image cannot be replaced");
    // Only the exec that reserved this exact image hands its staged holds to a replacement.
    if (record.staging !== record.image)
      throw new ProcessError(ProcessErrno.SRCH, "exec staging is not for the current image");
    record.staging = undefined;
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
        const discarding = replacement.discard();
        // A discard that fails while the source lives stays owed to the source's retirement.
        retainReplacementCleanup(record, discarding);
        try {
          await discarding;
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
      if (this.retirement.hasProcessSibling(record.pid))
        throw new ProcessError(ProcessErrno.NOTSUP, "exec requires a sole process leader");
      // Irrevocable: once exec-commit begins, cancellation must not reopen source admission.
      replacement.admission = undefined;
      const signal = await this.commitExecSignals(record, replacement.image.generation);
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
  private async commitExecSignals(record: ProcessRecord, generation: number): Promise<number> {
    if (!this.options.commitExec)
      return resetImageSignals(record.signalState, record.interrupt, record);
    try {
      return await this.options.commitExec(record.pid, generation);
    } catch (error) {
      // Lost acknowledgement: keep the image fence closed and end the process via SIGKILL.
      if (!readOutcome(record.outcome)) this.recordKill(record);
      throw error;
    }
  }
  private adoptReplacementOutcome(record: ProcessRecord): void {
    if (record.revoked || this.table.get(record.pid) !== record) return;
    const selected = readOutcome(record.outcome);
    if (selected) this.retirement.finish(record.pid, selected);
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
        if (outcome) this.retirement.finish(pid, outcome);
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
      this.retirement.finish(pid, { kind: "exited", code: 126 }, undefined, true);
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
      ...(executable.interpreter ? { interpreter: executable.interpreter } : {}),
      interruptible: executable.interruptible,
    });
  }
  /** Launch handles do not prove entry; the executing host calls this at its entry boundary. */
  started(pid: number): boolean {
    const record = this.table.require(pid);
    if (record.revoked || !markStarted(record.outcome)) return false;
    record.state = "running";
    this.retirement.notifyStart(pid);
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
    if (!isInt32Array(wake) || !isSharedArrayBuffer(wake.buffer) || wake.length !== 1)
      throw new TypeError("startup wake must be one shared int32");
    this.child(parentPid, pid);
    return this.retirement.registerStartWake(pid, wake);
  }
  failStart(pid: number, error: unknown): void {
    this.retirement.finish(pid, startFailure(error), error);
  }
  exit(pid: number, code: number): void {
    if (!Number.isInteger(code))
      throw new ProcessError(ProcessErrno.INVAL, "exit code must be an integer");
    this.retirement.finish(pid, { kind: "exited", code });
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
    if (
      sig !== Signal.SIGKILL &&
      record.outcome instanceof OutcomeCell &&
      this.options.deliverSignal
    )
      return this.options.deliverSignal(pid, sig);
    this.recordSignal(record, sig);
    if (record.signal === Signal.SIGKILL || readOutcome(record.outcome))
      this.retirement.finish(pid, { kind: "signaled", code: Signal.SIGKILL });
  }
  /** Observe a request already published by the owner or guest. Never redeliver a
   * catchable interrupt the guest may have consumed before this host notification arrived.
   */
  observeSignal(pid: number, signal: number): void {
    checkedSignalNumber(signal);
    const record = this.table.require(pid);
    if (record.result) return;
    const requested = controlLoad(record.requestedSignal, 0);
    if (requested === Signal.SIGKILL) this.recordKill(record);
    else if (record.signal !== Signal.SIGKILL && requested !== 0) record.signal = requested;
    if (record.signal === Signal.SIGKILL || readOutcome(record.outcome))
      this.retirement.finish(pid, { kind: "signaled", code: Signal.SIGKILL });
  }
  private recordKill(record: ProcessRecord): void {
    this.recordSignal(record, Signal.SIGKILL);
  }
  /** Direct SIGKILL, or non-owner fallback for standalone/Node records without a process owner. */
  private recordSignal(record: ProcessRecord, signal: number): void {
    if (record.result) return;
    const delivery = requestSignal(record, signal);
    if (delivery.action === "default" || delivery.action === "handled")
      record.signal = controlLoad(record.requestedSignal, 0);
    if (delivery.outcome?.kind === "signaled" && delivery.outcome.code === Signal.SIGKILL)
      record.signal = Signal.SIGKILL;
  }
  /** Explicit guest default action. A random trap after a handled signal is not a signal exit. */
  defaultSignal(pid: number, signal?: number): void {
    const record = this.table.get(pid);
    if (!record || record.result) return;
    const settled = readOutcome(record.outcome);
    if (settled) {
      this.retirement.finish(pid, settled);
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
    this.retirement.finish(pid, winner);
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
    const directoryBacked =
      job.shared || targets.some((record) => record.outcome instanceof OutcomeCell);
    if (!this.disposed && directoryBacked && this.options.deliverJobSignal)
      return this.options.deliverJobSignal(jobId, sig);
    for (const record of targets) this.recordJobTarget(record, sig);
    for (const record of targets) this.finishJobTarget(record);
  }
  private recordJobTarget(record: ProcessRecord, signal: number): void {
    try {
      this.recordSignal(record, signal);
    } catch (error) {
      if (!isMissingRecordError(error)) throw error;
    }
  }
  private finishJobTarget(record: ProcessRecord): void {
    try {
      if (
        this.table.get(record.pid) === record &&
        (record.signal === Signal.SIGKILL || readOutcome(record.outcome))
      ) {
        this.retirement.finish(record.pid, { kind: "signaled", code: Signal.SIGKILL });
      }
    } catch (error) {
      if (!isMissingRecordError(error)) throw error;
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
    this.retirement.collectJob(jobId, job);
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
    return this.retirement.onChildExit(listener);
  }
  onProcessQuiescent(listener: (event: ChildExitEvent) => void): () => void {
    return this.retirement.onProcessQuiescent(listener);
  }
  /** Require `dependency` to fulfill before `pid`'s exit publishes to any observer. */
  registerProcessQuiescence(pid: number, dependency: Promise<void>): void {
    this.retirement.registerProcessQuiescence(pid, dependency);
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
    this.retirement.cancelStartupDrains();
    const records = Array.from(this.table.values());
    const retained = Array.from(this.table.jobValues()).some(
      (job) => job.jobLifetime === "caller-fatal",
    );
    const drained = retained ? records.map((record) => this.waitRecordRetirement(record)) : [];
    for (const record of records) this.recordKill(record);
    for (const record of records) {
      if (this.table.get(record.pid) === record) {
        this.retirement.finish(record.pid, { kind: "signaled", code: Signal.SIGKILL });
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
    this.retirement.clearLogicalListeners();
    this.jobReadiness.clear();
    this.jobReapListeners.clear();
    this.jobReapClaims.clear();
    this.childAccess.clear();
  }
  private async waitRecordRetirement(record: ProcessRecord): Promise<void> {
    if (!record.result) await new Promise<void>((resolve) => record.waiters.add(() => resolve()));
    await Promise.resolve();
    await record.stopping?.complete;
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

function isMissingRecordError(error: unknown): boolean {
  return (
    error instanceof ProcessError &&
    (error.errno === ProcessErrno.SRCH || error.errno === ProcessErrno.CHILD)
  );
}
