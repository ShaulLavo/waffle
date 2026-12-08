import { EIO } from "../../core/control/errno.ts";
import type { CallerContext, OpenOptions } from "../../vfs/types.js";
import type {
  StageContextResult,
  StageExpectedGrant,
  StageFileAction,
  StageGuestFdSpec,
  StagePreopenSpec,
  StageVfsEntry,
} from "../../vfs/kernel/process-table.js";
import { commandTransferFailed, initializeCommandExec } from "../command-transfer.js";
import { controlLoad } from "../control.js";
import {
  checkDirectoryJobAdmission,
  directoryState,
  findDirectoryJob,
  releaseDirectoryStampUnit,
  releaseUnarmedDirectoryActive,
  reserveDirectorySpawn,
  settleDirectoryJobLifetimes,
  stampDirectoryAdmission,
  type DirectoryHandle,
  type DirectoryStampUnit,
} from "../directory.js";
import type { ProcessIdentityAllocator } from "../identity.js";
import { readOutcome } from "../outcome.js";
import type {
  PipeMode,
  PipePublicationRegistry,
  PipePublicationRegistryHandle,
  PipeReservation,
  SharedPipe,
} from "../pipes.js";
import { copyThreadSignalDispositions, type SpawnSignalInit } from "../signals.js";
import { spawnError } from "../start-failure.js";
import {
  checkedCgroup,
  checkedJobLifetime,
  checkedProcessCwd,
  checkedProcessKind,
  checkedSearchPath,
  checkedSpawnAttributes,
  inheritedCgroup,
  ProcessErrno,
  ProcessError,
  snapshotSpawnWorker,
  type DescriptorBinding,
  type JobLifetime,
  type ProcessExit,
  type ProcessKind,
  type SpawnRequest,
} from "../types.js";
import type { WorkerDescriptorBinding, WorkerProcessTransport } from "../worker-client.js";
import { MAX_SPAWN_FDS } from "../../vfs/transport/lane-layout.js";
import { resolveSpawnMembership } from "./groups.js";
import { KernelLaneLost, type LaneKernel } from "./kernel-lane.js";
import type { OwnerLaneView } from "./lane.js";
import {
  requestNeedsAttachment,
  type CommittedResource,
  type WirePipe,
  type WireResource,
} from "./attachment.js";
import {
  finalizeExactStage,
  kernelRightsToWasiMask,
  planExactStage,
  type ExactStagePlan,
  type ExactStageResource,
} from "./exact-stage.js";
import type { OwnerPipeDirectory } from "./pipe-directory.js";
import type { OwnerRequestBody, OwnerWireBinding } from "./request-codec.js";
import type { TtyController } from "../tty/controller.js";
import { addLogicalMember, isOrphanedProcessGroupLive, type LogicalStopStore } from "./stop.js";

/** One process directory the page adopted, with the shared allocators its spawns draw from. */
export interface OwnerRoot {
  readonly key: number;
  readonly directory: SharedArrayBuffer;
  readonly identity: SharedArrayBuffer;
  readonly identities: ProcessIdentityAllocator;
  readonly pipes: PipePublicationRegistry;
  readonly pipeRegistry: PipePublicationRegistryHandle;
  /** The root's pipes as the page registered them; spawns name pipe ends by id in it. */
  readonly pipeDirectory: OwnerPipeDirectory;
  /** Shared readiness/generation table for this root's PTYs. */
  readonly ttyTable: SharedArrayBuffer;
  /** Single owner of this root's PTY state, queues, holds, and controlling terminals. */
  readonly ttys: TtyController;
  /** Owner-local job-control state (logical stop records, execution members, orphan edge set). */
  readonly jobControl: LogicalStopStore;
  /** The filesystem's shared lane and pid counter; the owner issues each child's VFS pid. */
  readonly vfsAllocator: SharedArrayBuffer;
  /** Optional virtual `/etc/machine-id` configured on the root's filesystem. */
  readonly machineId?: string;
  /** Whether fatal guest signals wait for the page's synchronous host-revocation acknowledgement. */
  readonly acknowledgeSignals?: boolean;
  /** Whether Phase 1 fork transitions fence the page socket lane before rewriting the slot table. */
  readonly fenceForkContexts?: boolean;
  /** Per-pid non-recycled park words (e.g. `NET_WORD_PARK`) registered by active images. */
  readonly imageParks?: Map<number, Set<Int32Array>>;
}

/** Active Phase 1 fork child context bound to an image while child mode executes (I7). */
export interface OwnerActiveChildContext {
  readonly parentLaneId: number;
  readonly childContextKey: bigint;
  readonly childVfsPid: number;
  readonly childTaskPid: number;
}

/** Reserved Phase 1 fork child identity, hidden phase-2 row, and terminal credit. */
export interface OwnerForkReservation {
  readonly pid: number;
  readonly slot: number;
  state: "reserved" | "committing";
  readonly childContextKey: bigint;
  /** Child-opened TTY holds acquired during this fork reservation (`endpointId -> refCount`). */
  readonly childTtyHolds: Map<number, number>;
}

/** One registered process image: a guest Worker image, or a page-hosted command root. */
export interface OwnerImage {
  readonly key: number;
  readonly root: OwnerRoot;
  readonly handle: DirectoryHandle;
  readonly generation: number;
  readonly vfsPid: number;
  /** The parent image's authenticated VFS guest lane id, used by `FORK_ENTER_CHILD`. */
  readonly vfsLaneId?: number;
  readonly caller: CallerContext;
  readonly cgroup?: string;
  readonly hostPrograms?: "byte-backed" | "guest";
  readonly commandTransfer?: SharedArrayBuffer;
  readonly hostCommand?: boolean;
  readonly lane: OwnerLaneView;
  /** Per-lane park word woken on owner signal delivery and image retirement, cleared before `image-settled`. */
  park?: Int32Array;
  retired: boolean;
  forkReservation?: OwnerForkReservation;
  activeChildContext?: OwnerActiveChildContext;
}

/** The spawn as the requester describes it. Nothing in it holds a reference. */
export type OwnerSpawnRequest = OwnerRequestBody;

/** Owner-built transport without a page-ticketed `lifetime` SAB (zero owner SAB allocation). */
export type OwnerLaunchTransport = Omit<WorkerProcessTransport, "lifetime">;

/** Everything the page needs to register or reject a spawned child. It owns the stamp unit. */
export interface OwnerSpawnLaunchPayload {
  readonly kind: "spawn";
  readonly sourceImage: number;
  readonly root: number;
  /**
   * The child's transport (without `lifetime`; page SpawnReceipts tickets it). Its resources
   * are the committed list: reservations and cloned kernel fds, which the page joins with the
   * request's attachment and binds at receipt.
   */
  readonly transport: OwnerLaunchTransport;
  /** The image request id this payload commits, for the page's attachment join. */
  readonly id: number;
  /** Whether the request's launch attachment is on the image's attachment port. */
  readonly attachment: boolean;
  readonly request: SpawnRequest;
  readonly vfsPid: number;
  /** Whether SPAWN_FDS created the child's kernel record, so the page adopts it. */
  readonly cloned: boolean;
  readonly parentVfsPid: number;
  readonly parentCaller: CallerContext;
  readonly stamp: DirectoryStampUnit;
  /** Optional Phase 1 fork child context key to retire idempotently at page receipt. */
  readonly retiresChildContextKey?: bigint;
  /** True when this launch payload commits a Phase 1 `FORK_EXEC` (never falls back to registry). */
  readonly forkExec?: true;
  /** True when `stageActions` already set the child's kernel working directory (`chdir`/`fchdir`). */
  readonly cwdStaged?: boolean;
}

/** A fork child that already settled inside the parent Worker (FORK_EXIT) and launches no Worker. */
export interface OwnerPresetOutcomePayload {
  readonly kind: "preset-outcome";
  readonly sourceImage: number;
  readonly root: number;
  readonly id: number;
  readonly handle: DirectoryHandle;
  readonly outcome: ProcessExit;
  readonly stamp: DirectoryStampUnit;
}

/** Owner-committed launch or preset-outcome handoff to the page. */
export type OwnerLaunchPayload = OwnerSpawnLaunchPayload | OwnerPresetOutcomePayload;

export interface OwnerSpawnHost {
  /** The owner's kernel lane; a runtime without a VFS kernel spawns without kernel fds. */
  readonly kernel?: LaneKernel;
  /** Posts the payload to the page. A throw is a process-owner fault. */
  launch(payload: OwnerLaunchPayload): void;
  report(error: unknown): void;
  /** Test barriers between the owner's steps; production passes none. */
  readonly barrier?: (step: OwnerSpawnStep) => Promise<void> | void;
}

export type OwnerSpawnStep = "prepared" | "cloned" | "committed";

/** Which request a payload commits: the id its image published on its lane. */
export interface OwnerRequestSource {
  readonly id: number;
}

/** Child-side pipe reservation held by a prepared spawn until commit or rollback. */
interface HeldPipeReservation {
  readonly pipe: SharedPipe;
  readonly reservation: PipeReservation;
}

export interface PreparedSpawn {
  readonly pipes: PipePublicationRegistry;
  readonly ttys: TtyController;
  readonly request: SpawnRequest;
  readonly processKind: ProcessKind;
  readonly pid: number;
  readonly job: number;
  readonly jobLifetime: JobLifetime;
  readonly cwd: string;
  readonly cgroup: string | undefined;
  readonly hostPrograms: "byte-backed" | "guest" | undefined;
  readonly vfsPid: number;
  readonly bindings: OwnerWireBinding[];
  readonly resources: readonly ExactStageResource[];
  /** Child-side ring reservations this spawn holds until the page owns the child. */
  readonly reservations: HeldPipeReservation[];
  /** Child-side TTY transfer holds this spawn holds until the child image adopts them. */
  readonly ttyTransfers: number[];
  /** Parent kernel fds to clone, with captured incarnations and the resource index each clone replaces. */
  readonly kernelFds: number[];
  readonly kernelIncarnations: number[];
  readonly kernelResources: number[];
  readonly needsAttachment: boolean;
  readonly hostTerminalCtty?: { readonly slot: number; readonly generation: number };
  readonly exactDescriptors?: boolean;
  readonly signalMask?: bigint;
  readonly signalDefault?: bigint;
  readonly stageActions?: readonly StageFileAction[];
  readonly stagePreopens?: readonly StagePreopenSpec[];
}

const fail = (errno: number, message: string) => new ProcessError(errno, message);

export interface PreparedStage {
  cloned?: number[];
  staged?: StageContextResult;
  exactPlan?: ExactStagePlan;
}

interface ArmedRowRollback {
  readonly stamp: DirectoryStampUnit;
  releaseRow(): void;
}

function hasStageActionCwd(actions: readonly StageFileAction[] | undefined): boolean {
  return actions?.some((action) => action.kind === "chdir" || action.kind === "fchdir") ?? false;
}

/** True when `STAGE_CONTEXT` owns the child's kernel working directory (`chdir`/`fchdir`/exact/fork). */
export function isCwdStaged(
  prepared: PreparedSpawn,
  forkChild: OwnerActiveChildContext | undefined,
): boolean {
  return (
    forkChild !== undefined ||
    prepared.exactDescriptors === true ||
    hasStageActionCwd(prepared.stageActions)
  );
}

function usesLegacyStageContext(
  prepared: PreparedSpawn,
  forkChild: OwnerActiveChildContext | undefined,
): boolean {
  return (
    forkChild !== undefined ||
    (prepared.stageActions !== undefined && prepared.stageActions.length > 0) ||
    (prepared.stagePreopens !== undefined && prepared.stagePreopens.length > 0)
  );
}

export async function runStagePhase(
  image: OwnerImage,
  prepared: PreparedSpawn,
  forkChild: OwnerActiveChildContext | undefined,
  cwdStaged: boolean,
  host: OwnerSpawnHost,
  out: PreparedStage,
): Promise<void> {
  await host.barrier?.("prepared");
  if (prepared.exactDescriptors) {
    const exactPlan = planExactStage(prepared.bindings, prepared.resources, prepared.stageActions);
    out.exactPlan = exactPlan;
    if (forkChild !== undefined || exactPlan.needsKernelStage || host.kernel !== undefined) {
      out.staged = await stageKernelContext(
        image,
        prepared,
        forkChild,
        cwdStaged,
        host.kernel,
        exactPlan.kernelActions,
        exactPlan.sourceKernelFds,
        exactPlan.initialGuestFds,
      );
    }
    if (exactPlan.deferredError) throw exactPlan.deferredError;
  } else if (usesLegacyStageContext(prepared, forkChild)) {
    out.staged = await stageKernelContext(
      image,
      prepared,
      forkChild,
      cwdStaged,
      host.kernel,
      prepared.stageActions,
    );
  } else if (prepared.kernelFds.length) {
    out.cloned = await cloneKernelFds(image, prepared, host.kernel);
  }
  await host.barrier?.("cloned");
}

/**
 * The owner's spawn: a prepare turn that nothing outside the owner can observe, at most one
 * SPAWN_FDS wait, and a commit turn that rechecks and then publishes the child in the
 * directory. Resolves to the child pid or a negative errno. Every failure path releases what
 * it took, and the stamp unit last, once that release has settled.
 */
export async function serveSpawn(
  image: OwnerImage,
  raw: unknown,
  host: OwnerSpawnHost,
  source: OwnerRequestSource,
): Promise<number> {
  const directory = image.root.directory;
  try {
    stampDirectoryAdmission(directory);
  } catch (error) {
    return failure(error);
  }
  let prepared: PreparedSpawn;
  try {
    prepared = prepare(image, raw);
  } catch (error) {
    releaseUnarmedDirectoryActive(directory);
    return failure(error);
  }
  const cwdStaged = isCwdStaged(prepared, undefined);
  const stage: PreparedStage = {};
  try {
    await runStagePhase(image, prepared, undefined, cwdStaged, host, stage);
  } catch (error) {
    const mayHold =
      stage.cloned !== undefined || stage.staged !== undefined || kernelMayHoldClone(error);
    await rollback(
      prepared,
      directory,
      mayHold,
      stage.staged?.childContextKey,
      false,
      undefined,
      host,
    );
    return failure(error);
  }
  const { cloned, staged } = stage;
  let armedRollback: ArmedRowRollback | undefined;
  let effectiveCwd = prepared.cwd;
  let publishedRequest = prepared.request;
  let committed: { readonly transport: OwnerLaunchTransport; readonly stamp: DirectoryStampUnit };
  try {
    const resolved = resolveStagedCwd(prepared, staged, cwdStaged);
    effectiveCwd = resolved.effectiveCwd;
    publishedRequest = resolved.publishedRequest;
    committed = commit(image, prepared, effectiveCwd, stage, (armed) => {
      armedRollback = armed;
    });
  } catch (error) {
    await rollback(
      prepared,
      directory,
      cloned !== undefined || staged !== undefined,
      staged?.childContextKey,
      false,
      armedRollback,
      host,
    );
    return failure(error);
  }
  // The child is published; from here on its outcome, not a refusal, reports any failure.
  host.launch({
    kind: "spawn",
    root: image.root.key,
    sourceImage: image.key,
    id: source.id,
    attachment: prepared.needsAttachment,
    transport: committed.transport,
    request: publishedRequest,
    vfsPid: prepared.vfsPid,
    cloned: cloned !== undefined || staged !== undefined,
    parentVfsPid: image.vfsPid,
    parentCaller: image.caller,
    stamp: committed.stamp,
    ...(cwdStaged ? { cwdStaged: true } : {}),
  });
  await host.barrier?.("committed");
  return committed.transport.pid;
}

function stageKernelContext(
  image: OwnerImage,
  prepared: PreparedSpawn,
  forkChild: OwnerActiveChildContext | undefined,
  includeCwd: boolean,
  kernel: LaneKernel | undefined,
  actions: readonly StageFileAction[] | undefined,
  sourceFds?: readonly number[],
  guestFds?: readonly StageGuestFdSpec[],
): Promise<StageContextResult> {
  if (!kernel) throw fail(ProcessErrno.BADF, "runtime has no filesystem kernel");
  const expectedGrants: StageExpectedGrant[] = [];
  for (let i = 0; i < prepared.kernelFds.length; i++) {
    const slotIncarnation = prepared.kernelIncarnations[i] ?? 0;
    if (slotIncarnation !== 0) {
      expectedGrants.push({ fd: prepared.kernelFds[i]!, slotIncarnation });
    }
  }
  return kernel.stageContext({
    ...(forkChild ? { parentContextKey: forkChild.childContextKey } : { parentPid: image.vfsPid }),
    childPid: prepared.vfsPid,
    ...(forkChild ? { taskPid: forkChild.childTaskPid } : {}),
    sameTask: forkChild !== undefined,
    dropCloexec: true,
    actions,
    preopens: prepared.stagePreopens,
    ...(sourceFds !== undefined ? { sourceFds } : {}),
    ...(guestFds !== undefined ? { guestFds } : {}),
    ...(image.root.machineId !== undefined ? { hasMachineId: true } : {}),
    includeCwd,
    ...(expectedGrants.length > 0 ? { expectedGrants } : {}),
  });
}

function cloneKernelFds(
  image: OwnerImage,
  prepared: PreparedSpawn,
  kernel: LaneKernel | undefined,
): Promise<number[]> {
  if (!kernel) throw fail(ProcessErrno.BADF, "runtime has no filesystem kernel");
  return kernel.spawnFds(
    image.vfsPid,
    prepared.vfsPid,
    prepared.kernelFds,
    prepared.kernelIncarnations,
  );
}

/**
 * A clone the kernel took before its reply was lost may own a pending record and its
 * descriptions; its rollback exit holds the stamp until the kernel stop proves them gone.
 */
export function kernelMayHoldClone(error: unknown): boolean {
  return error instanceof KernelLaneLost && error.published;
}

function failure(error: unknown): number {
  return -spawnError(error).errno;
}

/** Release pipe reservations, TTY transfers, pipe enrollment, and optional staged kernel context. */
export async function releasePreparedResources(
  prepared: PreparedSpawn,
  cloned: boolean,
  stagedContextKey: bigint | undefined,
  sameTask: boolean,
  host: OwnerSpawnHost,
): Promise<void> {
  for (const held of prepared.reservations) releaseQuietly(held, host);
  for (const transferId of prepared.ttyTransfers) {
    releaseTtyTransferQuietly(prepared.ttys, transferId, host);
  }
  if (prepared.hostTerminalCtty) {
    prepared.ttys.releaseHostSessionAttach(
      prepared.hostTerminalCtty.slot,
      prepared.hostTerminalCtty.generation,
    );
  }
  try {
    // The prepare turn registered the pid, so collection releases exactly its enrollment.
    prepared.pipes.collectProcess(prepared.pid);
  } catch (error) {
    host.report(error);
  }
  if (cloned) await unwindKernelContext(prepared, stagedContextKey, sameTask, host);
}

/** Undo the prepare turn, then the kernel record, and release the active unit last. */
async function rollback(
  prepared: PreparedSpawn,
  directory: SharedArrayBuffer,
  cloned: boolean,
  stagedContextKey: bigint | undefined,
  sameTask: boolean,
  armed: ArmedRowRollback | undefined,
  host: OwnerSpawnHost,
): Promise<void> {
  try {
    await releasePreparedResources(prepared, cloned, stagedContextKey, sameTask, host);
  } finally {
    if (armed) {
      // Post-arming failure: settle STAMP_WITNESS strictly before freeing the phase-2 row.
      releaseDirectoryStampUnit(armed.stamp);
      armed.releaseRow();
    } else {
      releaseUnarmedDirectoryActive(directory);
    }
  }
}

async function unwindKernelContext(
  prepared: PreparedSpawn,
  stagedContextKey: bigint | undefined,
  sameTask: boolean,
  host: OwnerSpawnHost,
): Promise<void> {
  if (!sameTask) {
    await host.kernel!.exitProcess(prepared.vfsPid).catch((error) => host.report(error));
    return;
  }
  const target =
    stagedContextKey !== undefined ? { contextKey: stagedContextKey } : { pid: prepared.vfsPid };
  await host.kernel!.retireContext(target).catch((error) => host.report(error));
}

function releaseTtyTransferQuietly(
  ttys: TtyController,
  transferId: number,
  host: OwnerSpawnHost,
): void {
  try {
    ttys.releaseTransfer(transferId);
  } catch (error) {
    host.report(error);
  }
}

function releaseQuietly(held: HeldPipeReservation, host: OwnerSpawnHost): void {
  try {
    held.pipe.release(held.reservation);
  } catch (error) {
    host.report(error);
  }
}

/** The requester, its image and its job destination may all have changed since the last turn. */
export function checkSource(image: OwnerImage): ReturnType<typeof directoryState> {
  if (image.retired) throw fail(ProcessErrno.SRCH, "spawning image has retired");
  const state = directoryState(image.handle);
  checkLiveParent(image, state);
  return state;
}

export function checkLiveParent(
  image: OwnerImage,
  state: ReturnType<typeof directoryState>,
  settleLifetimes = true,
  checkCommandTransfer = true,
): void {
  if (image.retired) throw fail(ProcessErrno.SRCH, "spawning image has retired");
  if (controlLoad(state.imageAdmission) !== image.generation)
    throw fail(ProcessErrno.SRCH, "spawning image is no longer current");
  // Close caller-fatal jobs, including one a paused sweep closed and never signalled.
  if (settleLifetimes) settleDirectoryJobLifetimes(image.root.directory);
  if (readOutcome(state.signals.outcome)) throw fail(ProcessErrno.SRCH, "process has exited");
  if (checkCommandTransfer && commandTransferFailed(image.commandTransfer))
    throw fail(ProcessErrno.SRCH, "command transfer cleanup failed");
}

export function joinedJob(image: OwnerImage, selector: number) {
  if (selector <= 0) return undefined;
  const existing = findDirectoryJob(image.root.directory, selector);
  if (!existing)
    throw fail(
      image.root.identities.hasJob(selector) ? ProcessErrno.CHILD : ProcessErrno.SRCH,
      "unknown or collected job",
    );
  checkDirectoryJobAdmission(image.root.directory, existing);
  if (controlLoad(existing.pending) <= 0)
    throw fail(ProcessErrno.CHILD, "job has completed or been collected");
  return existing;
}

/** Retain pipe, TTY, and kernel-fd resources for a spawn or fork-exec target `pid`. */
export function prepareSpawnResources(
  image: OwnerImage,
  pid: number,
  job: number,
  jobLifetime: JobLifetime,
  processKind: ProcessKind,
  cwd: string,
  cgroup: string | undefined,
  request: OwnerSpawnRequest,
): PreparedSpawn {
  const root = image.root;
  const hostPrograms = resolveHostPrograms(image, request);
  const snapshot = snapshotRequest(request, processKind, cwd, cgroup, hostPrograms);
  root.pipes.registerProcess(pid);
  const retained: Retained = {
    reservations: [],
    ttyTransfers: [],
    kernelFds: [],
    kernelIncarnations: [],
    kernelResources: [],
    resources: [],
  };
  try {
    retainResources(image, pid, request, retained);
    const usesStageContext =
      request.exactDescriptors === true ||
      image.activeChildContext !== undefined ||
      (request.stageActions !== undefined && request.stageActions.length > 0) ||
      (request.stagePreopens !== undefined && request.stagePreopens.length > 0);
    // One SPAWN_FDS carries at most this many: refused before anything reaches the kernel.
    if (!usesStageContext && retained.kernelFds.length > MAX_SPAWN_FDS)
      throw fail(ProcessErrno.TOOBIG, "too many filesystem descriptions to inherit");
    if (request.stagePreopens && request.stagePreopens.length > MAX_SPAWN_FDS)
      throw fail(ProcessErrno.TOOBIG, "too many staged preopens");
  } catch (error) {
    for (const held of retained.reservations) held.pipe.release(held.reservation);
    for (const transferId of retained.ttyTransfers) root.ttys.releaseTransfer(transferId);
    if (retained.hostTerminalCtty) {
      root.ttys.releaseHostSessionAttach(
        retained.hostTerminalCtty.slot,
        retained.hostTerminalCtty.generation,
      );
    }
    root.pipes.collectProcess(pid);
    throw error;
  }
  const vfsPid = Atomics.add(new Int32Array(root.vfsAllocator), 1, 1);
  return {
    pipes: root.pipes,
    ttys: root.ttys,
    request: snapshot,
    processKind,
    pid,
    job,
    jobLifetime,
    cwd,
    cgroup,
    hostPrograms,
    vfsPid,
    bindings: request.bindings,
    ...retained,
    needsAttachment: requestNeedsAttachment(request),
    ...(request.exactDescriptors ? { exactDescriptors: true } : {}),
    ...(request.signalMask === undefined ? {} : { signalMask: request.signalMask }),
    ...(request.signalDefault === undefined ? {} : { signalDefault: request.signalDefault }),
    ...(request.stageActions ? { stageActions: request.stageActions } : {}),
    ...(request.stagePreopens ? { stagePreopens: request.stagePreopens } : {}),
  };
}

/** Turn P. Nothing it takes is visible to process, job or group lookups. */
function prepare(image: OwnerImage, raw: unknown): PreparedSpawn {
  const parent = checkSource(image);
  // Copy and check the whole request before enrolling anything, so no later read can throw.
  const request = checkedRequest(raw);
  const processKind = checkedProcessKind(request.processKind);
  const selector = request.job;
  if (!Number.isInteger(selector) || selector < -1)
    throw fail(ProcessErrno.INVAL, "invalid job selection");
  const jobLifetime = checkedJobLifetime(selector, request.jobLifetime);
  const cwd = checkedProcessCwd(request.cwd);
  const cgroup = inheritedCgroup(checkedCgroup(image.cgroup), request, processKind);
  resolveSpawnMembership(image.root.directory, parent, 1, processKind, request);
  joinedJob(image, selector);
  const root = image.root;
  const job = selector > 0 ? selector : root.identities.job();
  const pid = root.identities.pid();
  return prepareSpawnResources(image, pid, job, jobLifetime, processKind, cwd, cgroup, request);
}

/** The largest fd a SPAWN_FDS frame can carry. */
const MAX_WIRE_FD = 0x7fff_ffff;

interface Retained {
  readonly reservations: HeldPipeReservation[];
  readonly ttyTransfers: number[];
  readonly kernelFds: number[];
  readonly kernelIncarnations: number[];
  readonly kernelResources: number[];
  readonly resources: ExactStageResource[];
  hostTerminalCtty?: { readonly slot: number; readonly generation: number };
}

function retainResource(
  image: OwnerImage,
  pid: number,
  index: number,
  resource: WireResource,
  deferExact: boolean,
  into: Retained,
  request: OwnerSpawnRequest,
): void {
  if (resource.kind === "vfs" || resource.kind === "socket") {
    // SPAWN_FDS carries int32 fds: a larger number would wrap into some other descriptor.
    if (resource.kernelFd > MAX_WIRE_FD)
      throw fail(ProcessErrno.BADF, "filesystem descriptor is out of range");
    const inc = resource.slotIncarnation ?? 0;
    if (!Number.isInteger(inc) || inc < 0 || inc > 0xffff_ffff)
      throw fail(ProcessErrno.INVAL, "invalid descriptor slot incarnation");
    into.kernelFds.push(resource.kernelFd);
    into.kernelIncarnations.push(inc);
    into.kernelResources.push(index);
    into.resources.push(
      resource.kind === "socket"
        ? { kind: "socket", kernelFd: resource.kernelFd }
        : { kind: "vfs", resource: resource.resource, kernelFd: resource.kernelFd },
    );
    return;
  }
  if (resource.kind === "pipe") {
    if (deferExact) {
      validatePipeHold(image, resource);
      into.resources.push({ kind: "deferred-pipe", end: resource });
      return;
    }
    into.resources.push({
      kind: "pipe",
      reservation: reserveChildEnd(image, pid, resource, into),
    });
    return;
  }
  if (resource.kind === "tty") {
    retainTtyResource(image, resource, deferExact, into, request);
    return;
  }
  into.resources.push(resource);
}

function resolveHostPrograms(
  image: OwnerImage,
  request: OwnerSpawnRequest,
): "byte-backed" | "guest" | undefined {
  if (request.hostPrograms !== undefined) {
    if (!image.hostCommand) {
      throw fail(ProcessErrno.PERM, "only host command spawns may set command programs");
    }
    return request.hostPrograms;
  }
  return image.hostPrograms;
}

/** Take each child-side description, filling `into` so the caller can release a partial run. */
function retainResources(
  image: OwnerImage,
  pid: number,
  request: OwnerSpawnRequest,
  into: Retained,
): void {
  const deferExact = request.exactDescriptors === true;
  if (request.hostTerminalMaster !== undefined) {
    if (!image.hostCommand) {
      throw fail(ProcessErrno.PERM, "only host command spawns may attach a host terminal");
    }
    if (!request.setsid || deferExact) {
      throw fail(ProcessErrno.INVAL, "host terminal spawn requires setsid without exact staging");
    }
    into.hostTerminalCtty = image.root.ttys.reserveHostSessionAttach(request.hostTerminalMaster);
  }
  for (let index = 0; index < request.resources.length; index++) {
    retainResource(image, pid, index, request.resources[index]!, deferExact, into, request);
  }
}

function retainTtyResource(
  image: OwnerImage,
  resource: Extract<WireResource, { readonly kind: "tty" }>,
  deferExact: boolean,
  into: Retained,
  request: OwnerSpawnRequest,
): void {
  if (resource.hostTerminalSlave) {
    if (!image.hostCommand) {
      throw fail(ProcessErrno.PERM, "only host command spawns may attach a host terminal");
    }
    if (deferExact) {
      throw fail(
        ProcessErrno.INVAL,
        "host terminal spawn does not support exact descriptor staging",
      );
    }
    if (
      request.hostTerminalMaster !== undefined &&
      request.hostTerminalMaster !== resource.endpointId
    ) {
      throw fail(ProcessErrno.INVAL, "host terminal slave does not match hostTerminalMaster");
    }
    if (!into.hostTerminalCtty) {
      into.hostTerminalCtty = image.root.ttys.reserveHostSessionAttach(resource.endpointId);
    }
    const transfer = image.root.ttys.retainHostSlaveTransfer(resource.endpointId);
    into.ttyTransfers.push(transfer.transferId);
    into.resources.push({ kind: "tty", ...transfer });
    return;
  }
  if (deferExact) {
    image.root.ttys.checkTransfer(image.key, resource.endpointId);
    into.resources.push({
      kind: "deferred-tty",
      endpointId: resource.endpointId,
      ...(resource.viaCtty && resource.role === "slave" ? { viaCtty: true } : {}),
    });
    return;
  }
  const transfer = image.root.ttys.retainTransfer(image.key, resource.endpointId);
  into.ttyTransfers.push(transfer.transferId);
  into.resources.push({
    kind: "tty",
    ...transfer,
    ...(resource.viaCtty && transfer.role === "slave" ? { viaCtty: true } : {}),
  });
}

function validatePipeHold(image: OwnerImage, end: WirePipe): SharedPipe {
  const pipe = image.root.pipeDirectory.lookup(end.pipeId);
  if (!pipe) throw fail(ProcessErrno.BADF, "pipe is not registered under this root");
  if (end.slot >= pipe.ringCount(end.mode))
    throw fail(ProcessErrno.INVAL, "malformed spawn pipe binding");
  if (!pipe.holds(image.handle.pid, end.mode, end.slot, end.incarnation))
    throw fail(ProcessErrno.BADF, "spawning process does not hold that pipe end");
  return pipe;
}
/**
 * The parent's process-level hold of the named end authorizes one more reference for the
 * child. Reserve first, then verify the hold again: a sibling thread may close the parent's
 * last description between the two, and then the reservation goes back before anything
 * could read through it.
 */
function reserveChildEnd(
  image: OwnerImage,
  pid: number,
  end: WirePipe,
  into: { readonly reservations: HeldPipeReservation[] },
): PipeReservation {
  const pipe = validatePipeHold(image, end);
  let reservation: PipeReservation;
  try {
    reservation = pipe.reserve(pid, end.mode);
  } catch (error) {
    throw error instanceof ProcessError ? error : fail(ProcessErrno.BADF, String(error));
  }
  if (!pipe.holds(image.handle.pid, end.mode, end.slot, end.incarnation)) {
    pipe.release(reservation);
    throw fail(ProcessErrno.BADF, "spawning process closed that pipe end");
  }
  into.reservations.push({ pipe, reservation });
  return reservation;
}

/** Allocate child pipe slots and TTY transfer holds only for descriptors that survived staging. */
function commitExactResources(
  image: OwnerImage,
  prepared: PreparedSpawn,
  resources: readonly ExactStageResource[],
): CommittedResource[] {
  const committed: CommittedResource[] = [];
  for (let index = 0; index < resources.length; index++) {
    const resource = resources[index]!;
    if (resource.kind === "deferred-pipe") {
      committed.push({
        kind: "pipe",
        reservation: reserveChildEnd(image, prepared.pid, resource.end, prepared),
      });
      continue;
    }
    if (resource.kind === "deferred-tty") {
      const transfer = image.root.ttys.retainTransfer(image.key, resource.endpointId);
      prepared.ttyTransfers.push(transfer.transferId);
      committed.push({
        kind: "tty",
        ...transfer,
        ...(resource.viaCtty && transfer.role === "slave" ? { viaCtty: true } : {}),
      });
      continue;
    }
    committed.push(resource);
  }
  return committed;
}

interface InheritedWasiRights {
  readonly base: bigint;
  readonly inheriting: bigint;
}

interface StagedBindingState {
  readonly existing?: WorkerDescriptorBinding;
  readonly kernelFd?: number;
  readonly inheritedRights?: InheritedWasiRights;
  readonly needsStagedResource: boolean;
}

function applyStageActionToTable(
  action: StageFileAction,
  table: Map<number, StagedBindingState>,
  kernelVfsRights: Map<number, InheritedWasiRights>,
  replacedKernelFds: Set<number>,
): void {
  if (action.kind === "open") {
    replacedKernelFds.add(action.targetFd);
    kernelVfsRights.delete(action.targetFd);
    table.set(action.targetFd, { kernelFd: action.targetFd, needsStagedResource: true });
    return;
  }
  if (action.kind === "close") {
    replacedKernelFds.add(action.fd);
    kernelVfsRights.delete(action.fd);
    table.delete(action.fd);
    return;
  }
  if (action.kind === "closefrom") {
    for (const kernelFd of Array.from(kernelVfsRights.keys())) {
      if (kernelFd >= action.lowFd) kernelVfsRights.delete(kernelFd);
    }
    for (const [fd, state] of Array.from(table.entries())) {
      if (state.kernelFd !== undefined && state.kernelFd >= action.lowFd) {
        replacedKernelFds.add(state.kernelFd);
      }
      if (fd >= action.lowFd) table.delete(fd);
    }
    return;
  }
  if (action.kind !== "dup2") return;
  if (action.oldFd === action.newFd) {
    if (!table.has(action.oldFd)) {
      const inheritedRights = kernelVfsRights.get(action.oldFd);
      table.set(action.oldFd, {
        kernelFd: action.oldFd,
        ...(inheritedRights ? { inheritedRights } : {}),
        needsStagedResource: true,
      });
    }
    return;
  }
  replacedKernelFds.add(action.newFd);
  const source = table.get(action.oldFd);
  if (source && source.kernelFd === undefined && source.existing) {
    kernelVfsRights.delete(action.newFd);
    table.set(action.newFd, {
      existing: { ...source.existing, fd: action.newFd },
      needsStagedResource: false,
    });
    return;
  }
  const inheritedRights = kernelVfsRights.get(action.oldFd);
  if (inheritedRights) kernelVfsRights.set(action.newFd, inheritedRights);
  else kernelVfsRights.delete(action.newFd);
  table.set(action.newFd, {
    kernelFd: action.newFd,
    ...(inheritedRights ? { inheritedRights } : {}),
    needsStagedResource: true,
  });
}

function seedStagedBindingTable(
  prepared: PreparedSpawn,
  originalResources: readonly CommittedResource[],
): {
  readonly table: Map<number, StagedBindingState>;
  readonly kernelVfsRights: Map<number, InheritedWasiRights>;
} {
  const table = new Map<number, StagedBindingState>();
  const kernelVfsRights = new Map<number, InheritedWasiRights>();
  for (let index = 0; index < prepared.bindings.length; index++) {
    const binding = prepared.bindings[index]!;
    const resource = originalResources[binding.reference];
    if (resource?.kind === "vfs" || resource?.kind === "socket") {
      const prev = kernelVfsRights.get(resource.kernelFd);
      const rights: InheritedWasiRights = prev
        ? {
            base: prev.base & binding.rightsBase,
            inheriting: prev.inheriting & binding.rightsInheriting,
          }
        : { base: binding.rightsBase, inheriting: binding.rightsInheriting };
      kernelVfsRights.set(resource.kernelFd, rights);
      table.set(binding.fd, {
        existing: binding,
        kernelFd: resource.kernelFd,
        inheritedRights: { base: binding.rightsBase, inheriting: binding.rightsInheriting },
        needsStagedResource: false,
      });
      continue;
    }
    table.set(binding.fd, { existing: binding, needsStagedResource: false });
  }
  return { table, kernelVfsRights };
}

function finalizeBindingEntry(
  fd: number,
  state: StagedBindingState,
  vfsByFd: ReadonlyMap<number, StageVfsEntry>,
  replacedKernelFds: ReadonlySet<number>,
  preopenKernelFds: ReadonlySet<number>,
  resources: unknown[],
): WorkerDescriptorBinding | undefined {
  if (state.kernelFd === undefined) return state.existing;
  // Every preopen fd was allocated from free slots after FD_CLOEXEC drop, so no prior entry can own it.
  if (preopenKernelFds.has(state.kernelFd)) return undefined;
  const live = vfsByFd.get(state.kernelFd);
  if (
    !live ||
    (live.resource !== "file" && live.resource !== "directory" && live.resource !== "socket")
  )
    return undefined;
  const mask = kernelRightsToWasiMask(live.rights, live.resource);
  if (!state.needsStagedResource && state.existing) {
    if (replacedKernelFds.has(state.kernelFd)) return undefined;
    return {
      ...state.existing,
      rightsBase: state.existing.rightsBase & mask,
      rightsInheriting: live.resource === "directory" ? state.existing.rightsInheriting & mask : 0n,
    };
  }
  const reference = resources.length;
  resources.push({ kind: "vfs-staged", resource: live.resource, kernelFd: live.fd });
  const baseCap = state.inheritedRights ? state.inheritedRights.base : mask;
  const inheritCap = state.inheritedRights ? state.inheritedRights.inheriting : mask;
  return {
    fd,
    reference,
    rightsBase: baseCap & mask,
    rightsInheriting: live.resource === "directory" ? inheritCap & mask : 0n,
  };
}

function buildStagedBindingsAndResources(
  prepared: PreparedSpawn,
  staged: StageContextResult,
): { readonly bindings: WorkerDescriptorBinding[]; readonly resources: unknown[] } {
  const originalResources = prepared.resources as CommittedResource[];
  const resources: unknown[] = prepared.resources.slice();
  const { table, kernelVfsRights } = seedStagedBindingTable(prepared, originalResources);
  const replacedKernelFds = new Set<number>();
  const actions = prepared.stageActions ?? [];
  for (let index = 0; index < actions.length; index++) {
    applyStageActionToTable(actions[index]!, table, kernelVfsRights, replacedKernelFds);
  }
  const preopenKernelFds = new Set<number>(staged.preopenFds);
  const vfsByFd = new Map<number, StageVfsEntry>();
  for (let index = 0; index < staged.vfsEntries.length; index++) {
    const entry = staged.vfsEntries[index]!;
    vfsByFd.set(entry.fd, entry);
  }

  const finalByFd = new Map<number, WorkerDescriptorBinding>();
  for (const [fd, state] of table.entries()) {
    const finalized = finalizeBindingEntry(
      fd,
      state,
      vfsByFd,
      replacedKernelFds,
      preopenKernelFds,
      resources,
    );
    if (finalized) finalByFd.set(fd, finalized);
  }

  const stagePreopens = prepared.stagePreopens ?? [];
  for (let index = 0; index < stagePreopens.length; index++) {
    const spec = stagePreopens[index]!;
    const preopenKernelFd = staged.preopenFds[index]!;
    const live = vfsByFd.get(preopenKernelFd);
    if (!live || (live.resource !== "file" && live.resource !== "directory")) continue;
    let guestFd = preopenKernelFd;
    while (finalByFd.has(guestFd)) guestFd++;
    if (guestFd > MAX_WIRE_FD) throw fail(ProcessErrno.TOOBIG, "descriptor table is full");
    const reference = resources.length;
    const mask = kernelRightsToWasiMask(live.rights, live.resource);
    resources.push({ kind: "vfs-staged", resource: live.resource, kernelFd: live.fd });
    finalByFd.set(guestFd, {
      fd: guestFd,
      reference,
      rightsBase: mask,
      rightsInheriting: live.resource === "directory" ? mask : 0n,
      preopen: spec.path,
    });
  }

  const bindings = Array.from(finalByFd.values());
  bindings.sort((a, b) => a.fd - b.fd);
  return { bindings, resources };
}

function spawnSignalInit(prepared: PreparedSpawn): SpawnSignalInit | undefined {
  if (
    !prepared.exactDescriptors &&
    prepared.signalMask === undefined &&
    prepared.signalDefault === undefined
  ) {
    return undefined;
  }
  return {
    inheritIgnored: prepared.exactDescriptors === true,
    ...(prepared.signalMask === undefined ? {} : { signalMask: prepared.signalMask }),
    ...(prepared.signalDefault === undefined ? {} : { signalDefault: prepared.signalDefault }),
  };
}

/** Compute the child's effective cwd and published launch request from staged kernel state. */
export function resolveStagedCwd(
  prepared: PreparedSpawn,
  staged: StageContextResult | undefined,
  cwdStaged: boolean,
): { readonly effectiveCwd: string; readonly publishedRequest: SpawnRequest } {
  const unresolvedCwd = cwdStaged && staged !== undefined && staged.stagedCwd === undefined;
  const cwdContext =
    cwdStaged && staged !== undefined ? ({ pid: prepared.vfsPid } as const) : undefined;
  const effectiveCwd =
    cwdStaged && staged?.stagedCwd !== undefined
      ? checkedProcessCwd(staged.stagedCwd)
      : prepared.cwd;
  const publishedRequest =
    effectiveCwd === prepared.request.cwd && !unresolvedCwd && cwdContext === undefined
      ? prepared.request
      : {
          ...prepared.request,
          cwd: effectiveCwd,
          ...(unresolvedCwd ? { unresolvedCwd: true } : {}),
          ...(cwdContext ? { cwdContext } : {}),
        };
  return { effectiveCwd, publishedRequest };
}

/** Finalize exact-table, legacy staged, or cloned descriptor bindings and commit surviving holds. */
export function materializeStagedBindings(
  image: OwnerImage,
  prepared: PreparedSpawn,
  stage: PreparedStage,
): { readonly bindings: WorkerDescriptorBinding[]; readonly resources: unknown[] } {
  const { cloned, staged, exactPlan } = stage;
  const stagePreopens = prepared.stagePreopens;
  if (staged && stagePreopens?.length && staged.preopenFds.length !== stagePreopens.length) {
    throw fail(ProcessErrno.INVAL, "staged preopen count mismatch");
  }
  if (exactPlan) {
    const finalized = finalizeExactStage(
      exactPlan,
      prepared.resources,
      staged,
      image.root.machineId,
    );
    return {
      bindings: finalized.bindings,
      resources: commitExactResources(image, prepared, finalized.resources),
    };
  }
  if (staged) return buildStagedBindingsAndResources(prepared, staged);
  const resources: unknown[] = prepared.resources.slice();
  if (cloned) {
    for (let index = 0; index < prepared.kernelResources.length; index++) {
      const at = prepared.kernelResources[index]!;
      const file = prepared.resources[at] as Extract<CommittedResource, { kind: "vfs" | "socket" }>;
      resources[at] = { ...file, kernelFd: cloned[index]! };
    }
  }
  return { bindings: prepared.bindings, resources };
}

/** Construct and initialize a committed launch transport for both `spawn` and `FORK_EXEC`. */
export function buildOwnerLaunchTransport(
  image: OwnerImage,
  published: {
    readonly kind: OwnerLaunchTransport["kind"];
    readonly directory: SharedArrayBuffer;
    readonly slot: number;
    readonly pid: number;
  },
  prepared: PreparedSpawn,
  effectiveCwd: string,
  bindings: WorkerDescriptorBinding[],
  resources: unknown[],
): OwnerLaunchTransport {
  const transport: OwnerLaunchTransport = {
    kind: published.kind,
    directory: published.directory,
    slot: published.slot,
    pid: published.pid,
    generation: 1,
    identity: image.root.identity,
    bindings,
    resources,
    cwd: effectiveCwd,
    ...(prepared.exactDescriptors ? { exactDescriptors: true } : {}),
    ...(prepared.cgroup === undefined ? {} : { cgroup: prepared.cgroup }),
    ...(prepared.hostPrograms === undefined ? {} : { hostPrograms: prepared.hostPrograms }),
    ...(image.commandTransfer ? { commandTransfer: image.commandTransfer } : {}),
    data: { pipeRegistry: image.root.pipeRegistry, ttyTable: { buffer: image.root.ttyTable } },
  };
  initializeCommandExec(transport);
  return transport;
}

/** Turn C: recheck, claim row & arm STAMP_WITNESS, then publish. Zero owner SABs allocated. */
function commit(
  image: OwnerImage,
  prepared: PreparedSpawn,
  effectiveCwd: string,
  stage: PreparedStage,
  onArmed: (rollback: ArmedRowRollback) => void,
): { readonly transport: OwnerLaunchTransport; readonly stamp: DirectoryStampUnit } {
  const parent = checkSource(image);
  const existing = joinedJob(image, prepared.request.job);
  const membership = resolveSpawnMembership(
    image.root.directory,
    parent,
    prepared.pid,
    prepared.processKind,
    prepared.request,
  );
  const { bindings, resources } = materializeStagedBindings(image, prepared, stage);
  if (
    prepared.hostTerminalCtty &&
    !image.root.ttys.isHostSessionAttachReady(
      prepared.hostTerminalCtty.slot,
      prepared.hostTerminalCtty.generation,
    )
  ) {
    throw fail(EIO, "host terminal is closed");
  }
  const reserved = reserveDirectorySpawn(
    image.handle,
    prepared.pid,
    prepared.job,
    existing?.ownerPid ?? image.handle.pid,
    existing?.slot,
    prepared.request.job === 0,
    prepared.jobLifetime,
    prepared.processKind,
    membership,
    {
      armWitness: true,
      onArmed,
      checkParent: (liveParent) => checkLiveParent(image, liveParent, existing === undefined),
      signalInit: spawnSignalInit(prepared),
    },
  );
  if (prepared.processKind === "process") {
    image.root.ttys.onSpawnProcess(
      parent.processIdentity.pid,
      prepared.pid,
      Boolean(prepared.request.setsid),
    );
    if (
      prepared.request.setsid &&
      prepared.hostTerminalCtty &&
      !image.root.ttys.attachSessionControllingTty(
        prepared.hostTerminalCtty.slot,
        prepared.hostTerminalCtty.generation,
        prepared.pid,
      )
    ) {
      throw fail(EIO, "host terminal attachment failed");
    }
  }
  const transport = buildOwnerLaunchTransport(
    image,
    reserved,
    prepared,
    effectiveCwd,
    bindings,
    resources,
  );
  const childRow = directoryState({
    directory: reserved.directory,
    slot: reserved.slot,
    pid: reserved.pid,
  });
  if (prepared.processKind === "thread") {
    copyThreadSignalDispositions(childRow.signals.signalState, parent.signals.signalState);
  }
  const logicalPid = prepared.processKind === "thread" ? parent.processIdentity.pid : reserved.pid;
  addLogicalMember(image.root, logicalPid, reserved.slot, reserved.pid, 1, childRow);
  if (!isOrphanedProcessGroupLive(image.root.directory, membership.sid, membership.pgid)) {
    image.root.jobControl.nonOrphanedGroups.add(`${membership.sid}:${membership.pgid}`);
  }
  return { transport, stamp: reserved.stamp };
}

function snapshotRequest(
  request: OwnerSpawnRequest,
  processKind: ProcessKind,
  cwd: string,
  cgroup: string | undefined,
  hostPrograms: "byte-backed" | "guest" | undefined,
): SpawnRequest {
  return {
    executable: request.executable,
    processKind,
    argv: request.argv.slice(),
    env: { ...request.env },
    cwd,
    job: request.job,
    ...(request.jobLifetime === undefined ? {} : { jobLifetime: request.jobLifetime }),
    fds: request.fds.map((binding) => ({ ...binding })),
    ...(request.exactDescriptors ? { exactDescriptors: true } : {}),
    ...(request.signalMask === undefined ? {} : { signalMask: request.signalMask }),
    ...(request.signalDefault === undefined ? {} : { signalDefault: request.signalDefault }),
    ...(request.searchPath === undefined ? {} : { searchPath: request.searchPath }),
    ...snapshotSpawnWorker(request.worker),
    ...(cgroup === undefined ? {} : { cgroup }),
    ...(hostPrograms === undefined ? {} : { hostPrograms }),
    ...(request.pgroup === undefined ? {} : { pgroup: request.pgroup }),
    ...(request.setsid ? { setsid: true } : {}),
  };
}

const malformed = () => fail(ProcessErrno.INVAL, "malformed spawn request");

/**
 * Copy a cloned array index by index. A structured clone keeps own string-keyed properties,
 * so the requester can shadow `map` or `every`; nothing here calls a method on its arrays.
 */
function copiedArray<T>(value: unknown, item: (entry: unknown) => T): T[] {
  if (!Array.isArray(value)) throw malformed();
  const length = value.length;
  const copy: T[] = [];
  for (let index = 0; index < length; index++) copy.push(item(value[index]));
  return copy;
}

function checkedString(value: unknown): string {
  if (typeof value !== "string") throw malformed();
  return value;
}

function checkedMode(value: unknown): PipeMode {
  if (value !== "read" && value !== "write") throw malformed();
  return value;
}

/** A named pipe end, checked for shape before any ring word is read. */
function checkedPipe(value: unknown): WirePipe {
  const end = value as WirePipe;
  if (
    !end ||
    typeof end !== "object" ||
    typeof end.pipeId !== "string" ||
    !Number.isInteger(end.slot) ||
    end.slot < 0 ||
    !Number.isInteger(end.incarnation) ||
    end.incarnation < 0
  )
    throw fail(ProcessErrno.INVAL, "malformed spawn pipe binding");
  return {
    pipeId: end.pipeId,
    mode: checkedMode(end.mode),
    slot: end.slot,
    incarnation: end.incarnation,
  };
}

function checkedOptionalSlotIncarnation(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw malformed();
  }
  return value;
}

function checkedResource(value: unknown): WireResource {
  const resource = value as WireResource;
  if (!resource || typeof resource !== "object") throw malformed();
  switch (resource.kind) {
    case "vfs": {
      if (
        (resource.resource !== "file" && resource.resource !== "directory") ||
        !Number.isSafeInteger(resource.kernelFd) ||
        resource.kernelFd < 0
      )
        throw malformed();
      const slotIncarnation = checkedOptionalSlotIncarnation(resource.slotIncarnation);
      return {
        kind: "vfs",
        resource: resource.resource,
        kernelFd: resource.kernelFd,
        ...(slotIncarnation !== undefined ? { slotIncarnation } : {}),
      };
    }
    case "socket": {
      if (!Number.isSafeInteger(resource.kernelFd) || resource.kernelFd < 0) throw malformed();
      const slotIncarnation = checkedOptionalSlotIncarnation(resource.slotIncarnation);
      return {
        kind: "socket",
        kernelFd: resource.kernelFd,
        ...(slotIncarnation !== undefined ? { slotIncarnation } : {}),
      };
    }
    case "pipe":
      return { kind: "pipe", ...checkedPipe(resource) };
    case "tty":
      return checkedTtyResource(resource);
    case "machine-id-file":
      if (typeof resource.machineId !== "string" || !Number.isInteger(resource.fdflags))
        throw malformed();
      return { kind: "machine-id-file", machineId: resource.machineId, fdflags: resource.fdflags };
    case "plain":
      return { kind: "plain", token: resource.token };
    case "plain-attached":
      return { kind: "plain-attached" };
    case "untransferable":
      if (resource.reason !== "dropped" && resource.reason !== "socket") throw malformed();
      return { kind: "untransferable", reason: resource.reason };
    default:
      throw malformed();
  }
}

function checkedTtyResource(
  resource: Extract<WireResource, { readonly kind: "tty" }>,
): Extract<WireResource, { readonly kind: "tty" }> {
  if (
    (resource.role !== "master" && resource.role !== "slave") ||
    (resource.viaCtty !== undefined &&
      (typeof resource.viaCtty !== "boolean" || resource.role !== "slave")) ||
    (resource.hostTerminalSlave !== undefined &&
      (typeof resource.hostTerminalSlave !== "boolean" ||
        resource.role !== "slave" ||
        resource.viaCtty === true)) ||
    !Number.isInteger(resource.slot) ||
    resource.slot < 0 ||
    !Number.isInteger(resource.generation) ||
    resource.generation <= 0 ||
    !Number.isInteger(resource.endpointId) ||
    resource.endpointId <= 0
  )
    throw malformed();
  return {
    kind: "tty",
    slot: resource.slot,
    generation: resource.generation,
    endpointId: resource.endpointId,
    role: resource.role,
    ...(resource.viaCtty ? { viaCtty: true } : {}),
    ...(resource.hostTerminalSlave ? { hostTerminalSlave: true } : {}),
  };
}

function checkedFd(value: unknown): DescriptorBinding {
  const binding = value as DescriptorBinding;
  if (!binding || typeof binding !== "object") throw malformed();
  return { child: binding.child, parent: binding.parent };
}

function checkedBinding(value: unknown, resources: number): OwnerWireBinding {
  const binding = value as OwnerWireBinding;
  if (
    !binding ||
    !Number.isInteger(binding.fd) ||
    binding.fd < 0 ||
    !Number.isInteger(binding.reference) ||
    binding.reference < 0 ||
    binding.reference >= resources ||
    typeof binding.rightsBase !== "bigint" ||
    typeof binding.rightsInheriting !== "bigint" ||
    (binding.preopen !== undefined && typeof binding.preopen !== "string") ||
    (binding.cloexec !== undefined && typeof binding.cloexec !== "boolean")
  )
    throw fail(ProcessErrno.INVAL, "malformed spawn descriptor binding");
  return {
    fd: binding.fd,
    reference: binding.reference,
    rightsBase: binding.rightsBase,
    rightsInheriting: binding.rightsInheriting,
    ...(binding.preopen === undefined ? {} : { preopen: binding.preopen }),
    ...(binding.cloexec ? { cloexec: true } : {}),
  };
}

function checkedEnv(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw malformed();
  // Defined, not assigned: an own `__proto__` key is a valid variable name.
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, checkedString(entry)]),
  );
}

const MAX_STAGE_RIGHTS = 0xffff_ffff_ffff_ffffn;

function checkedStageFd(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_WIRE_FD)
    throw malformed();
  return value;
}

function checkedOptionalBool(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw malformed();
  return value;
}

function checkedOptionalStageRights(value: unknown): bigint | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "bigint" || value < 0n || value > MAX_STAGE_RIGHTS) throw malformed();
  return value;
}

function checkedOpenOptions(value: unknown): OpenOptions {
  if (!value || typeof value !== "object") throw malformed();
  const raw = value as OpenOptions;
  if (
    raw.access !== "read" &&
    raw.access !== "write" &&
    raw.access !== "readwrite" &&
    raw.access !== "search"
  )
    throw malformed();
  const mode = raw.mode;
  if (mode !== undefined && (!Number.isInteger(mode) || mode < 0 || mode > 0xffff))
    throw malformed();
  const create = checkedOptionalBool(raw.create);
  const exclusive = checkedOptionalBool(raw.exclusive);
  const truncate = checkedOptionalBool(raw.truncate);
  const append = checkedOptionalBool(raw.append);
  const sync = checkedOptionalBool(raw.sync);
  const noFollow = checkedOptionalBool(raw.noFollow);
  const directory = checkedOptionalBool(raw.directory);
  return {
    access: raw.access,
    ...(create === undefined ? {} : { create }),
    ...(exclusive === undefined ? {} : { exclusive }),
    ...(truncate === undefined ? {} : { truncate }),
    ...(append === undefined ? {} : { append }),
    ...(sync === undefined ? {} : { sync }),
    ...(noFollow === undefined ? {} : { noFollow }),
    ...(directory === undefined ? {} : { directory }),
    ...(mode === undefined ? {} : { mode }),
  };
}

function checkedStageAction(value: unknown): StageFileAction {
  if (!value || typeof value !== "object") throw malformed();
  const action = value as StageFileAction;
  switch (action.kind) {
    case "open": {
      if (typeof action.cloexec !== "boolean" || typeof action.nonBlock !== "boolean")
        throw malformed();
      const rights = checkedOptionalStageRights(action.rights);
      return {
        kind: "open",
        targetFd: checkedStageFd(action.targetFd),
        path: checkedString(action.path),
        options: checkedOpenOptions(action.options),
        cloexec: action.cloexec,
        nonBlock: action.nonBlock,
        ...(rights === undefined ? {} : { rights }),
      };
    }
    case "close":
      return { kind: "close", fd: checkedStageFd(action.fd) };
    case "dup2":
      return {
        kind: "dup2",
        oldFd: checkedStageFd(action.oldFd),
        newFd: checkedStageFd(action.newFd),
      };
    case "chdir":
      return { kind: "chdir", path: checkedString(action.path) };
    case "fchdir":
      return { kind: "fchdir", fd: checkedStageFd(action.fd) };
    case "closefrom":
      return { kind: "closefrom", lowFd: checkedStageFd(action.lowFd) };
    default:
      throw malformed();
  }
}

function checkedStagePreopen(value: unknown): StagePreopenSpec {
  if (!value || typeof value !== "object") throw malformed();
  const spec = value as StagePreopenSpec;
  const minFd = spec.minFd === undefined ? undefined : checkedStageFd(spec.minFd);
  const rights = checkedOptionalStageRights(spec.rights);
  return {
    path: checkedString(spec.path),
    ...(minFd === undefined ? {} : { minFd }),
    ...(rights === undefined ? {} : { rights }),
  };
}

/** The requester is untrusted: accept only the documented shape, as a copy the owner owns. */
export function checkedRequest(raw: unknown): OwnerSpawnRequest {
  const request = raw as OwnerSpawnRequest;
  if (!request || typeof request !== "object" || typeof request.executable !== "string")
    throw malformed();
  const exactDescriptors = checkedOptionalBool(request.exactDescriptors);
  const fds = copiedArray(request.fds, checkedFd);
  if (exactDescriptors && fds.length > 0)
    throw fail(ProcessErrno.INVAL, "exactDescriptors cannot be combined with fds");
  const signalMask = checkedOptionalStageRights(request.signalMask);
  const signalDefault = checkedOptionalStageRights(request.signalDefault);
  const searchPath = checkedSearchPath(request.searchPath, request.executable);
  const resources = copiedArray(request.resources, checkedResource);
  const stageActions =
    request.stageActions === undefined
      ? undefined
      : copiedArray(request.stageActions, checkedStageAction);
  const stagePreopens =
    request.stagePreopens === undefined
      ? undefined
      : copiedArray(request.stagePreopens, checkedStagePreopen);
  const attributes = checkedSpawnAttributes({
    processKind: request.processKind,
    pgroup: request.pgroup,
    setsid: request.setsid,
  });
  const hostTerminalMaster =
    request.hostTerminalMaster === undefined
      ? undefined
      : checkedHostTerminalMaster(request.hostTerminalMaster);
  const hostPrograms =
    request.hostPrograms === undefined ? undefined : checkedHostPrograms(request.hostPrograms);
  return {
    executable: request.executable,
    ...(request.processKind === undefined ? {} : { processKind: request.processKind }),
    argv: copiedArray(request.argv, checkedString),
    env: checkedEnv(request.env),
    cwd: request.cwd,
    job: request.job,
    ...(request.jobLifetime === undefined ? {} : { jobLifetime: request.jobLifetime }),
    fds,
    ...snapshotSpawnWorker(request.worker),
    ...(request.cgroup === undefined ? {} : { cgroup: request.cgroup }),
    bindings: copiedArray(request.bindings, (binding) => checkedBinding(binding, resources.length)),
    resources,
    launchData: request.launchData === true,
    ...(exactDescriptors ? { exactDescriptors: true } : {}),
    ...(signalMask === undefined ? {} : { signalMask }),
    ...(signalDefault === undefined ? {} : { signalDefault }),
    ...(stageActions === undefined ? {} : { stageActions }),
    ...(stagePreopens === undefined ? {} : { stagePreopens }),
    ...(searchPath === undefined ? {} : { searchPath }),
    ...(hostTerminalMaster === undefined ? {} : { hostTerminalMaster }),
    ...(hostPrograms === undefined ? {} : { hostPrograms }),
    ...attributes,
  };
}

function checkedHostTerminalMaster(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > 0xffff_ffff)
    throw malformed();
  return value;
}

function checkedHostPrograms(value: unknown): "byte-backed" | "guest" {
  if (value !== "byte-backed" && value !== "guest") throw malformed();
  return value;
}
