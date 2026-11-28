import {
  BigInt64ArrayConstructor,
  Uint8ArrayConstructor,
  Uint32ArrayConstructor,
  typedArrayBuffer,
} from "../intrinsics.ts";

// The ring wrap/copy/notification scheme is adapted from browser/worker.ts SharedPipe.
// Unlike SharedPipe, the committed cursor and its permanent close flag are ONE atomic value.
// Revocation freezes the committed watermark with atomic OR. A producer paused after copying
// cannot publish over that watermark: its compareExchange necessarily loses to revocation.
// A cursor's low 32 bits count bytes. Its high word holds STOP (bit 0), ALLOCATED (bit 1)
// and the 29-bit write-record counter (bits 2 to 30).
export const STOP = 1n << 32n;
export const ALLOCATED = 1n << 33n;
export const RECORD_MASK = (1 << 29) - 1;

// Cursor words are BigInt64 atomics. Splitting them through one private scratch word keeps the
// hot paths free of intermediate BigInt allocations.
const wide = new BigInt64ArrayConstructor(1);
const halves = new Uint32ArrayConstructor(typedArrayBuffer(wide));
const probe = new Uint32ArrayConstructor(1);
probe[0] = 1;
export const LOW = new Uint8ArrayConstructor(typedArrayBuffer(probe))[0] === 1 ? 0 : 1;
export const HIGH = 1 - LOW;
/** Borrow the decoded halves until the next cursor word operation in this realm. */
export function splitWord(value: bigint): Uint32Array {
  wide[0] = value;
  return halves;
}
export function low(value: bigint): number {
  wide[0] = value;
  return halves[LOW]!;
}
export function high(value: bigint): number {
  wide[0] = value;
  return halves[HIGH]!;
}
export function pack(lowWord: number, highWord: number): bigint {
  halves[LOW] = lowWord;
  halves[HIGH] = highWord;
  return wide[0]!;
}
export function stopped(value: bigint): boolean {
  return (high(value) & 1) !== 0;
}
export function recordCounter(value: bigint): number {
  return (high(value) >>> 2) & RECORD_MASK;
}
/** Sign of BigInt.asIntN(64, a - b). */
export function ticketOrder(a: bigint, b: bigint): number {
  wide[0] = a;
  const aLow = halves[LOW]!,
    aHigh = halves[HIGH]!;
  wide[0] = b;
  const bLow = halves[LOW]!,
    bHigh = halves[HIGH]!;
  const upper = (aHigh - bHigh - (aLow < bLow ? 1 : 0)) | 0;
  if (upper !== 0) return upper < 0 ? -1 : 1;
  return aLow === bLow ? 0 : 1;
}
