import { allocateSharedControl } from "../../memory/control.ts";
import {
  DescriptorTable,
  MAX_DESCRIPTOR,
  OpenDescription,
  descriptorKernelFd,
  isKernelSocket,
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
import { claimOutcome, outcomeWord, publishWaitStopEvent, readOutcome } from "../outcome.js";
import type { ProcessRetirementOptions } from "./retirement.js";
import type { ExecutableRegistry, ResolvedExecutable } from "../registry.js";
import {
  checkedSignalNumber,
  createSignalState,
  defaultSignalTerminates,
  encodeJobStop,
  initializeSpawnSignals,
  requestSignal,
  resetImageSignalsWithStop,
  signalMask,
  stopsByDefault,
  SignalAction,
} from "../signals.js";
import { createProcessImage, type ProcessRecord, type ProcessTable } from "../table.js";
import {
  FIRST_IMAGE_GENERATION,
  CommandPrograms,
  ProcessExitKind,
  ProcessErrno,
  ProcessError,
  Signal,
  checkedProcessCwd,
  checkedProcessKind,
  checkedSearchPath,
  snapshotLogicalProcessIdentity,
  snapshotSpawnWorker,
  type CommandProcessContext,
  type DescriptorBinding,
  JobLifetime,
  type LogicalProcessIdentity,
  type ProcessContext,
  type ProcessExit,
  type ProcessHandle,
  type ProcessKind,
  type SharedJobIdentity,
  type SpawnRequest,
  type SpawnReservation,
} from "../types.js";
import { NodeKinds } from "../../core/node-kinds.js";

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
  /**
   * The image `generation` of `pid` resolved and is about to launch: the argv it runs and the
   * file it leased, if any. A spawn and an exec successor each report once.
   */
  imageResolved?(pid: number, generation: number, argv: readonly string[], exePath?: string): void;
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
      : new Int32Array(source ?? allocateSharedControl(Int32Array.BYTES_PER_ELEMENT));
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
  if (observation?.kind !== NodeKinds.DIRECTORY)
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
    ...(spec.observeStart ? { observeStart: true } : {}),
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
  if (source.resource.kind === NodeKinds.SOCKET && !isKernelSocket(source))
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
  if (
    (resource.kind !== NodeKinds.PIPE && resource.kind !== NodeKinds.TERMINAL) ||
    !resource.forProcess
  )
    return source;
  const owned = resource.forProcess(pid);
  // Only the description, resource and rights travel: the parent binding's slot handle and table
  // ownership belong to the parent's endpoint, not this process's.
  const target: Descriptor =
    owned === resource
      ? source
      : {
          description: new OpenDescription(owned, () => owned.close?.()),
          resource: owned,
          rightsBase: source.rightsBase,
          rightsInheriting: source.rightsInheriting,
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
  const inherited = new Map<OpenDescription, Descriptor>();
  for (const binding of bindings) {
    const source = parentDescriptors.get(binding.parent)!;
    const kernelResource =
      source.resource.kind === NodeKinds.FILE ||
      source.resource.kind === NodeKinds.DIRECTORY ||
      isKernelSocket(source);
    if (kernelResource && descriptorKernelFd(source) !== undefined) {
      descriptors.inherit(binding.child, source);
      continue;
    }
    let target = inherited.get(source.description);
    if (!target) {
      target = descriptorForProcess(source, pid, revocations);
      inherited.set(source.description, target);
    }
    descriptors.inherit(binding.child, {
      description: target.description,
      resource: target.resource,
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

/** Adopt an already-settled directory row (preset-outcome / no-lifetime fallback) with zero Worker.
 * Keeps `result` private (`null`) until ProcessOwner confirmation settles so an auto-reap
 * candidate is never exposed to host waits. */
export function admitPresetRecordInto(
  table: ProcessTable,
  handle: DirectoryHandle,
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
    image: createProcessImage(FIRST_IMAGE_GENERATION, "/", new DescriptorTable(), null),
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
    state: "running",
    result: null,
    jobSafe: false,
    signal: 0,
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
    image: createProcessImage(
      FIRST_IMAGE_GENERATION,
      cwd,
      options.descriptors ?? new DescriptorTable(),
      null,
    ),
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

/** Direct SIGKILL, or non-owner fallback for standalone/Node records without a process owner. */
export function recordSupervisorSignal(
  record: ProcessRecord,
  signal: number,
  localSignal: boolean,
): void {
  if (record.result || record.revoked) return;
  const delivery = requestSignal(record, signal, localSignal);
  if (delivery.action === SignalAction.DEFAULT || delivery.action === SignalAction.HANDLED)
    record.signal = controlLoad(record.requestedSignal, 0);
  if (
    delivery.outcome?.kind === ProcessExitKind.SIGNALED &&
    delivery.outcome.code === Signal.SIGKILL
  )
    record.signal = Signal.SIGKILL;
}

/** Resolve and claim an explicit guest default-signal outcome, or null when non-terminating. */
export function claimSupervisorDefaultSignal(
  record: ProcessRecord,
  signal: number | undefined,
  localSignal: boolean,
): ProcessExit | null {
  const settled = readOutcome(record.outcome);
  if (settled) return settled;
  const sig = checkedSignalNumber(
    signal ?? (record.signal || controlLoad(record.requestedSignal, 0)),
  );
  const killed = controlLoad(record.requestedSignal, 0) === Signal.SIGKILL;
  if (!killed && stopsByDefault(sig)) {
    throw new ProcessError(ProcessErrno.NOTSUP, "stop signals require a process owner");
  }
  if (!killed && !defaultSignalTerminates(sig)) return null;
  return claimOutcome(
    record.outcome,
    {
      kind: ProcessExitKind.SIGNALED,
      code: killed ? Signal.SIGKILL : sig,
    },
    undefined,
    undefined,
    localSignal,
  );
}

async function waitRecordRetirement(record: ProcessRecord): Promise<void> {
  if (!record.result) await new Promise<void>((resolve) => record.waiters.add(() => resolve()));
  await Promise.resolve();
  await record.stopping?.complete;
}

/** Resolve a process's job, falling back to an uncollected job led by `pid` after auto-reap. */
export function resolveJobOf(table: ProcessTable, pid: number): number {
  const record = table.get(pid);
  if (record) return record.job;
  for (const job of table.jobValues()) {
    if (job.leaderPid === pid && !table.jobClaimed(job.id)) return job.id;
  }
  throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
}

/** Kill and retire every record and job in `table` on supervisor teardown. */
export function disposeSupervisorTable(
  table: ProcessTable,
  recordKill: (record: ProcessRecord) => void,
  finishSignaled: (pid: number) => void,
  report: (error: unknown) => void,
): void {
  const records = Array.from(table.values());
  const retained = Array.from(table.jobValues()).some(
    (job) => job.jobLifetime === JobLifetime.CALLER_FATAL,
  );
  const drained = retained ? records.map((record) => waitRecordRetirement(record)) : [];
  for (const record of records) {
    if (!record.revoked) recordKill(record);
  }
  for (const record of records) {
    if (table.get(record.pid) !== record) continue;
    finishSignaled(record.pid);
    if (!retained) {
      table.remove(record.pid);
      table.removeJob(record.job);
    }
  }
  if (!retained) {
    table.clearJobs();
    return;
  }
  void Promise.all(drained).then(
    () => {
      for (const record of records) table.remove(record.pid);
      table.clearJobs();
    },
    (error) => report(error),
  );
}
