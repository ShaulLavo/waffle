import { allocateSharedControl } from "../../memory/control.ts";
import {
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  BigInt64ArrayConstructor,
  Int32ArrayConstructor,
  isSharedArrayBuffer,
  objectFreeze,
  sharedArrayBufferByteLength,
} from "../intrinsics.ts";

/**
 * One fixed request lane per guest image: the image publishes one tagged request and the
 * process owner answers it within its turns. The page allocates the lane when it launches the
 * image and gives it to both sides, so a lane is bound to exactly one image from the start.
 *
 * Layout: BigInt64 word 0 is the state, `(id << 8) | phase`. Int32 word 2 is the result,
 * word 3 the id of the latest request whose launch attachment the image has posted, and word 4
 * the count of pipe notices it has announced. The request body travels in the image port's
 * message, tagged with the same id: the owner claims the exact `(id, PENDING)` word before it
 * reads that body.
 */
export const OWNER_LANE_BYTES = 24;
const RESULT = 2;
const ATTACHED = 3;
const ANNOUNCED = 4;
const MAX_REQUEST_ID = 0x7fffffff;

const OwnerLanePhase = objectFreeze({ PENDING: 1, CLAIMED: 2, DONE: 3, CANCELLED: 4 });

function packed(id: number, phase: number): bigint {
  return (BigInt(id) << 8n) | BigInt(phase);
}

export function allocateOwnerLane(allocate = allocateSharedControl): SharedArrayBuffer {
  return allocate(OWNER_LANE_BYTES);
}

/** The guest half. Only the image the lane was launched for publishes on it. */
export class OwnerRequestLane {
  private readonly state: BigInt64Array;
  private readonly words: Int32Array;
  constructor(readonly buffer: SharedArrayBuffer) {
    if (!isSharedArrayBuffer(buffer) || sharedArrayBufferByteLength(buffer) !== OWNER_LANE_BYTES)
      throw new TypeError("invalid owner request lane");
    this.state = new BigInt64ArrayConstructor(buffer, 0, 1);
    this.words = new Int32ArrayConstructor(buffer);
  }
  /** Throws unless the next `publish` can succeed: the lane is idle and ids remain. */
  checkIdle(): void {
    const phase = Number(atomicsLoad(this.state, 0) & 0xffn);
    if (phase === OwnerLanePhase.PENDING || phase === OwnerLanePhase.CLAIMED)
      throw new RangeError("owner request lane is busy");
    if (this.nextId > MAX_REQUEST_ID) throw new RangeError("owner request ids are exhausted");
  }
  /** Makes one request claimable. At most one is outstanding per lane. */
  publish(): number {
    this.checkIdle();
    const id = this.nextId;
    atomicsStore(this.words, RESULT, 0);
    atomicsStore(this.state, 0, packed(id, OwnerLanePhase.PENDING));
    return id;
  }
  /** The attachment of the request about to be published as `id` is on the attachment port. */
  markAttached(id: number): void {
    atomicsStore(this.words, ATTACHED, id);
  }
  /** One more pipe notice is on the attachment port; stored after the notice is posted. */
  announce(): void {
    atomicsAdd(this.words, ANNOUNCED, 1);
  }
  /**
   * The id the next `publish` takes: one past the latest id in the state word. Ids stay
   * monotonic per lane however many guest wrappers publish on it in turn, which the page's
   * attachment window relies on.
   */
  get nextId(): number {
    return Number(atomicsLoad(this.state, 0) >> 8n) + 1;
  }
  /** The result once the owner finished request `id`, otherwise undefined. */
  result(id: number): number | undefined {
    if (atomicsLoad(this.state, 0) !== packed(id, OwnerLanePhase.DONE)) return undefined;
    return atomicsLoad(this.words, RESULT);
  }
  /** True when cancellation won. False means the owner claimed first and will finish. */
  cancel(id: number): boolean {
    const pending = packed(id, OwnerLanePhase.PENDING);
    return (
      atomicsCompareExchange(this.state, 0, pending, packed(id, OwnerLanePhase.CANCELLED)) ===
      pending
    );
  }
}

/** The owner half. A claim and a cancellation race on the exact `(id, PENDING)` word. */
export class OwnerLaneView {
  private readonly state: BigInt64Array;
  private readonly words: Int32Array;
  constructor(readonly buffer: SharedArrayBuffer) {
    if (!isSharedArrayBuffer(buffer) || sharedArrayBufferByteLength(buffer) !== OWNER_LANE_BYTES)
      throw new TypeError("invalid owner request lane");
    this.state = new BigInt64ArrayConstructor(buffer, 0, 1);
    this.words = new Int32ArrayConstructor(buffer);
  }
  /** The latest request id whose attachment the image posted. */
  attached(): number {
    return atomicsLoad(this.words, ATTACHED);
  }
  /** Pipe notices the image has posted and counted. Never more than its port carries. */
  announced(): number {
    return atomicsLoad(this.words, ANNOUNCED);
  }
  /** The id in the state word: the latest request the image published. */
  published(): number {
    return Number(atomicsLoad(this.state, 0) >> 8n);
  }
  /** Claim before touching owner state. A late message for a cancelled id claims nothing. */
  claim(id: unknown): boolean {
    if (typeof id !== "number" || !Number.isInteger(id) || id < 1 || id > MAX_REQUEST_ID)
      return false;
    const pending = packed(id, OwnerLanePhase.PENDING);
    return (
      atomicsCompareExchange(this.state, 0, pending, packed(id, OwnerLanePhase.CLAIMED)) === pending
    );
  }
  /**
   * Publish the result of a claimed request. The caller then wakes the sender. Only the exact
   * claimed word becomes DONE, so a request cancelled after its claim (the test harness's hang
   * watchdog does that) never also reads as finished.
   */
  complete(id: number, result: number): void {
    const claimed = packed(id, OwnerLanePhase.CLAIMED);
    if (atomicsLoad(this.state, 0) !== claimed) return;
    atomicsStore(this.words, RESULT, result);
    atomicsCompareExchange(this.state, 0, claimed, packed(id, OwnerLanePhase.DONE));
  }
}
