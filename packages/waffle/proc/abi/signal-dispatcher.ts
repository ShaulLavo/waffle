import {
  DispatchFlags,
  MAX_SIGNAL_NESTING,
  shouldRestartInterrupt,
  SignalDispatchKind,
  type RestartClassValue,
  type SignalDispatcherHandle,
  type SignalDispatchResult,
} from "../../core/control/signal-restart.js"
import { controlLoad } from "../control.js"
import { SignalClaim, signalPending, type SignalView } from "../signals.js"

const MAX_EMPTY_DISPATCH_ITERATIONS = 64

export interface SignalDispatcherOptions {
  readonly signalView: () => SignalView | undefined
  readonly hasPendingLanding?: () => boolean
  readonly checkFatal: () => void
  readonly parkIfJobStopped?: () => void
  /** An image that takes no catchable signal binds no guest dispatcher and runs no handler. */
  readonly signalClaim?: SignalClaim
}

/**
 * Per-image signal handler dispatcher bridging the host kernel's signal cells with the guest's
 * exported `__waffle_signal_dispatch() -> i32` thunk. Owns `criticalDepth` deferral,
 * `MAX_SIGNAL_NESTING`, and Wasm exception (`longjmp`/`siglongjmp`) unwind hygiene.
 */
export class SignalDispatcher implements SignalDispatcherHandle {
  private guestDispatch: (() => number) | undefined
  private criticalDepth = 0
  private hostDispatchDepth = 0
  private deferredRestartClass: RestartClassValue | undefined

  constructor(private readonly options: SignalDispatcherOptions) {}

  /** Bind the guest's exported `__waffle_signal_dispatch` function right after instantiation. */
  bind(exportFn: unknown): void {
    const takesSignals = (this.options.signalClaim ?? SignalClaim.MAIN) === SignalClaim.MAIN
    this.guestDispatch =
      takesSignals && typeof exportFn === "function" ? (exportFn as () => number) : undefined
  }

  get hasDispatcher(): boolean {
    return this.guestDispatch !== undefined && this.options.signalView() !== undefined
  }

  get isInCriticalSection(): boolean {
    return this.criticalDepth > 0
  }

  enterCritical(): void {
    if (this.criticalDepth === 0) this.deferredRestartClass = undefined
    this.criticalDepth++
  }

  exitCritical(): void {
    if (this.criticalDepth > 0) this.criticalDepth--
    if (this.criticalDepth === 0) this.deferredRestartClass = undefined
  }

  recordDeferredRestartClass(cls: RestartClassValue): void {
    if (this.criticalDepth > 0) this.deferredRestartClass = cls
  }

  /**
   * Leave a libc buffer-cleanup critical section, dispatch any deferred signals, and return `1`
   * iff an interruption deferred inside this critical section qualifies for restart under the
   * canonical host restart matrix (`shouldRestartInterrupt`).
   */
  exitCriticalAndDispatch(): number {
    const deferredClass = this.criticalDepth === 1 ? this.deferredRestartClass : undefined
    if (this.criticalDepth > 0) this.criticalDepth--
    if (this.criticalDepth > 0) return 0
    this.deferredRestartClass = undefined
    this.options.checkFatal()
    if (this.options.hasPendingLanding?.()) return 0
    const outcome = this.dispatchPendingSignals()
    if (deferredClass === undefined) return 0
    return shouldRestartInterrupt(deferredClass, outcome) ? 1 : 0
  }

  /** Reset guest critical-section depth when restoring a parent image after Phase 1 fork landing. */
  resetCritical(): void {
    this.criticalDepth = 0
    this.deferredRestartClass = undefined
  }

  /**
   * O(1) hot-path gate for `__waffle_fatal` rewriter checkpoints: returns true only when a guest
   * dispatcher is bound, no critical section or pending fork landing is active, and the advisory
   * interrupt hint indicates a signal may be deliverable.
   */
  canDispatchAtCheckpoint(): boolean {
    if (!this.guestDispatch || this.criticalDepth > 0) return false
    if (this.options.hasPendingLanding?.()) return false
    const view = this.options.signalView()
    if (!view) return false
    return controlLoad(view.signals.interrupt, 0) !== 0 && signalPending(view.signals)
  }

  /**
   * Post-effect delivery epilogue for committed blocking imports: always enforces physical kills
   * (`checkFatal`), explicitly bypasses dispatch during pending Phase 1 fork landings so `EPIPE`
   * reaches libc's landing hook, and otherwise drains pending handled signals before returning.
   */
  dispatchAfterEffect(): void {
    this.options.checkFatal()
    if (this.options.hasPendingLanding?.()) return
    if (!this.guestDispatch || this.criticalDepth > 0) return
    const view = this.options.signalView()
    if (!view || !signalPending(view.signals)) return
    this.dispatchPendingSignals()
  }

  /**
   * Iteratively invoke `__waffle_signal_dispatch()` while deliverable handled signals remain.
   * Distinguishes `{ kind: SignalDispatchKind.noDispatcher }` (raw Wasm guests or no bound `SignalView`),
   * `{ kind: SignalDispatchKind.deferred }` (libc critical section active), `{ kind: SignalDispatchKind.capped }` (nesting cap,
   * pending fork landing, or unclaimable pending signal), and `{ kind: "dispatched", ... }`.
   */
  dispatchPendingSignals(): SignalDispatchResult {
    this.options.checkFatal()
    if (this.options.hasPendingLanding?.()) return { kind: SignalDispatchKind.capped }
    const dispatch = this.guestDispatch
    if (!dispatch || !this.options.signalView()) return { kind: SignalDispatchKind.noDispatcher }
    if (this.criticalDepth > 0) return { kind: SignalDispatchKind.deferred }
    if (this.hostDispatchDepth >= MAX_SIGNAL_NESTING) return { kind: SignalDispatchKind.capped }
    let handlersRun = 0
    let allRestart = true
    let emptyIterations = 0
    for (;;) {
      this.options.checkFatal()
      this.options.parkIfJobStopped?.()
      this.options.checkFatal()
      if (this.options.hasPendingLanding?.()) {
        return handlersRun > 0
          ? { kind: SignalDispatchKind.dispatched, handlersRun, allRestart }
          : { kind: SignalDispatchKind.capped }
      }
      if (this.criticalDepth > 0) {
        return handlersRun > 0
          ? { kind: SignalDispatchKind.dispatched, handlersRun, allRestart }
          : { kind: SignalDispatchKind.deferred }
      }
      if (this.hostDispatchDepth >= MAX_SIGNAL_NESTING) {
        return handlersRun > 0
          ? { kind: SignalDispatchKind.dispatched, handlersRun, allRestart }
          : { kind: SignalDispatchKind.capped }
      }
      const view = this.options.signalView()
      if (!view || !signalPending(view.signals)) break
      const flags = this.invokeOnce(dispatch)
      if ((flags & DispatchFlags.RAN) !== 0) {
        handlersRun++
        if ((flags & DispatchFlags.SA_RESTART) === 0) allRestart = false
        emptyIterations = 0
        continue
      }
      emptyIterations++
      if (emptyIterations >= MAX_EMPTY_DISPATCH_ITERATIONS) {
        return handlersRun > 0
          ? { kind: SignalDispatchKind.dispatched, handlersRun, allRestart }
          : { kind: SignalDispatchKind.capped }
      }
    }
    return { kind: SignalDispatchKind.dispatched, handlersRun, allRestart }
  }

  private invokeOnce(dispatch: () => number): number {
    const savedCritical = this.criticalDepth
    // Libc's __waffle_signal_dispatch calls CRITICAL_EXIT right before invoking the user handler,
    // so the prelude (claim_signal, SA_RESETHAND, sa_mask block) stays non-reentrant while user
    // handlers still allow nested signals up to MAX_SIGNAL_NESTING.
    this.criticalDepth = savedCritical + 1
    this.hostDispatchDepth++
    try {
      return dispatch() | 0
    } finally {
      this.hostDispatchDepth--
      this.criticalDepth = savedCritical
    }
  }
}
