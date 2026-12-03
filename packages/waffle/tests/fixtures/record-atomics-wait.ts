/**
 * Records the timeout of every `Atomics.wait` call in this Worker. Import it before any runtime
 * module: the runtime captures `Atomics.wait` when it loads, so its own waits then pass through
 * this wrapper and a test can check the timeout it asked for, not how late the OS woke it.
 */
export const waitTimeouts: number[] = [];

const wait = Atomics.wait;
Atomics.wait = ((array: Int32Array, index: number, value: number, timeout?: number) => {
  waitTimeouts.push(timeout ?? Infinity);
  return wait(array, index, value, timeout);
}) as typeof Atomics.wait;
