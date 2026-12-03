type WaitAsyncResult = { async: false; value: string } | { async: true; value: Promise<string> };

interface AsyncAtomics {
  waitAsync(array: Int32Array, index: number, value: number, timeout?: number): WaitAsyncResult;
  waitAsync(array: BigInt64Array, index: number, value: bigint, timeout?: number): WaitAsyncResult;
}

const asyncAtomics = Atomics as unknown as AsyncAtomics;
/** Some engines lack `Atomics.waitAsync`; callers keep a message path there. */
export const waitAsyncAvailable =
  typeof (Atomics as Partial<AsyncAtomics>).waitAsync === "function";
const sharedByteLength =
  typeof SharedArrayBuffer === "function"
    ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, "byteLength")?.get
    : undefined;
const typedArrayTag = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  Symbol.toStringTag,
)?.get;

export function isSharedBuffer(value: unknown): value is SharedArrayBuffer {
  if (!sharedByteLength || typeof value !== "object" || value === null) return false;
  try {
    Reflect.apply(sharedByteLength, value, []);
    return true;
  } catch {
    return false;
  }
}

export function isNativeInt32Array(value: unknown): value is Int32Array {
  return (
    ArrayBuffer.isView(value) &&
    typedArrayTag !== undefined &&
    Reflect.apply(typedArrayTag, value, []) === "Int32Array"
  );
}

export function waitAsync(
  array: Int32Array,
  index: number,
  value: number,
  timeout?: number,
): WaitAsyncResult {
  return asyncAtomics.waitAsync(array, index, value, timeout);
}

export function waitAsyncBigInt(
  array: BigInt64Array,
  index: number,
  value: bigint,
  timeout?: number,
): WaitAsyncResult {
  return asyncAtomics.waitAsync(array, index, value, timeout);
}
