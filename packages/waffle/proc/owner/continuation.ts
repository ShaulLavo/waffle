import { EAGAIN, EINTR, ENOMEM, ENOSYS } from "../../core/control/errno.js"
import { PARK_LANE_BYTES, ParkLaneWord, PermitState } from "../../core/control/park-lane.js"
import { NodeKinds } from "../../core/node-kinds.js"
import {
  abortDirectoryFork,
  directoryHasProcessSibling,
  directoryState,
  isCollectedProcess,
  publishReservedDirectoryRow,
  RowPublishKind,
  type DirectoryStampUnit,
} from "../directory.js"
import { epochAdmits } from "../directory/arbiter.js"
import { cancelTimeout, scheduleTimeout } from "../intrinsics.js"
import { claimedSignalPending, SignalClaim } from "../signals.js"
import {
  FIRST_IMAGE_GENERATION,
  checkedProcessCwd,
  JobLifetime,
  ProcessError,
  type SpawnRequest,
} from "../types.js"
import { reserveForkChild } from "./fork.js"
import type { LaneKernel } from "./kernel-lane.js"
import type { MainRegistration } from "./service-messages.js"
import { OWNER_MAX_REQUEST_ID, type OwnerRequestArea } from "./lane.js"
import type { OwnerRequestBody } from "./request-codec.js"
import { ResourceKind } from "./resource-kind.js"
import {
  buildOwnerLaunchTransport,
  checkedRequest,
  checkLiveParent,
  checkSource,
  materializeStagedBindings,
  prepareSpawnResources,
  releasePreparedResources,
  runStagePhase,
  type OwnerImage,
  type OwnerLaunchTransport,
  type OwnerRoot,
  type PreparedSpawn,
  type PreparedStage,
} from "./spawn.js"
import { isLogicalProcessStopped } from "./stop.js"
import { ThreadImagePhase } from "./threads.js"

const RESTORE_DEADLINE_MS = 60_000

function armDeadline(expire: () => void): () => void {
  const handle = scheduleTimeout(expire, RESTORE_DEADLINE_MS)
  return () => cancelTimeout(handle)
}

interface Reservation {
  readonly root: number
  readonly sourceImage: number
  readonly generation: number
  readonly id: number
  readonly pid: number
  readonly contextKey: number
  readonly attachment: boolean
}

/** The page supplies only the fresh image channels. Identity and credentials stay with the owner. */
export interface RestoreImage extends OwnerRequestArea {
  readonly key: number
  readonly parkLane: SharedArrayBuffer
  readonly kickPort?: MessagePort
  readonly vfsLaneId: number
}

interface RestoreTicket {
  prepare(transport: OwnerLaunchTransport, request: SpawnRequest): Promise<RestoreImage>
  /** Authorize construction. Only the restored leaf, never image registration, reports READY. */
  restore(ready: () => void): void
  /** Sticky host record, also sampled by the directory publisher on both sides of LIVE. */
  failed(): boolean
  /** Fence and join page attachments. The owner retires the staged kernel context by number. */
  rollback(reason: unknown): Promise<void>
  /** Take the stamp and publish the staged VFS record without launching another image. */
  adopt(stamp: DirectoryStampUnit): void
}

/** Private capability of the process owner's page connection. Absent on ordinary launches. */
export interface ContinuationPage {
  begin(reservation: Reservation, fail: (error: unknown) => void): RestoreTicket
  readonly armDeadline?: (expire: () => void) => () => void
}

interface ContinuationHost {
  readonly page: ContinuationPage
  readonly kernel: LaneKernel
  prepareMain(root: OwnerRoot, message: MainRegistration): () => void
  refuse(image: RestoreImage): void
  failedCleanup(parent: OwnerImage, error: Error): void
  fault(error: unknown): void
}

const Phase = {
  STAGING: "staging",
  CAPTURE: "capture",
  RESTORING: "restoring",
  READY: "ready",
  RELEASING: "releasing",
  RELEASED: "released",
  CLOSED: "closed",
} as const
type Phase = (typeof Phase)[keyof typeof Phase]

function liveParent(parent: OwnerImage): boolean {
  if (parent.retired) return false
  try {
    const row = directoryState(parent.handle)
    return epochAdmits(row.signals.arbiter, row.imageAdmission, parent.generation)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return false
  }
}

function eligible(parent: OwnerImage, row: ReturnType<typeof directoryState>): boolean {
  if (!parent.park || parent.hostCommand) return false
  const threads = parent.root.threads
  const main = threads?.mainImage(row.pid)
  if (!threads || !main || main.key !== parent.key || main.retired) return false
  if (main.epoch !== parent.generation || main.phase !== ThreadImagePhase.GRANTED) return false
  if (row.processKind !== "process" || row.processIdentity.pid !== row.pid) return false
  if (!epochAdmits(row.signals.arbiter, row.imageAdmission, parent.generation)) return false
  return !threads.hasSiblings(parent.key) && !directoryHasProcessSibling(parent.handle, row.pid)
}

function admittedBody(body: OwnerRequestBody, job: number): OwnerRequestBody {
  const request = checkedRequest(body)
  if (!request.exactDescriptors || request.stageActions?.length || request.stagePreopens?.length)
    throw new ProcessError(ENOSYS, "fork needs the unchanged descriptor table")
  if (request.resources.some((resource) => resource.kind === ResourceKind.UNTRANSFERABLE))
    throw new ProcessError(ENOSYS, "fork cannot transfer this binding")
  // Inherit the job, credentials and group. No spawn attributes can change the restored process.
  return {
    executable: request.executable,
    argv: request.argv,
    env: request.env,
    cwd: checkedProcessCwd(request.cwd),
    job,
    fds: [],
    exactDescriptors: true,
    bindings: request.bindings,
    resources: request.resources,
    launchData: request.launchData,
  }
}

function refusal(error: unknown): number {
  if (error instanceof RangeError) return -ENOMEM
  if (error instanceof ProcessError && error.errno === ENOMEM) return -ENOMEM
  return -EAGAIN
}

type Reply = number | undefined

/** A single owner turn makes each transition. Only the owner frame carries the parent's result. */
class Attempt {
  private phase: Phase = Phase.STAGING
  /** No request is outstanding between a successful reserve and the parent's finish. */
  private reply: ReturnType<typeof Promise.withResolvers<Reply>> | undefined =
    Promise.withResolvers<Reply>()
  private readonly closed = Promise.withResolvers<void>()
  private ticket?: RestoreTicket
  private attaching?: Promise<RestoreImage>
  private registration?: RestoreImage
  private ttyHolder?: number
  private cancelDeadline?: () => void
  private abandoned = false
  private result = -EAGAIN

  constructor(
    readonly parent: OwnerImage,
    readonly id: number,
    private readonly child: DirectoryStampUnit,
    private readonly prepared: PreparedSpawn,
    private readonly host: ContinuationHost,
    private readonly remove: () => void,
  ) {}

  start(): Promise<Reply> {
    const { promise } = this.reply!
    void this.stage().catch((error: unknown) => this.abort(error))
    return promise
  }

  private async stage(): Promise<void> {
    const { parent, prepared, host, child } = this
    const reservation = {
      root: parent.root.key,
      sourceImage: parent.key,
      generation: parent.generation,
      id: this.id,
      pid: child.pid,
      contextKey: prepared.contextKey,
      attachment: prepared.needsAttachment,
    }
    this.ticket = host.page.begin(reservation, (error) => this.abort(error))
    if (this.phase !== Phase.STAGING) return
    const stage: PreparedStage = {}
    await runStagePhase(parent, prepared, undefined, true, host, stage, { dropCloexec: false })
    if (this.phase !== Phase.STAGING) return
    if (!liveParent(parent)) return void this.retire()
    const { bindings, resources } = materializeStagedBindings(parent, prepared, stage)
    const transport = buildOwnerLaunchTransport(
      parent,
      { kind: NodeKinds.DIRECTORY, ...child },
      prepared,
      prepared.cwd,
      bindings,
      resources,
    )
    this.attaching = this.ticket.prepare(transport, prepared.request)
    const registration = await this.attaching
    this.attaching = undefined
    if (this.phase !== Phase.STAGING) return host.refuse(registration)
    this.registration = registration
    if (!liveParent(parent)) return void this.retire()
    if (this.ticket.failed()) throw new Error("fork: child preparation failed")
    this.phase = Phase.CAPTURE
    this.reply!.resolve(0)
    this.reply = undefined
  }

  finish(errno: number): Reply | Promise<Reply> {
    if (this.reply) return -EAGAIN
    this.reply = Promise.withResolvers<Reply>()
    if (this.phase === Phase.CAPTURE) {
      if (errno) this.abort(new ProcessError(errno, "fork: snapshot transfer failed"))
      else this.restore()
    }
    this.reconcile()
    return this.reply.promise
  }

  private restore(): void {
    this.phase = Phase.RESTORING
    try {
      const schedule = this.host.page.armDeadline ?? armDeadline
      this.cancelDeadline = schedule(() => {
        if (this.phase === Phase.RESTORING) this.abort(new Error("fork: restore deadline expired"))
      })
      this.ticket!.restore(() => this.ready())
    } catch (error) {
      this.abort(error)
    }
  }

  private ready(): void {
    if (this.phase !== Phase.RESTORING) return
    this.phase = Phase.READY
    this.disarm()
    this.reconcile()
  }

  private disarm(): void {
    this.cancelDeadline?.()
    this.cancelDeadline = undefined
  }

  reconcile(): void {
    if (this.phase === Phase.CLOSED || this.phase === Phase.RELEASING) return
    if (this.abandoned || !liveParent(this.parent)) return void this.retire()
    if (this.phase !== Phase.RELEASED && this.ticket?.failed())
      return this.abort(new Error("fork: child restore failed"))
    if (isLogicalProcessStopped(this.parent.root, this.parent.handle.pid)) return
    if (this.phase === Phase.READY) this.commit()
    if (this.phase === Phase.RELEASED && this.reply) this.close(this.result)
  }

  private prepareRegistration(registration: RestoreImage): () => void {
    const { parent, child, prepared } = this
    const { parkLane } = registration
    if (
      parkLane.byteLength < PARK_LANE_BYTES ||
      Atomics.load(new Int32Array(parkLane), ParkLaneWord.PERMIT) !== PermitState.PENDING
    )
      throw new Error("fork: invalid restore permit")
    const install = this.host.prepareMain(parent.root, {
      ...registration,
      ...child,
      root: parent.root.key,
      generation: FIRST_IMAGE_GENERATION,
      contextKey: prepared.contextKey,
      caller: { ...parent.caller, contextKey: prepared.contextKey },
      cgroup: parent.cgroup,
      hostPrograms: parent.hostPrograms,
      commandTransfer: parent.commandTransfer,
    })
    this.ttyHolder = registration.key
    for (const id of prepared.ttyTransfers) parent.root.ttys.adoptTransfer(registration.key, id)
    return install
  }

  private commit(): void {
    const { parent, child, prepared, host } = this
    const ticket = this.ticket!
    let install: () => void
    try {
      const row = checkSource(parent)
      if (!eligible(parent, row)) throw new Error("fork: parent no longer eligible")
      install = this.prepareRegistration(this.registration!)
      publishReservedDirectoryRow(
        parent.handle,
        child.slot,
        child.pid,
        { kind: RowPublishKind.RESTORE, failed: () => ticket.failed() },
        {
          contextKey: prepared.contextKey,
          checkParent: (current) => checkLiveParent(parent, current, false),
        },
      )
    } catch (error) {
      return this.abort(error)
    }
    // LIVE is irreversible. End the attempt before registration can grant the permit.
    this.close(child.pid)
    try {
      parent.root.ttys.onSpawnProcess(parent.handle.pid, child.pid, false)
      install()
      ticket.adopt(child)
    } catch (error) {
      host.fault(error)
    }
  }

  retire(): Promise<void> {
    this.abandoned = true
    if (this.phase === Phase.RELEASED) this.close(undefined)
    else this.abort(new Error("fork: parent retired"))
    return this.closed.promise
  }

  retiresChild(key: number): boolean {
    return this.registration?.key === key
  }

  abort(reason: unknown): void {
    if (
      this.phase === Phase.CLOSED ||
      this.phase === Phase.RELEASING ||
      this.phase === Phase.RELEASED
    )
      return
    this.phase = Phase.RELEASING
    this.disarm()
    if (this.registration) this.host.refuse(this.registration)
    this.result = refusal(reason)
    void this.rollback(reason).catch((error: unknown) => this.host.fault(error))
  }

  private async rollback(reason: unknown): Promise<void> {
    const errors: unknown[] = []
    // A synchronous refusal from begin may still be returning the ticket to cancel.
    if (!this.ticket) await Promise.resolve()
    // A failed page fence is debt too. Still join the kernel turn, including an in-flight clone.
    try {
      await this.ticket?.rollback(reason)
    } catch (error) {
      errors.push(error)
    }
    // The page fence must unblock prepare. Drop even a late image before freeing its identity.
    if (this.attaching) await Promise.allSettled([this.attaching])
    this.attaching = undefined
    try {
      if (this.ttyHolder !== undefined) this.parent.root.ttys.retireImage(this.ttyHolder)
    } catch (error) {
      errors.push(error)
    }
    const released = await releasePreparedResources(this.prepared, true, undefined, true, {
      kernel: this.host.kernel,
      report: (error) => errors.push(error),
    })
    if (!released || errors.length || !abortDirectoryFork(this.child)) {
      this.close(undefined)
      return this.host.failedCleanup(
        this.parent,
        new AggregateError(errors, "fork: abort cleanup failed"),
      )
    }
    this.registration = undefined
    this.ticket = undefined
    this.phase = Phase.RELEASED
    this.reconcile()
  }

  private close(result: Reply): void {
    this.phase = Phase.CLOSED
    this.remove()
    this.reply?.resolve(result)
    this.closed.resolve()
  }
}

export class OwnerContinuations {
  private readonly attempts = new Map<OwnerImage, Attempt>()

  constructor(private readonly host: ContinuationHost) {}

  pending(parent: OwnerImage): boolean {
    return this.attempts.has(parent)
  }

  reserve(parent: OwnerImage, id: number, body: OwnerRequestBody): Reply | Promise<Reply> {
    if (
      id >= OWNER_MAX_REQUEST_ID ||
      parent.forkReservation ||
      parent.activeChildContext ||
      this.pending(parent)
    )
      return -EAGAIN
    const row = checkSource(parent)
    if (!eligible(parent, row)) return -ENOSYS
    if (
      isLogicalProcessStopped(parent.root, row.pid) ||
      claimedSignalPending(SignalClaim.MAIN, row.signals)
    )
      return -EINTR
    const request = admittedBody(body, row.job)
    let child: DirectoryStampUnit | undefined
    try {
      child = reserveForkChild(parent.root)
      const prepared = prepareSpawnResources(
        parent,
        child.pid,
        row.job,
        JobLifetime.INDEPENDENT,
        "process",
        request.cwd,
        parent.cgroup,
        request,
      )
      const attempt = new Attempt(parent, id, child, prepared, this.host, () =>
        this.attempts.delete(parent),
      )
      this.attempts.set(parent, attempt)
      return attempt.start()
    } catch (error) {
      if (child) abortDirectoryFork(child)
      return refusal(error)
    }
  }

  finish(parent: OwnerImage, id: number, errno: number): Reply | Promise<Reply> {
    const attempt = this.attempts.get(parent)
    if (attempt?.id !== id) return -EAGAIN
    return attempt.finish(errno)
  }

  reconcile(root: OwnerRoot, pid?: number): void {
    for (const [parent, attempt] of this.attempts) {
      if (parent.root === root && (pid === undefined || parent.handle.pid === pid))
        attempt.reconcile()
    }
  }

  retire(key: number): Promise<void> | undefined {
    for (const [parent, attempt] of this.attempts) {
      if (parent.key === key) return attempt.retire()
      if (attempt.retiresChild(key)) attempt.abort(new Error("fork: restore image retired"))
    }
    return undefined
  }

  kernelLost(): void {
    for (const attempt of this.attempts.values())
      attempt.abort(new Error("fork: filesystem owner lost"))
  }

  dispose(root?: OwnerRoot): void {
    for (const [parent, attempt] of this.attempts)
      if (!root || parent.root === root) void attempt.retire()
  }
}
