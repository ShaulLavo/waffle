import {
  reportWorkerLifetime,
  WorkerLifetimeType,
  type HoldWorkerLifetime,
  type WorkerLifetimeReply,
} from "../../core/worker-exit-lock.js"
import type { CallerContext } from "../../vfs/types.js"
import { controlLoad, controlStore } from "../control.js"
import { directoryState, isCollectedProcess, wakeDirectory } from "../directory.js"
import { ProcessIdentityAllocator } from "../identity.js"
import { readOutcome } from "../outcome.js"
import {
  attachPipePublicationRegistry,
  type PipePublicationRegistryHandle,
  type PipeSharedHandle,
} from "../pipes.js"
import {
  claimedSignalPending,
  SIGNAL_BLOCKED,
  SignalClaim,
  SignalDisposition,
  wakeParkWord,
} from "../signals.js"
import { spawnError } from "../start-failure.js"
import { callerSignalClaim, HOST_TTY_IMAGE_KEY, type TtyCaller } from "../tty/caller.js"
import { TtyController, type TtyParkContext, type TtyTransferRecord } from "../tty/controller.js"
import { allocateTtyTable } from "../tty/table.js"
import { type CommandPrograms, ProcessErrno, ProcessError, Signal } from "../types.js"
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
import { WakeTick } from "./wake.js"
import { OwnerLaneView, type OwnerRequestCopy } from "./lane.js"
import { decodeOwnerRequestFrame, OwnerRequestKind } from "./request-codec.js"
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
  type OwnerSignalTarget,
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
export type { ForkResumeTarget }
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
import type { OwnerThreadSpawns, ThreadLaunchPayload } from "./thread-spawns.ts"
import { OwnerThreads, refuseStartPermit } from "./threads.js"

/** Refuse an image or thread the owner cannot admit: fail its start permit, close its kick port. */
function refuseImage(message: {
  readonly parkLane?: SharedArrayBuffer
  readonly kickPort?: MessagePort
}): void {
  refuseStartPermit(message.parkLane)
  message.kickPort?.close()
}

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

/** Page to owner, on the owner Worker's own channel. */
export type OwnerControlMessage =
  | HoldWorkerLifetime
  | { readonly type: typeof OwnerControlType.DOORBELL; readonly doorbell: SharedArrayBuffer }
  | {
      readonly type: typeof OwnerControlType.KERNEL
      readonly lane: SharedArrayBuffer
      readonly epoch: number
      readonly port?: MessagePort
    }
  | { readonly type: typeof OwnerControlType.VFS_OWNER_LOST }
  | { readonly type: typeof OwnerControlType.KERNEL_STOPPED }
  | {
      readonly type: typeof OwnerControlType.ROOT
      readonly key: number
      readonly directory: SharedArrayBuffer
      /** The root's own row and the filesystem context its image runs in. */
      readonly slot: number
      readonly pid: number
      readonly contextKey: number
      readonly identity: SharedArrayBuffer
      readonly pipeRegistry: PipePublicationRegistryHandle
      readonly vfsAllocator: SharedArrayBuffer
      readonly machineId?: string
      readonly ttyTable?: SharedArrayBuffer
      readonly acknowledgeSignals?: boolean
      readonly fenceForkContexts?: boolean
    }
  | { readonly type: typeof OwnerControlType.RELEASE_ROOT; readonly key: number }
  | {
      readonly type: typeof OwnerControlType.EXEC_SEAL
      readonly id: number
      readonly root: number
      readonly slot: number
      readonly pid: number
      readonly generation: number
      readonly key: number
    }
  | {
      readonly type: typeof OwnerControlType.EXEC_COMMIT
      readonly id: number
      readonly root: number
      readonly slot: number
      readonly pid: number
      readonly generation: number
      /** The successor's filesystem context key, bound to the row as the exec commits. */
      readonly contextKey: number
    }
  | {
      readonly type: typeof OwnerControlType.SIGNAL_PID
      readonly id: number
      readonly root: number
      readonly pid: number
      readonly signal: number
    }
  | {
      readonly type: typeof OwnerControlType.SIGNAL_JOB
      readonly id: number
      readonly root: number
      readonly job: number
      readonly signal: number
    }
  | {
      readonly type: typeof OwnerControlType.SIGNAL_TARGETS
      readonly id: number
      readonly root: number
      readonly targets: readonly OwnerSignalTarget[]
      readonly signal: number
    }
  | {
      readonly type: typeof OwnerControlType.SIGNAL_ACK
      readonly id: number
      readonly ok: boolean
      readonly errno?: number
    }
  | {
      readonly type: typeof OwnerControlType.PIPE_REGISTER
      readonly root: number
      readonly pipe: PipeSharedHandle
    }
  | {
      readonly type: typeof OwnerControlType.PIPE_RETIRE
      readonly root: number
      readonly id: string
    }
  | {
      readonly type: typeof OwnerControlType.PIPE_NOTICE
      readonly image: number
      readonly seq: number
      readonly disposition: PipeNoticeDisposition
    }
  | {
      readonly type: typeof OwnerControlType.IMAGE
      readonly key: number
      readonly root: number
      readonly directory: SharedArrayBuffer
      readonly slot: number
      readonly pid: number
      readonly generation: number
      readonly contextKey: number
      readonly vfsLaneId?: number
      readonly caller: CallerContext
      readonly cgroup?: string
      readonly hostPrograms?: CommandPrograms
      readonly commandTransfer?: SharedArrayBuffer
      readonly hostCommand?: boolean
      readonly lane: SharedArrayBuffer
      readonly body: SharedArrayBuffer
      readonly ttyTransfers?: readonly number[]
      readonly parkLane?: SharedArrayBuffer
      readonly kickPort?: MessagePort
    }
  | {
      /**
       * A secondary thread of the epoch `mainImage` belongs to, with its own owner request area
       * and park lane. It reaches the process's TTY holds through the main image's holder.
       */
      readonly type: typeof OwnerControlType.ADMIT_THREAD
      readonly key: number
      readonly mainImage: number
      /** The `thread-spawn` whose reservation the image binds (`ThreadLaunchPayload.ticket`). */
      readonly ticket: number
      readonly lane: SharedArrayBuffer
      readonly body: SharedArrayBuffer
      readonly parkLane: SharedArrayBuffer
      readonly kickPort?: MessagePort
    }
  | { readonly type: typeof OwnerControlType.RETIRE_IMAGE; readonly key: number }
  /** Thread image `key` ran its start section: its `thread-spawn` caller gets the thread id. */
  | { readonly type: typeof OwnerControlType.THREAD_READY; readonly key: number }
  /** The page could not build the image for spawn `ticket`: the reservation is dropped. */
  | { readonly type: typeof OwnerControlType.THREAD_FAILED; readonly ticket: number }
  | {
      readonly type: typeof OwnerControlType.IMAGE_STOPPED
      readonly root: number
      readonly logicalPid: number
      readonly pid: number
      readonly generation: number
      /** The stopped image; absent when the member never launched one. */
      readonly key?: number
    }
  | {
      readonly type: typeof OwnerControlType.TTY_RETAIN_TRANSFER
      readonly id: number
      readonly root: number
      readonly imageKey: number
      readonly endpointId: number
    }
  | {
      readonly type: typeof OwnerControlType.TTY_RELEASE_TRANSFER
      readonly root: number
      readonly transferId: number
    }
  | {
      /**
       * The fs kernel saw the process's last slot of terminal endpoint `endpointId` close in a
       * lane that did not release it (`EndpointHolds`): release the hold of the epoch whose
       * images run in fs context `contextKey`. An epoch that ended released its holds already.
       */
      readonly type: typeof OwnerControlType.TTY_RELEASE_HOLD
      readonly contextKey: number
      readonly endpointId: number
    }
  | {
      readonly type: typeof OwnerControlType.TTY_SESSION_LEADER_EXIT
      readonly root: number
      readonly sessionId: number
    }
  | {
      readonly type: typeof OwnerControlType.TTY_PROCESS_EXIT
      readonly root: number
      readonly logicalPid: number
    }
  | ForkFenceControlMessage
  | {
      readonly type: typeof OwnerControlType.HOST_TTY_OPEN
      readonly id: number
      readonly root: number
      readonly cols: number
      readonly rows: number
    }
  | {
      readonly type: typeof OwnerControlType.HOST_TTY_WRITE
      readonly id: number
      readonly root: number
      readonly endpointId: number
      readonly bytes: Uint8Array
    }
  | {
      readonly type: typeof OwnerControlType.HOST_TTY_READ
      readonly id: number
      readonly root: number
      readonly endpointId: number
      readonly maxBytes: number
    }
  | {
      readonly type: typeof OwnerControlType.HOST_TTY_READ_CANCEL
      readonly id: number
      readonly root: number
    }
  | {
      readonly type: typeof OwnerControlType.HOST_TTY_RESIZE
      readonly root: number
      readonly endpointId: number
      readonly cols: number
      readonly rows: number
    }
  | {
      readonly type: typeof OwnerControlType.HOST_TTY_CLOSE
      readonly root: number
      readonly endpointId: number
    }
  | {
      readonly type: typeof OwnerControlType.CONFIRM_PROCESS
      readonly id: number
      readonly root: number
      readonly slot: number
      readonly pid: number
      readonly retire?: boolean
    }

/** accepted: registered, or already registered; closed: registered and retired at once. */
export type PipeNoticeDisposition = "accepted" | "closed" | "rejected"

/** Owner to page. */
export type OwnerPageMessage =
  | WorkerLifetimeReply
  | { readonly type: typeof OwnerPageType.LAUNCH; readonly payload: OwnerLaunchPayload }
  | { readonly type: typeof OwnerPageType.THREAD_LAUNCH; readonly payload: ThreadLaunchPayload }
  | { readonly type: typeof OwnerPageType.REFUSED; readonly key: number; readonly id: number }
  | {
      readonly type: typeof OwnerPageType.FORK_DISPOSED
      readonly key: number
      readonly pid: number
    }
  | { readonly type: typeof OwnerPageType.IMAGE_SETTLED; readonly key: number }
  | { readonly type: typeof OwnerPageType.ROOT_RETIRED; readonly key: number }
  | { readonly type: typeof OwnerPageType.PIPE_RETIRED; readonly root: number; readonly id: string }
  | { readonly type: typeof OwnerPageType.FAULT; readonly message: string }
  | { readonly type: typeof OwnerPageType.KERNEL_RELEASED }
  | {
      readonly type: typeof OwnerPageType.EXEC_SEALED
      readonly id: number
      readonly ok: boolean
      readonly errno?: number
    }
  | {
      readonly type: typeof OwnerPageType.EXEC_COMMITTED
      readonly id: number
      readonly ok: boolean
      readonly fatal: number
      readonly errno?: number
    }
  | {
      readonly type: typeof OwnerPageType.SIGNAL_RESULT
      readonly id: number
      readonly ok: boolean
      readonly found: boolean
      readonly delivered: boolean
      readonly pids: readonly number[]
      readonly fatalPids: readonly number[]
      readonly errno?: number
    }
  | {
      readonly type: typeof OwnerPageType.SIGNAL_NOTICE
      readonly root: number
      readonly pids: readonly number[]
      readonly fatalPids: readonly number[]
      readonly signal: number
      readonly ack?: number
    }
  | {
      readonly type: typeof OwnerPageType.TTY_TRANSFER_RETAINED
      readonly id: number
      readonly ok: boolean
      readonly transfer?: TtyTransferRecord
      readonly errno?: number
    }
  | ForkFencePageMessage
  | {
      readonly type: typeof OwnerPageType.PROCESS_CONFIRMED
      readonly id: number
      readonly root: number
      readonly pid: number
      readonly job: number
      readonly autoReaped: boolean
    }
  | {
      readonly type: typeof OwnerPageType.HOST_TTY_OPENED
      readonly id: number
      readonly ok: boolean
      readonly slot?: number
      readonly generation?: number
      readonly endpointId?: number
      readonly errno?: number
    }
  | {
      readonly type: typeof OwnerPageType.HOST_TTY_WRITTEN
      readonly id: number
      readonly ok: boolean
      readonly consumed: number
      readonly errno?: number
    }
  | {
      readonly type: typeof OwnerPageType.HOST_TTY_READ_REPLY
      readonly id: number
      readonly ok: boolean
      readonly bytes?: Uint8Array
      readonly eof?: boolean
      readonly errno?: number
    }

export interface OwnerPage {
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
/** The root's row names the filesystem context its image runs in, as a spawn's row does. */
function bindRootContext(
  directory: SharedArrayBuffer,
  slot: number,
  pid: number,
  contextKey: number,
): void {
  try {
    controlStore(directoryState({ directory, slot, pid }).context, 0, contextKey)
  } catch (error) {
    // A root that is already gone has nothing to show.
    if (!isCollectedProcess(error)) throw error
  }
}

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
    this.doorbell?.stop()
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
        return
      case OwnerControlType.KERNEL_STOPPED:
        this.kernelStopped = true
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
      case OwnerControlType.EXEC_SEAL:
        this.handleExecSeal(message)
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

  /** Sequence state exists only while the image is registered; a late forward never recreates it. */
  private noticeReceived(key: number, seq: number): void {
    const received = this.received.get(key)
    if (received === undefined || !(seq > received)) return
    this.received.set(key, seq)
    this.fence.changed()
  }

  private register(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.IMAGE }>,
  ): void {
    const root = this.roots.get(message.root)
    if (!root || !this.doorbell) {
      refuseImage(message)
      return
    }
    const lane = new OwnerLaneView({ lane: message.lane, body: message.body })
    const park =
      message.parkLane && message.parkLane.byteLength >= 4
        ? new Int32Array(message.parkLane, 0, 1)
        : undefined
    const image: OwnerImage = {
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
    if (park) addImagePark(root, message.pid, park)
    if (message.ttyTransfers && !adoptImageTtyTransfers(root, image, message.ttyTransfers)) {
      refuseImage(message)
      return
    }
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
    if (message.parkLane)
      root.threads?.registerMain({
        key: message.key,
        handle: image.handle,
        generation: message.generation,
        parkLane: message.parkLane,
        ...(row ? { row } : {}),
      })
    // The image may have published before its registration arrived: adding it scans it.
    this.doorbell.add(message.key, lane, message.kickPort)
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
      refuseImage(message)
      return
    }
    const admission = { key: message.key, parkLane: message.parkLane }
    try {
      this.threadSpawns.bind(message.ticket, main.handle.pid, admission)
    } catch (error) {
      if (!(error instanceof ProcessError)) throw error
      refuseImage(message)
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
    }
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
    }
  }

  private reconcileRootLifecycles(root: OwnerRoot): void {
    reconcileOwnerGroupLifecycles(root, (outcome) => this.postSignalNotice(root.key, outcome))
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
   * Whether `signal` is ignored or blocked for the caller. A thread other than the main image takes
   * no catchable signal, so its mask reports every catchable signal blocked: a background read gets
   * `EIO` and a background write goes through, as on Linux for a thread that blocks them.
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

  private handleExecSeal(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.EXEC_SEAL }>,
  ): void {
    const { root, key, slot, pid, generation, id } = message
    const type = OwnerPageType.EXEC_SEALED
    const image = this.images.get(key)
    const threads = image?.root.threads
    try {
      if (!image || !threads || image.retired || image.root !== this.roots.get(root) ||
          image.handle.slot !== slot || image.handle.pid !== pid || image.generation !== generation)
        throw new ProcessError(ProcessErrno.SRCH, "unknown exec caller")
      threads.sealExec(image.handle, key, generation)
      this.threadSpawns?.seal(threads, pid, generation)
    } catch (error) {
      this.postPageMessage({ type, id, ok: false, errno: spawnError(error).errno })
      return
    }
    this.postPageMessage({ type, id, ok: true })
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

  /** Closed to new claims at once; a turn already accepted finishes and its reply goes nowhere. */
  private retire(key: number): void {
    const image = this.images.get(key)
    if (image?.retired) return
    if (image) {
      image.retired = true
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
        case OwnerRequestKind.FORK_RESERVE:
          emitRefused = false
          result = await serveForkReserve(image, this.forkHost())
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
