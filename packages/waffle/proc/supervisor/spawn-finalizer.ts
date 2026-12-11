import { objectFreeze } from "../intrinsics/core.ts"
import type { ResolvedExecutable } from "../registry.js"
export const SpawnFinalizerState = objectFreeze({
  PENDING: "pending",
  LIVE: "live",
  NORMAL: "normal",
  DISPOSAL: "disposal",
  ABANDONED: "abandoned",
  FAILED: "failed",
  DONE: "done",
})
export type SpawnFinalizerState = (typeof SpawnFinalizerState)[keyof typeof SpawnFinalizerState]

export interface SpawnFinalizerHooks {
  publishNativeReturn: () => void
  clearDeferred?: () => void
  abandonObservation?: () => void
  settleStamp: () => void
  untrack: () => void
  onSettled?: (finalizer: SpawnFinalizer) => void
}

/** What the page broker hands the supervisor with each owner-admitted spawn it adopts. */
export interface SpawnFinalization {
  readonly finalizer: SpawnFinalizer
  readonly confirmDirect: () => void | Promise<void>
  readonly forkExec?: true
  readonly preparedExecutable?: ResolvedExecutable
}

/** Flatten non-empty AggregateErrors into `target` without duplicating entries. */
export function appendDistinctErrors(target: unknown[], error: unknown): void {
  if (error === undefined) return
  if (error instanceof AggregateError && error.errors.length > 0) {
    for (const item of error.errors) appendDistinctErrors(target, item)
    return
  }
  if (!target.includes(error)) target.push(error)
}

/**
 * Universal one-shot finalizer state machine for owner-published directory rows.
 * Guarantees that at most one selected finalizer executes the synchronous 3-step turn
 * (nativeReturn -> STAMP_WITNESS settlement -> confirmation) with zero interleaved callbacks.
 */
export class SpawnFinalizer {
  #state: SpawnFinalizerState = SpawnFinalizerState.PENDING
  #settled = false
  readonly #abandonedErrors: unknown[] = []
  readonly #done = Promise.withResolvers<void>()

  constructor(private readonly hooks: SpawnFinalizerHooks) {
    // Rejections are observed by disposal/receipt joins; prevent spurious unhandled rejection noise.
    void this.#done.promise.catch(() => {})
  }

  get state(): SpawnFinalizerState {
    return this.#state
  }

  get abandoned(): boolean {
    return this.#state === SpawnFinalizerState.ABANDONED
  }

  get done(): Promise<void> {
    return this.#done.promise
  }

  setPublishNativeReturn(fn: () => void): void {
    this.hooks.publishNativeReturn = fn
  }

  setClearDeferred(fn: () => void): void {
    this.hooks.clearDeferred = fn
  }

  /**
   * Synchronous live-launch boundary (`launchExecutable`): transitions `pending -> live`,
   * clears `deferNativeReturn`, settles `STAMP_WITNESS`, resolves `done`, and leaves the
   * no-Worker disposal join set while keeping the receipt tracked through live confirmation.
   */
  markLive(): boolean {
    if (this.#state !== SpawnFinalizerState.PENDING) return false
    this.#state = SpawnFinalizerState.LIVE
    this.#settled = true
    this.hooks.clearDeferred?.()
    this.hooks.settleStamp()
    this.hooks.onSettled?.(this)
    this.#done.resolve()
    return true
  }

  /**
   * Normal no-Worker completion: claims `pending -> normal` and runs the 3-step synchronous turn.
   * Returns true iff this caller claimed and executed the turn.
   */
  finishNormal(confirm: () => void | Promise<void>, afterTurn?: () => void): boolean {
    if (this.#state !== SpawnFinalizerState.PENDING) return false
    this.#state = SpawnFinalizerState.NORMAL
    this.runTurn(confirm, afterTurn)
    return true
  }

  /** Disposal takeover: claims ONLY `pending -> disposal`. */
  claimDisposal(): boolean {
    if (this.#state !== SpawnFinalizerState.PENDING) return false
    this.#state = SpawnFinalizerState.DISPOSAL
    return true
  }

  /**
   * Disposal no-Worker completion: runs the 3-step synchronous turn iff still in `"disposal"`.
   * Returns true iff this caller executed the turn.
   */
  finishDisposal(confirm: () => void | Promise<void>, afterTurn?: () => void): boolean {
    if (this.#state !== SpawnFinalizerState.DISPOSAL) return false
    this.runTurn(confirm, afterTurn)
    return true
  }

  /**
   * Fence or disposal-discard failure: transitions `pending | disposal -> failed` and rejects
   * `done` with the actual error without touching words 78, 71, or 72.
   */
  fail(error: unknown): void {
    if (this.#state !== SpawnFinalizerState.PENDING && this.#state !== SpawnFinalizerState.DISPOSAL)
      return
    this.#state = SpawnFinalizerState.FAILED
    this.#settled = true
    this.hooks.untrack()
    this.#done.reject(error)
  }

  /**
   * Closed-root abandonment (`SpawnReceipts.fence` synchronously before `await entry.settled`):
   * transitions `pending | disposal -> abandoned` and releases `STAMP_WITNESS` without confirming
   * or writing word 78/71/72. Resumed continuations still perform resource discard and call
   * `settleAbandoned`.
   */
  abandon(): boolean {
    if (this.#state !== SpawnFinalizerState.PENDING && this.#state !== SpawnFinalizerState.DISPOSAL)
      return false
    this.#state = SpawnFinalizerState.ABANDONED
    this.hooks.settleStamp()
    return true
  }

  /** Record a cleanup error while another owner still holds abandonment settlement. */
  recordAbandonedError(error: unknown): void {
    if (this.#state !== SpawnFinalizerState.ABANDONED || this.#settled || error === undefined)
      return
    appendDistinctErrors(this.#abandonedErrors, error)
  }

  /** Settle `done` once an abandoned continuation finishes discarding resources and abandoning observation. */
  settleAbandoned(error?: unknown): void {
    if (this.#state !== SpawnFinalizerState.ABANDONED || this.#settled) return
    this.#settled = true
    this.hooks.abandonObservation?.()
    this.hooks.untrack()
    if (this.#abandonedErrors.length === 0 && error !== undefined) {
      this.#done.reject(error)
      return
    }
    const errors = Array.from(this.#abandonedErrors)
    appendDistinctErrors(errors, error)
    if (errors.length > 0) {
      const failure =
        errors.length === 1
          ? errors[0]
          : new AggregateError(errors, "Abandoned spawn cleanup failed")
      this.#done.reject(failure)
      return
    }
    this.hooks.onSettled?.(this)
    this.#done.resolve()
  }

  /** Untrack the receipt after live exit confirmation (only when `state === "live"`). */
  untrackLive(): void {
    if (this.#state !== SpawnFinalizerState.LIVE) return
    this.hooks.untrack()
  }

  private runTurn(confirm: () => void | Promise<void>, afterTurn?: () => void): void {
    let pending: void | Promise<void>
    try {
      this.hooks.publishNativeReturn()
      this.hooks.settleStamp()
      pending = confirm()
    } catch (error) {
      this.#state = SpawnFinalizerState.FAILED
      this.#settled = true
      this.#done.reject(error)
      throw error
    }
    const finish = () => {
      this.#state = SpawnFinalizerState.DONE
      this.#settled = true
      this.hooks.untrack()
      try {
        afterTurn?.()
      } finally {
        this.hooks.onSettled?.(this)
        this.#done.resolve()
      }
    }
    if (!pending) {
      finish()
      return
    }
    void pending.then(finish, (error) => {
      this.#state = SpawnFinalizerState.FAILED
      this.#settled = true
      this.hooks.untrack()
      this.#done.reject(error)
    })
  }
}
