import { allocateSharedControl } from "../../memory/control.ts";
import {
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  BigInt64ArrayConstructor,
  Int32ArrayConstructor,
  Uint32ArrayConstructor,
  cryptoGetRandomValues,
  isSharedArrayBuffer,
  objectFreeze,
  sharedArrayBufferByteLength,
} from "../intrinsics.ts";
import { ProcessErrno, ProcessError } from "../types.ts";

/**
 * One fixed, non-growable lane per guest image (one per thread): a synchronous request from
 * the guest's trusted adapter to the page owner, which answers within one turn. The lane is
 * 64 KiB so later payloads (PTY slice 2) fit without growable backing.
 *
 * Layout: BigInt64 word 0 is the state, `(id << 8) | phase`. Word 1 is the lane token the
 * owner binds to the sending image on first use. Int32 word 4 is the opcode, words 5..12 the
 * arguments and word 13 the result. Bytes from 64 are payload, unused by the slice-1 opcodes.
 */
export const OWNER_LANE_BYTES = 65536;
export const OWNER_LANE_ARGUMENTS = 8;
const OPCODE = 4;
const ARGUMENTS = 5;
const RESULT = ARGUMENTS + OWNER_LANE_ARGUMENTS;
const MAX_REQUEST_ID = 0x7fffffff;

export const OwnerLanePhase = objectFreeze({ PENDING: 1, CLAIMED: 2, DONE: 3, CANCELLED: 4 });

/** Opcodes the page owner serves. Slice 2 adds terminal operations. */
export const OwnerRequest = objectFreeze({
  /** Fix a reserved child's pgid and sid and apply its spawn attributes. */
  SPAWN: 1,
  SETPGID: 2,
  SETSID: 3,
  /** Signal every logical process of a group. */
  KILL_GROUP: 4,
});

/** POSIX_SPAWN_SETPGROUP and POSIX_SPAWN_SETSID as the SPAWN request carries them. */
export const OwnerSpawnFlags = objectFreeze({ SETPGROUP: 1, SETSID: 2 });

function packed(id: number, phase: number): bigint {
  return (BigInt(id) << 8n) | BigInt(phase);
}

/** The guest half. Only the image that created a lane publishes requests on it. */
export class OwnerRequestLane {
  readonly buffer: SharedArrayBuffer;
  readonly token: number;
  private readonly state: BigInt64Array;
  private readonly words: Int32Array;
  private next = 1;
  constructor() {
    this.buffer = allocateSharedControl(OWNER_LANE_BYTES);
    this.state = new BigInt64ArrayConstructor(this.buffer, 0, 2);
    this.words = new Int32ArrayConstructor(this.buffer);
    const random = cryptoGetRandomValues(new Uint32ArrayConstructor(1));
    this.token = random[0]! | 1;
    atomicsStore(this.state, 1, BigInt(this.token));
  }
  /** Writes one request and makes it claimable. At most one is outstanding per lane. */
  publish(opcode: number, args: readonly number[]): number {
    const phase = Number(atomicsLoad(this.state, 0) & 0xffn);
    if (phase === OwnerLanePhase.PENDING || phase === OwnerLanePhase.CLAIMED)
      throw new ProcessError(ProcessErrno.AGAIN, "owner request lane is busy");
    if (this.next > MAX_REQUEST_ID)
      throw new ProcessError(ProcessErrno.AGAIN, "owner request ids are exhausted");
    if (args.length > OWNER_LANE_ARGUMENTS)
      throw new RangeError("too many owner request arguments");
    const id = this.next++;
    atomicsStore(this.words, OPCODE, opcode);
    for (let index = 0; index < OWNER_LANE_ARGUMENTS; index++)
      atomicsStore(this.words, ARGUMENTS + index, index < args.length ? args[index]! : 0);
    atomicsStore(this.words, RESULT, 0);
    atomicsStore(this.state, 0, packed(id, OwnerLanePhase.PENDING));
    return id;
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

export interface OwnerClaim {
  readonly id: number;
  readonly opcode: number;
  readonly args: readonly number[];
}

/** The page half. A claim and a cancellation race on the exact `(id, pending)` word. */
export class OwnerLaneView {
  private readonly state: BigInt64Array;
  private readonly words: Int32Array;
  private constructor(buffer: SharedArrayBuffer) {
    this.state = new BigInt64ArrayConstructor(buffer, 0, 2);
    this.words = new Int32ArrayConstructor(buffer);
  }
  static attach(buffer: unknown): OwnerLaneView | undefined {
    if (!isSharedArrayBuffer(buffer) || sharedArrayBufferByteLength(buffer) !== OWNER_LANE_BYTES)
      return undefined;
    return new OwnerLaneView(buffer);
  }
  get token(): number {
    return Number(atomicsLoad(this.state, 1));
  }
  /** Claim before touching owner state. A late notice for a cancelled id claims nothing. */
  claim(id: unknown): OwnerClaim | undefined {
    if (typeof id !== "number" || !Number.isInteger(id) || id < 1 || id > MAX_REQUEST_ID)
      return undefined;
    const pending = packed(id, OwnerLanePhase.PENDING);
    if (
      atomicsCompareExchange(this.state, 0, pending, packed(id, OwnerLanePhase.CLAIMED)) !== pending
    )
      return undefined;
    const args: number[] = [];
    for (let index = 0; index < OWNER_LANE_ARGUMENTS; index++)
      args[index] = atomicsLoad(this.words, ARGUMENTS + index);
    return { id, opcode: atomicsLoad(this.words, OPCODE), args };
  }
  /** Publish the result of a claimed request. The caller then wakes the sender. */
  complete(id: number, result: number): void {
    atomicsStore(this.words, RESULT, result);
    atomicsStore(this.state, 0, packed(id, OwnerLanePhase.DONE));
  }
}
