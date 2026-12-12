import { allocateSharedControl } from "../../memory/control.ts"
import { OWNER_DOORBELL_BYTES, OWNER_DOORBELL_KICK_ARMED, OWNER_DOORBELL_SEQ } from "../control.js"
export { OWNER_DOORBELL_BYTES, OWNER_DOORBELL_KICK_ARMED, OWNER_DOORBELL_SEQ }
import {
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  BigInt64ArrayConstructor,
  DataViewConstructor,
  Int32ArrayConstructor,
  isSharedArrayBuffer,
  numberIsInteger,
  objectFreeze,
  postCoalescedPortKick,
  sharedArrayBufferByteLength,
  typedArrayBuffer,
  Uint8ArrayConstructor,
} from "../intrinsics.ts"
import {
  createGrowableSharedArrayBuffer,
  sharedArrayBufferGrow,
  sharedArrayBufferMaxByteLength,
  typedArrayByteLength,
  typedArraySet,
} from "../intrinsics/host.ts"
import { ProcessErrno, ProcessError } from "../types.js"

/**
 * One request area per process image: the image writes one plain-data request into its own
 * body region, publishes it on its lane, and rings the owner's doorbell. The process owner
 * claims it, copies the body once and answers within its turns. No message crosses a port on
 * the spawn-return path. The page allocates the lane and region when it admits the image, so
 * each area is bound to exactly one image from the start.
 *
 * Lane layout: BigInt64 word 0 is the state, `(id << 8) | phase`. Int32 word 2 is the result,
 * word 3 the id of the latest request whose attachment was posted, word 4 the count of pipe
 * notices announced, and word 5 the declared body length.
 */
export const OWNER_LANE_BYTES = 24
const RESULT = 2
const ATTACHED = 3
const ANNOUNCED = 4
const LENGTH = 5
/** Result word of a request no owner has answered yet. */
const NO_RESULT = 0
export const OWNER_MAX_REQUEST_ID = 0x7fffffff
/** Maximum byte length of a fixed-frame owner request copied without per-frame allocation. */
export const OWNER_FIXED_FRAME_BYTES = 24

/** The encoded-body limit: the wasi-sysroot `ARG_MAX` of 131,072 bytes. */
export const OWNER_BODY_MAX_BYTES = 131_072
export const OWNER_BODY_INITIAL_BYTES = 8_192

const OwnerLanePhase = objectFreeze({ PENDING: 1, CLAIMED: 2, DONE: 3, CANCELLED: 4, PARKED: 5 })

function packed(id: number, phase: number): bigint {
  return (BigInt(id) << 8n) | BigInt(phase)
}

/** The image half of an owner request area: its lane and its private body region. */
export interface OwnerRequestArea {
  readonly lane: SharedArrayBuffer
  readonly body: SharedArrayBuffer
}

export interface OwnerAreaAllocator {
  lane(length: number): SharedArrayBuffer
  /** A growable region; the ledger charges it at its declared maximum. */
  body(initial: number, maximum: number): SharedArrayBuffer
}

const standaloneAreas: OwnerAreaAllocator = {
  lane: (length) => allocateSharedControl(length),
  body: (initial, maximum) => createGrowableSharedArrayBuffer(initial, maximum),
}

export function allocateOwnerRequestArea(
  allocate: OwnerAreaAllocator = standaloneAreas,
): OwnerRequestArea {
  return {
    lane: allocate.lane(OWNER_LANE_BYTES),
    body: allocate.body(OWNER_BODY_INITIAL_BYTES, OWNER_BODY_MAX_BYTES),
  }
}

function checkedArea(area: OwnerRequestArea): void {
  if (
    !isSharedArrayBuffer(area?.lane) ||
    sharedArrayBufferByteLength(area.lane) !== OWNER_LANE_BYTES
  )
    throw new TypeError("invalid owner request lane")
  if (
    !isSharedArrayBuffer(area.body) ||
    sharedArrayBufferMaxByteLength(area.body) !== OWNER_BODY_MAX_BYTES
  )
    throw new TypeError("invalid owner request body")
}

function checkedDoorbell(doorbell: SharedArrayBuffer): Int32Array {
  if (
    !isSharedArrayBuffer(doorbell) ||
    sharedArrayBufferByteLength(doorbell) !== OWNER_DOORBELL_BYTES
  )
    throw new TypeError("invalid owner doorbell")
  return new Int32ArrayConstructor(doorbell)
}

/** Bump the owner's sequence and wake it, once per publication, with a coalesced port kick. */
function ringOwnerDoorbell(doorbell: Int32Array, kickPort?: MessagePort): void {
  atomicsAdd(doorbell, OWNER_DOORBELL_SEQ, 1)
  atomicsNotify(doorbell, OWNER_DOORBELL_SEQ)
  postCoalescedPortKick(doorbell, OWNER_DOORBELL_KICK_ARMED, kickPort)
}

/**
 * The image half. Only the image the area was admitted for writes it, and only while its lane is
 * idle or DONE, so the owner never reads a body that is being written.
 */
export class OwnerRequestLane {
  private readonly state: BigInt64Array
  private readonly words: Int32Array
  private readonly doorbell: Int32Array
  private readonly bodyPrefixView: Uint8Array
  readonly scratch: Uint8Array
  readonly scratchView: DataView
  private reservedFinal = false
  private finishFor?: number
  constructor(
    readonly area: OwnerRequestArea,
    doorbell: SharedArrayBuffer,
    private readonly kickPort?: MessagePort,
  ) {
    checkedArea(area)
    this.state = new BigInt64ArrayConstructor(area.lane, 0, 1)
    this.words = new Int32ArrayConstructor(area.lane)
    this.doorbell = checkedDoorbell(doorbell)
    this.bodyPrefixView = new Uint8ArrayConstructor(area.body, 0, OWNER_FIXED_FRAME_BYTES)
    this.scratch = new Uint8ArrayConstructor(OWNER_FIXED_FRAME_BYTES)
    this.scratchView = new DataViewConstructor(typedArrayBuffer(this.scratch))
  }
  get buffer(): SharedArrayBuffer {
    return this.area.lane
  }
  /** True while `OWNER_MAX_REQUEST_ID` is reserved exclusively for `FORK_EXIT` or `FORK_CANCEL`. */
  get reservedFinalId(): boolean {
    return this.reservedFinal
  }
  setReservedFinalId(reserved: boolean): void {
    this.reservedFinal = reserved
  }
  /**
   * Make one request claimable. At most one is outstanding per lane. Every fallible step runs
   * before `attach`, so a failure never leaves a posted attachment without a publication.
   * `attach` posts the request's attachment, when it needs one, before the marker is set.
   */
  publish(body: Uint8Array, attach?: (id: number) => void): number {
    this.checkIdle(false)
    if (typedArrayByteLength(body) > OWNER_BODY_MAX_BYTES)
      throw new ProcessError(ProcessErrno.TOOBIG, "spawn request is too large")
    const region = this.area.body
    const length = typedArrayByteLength(body)
    if (sharedArrayBufferByteLength(region) < length) sharedArrayBufferGrow(region, length)
    typedArraySet(new Uint8ArrayConstructor(region, 0, length), body)
    atomicsStore(this.words, LENGTH, length)
    const id = this.nextId
    if (attach) {
      attach(id)
      this.markAttached(id)
    }
    atomicsStore(this.words, RESULT, NO_RESULT)
    atomicsStore(this.state, 0, packed(id, OwnerLanePhase.PENDING))
    ringOwnerDoorbell(this.doorbell, this.kickPort)
    return id
  }
  /**
   * Publish a `<= 24` byte frame already written into `this.scratch` with zero typed-array
   * view allocation and zero backing-buffer growth.
   */
  publishFixed(length: number, allowReservedFinalId = false): number {
    this.checkIdle(allowReservedFinalId)
    if (!numberIsInteger(length) || length < 0 || length > OWNER_FIXED_FRAME_BYTES)
      throw new ProcessError(ProcessErrno.INVAL, "invalid fixed owner frame length")
    for (let index = 0; index < length; index++) {
      this.bodyPrefixView[index] = this.scratch[index]!
    }
    atomicsStore(this.words, LENGTH, length)
    const id = this.nextId
    atomicsStore(this.words, RESULT, NO_RESULT)
    atomicsStore(this.state, 0, packed(id, OwnerLanePhase.PENDING))
    ringOwnerDoorbell(this.doorbell, this.kickPort)
    return id
  }
  /** A continuation yields its Worker between the two requests. Nobody else can use this id. */
  reserveFinish(id: number): void {
    if (this.result(id) !== 0) throw new ProcessError(ProcessErrno.INVAL, "fork was not admitted")
    this.finishFor = id
  }

  publishFinish(reserveId: number, length: number): number {
    if (this.finishFor !== reserveId || this.nextId !== reserveId + 1)
      throw new ProcessError(ProcessErrno.INVAL, "fork finish does not match its reservation")
    this.finishFor = undefined
    return this.publishFixed(length, true)
  }

  /** Throws unless `FORK_RESERVE` can publish and still leave `OWNER_MAX_REQUEST_ID` free. */
  checkForkReserveIdle(): void {
    if (this.nextId > OWNER_MAX_REQUEST_ID - 1)
      throw new ProcessError(ProcessErrno.AGAIN, "owner request ids leave no final fork slot")
    this.checkIdle(false)
  }
  /** Throws unless the next `publish` can succeed: the lane is idle and ids remain. */
  checkIdle(allowReservedFinalId = false): void {
    if (this.finishFor !== undefined)
      throw new ProcessError(ProcessErrno.AGAIN, "owner request id reserved for fork finish")
    const phase = Number(atomicsLoad(this.state, 0) & 0xffn)
    if (
      phase === OwnerLanePhase.PENDING ||
      phase === OwnerLanePhase.CLAIMED ||
      phase === OwnerLanePhase.PARKED
    )
      throw new RangeError("owner request lane is busy")
    const next = this.nextId
    if (next > OWNER_MAX_REQUEST_ID) throw new RangeError("owner request ids are exhausted")
    if (!allowReservedFinalId && next >= OWNER_MAX_REQUEST_ID)
      throw new ProcessError(ProcessErrno.AGAIN, "owner request lane final id is reserved")
  }
  /**
   * The id the next `publish` takes: one past the latest id in the state word. Ids stay
   * monotonic per lane however many guest wrappers publish on it in turn, which the page's
   * attachment window relies on.
   */
  get nextId(): number {
    return Number(atomicsLoad(this.state, 0) >> 8n) + 1
  }
  /** The attachment of request `id` is on the attachment port. */
  markAttached(id: number): void {
    atomicsStore(this.words, ATTACHED, id)
  }
  /** One more pipe notice is on the attachment port. Call after posting it. */
  announce(): void {
    atomicsAdd(this.words, ANNOUNCED, 1)
  }
  /** The result once the owner finished request `id`, otherwise undefined. */
  result(id: number): number | undefined {
    if (atomicsLoad(this.state, 0) !== packed(id, OwnerLanePhase.DONE)) return undefined
    return atomicsLoad(this.words, RESULT)
  }
  /** Copy reply bytes written by the owner into `area.body` after `result(id) !== undefined`. */
  reply(id: number): Uint8Array {
    if (atomicsLoad(this.state, 0) !== packed(id, OwnerLanePhase.DONE))
      return new Uint8ArrayConstructor(0)
    const length = atomicsLoad(this.words, LENGTH)
    if (length <= 0 || length > OWNER_BODY_MAX_BYTES) return new Uint8ArrayConstructor(0)
    const region = this.area.body
    if (length > sharedArrayBufferByteLength(region)) return new Uint8ArrayConstructor(0)
    const out = new Uint8ArrayConstructor(length)
    typedArraySet(out, new Uint8ArrayConstructor(region, 0, length))
    return out
  }
  /** True when cancellation won (from PENDING or PARKED). False means owner is committing/done. */
  cancel(id: number): boolean {
    const cancelled = packed(id, OwnerLanePhase.CANCELLED)
    const pending = packed(id, OwnerLanePhase.PENDING)
    if (atomicsCompareExchange(this.state, 0, pending, cancelled) === pending) return true
    return this.cancelParked(id)
  }
  /** True only when cancellation won from PARKED (leaves unclaimed PENDING for the owner to claim). */
  cancelParked(id: number): boolean {
    const cancelled = packed(id, OwnerLanePhase.CANCELLED)
    const parked = packed(id, OwnerLanePhase.PARKED)
    if (atomicsCompareExchange(this.state, 0, parked, cancelled) !== parked) return false
    // Wake the owner doorbell so the cancelled parked waiter is pruned/tracked immediately.
    ringOwnerDoorbell(this.doorbell, this.kickPort)
    return true
  }
}

/** A copied request body, or the errno that refuses it before any decode. */
export type OwnerRequestCopy =
  | { readonly id: number; readonly body: Uint8Array; readonly length?: number }
  | { readonly id: number; readonly errno: number }

/** The owner half. A claim and a cancellation race on the exact `(id, PENDING)` word. */
export class OwnerLaneView {
  /** Read the image's latest CPU report on a scan, including a wake without a request. */
  sampleUsage?: () => void
  private readonly state: BigInt64Array
  private readonly words: Int32Array
  private readonly bodyPrefixView: Uint8Array
  private readonly scratch: Uint8Array
  constructor(readonly area: OwnerRequestArea) {
    checkedArea(area)
    this.state = new BigInt64ArrayConstructor(area.lane, 0, 1)
    this.words = new Int32ArrayConstructor(area.lane)
    this.bodyPrefixView = new Uint8ArrayConstructor(area.body, 0, OWNER_FIXED_FRAME_BYTES)
    this.scratch = new Uint8ArrayConstructor(OWNER_FIXED_FRAME_BYTES)
  }
  /** The id of a published request no one has claimed or cancelled yet. */
  pending(): number | undefined {
    const word = atomicsLoad(this.state, 0)
    if (Number(word & 0xffn) !== OwnerLanePhase.PENDING) return undefined
    return Number(word >> 8n)
  }
  /**
   * Claim the pending request, then copy its body exactly once. A declared length beyond the
   * region or the protocol limit is refused before any body byte is read, never truncated.
   * Frames `<= 24` bytes copy into the cached scratch buffer with zero allocations.
   */
  claim(): OwnerRequestCopy | undefined {
    const id = this.pending()
    if (id === undefined) return undefined
    const pending = packed(id, OwnerLanePhase.PENDING)
    if (
      atomicsCompareExchange(this.state, 0, pending, packed(id, OwnerLanePhase.CLAIMED)) !== pending
    )
      return undefined
    const length = atomicsLoad(this.words, LENGTH)
    const region = this.area.body
    if (length < 0 || length > OWNER_BODY_MAX_BYTES || length > sharedArrayBufferByteLength(region))
      return { id, errno: ProcessErrno.INVAL }
    if (length <= OWNER_FIXED_FRAME_BYTES) {
      for (let index = 0; index < length; index++) {
        this.scratch[index] = this.bodyPrefixView[index]!
      }
      return { id, body: this.scratch, length }
    }
    const body = new Uint8ArrayConstructor(length)
    typedArraySet(body, new Uint8ArrayConstructor(region, 0, length))
    return { id, body }
  }
  /** The id in the state word: the latest request the image published. */
  published(): number {
    return Number(atomicsLoad(this.state, 0) >> 8n)
  }
  /** The id of the latest request whose attachment the producer posted. */
  attached(): number {
    return atomicsLoad(this.words, ATTACHED)
  }
  /** The pipe notices the producer has posted on its attachment port. */
  announced(): number {
    return atomicsLoad(this.words, ANNOUNCED)
  }
  /** True while request `id` is still in `PARKED` (not yet claimed or cancelled). */
  isParked(id: number): boolean {
    return atomicsLoad(this.state, 0) === packed(id, OwnerLanePhase.PARKED)
  }
  /** Park a claimed blocking request so a guest signal can cancel it cleanly (`CLAIMED -> PARKED`). */
  park(id: number): boolean {
    const claimed = packed(id, OwnerLanePhase.CLAIMED)
    return (
      atomicsCompareExchange(this.state, 0, claimed, packed(id, OwnerLanePhase.PARKED)) === claimed
    )
  }
  /** Re-claim a parked waiter atomically (`PARKED -> CLAIMED`) before mutating any owner queue. */
  claimParked(id: number): boolean {
    const parked = packed(id, OwnerLanePhase.PARKED)
    return (
      atomicsCompareExchange(this.state, 0, parked, packed(id, OwnerLanePhase.CLAIMED)) === parked
    )
  }
  /**
   * Publish the result (and optional reply payload) of a claimed request. The caller then wakes
   * the sender. Only the exact claimed word becomes DONE, so a request cancelled before claim
   * never also reads as finished.
   */
  complete(id: number, result: number, reply?: Uint8Array): void {
    const claimed = packed(id, OwnerLanePhase.CLAIMED)
    if (atomicsLoad(this.state, 0) !== claimed) return
    if (reply !== undefined) {
      const length = typedArrayByteLength(reply)
      if (length > OWNER_BODY_MAX_BYTES)
        throw new ProcessError(ProcessErrno.TOOBIG, "owner reply exceeds body limit")
      if (length > 0) {
        const region = this.area.body
        if (sharedArrayBufferByteLength(region) < length) sharedArrayBufferGrow(region, length)
        typedArraySet(new Uint8ArrayConstructor(region, 0, length), reply)
      }
      atomicsStore(this.words, LENGTH, length)
    }
    atomicsStore(this.words, RESULT, result)
    atomicsCompareExchange(this.state, 0, claimed, packed(id, OwnerLanePhase.DONE))
  }
}
