/**
 * Single-owner manager for tests and fixtures that temporarily replace `globalThis.Worker`.
 *
 * Captures the real `globalThis.Worker` property descriptor once at module load, tracks active
 * replacements as a stack so nested and sequential swaps restore cleanly, and holds abandonment
 * cleanups for real Workers or spies that a timed-out test's skipped `finally` would leak.
 *
 * Kept free of `bun:test` imports so browser-bundled and Node-subprocess fixtures can share the
 * same swap stack without pulling the test runner into browser or Node builds.
 */

interface SwapEntry {
  readonly replacement: typeof Worker;
  readonly defineProperty: boolean;
}

interface SwapWorkerOptions {
  /** Install via `Object.defineProperty` with `{ configurable: true }` instead of assignment. */
  readonly defineProperty?: boolean;
}

const realDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Worker");

/** The native `globalThis.Worker` constructor captured once before any test swaps it. */
export const realGlobalWorker: typeof Worker = globalThis.Worker;

const activeSwaps: SwapEntry[] = [];
const abandonedCleanups = new Set<() => unknown>();

function restoreRealWorker(): void {
  if (realDescriptor) {
    Object.defineProperty(globalThis, "Worker", realDescriptor);
    return;
  }
  Reflect.deleteProperty(globalThis, "Worker");
}

function applyWorker(entry: SwapEntry | undefined): void {
  if (!entry) {
    restoreRealWorker();
    return;
  }
  if (entry.defineProperty) {
    Object.defineProperty(globalThis, "Worker", {
      value: entry.replacement,
      configurable: true,
    });
    return;
  }
  const current = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  if (current && current.writable === false) {
    Object.defineProperty(globalThis, "Worker", {
      ...(realDescriptor ?? { enumerable: false, configurable: true }),
      writable: true,
      value: entry.replacement,
    });
    return;
  }
  globalThis.Worker = entry.replacement;
}

/**
 * Replaces `globalThis.Worker` with `replacement` and returns an idempotent `restore` callback.
 *
 * Nested swaps restore the enclosing swap rather than clobbering it; restoring an entry that was
 * already drained after an abandoned test is a no-op so a late `finally` cannot overwrite a later
 * test's `Worker`.
 */
export function swapGlobalWorker(
  replacement: unknown,
  options: SwapWorkerOptions = {},
): () => void {
  const entry: SwapEntry = {
    replacement: replacement as typeof Worker,
    defineProperty: options.defineProperty ?? false,
  };
  activeSwaps.push(entry);
  applyWorker(entry);
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    const index = activeSwaps.lastIndexOf(entry);
    if (index === -1) return;
    activeSwaps.splice(index, 1);
    applyWorker(activeSwaps.at(-1));
  };
}

/**
 * Registers a cleanup to run in LIFO order when the test ends unless disarmed first by normal
 * teardown. Use for real Workers, ports or global spies that a timed-out test would otherwise leak.
 */
export function onAbandonedTest(cleanup: () => unknown): () => void {
  abandonedCleanups.add(cleanup);
  return () => {
    abandonedCleanups.delete(cleanup);
  };
}

/**
 * Restores `globalThis.Worker` to the real constructor synchronously, then runs every remaining
 * abandoned-test cleanup in reverse registration order. A failing cleanup never skips the rest.
 */
export async function drainGlobalWorkerRestores(): Promise<void> {
  if (activeSwaps.length > 0 || globalThis.Worker !== realGlobalWorker) {
    activeSwaps.length = 0;
    restoreRealWorker();
  }
  if (abandonedCleanups.size === 0) return;
  const pending = Array.from(abandonedCleanups).reverse();
  abandonedCleanups.clear();
  for (const cleanup of pending) {
    await Promise.resolve()
      .then(cleanup)
      .catch(() => {});
  }
}
