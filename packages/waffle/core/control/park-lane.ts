import {
  atomicsLoad,
  atomicsWait,
  BigInt64ArrayConstructor,
  Int32ArrayConstructor,
  objectFreeze,
} from "../../proc/intrinsics/core.ts"

/**
 * A supervised wait's registration (`interrupt/wait.ts` writes it): generation, effective guest
 * address and width. Generation `0` means no wait is registered.
 */
export const WAIT_REGISTRATION_WORDS = 3
/** Cells of one wait registration; the generation cell is published last and is 0 when idle. */
export const WaitCell = objectFreeze({
  Generation: 0,
  Address: 1,
  Width: 2,
} as const)
export const NO_WAIT_GENERATION = 0
/** Bytes `memory.atomic.wait32` and `wait64` compare: the values of a `Width` cell. */
export const WAIT32_BYTES = Int32ArrayConstructor.BYTES_PER_ELEMENT as 4
export const WAIT64_BYTES = BigInt64ArrayConstructor.BYTES_PER_ELEMENT as 8
export type WaitWidth = typeof WAIT32_BYTES | typeof WAIT64_BYTES
/** The first generation an image's waits issue, and the one they wrap back to. */
const FIRST_WAIT_GENERATION = 1
/** The last generation before the counter wraps; generations always fit the Int32 cell. */
export const MAX_WAIT_GENERATION = 0x7fffffff

/** The generation after `generation`: the counter wraps past the maximum and skips `0`. */
export function nextWaitGeneration(generation: number): number {
  return generation === MAX_WAIT_GENERATION ? FIRST_WAIT_GENERATION : generation + 1
}

export interface WaitRegistration {
  readonly generation: number
  readonly address: number
  readonly width: WaitWidth
}

/** A single guest writer publishes generation last. The page never waits on a guest lock. */
export function readWaitRegistration(cells: Int32Array): WaitRegistration | null {
  const generation = atomicsLoad(cells, WaitCell.Generation)
  if (generation === NO_WAIT_GENERATION) return null
  const address = atomicsLoad(cells, WaitCell.Address) >>> 0
  const width = atomicsLoad(cells, WaitCell.Width)
  if (atomicsLoad(cells, WaitCell.Generation) !== generation) return null
  if (width !== WAIT32_BYTES && width !== WAIT64_BYTES) return null
  return { generation, address, width }
}

/** Index of the first supervised-wait registration word in the park lane. */
const WAIT_WORD = 2

/**
 * Int32 layout of an image's private park lane. The page allocates it before the Worker is
 * constructed; the guest's Wasm memory never maps it.
 */
export const ParkLaneWord = objectFreeze({
  /** Wake counter every party bumps and notifies to unpark the image. */
  PARK: 0,
  /** Start permit (`PermitState`); written only in process-owner turns. */
  PERMIT: 1,
  /** First of the supervised-wait registration words (`interrupt/wait.ts`). */
  WAIT: WAIT_WORD,
  /**
   * The image's own job-stop acknowledgement: the stop token it parked on, the futex sentinel, or
   * `0`. The process owner's stop quorum reads one per image.
   */
  STOP_ACK: WAIT_WORD + WAIT_REGISTRATION_WORDS,
  /** Cumulative active ticks for this image, sampled before a park and at exit. */
  USER_TICKS: WAIT_WORD + WAIT_REGISTRATION_WORDS + 1,
  /** The executing filesystem lane ID, negated during a park. An inactive image stores zero. */
  ACTIVITY: WAIT_WORD + WAIT_REGISTRATION_WORDS + 2,
  /** Public secondary task id, written by the owner before the permit. Zero on the main image. */
  SECONDARY_TASK: WAIT_WORD + WAIT_REGISTRATION_WORDS + 3,
} as const)

export const IMAGE_INACTIVE = 0
export const MAIN_IMAGE = 0
const PARK_LANE_WORDS = ParkLaneWord.SECONDARY_TASK + 1
export const PARK_LANE_BYTES = PARK_LANE_WORDS * Int32ArrayConstructor.BYTES_PER_ELEMENT

/**
 * An image's start permit: `PENDING` until an owner turn grants or revokes it. A secondary thread
 * image moves on from `GRANTED` to `ENTERED` once the owner accepted its start report and answered
 * its `thread-spawn` caller: only then does it enter `wasi_thread_start`.
 */
export const PermitState = objectFreeze({
  PENDING: 0,
  GRANTED: 1,
  REVOKED: 2,
  ENTERED: 3,
} as const)

/** Each image has one writer and a distinct park lane, even across exec. */
export function parkLaneUserTicks(lane: SharedArrayBuffer): Int32Array {
  const offset = ParkLaneWord.USER_TICKS * Int32ArrayConstructor.BYTES_PER_ELEMENT
  return new Int32ArrayConstructor(lane, offset, 1)
}

/** The image's job-stop acknowledgement cell in `lane`. */
export function parkLaneStopAck(lane: SharedArrayBuffer): Int32Array {
  const offset = ParkLaneWord.STOP_ACK * Int32ArrayConstructor.BYTES_PER_ELEMENT
  return new Int32ArrayConstructor(lane, offset, 1)
}

/** The lane's supervised-wait registration cells, sized for `createSupervisedWaitImports`. */
export function parkLaneWaitCells(lane: SharedArrayBuffer): Int32Array {
  const offset = ParkLaneWord.WAIT * Int32ArrayConstructor.BYTES_PER_ELEMENT
  return new Int32ArrayConstructor(lane, offset, WAIT_REGISTRATION_WORDS)
}

/**
 * Park the image's Worker until its permit leaves `PENDING`. Returns whether the image may start.
 * `stopped` is polled on every wake and once more after a grant: a process already exiting needs
 * no owner decision. A grant is then confirmed by `admits`, the image's own read of its epoch
 * (`epochAdmits`). The owner checks the epoch and stores `GRANTED` in two steps, and an exit or
 * exec seal from another realm can land between them; this read, after the grant was observed,
 * is what orders the start against that seal.
 */
export function awaitStartPermit(
  lane: SharedArrayBuffer,
  stopped: () => boolean,
  admits: () => boolean,
): boolean {
  const words = new Int32ArrayConstructor(lane, 0, ParkLaneWord.WAIT)
  for (;;) {
    const parked = atomicsLoad(words, ParkLaneWord.PARK)
    const permit = atomicsLoad(words, ParkLaneWord.PERMIT)
    if (permit === PermitState.REVOKED || stopped()) return false
    if (permit === PermitState.GRANTED) return admits()
    atomicsWait(words, ParkLaneWord.PARK, parked)
  }
}

/**
 * Park a granted thread image, after its start report, until the owner lets it enter
 * `wasi_thread_start`. Returns false when `stopped` reports the process ending first; the
 * process's stop then ends the image.
 */
export function awaitThreadEnter(lane: SharedArrayBuffer, stopped: () => boolean): boolean {
  const words = new Int32ArrayConstructor(lane, 0, ParkLaneWord.WAIT)
  for (;;) {
    const parked = atomicsLoad(words, ParkLaneWord.PARK)
    if (stopped()) return false
    if (atomicsLoad(words, ParkLaneWord.PERMIT) === PermitState.ENTERED) return true
    atomicsWait(words, ParkLaneWord.PARK, parked)
  }
}
