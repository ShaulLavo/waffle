import { Errno, VfsErrnoError } from "../errno.js";

/** POSIX poll(2) event flags. */
export const PollEvent = {
  POLLIN: 0x0001,
  POLLPRI: 0x0002,
  POLLOUT: 0x0004,
  POLLERR: 0x0008,
  POLLHUP: 0x0010,
  POLLNVAL: 0x0020,
  POLLRDHUP: 0x2000,
} as const;

export const POLL_ALWAYS_REPORTED = PollEvent.POLLERR | PollEvent.POLLHUP | PollEvent.POLLNVAL;

export interface PollTarget {
  readonly fd: number;
  readonly events: number;
  readiness(): number;
  subscribe(listener: () => void): () => void;
}

export interface PollResult {
  readonly fd: number;
  readonly revents: number;
}

interface WaitOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/**
 * Shared lost-wake-safe & reentry-safe wait primitive backing both single-resource waits
 * and multi-FD `poll()`. Subscribes BEFORE scanning, guards against reentrant notification
 * while `check()` runs, and routes every throw/abort/timeout through one cleanup path.
 */
function waitForPredicate<T>(
  subscribeAll: (onNotify: () => void, addUnsub: (fn: () => void) => void) => void,
  check: () => T | undefined,
  timeoutResult: () => T,
  interruptMessage: string,
  options?: WaitOptions,
): Promise<T> {
  const signal = options?.signal;
  if (signal?.aborted) {
    return Promise.reject(new VfsErrnoError(Errno.EINTR, interruptMessage));
  }
  try {
    const immediate = check();
    if (immediate !== undefined) return Promise.resolve(immediate);
  } catch (err) {
    return Promise.reject(err);
  }
  if (options?.timeoutMs !== undefined && options.timeoutMs <= 0) {
    return Promise.resolve(timeoutResult());
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let checking = false;
    let registering = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubs: (() => void)[] = [];

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      for (const fn of unsubs) fn();
      unsubs.length = 0;
      signal?.removeEventListener("abort", onAbort);
    };

    const settleValue = (value: T): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const settleError = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const runCheck = (): boolean => {
      if (settled || checking || registering) return settled;
      checking = true;
      let hit: T | undefined;
      try {
        hit = check();
      } catch (err) {
        checking = false;
        settleError(err);
        return true;
      }
      checking = false;
      if (hit === undefined) return false;
      settleValue(hit);
      return true;
    };

    const onAbort = (): void => {
      settleError(new VfsErrnoError(Errno.EINTR, interruptMessage));
    };

    try {
      subscribeAll(runCheck, (unsub) => {
        unsubs.push(unsub);
      });
      signal?.addEventListener("abort", onAbort, { once: true });
    } catch (err) {
      registering = false;
      settleError(err);
      return;
    }
    registering = false;

    if (signal?.aborted) {
      settleError(new VfsErrnoError(Errno.EINTR, interruptMessage));
      return;
    }
    if (runCheck()) return;

    if (options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)) {
      timer = setTimeout(() => {
        settleValue(timeoutResult());
      }, options.timeoutMs);
    }
  });
}

/**
 * Lost-wake-safe, reentry-safe level-triggered readiness notifier (Spec §14 K8/K9).
 * Nested `notify()` calls triggered by a listener's predicate are deferred until the active
 * listener finishes settling so a waiter can never reenter itself and double-consume data.
 */
export class ReadinessNotifier {
  private readonly listeners = new Set<() => void>();
  private notifying = false;
  private pendingNotify = false;

  notify(): void {
    if (this.listeners.size === 0) return;
    if (this.notifying) {
      this.pendingNotify = true;
      return;
    }
    this.notifying = true;
    try {
      do {
        this.pendingNotify = false;
        this.dispatchPass();
      } while (this.pendingNotify && this.listeners.size > 0);
    } finally {
      this.notifying = false;
      this.pendingNotify = false;
    }
  }

  private dispatchPass(): void {
    for (const fn of Array.from(this.listeners)) {
      if (this.listeners.has(fn)) fn();
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Wait until `check()` returns a defined result, aborting with `EINTR` on signal
   * or returning `undefined` on timeout.
   */
  waitUntil<T>(check: () => T | undefined, options?: WaitOptions): Promise<T | undefined> {
    return waitForPredicate<T | undefined>(
      (onNotify, addUnsub) => {
        addUnsub(this.subscribe(onNotify));
      },
      check,
      () => undefined,
      "Interrupted while waiting",
      options,
    );
  }
}

function scanPollTargets(targets: readonly PollTarget[]): PollResult[] {
  const ready: PollResult[] = [];
  for (const t of targets) {
    const mask = t.readiness() & (t.events | POLL_ALWAYS_REPORTED);
    if (mask !== 0) {
      ready.push({ fd: t.fd, revents: mask });
    }
  }
  return ready;
}

/**
 * Multi-FD lost-wake-safe `poll()` across files, pipes, PTYs, and Unix sockets.
 * Subscribes to every target BEFORE scanning so readiness transitions can never be missed.
 */
export function pollDescriptors(
  targets: readonly PollTarget[],
  options?: WaitOptions,
): Promise<readonly PollResult[]> {
  return waitForPredicate<readonly PollResult[]>(
    (onReady, addUnsub) => {
      for (const target of targets) {
        addUnsub(target.subscribe(onReady));
      }
    },
    () => {
      const hits = scanPollTargets(targets);
      return hits.length > 0 ? hits : undefined;
    },
    () => [],
    "poll interrupted by signal",
    options,
  );
}
