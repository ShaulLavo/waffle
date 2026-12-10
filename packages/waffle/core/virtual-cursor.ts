// The offset of a synthetic `/etc` file's open description (core/devices.ts). The opener keeps it
// in ordinary memory until another realm needs it, then in one shared 64-bit cell; a lane that
// cannot map that cell reaches it through the kernel's endpoint relay, which runs these same
// operations on the cell.
import {
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  objectFreeze,
} from "../proc/intrinsics/core.ts";
import { EINVAL } from "./control/errno.js";

const BigIntConstructor = BigInt;

/** The largest offset a virtual file's cursor holds. */
const MAX_VIRTUAL_OFFSET = 0x7fff_ffff_ffff_ffffn;

/** WASI `whence` values a virtual file's seek takes. */
export const VirtualWhence = objectFreeze({ SET: 0, CUR: 1, END: 2 } as const);

/**
 * Where one open description's offset lives. Results are offsets, or negative WASI errnos from a
 * cursor another realm serves.
 */
export interface VirtualCursor {
  tell(): bigint | number;
  /**
   * Advance past up to `requested` bytes of a `length`-byte file and return where the claimed
   * span starts; a cursor at or past the end claims nothing and returns `length`. A served cursor
   * returns a negative WASI errno when the kernel cannot reach it.
   */
  claim(length: number, requested: number): number;
  seek(delta: bigint, whence: number, length: number): bigint | number;
  /**
   * Bytes from the offset to the end of a `length`-byte file, or a negative WASI errno. A served
   * cursor asks as a poll does, so it needs the right to poll, not to seek.
   */
  remaining(length: number): number;
}

/** The offset `whence` and `delta` name from `current` in a `length`-byte file, or `-EINVAL`. */
function seekTarget(
  current: bigint,
  delta: bigint,
  whence: number,
  length: number,
): bigint | number {
  let base: bigint;
  if (whence === VirtualWhence.SET) base = 0n;
  else if (whence === VirtualWhence.CUR) base = current;
  else if (whence === VirtualWhence.END) base = BigIntConstructor(length);
  else return -EINVAL;
  const next = base + delta;
  return next < 0n || next > MAX_VIRTUAL_OFFSET ? -EINVAL : next;
}

/** The start of a claim of up to `requested` bytes at `start` in a `length`-byte file. */
function claimedEnd(start: bigint, length: number, requested: number): bigint {
  const end = BigIntConstructor(length);
  if (start >= end) return start;
  const count = Math.min(requested, length - Number(start));
  return start + BigIntConstructor(count);
}

/** Bytes of a shared cursor cell: one 64-bit offset. */
export const CURSOR_CELL_BYTES = 8;

/**
 * A cursor in this realm: ordinary memory, or a shared cell every realm that maps it updates
 * with compare-and-swap.
 */
export class CursorCell implements VirtualCursor {
  #cell: BigInt64Array<SharedArrayBuffer> | undefined;
  #local: bigint;

  constructor(cell?: BigInt64Array<SharedArrayBuffer>, local = 0n) {
    this.#cell = cell;
    this.#local = local;
  }

  /** The shared cell's buffer, once the cursor lives in one. */
  get buffer(): SharedArrayBuffer | undefined {
    return this.#cell?.buffer;
  }

  /** Move the offset into `cell`, which every later operation updates. */
  share(cell: BigInt64Array<SharedArrayBuffer>): void {
    atomicsStore(cell, 0, this.#local);
    this.#cell = cell;
  }

  tell(): bigint {
    const raw = this.#raw();
    return raw < 0n ? 0n : raw;
  }

  remaining(length: number): number {
    const offset = this.tell();
    return offset >= BigIntConstructor(length) ? 0 : length - Number(offset);
  }

  claim(length: number, requested: number): number {
    for (;;) {
      const raw = this.#raw();
      const start = raw < 0n ? 0n : raw;
      if (start >= BigIntConstructor(length)) return length;
      const end = claimedEnd(start, length, requested);
      if (end === start || this.#replace(raw, end)) return Number(start);
    }
  }

  seek(delta: bigint, whence: number, length: number): bigint | number {
    for (;;) {
      const raw = this.#raw();
      const current = raw < 0n ? 0n : raw;
      const next = seekTarget(current, delta, whence, length);
      if (typeof next === "number" || next === raw || this.#replace(raw, next)) return next;
    }
  }

  #raw(): bigint {
    return this.#cell ? atomicsLoad(this.#cell, 0) : this.#local;
  }

  /** Move the offset from `expected` to `next`; false when another realm moved it first. */
  #replace(expected: bigint, next: bigint): boolean {
    if (!this.#cell) {
      this.#local = next;
      return true;
    }
    return atomicsCompareExchange(this.#cell, 0, expected, next) === expected;
  }
}
