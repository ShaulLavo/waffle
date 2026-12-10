/** A store another thread makes after a delay, then a wake of the word waiters park on. */
export interface DelayedWordStore {
  /** The shared cells: `index` receives `value`, and `wakeIndex` is bumped and notified. */
  readonly cells: Int32Array;
  readonly index: number;
  readonly value: number;
  readonly wakeIndex: number;
  readonly delayMs: number;
}

// The test posts the store before it blocks. This lets a test bound a wait that a broken implementation would never end: once the delay passes,
// the waiter sees the store and returns, and the test fails on what it returned.
self.onmessage = ({ data: store }: MessageEvent<DelayedWordStore>) => {
  setTimeout(() => {
    Atomics.store(store.cells, store.index, store.value);
    Atomics.add(store.cells, store.wakeIndex, 1);
    Atomics.notify(store.cells, store.wakeIndex);
    postMessage("stored");
  }, store.delayMs);
};
