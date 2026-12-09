const freeze = Object.freeze;
const wasmGlobal = typeof WebAssembly === "object" ? WebAssembly : undefined;
const WasmExceptionCtor = wasmGlobal?.Exception;
const WasmRuntimeErrorCtor = wasmGlobal?.RuntimeError;

/**
 * True when `error` is a WebAssembly exception (`longjmp`/`siglongjmp`) or trap thrown while
 * executing guest code (such as a signal handler). Host import wrappers must rethrow these
 * intact rather than converting them to host errnos like `EIO`.
 */
export function isGuestWasmThrow(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  try {
    if (WasmExceptionCtor !== undefined && error instanceof WasmExceptionCtor) return true;
    return WasmRuntimeErrorCtor !== undefined && error instanceof WasmRuntimeErrorCtor;
  } catch {
    return false;
  }
}

/** `runtime_proc.signal(signal, mode)` modes. */
export const RuntimeSignalMode = freeze({
  DEFAULT: 0,
  IGNORE: 1,
  HANDLE: 2,
  RAISE: 3,
  CHECK_FATAL: 4,
  QUERY: 5,
  CRITICAL_ENTER: 6,
  CRITICAL_EXIT: 7,
  CRITICAL_EXIT_DISPATCH: 8,
  /** Terminates the whole process by `SIGABRT`; reads no handler, mask or disposition. */
  ABORT: 9,
} as const);

/** `SIGCHLD` flag bits accepted in bits 8..9 of `runtime_proc.signal(SIGCHLD, mode)`. */
export const RuntimeSignalFlags = freeze({
  NOCLDSTOP: 0x100,
  NOCLDWAIT: 0x200,
  CHLD_MASK: 0x300,
} as const);

/** Flag bit in `runtime_proc.signal_mask(how, ...)` suppressing synchronous host dispatch. */
export const RuntimeSigmaskFlags = freeze({
  NO_DISPATCH: 0x100,
} as const);

export const RAW_SIGINFO_BYTES = 24;
export const SIGSET_BYTES = 8;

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

export const SignalDispatchKind = freeze({
  noDispatcher: "no-dispatcher",
  deferred: "deferred",
  capped: "capped",
  dispatched: "dispatched",
} as const);
type DispatchKind = typeof SignalDispatchKind;

export type SignalDispatchResult =
  | { readonly kind: DispatchKind["noDispatcher"] }
  | { readonly kind: DispatchKind["deferred"] }
  | { readonly kind: DispatchKind["capped"] }
  | {
      readonly kind: DispatchKind["dispatched"];
      readonly handlersRun: number;
      readonly allRestart: boolean;
    };

/**
 * Internal host sentinel thrown by an interruptible import before committing side effects
 * when interrupted by a deliverable signal. Never crosses the Wasm boundary.
 */
export class RestartError {
  readonly restartClass: RestartClassValue;
  constructor(restartClass: RestartClassValue) {
    this.restartClass = restartClass;
  }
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
  if (outcome.kind !== SignalDispatchKind.dispatched) return false;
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
  if (outcome.kind === SignalDispatchKind.deferred) {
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
