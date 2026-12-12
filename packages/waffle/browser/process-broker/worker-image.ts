import { LifetimeAnchors, lifetimeLocks, type LifetimeArm } from "../../core/lifetime.js"
import {
  bunWorkers,
  WorkerLifetimeType,
  type WorkerLifetimeReply,
} from "../../core/worker-exit-lock.js"
import type { MemberLease } from "../../group/state.js"
import type { LaunchedTicket } from "../../memory/reservations.js"
import { atomicsWaitAsyncFor } from "../../proc/intrinsics/host.ts"
import { readOutcome, startStatus, type OutcomeWord } from "../../proc/outcome.js"
import { ProcessErrno, ProcessError } from "../../proc/types.js"
import { graphicsLaunchRetention, retainAllocationReceipts } from "../display/launch-retention.js"
import type { GraphicsGrant } from "../display/protocol.js"
import type { GuestOperationBinding, ObservedPreview1Bootstrap } from "../operations/protocol.js"
import { markStart, startMessage, type ProcessStartRecord } from "../process-start.js"
import type { RuntimeWorkerMessage, RuntimeWorkerRequest } from "../worker.js"
import type { ReadyWorkerPool } from "./worker-pool.js"
import {
  clearPipeReservation,
  closeStopAdmission,
  pipeReservationOwner,
  releasesClaimed,
  retireBootstrap,
  stopSectionsLeft,
} from "../../core/control/bootstrap-claim.ts"
import type { WorkerPipeBroker } from "../../proc/worker-pipes.js"
import type { WorkerSource } from "../worker/source.js"
import { WorkerMessageType } from "../worker/message-types.js"

/**
 * Caps the grace periods for guest unwind, and for the Worker to leave its pipe reservation and
 * its claimed releases.
 */
const DEFAULT_STOP_UNWIND_MS = 1000

/** A posted sibling may still be loading its script. No guest has to unwind to report its lifetime. */
const SIBLING_BOOTSTRAP_MS = 10_000

export interface WorkerImageOptions {
  /** The grace-period cap; `DEFAULT_STOP_UNWIND_MS` unless a test shortens it. */
  readonly stopUnwindMs?: number
  /**
   * The stop ended the Worker inside its claimed releases: they never ran here. A re-attach
   * cannot reclaim them, because they were claimed; their ring references wait for the process's
   * endpoint revocation at exit, and a terminal hold ends with the replaced image's owner epoch.
   */
  readonly releasesLost?: () => void
}

interface ImageMessages {
  message(data: RuntimeWorkerMessage): void
  error(event: ErrorEvent): void
  publicationFailed(): void
}

interface GuestExitWatch {
  readonly lifetime: LifetimeAnchors
  ready: boolean
}

/** Lightweight exit observer and ticket settlement callback detached from a stopped `WorkerImage`. */
export interface DetachedWorkerExit {
  readonly observer: Pick<WorkerExitObserver, "whenExited">
  readonly settleTicket: (proven: boolean) => void
}

function createCloseHandlers(
  ref: WeakRef<Worker>,
  onTrustedClose: () => void,
): { readonly onClose: (event: Event) => void; readonly detach: () => void } {
  const onClose = (event: Event) => {
    if (!event.isTrusted) return
    onTrustedClose()
  }
  return {
    onClose,
    detach: () => {
      ref.deref()?.removeEventListener?.("close", onClose)
    },
  }
}

function ticketSettler(launched: LaunchedTicket | undefined): (proven: boolean) => void {
  return (proven: boolean) => launched?.stopped(proven)
}

/**
 * Tracks one non-group Worker's physical exit proof independently of the live `WorkerImage`,
 * so a pending proof never retains launch state, shared buffers, or process records.
 */
export class WorkerExitObserver {
  private outcome: boolean | undefined
  private waiters: ((proven: boolean) => void)[] = []
  private watch: GuestExitWatch | undefined
  private watchingClose = false
  private detachClose: (() => void) | undefined
  /** Resolves when the Worker reports its lifetime; every concurrent `awaitIdentified` shares it. */
  private identified: ReturnType<typeof Promise.withResolvers<void>> | undefined

  /** Bun dispatches a trusted `close` event after its Worker realm is destroyed. */
  watchClose(worker: Worker): void {
    if (!bunWorkers || typeof worker.addEventListener !== "function") return
    this.watchingClose = true
    const { onClose, detach } = createCloseHandlers(new WeakRef(worker), () => {
      this.clearClose()
      this.settle(true)
    })
    this.detachClose = detach
    worker.addEventListener("close", onClose)
  }

  armLifetime(locks: LockManager): LifetimeArm {
    const lifetime = new LifetimeAnchors(locks, "waffle-guest")
    this.watch = { lifetime, ready: false }
    return lifetime.arm
  }

  identify({ name, client }: WorkerLifetimeReply): void {
    const watch = this.watch
    if (!watch || watch.lifetime.arm.exit !== name || watch.ready) return
    this.identified?.resolve()
    this.identified = undefined
    if (!client) {
      this.releaseWatch()
      return
    }
    watch.ready = true
    watch.lifetime.identify(client)
    watch.lifetime.awaitExit(
      () => this.settle(true),
      () => this.settle(false),
      false,
    )
  }

  /**
   * Filesystem quiescence, sibling stop and termination join one wait. The first caller sets
   * the deadline. Expiry lets retirement proceed but never identifies the Worker or proves exit.
   */
  awaitIdentified(boundMs: number): Promise<void> | undefined {
    if (!this.watch || this.watch.ready) return undefined
    if (this.identified) return this.identified.promise
    const wait = (this.identified = Promise.withResolvers<void>())
    const cap = setTimeout(wait.resolve, boundMs)
    void wait.promise.then(() => clearTimeout(cap))
    return wait.promise
  }

  /** `stopped` is what the Worker's `terminate()` returned; see `LifetimeAnchors.expectExit`. */
  expectExit(posted: boolean, grouped: boolean, stopped?: unknown): void {
    if (this.outcome !== undefined) return
    if (!posted) {
      this.releaseWatch()
      this.settle(true)
      return
    }
    if (bunWorkers) {
      if (!this.watchingClose) this.settle(false)
      return
    }
    if (grouped) {
      this.releaseWatch()
      this.settle(false)
      return
    }
    const watch = this.watch
    if (watch?.ready) {
      watch.lifetime.expectExit(stopped)
      return
    }
    this.releaseWatch()
    this.settle(false)
  }

  /**
   * Run `callback` once this Worker's physical exit is proven (`true`) or unprovable (`false`).
   * Native `terminate()` returning is never proof on its own.
   */
  whenExited(callback: (proven: boolean) => void): void {
    if (this.outcome !== undefined) {
      callback(this.outcome)
      return
    }
    this.waiters.push(callback)
  }

  releaseWatch(): void {
    this.watch?.lifetime.release()
    this.watch = undefined
    // No lifetime is left to report: nothing waits for one.
    this.identified?.resolve()
    this.identified = undefined
  }

  cancel(): void {
    this.releaseWatch()
    this.clearClose()
    this.waiters = []
  }

  private clearClose(): void {
    const detach = this.detachClose
    this.detachClose = undefined
    detach?.()
  }

  private settle(proven: boolean): void {
    if (this.outcome !== undefined) return
    this.outcome = proven
    this.releaseWatch()
    this.clearClose()
    const waiters = this.waiters
    this.waiters = []
    for (const waiter of waiters) waiter(proven)
  }
}

/**
 * Wait, within `boundMs`, until a Worker whose stop admission closed in `state` has left its
 * pipe reservation and its claimed releases. Either may still be open when the bound runs out.
 */
async function leaveStopSections(
  claim: Int32Array<SharedArrayBuffer>,
  inSection: number,
  boundMs: number,
): Promise<void> {
  let state = inSection
  const deadline = performance.now() + boundMs
  while (!stopSectionsLeft(state)) {
    const remaining = deadline - performance.now()
    if (remaining <= 0) return
    await atomicsWaitAsyncFor(claim, 0, state, remaining).value
    state = Atomics.load(claim, 0)
  }
}

/** Owns one native Worker and the allocation receipt for that image. */
export class WorkerImage {
  #start?: ProcessStartRecord
  #memory?: BigInt64Array
  #claim?: Int32Array<SharedArrayBuffer>
  #outcome?: OutcomeWord
  #pipes?: Pick<WorkerPipeBroker, "recoverReservations">
  #worker?: Worker
  #launched?: LaunchedTicket
  #guestEnded = false
  #posted = false
  #retiredUnstarted = false
  #grouped = false
  readonly #exit = new WorkerExitObserver()
  readonly #reservationOwner: number
  /** The one native terminate() of this Worker, started early or by the stop path. */
  #ended?: Promise<void>
  /** What that terminate() returned: a host such as Node reports the thread's end with it. */
  #stopped?: unknown
  #endGuest?: () => void
  readonly #stopUnwindMs: number
  readonly #releasesLost: (() => void) | undefined

  constructor(
    start: ProcessStartRecord,
    memory: BigInt64Array,
    claim: Int32Array<SharedArrayBuffer>,
    outcome: OutcomeWord,
    pipes: Pick<WorkerPipeBroker, "recoverReservations">,
    options: WorkerImageOptions = {},
  ) {
    this.#stopUnwindMs = options.stopUnwindMs ?? DEFAULT_STOP_UNWIND_MS
    this.#releasesLost = options.releasesLost
    this.#start = start
    this.#memory = memory
    this.#claim = claim
    this.#outcome = outcome
    this.#pipes = pipes
    this.#reservationOwner = pipeReservationOwner(claim)
  }

  construct(
    pool: ReadyWorkerPool,
    source: WorkerSource,
    commit: () => LaunchedTicket,
    graphics: GraphicsGrant | undefined,
    report: (error: unknown) => void,
  ): void {
    const worker = (this.#worker = pool.take(source))
    this.#exit.watchClose(worker)
    if (this.#start) markStart(this.#start, "worker-constructed")
    const launched = (this.#launched = commit())
    if (graphics)
      retainAllocationReceipts(worker, launched, graphicsLaunchRetention(graphics), report)
  }

  publish(
    request: RuntimeWorkerRequest,
    group: ReturnType<MemberLease["launch"]> | undefined,
    operations: GuestOperationBinding | undefined,
    events: ImageMessages,
  ): void {
    const worker = this.#worker
    if (!worker) throw new Error("Worker image has no acquired worker")
    const start = this.#start
    const memory = this.#memory
    const outcome = this.#outcome
    if (!start || !memory || !outcome) throw new Error("Worker image live state was cleared")
    this.#grouped = group !== undefined
    const published = this.armLifetime(request, group)
    worker.onmessage = ({ data }: MessageEvent<RuntimeWorkerMessage>) => {
      if (isWorkerLifetimeReply(data)) {
        this.#exit.identify(data)
        return
      }
      startMessage(start, data, memory, outcome)
      if (guestFinished(data?.type)) this.endGuest()
      events.message(data)
    }
    worker.onerror = (event) => {
      this.endGuest()
      events.error(event)
    }
    try {
      if (readOutcome(outcome))
        throw new ProcessError(ProcessErrno.SRCH, "process exited before worker publication")
      const ports: Transferable[] = [published.filesystem.port]
      if (published.notifications) ports.push(published.notifications.port)
      if (published.network) ports.push(published.network.port)
      if (published.socketLane) ports.push(published.socketLane.port)
      if (published.graphics) ports.push(published.graphics.port)
      if (published.processOwner) {
        ports.push(published.processOwner.attachments)
        if (published.processOwner.kick) ports.push(published.processOwner.kick)
      }
      const bootstrap: RuntimeWorkerRequest | ObservedPreview1Bootstrap = operations
        ? [published, operations]
        : published
      worker.postMessage(bootstrap, group ? ports.concat(group.transfer) : ports)
      this.#posted = true
      markStart(start, "start-posted")
    } catch (error) {
      this.#exit.releaseWatch()
      events.publicationFailed()
      throw error
    }
  }

  get acquired(): boolean {
    return this.#worker !== undefined
  }

  get guestEnded(): boolean {
    return this.#guestEnded
  }

  controlAllocated(buffer: SharedArrayBuffer): void {
    this.#launched?.controlAllocated(buffer)
  }

  /** A positive execution-stop witness, independent of the return from terminate(). */
  exitProof(): Promise<boolean> {
    return new Promise((resolve) => this.#exit.whenExited(resolve))
  }

  /**
   * Detaches the exit observer and ticket settlement callback so a pending exit proof keeps
   * only lightweight accounting data, never this live image or its shared buffers.
   */
  detachExitObserver(): DetachedWorkerExit {
    const launched = this.#launched
    this.#launched = undefined
    return {
      observer: this.#exit,
      settleTicket: ticketSettler(launched),
    }
  }

  stopFailed(errors: readonly unknown[]): void {
    this.#exit.cancel()
    const launched = this.#launched
    this.#launched = undefined
    this.#worker = undefined
    this.clearLiveState()
    launched?.failed(errors)
  }

  /**
   * Terminates a Worker that was handed its bootstrap but has not claimed it, so it never
   * starts, and reports whether this image was retired that way. Firefox never finishes
   * terminating a Worker that handles a transferred MessagePort whose peer already closed: the
   * port waits forever to entangle. The broker calls this before it releases the peer of any
   * port the bootstrap carried. A Worker that claimed its bootstrap already holds its ports
   * and may be inside a section, so it keeps the fenced stop.
   */
  retireUnstarted(): boolean {
    if (this.#retiredUnstarted) return true
    const worker = this.#worker
    const claim = this.#claim
    if (!worker || !claim || !this.#posted || !retireBootstrap(claim)) return false
    this.#retiredUnstarted = true
    // terminate() awaits this same termination and keeps its failure accounting.
    void this.endWorker(worker).catch(() => {})
    return true
  }

  /**
   * A sibling's bootstrap carries the process backing. Wait for its lifetime report on the
   * startup deadline before detaching any peer. If the ports are still unclaimed, retire the
   * image synchronously. An unidentified exit still earns no unmapping proof.
   */
  async settleBootstrap(): Promise<void> {
    const identifying = this.#exit.awaitIdentified(SIBLING_BOOTSTRAP_MS)
    if (identifying) await identifying
    this.retireUnstarted()
  }

  async terminate(
    replacing: boolean,
    group: MemberLease | undefined,
    signalStop: () => void,
    attachments?: StopDrain,
  ): Promise<void> {
    const worker = this.#worker
    if (!worker) {
      if (!this.#posted) this.#exit.expectExit(false, this.#grouped)
      this.clearLiveState()
      return
    }
    const claim = this.#claim!
    const pipes = this.#pipes!
    let ended: Promise<void> | undefined
    // A busy Wasm thread cannot reliably be terminated on iOS Safari. Select SIGKILL
    // and allow bounded unwind first. Exec replacement stops the image without ending
    // the process. See "Stop polling" in docs/host-abi.md.
    if (!replacing) {
      signalStop()
      const unwinding = this.guestUnwound(group)
      if (unwinding) await unwinding
    }
    // Ended before it reports its lifetime, a posted Worker's exit stays unproven for good.
    const identifying = this.#retiredUnstarted
      ? undefined
      : this.#exit.awaitIdentified(this.#stopUnwindMs)
    if (identifying) await identifying
    try {
      // A Worker inside neither section is ended in this same turn.
      const inSection = closeStopAdmission(claim)
      if (inSection !== undefined) await leaveStopSections(claim, inSection, this.#stopUnwindMs)
      const draining = attachments?.drain()
      if (draining) await draining
      ended = this.endWorker(worker)
    } finally {
      group?.stopRequested(this.#stopped)
    }
    await ended
    attachments?.terminated()
    if (clearPipeReservation(claim)) pipes.recoverReservations(this.#reservationOwner)
    worker.onmessage = null
    worker.onerror = null
    this.#worker = undefined
    // A lost release is reported on its own; the Worker's exit proof still frees its memory.
    if (releasesClaimed(claim)) this.#releasesLost?.()
    this.#exit.expectExit(this.#posted, this.#grouped, this.#stopped)
    this.clearLiveState()
  }

  private armLifetime(
    request: RuntimeWorkerRequest,
    group: ReturnType<MemberLease["launch"]> | undefined,
  ): RuntimeWorkerRequest {
    if (group || bunWorkers) return request
    const locks = lifetimeLocks()
    if (!locks) return request
    return { ...request, lifetime: this.#exit.armLifetime(locks) }
  }

  private clearLiveState(): void {
    this.#start = undefined
    this.#memory = undefined
    this.#claim = undefined
    this.#outcome = undefined
    this.#pipes = undefined
    this.#ended = undefined
    this.#stopped = undefined
    this.#endGuest = undefined
  }

  /** Calls the Worker's terminate() once; every caller awaits that one result. */
  private endWorker(worker: Worker): Promise<void> {
    return (this.#ended ??= new Promise<void>((resolve) => {
      const stopped = worker.terminate()
      this.#stopped = stopped
      resolve(stopped)
    }))
  }

  private endGuest(): void {
    this.#guestEnded = true
    this.#endGuest?.()
  }

  private guestEntered(): boolean {
    const outcome = this.#outcome
    if (!outcome) return false
    try {
      return startStatus(outcome) === 0
    } catch {
      return false
    }
  }

  private guestUnwound(group: MemberLease | undefined): Promise<void> | undefined {
    if (this.#guestEnded || this.#retiredUnstarted || !this.guestEntered()) return
    // SIGKILL does not wake a group futex. Close its wait record so a timed or sibling
    // wake before terminate() throws instead of resuming guest code.
    if (group?.closeParked()) return
    const unwound = Promise.withResolvers<void>()
    const cap = setTimeout(unwound.resolve, this.#stopUnwindMs)
    this.#endGuest = unwound.resolve
    return unwound.promise.finally(() => {
      clearTimeout(cap)
      this.#endGuest = undefined
    })
  }
}

/**
 * The image's attachment port around its Worker's terminate(), which in Firefox drops what
 * the Worker posted just before it. `drain` waits, bounded, for what the image counted, or
 * returns undefined when nothing is missing; `terminated` refuses what never arrived.
 */
export interface StopDrain {
  drain(): Promise<void> | undefined
  terminated(): void
}

function isWorkerLifetimeReply(
  data: RuntimeWorkerMessage | undefined,
): data is WorkerLifetimeReply {
  return typeof data === "object" && data !== null && data.type === WorkerLifetimeType.REPORT
}

/** Messages posted once the guest can no longer run. */
function guestFinished(type: RuntimeWorkerMessage["type"] | undefined): boolean {
  return (
    type === WorkerMessageType.EXIT ||
    type === WorkerMessageType.ERROR ||
    type === WorkerMessageType.CLEANUP_ERROR ||
    type === WorkerMessageType.OBSERVATION_ERROR ||
    type === WorkerMessageType.THREAD_RETURNED
  )
}
