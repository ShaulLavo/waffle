import { controlCas, controlLoad } from "../control.js"
import {
  directoryHasProcessSibling,
  directoryState,
  isCollectedProcess,
  type DirectoryHandle,
} from "../directory.js"
import { MAX_PROCESS_THREADS, NO_THREAD } from "../directory/admission.js"
import {
  ArbiterState,
  readArbiter,
  releaseArbiterExecing,
  claimArbiterExecing,
  epochAdmits,
  MAIN_THREAD_ID,
  THREAD_ID_LIMIT,
} from "../directory/arbiter.js"
import { atomicsLoad, atomicsStore, objectFreeze } from "../intrinsics.ts"
import { ParkLaneWord, PermitState } from "../../core/control/park-lane.js"
import { fenceSignalClaims, JOB_STOP_ACK_FUTEX, wakeParkWord } from "../signals.js"
import { ProcessErrno, ProcessError } from "../types.js"

type DirectoryProcess = ReturnType<typeof directoryState>

export const ThreadImagePhase = objectFreeze({
  /** Permit `PENDING`: no guest instruction has run; teardown can still refuse it. */
  STARTING: "starting",
  /** Permit `GRANTED`: in the stop quorum and teardown's join set until its stop witness. */
  GRANTED: "granted",
  /** Permit `REVOKED`: the Worker returns without running guest code. */
  REVOKED: "revoked",
} as const)
export type ThreadImagePhase = (typeof ThreadImagePhase)[keyof typeof ThreadImagePhase]

export interface ThreadImage {
  readonly tid: number
  /** The public task id is unique across processes and execs. The Wasm tid is local. */
  task?: { readonly id: number; readonly index: number }
  readonly key: number
  /** The process incarnation's image generation the image belongs to. */
  readonly epoch: number
  phase: ThreadImagePhase
  /** The page retired the image: it reports no more readiness but stays in the stop quorum. */
  retired: boolean
  /** Park-lane views, dropped on retirement: the owner stops mapping the lane before it acks. */
  permit?: Int32Array
  park?: Int32Array
  /** The image's own job-stop acknowledgement word in its park lane (quorum data). */
  ack?: Int32Array
}

/**
 * A thread id the owner admitted before the page bound an image to it. The owner matches it by
 * identity, so a bind or drop must pass this very object back, never a copy rebuilt from its
 * fields: an exec's successor reuses the same `(pid, tid)`.
 */
export interface ThreadReservation {
  readonly pid: number
  readonly tid: number
  readonly epoch: number
}

interface ProcessThreadSet {
  readonly handle: DirectoryHandle
  readonly logicalPid: number
  readonly epoch: number
  mainImage?: number
  nextTid: number
  /** Every registered image of the row, across an exec overlap, keyed by owner image key. */
  readonly images: Map<number, ThreadImage>
  /**
   * The current epoch's admitted reservations not yet bound to an image. A reservation is its own
   * identity: an exec's successor restarts thread ids, so a stale one never matches by id.
   */
  readonly reserved: Set<ThreadReservation>
}

export interface ThreadImageRegistration {
  readonly key: number
  readonly handle: DirectoryHandle
  readonly generation: number
  readonly parkLane: SharedArrayBuffer
  /** The row the registering turn already loaded, if any. */
  readonly row?: DirectoryProcess
}

/** What the page binds to a reservation: the image's owner key and private park lane. */
export interface ThreadAdmission {
  readonly key: number
  readonly parkLane: SharedArrayBuffer
}

/** An image asking about its own thread set: its owner key and the row incarnation it runs in. */
export interface ThreadCaller {
  readonly key: number
  readonly handle: DirectoryHandle
  readonly generation: number
}

/** The root assigns public task ids and owns the process's job-stop state. */
export interface ThreadGate {
  allocateTaskId(): number
  jobStopped(logicalPid: number): boolean
}

function laneWord(lane: SharedArrayBuffer | undefined, index: number): Int32Array | undefined {
  if (!lane || lane.byteLength < (index + 1) * Int32Array.BYTES_PER_ELEMENT) return undefined
  return new Int32Array(lane, index * Int32Array.BYTES_PER_ELEMENT, 1)
}

/** Refuse the start of an image the owner never joined (its root or registration is gone). */
export function refuseStartPermit(parkLane: SharedArrayBuffer | undefined): void {
  const permit = laneWord(parkLane, ParkLaneWord.PERMIT)
  if (!permit) return
  atomicsStore(permit, 0, PermitState.REVOKED)
  wakeParkWord(laneWord(parkLane, ParkLaneWord.PARK))
}

function liveRow(handle: DirectoryHandle): DirectoryProcess | undefined {
  try {
    return directoryState(handle)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return undefined
  }
}

/** Whether the row still admits images of `epoch`: unsealed, not exiting, not superseded. */
function epochOpen(row: DirectoryProcess | undefined, epoch: number): boolean {
  if (!row) return false
  try {
    return epochAdmits(row.signals.arbiter, row.imageAdmission, epoch)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return false
  }
}

function sameRow(a: DirectoryHandle, b: DirectoryHandle): boolean {
  return a.directory === b.directory && a.slot === b.slot && a.pid === b.pid
}

const noBinding = () => new ProcessError(ProcessErrno.SRCH, "no live thread with that local ID")

function writePermit(image: ThreadImage, state: number, phase: ThreadImagePhase): void {
  image.phase = phase
  if (image.permit) atomicsStore(image.permit, 0, state)
  wakeParkWord(image.park)
}

function acked(ack: Int32Array | undefined, token: number): boolean {
  if (!ack) return false
  const value = atomicsLoad(ack, 0)
  return value === token || value === JOB_STOP_ACK_FUTEX
}

/** Open only the successor epoch, in the same turn that admits its main image. */
export function installExecGeneration(row: DirectoryProcess, generation: number): boolean {
  const arbiter = row.signals.arbiter
  const winner = readArbiter(arbiter)
  if (winner.kind !== ArbiterState.EXECING) return false
  const sealed = -(generation - 1)
  if (controlCas(row.imageAdmission, 0, sealed, generation) !== sealed) return false
  return releaseArbiterExecing(arbiter, winner.tid)
}

/**
 * The process owner's thread membership: per process row, the images of each incarnation,
 * their start permits, the main image, and tid allocation. Every method runs in an owner turn.
 * A permit is the image's private park-lane word (`park-lane.ts`): only these turns write it,
 * and the Worker runs no guest code unless it reads `GRANTED` and then finds its epoch still
 * admitted (`epochAdmits`). An exit or exec seal written from another realm after this owner's
 * check is caught by that second read; a grant it refuses still costs a quorum entry until the
 * image's stop witness.
 */
export class OwnerThreads {
  readonly #processes = new Map<number, ProcessThreadSet>()
  readonly #byKey = new Map<number, ProcessThreadSet>()

  constructor(private readonly gate: ThreadGate) {}

  /**
   * Register the initial image of a process incarnation. It becomes `mainImage` with tid 1,
   * and its permit is decided in this turn. A newer generation starts a new thread set; the
   * predecessor's images stay until their stop witnesses.
   */
  registerMain(registration: ThreadImageRegistration): ThreadImage {
    const row = registration.row ?? liveRow(registration.handle)
    const set = this.#set(registration.handle, registration.generation, row)
    const image = this.#add(set, MAIN_THREAD_ID, registration.generation, registration)
    if (registration.generation === set.epoch) set.mainImage = registration.key
    if (row && controlLoad(row.imageAdmission) === -(registration.generation - 1))
      installExecGeneration(row, registration.generation)
    this.settlePermits(registration.handle.pid, row)
    return image
  }

  /**
   * The owner orders the last logical-member check against new spawns. Only a granted
   * image of this exact incarnation can cross the boundary. The caller supplies no tid.
   */
  sealExec(handle: DirectoryHandle, key: number, epoch: number): void {
    const set = this.#processes.get(handle.pid)
    const caller = set?.images.get(key)
    const row = liveRow(handle)
    if (
      !set ||
      set.handle.slot !== handle.slot ||
      set.epoch !== epoch ||
      !caller ||
      caller.epoch !== epoch ||
      caller.retired ||
      caller.phase !== ThreadImagePhase.GRANTED ||
      !row ||
      row.processKind !== "process" ||
      !epochOpen(row, epoch)
    )
      throw new ProcessError(ProcessErrno.SRCH, "exec source is no longer running")
    const admission = row.imageAdmission
    if (controlCas(admission, 0, epoch, -epoch) !== epoch)
      throw new ProcessError(ProcessErrno.SRCH, "exec admission is closed")
    if (directoryHasProcessSibling(handle, row.processIdentity.pid)) {
      controlCas(admission, 0, -epoch, epoch)
      throw new ProcessError(ProcessErrno.NOTSUP, "exec requires a sole process leader")
    }
    if (!claimArbiterExecing(row.signals.arbiter, caller.tid))
      throw new ProcessError(ProcessErrno.SRCH, "process is exiting")
    fenceSignalClaims(row.signals.signalState)
    set.reserved.clear()
    this.settlePermits(handle.pid, row)
  }

  /**
   * The admission check for a new image of `(handle, epoch)`: the epoch is running and unsealed
   * and the process has room for another thread and another thread id. Throws `EAGAIN`; reserves
   * nothing. An owner-turn function: the decision holds only for the turn that made it.
   */
  threadAdmission(handle: DirectoryHandle, epoch: number): void {
    this.#admissible(handle, epoch)
  }

  /**
   * Admit a secondary thread of the current epoch before the page has built anything for it: the
   * thread id is taken and counts against the cap until `bindThread` gives it an image or the
   * reservation is dropped. Refuses with `EAGAIN` as `threadAdmission` does.
   */
  reserveThread(handle: DirectoryHandle, epoch: number): ThreadReservation {
    const set = this.#admissible(handle, epoch)
    const reservation = { pid: handle.pid, tid: set.nextTid++, epoch }
    set.reserved.add(reservation)
    return reservation
  }

  /**
   * Bind the page's image to a reservation. The image starts `PENDING` and its permit is decided
   * by `grantPermit`. Refuses with `EAGAIN` once the reservation's epoch closed or it was dropped.
   */
  bindThread(reservation: ThreadReservation, admission: ThreadAdmission): ThreadImage {
    const set = this.#processes.get(reservation.pid)
    if (!set?.reserved.delete(reservation))
      throw new ProcessError(ProcessErrno.AGAIN, "thread reservation was dropped")
    const row = liveRow(set.handle)
    if (!row || !epochOpen(row, reservation.epoch))
      throw new ProcessError(ProcessErrno.AGAIN, "process no longer admits threads")
    const task = laneWord(admission.parkLane, ParkLaneWord.SECONDARY_TASK)
    if (!task) throw new ProcessError(ProcessErrno.INVAL, "missing thread park lane")
    const id = this.gate.allocateTaskId()
    const image = this.#add(set, reservation.tid, reservation.epoch, admission)
    try {
      // Keep this tag even after unpublication. A retiring lane never becomes a main image.
      atomicsStore(task, 0, id)
      const ids = row.threadIds
      for (let index = 0; index < MAX_PROCESS_THREADS; index++) {
        if (!ids.compareExchangeCommitted(index, NO_THREAD, id)) continue
        image.task = { id, index }
        return image
      }
      throw new ProcessError(ProcessErrno.AGAIN, "no free thread slot")
    } catch (error) {
      this.imageStopped(image.key)
      throw error
    }
  }

  /**
   * The public task ID of local thread `selector` in `caller`'s current thread set, as of this
   * owner turn. The caller and the target must both be granted, unretired images of the set's
   * current epoch, and the row must still admit that epoch (an exit or exec seal closes it). A
   * job stop keeps a granted binding. The main image answers with its row's execution ID and a
   * secondary with the task ID it still publishes. Reads only; throws `SRCH`.
   */
  publicTaskId(caller: ThreadCaller, selector: number): number {
    const set = this.#byKey.get(caller.key)
    if (!set || !sameRow(set.handle, caller.handle) || set.epoch !== caller.generation)
      throw noBinding()
    const row = liveRow(set.handle)
    if (!row || !epochOpen(row, set.epoch)) throw noBinding()
    if (this.#boundTask(set, set.images.get(caller.key), row) === undefined) throw noBinding()
    const id = this.#boundTask(set, this.#local(set, selector), row)
    if (id === undefined) throw noBinding()
    return id
  }

  /** Drop a reservation no image will bind; its thread id is not reused. */
  dropReservation(reservation: ThreadReservation): void {
    this.#processes.get(reservation.pid)?.reserved.delete(reservation)
  }

  /** Decide every `PENDING` permit of row `pid` with `grantPermit`. */
  settlePermits(pid: number, loaded?: DirectoryProcess): void {
    const set = this.#processes.get(pid)
    if (!set) return
    const row = loaded ?? liveRow(set.handle)
    for (const image of set.images.values()) this.#grantPermit(set, image, row)
  }

  /**
   * Decide the permit of image `key` if it is still `PENDING`: granted only while its epoch is
   * running and unsealed and no job stop is in progress or reported; a stop leaves it pending
   * until continue (`settleLogical`); an exit, exec seal or newer epoch revokes it. An owner-turn
   * function: the grant and the arbiter read it rests on happen in one turn.
   */
  grantPermit(key: number, loaded?: DirectoryProcess): void {
    const set = this.#byKey.get(key)
    const image = set?.images.get(key)
    if (!set || !image) return
    this.#grantPermit(set, image, loaded ?? liveRow(set.handle))
  }

  /** Decide pending permits of every process of `logicalPid` (after continue or stop cancel). */
  settleLogical(logicalPid: number): void {
    for (const set of Array.from(this.#processes.values()))
      if (set.logicalPid === logicalPid) this.settlePermits(set.handle.pid)
  }

  /**
   * A thread reports that its start section ran. Accepted only from a granted, unretired image
   * of the current epoch; anything else is ignored and never reopens admission.
   */
  ready(key: number, epoch: number): ThreadImage | undefined {
    const set = this.#byKey.get(key)
    const image = set?.images.get(key)
    if (!set || !image || image.retired || image.epoch !== epoch || set.epoch !== epoch)
      return undefined
    if (image.phase !== ThreadImagePhase.GRANTED || !epochOpen(liveRow(set.handle), epoch)) return
    return image
  }

  /**
   * Let a granted thread image enter `wasi_thread_start`, once its spawn caller has its thread id.
   * Its phase stays `GRANTED`: it is still in the stop quorum and teardown's join set.
   */
  enter(image: ThreadImage): void {
    if (image.phase !== ThreadImagePhase.GRANTED || !image.permit) return
    atomicsStore(image.permit, 0, PermitState.ENTERED)
    wakeParkWord(image.park)
  }

  /**
   * The page retired the image. A permit still pending is refused, and every park-lane view is
   * dropped before this turn returns, so the owner's settlement can report the lane unmapped. A
   * granted image keeps only its quorum entry until its stop witness.
   */
  retire(key: number): void {
    const image = this.image(key)
    if (!image) return
    if (image.phase === ThreadImagePhase.STARTING)
      writePermit(image, PermitState.REVOKED, ThreadImagePhase.REVOKED)
    this.#unpublish(key)
    image.retired = true
    image.permit = undefined
    image.park = undefined
    image.ack = undefined
  }

  /** The image's physical stop witness: it leaves the stop quorum and the thread set. */
  imageStopped(key: number): void {
    const set = this.#byKey.get(key)
    if (!set) return
    this.#unpublish(key)
    this.#byKey.delete(key)
    set.images.delete(key)
    if (set.mainImage === key) set.mainImage = undefined
    if (set.images.size === 0) this.#processes.delete(set.handle.pid)
  }

  /**
   * Whether image `key` shares its epoch with another image without a stop witness or with a
   * reserved thread: a process with live sibling threads does not fork.
   */
  hasSiblings(key: number): boolean {
    const set = this.#byKey.get(key)
    const image = set?.images.get(key)
    if (!set || !image) return false
    if (set.reserved.size) return true
    for (const other of set.images.values())
      if (other.key !== key && other.epoch === image.epoch) return true
    return false
  }

  /** Whether an image of `(pid, epoch)` is registered and has no stop witness yet. */
  epochLive(pid: number, epoch: number): boolean {
    const set = this.#processes.get(pid)
    if (!set) return false
    for (const image of set.images.values()) if (image.epoch === epoch) return true
    return false
  }

  /** Every image of `(pid, epoch)` stopped or never launched (an unlaunched member's witness). */
  epochStopped(pid: number, epoch: number): void {
    const set = this.#processes.get(pid)
    if (!set) return
    for (const image of Array.from(set.images.values()))
      if (image.epoch === epoch) this.imageStopped(image.key)
  }

  /** The image whose front-end owns the process's signal claims. */
  mainImage(pid: number): ThreadImage | undefined {
    const set = this.#processes.get(pid)
    return set?.mainImage === undefined ? undefined : set.images.get(set.mainImage)
  }

  image(key: number): ThreadImage | undefined {
    return this.#byKey.get(key)?.images.get(key)
  }

  /**
   * Job-stop quorum for member `(pid, generation)`: every image of that epoch with a granted
   * permit and no stop witness has acknowledged `token` in its own word. A retired image's word is
   * no longer mapped, so it is owed until its stop witness. Undefined when no image of the epoch
   * is registered yet, so the row's own acknowledgement decides.
   */
  quorumAcked(pid: number, generation: number, token: number): boolean | undefined {
    const set = this.#processes.get(pid)
    if (!set) return undefined
    let registered = false
    for (const image of set.images.values()) {
      if (image.epoch !== generation) continue
      registered = true
      if (image.phase === ThreadImagePhase.GRANTED && !acked(image.ack, token)) return false
    }
    return registered ? true : undefined
  }

  #unpublish(key: number): void {
    const set = this.#byKey.get(key)
    const image = set?.images.get(key)
    if (!set || !image?.task) return
    const { index, id } = image.task
    image.task = undefined
    try {
      liveRow(set.handle)?.threadIds.compareExchangeCommitted(index, id, NO_THREAD)
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
    }
  }

  /** The current epoch's image with local ID `tid`. An epoch issues each local ID once. */
  #local(set: ProcessThreadSet, tid: number): ThreadImage | undefined {
    for (const image of set.images.values())
      if (image.tid === tid && image.epoch === set.epoch) return image
    return undefined
  }

  /** The public task of a granted, unretired image of the set's current epoch, if it has one. */
  #boundTask(
    set: ProcessThreadSet,
    image: ThreadImage | undefined,
    row: DirectoryProcess,
  ): number | undefined {
    if (!image || image.retired || image.epoch !== set.epoch) return undefined
    if (image.phase !== ThreadImagePhase.GRANTED) return undefined
    if (image.tid === MAIN_THREAD_ID)
      return set.mainImage === image.key ? set.handle.pid : undefined
    const task = image.task
    if (!task || row.threadIds.load(task.index) !== task.id) return undefined
    return task.id
  }

  #set(
    handle: DirectoryHandle,
    generation: number,
    row: DirectoryProcess | undefined,
  ): ProcessThreadSet {
    const existing = this.#processes.get(handle.pid)
    if (existing && existing.handle.slot === handle.slot && existing.epoch >= generation) {
      return existing
    }
    // The predecessor can still owe a stop witness when the successor registers.
    if (existing) for (const key of existing.images.keys()) this.#unpublish(key)
    const set: ProcessThreadSet = {
      handle,
      logicalPid: row?.processIdentity.pid ?? handle.pid,
      epoch: generation,
      nextTid: MAIN_THREAD_ID + 1,
      images: existing?.handle.slot === handle.slot ? existing.images : new Map(),
      reserved: new Set(),
    }
    this.#processes.set(handle.pid, set)
    for (const key of set.images.keys()) this.#byKey.set(key, set)
    return set
  }

  #add(
    set: ProcessThreadSet,
    tid: number,
    epoch: number,
    source: { readonly key: number; readonly parkLane: SharedArrayBuffer },
  ): ThreadImage {
    const key = source.key
    if (this.#byKey.has(key)) throw new ProcessError(ProcessErrno.INVAL, "image already joined")
    const permit = laneWord(source.parkLane, ParkLaneWord.PERMIT)
    const park = laneWord(source.parkLane, ParkLaneWord.PARK)
    const ack = laneWord(source.parkLane, ParkLaneWord.STOP_ACK)
    const image: ThreadImage = {
      tid,
      key,
      epoch,
      phase:
        permit && atomicsLoad(permit, 0) === PermitState.REVOKED
          ? ThreadImagePhase.REVOKED
          : ThreadImagePhase.STARTING,
      retired: false,
      ...(permit ? { permit } : {}),
      ...(park ? { park } : {}),
      ...(ack ? { ack } : {}),
    }
    set.images.set(key, image)
    this.#byKey.set(key, set)
    return image
  }

  #admissible(handle: DirectoryHandle, epoch: number): ProcessThreadSet {
    const set = this.#processes.get(handle.pid)
    if (!set || set.epoch !== epoch || !epochOpen(liveRow(handle), epoch))
      throw new ProcessError(ProcessErrno.AGAIN, "process no longer admits threads")
    if (this.#threadCount(set) >= MAX_PROCESS_THREADS || set.nextTid >= THREAD_ID_LIMIT)
      throw new ProcessError(ProcessErrno.AGAIN, "process thread limit reached")
    return set
  }

  #grantPermit(set: ProcessThreadSet, image: ThreadImage, row: DirectoryProcess | undefined): void {
    if (image.phase !== ThreadImagePhase.STARTING) return
    if (!epochOpen(row, image.epoch))
      writePermit(image, PermitState.REVOKED, ThreadImagePhase.REVOKED)
    else if (!this.gate.jobStopped(set.logicalPid))
      writePermit(image, PermitState.GRANTED, ThreadImagePhase.GRANTED)
  }

  /** Secondary threads of the current epoch, bound or reserved. */
  #threadCount(set: ProcessThreadSet): number {
    let count = set.reserved.size
    for (const image of set.images.values()) {
      if (image.epoch === set.epoch && image.tid !== MAIN_THREAD_ID) count++
    }
    return count
  }
}
