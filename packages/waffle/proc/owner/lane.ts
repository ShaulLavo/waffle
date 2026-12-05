import { allocateSharedControl } from "../../memory/control.ts";
import {
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  BigInt64ArrayConstructor,
  Int32ArrayConstructor,
  isSharedArrayBuffer,
  objectFreeze,
  sharedArrayBufferByteLength,
  Uint8ArrayConstructor,
} from "../intrinsics.ts";
import {
  createGrowableSharedArrayBuffer,
  sharedArrayBufferGrow,
  sharedArrayBufferMaxByteLength,
  typedArrayByteLength,
  typedArraySet,
} from "../intrinsics/host.ts";
import { ProcessErrno, ProcessError } from "../types.js";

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
export const OWNER_LANE_BYTES = 24;
const RESULT = 2;
const ATTACHED = 3;
const ANNOUNCED = 4;
const LENGTH = 5;
const MAX_REQUEST_ID = 0x7fffffff;

/** The encoded-body limit: the wasi-sysroot `ARG_MAX` of 131,072 bytes. */
export const OWNER_BODY_MAX_BYTES = 131_072;
export const OWNER_BODY_INITIAL_BYTES = 8_192;
/** The owner's doorbell: one 32-bit sequence every image bumps after it publishes. */
export const OWNER_DOORBELL_BYTES = 4;

const OwnerLanePhase = objectFreeze({ PENDING: 1, CLAIMED: 2, DONE: 3, CANCELLED: 4 });

function packed(id: number, phase: number): bigint {
  return (BigInt(id) << 8n) | BigInt(phase);
}

/** The image half of an owner request area: its lane and its private body region. */
export interface OwnerRequestArea {
  readonly lane: SharedArrayBuffer;
  readonly body: SharedArrayBuffer;
}

export interface OwnerAreaAllocator {
  lane(length: number): SharedArrayBuffer;
  /** A growable region; the ledger charges it at its declared maximum. */
  body(initial: number, maximum: number): SharedArrayBuffer;
}

const standaloneAreas: OwnerAreaAllocator = {
  lane: (length) => allocateSharedControl(length),
  body: (initial, maximum) => createGrowableSharedArrayBuffer(initial, maximum),
};

export function allocateOwnerRequestArea(
  allocate: OwnerAreaAllocator = standaloneAreas,
): OwnerRequestArea {
  return {
    lane: allocate.lane(OWNER_LANE_BYTES),
    body: allocate.body(OWNER_BODY_INITIAL_BYTES, OWNER_BODY_MAX_BYTES),
  };
}

function checkedArea(area: OwnerRequestArea): void {
  if (
    !isSharedArrayBuffer(area?.lane) ||
    sharedArrayBufferByteLength(area.lane) !== OWNER_LANE_BYTES
  )
    throw new TypeError("invalid owner request lane");
  if (
    !isSharedArrayBuffer(area.body) ||
    sharedArrayBufferMaxByteLength(area.body) !== OWNER_BODY_MAX_BYTES
  )
    throw new TypeError("invalid owner request body");
}

function checkedDoorbell(doorbell: SharedArrayBuffer): Int32Array {
  if (
    !isSharedArrayBuffer(doorbell) ||
    sharedArrayBufferByteLength(doorbell) !== OWNER_DOORBELL_BYTES
  )
    throw new TypeError("invalid owner doorbell");
  return new Int32ArrayConstructor(doorbell);
}

/** Bump the owner's sequence and wake it, once per publication. */
export function ringOwnerDoorbell(doorbell: Int32Array): void {
  atomicsAdd(doorbell, 0, 1);
  atomicsNotify(doorbell, 0);
}

/**
 * The image half. Only the image the area was admitted for writes it, and only while its lane is
 * idle or DONE, so the owner never reads a body that is being written.
 */
export class OwnerRequestLane {
  private readonly state: BigInt64Array;
  private readonly words: Int32Array;
  private readonly doorbell: Int32Array;
  constructor(
    readonly area: OwnerRequestArea,
    doorbell: SharedArrayBuffer,
  ) {
    checkedArea(area);
    this.state = new BigInt64ArrayConstructor(area.lane, 0, 1);
    this.words = new Int32ArrayConstructor(area.lane);
    this.doorbell = checkedDoorbell(doorbell);
  }
  get buffer(): SharedArrayBuffer {
    return this.area.lane;
  }
  /**
   * Make one request claimable. At most one is outstanding per lane. Every fallible step runs
   * before `attach`, so a failure never leaves a posted attachment without a publication.
   * `attach` posts the request's attachment, when it needs one, before the marker is set.
   */
  publish(body: Uint8Array, attach?: (id: number) => void): number {
    this.checkIdle();
    if (typedArrayByteLength(body) > OWNER_BODY_MAX_BYTES)
      throw new ProcessError(ProcessErrno.TOOBIG, "spawn request is too large");
    const region = this.area.body;
    const length = typedArrayByteLength(body);
    if (sharedArrayBufferByteLength(region) < length) sharedArrayBufferGrow(region, length);
    typedArraySet(new Uint8ArrayConstructor(region, 0, length), body);
    atomicsStore(this.words, LENGTH, length);
    const id = this.nextId;
    if (attach) {
      attach(id);
      this.markAttached(id);
    }
    atomicsStore(this.words, RESULT, 0);
    atomicsStore(this.state, 0, packed(id, OwnerLanePhase.PENDING));
    ringOwnerDoorbell(this.doorbell);
    return id;
  }
  /** Throws unless the next `publish` can succeed: the lane is idle and ids remain. */
  checkIdle(): void {
    const phase = Number(atomicsLoad(this.state, 0) & 0xffn);
    if (phase === OwnerLanePhase.PENDING || phase === OwnerLanePhase.CLAIMED)
      throw new RangeError("owner request lane is busy");
    if (this.nextId > MAX_REQUEST_ID) throw new RangeError("owner request ids are exhausted");
  }
  /**
   * The id the next `publish` takes: one past the latest id in the state word. Ids stay
   * monotonic per lane however many guest wrappers publish on it in turn, which the page's
   * attachment window relies on.
   */
  get nextId(): number {
    return Number(atomicsLoad(this.state, 0) >> 8n) + 1;
  }
  /** The attachment of request `id` is on the attachment port. */
  markAttached(id: number): void {
    atomicsStore(this.words, ATTACHED, id);
  }
  /** One more pipe notice is on the attachment port. Call after posting it. */
  announce(): void {
    atomicsAdd(this.words, ANNOUNCED, 1);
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

/** A copied request body, or the errno that refuses it before any decode. */
export type OwnerRequestCopy =
  | { readonly id: number; readonly body: Uint8Array }
  | { readonly id: number; readonly errno: number };

/** The owner half. A claim and a cancellation race on the exact `(id, PENDING)` word. */
export class OwnerLaneView {
  private readonly state: BigInt64Array;
  private readonly words: Int32Array;
  constructor(readonly area: OwnerRequestArea) {
    checkedArea(area);
    this.state = new BigInt64ArrayConstructor(area.lane, 0, 1);
    this.words = new Int32ArrayConstructor(area.lane);
  }
  /** The id of a published request no one has claimed or cancelled yet. */
  pending(): number | undefined {
    const word = atomicsLoad(this.state, 0);
    if (Number(word & 0xffn) !== OwnerLanePhase.PENDING) return undefined;
    return Number(word >> 8n);
  }
  /**
   * Claim the pending request, then copy its body exactly once. A declared length beyond the
   * region or the protocol limit is refused before any body byte is read, never truncated.
   */
  claim(): OwnerRequestCopy | undefined {
    const id = this.pending();
    if (id === undefined) return undefined;
    const pending = packed(id, OwnerLanePhase.PENDING);
    if (
      atomicsCompareExchange(this.state, 0, pending, packed(id, OwnerLanePhase.CLAIMED)) !== pending
    )
      return undefined;
    const length = atomicsLoad(this.words, LENGTH);
    const region = this.area.body;
    if (length < 0 || length > OWNER_BODY_MAX_BYTES || length > sharedArrayBufferByteLength(region))
      return { id, errno: ProcessErrno.INVAL };
    const body = new Uint8ArrayConstructor(length);
    typedArraySet(body, new Uint8ArrayConstructor(region, 0, length));
    return { id, body };
  }
  /** The id in the state word: the latest request the image published. */
  published(): number {
    return Number(atomicsLoad(this.state, 0) >> 8n);
  }
  /** The id of the latest request whose attachment the producer posted. */
  attached(): number {
    return atomicsLoad(this.words, ATTACHED);
  }
  /** The pipe notices the producer has posted on its attachment port. */
  announced(): number {
    return atomicsLoad(this.words, ANNOUNCED);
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
