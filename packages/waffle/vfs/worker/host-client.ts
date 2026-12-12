import type { ExecSelection, ExecSnapshot } from "../kernel/exec-successor.js"
import { objectFreeze } from "../../proc/intrinsics/core.js"
import {
  bunWorkers,
  WorkerLifetimeType,
  type HoldWorkerLifetime,
  type WorkerLifetimeReply,
} from "../../core/worker-exit-lock.js"
import { LifetimeAnchors, lifetimeLocks } from "../../core/lifetime.js"
import { MessageChannelConstructor } from "../../proc/intrinsics/host.js"
import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js"
import type { LastRefDrop } from "../kernel/ofd.js"
import type { ImageRecord } from "../kernel/image-record.js"
import type { TaskBinding } from "../kernel/task-binding.js"
import type { PipeSharedHandle } from "../../proc/pipes.js"
import type {
  MountManager,
  MountSpec,
  OperationId,
  ReconcileResult,
  RootedFilesystem,
  RuntimeViewGrants,
} from "../public/types.js"
import { type CreatorLane, VfsOwnerLostError } from "../transport/lane-layout.js"
import type {
  BytePath,
  CallerContext,
  ContentVersion,
  ExecutableCwdContext,
  FileIdentity,
  MountInfo,
  PathStat,
  RootOptions,
  SyncResult,
  VolumeId,
} from "../types.js"
import {
  REPLY_SEND_FAILED,
  ReplySendError,
  UnsupportedFormatError,
  type AdmittedGuestLane,
  type Entry,
  type FileMatchResult,
  type HostAcquiredExecutableLease,
  type HostExecutableProbe,
  type HostFileIdentityRevision,
  type HostResolvedPath,
  type HostWatchNotification,
  type HostWriteFileResult,
  type InstalledSocketFd,
  isCursorEvent,
  isPipeRingEvent,
  isTerminalEvent,
  type KernelWorkerInitConfig,
  type KernelWorkerInitResult,
  type KernelWorkerNotification,
  KERNEL_EXITED,
  type KernelExitLockMessage,
  KernelRequestType,
  type KernelWorkerRequest,
  type KernelWorkerResponse,
  type PipeRingEvent,
  CursorEventType,
  type CursorEvent,
  PipeRingEventType,
  type PosixBoundSocketPath,
  type PosixSocketKey,
  type ProcessContextRef,
  RemoteMethod,
  RemoteValueKind,
  type RemoteObjectRef,
  type RemoteValue,
  type ReservedSocketSlot,
  type SocketInstallSpec,
} from "./protocol.js"
import { WatchBatchKind } from "../../core/watch-batch-kind.js"
import { postSendsOrThrows } from "../../core/worker-post.js"

type MountMutation = DistributiveOmit<
  Extract<
    KernelWorkerRequest,
    { type: typeof KernelRequestType.MOUNT_ADD | "mountBind" | "mountRemove" }
  >,
  "id"
>

/** A socket drop event with its number in the kernel's drop sequence (`SocketDropSequence`). */
export type SocketDropListener = (drop: LastRefDrop, sequence: number) => void

interface PendingRequest {
  readonly resolve: (value: unknown) => void
  readonly reject: (err: Error) => void
  readonly onPart: ((value: unknown) => void) | undefined
  /** Settles a request this client abandons unanswered; `reject` otherwise. */
  readonly abandon?: (err: Error) => void
}

/**
 * How the kernel answered an authority lane's admission. `refused`: it answered no, or never
 * got the request, so it holds nothing under the lane. `lost`: no answer can come, whatever the
 * kernel did with it.
 */
export const LaneAdmission = objectFreeze({
  admitted: "admitted",
  refused: "refused",
  lost: "lost",
} as const)
export type LaneAdmission = (typeof LaneAdmission)[keyof typeof LaneAdmission]

interface KernelExitWatch {
  readonly name: string
  readonly withdraw: AbortController
}

interface KernelLifetimeWatch {
  readonly anchors: LifetimeAnchors
  readonly ready: ReturnType<typeof Promise.withResolvers<void>>
  readonly exited: ReturnType<typeof Promise.withResolvers<void>>
}
class MountTableChangedError extends Error {
  constructor(readonly original: Error) {
    super(original.message)
  }
}

/** Keep private kernel controls out of structural caller configurations. */
function publicKernelConfig(
  config: KernelWorkerInitConfig,
  mounts: KernelWorkerInitConfig["mounts"],
): KernelWorkerInitConfig {
  return {
    mounts,
    devfsBootTimeNs: config.devfsBootTimeNs,
    onBusy: config.onBusy,
    reloadGraceMs: config.reloadGraceMs,
    tmpfsBytes: config.tmpfsBytes,
    memoryBytes: config.memoryBytes,
    releaseTimeoutMs: config.releaseTimeoutMs,
  }
}

/** Delivery state for the owning filesystem, including a possibly delivered wrapper post. */
export let kernelInitSent: (client: VfsWorkerHostClient | undefined) => boolean

/**
 * Page-side async client for `VfsKernelWorker` (never blocks UI thread, owns no FS tree).
 */
export class VfsWorkerHostClient {
  private readonly worker: Worker
  private readonly pending = new Map<number, PendingRequest>()
  /** Release requests whose handler is still deciding; each aborts once parked waits end. */
  private readonly releaseAnswers = new Set<AbortController>()
  private parkedWaitsEnded = false
  private readonly watchListeners = new Map<number, (event: HostWatchNotification) => void>()
  private readonly lastFdClosedListeners = new Set<SocketDropListener>()
  private readonly lastRefDropListeners = new Set<SocketDropListener>()
  private endpointServer: KernelEndpointServer | undefined
  /** Each pipe's last event still being served (`inPipeOrder`). */
  private readonly pipeEvents = new Map<string, Promise<void>>()
  private readonly watchWakeListeners = new Set<(laneId: number) => void>()
  /** Page proxies of kernel objects, mapped back to their kernel handle. */
  private readonly remoteHandles = new WeakMap<object, number>()
  private nextId = 1
  private disposed = false
  private initSent = false
  static {
    kernelInitSent = (client) => client?.initSent ?? false
  }
  private admission?: Promise<void>
  private stopping = false
  private fatal: Error | undefined
  /** The Worker is lost: not even its shutdown can be asked for. */
  private lost = false
  /** Fenced by its owner: only the shutdown request still reaches a Worker that may be live. */
  private fenced = false
  private mountTable: readonly MountInfo[] = []
  /** A caller-owned Worker's exit lock this page watches, and the withdrawal of its wait. */
  private exitWatch: KernelExitWatch | undefined
  /** An owned Worker's lifetime anchors: its identification gates `init`, and they prove exit. */
  private lifetimeWatch: KernelLifetimeWatch | undefined
  /** Called once when the kernel Worker is lost; the client is already fenced by then. */
  onFatal: ((error: Error) => void) | undefined
  /**
   * Observes the requests that wait on the kernel's answer: called with their count when one is
   * sent (`answered` false), and when the kernel answers any request or part, or every pending
   * request is rejected (`answered` true).
   */
  onKernelWait: ((awaiting: number, answered: boolean) => void) | undefined
  /**
   * Answers the kernel's release requests: `"release"` or `"decline"` for `workspace`. `ended`
   * aborts once the page asks the kernel to end its parked waits, which declines the request.
   */
  onReleaseRequest:
    | ((workspace: string, expiresAt: number, ended: AbortSignal) => Promise<"release" | "decline">)
    | undefined

  /** The lock manager that proves an owned Worker's exit; none for a caller-owned Worker. */
  private readonly ownedLocks: LockManager | undefined

  private constructor(
    worker: Worker,
    private readonly ownsWorker: boolean,
    locks: LockManager | undefined,
  ) {
    this.worker = worker
    this.ownedLocks = ownsWorker ? (locks ?? (bunWorkers ? undefined : lifetimeLocks())) : undefined
    this.worker.onmessage = (event: MessageEvent) => {
      const data = event.data as KernelWorkerResponse | KernelWorkerNotification
      if (typeof data === "object" && data !== null && "type" in data) {
        this.notify(data)
        return
      }
      const msg = data
      const entry = this.pending.get(msg.id)
      if (!entry) {
        if (msg.ok && isAcquiredLeaseResult(msg.result) && !this.disposed) {
          void this.releaseExecutableLease(msg.result.leaseId).catch(() => {})
        }
        return
      }
      if (msg.ok && msg.more) {
        this.onKernelWait?.(this.awaiting, true)
        entry.onPart?.(msg.result)
        return
      }
      this.pending.delete(msg.id)
      this.onKernelWait?.(this.awaiting, true)
      if (msg.ok) {
        entry.resolve(msg.result)
        return
      }
      const error = decodeWorkerError(msg)
      entry.reject(msg.mountTableChanged ? new MountTableChangedError(error) : error)
    }
    this.worker.onerror = (event: ErrorEvent) => {
      this.fail(new VfsOwnerLostError(event.message || "VFS Kernel Worker crashed"))
    }
    this.worker.onmessageerror = () => {
      this.fail(new VfsOwnerLostError("VFS Kernel Worker sent an unreadable message"))
    }
  }

  /** The terminal failure, once the kernel Worker or its storage worker is lost. */
  get failure(): Error | undefined {
    return this.fatal
  }

  /** Requests sent to the kernel that it has not answered yet. */
  get awaiting(): number {
    return this.pending.size
  }

  /** Whether a request made now reaches the kernel Worker, rather than being refused. */
  get accepting(): boolean {
    return !this.fatal && !this.disposed
  }

  /**
   * Terminal failure fence: reject every pending and every later request, end every watch,
   * and report the loss once. Idempotent.
   */
  fail(error: Error): void {
    if (this.lost) return
    this.lost = true
    this.fenced = false
    this.lifetimeWatch?.ready.reject(error)
    if (!this.ownsWorker) this.stopExitWatch()
    this.close(error)
    this.onFatal?.(error)
  }

  /**
   * The owner's fence after a refused startup: reject every pending and later request with
   * `error` and end every watch, but still admit the shutdown request, since the Worker may live
   * on. The exit watch stays armed until the owner stops the Worker or disposes it. No loss is
   * reported. Idempotent.
   */
  fence(error: Error): void {
    if (this.fatal) return
    this.fenced = true
    this.close(error)
  }

  private close(error: Error): void {
    this.fatal ??= error
    this.mountTable = []
    this.rejectPending(error)
    const listeners = Array.from(this.watchListeners)
    this.watchListeners.clear()
    // A throwing watch callback must not skip the remaining watches or the caller's loss report.
    for (const [watchId, listener] of listeners) {
      isolate(() =>
        listener({ type: "watch-event", watchId, kind: WatchBatchKind.closed, events: [] }),
      )
    }
  }

  /**
   * The page asked the kernel Worker to stop, without a loss (a startup failure, or disposal):
   * clear any fence so nothing more reaches the dead Worker, reject every pending request, and
   * report nothing. A disposed client keeps its disposed error for later calls. Idempotent.
   */
  stopped(error: Error): void {
    this.fenced = false
    if (!this.fatal && !this.disposed) this.fatal = error
    if (this.pending.size > 0) this.rejectPending(this.fatal ?? error)
  }

  private notify(data: KernelWorkerNotification): void {
    if (data.type === WorkerLifetimeType.REPORT) {
      this.identifyLifetime(data)
      return
    }
    if (data.type === "exit-lock") {
      this.armExitWatch(data.name, data.held)
      return
    }
    if (data.type === "owner-lost") {
      // An earlier client's exit lock on a shared Worker is not this page's loss.
      if (data.exitLock !== undefined && data.exitLock !== this.exitWatch?.name) return
      this.fail(new VfsOwnerLostError(data.message))
      return
    }
    if (data.type === "release-request") {
      this.answerRelease(data.workspace, data.expiresAt, data.reply)
      return
    }
    if (data.type === "last-fd-closed") {
      for (const listener of Array.from(this.lastFdClosedListeners)) {
        isolate(() => listener(data.drop, data.sequence))
      }
      return
    }
    if (data.type === "last-ref-drop") {
      for (const listener of Array.from(this.lastRefDropListeners)) {
        isolate(() => listener(data.drop, data.sequence))
      }
      return
    }
    if (isPipeRingEvent(data)) {
      this.pipeRingEvent(data)
      return
    }
    if (isCursorEvent(data)) {
      this.cursorEvent(data)
      return
    }
    if (isTerminalEvent(data)) {
      const server = this.endpointServer
      if (server) isolate(() => server.terminalReleased(data.endpointId, data.installer))
      return
    }
    if (data.type === "watch-wake") {
      for (const listener of Array.from(this.watchWakeListeners)) {
        isolate(() => listener(data.laneId))
      }
      return
    }
    const listener = this.watchListeners.get(data.watchId)
    if (data.kind === WatchBatchKind.closed) this.watchListeners.delete(data.watchId)
    if (listener) isolate(() => listener(data))
  }

  /**
   * Caller-owned clients use a withdrawable loss notification. A browser facade owns the
   * Worker's backing and needs the stronger lifetime proof before it mints its first request.
   */
  private watchExit(): void {
    if (this.ownedLocks) return this.watchLifetime(this.ownedLocks)
    const locks = lifetimeLocks()
    if (!locks) return
    const name = `waffle-vfs-kernel-exit-${crypto.randomUUID()}`
    this.exitWatch = { name, withdraw: new AbortController() }
    // Sent before `init`; the Worker answers with an `exit-lock` notification naming it.
    const hold: KernelExitLockMessage = { type: "holdExitLock", name }
    this.worker.postMessage(hold)
  }

  /** Wait on the named lock, if it is this page's; a refusal (no Web Locks) leaves `onerror`. */
  private armExitWatch(name: string, held: boolean): void {
    const watch = this.exitWatch
    const locks = lifetimeLocks()
    if (!held || !locks || watch?.name !== name) return
    const exited = () => {
      if (this.exitWatch === watch) this.fail(new VfsOwnerLostError(KERNEL_EXITED))
    }
    void locks.request(name, { signal: watch.withdraw.signal }, exited).catch(() => {})
  }

  private watchLifetime(locks: LockManager): void {
    const anchors = new LifetimeAnchors(locks, "waffle-vfs-kernel")
    const ready = Promise.withResolvers<void>()
    const exited = Promise.withResolvers<void>()
    void exited.promise.catch(() => {})
    this.lifetimeWatch = { anchors, ready, exited }
    try {
      this.worker.postMessage({
        type: WorkerLifetimeType.HOLD,
        arm: anchors.arm,
      } satisfies HoldWorkerLifetime)
    } catch (error) {
      anchors.release()
      throw error
    }
  }

  private identifyLifetime({ name, client }: WorkerLifetimeReply): void {
    const watch = this.lifetimeWatch
    if (watch?.anchors.arm.exit !== name) return
    if (!client) {
      watch.ready.reject(new Error("Kernel Worker could not hold its lifetime anchors"))
      return
    }
    watch.anchors.identify(client)
    watch.anchors.awaitExit(
      () => {
        watch.exited.resolve()
        if (!this.stopping) this.fail(new VfsOwnerLostError(KERNEL_EXITED))
      },
      () => {
        const error = new VfsOwnerLostError("Kernel Worker exit is unproven")
        watch.exited.reject(error)
        if (!this.stopping) this.fail(error)
      },
      false,
    )
    watch.ready.resolve()
  }

  /** Withdraw the page's wait, and let the Worker drop its lock (its owner may keep it running). */
  stopExitWatch(): void {
    const lifetime = this.lifetimeWatch
    if (lifetime) {
      this.lifetimeWatch = undefined
      lifetime.anchors.release()
      lifetime.ready.reject(disposedError())
    }
    const watch = this.exitWatch
    if (!watch) return
    watch.withdraw.abort()
    this.exitWatch = undefined
    const release: KernelExitLockMessage = { type: "releaseExitLock", name: watch.name }
    isolate(() => this.worker.postMessage(release))
  }

  /** Cancel a handshake that hasn't sent init or any backing to the owned kernel. */
  cancelUnsentStartup(): void {
    if (this.initSent || !this.lifetimeWatch) return
    this.fence(disposedError())
    this.stopExitWatch()
  }

  /**
   * The facade stopped admission. Browser backing stays owned until its lifetime ends. Throws
   * synchronously only when requesting the stop fails; a successful stop without a watch returns
   * a rejected exit-proof promise.
   */
  stopOwnedWorker(): void | Promise<void> {
    this.stopping = true
    let stopped: unknown
    try {
      stopped = this.worker.terminate()
    } catch (error) {
      this.stopping = false
      throw error
    }
    if (bunWorkers || !this.initSent) {
      this.stopExitWatch()
      return
    }
    const watch = this.lifetimeWatch
    if (!watch) return Promise.reject(new Error("Kernel Worker exit is unproven"))
    // Settles only on proof or once no proof can come; a caller bounds its own wait on it.
    watch.anchors.expectExit(stopped)
    return watch.exited.promise
  }

  /**
   * The kernel's requests and reports about the pipe rings it holds. A map can wait for the pipe's
   * notice, so each pipe's maps and releases are served in the order the kernel sent them: a
   * release never overtakes the map it ends.
   */
  private pipeRingEvent(data: PipeRingEvent): void {
    if (data.type === PipeRingEventType.REQUEST) {
      const { pipeId, installer, request } = data
      this.inPipeOrder(pipeId, () =>
        this.answerPage(request, () => this.endpointServer?.map(pipeId, installer)),
      )
      return
    }
    if (data.type === PipeRingEventType.CREATE) {
      void this.answerPage(data.request, () => this.endpointServer?.create(data.opener))
      return
    }
    const server = this.endpointServer
    if (!server) return
    if (data.type === PipeRingEventType.RELEASED) {
      const pipeId = data.pipeId
      this.inPipeOrder(pipeId, () => isolate(() => server.unmap(pipeId)))
      return
    }
    isolate(() => server.fault(new Error(data.message)))
  }

  /** Run `step` once pipe `pipeId`'s earlier events are served. */
  private inPipeOrder(pipeId: string, step: () => void | Promise<void>): void {
    const earlier = this.pipeEvents.get(pipeId)
    const run = earlier ? earlier.then(step) : new Promise<void>((resolve) => resolve(step()))
    const served = run.catch(() => undefined)
    this.pipeEvents.set(pipeId, served)
    void served.then(() => {
      if (this.pipeEvents.get(pipeId) === served) this.pipeEvents.delete(pipeId)
    })
  }

  /**
   * The kernel's requests for the synthetic-file cursors it relays. A request waits for the lane's
   * post of the cell; a page that serves no pipes answers `undefined`.
   */
  private cursorEvent(data: CursorEvent): void {
    const server = this.endpointServer
    if (data.type === CursorEventType.RELEASED) {
      if (server) isolate(() => server.cursorReleased(data.cursor))
      return
    }
    void this.answerPage(data.request, () => server?.cursor(data.cursor, data.installer))
  }

  /**
   * Answer the kernel's request `request` exactly once with what `build` makes, or `undefined`
   * when building throws: the server's owner reports its own failures, and the kernel still gets
   * its answer. A kernel the page can no longer reach needs none.
   */
  private async answerPage(request: number, build: () => unknown): Promise<void> {
    let value: unknown
    try {
      value = await build()
    } catch {
      // The answer stays `undefined`.
    } finally {
      this.answer(request, value)
    }
  }

  /**
   * Send `value` as the answer to `request`. An answer the channel cannot carry, such as one that
   * does not clone, goes as `undefined` instead, so the kernel still hears; if the first send was
   * delivered after all, the kernel drops the second by its id.
   */
  private answer(request: number, value: unknown): void {
    const post = (answer: unknown): void => {
      // Only a synchronous throw needs the fallback; a failed delivery has no one else to tell.
      this.send({ type: KernelRequestType.ANSWER_PAGE_REQUEST, request, value: answer }).catch(
        () => {},
      )
    }
    try {
      post(value)
    } catch {
      isolate(() => post(undefined))
    }
  }

  /**
   * Serve the pipes this page attached to the kernel: lanes then hand it the rings of the pipe
   * ends they install, and it maps a pipe through `server` while it relays or releases one.
   */
  serveKernelEndpoints(server: KernelEndpointServer): Promise<void> {
    this.endpointServer = server
    return this.send({ type: KernelRequestType.SERVE_KERNEL_ENDPOINTS }) as Promise<void>
  }

  /** A request that arrives once parked waits ended declines without calling the handler. */
  private answerRelease(workspace: string, expiresAt: number, reply: MessagePort): void {
    const ended = new AbortController()
    if (this.parkedWaitsEnded) ended.abort()
    this.releaseAnswers.add(ended)
    const answer =
      this.onReleaseRequest?.(workspace, expiresAt, ended.signal) ??
      Promise.resolve("decline" as const)
    void answer.then((value) => {
      this.releaseAnswers.delete(ended)
      reply.postMessage(value)
      reply.close()
    })
  }

  private rejectPending(error: Error): void {
    const entries = Array.from(this.pending.values())
    this.pending.clear()
    this.onKernelWait?.(0, true)
    for (const entry of entries) (entry.abandon ?? entry.reject)(error)
  }

  /**
   * Start the kernel in `options.worker`. The caller created that Worker and terminates it; a
   * bundler only emits a Worker it can see as `new Worker(new URL(...))` where it is created.
   * A failed startup withdraws the exit watch, so the caller may keep the Worker and start it
   * again.
   */
  static create(
    config: KernelWorkerInitConfig,
    options: { readonly worker: Worker },
  ): StartedKernelClient {
    return VfsWorkerHostClient.start(config, options.worker, false, undefined)
  }

  /**
   * `create` for the filesystem facade, which owns the Worker's whole life: a failed startup keeps
   * the lifetime watch, since the kernel may still run. The facade needs its anchors to prove exit.
   * No `create` or `open` option reaches this. `locks` proves the Worker's exit; it defaults to
   * the page's Web Locks, which Bun Workers do without.
   */
  static createForOwner(
    config: KernelWorkerInitConfig,
    worker: Worker,
    locks?: LockManager,
  ): StartedKernelClient {
    return VfsWorkerHostClient.start(config, worker, true, locks)
  }

  private static start(
    config: KernelWorkerInitConfig,
    worker: Worker,
    retainExitWatch: boolean,
    locks: LockManager | undefined,
  ): StartedKernelClient {
    const client = new VfsWorkerHostClient(worker, retainExitWatch, locks)
    client.watchExit()
    const transfer: MessagePort[] = []
    const init = async () => {
      // Option getters may throw. Reject ready while the unsent ports still belong to us.
      const mounts = config.mounts
      for (const mount of mounts) {
        const port = mount.opfsPort
        if (port) transfer.push(port)
        const control = mount.opfsControl
        if (control) transfer.push(control)
      }
      const input = retainExitWatch ? config : publicKernelConfig(config, mounts)
      // A browser facade that stops before the handshake has sent no backing to the kernel.
      client.admission = client.lifetimeWatch?.ready.promise
      if (client.admission) {
        await client.admission
        client.admission = undefined
      }
      if (!client.accepting || client.stopping) throw client.fatal ?? disposedError()
      client.initSent = true
      return client.callPaged<KernelWorkerInitResult & { mounts: MountInfo[] }>(
        { type: KernelRequestType.INIT, config: input },
        (init, page) => appendPage(init.mounts, page.mounts),
        transfer,
      )
    }
    const ready = init().then(
      (init) => {
        client.publishMountTable(init.mounts)
        return init.value
      },
      (err: unknown) => {
        if (!client.initSent) for (const port of transfer) port.close()
        // A failed startup is not a loss to report; the Worker's owner stops it.
        if (!retainExitWatch) client.stopExitWatch()
        throw err
      },
    )
    return { client, ready }
  }

  static async open(
    config: KernelWorkerInitConfig,
    options: { readonly worker: Worker },
  ): Promise<VfsWorkerHostClient> {
    const { client, ready } = VfsWorkerHostClient.create(config, { worker: options.worker })
    await ready
    return client
  }

  admitGuestLane(context: number, caller?: CallerContext): Promise<AdmittedGuestLane> {
    return this.call({
      type: KernelRequestType.ADMIT_LANE,
      context,
      ...(caller ? { caller } : {}),
    }) as Promise<AdmittedGuestLane>
  }

  attachGuestLane(
    laneId: number,
    context: number,
    sab: SharedArrayBuffer,
    doorbellPort: MessagePort,
    caller?: CallerContext,
    generation?: number,
    slotTable?: SharedArrayBuffer,
    park?: SharedArrayBuffer,
    creator?: CreatorLane,
  ): Promise<void> {
    return this.call(
      {
        type: KernelRequestType.ATTACH_LANE,
        ...(creator ? { creator } : {}),
        laneId,
        context,
        sab,
        doorbellPort,
        ...(caller ? { caller } : {}),
        ...(generation !== undefined ? { generation } : {}),
        ...(slotTable ? { slotTable } : {}),
        ...(park ? { park } : {}),
      },
      [doorbellPort],
    ) as Promise<void>
  }

  detachGuestLane(laneId: number, options?: { readonly releasePin?: boolean }): Promise<void> {
    return this.call({
      type: KernelRequestType.DETACH_LANE,
      laneId,
      ...(options?.releasePin !== undefined ? { releasePin: options.releasePin } : {}),
    }) as Promise<void>
  }

  setTtyTable(context: number, buffer: SharedArrayBuffer | null): Promise<void> {
    return this.call({
      type: KernelRequestType.SET_TTY_TABLE,
      context,
      buffer,
    }) as Promise<void>
  }

  initProcessCwd(
    context: number,
    cwd: string,
    caller?: CallerContext,
    image?: ImageRecord,
  ): Promise<number> {
    return this.call({
      type: KernelRequestType.INIT_PROCESS_CWD,
      context,
      cwd,
      ...(caller ? { caller } : {}),
      ...(image ? { image } : {}),
    }) as Promise<number>
  }

  commitProcessCwd(txId: number): Promise<void> {
    return this.call({ type: KernelRequestType.COMMIT_PROCESS_CWD, txId }) as Promise<void>
  }

  rollbackProcessCwd(txId: number): Promise<void> {
    return this.call({ type: KernelRequestType.ROLLBACK_PROCESS_CWD, txId }) as Promise<void>
  }

  retireContext(context: number, successor: number): Promise<void> {
    return this.call({
      type: KernelRequestType.RETIRE_CONTEXT,
      context,
      successor,
    }) as Promise<void>
  }

  exitProcess(context: number, retiresChildContextKey?: bigint): Promise<void> {
    return this.call({
      type: KernelRequestType.EXIT_PROCESS,
      context,
      ...(retiresChildContextKey !== undefined ? { retiresChildContextKey } : {}),
    }) as Promise<void>
  }

  reserveExec(
    sourceContext: number,
    childContext: number,
    selection: ExecSelection,
    image?: ImageRecord,
  ): Promise<readonly number[]> {
    return this.call({
      ...selection,
      type: KernelRequestType.RESERVE_EXEC,
      sourceContext,
      childContext,
      ...(image ? { image } : {}),
    }) as Promise<readonly number[]>
  }

  populateExec(context: number): Promise<ExecSnapshot | undefined> {
    return this.call({ type: KernelRequestType.POPULATE_EXEC, context }) as Promise<
      ExecSnapshot | undefined
    >
  }

  attachSpawnedLane(
    laneId: number,
    context: number,
    sab: SharedArrayBuffer,
    doorbellPort: MessagePort,
    mode: "adopt" | "create",
    sourceContext: number,
    parentCaller: CallerContext,
    generation?: number,
    slotTable?: SharedArrayBuffer,
    retiresChildContextKey?: bigint,
    cwd?: string,
    park?: SharedArrayBuffer,
    image?: ImageRecord,
    task?: TaskBinding,
  ): Promise<{ readonly stagedCwd: string | null } | undefined> {
    return this.call(
      {
        type: KernelRequestType.ATTACH_SPAWNED_LANE,
        laneId,
        context,
        sab,
        doorbellPort,
        mode,
        sourceContext,
        ...(image ? { image } : {}),
        ...(task ? { task } : {}),
        parentCaller,
        ...(generation !== undefined ? { generation } : {}),
        ...(slotTable ? { slotTable } : {}),
        ...(retiresChildContextKey !== undefined ? { retiresChildContextKey } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(park ? { park } : {}),
      },
      [doorbellPort],
    ) as Promise<{ readonly stagedCwd: string | null } | undefined>
  }

  publishProcess(context: number): Promise<void> {
    return this.call({ type: KernelRequestType.PUBLISH_PROCESS, context }) as Promise<void>
  }

  setProcessDirectory(root: number, directory: SharedArrayBuffer | null): Promise<void> {
    return this.call({
      type: KernelRequestType.SET_PROCESS_DIRECTORY,
      root,
      directory,
    }) as Promise<void>
  }

  publishImage(context: number, argv: readonly string[], exePath?: string): Promise<void> {
    return this.call({
      type: KernelRequestType.PUBLISH_IMAGE,
      context,
      argv,
      ...(exePath === undefined ? {} : { exePath }),
    }) as Promise<void>
  }

  /** Admit the process owner's authority lane; its id tags the records it clones. */
  attachAuthorityLane(
    laneId: number,
    sab: SharedArrayBuffer,
    doorbellPort?: MessagePort,
  ): Promise<LaneAdmission> {
    const outcome = Promise.withResolvers<LaneAdmission>()
    const request = {
      type: KernelRequestType.ATTACH_AUTHORITY_LANE,
      laneId,
      sab,
      ...(doorbellPort ? { doorbellPort } : {}),
    }
    const transfer = doorbellPort ? [doorbellPort] : []
    const accepting = this.accepting
    this.call(request, transfer, undefined, () => outcome.resolve(LaneAdmission.lost)).then(
      () => outcome.resolve(LaneAdmission.admitted),
      () => {
        if (!accepting) doorbellPort?.close()
        outcome.resolve(LaneAdmission.refused)
      },
    )
    return outcome.promise
  }

  /** Subscribe to mixed-poll watch-wake notifications for guest lanes. */
  onWatchWake(listener: (laneId: number) => void): () => void {
    this.watchWakeListeners.add(listener)
    return () => {
      this.watchWakeListeners.delete(listener)
    }
  }

  /** Seal the authority lane, join its in-flight request and reap its pending records. */
  fenceSpawnLane(laneId: number): Promise<void> {
    return this.call({ type: KernelRequestType.FENCE_SPAWN_LANE, laneId }) as Promise<void>
  }

  stat(path: string, follow = true): Promise<PathStat> {
    return this.call({ type: KernelRequestType.STAT, path, follow }) as Promise<PathStat>
  }

  readFile(path: string, maxBytes?: number): Promise<Uint8Array> {
    return this.call({
      type: KernelRequestType.READ_FILE,
      path,
      ...(maxBytes !== undefined ? { maxBytes } : {}),
    }) as Promise<Uint8Array>
  }

  writeFile(
    path: string,
    bytes: Uint8Array,
    options: {
      readonly durable?: boolean
      readonly programMarker?: true
      readonly exclusive?: boolean
      readonly mode?: number
      readonly ifContent?: Uint8Array
      readonly ifIdentity?: FileIdentity
      readonly ifContentVersion?: ContentVersion
    } = {},
  ): Promise<HostWriteFileResult> {
    return this.call({
      type: KernelRequestType.WRITE_FILE,
      path,
      bytes,
      ...definedOptions(options),
    }) as Promise<HostWriteFileResult>
  }

  chmod(path: string, mode: number): Promise<void> {
    return this.call({ type: KernelRequestType.CHMOD, path, mode }) as Promise<void>
  }

  mkdir(
    path: string,
    options: { readonly recursive?: boolean; readonly mode?: number } = {},
  ): Promise<void> {
    return this.call({
      type: KernelRequestType.MKDIR,
      path,
      ...definedOptions(options),
    }) as Promise<void>
  }

  unlink(path: string): Promise<void> {
    return this.call({ type: KernelRequestType.UNLINK, path }) as Promise<void>
  }

  rmdir(path: string): Promise<void> {
    return this.call({ type: KernelRequestType.RMDIR, path }) as Promise<void>
  }

  remove(
    path: string,
    options: {
      readonly recursive?: boolean
      readonly ifContent?: Uint8Array
      readonly ifIdentity?: FileIdentity
      readonly ifContentVersion?: ContentVersion
    } = {},
  ): Promise<void> {
    return this.call({
      type: KernelRequestType.REMOVE,
      path,
      ...definedOptions(options),
    }) as Promise<void>
  }

  rename(from: string, to: string): Promise<void> {
    return this.call({ type: KernelRequestType.RENAME, from, to }) as Promise<void>
  }

  lookup(path: string): Promise<Entry | undefined> {
    return this.callPaged<Entry | undefined>(
      { type: KernelRequestType.LOOKUP, path },
      (entry, page) => {
        if (entry?.kind !== "dir" || page?.kind !== "dir") return
        for (const [name, child] of page.children) entry.children.set(name, child)
      },
    )
  }

  listFiles(path: string): Promise<readonly string[]> {
    return this.callPaged<string[]>({ type: KernelRequestType.LIST_FILES, path }, appendPage)
  }

  readlink(path: string): Promise<string> {
    return this.call({ type: KernelRequestType.READLINK, path }) as Promise<string>
  }

  resolvePath(path: string): Promise<HostResolvedPath | undefined> {
    return this.call({ type: KernelRequestType.RESOLVE_PATH, path }) as Promise<
      HostResolvedPath | undefined
    >
  }

  acquireExecutableLease(
    path: string,
    cwd?: ExecutableCwdContext,
  ): Promise<HostAcquiredExecutableLease | undefined> {
    return this.call({
      type: KernelRequestType.ACQUIRE_EXECUTABLE_LEASE,
      path,
      ...(cwd !== undefined ? { cwd } : {}),
    }) as Promise<HostAcquiredExecutableLease | undefined>
  }

  readExecutableLease(leaseId: number, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
    return this.call({
      type: KernelRequestType.READ_EXECUTABLE_LEASE,
      leaseId,
      maxBytes,
    }) as Promise<Uint8Array<ArrayBuffer>>
  }

  releaseExecutableLease(leaseId: number): Promise<void> {
    return this.call({
      type: KernelRequestType.RELEASE_EXECUTABLE_LEASE,
      leaseId,
    }) as Promise<void>
  }

  probeExecutable(
    path: string,
    cwd?: ExecutableCwdContext,
  ): Promise<HostExecutableProbe | undefined> {
    return this.call({
      type: KernelRequestType.PROBE_EXECUTABLE,
      path,
      ...(cwd !== undefined ? { cwd } : {}),
    }) as Promise<HostExecutableProbe | undefined>
  }

  statFileIdentity(path: string): Promise<HostFileIdentityRevision | undefined> {
    return this.call({ type: KernelRequestType.STAT_FILE_IDENTITY, path }) as Promise<
      HostFileIdentityRevision | undefined
    >
  }

  matchFileContent(
    path: string,
    expected: Uint8Array,
    ifRevisions?: readonly {
      readonly fileIdentity: FileIdentity
      readonly contentVersion?: ContentVersion
    }[],
  ): Promise<FileMatchResult> {
    return this.call({
      type: KernelRequestType.MATCH_FILE_CONTENT,
      path,
      expected,
      ...(ifRevisions !== undefined ? { ifRevisions } : {}),
    }) as Promise<FileMatchResult>
  }

  symlink(target: string, path: string): Promise<void> {
    return this.call({ type: KernelRequestType.SYMLINK, target, path }) as Promise<void>
  }

  async watch(
    path: string,
    recursive: boolean,
    listener: (event: HostWatchNotification) => void,
  ): Promise<{ readonly watchId: number; close(): Promise<void> }> {
    const watchId = (await this.call({
      type: KernelRequestType.WATCH_OPEN,
      path,
      recursive,
    })) as number
    this.watchListeners.set(watchId, listener)
    return {
      watchId,
      close: async () => {
        this.watchListeners.delete(watchId)
        await this.call({ type: KernelRequestType.WATCH_CLOSE, watchId })
      },
    }
  }

  bindSocketPath(path: string): Promise<number> {
    return this.call({ type: KernelRequestType.BIND_SOCKET_PATH, path }) as Promise<number>
  }

  connectSocketPath(path: string): Promise<number> {
    return this.call({ type: KernelRequestType.CONNECT_SOCKET_PATH, path }) as Promise<number>
  }

  unbindSocketPath(path: string, expectedIno?: number): Promise<void> {
    return this.call({
      type: KernelRequestType.UNBIND_SOCKET_PATH,
      path,
      ...(expectedIno !== undefined ? { expectedIno } : {}),
    }) as Promise<void>
  }

  openDirHandle(path: string): Promise<{ readonly handle: number; readonly ino: number }> {
    return this.call({ type: KernelRequestType.OPEN_DIR_HANDLE, path }) as Promise<{
      readonly handle: number
      readonly ino: number
    }>
  }

  closeDirHandle(handle: number): Promise<void> {
    return this.call({ type: KernelRequestType.CLOSE_DIR_HANDLE, handle }) as Promise<void>
  }

  openSocketScope(
    context: number,
    dirHandle: number,
    caller: CallerContext,
  ): Promise<{ readonly scopeId: number; readonly rootIno: number }> {
    return this.call({
      type: KernelRequestType.OPEN_SOCKET_SCOPE,
      context,
      dirHandle,
      caller,
    }) as Promise<{
      readonly scopeId: number
      readonly rootIno: number
    }>
  }

  scopeBindSocket(scopeId: number, path: string): Promise<unknown> {
    return this.call({ type: KernelRequestType.SCOPE_BIND_SOCKET, scopeId, path })
  }

  scopeConnectSocket(scopeId: number, path: string): Promise<unknown> {
    return this.call({ type: KernelRequestType.SCOPE_CONNECT_SOCKET, scopeId, path })
  }

  scopeUnbindSocket(scopeId: number, bindingId: number, unlink: boolean): Promise<number> {
    return this.call({
      type: KernelRequestType.SCOPE_UNBIND_SOCKET,
      scopeId,
      bindingId,
      unlink,
    }) as Promise<number>
  }

  closeSocketScope(scopeId: number): Promise<void> {
    return this.call({ type: KernelRequestType.CLOSE_SOCKET_SCOPE, scopeId }) as Promise<void>
  }

  onLastFdClosed(listener: SocketDropListener): () => void {
    this.lastFdClosedListeners.add(listener)
    return () => {
      this.lastFdClosedListeners.delete(listener)
    }
  }

  onLastRefDrop(listener: SocketDropListener): () => void {
    this.lastRefDropListeners.add(listener)
    return () => {
      this.lastRefDropListeners.delete(listener)
    }
  }

  getProcessContext(context: number): Promise<ProcessContextRef> {
    return this.call({
      type: KernelRequestType.GET_PROCESS_CONTEXT,
      context,
    }) as Promise<ProcessContextRef>
  }

  installSocketFds(params: {
    readonly contextKey: bigint
    readonly contextIncarnation: bigint
    readonly ownerToken: number
    readonly endpoints: readonly SocketInstallSpec[]
  }): Promise<readonly InstalledSocketFd[]> {
    return this.call({
      type: KernelRequestType.INSTALL_SOCKET_FDS,
      contextKey: params.contextKey,
      contextIncarnation: params.contextIncarnation,
      ownerToken: params.ownerToken,
      endpoints: params.endpoints,
    }) as Promise<readonly InstalledSocketFd[]>
  }

  reserveSocketSlot(params: {
    readonly contextKey: bigint
    readonly contextIncarnation: bigint
    readonly ownerToken: number
  }): Promise<ReservedSocketSlot> {
    return this.call({
      type: KernelRequestType.RESERVE_SOCKET_SLOT,
      ...params,
    }) as Promise<ReservedSocketSlot>
  }

  commitSocketSlot(params: {
    readonly reservationId: number
    readonly endpointId: number
    readonly datagram: boolean
    readonly cloexec: boolean
    readonly nonBlock: boolean
    readonly rights: bigint
    readonly label?: string
  }): Promise<InstalledSocketFd> {
    return this.call({
      type: KernelRequestType.COMMIT_SOCKET_SLOT,
      reservationId: params.reservationId,
      endpointId: params.endpointId,
      datagram: params.datagram,
      cloexec: params.cloexec,
      nonBlock: params.nonBlock,
      rights: params.rights,
      ...(params.label !== undefined ? { label: params.label } : {}),
    }) as Promise<InstalledSocketFd>
  }

  cancelSocketSlot(reservationId: number): Promise<void> {
    return this.call({
      type: KernelRequestType.CANCEL_SOCKET_SLOT,
      reservationId,
    }) as Promise<void>
  }

  cancelWorkerSocketReservations(ownerToken: number): Promise<void> {
    return this.call({
      type: KernelRequestType.CANCEL_WORKER_SOCKET_RESERVATIONS,
      ownerToken,
    }) as Promise<void>
  }

  bindProcessSocketPath(params: {
    readonly contextKey: bigint
    readonly contextIncarnation: bigint
    readonly path: string
  }): Promise<PosixBoundSocketPath> {
    return this.call({
      type: KernelRequestType.BIND_PROCESS_SOCKET_PATH,
      ...params,
    }) as Promise<PosixBoundSocketPath>
  }

  commitSocketPath(rollbackId: number): Promise<void> {
    return this.call({ type: KernelRequestType.COMMIT_SOCKET_PATH, rollbackId }) as Promise<void>
  }

  rollbackSocketPath(rollbackId: number): Promise<void> {
    return this.call({ type: KernelRequestType.ROLLBACK_SOCKET_PATH, rollbackId }) as Promise<void>
  }

  connectProcessSocketPath(params: {
    readonly contextKey: bigint
    readonly contextIncarnation: bigint
    readonly path: string
  }): Promise<PosixSocketKey> {
    return this.call({
      type: KernelRequestType.CONNECT_PROCESS_SOCKET_PATH,
      ...params,
    }) as Promise<PosixSocketKey>
  }

  /** Map a router's pin table and drop sequence; resolves the number the sequence starts at. */
  registerPinTable(
    tableId: number,
    sab: SharedArrayBuffer,
    drops: SharedArrayBuffer,
  ): Promise<number> {
    return this.call({
      type: KernelRequestType.REGISTER_PIN_TABLE,
      tableId,
      sab,
      drops,
    }) as Promise<number>
  }

  unregisterPinTable(tableId: number): Promise<void> {
    return this.call({ type: KernelRequestType.UNREGISTER_PIN_TABLE, tableId }) as Promise<void>
  }

  sync(): Promise<readonly SyncResult[]> {
    return this.callPaged<SyncResult[]>({ type: KernelRequestType.SYNC }, appendPage)
  }

  /**
   * Ask the kernel to end every parked wait: workspace and file lock waits, watch reads and
   * undecided takeover consent. The page's own release handlers still deciding are aborted with
   * it, and any later request declines. A kernel that cannot be asked would hold them for good,
   * so a failed send fails it as lost and throws that loss.
   */
  endParkedWaits(): Promise<void> {
    this.parkedWaitsEnded = true
    for (const answer of this.releaseAnswers) answer.abort()
    this.releaseAnswers.clear()
    try {
      return this.send({ type: KernelRequestType.END_PARKED_WAITS }) as Promise<void>
    } catch {
      const lost = new VfsOwnerLostError(
        "VFS Kernel Worker could not be asked to end its parked waits, so the page stops it; " +
          "writes it had not synced may be lost",
      )
      this.fail(lost)
      throw lost
    }
  }

  /** Kernel barrier: resolves once every admitted host and guest request has settled. */
  drain(): Promise<void> {
    return this.call({ type: KernelRequestType.DRAIN }) as Promise<void>
  }

  async root(path: BytePath, options?: RootOptions): Promise<RootedFilesystem> {
    const value = (await this.call({
      type: KernelRequestType.ROOT_OPEN,
      path,
      ...(options ? { options } : {}),
    })) as RemoteValue
    return this.revive(value) as RootedFilesystem
  }

  reconcile(volume: VolumeId, operation: OperationId): Promise<ReconcileResult> {
    return this.call({
      type: KernelRequestType.RECONCILE,
      volume,
      operation,
    }) as Promise<ReconcileResult>
  }

  /** Page access to the current kernel owner's mount table. */
  readonly mounts: MountManager = {
    list: () => {
      if (this.fatal) throw this.fatal
      return this.mountTable
    },
    mount: (spec: MountSpec) => this.mountCall({ type: KernelRequestType.MOUNT_ADD, spec }),
    bind: (source, at, options) =>
      this.mountCall({
        type: KernelRequestType.MOUNT_BIND,
        source: this.handleOf(source),
        at,
        readOnly: options.readOnly,
      }),
    unmount: async (mountId, options) => {
      await this.mountCall({
        type: KernelRequestType.MOUNT_REMOVE,
        mountId,
        ...(options?.detach !== undefined ? { detach: options.detach } : {}),
      })
    },
  }

  /**
   * Issue a RuntimeView port synchronously. The kernel answers on it: a view bound directly
   * to the granted owner-issued root, or a refusal `connectRuntimeView` rejects with.
   */
  createViewPort(grants: RuntimeViewGrants): MessagePort {
    const root = grants.filesystem ? this.handleOf(grants.filesystem.root) : undefined
    // The caller's end stays answerable here: the kernel answers once, on its own channel, and
    // that answer is relayed. A request that fails unanswered is refused on the caller's end.
    const view = new MessageChannelConstructor()
    const kernel = new MessageChannelConstructor()
    let answered = false
    const answer = (message: unknown, transfer: Transferable[] = []): void => {
      if (answered) return
      answered = true
      kernel.port2.close()
      view.port1.postMessage(message, transfer)
      view.port1.close()
    }
    kernel.port2.onmessage = (event: MessageEvent) => {
      const fsPort = (event.data as { readonly fsPort?: MessagePort } | null)?.fsPort
      answer(event.data, fsPort ? [fsPort] : [])
    }
    void this.call(
      {
        type: KernelRequestType.VIEW_PORT,
        port: kernel.port1,
        writable: grants.filesystem?.writable ?? false,
        terminals: Array.from(grants.terminals ?? [], (t) => ({ id: t.id })),
        surfaces: Array.from(grants.surfaces ?? [], (s) => ({ id: s.id })),
        ...(root !== undefined ? { root } : {}),
      },
      [kernel.port1],
    ).catch((error: unknown) => {
      // A lost success reply still means the worker answered on the view channel; a lost
      // refusal reply means it never did.
      if (error instanceof ReplySendError && error.succeeded) return
      const message = error instanceof Error ? error.message : String(error)
      answer({ kind: "view-error", message })
    })
    return view.port2
  }

  /**
   * Dispose the kernel. Its barrier or disk-close failure rejects after the Worker stops. Every
   * later call, including one through a retained proxy, rejects instead of waiting on it.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return
    const disposing = this.initSent ? this.call({ type: KernelRequestType.DISPOSE }) : undefined
    this.disposed = true
    try {
      await disposing
    } finally {
      if (!this.ownsWorker) this.stopExitWatch()
      this.rejectPending(disposedError())
    }
  }

  private mountCall(
    body: Exclude<MountMutation, { type: typeof KernelRequestType.MOUNT_REMOVE }>,
  ): Promise<MountInfo>
  private mountCall(
    body: Extract<MountMutation, { type: typeof KernelRequestType.MOUNT_REMOVE }>,
  ): Promise<void>
  private async mountCall(body: MountMutation): Promise<MountInfo | void> {
    const mounts = await this.callPaged<MountInfo[]>(body, appendPage).catch(
      async (error: unknown) => {
        if (error instanceof MountTableChangedError || error instanceof ReplySendError) {
          await this.refreshMountTable()
        }
        throw error instanceof MountTableChangedError ? error.original : error
      },
    )
    const value = body.type === KernelRequestType.MOUNT_REMOVE ? undefined : mounts.shift()
    this.publishMountTable(mounts)
    return value
  }

  private publishMountTable(mounts: readonly MountInfo[]): void {
    if (this.fatal) throw this.fatal
    if (!this.disposed) this.mountTable = mounts
  }

  private async refreshMountTable(): Promise<void> {
    try {
      const mounts = await this.callPaged<MountInfo[]>(
        { type: KernelRequestType.MOUNT_LIST },
        appendPage,
      )
      this.publishMountTable(mounts)
    } catch {
      if (this.fatal || this.disposed) return
      isolate(() =>
        this.fail(new VfsOwnerLostError("Could not reconcile the filesystem worker mount table")),
      )
    }
  }

  private handleOf(value: unknown): number {
    const handle =
      typeof value === "object" && value !== null ? this.remoteHandles.get(value) : undefined
    if (handle === undefined) {
      throw new VfsErrnoError(Errno.EBADF, "Handle is not an owner-issued RootedFilesystem")
    }
    return handle
  }

  private revive(value: RemoteValue): unknown {
    if (value.kind === RemoteValueKind.VALUE) return value.value
    if (value.kind === RemoteValueKind.READ) return value.bytes
    return this.remoteObject(value.ref)
  }

  /** A page proxy whose methods call the kernel object; `then` stays absent so it never awaits. */
  private remoteObject(ref: RemoteObjectRef): object {
    const props: Record<string, unknown> = {}
    for (const [name, value] of Object.entries(ref.props)) props[name] = this.revive(value)
    const methods = new Map<string, (...args: unknown[]) => unknown>()
    const proxy: object = new Proxy(props, {
      get: (target, key) => {
        if (typeof key === "symbol") return undefined
        if (key in target) return target[key]
        if (key === "then") return undefined
        let method = methods.get(key)
        if (!method) {
          method = this.remoteMethod(ref.handle, key)
          methods.set(key, method)
        }
        return method
      },
    })
    this.remoteHandles.set(proxy, ref.handle)
    return proxy
  }

  private remoteMethod(handle: number, name: string): (...args: unknown[]) => unknown {
    if (name === RemoteMethod.WATCH || name === RemoteMethod.READDIR) {
      return (...args: unknown[]) => this.remoteIterable(handle, name, args)
    }
    if (name === RemoteMethod.READ) {
      return async (into: unknown, ...rest: unknown[]) => {
        const target = into as Uint8Array
        const bytes = (await this.callRemote(
          handle,
          name,
          [{ remoteReadLength: target.byteLength }].concat(rest as never[]),
        )) as Uint8Array
        target.set(bytes)
        return bytes.byteLength
      }
    }
    return (...args: unknown[]) => this.callRemote(handle, name, args)
  }

  /** `readdir`/`watch` return synchronously; the kernel iterator opens on the first `next`. */
  private remoteIterable(handle: number, name: string, args: readonly unknown[]): object {
    const options = (args[args.length - 1] ?? {}) as { readonly signal?: AbortSignal }
    const signal = name === RemoteMethod.WATCH ? options.signal : undefined
    const sent =
      name === RemoteMethod.WATCH
        ? [{ ...options, signal: undefined }].map(definedOptions)
        : Array.from(args)
    // A kernel that ended its watches answers a later watch with no iterator: it ends at once.
    let opened: Promise<number | undefined> | undefined
    let closing: Promise<{ readonly done: true; readonly value: undefined }> | undefined
    const open = () => {
      if (opened) return opened
      // Publish before sending so teardown reentered during postMessage awaits the same open.
      let resolveOpen!: (value: PromiseLike<number | undefined> | number | undefined) => void
      opened = new Promise<number | undefined>((resolve) => {
        resolveOpen = resolve
      })
      resolveOpen(
        this.callRemote(handle, name, sent).then((it) =>
          it === undefined ? undefined : this.handleOf(it),
        ),
      )
      return opened
    }
    const onAbort = () => void finish()
    // All teardown paths share one close promise. An open that failed reported it to the read
    // that started it, and one never started has nothing to close.
    const finish = () => {
      if (closing) return closing
      signal?.removeEventListener("abort", onAbort)
      closing = (async () => {
        const it = await opened?.catch(() => undefined)
        if (it !== undefined) await this.callRemote(it, "return", []).catch(() => undefined)
        return { done: true as const, value: undefined }
      })()
      return closing
    }
    if (signal && !signal.aborted) signal.addEventListener("abort", onAbort, { once: true })
    const iterator = {
      next: async () => {
        const it = closing || signal?.aborted ? undefined : await open()
        if (it === undefined || closing || signal?.aborted) return finish()
        return this.callRemote(it, "next", [])
      },
      return: finish,
      [Symbol.asyncIterator]: () => iterator,
    }
    return iterator
  }

  private async callRemote(
    handle: number,
    method: string,
    args: readonly unknown[],
  ): Promise<unknown> {
    const wire = Array.from(args, (arg) => {
      const remote =
        typeof arg === "object" && arg !== null ? this.remoteHandles.get(arg) : undefined
      return remote === undefined ? arg : { remoteHandle: remote }
    })
    const value = (await this.call({
      type: KernelRequestType.OBJECT_CALL,
      handle,
      method,
      args: wire,
    })) as RemoteValue
    return this.revive(value)
  }

  private async callPaged<T>(
    body: DistributiveOmit<KernelWorkerRequest, "id">,
    append: (result: T, page: T) => void,
    transfer: Transferable[] = [],
  ): Promise<T> {
    let result: T | undefined
    const last = (await this.call(body, transfer, (value) => {
      const page = value as T
      if (result !== undefined) {
        append(result, page)
        return
      }
      result = page
    })) as T
    if (result === undefined) return last
    append(result, last)
    return result
  }

  private call(
    body: DistributiveOmit<KernelWorkerRequest, "id">,
    transfer: Transferable[] = [],
    onPart?: PendingRequest["onPart"],
    abandon?: PendingRequest["abandon"],
  ): Promise<unknown> {
    try {
      return this.send(body, transfer, onPart, abandon)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  /** Post `body`; a send that throws leaves nothing pending and throws to the caller. */
  private send(
    body: DistributiveOmit<KernelWorkerRequest, "id">,
    transfer: Transferable[] = [],
    onPart?: PendingRequest["onPart"],
    abandon?: PendingRequest["abandon"],
  ): Promise<unknown> {
    if (this.fatal && !(this.fenced && body.type === KernelRequestType.DISPOSE))
      return Promise.reject(this.fatal)
    if (this.disposed) return Promise.reject(disposedError())
    // The init reaction was registered first. Send it before calls that arrive during the handshake.
    if (this.admission) return this.admission.then(() => this.call(body, transfer, onPart, abandon))
    const id = this.nextId++
    const reply = new Promise((resolve, reject) => {
      this.pending.set(
        id,
        abandon ? { resolve, reject, onPart, abandon } : { resolve, reject, onPart },
      )
    })
    let send: Worker["postMessage"] | undefined
    try {
      send = this.worker.postMessage
      Reflect.apply(send, this.worker, [{ ...body, id }, transfer])
    } catch (error) {
      this.pending.delete(id)
      if (!send || postSendsOrThrows(send)) {
        if (body.type === KernelRequestType.INIT) this.initSent = false
        throw error
      }
      if (error !== null && (typeof error === "object" || typeof error === "function")) {
        ambiguousWorkerSends.add(error)
        throw error
      }
      throw new AmbiguousWorkerSendError(error)
    }
    this.onKernelWait?.(this.awaiting, false)
    return reply
  }
}

interface StartedKernelClient {
  readonly client: VfsWorkerHostClient
  readonly ready: Promise<KernelWorkerInitResult["value"]>
}

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never

/** Error thrown by a non-native Worker wrapper whose send outcome is unknown. */
class AmbiguousWorkerSendError extends Error {
  override readonly name = "AmbiguousWorkerSendError"
  constructor(cause: unknown) {
    super(`VFS worker send outcome is ambiguous: ${String(cause)}`, { cause })
  }
}

const ambiguousWorkerSends = new WeakSet<object>()

/** True when a Worker send threw through a non-native wrapper and may still have delivered. */
export function isAmbiguousWorkerSend(error: unknown): boolean {
  if (error instanceof AmbiguousWorkerSendError) return true
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    return ambiguousWorkerSends.has(error)
  }
  return false
}

function disposedError(): VfsErrnoError {
  return new VfsErrnoError(Errno.EBADF, "VFS Kernel Worker is disposed")
}

/** What the page serves the kernel for the endpoints it relays: pipe rings and cursors. */
export interface KernelEndpointServer {
  /**
   * Pipe `pipeId`'s shared state, once a lane of fs context `installer`, which installed an end of
   * it, attached it; held for the kernel until `unmap`. `undefined` once nothing will serve it.
   */
  map(pipeId: string, installer: number): Promise<PipeSharedHandle | undefined>
  /**
   * A new FIFO pipe for an opener in fs context `opener`, held for the kernel until `unmap`, under
   * the kernel FIFO holder row of that context's root; `undefined` when the root is not adopted.
   */
  create(opener: number): PipeSharedHandle | undefined
  /** The kernel no longer maps pipe `pipeId`. */
  unmap(pipeId: string): void
  /** The kernel could not release a ring reference it held, so the reference leaked. */
  fault(error: Error): void
  /**
   * Synthetic-file cursor `cursorId`'s cell, once a lane of fs context `installer` posted it;
   * `undefined` once nothing will. The page keeps the cell for the kernel until `cursorReleased`.
   */
  cursor(cursorId: string, installer: number): Promise<SharedArrayBuffer | undefined>
  /** The description that installed cursor `cursorId` is gone. */
  cursorReleased(cursorId: string): void
  /**
   * The process's last slot of terminal endpoint `endpointId` closed in a lane that did not release
   * its hold: the process owner releases the hold it keeps for the epoch of fs context `installer`,
   * once, and only while that epoch lives.
   */
  terminalReleased(endpointId: number, installer: number): void
}

/** Run a page callback whose throw must not interrupt the caller's cleanup. */
function isolate(callback: () => void): void {
  try {
    callback()
  } catch {
    // The callback's owner reports its own failures; cleanup continues.
  }
}

function decodeWorkerError(msg: Extract<KernelWorkerResponse, { readonly ok: false }>): Error {
  if (msg.code === "UNSUPPORTED_FORMAT") return new UnsupportedFormatError(msg.message)
  if (msg.code === REPLY_SEND_FAILED) return new ReplySendError(msg.message, msg.succeeded === true)
  if (msg.errno !== undefined) return new VfsErrnoError(msg.errno as ErrnoCode, msg.message)
  return new Error(msg.message)
}

function appendPage<T>(entries: T[], page: readonly T[]): void {
  for (const entry of page) entries.push(entry)
}

function isAcquiredLeaseResult(value: unknown): value is { readonly leaseId: number } {
  return (
    typeof value === "object" &&
    value !== null &&
    "leaseId" in value &&
    typeof (value as { readonly leaseId: unknown }).leaseId === "number"
  )
}

/** Copy only the options a caller set, so absent keys never cross the Worker boundary. */
function definedOptions<T extends object>(options: T): Partial<T> {
  const out: Partial<T> = {}
  for (const key of Object.keys(options) as (keyof T)[]) {
    if (options[key] !== undefined) out[key] = options[key]
  }
  return out
}
