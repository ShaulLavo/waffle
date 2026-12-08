import { allocateSharedControl } from "../../memory/control.ts";
import {
  DescriptorTable,
  MAX_DESCRIPTOR,
  OpenDescription,
  descriptorKernelFd,
  type Descriptor,
} from "../../core/descriptors.js";
import {
  controlLoad,
  controlNotify,
  controlStore,
  TaggedCells,
  type ControlCells,
} from "../control.js";
import { directoryState, type DirectoryHandle } from "../directory.js";
import { isInt32Array, isSharedArrayBuffer } from "../intrinsics/host.js";
import { captureNativeReturn, createPresetDirectoryObservation } from "../observation.js";
import { outcomeWord, publishWaitStopEvent, readOutcome } from "../outcome.js";
import { executableAccessResult, MAX_ACCESS_REQUESTS } from "./access.js";
import type { ProcessRetirementOptions } from "./retirement.js";
import type { CommandPrograms, ExecutableRegistry, ResolvedExecutable } from "../registry.js";
import {
  createSignalState,
  encodeJobStop,
  initializeSpawnSignals,
  resetImageSignalsWithStop,
  signalMask,
} from "../signals.js";
import {
  createProcessImage,
  type ProcessImage,
  type ProcessRecord,
  type ProcessTable,
} from "../table.js";
import {
  ProcessErrno,
  ProcessError,
  checkedProcessCwd,
  checkedProcessKind,
  checkedSearchPath,
  snapshotLogicalProcessIdentity,
  snapshotSpawnWorker,
  type CommandProcessContext,
  type DescriptorBinding,
  type JobLifetime,
  type LogicalProcessIdentity,
  type ProcessContext,
  type ProcessExit,
  type ProcessHandle,
  type ProcessKind,
  type SharedJobIdentity,
  type SpawnRequest,
  type SpawnReservation,
} from "../types.js";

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

export function resolveSpawnCommandPrograms(
  parent: ProcessRecord | undefined,
  parentPid: number,
  rootPid: number | undefined,
  request: SpawnRequest,
  rootPrograms: ((rootPid: number | undefined) => CommandPrograms | undefined) | undefined,
): CommandPrograms | undefined {
  const inherited = parent && parent.pid !== rootPid ? parent.commandPrograms : undefined;
  return (
    inherited ??
    (!parent || parentPid === rootPid ? request.hostPrograms : undefined) ??
    rootPrograms?.(rootPid)
  );
}

export function checkAdmittedIdentity(
  parentPid: number,
  spec: SpawnRequest,
  reservation: SpawnReservation,
): LogicalProcessIdentity {
  const pair = snapshotLogicalProcessIdentity(reservation.processIdentity!);
  const observation = reservation.observation;
  if (observation?.kind !== "directory")
    throw new ProcessError(ProcessErrno.INVAL, "admitted spawn requires a published directory row");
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

export function spawnIdentity(
  pid: number,
  kind: ProcessKind,
  parent: ProcessRecord | undefined,
  captured: LogicalProcessIdentity | undefined,
): LogicalProcessIdentity {
  const pair =
    captured ??
    snapshotLogicalProcessIdentity(
      kind === "thread" ? parent!.processIdentity : { pid, parentPid: parent!.processIdentity.pid },
    );
  if (kind === "process" && pair.pid !== pid)
    throw new ProcessError(ProcessErrno.INVAL, "process leader must own its execution identity");
  return pair;
}

export function snapshot(
  spec: SpawnRequest,
  selection: Pick<SpawnRequest, "job" | "jobLifetime">,
): Readonly<SpawnRequest> {
  const searchPath = checkedSearchPath(spec.searchPath, spec.executable);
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
    ...(spec.exactDescriptors ? { exactDescriptors: true } : {}),
    ...(spec.signalMask === undefined ? {} : { signalMask: spec.signalMask }),
    ...(spec.signalDefault === undefined ? {} : { signalDefault: spec.signalDefault }),
    ...(searchPath === undefined ? {} : { searchPath }),
    ...(spec.unresolvedCwd ? { unresolvedCwd: true } : {}),
    ...(spec.cwdContext === undefined ? {} : { cwdContext: { ...spec.cwdContext } }),
    ...(spec.hostPrograms === undefined ? {} : { hostPrograms: spec.hostPrograms }),
    ...snapshotSpawnWorker(spec.worker),
  };
}

export function checkInheritedDescriptor(table: DescriptorTable, fd: number): void {
  const source = table.get(fd);
  if (!source) throw new ProcessError(ProcessErrno.BADF, `missing parent descriptor ${fd}`);
  if (source.resource.kind === "socket" && descriptorKernelFd(source) === undefined)
    throw new ProcessError(ProcessErrno.NOTSUP, "socket inheritance is unsupported");
}

export function validateSpawnFdBindings(
  fds: readonly DescriptorBinding[],
  parentDescriptors: DescriptorTable,
): void {
  const bindings = new Set<number>();
  for (const binding of fds) {
    if (!validFd(binding.child) || !validFd(binding.parent) || bindings.has(binding.child)) {
      throw new ProcessError(ProcessErrno.INVAL, "invalid or duplicate descriptor binding");
    }
    checkInheritedDescriptor(parentDescriptors, binding.parent);
    bindings.add(binding.child);
  }
}

export function prepareReservedControls(
  reservation: SpawnReservation,
  spec: SpawnRequest,
  admitted: boolean,
  parent: ProcessRecord | undefined,
) {
  const { interrupt, requestedSignal, jobStop, jobStopAck } = allocateRecordSignals(reservation);
  const outcome = outcomeWord(reservation.outcome);
  const signalState = createSignalState(reservation.signalState);
  // An admitted child's cells were initialized and published by its directory owner, and
  // may already hold a delivery: adoption takes them unchanged.
  if (!admitted) {
    initializeSpawnSignals(
      signalState,
      parent ? signalMask(parent.signalState) : 0n,
      {
        inheritIgnored: spec.exactDescriptors === true,
        signalMask: spec.signalMask,
        signalDefault: spec.signalDefault,
      },
      parent?.signalState,
    );
  }
  return { interrupt, requestedSignal, jobStop, jobStopAck, outcome, signalState };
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

export function inheritSpawnDescriptors(
  pid: number,
  bindings: readonly DescriptorBinding[],
  parentDescriptors: DescriptorTable,
  descriptors: DescriptorTable,
  revocations: Set<() => void>,
): void {
  descriptors.shareKernelControl(parentDescriptors);
  const inherited = new Map<OpenDescription, Descriptor>();
  for (const binding of bindings) {
    const source = parentDescriptors.get(binding.parent)!;
    if (
      source.resource.kind !== "pipe" &&
      source.resource.kind !== "terminal" &&
      descriptorKernelFd(source) !== undefined
    ) {
      descriptors.inherit(binding.child, source);
      continue;
    }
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

export function isMissingRecordError(error: unknown): boolean {
  return (
    error instanceof ProcessError &&
    (error.errno === ProcessErrno.SRCH || error.errno === ProcessErrno.CHILD)
  );
}

export function adoptSharedJob(
  table: ProcessTable,
  parentPid: number,
  job: number,
  rootPid: number | undefined,
  controlParent: number | undefined,
  foreground: boolean,
  jobLifetime: JobLifetime,
  jobIdentity: SharedJobIdentity,
): { job: number; createdJob: boolean } {
  if (table.job(job)) {
    table.adoptJobIdentity(job, jobIdentity);
    return { job, createdJob: false };
  }
  table.createJob(
    jobIdentity.ownerPid ?? parentPid,
    jobIdentity.foreground ?? foreground,
    job,
    jobIdentity,
    jobLifetime,
    rootPid,
  );
  const created = table.job(job);
  if (created && controlParent !== undefined && jobIdentity.controlParent === undefined)
    created.controlParent = controlParent;
  table.adoptJobIdentity(job, jobIdentity);
  return { job, createdJob: true };
}

/** Adopt an already-settled directory row (preset-outcome / no-lifetime fallback) with zero Worker. */
export function admitPresetRecordInto(
  table: ProcessTable,
  handle: DirectoryHandle,
  result: ProcessExit,
): { readonly record: ProcessRecord; readonly state: ReturnType<typeof directoryState> } {
  const state = directoryState(handle);
  const observation = createPresetDirectoryObservation(handle);
  const jobIdentity: SharedJobIdentity = {
    ownerPid: state.jobOwner,
    controlParent: controlLoad(state.jobControlParent),
    leaderPid: state.jobLeaderPid,
    outcome: state.jobOutcome,
    foreground: state.jobForeground,
    jobLifetime: state.jobLifetime,
  };
  const parent = table.get(state.parentPid);
  const controlParent = controlLoad(state.controlParent);
  const { job, createdJob } = adoptSharedJob(
    table,
    state.parentPid,
    state.job,
    state.rootPid,
    controlParent,
    state.jobForeground,
    state.jobLifetime,
    jobIdentity,
  );
  const record: ProcessRecord = {
    pid: state.pid,
    parentPid: state.parentPid,
    processKind: state.processKind,
    processIdentity: state.processIdentity,
    job,
    ...(parent?.cgroup === undefined ? {} : { cgroup: parent.cgroup }),
    image: createProcessImage(1, "/", new DescriptorTable(), null),
    controlParent,
    rootPid: state.rootPid,
    interrupt: state.signals.interrupt,
    requestedSignal: state.signals.requestedSignal,
    signalState: state.signals.signalState,
    ...(state.signals.jobStop ? { jobStop: state.signals.jobStop } : {}),
    ...(state.signals.jobStopAck ? { jobStopAck: state.signals.jobStopAck } : {}),
    outcome: state.signals.outcome,
    observation,
    nativeReturn: captureNativeReturn(observation),
    state: "exited",
    result,
    jobSafe: false,
    signal: result.kind === "signaled" ? result.code : 0,
    revoked: true,
    retirement: { kind: "complete" },
    revocations: new Set(),
    waiters: new Set(),
  };
  try {
    table.insert(record, true);
  } catch (error) {
    if (createdJob) table.removeEmptyJob(job);
    throw error;
  }
  return { record, state };
}

/** Standalone non-owner exec signal reset; applies any unblocked pending default stop locally. */
export function commitStandaloneExecSignals(record: ProcessRecord): number {
  const { fatal, stop } = resetImageSignalsWithStop(record.signalState, record.interrupt, record);
  if (!fatal && stop) {
    if (record.jobStop) {
      controlStore(record.jobStop, 0, encodeJobStop(stop, 1));
      controlNotify(record.jobStop, 0);
    }
    publishWaitStopEvent(record.outcome, stop);
  }
  return fatal;
}

/** Allocate the shared/local signal transport words for one supervisor process record. */
export function allocateRecordSignals(
  source: Pick<SpawnReservation, "interrupt" | "requestedSignal" | "jobStop" | "jobStopAck">,
) {
  return {
    interrupt: signalWord(source.interrupt),
    requestedSignal: signalWord(source.requestedSignal),
    jobStop: signalWord(source.jobStop),
    jobStopAck: signalWord(source.jobStopAck),
  };
}

/** Build the ProcessRecord inserted by `ProcessSupervisor.createRoot`. */
export function buildRootRecord(
  pid: number,
  jobId: number,
  cwd: string,
  options: RootProcessOptions,
  signals: ReturnType<typeof allocateRecordSignals> & {
    readonly signalState: ControlCells;
    readonly outcome: ReturnType<typeof import("../outcome.js").outcomeWord>;
  },
  observation: ProcessRecord["observation"],
): ProcessRecord {
  return {
    pid,
    parentPid: 0,
    processKind: "process",
    processIdentity: snapshotLogicalProcessIdentity({ pid, parentPid: 0 }),
    job: jobId,
    cgroup: undefined,
    image: createProcessImage(1, cwd, options.descriptors ?? new DescriptorTable(), null),
    ...signals,
    observation,
    state: "running",
    result: null,
    jobSafe: false,
    signal: 0,
    revoked: false,
    revocations: new Set(),
    waiters: new Set(),
  };
}

interface AccessRequest {
  result?: number;
  wake?: Int32Array;
  readonly abort: AbortController;
}

interface ProcessAccesses {
  next: number;
  requests: Map<number, AccessRequest>;
}

export interface ProcessAccessHost {
  readonly table: ProcessTable;
  readonly options: SupervisorOptions;
  accessOwner(pid: number): ProcessRecord;
  registerImageRevocation(record: ProcessRecord, image: ProcessImage, hook: () => void): () => void;
}

/** Per-image asynchronous executable-access query tracker for `ProcessSupervisor`. */
export class ProcessAccessController {
  private readonly accesses = new WeakMap<ProcessImage, ProcessAccesses>();

  constructor(private readonly host: ProcessAccessHost) {}

  start(pid: number, path: string, cwd: string, wake?: Int32Array): number {
    const record = this.host.accessOwner(pid);
    const image = record.image;
    if (!path || path.includes("\0") || !cwd.startsWith("/") || cwd.includes("\0"))
      throw new ProcessError(ProcessErrno.INVAL, "invalid executable query");
    if (wake && (!isInt32Array(wake) || !isSharedArrayBuffer(wake.buffer) || wake.length !== 1))
      throw new TypeError("access wake must be one shared int32");
    let owner = this.accesses.get(image);
    if (!owner) {
      this.accesses.set(image, (owner = { next: 1, requests: new Map() }));
      this.host.registerImageRevocation(record, image, () => {
        for (const pending of owner!.requests.values()) pending.abort.abort();
        owner!.requests.clear();
        this.accesses.delete(image);
      });
    }
    if (owner.requests.size >= MAX_ACCESS_REQUESTS || owner.next > 0x7fffffff)
      return -ProcessErrno.AGAIN;
    const id = owner.next++,
      request: AccessRequest = { wake, abort: new AbortController() };
    owner.requests.set(id, request);
    void this.check(pid, image, id, path, cwd, owner, request);
    return id;
  }

  private async check(
    pid: number,
    image: ProcessImage,
    id: number,
    path: string,
    cwd: string,
    owner: ProcessAccesses,
    request: AccessRequest,
  ): Promise<void> {
    const active = () => {
      if (this.host.accessOwner(pid).image !== image || image.phase !== "current")
        throw new ProcessError(ProcessErrno.BADF, "executable query image was replaced");
      if (owner.requests.get(id) !== request)
        throw new ProcessError(ProcessErrno.BADF, "executable query was cancelled");
    };
    let result = 0;
    try {
      active();
      const record = this.host.accessOwner(pid);
      await this.host.options.registry.check(
        path,
        cwd,
        active,
        record.commandPrograms ?? this.host.options.commandPrograms?.(record.rootPid),
        undefined,
        request.abort.signal,
      );
      active();
    } catch (error) {
      result = executableAccessResult(error);
    }
    if (owner.requests.get(id) !== request) return;
    const record = this.host.table.get(pid);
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

  private lookup(pid: number, id: number): { owner: ProcessAccesses; request: AccessRequest } {
    const image = this.host.accessOwner(pid).image;
    const owner = this.accesses.get(image),
      request = owner?.requests.get(id);
    if (!owner || !request) throw new ProcessError(ProcessErrno.BADF, "unknown executable query");
    return { owner, request };
  }

  ready(pid: number, id: number): boolean {
    return this.lookup(pid, id).request.result !== undefined;
  }

  take(pid: number, id: number): number {
    const { owner, request } = this.lookup(pid, id);
    if (request.result === undefined) return -ProcessErrno.AGAIN;
    owner.requests.delete(id);
    return request.result;
  }

  cancel(pid: number, id: number): number {
    const { owner, request } = this.lookup(pid, id);
    owner.requests.delete(id);
    request.abort.abort();
    return 0;
  }
}
