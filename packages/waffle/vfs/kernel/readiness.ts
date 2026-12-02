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

/**
 * Lost-wake-safe level-triggered readiness notifier (Spec §14 K8/K9).
 * Monotonic `sequence` increments on every state change; waiters subscribe BEFORE
 * re-checking the predicate so no wakeup between scan and park can ever be lost.
 */
export class ReadinessNotifier {
  private readonly listeners = new Set<() => void>();
  private seq = 0;

  get sequence(): number {
    return this.seq;
  }

  notify(): void {
    this.seq = (this.seq + 1) | 0;
    if (this.listeners.size === 0) return;
    for (const fn of Array.from(this.listeners)) {
      fn();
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
   * or returning `undefined` on timeout. Registers subscriber BEFORE scanning so
   * concurrent `notify()` calls cannot be lost.
   */
  waitUntil<T>(
    check: () => T | undefined,
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<T | undefined> {
    const immediate = check();
    if (immediate !== undefined) return Promise.resolve(immediate);
    const signal = options?.signal;
    if (signal?.aborted) {
      return Promise.reject(new VfsErrnoError(Errno.EINTR, "Interrupted while waiting"));
    }
    if (options?.timeoutMs !== undefined && options.timeoutMs <= 0) {
      return Promise.resolve(undefined);
    }

    return new Promise<T | undefined>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsub: (() => void) | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        unsub?.();
        unsub = undefined;
        signal?.removeEventListener("abort", onAbort);
      };

      const onNotify = (): void => {
        if (settled) return;
        let hit: T | undefined;
        try {
          hit = check();
        } catch (err) {
          settled = true;
          cleanup();
          reject(err);
          return;
        }
        if (hit === undefined) return;
        settled = true;
        cleanup();
        resolve(hit);
      };

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new VfsErrnoError(Errno.EINTR, "Interrupted while waiting"));
      };

      unsub = this.subscribe(onNotify);
      signal?.addEventListener("abort", onAbort, { once: true });

      // Re-scan after registering to guarantee zero lost wakeups
      let postReg: T | undefined;
      try {
        postReg = check();
      } catch (err) {
        settled = true;
        cleanup();
        reject(err);
        return;
      }
      if (postReg !== undefined) {
        settled = true;
        cleanup();
        resolve(postReg);
        return;
      }

      if (options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(undefined);
        }, options.timeoutMs);
      }
    });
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
  options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
): Promise<readonly PollResult[]> {
  const signal = options?.signal;
  if (signal?.aborted) {
    return Promise.reject(new VfsErrnoError(Errno.EINTR, "poll interrupted by signal"));
  }
  const immediate = scanPollTargets(targets);
  if (immediate.length > 0 || (options?.timeoutMs !== undefined && options.timeoutMs <= 0)) {
    return Promise.resolve(immediate);
  }

  return new Promise<readonly PollResult[]>((resolve, reject) => {
    let settled = false;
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

    const onReady = (): void => {
      if (settled) return;
      const hits = scanPollTargets(targets);
      if (hits.length === 0) return;
      settled = true;
      cleanup();
      resolve(hits);
    };

    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new VfsErrnoError(Errno.EINTR, "poll interrupted by signal"));
    };

    for (const target of targets) {
      unsubs.push(target.subscribe(onReady));
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    // Re-scan after registering all subscriptions to eliminate lost-wake races
    const postScan = scanPollTargets(targets);
    if (postScan.length > 0) {
      settled = true;
      cleanup();
      resolve(postScan);
      return;
    }

    if (options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve([]);
      }, options.timeoutMs);
    }
  });
}
