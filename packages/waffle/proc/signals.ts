import { allocateSharedControl } from "../memory/control.ts"
import {
  ArrayBufferConstructor,
  atomicsAdd,
  atomicsLoad,
  atomicsNotify,
  BigInt64ArrayConstructor,
  BigIntConstructor,
  isInstance,
  isSharedArrayBuffer,
  isInt32Array,
  Int32ArrayConstructor,
  objectFreeze,
  typedArrayBuffer,
  typedArrayLength,
  WeakMapConstructor,
  weakMapGet,
  weakMapSet,
} from "./intrinsics.ts"
import {
  type ControlCells,
  TaggedCells,
  controlLoad,
  controlStore,
  controlCas,
  controlCasCommitted,
  controlExchange,
  controlNotify,
} from "./control.ts"
import { SIGNAL_STATE_WORDS } from "./directory/admission.ts"
import {
  type OutcomeWord,
  claimOutcome,
  clearWaitStopEvent,
  publishWaitContEvent,
  publishWaitStopEvent,
  readOutcome,
} from "./outcome.ts"

import {
  ProcessExitKind,
  ProcessErrno,
  ProcessError,
  Signal,
  checkedSignal,
  type ProcessExit,
} from "./types.ts"

/** Shared ABI: cell zero is reserved; signal numbers 1..64 index their own cell. Each cell holds
 * the signal's disposition, its one pending delivery, and whether the process's signal mask
 * blocks it. All three share the cell so a single CAS observes them together: no stale view
 * of one can authorize a terminal claim on another. Every delivery, disposition change, mask
 * change and exec reset goes through `updateCell`; only SIGKILL and the explicit
 * `default_signal` import end a process without it. */
export const SignalDisposition = objectFreeze({ DEFAULT: 0, IGNORE: 1, HANDLE: 2 })
export const SIGNAL_PENDING = 4
export const SIGNAL_BLOCKED = 8
/** Set by `confirmDirectoryProcess` before `confirmed = 1` so no publication CAS can match after exit confirmation or collection. */
export const SIGNAL_SEALED = 16
/** Pending POSIX `timer_create` notification on this signal cell (distinct from `SIGNAL_PENDING`). */
export const SIGNAL_TIMER_PENDING = 32
/** Exec bars handler claims without closing the cell to new publications. */
const SIGNAL_CLAIM_FENCED = 64
const SIGNAL_DISPOSITION_PRESERVED = SIGNAL_BLOCKED | SIGNAL_CLAIM_FENCED
export const SIGNAL_ANY_PENDING = SIGNAL_PENDING | SIGNAL_TIMER_PENDING
const DISPOSITION_MASK = 3
/** Sentinel in `jobStopAck` while a memory-group member is parked inside native `Atomics.wait`. */
export const JOB_STOP_ACK_FUTEX = -1
const JOB_STOP_SIG_MASK = 0x7f
export const JOB_CONTROL_SIGNALS_MASK =
  (1n << BigIntConstructor(Signal.SIGCONT - 1)) |
  (1n << BigIntConstructor(Signal.SIGSTOP - 1)) |
  (1n << BigIntConstructor(Signal.SIGTSTP - 1)) |
  (1n << BigIntConstructor(Signal.SIGTTIN - 1)) |
  (1n << BigIntConstructor(Signal.SIGTTOU - 1))
export const STOP_SIGNALS = objectFreeze([
  Signal.SIGSTOP,
  Signal.SIGTSTP,
  Signal.SIGTTIN,
  Signal.SIGTTOU,
])
export function encodeJobStop(signal: number, stopToken: number): number {
  return (signal & JOB_STOP_SIG_MASK) | ((stopToken & 0x1ffffff) << 7)
}
export function jobStopSignal(word: number): number {
  return word & JOB_STOP_SIG_MASK
}
export function jobStopToken(word: number): number {
  return word >>> 7
}
export function isJobStopped(transport: Pick<SignalTransport, "jobStop">): boolean {
  return (
    transport.jobStop !== undefined && (controlLoad(transport.jobStop, 0) & JOB_STOP_SIG_MASK) !== 0
  )
}
export function stopsByDefault(signal: number): boolean {
  return (
    signal === Signal.SIGSTOP ||
    signal === Signal.SIGTSTP ||
    signal === Signal.SIGTTIN ||
    signal === Signal.SIGTTOU
  )
}
export function isJobControlSignal(signal: number): boolean {
  return signal === Signal.SIGCONT || stopsByDefault(signal)
}
const localSignalScopes = new WeakMapConstructor<object, (pid: number) => boolean>()
const fatalSignalPruners = new WeakMapConstructor<object, () => void>()
/** Register a process service's predicate for whether a self-signal on `pid` is row-local. */
export function registerLocalSignalScope(service: object, check: (pid: number) => boolean): void {
  weakMapSet(localSignalScopes, service, check)
}
export function isLocalSignalScopeFor(service: object, pid: number): boolean {
  const check = weakMapGet(localSignalScopes, service)
  return check ? check(pid) : false
}
/** Register a supervisor's pruner for retired logical-process fatal entries. */
export function registerSupervisorFatalPruner(supervisor: object, prune: () => void): void {
  weakMapSet(fatalSignalPruners, supervisor, prune)
}
export function pruneSupervisorFatalSignals(supervisor: object): void {
  weakMapGet(fatalSignalPruners, supervisor)?.()
}
/** 32 and 33 own no signal; mask scans skip them. */
function signalCell(signal: number): boolean {
  return signal !== 32 && signal !== 33
}
function signalBit(signal: number): bigint {
  return 1n << BigIntConstructor(signal - 1)
}
export const SignalMaskHow = objectFreeze({ BLOCK: 0, UNBLOCK: 1, SETMASK: 2 })

export function createSignalState(source?: ControlCells | SharedArrayBuffer): ControlCells {
  const state =
    isInstance(source, TaggedCells) || isInt32Array(source)
      ? source
      : new Int32ArrayConstructor(
          source ??
            allocateSharedControl(SIGNAL_STATE_WORDS * Int32ArrayConstructor.BYTES_PER_ELEMENT),
        )
  if (
    !isSharedArrayBuffer(isInstance(state, TaggedCells) ? state.buffer : typedArrayBuffer(state)) ||
    (isInstance(state, TaggedCells) ? state.length : typedArrayLength(state)) !== SIGNAL_STATE_WORDS
  )
    throw new TypeError(`signal state must be ${SIGNAL_STATE_WORDS} shared int32 cells`)
  return state
}
export function checkedSignalNumber(signal: number): number {
  return checkedSignal(signal)
}
/** True when `signal`'s default action terminates the process. */
export function defaultSignalTerminates(signal: number): boolean {
  checkedSignalNumber(signal)
  return terminatesByDefault(signal)
}
/** Unchecked: `signal` names a cell. Ignore-default and stop-default signals never terminate. */
function terminatesByDefault(signal: number): boolean {
  return (
    signal !== Signal.SIGCHLD &&
    signal !== Signal.SIGCONT &&
    signal !== Signal.SIGURG &&
    signal !== Signal.SIGWINCH &&
    !stopsByDefault(signal)
  )
}
export function signalDisposition(state: ControlCells, signal: number): number {
  checkedSignalNumber(signal)
  return controlLoad(state, signal) & DISPOSITION_MASK
}
/** Whether a pending delivery survives at this disposition once it is not blocked: a handler,
 * terminating default, or stop default keeps it; ignoring it discards it. */
function keepsPending(signal: number, disposition: number): boolean {
  return (
    disposition === SignalDisposition.HANDLE ||
    (disposition === SignalDisposition.DEFAULT &&
      (terminatesByDefault(signal) || stopsByDefault(signal)))
  )
}
/**
 * The one rule that authorizes a terminal claim. `cell` must be the value the claiming CAS
 * installs: a terminating default with a pending delivery that is not blocked. A load, or any
 * earlier classification, never authorizes a claim, because the image may have discarded the
 * delivery and unblocked the signal since.
 */
function claimsDefaultAction(signal: number, cell: number): boolean {
  return (
    (cell & SIGNAL_SEALED) === 0 &&
    (cell & DISPOSITION_MASK) === SignalDisposition.DEFAULT &&
    (cell & SIGNAL_BLOCKED) === 0 &&
    (cell & SIGNAL_ANY_PENDING) !== 0 &&
    terminatesByDefault(signal)
  )
}
/** Same single-CAS authorization rule for default job-stop signals (19..22). */
function claimsStopAction(signal: number, cell: number): boolean {
  return (
    (cell & SIGNAL_SEALED) === 0 &&
    (cell & DISPOSITION_MASK) === SignalDisposition.DEFAULT &&
    (cell & SIGNAL_BLOCKED) === 0 &&
    (cell & SIGNAL_ANY_PENDING) !== 0 &&
    stopsByDefault(signal)
  )
}
/**
 * Replace one cell with `update(previous)` in a single CAS. When the updated cell meets
 * `claimsDefaultAction` or `claimsStopAction`, the same CAS consumes the delivery so a delivery
 * authorizes at most one default action. A change that neither alters the cell nor claims needs no CAS.
 */
function updateCell(
  state: ControlCells,
  signal: number,
  update: (previous: number) => number,
): {
  readonly previous: number
  readonly next: number
  readonly fatal: boolean
  readonly stop: boolean
} {
  for (;;) {
    const previous = controlLoad(state, signal)
    if (previous & SIGNAL_SEALED) {
      return { previous, next: previous, fatal: false, stop: false }
    }
    const updated = update(previous)
    const fatal = claimsDefaultAction(signal, updated)
    const stop = !fatal && claimsStopAction(signal, updated)
    const next = fatal || stop ? updated & ~SIGNAL_ANY_PENDING : updated
    if (
      (next === previous && !fatal && !stop) ||
      controlCasCommitted(state, signal, previous, next)
    )
      return { previous, next, fatal, stop }
  }
}
/** Clear only `SIGNAL_PENDING` on one signal cell (e.g. opposing stop/continue generation). */
export function clearSignalPendingBit(
  state: ControlCells,
  signal: number,
  interrupt?: ControlCells,
): void {
  updateCell(state, signal, (cell) => cell & ~SIGNAL_PENDING)
  if (interrupt) releaseHint(state, signal, interrupt)
}
/** Clear only `SIGNAL_TIMER_PENDING` on one signal cell (when its POSIX timer queue empties). */
export function clearTimerPendingBit(
  state: ControlCells,
  signal: number,
  interrupt?: ControlCells,
): void {
  updateCell(state, signal, (cell) => cell & ~SIGNAL_TIMER_PENDING)
  if (interrupt) releaseHint(state, signal, interrupt)
}
/** Clear `SIGNAL_TIMER_PENDING` across all signal cells (POSIX timers are deleted across `exec`). */
export function clearAllTimerPendingBits(state: ControlCells, interrupt?: ControlCells): void {
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal)) continue
    if ((controlLoad(state, signal) & SIGNAL_TIMER_PENDING) === 0) continue
    clearTimerPendingBit(state, signal, interrupt)
  }
}
/** Mirror a process-wide 2-bit disposition onto a sibling thread row, preserving its mask/pending. */
export function mirrorSignalDisposition(
  state: ControlCells,
  signal: number,
  disposition: number,
  interrupt?: ControlCells,
): SignalDispositionOutcome {
  checkedSignalNumber(signal)
  if (signal === Signal.SIGKILL || signal === Signal.SIGSTOP) return SignalDispositionOutcome.NONE
  const kept = keepsPending(signal, disposition)
    ? SIGNAL_ANY_PENDING | SIGNAL_DISPOSITION_PRESERVED
    : SIGNAL_DISPOSITION_PRESERVED
  const { fatal, stop } = updateCell(state, signal, (previous) => disposition | (previous & kept))
  if (interrupt && disposition !== SignalDisposition.HANDLE) releaseHint(state, signal, interrupt)
  else if (interrupt) rearmPendingSignal(state, interrupt)
  if (fatal) return SignalDispositionOutcome.FATAL
  return stop ? SignalDispositionOutcome.STOP : SignalDispositionOutcome.NONE
}
/** Copy all 2-bit process-wide dispositions from a parent row onto a new `processKind: "thread"` row. */
export function copyThreadSignalDispositions(child: ControlCells, parent: ControlCells): void {
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal) || signal === Signal.SIGKILL || signal === Signal.SIGSTOP) continue
    const disp = controlLoad(parent, signal) & DISPOSITION_MASK
    if (disp === SignalDisposition.DEFAULT) continue
    updateCell(child, signal, (cell) => (cell & ~DISPOSITION_MASK) | disp)
  }
}
/** Remove only this signal's wake hint, never a racing signal or KILL, then re-arm the hint for
 * any delivery still waiting. A publisher racing the clear retains its pending bit or wake. */
function releaseHint(state: ControlCells, signal: number, interrupt: ControlCells): void {
  controlCas(interrupt, 0, signal, 0)
  rearmPendingSignal(state, interrupt)
}
/** What a disposition change does to a pending signal: nothing, a fatal default, or a job stop. */
export const SignalDispositionOutcome = objectFreeze({
  NONE: "none",
  FATAL: "fatal",
  STOP: "stop",
} as const)
export type SignalDispositionOutcome =
  (typeof SignalDispositionOutcome)[keyof typeof SignalDispositionOutcome]
/** What publishing a signal to a process did. `SEALED` is internal to delivery: callers see
 * `SETTLED`. `CONTINUE` and `SETTLED` only appear in delivery results. */
export const SignalAction = objectFreeze({
  DEFAULT: "default",
  STOP: "stop",
  CONTINUE: "continue",
  IGNORE: "ignore",
  HANDLED: "handled",
  BLOCKED: "blocked",
  SEALED: "sealed",
  SETTLED: "settled",
} as const)
export type SignalAction = (typeof SignalAction)[keyof typeof SignalAction]
export type PublishedSignalAction = Exclude<
  SignalAction,
  typeof SignalAction.CONTINUE | typeof SignalAction.SETTLED
>
/** Change one signal's disposition and report whether an unblocked pending delivery triggered
 * a default fatal or job-stop action. SIGKILL and SIGSTOP reject disposition changes with EINVAL. */
export function applySignalDisposition(
  state: ControlCells,
  signal: number,
  disposition: number,
  interrupt?: ControlCells,
): SignalDispositionOutcome {
  checkedSignalNumber(signal)
  if (
    signal === Signal.SIGKILL ||
    signal === Signal.SIGSTOP ||
    !Number.isInteger(disposition) ||
    disposition < 0 ||
    disposition > 2
  ) {
    throw new ProcessError(ProcessErrno.INVAL, "invalid signal disposition")
  }
  const kept = keepsPending(signal, disposition)
    ? SIGNAL_ANY_PENDING | SIGNAL_DISPOSITION_PRESERVED
    : SIGNAL_DISPOSITION_PRESERVED
  const { fatal, stop } = updateCell(state, signal, (previous) => disposition | (previous & kept))
  if (interrupt && disposition !== SignalDisposition.HANDLE) releaseHint(state, signal, interrupt)
  else if (interrupt) rearmPendingSignal(state, interrupt)
  if (fatal) return SignalDispositionOutcome.FATAL
  return stop ? SignalDispositionOutcome.STOP : SignalDispositionOutcome.NONE
}
/** The caller must synchronously claim the default terminal outcome when this returns true. */
export function setSignalDisposition(
  state: ControlCells,
  signal: number,
  disposition: number,
  interrupt?: ControlCells,
): boolean {
  return (
    applySignalDisposition(state, signal, disposition, interrupt) === SignalDispositionOutcome.FATAL
  )
}

/** Every signal a handler or mask can take: all but `SIGKILL`, `SIGSTOP` and the unowned cells. */
export const CATCHABLE_SIGNALS_MASK: bigint = (() => {
  let mask = 0n
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal) || signal === Signal.SIGKILL || signal === Signal.SIGSTOP) continue
    mask |= signalBit(signal)
  }
  return mask
})()
/** The process's signal mask as a 64-bit set, bit `signal - 1`, read from the cells. */
export function signalMask(state: ControlCells): bigint {
  let mask = 0n
  for (let signal = 1; signal <= 64; signal++)
    if (signalCell(signal) && controlLoad(state, signal) & SIGNAL_BLOCKED) mask |= signalBit(signal)
  return mask
}
/** Signals that are both blocked and pending (standard or timer), as sigpending reports them. */
export function blockedPendingSignals(state: ControlCells): bigint {
  let pending = 0n
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal)) continue
    const cell = controlLoad(state, signal)
    if ((cell & SIGNAL_BLOCKED) !== 0 && (cell & SIGNAL_ANY_PENDING) !== 0) {
      pending |= signalBit(signal)
    }
  }
  return pending
}
export interface SignalMaskChange {
  /** The mask before the change. */
  readonly previous: bigint
  /** A pending terminating signal this change unblocked; the caller claims its outcome. */
  readonly fatal: number
  /** Present when an unblocked default stop signal was consumed (and no fatal signal won). */
  readonly stop?: number
  /** Signals whose `SIGNAL_TIMER_PENDING` bit was cleared during this mask change. */
  readonly clearedTimerSignals?: readonly number[]
}
/**
 * Change the mask as sigprocmask's `how` asks and return the previous one. The CAS that
 * clears a signal's blocked bit also sees its disposition and pending delivery: it discards a
 * delivery the disposition ignores, re-arms a handled wake hint, returns a terminating default
 * in `fatal`, and returns a default stop in `stop`. SIGKILL and SIGSTOP never take the bit.
 */
export function changeSignalMask(
  state: ControlCells,
  how: number,
  set: bigint,
  interrupt?: ControlCells,
): SignalMaskChange {
  if (how !== SignalMaskHow.BLOCK && how !== SignalMaskHow.UNBLOCK && how !== SignalMaskHow.SETMASK)
    throw new ProcessError(ProcessErrno.INVAL, "invalid signal mask operation")
  let previousMask = 0n,
    fatal = 0,
    stop = 0
  let clearedTimerSignals: number[] | undefined
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal)) continue
    const bit = signalBit(signal)
    const blocked = blockedAfter(how, (set & bit) !== 0n)
    const unblockable = signal === Signal.SIGKILL || signal === Signal.SIGSTOP
    const {
      previous,
      next,
      fatal: claimsFatal,
      stop: claimsStop,
    } = updateCell(state, signal, (cell) => {
      if (blocked === undefined || unblockable) return cell
      return blocked ? cell | SIGNAL_BLOCKED : unblockedCell(signal, cell)
    })
    if (previous & SIGNAL_BLOCKED) previousMask |= bit
    if ((previous & SIGNAL_TIMER_PENDING) !== 0 && (next & SIGNAL_TIMER_PENDING) === 0) {
      // Lazy: every sigprocmask runs this, and almost none clear a timer bit, so skip the array.
      clearedTimerSignals ??= []
      clearedTimerSignals.push(signal)
    }
    if (!(previous & SIGNAL_BLOCKED) || next & SIGNAL_BLOCKED) continue
    if (isDeliverableCell(next) && interrupt) controlCas(interrupt, 0, 0, signal)
    if (claimsFatal) fatal ||= signal
    if (claimsStop) stop ||= signal
  }
  return {
    previous: previousMask,
    fatal,
    ...(stop ? { stop } : {}),
    ...(clearedTimerSignals ? { clearedTimerSignals } : {}),
  }
}
/** The signal's new blocked state, or undefined when this change leaves it alone. */
function blockedAfter(how: number, named: boolean): boolean | undefined {
  if (how === SignalMaskHow.SETMASK) return named
  if (!named) return undefined
  return how === SignalMaskHow.BLOCK
}
function unblockedCell(signal: number, cell: number): number {
  const next = cell & ~SIGNAL_BLOCKED
  return keepsPending(signal, next & DISPOSITION_MASK) ? next : next & ~SIGNAL_ANY_PENDING
}
/** Optional POSIX spawn signal attributes applied before child publication. */
export interface SpawnSignalInit {
  /** Inherit parent's `SIG_IGN` dispositions unless reset by `signalDefault`. */
  readonly inheritIgnored?: boolean
  /** `POSIX_SPAWN_SETSIGMASK`: replace the child's initial signal mask. */
  readonly signalMask?: bigint
  /** `POSIX_SPAWN_SETSIGDEF`: force named signals back to `SIG_DFL`. */
  readonly signalDefault?: bigint
}

/** Give an unpublished child its initial dispositions and mask; its cells must have no pending
 * deliveries. Only the cells' creator calls this, once, before publication. */
export function initializeSpawnSignals(
  child: ControlCells,
  parentMask: bigint,
  init?: SpawnSignalInit,
  parentState?: ControlCells,
): void {
  for (let signal = 1; signal <= 64; signal++) {
    if (signalCell(signal) && controlLoad(child, signal) & SIGNAL_ANY_PENDING)
      throw new ProcessError(ProcessErrno.INVAL, "spawn signal state has pending deliveries")
  }
  if (init?.inheritIgnored && parentState) {
    const defaults = init.signalDefault ?? 0n
    for (let signal = 1; signal <= 64; signal++) {
      if (!signalCell(signal) || signal === Signal.SIGKILL || signal === Signal.SIGSTOP) continue
      if ((defaults & signalBit(signal)) !== 0n) continue
      if ((controlLoad(parentState, signal) & DISPOSITION_MASK) !== SignalDisposition.IGNORE)
        continue
      updateCell(child, signal, (cell) => (cell & ~DISPOSITION_MASK) | SignalDisposition.IGNORE)
    }
  }
  changeSignalMask(child, SignalMaskHow.SETMASK, init?.signalMask ?? parentMask)
}

/**
 * Order each old-image claim against the exec seal on the exact word it compares.
 * Publication, including default fatal and job control actions, stays live throughout.
 */
export function fenceSignalClaims(state: ControlCells): void {
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal) || signal === Signal.SIGKILL || signal === Signal.SIGSTOP) continue
    for (;;) {
      const cell = controlLoad(state, signal)
      if (cell & (SIGNAL_SEALED | SIGNAL_CLAIM_FENCED)) break
      if (controlCasCommitted(state, signal, cell, cell | SIGNAL_CLAIM_FENCED)) break
    }
  }
}

export interface ExecSignalResetResult {
  readonly fatal: number
  readonly stop: number
}
/**
 * Exec keeps ignored signals and restores handled signals to their default action in ascending
 * signal order. When `transport` is provided, the lowest unblocked pending terminating signal
 * claims its fatal outcome immediately before any later signal cell is reset.
 */
export function resetImageSignalsWithStop(
  state: ControlCells,
  interrupt: ControlCells,
  transport?: SignalTransport,
): ExecSignalResetResult {
  let fatal = 0
  let stop = 0
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal)) continue
    const outcome = resetExecCell(state, signal, interrupt)
    if (outcome === SignalDispositionOutcome.FATAL && !fatal) {
      fatal = signal
      if (transport) claimExecResetOutcome(transport, signal)
    } else if (outcome === SignalDispositionOutcome.STOP && !stop) {
      stop = signal
    }
  }
  return { fatal, stop }
}
function claimExecResetOutcome(transport: SignalTransport, signal: number): void {
  const killed = controlLoad(transport.requestedSignal, 0) === Signal.SIGKILL
  const code = killed ? Signal.SIGKILL : signal
  const winner = claimOutcome(transport.outcome, { kind: ProcessExitKind.SIGNALED, code })
  if (winner.kind === ProcessExitKind.SIGNALED) publishWake(transport, winner.code)
}
/**
 * Forcefully claim a fatal signaled outcome on an unexited sibling execution row when its
 * logical process is terminated by a group signal, bypassing per-row signal masks/handlers.
 * Returns true if this row transitioned to a signaled outcome (or already needed a KILL wake).
 */
export function terminateSignal(transport: SignalTransport, signal: number): boolean {
  checkedSignalNumber(signal)
  const settled = readOutcome(transport.outcome)
  if (settled) {
    if (settled.kind === ProcessExitKind.SIGNALED && settled.code === Signal.SIGKILL)
      publishWake(transport, Signal.SIGKILL)
    return false
  }
  const killed = controlLoad(transport.requestedSignal, 0) === Signal.SIGKILL
  const code = killed ? Signal.SIGKILL : signal
  const winner = claimOutcome(transport.outcome, { kind: ProcessExitKind.SIGNALED, code })
  if (winner.kind !== ProcessExitKind.SIGNALED) return false
  publishWake(transport, winner.code)
  return true
}
/** 24-byte signal snapshot transferred from a fork child into owner turn C of `FORK_EXEC`. */
export interface ForkExecSignalInit {
  readonly signalMask: bigint
  readonly signalIgnore: bigint
  readonly signalPending: bigint
}

/**
 * Shared per-cell exec transition rule used by both same-PID `resetImageSignals` and owner
 * `initializeForkExecSignals`: `IGNORE` stays `IGNORE`, `HANDLE` resets to `DEFAULT`, blocked
 * state stays (except unblockable `SIGKILL`/`SIGSTOP`), blocked pending signals survive, and
 * unblocked pending signals survive only when `keepsPending` allows them (authorizing a fatal
 * claim via `claimsDefaultAction`).
 */
function execTransitionUpdatedCell(signal: number, cell: number): number {
  const prevDisposition = cell & DISPOSITION_MASK
  const newDisposition =
    prevDisposition === SignalDisposition.IGNORE && signal !== Signal.SIGKILL
      ? SignalDisposition.IGNORE
      : SignalDisposition.DEFAULT
  const unblockable = signal === Signal.SIGKILL || signal === Signal.SIGSTOP
  const blocked = !unblockable && (cell & SIGNAL_BLOCKED) !== 0 ? SIGNAL_BLOCKED : 0
  if ((cell & SIGNAL_PENDING) === 0) return newDisposition | blocked
  if (blocked !== 0) return newDisposition | blocked | SIGNAL_PENDING
  return keepsPending(signal, newDisposition) ? newDisposition | SIGNAL_PENDING : newDisposition
}

/** Copy parent dispositions and mask into a fresh fork-child signal table with empty pending bits. */
export function copyForkChildSignals(parentState: ControlCells, childState: ControlCells): void {
  const inherited = DISPOSITION_MASK | SIGNAL_BLOCKED
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal) || signal === Signal.SIGKILL) continue
    const cell = controlLoad(parentState, signal) & inherited
    if (cell !== 0) controlStore(childState, signal, cell)
  }
}

/** Snapshot a child's local signal cells into the 24-byte `FORK_EXEC` bitmask representation. */
export function snapshotForkExecSignals(state: ControlCells): ForkExecSignalInit {
  let mask = 0n
  let ignore = 0n
  let pending = 0n
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal) || signal === Signal.SIGKILL) continue
    const cell = controlLoad(state, signal)
    const bit = signalBit(signal)
    if (signal !== Signal.SIGSTOP && (cell & SIGNAL_BLOCKED) !== 0) mask |= bit
    if ((cell & DISPOSITION_MASK) === SignalDisposition.IGNORE) ignore |= bit
    if ((cell & SIGNAL_PENDING) !== 0) pending |= bit
  }
  return { signalMask: mask, signalIgnore: ignore, signalPending: pending }
}

/**
 * Initialize an unpublished phase-2 `FORK_EXEC` row's signal cells inside owner turn C using the
 * shared exec transition, `claimsDefaultAction`, and `claimsStopAction` rules. Consumes unblocked
 * pending terminating and stop defaults, returning the lowest fatal and stop signals (or `0`).
 */
export function initializeForkExecSignals(
  cells: ControlCells,
  init: ForkExecSignalInit,
): { readonly fatal: number; readonly stop: number } {
  let fatal = 0
  let stop = 0
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal) || signal === Signal.SIGKILL) continue
    const bit = signalBit(signal)
    const disp =
      (init.signalIgnore & bit) !== 0n ? SignalDisposition.IGNORE : SignalDisposition.DEFAULT
    const blocked = signal !== Signal.SIGSTOP && (init.signalMask & bit) !== 0n ? SIGNAL_BLOCKED : 0
    const pending = (init.signalPending & bit) !== 0n ? SIGNAL_PENDING : 0
    const updated = execTransitionUpdatedCell(signal, disp | blocked | pending)
    const isFatal = claimsDefaultAction(signal, updated)
    const isStop = !isFatal && claimsStopAction(signal, updated)
    const next = isFatal || isStop ? updated & ~SIGNAL_PENDING : updated
    if (next !== 0) controlStore(cells, signal, next)
    if (isFatal && fatal === 0) fatal = signal
    if (isStop && stop === 0) stop = signal
  }
  return { fatal, stop }
}

/** No predecessor can still claim. Reset handlers and reopen every fenced disposition. */
function resetExecCell(
  state: ControlCells,
  signal: number,
  interrupt: ControlCells,
): SignalDispositionOutcome {
  const { previous, fatal, stop } = updateCell(state, signal, (cell) =>
    (cell & DISPOSITION_MASK) === SignalDisposition.HANDLE
      ? execTransitionUpdatedCell(signal, cell)
      : cell & ~SIGNAL_CLAIM_FENCED,
  )
  if ((previous & DISPOSITION_MASK) === SignalDisposition.HANDLE)
    releaseHint(state, signal, interrupt)
  if (fatal) return SignalDispositionOutcome.FATAL
  return stop ? SignalDispositionOutcome.STOP : SignalDispositionOutcome.NONE
}

/** Publish one delivery through `updateCell`. A blocked signal stays pending whatever its
 * disposition, as on Linux, since the disposition may change before it is unblocked; an
 * unblocked ignored one is discarded. An unblocked terminating default is published and
 * consumed by the same CAS, which authorizes the caller's claim. SIGKILL is not a cell
 * delivery: it cannot be blocked, ignored or handled, and always claims. */
export function publishSignal(state: ControlCells, signal: number): PublishedSignalAction {
  checkedSignalNumber(signal)
  if (signal === Signal.SIGKILL) return SignalAction.DEFAULT
  if (signal === Signal.SIGSTOP) return SignalAction.STOP
  const { previous, fatal, stop } = updateCell(state, signal, (cell) => {
    const disposition = cell & DISPOSITION_MASK
    if (disposition > SignalDisposition.HANDLE)
      throw new ProcessError(ProcessErrno.INVAL, "invalid shared signal disposition")
    if (!(cell & SIGNAL_BLOCKED) && !keepsPending(signal, disposition)) return cell
    return cell | SIGNAL_PENDING
  })
  if (previous & SIGNAL_SEALED) return SignalAction.SEALED
  if (fatal) return SignalAction.DEFAULT
  if (stop) return SignalAction.STOP
  if (previous & SIGNAL_BLOCKED) return SignalAction.BLOCKED
  return (previous & DISPOSITION_MASK) === SignalDisposition.HANDLE
    ? SignalAction.HANDLED
    : SignalAction.IGNORE
}
/**
 * Publish one POSIX timer notification (`SIGNAL_TIMER_PENDING`) through `updateCell`.
 * Ignored and default-ignore dispositions take the rejection transition even when blocked
 * (`keepsPending` is false), matching POSIX/Linux `posix-timers.c`.
 */
export function publishTimerPendingBit(
  state: ControlCells,
  signal: number,
  interrupt?: ControlCells,
): PublishedSignalAction {
  checkedSignalNumber(signal)
  if (signal === Signal.SIGKILL) return SignalAction.DEFAULT
  if (signal === Signal.SIGSTOP) return SignalAction.STOP
  const { previous, next, fatal, stop } = updateCell(state, signal, (cell) => {
    const disposition = cell & DISPOSITION_MASK
    if (disposition > SignalDisposition.HANDLE)
      throw new ProcessError(ProcessErrno.INVAL, "invalid shared signal disposition")
    if (!keepsPending(signal, disposition)) return cell
    return cell | SIGNAL_TIMER_PENDING
  })
  if (previous & SIGNAL_SEALED) return SignalAction.SEALED
  if (fatal) return SignalAction.DEFAULT
  if (stop) return SignalAction.STOP
  if (!keepsPending(signal, previous & DISPOSITION_MASK)) return SignalAction.IGNORE
  if (previous & SIGNAL_BLOCKED) return SignalAction.BLOCKED
  if (isDeliverableCell(next) && interrupt) controlCas(interrupt, 0, 0, signal)
  return SignalAction.HANDLED
}
/** Clear before dispatch: removing a once handler must not reinterpret its delivered pending bit.
 * Keep the wake hint armed while another authoritative pending bit remains, including for WASI
 * waits that observe the interrupt word rather than the entire signal-state table. */
export function takeSignal(state: ControlCells, interrupt?: ControlCells): number {
  return takeSignalWithInfo(state, interrupt).signal
}
export interface ClaimedSignal {
  readonly signal: number
  readonly source: "standard" | "timer"
  readonly sigchldInfoWord: bigint
}
/**
 * Atomically dequeue the lowest deliverable handled signal and, for `SIGCHLD`, capture
 * `PROCESS_SIGCHLD_INFO` strictly after observing `SIGNAL_PENDING == 1` and strictly before
 * clearing `SIGNAL_PENDING` (guaranteeing tear-free immutability under ProcessOwner single-writer).
 * When only `SIGNAL_TIMER_PENDING` is set for `signal`, returns `source: "timer"` without clearing
 * the bit so ProcessOwner's serialized `CLAIM_TIMER_SIGNAL` can revalidate and dequeue it.
 */
export function takeSignalWithInfo(
  state: ControlCells,
  interrupt?: ControlCells,
  sigchldInfo?: BigInt64Array,
): ClaimedSignal {
  // Guests poll this between work steps. With no hint to clear and nothing pending, the full
  // path below changes nothing, so answer it with one unchecked pass over the cells.
  if ((!interrupt || controlLoad(interrupt, 0) === 0) && !mayHoldPendingSignal(state)) {
    return { signal: 0, source: "standard", sigchldInfoWord: 0n }
  }
  // A racing publisher must retain either its wake hint or its pending bit.
  if (interrupt) controlExchange(interrupt, 0, 0)
  const taken = takePendingSignalWithInfo(state, sigchldInfo)
  if (interrupt) rearmPendingSignal(state, interrupt)
  return taken
}
/** A handled delivery the image dequeues: pending (standard or timer) and not blocked. */
const DELIVERABLE_STATE_MASK =
  DISPOSITION_MASK | SIGNAL_BLOCKED | SIGNAL_SEALED | SIGNAL_CLAIM_FENCED
const TAGGED_DELIVERABLE_STATE_MASK = BigInt(DELIVERABLE_STATE_MASK)
const TAGGED_HANDLE = BigInt(SignalDisposition.HANDLE)
const TAGGED_ANY_PENDING = BigInt(SIGNAL_ANY_PENDING)
export function isDeliverableCell(cell: number): boolean {
  return (
    (cell & DELIVERABLE_STATE_MASK) === SignalDisposition.HANDLE &&
    (cell & SIGNAL_ANY_PENDING) !== 0
  )
}
/** The checked scans' predicate, without per-cell validity and identity decoding. Loads are
 * full-width atomics like every writer's CAS. Validity is checked again after the pass, so a
 * collection during it fails as the checked read would instead of reading as "none". */
function mayHoldPendingSignal(state: ControlCells): boolean {
  if (isInstance(state, TaggedCells)) return mayHoldTaggedPendingSignal(state)
  for (let signal = 1; signal <= 64; signal++)
    if (isDeliverableCell(atomicsLoad(state, signal))) return true
  return false
}
function mayHoldTaggedPendingSignal(state: TaggedCells): boolean {
  state.check()
  for (let signal = 1; signal <= 64; signal++) {
    const word = state.peek(signal)
    if (
      (word & TAGGED_DELIVERABLE_STATE_MASK) === TAGGED_HANDLE &&
      (word & TAGGED_ANY_PENDING) !== 0n
    )
      return true
  }
  state.check()
  return false
}
function deliverable(state: ControlCells, signal: number): boolean {
  return isDeliverableCell(controlLoad(state, signal))
}
function rearmPendingSignal(state: ControlCells, interrupt: ControlCells): void {
  for (let signal = 1; signal <= 64; signal++) {
    if (!deliverable(state, signal)) continue
    controlCas(interrupt, 0, 0, signal)
    break
  }
}
function takePendingSignalWithInfo(
  state: ControlCells,
  sigchldInfo?: BigInt64Array,
): ClaimedSignal {
  for (let signal = 1; signal <= 64; signal++) {
    if (signal === Signal.SIGKILL || !signalCell(signal)) continue
    const claimed = clearPendingSignalWithInfo(
      state,
      signal,
      signal === Signal.SIGCHLD ? sigchldInfo : undefined,
    )
    if (claimed !== undefined) return { signal, ...claimed }
  }
  return { signal: 0, source: "standard", sigchldInfoWord: 0n }
}
function clearPendingSignalWithInfo(
  state: ControlCells,
  signal: number,
  sigchldInfo?: BigInt64Array,
): { readonly source: "standard" | "timer"; readonly sigchldInfoWord: bigint } | undefined {
  for (;;) {
    const previous = controlLoad(state, signal)
    if (!isDeliverableCell(previous)) return undefined
    if ((previous & SIGNAL_PENDING) !== 0) {
      // Acquire of `previous` above observed SIGNAL_PENDING == 1; PROCESS_SIGCHLD_INFO is immutable
      // until our CAS clears SIGNAL_PENDING below.
      const infoWord = sigchldInfo ? atomicsLoad(sigchldInfo, 0) : 0n
      if (controlCas(state, signal, previous, previous & ~SIGNAL_PENDING) === previous) {
        return { source: "standard", sigchldInfoWord: infoWord }
      }
      continue
    }
    if ((previous & SIGNAL_TIMER_PENDING) !== 0) {
      return { source: "timer", sigchldInfoWord: 0n }
    }
  }
}

export interface SignalTransport {
  readonly signalState: ControlCells
  readonly interrupt: ControlCells
  readonly requestedSignal: ControlCells
  readonly outcome: OutcomeWord
  /** Optional per-lane non-recycled park word (e.g. `NET_WORD_PARK`) woken on signal delivery. */
  readonly park?: Int32Array
  /** Per-row job-stop word (0 = running; else `(sig & 0x7f) | (token << 7)`). */
  readonly jobStop?: ControlCells
  /** Per-row job-stop quiescence ack (0 = running; token = parked; -1 = native futex). */
  readonly jobStopAck?: ControlCells
  /** Optional 1-word tear-free `PROCESS_SIGCHLD_INFO` view (directory-backed processes). */
  readonly sigchldInfo?: BigInt64Array
  /** The row's process arbiter (`proc/arbiter.ts`); directory-backed processes only. */
  readonly arbiter?: ControlCells
}

/** Advance and wake a per-lane Int32 park word (no-op if undefined). */
export function wakeParkWord(park: Int32Array | undefined): void {
  if (!park) return
  atomicsAdd(park, 0, 1)
  atomicsNotify(park, 0)
}

/**
 * Per-image signal view splitting physical cancellation and shared wake words from local
 * signal readiness and child-mode terminal landing triggers.
 */
export interface SignalView {
  readonly physicalOutcome: OutcomeWord
  readonly physicalInterrupt: ControlCells
  signals: SignalTransport
  spawnDiagnostic: string
  onTerminalSignal?: (signal: number) => number
}

/** Byte size of the naturally aligned worker-private non-shared child `SignalTransport`. */
export const LOCAL_SIGNAL_TRANSPORT_BYTES = 276

/**
 * Allocate a worker-private 276-byte non-shared `SignalTransport` for Phase 1 fork child mode:
 * `outcome` at `0..7`, `signalState` at `8..267`, `interrupt` at `268..271`, `requestedSignal` at
 * `272..275`. Consumes zero SharedArrayBuffer quota or Safari reservation budget.
 */
export function createLocalSignalTransport(): SignalTransport {
  const buffer = new ArrayBufferConstructor(LOCAL_SIGNAL_TRANSPORT_BYTES)
  return {
    outcome: new BigInt64ArrayConstructor(buffer, 0, 1),
    signalState: new Int32ArrayConstructor(buffer, 8, SIGNAL_STATE_WORDS),
    interrupt: new Int32ArrayConstructor(buffer, 268, 1),
    requestedSignal: new Int32ArrayConstructor(buffer, 272, 1),
  }
}
export interface SignalRequestResult {
  readonly action: Exclude<SignalAction, typeof SignalAction.SEALED>
  readonly outcome: ProcessExit | null
}
// Preserve KILL across writers, including publication racing an already consumed wake hint.
function publishWord(word: ControlCells, signal: number): number {
  for (;;) {
    const previous = controlLoad(word, 0)
    if (previous === Signal.SIGKILL) return previous
    if (controlCas(word, 0, previous, signal) === previous) return signal
  }
}
function publishWake(transport: SignalTransport, signal: number, localSignal = false): void {
  let delivered = publishWord(transport.requestedSignal, signal)
  if (controlLoad(transport.requestedSignal, 0) === Signal.SIGKILL) delivered = Signal.SIGKILL
  delivered = publishWord(transport.interrupt, delivered)
  if (controlLoad(transport.requestedSignal, 0) === Signal.SIGKILL) delivered = Signal.SIGKILL
  if (delivered === Signal.SIGKILL) {
    claimOutcome(
      transport.outcome,
      { kind: ProcessExitKind.SIGNALED, code: Signal.SIGKILL },
      undefined,
      undefined,
      localSignal,
    )
    publishWord(transport.requestedSignal, Signal.SIGKILL)
    publishWord(transport.interrupt, Signal.SIGKILL)
  }
  if (transport.jobStop) notifyIfShared(transport.jobStop)
  notifyIfShared(transport.interrupt)
  wakeParkWord(transport.park)
}
function notifyIfShared(cell: ControlCells): void {
  const buffer = isInstance(cell, TaggedCells) ? cell.buffer : typedArrayBuffer(cell)
  if (isSharedArrayBuffer(buffer)) controlNotify(cell, 0)
}
let standaloneStopToken = 1
function nextStandaloneStopToken(): number {
  const token = standaloneStopToken
  standaloneStopToken = (standaloneStopToken % 0x1ffffff) + 1
  return token
}
/** Standalone/direct job-stop & SIGCONT delivery for non-owner transports (`Supervisor` / unit tests). */
function requestStandaloneJobControl(
  transport: SignalTransport,
  signal: number,
  localSignal: boolean,
): SignalRequestResult {
  if (signal === Signal.SIGCONT) {
    for (let i = 0; i < STOP_SIGNALS.length; i++) {
      clearSignalPendingBit(transport.signalState, STOP_SIGNALS[i]!, transport.interrupt)
    }
    const action = publishSignal(transport.signalState, Signal.SIGCONT)
    if (action === SignalAction.SEALED)
      return { action: SignalAction.SETTLED, outcome: readOutcome(transport.outcome) }
    const wasStopped =
      transport.jobStop !== undefined && (controlLoad(transport.jobStop, 0) & 0x7f) !== 0
    if (wasStopped && transport.jobStop) {
      controlStore(transport.jobStop, 0, 0)
      publishWaitContEvent(transport.outcome)
      controlNotify(transport.jobStop, 0)
      controlNotify(transport.interrupt, 0)
      wakeParkWord(transport.park)
    } else {
      clearWaitStopEvent(transport.outcome)
    }
    if (action === SignalAction.HANDLED) {
      publishWake(transport, Signal.SIGCONT, localSignal)
      reconcileHandledWake(transport, Signal.SIGCONT)
      return { action: SignalAction.HANDLED, outcome: readOutcome(transport.outcome) }
    }
    return {
      action: wasStopped ? SignalAction.CONTINUE : action,
      outcome: readOutcome(transport.outcome),
    }
  }
  clearSignalPendingBit(transport.signalState, Signal.SIGCONT, transport.interrupt)
  const action = publishSignal(transport.signalState, signal)
  if (action === SignalAction.SEALED)
    return { action: SignalAction.SETTLED, outcome: readOutcome(transport.outcome) }
  if (action === SignalAction.IGNORE || action === SignalAction.BLOCKED) {
    return { action, outcome: readOutcome(transport.outcome) }
  }
  if (action === SignalAction.HANDLED) {
    publishWake(transport, signal, localSignal)
    reconcileHandledWake(transport, signal)
    return { action: SignalAction.HANDLED, outcome: readOutcome(transport.outcome) }
  }
  if (transport.jobStop && (controlLoad(transport.jobStop, 0) & 0x7f) === 0) {
    controlStore(transport.jobStop, 0, encodeJobStop(signal, nextStandaloneStopToken()))
    publishWaitStopEvent(transport.outcome, signal)
    controlNotify(transport.jobStop, 0)
    controlNotify(transport.interrupt, 0)
    wakeParkWord(transport.park)
  }
  return { action: SignalAction.STOP, outcome: readOutcome(transport.outcome) }
}
function reconcileHandledWake(transport: SignalTransport, signal: number): void {
  if (deliverable(transport.signalState, signal)) return
  // Registration can discard the pending bit before this publisher reaches its wake.
  // Clear only our hint, then preserve re-registration and any terminal publication.
  controlCas(transport.interrupt, 0, signal, 0)
  rearmPendingSignal(transport.signalState, transport.interrupt)
  const winner = readOutcome(transport.outcome)
  if (winner?.kind === ProcessExitKind.SIGNALED) publishWake(transport, winner.code)
}
/** One authoritative delivery, usable before supervisor activation. No callbacks or teardown.
 * Publish all job members before observing outcomes to avoid reentrant sibling exits/spawns.
 */
export function requestSignal(
  transport: SignalTransport,
  signal: number,
  localSignal = false,
): SignalRequestResult {
  checkedSignalNumber(signal)
  const settled = readOutcome(transport.outcome)
  if (settled) {
    if (settled.kind === ProcessExitKind.SIGNALED && settled.code === Signal.SIGKILL)
      publishWake(transport, Signal.SIGKILL, localSignal)
    return { action: SignalAction.SETTLED, outcome: settled }
  }
  if (controlLoad(transport.requestedSignal, 0) === Signal.SIGKILL) signal = Signal.SIGKILL
  if (isJobControlSignal(signal)) return requestStandaloneJobControl(transport, signal, localSignal)
  const action = publishSignal(transport.signalState, signal)
  if (action === SignalAction.SEALED)
    return { action: SignalAction.SETTLED, outcome: readOutcome(transport.outcome) }
  // A blocked signal stays pending with no wake and no outcome until its image unblocks it.
  if (action === SignalAction.IGNORE || action === SignalAction.BLOCKED)
    return { action, outcome: readOutcome(transport.outcome) }
  if (action === SignalAction.DEFAULT) {
    const outcome = claimOutcome(
      transport.outcome,
      { kind: ProcessExitKind.SIGNALED, code: signal },
      undefined,
      undefined,
      localSignal,
    )
    if (outcome.kind !== ProcessExitKind.SIGNALED || outcome.code !== signal)
      return { action: SignalAction.SETTLED, outcome }
  }
  publishWake(transport, signal, localSignal)
  if (action === SignalAction.HANDLED) reconcileHandledWake(transport, signal)
  return { action, outcome: readOutcome(transport.outcome) }
}

/**
 * Whether the whole process is being killed: a `SIGKILL` request or a signal's outcome. Every
 * thread of the process observes it, unlike a catchable signal, which only its main thread takes.
 */
export function processKillPending(transport: SignalTransport): boolean {
  return (
    controlLoad(transport.requestedSignal, 0) === Signal.SIGKILL ||
    readOutcome(transport.outcome)?.kind === ProcessExitKind.SIGNALED
  )
}

/** Nonconsuming readiness: interrupt is only a wake hint and may outlive a delivery. */
export function signalPending(transport: SignalTransport): boolean {
  if (processKillPending(transport)) return true
  for (let signal = 1; signal <= 64; signal++)
    if (deliverable(transport.signalState, signal)) return true
  return false
}

/**
 * Which pending signals an image observes, fixed when its front-end and transports are built.
 * Only a process's main image claims catchable signals.
 */
export const SignalClaim = objectFreeze({
  /** The process's main image: a pending catchable signal interrupts its waits with `EINTR`. */
  MAIN: "main",
  /**
   * Another image of the process, which takes no catchable signal: only process-wide work (a
   * kill, a stop and its continue, an exec's quiesce) ends or parks its waits, and a pending
   * catchable signal stays for the main image.
   */
  PROCESS_WIDE: "process-wide",
} as const)
export type SignalClaim = (typeof SignalClaim)[keyof typeof SignalClaim]

/** Whether `claim`'s image has pending work that interrupts a wait: `signalPending` for the main image. */
export function claimedSignalPending(claim: SignalClaim, transport: SignalTransport): boolean {
  if (claim === SignalClaim.MAIN) return signalPending(transport)
  return processKillPending(transport)
}
