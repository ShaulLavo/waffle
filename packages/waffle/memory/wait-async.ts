type WaitAsyncResult = { async: false; value: string } | { async: true; value: Promise<string> };

interface AsyncAtomics {
  waitAsync(array: Int32Array, index: number, value: number, timeout?: number): WaitAsyncResult;
  waitAsync(array: BigInt64Array, index: number, value: bigint, timeout?: number): WaitAsyncResult;
}

const asyncAtomics = Atomics as unknown as AsyncAtomics;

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
