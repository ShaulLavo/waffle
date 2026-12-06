/**
 * Single-owner manager for tests and fixtures that temporarily replace `globalThis.Worker`.
 *
 * Captures the real `globalThis.Worker` property descriptor and native timer functions once at
 * module load, tracks active replacements as a stack with their exact installed property
 * descriptors so nested and sequential swaps restore cleanly, and holds bounded abandonment
 * cleanups for real Workers or spies that a timed-out test's skipped `finally` would leak.
 *
 * Kept free of `bun:test` imports so browser-bundled and Node-subprocess fixtures can share the
 * same swap stack without pulling the test runner into browser or Node builds.
 */

interface SwapEntry {
  readonly descriptor: PropertyDescriptor;
}

interface SwapWorkerOptions {
  /** Install via `Object.defineProperty` with `{ configurable: true }` instead of assignment. */
  readonly defineProperty?: boolean;
}

const CLEANUP_STEP_MS = 1_500;
const DRAIN_TOTAL_MS = 3_000;

const realDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Worker");
const nativeSetTimeout = globalThis.setTimeout;
const nativeClearTimeout = globalThis.clearTimeout;
const nativeDateNow = Date.now;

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

function installReplacement(
  replacement: typeof Worker,
  defineProperty: boolean,
): PropertyDescriptor {
  if (defineProperty) {
    Object.defineProperty(globalThis, "Worker", {
      value: replacement,
      configurable: true,
    });
    return Object.getOwnPropertyDescriptor(globalThis, "Worker")!;
  }
  const current = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  if (current && current.writable === false) {
    Object.defineProperty(globalThis, "Worker", {
      ...(realDescriptor ?? { enumerable: false, configurable: true }),
      writable: true,
      value: replacement,
    });
    return Object.getOwnPropertyDescriptor(globalThis, "Worker")!;
  }
  globalThis.Worker = replacement;
  return Object.getOwnPropertyDescriptor(globalThis, "Worker")!;
}

function applyEntry(entry: SwapEntry | undefined): void {
  if (!entry) {
    restoreRealWorker();
    return;
  }
  Object.defineProperty(globalThis, "Worker", entry.descriptor);
}

/**
 * Replaces `globalThis.Worker` with `replacement` and returns an idempotent `restore` callback.
 *
 * Nested swaps restore the enclosing swap's exact property descriptor rather than clobbering it;
 * restoring an entry that was already drained after an abandoned test is a no-op so a late
 * `finally` cannot overwrite a later test's `Worker`.
 */
export function swapGlobalWorker(
  replacement: unknown,
  options: SwapWorkerOptions = {},
): () => void {
  const descriptor = installReplacement(
    replacement as typeof Worker,
    options.defineProperty ?? false,
  );
  const entry: SwapEntry = { descriptor };
  activeSwaps.push(entry);
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    const index = activeSwaps.lastIndexOf(entry);
    if (index === -1) return;
    activeSwaps.splice(index, 1);
    applyEntry(activeSwaps.at(-1));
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

async function runBoundedCleanup(
  cleanup: () => unknown,
  timeoutMs: number,
): Promise<Error | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = Symbol("cleanup-timeout");
  const cap = new Promise<typeof timedOut>((resolve) => {
    timer = nativeSetTimeout(() => resolve(timedOut), timeoutMs);
  });
  try {
    const settled = await Promise.race([
      Promise.resolve()
        .then(cleanup)
        .then(
          () => undefined,
          () => undefined,
        ),
      cap,
    ]);
    if (settled === timedOut) {
      return new Error(`abandoned test cleanup timed out after ${timeoutMs}ms`);
    }
    return undefined;
  } finally {
    if (timer !== undefined) nativeClearTimeout(timer);
  }
}

function resetGlobalWorker(): void {
  if (activeSwaps.length > 0 || globalThis.Worker !== realGlobalWorker) {
    activeSwaps.length = 0;
    restoreRealWorker();
  }
}

/**
 * Restores `globalThis.Worker` to the real constructor synchronously, runs every remaining
 * abandoned-test cleanup in reverse registration order under per-step and total drain caps using
 * captured native timers, and guarantees `globalThis.Worker` restoration in `finally`. A failing
 * or hung cleanup never skips older callbacks, and the total cap keeps the drain inside Bun's
 * default `afterEach` timeout even when several callbacks hang.
 */
export async function drainGlobalWorkerRestores(
  stepTimeoutMs = CLEANUP_STEP_MS,
  totalTimeoutMs = DRAIN_TOTAL_MS,
): Promise<void> {
  const timeouts: Error[] = [];
  try {
    resetGlobalWorker();
    if (abandonedCleanups.size === 0) return;
    const pending = Array.from(abandonedCleanups).reverse();
    abandonedCleanups.clear();
    const deadline = nativeDateNow() + totalTimeoutMs;
    for (let index = 0; index < pending.length; index++) {
      const remainingSteps = pending.length - index;
      const remainingMs = Math.max(0, deadline - nativeDateNow());
      const budgetMs = Math.min(
        stepTimeoutMs,
        Math.max(1, Math.floor(remainingMs / remainingSteps)),
      );
      const timeoutError = await runBoundedCleanup(pending[index]!, budgetMs);
      if (timeoutError) timeouts.push(timeoutError);
    }
  } finally {
    resetGlobalWorker();
  }
  if (timeouts.length === 1) throw timeouts[0];
  if (timeouts.length > 1) throw new AggregateError(timeouts, "abandoned test cleanups timed out");
}
