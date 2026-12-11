import { initializeBootstrapClaim } from "../../../core/control/bootstrap-claim.js"
import { reportWithCauses } from "../../../core/control/error-causes.js"
import { allocateSharedControl } from "../../../memory/control.js"
import { bytes, type BufferCharge, type RuntimeReservations } from "../../../memory/reservations.js"
import { PARK_LANE_BYTES, ParkLaneWord } from "../../../core/control/park-lane.js"
import { wakeWorkerProcess, type WorkerProcessTransport } from "../../../proc/worker-client.js"
import type { ParkKernelHold, ProcessFilesystem } from "../contracts.js"
import { START_PROGRESS_INITIAL } from "../../worker/memory.js"
import { objectFreeze } from "../../../proc/intrinsics/core.js"

export const ThreadParkRecipient = objectFreeze({
  GUEST: "guest",
  OWNER: "owner",
  VFS: "vfs",
  SOCKET: "socket",
})
export type ThreadParkRecipient = (typeof ThreadParkRecipient)[keyof typeof ThreadParkRecipient]

/**
 * Tracks one per-Worker park lane SAB (`proc/park-lane.ts`: park word, start permit, wait registration) and its three-way I13 classification:
 * - Managed private: direct `charge.release()` once every recipient hold settles and guest exit
 *   is proven (`unmapped === true`).
 * - Externally exposed: upgraded via `charge.expose()` (at creation or late handout); waits for
 *   finalization receipt once guest exit lifts `defer()`.
 * - Unproven: guest exit failed proof (`unmapped === false`); held in permanent debt via
 *   `charge.unproven()`.
 */
export class ThreadParkHold {
  readonly sab: SharedArrayBuffer
  readonly view: Int32Array
  private readonly charge: BufferCharge | undefined
  private readonly holds = new Set<ThreadParkRecipient>()
  private pinnedSab: SharedArrayBuffer | undefined
  private deferred = false
  private exposed = false
  private unprovenDebt = false
  private released = false
  private unregisterSignal: (() => void) | undefined

  constructor(
    reservations: RuntimeReservations,
    public pid: number,
    initiallyExposed: boolean,
    private readonly onRetired?: (hold: ThreadParkHold) => void,
  ) {
    this.sab = reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(PARK_LANE_BYTES),
    })
    this.view = new Int32Array(this.sab, ParkLaneWord.PARK * Int32Array.BYTES_PER_ELEMENT, 1)
    this.charge = reservations.charge("control", this.sab)
    this.pinnedSab = this.sab
    if (initiallyExposed) this.expose()
  }

  get isReleased(): boolean {
    return this.released
  }

  /** Record a recipient hold before posting `this.sab` to that recipient. */
  retain(recipient: ThreadParkRecipient): void {
    if (this.released || this.unprovenDebt) return
    this.holds.add(recipient)
    if (!this.deferred) {
      this.deferred = true
      this.charge?.defer()
    }
  }

  /** Increment and notify this Worker's park word. */
  wake(): void {
    Atomics.add(this.view, 0, 1)
    Atomics.notify(this.view, 0)
  }

  /** Register Page-side signal delivery wake on this park word. */
  bindSignalWake(unregister: () => void): void {
    this.unregisterSignal?.()
    this.unregisterSignal = unregister
  }

  unbindSignalWake(): void {
    const unregister = this.unregisterSignal
    this.unregisterSignal = undefined
    unregister?.()
  }

  /** Upgrade this hold to externally exposed: charge waits for finalization receipt. */
  expose(): void {
    if (this.exposed || this.released) return
    this.exposed = true
    this.charge?.expose()
  }

  /** Settle any managed recipient hold (`proven === false` records permanent unproven debt). */
  settle(recipient: ThreadParkRecipient, proven = true): void {
    if (recipient === ThreadParkRecipient.GUEST) this.unbindSignalWake()
    this.holds.delete(recipient)
    if (!proven) {
      if (this.unprovenDebt || this.released) return
      this.unprovenDebt = true
      this.deferred = false
      this.charge?.unproven()
      this.pinnedSab = undefined
      this.onRetired?.(this)
      return
    }
    this.trySettle()
  }

  /** Record the guest Worker hold before publishing `this.sab` to it. */
  retainGuest(): void {
    this.retain(ThreadParkRecipient.GUEST)
  }

  /** Settle the guest Worker hold (`proven === false` records permanent unproven debt). */
  settleGuest(proven: boolean): void {
    this.settle(ThreadParkRecipient.GUEST, proven)
  }

  /** Build a `ParkKernelHold` for `SharedFilesystem` that tracks VFS kernel mapping. */
  vfsHold(): ParkKernelHold {
    this.retain(ThreadParkRecipient.VFS)
    let settled = false
    const finish = (proven: boolean) => {
      if (settled) return
      settled = true
      this.settle(ThreadParkRecipient.VFS, proven)
    }
    return {
      sab: this.sab,
      release: () => finish(true),
      unproven: () => finish(false),
      expose: () => this.expose(),
    }
  }

  /** Release any unposted guest hold when startup aborts before Worker construction/post. */
  abortUnposted(): void {
    this.unbindSignalWake()
    this.holds.delete(ThreadParkRecipient.GUEST)
    this.trySettle()
  }

  private trySettle(): void {
    if (this.released || this.unprovenDebt || this.holds.size > 0) return
    this.released = true
    this.pinnedSab = undefined
    if (this.deferred) {
      this.deferred = false
      this.charge?.undefer()
    }
    if (!this.exposed) this.charge?.release()
    this.onRetired?.(this)
  }
}

/**
 * Broker-owned registry of all live per-Worker `ThreadParkHold` instances.
 * Independent across exec overlap (multiple incarnations for the same `pid` coexist cleanly),
 * and supports one-way late canonical exposure (`exposeAll`, `exposePid`).
 */
export class ThreadParkManager {
  private readonly live = new Set<ThreadParkHold>()
  private readonly stagedByLane = new Map<number, ThreadParkHold>()
  private readonly exposedPids = new Set<number>()
  private allExposed = false

  constructor(
    private readonly reservations: RuntimeReservations,
    private readonly processesPrivate: () => boolean,
  ) {}

  /** Allocate a fresh `ThreadParkHold` (before VFS attach or Worker construction). */
  allocate(pid: number): ThreadParkHold {
    const exposed = this.allExposed || !this.processesPrivate() || this.exposedPids.has(pid)
    const hold = new ThreadParkHold(this.reservations, pid, exposed, (retired) => {
      this.live.delete(retired)
    })
    this.live.add(hold)
    return hold
  }

  /** Record a staged `ThreadParkHold` bound to a pre-attached VFS `laneId`. */
  stageForLane(laneId: number, hold: ThreadParkHold): void {
    this.stagedByLane.set(laneId, hold)
  }

  /** Claim a staged `ThreadParkHold` for `laneId`, or allocate a fresh one if un-staged. */
  claimOrAllocate(
    laneId: number,
    pid: number,
  ): { readonly hold: ThreadParkHold; readonly preAttachedVfs: boolean } {
    const staged = this.stagedByLane.get(laneId)
    if (staged) {
      this.stagedByLane.delete(laneId)
      if (!staged.isReleased) {
        staged.pid = pid
        if (this.allExposed || !this.processesPrivate() || this.exposedPids.has(pid)) {
          staged.expose()
        }
        return { hold: staged, preAttachedVfs: true }
      }
    }
    return { hold: this.allocate(pid), preAttachedVfs: false }
  }

  /** Forget a staged lane mapping when staging is rolled back before launch claims it. */
  forgetStagedLane(laneId: number): void {
    this.stagedByLane.delete(laneId)
  }

  /** Upgrade every live and future hold to externally exposed (late `runtime.processes()`). */
  exposeAll(): void {
    this.allExposed = true
    for (const hold of Array.from(this.live)) hold.expose()
  }

  /** Upgrade every live and future hold for `pid` to externally exposed (`handOut`). */
  exposePid(pid: number): void {
    this.exposedPids.add(pid)
    for (const hold of Array.from(this.live)) {
      if (hold.pid === pid) hold.expose()
    }
  }

  /** Wake every live Worker park word (used on global broker wake / fault). */
  wakeAll(): void {
    for (const hold of this.live) hold.wake()
  }
}

/** Report a non-fatal broker diagnostic error without interrupting cleanup. */
export function reportBrokerError(
  onError: ((error: unknown) => void) | undefined,
  error: unknown,
): void {
  try {
    if (onError) onError(error)
    else reportWithCauses("runtime: process controller failed", error)
  } catch {
    /* Diagnostics must not interrupt consumer fencing or cleanup. */
  }
}

/** Lazy staging hooks for `ExecStaging` before `ProcessImages` finishes construction. */
export function lazyThreadParkStagingHooks(get: () => ThreadParkManager) {
  return {
    allocate: (pid: number) => get().allocate(pid),
    stageForLane: (laneId: number, hold: ThreadParkHold) => get().stageForLane(laneId, hold),
    forgetStagedLane: (laneId: number) => get().forgetStagedLane(laneId),
  }
}

/** Lazy receipt hooks for `SpawnReceipts` before `ProcessImages` finishes construction. */
export function lazyThreadParkReceiptHooks(get: () => ThreadParkManager) {
  return {
    allocateThreadPark: (pid: number) => get().allocate(pid),
    stageThreadPark: (laneId: number, hold: ThreadParkHold) => get().stageForLane(laneId, hold),
    forgetStagedThreadPark: (laneId: number) => get().forgetStagedLane(laneId),
  }
}

export interface ImageControlBuffers {
  readonly memory: BigInt64Array<SharedArrayBuffer>
  readonly claim: Int32Array<SharedArrayBuffer>
  readonly threadPark: ThreadParkHold
  readonly preAttachedVfs: boolean
}

/** Allocate the per-image memory sample, bootstrap claim word, and claimed/new thread park word. */
export function allocateImageControlBuffers(
  threadParks: ThreadParkManager,
  laneId: number,
  pid: number,
): ImageControlBuffers {
  const words = allocateImageWords()
  const { hold: threadPark, preAttachedVfs } = threadParks.claimOrAllocate(laneId, pid)
  return { ...words, threadPark, preAttachedVfs }
}

/** The image's memory sample and its bootstrap claim word. */
function allocateImageWords(): Pick<ImageControlBuffers, "memory" | "claim"> {
  const memory = new BigInt64Array(allocateSharedControl(BigInt64Array.BYTES_PER_ELEMENT))
  Atomics.store(memory, 0, START_PROGRESS_INITIAL)
  const claim = new Int32Array(allocateSharedControl(Int32Array.BYTES_PER_ELEMENT))
  initializeBootstrapClaim(claim)
  return { memory, claim }
}

/** A secondary thread image's buffers: its own new park, never a lane's staged one. */
export function allocateThreadImageBuffers(
  threadParks: ThreadParkManager,
  pid: number,
): Omit<ImageControlBuffers, "preAttachedVfs"> {
  return { ...allocateImageWords(), threadPark: threadParks.allocate(pid) }
}

/** Register an image with ProcessOwner while retaining and settling its `ThreadParkHold`. */
export function registerOwnerWithThreadPark<T>(
  threadPark: ThreadParkHold | undefined,
  register: (extra?: {
    readonly parkLane: SharedArrayBuffer
    readonly onAccepted: () => void
    readonly onSettled: (proven: boolean) => void
  }) => T | undefined,
): T | undefined {
  threadPark?.retain(ThreadParkRecipient.OWNER)
  let accepted = false
  try {
    const extra = threadPark
      ? {
          parkLane: threadPark.sab,
          onAccepted: () => {
            accepted = true
          },
          onSettled: (proven: boolean) => threadPark.settle(ThreadParkRecipient.OWNER, proven),
        }
      : undefined
    const owner = register(extra)
    if (!owner && !accepted) threadPark?.settle(ThreadParkRecipient.OWNER, true)
    return owner
  } catch (error) {
    if (!accepted) threadPark?.settle(ThreadParkRecipient.OWNER, true)
    throw error
  }
}

/** Subscribe to VFS watch-wake and owner-loss notifications; returns one combined teardown hook. */
export function subscribeVfsRuntimeHooks(
  filesystem: ProcessFilesystem,
  rootForContextKey: (contextKey: number) => WorkerProcessTransport | undefined,
  allRoots: () => Iterable<WorkerProcessTransport>,
  onOwnerLost: () => void,
  extraCleanup?: () => void,
): () => void {
  const stopWatch = filesystem.onWatchWake?.((laneId) => {
    const contextKey = filesystem.contextForLane?.(laneId)
    const root = contextKey !== undefined ? rootForContextKey(contextKey) : undefined
    if (root) {
      wakeWorkerProcess(root)
      return
    }
    for (const candidate of allRoots()) wakeWorkerProcess(candidate)
  })
  const stopLost = filesystem.onOwnerLost?.(() => {
    for (const candidate of allRoots()) wakeWorkerProcess(candidate)
    onOwnerLost()
  })
  return () => {
    extraCleanup?.()
    stopWatch?.()
    stopLost?.()
  }
}

/** Bounded exec-unmapping waiters per pid (woken by unmapping proof, timeout, or cancellation). */
export class ExecUnmappingWaiters {
  private readonly byPid = new Map<number, Set<() => void>>()

  cancel(pid: number): void {
    const waiters = this.byPid.get(pid)
    if (!waiters) return
    this.byPid.delete(pid)
    for (const wake of waiters) wake()
  }

  cancelAll(): void {
    const all = Array.from(this.byPid.values())
    this.byPid.clear()
    for (const waiters of all) for (const wake of waiters) wake()
  }

  async wait(
    pid: number,
    unmapping: Promise<void>,
    timeoutMs: number,
    shouldWait: () => boolean,
  ): Promise<void> {
    const done = Promise.withResolvers<void>()
    let waiters = this.byPid.get(pid)
    if (!waiters) {
      waiters = new Set()
      this.byPid.set(pid, waiters)
    }
    const wake = () => done.resolve()
    waiters.add(wake)
    const timer = setTimeout(wake, timeoutMs)
    ;(timer as { unref?: () => void }).unref?.()
    void unmapping.then(wake, wake)
    try {
      if (!shouldWait()) return
      await done.promise
    } finally {
      clearTimeout(timer)
      waiters.delete(wake)
      if (!waiters.size) this.byPid.delete(pid)
    }
  }
}
