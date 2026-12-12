import { ENOSYS } from "../../core/control/errno.js"
import type { ContinuationPage, OwnerContinuations } from "./continuation.js"
import {
  reportWorkerLifetime,
  WorkerLifetimeType,
  type HoldWorkerLifetime,
  type WorkerLifetimeReply,
} from "../../core/worker-exit-lock.js"
import { bindRootContext, imageUsage, publishControllingTty } from "./procfs.js"
import { controlLoad } from "../control.js"
import { directoryState, isCollectedProcess, wakeDirectory } from "../directory.js"
import { MAIN_THREAD_ID, THREAD_ID_LIMIT } from "../directory/arbiter.js"
import { ProcessIdentityAllocator } from "../identity.js"
import { readOutcome } from "../outcome.js"
import { attachPipePublicationRegistry } from "../pipes.js"
import {
  claimedSignalPending,
  SIGNAL_BLOCKED,
  SignalClaim,
  SignalDisposition,
  wakeParkWord,
} from "../signals.js"
import { spawnError } from "../start-failure.js"
import { callerSignalClaim, HOST_TTY_IMAGE_KEY, type TtyCaller } from "../tty/caller.js"
import { TtyController, type TtyParkContext } from "../tty/controller.js"
import { allocateTtyTable } from "../tty/table.js"
import { ProcessErrno, ProcessError, Signal } from "../types.js"
import {
  deliverTtyGroupSignal,
  deliverTtySessionLeaderSignal,
  hasLiveSessionGroup,
  reconcileOwnerGroupLifecycles,
  serveGuestKillGroup,
  serveGuestSetpgid,
  serveGuestSetsid,
  type GroupChangeOutcome,
} from "./groups.js"
import { LaneKernel, type KernelLaneStep } from "./kernel-lane.js"
import { OwnerDoorbell } from "./doorbell.js"
import { OwnerControlType, OwnerPageType } from "./message-types.js"
import type {
  MainRegistration,
  ServiceControlMessage,
  ServicePageMessage,
} from "./service-messages.js"
import { WakeTick } from "./wake.js"
import { OwnerLaneView, type OwnerRequestCopy } from "./lane.js"
import {
  decodeOwnerRequestFrame,
  OwnerRequestKind,
  type OwnerRequestBody,
} from "./request-codec.js"
import { OwnerPipeDirectory } from "./pipe-directory.js"
import { NamedPipeFence, OwnerFaulted, namedPipeIds } from "./pipe-fence.js"
import {
  addImagePark,
  adoptImageTtyTransfers,
  checkSignalCaller,
  clearImagePark,
  encodeSignalMaskReply,
  serveExecCommit,
  serveGuestKillJob,
  serveGuestKillPid,
  servePageSignalJob,
  servePageSignalPid,
  servePageSignalTargets,
  type GuestSignalOutcome,
} from "./signals.js"
import {
  bodyNeedsAttachment,
  ForkContextFence,
  retireForkReservation,
  serveForkCancel,
  serveForkExec,
  serveForkExit,
  serveForkReserve,
  type ForkFenceControlMessage,
  type ForkFencePageMessage,
  type ForkResumeTarget,
  type OwnerForkHost,
} from "./fork.js"
import { buildOwnerTtyCaller, serveGuestTtyRequest } from "./guest-tty.js"
import {
  serveSpawn,
  type OwnerImage,
  type OwnerLaunchPayload,
  type OwnerRequestSource,
  type OwnerRoot,
  type OwnerSpawnStep,
} from "./spawn.js"
import {
  addLogicalMember,
  createLogicalStopStore,
  createTtyParkContext,
  isLogicalProcessStopped,
  isOrphanedProcessGroupLive,
  reconcilePendingLogicalStops,
  removeLogicalMember,
  serveGuestDefaultStop,
  serveGuestSignalDisposition,
  serveGuestSignalMask,
  wakeRootTtyWaiters,
} from "./stop.js"
import { OwnerHostTtyBridge } from "./host-tty.js"
import {
  createSpawnStartReceiptStore,
  readSpawnStartReceipt,
  releaseSpawnStartReceipt,
  serveChildConfirmed,
} from "./sigchld.js"
import { createOwnerTimerStore, serveTimerOwnerRequest } from "./timers.js"
import { hasOwnSignalMask, serveThreadSignalMask } from "./thread-masks.ts"
import type { OwnerThreadSpawns } from "./thread-spawns.ts"
import { OwnerThreads, refuseStartPermit } from "./threads.js"

export type { ForkResumeTarget }
export type { PipeNoticeDisposition } from "./service-messages.js"

/**
 * What a thread image shares with its main image: the process, its credentials and the epoch's
 * TTY holder. The main image's VFS lane id stays with it (fork enters the child through the
 * caller's own lane), as does its per-image fork state.
 */
function threadImageBase(
  main: OwnerImage,
): Omit<OwnerImage, "key" | "lane" | "park" | "retired" | "vfsLaneId"> {
  return {
    root: main.root,
    handle: main.handle,
    generation: main.generation,
    contextKey: main.contextKey,
    holder: main.holder,
    caller: main.caller,
    ...(main.cgroup === undefined ? {} : { cgroup: main.cgroup }),
    ...(main.hostPrograms === undefined ? {} : { hostPrograms: main.hostPrograms }),
    ...(main.commandTransfer ? { commandTransfer: main.commandTransfer } : {}),
  }
}

/** Backstop for a lost WebKit wake on the owner's doorbell and kernel reply waits. */
const OWNER_RECHECK_MS = 250
const WASI_EIO = 29
const EMPTY_TTY_REPLY = new Uint8Array(0)

/** The owner channel also carries lifetime and fork-fence messages. */
export type OwnerControlMessage =
  | HoldWorkerLifetime
  | ForkFenceControlMessage
  | ServiceControlMessage
export type OwnerPageMessage = WorkerLifetimeReply | ForkFencePageMessage | ServicePageMessage

export interface OwnerPage {
  readonly continuation?: ContinuationPage
  postMessage(message: OwnerPageMessage): void
  /** Optional host error sink when a fault notice cannot be posted; defaults to uncaught microtask throw. */
  reportError?(error: unknown): void
}

/**
 * The process owner's realm-independent state: adopted roots, registered images and the
 * kernel's authority lane. Each message is one turn; a spawn yields only around its kernel call.
 * A launch that cannot be posted to the page is a fault: the owner reports it and serves
 * nothing more, and the page terminates it.
 */
export class ProcessOwnerService {
  private readonly roots = new Map<number, OwnerRoot>()
  private readonly images = new Map<number, OwnerImage>()
  /** Accepted spawn turns by image key. */
  private readonly inflight = new Map<number, Set<Promise<unknown>>>()
  /** Released roots whose receipt waits until the final image finishes retirement. */
  private readonly releasedRoots = new Set<number>()
  /** Pipe notices the page dispatched, per registered image; deleted with its retirement. */
  private readonly received = new Map<number, number>()
  /** Pending page host-revocation acknowledgements for fatal guest signal notices. */
  private readonly signalAcks = new Map<
    number,
    { readonly root: number; resolve(result: number): void }
  >()
  private readonly forkFence: ForkContextFence
  private readonly hostTty: OwnerHostTtyBridge
  private nextSignalAck = 1
  private nextTtyTransferId = 1
  private readonly fence: NamedPipeFence
  private kernel?: LaneKernel
  private doorbell?: OwnerDoorbell
  /** One backstop tick for the owner's doorbell and kernel reply waits (`null` disables it for tests). */
  private readonly tick: WakeTick | null
  /** The stop can arrive before the lane when the kernel was already stopped at its opening. */
  private kernelStopped = false
  private faulted = false
  private threadSpawns?: OwnerThreadSpawns
  private continuations?: OwnerContinuations

  constructor(
    private readonly page: OwnerPage,
    private readonly barrier?: (step: OwnerSpawnStep) => Promise<void> | void,
    private readonly kernelBarrier?: (step: KernelLaneStep) => Promise<void> | void,
    fenceRecheckMs?: number,
    tickMs: number | null = OWNER_RECHECK_MS,
  ) {
    this.tick = tickMs === null ? null : new WakeTick(tickMs)
    this.fence = new NamedPipeFence({
      received: (key) => this.received.get(key),
      faulted: () => this.faulted,
      ...(fenceRecheckMs === undefined ? {} : { recheckMs: fenceRecheckMs }),
    })
    this.forkFence = new ForkContextFence(
      (message) => this.postPageMessage(message),
      () => this.faulted,
      () => new OwnerFaulted(),
    )
    this.hostTty = new OwnerHostTtyBridge((key) => this.roots.get(key), {
      postMessage: (message) => {
        this.postPageMessage(message)
      },
    })
  }

  /** The realm is ending (a test's in-process owner): stop scanning lanes. */
  stop(): void {
    this.cancelSpawns()
    this.continuations?.dispose()
    this.doorbell?.stop()
    this.doorbell = undefined
    this.tick?.stop()
    this.releaseAllSignalAcks()
    this.forkFence.releaseAll()
    for (const root of this.roots.values()) root.timers?.dispose()
  }

  handle(message: OwnerControlMessage): void {
    if (this.faulted) return
    switch (message.type) {
      case WorkerLifetimeType.HOLD:
        // A reply the page cannot receive faults the owner, as every other failed page post does.
        reportWorkerLifetime(message, (reply) => this.page.postMessage(reply)).catch(
          (error: unknown) => this.faultOwner(error),
        )
        return
      case OwnerControlType.DOORBELL:
        this.doorbell ??= new OwnerDoorbell(
          message.doorbell,
          (key, request) => this.serve(key, request),
          this.tick,
          undefined,
          () => this.onDoorbellWake(),
        )
        return
      case OwnerControlType.KERNEL:
        this.kernel = new LaneKernel(
          message.lane,
          message.epoch,
          this.kernelBarrier,
          this.tick,
          message.port,
        )
        if (this.kernelStopped) this.releaseKernel(this.kernel)
        return
      case OwnerControlType.VFS_OWNER_LOST:
        this.kernel?.notifyOwnerLost()
        this.continuations?.kernelLost()
        return
      case OwnerControlType.KERNEL_STOPPED:
        this.kernelStopped = true
        this.continuations?.kernelLost()
        if (this.kernel) this.releaseKernel(this.kernel)
        return
      case OwnerControlType.ROOT: {
        const ttyTable = message.ttyTable ?? allocateTtyTable()
        const ttys = new TtyController(ttyTable, {
          signalGroup: (sessionId, pgid, signal, caller) => {
            const root = this.roots.get(message.key)
            if (!root) return undefined
            const outcome = deliverTtyGroupSignal(root, sessionId, pgid, signal, caller)
            if (outcome.pids.length > 0) this.postSignalNotice(root.key, outcome)
            return {
              callerStopped: outcome.callerStopped,
              callerHandled: outcome.callerHandled,
            }
          },
          signalSessionLeader: (sessionId, signal) => {
            const root = this.roots.get(message.key)
            if (!root) return
            const outcome = deliverTtySessionLeaderSignal(root, sessionId, signal)
            if (outcome.pids.length > 0) this.postSignalNotice(root.key, outcome)
          },
          hasLiveGroupInSession: (sessionId, pgid) =>
            hasLiveSessionGroup(message.directory, sessionId, pgid),
          isSigttinIgnoredOrBlocked: (caller) =>
            caller.forkChild
              ? caller.forkChildSigttinSuppressed === true
              : this.isCallerSignalIgnoredOrBlocked(caller, Signal.SIGTTIN),
          isSigttouIgnoredOrBlocked: (caller) =>
            caller.forkChild
              ? caller.forkChildSigttouSuppressed === true
              : this.isCallerSignalIgnoredOrBlocked(caller, Signal.SIGTTOU),
          isOrphanedProcessGroup: (sessionId, pgid) =>
            isOrphanedProcessGroupLive(message.directory, sessionId, pgid),
          isCallerStopped: (caller) => {
            const root = this.roots.get(message.key)
            return root ? isLogicalProcessStopped(root, caller.logicalPid) : false
          },
          isCallerInterrupted: (caller) => this.isCallerSignalPending(caller),
          allocateTransferId: () => this.nextTtyTransferId++,
          resolveCaller: (imageKey) => this.resolveLiveTtyCaller(imageKey),
          onSlotNotify: () => wakeRootTtyWaiters(this.roots.get(message.key)),
          onControllingTty: (pid, slot) => publishControllingTty(message.directory, pid, slot),
        })
        const root: OwnerRoot = {
          key: message.key,
          directory: message.directory,
          identity: message.identity,
          identities: new ProcessIdentityAllocator(message.identity),
          pipes: attachPipePublicationRegistry(message.pipeRegistry),
          pipeRegistry: message.pipeRegistry,
          pipeDirectory: new OwnerPipeDirectory(),
          ttyTable,
          ttys,
          jobControl: createLogicalStopStore((imageKey) => this.resolveLiveImageRow(imageKey)),
          threads: new OwnerThreads({
            allocateTaskId: () => root.identities.pid(),
            jobStopped: (logicalPid) => {
              const owner = this.roots.get(message.key)
              return owner ? isLogicalProcessStopped(owner, logicalPid) : false
            },
          }),
          vfsAllocator: message.vfsAllocator,
          imageParks: new Map(),
          spawnStartReceipts: createSpawnStartReceiptStore(),
          timers: createOwnerTimerStore(() => this.roots.get(message.key), {
            onFatal: (ownerRoot, fatalPids, signal) =>
              this.handleTimerFatal(ownerRoot, fatalPids, signal),
          }),
          ...(message.machineId === undefined ? {} : { machineId: message.machineId }),
          ...(message.acknowledgeSignals ? { acknowledgeSignals: true } : {}),
          ...(message.fenceForkContexts ? { fenceForkContexts: true } : {}),
        }
        this.roots.set(message.key, root)
        bindRootContext(message.directory, message.slot, message.pid, message.contextKey)
        return
      }
      case OwnerControlType.RELEASE_ROOT:
        this.releaseRoot(message.key)
        return
      case OwnerControlType.EXEC_COMMIT:
        this.handleExecCommit(message)
        return
      case OwnerControlType.SIGNAL_PID:
        this.handlePageSignal(message.id, message.root, (root) =>
          servePageSignalPid(root, message.pid, message.signal),
        )
        return
      case OwnerControlType.SIGNAL_JOB:
        this.handlePageSignal(message.id, message.root, (root) =>
          servePageSignalJob(root, message.job, message.signal),
        )
        return
      case OwnerControlType.SIGNAL_TARGETS:
        this.handlePageSignal(message.id, message.root, (root) =>
          servePageSignalTargets(root, message.targets, message.signal),
        )
        return
      case OwnerControlType.SIGNAL_ACK:
        this.acknowledgeSignal(message.id, message.ok, message.errno)
        return
      case OwnerControlType.IMAGE:
        this.register(message)
        return
      case OwnerControlType.ADMIT_THREAD:
        this.admitThread(message)
        return
      case OwnerControlType.THREAD_READY:
        this.threadSpawns?.ready(message.key)
        return
      case OwnerControlType.THREAD_FAILED:
        this.threadSpawns?.failed(message.ticket)
        return
      case OwnerControlType.RETIRE_IMAGE:
        this.retire(message.key)
        return
      case OwnerControlType.IMAGE_STOPPED: {
        const root = this.roots.get(message.root)
        if (!root) return
        if (message.key === undefined) root.threads?.epochStopped(message.pid, message.generation)
        else root.threads?.imageStopped(message.key)
        // The member leaves only once no image of its epoch still owes a stop witness.
        if (!root.threads?.epochLive(message.pid, message.generation))
          removeLogicalMember(root, message.logicalPid, message.pid, message.generation)
        this.reconcileRootLifecycles(root)
        return
      }
      case OwnerControlType.PIPE_REGISTER:
        this.roots.get(message.root)?.pipeDirectory.register(message.pipe)
        this.fence.changed()
        return
      case OwnerControlType.PIPE_RETIRE: {
        const directory = this.roots.get(message.root)?.pipeDirectory
        directory?.retire(message.id)
        if (directory) this.fence.retired(directory, message.id)
        else this.fence.changed()
        this.postPageMessage({
          type: OwnerPageType.PIPE_RETIRED,
          root: message.root,
          id: message.id,
        })
        return
      }
      case OwnerControlType.PIPE_NOTICE:
        this.noticeReceived(message.image, message.seq)
        return
      case OwnerControlType.TTY_RETAIN_TRANSFER:
        this.handleTtyRetainTransfer(message)
        return
      case OwnerControlType.TTY_RELEASE_TRANSFER:
        this.roots.get(message.root)?.ttys.releaseTransfer(message.transferId)
        return
      case OwnerControlType.TTY_RELEASE_HOLD:
        this.releaseTtyHold(message.contextKey, message.endpointId)
        return
      case OwnerControlType.TTY_SESSION_LEADER_EXIT:
      case OwnerControlType.TTY_PROCESS_EXIT: {
        const root = this.roots.get(message.root)
        if (root) this.reconcileRootLifecycles(root)
        return
      }
      case OwnerControlType.HOST_TTY_OPEN:
        this.hostTty.open(message)
        return
      case OwnerControlType.HOST_TTY_WRITE:
        this.hostTty.write(message)
        return
      case OwnerControlType.HOST_TTY_READ:
        this.hostTty.read(message)
        return
      case OwnerControlType.HOST_TTY_READ_CANCEL:
        this.hostTty.cancelRead(message)
        return
      case OwnerControlType.HOST_TTY_RESIZE:
        this.hostTty.resize(message)
        return
      case OwnerControlType.HOST_TTY_CLOSE:
        this.roots.get(message.root)?.ttys.closeHold(HOST_TTY_IMAGE_KEY, message.endpointId)
        return
      case OwnerControlType.FORK_CONTEXT_FENCED:
      case OwnerControlType.FORK_CONTEXT_RESUMED:
        this.forkFence.acknowledge(message.id, message.ok, message.errno)
        return
      case OwnerControlType.CONFIRM_PROCESS: {
        const root = this.roots.get(message.root)
        if (!root) {
          this.postPageMessage({
            type: OwnerPageType.PROCESS_CONFIRMED,
            id: message.id,
            root: message.root,
            pid: message.pid,
            job: 0,
            autoReaped: false,
          })
          return
        }
        // The page's request is unchecked: only the literal `true` asks to retire the row.
        const retire: unknown = message.retire
        this.sampleProcessUsage(root, message.pid)
        const confirmed = serveChildConfirmed(root, message.slot, message.pid, retire === true)
        this.postPageMessage({
          type: OwnerPageType.PROCESS_CONFIRMED,
          id: message.id,
          root: root.key,
          pid: confirmed.pid,
          job: confirmed.job,
          autoReaped: confirmed.autoReaped,
        })
        return
      }
    }
  }

  /** A final report can outrun the doorbell. Sample every image before its row is collectible. */
  private sampleProcessUsage(root: OwnerRoot, pid: number): void {
    for (const image of this.images.values()) {
      if (image.root === root && image.handle.pid === pid) image.lane.sampleUsage?.()
    }
  }

  /** Sequence state exists only while the image is registered; a late forward never recreates it. */
  private noticeReceived(key: number, seq: number): void {
    const received = this.received.get(key)
    if (received === undefined || !(seq > received)) return
    this.received.set(key, seq)
    this.fence.changed()
  }

  private refuseImage(message: {
    readonly key: number
    readonly parkLane?: SharedArrayBuffer
    readonly kickPort?: MessagePort
  }): void {
    refuseStartPermit(message.parkLane)
    if (!message.kickPort) return
    // ProcessOwnerHost.flush sends the doorbell before any image. Without it there is no
    // live registration channel to deliver a matching retirement.
    if (!this.doorbell) {
      message.kickPort.close()
      return
    }
    this.doorbell.holdRefusedKick(message.key, message.kickPort)
  }

  private register(message: MainRegistration): void {
    const root = this.roots.get(message.root)
    if (!root || !this.doorbell) {
      this.refuseImage(message)
      return
    }
    const image = this.mainImage(root, message)
    if (message.ttyTransfers && !adoptImageTtyTransfers(root, image, message.ttyTransfers)) {
      this.refuseImage(message)
      return
    }
    this.installMain(image, message)
  }

  private mainImage(root: OwnerRoot, message: MainRegistration): OwnerImage {
    const lane = new OwnerLaneView({ lane: message.lane, body: message.body })
    const park =
      message.parkLane && message.parkLane.byteLength >= 4
        ? new Int32Array(message.parkLane, 0, 1)
        : undefined
    return {
      key: message.key,
      holder: message.key,
      root,
      handle: { directory: message.directory, slot: message.slot, pid: message.pid },
      generation: message.generation,
      contextKey: message.contextKey,
      ...(message.vfsLaneId === undefined ? {} : { vfsLaneId: message.vfsLaneId }),
      caller: message.caller,
      ...(message.cgroup === undefined ? {} : { cgroup: message.cgroup }),
      ...(message.hostPrograms === undefined ? {} : { hostPrograms: message.hostPrograms }),
      ...(message.commandTransfer ? { commandTransfer: message.commandTransfer } : {}),
      ...(message.hostCommand ? { hostCommand: true } : {}),
      lane,
      ...(park ? { park } : {}),
      retired: false,
    }
  }

  private installMain(image: OwnerImage, message: MainRegistration): void {
    const { root, park, lane } = image
    if (park) addImagePark(root, message.pid, park)
    this.images.set(message.key, image)
    this.received.set(message.key, 0)
    let row: ReturnType<typeof directoryState> | undefined
    try {
      row = directoryState(image.handle)
      if (row.parentPid !== 0) {
        addLogicalMember(
          root,
          row.processIdentity.pid,
          message.slot,
          message.pid,
          message.generation,
          row,
        )
      }
    } catch {
      /* Row already collected before registration arrived. */
    }
    // A launched CPU image (it has a park lane; page-held command and embedder channels do not)
    // has its permit decided in this turn, after the member joined any job stop in progress.
    if (row && message.parkLane) lane.sampleUsage = imageUsage(image.handle, message.parkLane)
    if (message.parkLane)
      root.threads?.registerMain({
        key: message.key,
        handle: image.handle,
        generation: message.generation,
        parkLane: message.parkLane,
        ...(row ? { row } : {}),
      })
    // The image may have published before its registration arrived: adding it scans it.
    this.doorbell!.add(message.key, lane, message.kickPort)
  }

  /**
   * Admit a secondary thread into its main image's epoch. The thread image shares the main
   * image's process, credentials and TTY holder; its permit starts pending and is decided by the
   * thread set. A main image that retired or an epoch that no longer admits refuses the permit,
   * so the thread's Worker returns without running guest code.
   */
  private admitThread(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.ADMIT_THREAD }>,
  ): void {
    const main = this.images.get(message.mainImage)
    const threads = main?.root.threads
    const row = main && !main.retired ? this.liveRow(main) : undefined
    if (!main || !row || !threads || !this.doorbell || !this.threadSpawns) {
      this.refuseImage(message)
      return
    }
    const admission = { key: message.key, parkLane: message.parkLane }
    let initialMask: bigint | undefined
    try {
      initialMask = this.threadSpawns.bind(message.ticket, main.handle.pid, admission)
    } catch (error) {
      if (!(error instanceof ProcessError)) throw error
      this.refuseImage(message)
      return
    }
    const lane = new OwnerLaneView({ lane: message.lane, body: message.body })
    const park = new Int32Array(message.parkLane, 0, 1)
    const image: OwnerImage = {
      ...threadImageBase(main),
      key: message.key,
      lane,
      park,
      retired: false,
      ...(initialMask === undefined ? {} : { signalMask: initialMask }),
    }
    lane.sampleUsage = imageUsage(main.handle, message.parkLane)
    addImagePark(main.root, main.handle.pid, park)
    this.images.set(message.key, image)
    this.received.set(message.key, 0)
    threads.settlePermits(main.handle.pid, row)
    this.doorbell.add(message.key, lane, message.kickPort)
  }

  /**
   * Release one hold of `endpointId` for the epoch whose images run in fs context `contextKey`.
   * The hold record is the once-only guard: an epoch that ended (exit or exec) dropped its record
   * as it retired, so a release that arrives after that finds nothing and does nothing.
   */
  private releaseTtyHold(contextKey: number, endpointId: number): void {
    for (const image of this.images.values()) {
      if (image.contextKey !== contextKey) continue
      image.root.ttys.closeHold(image.holder, endpointId)
      return
    }
  }

  private liveRow(image: OwnerImage): ReturnType<typeof directoryState> | undefined {
    try {
      return directoryState(image.handle)
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
      return undefined
    }
  }

  private onDoorbellWake(): void {
    for (const root of this.roots.values()) {
      if (root.ttys.parkedWaiterCount > 0) root.ttys.pruneCancelledWaiters()
      reconcilePendingLogicalStops(root)
      this.continuations?.reconcile(root)
    }
  }

  private reconcileRootLifecycles(root: OwnerRoot): void {
    reconcileOwnerGroupLifecycles(root, (outcome) => this.postSignalNotice(root.key, outcome))
    this.continuations?.reconcile(root)
    if (!this.kernel?.hasPendingStages) return
    for (const image of this.images.values()) {
      if (image.root !== root || !image.spawnCancel) continue
      if (!this.isImageCurrent(image)) image.spawnCancel.abort()
    }
  }

  private resolveLiveImageRow(imageKey: number): ReturnType<typeof directoryState> | undefined {
    const image = this.images.get(imageKey)
    if (!image || !this.isImageCurrent(image)) return undefined
    try {
      return directoryState(image.handle)
    } catch {
      return undefined
    }
  }

  /**
   * Only the main image takes catchable signals. For job control the terminal treats
   * other callers as blocking them regardless of their reported mask. A background
   * read gets `EIO` and a background write goes through.
   */
  private isCallerSignalIgnoredOrBlocked(caller: TtyCaller, signal: number): boolean {
    if (callerSignalClaim(caller) !== SignalClaim.MAIN) return true
    const row = this.resolveLiveImageRow(caller.imageKey)
    if (!row) return false
    try {
      const cell = controlLoad(row.signals.signalState, signal)
      return (cell & 3) === SignalDisposition.IGNORE || (cell & SIGNAL_BLOCKED) !== 0
    } catch {
      return false
    }
  }

  private isCallerSignalPending(caller: TtyCaller): boolean {
    if (caller.forkChild) return false
    const row = this.resolveLiveImageRow(caller.imageKey)
    if (!row) return false
    try {
      return claimedSignalPending(callerSignalClaim(caller), row.signals)
    } catch {
      return false
    }
  }

  private handleTtyRetainTransfer(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.TTY_RETAIN_TRANSFER }>,
  ): void {
    const root = this.roots.get(message.root)
    const image = this.images.get(message.imageKey)
    if (!root || !image) {
      this.postPageMessage({
        type: OwnerPageType.TTY_TRANSFER_RETAINED,
        id: message.id,
        ok: false,
        errno: ProcessErrno.SRCH,
      })
      return
    }
    try {
      const transfer = root.ttys.retainTransfer(image.holder, message.endpointId)
      this.postPageMessage({
        type: OwnerPageType.TTY_TRANSFER_RETAINED,
        id: message.id,
        ok: true,
        transfer,
      })
    } catch (error) {
      this.postPageMessage({
        type: OwnerPageType.TTY_TRANSFER_RETAINED,
        id: message.id,
        ok: false,
        errno: spawnError(error).errno,
      })
    }
  }

  /** One claimed request from the doorbell's scan, served as its own task. */
  private serve(key: number, request: OwnerRequestCopy): void {
    const image = this.images.get(key)
    if (!image || image.retired) return
    this.track(key, this.imageRequest(image, request))
  }

  private track(key: number, request: Promise<unknown>): void {
    const requests = this.inflight.get(key) ?? new Set<Promise<unknown>>()
    this.inflight.set(key, requests)
    requests.add(request)
    const settled = () => void requests.delete(request)
    void request.then(settled, settled)
  }

  /**
   * Closed to new work at once. The page hears of it once every image of the root is retired,
   * so nothing here still holds the root's buffers, and the work they accepted has finished.
   */
  private releaseRoot(key: number): void {
    const root = this.roots.get(key)
    if (root) {
      this.cancelSpawns(root)
      this.continuations?.dispose(root)
    }
    root?.pipeDirectory.clear()
    root?.ttys.dispose()
    root?.timers?.dispose()
    this.roots.delete(key)
    this.releasedRoots.add(key)
    this.releaseRootSignalAcks(key)
    this.forkFence.releaseRoot(key)
    this.hostTty.cancelRoot(key)
    this.rootUnreferenced(key)
  }

  private handleTimerFatal(root: OwnerRoot, fatalPids: readonly number[], signal: number): void {
    if (this.faulted || !this.live(root)) return
    this.reconcileRootLifecycles(root)
    this.postPageMessage({
      type: OwnerPageType.SIGNAL_NOTICE,
      root: root.key,
      pids: fatalPids,
      fatalPids,
      signal,
    })
  }

  private acknowledgeSignal(id: number, ok: boolean, errno?: number): void {
    const pending = this.signalAcks.get(id)
    if (!pending) return
    this.signalAcks.delete(id)
    pending.resolve(ok ? 0 : -(errno ?? WASI_EIO))
  }

  private releaseRootSignalAcks(root: number): void {
    for (const [id, pending] of Array.from(this.signalAcks)) {
      if (pending.root !== root) continue
      this.signalAcks.delete(id)
      pending.resolve(-ProcessErrno.SRCH)
    }
  }

  private releaseAllSignalAcks(): void {
    for (const pending of Array.from(this.signalAcks.values())) pending.resolve(-WASI_EIO)
    this.signalAcks.clear()
  }

  private handleExecCommit(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.EXEC_COMMIT }>,
  ): void {
    const root = this.roots.get(message.root)
    if (!root) {
      this.postPageMessage({
        type: OwnerPageType.EXEC_COMMITTED,
        id: message.id,
        ok: false,
        fatal: 0,
        errno: ProcessErrno.SRCH,
      })
      return
    }
    let reply: Extract<OwnerPageMessage, { type: typeof OwnerPageType.EXEC_COMMITTED }>
    try {
      const outcome = serveExecCommit(
        root,
        message.slot,
        message.pid,
        message.generation,
        message.contextKey,
      )
      if (outcome.fatal !== 0) this.reconcileRootLifecycles(root)
      reply = {
        type: OwnerPageType.EXEC_COMMITTED,
        id: message.id,
        ok: outcome.ok,
        fatal: outcome.fatal,
        ...(outcome.errno === undefined ? {} : { errno: outcome.errno }),
      }
    } catch (error) {
      reply = {
        type: OwnerPageType.EXEC_COMMITTED,
        id: message.id,
        ok: false,
        fatal: 0,
        errno: spawnError(error).errno,
      }
    }
    this.postPageMessage(reply)
  }

  private handlePageSignal(
    id: number,
    rootKey: number,
    run: (root: OwnerRoot) => {
      readonly found: boolean
      readonly delivered: boolean
      readonly pids: readonly number[]
      readonly fatalPids: readonly number[]
    },
  ): void {
    const root = this.roots.get(rootKey)
    if (!root) {
      this.postPageMessage({
        type: OwnerPageType.SIGNAL_RESULT,
        id,
        ok: false,
        found: false,
        delivered: false,
        pids: [],
        fatalPids: [],
        errno: ProcessErrno.SRCH,
      })
      return
    }
    let reply: Extract<OwnerPageMessage, { type: typeof OwnerPageType.SIGNAL_RESULT }>
    try {
      const outcome = run(root)
      if (outcome.fatalPids.length > 0) this.reconcileRootLifecycles(root)
      reply = {
        type: OwnerPageType.SIGNAL_RESULT,
        id,
        ok: true,
        found: outcome.found,
        delivered: outcome.delivered,
        pids: outcome.pids,
        fatalPids: outcome.fatalPids,
      }
    } catch (error) {
      reply = {
        type: OwnerPageType.SIGNAL_RESULT,
        id,
        ok: false,
        found: false,
        delivered: false,
        pids: [],
        fatalPids: [],
        errno: spawnError(error).errno,
      }
    }
    this.postPageMessage(reply)
  }

  private rootUnreferenced(key: number): void {
    if (!this.releasedRoots.has(key)) return
    for (const image of this.images.values()) if (image.root.key === key) return
    this.releasedRoots.delete(key)
    this.postPageMessage({ type: OwnerPageType.ROOT_RETIRED, key })
  }

  /** False once the page released `root`: its buffers take no new work. */
  private live(root: OwnerRoot): boolean {
    return this.roots.get(root.key) === root
  }

  private cancelSpawns(root?: OwnerRoot): void {
    for (const image of this.images.values()) {
      if (root && image.root !== root) continue
      const cancel = (image.spawnCancel ??= new AbortController())
      cancel.abort()
    }
  }

  /** Closed to new claims at once; a turn already accepted finishes and its reply goes nowhere. */
  private retire(key: number): void {
    const image = this.images.get(key)
    if (image?.retired) return
    const rollback = this.continuations?.retire(key)
    if (image) {
      image.lane.sampleUsage?.()
      image.lane.sampleUsage = undefined
      image.retired = true
      image.spawnCancel?.abort()
      image.root.threads?.retire(key)
      this.threadSpawns?.retired(key)
      clearImagePark(image, true)
    }
    this.doorbell?.delete(key)
    this.doorbell?.rescan()
    // Ends the image's claimed fences: their sequence state goes with the image.
    this.received.delete(key)
    this.fence.changed()
    if (image) {
      image.root.ttys.retireImage(key)
      this.reconcileRootLifecycles(image.root)
    }
    const requests = Array.from(this.inflight.get(key) ?? [])
    if (rollback) requests.push(rollback)
    void Promise.allSettled(requests)
      .then(() => this.settleRetiredFork(image))
      .then((settled) => {
        if (!settled || this.faulted) return
        this.images.delete(key)
        this.inflight.delete(key)
        this.postPageMessage({ type: OwnerPageType.IMAGE_SETTLED, key })
        if (image) this.rootUnreferenced(image.root.key)
      })
  }

  private settleRetiredFork(image: OwnerImage | undefined): Promise<boolean> {
    if (this.faulted) return Promise.resolve(false)
    if (!image) return Promise.resolve(true)
    return retireForkReservation(image, {
      ...(this.kernel ? { kernel: this.kernel } : {}),
      fault: (error) => this.faultOwner(error),
      forkDisposed: (imageKey, pid) => {
        this.postPageMessage({ type: OwnerPageType.FORK_DISPOSED, key: imageKey, pid })
      },
      fenceForkContext: (img) =>
        img.root.fenceForkContexts && !this.faulted
          ? this.forkFence.fence(img.root.key, img.key).catch(() => {})
          : Promise.resolve(),
    })
  }

  private async imageRequest(image: OwnerImage, copy: OwnerRequestCopy): Promise<void> {
    const lane = image.lane
    const id = copy.id
    let result: number
    let replyPayload: Uint8Array | undefined
    let isTtyOp = false
    let emitRefused = true
    try {
      if (this.faulted || !this.live(image.root))
        throw new ProcessError(ProcessErrno.SRCH, "process owner no longer serves this image")
      if ("errno" in copy) throw new ProcessError(copy.errno, "request body is invalid")
      const frame = decodeOwnerRequestFrame(copy.body, copy.length)
      switch (frame.kind) {
        case OwnerRequestKind.SPAWN:
          result = await this.claimedSpawn(image, lane, id, frame.body)
          break
        case OwnerRequestKind.KILL_PID:
          emitRefused = false
          result = await this.claimedSignal(image, () =>
            serveGuestKillPid(image, frame.pid, frame.signal),
          )
          break
        case OwnerRequestKind.KILL_JOB:
          emitRefused = false
          result = await this.claimedSignal(image, () =>
            serveGuestKillJob(image, frame.job, frame.signal),
          )
          break
        case OwnerRequestKind.SETPGID:
          emitRefused = false
          result = await this.claimedGroupChange(image, () =>
            serveGuestSetpgid(image, frame.pid, frame.pgid),
          )
          break
        case OwnerRequestKind.SETSID:
          emitRefused = false
          result = await this.claimedGroupChange(image, () => serveGuestSetsid(image))
          break
        case OwnerRequestKind.KILL_GROUP:
          emitRefused = false
          result = await this.claimedSignal(image, () =>
            serveGuestKillGroup(image, frame.pgid, frame.signal),
          )
          break
        case OwnerRequestKind.SIGNAL_DISPOSITION:
          emitRefused = false
          result = await this.claimedStopControl(image, (preSwept) =>
            serveGuestSignalDisposition(image, frame.signal, frame.mode, preSwept),
          )
          break
        case OwnerRequestKind.SIGNAL_MASK:
          emitRefused = false
          ;({ result, replyPayload } = await this.claimedSignalMaskReply(
            image,
            frame.how,
            frame.set,
          ))
          break
        case OwnerRequestKind.DEFAULT_STOP:
          emitRefused = false
          result = await this.claimedStopControl(image, (preSwept) =>
            serveGuestDefaultStop(image, frame.signal, preSwept),
          )
          break
        case OwnerRequestKind.START_STATUS:
          emitRefused = false
          checkSignalCaller(image)
          result = readSpawnStartReceipt(image.root, image.handle.pid, frame.pid)
          break
        case OwnerRequestKind.RELEASE_START_STATUS:
          emitRefused = false
          checkSignalCaller(image)
          result = releaseSpawnStartReceipt(image.root, image.handle.pid, frame.pid)
          break
        case OwnerRequestKind.ITIMER_GET:
        case OwnerRequestKind.ITIMER_SET:
        case OwnerRequestKind.TIMER_CREATE:
        case OwnerRequestKind.TIMER_SETTIME:
        case OwnerRequestKind.TIMER_GETTIME:
        case OwnerRequestKind.TIMER_GETOVERRUN:
        case OwnerRequestKind.TIMER_DELETE:
        case OwnerRequestKind.CLAIM_TIMER_SIGNAL:
          emitRefused = false
          checkSignalCaller(image)
          ;({ result, replyPayload } = serveTimerOwnerRequest(image, frame))
          break
        case OwnerRequestKind.TTY_OPENPT:
        case OwnerRequestKind.TTY_OPEN_PEER:
        case OwnerRequestKind.TTY_OPEN_SLAVE:
        case OwnerRequestKind.TTY_OPEN_CTTY:
        case OwnerRequestKind.TTY_READ:
        case OwnerRequestKind.TTY_WRITE:
        case OwnerRequestKind.TTY_IOCTL:
        case OwnerRequestKind.TTY_CLOSE:
        case OwnerRequestKind.TTY_DESCRIBE: {
          emitRefused = false
          isTtyOp = true
          const ttyReply = serveGuestTtyRequest(image, frame, this.isImageCurrent(image), () =>
            this.ttyParkContext(image, lane, id),
          )
          if (ttyReply.parked) return
          result = ttyReply.result
          replyPayload = ttyReply.replyPayload
          break
        }
        case OwnerRequestKind.THREAD_SPAWN:
          emitRefused = false
          result = await this.threadSpawn(image, frame.startArg)
          break
        case OwnerRequestKind.THREAD_ID_OF:
          emitRefused = false
          result = this.threadIdOf(image, frame.selector)
          break
        case OwnerRequestKind.CONTINUATION_RESERVE:
        case OwnerRequestKind.CONTINUATION_FINISH: {
          const reserving = frame.kind === OwnerRequestKind.CONTINUATION_RESERVE
          emitRefused = reserving
          const reply = reserving
            ? await this.reserveContinuation(image, id, frame.body)
            : await (this.continuations?.finish(image, frame.reserveId, frame.errno) ?? -ENOSYS)
          if (reply === undefined || !this.isImageCurrent(image)) return
          result = reply
          break
        }
        case OwnerRequestKind.FORK_RESERVE:
          emitRefused = false
          result = this.continuations?.pending(image)
            ? -ProcessErrno.AGAIN
            : await serveForkReserve(image, this.forkHost())
          break
        case OwnerRequestKind.FORK_CANCEL:
          emitRefused = false
          result = await serveForkCancel(image, frame.reservationPid, this.forkHost())
          break
        case OwnerRequestKind.FORK_EXIT:
          emitRefused = false
          result = await serveForkExit(
            image,
            frame.reservationPid,
            frame.outcomeKind,
            frame.outcomeCode,
            this.forkHost(),
            { id },
          )
          break
        case OwnerRequestKind.FORK_EXEC:
          result = await this.claimedForkExec(
            image,
            lane,
            id,
            frame.reservationPid,
            frame.signals,
            frame.body,
          )
          break
        default:
          throw new ProcessError(ProcessErrno.INVAL, "unknown owner request kind")
      }
    } catch (error) {
      // A fault ends the turn with no disposition: the page drops the dead owner's messages.
      if (error instanceof OwnerFaulted) return
      result = -spawnError(error).errno
    }
    if (this.faulted) return
    // Every claimed spawn (or undecodable frame that may have posted an attachment) gets one
    // disposition before DONE: a payload, or this refusal. Non-attachment ops emit neither.
    if (
      emitRefused &&
      result < 0 &&
      !this.postPageMessage({ type: OwnerPageType.REFUSED, key: image.key, id })
    )
      return
    lane.complete(id, result, isTtyOp ? (replyPayload ?? EMPTY_TTY_REPLY) : replyPayload)
    wakeDirectory(image.handle.directory)
    if (image.park) wakeParkWord(image.park)
  }

  private isImageCurrent(image: OwnerImage): boolean {
    if (image.retired || this.faulted || !this.live(image.root)) return false
    try {
      const state = directoryState(image.handle)
      return (
        controlLoad(state.imageAdmission) === image.generation &&
        readOutcome(state.signals.outcome) === null
      )
    } catch {
      return false
    }
  }

  private resolveLiveTtyCaller(imageKey: number): TtyCaller | undefined {
    const image = this.images.get(imageKey)
    if (!image || !this.isImageCurrent(image)) return undefined
    try {
      return buildOwnerTtyCaller(image, true)
    } catch {
      return undefined
    }
  }

  private ttyParkContext(image: OwnerImage, lane: OwnerLaneView, id: number): TtyParkContext {
    return createTtyParkContext(
      image,
      lane,
      id,
      () => this.isImageCurrent(image),
      () => this.faulted,
    )
  }

  private async claimedGroupChange(
    image: OwnerImage,
    run: () => GroupChangeOutcome,
  ): Promise<number> {
    const outcome = run()
    if (outcome.swept.length > 0) {
      // Wait for host reconciliation of unrelated swept jobs, without overwriting an
      // already-committed membership mutation or POSIX error with an unrelated ack failure.
      await this.claimedSignal(image, () => ({
        pids: outcome.swept,
        fatalPids: outcome.swept,
        signal: Signal.SIGKILL,
      }))
    }
    this.reconcileRootLifecycles(image.root)
    return outcome.result
  }

  private async claimedStopControl(
    image: OwnerImage,
    run: (preSwept: readonly number[]) => {
      readonly result: number
      readonly fatalPids: readonly number[]
      readonly fatalSignal: number
    },
  ): Promise<number> {
    const preSwept = checkSignalCaller(image)
    const outcome = run(preSwept)
    if (outcome.fatalPids.length > 0) {
      await this.claimedSignal(image, () => ({
        pids: outcome.fatalPids,
        fatalPids: outcome.fatalPids,
        signal: outcome.fatalSignal,
      }))
    }
    return outcome.result
  }

  private async claimedSignalMaskReply(
    image: OwnerImage,
    how: number,
    set: bigint | undefined,
  ): Promise<{ readonly result: number; readonly replyPayload: Uint8Array }> {
    // A shared secondary's mask is its own: no closing job or fatal acknowledgement holds it up.
    if (hasOwnSignalMask(image)) {
      const previous = serveThreadSignalMask(image, how, set)
      return { result: 0, replyPayload: encodeSignalMaskReply(previous) }
    }
    const preSwept = checkSignalCaller(image)
    const outcome = serveGuestSignalMask(image, how, set, preSwept)
    if (outcome.fatalPids.length > 0) {
      await this.claimedSignal(image, () => ({
        pids: outcome.fatalPids,
        fatalPids: outcome.fatalPids,
        signal: outcome.fatalSignal,
      }))
    }
    return { result: outcome.result, replyPayload: encodeSignalMaskReply(outcome.previous) }
  }

  private async claimedSignal(image: OwnerImage, run: () => GuestSignalOutcome): Promise<number> {
    const outcome = run()
    if (outcome.fatalPids.length > 0) this.reconcileRootLifecycles(image.root)
    if (outcome.pids.length === 0) return 0
    const waitAck = image.root.acknowledgeSignals === true && outcome.fatalPids.length > 0
    if (!waitAck) {
      this.postSignalNotice(image.root.key, outcome)
      return 0
    }
    const ack = this.nextSignalAck++
    const acknowledged = Promise.withResolvers<number>()
    this.signalAcks.set(ack, { root: image.root.key, resolve: acknowledged.resolve })
    try {
      this.postSignalNotice(image.root.key, outcome, ack)
    } catch (error) {
      this.signalAcks.delete(ack)
      throw error
    }
    return acknowledged.promise
  }

  private postSignalNotice(root: number, outcome: GuestSignalOutcome, ack?: number): void {
    const posted = this.postPageMessage({
      type: OwnerPageType.SIGNAL_NOTICE,
      root,
      pids: outcome.pids,
      fatalPids: outcome.fatalPids,
      signal: outcome.signal,
      ...(ack === undefined ? {} : { ack }),
    })
    if (!posted) throw new OwnerFaulted()
  }

  /**
   * Before turn P: a request whose launch attachment was not posted first is refused, then
   * the fence waits for the registration of any pipe it names that the owner lacks.
   */
  private async claimedSpawn(
    image: OwnerImage,
    lane: OwnerLaneView,
    id: number,
    request: unknown,
  ): Promise<number> {
    if (bodyNeedsAttachment(request) && lane.attached() !== id)
      throw new ProcessError(ProcessErrno.INVAL, "spawn attachment was not posted")
    const named = namedPipeIds(request)
    if (named.length) await this.fence.wait(image, lane, named)
    return this.spawn(image, request, { id })
  }

  private async reserveContinuation(image: OwnerImage, id: number, body: OwnerRequestBody) {
    const page = this.page.continuation
    const kernel = this.kernel
    if (!page || !kernel || !this.doorbell) return -ENOSYS
    if (!this.continuations) {
      const { OwnerContinuations } = await import("./continuation.ts")
      this.continuations ??= new OwnerContinuations({
        kernel,
        page,
        prepareMain: (root, message) => {
          if (!this.live(root) || this.images.has(message.key) || root.threads?.image(message.key))
            throw new ProcessError(ProcessErrno.AGAIN, "restore image key is not available")
          const child = this.mainImage(root, message)
          return () => this.installMain(child, message)
        },
        refuse: (registration) => this.refuseImage(registration),
        failedCleanup: (parent, error) => this.failedContinuationCleanup(parent, error),
        fault: (error) => this.faultOwner(error),
      })
    }
    if (!this.isImageCurrent(image)) return
    if (this.continuations.pending(image)) return -ProcessErrno.AGAIN
    if (bodyNeedsAttachment(body) && image.lane.attached() !== id) return -ProcessErrno.INVAL
    const names = namedPipeIds(body)
    if (names.length) await this.fence.wait(image, image.lane, names)
    if (!this.isImageCurrent(image) || !this.doorbell) return
    if (this.kernelStopped) return -ProcessErrno.AGAIN
    const { root } = image
    root.jobControl.onResume ??= (pid) => this.continuations?.reconcile(root, pid)
    return this.continuations.reserve(image, id, body)
  }

  private failedContinuationCleanup(parent: OwnerImage, error: Error): void {
    if (this.isImageCurrent(parent)) {
      const outcome = servePageSignalPid(parent.root, parent.handle.pid, Signal.SIGKILL)
      this.postSignalNotice(parent.root.key, { ...outcome, signal: Signal.SIGKILL })
      this.reconcileRootLifecycles(parent.root)
    }
    this.reportFatalError(error)
  }

  /**
   * `thread-spawn`: reserve a thread id in the caller's epoch and ask the page for its image. The
   * caller's reply waits for the image's start report (`THREAD_READY`) or its failure.
   */
  private async threadSpawn(image: OwnerImage, startArg: number): Promise<number> {
    const threads = image.root.threads
    if (!threads) throw new ProcessError(ProcessErrno.NOTSUP, "the process runs no thread set")
    if (!this.threadSpawns) {
      const { OwnerThreadSpawns } = await import("./thread-spawns.ts")
      // A concurrent first spawn may already have issued tickets. Keep that same table.
      this.threadSpawns ??= new OwnerThreadSpawns()
      if (!this.isImageCurrent(image)) return -ProcessErrno.SRCH
    }
    checkSignalCaller(image)
    const { payload, result } = this.threadSpawns.begin(threads, image, startArg)
    if (!this.postPageMessage({ type: OwnerPageType.THREAD_LAUNCH, payload }))
      throw new OwnerFaulted()
    return result
  }

  /**
   * `thread_id_of`: the public task of a local thread in the caller's current thread set, in this
   * turn. It reads only: no wait on the target, sweep, reservation or permit change.
   */
  private threadIdOf(image: OwnerImage, selector: number): number {
    const threads = image.root.threads
    if (!threads) return -ENOSYS
    if (selector < MAIN_THREAD_ID || selector >= THREAD_ID_LIMIT) return -ProcessErrno.INVAL
    if (!this.isImageCurrent(image)) return -ProcessErrno.SRCH
    return threads.publicTaskId(image, selector)
  }

  private async claimedForkExec(
    image: OwnerImage,
    lane: OwnerLaneView,
    id: number,
    reservationPid: number,
    signals: import("../signals.js").ForkExecSignalInit,
    request: unknown,
  ): Promise<number> {
    if (bodyNeedsAttachment(request) && lane.attached() !== id)
      throw new ProcessError(ProcessErrno.INVAL, "fork-exec attachment was not posted")
    const named = namedPipeIds(request)
    if (named.length) await this.fence.wait(image, lane, named)
    return serveForkExec(image, reservationPid, signals, request, this.forkHost(), { id })
  }

  private forkHost(): OwnerForkHost {
    return {
      ...(this.kernel ? { kernel: this.kernel } : {}),
      launch: (payload) => this.launch(payload),
      forkDisposed: (key, pid) => {
        this.postPageMessage({ type: OwnerPageType.FORK_DISPOSED, key, pid })
      },
      fenceForkContext: (img) =>
        img.root.fenceForkContexts && !this.faulted
          ? this.forkFence.fence(img.root.key, img.key)
          : Promise.resolve(),
      resumeForkContext: (img, target) =>
        img.root.fenceForkContexts && !img.retired && !this.faulted && this.live(img.root)
          ? this.forkFence.resume(img.root.key, img.key, target)
          : Promise.resolve(),
      fault: (error) => {
        this.faultOwner(error)
        throw new OwnerFaulted()
      },
      report: (error) => reportError(error),
      ...(this.barrier ? { barrier: this.barrier } : {}),
    }
  }

  private spawn(image: OwnerImage, request: unknown, source: OwnerRequestSource): Promise<number> {
    return serveSpawn(
      image,
      request,
      {
        ...(this.kernel ? { kernel: this.kernel } : {}),
        launch: (payload) => this.launch(payload),
        report: (error) => reportError(error),
        ...(this.barrier ? { barrier: this.barrier } : {}),
      },
      source,
    )
  }

  /** A failed post faults the owner and unwinds the turn: nothing after it may run. */
  private launch(payload: OwnerLaunchPayload): void {
    if (!this.postPageMessage({ type: OwnerPageType.LAUNCH, payload })) throw new OwnerFaulted()
  }

  private postPageMessage(message: OwnerPageMessage): boolean {
    if (this.faulted) return false
    try {
      this.page.postMessage(message)
      return true
    } catch (error) {
      this.faultOwner(error)
      return false
    }
  }

  private faultOwner(error: unknown): void {
    if (this.faulted) return
    this.faulted = true
    this.cancelSpawns()
    this.continuations?.dispose()
    this.doorbell?.stop()
    this.tick?.stop()
    this.fence.changed()
    this.releaseAllSignalAcks()
    this.forkFence.releaseAll()
    for (const image of this.images.values()) clearImagePark(image, true)
    this.hostTty.clear()
    for (const root of this.roots.values()) {
      root.ttys.dispose()
      root.timers?.dispose()
    }
    this.reportFault(error)
  }

  /** Drop the lane, then tell the page once no call holds it: the page then frees its charge. */
  private releaseKernel(kernel: LaneKernel): void {
    void kernel.stopped().then(() => {
      this.postPageMessage({ type: OwnerPageType.KERNEL_RELEASED })
    })
  }

  private reportFault(error: unknown): void {
    try {
      this.page.postMessage({ type: OwnerPageType.FAULT, message: String(error) })
    } catch {
      this.reportFatalError(error)
    }
  }

  private reportFatalError(error: unknown): void {
    if (this.page.reportError) {
      this.page.reportError(error)
      return
    }
    reportError(error)
  }
}

function reportError(error: unknown): void {
  queueMicrotask(() => {
    throw error
  })
}
