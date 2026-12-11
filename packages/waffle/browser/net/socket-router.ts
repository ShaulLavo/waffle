import { EAGAIN, ECANCELED, EINVAL } from "../../core/control/errno.js"
import type { ProcessContextRef } from "../../vfs/worker/protocol.js"
import {
  NET_LANE_HEADER_BYTES,
  NET_LANE_HEADER_WORDS,
  NET_LANE_PAYLOAD_BYTES,
  NET_WORD_ARG0,
  NET_WORD_ARG1,
  NET_WORD_ARG2,
  NET_WORD_OP,
  NET_WORD_PARK,
  NET_WORD_PAYLOAD_LEN,
  NET_WORD_POLL_NOTIFY,
  NET_WORD_SEQ,
  NetOp,
  closeSocketLaneViews,
  wakeSocketWord,
  type SocketLaneMessage,
  netWordByteOffset,
} from "./socket-lane-layout.js"
import {
  PAGE_PIN_SLOT_COUNT,
  PAGE_PIN_TABLE_BYTES,
  doneReply,
  mapFsError,
  restartReply,
  type AttachSocketLaneOptions,
  type AttachedSocketLaneHandle,
  type KernelSocketRouterOptions,
  type SocketDropListener,
  type SocketForkResumeTarget,
  type SocketKernelBridge,
} from "./socket-router-helpers.js"
import { claimLaneSocket, type ClaimAttempt } from "./socket-claim.js"
import {
  applySocketDrops,
  SOCKET_DROP_SEQUENCE_BYTES,
  type RouterDrops,
} from "./socket-drop-fence.js"
import { readRequestAddress, type LaneReply } from "./socket-router-datagram.js"
import {
  isOpCancelled,
  writeReply,
  type ActiveOpControl,
  type ActiveProcessContext,
  type AttachedLane,
  type SocketOpServices,
} from "./socket-router-lane.js"
import { opAccept4, opConnect } from "./socket-router-connect.js"
import { clearPollWatches, opPollReadiness, setExternalPollWake } from "./socket-router-poll.js"
import {
  opBind,
  opGetName,
  opGetSockOpt,
  opListen,
  opSetSockOpt,
  opShutdown,
  opSocket,
  opSocketPair,
} from "./socket-router-setup.js"
import { opPeekNext, opRecv, opSend } from "./socket-router-stream.js"

export {
  PAGE_PIN_TABLE_BYTES,
  type AttachSocketLaneOptions,
  type AttachedSocketLaneHandle,
  type KernelSocketRouterOptions,
  type SocketDropListener,
  type SocketForkResumeTarget,
  type SocketKernelBridge,
}

let nextPinTableId = 1

/**
 * Page-side `runtime_net` router: owns the 4 KiB Page-private `pagePinWords` SAB (I13),
 * per-worker lane attachments, Michael-2004 claim/pin validation, pre-rewrite fork fencing (I7),
 * single-commit lossless `accept4`, and I10 cancel-before-effect wait loops.
 */
export class KernelSocketRouter {
  /** The endpoint table, fs kernel and claim lent to every lane op; built once, never per op. */
  private readonly services: SocketOpServices
  private readonly releaseControl: (buffer: SharedArrayBuffer) => void
  private readonly pinTableId: number
  private pinSab: SharedArrayBuffer | undefined
  private pagePinWords: Int32Array | undefined
  private pinReleased = false
  private readonly drops: RouterDrops
  private readonly freePinIndices: number[] = []
  private readonly lanes = new Map<number, AttachedLane>()
  private readonly lanesByImageKey = new Map<number, Set<AttachedLane>>()
  private nextLaneId = 1
  private nextOwnerToken = 1
  private disposed = false
  private disposePromise: Promise<void> | undefined

  private constructor(
    options: KernelSocketRouterOptions,
    pinTableId: number,
    pinSab: SharedArrayBuffer,
    drops: RouterDrops,
  ) {
    this.services = {
      sockets: options.sockets,
      fs: options.fs,
      claim: (lane, requiredAccess) => this.claimSocket(lane, requiredAccess),
    }
    this.releaseControl = options.releaseControl
    this.drops = drops
    this.pinTableId = pinTableId
    this.pinSab = pinSab
    this.pagePinWords = new Int32Array(pinSab)
    for (let i = PAGE_PIN_SLOT_COUNT - 1; i >= 0; i--) {
      this.freePinIndices.push(i)
    }
  }

  /**
   * Allocate and register the 4 KiB Page-private `pagePinWords` SAB and the drop sequence before
   * serving any lane. The router applies the kernel's socket drops itself, so it knows which
   * published drops a lane call must wait for.
   */
  static async create(options: KernelSocketRouterOptions): Promise<KernelSocketRouter> {
    const pinTableId = nextPinTableId++
    const pinSab = options.allocateControl(PAGE_PIN_TABLE_BYTES)
    let dropSab: SharedArrayBuffer
    try {
      dropSab = options.allocateControl(SOCKET_DROP_SEQUENCE_BYTES)
    } catch (error) {
      options.releaseControl(pinSab)
      throw error
    }
    let released = false
    const releaseOnce = () => {
      if (released) return
      released = true
      options.releaseControl(pinSab)
      options.releaseControl(dropSab)
    }
    const drops = applySocketDrops(options, dropSab)
    try {
      drops.fence.startAt(await options.fs.registerPinTable(pinTableId, pinSab, dropSab))
    } catch (error) {
      drops.unsubscribe()
      // Only release the tickets if the fs kernel acknowledges unregister or physically stops.
      options.fs.unregisterPinTable(pinTableId).then(releaseOnce, () => {
        options.fs.onKernelStopped(releaseOnce)
      })
      throw error
    }
    return new KernelSocketRouter(options, pinTableId, pinSab, drops)
  }

  get activeLaneCount(): number {
    return this.lanes.size
  }

  get freePinSlotCount(): number {
    return this.freePinIndices.length
  }

  /** Lane calls waiting for the router to apply socket drops the kernel already published. */
  get fencedCallCount(): number {
    return this.drops.fence.waitingCount
  }

  /** Total active `poll_oneoff` endpoint watches retained across all attached worker lanes. */
  get pollWatchCount(): number {
    let total = 0
    for (const lane of this.lanes.values()) total += lane.pollWatches.size
    return total
  }

  /** Attach one guest Worker's ticketed 68 KiB socket lane and port to this router. */
  async attachWorker(options: AttachSocketLaneOptions): Promise<AttachedSocketLaneHandle> {
    if (this.disposed || !this.pagePinWords) {
      options.port.close()
      throw new Error("KernelSocketRouter is disposed")
    }
    const pinIndex = this.freePinIndices.pop()
    if (pinIndex === undefined) {
      options.port.close()
      throw new Error("KernelSocketRouter pin table exhausted")
    }
    let ctxRef: ProcessContextRef
    try {
      ctxRef = await this.services.fs.getProcessContext(options.context)
    } catch (error) {
      this.freePinIndices.push(pinIndex)
      options.port.close()
      throw error
    }
    if (this.disposed || !this.pagePinWords) {
      this.freePinIndices.push(pinIndex)
      options.port.close()
      throw new Error("KernelSocketRouter is disposed")
    }
    const laneId = this.nextLaneId++
    const ownerToken = this.nextOwnerToken++
    const parentContext: ActiveProcessContext = {
      contextKey: ctxRef.contextKey,
      contextIncarnation: ctxRef.contextIncarnation,
      context: options.context,
      egress: options.egress,
    }
    const lanePark = new Int32Array(options.lane, netWordByteOffset(NET_WORD_PARK), 1)
    const lane: AttachedLane = {
      laneId,
      ownerToken,
      imageKey: options.imageKey,
      pinIndex,
      slotTable: new Int32Array(options.slotTable),
      port: options.port,
      words: new Int32Array(options.lane, 0, NET_LANE_HEADER_WORDS),
      lanePark,
      park: options.park ? new Int32Array(options.park, 0, 1) : lanePark,
      pollNotify: new Int32Array(options.lane, netWordByteOffset(NET_WORD_POLL_NOTIFY), 1),
      payload: new Uint8Array(options.lane, NET_LANE_HEADER_BYTES, NET_LANE_PAYLOAD_BYTES),
      parentContext,
      activeContext: parentContext,
      forkFenced: false,
      detached: false,
      activeOp: undefined,
      activeControl: undefined,
      peekState: undefined,
      sendCallDeadline: undefined,
      recvCallDeadline: undefined,
      externalPollWake: undefined,
      pollWatches: new Map(),
      detachPromise: undefined,
    }
    this.lanes.set(laneId, lane)
    if (lane.imageKey !== undefined) {
      let set = this.lanesByImageKey.get(lane.imageKey)
      if (!set) {
        set = new Set()
        this.lanesByImageKey.set(lane.imageKey, set)
      }
      set.add(lane)
    }
    lane.port.onmessage = (event: MessageEvent<SocketLaneMessage>) => {
      this.onLaneMessage(lane, event.data)
    }
    lane.port.start?.()
    return {
      laneId,
      ownerToken,
      detach: () => this.detachWorker(laneId),
    }
  }

  /**
   * Detach a Worker lane: refuses new work, cancels any active op and fs-kernel reservations,
   * and waits for `activeOp` to finish unpinning before recycling `pinIndex` (I1).
   */
  detachWorker(laneId: number): Promise<void> {
    const lane = this.lanes.get(laneId)
    if (!lane) return Promise.resolve()
    if (lane.detachPromise) return lane.detachPromise
    const externalPollWake = lane.externalPollWake
    lane.detached = true
    lane.peekState = undefined
    lane.sendCallDeadline = undefined
    lane.recvCallDeadline = undefined
    lane.port.onmessage = null
    lane.port.close()
    if (lane.activeControl) {
      lane.activeControl.cancelled = true
      lane.activeControl.onCancel?.()
    }
    closeSocketLaneViews(lane.words, lane.park, lane.pollNotify, "canceled")
    if (lane.lanePark !== lane.park) wakeSocketWord(lane.lanePark)
    if (externalPollWake) wakeSocketWord(externalPollWake)
    lane.externalPollWake = undefined
    clearPollWatches(lane)
    const cancelReservations = this.services.fs
      .cancelWorkerSocketReservations(lane.ownerToken)
      .catch(() => {})
    const pendingOp = lane.activeOp ?? Promise.resolve()
    lane.detachPromise = Promise.allSettled([pendingOp, cancelReservations]).then(() => {
      this.lanes.delete(laneId)
      if (lane.imageKey !== undefined) {
        const set = this.lanesByImageKey.get(lane.imageKey)
        set?.delete(lane)
        if (set && set.size === 0) this.lanesByImageKey.delete(lane.imageKey)
      }
      this.freePinIndices.push(lane.pinIndex)
    })
    return lane.detachPromise
  }

  /**
   * Pre-rewrite Phase 1 fork fence (I7): freeze new claims on all lanes of `imageKey` and
   * await settlement of any in-flight Page op before the fs kernel rewrites the slot table.
   */
  async fenceForkContext(imageKey: number): Promise<void> {
    const lanes = this.lanesByImageKey.get(imageKey)
    if (!lanes || lanes.size === 0) return
    const waits: Promise<void>[] = []
    for (const lane of Array.from(lanes)) {
      lane.forkFenced = true
      lane.peekState = undefined
      lane.sendCallDeadline = undefined
      lane.recvCallDeadline = undefined
      lane.externalPollWake = undefined
      clearPollWatches(lane)
      if (lane.activeControl) {
        lane.activeControl.cancelled = true
        lane.activeControl.onCancel?.()
      }
      if (lane.activeOp) waits.push(lane.activeOp)
    }
    if (waits.length > 0) await Promise.allSettled(waits)
  }

  /**
   * Post-rewrite Phase 1 fork resume (I7): switch authenticated `activeContext` on `imageKey`'s
   * lanes and clear `forkFenced` so the guest can safely issue socket ops in the new context.
   */
  async resumeForkContext(imageKey: number, target: SocketForkResumeTarget): Promise<void> {
    const lanes = this.lanesByImageKey.get(imageKey)
    if (!lanes || lanes.size === 0) return
    let child: Omit<ActiveProcessContext, "egress"> | undefined
    if (target.kind === "child") {
      const ref = await this.services.fs.getProcessContext(target.context)
      if (ref.contextKey !== target.contextKey) {
        throw new Error(
          `Fork context mismatch for context ${target.context}: expected ${target.contextKey}, got ${ref.contextKey}`,
        )
      }
      child = {
        contextKey: ref.contextKey,
        contextIncarnation: ref.contextIncarnation,
        context: target.context,
      }
    }
    for (const lane of Array.from(lanes)) {
      if (lane.detached || this.disposed) continue
      // A fork child runs with its parent's outbound authority.
      lane.activeContext = child
        ? { ...child, egress: lane.parentContext.egress }
        : lane.parentContext
      lane.forkFenced = false
    }
  }

  /**
   * Fence all new ops, detach all active lanes and wait for every `activeOp` to unpin, drop the
   * Page reference to `pagePinWords`, and release the 4 KiB ticket ONLY after fs-kernel
   * `unregisterPinTable` acknowledgement or proven fs-kernel Worker stop (I13).
   */
  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    this.disposed = true
    this.drops.fence.stop()
    const detachAll = Array.from(this.lanes.keys(), (id) => this.detachWorker(id))
    this.disposePromise = Promise.allSettled(detachAll).then(async () => {
      this.drops.unsubscribe()
      const sab = this.pinSab
      this.pagePinWords = undefined
      if (!sab) return
      const releaseOnce = () => {
        if (this.pinReleased) return
        this.pinReleased = true
        this.pinSab = undefined
        this.releaseControl(sab)
        this.releaseControl(this.drops.sab)
      }
      try {
        await this.services.fs.unregisterPinTable(this.pinTableId)
        releaseOnce()
      } catch {
        // fs-kernel Worker may still map the pin table: keep the 4 KiB charge until proven stop.
        this.services.fs.onKernelStopped(releaseOnce)
      }
    })
    return this.disposePromise
  }

  private onLaneMessage(lane: AttachedLane, message: SocketLaneMessage): void {
    if (lane.detached) return
    if (message.type === "poll-wake") {
      setExternalPollWake(lane, message.wake, message.byteOffset)
      return
    }
    if (message.type === "poll-wake-clear") {
      lane.externalPollWake = undefined
      return
    }
    if (message.type === "poll-unwatch") {
      clearPollWatches(lane)
      return
    }
    if (message.type === "cancel") {
      const control = lane.activeControl
      if (control && control.seq === message.seq) {
        control.cancelled = true
        control.onCancel?.()
      }
      return
    }
    if (message.type !== "request") return
    const seq = Atomics.load(lane.words, NET_WORD_SEQ)
    const useLanePark = Atomics.load(lane.words, NET_WORD_OP) === NetOp.POLL_READINESS
    if (this.disposed || lane.forkFenced) {
      writeReply(lane, doneReply(ECANCELED), useLanePark)
      return
    }
    if (lane.activeOp) {
      writeReply(lane, doneReply(EAGAIN), useLanePark)
      return
    }
    const control: ActiveOpControl = { seq, cancelled: false }
    lane.activeControl = control
    const opPromise = this.dispatchOp(lane, control)
      .then(
        (reply) => {
          if (!lane.detached) writeReply(lane, reply, useLanePark)
        },
        (error) => {
          if (!lane.detached) writeReply(lane, doneReply(mapFsError(error)), useLanePark)
        },
      )
      .finally(() => {
        if (lane.activeControl === control) lane.activeControl = undefined
        if (lane.activeOp === opPromise) lane.activeOp = undefined
      })
    lane.activeOp = opPromise
  }

  private async dispatchOp(lane: AttachedLane, control: ActiveOpControl): Promise<LaneReply> {
    // A drop the kernel published before this call arrived changes what the call sees.
    const fence = this.drops.fence.wait()
    if (fence) {
      await fence
      const stopped = this.droppedCallReply(lane, control)
      if (stopped) return stopped
    }
    const services = this.services
    const op = Atomics.load(lane.words, NET_WORD_OP)
    const arg0 = Atomics.load(lane.words, NET_WORD_ARG0)
    const arg1 = Atomics.load(lane.words, NET_WORD_ARG1)
    const arg2 = Atomics.load(lane.words, NET_WORD_ARG2)
    const payloadLen = Math.max(
      0,
      Math.min(Atomics.load(lane.words, NET_WORD_PAYLOAD_LEN), NET_LANE_PAYLOAD_BYTES),
    )
    const payload = payloadLen > 0 ? lane.payload.slice(0, payloadLen) : new Uint8Array(0)
    switch (op) {
      case NetOp.SOCKET:
        return opSocket(services, lane, arg0, arg1, arg2)
      case NetOp.SOCKETPAIR:
        return opSocketPair(services, lane, arg0, arg1, arg2)
      case NetOp.BIND:
        return opBind(services, lane, payload)
      case NetOp.LISTEN:
        return opListen(services, lane, arg0)
      case NetOp.CONNECT:
        return opConnect(services, lane, control, payload)
      case NetOp.ACCEPT4:
        return opAccept4(services, lane, control, arg0)
      case NetOp.GETSOCKNAME:
        return opGetName(services, lane, false)
      case NetOp.GETPEERNAME:
        return opGetName(services, lane, true)
      case NetOp.GETSOCKOPT:
        return opGetSockOpt(services, lane, arg0, arg1)
      case NetOp.SETSOCKOPT:
        return opSetSockOpt(services, lane, arg0, arg1, payload)
      case NetOp.SEND:
        return opSend(services, lane, control, arg0, arg1, arg2, payload, undefined)
      case NetOp.SENDTO:
        return opSend(
          services,
          lane,
          control,
          arg0,
          arg1,
          arg2,
          payload,
          readRequestAddress(lane.words),
        )
      case NetOp.RECV:
      case NetOp.RECVFROM:
        return opRecv(services, lane, control, arg0, arg1, arg2)
      case NetOp.SHUTDOWN:
        return opShutdown(services, lane, arg0)
      case NetOp.PEEK_NEXT:
        return opPeekNext(lane, arg0)
      case NetOp.POLL_READINESS:
        return opPollReadiness(services, lane, arg0 !== 0)
      default:
        return doneReply(EINVAL)
    }
  }

  /**
   * The reply for a call the drop fence held, when it must not run: the router disposed or the
   * kernel stopped while it waited, or the guest cancelled it, which restarts the call since it
   * committed nothing.
   */
  private droppedCallReply(lane: AttachedLane, control: ActiveOpControl): LaneReply | undefined {
    if (this.disposed || this.drops.fence.stopped) return doneReply(ECANCELED)
    if (isOpCancelled(lane, control)) return restartReply(false)
    return undefined
  }

  private claimSocket(lane: AttachedLane, requiredAccess: number): ClaimAttempt {
    const pinWords = this.pagePinWords
    if (lane.detached || lane.forkFenced || !pinWords) {
      return { error: ECANCELED }
    }
    return claimLaneSocket(lane, pinWords, requiredAccess, (id) => this.services.sockets.get(id))
  }
}
