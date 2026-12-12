import { slotTargets } from "../../core/fd-numbering.js"
import { EIO } from "../../core/control/errno.ts"
import type { CallerContext } from "../../vfs/types.js"
import type {
  StageContextResult,
  StageExpectedGrant,
  StageFileAction,
  StagePreopenSpec,
  StageVfsEntry,
} from "../../vfs/kernel/process-table.js"
import { requestedImage } from "../../vfs/kernel/image-record.js"
import { commandTransferFailed, initializeCommandExec } from "../command-transfer.js"
import { controlLoad } from "../control.js"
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
} from "../directory.js"
import type { ProcessIdentityAllocator } from "../identity.js"
import { readOutcome } from "../outcome.js"
import type {
  PipePublicationRegistry,
  PipePublicationRegistryHandle,
  PipeReservation,
} from "../pipes.js"
import type { SharedPipe } from "../pipe/shared-pipe.js"
import type { SpawnSignalInit } from "../signals.js"
import { spawnError } from "../start-failure.js"
import {
  type CommandPrograms,
  FIRST_IMAGE_GENERATION,
  checkedCgroup,
  checkedJobLifetime,
  checkedProcessCwd,
  checkedProcessKind,
  inheritedCgroup,
  ProcessErrno,
  ProcessError,
  snapshotSpawnWorker,
  type JobLifetime,
  type ProcessExit,
  type ProcessKind,
  type SpawnRequest,
} from "../types.js"
import type { WorkerDescriptorBinding, WorkerProcessTransport } from "../worker-client.js"
import { IdentityCounter, MAX_SPAWN_FDS } from "../../vfs/transport/lane-layout.js"
import { resolveSpawnMembership } from "./groups.js"
import { KernelLaneLost, type LaneKernel, type LaneStageContextOptions } from "./kernel-lane.js"
import type { OwnerLaneView } from "./lane.js"
import {
  isKernelSlotResource,
  requestNeedsAttachment,
  type CommittedResource,
  type KernelSlotResource,
  type WirePipe,
  type WireResource,
} from "./attachment.js"
import {
  finalizeExactStage,
  kernelRightsToWasiMask,
  planExactStage,
  type ExactStagePlan,
  type ExactStageResource,
} from "./exact-stage.js"
import type { OwnerPipeDirectory } from "./pipe-directory.js"
import type { OwnerRequestBody, OwnerWireBinding } from "./request-codec.js"
import type { TtyController } from "../tty/controller.js"
import { TtyRole } from "../tty/table.js"
import { addLogicalMember, isOrphanedProcessGroupLive, type LogicalStopStore } from "./stop.js"
import {
  MAX_UNRELEASED_START_RECEIPTS,
  releaseSpawnStartReceipt,
  reserveSpawnStartReceipt,
  type SpawnStartReceiptStore,
} from "./sigchld.js"
import type { OwnerTimerStore } from "./timers.js"
import type { OwnerThreads } from "./threads.js"
import { checkedRequest } from "./spawn-validate.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { syntheticFileText } from "../../core/synthetic-files.js"
import { StageActionKind } from "../../vfs/kernel/stage-action-kind.js"
import type { TaskBinding } from "../../vfs/kernel/task-binding.js"
import { ResourceKind } from "./resource-kind.js"
export { checkedRequest }

/** One process directory the page adopted, with the shared allocators its spawns draw from. */
export interface OwnerRoot {
  readonly key: number
  readonly directory: SharedArrayBuffer
  readonly identity: SharedArrayBuffer
  readonly identities: ProcessIdentityAllocator
  readonly pipes: PipePublicationRegistry
  readonly pipeRegistry: PipePublicationRegistryHandle
  /** The root's pipes as the page registered them; spawns name pipe ends by id in it. */
  readonly pipeDirectory: OwnerPipeDirectory
  /** Shared readiness/generation table for this root's PTYs. */
  readonly ttyTable: SharedArrayBuffer
  /** Single owner of this root's PTY state, queues, holds, and controlling terminals. */
  readonly ttys: TtyController
  /** Owner-local job-control state (logical stop records, execution members, orphan edge set). */
  readonly jobControl: LogicalStopStore
  /** The filesystem's shared lane and context counter; the owner draws each child's context key. */
  readonly vfsAllocator: SharedArrayBuffer
  /** The root's machine ID, which `/etc/machine-id` serves (core/synthetic-files.ts). */
  readonly machineId?: string
  /** Whether fatal guest signals wait for the page's synchronous host-revocation acknowledgement. */
  readonly acknowledgeSignals?: boolean
  /** Whether Phase 1 fork transitions fence the page socket lane before rewriting the slot table. */
  readonly fenceForkContexts?: boolean
  /** Per-pid non-recycled park words (e.g. `NET_WORD_PARK`) registered by active images. */
  readonly imageParks?: Map<number, Set<Int32Array>>
  /** Admission-reserved startup receipts for `observeStart: true` spawns (`parentPid -> childPid -> entry`). */
  readonly spawnStartReceipts: SpawnStartReceiptStore
  /** Owner-serialized `ITIMER_REAL` and POSIX `timer_create` state for this root. */
  readonly timers?: OwnerTimerStore
  /** Thread membership, start permits and the main image of each process (`threads.ts`). */
  readonly threads?: OwnerThreads
}

/** Active Phase 1 fork child context bound to an image while child mode executes (I7). */
export interface OwnerActiveChildContext {
  readonly parentLaneId: number
  readonly childContextKey: bigint
}

/** Reserved Phase 1 fork child identity, hidden phase-2 row, and terminal credit. */
export interface OwnerForkReservation {
  readonly pid: number
  readonly slot: number
  state: "reserved" | "committing"
  readonly childContextKey: bigint
  /** Child-opened TTY holds acquired during this fork reservation (`endpointId -> refCount`). */
  readonly childTtyHolds: Map<number, number>
}

/** One registered process image: a guest Worker image, or a page-hosted command root. */
export interface OwnerImage {
  readonly key: number
  readonly root: OwnerRoot
  readonly handle: DirectoryHandle
  readonly generation: number
  readonly contextKey: number
  /**
   * The process epoch whose TTY holds the image uses: the epoch's main image key. A main image is
   * its own holder; a thread admitted into the epoch takes its main image's.
   */
  readonly holder: number
  /** The parent image's authenticated VFS guest lane id, used by `FORK_ENTER_CHILD`. */
  readonly vfsLaneId?: number
  readonly caller: CallerContext
  readonly cgroup?: string
  readonly hostPrograms?: CommandPrograms
  readonly commandTransfer?: SharedArrayBuffer
  readonly hostCommand?: boolean
  readonly lane: OwnerLaneView
  /** Per-lane park word woken on owner signal delivery and image retirement, cleared before `image-settled`. */
  park?: Int32Array
  retired: boolean
  /** Shared by the spawns this image has waiting for a FIFO, created on first use. */
  spawnCancel?: AbortController
  /**
   * A shared secondary's own signal mask, present only for a thread of a process row. Set from
   * its creator's mask at admission and changed only by the thread's own `signal_mask` calls.
   */
  signalMask?: bigint
  forkReservation?: OwnerForkReservation
  activeChildContext?: OwnerActiveChildContext
}

/** The spawn as the requester describes it. Nothing in it holds a reference. */
export type OwnerSpawnRequest = OwnerRequestBody

/** Owner-built transport without a page-ticketed `lifetime` SAB (zero owner SAB allocation). */
export type OwnerLaunchTransport = Omit<WorkerProcessTransport, "lifetime">

/** Everything the page needs to register or reject a spawned child. It owns the stamp unit. */
export interface OwnerSpawnLaunchPayload {
  readonly kind: "spawn"
  readonly sourceImage: number
  readonly root: number
  /**
   * The child's transport (without `lifetime`; page SpawnReceipts tickets it). Its resources
   * are the committed list: reservations and cloned kernel fds, which the page joins with the
   * request's attachment and binds at receipt.
   */
  readonly transport: OwnerLaunchTransport
  /** The image request id this payload commits, for the page's attachment join. */
  readonly id: number
  /** Whether the request's launch attachment is on the image's attachment port. */
  readonly attachment: boolean
  readonly request: SpawnRequest
  readonly contextKey: number
  /** Whether SPAWN_FDS or STAGE_CONTEXT created the child's kernel record, so the page adopts it. */
  readonly cloned: boolean
  readonly parentContextKey: number
  readonly parentCaller: CallerContext
  readonly stamp: DirectoryStampUnit
  /** Optional Phase 1 fork child context key to retire idempotently at page receipt. */
  readonly retiresChildContextKey?: bigint
  /** True when this launch payload commits a Phase 1 `FORK_EXEC` (never falls back to registry). */
  readonly forkExec?: true
  /** True when `stageActions` already set the child's kernel working directory (`chdir`/`fchdir`). */
  readonly cwdStaged?: boolean
}

/** A fork child that already settled inside the parent Worker (FORK_EXIT) and launches no Worker. */
export interface OwnerPresetOutcomePayload {
  readonly kind: "preset-outcome"
  readonly sourceImage: number
  readonly root: number
  readonly id: number
  readonly handle: DirectoryHandle
  readonly outcome: ProcessExit
  readonly stamp: DirectoryStampUnit
}

/** Owner-committed launch or preset-outcome handoff to the page. */
export type OwnerLaunchPayload = OwnerSpawnLaunchPayload | OwnerPresetOutcomePayload

export interface OwnerSpawnHost {
  /** The owner's kernel lane; a runtime without a VFS kernel spawns without kernel fds. */
  readonly kernel?: LaneKernel
  /** Posts the payload to the page. A throw is a process-owner fault. */
  launch(payload: OwnerLaunchPayload): void
  report(error: unknown): void
  /** Test barriers between the owner's steps; production passes none. */
  readonly barrier?: (step: OwnerSpawnStep) => Promise<void> | void
}

export type OwnerSpawnStep = "prepared" | "cloned" | "committed"

/** Which request a payload commits: the id its image published on its lane. */
export interface OwnerRequestSource {
  readonly id: number
}

/** Child-side pipe reservation held by a prepared spawn until commit or rollback. */
interface HeldPipeReservation {
  readonly pipe: SharedPipe
  readonly reservation: PipeReservation
}

export interface PreparedSpawn {
  readonly pipes: PipePublicationRegistry
  readonly ttys: TtyController
  readonly request: SpawnRequest
  readonly processKind: ProcessKind
  readonly pid: number
  readonly job: number
  readonly jobLifetime: JobLifetime
  readonly cwd: string
  readonly cgroup: string | undefined
  readonly hostPrograms: CommandPrograms | undefined
  readonly contextKey: number
  readonly bindings: OwnerWireBinding[]
  readonly resources: readonly ExactStageResource[]
  /** Child-side ring reservations this spawn holds until the page owns the child. */
  readonly reservations: HeldPipeReservation[]
  /** Child-side TTY transfer holds this spawn holds until the child image adopts them. */
  readonly ttyTransfers: number[]
  /** Parent kernel fds to clone, with captured incarnations and the resource index each clone replaces. */
  readonly kernelFds: number[]
  readonly kernelIncarnations: number[]
  readonly kernelResources: number[]
  readonly needsAttachment: boolean
  readonly hostTerminalCtty?: { readonly slot: number; readonly generation: number }
  readonly exactDescriptors?: boolean
  readonly observeStart?: boolean
  readonly signalMask?: bigint
  readonly signalDefault?: bigint
  readonly stageActions?: readonly StageFileAction[]
  readonly stagePreopens?: readonly StagePreopenSpec[]
}

const fail = (errno: number, message: string) => new ProcessError(errno, message)

export interface PreparedStage {
  cloned?: number[]
  staged?: StageContextResult
  pendingKey?: bigint
  exactPlan?: ExactStagePlan
}

interface ArmedRowRollback {
  readonly stamp: DirectoryStampUnit
  releaseRow(): void
}

function hasStageActionCwd(actions: readonly StageFileAction[] | undefined): boolean {
  return (
    actions?.some(
      (action) => action.kind === StageActionKind.CHDIR || action.kind === StageActionKind.FCHDIR,
    ) ?? false
  )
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
  )
}

function usesLegacyStageContext(
  prepared: PreparedSpawn,
  forkChild: OwnerActiveChildContext | undefined,
): boolean {
  return (
    forkChild !== undefined ||
    (prepared.stageActions !== undefined && prepared.stageActions.length > 0) ||
    (prepared.stagePreopens !== undefined && prepared.stagePreopens.length > 0)
  )
}

export async function runStagePhase(
  image: OwnerImage,
  prepared: PreparedSpawn,
  forkChild: OwnerActiveChildContext | undefined,
  cwdStaged: boolean,
  host: Pick<OwnerSpawnHost, "kernel" | "barrier">,
  out: PreparedStage,
  options?: Pick<LaneStageContextOptions, "dropCloexec">,
): Promise<void> {
  if (
    options?.dropCloexec === false &&
    (!prepared.exactDescriptors ||
      forkChild ||
      prepared.stageActions?.length ||
      prepared.stagePreopens?.length)
  )
    throw fail(ProcessErrno.INVAL, "fork requires the unchanged descriptor table")
  await host.barrier?.("prepared")
  if (prepared.exactDescriptors) {
    const exactPlan = planExactStage(
      prepared.bindings,
      prepared.resources,
      prepared.stageActions,
      options,
    )
    out.exactPlan = exactPlan
    if (forkChild !== undefined || exactPlan.needsKernelStage || host.kernel !== undefined) {
      out.staged = await stageKernelContext(
        image,
        prepared,
        forkChild,
        cwdStaged,
        host.kernel,
        out,
        {
          dropCloexec: options?.dropCloexec,
          actions: exactPlan.kernelActions,
          sourceFds: exactPlan.sourceKernelFds,
          guestFds: exactPlan.initialGuestFds,
        },
      )
    }
    if (exactPlan.deferredError) throw exactPlan.deferredError
  } else if (usesLegacyStageContext(prepared, forkChild)) {
    out.staged = await stageKernelContext(image, prepared, forkChild, cwdStaged, host.kernel, out, {
      actions: prepared.stageActions,
      heldFds: forkChild === undefined ? stageHeldFds(prepared) : undefined,
    })
  } else if (prepared.kernelFds.length > 0) {
    // A child with no kernel fds to clone costs the spawn no kernel trip: the page creates its
    // record, with its image, when it attaches the child's lane.
    out.cloned = await cloneKernelFds(image, prepared, host.kernel)
  }
  await host.barrier?.("cloned")
}

/**
 * Each claimed request keeps its image, generation and source id here across staging. A FIFO
 * frees the authority turn but leaves the request claimed, so earlier actions cannot replay.
 * Commit rechecks the image before publication. Every failure path releases what
 * it took, and the stamp unit last, once that release has settled.
 */
export async function serveSpawn(
  image: OwnerImage,
  raw: unknown,
  host: OwnerSpawnHost,
  source: OwnerRequestSource,
): Promise<number> {
  const directory = image.root.directory
  try {
    stampDirectoryAdmission(directory)
  } catch (error) {
    return failure(error)
  }
  let prepared: PreparedSpawn
  try {
    prepared = prepare(image, raw)
  } catch (error) {
    releaseUnarmedDirectoryActive(directory)
    return failure(error)
  }
  const cwdStaged = isCwdStaged(prepared, undefined)
  const stage: PreparedStage = {}
  try {
    await runStagePhase(image, prepared, undefined, cwdStaged, host, stage)
  } catch (error) {
    const mayHold =
      stage.cloned !== undefined ||
      stage.staged !== undefined ||
      stage.pendingKey !== undefined ||
      kernelMayHoldClone(error)
    await rollback(
      prepared,
      directory,
      mayHold,
      stage.staged?.childContextKey ?? stage.pendingKey,
      stage.pendingKey !== undefined,
      undefined,
      host,
    )
    return failure(error)
  }
  const { cloned, staged } = stage
  let armedRollback: ArmedRowRollback | undefined
  let effectiveCwd = prepared.cwd
  let publishedRequest = prepared.request
  let committed: { readonly transport: OwnerLaunchTransport; readonly stamp: DirectoryStampUnit }
  try {
    const resolved = resolveStagedCwd(prepared, staged, cwdStaged)
    effectiveCwd = resolved.effectiveCwd
    publishedRequest = resolved.publishedRequest
    committed = commit(image, prepared, effectiveCwd, stage, (armed) => {
      armedRollback = armed
    })
  } catch (error) {
    await rollback(
      prepared,
      directory,
      cloned !== undefined || staged !== undefined,
      staged?.childContextKey,
      stage.pendingKey !== undefined,
      armedRollback,
      host,
    )
    return failure(error)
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
    contextKey: prepared.contextKey,
    cloned: cloned !== undefined || staged !== undefined,
    parentContextKey: image.contextKey,
    parentCaller: image.caller,
    stamp: committed.stamp,
    ...(cwdStaged ? { cwdStaged: true } : {}),
  })
  await host.barrier?.("committed")
  return committed.transport.pid
}

/**
 * The parent fds a spawn's staged child starts from: the kernel descriptions it exports and every
 * fd its file actions name. The rest of the parent's table never reaches the child.
 */
function stageHeldFds(prepared: PreparedSpawn): number[] {
  const held = new Set<number>(prepared.kernelFds)
  for (const action of prepared.stageActions ?? []) {
    for (const fd of stageActionFds(action)) held.add(fd)
  }
  return Array.from(held)
}

/** The parent fds one staged file action reads. */
function stageActionFds(action: StageFileAction): readonly number[] {
  switch (action.kind) {
    case StageActionKind.CLOSE:
      return [action.fd]
    case StageActionKind.DUP2:
      return [action.oldFd]
    case StageActionKind.FCHDIR:
      return action.rootFd === undefined ? [action.fd] : [action.fd, action.rootFd]
    case StageActionKind.OPEN:
    case StageActionKind.CHDIR:
      return action.rootFd === undefined ? [] : [action.rootFd]
    case StageActionKind.CLOSEFROM:
    case StageActionKind.GUEST_CLOSE:
    case StageActionKind.GUEST_DUP2:
    case StageActionKind.GUEST_CLOSE_FROM:
      // A range close names no single fd, and guest actions name guest-table fds.
      return []
  }
}

function stageKernelContext(
  image: OwnerImage,
  prepared: PreparedSpawn,
  forkChild: OwnerActiveChildContext | undefined,
  includeCwd: boolean,
  kernel: LaneKernel | undefined,
  out: PreparedStage,
  options: Pick<
    LaneStageContextOptions,
    "actions" | "sourceFds" | "guestFds" | "heldFds" | "dropCloexec"
  >,
): Promise<StageContextResult> {
  if (!kernel) throw fail(ProcessErrno.BADF, "runtime has no filesystem kernel")
  const expectedGrants: StageExpectedGrant[] = []
  for (let i = 0; i < prepared.kernelFds.length; i++) {
    const slotIncarnation = prepared.kernelIncarnations[i] ?? 0
    if (slotIncarnation !== 0) {
      expectedGrants.push({ fd: prepared.kernelFds[i]!, slotIncarnation })
    }
  }
  if (options.dropCloexec === false) {
    return kernel.stageContext({
      parentContext: image.contextKey,
      childContext: prepared.contextKey,
      task: spawnTask(prepared),
      dropCloexec: false,
      expectedGrants,
    })
  }
  const { actions, sourceFds, guestFds, heldFds } = options
  const stage: LaneStageContextOptions = {
    ...(forkChild
      ? { parentContextKey: forkChild.childContextKey }
      : { parentContext: image.contextKey }),
    childContext: prepared.contextKey,
    ...(forkChild ? {} : { task: spawnTask(prepared) }),
    sameTask: forkChild !== undefined,
    dropCloexec: true,
    actions,
    preopens: prepared.stagePreopens,
    ...(sourceFds !== undefined ? { sourceFds } : {}),
    ...(heldFds !== undefined ? { heldFds } : {}),
    ...legacyEndpointFds(prepared, sourceFds),
    ...(guestFds !== undefined ? { guestFds } : {}),
    ...(image.root.machineId !== undefined ? { hasMachineId: true } : {}),
    includeCwd,
    ...(expectedGrants.length > 0 ? { expectedGrants } : {}),
    image: requestedImage(prepared.request.executable, prepared.request.argv),
  }
  if (forkChild || !actions?.length) return kernel.stageContext(stage)
  return kernel.stageSpawnContext(stage, (key) => {
    out.pendingKey = key
    checkSource(image)
    return (image.spawnCancel ??= new AbortController()).signal
  })
}

/**
 * The fds a legacy stage keeps by slot: the kernel slots its request names, and each slot a `dup2`
 * file action copies, which may land on one of them. Its pipe ends travel by ring transfer, and an
 * exact stage keeps by slot just the fds it clones (`sourceFds`).
 */
function legacyEndpointFds(
  prepared: PreparedSpawn,
  sourceFds: readonly number[] | undefined,
): { readonly endpointFds?: readonly number[] } {
  if (sourceFds !== undefined) return {}
  const kept = new Set(prepared.kernelFds)
  for (const action of prepared.stageActions ?? []) {
    if (action.kind === StageActionKind.DUP2) kept.add(action.oldFd)
  }
  return kept.size === 0 ? {} : { endpointFds: Array.from(kept) }
}

function cloneKernelFds(
  image: OwnerImage,
  prepared: PreparedSpawn,
  kernel: LaneKernel | undefined,
): Promise<number[]> {
  if (!kernel) throw fail(ProcessErrno.BADF, "runtime has no filesystem kernel")
  return kernel.spawnFds(
    image.contextKey,
    prepared.contextKey,
    prepared.kernelFds,
    spawnTask(prepared),
    prepared.kernelIncarnations,
    slotTargets(prepared.bindings, prepared.kernelResources),
    requestedImage(prepared.request.executable, prepared.request.argv),
  )
}

/** The task a spawned child's filesystem context runs for: its own pid. */
function spawnTask(prepared: PreparedSpawn): TaskBinding {
  return { taskPid: prepared.pid }
}

/**
 * A clone the kernel took before its reply was lost may own a pending record and its
 * descriptions; its rollback exit holds the stamp until the kernel stop proves them gone.
 */
export function kernelMayHoldClone(error: unknown): boolean {
  return error instanceof KernelLaneLost && error.published
}

function failure(error: unknown): number {
  return -spawnError(error).errno
}

/** Report every cleanup failure. Only a complete release permits a fork to return its credit. */
export async function releasePreparedResources(
  prepared: PreparedSpawn,
  cloned: boolean,
  stagedContextKey: bigint | undefined,
  retireContext: boolean,
  host: Pick<OwnerSpawnHost, "kernel" | "report">,
): Promise<boolean> {
  let released = true
  const report = (error: unknown) => {
    released = false
    host.report(error)
  }
  for (const held of prepared.reservations) {
    try {
      held.pipe.release(held.reservation)
    } catch (error) {
      report(error)
    }
  }
  for (const transferId of prepared.ttyTransfers) {
    try {
      prepared.ttys.releaseTransfer(transferId)
    } catch (error) {
      report(error)
    }
  }
  if (prepared.hostTerminalCtty) {
    prepared.ttys.releaseHostSessionAttach(
      prepared.hostTerminalCtty.slot,
      prepared.hostTerminalCtty.generation,
    )
  }
  try {
    prepared.pipes.collectProcess(prepared.pid)
  } catch (error) {
    report(error)
  }
  if (cloned) {
    const target =
      stagedContextKey === undefined
        ? { context: prepared.contextKey }
        : { contextKey: stagedContextKey }
    const release = retireContext
      ? host.kernel!.retireContext(target)
      : host.kernel!.exitProcess(prepared.contextKey)
    await release.catch(report)
  }
  return released
}

/** Undo the prepare turn, then the kernel record, and release the active unit last. */
async function rollback(
  prepared: PreparedSpawn,
  directory: SharedArrayBuffer,
  cloned: boolean,
  stagedContextKey: bigint | undefined,
  retireContext: boolean,
  armed: ArmedRowRollback | undefined,
  host: OwnerSpawnHost,
): Promise<void> {
  try {
    await releasePreparedResources(prepared, cloned, stagedContextKey, retireContext, host)
  } finally {
    if (armed) {
      // Post-arming failure: settle STAMP_WITNESS strictly before freeing the phase-2 row.
      releaseDirectoryStampUnit(armed.stamp)
      armed.releaseRow()
    } else {
      releaseUnarmedDirectoryActive(directory)
    }
  }
}

/** The requester, its image and its job destination may all have changed since the last turn. */
export function checkSource(image: OwnerImage): ReturnType<typeof directoryState> {
  if (image.retired || image.spawnCancel?.signal.aborted)
    throw fail(ProcessErrno.SRCH, "spawning image has retired")
  const state = directoryState(image.handle)
  checkLiveParent(image, state)
  return state
}

export function checkLiveParent(
  image: OwnerImage,
  state: ReturnType<typeof directoryState>,
  settleLifetimes = true,
  checkCommandTransfer = true,
): void {
  if (image.retired) throw fail(ProcessErrno.SRCH, "spawning image has retired")
  if (controlLoad(state.imageAdmission) !== image.generation)
    throw fail(ProcessErrno.SRCH, "spawning image is no longer current")
  // Close caller-fatal jobs, including one a paused sweep closed and never signalled.
  if (settleLifetimes) settleDirectoryJobLifetimes(image.root.directory)
  if (readOutcome(state.signals.outcome)) throw fail(ProcessErrno.SRCH, "process has exited")
  if (checkCommandTransfer && commandTransferFailed(image.commandTransfer))
    throw fail(ProcessErrno.SRCH, "command transfer cleanup failed")
}

export function joinedJob(image: OwnerImage, selector: number) {
  if (selector <= 0) return undefined
  const existing = findDirectoryJob(image.root.directory, selector)
  if (!existing)
    throw fail(
      image.root.identities.hasJob(selector) ? ProcessErrno.CHILD : ProcessErrno.SRCH,
      "unknown or collected job",
    )
  checkDirectoryJobAdmission(image.root.directory, existing)
  if (controlLoad(existing.pending) <= 0)
    throw fail(ProcessErrno.CHILD, "job has completed or been collected")
  return existing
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
  const root = image.root
  const hostPrograms = resolveHostPrograms(image, request)
  const snapshot = snapshotRequest(request, processKind, cwd, cgroup, hostPrograms)
  if (
    request.observeStart &&
    (root.spawnStartReceipts.get(image.handle.pid)?.size ?? 0) >= MAX_UNRELEASED_START_RECEIPTS
  ) {
    throw fail(ProcessErrno.AGAIN, "too many unreleased spawn start receipts")
  }
  root.pipes.registerProcess(pid)
  const retained: Retained = {
    reservations: [],
    ttyTransfers: [],
    kernelFds: [],
    kernelIncarnations: [],
    kernelResources: [],
    resources: [],
  }
  try {
    retainResources(image, pid, request, retained)
    const usesStageContext =
      request.exactDescriptors === true ||
      image.activeChildContext !== undefined ||
      (request.stageActions !== undefined && request.stageActions.length > 0) ||
      (request.stagePreopens !== undefined && request.stagePreopens.length > 0)
    // One SPAWN_FDS carries at most this many: refused before anything reaches the kernel.
    if (!usesStageContext && retained.kernelFds.length > MAX_SPAWN_FDS)
      throw fail(ProcessErrno.TOOBIG, "too many filesystem descriptions to inherit")
    if (request.stagePreopens && request.stagePreopens.length > MAX_SPAWN_FDS)
      throw fail(ProcessErrno.TOOBIG, "too many staged preopens")
  } catch (error) {
    for (const held of retained.reservations) held.pipe.release(held.reservation)
    for (const transferId of retained.ttyTransfers) root.ttys.releaseTransfer(transferId)
    if (retained.hostTerminalCtty) {
      root.ttys.releaseHostSessionAttach(
        retained.hostTerminalCtty.slot,
        retained.hostTerminalCtty.generation,
      )
    }
    root.pipes.collectProcess(pid)
    throw error
  }
  // The child's filesystem context key, never a pid: staging binds the task `pid` to it.
  const contextKey = Atomics.add(new Int32Array(root.vfsAllocator), IdentityCounter.NEXT_CONTEXT, 1)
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
    contextKey,
    bindings: request.bindings,
    ...retained,
    needsAttachment: requestNeedsAttachment(request),
    ...(request.exactDescriptors ? { exactDescriptors: true } : {}),
    ...(request.observeStart ? { observeStart: true } : {}),
    ...(request.signalMask === undefined ? {} : { signalMask: request.signalMask }),
    ...(request.signalDefault === undefined ? {} : { signalDefault: request.signalDefault }),
    ...(request.stageActions ? { stageActions: request.stageActions } : {}),
    ...(request.stagePreopens ? { stagePreopens: request.stagePreopens } : {}),
  }
}

/** Turn P. Nothing it takes is visible to process, job or group lookups. */
function prepare(image: OwnerImage, raw: unknown): PreparedSpawn {
  const parent = checkSource(image)
  // Copy and check the whole request before enrolling anything, so no later read can throw.
  const checked = checkedRequest(raw)
  // A thread with its own mask passes it when the request names none; an explicit mask wins.
  const request =
    checked.signalMask === undefined && image.signalMask !== undefined
      ? { ...checked, signalMask: image.signalMask }
      : checked
  const processKind = checkedProcessKind(request.processKind)
  const selector = request.job
  if (!Number.isInteger(selector) || selector < -1)
    throw fail(ProcessErrno.INVAL, "invalid job selection")
  const jobLifetime = checkedJobLifetime(selector, request.jobLifetime)
  const cwd = checkedProcessCwd(request.cwd)
  const cgroup = inheritedCgroup(checkedCgroup(image.cgroup), request, processKind)
  resolveSpawnMembership(image.root.directory, parent, 1, processKind, request)
  joinedJob(image, selector)
  const root = image.root
  const job = selector > 0 ? selector : root.identities.job()
  const pid = root.identities.pid()
  return prepareSpawnResources(image, pid, job, jobLifetime, processKind, cwd, cgroup, request)
}

/** The largest fd a SPAWN_FDS frame can carry. */
const MAX_WIRE_FD = 0x7fff_ffff

interface Retained {
  readonly reservations: HeldPipeReservation[]
  readonly ttyTransfers: number[]
  readonly kernelFds: number[]
  readonly kernelIncarnations: number[]
  readonly kernelResources: number[]
  readonly resources: ExactStageResource[]
  hostTerminalCtty?: { readonly slot: number; readonly generation: number }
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
  if (isKernelSlotResource(resource)) {
    // SPAWN_FDS carries int32 fds: a larger number would wrap into some other descriptor.
    if (resource.kernelFd > MAX_WIRE_FD)
      throw fail(ProcessErrno.BADF, "filesystem descriptor is out of range")
    const inc = resource.slotIncarnation ?? 0
    if (!Number.isInteger(inc) || inc < 0 || inc > 0xffff_ffff)
      throw fail(ProcessErrno.INVAL, "invalid descriptor slot incarnation")
    into.kernelFds.push(resource.kernelFd)
    into.kernelIncarnations.push(inc)
    into.kernelResources.push(index)
    into.resources.push(committedKernelSlot(resource))
    return
  }
  if (resource.kind === NodeKinds.PIPE) {
    if (deferExact) {
      validatePipeHold(image, resource)
      into.resources.push({ kind: "deferred-pipe", end: resource })
      return
    }
    into.resources.push({
      kind: NodeKinds.PIPE,
      reservation: reserveChildEnd(image, pid, resource, into),
    })
    return
  }
  if (resource.kind === ResourceKind.TTY) {
    retainTtyResource(image, resource, deferExact, into, request)
    return
  }
  if (resource.kind === ResourceKind.SYNTHETIC_FILE) {
    into.resources.push(syntheticFileResource(image, resource))
    return
  }
  into.resources.push(resource)
}

/**
 * A kernel slot resource as the owner commits it: the parent's fd, which the clone's replaces. A
 * held endpoint's own reference is the kernel's to take as it clones the slot.
 */
function committedKernelSlot(resource: KernelSlotResource<WireResource>): CommittedResource {
  if (resource.kind === ResourceKind.VFS) {
    return { kind: ResourceKind.VFS, resource: resource.resource, kernelFd: resource.kernelFd }
  }
  return { kind: resource.kind, kernelFd: resource.kernelFd }
}

/** The child's description of an inherited synthetic `/etc` file, with the root's text for it. */
function syntheticFileResource(
  image: OwnerImage,
  resource: Extract<WireResource, { readonly kind: typeof ResourceKind.SYNTHETIC_FILE }>,
): CommittedResource {
  const text = syntheticFileText(resource.file, image.root.machineId)
  if (text === undefined) throw fail(ProcessErrno.INVAL, `the root serves no /etc/${resource.file}`)
  return {
    kind: ResourceKind.SYNTHETIC_FILE,
    file: resource.file,
    text,
    fdflags: resource.fdflags,
  }
}

function resolveHostPrograms(
  image: OwnerImage,
  request: OwnerSpawnRequest,
): CommandPrograms | undefined {
  if (request.hostPrograms !== undefined) {
    if (!image.hostCommand) {
      throw fail(ProcessErrno.PERM, "only host command spawns may set command programs")
    }
    return request.hostPrograms
  }
  return image.hostPrograms
}

/** Take each child-side description, filling `into` so the caller can release a partial run. */
function retainResources(
  image: OwnerImage,
  pid: number,
  request: OwnerSpawnRequest,
  into: Retained,
): void {
  const deferExact = request.exactDescriptors === true
  if (request.hostTerminalMaster !== undefined) {
    if (!image.hostCommand) {
      throw fail(ProcessErrno.PERM, "only host command spawns may attach a host terminal")
    }
    if (!request.setsid || deferExact) {
      throw fail(ProcessErrno.INVAL, "host terminal spawn requires setsid without exact staging")
    }
    into.hostTerminalCtty = image.root.ttys.reserveHostSessionAttach(request.hostTerminalMaster)
  }
  for (let index = 0; index < request.resources.length; index++) {
    retainResource(image, pid, index, request.resources[index]!, deferExact, into, request)
  }
}

function retainTtyResource(
  image: OwnerImage,
  resource: Extract<WireResource, { readonly kind: typeof ResourceKind.TTY }>,
  deferExact: boolean,
  into: Retained,
  request: OwnerSpawnRequest,
): void {
  if (resource.hostTerminalSlave) {
    if (!image.hostCommand) {
      throw fail(ProcessErrno.PERM, "only host command spawns may attach a host terminal")
    }
    if (deferExact) {
      throw fail(
        ProcessErrno.INVAL,
        "host terminal spawn does not support exact descriptor staging",
      )
    }
    if (
      request.hostTerminalMaster !== undefined &&
      request.hostTerminalMaster !== resource.endpointId
    ) {
      throw fail(ProcessErrno.INVAL, "host terminal slave does not match hostTerminalMaster")
    }
    into.hostTerminalCtty ??= image.root.ttys.reserveHostSessionAttach(resource.endpointId)
    const transfer = image.root.ttys.retainHostSlaveTransfer(resource.endpointId)
    into.ttyTransfers.push(transfer.transferId)
    into.resources.push({ kind: ResourceKind.TTY, ...transfer })
    return
  }
  if (deferExact) {
    image.root.ttys.checkTransfer(image.holder, resource.endpointId)
    into.resources.push({
      kind: "deferred-tty",
      endpointId: resource.endpointId,
      ...(resource.viaCtty && resource.role === TtyRole.SLAVE ? { viaCtty: true } : {}),
    })
    return
  }
  const transfer = image.root.ttys.retainTransfer(image.holder, resource.endpointId)
  into.ttyTransfers.push(transfer.transferId)
  into.resources.push({
    kind: ResourceKind.TTY,
    ...transfer,
    ...(resource.viaCtty && transfer.role === TtyRole.SLAVE ? { viaCtty: true } : {}),
  })
}

function validatePipeHold(image: OwnerImage, end: WirePipe): SharedPipe {
  const pipe = image.root.pipeDirectory.lookup(end.pipeId)
  if (!pipe) throw fail(ProcessErrno.BADF, "pipe is not registered under this root")
  if (end.slot >= pipe.ringCount(end.mode))
    throw fail(ProcessErrno.INVAL, "malformed spawn pipe binding")
  if (!pipe.holds(image.handle.pid, end.mode, end.slot, end.incarnation))
    throw fail(ProcessErrno.BADF, "spawning process does not hold that pipe end")
  return pipe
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
  const pipe = validatePipeHold(image, end)
  let reservation: PipeReservation
  try {
    reservation = pipe.reserve(pid, end.mode)
  } catch (error) {
    throw error instanceof ProcessError ? error : fail(ProcessErrno.BADF, String(error))
  }
  if (!pipe.holds(image.handle.pid, end.mode, end.slot, end.incarnation)) {
    pipe.release(reservation)
    throw fail(ProcessErrno.BADF, "spawning process closed that pipe end")
  }
  into.reservations.push({ pipe, reservation })
  return reservation
}

/** Allocate child pipe slots and TTY transfer holds only for descriptors that survived staging. */
function commitExactResources(
  image: OwnerImage,
  prepared: PreparedSpawn,
  resources: readonly ExactStageResource[],
): CommittedResource[] {
  const committed: CommittedResource[] = []
  for (let index = 0; index < resources.length; index++) {
    const resource = resources[index]!
    if (resource.kind === "deferred-pipe") {
      committed.push({
        kind: NodeKinds.PIPE,
        reservation: reserveChildEnd(image, prepared.pid, resource.end, prepared),
      })
      continue
    }
    if (resource.kind === "deferred-tty") {
      const transfer = image.root.ttys.retainTransfer(image.holder, resource.endpointId)
      prepared.ttyTransfers.push(transfer.transferId)
      committed.push({
        kind: ResourceKind.TTY,
        ...transfer,
        ...(resource.viaCtty && transfer.role === TtyRole.SLAVE ? { viaCtty: true } : {}),
      })
      continue
    }
    committed.push(resource)
  }
  return committed
}

interface InheritedWasiRights {
  readonly base: bigint
  readonly inheriting: bigint
}

interface StagedBindingState {
  readonly existing?: WorkerDescriptorBinding
  readonly kernelFd?: number
  readonly inheritedRights?: InheritedWasiRights
  readonly needsStagedResource: boolean
}

function applyStageActionToTable(
  action: StageFileAction,
  table: Map<number, StagedBindingState>,
  kernelVfsRights: Map<number, InheritedWasiRights>,
  replacedKernelFds: Set<number>,
): void {
  if (action.kind === StageActionKind.OPEN) {
    replacedKernelFds.add(action.targetFd)
    kernelVfsRights.delete(action.targetFd)
    table.set(action.targetFd, { kernelFd: action.targetFd, needsStagedResource: true })
    return
  }
  if (action.kind === StageActionKind.CLOSE) {
    replacedKernelFds.add(action.fd)
    kernelVfsRights.delete(action.fd)
    table.delete(action.fd)
    return
  }
  if (action.kind === StageActionKind.CLOSEFROM) {
    for (const kernelFd of Array.from(kernelVfsRights.keys())) {
      if (kernelFd >= action.lowFd) kernelVfsRights.delete(kernelFd)
    }
    for (const [fd, state] of Array.from(table.entries())) {
      if (state.kernelFd !== undefined && state.kernelFd >= action.lowFd) {
        replacedKernelFds.add(state.kernelFd)
      }
      if (fd >= action.lowFd) table.delete(fd)
    }
    return
  }
  if (action.kind !== StageActionKind.DUP2) return
  if (action.oldFd === action.newFd) {
    if (!table.has(action.oldFd)) {
      const inheritedRights = kernelVfsRights.get(action.oldFd)
      table.set(action.oldFd, {
        kernelFd: action.oldFd,
        ...(inheritedRights ? { inheritedRights } : {}),
        needsStagedResource: true,
      })
    }
    return
  }
  replacedKernelFds.add(action.newFd)
  const source = table.get(action.oldFd)
  if (source && source.kernelFd === undefined && source.existing) {
    kernelVfsRights.delete(action.newFd)
    table.set(action.newFd, {
      existing: { ...source.existing, fd: action.newFd },
      needsStagedResource: false,
    })
    return
  }
  const inheritedRights = kernelVfsRights.get(action.oldFd)
  if (inheritedRights) kernelVfsRights.set(action.newFd, inheritedRights)
  else kernelVfsRights.delete(action.newFd)
  table.set(action.newFd, {
    kernelFd: action.newFd,
    ...(inheritedRights ? { inheritedRights } : {}),
    needsStagedResource: true,
  })
}

function seedStagedBindingTable(
  prepared: PreparedSpawn,
  originalResources: readonly CommittedResource[],
): {
  readonly table: Map<number, StagedBindingState>
  readonly kernelVfsRights: Map<number, InheritedWasiRights>
} {
  const table = new Map<number, StagedBindingState>()
  const kernelVfsRights = new Map<number, InheritedWasiRights>()
  for (let index = 0; index < prepared.bindings.length; index++) {
    const binding = prepared.bindings[index]!
    const resource = originalResources[binding.reference]
    if (isKernelSlotResource(resource)) {
      const prev = kernelVfsRights.get(resource.kernelFd)
      const rights: InheritedWasiRights = prev
        ? {
            base: prev.base & binding.rightsBase,
            inheriting: prev.inheriting & binding.rightsInheriting,
          }
        : { base: binding.rightsBase, inheriting: binding.rightsInheriting }
      kernelVfsRights.set(resource.kernelFd, rights)
      table.set(binding.fd, {
        existing: binding,
        kernelFd: resource.kernelFd,
        inheritedRights: { base: binding.rightsBase, inheriting: binding.rightsInheriting },
        needsStagedResource: false,
      })
      continue
    }
    table.set(binding.fd, { existing: binding, needsStagedResource: false })
  }
  return { table, kernelVfsRights }
}

function finalizeBindingEntry(
  fd: number,
  state: StagedBindingState,
  vfsByFd: ReadonlyMap<number, StageVfsEntry>,
  replacedKernelFds: ReadonlySet<number>,
  preopenKernelFds: ReadonlySet<number>,
  resources: unknown[],
): WorkerDescriptorBinding | undefined {
  if (state.kernelFd === undefined) return state.existing
  // Every preopen fd was allocated from free slots after FD_CLOEXEC drop, so no prior entry can own it.
  if (preopenKernelFds.has(state.kernelFd)) return undefined
  const live = vfsByFd.get(state.kernelFd)
  if (
    !live ||
    (live.resource !== NodeKinds.FILE &&
      live.resource !== NodeKinds.DIRECTORY &&
      live.resource !== NodeKinds.SOCKET &&
      live.resource !== ResourceKind.ENDPOINT)
  )
    return undefined
  const mask = live.wasiRightsBase ?? kernelRightsToWasiMask(live.rights, live.resource)
  if (!state.needsStagedResource && state.existing) {
    if (replacedKernelFds.has(state.kernelFd)) return undefined
    return {
      ...state.existing,
      rightsBase: state.existing.rightsBase & mask,
      rightsInheriting:
        live.resource === NodeKinds.DIRECTORY ? state.existing.rightsInheriting & mask : 0n,
    }
  }
  const reference = resources.length
  resources.push({ kind: ResourceKind.VFS_STAGED, resource: live.resource, kernelFd: live.fd })
  const baseCap = state.inheritedRights ? state.inheritedRights.base : mask
  const inheritCap = state.inheritedRights ? state.inheritedRights.inheriting : mask
  return {
    fd,
    reference,
    rightsBase: baseCap & mask,
    rightsInheriting: live.resource === NodeKinds.DIRECTORY ? inheritCap & mask : 0n,
  }
}

function buildStagedBindingsAndResources(
  prepared: PreparedSpawn,
  staged: StageContextResult,
): { readonly bindings: WorkerDescriptorBinding[]; readonly resources: unknown[] } {
  const originalResources = prepared.resources as CommittedResource[]
  const resources: unknown[] = prepared.resources.slice()
  const { table, kernelVfsRights } = seedStagedBindingTable(prepared, originalResources)
  const replacedKernelFds = new Set<number>()
  const actions = prepared.stageActions ?? []
  for (let index = 0; index < actions.length; index++) {
    applyStageActionToTable(actions[index]!, table, kernelVfsRights, replacedKernelFds)
  }
  const preopenKernelFds = new Set<number>(staged.preopenFds)
  const vfsByFd = new Map<number, StageVfsEntry>()
  for (let index = 0; index < staged.vfsEntries.length; index++) {
    const entry = staged.vfsEntries[index]!
    vfsByFd.set(entry.fd, entry)
  }

  const finalByFd = new Map<number, WorkerDescriptorBinding>()
  for (const [fd, state] of table.entries()) {
    const finalized = finalizeBindingEntry(
      fd,
      state,
      vfsByFd,
      replacedKernelFds,
      preopenKernelFds,
      resources,
    )
    if (finalized) finalByFd.set(fd, finalized)
  }

  const stagePreopens = prepared.stagePreopens ?? []
  for (let index = 0; index < stagePreopens.length; index++) {
    const spec = stagePreopens[index]!
    const preopenKernelFd = staged.preopenFds[index]!
    const live = vfsByFd.get(preopenKernelFd)
    if (!live || (live.resource !== NodeKinds.FILE && live.resource !== NodeKinds.DIRECTORY))
      continue
    let guestFd = preopenKernelFd
    while (finalByFd.has(guestFd)) guestFd++
    if (guestFd > MAX_WIRE_FD) throw fail(ProcessErrno.TOOBIG, "descriptor table is full")
    const reference = resources.length
    const mask = kernelRightsToWasiMask(live.rights, live.resource)
    resources.push({ kind: ResourceKind.VFS_STAGED, resource: live.resource, kernelFd: live.fd })
    finalByFd.set(guestFd, {
      fd: guestFd,
      reference,
      rightsBase: mask,
      rightsInheriting: live.resource === NodeKinds.DIRECTORY ? mask : 0n,
      preopen: spec.path,
    })
  }

  const bindings = Array.from(finalByFd.values())
  bindings.sort((a, b) => a.fd - b.fd)
  return { bindings, resources }
}

function spawnSignalInit(prepared: PreparedSpawn): SpawnSignalInit | undefined {
  if (
    !prepared.exactDescriptors &&
    prepared.signalMask === undefined &&
    prepared.signalDefault === undefined
  ) {
    return undefined
  }
  return {
    inheritIgnored: prepared.exactDescriptors === true,
    ...(prepared.signalMask === undefined ? {} : { signalMask: prepared.signalMask }),
    ...(prepared.signalDefault === undefined ? {} : { signalDefault: prepared.signalDefault }),
  }
}

/** Compute the child's effective cwd and published launch request from staged kernel state. */
export function resolveStagedCwd(
  prepared: PreparedSpawn,
  staged: StageContextResult | undefined,
  cwdStaged: boolean,
): { readonly effectiveCwd: string; readonly publishedRequest: SpawnRequest } {
  const unresolvedCwd = cwdStaged && staged !== undefined && staged.stagedCwd === undefined
  const cwdContext =
    cwdStaged && staged !== undefined ? ({ context: prepared.contextKey } as const) : undefined
  const effectiveCwd =
    cwdStaged && staged?.stagedCwd !== undefined
      ? checkedProcessCwd(staged.stagedCwd)
      : prepared.cwd
  const publishedRequest =
    effectiveCwd === prepared.request.cwd && !unresolvedCwd && cwdContext === undefined
      ? prepared.request
      : {
          ...prepared.request,
          cwd: effectiveCwd,
          ...(unresolvedCwd ? { unresolvedCwd: true } : {}),
          ...(cwdContext ? { cwdContext } : {}),
        }
  return { effectiveCwd, publishedRequest }
}

/** Finalize exact-table, legacy staged, or cloned descriptor bindings and commit surviving holds. */
export function materializeStagedBindings(
  image: OwnerImage,
  prepared: PreparedSpawn,
  stage: PreparedStage,
): { readonly bindings: WorkerDescriptorBinding[]; readonly resources: unknown[] } {
  const { cloned, staged, exactPlan } = stage
  const stagePreopens = prepared.stagePreopens
  if (staged && stagePreopens?.length && staged.preopenFds.length !== stagePreopens.length) {
    throw fail(ProcessErrno.INVAL, "staged preopen count mismatch")
  }
  if (exactPlan) {
    const finalized = finalizeExactStage(
      exactPlan,
      prepared.resources,
      staged,
      image.root.machineId,
    )
    return {
      bindings: finalized.bindings,
      resources: commitExactResources(image, prepared, finalized.resources),
    }
  }
  if (staged) return buildStagedBindingsAndResources(prepared, staged)
  const resources: unknown[] = prepared.resources.slice()
  if (cloned) {
    for (let index = 0; index < prepared.kernelResources.length; index++) {
      const at = prepared.kernelResources[index]!
      const slot = prepared.resources[at] as KernelSlotResource<CommittedResource>
      resources[at] = { ...slot, kernelFd: cloned[index]! }
    }
  }
  return { bindings: prepared.bindings, resources }
}

/** Construct and initialize a committed launch transport for both `spawn` and `FORK_EXEC`. */
export function buildOwnerLaunchTransport(
  image: OwnerImage,
  published: {
    readonly kind: OwnerLaunchTransport["kind"]
    readonly directory: SharedArrayBuffer
    readonly slot: number
    readonly pid: number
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
    generation: FIRST_IMAGE_GENERATION,
    identity: image.root.identity,
    bindings,
    resources,
    cwd: effectiveCwd,
    ...(prepared.exactDescriptors ? { exactDescriptors: true } : {}),
    ...(prepared.cgroup === undefined ? {} : { cgroup: prepared.cgroup }),
    ...(prepared.hostPrograms === undefined ? {} : { hostPrograms: prepared.hostPrograms }),
    ...(image.commandTransfer ? { commandTransfer: image.commandTransfer } : {}),
    data: { pipeRegistry: image.root.pipeRegistry, ttyTable: { buffer: image.root.ttyTable } },
  }
  initializeCommandExec(transport)
  return transport
}

/** Turn C: recheck, claim row & arm STAMP_WITNESS, then publish. Zero owner SABs allocated. */
function registerSpawnProcessTty(
  image: OwnerImage,
  parent: ReturnType<typeof directoryState>,
  prepared: PreparedSpawn,
): void {
  if (prepared.processKind !== "process") return
  image.root.ttys.onSpawnProcess(
    parent.processIdentity.pid,
    prepared.pid,
    Boolean(prepared.request.setsid),
  )
  if (
    prepared.request.setsid &&
    prepared.hostTerminalCtty &&
    !image.root.ttys.attachSessionControllingTty(
      prepared.hostTerminalCtty.slot,
      prepared.hostTerminalCtty.generation,
      prepared.pid,
    )
  ) {
    throw fail(EIO, "host terminal attachment failed")
  }
}

function commit(
  image: OwnerImage,
  prepared: PreparedSpawn,
  effectiveCwd: string,
  stage: PreparedStage,
  onArmed: (rollback: ArmedRowRollback) => void,
): { readonly transport: OwnerLaunchTransport; readonly stamp: DirectoryStampUnit } {
  const parent = checkSource(image)
  const existing = joinedJob(image, prepared.request.job)
  const membership = resolveSpawnMembership(
    image.root.directory,
    parent,
    prepared.pid,
    prepared.processKind,
    prepared.request,
  )
  const { bindings, resources } = materializeStagedBindings(image, prepared, stage)
  if (
    prepared.hostTerminalCtty &&
    !image.root.ttys.isHostSessionAttachReady(
      prepared.hostTerminalCtty.slot,
      prepared.hostTerminalCtty.generation,
    )
  ) {
    throw fail(EIO, "host terminal is closed")
  }
  if (prepared.observeStart) {
    reserveSpawnStartReceipt(image.root, image.handle.pid, prepared.pid)
  }
  try {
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
        contextKey: prepared.contextKey,
        armWitness: true,
        onArmed,
        checkParent: (liveParent) => checkLiveParent(image, liveParent, existing === undefined),
        signalInit: spawnSignalInit(prepared),
      },
    )
    registerSpawnProcessTty(image, parent, prepared)
    const transport = buildOwnerLaunchTransport(
      image,
      reserved,
      prepared,
      effectiveCwd,
      bindings,
      resources,
    )
    const childRow = directoryState({
      directory: reserved.directory,
      slot: reserved.slot,
      pid: reserved.pid,
    })
    const logicalPid = childRow.processIdentity.pid
    addLogicalMember(image.root, logicalPid, reserved.slot, reserved.pid, 1, childRow)
    if (!isOrphanedProcessGroupLive(image.root.directory, membership.sid, membership.pgid)) {
      image.root.jobControl.nonOrphanedGroups.add(`${membership.sid}:${membership.pgid}`)
    }
    return { transport, stamp: reserved.stamp }
  } catch (error) {
    if (prepared.observeStart) {
      releaseSpawnStartReceipt(image.root, image.handle.pid, prepared.pid)
    }
    throw error
  }
}

function snapshotRequest(
  request: OwnerSpawnRequest,
  processKind: ProcessKind,
  cwd: string,
  cgroup: string | undefined,
  hostPrograms: CommandPrograms | undefined,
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
    ...(request.observeStart ? { observeStart: true } : {}),
    ...(request.signalMask === undefined ? {} : { signalMask: request.signalMask }),
    ...(request.signalDefault === undefined ? {} : { signalDefault: request.signalDefault }),
    ...(request.searchPath === undefined ? {} : { searchPath: request.searchPath }),
    ...snapshotSpawnWorker(request.worker),
    ...(cgroup === undefined ? {} : { cgroup }),
    ...(hostPrograms === undefined ? {} : { hostPrograms }),
    ...(request.pgroup === undefined ? {} : { pgroup: request.pgroup }),
    ...(request.setsid ? { setsid: true } : {}),
  }
}
