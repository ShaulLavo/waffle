import {
  DataViewConstructor,
  Uint8ArrayConstructor,
  dataViewGetBigUint64,
  dataViewGetFloat64,
  dataViewGetUint32,
  dataViewSetBigUint64,
  dataViewSetFloat64,
  dataViewSetUint32,
  decodeUtf8Strict,
  encodeUtf8Prefix,
  stringIsWellFormed,
  typedArrayBuffer,
  typedArrayByteLength,
  typedArrayByteOffset,
  typedArraySet,
} from "../intrinsics.ts";
import { ProcessErrno, ProcessError } from "../types.js";
import { OWNER_BODY_MAX_BYTES } from "./lane.js";

const wireMalformed = () => new ProcessError(ProcessErrno.INVAL, "malformed owner request");
const wireTooBig = () => new ProcessError(ProcessErrno.TOOBIG, "owner request exceeds body limit");

/** Operators only: `Number.isInteger` is a mutable builtin in the guest realm. */
export function isInteger(value: unknown): value is number {
  return typeof value === "number" && value % 1 === 0;
}

export class Writer {
  private bytes = new Uint8ArrayConstructor(1024);
  private view = new DataViewConstructor(typedArrayBuffer(this.bytes));
  private length = 0;

  private reserve(count: number): number {
    const at = this.length;
    const needed = at + count;
    if (needed > OWNER_BODY_MAX_BYTES) throw wireTooBig();
    let capacity = typedArrayByteLength(this.bytes);
    if (needed <= capacity) {
      this.length = needed;
      return at;
    }
    while (capacity < needed) capacity *= 2;
    const grown = new Uint8ArrayConstructor(capacity);
    typedArraySet(grown, new Uint8ArrayConstructor(typedArrayBuffer(this.bytes), 0, at));
    this.bytes = grown;
    this.view = new DataViewConstructor(typedArrayBuffer(grown));
    this.length = needed;
    return at;
  }

  u8(value: number): void {
    const at = this.reserve(1);
    this.bytes[at] = value;
  }

  /** A value that does not fit is malformed, never wrapped. */
  u32(value: number): void {
    if (!isInteger(value) || value < 0 || value > 0xffffffff) throw wireMalformed();
    const at = this.reserve(4);
    dataViewSetUint32(this.view, at, value, true);
  }

  i32(value: number): void {
    if (!isInteger(value) || value < -0x80000000 || value > 0x7fffffff) throw wireMalformed();
    const at = this.reserve(4);
    dataViewSetUint32(this.view, at, value >>> 0, true);
  }

  u64(value: bigint): void {
    const at = this.reserve(8);
    dataViewSetBigUint64(this.view, at, value, true);
  }

  f64(value: number): void {
    const at = this.reserve(8);
    dataViewSetFloat64(this.view, at, value, true);
  }

  string(value: string): void {
    if (typeof value !== "string" || !stringIsWellFormed(value)) throw wireMalformed();
    // At most three bytes per UTF-16 unit; one byte past the limit proves it oversized.
    const room = OWNER_BODY_MAX_BYTES - this.length + 1;
    const encoded = encodeUtf8Prefix(value, value.length * 3 < room ? value.length * 3 : room);
    const count = typedArrayByteLength(encoded);
    this.u32(count);
    const at = this.reserve(count);
    typedArraySet(new Uint8ArrayConstructor(typedArrayBuffer(this.bytes), at, count), encoded);
  }

  rawBytes(value: Uint8Array): void {
    const count = typedArrayByteLength(value);
    this.u32(count);
    const at = this.reserve(count);
    typedArraySet(new Uint8ArrayConstructor(typedArrayBuffer(this.bytes), at, count), value);
  }

  finish(): Uint8Array {
    return new Uint8ArrayConstructor(typedArrayBuffer(this.bytes), 0, this.length);
  }
}

export class Reader {
  private readonly view: DataView;
  private readonly byteOffset: number;
  private readonly byteLength: number;
  private at = 0;

  constructor(
    private readonly bytes: Uint8Array,
    length = typedArrayByteLength(bytes),
  ) {
    this.byteOffset = typedArrayByteOffset(bytes);
    if (!isInteger(length) || length < 0 || length > typedArrayByteLength(bytes)) {
      throw wireMalformed();
    }
    this.byteLength = length;
    this.view = new DataViewConstructor(typedArrayBuffer(bytes), this.byteOffset, this.byteLength);
  }

  private take(count: number): number {
    const at = this.at;
    if (count < 0 || at + count > this.byteLength) throw wireMalformed();
    this.at = at + count;
    return at;
  }

  u8(): number {
    return this.bytes[this.take(1)]!;
  }

  u32(): number {
    return dataViewGetUint32(this.view, this.take(4), true);
  }

  i32(): number {
    return dataViewGetUint32(this.view, this.take(4), true) | 0;
  }

  u64(): bigint {
    return dataViewGetBigUint64(this.view, this.take(8), true);
  }

  f64(): number {
    return dataViewGetFloat64(this.view, this.take(8), true);
  }

  /** A count of items each at least `minimum` bytes long: bounded by the bytes that remain. */
  count(minimum: number): number {
    const count = this.u32();
    if (count * minimum > this.byteLength - this.at) throw wireMalformed();
    return count;
  }

  string(): string {
    const count = this.u32();
    const at = this.take(count);
    try {
      return decodeUtf8Strict(
        new Uint8ArrayConstructor(typedArrayBuffer(this.bytes), this.byteOffset + at, count),
      );
    } catch {
      throw wireMalformed();
    }
  }

  rawBytes(): Uint8Array {
    const count = this.u32();
    const at = this.take(count);
    const out = new Uint8ArrayConstructor(count);
    typedArraySet(
      out,
      new Uint8ArrayConstructor(typedArrayBuffer(this.bytes), this.byteOffset + at, count),
    );
    return out;
  }

  end(): void {
    if (this.at !== this.byteLength) throw wireMalformed();
  }
}
