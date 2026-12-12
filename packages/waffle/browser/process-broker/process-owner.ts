import {
  bunWorkers,
  WorkerLifetimeType,
  type WorkerLifetimeReply,
} from "../../core/worker-exit-lock.js"
import { LifetimeAnchors, lifetimeLocks } from "../../core/lifetime.js"
import { wakeDirectory } from "../../proc/directory.js"
import { MessageChannelConstructor } from "../../proc/intrinsics/host.js"
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OWNER_LANE_BYTES,
  OwnerLaneView,
  type OwnerRequestArea,
} from "../../proc/owner/lane.js"
import {
  AttachmentPortType,
  type AttachmentPortMessage,
  type SpawnAttachment,
} from "../../proc/owner/attachment.js"
import { sharedSpawnBacking } from "../../proc/owner/backing.js"
import { OwnerControlType, OwnerPageType } from "../../proc/owner/message-types.js"
import type {
  ForkResumeTarget,
  OwnerControlMessage,
  OwnerPageMessage,
  PipeNoticeDisposition,
} from "../../proc/owner/service.js"
import type { OwnerSignalTarget } from "../../proc/owner/signals.js"
import type { OwnerLaunchPayload, OwnerSpawnLaunchPayload } from "../../proc/owner/spawn.js"
import type { ThreadLaunchPayload } from "../../proc/owner/thread-spawns.ts"
import type { PipePublicationRegistryHandle, PipeSharedHandle } from "../../proc/pipes.js"
import type { TtyTransferRecord } from "../../proc/tty/controller.js"
import { ProcessErrno, ProcessError } from "../../proc/types.js"
import { workerProcessState, type WorkerProcessTransport } from "../../proc/worker-client.js"
import { isWorkerTtyDescriptorToken } from "../../proc/worker-pipes.js"
import type { VfsIdentity } from "../../vfs/runtime-bridge.js"
import {
  createModuleWorker,
  RuntimeService,
  serviceWorkerSource,
  type WorkerSource,
} from "../worker/source.js"
import { postSendsOrThrows } from "../../core/worker-post.js"
import type { SpawnLane } from "./contracts.js"
import type { StopDrain } from "./worker-image.js"
import { ATTACHMENT_DRAIN_MS, AttachmentJoins } from "./spawn-attachments.js"
import { markOwnerFaulted } from "../../proc/control.js"
import { objectFreeze } from "../../proc/intrinsics/core.js"

/** What a guest image's bootstrap carries to reach the process owner. */
export interface ProcessOwnerChannel {
  readonly lane: SharedArrayBuffer
  /** The image's private request body region. */
  readonly body: SharedArrayBuffer
  /** The owner's doorbell sequence, shared by every image. */
  readonly doorbell: SharedArrayBuffer
  /** Nonzero once the process owner has faulted: every request fails with EIO. */
  readonly fault: SharedArrayBuffer
  /** The image's end of its attachment port: launch attachments and pipe notices. */
  readonly attachments: MessagePort
  /** The image's end of its coalesced doorbell kick port (`OWNER_DOORBELL_KICK_ARMED`). */
  readonly kick?: MessagePort
}

export interface OwnerSignalResult {
  readonly found: boolean
  readonly delivered: boolean
  readonly pids: readonly number[]
  readonly fatalPids: readonly number[]
}

export interface OwnerSignalNotice {
  readonly root: number
  readonly pids: readonly number[]
  readonly fatalPids: readonly number[]
  readonly signal: number
}

export interface ProcessOwnerHostOptions {
  readonly worker?: WorkerSource
  /** Proves the Worker's exit through these locks; by default the page's, except on Bun. */
  readonly lifetimeLocks?: LockManager
  /** The owner's authority lane on the filesystem kernel; absent when the runtime has none. */
  readonly kernel?: {
    /** `stopped` runs once the kernel Worker is stopped, or when admission is refused. */
    open(stopped: () => void): SpawnLane
    /** Seal the lane in the kernel: resolves `true` only on affirmative proof. */
    fence(laneId: number): Promise<boolean>
    /** The owner can no longer map the lane: its Worker stopped, or it dropped its view. */
    release(laneId: number): void
  }
  /** The authority-lane kernel is proven stopped or refused the lane. */
  kernelStopped?(): void
  /** The owner Worker's exit is proven. */
  ownerStopped?(): void
  /** Charged control memory for lanes and the fault word. */
  allocate(length: number): SharedArrayBuffer
  /** A charged growable region, charged at its maximum: an image's request body. */
  allocateGrowable(initial: number, maximum: number): SharedArrayBuffer
  /** Returns a guest image lane's charge once neither the guest nor the owner can map it. */
  release?(buffer: SharedArrayBuffer): void
  retainAlias?(original: SharedArrayBuffer, alias: SharedArrayBuffer): boolean
  reportStopFailure?(error: unknown): void
  launch(payload: OwnerLaunchPayload): void
  /**
   * Build the image of a reserved thread. It binds the reservation with `ADMIT_THREAD` carrying
   * the payload's ticket, or reports `threadFailed(ticket)` when it cannot. Absent, every
   * `thread-spawn` fails with `EAGAIN`.
   */
  launchThread?(payload: ThreadLaunchPayload): void
  /** Synchronous host revocation and observation for a guest lane signal request. */
  signalNotice?(notice: OwnerSignalNotice): void
  /** Pre-rewrite fork fence: freeze Page socket lane claims for `imageKey` and await settlement. */
  fenceForkContext?(imageKey: number): Promise<void> | void
  /** Post-rewrite fork resume: switch Page socket lane context for `imageKey` and un-fence. */
  resumeForkContext?(imageKey: number, target: ForkResumeTarget): Promise<void> | void
  /** The canonical attach of a guest's pipe notice under the root it was admitted with. */
  attachPipe(handle: unknown, rootPid: number): PipeNoticeDisposition
  /** False once the page released the root `rootPid`. */
  rootLive(rootPid: number): boolean
  /** A synthetic file's offset cell a guest of root `rootPid` posted for the kernel to relay. */
  postCursor?(rootPid: number, cursorId: unknown, cell: unknown): void
  /** The kernel refused the slot cursor `cursorId` was posted for. */
  withdrawCursor?(cursorId: unknown): void
  /** An image of root `rootPid` had a counted notice dispatched, or its join released. */
  attachmentsNoticed?(rootPid: number): void
  /** The image's `settlePorts` step, before its attachment port's page end closes. */
  settlePorts?(key: number): void
  /** The owner refused request `id` on image `key` (evicts stale precommit targets). */
  onRefused?(key: number, id: number): void
  /** The owner disposed a fork reservation `(key, pid)` without launch/preset (e.g. `FORK_CANCEL`). */
  onForkDisposed?(key: number, pid: number): void
  /** The owner settled retirement of image `key` (evicts cached precommit targets). */
  onImageSettled?(key: number): void
  report(error: unknown): void
  /** Runs once, after every internal request promise has already been rejected. */
  fault(error: unknown, fence: Promise<boolean>): void
}

const nativePortPost = globalThis.MessagePort?.prototype.postMessage
const WASI_EIO = 29

interface LaunchedBacking {
  readonly aliases: readonly SharedArrayBuffer[]
  readonly inherited?: LaunchedBacking
}

interface RegistrationBacking {
  readonly registration: OwnerControlMessage
  readonly root?: RegistrationBacking
  readonly inherited?: LaunchedBacking
}

interface LaneBacking {
  readonly buffers: readonly SharedArrayBuffer[]
}

type OwnerBacking = RegistrationBacking | LaneBacking

/** The authority lane's hold: the owner maps it until its proven exit or its `kernel-released`. */
const KERNEL_LANE = Symbol("kernel lane")

// Unproven owners can outlive both the runtime and its Worker wrapper. Pin only their backing.
const stoppingBackings = new Set<Map<number | string | symbol, OwnerBacking>>()

interface OwnerExitWatch {
  readonly lifetime: LifetimeAnchors
  ready: boolean
}

/** The originals a page-held attachment port sent: attachments by id, notices by sequence. */
interface PageSent {
  readonly attachments: Map<number, SharedArrayBuffer[]>
  readonly pipes: Map<number, SharedArrayBuffer[]>
  pipesPosted: number
  released: boolean
}

function record(sent: Map<number, SharedArrayBuffer[]>, index: number, value: unknown): void {
  const buffers = Array.from(sharedSpawnBacking(value))
  if (buffers.length) sent.set(index, buffers)
}

/** A flag the owner Worker's reply carried unchecked: only the literal `true` sets it. */
function isLiteralTrue(value: unknown): boolean {
  return value === true
}

function ownerPipeKey(root: number, id: string): string {
  return `pipe:${root}:${id}`
}

/**
 * Who maps an image's request area on the page side. A guest Worker reports its physical stop;
 * an embedder's root channel is handed out and never reports one; a command root's area is the
 * page's own, returned once the owner settles the image.
 */
export const ImageHolder = objectFreeze({
  GUEST: "guest",
  EMBEDDER: "embedder",
  COMMAND: "command",
})
export type ImageHolder = (typeof ImageHolder)[keyof typeof ImageHolder]

/** What a guest image registers beside its request area. */
export interface OwnerImageRegistration {
  readonly parkLane?: SharedArrayBuffer
  readonly onAccepted?: () => void
  readonly onSettled?: (proven: boolean) => void
  /**
   * A secondary thread image: it binds the `thread-spawn` reservation `ticket` in the epoch of
   * main image `mainImage`, with its own park lane, instead of registering a process image.
   */
  readonly thread?: Readonly<{ mainImage: number; ticket: number; parkLane: SharedArrayBuffer }>
}

/** The process owner faulted; the runtime's process layer is gone. */
class ProcessOwnerFault extends Error {
  override readonly name = "ProcessOwnerFault"
}

/**
 * The page's handle on the process-owner Worker. It starts the Worker when the first image is
 * registered, gives it a kernel lane, registers roots and images with their request areas,
 * and receives launch payloads. No spawn crosses a message: every image, page-hosted or not,
 * publishes on its own lane and rings the doorbell. Any observable fault (an error event, a startup
 * failure, a post failure the owner reports, or the page terminating the Worker) is terminal:
 * internal requests fail at once and the broker tears the process layer down.
 */
export class ProcessOwnerHost {
  readonly fault: SharedArrayBuffer
  readonly doorbell: SharedArrayBuffer
  private worker?: Worker
  /** The authority lane's id once opened; the lane is sealed in the kernel at most once. */
  private kernelLane?: number
  private kernelFence?: Promise<boolean>
  private kernelDone = false
  private exitWatch?: OwnerExitWatch
  private hasExitProofSource = false
  private ownerExitDeferred?: ReturnType<typeof Promise.withResolvers<void>>
  private ownerExitLost?: { readonly error: unknown }
  /** Control messages sent before the Worker started, replayed in order when it starts. */
  private queued: { message: OwnerControlMessage; transfer: Transferable[] }[] = []
  /** Structured clones share the backing, but the ledger observes the page's wrapper. */
  private readonly ownerBackings = new Map<number | string | symbol, OwnerBacking>()
  /**
   * Each registered pipe's page-side buffers, by root and pipe id, while the owner's directory
   * may still map them: until its `pipe-retired`, its root's `root-retired`, or a proven stop.
   */
  private readonly ownerPipes = new Map<number, Map<string, SharedArrayBuffer[]>>()
  /** Root retirement proof for the command-root refund gate. */
  private readonly releasing = new Map<number, ReturnType<typeof Promise.withResolvers<boolean>>>()
  private readonly launchBackings = new WeakMap<object, LaunchedBacking>()
  /** Ledger-aliased buffers retained for a page-sent launch attachment until bound to a transport. */
  private readonly attachmentAliases = new WeakMap<SpawnAttachment, readonly SharedArrayBuffer[]>()
  private nextKey = 1
  private faulted?: unknown
  private terminationFailure?: { readonly error: unknown }
  private stopping = false
  private stopRequested = false
  private disposed = false
  /** Guest-side stop proof for lanes that can be refunded directly. */
  private readonly guestLanes = new Map<
    number,
    { readonly area: OwnerRequestArea; guest: "running" | "unmapped" | "unproven" }
  >()
  /** Registered guest image identities for positive physical-stop `image-stopped` notifications. */
  private readonly imageIdentities = new Map<
    number,
    {
      readonly root: number
      readonly logicalPid: number
      readonly pid: number
      readonly generation: number
    }
  >()
  /** Command-root areas, returned once the owner settles their image or stops. */
  private readonly commandAreas = new Map<number, OwnerRequestArea>()
  /** Command images that take host spawns: registered and not yet retired. */
  private readonly liveCommands = new Set<number>()
  /** Pending page host spawns by image key; rejected synchronously when they can never finish. */
  private readonly hostWaiters = new Map<number, Set<(error: unknown) => void>>()
  /** Pending internal control requests; rejected synchronously on fault or disposal before teardown joins. */
  private nextControlId = 1
  private readonly pendingExecTurns = new Map<
    number,
    { resolve(fatal: number): void; reject(error: unknown): void }
  >()
  private readonly pendingConfirms = new Map<
    number,
    {
      resolve(result: {
        readonly pid: number
        readonly job: number
        readonly autoReaped: boolean
      }): void
      reject(error: unknown): void
    }
  >()
  private readonly pendingSignalRequests = new Map<
    number,
    { resolve(result: OwnerSignalResult): void; reject(error: unknown): void }
  >()
  private readonly pendingTtyRetains = new Map<
    number,
    { resolve(transfer: TtyTransferRecord): void; reject(error: unknown): void }
  >()
  /** One-shot witnesses fired once the owner drops an image's backing (e.g. `parkLane`), or fails exit proof (`false`). */
  private readonly imageSettledHooks = new Map<number, (proven: boolean) => void>()
  /**
   * Retirements the owner Worker was asked to acknowledge: each resolves on its `image-settled`,
   * or once this owner can no longer reach the image (fault, disposal, exit), since a Worker
   * stopped with the reply still queued never delivers it.
   */
  private readonly retireAcks = new Map<number, ReturnType<typeof Promise.withResolvers<void>>>()
  private readonly pendingHostTty = new Map<
    number,
    { resolve(value: unknown): void; reject(error: unknown): void }
  >()
  /** Roots whose registration message has been sent (or attempted) to the owner Worker. */
  private readonly sentRoots = new Set<number>()
  /** Every guest image's lane, read by its attachment join. */
  private readonly lanes = new Map<number, OwnerLaneView>()
  /** The producer ends of page-held images' attachment ports, closed with their image. */
  private readonly pageAttachmentPorts = new Map<number, MessagePort>()
  /** The producer ends of page-held images' doorbell kick ports, closed with their image. */
  private readonly pageKickPorts = new Map<number, MessagePort>()
  /** What each page-held image's attachment port sent, for the ledger to alias on receipt. */
  private readonly pageSent = new Map<number, PageSent>()
  /** Every guest image's attachment join; see AttachmentJoins. */
  readonly joins: AttachmentJoins

  constructor(private readonly options: ProcessOwnerHostOptions) {
    this.fault = options.allocate(4)
    this.doorbell = options.allocate(OWNER_DOORBELL_BYTES)
    this.joins = new AttachmentJoins({
      attachPipe: (handle, rootPid) => options.attachPipe(handle, rootPid),
      rootLive: (rootPid) => options.rootLive(rootPid),
      postCursor: (rootPid, cursorId, cell) => options.postCursor?.(rootPid, cursorId, cell),
      withdrawCursor: (cursorId) => options.withdrawCursor?.(cursorId),
      noticed: (rootPid) => options.attachmentsNoticed?.(rootPid),
      forward: (image, seq, disposition) => this.forwardNotice(image, seq, disposition),
      announced: (key) => this.lanes.get(key)?.announced() ?? 0,
      attached: (key) => this.lanes.get(key)?.attached() ?? 0,
      published: (key) => this.lanes.get(key)?.published() ?? 0,
      settlePorts: (key) => options.settlePorts?.(key),
      // The lane outlives image-settled: the stop drain and the join release read its counts.
      released: (key) => {
        this.lanes.delete(key)
        this.releasePageSent(key)
        this.settleImageArea(key)
      },
      received: (key, id, attachment) => {
        const retained = this.alias(this.pageSent.get(key)?.attachments, id, attachment)
        if (retained.length) this.attachmentAliases.set(attachment, retained)
      },
      receivedPipe: (key, seq, handle) => {
        this.alias(this.pageSent.get(key)?.pipes, seq, handle)
      },
      report: (error) => options.report(error),
    })
  }

  /**
   * An image's request area: its lane and body region, charged in the step that admits the
   * image, before anything is handed over that would need rolling back. Throws, holding nothing,
   * when the ledger denies either part.
   */
  allocateArea(): OwnerRequestArea {
    const lane = this.options.allocate(OWNER_LANE_BYTES)
    try {
      return allocateOwnerRequestArea({
        lane: () => lane,
        body: (initial, maximum) => this.options.allocateGrowable(initial, maximum),
      })
    } catch (error) {
      this.options.release?.(lane)
      throw error
    }
  }

  /** Return an area's charge once neither the owner nor any image can map it. */
  releaseArea(area: OwnerRequestArea): void {
    this.options.release?.(area.lane)
    this.options.release?.(area.body)
  }

  /** The canonical attach point created a controller: mirror it to the owner's directory. */
  pipeRegistered(root: number, pipe: PipeSharedHandle): void {
    this.postQuietly({ type: OwnerControlType.PIPE_REGISTER, root, pipe })
  }

  private holdOwnerPipe(root: number, pipe: PipeSharedHandle): void {
    const buffers = Array.from(sharedSpawnBacking(pipe))
    if (buffers.length === 0) return
    const pipes = this.ownerPipes.get(root) ?? new Map<string, SharedArrayBuffer[]>()
    this.ownerPipes.set(root, pipes)
    pipes.set(pipe.id, buffers)
    this.ownerBackings.set(ownerPipeKey(root, pipe.id), { buffers })
  }

  private dropOwnerPipe(root: number, id: string): void {
    const pipes = this.ownerPipes.get(root)
    pipes?.delete(id)
    if (pipes?.size === 0) this.ownerPipes.delete(root)
    this.dropBacking(ownerPipeKey(root, id))
  }

  private dropRootPipes(root: number): void {
    const pipes = this.ownerPipes.get(root)
    if (!pipes) return
    this.ownerPipes.delete(root)
    for (const id of pipes.keys()) this.dropBacking(ownerPipeKey(root, id))
  }

  pipeRetired(root: number, id: string): void {
    this.postQuietly({ type: OwnerControlType.PIPE_RETIRE, root, id })
  }

  private forwardNotice(image: number, seq: number, disposition: PipeNoticeDisposition): void {
    if (!this.ownerBackings.has(image)) return
    this.postQuietly({ type: OwnerControlType.PIPE_NOTICE, image, seq, disposition })
  }

  /** A forward to an owner that is gone has no reader: its fault teardown owns the rest. */
  private postQuietly(message: OwnerControlMessage): void {
    if (this.faulted || this.disposed) return
    try {
      this.post(message)
    } catch (error) {
      if (!this.faulted && !this.disposed) this.options.report(error)
    }
  }

  get failed(): unknown {
    return this.faulted
  }

  registerRoot(transport: WorkerProcessTransport, filesystem: VfsIdentity): number {
    const data = transport.data as {
      pipeRegistry?: PipePublicationRegistryHandle
      ttyTable?: { readonly buffer: SharedArrayBuffer }
    }
    const registry = data.pipeRegistry
    if (!registry) throw new TypeError("process root has no pipe registry")
    const key = this.nextKey++
    this.post({
      type: OwnerControlType.ROOT,
      key,
      directory: transport.directory,
      slot: transport.slot,
      pid: transport.pid,
      contextKey: filesystem.contextKey,
      identity: transport.identity,
      pipeRegistry: registry,
      ...(data.ttyTable ? { ttyTable: data.ttyTable.buffer } : {}),
      vfsAllocator: filesystem.allocator,
      ...(filesystem.machineId === undefined ? {} : { machineId: filesystem.machineId }),
      acknowledgeSignals: true,
      fenceForkContexts: true,
    })
    return key
  }

  /** Seal the exact source the page received the request from. */
  async sealExec(root: number, slot: number, pid: number, generation: number, key: number): Promise<void> {
    await this.requestControl(this.pendingExecTurns, root, (id) => ({
      type: OwnerControlType.EXEC_SEAL,
      id, root, slot, pid, generation, key,
    }))
  }

  /** Irrevocable exec-commit for a fenced generation on `root`. Resolves to the fatal signal, or 0. */
  commitExec(
    root: number,
    slot: number,
    pid: number,
    generation: number,
    contextKey: number,
  ): Promise<number> {
    return this.requestControl(this.pendingExecTurns, root, (id) => ({
      type: OwnerControlType.EXEC_COMMIT,
      id,
      root,
      slot,
      pid,
      generation,
      contextKey,
    }))
  }

  /** Page PID signal delivery serialized on the owner. */
  signalPid(root: number, pid: number, signal: number): Promise<OwnerSignalResult> {
    return this.requestControl(this.pendingSignalRequests, root, (id) => ({
      type: OwnerControlType.SIGNAL_PID,
      id,
      root,
      pid,
      signal,
    }))
  }

  /** Page job-wide signal delivery (including SIGKILL) serialized on the owner. */
  signalJob(root: number, job: number, signal: number): Promise<OwnerSignalResult> {
    return this.requestControl(this.pendingSignalRequests, root, (id) => ({
      type: OwnerControlType.SIGNAL_JOB,
      id,
      root,
      job,
      signal,
    }))
  }

  /** Page captured-target signal fanout (e.g. terminal SIGWINCH) serialized on the owner. */
  signalTargets(
    root: number,
    targets: readonly OwnerSignalTarget[],
    signal: number,
  ): Promise<OwnerSignalResult> {
    return this.requestControl(this.pendingSignalRequests, root, (id) => ({
      type: OwnerControlType.SIGNAL_TARGETS,
      id,
      root,
      targets,
      signal,
    }))
  }

  /** Retain an exec-successor TTY transfer hold from `imageKey` on the owner. */
  retainTtyTransfer(
    root: number,
    imageKey: number,
    endpointId: number,
  ): Promise<TtyTransferRecord> {
    const build = (id: number) => ({
      type: OwnerControlType.TTY_RETAIN_TRANSFER,
      id,
      root,
      imageKey,
      endpointId,
    })
    return this.requestControl(this.pendingTtyRetains, root, build)
  }

  /** Release an unadopted TTY transfer hold (idempotent if already adopted). */
  releaseTtyTransfer(root: number, transferId: number): void {
    this.postQuietly({ type: OwnerControlType.TTY_RELEASE_TRANSFER, root, transferId })
  }

  /**
   * The fs kernel saw the process's last slot of terminal endpoint `endpointId` close in a lane
   * that did not release it: release the hold the epoch of fs context `contextKey` keeps.
   */
  releaseTtyHold(contextKey: number, endpointId: number): void {
    this.postQuietly({ type: OwnerControlType.TTY_RELEASE_HOLD, contextKey, endpointId })
  }

  /** Notify the owner that a session leader exited (idempotent). */
  notifyTtySessionLeaderExit(root: number, sessionId: number): void {
    this.postQuietly({ type: OwnerControlType.TTY_SESSION_LEADER_EXIT, root, sessionId })
  }

  /** Thread image `key` ran its start section: the owner answers its `thread-spawn` caller. */
  threadReady(key: number): void {
    this.postQuietly({ type: OwnerControlType.THREAD_READY, key })
  }

  /** The image for `thread-spawn` ticket `ticket` was never bound: the owner drops its reservation. */
  threadFailed(ticket: number): void {
    this.postQuietly({ type: OwnerControlType.THREAD_FAILED, ticket })
  }

  /** Notify the process owner Worker that VFS owner loss occurred, waking parked authority replies. */
  notifyVfsOwnerLost(): void {
    this.postQuietly({ type: OwnerControlType.VFS_OWNER_LOST })
  }

  /** Notify the owner that a process exited so its controlling-terminal mapping is cleared. */
  notifyTtyProcessExit(root: number, logicalPid: number): void {
    this.postQuietly({ type: OwnerControlType.TTY_PROCESS_EXIT, root, logicalPid })
  }

  hostTtyOpen(
    root: number,
    cols: number,
    rows: number,
  ): Promise<{ readonly slot: number; readonly generation: number; readonly endpointId: number }> {
    return this.requestControl(this.pendingHostTty, root, (id) => ({
      type: OwnerControlType.HOST_TTY_OPEN,
      id,
      root,
      cols,
      rows,
    })) as Promise<{
      readonly slot: number
      readonly generation: number
      readonly endpointId: number
    }>
  }

  hostTtyWrite(root: number, endpointId: number, bytes: Uint8Array): Promise<number> {
    return this.requestControl(this.pendingHostTty, root, (id) => ({
      type: OwnerControlType.HOST_TTY_WRITE,
      id,
      root,
      endpointId,
      bytes,
    })) as Promise<number>
  }

  hostTtyRead(
    root: number,
    endpointId: number,
    maxBytes: number,
  ): {
    readonly id: number
    readonly promise: Promise<{ readonly bytes: Uint8Array; readonly eof: boolean }>
  } {
    let requestId = 0
    const promise = this.requestControl(this.pendingHostTty, root, (id) => {
      requestId = id
      return { type: OwnerControlType.HOST_TTY_READ, id, root, endpointId, maxBytes }
    }) as Promise<{ readonly bytes: Uint8Array; readonly eof: boolean }>
    return { id: requestId, promise }
  }

  hostTtyReadCancel(root: number, id: number): void {
    this.postQuietly({ type: OwnerControlType.HOST_TTY_READ_CANCEL, id, root })
  }

  hostTtyResize(root: number, endpointId: number, cols: number, rows: number): void {
    this.postQuietly({ type: OwnerControlType.HOST_TTY_RESIZE, root, endpointId, cols, rows })
  }

  hostTtyClose(root: number, endpointId: number): void {
    this.postQuietly({ type: OwnerControlType.HOST_TTY_CLOSE, root, endpointId })
  }

  private requestControl<T>(
    pending: Map<number, { resolve(value: T): void; reject(error: unknown): void }>,
    root: number,
    build: (id: number) => OwnerControlMessage,
  ): Promise<T> {
    if (this.faulted) return Promise.reject(this.faulted)
    if (this.disposed) return Promise.reject(new ProcessError(29, "process owner is disposed"))
    if (!this.ownerBackings.has(root))
      return Promise.reject(new ProcessError(ProcessErrno.SRCH, "process owner root is retired"))
    const id = this.nextControlId++
    const deferred = Promise.withResolvers<T>()
    pending.set(id, { resolve: deferred.resolve, reject: deferred.reject })
    try {
      this.post(build(id))
      this.start()
    } catch (error) {
      if (pending.delete(id)) deferred.reject(error)
    }
    return deferred.promise
  }

  /** Resolves true when no owner image or turn still holds this root's backing. */
  releaseRoot(key: number): Promise<boolean> {
    if (!this.ownerBackings.has(key)) return Promise.resolve(true)
    if (!this.worker) {
      this.dropQueuedRoot(key)
      this.dropRootPipes(key)
      return Promise.resolve(true)
    }
    const pending = this.releasing.get(key)
    if (pending) return pending.promise
    const dropped = Promise.withResolvers<boolean>()
    this.releasing.set(key, dropped)
    // A terminal owner can still hold the root until its exit is proven.
    if (this.faulted || this.disposed) return dropped.promise
    try {
      this.post({ type: OwnerControlType.RELEASE_ROOT, key })
    } catch (error) {
      this.enterFault(
        new ProcessOwnerFault(`could not release process owner root: ${String(error)}`),
      )
    }
    return dropped.promise
  }

  /**
   * A guest image: the returned channel goes into its bootstrap. A runtime-launched guest
   * reports its physical stop through `imageStopped`, which with the owner's drop releases its
   * lane; an embedder's root image never does, so its lane waits for its receipt.
   */
  registerImage(
    root: number,
    transport: WorkerProcessTransport,
    filesystem: VfsIdentity,
    holder: ImageHolder = ImageHolder.EMBEDDER,
    area: OwnerRequestArea = this.allocateArea(),
    extra?: OwnerImageRegistration,
  ): { readonly key: number; readonly channel: ProcessOwnerChannel } {
    const key = this.nextKey++
    const attachments = new MessageChannelConstructor()
    const kickChannel = new MessageChannelConstructor()
    if (holder === ImageHolder.GUEST) {
      const state = workerProcessState(transport)
      this.guestLanes.set(key, { area, guest: "running" })
      this.imageIdentities.set(key, {
        root,
        logicalPid: state.processIdentity.pid,
        pid: transport.pid,
        generation: transport.generation,
      })
    }
    if (holder === ImageHolder.COMMAND) this.commandAreas.set(key, area)
    this.lanes.set(key, new OwnerLaneView(area))
    // The page end belongs to the join, not the image: image shutdown never touches it.
    this.joins.open(key, workerProcessState(transport).rootPid, attachments.port1)
    // Register the settlement witness before posting so any fault or ambiguous send settles it.
    if (extra?.onSettled) this.imageSettledHooks.set(key, extra.onSettled)
    extra?.onAccepted?.()
    try {
      this.post(
        extra?.thread
          ? {
              type: OwnerControlType.ADMIT_THREAD,
              key,
              mainImage: extra.thread.mainImage,
              ticket: extra.thread.ticket,
              lane: area.lane,
              body: area.body,
              parkLane: extra.thread.parkLane,
              kickPort: kickChannel.port1,
            }
          : {
              ...this.image(key, root, transport, filesystem),
              ...(holder === ImageHolder.COMMAND ? { hostCommand: true } : {}),
              lane: area.lane,
              body: area.body,
              ...(extra?.parkLane ? { parkLane: extra.parkLane } : {}),
              kickPort: kickChannel.port1,
            },
        [kickChannel.port1],
        this.launchBackings.get(transport),
      )
      // A command image starts the owner with its first host spawn.
      if (holder !== ImageHolder.COMMAND) this.start()
    } catch (error) {
      attachments.port2.close()
      kickChannel.port2.close()
      this.commandAreas.delete(key)
      if (holder !== ImageHolder.GUEST) this.guestLanes.set(key, { area, guest: "unmapped" })
      this.imageStopped(key, true)
      // Nothing was published: the owner never settles an image it never registered.
      this.joins.ownerSettled(key)
      this.lanes.delete(key)
      this.settleImageArea(key)
      // Only a provably unsent registration (never recorded or dropped by dropUnsent) settles true;
      // an ambiguous send keeps its ownerBacking and waits for proven ownerExited or unproven fault.
      if (!this.ownerBackings.has(key)) {
        const onSettled = this.imageSettledHooks.get(key)
        if (onSettled) {
          this.imageSettledHooks.delete(key)
          onSettled(true)
        }
      }
      throw error
    }
    // Only page-held images (`embedder` and `command`) keep their attachment & kick ports on the page;
    // a launched guest transfers both ports to its Worker and is never patched here.
    if (holder !== ImageHolder.GUEST && this.joins.has(key)) {
      this.trackPageAttachmentPort(key, attachments.port2)
      this.pageKickPorts.set(key, kickChannel.port2)
    } else if (holder !== ImageHolder.GUEST) {
      attachments.port2.close()
      kickChannel.port2.close()
    }
    if (holder === ImageHolder.COMMAND) this.liveCommands.add(key)
    return {
      key,
      channel: {
        lane: area.lane,
        body: area.body,
        doorbell: this.doorbell,
        fault: this.fault,
        attachments: attachments.port2,
        kick: kickChannel.port2,
      },
    }
  }

  /**
   * The drain before image `key`'s Worker is terminated. A fenced image, one whose outcome is
   * published or whose admission closed, can no longer have a request admitted, so what it
   * counted is waited for within `ATTACHMENT_DRAIN_MS`; an unfenced one gets no extra time.
   */
  imageDrain(key: number, fenced: () => boolean): StopDrain {
    return {
      drain: () => this.joins.drain(key, fenced() ? ATTACHMENT_DRAIN_MS : 0),
      terminated: () => this.joins.terminated(key),
    }
  }

  /** The image's Worker stop settled, so its attachment join can close once the owner settles. */
  imageStopSettled(key: number): void {
    this.joins.stopSettled(key)
  }

  /** Notify the owner that a guest image's execution has positively stopped (idempotent per key). */
  notifyImageStopped(key: number): void {
    const identity = this.imageIdentities.get(key)
    if (!identity) return
    this.imageIdentities.delete(key)
    this.postQuietly({ type: OwnerControlType.IMAGE_STOPPED, ...identity, key })
  }

  /** Notify the owner that an unlaunched or rolled-back `(pid, generation)` will never run. */
  notifyMemberStopped(root: number, logicalPid: number, pid: number, generation: number): void {
    this.postQuietly({ type: OwnerControlType.IMAGE_STOPPED, root, logicalPid, pid, generation })
  }

  /** Confirm a safely exited process serialized on ProcessOwner (`SIGCHLD` + zero-window auto-reap). */
  confirmProcess(
    root: number,
    slot: number,
    pid: number,
    retire = false,
  ): Promise<{ readonly pid: number; readonly job: number; readonly autoReaped: boolean }> {
    return this.requestControl(this.pendingConfirms, root, (id) => ({
      type: OwnerControlType.CONFIRM_PROCESS,
      id,
      root,
      slot,
      pid,
      ...(retire ? { retire: true } : {}),
    }))
  }

  /**
   * Record the guest's exit proof independently of the owner's drop. An unproven guest exit keeps
   * the charge until collection even after the owner has dropped the lane.
   */
  imageStopped(key: number, unmapped: boolean): void {
    this.joins.stopSettled(key)
    if (unmapped) this.notifyImageStopped(key)
    const entry = this.guestLanes.get(key)
    if (!entry) return
    entry.guest = unmapped ? "unmapped" : "unproven"
    this.settleLane(key)
  }

  private settleLane(key: number): void {
    const entry = this.guestLanes.get(key)
    if (!entry || this.ownerBackings.has(key) || entry.guest === "running" || this.lanes.has(key))
      return
    this.guestLanes.delete(key)
    if (entry.guest === "unmapped") this.releaseArea(entry.area)
  }

  /**
   * Retire image `key`. Returns the owner's acknowledgement when the owner Worker was asked,
   * undefined when this owner can no longer reach the image (see `retireAcks`).
   */
  retireImage(key: number): Promise<void> | undefined {
    this.liveCommands.delete(key)
    this.closePageAttachmentPorts(key)
    this.rejectHostWaiters(new ProcessError(ProcessErrno.SRCH, "command image has retired"), key)
    const unsent = this.dropQueuedImage(key)
    // A page-held image has no Worker: its retirement is its stop. A launched one waits for
    // its real stop, reported through `imageStopped`.
    if (!this.guestLanes.has(key)) this.joins.stopSettled(key)
    this.settleImageArea(key)
    if (unsent || this.faulted || this.disposed || !this.ownerBackings.has(key)) return undefined
    const pending = this.retireAcks.get(key)
    if (pending) return pending.promise
    const ack = Promise.withResolvers<void>()
    this.retireAcks.set(key, ack)
    this.post({ type: OwnerControlType.RETIRE_IMAGE, key })
    return ack.promise
  }

  private acknowledgeRetire(key: number): void {
    this.retireAcks.get(key)?.resolve()
    this.retireAcks.delete(key)
  }

  /** This owner can no longer reach any image: every pending retirement is acknowledged. */
  private releaseRetireAcks(): void {
    for (const ack of this.retireAcks.values()) ack.resolve()
    this.retireAcks.clear()
  }

  /** Remove an unsent image registration (and any queued notices for it) and settle it locally. */
  private dropQueuedImage(key: number): boolean {
    const queued = this.queued.some(
      ({ message }) => isImageRegistration(message) && message.key === key,
    )
    if (!queued) return false
    this.queued = this.queued.filter(({ message, transfer }) => {
      if (!namesImage(message, key)) return true
      this.dropUnsent(message, transfer)
      return false
    })
    return true
  }

  private dropQueuedRoot(root: number): void {
    const droppedImages = new Set<number>()
    this.queued = this.queued.filter(({ message, transfer }) => {
      if (message.type === OwnerControlType.IMAGE && message.root === root)
        droppedImages.add(message.key)
      if (!namesRoot(message, root) && !namesAnyImage(message, droppedImages)) return true
      this.dropUnsent(message, transfer)
      return false
    })
  }

  private settleRelease(key: number, dropped: boolean): void {
    this.releasing.get(key)?.resolve(dropped)
    this.releasing.delete(key)
  }

  private dropBacking(key: number | string | symbol): void {
    this.ownerBackings.delete(key)
    if (!this.ownerBackings.size) stoppingBackings.delete(this.ownerBackings)
  }

  private dropImageBacking(key: number): void {
    this.dropBacking(key)
    this.joins.ownerSettled(key)
    this.settleImageArea(key)
    const onSettled = this.imageSettledHooks.get(key)
    if (onSettled) {
      this.imageSettledHooks.delete(key)
      onSettled(true)
    }
  }

  private settleImageArea(key: number): void {
    this.settleLane(key)
    this.releaseCommandArea(key)
  }

  /**
   * A page host spawn on image `key`'s lane. It rejects synchronously, before anything can join
   * it, on an owner fault, disposal, or the image's retirement; the caller keeps its source
   * descriptors open until it settles.
   */
  hostSpawn(key: number, spawn: () => Promise<number>): Promise<number> {
    if (this.faulted) return Promise.reject(this.faulted)
    if (this.disposed) return Promise.reject(new ProcessError(29, "process owner is disposed"))
    // The owner no longer scans a retired image's lane: a publication there would never end.
    if (!this.liveCommands.has(key))
      return Promise.reject(new ProcessError(ProcessErrno.SRCH, "command image has retired"))
    try {
      this.start()
    } catch (error) {
      return Promise.reject(error)
    }
    const stopped = Promise.withResolvers<number>()
    const waiters = this.hostWaiters.get(key) ?? new Set<(error: unknown) => void>()
    this.hostWaiters.set(key, waiters)
    waiters.add(stopped.reject)
    const settled = () => {
      waiters.delete(stopped.reject)
      if (!waiters.size && this.hostWaiters.get(key) === waiters) this.hostWaiters.delete(key)
    }
    let running: Promise<number>
    try {
      running = spawn()
    } catch (error) {
      running = Promise.reject(error)
    }
    const result = Promise.race([running, stopped.promise])
    void result.then(settled, settled)
    return result
  }

  private closePageAttachmentPorts(key?: number): void {
    const keys = key === undefined ? Array.from(this.pageAttachmentPorts.keys()) : [key]
    for (const each of keys) {
      this.pageAttachmentPorts.get(each)?.close()
      this.pageAttachmentPorts.delete(each)
    }
    const kickKeys = key === undefined ? Array.from(this.pageKickPorts.keys()) : [key]
    for (const each of kickKeys) {
      this.pageKickPorts.get(each)?.close()
      this.pageKickPorts.delete(each)
    }
  }

  private rejectHostWaiters(error: unknown, key?: number): void {
    const keys = key === undefined ? Array.from(this.hostWaiters.keys()) : [key]
    for (const each of keys) {
      const waiters = Array.from(this.hostWaiters.get(each) ?? [])
      this.hostWaiters.delete(each)
      for (const reject of waiters) reject(error)
    }
  }

  private rejectInternalRequests(error: unknown): void {
    const execs = Array.from(this.pendingExecTurns.values())
    this.pendingExecTurns.clear()
    for (const pending of execs) pending.reject(error)
    const confirms = Array.from(this.pendingConfirms.values())
    this.pendingConfirms.clear()
    for (const pending of confirms) pending.reject(error)
    const signals = Array.from(this.pendingSignalRequests.values())
    this.pendingSignalRequests.clear()
    for (const pending of signals) pending.reject(error)
    const ttys = Array.from(this.pendingTtyRetains.values())
    this.pendingTtyRetains.clear()
    for (const pending of ttys) pending.reject(error)
    const hostTtys = Array.from(this.pendingHostTty.values())
    this.pendingHostTty.clear()
    for (const pending of hostTtys) pending.reject(error)
  }

  /** The page's own termination of the owner is a fault like any other. */
  terminate(reason: unknown = new ProcessOwnerFault("process owner was terminated")): void {
    this.enterFault(reason)
  }

  /** Runtime disposal: stop the Worker without reporting a fault. */
  dispose(): void {
    if (this.disposed) return this.retryStop()
    this.disposed = true
    this.dropQueued()
    this.tryStopWorker()
    this.releaseRetireAcks()
    const error = new ProcessError(29, "process owner is disposed")
    this.releaseJoins(error)
    this.rejectHostWaiters(error)
    this.rejectInternalRequests(error)
    this.closePageAttachmentPorts()
    // Seal the lane even if the stop threw. A fence the kernel does not acknowledge leaves the
    // lane to the kernel Worker's stop.
    void this.fenceAuthorityLane().catch(() => {})
  }

  /** True if root `key` was sent (or attempted) to the owner Worker and has not retired. */
  rootMayBeServed(key: number): boolean {
    return this.sentRoots.has(key)
  }

  /** True once no owner Worker was started or its exit has been proven. */
  get ownerStopped(): boolean {
    return this.worker === undefined
  }

  /**
   * Resolves once the owner Worker is proven exited (or never started). Rejects terminally if
   * exit proof is lost (`LifetimeAnchors` `onLost`, even while `disposed === true`) or if
   * `terminate()` succeeded with no armed exit-proof source.
   */
  get ownerExitProof(): Promise<void> {
    if (this.ownerStopped) return Promise.resolve()
    if (this.ownerExitLost) return Promise.reject(this.ownerExitLost.error)
    if (this.stopRequested && !this.hasExitProofSource) {
      const error = new ProcessOwnerFault("process owner exit is unproven")
      this.ownerExitLost = { error }
      return Promise.reject(error)
    }
    if (!this.ownerExitDeferred) {
      this.ownerExitDeferred = Promise.withResolvers<void>()
      void this.ownerExitDeferred.promise.catch(() => {})
    }
    return this.ownerExitDeferred.promise
  }

  /** True once no authority lane was opened, or the kernel acknowledged its fence or stopped. */
  get kernelFenced(): boolean {
    return this.kernelDone || !this.options.kernel || this.kernelLane === undefined
  }

  /**
   * Seal the authority lane in the kernel once the owner is stopping, even when its terminate
   * threw. At most once. Resolves `true` only on affirmative proof from the authority lane.
   */
  fenceAuthorityLane(): Promise<boolean> {
    const lane = this.kernelLane
    const kernel = this.options.kernel
    if (lane === undefined || !kernel) {
      this.kernelDone = true
      return Promise.resolve(true)
    }
    this.kernelFence ??= kernel.fence(lane).then((fenced) => {
      if (fenced) this.kernelDone = true
      return fenced || this.kernelDone
    })
    return this.kernelFence
  }

  /**
   * The owner no longer maps the authority lane, by its `kernel-released` or its proven exit:
   * drop its hold and tell the filesystem. At most once.
   */
  private releaseKernelLane(): void {
    if (!this.ownerBackings.has(KERNEL_LANE)) return
    this.dropBacking(KERNEL_LANE)
    if (this.kernelLane !== undefined) this.options.kernel?.release(this.kernelLane)
  }

  get stopFailure() {
    return this.terminationFailure
  }

  retryStop(): void {
    if (this.terminationFailure) this.tryStopWorker()
  }

  private tryStopWorker(): void {
    const worker = this.worker
    if (!worker || this.stopping || this.stopRequested) return
    this.stopping = true
    if (this.exitWatch?.ready === false) {
      this.exitWatch.lifetime.release()
      this.exitWatch = undefined
    }
    if (this.ownerBackings.size) stoppingBackings.add(this.ownerBackings)
    try {
      const stopped: unknown = worker.terminate()
      this.stopRequested = true
      this.terminationFailure = undefined
      this.exitWatch?.lifetime.expectExit(stopped)
      if (this.worker && !this.hasExitProofSource) {
        const error = new ProcessOwnerFault("process owner exit is unproven")
        this.ownerExitLost ??= { error }
        this.ownerExitDeferred?.reject(error)
        this.settleAllImageHooks(false)
      }
    } catch (error) {
      this.terminationFailure = { error }
      this.options.reportStopFailure?.(error)
      return
    } finally {
      this.stopping = false
    }
  }

  private ownerExitProofLost(worker: Worker): void {
    if (this.worker !== worker) return
    const error = new ProcessOwnerFault("process owner exit is unproven")
    this.ownerExitLost ??= { error }
    this.ownerExitDeferred?.reject(error)
    this.settleAllImageHooks(false)
    this.enterFault(error)
  }

  private settleAllImageHooks(proven: boolean): void {
    const settledHooks = Array.from(this.imageSettledHooks.values())
    this.imageSettledHooks.clear()
    for (const onSettled of settledHooks) onSettled(proven)
  }

  private ownerExited(worker: Worker): void {
    if (this.worker !== worker) return
    this.worker = undefined
    this.hasExitProofSource = false
    this.exitWatch?.lifetime.release()
    this.exitWatch = undefined
    this.terminationFailure = undefined
    this.ownerExitDeferred?.resolve()
    this.releaseKernelLane()
    this.enterFault(new ProcessOwnerFault("process owner Worker exited"))
    this.ownerBackings.clear()
    this.ownerPipes.clear()
    stoppingBackings.delete(this.ownerBackings)
    for (const release of this.releasing.values()) release.resolve(true)
    this.releasing.clear()
    for (const key of this.guestLanes.keys()) this.settleLane(key)
    this.liveCommands.clear()
    for (const key of this.commandAreas.keys()) this.releaseCommandArea(key)
    this.settleAllImageHooks(true)
    this.options.ownerStopped?.()
  }

  private image(
    key: number,
    root: number,
    transport: WorkerProcessTransport,
    filesystem: VfsIdentity,
  ): Omit<Extract<OwnerControlMessage, { type: typeof OwnerControlType.IMAGE }>, "lane" | "body"> {
    const ttyTransfers: number[] = []
    for (const resource of transport.resources) {
      if (isWorkerTtyDescriptorToken(resource) && resource.transferId !== undefined)
        ttyTransfers.push(resource.transferId)
    }
    return {
      type: OwnerControlType.IMAGE,
      key,
      root,
      directory: transport.directory,
      slot: transport.slot,
      pid: transport.pid,
      generation: transport.generation,
      contextKey: filesystem.contextKey,
      vfsLaneId: filesystem.laneId,
      caller: filesystem.caller,
      ...(transport.cgroup === undefined ? {} : { cgroup: transport.cgroup }),
      ...(transport.hostPrograms === undefined ? {} : { hostPrograms: transport.hostPrograms }),
      ...(transport.commandTransfer ? { commandTransfer: transport.commandTransfer } : {}),
      ...(ttyTransfers.length ? { ttyTransfers } : {}),
    }
  }

  private releasePageSent(key: number): void {
    const sent = this.pageSent.get(key)
    if (!sent) return
    this.pageSent.delete(key)
    sent.released = true
    sent.attachments.clear()
    sent.pipes.clear()
  }
  /** No join outlives the owner, and nothing the joins read keeps an image's lane mapped. */
  private releaseJoins(error: unknown): void {
    this.joins.releaseAll(error)
    for (const key of Array.from(this.pageSent.keys())) this.releasePageSent(key)
    this.lanes.clear()
  }

  /**
   * Installed only for page-held images (`embedder` and `command`); launched guests transfer
   * their attachment port to their Worker. A page-held attachment port clones page-charged
   * shared buffers on the way to the join: record the originals of each attachment and pipe
   * notice the port actually sent, so the join can alias each clone to the charge it shares.
   * A post that throws sent nothing and records nothing.
   */
  private trackPageAttachmentPort(key: number, port: MessagePort): void {
    this.pageAttachmentPorts.set(key, port)
    const send = nativePortPost ?? port.postMessage
    const sent: PageSent = {
      attachments: new Map(),
      pipes: new Map(),
      pipesPosted: 0,
      released: false,
    }
    this.pageSent.set(key, sent)
    // Close only over `send`, `port`, and `sent` so a retained sender never pins the owner host.
    port.postMessage = (message: AttachmentPortMessage, ...args: unknown[]) => {
      Reflect.apply(send, port, Array.of<unknown>(message).concat(args))
      if (sent.released) return
      if (message?.type === AttachmentPortType.PIPE)
        record(sent.pipes, ++sent.pipesPosted, message.handle)
      if (message?.type === AttachmentPortType.ATTACH && Number.isSafeInteger(message.id))
        record(sent.attachments, message.id, message.attachment)
    }
  }

  /**
   * Carry a launch attachment's page-charged backing onto `transport`, so the child's image
   * registration and its descendants keep the charge alive while they can still map it.
   */
  retainAttachmentBacking(transport: object, attachment: SpawnAttachment | undefined): void {
    if (!attachment) return
    const aliases = this.attachmentAliases.get(attachment) ?? []
    if (!aliases.length) return
    const existing = this.launchBackings.get(transport)
    this.launchBackings.set(transport, {
      aliases,
      ...(existing ? { inherited: existing } : {}),
    })
  }

  private alias(
    sent: Map<number, SharedArrayBuffer[]> | undefined,
    index: number,
    received: unknown,
  ): SharedArrayBuffer[] {
    const originals = sent?.get(index)
    if (!originals) return []
    sent!.delete(index)
    const aliases = Array.from(sharedSpawnBacking(received))
    const retained: SharedArrayBuffer[] = []
    for (let at = 0; at < originals.length; at++) {
      const alias = aliases[at]
      if (alias && this.options.retainAlias?.(originals[at]!, alias)) retained.push(alias)
    }
    return retained
  }

  private post(
    message: OwnerControlMessage,
    transfer: Transferable[] = [],
    inherited?: LaunchedBacking,
  ): void {
    if (this.faulted) throw this.faulted
    if (this.disposed) throw new ProcessError(29, "process owner is disposed")
    if (message.type === OwnerControlType.ROOT)
      this.ownerBackings.set(message.key, { registration: message })
    if (message.type === OwnerControlType.PIPE_REGISTER)
      this.holdOwnerPipe(message.root, message.pipe)
    if (message.type === OwnerControlType.IMAGE) {
      const root = this.ownerBackings.get(message.root)
      if (!root || !("registration" in root))
        throw new ProcessError(ProcessErrno.SRCH, "process owner root is retired")
      this.ownerBackings.set(message.key, {
        registration: message,
        root,
        ...(inherited ? { inherited } : {}),
      })
    }
    // A thread image is held under its process's root, as its main image is: its retirement
    // reaches the owner, which answers or drops the spawn the image bound.
    if (message.type === OwnerControlType.ADMIT_THREAD) {
      const main = this.ownerBackings.get(message.mainImage)
      if (!main || !("registration" in main))
        throw new ProcessError(ProcessErrno.SRCH, "thread's main image is retired")
      this.ownerBackings.set(message.key, { registration: message, root: main.root })
    }
    if (this.worker && this.exitWatch?.ready !== false) this.send(this.worker, message, transfer)
    else this.queued.push({ message, transfer })
  }

  private send(worker: Worker, message: OwnerControlMessage, transfer: Transferable[]): void {
    if (message.type === OwnerControlType.ROOT) this.sentRoots.add(message.key)
    let send: Worker["postMessage"] | undefined
    try {
      send = worker.postMessage
      Reflect.apply(send, worker, [message, transfer])
    } catch (error) {
      if (!send || postSendsOrThrows(send)) this.dropUnsent(message, transfer)
      else this.enterFault(new ProcessOwnerFault(`process owner send failed: ${String(error)}`))
      throw this.faulted ?? error
    }
  }

  private dropUnsent(message: OwnerControlMessage, transfer: readonly Transferable[]): void {
    if (message.type === OwnerControlType.ROOT) {
      this.sentRoots.delete(message.key)
      this.dropBacking(message.key)
      this.dropRootPipes(message.key)
      this.settleRelease(message.key, true)
    }
    if (isImageRegistration(message)) {
      this.imageIdentities.delete(message.key)
      this.dropImageBacking(message.key)
    }
    if (message.type === OwnerControlType.PIPE_REGISTER)
      this.dropOwnerPipe(message.root, message.pipe.id)
    if (message.type === OwnerControlType.EXEC_COMMIT || message.type === OwnerControlType.EXEC_SEAL) {
      const pending = this.pendingExecTurns.get(message.id)
      this.pendingExecTurns.delete(message.id)
      pending?.reject(new ProcessError(ProcessErrno.SRCH, `${message.type} was not sent`))
    }
    if (message.type === OwnerControlType.CONFIRM_PROCESS) {
      const pending = this.pendingConfirms.get(message.id)
      this.pendingConfirms.delete(message.id)
      pending?.reject(new ProcessError(ProcessErrno.SRCH, "confirm-process was not sent"))
    }
    if (
      message.type === OwnerControlType.SIGNAL_PID ||
      message.type === OwnerControlType.SIGNAL_JOB ||
      message.type === OwnerControlType.SIGNAL_TARGETS
    ) {
      const pending = this.pendingSignalRequests.get(message.id)
      this.pendingSignalRequests.delete(message.id)
      pending?.reject(new ProcessError(ProcessErrno.SRCH, "signal request was not sent"))
    }
    if (message.type === OwnerControlType.TTY_RETAIN_TRANSFER) {
      const pending = this.pendingTtyRetains.get(message.id)
      this.pendingTtyRetains.delete(message.id)
      pending?.reject(new ProcessError(ProcessErrno.SRCH, "tty transfer request was not sent"))
    }
    if (
      message.type === OwnerControlType.HOST_TTY_OPEN ||
      message.type === OwnerControlType.HOST_TTY_WRITE ||
      message.type === OwnerControlType.HOST_TTY_READ
    ) {
      const pending = this.pendingHostTty.get(message.id)
      this.pendingHostTty.delete(message.id)
      pending?.reject(new ProcessError(ProcessErrno.SRCH, "host tty request was not sent"))
    }
    // An owner that never received its lane never mapped it.
    if (message.type === OwnerControlType.KERNEL) this.releaseKernelLane()
    for (const item of transfer) if (item instanceof MessagePort) item.close()
  }

  private dropQueued(): void {
    for (const { message, transfer } of this.queued) this.dropUnsent(message, transfer)
    this.queued = []
  }

  private start(): void {
    if (this.worker || this.faulted || this.disposed) return
    let worker: Worker
    try {
      worker = createModuleWorker(
        serviceWorkerSource(RuntimeService.ProcessOwner, this.options.worker),
      )
    } catch (error) {
      this.failStartup(error)
    }
    this.worker = worker
    worker.onmessage = (event: MessageEvent) => this.message(event.data as OwnerPageMessage)
    worker.onerror = (event: ErrorEvent) => {
      event.preventDefault?.()
      this.enterFault(new ProcessOwnerFault(`process owner failed: ${event.message}`))
    }
    // Bun's native close event is dispatched after its Worker realm is destroyed.
    if (bunWorkers && typeof worker.addEventListener === "function") {
      this.hasExitProofSource = true
      worker.addEventListener("close", (event) => {
        if (event.isTrusted) this.ownerExited(worker)
      })
    }
    const locks = this.options.lifetimeLocks ?? (bunWorkers ? undefined : lifetimeLocks())
    if (locks) {
      const lifetime = new LifetimeAnchors(locks, "waffle-process-owner")
      this.exitWatch = { lifetime, ready: false }
      try {
        this.send(worker, { type: WorkerLifetimeType.HOLD, arm: lifetime.arm }, [])
      } catch (error) {
        this.failStartup(error)
      }
      return
    }
    this.flush(worker)
  }

  private flush(worker: Worker): void {
    try {
      // The doorbell precedes every image: the owner scans each image as it registers.
      // Keep unattempted messages in `this.queued` so an ambiguous send's `enterFault()` drops the
      // untouched suffix as provably unsent before `tryStopWorker()` settles attempted hooks unproven.
      this.send(worker, { type: OwnerControlType.DOORBELL, doorbell: this.doorbell }, [])
      if (this.options.kernel) this.openKernel(worker, this.options.kernel)
      while (this.queued.length) {
        const next = this.queued.shift()!
        this.send(worker, next.message, next.transfer)
      }
    } catch (error) {
      this.dropQueued()
      this.failStartup(error)
    }
  }

  private armExitWatch({ name, client }: WorkerLifetimeReply): void {
    const worker = this.worker
    const watch = this.exitWatch
    if (!worker || !watch || watch.lifetime.arm.exit !== name || watch.ready) return
    if (!client) {
      this.enterFault(new ProcessOwnerFault("process owner could not hold its lifetime anchors"))
      return
    }
    watch.ready = true
    this.hasExitProofSource = true
    watch.lifetime.identify(client)
    watch.lifetime.awaitExit(
      () => this.ownerExited(worker),
      () => this.ownerExitProofLost(worker),
      false,
    )
    if (this.disposed || this.faulted) return
    try {
      this.flush(worker)
    } catch {
      // The flush has already faulted and rejected all pending requests.
    }
  }

  private failStartup(error: unknown): never {
    this.enterFault(new ProcessOwnerFault(`process owner failed to start: ${String(error)}`))
    throw this.faulted
  }

  /**
   * The lane goes to the owner before the kernel admits it: a request the owner publishes
   * meanwhile is served once the lane attaches, and a loss wakes it either way. Its hold keeps
   * the page's wrapper, and so its charge, until the owner is proven to have let go.
   */
  private openKernel(worker: Worker, kernel: NonNullable<ProcessOwnerHostOptions["kernel"]>): void {
    // A kernel already stopped reports so inside `open`: the proof follows the lane message.
    const opening = { done: false, stopped: false }
    const lane = kernel.open(() => {
      this.kernelDone = true
      if (opening.done) this.kernelStopped()
      else opening.stopped = true
    })
    this.kernelLane = lane.laneId
    this.ownerBackings.set(KERNEL_LANE, { buffers: [lane.sab] })
    opening.done = true
    this.send(
      worker,
      { type: OwnerControlType.KERNEL, lane: lane.sab, epoch: lane.ownerEpoch, port: lane.port },
      [lane.port],
    )
    if (opening.stopped) this.kernelStopped()
    // A stop proof that could not be sent faulted the owner: register nothing more.
    if (this.faulted) throw this.faulted
  }

  /**
   * No record the lane cloned can still be live: the owner may settle the exits it holds. It
   * waits on this, so a send that fails is an owner fault.
   */
  private kernelStopped(): void {
    this.kernelDone = true
    if (!this.faulted && !this.disposed && this.worker) {
      try {
        this.send(this.worker, { type: OwnerControlType.KERNEL_STOPPED }, [])
      } catch (error) {
        this.enterFault(
          new ProcessOwnerFault(`process owner kernel message failed: ${String(error)}`),
        )
      }
    }
    this.options.kernelStopped?.()
  }

  private message(message: OwnerPageMessage): void {
    switch (message.type) {
      case WorkerLifetimeType.REPORT:
        this.armExitWatch(message)
        return
      case OwnerPageType.PIPE_RETIRED:
        this.dropOwnerPipe(message.root, message.id)
        return
      case OwnerPageType.ROOT_RETIRED:
        this.sentRoots.delete(message.key)
        this.dropBacking(message.key)
        this.dropRootPipes(message.key)
        this.settleRelease(message.key, true)
        return
      case OwnerPageType.KERNEL_RELEASED:
        // After the kernel's stop the owner dropped its view: it can no longer map the lane. A
        // valid release holds even when it races a failed stop.
        this.releaseKernelLane()
        return
      case OwnerPageType.REFUSED:
        this.joins.refused(message.key, message.id)
        this.options.onRefused?.(message.key, message.id)
        return
      case OwnerPageType.FORK_DISPOSED:
        this.options.onForkDisposed?.(message.key, message.pid)
        return
      case OwnerPageType.IMAGE_SETTLED:
        this.acknowledgeRetire(message.key)
        this.dropImageBacking(message.key)
        this.options.onImageSettled?.(message.key)
        return
      case OwnerPageType.LAUNCH:
        if (this.faulted || this.disposed) return
        if (message.payload.kind === "spawn") this.retainInheritedBacking(message.payload)
        this.options.launch(message.payload)
        return
      case OwnerPageType.THREAD_LAUNCH:
        if (this.faulted || this.disposed) return
        if (this.options.launchThread) this.options.launchThread(message.payload)
        else this.threadFailed(message.payload.ticket)
        return
      case OwnerPageType.FAULT:
        if (this.faulted || this.disposed) return
        this.enterFault(new ProcessOwnerFault(`process owner faulted: ${message.message}`))
        return
      case OwnerPageType.EXEC_SEALED:
      case OwnerPageType.EXEC_COMMITTED:
        this.settleExecTurn(message)
        return
      case OwnerPageType.PROCESS_CONFIRMED:
        this.settleConfirm(message)
        return
      case OwnerPageType.SIGNAL_RESULT:
        this.settleSignalResult(message)
        return
      case OwnerPageType.SIGNAL_NOTICE:
        this.handleSignalNotice(message)
        return
      case OwnerPageType.TTY_TRANSFER_RETAINED:
        this.settleTtyTransferRetain(message)
        return
      case OwnerPageType.FENCE_FORK_CONTEXT:
        void this.handleForkPageControl(message.id, OwnerControlType.FORK_CONTEXT_FENCED, () =>
          this.options.fenceForkContext?.(message.imageKey),
        )
        return
      case OwnerPageType.RESUME_FORK_CONTEXT:
        void this.handleForkPageControl(message.id, OwnerControlType.FORK_CONTEXT_RESUMED, () =>
          this.options.resumeForkContext?.(message.imageKey, message.target),
        )
        return
      case OwnerPageType.HOST_TTY_OPENED:
      case OwnerPageType.HOST_TTY_WRITTEN:
      case OwnerPageType.HOST_TTY_READ_REPLY:
        this.settleHostTty(message)
        return
    }
  }

  private async handleForkPageControl(
    id: number,
    replyType:
      | typeof OwnerControlType.FORK_CONTEXT_FENCED
      | typeof OwnerControlType.FORK_CONTEXT_RESUMED,
    run: () => Promise<void> | void,
  ): Promise<void> {
    if (this.faulted || this.disposed) return
    let ok = true
    let errno: number | undefined
    try {
      await run()
    } catch (error) {
      ok = false
      errno = error instanceof ProcessError ? error.errno : WASI_EIO
      this.options.report(error)
    }
    if (this.faulted || this.disposed) return
    this.postQuietly(
      ok
        ? { type: replyType, id, ok: true }
        : { type: replyType, id, ok: false, errno: errno ?? WASI_EIO },
    )
  }

  private settleHostTty(
    message: Extract<
      OwnerPageMessage,
      {
        type:
          | typeof OwnerPageType.HOST_TTY_OPENED
          | typeof OwnerPageType.HOST_TTY_WRITTEN
          | typeof OwnerPageType.HOST_TTY_READ_REPLY
      }
    >,
  ): void {
    const pending = this.pendingHostTty.get(message.id)
    if (!pending) return
    this.pendingHostTty.delete(message.id)
    if (!message.ok) {
      pending.reject(new ProcessError(message.errno ?? 29, "host tty request failed"))
      return
    }
    if (message.type === OwnerPageType.HOST_TTY_OPENED) {
      pending.resolve({
        slot: message.slot!,
        generation: message.generation!,
        endpointId: message.endpointId!,
      })
      return
    }
    if (message.type === OwnerPageType.HOST_TTY_WRITTEN) {
      pending.resolve(message.consumed)
      return
    }
    pending.resolve({
      bytes: message.bytes ?? new Uint8Array(0),
      eof: message.eof === true,
    })
  }

  private settleTtyTransferRetain(
    message: Extract<OwnerPageMessage, { type: typeof OwnerPageType.TTY_TRANSFER_RETAINED }>,
  ): void {
    const pending = this.pendingTtyRetains.get(message.id)
    if (!pending) return
    this.pendingTtyRetains.delete(message.id)
    if (message.ok && message.transfer) pending.resolve(message.transfer)
    else pending.reject(new ProcessError(message.errno ?? ProcessErrno.BADF, "tty retain failed"))
  }

  private settleConfirm(
    message: Extract<OwnerPageMessage, { type: typeof OwnerPageType.PROCESS_CONFIRMED }>,
  ): void {
    const pending = this.pendingConfirms.get(message.id)
    if (!pending) return
    this.pendingConfirms.delete(message.id)
    const autoReaped = isLiteralTrue(message.autoReaped)
    pending.resolve({ pid: message.pid, job: message.job, autoReaped })
  }

  private settleExecTurn(
    message: Extract<OwnerPageMessage, { type: typeof OwnerPageType.EXEC_COMMITTED | typeof OwnerPageType.EXEC_SEALED }>,
  ): void {
    const pending = this.pendingExecTurns.get(message.id)
    if (!pending) return
    this.pendingExecTurns.delete(message.id)
    if (isLiteralTrue(message.ok)) pending.resolve(message.type === OwnerPageType.EXEC_COMMITTED ? message.fatal : 0)
    else pending.reject(new ProcessError(message.errno ?? ProcessErrno.SRCH, `${message.type} failed`))
  }

  private settleSignalResult(
    message: Extract<OwnerPageMessage, { type: typeof OwnerPageType.SIGNAL_RESULT }>,
  ): void {
    const pending = this.pendingSignalRequests.get(message.id)
    if (!pending) return
    this.pendingSignalRequests.delete(message.id)
    if (isLiteralTrue(message.ok)) {
      pending.resolve({
        found: isLiteralTrue(message.found),
        delivered: isLiteralTrue(message.delivered),
        pids: message.pids,
        fatalPids: message.fatalPids,
      })
      return
    }
    pending.reject(new ProcessError(message.errno ?? ProcessErrno.INVAL, "signal delivery failed"))
  }

  private handleSignalNotice(
    message: Extract<OwnerPageMessage, { type: typeof OwnerPageType.SIGNAL_NOTICE }>,
  ): void {
    if (this.faulted || this.disposed) return
    let ok = true
    let errno: number | undefined
    try {
      this.options.signalNotice?.({
        root: message.root,
        pids: message.pids,
        fatalPids: message.fatalPids,
        signal: message.signal,
      })
    } catch (error) {
      ok = false
      errno = error instanceof ProcessError ? error.errno : WASI_EIO
      this.options.report(error)
    }
    if (message.ack === undefined || this.faulted || this.disposed) return
    this.postQuietly(
      ok
        ? { type: OwnerControlType.SIGNAL_ACK, id: message.ack, ok: true }
        : {
            type: OwnerControlType.SIGNAL_ACK,
            id: message.ack,
            ok: false,
            errno: errno ?? WASI_EIO,
          },
    )
  }

  private retainInheritedBacking(payload: OwnerSpawnLaunchPayload): void {
    const sourceImage = this.ownerBackings.get(payload.sourceImage)
    // A child launched with page-charged attachment backing passes that hold on to its
    // descendants, and its image registration keeps it until all of its owner turns finish.
    const inherited =
      sourceImage && "registration" in sourceImage ? sourceImage.inherited : undefined
    if (inherited) this.launchBackings.set(payload.transport, inherited)
  }

  /** A command image's area, once retired (or the owner exited) and neither side still maps it. */
  private releaseCommandArea(key: number): void {
    const area = this.commandAreas.get(key)
    if (!area || this.ownerBackings.has(key) || this.liveCommands.has(key) || this.lanes.has(key))
      return
    this.commandAreas.delete(key)
    this.releaseArea(area)
  }

  private enterFault(error: unknown): void {
    if (this.faulted || this.disposed) return
    this.faulted = error
    this.releaseRetireAcks()
    const directories = new Set<SharedArrayBuffer>()
    const parks = new Set<SharedArrayBuffer>()
    for (const held of this.ownerBackings.values()) {
      if (!("registration" in held)) continue
      const { registration } = held
      if (
        registration.type === OwnerControlType.ROOT ||
        registration.type === OwnerControlType.IMAGE
      )
        directories.add(registration.directory)
      if (isImageRegistration(registration) && registration.parkLane)
        parks.add(registration.parkLane)
    }
    this.dropQueued()
    this.tryStopWorker()
    // Step 1 of the receipt fence: no join may hold a receipt, a port or a SAB past the fault.
    this.releaseJoins(error)
    markOwnerFaulted(this.fault)
    // Every guest waiting on a lane or per-Worker park word rechecks the fault word now.
    for (const directory of directories) wakeDirectory(directory)
    for (const park of parks) {
      const view = new Int32Array(park, 0, 1)
      Atomics.add(view, 0, 1)
      Atomics.notify(view, 0)
    }
    // Fail every internal owner request at once, before any teardown can join a command or handle.
    this.rejectHostWaiters(error)
    this.rejectInternalRequests(error)
    this.closePageAttachmentPorts()
    const fence = this.fenceAuthorityLane()
    void fence.catch(() => {})
    this.options.fault(error, fence)
  }
}

/** A queued message that belongs to `root`, one of its images, or one of its pipes. */
function namesRoot(message: OwnerControlMessage, root: number): boolean {
  const { type } = message
  if (type === OwnerControlType.ROOT) return message.key === root
  const image = type === OwnerControlType.IMAGE || type === OwnerControlType.EXEC_COMMIT || type === OwnerControlType.EXEC_SEAL
  const pipe = type === OwnerControlType.PIPE_REGISTER || type === OwnerControlType.PIPE_RETIRE
  const signal =
    type === OwnerControlType.SIGNAL_PID ||
    type === OwnerControlType.SIGNAL_JOB ||
    type === OwnerControlType.SIGNAL_TARGETS
  const tty =
    type === OwnerControlType.TTY_RETAIN_TRANSFER ||
    type === OwnerControlType.TTY_RELEASE_TRANSFER ||
    type === OwnerControlType.TTY_SESSION_LEADER_EXIT ||
    type === OwnerControlType.TTY_PROCESS_EXIT
  return (image || pipe || signal || tty) && message.root === root
}

/** An image registration: a process image's, or a thread image's under its main image. */
function isImageRegistration(
  message: OwnerControlMessage,
): message is Extract<
  OwnerControlMessage,
  { readonly type: typeof OwnerControlType.IMAGE | typeof OwnerControlType.ADMIT_THREAD }
> {
  return message.type === OwnerControlType.IMAGE || message.type === OwnerControlType.ADMIT_THREAD
}

function namesImage(message: OwnerControlMessage, key: number): boolean {
  if (isImageRegistration(message) || message.type === OwnerControlType.RETIRE_IMAGE)
    return message.key === key
  return message.type === OwnerControlType.PIPE_NOTICE && message.image === key
}

function namesAnyImage(message: OwnerControlMessage, keys: ReadonlySet<number>): boolean {
  if (isImageRegistration(message) || message.type === OwnerControlType.RETIRE_IMAGE)
    return keys.has(message.key)
  return message.type === OwnerControlType.PIPE_NOTICE && keys.has(message.image)
}
