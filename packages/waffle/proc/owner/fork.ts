import { ENOSYS } from "../../core/control/errno.js";
import { controlLoad } from "../control.js";
import {
  activateDirectoryTerminalCredit,
  armDirectoryStampUnit,
  directoryHasProcessSibling,
  directoryState,
  publishReservedDirectoryRow,
  releaseDirectoryStampUnit,
  releaseDirectoryTerminalCredit,
  releaseReservedDirectoryRow,
  reserveDirectoryForkRow,
  reserveDirectoryTerminalCredit,
  settleDirectoryJobLifetimes,
  stampDirectoryAdmission,
  type DirectoryStampUnit,
} from "../directory.js";
import { initializeForkExecSignals, type ForkExecSignalInit } from "../signals.js";
import { spawnError } from "../start-failure.js";
import {
  checkedCgroup,
  checkedProcessCwd,
  checkedProcessKind,
  checkedSignal,
  inheritedCgroup,
  ProcessErrno,
  ProcessError,
  Signal,
  type ProcessExit,
  type SpawnRequest,
} from "../types.js";
import { KernelLaneLost, type LaneKernel } from "./kernel-lane.js";
import {
  buildOwnerLaunchTransport,
  checkedRequest,
  checkLiveParent,
  checkSource,
  isCwdStaged,
  joinedJob,
  kernelMayHoldClone,
  materializeStagedBindings,
  prepareSpawnResources,
  releasePreparedResources,
  resolveStagedCwd,
  runStagePhase,
  type OwnerActiveChildContext,
  type OwnerForkReservation,
  type OwnerImage,
  type OwnerLaunchTransport,
  type OwnerRequestSource,
  type OwnerSpawnHost,
  type PreparedSpawn,
  type PreparedStage,
} from "./spawn.js";
import { addLogicalMember, isOrphanedProcessGroupLive, requestLogicalStop } from "./stop.js";

export interface OwnerForkHost extends OwnerSpawnHost {
  /** Fault the process owner immediately (e.g. on `KernelLaneLost` or unexpected kernel rejection) and abort the turn. */
  fault(error: unknown): never;
  /** Notify the page that a fork reservation `(key, pid)` was disposed without launch/preset. */
  forkDisposed?(key: number, pid: number): void;
}

function releaseChildTtyHolds(image: OwnerImage, reservation: OwnerForkReservation): void {
  if (reservation.childTtyHolds.size === 0) return;
  for (const [endpointId, count] of Array.from(reservation.childTtyHolds.entries())) {
    for (let i = 0; i < count; i++) image.root.ttys.closeHold(image.key, endpointId);
  }
  reservation.childTtyHolds.clear();
}

async function retireAbortedForkChild(
  image: OwnerImage,
  childContextKey: bigint,
  host: OwnerForkHost,
): Promise<void> {
  if (!host.kernel) return;
  try {
    await host.kernel.forkExitChild(image.vfsLaneId!, childContextKey, "exit");
  } catch (error) {
    if (error instanceof KernelLaneLost) {
      await host.kernel.stopped();
      return;
    }
    host.fault(error);
  }
}

const fail = (errno: number, message: string) => new ProcessError(errno, message);

function forkFailure(error: unknown): number {
  return -spawnError(error).errno;
}

/**
 * Single-request `FORK_RESERVE`: validates single-threaded live parent, allocates child PID,
 * claims a hidden phase-2 directory row, reserves one terminal admission credit, and atomically
 * enters Phase 1 fork child mode on `LaneKernel`. Allocates zero SharedArrayBuffers.
 */
export async function serveForkReserve(image: OwnerImage, host: OwnerForkHost): Promise<number> {
  if (image.forkReservation || image.activeChildContext) return -ProcessErrno.AGAIN;
  const directory = image.root.directory;
  let parent: ReturnType<typeof checkSource>;
  try {
    parent = checkSource(image);
  } catch (error) {
    return forkFailure(error);
  }
  if (
    parent.processKind === "thread" ||
    directoryHasProcessSibling(image.handle, parent.processIdentity.pid)
  ) {
    return -ENOSYS;
  }
  if (host.kernel && image.vfsLaneId === undefined) return -ProcessErrno.BADF;

  let childPid: number;
  let reservedSlot: number;
  try {
    childPid = image.root.identities.pid();
    reservedSlot = reserveDirectoryForkRow(directory, childPid).slot;
  } catch (error) {
    return forkFailure(error);
  }
  try {
    reserveDirectoryTerminalCredit(directory);
  } catch (error) {
    releaseReservedDirectoryRow(directory, reservedSlot, childPid);
    return forkFailure(error);
  }

  let childVfsPid = 0;
  let childContextKey = 0n;
  if (host.kernel) {
    childVfsPid = Atomics.add(new Int32Array(image.root.vfsAllocator), 1, 1);
    try {
      childContextKey = await host.kernel.forkEnterChild(image.vfsLaneId!, childVfsPid, childPid);
    } catch (error) {
      releaseReservedDirectoryRow(directory, reservedSlot, childPid);
      releaseDirectoryTerminalCredit(directory);
      if (error instanceof KernelLaneLost) host.fault(error);
      return forkFailure(error);
    }
  }

  if (image.retired) {
    await retireAbortedForkChild(image, childContextKey, host);
    releaseReservedDirectoryRow(directory, reservedSlot, childPid);
    releaseDirectoryTerminalCredit(directory);
    return -ProcessErrno.SRCH;
  }

  image.forkReservation = {
    pid: childPid,
    slot: reservedSlot,
    state: "reserved",
    childContextKey,
    childTtyHolds: new Map(),
  };
  if (host.kernel) {
    image.activeChildContext = {
      parentLaneId: image.vfsLaneId!,
      childContextKey,
      childVfsPid,
      childTaskPid: childPid,
    };
  }
  return childPid;
}

async function exitForkChildForTerminalCommit(
  image: OwnerImage,
  reservationPid: number,
  host: OwnerForkHost,
): Promise<NonNullable<OwnerImage["forkReservation"]> | number> {
  const reservation = image.forkReservation;
  if (!reservation || reservation.pid !== reservationPid || reservation.state !== "reserved") {
    return -ProcessErrno.SRCH;
  }
  reservation.state = "committing";
  const active = image.activeChildContext;
  if (active && host.kernel) {
    try {
      await host.kernel.forkExitChild(active.parentLaneId, active.childContextKey, "exit");
    } catch (error) {
      host.fault(error);
    }
    image.activeChildContext = undefined;
  }
  return reservation;
}

/**
 * Fixed-frame `FORK_CANCEL`: retires the active child context, releases child-only TTY holds,
 * frees the hidden phase-2 row, releases the terminal admission credit, and notifies the page.
 */
export async function serveForkCancel(
  image: OwnerImage,
  reservationPid: number,
  host: OwnerForkHost,
): Promise<number> {
  const reservation = await exitForkChildForTerminalCommit(image, reservationPid, host);
  if (typeof reservation === "number") return reservation;
  const directory = image.root.directory;
  releaseChildTtyHolds(image, reservation);
  releaseReservedDirectoryRow(directory, reservation.slot, reservation.pid);
  releaseDirectoryTerminalCredit(directory);
  image.forkReservation = undefined;
  host.forkDisposed?.(image.key, reservation.pid);
  return 0;
}

function checkedForkExitOutcome(
  kind: "exited" | "signaled",
  code: number,
): Extract<ProcessExit, { kind: "exited" | "signaled" }> {
  if (kind === "exited") {
    const normalized = code & 0xff;
    return { kind: "exited", code: normalized, status: normalized };
  }
  const signal = checkedSignal(code);
  return { kind: "signaled", code: signal, status: 128 + signal };
}

/**
 * Option A `FORK_EXIT`: atomically retires the child VFS context BEFORE turn C commits, then
 * activates the reserved terminal credit, publishes the preset outcome in place (`STARTED = 4n`),
 * skips `commandTransferFailed`, and posts `OwnerPresetOutcomePayload`.
 */
export async function serveForkExit(
  image: OwnerImage,
  reservationPid: number,
  outcomeKind: "exited" | "signaled",
  outcomeCode: number,
  host: OwnerForkHost,
  source: OwnerRequestSource,
): Promise<number> {
  let outcome: Extract<ProcessExit, { kind: "exited" | "signaled" }>;
  try {
    outcome = checkedForkExitOutcome(outcomeKind, outcomeCode);
  } catch (error) {
    return forkFailure(error);
  }
  const reservation = await exitForkChildForTerminalCommit(image, reservationPid, host);
  if (typeof reservation === "number") return reservation;

  const directory = image.root.directory;
  activateDirectoryTerminalCredit(directory);
  const witness = armDirectoryStampUnit(directory, reservation.slot, reservation.pid);
  let published: ReturnType<typeof publishReservedDirectoryRow>;
  try {
    published = publishReservedDirectoryRow(
      image.handle,
      reservation.slot,
      reservation.pid,
      { kind: "preset-outcome", outcome },
      {
        armWitness: false,
        checkParent: (liveParent) => checkLiveParent(image, liveParent, false, false),
      },
    );
  } catch {
    // Synchronously deliver SIGKILL if rejection was due to a closing caller-fatal job (lifetime === 3),
    // then settle STAMP_WITNESS strictly before freeing the hidden phase-2 row.
    settleDirectoryJobLifetimes(directory);
    releaseDirectoryStampUnit(witness);
    releaseChildTtyHolds(image, reservation);
    releaseReservedDirectoryRow(directory, reservation.slot, reservation.pid);
    image.forkReservation = undefined;
    host.forkDisposed?.(image.key, reservation.pid);
    return -ProcessErrno.SRCH;
  }

  releaseChildTtyHolds(image, reservation);
  image.forkReservation = undefined;
  host.launch({
    kind: "preset-outcome",
    root: image.root.key,
    sourceImage: image.key,
    id: source.id,
    handle: { directory, slot: reservation.slot, pid: reservation.pid },
    outcome,
    stamp: published.stamp,
  });
  return reservation.pid;
}

function prepareForkExec(image: OwnerImage, reservationPid: number, raw: unknown): PreparedSpawn {
  const parent = checkSource(image);
  const request = checkedRequest(raw);
  const processKind = checkedProcessKind(request.processKind);
  if (processKind === "thread") {
    throw fail(ProcessErrno.INVAL, "fork-exec cannot launch a thread");
  }
  if (request.pgroup !== undefined || request.setsid) {
    throw fail(ProcessErrno.INVAL, "fork-exec cannot change process group or session");
  }
  const hasHostTerminal =
    request.hostTerminalMaster !== undefined ||
    request.resources.some((resource) => resource.kind === "tty" && resource.hostTerminalSlave);
  if (hasHostTerminal) {
    throw fail(
      image.hostCommand ? ProcessErrno.INVAL : ProcessErrno.PERM,
      "fork-exec cannot attach a host terminal",
    );
  }
  const cwd = checkedProcessCwd(request.cwd);
  const cgroup = inheritedCgroup(checkedCgroup(image.cgroup), request, "process");
  joinedJob(image, parent.job);
  const normalizedRequest = { ...request, job: parent.job };
  return prepareSpawnResources(
    image,
    reservationPid,
    parent.job,
    "independent",
    "process",
    cwd,
    cgroup,
    normalizedRequest,
  );
}

/**
 * Reversible `FORK_EXEC`: acquires an unreserved stamp (never touching `reserved` before
 * publication), stages a separate `staged: true` successor from `childContext`, commits in turn C
 * via `publishReservedDirectoryRow` + `initializeForkExecSignals`, releases the unused terminal
 * credit, posts `OwnerSpawnLaunchPayload` with `retiresChildContextKey`, and awaits idempotent
 * `FORK_EXIT_CHILD` before `DONE`. On any pre-commit failure, settles `STAMP_WITNESS` before
 * `DONE` and leaves `forkReservation` and `activeChildContext` intact for retry or `_exit`.
 */
export async function serveForkExec(
  image: OwnerImage,
  reservationPid: number,
  signals: ForkExecSignalInit,
  raw: unknown,
  host: OwnerForkHost,
  source: OwnerRequestSource,
): Promise<number> {
  const reservation = image.forkReservation;
  if (!reservation || reservation.pid !== reservationPid || reservation.state !== "reserved") {
    return -ProcessErrno.SRCH;
  }
  const directory = image.root.directory;
  try {
    stampDirectoryAdmission(directory);
  } catch (error) {
    return forkFailure(error);
  }
  const witness: DirectoryStampUnit = armDirectoryStampUnit(
    directory,
    reservation.slot,
    reservation.pid,
  );
  let prepared: PreparedSpawn;
  try {
    prepared = prepareForkExec(image, reservation.pid, raw);
  } catch (error) {
    releaseDirectoryStampUnit(witness);
    return forkFailure(error);
  }

  const active = image.activeChildContext;
  const cwdStaged = isCwdStaged(prepared, active);
  const stage: PreparedStage = {};
  try {
    await runStagePhase(image, prepared, active, cwdStaged, host, stage);
  } catch (error) {
    const mayHold =
      stage.cloned !== undefined || stage.staged !== undefined || kernelMayHoldClone(error);
    try {
      await releasePreparedResources(
        prepared,
        mayHold,
        stage.staged?.childContextKey,
        active !== undefined,
        host,
      );
    } finally {
      releaseDirectoryStampUnit(witness);
    }
    if (error instanceof KernelLaneLost) host.fault(error);
    return forkFailure(error);
  }

  let transport: OwnerLaunchTransport;
  let publishedStamp: DirectoryStampUnit;
  let publishedRequest: SpawnRequest;
  try {
    const resolved = resolveStagedCwd(prepared, stage.staged, cwdStaged);
    publishedRequest = resolved.publishedRequest;
    const committed = commitForkExec(
      image,
      reservation.slot,
      reservation.pid,
      signals,
      prepared,
      resolved.effectiveCwd,
      stage,
    );
    transport = committed.transport;
    publishedStamp = committed.stamp;
  } catch (error) {
    try {
      await releasePreparedResources(
        prepared,
        stage.cloned !== undefined || stage.staged !== undefined,
        stage.staged?.childContextKey,
        active !== undefined,
        host,
      );
    } finally {
      releaseDirectoryStampUnit(witness);
    }
    return forkFailure(error);
  }

  image.activeChildContext = undefined;
  releaseChildTtyHolds(image, reservation);
  releaseDirectoryTerminalCredit(directory);
  image.forkReservation = undefined;

  host.launch({
    kind: "spawn",
    root: image.root.key,
    sourceImage: image.key,
    id: source.id,
    attachment: prepared.needsAttachment,
    transport,
    request: publishedRequest,
    vfsPid: prepared.vfsPid,
    cloned: stage.cloned !== undefined || stage.staged !== undefined,
    parentVfsPid: image.vfsPid,
    parentCaller: image.caller,
    stamp: publishedStamp,
    forkExec: true,
    ...(active ? { retiresChildContextKey: active.childContextKey } : {}),
    ...(cwdStaged && stage.staged !== undefined ? { cwdStaged: true } : {}),
  });

  if (active && host.kernel) {
    try {
      await host.kernel.forkExitChild(active.parentLaneId, active.childContextKey, "exec-commit");
    } catch (error) {
      host.fault(error);
    }
  }
  await host.barrier?.("committed");
  return reservation.pid;
}

function commitForkExec(
  image: OwnerImage,
  slot: number,
  pid: number,
  signals: ForkExecSignalInit,
  prepared: PreparedSpawn,
  effectiveCwd: string,
  stage: PreparedStage,
): { readonly transport: OwnerLaunchTransport; readonly stamp: DirectoryStampUnit } {
  const parent = checkSource(image);
  joinedJob(image, parent.job);
  const { bindings, resources } = materializeStagedBindings(image, prepared, stage);
  const published = publishReservedDirectoryRow(
    image.handle,
    slot,
    pid,
    {
      kind: "exec",
      initializeSignals: (signalCells) => initializeForkExecSignals(signalCells, signals),
    },
    {
      armWitness: false,
      checkParent: (liveParent) => checkLiveParent(image, liveParent, false, true),
    },
  );
  image.root.ttys.onSpawnProcess(parent.processIdentity.pid, pid, false);
  const transport = buildOwnerLaunchTransport(
    image,
    published,
    prepared,
    effectiveCwd,
    bindings,
    resources,
  );
  const childRow = directoryState({
    directory: published.directory,
    slot: published.slot,
    pid: published.pid,
  });
  addLogicalMember(image.root, published.pid, published.slot, published.pid, 1, childRow);
  const childPgid = controlLoad(childRow.membership, 0);
  const childSid = controlLoad(childRow.membership, 1);
  const orphaned = isOrphanedProcessGroupLive(image.root.directory, childSid, childPgid);
  if (!orphaned) {
    image.root.jobControl.nonOrphanedGroups.add(`${childSid}:${childPgid}`);
  }
  if (published.pendingStop !== 0 && (published.pendingStop === Signal.SIGSTOP || !orphaned)) {
    requestLogicalStop(image.root, published.pid, published.pendingStop, [childRow]);
  }
  return { transport, stamp: published.stamp };
}

async function exitForkChildOnRetire(
  active: OwnerActiveChildContext,
  host: { readonly kernel?: LaneKernel; fault(error: unknown): void },
): Promise<boolean> {
  if (!host.kernel) return true;
  try {
    await host.kernel.forkExitChild(active.parentLaneId, active.childContextKey, "exit");
    return true;
  } catch (error) {
    if (error instanceof KernelLaneLost) {
      await host.kernel.stopped();
      return true;
    }
    host.fault(error);
    return false;
  }
}

/**
 * Clean up any uncommitted fork reservation and active child context when an image retires,
 * strictly after all in-flight turns for that image have settled. Returns false if an unexpected
 * kernel rejection faulted the owner so `retire()` must not emit `image-settled`.
 */
export async function retireForkReservation(
  image: OwnerImage,
  host: {
    readonly kernel?: LaneKernel;
    fault(error: unknown): void;
    forkDisposed?(key: number, pid: number): void;
  },
): Promise<boolean> {
  const active = image.activeChildContext;
  if (active) {
    image.activeChildContext = undefined;
    if (!(await exitForkChildOnRetire(active, host))) return false;
  }
  const reservation = image.forkReservation;
  if (!reservation) return true;
  image.forkReservation = undefined;
  releaseChildTtyHolds(image, reservation);
  releaseReservedDirectoryRow(image.root.directory, reservation.slot, reservation.pid);
  releaseDirectoryTerminalCredit(image.root.directory);
  host.forkDisposed?.(image.key, reservation.pid);
  return true;
}
