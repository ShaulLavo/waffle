import { bytes } from "../../memory/reservations.js"
import { controlLoad } from "../../proc/control.js"
import { KERNEL_FIFO_HOLDER_PID } from "../../proc/identity.ts"
import {
  armedDirectoryStampUnits,
  findDirectoryProcess,
  releaseDirectoryStampUnit,
  type DirectoryHandle,
  type DirectoryStampUnit,
} from "../../proc/directory.js"
import type { PipeNoticeDisposition } from "../../proc/owner/service.js"
import type { NetworkEgress } from "../net/outbound.js"
import type { SocketLaneManager } from "./socket-lanes.js"
import type { ForkPrecommitCache } from "./fork-precommit.js"
import type { TtyTransferRecord } from "../../proc/tty/controller.js"
import type {
  PipeEndpointHandle,
  PipePublicationRegistry,
  PipeReservation,
  PipeSharedHandle,
} from "../../proc/pipes.js"
import {
  ProcessErrno,
  ProcessError,
  type ProcessExit,
  type SpawnRequest,
} from "../../proc/types.js"
import { isWorkerTtyDescriptorToken } from "../../proc/worker-pipes.js"
import type { SpawnReceipt } from "../../proc/worker-broker.js"
import {
  ownerAttachmentPort,
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js"
import type { OwnerRequestArea } from "../../proc/owner/lane.js"
import type { VfsIdentity as FilesystemIdentity } from "../../vfs/runtime-bridge.js"
import type { BrowserProcessBrokerOptions, StagedSuccessor } from "./contracts.js"
import type { ThreadParkHold } from "./threads/park.js"
import { filesystemIdentity } from "./descriptor-transport.js"
import {
  ImageHolder,
  ProcessOwnerHost,
  type OwnerImageRegistration,
  type OwnerSignalNotice,
  type OwnerSignalResult,
  type ProcessOwnerChannel,
} from "./process-owner.js"
import { SpawnReceipts } from "./spawn-receipts.js"
import type { ThreadLaunchPayload } from "../../proc/owner/thread-spawns.ts"
import type { OwnerSpawnLaunchPayload } from "../../proc/owner/spawn.js"
import type { SpawnAttachment } from "../../proc/owner/attachment.js"

/** A page-hosted image's owner channel: its request area, the doorbell and the fault word. */
type HostOwnerChannel = ProcessOwnerChannel
/** A command root's host spawn, published on its image's owner channel. */
export type HostSpawn = (owner: HostOwnerChannel) => Promise<number>

/** What the page broker lends the process owner's page half. */
export interface OwnerRootsHost {
  readonly options: BrowserProcessBrokerOptions
  /** Proves the owner Worker's exit through these locks instead of the host's own. */
  readonly ownerLocks?: LockManager
  suspended(): boolean
  /** True once the page registered `pid`. */
  registered(pid: number): boolean
  /** The outbound record of the accepted image `sourceImage`; none when the page has no such image. */
  sourceEgress(sourceImage: number): NetworkEgress | undefined
  /** A registered child takes the record its spawn captured. */
  holdEgress(pid: number, record: NetworkEgress | undefined): void
  /** The owner settled the image `imageKey`; its spawn-source record goes. */
  releaseEgress(imageKey: number): void
  executableName(parentPid: number, executable: string): string
  /** The page's canonical pipe attach point, under the root `rootPid`. */
  attachPipe(handle: PipeEndpointHandle, rootPid: number): { readonly closed: boolean }
  /** A synthetic file's offset cell a guest of root `rootPid` posted for the kernel to relay. */
  postCursor(rootPid: number, cursorId: unknown, cell: unknown): void
  /** The kernel refused the slot cursor `cursorId` was posted for. */
  withdrawCursor(cursorId: unknown): void
  /** An image of root `rootPid` had a counted notice dispatched, or its join released. */
  attachmentsNoticed(rootPid: number): void
  /** The child's endpoint for an owner reservation; `release` drops an unbound one. */
  bindPipe(reservation: PipeReservation, fdflags: SharedArrayBuffer): PipeEndpointHandle
  releasePipe(reservation: PipeReservation): void
  /** The page's pipe registry of the served root `rootPid`. */
  pipeRegistry(rootPid: number): PipePublicationRegistry | undefined
  /** The image's `settlePorts` step, by owner image key. */
  settlePorts(key: number): void
  /** Build the image of a reserved thread; see `ProcessOwnerHostOptions.launchThread`. */
  launchThread(payload: ThreadLaunchPayload): void
  /** Precommit `FORK_EXEC` target cache owned by the broker. */
  readonly forkPrecommit?: ForkPrecommitCache
  /** Undo a refused child's attach; see `SpawnReceiptsHost.rollback`. */
  rollbackSpawn(pid: number, staged: StagedSuccessor): Promise<void>
  /** Allocate/stage/forget per-Worker 4-byte park holds across pre-attached spawned VFS lanes. */
  allocateThreadPark?(pid: number): ThreadParkHold
  stageThreadPark?(laneId: number, hold: ThreadParkHold): void
  forgetStagedThreadPark?(laneId: number): void
  /** See `SpawnReceiptsHost.handedOut`. */
  handedOut(transport: WorkerProcessTransport): boolean
  /** Page-side 16-byte lifetime SAB allocation & charge tracking. */
  allocateLifetime(directory: SharedArrayBuffer, pid: number): SharedArrayBuffer
  releaseLifetime(lifetime: SharedArrayBuffer): void
  discard(token: unknown): void
  /** Retire owner-side process state (pipe registry enrollment and TTY mapping) for a refused spawn. */
  collectProcess(pid: number, directory: string): void
  admitPresetOutcome(
    handle: DirectoryHandle,
    outcome: ProcessExit,
    stamp: DirectoryStampUnit,
    untrack: () => void,
    open: () => boolean,
  ): Promise<void>
  retryGroupSeals(): void
  unendedGroups(): number
  admit(
    transport: WorkerProcessTransport,
    request: SpawnRequest,
    receipt: SpawnReceipt,
  ): Promise<void>
  /** Reconcile host revocation and observation after an owner-delivered signal. */
  signalNotice(
    directoryId: string | undefined,
    pids: readonly number[],
    fatalPids: readonly number[],
    signal: number,
  ): void
  /** Transport for `pid`, if admitted. */
  transportFor(pid: number): WorkerProcessTransport | undefined
  /**
   * The fs kernel maps root `transport`'s process directory for `/proc` from now on: one more
   * mapper of it, until the drop the returned function is given settles.
   */
  kernelMapsDirectory(transport: WorkerProcessTransport): (dropped: Promise<void>) => void
  /** The transport `pid`'s pending exec staged its successor into. */
  execSuccessorFor(pid: number): WorkerProcessTransport | undefined
  /** Revoke host resources and wake waiters for a fatally signaled process. */
  revokeFatal(pid: number, directoryId: string): void
  /** Broker socket-lane manager for Phase 1 fork fence/resume synchronization (I7). */
  socketLanes?(): Pick<SocketLaneManager, "fenceForkContext" | "resumeForkContext">
  report(error: unknown): void
  /** Tear the process layer down completely, as runtime disposal does. */
  dispose(): Promise<void>
}

/**
 * The page half of the process owner: the owner Worker's host, the receipt of its launch
 * payloads, and the adopted roots and root images it serves.
 */
export class OwnerRoots {
  readonly host: ProcessOwnerHost
  readonly receipts: SpawnReceipts
  /** Adopted roots the process owner serves, by root pid. */
  private readonly roots = new Map<
    number,
    {
      readonly key: number
      readonly template: FilesystemIdentity
      readonly transport: WorkerProcessTransport
      /** Settles the kernel's `/proc` mapping of the root's directory with its drop. */
      readonly procfsDropped: (dropped: Promise<void>) => void
    }
  >()
  private readonly rootKeyToPid = new Map<number, number>()
  private readonly templates = new Map<number, FilesystemIdentity>()
  /** Roots awaiting an enrollment and unreceived-witness sweep after owner stop + lane fence. */
  private readonly pendingSweeps = new Map<
    number,
    {
      readonly registry: PipePublicationRegistry | undefined
      readonly transport: WorkerProcessTransport
      readonly received: ReadonlySet<number>
    }
  >()
  private readonly sweptRoots = new Set<number>()
  private fenceReported = false
  /** Runtime-root and command-root images, registered once per root. */
  /**
   * Request areas charged when a root was admitted, by root pid, until its image is registered
   * on them or the root is released.
   */
  private readonly areas = new Map<number, OwnerRequestArea>()
  private readonly images = new Map<
    number,
    { readonly key: number; readonly channel: ProcessOwnerChannel }
  >()
  /** Owner-minted TTY transfer holds mapped to their root key until released or root retires. */
  private readonly ttyTransferRoots = new Map<number, number>()
  private failure?: unknown
  private faultFenceFailures?: Set<unknown>
  private disposal?: Promise<void>
  private disposalFenced = false
  /** Settles with the fault once the process layer it tore down has stopped. */
  private readonly faultTeardown = Promise.withResolvers<unknown>()

  constructor(private readonly broker: OwnerRootsHost) {
    const { options } = broker
    this.receipts = new SpawnReceipts({
      filesystem: options.filesystem,
      template: (root) => this.templates.get(root),
      open: () => !broker.suspended() && this.failure === undefined,
      allocateLifetime: (directory, pid) => broker.allocateLifetime(directory, pid),
      releaseLifetime: (lifetime) => broker.releaseLifetime(lifetime),
      discard: (token) => broker.discard(token),
      collectProcess: (pid, directory) => broker.collectProcess(pid, directory),
      advanceDisposed: (sourceImage, id) => this.host.joins.advanceDisposed(sourceImage, id),
      admitPresetOutcome: (handle, outcome, stamp, untrack, open) =>
        broker.admitPresetOutcome(handle, outcome, stamp, untrack, open),
      kernelLost: (error) => this.host.terminate(error),
      admit: (transport, request, receipt) => broker.admit(transport, request, receipt),
      sourceEgress: (sourceImage) => broker.sourceEgress(sourceImage),
      holdEgress: (pid, record) => broker.holdEgress(pid, record),
      executableName: (parentPid, executable) => broker.executableName(parentPid, executable),
      remembers: (parentPid) => this.roots.has(parentPid),
      registered: (pid) => broker.registered(pid),
      join: (payload) => this.join(payload),
      bindPipe: (reservation, fdflags) => broker.bindPipe(reservation, fdflags),
      releasePipe: (reservation) => broker.releasePipe(reservation),
      trackTtyTransfers: (root, ids) => this.trackTtyTransfers(root, ids),
      releaseTtyTransfer: (root, transferId) => {
        this.host.releaseTtyTransfer(root, transferId)
        this.ttyTransferRoots.delete(transferId)
      },
      rollback: (pid, staged) => broker.rollbackSpawn(pid, staged),
      ...(broker.allocateThreadPark
        ? { allocateThreadPark: (pid: number) => broker.allocateThreadPark!(pid) }
        : {}),
      ...(broker.stageThreadPark
        ? {
            stageThreadPark: (laneId: number, hold: ThreadParkHold) =>
              broker.stageThreadPark!(laneId, hold),
          }
        : {}),
      ...(broker.forgetStagedThreadPark
        ? { forgetStagedThreadPark: (laneId: number) => broker.forgetStagedThreadPark!(laneId) }
        : {}),
      handedOut: (transport) => broker.handedOut(transport),
      consumePreparedExecutable: (sourceImage, id, pid) =>
        broker.forkPrecommit?.consume(sourceImage, id, pid),
      evictPreparedReservation: (sourceImage, reservationPid) =>
        broker.forkPrecommit?.evictReservation(sourceImage, reservationPid),
      report: (error) => broker.report(error),
    })
    const filesystem = options.filesystem
    this.host = new ProcessOwnerHost({
      ...(options.processOwnerWorker ? { worker: options.processOwnerWorker } : {}),
      ...(broker.ownerLocks ? { lifetimeLocks: broker.ownerLocks } : {}),
      // A filesystem with an authority lane serves all three; a missing one fails loudly.
      ...(filesystem.openSpawnLane
        ? {
            kernel: {
              open: (stopped: () => void) => filesystem.openSpawnLane!(stopped),
              fence: (laneId: number) => filesystem.fenceSpawnLane!(laneId),
              release: (laneId: number) => filesystem.releaseSpawnLane!(laneId),
            },
          }
        : {}),
      allocate: (length) =>
        options.reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
      allocateGrowable: (initial, maximum) =>
        options.reservations.buffer("control", {
          kind: "growable-buffer",
          initial,
          maximum: bytes(maximum),
        }),
      release: (buffer) => options.reservations.release("control", buffer),
      // A private command tree's aliases are covered by the proof that every image unmapped.
      retainAlias: (original, alias) =>
        options.reservations.retainAlias(original, alias, !options.processesPrivate?.()),
      reportStopFailure: (error) => queueMicrotask(() => broker.report(error)),
      kernelStopped: () => {
        this.sweepPending()
        broker.retryGroupSeals()
      },
      ownerStopped: () => {
        this.sweepPending()
        broker.retryGroupSeals()
      },
      launch: (payload) => this.receipts.receive(payload),
      launchThread: (payload) => broker.launchThread(payload),
      signalNotice: (notice) => this.handleSignalNotice(notice),
      fenceForkContext: (imageKey) =>
        broker.socketLanes
          ? broker.socketLanes().fenceForkContext(imageKey)
          : options.currentSocketRouter?.()?.fenceForkContext(imageKey),
      resumeForkContext: (imageKey, target) =>
        broker.socketLanes
          ? broker.socketLanes().resumeForkContext(imageKey, target)
          : options.currentSocketRouter?.()?.resumeForkContext(imageKey, target),
      attachPipe: (handle, rootPid) => this.attachPipe(handle, rootPid),
      rootLive: (rootPid) => this.roots.has(rootPid),
      postCursor: (rootPid, cursorId, cell) => this.broker.postCursor(rootPid, cursorId, cell),
      withdrawCursor: (cursorId) => this.broker.withdrawCursor(cursorId),
      attachmentsNoticed: (rootPid) => this.broker.attachmentsNoticed(rootPid),
      settlePorts: (key) => broker.settlePorts(key),
      onRefused: (key, id) => broker.forkPrecommit?.evictOnRequest(key, id),
      onForkDisposed: (key, pid) => broker.forkPrecommit?.evictReservation(key, pid),
      onImageSettled: (key) => {
        broker.forkPrecommit?.evictImage(key)
        broker.releaseEgress(key)
      },
      report: (error) => broker.report(error),
      fault: (error) => this.enterFault(error),
    })
  }

  /** The owner's key for the adopted root `rootPid`, if the owner serves it. */
  rootKey(rootPid: number): number | undefined {
    return this.roots.get(rootPid)?.key
  }

  /** The owner's image key for a root image `pid`, if registered. */
  imageKey(pid: number): number | undefined {
    return this.images.get(pid)?.key
  }

  trackTtyTransfers(rootKey: number, transferIds: readonly number[]): void {
    for (const id of transferIds) this.ttyTransferRoots.set(id, rootKey)
  }

  async retainTtyTransfer(
    rootPid: number,
    imageKey: number,
    endpointId: number,
  ): Promise<TtyTransferRecord> {
    const root = this.roots.get(rootPid)
    if (!root) throw new ProcessError(ProcessErrno.SRCH, "process owner root is retired")
    const transfer = await this.host.retainTtyTransfer(root.key, imageKey, endpointId)
    this.ttyTransferRoots.set(transfer.transferId, root.key)
    return transfer
  }

  releaseTtyTransfer(transferId: number): void {
    const rootKey = this.ttyTransferRoots.get(transferId)
    if (rootKey === undefined) return
    this.ttyTransferRoots.delete(transferId)
    this.host.releaseTtyTransfer(rootKey, transferId)
  }

  private notifyNoWorkerMemberStop(
    rootKey: number,
    logicalPid: number,
    state: NonNullable<ReturnType<typeof findDirectoryProcess>>,
  ): void {
    const generation = Math.abs(controlLoad(state.imageAdmission, 0))
    if (generation > 0) this.host.notifyMemberStopped(rootKey, logicalPid, state.pid, generation)
  }

  notifyProcessExit(
    rootPid: number,
    pid: number,
    rootTransport: WorkerProcessTransport,
    hasLaunchedWorker = false,
  ): void {
    const root = this.roots.get(rootPid)
    if (!root) return
    try {
      const state = findDirectoryProcess(rootTransport, pid)
      if (!state) return
      const logicalPid = state.processIdentity.pid
      if (!hasLaunchedWorker && state.parentPid !== 0) {
        this.notifyNoWorkerMemberStop(root.key, logicalPid, state)
      }
      if (state.processKind === "thread") return
      const sid = controlLoad(state.membership, 1)
      if (sid === logicalPid) this.host.notifyTtySessionLeaderExit(root.key, logicalPid)
      this.host.notifyTtyProcessExit(root.key, logicalPid)
    } catch {
      /* Already collected or owner retired. */
    }
  }

  private execSource(pid: number) {
    const transport = this.broker.transportFor(pid)
    if (!transport) throw new ProcessError(ProcessErrno.SRCH, "exec process is gone")
    const root = this.roots.get(workerProcessState(transport).rootPid)
    if (!root) throw new ProcessError(ProcessErrno.SRCH, "process owner root is retired")
    return { root, transport }
  }

  sealExec(pid: number, generation: number, key: number): Promise<void> {
    const { root, transport } = this.execSource(pid)
    return this.host.sealExec(root.key, transport.slot, pid, generation, key)
  }

  async commitExec(pid: number, generation: number, guest: boolean): Promise<number> {
    const { root, transport } = this.execSource(pid)
    // The bound transport is still the source's until the successor installs after this commit;
    // the exec staged the successor's identity into its own transport.
    const staged = this.broker.execSuccessorFor(pid)
    if (!staged) throw new ProcessError(ProcessErrno.SRCH, "exec successor is gone")
    const successor = filesystemIdentity(staged).contextKey
    const fatal = await this.host.commitExec(
      root.key,
      transport.slot,
      pid,
      generation,
      successor,
      guest,
    )
    if (fatal) this.broker.revokeFatal(pid, workerProcessDirectoryId(transport))
    return fatal
  }

  signalPid(rootPid: number, pid: number, signal: number): Promise<OwnerSignalResult> {
    const root = this.roots.get(rootPid)
    if (!root)
      return Promise.reject(new ProcessError(ProcessErrno.SRCH, "process owner root is retired"))
    return this.host.signalPid(root.key, pid, signal)
  }

  signalJob(rootPid: number, job: number, signal: number): Promise<OwnerSignalResult> {
    const root = this.roots.get(rootPid)
    if (!root)
      return Promise.reject(new ProcessError(ProcessErrno.SRCH, "process owner root is retired"))
    return this.host.signalJob(root.key, job, signal)
  }

  private handleSignalNotice(notice: OwnerSignalNotice): void {
    const rootPid = this.rootKeyToPid.get(notice.root)
    if (rootPid === undefined) {
      if (notice.fatalPids.length > 0)
        throw new ProcessError(ProcessErrno.SRCH, "process owner root is retired")
      return
    }
    const root = this.roots.get(rootPid)
    this.broker.signalNotice(
      root ? workerProcessDirectoryId(root.transport) : undefined,
      notice.pids,
      notice.fatalPids,
      notice.signal,
    )
  }

  /** A canonical attach under a root the owner serves reaches that root's directory. */
  pipeRegistered(rootPid: number, pipe: PipeSharedHandle): void {
    const root = this.rootKey(rootPid)
    if (root !== undefined) this.host.pipeRegistered(root, pipe)
  }

  pipeRetired(rootPid: number, id: string): void {
    const root = this.rootKey(rootPid)
    if (root !== undefined) this.host.pipeRetired(root, id)
  }

  private attachPipe(handle: unknown, rootPid: number): PipeNoticeDisposition {
    return this.broker.attachPipe(handle as PipeEndpointHandle, rootPid).closed
      ? "closed"
      : "accepted"
  }

  /**
   * A launch payload's attachment, from its image's join. Rejects when the page refuses the
   * payload as a start failure.
   */
  private async join(payload: OwnerSpawnLaunchPayload): Promise<SpawnAttachment | undefined> {
    const attachment = await this.host.joins.payload(
      payload.sourceImage,
      payload.id,
      payload.attachment,
    )
    this.host.retainAttachmentBacking(payload.transport, attachment)
    return attachment
  }

  retryStop(): void {
    this.host.retryStop()
    this.sweepPending()
  }

  /**
   * §4.6: fence the owner's authority lane and, once the owner is proven stopped, revoke and
   * collect any unpublished turn-P enrollments. Retains registry references across a failed
   * stop so a later successful retry still sweeps them.
   */
  async fenceAndSweep(): Promise<void> {
    this.capturePendingSweeps()
    try {
      await this.host.fenceAuthorityLane()
    } catch (fenceError) {
      if (!this.fenceReported) {
        this.fenceReported = true
        this.broker.report(fenceError)
      }
    }
    this.sweepPending()
  }

  dispose(teardown: () => Promise<void>): Promise<void> {
    if (this.disposal) return this.disposal
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    this.disposal = promise
    const fail = (error: unknown) => {
      if (this.host.stopFailure) this.disposal = undefined
      reject(error)
    }
    const earlierFailure = this.host.stopFailure
    const pending = teardown()
    // Suspension may already have retried an owner that faulted before disposal.
    if (!earlierFailure || earlierFailure === this.host.stopFailure) this.retryStop()
    void pending.then(() => this.finishDisposal(resolve, fail), fail)
    return promise
  }

  /**
   * True once teardown or fault handling has fenced the authority lane AND both the process
   * owner Worker exit and the kernel fence are proven.
   */
  get provenClosed(): boolean {
    return this.disposalFenced && this.host.ownerStopped && this.host.kernelFenced
  }

  private async finishDisposal(resolve: () => void, fail: (error: unknown) => void): Promise<void> {
    try {
      await this.fenceAndSweep()
      this.disposalFenced = true
      this.broker.retryGroupSeals()
      const failure = this.host.stopFailure
      if (failure) {
        this.releaseAll()
        fail(new AggregateError([failure.error], "Process broker cleanup failed"))
        return
      }
      if (this.broker.unendedGroups() > 0 && !this.host.ownerStopped) {
        await this.host.ownerExitProof
        this.sweepPending()
        this.broker.retryGroupSeals()
      }
      this.releaseAll()
      if (this.broker.unendedGroups() > 0 && this.host.kernelFenced) {
        fail(new Error("Memory groups remain unended after process owner exit"))
        return
      }
      resolve()
    } catch (error) {
      this.releaseAll()
      fail(error)
    }
  }

  /**
   * Admission's first step for a runtime or command root: charge its image's request area
   * before `install` installs the root. A denied charge throws with nothing installed, and a
   * failed install returns the area.
   */
  async reserveArea(pid: number, install: () => Promise<void> | void): Promise<void> {
    if (this.areas.has(pid)) throw new Error(`Process ${pid} already has a controller`)
    this.areas.set(pid, this.host.allocateArea())
    try {
      await install()
    } catch (error) {
      this.dropArea(pid)
      throw error
    }
  }

  /** Return an area no image was registered on. */
  dropArea(pid: number): void {
    const area = this.areas.get(pid)
    this.areas.delete(pid)
    if (area) this.host.releaseArea(area)
  }

  private takeArea(pid: number): OwnerRequestArea {
    const area = this.areas.get(pid)
    if (!area) throw new ProcessError(ProcessErrno.SRCH, "process is not an adopted runtime root")
    this.areas.delete(pid)
    return area
  }

  /** Post root `key`'s directory to the fs kernel's `/proc`, counted as one more mapper of it. */
  private mapProcfsDirectory(
    key: number,
    transport: WorkerProcessTransport,
  ): (dropped: Promise<void>) => void {
    const filesystem = this.broker.options.filesystem
    if (!filesystem.setProcessDirectory) return () => {}
    const procfsDropped = this.broker.kernelMapsDirectory(transport)
    // Only the drop's settlement matters: a failed map is a kernel failure the drop waits out.
    void filesystem.setProcessDirectory(key, transport.directory).catch(() => {})
    return procfsDropped
  }

  registerRoot(transport: WorkerProcessTransport): void {
    const template = filesystemIdentity(transport)
    const data = transport.data as { readonly ttyTable?: { readonly buffer: SharedArrayBuffer } }
    if (data?.ttyTable?.buffer) {
      this.broker.options.filesystem.setTtyTable?.(template.contextKey, data.ttyTable.buffer)
    }
    const key = this.host.registerRoot(transport, template)
    const procfsDropped = this.mapProcfsDirectory(key, transport)
    this.roots.set(transport.pid, { key, template, transport, procfsDropped })
    this.rootKeyToPid.set(key, transport.pid)
    this.templates.set(key, template)
  }

  /**
   * A command root's own image, on the area its admission charged; the page spawns for it on
   * that lane with `commandSpawn`. It cannot fail on allocation.
   */
  registerCommandImage(transport: WorkerProcessTransport): void {
    const root = this.roots.get(transport.pid)!
    const area = this.takeArea(transport.pid)
    this.images.set(
      transport.pid,
      this.host.registerImage(root.key, transport, root.template, ImageHolder.COMMAND, area),
    )
  }

  /** The owner channel of an adopted root's image, registered on first use. */
  channel(pid: number, transport: WorkerProcessTransport | undefined): ProcessOwnerChannel {
    const existing = this.images.get(pid)
    if (existing?.channel) return existing.channel
    const root = this.roots.get(pid)
    if (!root || !transport || existing)
      throw new ProcessError(ProcessErrno.SRCH, "process is not an adopted runtime root")
    const image = this.host.registerImage(
      root.key,
      transport,
      root.template,
      ImageHolder.EMBEDDER,
      this.takeArea(pid),
    )
    this.images.set(pid, image)
    return image.channel
  }

  /** A command root's own image channel; its pipe notices go on its attachment port. */
  /**
   * A command root's pipe notices. They go on its image's attachment port, as a guest's do,
   * since a lane publication can overtake any control message.
   */
  commandPipeNotice(pid: number): (handle: PipeEndpointHandle) => void {
    const image = this.images.get(pid)
    if (!image) throw new ProcessError(ProcessErrno.SRCH, "command root is not admitted")
    const attachments = ownerAttachmentPort(image.channel)
    return (handle) => attachments.postPipe(handle)
  }

  /**
   * A command root's host spawn: `spawn` publishes on the command image's own request area,
   * as a guest does, and waits on its directory. Rejected at once on an owner fault, disposal
   * or the image's retirement.
   */
  commandSpawn(pid: number, spawn: HostSpawn): Promise<number> {
    const image = this.images.get(pid)
    if (!image)
      return Promise.reject(new ProcessError(ProcessErrno.SRCH, "command root is not admitted"))
    return this.host.hostSpawn(image.key, () => spawn(image.channel))
  }

  private requireRootKey(pid: number): number {
    const root = this.roots.get(pid)
    if (!root) throw new ProcessError(ProcessErrno.SRCH, "command root is not admitted")
    return root.key
  }

  hostTtyOpen(
    pid: number,
    cols: number,
    rows: number,
  ): Promise<{ readonly slot: number; readonly generation: number; readonly endpointId: number }> {
    return this.host.hostTtyOpen(this.requireRootKey(pid), cols, rows)
  }

  hostTtyWrite(pid: number, endpointId: number, bytes: Uint8Array): Promise<number> {
    return this.host.hostTtyWrite(this.requireRootKey(pid), endpointId, bytes)
  }

  hostTtyRead(
    pid: number,
    endpointId: number,
    maxBytes: number,
  ): {
    readonly id: number
    readonly promise: Promise<{ readonly bytes: Uint8Array; readonly eof: boolean }>
  } {
    return this.host.hostTtyRead(this.requireRootKey(pid), endpointId, maxBytes)
  }

  hostTtyReadCancel(pid: number, id: number): void {
    const root = this.roots.get(pid)
    if (root) this.host.hostTtyReadCancel(root.key, id)
  }

  hostTtyResize(pid: number, endpointId: number, cols: number, rows: number): void {
    const root = this.roots.get(pid)
    if (root) this.host.hostTtyResize(root.key, endpointId, cols, rows)
  }

  hostTtyClose(pid: number, endpointId: number): void {
    const root = this.roots.get(pid)
    if (root) this.host.hostTtyClose(root.key, endpointId)
  }

  /**
   * Route a safely exited child confirmation through ProcessOwner when `handle.directory` belongs
   * to a live adopted root; returns `null` when no live owner serves that directory so the caller
   * can fall back to direct confirmation.
   */
  confirmProcess(
    handle: DirectoryHandle,
    retire = false,
  ): Promise<{ readonly pid: number; readonly job: number; readonly autoReaped: boolean }> | null {
    if (this.failure !== undefined || this.disposal) return null
    const directoryId = workerProcessDirectoryId(handle)
    for (const root of this.roots.values()) {
      if (workerProcessDirectoryId(root.transport) !== directoryId) continue
      return this.host.confirmProcess(root.key, handle.slot, handle.pid, retire)
    }
    return null
  }

  /** A launched guest image of an adopted root's tree, or undefined once the owner faulted. */
  image(
    transport: WorkerProcessTransport,
    filesystem: FilesystemIdentity,
    extra?: OwnerImageRegistration,
  ) {
    const root = this.roots.get(workerProcessState(transport).rootPid)
    if (!root || this.failure !== undefined) return undefined
    const rootData = root.transport.data as {
      readonly ttyTable?: { readonly buffer: SharedArrayBuffer }
    }
    if (rootData?.ttyTable?.buffer) {
      this.broker.options.filesystem.setTtyTable?.(filesystem.contextKey, rootData.ttyTable.buffer)
    }
    const registered = this.host.registerImage(
      root.key,
      transport,
      filesystem,
      ImageHolder.GUEST,
      undefined,
      extra,
    )
    for (const resource of transport.resources) {
      if (isWorkerTtyDescriptorToken(resource) && resource.transferId !== undefined) {
        this.ttyTransferRoots.delete(resource.transferId)
      }
    }
    return registered
  }

  /** Thread image `key` ran its start section: the owner answers its spawn and lets it enter. */
  threadReady(key: number): void {
    this.host.threadReady(key)
  }

  /** The image for `thread-spawn` ticket `ticket` was never bound: the owner drops the reservation. */
  threadFailed(ticket: number): void {
    this.host.threadFailed(ticket)
  }

  /** Resolves `true` once the process owner proved it dropped the root; see `releaseRoot`. */
  release(pid: number): Promise<boolean> {
    this.dropArea(pid)
    const root = this.roots.get(pid)
    if (!root) return Promise.resolve(false)
    const image = this.images.get(pid)
    this.images.delete(pid)
    this.roots.delete(pid)
    this.rootKeyToPid.delete(root.key)
    this.templates.delete(root.key)
    for (const [transferId, ownerRoot] of this.ttyTransferRoots) {
      if (ownerRoot === root.key) this.ttyTransferRoots.delete(transferId)
    }
    this.broker.options.filesystem.setTtyTable?.(root.template.contextKey, null)
    const drop = this.broker.options.filesystem.setProcessDirectory?.(root.key, null)
    if (drop) root.procfsDropped(drop)
    this.receipts.forgetRoot(root.key)
    try {
      // The owner's acknowledgement only fulfills; releasing the root does not wait for it.
      if (image) void this.host.retireImage(image.key)
      return this.host.releaseRoot(root.key)
    } catch (error) {
      // Suspension closes registration traffic. The host retains the Worker's backing.
      if (this.host.failed === undefined && !this.broker.suspended()) this.broker.report(error)
      return Promise.resolve(false)
    }
  }

  private releaseAll(): void {
    for (const pid of this.roots.keys()) void this.release(pid)
  }

  /**
   * The owner's fault, latched the moment the page receives it, before teardown starts. The
   * owner host wakes every root directory in the same turn, so a command waiting on its
   * directory sees it without subscribing to anything.
   */
  fault(): { readonly error: unknown } | undefined {
    return this.failure === undefined ? undefined : { error: this.failure }
  }

  /** Suspension or retirement reports these failures. Fault teardown also joins the same fences. */
  noteFenceFailure(error: unknown): void {
    this.faultFenceFailures?.add(error)
  }

  /** Settles once the latched fault has torn the process layer down. Await only after `fault()`. */
  faultSettled(): Promise<unknown> {
    return this.faultTeardown.promise
  }

  /**
   * Turn P enrolls a child in its root's pipe registry and reserves its ring ends; turn C
   * publishes its directory row and arms `STAMP_WITNESS` before posting its launch payload.
   * A fault or disposal before delivery leaves either an unpublished enrollment or a published
   * child that never acquired a page receipt: revoke and collect its pipe enrollment and settle
   * its exact witness once both the owner stop and authority-lane fence are proven.
   */
  private capturePendingSweeps(): void {
    for (const [rootPid, root] of this.roots) {
      if (
        this.sweptRoots.has(rootPid) ||
        this.pendingSweeps.has(rootPid) ||
        !this.host.rootMayBeServed(root.key)
      )
        continue
      this.pendingSweeps.set(rootPid, {
        registry: this.broker.pipeRegistry(rootPid),
        transport: root.transport,
        received: new Set(this.receipts.receivedPids(root.key)),
      })
    }
  }

  private sweepPending(): void {
    // Both proofs must hold: the owner is proven stopped and its authority lane is fenced.
    if (!this.host.kernelFenced || !this.host.ownerStopped) return
    for (const [rootPid, pending] of this.pendingSweeps) {
      this.pendingSweeps.delete(rootPid)
      this.sweptRoots.add(rootPid)
      this.sweepRoot(rootPid, pending.registry, pending.transport, pending.received)
    }
  }

  private sweepRoot(
    rootPid: number,
    registry: PipePublicationRegistry | undefined,
    transport: WorkerProcessTransport,
    received: ReadonlySet<number>,
  ): void {
    const unreceived = armedDirectoryStampUnits(transport.directory).filter(
      (unit) =>
        unit.pid !== rootPid &&
        !received.has(unit.pid) &&
        !this.receipts.knows(unit.pid) &&
        !this.broker.registered(unit.pid),
    )
    const unreceivedPids = new Set(unreceived.map((unit) => unit.pid))
    const failedPids = new Set<number>()
    if (registry) {
      for (const pid of registry.enrolledPids()) {
        if (!this.sweepEnrollment(registry, rootPid, transport, pid, unreceivedPids))
          failedPids.add(pid)
      }
    }
    for (const unit of unreceived) {
      if (!failedPids.has(unit.pid)) releaseDirectoryStampUnit(unit)
    }
  }

  /** Build exec TTY transfer hooks bound to `images` for `ExecStaging`. */
  execTtyHooks(images: () => { ownerImageKey(pid: number): number | undefined }) {
    return {
      retainTransfer: (source: WorkerProcessTransport, endpointId: number) => {
        const state = workerProcessState(source)
        const imageKey = images().ownerImageKey(source.pid) ?? this.imageKey(source.pid)
        if (imageKey === undefined) {
          return Promise.reject(
            new ProcessError(ProcessErrno.SRCH, "exec source image is not registered"),
          )
        }
        return this.retainTtyTransfer(state.rootPid, imageKey, endpointId)
      },
      releaseTransfer: (transferId: number) => this.releaseTtyTransfer(transferId),
    }
  }

  private sweepEnrollment(
    registry: PipePublicationRegistry,
    rootPid: number,
    transport: WorkerProcessTransport,
    pid: number,
    unreceivedPids: ReadonlySet<number>,
  ): boolean {
    // The kernel FIFO holder row outlives the root for foreign openers; its ledger collects it.
    if (
      pid === rootPid ||
      pid === KERNEL_FIFO_HOLDER_PID ||
      this.receipts.knows(pid) ||
      (!unreceivedPids.has(pid) && findDirectoryProcess(transport, pid) !== undefined)
    )
      return true
    try {
      registry.revoke(pid)
      registry.collectProcess(pid)
      return true
    } catch (error) {
      this.broker.report(error)
      return false
    }
  }

  /**
   * §4.7: the owner stop was attempted, the fault word set and the requests rejected. Close
   * admission, fence its kernel lane, settle every receipt, then tear the process layer down
   * as runtime disposal does, so every running process retires and releases its filesystem
   * identity, report the fault, and forget every root the dead owner served.
   */
  private enterFault(error: unknown): void {
    this.failure = error
    const fenceFailures = new Set<unknown>()
    this.faultFenceFailures = fenceFailures
    void (async () => {
      await this.fenceAndSweep()
      await this.receipts.fence(true).catch((failure: unknown) => this.broker.report(failure))
      this.disposalFenced = true
      this.broker.retryGroupSeals()
      const teardown = this.broker.dispose()
      this.broker.report(error)
      await teardown.catch((failure: unknown) => {
        if (!fenceFailures.has(failure)) this.broker.report(failure)
      })
    })()
      .catch((teardown: unknown) => this.broker.report(teardown))
      .finally(() => {
        this.releaseAll()
        this.faultFenceFailures = undefined
        this.faultTeardown.resolve(error)
      })
  }
}
