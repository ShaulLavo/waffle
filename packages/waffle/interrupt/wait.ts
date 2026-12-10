import {
  atomicsStore,
  atomicsWait,
  numberIsInteger,
  BigInt64ArrayConstructor,
  Int32ArrayConstructor,
  typedArrayLength,
  typedArrayBuffer,
} from "../proc/intrinsics/core.js";
import {
  isSharedArrayBuffer,
  wasmMemoryBuffer,
  sharedArrayBufferByteLength,
} from "../proc/intrinsics/host.js";
import {
  MAX_WAIT_GENERATION,
  NO_WAIT_GENERATION,
  nextWaitGeneration,
  WAIT32_BYTES,
  WAIT64_BYTES,
  WAIT_REGISTRATION_WORDS,
  WaitCell,
  type WaitRegistration,
} from "../core/control/park-lane.ts";

const number = Number;
/** `memory.atomic.wait` results the rewritten wait wrappers return, and the trap sentinel. */
const WaitResult = {
  OK: 0,
  NOT_EQUAL: 1,
  TIMED_OUT: 2,
  TRAP: -1,
} as const;
const TRAP = WaitResult.TRAP;
export interface CapturedWaitRegistration extends WaitRegistration {
  readonly buffer: SharedArrayBuffer;
}
/** How the image around a supervised wait takes part in stops. */
export interface WaitLifecycle {
  /**
   * The registration is published. Returns whether the wait may sleep: false when a stop raced
   * the entry, and the wait then returns as a spurious wake.
   */
  registered(registration: CapturedWaitRegistration): boolean;
  /** The registration is cleared again, on every way out of the wait. */
  cleared(generation: number): void;
  /**
   * The wait is about to return to the guest. Parks while the image is stopped and reports
   * whether it did: the wait then returns as a spurious wake.
   */
  resumed(): boolean;
}

/** A wait outside any stop protocol: it always sleeps and never parks. */
const UNSUPERVISED: WaitLifecycle = {
  registered: () => true,
  cleared() {},
  resumed: () => false,
};

/**
 * Internal imports. Bind once per guest, before instantiation, including its start section.
 * Each wait issues the next registration generation; `lastGeneration` is the one the counter
 * continues from, `NO_WAIT_GENERATION` for a new image.
 */
export function createSupervisedWaitImports(
  memory: WebAssembly.Memory,
  cells: Int32Array,
  terminal: () => number,
  lifecycle: WaitLifecycle = UNSUPERVISED,
  lastGeneration: number = NO_WAIT_GENERATION,
) {
  if (!isSharedArrayBuffer(wasmMemoryBuffer(memory)))
    throw new TypeError("supervised waits require shared guest memory");
  if (typedArrayLength(cells) !== WAIT_REGISTRATION_WORDS)
    throw new RangeError("invalid wait registration length");
  if (!isSharedArrayBuffer(typedArrayBuffer(cells)))
    throw new TypeError("wait registration requires private shared backing");
  if (typedArrayBuffer(cells) === wasmMemoryBuffer(memory))
    throw new TypeError("wait registration must not be guest-writable");
  if (
    !numberIsInteger(lastGeneration) ||
    lastGeneration < 0 ||
    lastGeneration > MAX_WAIT_GENERATION
  )
    throw new RangeError("invalid wait generation");
  let generation = lastGeneration;

  function wait(
    address: number,
    expected: number | bigint,
    timeout: bigint,
    offset: number,
  ): number {
    const buffer = wasmMemoryBuffer(memory);
    if (!isSharedArrayBuffer(buffer)) return TRAP;
    const width = typeof expected === "bigint" ? WAIT64_BYTES : WAIT32_BYTES;
    const effective = (address >>> 0) + (offset >>> 0);
    if (effective % width !== 0 || effective + width > sharedArrayBufferByteLength(buffer))
      return TRAP;
    const current = (generation = nextWaitGeneration(generation));
    atomicsStore(cells, WaitCell.Address, effective);
    atomicsStore(cells, WaitCell.Width, width);
    atomicsStore(cells, WaitCell.Generation, current);
    let result: number;
    try {
      const sleeps = lifecycle.registered({
        generation: current,
        address: effective,
        width,
        buffer,
      });
      if (terminal()) result = TRAP;
      else result = sleeps ? nativeWait(buffer, effective, expected, timeout) : WaitResult.OK;
    } finally {
      atomicsStore(cells, WaitCell.Generation, NO_WAIT_GENERATION);
      lifecycle.cleared(current);
    }
    if (terminal()) return TRAP;
    if (!lifecycle.resumed()) return result;
    // A fatal interrupt may have been published while the image was stopped.
    return terminal() ? TRAP : WaitResult.OK;
  }

  function nativeWait(
    buffer: SharedArrayBuffer,
    address: number,
    expected: number | bigint,
    timeout: bigint,
  ): number {
    const milliseconds = timeout < 0n ? Infinity : number(timeout) / 1_000_000;
    const result =
      typeof expected === "bigint"
        ? atomicsWait(
            new BigInt64ArrayConstructor(buffer),
            address / WAIT64_BYTES,
            expected,
            milliseconds,
          )
        : atomicsWait(
            new Int32ArrayConstructor(buffer),
            address / WAIT32_BYTES,
            expected,
            milliseconds,
          );
    if (result === "ok") return WaitResult.OK;
    return result === "not-equal" ? WaitResult.NOT_EQUAL : WaitResult.TIMED_OUT;
  }

  return {
    __waffle_wait32(address: number, expected: number, timeout: bigint, offset: number): number {
      return wait(address, expected, timeout, offset);
    },
    __waffle_wait64(address: number, expected: bigint, timeout: bigint, offset: number): number {
      return wait(address, expected, timeout, offset);
    },
  };
}
