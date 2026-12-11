import { UnprovenWorkers } from "./worker-observation.js"
import { RECHECK_MS } from "../../core/lifetime.js"
import { commandRootReleased } from "../command-owner.js"
import { checkGuestImage } from "./guest-admission.js"
import { filesystemIdentity } from "./descriptor-transport.js"
import { HeldLanes } from "./held-lanes.js"
import { HeldLifetimes } from "./held-lifetimes.js"
import { KernelMappedPipes, MappedDirectories } from "./mapped-directories.js"
import { WorkerStartError } from "../../proc/start-diagnostic.ts"
import { requireGroupPlan } from "../../link/issuance.js"
import { rememberOriginalGraphicsGrant, retainGraphicsControls } from "./graphics-launch.js"
import type { GraphicsGrant } from "../display/protocol.js"
import { allocateSharedControl } from "../../memory/control.js"
import {
  bytes,
  GroupPlan,
  type ProcessGuestPlan,
  type ProcessPlan,
  type RuntimeReservations,
} from "../../memory/reservations.js"
import type { NetworkEgress } from "../net/outbound.js"
import { ProcessEgress } from "./network-egress.js"
import { SocketLaneManager } from "./socket-lanes.js"
import {
  allocateImageControlBuffers,
  ExecUnmappingWaiters,
  registerOwnerWithThreadPark,
  ThreadParkManager,
} from "./thread-park.js"
import {
  threadModuleDeclaration,
  moduleMemoryDeclarations,
  type ThreadModuleDeclaration,
} from "../../memory/declarations.js"
import { WasiThreads } from "../../memory/wasm-format.js"
import type { ThreadLaunchPayload } from "../../proc/owner/thread-spawns.ts"
import type { ThreadLaunchHost, ThreadProcessEnd } from "./threads/launch.js"
import type { ProcessThreadImages } from "./threads/images.js"
import { SenderAdmission, senderRevoked, type ChildExecAccessState } from "./sender-admission.js"
import { TerminalOutputs } from "./terminal-outputs.js"
import { CommandScopes } from "./command-scopes.js"
import { RootDirectories } from "./root-directories.js"
import { WorkerImage, type DetachedWorkerExit, type StopDrain } from "./worker-image.js"
import { claimBootstrapCapabilities } from "./bootstrap-claims.js"
import { ReadyWorkerPool } from "./worker-pool.js"
import {
  observeStart,
  processStartRecord,
  startSnapshot,
  type ProcessStartRecord,
  type ProcessStartState,
} from "../process-start.js"
import { createNotificationBridge } from "../notification-relay.js"
import type { ProcessOwnerChannel } from "./process-owner.js"
import { type RuntimeHostIdentity } from "../process-context.js"
import {
  directoryAdmissionVersion,
  commitDirectoryAdmission,
  isCollectedProcess,
} from "../../proc/directory.js"
import { controlCas, controlLoad } from "../../proc/control.js"
import {
  claimArbiterExecing,
  MAIN_THREAD_ID,
  releaseArbiterExecing,
} from "../../proc/directory/arbiter.js"
import {
  AttachmentName,
  DetachWitness,
  filesystemAttachment,
  ownerAttachment,
  parkAttachment,
  perThreadAttachment,
  socketAttachment,
  ThreadAttachmentEpoch,
  waitAttachment,
  type OwnerRegistration,
  type PostedAttachments,
  type ThreadAttachmentProvider,
} from "./thread-attachments.js"
import type {
  ImageHost,
  ImageLaunch,
  RuntimeChild,
  SharedGuestImages,
} from "./image-records.js"
import {
  type VfsConnection as FilesystemConnection,
  type VfsIdentity as FilesystemIdentity,
  isVfsIdentityRevoked as isRevoked,
} from "../../vfs/runtime-bridge.js"

import {
  type ProcessContext,
  type ProcessExit,
  type ProcessHandle,
  ProcessErrno,
  ProcessError,
} from "../../proc/types.js"
import { readOutcome, startStatus, serializeOutcome } from "../../proc/outcome.js"
import { ProcOperation } from "../../proc/owner/proc-operation.js"
import { WorkerProcessBroker } from "../../proc/worker-broker.js"
import {
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js"
import { WorkerPipeBroker } from "../../proc/worker-pipes.js"
import { PipeEndpoint } from "../../proc/pipes.js"
import { type TerminalOutputReader } from "../terminal-output.js"
import type { RuntimeWorkerRequest, RuntimeWorkerMessage } from "../worker.js"
import { preview1Launch } from "../../programs/preview1.js"
import type { OperationOwner } from "../operations/owner.js"
import type { OperationDiagnostics } from "../operations/types.js"
import type { GuestOperationBinding } from "../operations/protocol.js"

import {
  NativeReturnFollowers,
  observationKey,
  ownedAdapterHandle,
  settleStop,
  type NativeStopHandle,
} from "./native-consumers.js"
import type {
  BrowserProcessBrokerOptions,
  ProcessController,
  StagedSuccessor,
  WorkerLaunchOptions,
  WorkerMemoryObservation,
} from "./contracts.js"
import { START_PROGRESS_INITIAL } from "../worker/memory.js"
import { WorkerMessageType } from "../worker/message-types.js"
import { ExecutionKind, type ResolvedExecutable } from "../../proc/registry.js"
import { ImagePhase } from "../../proc/table.js"
import { GroupIntent } from "./group-membership.js"

/** The initial thread of a process image, the only thread attached in a non-threaded image. */
const MAIN_THREAD = Object.freeze({ tid: MAIN_THREAD_ID })

/** The thread component, once loaded: its image launcher and its process-wide stop. */
interface ThreadComponent {
  readonly images: ProcessThreadImages
  readonly stop: (host: ThreadLaunchHost, main: RuntimeChild) => Promise<void>[]
}

/** The shared memory a supervised-wait revocation notifies: its group's or its process's. */
function imageSharedMemory(child: RuntimeChild): ArrayBufferLike | undefined {
  return child.group?.group.buffer() ?? child.sharedGuest?.memory?.buffer
}

/** Caps how long cooperative exec waits for the outgoing Worker's exit proof. */
const EXEC_EXIT_PROOF_WAIT_MS = RECHECK_MS

function workerGuestPlan(options: WorkerLaunchOptions): ProcessGuestPlan {
  const memories = moduleMemoryDeclarations(options.request.module)
  if (options.memoryGroup) return { kind: "declared", memories: options.memories ?? [] }
  if (memories) return { kind: "declared", memories: memories.concat(options.memories ?? []) }
  return { kind: "undeclared" }
}

/** Owns each incarnation from local acquisition through its exact physical stop. */
export class ProcessImages {
  private readonly children = new Map<number, RuntimeChild>()
  readonly unproven = new UnprovenWorkers()
  readonly #imageStops = new Map<number, Promise<void>>()
  readonly #execUnmappingWaits = new ExecUnmappingWaiters()
  /** The thread component, loaded on the runtime's first `thread-spawn`. */
  #threadComponent?: Promise<ThreadComponent>
  #operations?: OperationOwner
  #operationsUnavailable = false

  readonly socketLanes: SocketLaneManager
  readonly threadParks: ThreadParkManager
  readonly egress: ProcessEgress

  constructor(
    private readonly options: Pick<
      BrowserProcessBrokerOptions,
      | "table"
      | "filesystem"
      | "registry"
      | "reservations"
      | "memoryGroups"
      | "notificationWorker"
      | "observeOperations"
      | "processesPrivate"
      | "activateSocketRouter"
      | "currentSocketRouter"
    >,
    private readonly owners: {
      readonly transport: WorkerProcessBroker
      readonly workers: ReadyWorkerPool
      readonly pipes: WorkerPipeBroker
      readonly rootDirectories: RootDirectories
      readonly terminalOutputs: TerminalOutputs
      readonly admission: SenderAdmission
      readonly commands: CommandScopes
      readonly signals: { registerPark(pid: number, park: Int32Array): () => void }
      readonly hostIdentity: RuntimeHostIdentity | null
    },
    private readonly host: ImageHost,
  ) {
    const isPrivate = () => options.processesPrivate?.() ?? true
    this.#lifetimes = new HeldLifetimes(options.reservations, isPrivate)
    this.threadParks = new ThreadParkManager(options.reservations, isPrivate)
    this.egress = new ProcessEgress(options.table)
    this.socketLanes = new SocketLaneManager({
      reservations: options.reservations,
      activateSocketRouter: options.activateSocketRouter,
      currentSocketRouter: options.currentSocketRouter,
      suspended: () => host.suspended(),
      report: (error) => host.report(error),
    })
  }

  /** Transports `handOut` gave away: a lane attached to one later has left the runtime too. */
  readonly #handedOut = new WeakSet<WorkerProcessTransport>()

  /** `pid`'s admitted transport, handed out: its lanes, and an exec successor's, stay charged. */
  handOut(pid: number): WorkerProcessTransport | undefined {
    const transport = this.owners.transport.get(pid)
    if (!transport) return undefined
    this.#handedOut.add(transport)
    this.#lifetimes.expose(transport.lifetime)
    this.threadParks.exposePid(pid)
    const lanes = (transport.data as { filesystem?: { contextKey: number } } | undefined)
      ?.filesystem
    if (lanes) this.options.filesystem.exposeProcess?.(lanes.contextKey)
    return transport
  }

  /** True once `transportFor` handed `transport` out. */
  handedOut(transport: WorkerProcessTransport): boolean {
    return this.#handedOut.has(transport)
  }

  readonly #workerLanes = new Set<number>()

  readonly #heldLanes = new HeldLanes(
    (pid) =>
      (this.owners.transport.get(pid)?.data as { filesystem?: { contextKey: number } } | undefined)
        ?.filesystem?.contextKey,
    (identity, unmapped) => {
      this.#workerLanes.delete(identity.contextKey)
      this.options.filesystem.releaseLanes?.(identity, unmapped)
    },
  )

  /** Every Worker that held a process's lanes stopped; see `HeldLanes`. */
  lanesStopped(
    pid: number,
    identity: Pick<FilesystemIdentity, "contextKey">,
    unmapped: boolean,
  ): void {
    this.#heldLanes.stopped(pid, identity, unmapped)
  }

  /**
   * Undo a refused child's attach. A lane its admitted transport still serves may be handed out
   * through `transportFor`, so it never joins the spare pool: it returns once that transport goes.
   */
  async rollbackSpawn(pid: number, staged: StagedSuccessor): Promise<void> {
    this.threadParks.forgetStagedLane(staged.identity.laneId)
    const served = this.#heldLanes.serves(pid, staged.identity)
    await staged.rollback(!served)
    if (served) this.lanesStopped(pid, staged.identity, true)
  }

  readonly #directories = new MappedDirectories()
  /** The pipes the fs kernel maps, counted as mappers of their roots' directories. */
  readonly kernelPipes = new KernelMappedPipes(
    this.#directories,
    (rootPid) => {
      const root = this.owners.rootDirectories.transportFor(rootPid)
      return root && workerProcessDirectoryId(root)
    },
    (rootPid) => this.owners.rootDirectories.registryFor(rootPid),
  )
  readonly #lifetimes: HeldLifetimes

  /**
   * The fs kernel maps root `transport`'s process directory for `/proc`: one more mapper of it,
   * until the drop the returned function is given settles, so a command root's refund waits for
   * the kernel too. A drop that never settles keeps the directory charged.
   */
  kernelMapsDirectory(transport: WorkerProcessTransport): (dropped: Promise<void>) => void {
    const directory = workerProcessDirectoryId(transport)
    const token = {}
    this.#directories.mapped(directory, token)
    return (dropped) => {
      void dropped.then(() => this.#directories.stopped(directory, token, true))
    }
  }

  allocateLifetime(directory: SharedArrayBuffer, pid: number): SharedArrayBuffer {
    return this.#lifetimes.allocate(directory, pid)
  }

  releaseLifetime(lifetime: SharedArrayBuffer): void {
    this.#lifetimes.releaseUnused(lifetime)
  }

  /**
   * A retired root. A command root's process directory, exec transfer buffer and pipe registry:
   * `runtime.run` minted them, so they return once the process owner dropped the root, every
   * image of its tree physically stopped, run-command let go of it, and no embedder code could
   * have reached them. Until then only weak references wait here, so a proof that never comes
   * leaves them to receipts.
   */
  rootRetired(pid: number, command: boolean, ownerDropped: Promise<boolean>): void {
    const root = this.owners.rootDirectories.transportFor(pid)
    if (!root) return
    if (!command) {
      this.#directories.forget(workerProcessDirectoryId(root))
      return
    }
    const held = Array.from(commandRootBuffers(root), ({ label, buffer }) =>
      this.options.reservations.charge(label, buffer),
    )
    const unmapped = this.#directories.unmapped(workerProcessDirectoryId(root))
    void Promise.all([ownerDropped, unmapped, commandRootReleased(root)]).then(
      ([dropped, stopped]) => {
        if (!dropped || !stopped || !this.options.processesPrivate?.()) return
        for (const charge of held) charge?.release()
      },
    )
  }

  /** Embedder code may reach `root`'s buffers: they keep their charges until their receipts. */
  exposeCommandRoot(root: WorkerProcessTransport): void {
    this.#lifetimes.exposeAll()
    this.threadParks.exposeAll()
    for (const { buffer } of commandRootBuffers(root)) this.options.reservations.expose(buffer)
  }

  /** Upgrade all live and future per-Worker park holds to externally exposed. */
  exposeAllThreadParks(): void {
    this.threadParks.exposeAll()
  }

  /** Resolve the root directory transport owning a live child with filesystem context `contextKey`. */
  rootTransportForContextKey(contextKey: number): WorkerProcessTransport | undefined {
    const rootPid = this.rootPidForContextKey(contextKey)
    return rootPid === undefined ? undefined : this.owners.rootDirectories.transportFor(rootPid)
  }

  /** The root of the live child with filesystem context `contextKey`. */
  rootPidForContextKey(contextKey: number): number | undefined {
    for (const child of this.children.values()) {
      if (child.filesystem.contextKey === contextKey) return child.identity.rootPid
    }
    return undefined
  }

  /** `pid`'s admitted transport was replaced or dropped. */
  transportChanged(pid: number): void {
    this.#heldLanes.transportChanged(pid)
    this.#lifetimes.transportChanged(pid, this.owners.transport.get(pid)?.lifetime)
  }

  /**
   * A page-hosted process's filesystem fence. No Worker of this runtime holds its lanes: once
   * the kernel let go of them, they return. An embedder's lanes are exposed and wait for receipts.
   */
  pageFilesystemFence(
    pid: number,
    controller: ProcessController | undefined,
  ): Promise<void> | undefined {
    const transport = this.owners.transport.get(pid)
    if (!transport) return
    const filesystem = filesystemIdentity(transport)
    // An adapter acknowledgement covers only its own identity, not another transport.
    if (controller?.filesystem && filesystem.sections === controller.filesystem.sections) return
    // A Worker-owned lane is released only by that Worker's own exit proof, even after exec
    // replacement removed the outgoing child entry from `this.children`.
    if (this.#workerLanes.has(filesystem.contextKey))
      return this.options.filesystem.quiesce(filesystem)
    const stopped = () => this.lanesStopped(pid, filesystem, true)
    return this.options.filesystem.quiesce(filesystem).then(stopped)
  }

  has(pid: number): boolean {
    return this.children.has(pid)
  }
  ownerImageKey(pid: number): number | undefined {
    return this.children.get(pid)?.ownerImage
  }

  /** A spawn's executable as the parent image's launch names it. */
  executableName(parentPid: number, executable: string): string {
    const name = this.children.get(parentPid)?.executableName
    return name ? name(executable) : executable
  }

  get size(): number {
    return this.children.size
  }

  pids(): IterableIterator<number> {
    return this.children.keys()
  }

  rootPids(): Iterable<number> {
    return Array.from(this.children.values(), (child) => child.identity.rootPid)
  }

  controller(pid: number): ProcessController | undefined {
    return this.children.get(pid)?.controller
  }

  capturedControllerStop(pid: number): (() => void | Promise<void>) | undefined {
    return this.children.get(pid)?.capturedControllerStop
  }

  controllerNativeStop(pid: number): NativeStopHandle | undefined {
    return this.children.get(pid)?.controllerNativeStop
  }

  controllerNativeReturn(pid: number): NativeReturnFollowers | undefined {
    return this.children.get(pid)?.controllerNativeReturn
  }

  registerController(
    pid: number,
    controller: ProcessController,
    revoke: () => void,
    capturedStop: (() => void | Promise<void>) | undefined,
  ): boolean {
    const child = this.children.get(pid)
    if (!child) return false
    child.revokeController = revoke
    child.controller = controller
    child.capturedControllerStop = capturedStop
    return true
  }

  bindControllerStop(
    pid: number,
    returned: NativeReturnFollowers,
    captured: NativeStopHandle,
  ): void {
    const child = this.children.get(pid)
    if (!child) throw new Error("Controller image disappeared during capture")
    child.controllerNativeReturn = returned
    child.controllerNativeStop = captured
  }

  revokeController(pid: number): boolean {
    const child = this.children.get(pid)
    if (!child) return false
    child.revokeController?.()
    return true
  }

  childExecAccessState(pid: number, generation: number): ChildExecAccessState | undefined {
    const child = this.children.get(pid)
    if (!child) return undefined
    return {
      active:
        child.generation === generation &&
        this.currentChild(child) &&
        !this.host.suspended() &&
        !isRevoked(child.filesystem) &&
        this.options.table.get(pid)?.image.phase === ImagePhase.CURRENT,
      hostPrograms: child.transport.hostPrograms,
      filesystemContextKey: child.filesystem.contextKey,
    }
  }

  /**
   * The broker releases this image's port peers next: suspension, signal delivery and child exit
   * revoke its filesystem right after this. See settlePorts.
   */
  releasePorts(pid: number): void {
    this.cancelExecWait(pid)
    const child = this.children.get(pid)
    if (child) this.settlePorts(child)
    this.disposeNotifications(child)
  }

  acknowledged(pid: number): boolean | undefined {
    return this.children.get(pid)?.acknowledged
  }

  canConfirmExit(pid: number): boolean | undefined {
    const child = this.children.get(pid)
    if (!child) return
    // A threaded process stays unacknowledged until its stop fences every image's lanes; its exit
    // is confirmed once the image that ended it reported.
    return (
      child.threads !== undefined ||
      child.sharedGuest?.ended === true ||
      child.acknowledged ||
      child.failed
    )
  }

  generation(pid: number): number | undefined {
    return this.children.get(pid)?.generation
  }

  acceptAdapter(pid: number, generation: number, handle: ProcessHandle): ProcessHandle | undefined {
    const child = this.children.get(pid)
    if (child?.generation !== generation) return
    return (child.adapter = ownedAdapterHandle(handle))
  }

  ownsOperation(pid: number, generation: number, captureId: number): boolean {
    const child = this.children.get(pid)
    return child?.generation === generation && child.operationCapture === captureId
  }

  observedStart(record: ProcessStartRecord): boolean {
    return this.children.get(record.pid)?.start === record
  }

  diagnosticStderr(pid: number): PipeEndpoint | undefined {
    return this.children.get(pid)?.startupStderr
  }

  groupAcquisition(pid: number, key: string): boolean | undefined {
    const child = this.children.get(pid)
    if (!child || observationKey(child.transport) !== key || !this.currentChild(child)) return
    return !!child.launch.pending?.acquiring
  }

  groupIntent(pid: number): GroupIntent | undefined {
    const child = this.children.get(pid)
    if (child?.launch.pending) return GroupIntent.PENDING
    if (child && this.currentChild(child) && !child.failed) return GroupIntent.CURRENT
  }

  quiesceFinal(pid: number): void | Promise<void> {
    const child = this.children.get(pid)
    if (!child || child.finalQuiet) return
    return (child.finalFence ??= Promise.resolve(this.imageFence(child))
      .then(() => this.owners.commands.joinExec(child.transport))
      .then(() => {
        this.host.collect(pid)
        child.finalQuiet = true
      }))
  }

  fenceThread(
    pid: number,
    controller: ProcessController | undefined,
    pending: Promise<void>[],
  ): Promise<void> | undefined {
    const child = this.children.get(pid)
    if (!child?.threads) return
    const adapterFence = controller?.quiesce?.()
    if (adapterFence) pending.push(adapterFence)
    pending.push(child.threads.then((owner) => (owner ? owner.fence() : this.quiesceChild(child))))
    if (controller?.filesystem && controller.filesystem.sections !== child.filesystem.sections)
      pending.push(this.options.filesystem.quiesce(controller.filesystem))
    return Promise.all(pending).then(() => {})
  }

  filesystemFence(pid: number): void | Promise<void> {
    const child = this.children.get(pid)
    if (child) return this.quiesceChild(child)
  }

  fences(): Promise<void>[] {
    return Array.from(
      this.children.values(),
      (child) => child.finalFence ?? child.fence ?? Promise.resolve(),
    )
  }

  stopFor(pid: number): Promise<void> | undefined {
    const child = this.children.get(pid)
    return child && this.stop(child)
  }

  async stopReplacing(
    pid: number,
    generation: number,
    active: () => boolean = () => true,
  ): Promise<void> {
    const child = this.children.get(pid)
    if (!child || child.generation !== generation)
      throw new Error("replacement lost its image owner")
    await this.stopPhysical(child, true)
    const unmapping = child.unmapping
    child.unmapping = undefined
    if (!unmapping || !active() || this.host.suspended()) return
    await this.#execUnmappingWaits.wait(
      pid,
      unmapping,
      EXEC_EXIT_PROOF_WAIT_MS,
      () => active() && !this.host.suspended(),
    )
  }

  cancelExecWait(pid: number): void {
    this.#execUnmappingWaits.cancel(pid)
  }

  cancelExecWaits(): void {
    this.#execUnmappingWaits.cancelAll()
  }

  pendingStop(pid: number): Promise<void> | undefined {
    return this.#imageStops.get(pid)
  }

  forgetStop(pid: number): void {
    this.#imageStops.delete(pid)
  }

  stops(): IterableIterator<number> {
    return this.#imageStops.keys()
  }

  stopAll(): Promise<void>[] {
    this.cancelExecWaits()
    return Array.from(this.children.values(), (child) =>
      Promise.resolve().then(() => this.stop(child)),
    )
  }

  wake(): void {
    this.threadParks.wakeAll()
    for (const child of this.children.values()) {
      child.controller?.wake?.()
      child.wake?.()
    }
  }

  private captureOperations(
    child: RuntimeChild,
    options: WorkerLaunchOptions,
    operations: OperationOwner | undefined,
  ): GuestOperationBinding | undefined {
    if (!operations || options.memoryGroup || options.memories?.length) return
    const memories = moduleMemoryDeclarations(options.request.module)
    if (memories?.length !== 1 || memories[0]?.kind !== "private") return
    try {
      const binding = operations.enroll(child.identity.pid, child.generation)
      if (binding) child.operationCapture = binding.captureId
      return binding
    } catch {
      return
    }
  }
  /** Includes pending/failed physical cleanup. Each result is a fresh, authority-free snapshot. */
  workerMemory(): readonly WorkerMemoryObservation[] {
    return this.unproven.observe(this.children.values())
  }
  /**
   * The start step each live launch reached, with page timestamps: a hung start names its
   * stuck step. Fresh authority-free snapshots; see docs/process-observation.md, "Start states".
   */
  startStates(): ProcessStartState[] {
    const states: ProcessStartState[] = []
    for (const child of this.children.values()) {
      if (child.workerImage?.guestEnded || child.failed || child.stopped) continue
      observeStart(child.start, child.memory, child.context.outcome)
      states.push(startSnapshot(child.start))
    }
    return states
  }
  private workerPlan(
    context: ProcessContext,
    options: WorkerLaunchOptions,
    shared?: SharedGuestImages,
  ): ProcessPlan {
    const guest: ProcessGuestPlan = shared
      ? { kind: "shared-alias", alias: shared.alias, owner: shared.backing.owner }
      : workerGuestPlan(options)
    const group = this.workerGroupPlan(options)
    return {
      pid: context.pid,
      executable: context.request.executable,
      guest,
      group,
      connection: true,
      controls: true,
    }
  }
  private workerGroupPlan(options: WorkerLaunchOptions): ProcessPlan["group"] {
    if (options.memoryGroup !== "new") return options.memoryGroup ? GroupPlan.JOIN : GroupPlan.NONE
    return {
      create: this.options.reservations.sizing.groupShape(this.options.memoryGroups?.maximumPages),
    }
  }
  async prepareOperationDiagnostics(): Promise<void> {
    try {
      const { OperationOwner } = await import("../operations/owner.js")
      this.#operations = new OperationOwner(
        (length) =>
          this.options.reservations.buffer("control", {
            kind: "fixed-buffer",
            length: bytes(length),
          }),
        ({ pid, generation, captureId }) => this.ownsOperation(pid, generation, captureId),
      )
    } catch {
      this.#operationsUnavailable = true
    }
  }

  operationDiagnostics(): OperationDiagnostics {
    if (!this.options.observeOperations) return { status: "disabled" }
    try {
      return (
        this.#operations?.snapshot() ?? {
          status: this.#operationsUnavailable ? "unavailable" : "empty",
        }
      )
    } catch {
      return { status: "unavailable" }
    }
  }

  launchWorker<T extends RuntimeWorkerRequest>(
    context: ProcessContext,
    options: WorkerLaunchOptions<T>,
  ): ProcessHandle {
    const graphicsOwner = options.graphics
    let graphicsReleased = false
    const graphics: GraphicsGrant | undefined = graphicsOwner && {
      connection: graphicsOwner.connection,
      dispose() {
        if (graphicsReleased) return
        graphicsReleased = true
        graphicsOwner.dispose()
      },
      retired: () => graphicsOwner.retired(),
    }
    if (graphics && graphicsOwner) rememberOriginalGraphicsGrant(graphics, graphicsOwner)
    const owner = options.network
    let released = false
    const network = owner && {
      connection: owner.connection,
      dispose() {
        if (released) return
        released = true
        owner.dispose()
      },
    }
    try {
      checkGuestImage(this.options.table, context.pid, context.generation)
      const egress = this.egress.prepare(context.pid, options.networkEgress)
      if (options.memoryGroup)
        requireGroupPlan(
          options.request.module,
          "linkPlan" in options.request ? options.request.linkPlan : undefined,
        )
      if (readOutcome(context.outcome))
        throw new ProcessError(ProcessErrno.SRCH, "process exited before worker admission")
      const threaded = threadModuleDeclaration(options.request.module)
      if (threaded && (graphics || options.memoryGroup))
        throw new Error("A threaded guest takes no graphics grant or memory group")
      if (
        !threaded &&
        WebAssembly.Module.imports(options.request.module).some(
          (entry) => entry.module === WasiThreads.Module && entry.name === WasiThreads.Spawn,
        )
      )
        throw new Error("Threaded Preview 1 requires validated source bytes")
      return this.launchOwnedWorker(
        context,
        { ...options, network, graphics },
        options[preview1Launch] === true ? this.#operations : undefined,
        egress,
        threaded,
      )
    } catch (error) {
      if (
        !this.children.has(context.pid) &&
        context.execution?.kind !== ExecutionKind.HOST &&
        this.options.table.get(context.pid)?.image.execution?.kind !== ExecutionKind.HOST &&
        typeof error === "object" &&
        error !== null
      )
        this.host.neverConstructed(error, context.pid)
      try {
        graphics?.dispose()
      } catch (cleanup) {
        this.host.report(cleanup)
      }
      try {
        network?.dispose()
      } catch (cleanup) {
        this.host.report(cleanup)
      }
      throw error
    }
  }
  private launchThreadWorker(
    context: ProcessContext,
    options: WorkerLaunchOptions,
    declaration: NonNullable<ReturnType<typeof threadModuleDeclaration>>,
    egress: NetworkEgress | undefined,
  ): ProcessHandle {
    const { threaded: urls, cleanup } = options
    if (
      !urls ||
      options.memoryGroup ||
      options.network ||
      options.memories?.length ||
      !options.request.interruptible
    )
      throw new Error("Threaded Preview 1 requires the explicit source-admitted thread launcher")
    if (this.host.suspended()) throw new Error("Process broker is disposed")
    const transport = this.owners.transport.get(context.pid)
    if (!transport || transport.generation !== context.generation || this.children.has(context.pid))
      throw new Error("process has no available worker transport")
    const state = workerProcessState(transport)
    const filesystem = filesystemIdentity(transport)
    this.owners.rootDirectories.bindPipeRegistry(transport)
    const memory = new BigInt64Array(allocateSharedControl(8))
    Atomics.store(memory, 0, START_PROGRESS_INITIAL)
    const launch = this.host.launchState(context)
    const child: RuntimeChild = {
      generation: context.generation,
      transport,
      launch,
      start: launch.pending?.start ?? processStartRecord(context),
      nativeReturned: this.host.nativeReturn(context.pid),
      memory,
      filesystem,
      context,
      cleanup,
      identity: {
        pid: state.pid,
        parentPid: state.parentPid,
        rootPid: state.rootPid,
        job: state.job,
        directory: workerProcessDirectoryId(transport),
      },
      directoryToken: {},
      acknowledged: false,
      failed: false,
      stopped: false,
    }
    this.captureImageState(child)
    this.children.set(context.pid, child)
    this.egress.hold(context.pid, egress)
    this.#workerLanes.add(filesystem.contextKey)
    this.#directories.mapped(child.identity.directory, child.directoryToken)
    this.#lifetimes.workerMapped(transport.lifetime)
    context.registerRevocation(() => {
      this.options.filesystem.revoke(filesystem)
      void child.threads
        ?.then((owner) => owner?.terminal())
        .catch((error) => this.host.report(error))
    })
    child.threads = import("../../thread/runtime-owner.js").then(({ RuntimeThreadOwner }) =>
      RuntimeThreadOwner.create({
        context,
        transport,
        declaration,
        urls,
        reservations: this.options.reservations,
        connect: () => this.options.filesystem.connect(filesystem),
        connectSibling: this.options.filesystem.connectSibling
          ? () => this.options.filesystem.connectSibling!(filesystem)
          : undefined,
        detachSibling: this.options.filesystem.detachSibling
          ? (sibling) => this.options.filesystem.detachSibling!(sibling)
          : undefined,
        filesystemFence: () => this.options.filesystem.quiesce(filesystem),
        nativeReturned: () => child.nativeReturned?.(),
        cleanup: () => {
          const dispose = child.cleanup
          child.cleanup = undefined
          dispose?.()
        },
        failed: (error) => {
          this.host.report(error)
          if (startStatus(context.outcome) === 0) context.fail(error)
          else context.startFailed(error)
        },
      }),
    )
    void child.threads.catch((error) => {
      child.failed = true
      context.startFailed(error)
    })
    this.host.watch()
    return { terminate: () => this.stop(child) }
  }
  private launchOwnedWorker<T extends RuntimeWorkerRequest>(
    context: ProcessContext,
    options: WorkerLaunchOptions<T>,
    diagnostics: OperationOwner | undefined,
    egress: NetworkEgress | undefined,
    threaded?: ThreadModuleDeclaration,
  ): ProcessHandle {
    if (this.host.suspended()) {
      options.network?.dispose()
      throw new Error("Process broker is disposed")
    }
    const transport = this.owners.transport.get(context.pid)
    if (
      !transport ||
      transport.generation !== context.generation ||
      this.children.has(context.pid)
    ) {
      options.network?.dispose()
      throw new Error(
        !transport ? "process has no admitted worker transport" : "process already has a worker",
      )
    }
    const state = workerProcessState(transport)
    const sharedGuest = threaded && this.createSharedGuest(context, transport, threaded, options)
    let ticket: ReturnType<RuntimeReservations["admit"]>
    try {
      ticket = this.options.reservations.admit(this.workerPlan(context, options, sharedGuest))
    } catch (error) {
      if (sharedGuest) this.abandonSharedGuest(sharedGuest)
      throw error
    }
    if (options.graphics) retainGraphicsControls(ticket, options.graphics)
    const filesystem = filesystemIdentity(transport)
    let buffers: ReturnType<typeof allocateImageControlBuffers>
    try {
      buffers = allocateImageControlBuffers(this.threadParks, filesystem.laneId, context.pid)
    } catch (error) {
      ticket.abort()
      if (sharedGuest) this.abandonSharedGuest(sharedGuest)
      throw error
    }
    const { memory, claim, threadPark, preAttachedVfs } = buffers
    // Record cleanup ownership before either connection or Worker construction can throw.
    const launch = this.host.launchState(context)
    const start = launch.pending?.start ?? processStartRecord(context)
    const workerImage = new WorkerImage(start, memory, claim, context.outcome, this.owners.pipes, {
      releasesLost: () =>
        this.host.report(
          new Error(
            `process ${context.pid} stopped inside its lane's pipe or terminal releases; their ring ` +
              "references wait for the process's endpoint revocation at exit, and a terminal hold " +
              "ends with the replaced image's owner epoch",
          ),
        ),
    })
    const child: RuntimeChild = {
      generation: context.generation,
      transport,
      launch,
      start,
      nativeReturned: this.host.nativeReturn(context.pid),
      ticket,
      memory,
      identity: {
        pid: state.pid,
        parentPid: state.parentPid,
        rootPid: state.rootPid,
        job: state.job,
        directory: workerProcessDirectoryId(transport),
      },
      directoryToken: {},
      filesystem,
      context,
      workerImage,
      threadPark,
      acknowledged: false,
      failed: false,
      stopped: false,
      cleanup: options.cleanup,
      network: options.network,
      graphics: options.graphics,
      wake: options.wake,
      ...(options.executableName ? { executableName: options.executableName } : {}),
      ...(sharedGuest ? { sharedGuest } : {}),
    }
    this.captureImageState(child)
    this.children.set(context.pid, child)
    this.egress.hold(context.pid, egress)
    this.#directories.mapped(child.identity.directory, child.directoryToken)
    this.#lifetimes.workerMapped(transport.lifetime)
    const operations = this.captureOperations(child, options, diagnostics)
    context.registerRevocation(() => this.disposeNetwork(child))
    let connection: FilesystemConnection
    let posted: PostedAttachments
    let output: TerminalOutputReader
    try {
      this.owners.rootDirectories.bindPipeRegistry(transport)
      output = child.output = this.owners.terminalOutputs.open(state.rootPid)
      context.registerRevocation(() => output.close())
      const stderr = context.descriptors.get(2)?.resource
      if (stderr instanceof PipeEndpoint) {
        // Imported page/worker descriptions share one close-once lifetime. Keep an independent
        // diagnostic capability through worker cleanup; bootstrap closes it at executable entry
        // so it cannot postpone ordinary guest fd2 closure or EOF.
        child.startupStderr = this.owners.pipes
          .attach(stderr.handle(), state.rootPid)
          .duplicate(stderr)
        context.registerRevocation(() => child.startupStderr!.close())
      }
      const notification = options.notificationWorker ?? this.options.notificationWorker
      if (notification !== undefined || options[preview1Launch])
        child.notifications = createNotificationBridge(notification)
      if (options.memoryGroup)
        child.group = this.host.admitGroupMember(
          context.pid,
          transport,
          options.memoryGroup,
          ticket.group,
        )
      if (readOutcome(context.outcome))
        throw new ProcessError(ProcessErrno.SRCH, "process exited before worker construction")
      const attachments = this.mainImageAttachments(child, options, { preAttachedVfs })
      child.attachments = attachments
      posted = attachments.attach(MAIN_THREAD)
      connection = posted[AttachmentName.FS] as FilesystemConnection
      // Starts the settlement, which the image fence and the physical stop join. A provider's
      // synchronous refusal fails this required revocation.
      context.registerRevocation(() => this.revokeAttachmentsNow(child))
      workerImage.construct(
        this.owners.workers,
        options.worker,
        () => {
          this.#imageStops.delete(context.pid)
          return ticket.launched()
        },
        options.graphics,
        (error) => this.host.report(error),
      )
    } catch (error) {
      // The group reservation has not been transferred to a Worker yet.
      child.group?.abort()
      ticket.abort()
      this.abortChildStartup(child)
      throw error
    }
    const processOwner = (
      posted[AttachmentName.OWNER] as { readonly channel: ProcessOwnerChannel } | undefined
    )?.channel
    const request = {
      ...options.request,
      ...(processOwner ? { processOwner } : {}),
      hostIdentity: this.owners.hostIdentity,
      memoryObservation: memory.buffer,
      controlGrant: ticket.control,
      ...claimBootstrapCapabilities(claim.buffer, {
        filesystem: connection!,
        runtimeProcess: transport,
        outcome: serializeOutcome(context.outcome),
        startupStderr: child.startupStderr?.handle(),
      }),
      observation: context.observation,
      notifications: child.notifications?.connection,
      terminalOutput: output.connection,
      network: options.network?.connection,
      socketLane: this.socketLanes.connectionOf(child.socketLane),
      parkLane: posted[AttachmentName.PARK] as SharedArrayBuffer,
      graphics: options.graphics?.connection,
      ...(sharedGuest ? { sharedMemory: this.transferSharedGuest(sharedGuest) } : {}),
    }
    const group = child.group?.launch()
    if (group) Object.assign(request, { memoryGroup: group.request })
    this.host.watch()
    workerImage.publish(request, group, operations, {
      message: (data) => this.childMessage(child, options, data),
      error: (event) => this.childError(child, event),
      publicationFailed: () => this.abortChildStartup(child),
    })
    this.socketLanes.publish(
      child.socketLane,
      child.failed,
      filesystem,
      child.ownerImage,
      this.egress.of(context.pid),
      threadPark,
    )
    return { terminate: () => this.stopWorker(child) }
  }
  /**
   * The shared memory of a threaded process's epoch, charged once at its declared maximum, and
   * the main image's alias of it.
   */
  private createSharedGuest(
    context: ProcessContext,
    transport: WorkerProcessTransport,
    declaration: ThreadModuleDeclaration,
    launch: WorkerLaunchOptions,
  ): SharedGuestImages {
    const backing = this.options.reservations.sharedGuests.create({
      ...declaration,
      owner: {
        directory: workerProcessDirectoryId(transport),
        pid: context.pid,
        generation: context.generation,
      },
    })
    try {
      const alias = backing.alias({
        kind: "image",
        thread: { ...backing.owner, tid: MAIN_THREAD_ID },
      })
      const shared: SharedGuestImages = {
        backing,
        alias,
        launch,
        threads: new Map(),
        sealed: false,
        ended: false,
      }
      // The outcome is readable until the incarnation is collected, which can precede the fence.
      context.registerRevocation(() => this.sealSharedGuest(context, shared))
      return shared
    } catch (error) {
      void backing.fence({ kind: "no-agent" }).finally(() => backing.retire())
      throw error
    }
  }
  /** A selected outcome closes the backing to new images; an exec replacement selects none. */
  private sealSharedGuest(context: ProcessContext, shared: SharedGuestImages): void {
    const winner = readOutcome(context.outcome)
    if (!winner) return
    shared.backing.seal(winner)
    shared.sealed = true
  }
  /** No Worker ever received the backing: it retires at once. */
  private abandonSharedGuest(shared: SharedGuestImages): void {
    try {
      shared.alias.abortBeforeTransfer()
    } catch (error) {
      this.host.report(error)
    }
    shared.retiring ??= shared.backing
      .fence({ kind: "no-agent" })
      .then(() => void shared.backing.retire())
      .catch((error) => this.host.report(error))
  }
  /** The main image's alias, transferred once its ticket launched. */
  private transferSharedGuest(shared: SharedGuestImages): WebAssembly.Memory {
    const { memory } = shared.alias.transfer()
    shared.memory = memory
    return memory
  }
  /**
   * A start request that never reached its Worker: release what it would have carried. The park
   * hold is the guest's from allocation, before any attachment exists, so its unposted witness is
   * given here too (it is idempotent after the park attachment's own).
   */
  private abortChildStartup(child: RuntimeChild): void {
    child.failed = true
    child.attachments?.detach(MAIN_THREAD, DetachWitness.UNPOSTED)
    child.attachments?.retire()
    if (child.sharedGuest && !child.sharedGuest.memory) this.abandonSharedGuest(child.sharedGuest)
    child.threadPark?.abortUnposted()
    this.disposeNotifications(child)
    this.disposeNetwork(child)
  }
  /**
   * The main image's attachments: park lane first (it carries the permit and is posted to every
   * other recipient), then the wait registration, socket lane, filesystem lane and owner area.
   */
  private mainImageAttachments(
    child: RuntimeChild,
    options: WorkerLaunchOptions,
    launch: { readonly preAttachedVfs: boolean },
  ): ThreadAttachmentEpoch {
    const { context, transport, filesystem } = child
    const park = child.threadPark!
    const report = (error: unknown) => this.host.report(error)
    const mainProviders: ThreadAttachmentProvider[] = [
        parkAttachment(park, (view) => this.owners.signals.registerPark(context.pid, view)),
        // The image's shared memory, which a revocation's waker notifies.
        waitAttachment(park.sab, () => imageSharedMemory(child), report),
        socketAttachment(this.socketLanes, () => {
          child.socketLane = this.socketLanes.prepare(options, transport, filesystem)
          return child.socketLane
        }),
        filesystemAttachment(
          {
            connect: () => {
              const connection = this.options.filesystem.connect(
                filesystem,
                launch.preAttachedVfs ? undefined : park.vfsHold(),
              )
              this.#workerLanes.add(filesystem.contextKey)
              return connection
            },
            revoke: () => {
              this.settlePorts(child)
              this.options.filesystem.revoke(filesystem)
              return this.quiesceChild(child)
            },
            stopped: (proven) =>
              this.lanesStopped(context.pid, { contextKey: filesystem.contextKey }, proven),
          },
          report,
        ),
        ownerAttachment({
          register: () => this.registerOwnerImage(child, transport, filesystem),
          retire: (key) => this.host.retireProcessOwnerImage(key),
          stopped: (key, proven) => this.host.processOwnerImageStopped(key, proven),
        }),
      ]
    // Each thread attaches its own lanes; a threaded process's thread component provides them.
    return new ThreadAttachmentEpoch(
      child.generation,
      mainProviders.map((provider) =>
        perThreadAttachment(provider.name, (thread) => {
          if (thread.tid === MAIN_THREAD_ID) return provider
          const threadAttachment = child.sharedGuest?.threadAttachment
          if (!threadAttachment)
            throw new ProcessError(ProcessErrno.AGAIN, "process runs no thread images")
          return threadAttachment(provider.name, thread)
        }),
      ),
      report,
    )
  }
  /**
   * The owner reserved a thread for `thread-spawn` and asks for its image. The thread component
   * builds it through the same launcher steps as its process's main image.
   */
  launchThread(payload: ThreadLaunchPayload): void {
    this.#threadComponent ??= import("./threads/launch.js").then((module) => ({
      images: module.createThreadImages(this.threadLaunchHost()),
      stop: module.stopThreadImages,
    }))
    void this.#threadComponent.then(
      (component) => component.images.launch(payload),
      (error) => {
        this.host.threadFailed(payload.ticket)
        this.host.report(error)
      },
    )
  }
  private threadLaunchHost(): ThreadLaunchHost {
    return (this.#threadHost ??= {
      reservations: this.options.reservations,
      threadParks: this.threadParks,
      socketLanes: this.socketLanes,
      filesystem: this.options.filesystem,
      workers: this.owners.workers,
      pipes: this.owners.pipes,
      terminalOutputs: this.owners.terminalOutputs,
      hostIdentity: this.owners.hostIdentity,
      images: this.host,
      registerPark: (pid, view) => this.owners.signals.registerPark(pid, view),
      mainImage: (pid, key) => {
        const child = this.children.get(pid)
        return child?.ownerImage === key && this.currentChild(child) ? child : undefined
      },
      processMessage: (main, data) => this.threadProcessMessage(main, data),
      processEnded: (main, data) => this.threadEndedProcess(main, data),
      processFailed: (main, error) => {
        if (!this.currentChild(main)) return
        main.sharedGuest!.ended = true
        main.context.fail(error)
      },
    })
  }
  #threadHost?: ThreadLaunchHost
  /** A runtime-proc message from a thread image of `main`'s process. */
  private threadProcessMessage(main: RuntimeChild, data: WorkerProcessMessage): void {
    if (!this.currentChild(main)) return
    let selected: ReturnType<typeof readOutcome>
    try {
      selected = readOutcome(main.context.outcome)
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
      selected = null
    }
    this.childProcessMessage(main, data, main.sharedGuest!.launch!, selected, isRevoked(main.filesystem))
  }
  /**
   * A thread image ended its process: it claimed an exit, a fatal signal or a failure, or its
   * Worker failed. The process's stop then ends every image, the main image's included.
   */
  private threadEndedProcess(main: RuntimeChild, data: ThreadProcessEnd): void {
    if (!this.currentChild(main)) return
    const context = main.context
    main.sharedGuest!.ended = true
    if (data.type === WorkerMessageType.EXIT && data.signal) context.defaultSignal(data.signal)
    else if (data.type === WorkerMessageType.EXIT) context.exit(data.code)
    else context.fail(new Error(data.message))
  }
  /** The `settlePorts` step of the image registered with the owner as `key`, if still known. */
  settleOwnerPorts(key: number): void {
    for (const child of this.children.values())
      if (child.ownerImage === key) this.settlePorts(child)
  }
  /**
   * The image's own owner port: closed to new claims once the image is revoked. Its settlement
   * is the owner's acknowledgement (`image-settled`), or the owner's exit or fault.
   */
  private registerOwnerImage(
    child: RuntimeChild,
    transport: WorkerProcessTransport,
    filesystem: FilesystemIdentity,
  ): OwnerRegistration | undefined {
    const owner = registerOwnerWithThreadPark(child.threadPark, (extra) =>
      this.host.processOwnerImage(transport, filesystem, extra),
    )
    if (!owner) return undefined
    child.ownerImage = owner.key
    this.egress.acceptImage(owner.key, child.identity.pid)
    return owner
  }
  private childMessage<T extends RuntimeWorkerRequest>(
    child: RuntimeChild,
    options: WorkerLaunchOptions<T>,
    data: RuntimeWorkerMessage,
  ): void {
    const context = child.context
    const filesystem = child.filesystem
    if (!this.currentChild(child)) {
      this.owners.admission.traceProcess(child.identity, "dropped", "stale-image")
      return
    }
    if (data.type === WorkerMessageType.REPLACED) {
      this.acknowledgeImage(child, data)
      return
    }
    if (data.type === WorkerMessageType.SHARED_CONTROL_ALLOCATION) {
      if (!options.graphics) child.workerImage?.controlAllocated(data.buffer)
      return
    }
    if (data.type === WorkerMessageType.OBSERVATION_ERROR) {
      this.host.report(new Error(data.message))
      return
    }
    if (data.type === WorkerMessageType.TERMINAL_OUTPUT) {
      // Bytes the guest was told it wrote are delivered even after a signal won.
      this.owners.terminalOutputs.service(child.identity.rootPid)
      return
    }
    const filesystemRevoked = data.type === "runtime-proc" && isRevoked(filesystem)
    let selected: ReturnType<typeof readOutcome>,
      entered = false
    try {
      selected = readOutcome(context.outcome)
      if (data.type === WorkerMessageType.ERROR) entered = startStatus(context.outcome) === 0
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
      if (data.type !== "runtime-proc") return
      selected = null
    }
    if (data.type === "runtime-proc") {
      this.childProcessMessage(child, data, options, selected, filesystemRevoked)
      return
    }
    if (data.type === WorkerMessageType.CLEANUP_ERROR) {
      if (this.options.table.get(context.pid)?.image.phase === ImagePhase.RETIRING) {
        child.failed = true
        context.fail(new Error(`Worker replacement cleanup: ${data.message}`))
        return
      }
      child.failed = true
      this.host.report(new Error(`${data.message}: ${data.cleanupErrors.join("; ")}`))
      if (data.signal) context.defaultSignal(data.signal)
      else context.exit(data.code)
      this.stopSafely(child)
      return
    }
    if (data.type !== WorkerMessageType.EXIT && data.type !== WorkerMessageType.ERROR) {
      options.onMessage?.(data, context)
      return
    }
    this.finishWorkerMessage(child, data, entered)
  }
  private childProcessMessage(
    child: RuntimeChild,
    data: WorkerProcessMessage,
    options: WorkerLaunchOptions,
    selected: ProcessExit | null,
    filesystemRevoked: boolean,
  ): void {
    if (workerProcessDirectoryId(data.transport) !== workerProcessDirectoryId(child.transport))
      return
    if (senderRevoked(selected, filesystemRevoked)) {
      this.host.rejectRuntimeMessage(data, child.context.pid)
      return
    }
    const message = this.executableMessage(data, options.executableName)
    void this.host
      .runtimeMessage(message, child.context.pid)
      .catch((error) => this.host.report(error))
  }
  private finishWorkerMessage(
    child: RuntimeChild,
    data: Extract<
      RuntimeWorkerMessage,
      { type: typeof WorkerMessageType.EXIT | typeof WorkerMessageType.ERROR }
    >,
    entered: boolean,
  ): void {
    const { context, filesystem } = child
    // Another image of a threaded process may still be inside a lane section: the process's stop
    // fences the lanes before anything is reaped.
    const alone = !child.sharedGuest?.threads.size
    child.acknowledged = alone
    if (child.sharedGuest) child.sharedGuest.ended = true
    // The terminal claim comes first; resources retire after it.
    if (data.type === WorkerMessageType.EXIT && data.signal) context.defaultSignal(data.signal)
    else if (data.type === WorkerMessageType.EXIT) context.exit(data.code)
    else if (!entered)
      context.startFailed(new WorkerStartError(data.message, data.errno, data.diagnostic))
    else context.fail(new Error(data.message))
    this.disposeNotifications(child)
    this.disposeNetwork(child)
    if (alone) child.reaped = this.options.filesystem.reap(filesystem)
    if (child.reaped) void child.reaped.catch(() => {})
    if (data.cleanupErrors?.length)
      this.host.report(new Error(`Worker cleanup: ${data.cleanupErrors.join("; ")}`))
  }
  private acknowledgeImage(
    child: RuntimeChild,
    message: Extract<RuntimeWorkerMessage, { type: typeof WorkerMessageType.REPLACED }>,
  ): void {
    if (message.cleanupErrors?.length) {
      child.failed = true
      child.context.fail(
        new Error(`Worker replacement cleanup: ${message.cleanupErrors.join("; ")}`),
      )
      return
    }
    child.acknowledged = true
    child.replacementAcknowledged = true
    void this.host
      .acknowledgeReplacement(child.context.pid, child.generation)
      ?.catch((error) => this.host.report(error))
  }
  private executableMessage(
    message: WorkerProcessMessage,
    name?: (executable: string) => string,
  ): WorkerProcessMessage {
    if (!name) return message
    if (message.operation === ProcOperation.EXEC)
      return {
        ...message,
        request: { ...message.request, executable: name(message.request.executable) },
      }
    return message
  }
  private childError(child: RuntimeChild, event: ErrorEvent): void {
    const context = child.context
    event.preventDefault()
    if (!this.currentChild(child)) {
      this.owners.admission.traceProcess(child.identity, "dropped", "stale-image")
      return
    }
    child.failed = true
    let status: number
    try {
      status = startStatus(context.outcome)
    } catch (error) {
      // Browser error delivery may outlive collection; it cannot target a recycled row.
      if (
        error instanceof ProcessError &&
        (error.errno === ProcessErrno.SRCH || error.errno === ProcessErrno.CHILD)
      ) {
        this.disposeNetwork(child)
        return
      }
      throw error
    }
    // The terminal claim comes first; the network and an unstarted bootstrap retire after it.
    if (status !== 0) context.startFailed(event.error ?? new Error(event.message))
    else context.fail(new Error(event.message))
    this.disposeNetwork(child)
  }
  private quiesceChild(child: RuntimeChild): void | Promise<void> {
    if (child.acknowledged && !child.replacementAcknowledged) return
    if (child.quiescence) return child.quiescence
    if (!this.settlePorts(child))
      return (child.quiescence = this.options.filesystem.quiesce(child.filesystem))
    // A guest stopped before it started has no section to join: release it like an exit.
    child.reaped = this.options.filesystem.reap(child.filesystem)
    return (child.quiescence = Promise.resolve(child.reaped).catch(() => {}))
  }
  /**
   * Runs before every release of a peer of a port the guest's bootstrap carried: its filesystem
   * lane, notification relay registration, network and graphics. A guest that has not reported
   * its start is terminated first (see WorkerImage.retireUnstarted); returns whether it was.
   */
  private settlePorts(child: RuntimeChild): boolean {
    return child.workerImage?.retireUnstarted() ?? false
  }
  /**
   * The image fence's step of the revocation: its filesystem lane's quiescence. The owner's
   * acknowledgement is joined by the stop, before terminate, never by the fence: an owner
   * request still in flight may need the fence to finish.
   */
  private filesystemRevoked(child: RuntimeChild): void | Promise<void> {
    void this.revokeAttachments(child)
    return (
      child.attachments?.revoked(AttachmentName.FS, MAIN_THREAD.tid) ?? this.quiesceChild(child)
    )
  }
  /**
   * Revoke the main image's attachments (socket lane, filesystem lane, owner area, park wake).
   * Every call returns the one settlement, which the image fence and the physical stop join.
   */
  private revokeAttachments(child: RuntimeChild): Promise<void> | undefined {
    try {
      this.revokeAttachmentsNow(child)
    } catch {
      // The settlement carries the refusal to the fence and the stop that join it.
    }
    return child.revocation
  }
  /**
   * Start the revocation, or join the one already started. A provider's synchronous refusal is
   * rethrown to every caller, whichever started it, so the registered revocation fails.
   */
  private revokeAttachmentsNow(child: RuntimeChild): void {
    const attachments = child.attachments
    if (!child.revocation && attachments)
      child.revocation = this.startRevocation(child, attachments)
    if (child.revocationRefusal) throw child.revocationRefusal.error
  }
  private startRevocation(child: RuntimeChild, attachments: ThreadAttachmentEpoch): Promise<void> {
    let settlement: Promise<void>
    try {
      settlement = attachments.revoke(MAIN_THREAD)
    } catch (error) {
      child.revocationRefusal = { error }
      settlement = attachments.revoke(MAIN_THREAD)
    }
    const revocation = settlement.then(() => {
      child.revoked = true
    })
    // A failed step fails the fence and the stop that join it.
    revocation.catch(() => {})
    return revocation
  }
  private disposeNetwork(child: RuntimeChild): void {
    this.settlePorts(child)
    void this.revokeAttachments(child)
    try {
      child.graphics?.dispose()
    } catch (error) {
      this.host.report(error)
    }
    const network = child.network
    child.network = undefined
    try {
      network?.dispose()
    } catch (error) {
      this.host.report(error)
    }
  }
  private disposeNotifications(child: RuntimeChild | undefined): void {
    if (!child?.notifications) return
    this.settlePorts(child)
    void child.notifications.dispose().catch((error) => this.host.report(error))
  }
  private async stopUnstartedThread(child: RuntimeChild): Promise<void> {
    await this.quiesceChild(child)
    child.nativeReturned?.()
  }
  private async stopNotifications(child: RuntimeChild, errors: unknown[]): Promise<boolean> {
    this.settlePorts(child)
    try {
      await child.notifications?.dispose()
      return true
    } catch (error) {
      errors.push(error)
      return false
    }
  }
  launchPending(pid: number): ImageLaunch["pending"] {
    return this.children.get(pid)?.launch.pending
  }

  launches(): readonly ImageLaunch[] {
    return Array.from(this.children.values(), (child) => child.launch)
  }
  private captureImageState(child: RuntimeChild): void {
    const pid = child.context.pid
    if (this.owners.rootDirectories.hasRoot(pid)) return
    Object.assign(child, this.host.takeController(pid))
    this.host.forgetController(pid)
  }
  private currentChild(child: RuntimeChild): boolean {
    const image = this.options.table.get(child.context.pid)?.image
    return (
      this.children.get(child.context.pid) === child &&
      image?.generation === child.generation &&
      (image.phase === ImagePhase.CURRENT || image.phase === ImagePhase.RETIRING)
    )
  }
  canExec(transport: WorkerProcessTransport): boolean {
    const child = this.children.get(transport.pid)
    return (
      !!child?.workerImage?.acquired &&
      this.options.table.get(transport.pid)?.processKind === "process" &&
      this.currentChild(child) &&
      !child.threads &&
      !child.stopped &&
      !child.stopping &&
      !child.failed &&
      !this.owners.rootDirectories.transportFor(transport.pid) &&
      !this.owners.rootDirectories.reserved(transport.pid) &&
      !this.owners.rootDirectories.hasAllocation(transport.pid) &&
      this.options.table.get(transport.pid)?.image.phase === ImagePhase.CURRENT &&
      child.generation === transport.generation &&
      !this.options.table.get(transport.pid)?.image.request?.worker &&
      workerProcessDirectoryId(child.transport) === workerProcessDirectoryId(transport)
    )
  }
  commitReplacement(
    pid: number,
    generation: number,
    resolved: ResolvedExecutable,
  ): { rollback(): void } | undefined {
    const child = this.children.get(pid)
    if (!child || child.generation !== generation || !this.canExec(child.transport))
      throw new ProcessError(ProcessErrno.NOTSUP, "replacement lost its owned source image")
    const image = this.options.table.require(pid).image
    const { imageAdmission: admission, signals } = workerProcessState(child.transport)
    const arbiter = signals.arbiter!
    if (!claimArbiterExecing(arbiter, MAIN_THREAD_ID))
      throw new ProcessError(ProcessErrno.NOTSUP, "replacement source process is exiting")
    if (controlCas(admission, 0, generation, -generation) !== generation) {
      releaseArbiterExecing(arbiter, MAIN_THREAD_ID)
      throw new ProcessError(ProcessErrno.NOTSUP, "replacement source image admission is closed")
    }
    const current = () =>
      this.options.table.get(pid)?.image === image && image.phase === ImagePhase.CURRENT
    let membership: { rollback(): void } | undefined
    const rollback = () => {
      if (!current()) return
      membership?.rollback()
      controlCas(admission, 0, -generation, generation)
      releaseArbiterExecing(arbiter, MAIN_THREAD_ID)
      if (!readOutcome(child.context.outcome)) child.replacing = false
    }
    try {
      membership = this.closeReplacementGroup(child, resolved)
    } catch (error) {
      rollback()
      throw error
    }
    child.replacing = true
    return { rollback }
  }
  private closeReplacementGroup(
    child: RuntimeChild,
    resolved: ResolvedExecutable,
  ): { rollback(): void } | undefined {
    if (!child.group) return
    if (resolved.kind !== "module" || resolved.execution?.kind !== ExecutionKind.HOST)
      throw new ProcessError(ProcessErrno.NOTSUP, "shared caller requires a bound host-only target")
    const directory = child.transport.directory
    const version = directoryAdmissionVersion(directory)
    this.host.checkGroupIntents(child.context.pid, child.identity.directory, directory)
    commitDirectoryAdmission(directory, version)
    return child.group.closeAdmission()
  }
  private imageFence(child: RuntimeChild): Promise<void> {
    if (child.fence) return child.fence
    const controller = child.controller
    child.revokeController?.()
    const pending: (void | Promise<void>)[] = [
      child.controllerQuiet ? undefined : controller?.quiesce?.(),
    ]
    pending.push(
      child.threads
        ? child.threads.then((owner) => (owner ? owner.fence() : this.quiesceChild(child)))
        : this.filesystemRevoked(child),
    )
    if (controller?.filesystem && controller.filesystem.sections !== child.filesystem.sections)
      pending.push(this.options.filesystem.quiesce(controller.filesystem))
    return (child.fence = Promise.all(pending).then(() => {
      child.controllerQuiet = true
    }))
  }
  private stop(child: RuntimeChild): Promise<void> {
    this.cancelExecWait(child.context.pid)
    this.host.closeObservation(child.context.pid)
    return Promise.resolve(this.stopPhysical(child)).then(() =>
      this.host.finalizeProcess(child.context.pid),
    )
  }
  private stopWorker(child: RuntimeChild): Promise<void> {
    return child.replacing ? this.stopNativeResources(child) : this.stop(child)
  }
  private stopPhysical(child: RuntimeChild, replacing = false): void | Promise<void> {
    if (child.stopping) return child.stopping
    this.host.revokeExecAccess(
      child.context.pid,
      workerProcessDirectoryId(child.transport),
      child.generation,
    )
    if (child.threads) {
      child.stopping = child.threads
        .then((owner) => (owner ? owner.stop() : this.stopUnstartedThread(child)))
        .then(() => {
          child.stopped = true
          this.lanesStopped(child.context.pid, child.filesystem, true)
          this.#directories.stopped(child.identity.directory, child.directoryToken, true)
          this.#lifetimes.workerStopped(child.transport.lifetime, true)
          if (child.ownerImage !== undefined)
            this.host.processOwnerImageStopped(child.ownerImage, true)
          this.socketLanes.settleGuest(child.socketLane, true)
          if (this.children.get(child.context.pid) === child)
            this.children.delete(child.context.pid)
          this.host.retireController(child.context.pid, child.controller)
        })
      this.#imageStops.set(child.context.pid, child.stopping)
      return child.stopping
    }
    const stop = async () => {
      const errors: unknown[] = []
      if (child.replacing) await settleStop(() => this.stopAcceptedAdapter(child), errors)
      await settleStop(() => this.stopNativeResources(child), errors)
      if (errors.length) {
        // Cleanup after a failed terminate proves nothing: keep group memory and capacity.
        child.group?.failed()
        child.workerImage?.stopFailed(errors)
        this.#lifetimes.workerStopped(child.transport.lifetime, false)
        this.detachAttachments(child, DetachWitness.UNPROVEN)
        throw new AggregateError(errors, "Child physical stop failed")
      }
      // The launch revocation backing stays strongly owned through physical guest stop.
      child.graphics = undefined
      child.controllerNativeStop?.imageReturned()
      if (child.replacementAcknowledged)
        child.reaped = this.options.filesystem.reap(child.filesystem)
      if (child.reaped) await child.reaped.catch(() => {})
      const ownerImage = child.ownerImage
      child.group?.stopped(
        ownerImage !== undefined
          ? () => this.host.processOwnerGroupMemberStopped(ownerImage)
          : undefined,
      )
      if (ownerImage !== undefined) this.host.processOwnerImageStopSettled(ownerImage)
      const unmapped = this.settleUnmapping(child)
      if (replacing && unmapped) child.unmapping = unmapped
      if (unmapped) this.unproven.retain(child, unmapped)
      if (this.children.get(child.context.pid) === child) this.children.delete(child.context.pid)
      // Its accepted bytes stay with the root; its unused credit returns to other writers.
      child.output?.retire()
      this.owners.terminalOutputs.service(child.identity.rootPid)
      this.host.retireController(child.context.pid, child.controller)
      child.adapter = undefined
    }
    // Select SIGKILL before the quiesce fence revokes the filesystem: a guest that notices the
    // revocation first would otherwise exit 1 instead of reporting the stop's SIGKILL (137).
    // No change once an outcome is settled; exec replacement must not end the process.
    if (!replacing && !child.replacing) this.host.signalStop(child.context.pid)
    const fence = replacing ? this.imageFence(child) : this.host.quiesceProcess(child.context.pid)
    child.stopping = (fence ? fence.then(stop) : stop()).catch((error) => {
      this.host.failObservation(child.context.pid, error)
      child.group?.failed()
      child.workerImage?.stopFailed([error])
      this.#lifetimes.workerStopped(child.transport.lifetime, false)
      this.detachAttachments(child, DetachWitness.UNPROVEN)
      throw error
    })
    this.#imageStops.set(child.context.pid, child.stopping)
    return child.stopping
  }
  private settleUnmapping(child: RuntimeChild): Promise<void> | undefined {
    const directory = child.identity.directory
    const token = child.directoryToken
    const ownerImage = child.ownerImage
    const detached = child.workerImage?.detachExitObserver()
    // A shared alias settles its ticket through its own stop, on the same exit proof.
    const shared = child.sharedGuest
    const settleTicket = shared ? undefined : detached?.settleTicket
    if (shared && detached) this.retireSharedGuest(child, shared, detached.observer)
    const settle = (proven: boolean) => {
      settleTicket?.(proven)
      this.#directories.stopped(directory, token, proven)
      this.#lifetimes.workerStopped(child.transport.lifetime, proven)
      this.detachAttachments(child, proven ? DetachWitness.STOPPED : DetachWitness.UNPROVEN)
    }
    if (child.group || !detached) {
      // A group member's stop is no exit proof for SAB unmapping: its Worker may still map lanes.
      // When the platform still provides a trusted Worker close observer (e.g. Bun without WebLocks),
      // forward positive execution stop to the process owner once the observer confirms exit.
      if (child.group && detached && ownerImage !== undefined) {
        detached.observer.whenExited((proven) => {
          if (proven) this.host.processOwnerGroupMemberStopped(ownerImage)
        })
      }
      settle(!child.group)
      return
    }
    let settled = false
    const wait = new Promise<void>((resolve) => {
      detached.observer.whenExited((proven) => {
        settled = true
        settle(proven)
        resolve()
      })
    })
    return settled ? undefined : wait
  }
  /**
   * The main image of a threaded process stopped. Its alias settles once its Worker's exit is
   * proven; an unproven exit keeps the backing charged as debt. The backing retires after the
   * `images` fence, which needs every image's stop started first: the thread images' stops
   * started with the main image's, and each starts its alias stop before it settles.
   */
  private retireSharedGuest(
    child: RuntimeChild,
    shared: SharedGuestImages,
    observer: DetachedWorkerExit["observer"],
  ): void {
    const aliasStop = shared.alias.stop({
      idle: () => {},
      terminate: () =>
        new Promise<void>((resolve, reject) =>
          observer.whenExited((proven) =>
            proven ? resolve() : reject(new Error("the main image's Worker exit is unproven")),
          ),
        ),
      cleanup: () => {},
    })
    aliasStop.catch(() => {})
    shared.retiring ??= this.fenceSharedGuest(child, shared, aliasStop)
  }
  private async fenceSharedGuest(
    child: RuntimeChild,
    shared: SharedGuestImages,
    aliasStop: Promise<unknown>,
  ): Promise<void> {
    const threadStops = Array.from(shared.threads.values(), (record) => record.stopped.promise)
    await Promise.allSettled(threadStops)
    try {
      if (!shared.sealed) throw new Error("a threaded process stopped without an outcome")
      await shared.backing.fence({
        kind: "images",
        revoked: Promise.allSettled([child.revocation, aliasStop]),
      })
    } catch (error) {
      shared.backing.fail(error)
      this.host.report(error)
    }
    shared.backing.retire()
  }
  /** The stop witness of the image's Worker: its attachments detach and the epoch closes. */
  private detachAttachments(child: RuntimeChild, witness: DetachWitness): void {
    child.attachments?.detach(MAIN_THREAD, witness)
    child.attachments?.retire()
  }
  private async stopAcceptedAdapter(child: RuntimeChild): Promise<void> {
    await child.launch.pending?.acquired
    if (!child.adapter) throw new Error("replacement source has no accepted adapter cleanup handle")
    await child.adapter.terminate()
  }
  private stopNativeResources(child: RuntimeChild): Promise<void> {
    if (child.nativeStopping) return child.nativeStopping
    const stopped = Promise.withResolvers<void>()
    child.nativeStopping = stopped.promise
    void this.stopNativeResourcesNow(child).then(stopped.resolve, stopped.reject)
    return stopped.promise
  }
  private async stopNativeResourcesNow(child: RuntimeChild): Promise<void> {
    if (child.replacing) await this.imageFence(child)
    if (child.stopped) return
    child.stopped = true
    const errors: unknown[] = []
    // A threaded process's other images stop beside its main image. A process with none takes no
    // extra turn before its own stop.
    const threadStops = child.sharedGuest?.threads.size ? await this.stopThreadImages(child) : []
    this.disposeNetwork(child)
    // Socket detach, filesystem quiescence and the owner's acknowledgement, before terminate's
    // counted-message drain. The image fence usually joined them already.
    if (!child.revoked) await settleStop(() => this.revokeAttachments(child), errors)
    if (child.graphics) await settleStop(() => child.graphics!.retired(), errors)
    if (child.notifications) await this.stopNotifications(child, errors)
    await settleStop(
      () =>
        child.workerImage?.terminate(
          !!child.replacing,
          child.group,
          () => this.host.signalStop(child.context.pid),
          this.attachmentDrain(child),
        ),
      errors,
    )
    await settleStop(
      () => child.controllerStopping?.pending ?? child.capturedControllerStop?.(),
      errors,
    )
    await settleStop(() => child.cleanup?.(), errors)
    for (const stopped of await Promise.allSettled(threadStops))
      if (stopped.status === "rejected") this.host.report(stopped.reason)
    if (errors.length) throw new AggregateError(errors, "Child native resource stop failed")
  }
  /** Start the stop of every thread image of `child`'s process; none when it has none. */
  private async stopThreadImages(child: RuntimeChild): Promise<Promise<void>[]> {
    if (!this.#threadComponent) return []
    const component = await this.#threadComponent
    return component.stop(this.threadLaunchHost(), child)
  }
  /**
   * The owner refuses the image's requests once its outcome is published, its admission is
   * closed, or its incarnation is collected.
   */
  private attachmentDrain(child: RuntimeChild): StopDrain | undefined {
    if (child.ownerImage === undefined) return undefined
    const fenced = () => {
      try {
        const admission = workerProcessState(child.transport).imageAdmission
        if (controlLoad(admission) !== child.generation) return true
        return readOutcome(child.context.outcome) !== null
      } catch {
        return true // collected
      }
    }
    return this.host.processOwnerImageDrain(child.ownerImage, fenced)
  }
  private stopSafely(child: RuntimeChild): void {
    try {
      const pending = this.stop(child)
      if (pending) void pending.catch((error) => this.host.report(error))
    } catch (error) {
      this.host.report(error)
    }
  }
}

/** A command root's own buffers: its process directory, exec transfer buffer and pipe registry. */
function* commandRootBuffers(
  root: WorkerProcessTransport,
): Iterable<{ readonly label: "control" | "pipe-registry"; readonly buffer: SharedArrayBuffer }> {
  yield { label: "control", buffer: root.directory }
  if (root.commandTransfer) yield { label: "control", buffer: root.commandTransfer }
  const data = root.data as
    | { pipeRegistry?: { buffer: SharedArrayBuffer }; ttyTable?: { buffer: SharedArrayBuffer } }
    | undefined
  if (data?.pipeRegistry) yield { label: "pipe-registry", buffer: data.pipeRegistry.buffer }
  if (data?.ttyTable) yield { label: "control", buffer: data.ttyTable.buffer }
}
