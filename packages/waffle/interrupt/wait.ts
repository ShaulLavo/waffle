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
  WAIT_REGISTRATION_WORDS,
  WaitCell,
  type WaitRegistration,
} from "../core/control/park-lane.ts";

const number = Number;
const TRAP = -1;
export interface CapturedWaitRegistration extends WaitRegistration {
  readonly buffer: SharedArrayBuffer;
}
export interface WaitLifecycle {
  registered(registration: CapturedWaitRegistration): void;
  cleared(generation: number): void;
}

/**
 * Internal imports. Bind once per guest, before instantiation, including its start section.
 * Each wait issues the next registration generation; `lastGeneration` is the one the counter
 * continues from, `NO_WAIT_GENERATION` for a new image.
 */
export function createSupervisedWaitImports(
  memory: WebAssembly.Memory,
  cells: Int32Array,
  terminal: () => number,
  lifecycle?: WaitLifecycle,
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
    const width = typeof expected === "bigint" ? 8 : 4;
    const effective = (address >>> 0) + (offset >>> 0);
    if (effective % width !== 0 || effective + width > sharedArrayBufferByteLength(buffer))
      return TRAP;
    const current = (generation = nextWaitGeneration(generation));
    atomicsStore(cells, WaitCell.Address, effective);
    atomicsStore(cells, WaitCell.Width, width);
    atomicsStore(cells, WaitCell.Generation, current);
    let result: number;
    try {
      lifecycle?.registered({ generation: current, address: effective, width, buffer });
      result = terminal() ? TRAP : nativeWait(buffer, effective, expected, timeout);
    } finally {
      atomicsStore(cells, WaitCell.Generation, NO_WAIT_GENERATION);
      lifecycle?.cleared(current);
    }
    return terminal() ? TRAP : result;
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
        ? atomicsWait(new BigInt64ArrayConstructor(buffer), address / 8, expected, milliseconds)
        : atomicsWait(new Int32ArrayConstructor(buffer), address / 4, expected, milliseconds);
    if (result === "ok") return 0;
    return result === "not-equal" ? 1 : 2;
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
