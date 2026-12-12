import { EAGAIN, EINTR, EIO, ENOSYS } from "../core/control/errno.js"
import {
  RestartClass,
  RestartError,
  runInterruptibleImport,
  type SignalDispatcherHandle,
} from "../core/control/signal-restart.js"
import { omittedOr } from "../core/control/omitted.js"
import { initializeCommandExec } from "./command-transfer.js"
import { refuseUnmappableEndpoint } from "../core/descriptor-adopt.js"
import {
  type DescriptorTable,
  MAX_DESCRIPTOR,
  isKernelSocket,
  type Descriptor,
} from "../core/descriptors.js"
import { allocateSharedControl } from "../memory/control.ts"
import { type ControlCells, controlLoad, isOwnerFaulted } from "./control.js"
import {
  createDirectory,
  directoryState,
  reserveDirectoryProcess,
  wakeDirectory,
} from "./directory.js"
import { EXEC_COMPLETION_BYTES, readExecCompletion, resetExecCompletion } from "./exec.js"
import { ProcessIdentityAllocator } from "./identity.js"
import {
  SetConstructor,
  arrayAppend,
  atomicsLoad,
  atomicsWait,
  atomicsWaitAsync,
  isInstance,
  objectFreeze,
  objectHasOwn,
  reflectApply,
  setAdd,
  setHas,
} from "./intrinsics.ts"
import { hasLiveDirectoryLeader } from "./owner/directory-siblings.js"
import type { ProcessObservationTransfer } from "./observation.js"
import type { ForkExecSignalInit, SignalTransport } from "./signals.js"
import {
  FIRST_IMAGE_GENERATION,
  ProcessExitKind,
  type ProcessCompletionKind,
  ProcessErrno,
  ProcessError,
  checkedProcessCwd,
  ROOT_PROCESS_CWD,
  checkedSignal,
  JobLifetime,
  type ProcessExit,
  type ProcessKind,
  type SpawnRequest,
} from "./types.js"
import type { OwnerSpawnTicket } from "./abi.js"
import type {
  OwnerSpawnPlan,
  WorkerExitRequest,
  WorkerProcessClientOptions,
  WorkerProcessMessage,
  WorkerProcessOwner,
  WorkerProcessTransport,
  WorkerSpawnDescription,
  workerProcessState,
} from "./worker-client.js"
import { OwnerAttachmentPort } from "./owner/attachment.js"
import type { OwnerRequestLane } from "./owner/lane.js"
import {
  encodeOwnerForkExec,
  encodeOwnerRequest,
  OwnerRequestKind,
  writeContinuationFinish,
  encodeOwnerStartStatus,
  writeOwnerForkCancelFixed,
  writeOwnerForkExitFixed,
  writeOwnerForkReserveFixed,
} from "./owner/request-codec.js"
import { NodeKinds } from "../core/node-kinds.js"
import { ProcOperation } from "./owner/proc-operation.js"

export interface ForkLaneContext {
  readonly transport: WorkerProcessTransport
  readonly wake: Int32Array
  readonly park?: Int32Array
  readonly owner: WorkerProcessOwner
  readonly lane: OwnerRequestLane
  readonly admission: ControlCells
  readonly checkAlive: () => void
  readonly checkImage: (admission: ControlCells) => void
  readonly postMessage: (message: WorkerProcessMessage) => void
  readonly allocateShared?: (length: number) => SharedArrayBuffer
  readonly registerRevocation?: (hook: () => void) => () => void
}

export function hasLiveDirectorySibling(
  directory: SharedArrayBuffer,
  logicalPid: number,
  selfPid: number,
): boolean {
  return hasLiveDirectoryLeader(directory, logicalPid, selfPid, false)
}

function publishOwnerFrameOnLane(
  ctx: ForkLaneContext,
  body: Uint8Array,
  failureMessage?: string,
): OwnerSpawnTicket {
  ctx.lane.checkIdle()
  const id = ctx.lane.publish(body)
  return {
    poll: () => {
      const result = ctx.lane.result(id)
      if (result === undefined) {
        if (isOwnerFaulted(ctx.owner.fault)) throw new ProcessError(29, "process owner has faulted")
        ctx.checkImage(ctx.admission)
        return undefined
      }
      if (result < 0 && failureMessage !== undefined)
        throw new ProcessError(-result, failureMessage)
      return result
    },
    cancel: () => ctx.lane.cancel(id),
  }
}

export function runOwnerFrameBlocking(
  ctx: ForkLaneContext,
  body: Uint8Array,
  failureMessage?: string,
  parkIfStopped?: () => void,
): number {
  const waitWord = ctx.park ?? ctx.wake
  const ticket = publishOwnerFrameOnLane(ctx, body, failureMessage)
  try {
    for (;;) {
      const sequence = atomicsLoad(waitWord, 0)
      const result = ticket.poll()
      parkIfStopped?.()
      if (result !== undefined) return result
      ctx.checkAlive()
      atomicsWait(waitWord, 0, sequence)
    }
  } catch (error) {
    ticket.cancel()
    throw error
  }
}

export function readOwnerStartStatus(ctx: ForkLaneContext, pid: number): number {
  const result = runOwnerFrameBlocking(ctx, encodeOwnerStartStatus(pid))
  if (result === 0 || result === -ProcessErrno.CANCELED || result === -ProcessErrno.AGAIN) {
    return result
  }
  if (result < 0) throw new ProcessError(-result, "not a retained child process")
  return result
}

export async function runOwnerFrameAsync(
  ctx: ForkLaneContext,
  body: Uint8Array,
  failureMessage?: string,
): Promise<number> {
  const ticket = publishOwnerFrameOnLane(ctx, body, failureMessage)
  try {
    for (;;) {
      const sequence = atomicsLoad(ctx.wake, 0)
      const result = ticket.poll()
      if (result !== undefined) return result
      ctx.checkAlive()
      await atomicsWaitAsync(ctx.wake, 0, sequence).value
    }
  } catch (error) {
    ticket.cancel()
    throw error
  }
}

function awaitOwnerReply(
  ctx: ForkLaneContext,
  id: number,
  cancel: () => void,
  parkIfStopped?: () => void,
): number {
  const waitWord = ctx.park ?? ctx.wake
  try {
    for (;;) {
      const sequence = atomicsLoad(waitWord, 0)
      const result = ctx.lane.result(id)
      // A continuation can complete before the first park. It must still observe a stop,
      // death or owner loss before it can leave this wait and re-enter the guest.
      if (parkIfStopped) parkIfStopped()
      if (result === undefined || parkIfStopped) checkOwnerWait(ctx)
      if (result !== undefined) return result
      atomicsWait(waitWord, 0, sequence)
    }
  } catch (error) {
    cancel()
    throw error
  }
}

function checkOwnerWait(ctx: ForkLaneContext): void {
  if (isOwnerFaulted(ctx.owner.fault)) throw new ProcessError(EIO, "process owner has faulted")
  ctx.checkImage(ctx.admission)
  ctx.checkAlive()
}

interface ContinuationContext extends ForkLaneContext {
  readonly park: Int32Array
  readonly parkIfStopped: () => void
}

function reserveOnce(ctx: ContinuationContext, describe: () => OwnerSpawnPlan): number {
  ctx.parkIfStopped()
  checkOwnerWait(ctx)
  try {
    ctx.lane.checkForkReserveIdle()
  } catch (error) {
    if (isInstance(error, ProcessError) && error.errno === EAGAIN) return -EAGAIN
    throw error
  }
  const plan = describe()
  const body = encodeOwnerRequest(plan.request, OwnerRequestKind.CONTINUATION_RESERVE)
  const { id, result } = publishForkPlan(ctx, body, plan, ctx.parkIfStopped)
  if (result === -EINTR) throw new RestartError(RestartClass.NOINTR)
  if (result < 0) return result
  ctx.lane.reserveFinish(id)
  return id
}

/** Return the host's reserve id on success. Only the host retains it across capture. */
export function runContinuationReserve(
  ctx: ContinuationContext,
  describe: () => OwnerSpawnPlan,
  dispatcher?: SignalDispatcherHandle,
): number {
  const result = runInterruptibleImport(
    dispatcher,
    () => reserveOnce(ctx, describe),
    () => -ENOSYS,
    { postEffect: false },
  )
  if (result < 0) dispatcher?.dispatchAfterEffect()
  return result
}

/** The last available id is valid here, including when allocation or snapshot transfer failed. */
export function runContinuationFinish(
  ctx: ContinuationContext,
  reserveId: number,
  errno: number,
): number {
  const lane = ctx.lane
  const length = writeContinuationFinish(lane.scratch, lane.scratchView, reserveId, errno)
  const id = lane.publishFinish(reserveId, length)
  return awaitOwnerReply(ctx, id, () => lane.cancel(id), ctx.parkIfStopped)
}

export function runForkReserve(ctx: ForkLaneContext): number {
  ctx.lane.checkForkReserveIdle()
  const length = writeOwnerForkReserveFixed(ctx.lane.scratch)
  const id = ctx.lane.publishFixed(length, false)
  const result = awaitOwnerReply(ctx, id, () => {
    ctx.lane.cancel(id)
  })
  if (result < 0) throw new ProcessError(-result, "fork reserve refused")
  ctx.lane.setReservedFinalId(true)
  return result
}

export function runForkCancel(ctx: ForkLaneContext, reservationPid: number): void {
  ctx.lane.checkIdle(true)
  const length = writeOwnerForkCancelFixed(ctx.lane.scratch, ctx.lane.scratchView, reservationPid)
  const id = ctx.lane.publishFixed(length, true)
  try {
    const result = awaitOwnerReply(ctx, id, () => {
      ctx.lane.cancel(id)
    })
    ctx.lane.setReservedFinalId(false)
    if (result < 0) throw new ProcessError(-result, "fork cancel refused")
  } catch (error) {
    ctx.lane.setReservedFinalId(false)
    throw error
  }
}

export function runForkExit(
  ctx: ForkLaneContext,
  reservationPid: number,
  outcomeKind: ProcessCompletionKind,
  outcomeCode: number,
): number {
  ctx.lane.checkIdle(true)
  const length = writeOwnerForkExitFixed(
    ctx.lane.scratch,
    ctx.lane.scratchView,
    reservationPid,
    outcomeKind,
    outcomeCode,
  )
  const id = ctx.lane.publishFixed(length, true)
  const result = awaitOwnerReply(ctx, id, () => {
    ctx.lane.cancel(id)
  })
  ctx.lane.setReservedFinalId(false)
  ctx.checkAlive()
  if (result < 0) throw new ProcessError(-result, "fork exit refused")
  return result
}

function precommitForkExec(
  ctx: ForkLaneContext,
  getCompletion: () => SharedArrayBuffer,
  requestId: number,
  reservationPid: number,
  executable: string,
  cwd: string,
  argv: string[],
): { readonly result: number; readonly diagnostic: string } {
  const completion = getCompletion()
  resetExecCompletion(completion)
  const unregister = ctx.registerRevocation?.(() => {
    wakeDirectory(ctx.transport.directory)
  })
  try {
    ctx.postMessage({
      type: "runtime-proc",
      operation: ProcOperation.FORK_EXEC_RESOLVE,
      transport: ctx.transport,
      requestId,
      reservationPid,
      executable,
      cwd,
      argv,
      completion,
    })
    for (;;) {
      const sequence = atomicsLoad(ctx.wake, 0)
      const done = readExecCompletion(completion)
      if (done) return done
      ctx.checkImage(ctx.admission)
      ctx.checkAlive()
      atomicsWait(ctx.wake, 0, sequence)
    }
  } finally {
    unregister?.()
  }
}

export function runForkExec(
  ctx: ForkLaneContext,
  reservationPid: number,
  signals: ForkExecSignalInit,
  plan: OwnerSpawnPlan,
  description: WorkerSpawnDescription | undefined,
  getCompletion: () => SharedArrayBuffer,
  onDiagnostic?: (text: string) => void,
): number {
  const body = encodeOwnerForkExec(reservationPid, signals, plan.request)
  const requestId = ctx.lane.nextId
  const precommit = precommitForkExec(
    ctx,
    getCompletion,
    requestId,
    reservationPid,
    plan.request.executable,
    plan.request.cwd,
    plan.request.argv,
  )
  if (precommit.result < 0) {
    onDiagnostic?.(precommit.diagnostic)
    return precommit.result
  }
  if (isOwnerFaulted(ctx.owner.fault)) throw new ProcessError(29, "process owner has faulted")
  ctx.checkImage(ctx.admission)
  ctx.lane.checkIdle(false)
  const { result } = publishForkPlan(ctx, body, plan)
  if (result < 0) return result
  ctx.lane.setReservedFinalId(false)
  description?.spawned?.()
  return result
}

function publishForkPlan(
  ctx: ForkLaneContext,
  body: Uint8Array,
  plan: OwnerSpawnPlan,
  parkIfStopped?: () => void,
) {
  const attachment = plan.attachment
  const attachments = attachment
    ? new OwnerAttachmentPort(ctx.owner.attachments, () => ctx.lane.announce())
    : undefined
  const id = ctx.lane.publish(
    body,
    attachment ? (next) => attachments!.postAttach(next, attachment) : undefined,
  )
  const result = awaitOwnerReply(
    ctx,
    id,
    () => {
      if (ctx.lane.cancel(id)) attachments?.postWithdrawn(id)
    },
    parkIfStopped,
  )
  return { id, result }
}

export function allocateForkCompletion(
  allocateShared?: (length: number) => SharedArrayBuffer,
): SharedArrayBuffer {
  return (allocateShared ?? allocateSharedControl)(EXEC_COMPLETION_BYTES)
}

export function resolveSpawnSources(
  descriptors: DescriptorTable,
  request: SpawnRequest,
): Descriptor[] {
  const fds = new SetConstructor<number>()
  const sources: Descriptor[] = []
  for (let index = 0; index < request.fds.length; index++) {
    const binding = request.fds[index]!
    if (
      !Number.isInteger(binding.child) ||
      binding.child < 0 ||
      binding.child > MAX_DESCRIPTOR ||
      !Number.isInteger(binding.parent) ||
      binding.parent < 0 ||
      binding.parent > MAX_DESCRIPTOR ||
      setHas(fds, binding.child)
    )
      throw new ProcessError(ProcessErrno.INVAL, "invalid descriptor binding")
    setAdd(fds, binding.child)
    const source = descriptors.get(binding.parent)
    if (!source) throw new ProcessError(ProcessErrno.BADF, "missing inherited descriptor")
    if (source.resource.kind === NodeKinds.SOCKET && !isKernelSocket(source))
      throw new ProcessError(ProcessErrno.NOTSUP, "socket inheritance is unsupported")
    refuseUnmappableEndpoint(source.resource)
    arrayAppend(sources, source)
  }
  return sources
}

export function createInitialWorkerProcessTransport(
  options: {
    pid?: number
    job?: number
    identity?: SharedArrayBuffer
    capacity?: number
    foreground?: boolean
    cwd?: string
  } = {},
): WorkerProcessTransport {
  const capacity = options.capacity ?? 1024
  const cwd = checkedProcessCwd(omittedOr(options.cwd, ROOT_PROCESS_CWD))
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 65536)
    throw new RangeError("invalid process directory capacity")
  const identities = new ProcessIdentityAllocator(options.identity)
  const pid = options.pid ?? identities.pid()
  const job = options.job ?? identities.job()
  identities.observePid(pid)
  identities.observeJob(job)
  const base = {
    directory: createDirectory(capacity),
    identity: identities.buffer,
    slot: 0,
    pid,
    bindings: [] as WorkerProcessTransport["bindings"],
    resources: [] as unknown[],
    cwd,
  }
  return reserveWorkerTransportRecord(
    base,
    pid,
    0,
    job,
    pid,
    undefined,
    options.foreground ?? true,
    JobLifetime.INDEPENDENT,
    cwd,
  )
}

function reserveWorkerTransportRecord(
  transport: Pick<
    WorkerProcessTransport,
    "directory" | "slot" | "pid" | "identity" | "commandTransfer"
  >,
  pid: number,
  parentPid: number,
  job: number,
  jobOwner: number,
  jobSlot?: number,
  foreground = true,
  jobLifetime: JobLifetime = JobLifetime.INDEPENDENT,
  cwd = "/",
  processKind: ProcessKind = "process",
  cgroup?: string,
): WorkerProcessTransport {
  const reserved: WorkerProcessTransport = {
    ...reserveDirectoryProcess(
      transport,
      pid,
      parentPid,
      job,
      jobOwner,
      jobSlot,
      foreground,
      jobLifetime,
      processKind,
    ),
    generation: FIRST_IMAGE_GENERATION,
    identity: transport.identity,
    bindings: [],
    resources: [],
    cwd,
    ...(cgroup === undefined ? {} : { cgroup }),
  }
  if (!transport.commandTransfer) return reserved
  const scoped = { ...reserved, commandTransfer: transport.commandTransfer }
  initializeCommandExec(scoped)
  return scoped
}

export interface CompletionContext {
  readonly pid: number
  readonly logicalPid: number
  readonly processKind: ProcessKind
  readonly outcome: SignalTransport["outcome"]
  readonly requestedSignal: SignalTransport["requestedSignal"]
  readonly transport: WorkerProcessTransport
  readonly source: WorkerProcessTransport
  readonly observation: ProcessObservationTransfer
  readonly notify: (message: WorkerProcessMessage) => void
  readonly revokeProcess?: (pid: number, transport: WorkerProcessTransport) => void
}

export function buildCompletionContext(
  options: WorkerProcessClientOptions,
  state: ReturnType<typeof workerProcessState>,
): CompletionContext {
  const live = options.transport
  const transport: WorkerProcessTransport = objectFreeze({
    kind: NodeKinds.DIRECTORY,
    bootstrapClaim: objectHasOwn(live, "bootstrapClaim") ? live.bootstrapClaim : undefined,
    generation: live.generation,
    directory: live.directory,
    lifetime: live.lifetime,
    identity: live.identity,
    slot: live.slot,
    pid: live.pid,
    bindings: [],
    resources: [],
    cwd: live.cwd,
  })
  const post = options.postMessage
  const revoke = options.revokeProcess
  return objectFreeze({
    pid: state.pid,
    logicalPid: state.processIdentity.pid,
    processKind: state.processKind,
    outcome: state.signals.outcome,
    requestedSignal: state.signals.requestedSignal,
    transport,
    source: live,
    observation: objectFreeze({
      kind: NodeKinds.DIRECTORY,
      directory: live.directory,
      slot: live.slot,
      pid: live.pid,
      lifetime: live.lifetime,
    }),
    notify: (message: WorkerProcessMessage) => reflectApply(post, options, [message]),
    revokeProcess: revoke
      ? (pid: number, target: WorkerProcessTransport) =>
          reflectApply(revoke, options, [pid, target])
      : undefined,
  })
}

export function checkedExitRequest(request: WorkerExitRequest): Pick<ProcessExit, "kind" | "code"> {
  const { kind, code } = request
  if (kind === ProcessExitKind.SIGNALED) return { kind, code: checkedSignal(code) }
  if (kind !== ProcessExitKind.EXITED || !Number.isSafeInteger(code))
    throw new ProcessError(ProcessErrno.INVAL, "invalid exit request")
  return { kind, code }
}

export function revokeProcessTargets(
  revokeProcess: (pid: number, transport: WorkerProcessTransport) => void,
  pid: number,
  siblings: readonly number[],
  source: WorkerProcessTransport,
): { readonly error: unknown } | undefined {
  let first: { readonly error: unknown } | undefined
  try {
    revokeProcess(pid, source)
  } catch (error) {
    first = { error }
  }
  for (let index = 0; index < siblings.length; index++) {
    try {
      revokeProcess(siblings[index]!, source)
    } catch (error) {
      first ??= { error }
    }
  }
  return first
}

export function checkForkLaneImage(
  transport: WorkerProcessTransport,
  owner: WorkerProcessOwner | undefined,
  lane: OwnerRequestLane | undefined,
): {
  readonly owner: WorkerProcessOwner
  readonly lane: OwnerRequestLane
  readonly admission: ControlCells
} {
  if (!owner || !lane) throw new ProcessError(ProcessErrno.NOTSUP, "process has no process owner")
  if (isOwnerFaulted(owner.fault)) throw new ProcessError(29, "process owner has faulted")
  const admission = directoryState(transport).imageAdmission
  if (controlLoad(admission) !== transport.generation)
    throw new ProcessError(ProcessErrno.SRCH, "spawning image is no longer current")
  return { owner, lane, admission }
}
