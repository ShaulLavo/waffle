const freeze = Object.freeze;

/**
 * Canonical Linux-matching syscall restart classes (never cross the Wasm boundary).
 * - `SYS`: restart iff every handler executed during interruption carried `SA_RESTART`.
 * - `NOINTR`: always restart after handler execution.
 * - `NOHAND`: never restart if any user handler executed (`poll`, `sigsuspend`, `connect`, timed sockets).
 * - `RESTARTBLOCK`: never restart via `SA_RESTART` if any user handler executed (`clock_nanosleep`).
 */
export const RestartClass = freeze({
  SYS: 1,
  NOINTR: 2,
  NOHAND: 3,
  RESTARTBLOCK: 4,
} as const);

export type RestartClassValue = (typeof RestartClass)[keyof typeof RestartClass];

/** Return bitmask of guest-exported `__waffle_signal_dispatch() -> i32`. */
export const DispatchFlags = freeze({
  NONE: 0,
  RAN: 1,
  SA_RESTART: 2,
} as const);

/** Maximum nested host signal dispatch frames before deferring further recursion. */
export const MAX_SIGNAL_NESTING = 64;

export type SignalDispatchResult =
  | { readonly kind: "no-dispatcher" }
  | { readonly kind: "deferred" }
  | {
      readonly kind: "dispatched";
      readonly handlersRun: number;
      readonly allRestart: boolean;
    };

/**
 * Internal host sentinel thrown by an interruptible import before committing side effects
 * when interrupted by a deliverable signal. Never crosses the Wasm boundary.
 */
export class RestartError {
  constructor(readonly restartClass: RestartClassValue) {}
}

/** Narrow layer-0 handle consumed by `core/` and `browser/worker/` without importing `proc/`. */
export interface SignalDispatcherHandle {
  dispatchPendingSignals(): SignalDispatchResult;
  dispatchAfterEffect(): void;
  recordDeferredRestartClass?(cls: RestartClassValue): void;
}

export interface InterruptibleImportOptions {
  /** When false, caller invokes `dispatcher.dispatchAfterEffect()` after writing guest outputs. */
  readonly postEffect?: boolean;
}

/** Canonical restart decision shared by direct blocking imports and deferred libc wrappers. */
export function shouldRestartInterrupt(
  cls: RestartClassValue,
  outcome: SignalDispatchResult,
): boolean {
  if (outcome.kind !== "dispatched") return false;
  return (
    outcome.handlersRun === 0 ||
    cls === RestartClass.NOINTR ||
    (cls === RestartClass.SYS && outcome.allRestart)
  );
}

function shouldRetryInterruptedImport(
  dispatcher: SignalDispatcherHandle | undefined,
  cls: RestartClassValue,
): boolean {
  if (!dispatcher) return false;
  const outcome = dispatcher.dispatchPendingSignals();
  if (outcome.kind === "deferred") {
    dispatcher.recordDeferredRestartClass?.(cls);
    return false;
  }
  return shouldRestartInterrupt(cls, outcome);
}

/**
 * One canonical shim restart loop for blocking host imports.
 * - Committed result: runs `dispatchAfterEffect()` (unless `postEffect: false`) and returns intact.
 * - `RestartError(cls)`: dispatches pending signals; raw guests (`no-dispatcher`) immediately return
 *   `onInterrupted()` without looping; deferred critical sections record `cls` and return
 *   `onInterrupted()`; libc guests restart iff `shouldRestartInterrupt(cls, outcome)` is true.
 */
export function runInterruptibleImport<T>(
  dispatcher: SignalDispatcherHandle | undefined,
  op: () => T,
  onInterrupted: () => T,
  options?: InterruptibleImportOptions,
): T {
  const postEffect = options?.postEffect !== false;
  for (;;) {
    try {
      const result = op();
      if (postEffect && dispatcher) dispatcher.dispatchAfterEffect();
      return result;
    } catch (error) {
      if (!(error instanceof RestartError)) throw error;
      if (shouldRetryInterruptedImport(dispatcher, error.restartClass)) continue;
      return onInterrupted();
    }
  }
}
