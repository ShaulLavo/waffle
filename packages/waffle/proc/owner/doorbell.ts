import {
  atomicsLoad,
  atomicsStore,
  cancelTimeout,
  closePort,
  Int32ArrayConstructor,
  KickFlag,
  PromiseConstructor,
  scheduleTimeout,
} from "../intrinsics.ts"
import {
  OWNER_DOORBELL_BYTES,
  OWNER_DOORBELL_KICK_ARMED,
  OWNER_DOORBELL_SEQ,
  type OwnerLaneView,
  type OwnerRequestCopy,
} from "./lane.ts"
import { SequenceWait, WakeTick } from "./wake.ts"

/** The backstop for a lost WebKit wake; no protocol step relies on it. */
const DOORBELL_RECHECK_MS = 250
/** Yield a host task after this many consecutive immediate rescans so control messages run. */
const IMMEDIATE_RESCAN_BUDGET = 16

const WaitOutcome = {
  wake: "wake",
  tick: "tick",
  immediate: "immediate",
  park: "park",
  stop: "stop",
} as const
type WaitOutcome = (typeof WaitOutcome)[keyof typeof WaitOutcome]

export interface DoorbellStats {
  /** Full scans of every registered lane. */
  scans: number
  /** Backstop expiries after which the next scan found a request. */
  backstopFinds: number
}

/** Test barriers between the scanner's steps; production passes none. */
export type DoorbellStep = "scanned"

/**
 * The owner's doorbell: one 32-bit sequence every image bumps after it publishes. The owner
 * reads the sequence, scans every registered lane and claims each pending request, then waits
 * for the sequence to move past what it read. A publication after the read changes the
 * sequence, so the wait returns at once and the loop scans again: no publication is missed.
 * Each claimed request is served as an independent task, so one request's fence or kernel wait
 * never delays the scan or another image.
 *
 * The wait is untimed, subscribed to the owner's shared WakeTick: the backstop for a lost
 * WebKit wake at no per-wake timer cost. Deleting the last lane parks and disarms the scanner
 * until another lane is added; `stop()` disarms any outstanding native waiter immediately.
 */
export class OwnerDoorbell {
  readonly stats: DoorbellStats = { scans: 0, backstopFinds: 0 }
  private readonly seq: Int32Array
  private readonly wake: SequenceWait
  private readonly lanes = new Map<number, OwnerLaneView>()
  private readonly kickPorts = new Map<number, MessagePort>()
  private running = false
  private stopped = false
  private wakeWaiter: ((outcome: WaitOutcome) => void) | undefined
  private restartTimer: ReturnType<typeof scheduleTimeout> | undefined

  constructor(
    doorbell: SharedArrayBuffer,
    private readonly serve: (key: number, request: OwnerRequestCopy) => void,
    private readonly tick: WakeTick | null = new WakeTick(DOORBELL_RECHECK_MS),
    private readonly barrier?: (step: DoorbellStep) => Promise<void> | void,
    private readonly onScan?: () => void,
    /** Receives a scan or wait fault; without one the fault rejects the scanner loop. */
    private readonly onFault?: (error: unknown) => void,
  ) {
    if (doorbell.byteLength !== OWNER_DOORBELL_BYTES) throw new TypeError("invalid owner doorbell")
    this.seq = new Int32ArrayConstructor(doorbell)
    this.wake = new SequenceWait(this.seq, OWNER_DOORBELL_SEQ)
  }

  /**
   * A refused image can still be receiving its bootstrap. Closing the peer now can strand
   * Firefox in MessagePort entanglement during terminate(). Keep only the port, with no
   * handler or request lane. The page retires even a refused image after settling its post.
   */
  holdRefusedKick(key: number, port: MessagePort): void {
    if (this.stopped) closePort(port)
    else this.kickPorts.set(key, port)
  }

  /** Scan this image as soon as it is registered: it may have published already. */
  add(key: number, lane: OwnerLaneView, kickPort?: MessagePort): void {
    if (this.stopped) {
      if (kickPort) closePort(kickPort)
      return
    }
    this.lanes.set(key, lane)
    if (kickPort) {
      kickPort.onmessage = () => this.onKick()
      this.kickPorts.set(key, kickPort)
    }
    this.scanOne(key, lane)
    this.start()
  }

  delete(key: number): void {
    this.lanes.delete(key)
    const port = this.kickPorts.get(key)
    if (port) {
      this.kickPorts.delete(key)
      port.onmessage = null
      closePort(port)
    }
    if (this.lanes.size === 0) this.park()
  }

  /**
   * Unconditionally trigger a rescan and re-arm `KICK_ARMED`. Called on producer retirement so
   * an abrupt stop after clearing `KICK_ARMED` never strands another live lane if `waitAsync` dropped.
   */
  rescan(): void {
    if (this.stopped || this.lanes.size === 0) return
    atomicsStore(this.seq, OWNER_DOORBELL_KICK_ARMED, KickFlag.DISARMED)
    this.wake.disarm()
    this.wakeWaiter?.(WaitOutcome.wake)
    this.start()
  }

  stop(): void {
    this.stopped = true
    atomicsStore(this.seq, OWNER_DOORBELL_KICK_ARMED, KickFlag.DISARMED)
    for (const port of this.kickPorts.values()) {
      port.onmessage = null
      closePort(port)
    }
    this.kickPorts.clear()
    if (this.restartTimer !== undefined) cancelTimeout(this.restartTimer)
    this.restartTimer = undefined
    this.wake.disarm()
    this.wakeWaiter?.(WaitOutcome.stop)
  }

  private onKick(): void {
    if (this.stopped || this.lanes.size === 0) return
    atomicsStore(this.seq, OWNER_DOORBELL_KICK_ARMED, KickFlag.DISARMED)
    this.wake.disarm()
    this.wakeWaiter?.(WaitOutcome.wake)
  }

  private park(): void {
    atomicsStore(this.seq, OWNER_DOORBELL_KICK_ARMED, KickFlag.DISARMED)
    this.wake.disarm()
    this.wakeWaiter?.(WaitOutcome.park)
  }

  private start(): void {
    if (this.running || this.stopped || this.lanes.size === 0) return
    // A pending fault restart owns the next loop: registration and retirement wait for it too.
    if (this.restartTimer !== undefined) return
    this.running = true
    void this.loop()
  }

  private async loop(): Promise<void> {
    let backstop = false
    let immediate = 0
    try {
      while (!this.stopped && this.lanes.size > 0) {
        const observed = atomicsLoad(this.seq, 0)
        const found = this.scan()
        this.onScan?.()
        if (backstop && found) this.stats.backstopFinds++
        if (this.barrier) await this.barrier("scanned")
        if (this.stopped || this.lanes.size === 0) return
        const outcome = await this.nextWait(observed, immediate)
        if (outcome === WaitOutcome.stop) return
        backstop = outcome === WaitOutcome.tick
        immediate = outcome === WaitOutcome.immediate ? immediate + 1 : 0
      }
    } catch (error) {
      this.restartAfterFault()
      if (!this.onFault) throw error
      this.onFault(error)
    } finally {
      this.running = false
    }
  }

  /**
   * A throw from a scan or wait (a `serve` fault, a host failure) goes to `onFault`, or
   * rejects the loop. The scanner restarts on a later host task, never synchronously: a fault that
   * repeats on every scan would otherwise recurse through start and loop until the stack
   * overflows, and the backstop delay keeps a persistent fault from spinning the owner.
   */
  private restartAfterFault(): void {
    if (this.stopped || this.restartTimer !== undefined) return
    this.restartTimer = scheduleTimeout(() => {
      this.restartTimer = undefined
      this.start()
    }, DOORBELL_RECHECK_MS)
  }

  private nextWait(observed: number, immediate: number): Promise<WaitOutcome> {
    if (this.stopped) return PromiseConstructor.resolve(WaitOutcome.stop)
    if (this.lanes.size === 0) return PromiseConstructor.resolve(WaitOutcome.park)
    const wait = this.waitForSequence(observed)
    if (wait) return wait
    if (immediate + 1 < IMMEDIATE_RESCAN_BUDGET)
      return PromiseConstructor.resolve(WaitOutcome.immediate)
    return this.yieldTurn()
  }

  private waitForSequence(observed: number): Promise<WaitOutcome> | undefined {
    atomicsStore(this.seq, OWNER_DOORBELL_KICK_ARMED, KickFlag.ARMED)
    if (atomicsLoad(this.seq, OWNER_DOORBELL_SEQ) !== observed) {
      atomicsStore(this.seq, OWNER_DOORBELL_KICK_ARMED, KickFlag.DISARMED)
      return undefined
    }
    const unwatch = this.wake.watch(observed, () => finish(WaitOutcome.wake))
    if (!unwatch) {
      atomicsStore(this.seq, OWNER_DOORBELL_KICK_ARMED, KickFlag.DISARMED)
      return undefined
    }
    const waiter = PromiseConstructor.withResolvers<WaitOutcome>()
    let settled = false
    const untick = this.tick ? this.tick.subscribe(() => finish(WaitOutcome.tick)) : undefined
    const finish = (outcome: WaitOutcome) => {
      if (settled) return
      settled = true
      atomicsStore(this.seq, OWNER_DOORBELL_KICK_ARMED, KickFlag.DISARMED)
      if (this.wakeWaiter === finish) this.wakeWaiter = undefined
      unwatch()
      untick?.()
      waiter.resolve(outcome)
    }
    this.wakeWaiter = finish
    return waiter.promise
  }

  private yieldTurn(): Promise<WaitOutcome> {
    const waiter = PromiseConstructor.withResolvers<WaitOutcome>()
    let settled = false
    const finish = (outcome: WaitOutcome) => {
      if (settled) return
      settled = true
      if (this.wakeWaiter === finish) this.wakeWaiter = undefined
      cancelTimeout(timer)
      waiter.resolve(outcome)
    }
    this.wakeWaiter = finish
    const timer = scheduleTimeout(() => finish(WaitOutcome.wake), 0)
    return waiter.promise
  }

  /** Claim every pending request; true when any was found. */
  private scan(): boolean {
    this.stats.scans++
    let found = false
    for (const [key, lane] of this.lanes) found = this.scanOne(key, lane) || found
    return found
  }

  private scanOne(key: number, lane: OwnerLaneView): boolean {
    lane.sampleUsage?.()
    const request = lane.claim()
    if (!request) return false
    this.serve(key, request)
    return true
  }
}
