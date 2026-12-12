import { EINTR, ENOSYS } from "../../core/control/errno.js"
import {
  RAW_SIGINFO_BYTES,
  RuntimeSigmaskFlags,
  RuntimeSignalFlags,
  RuntimeSignalMode,
  SIGSET_BYTES,
  SignalDispatchKind,
} from "../../core/control/signal-restart.js"
import { type ControlCells, controlLoad, controlWait } from "../control.js"
import { unpackSigchldInfo } from "../directory/admission.js"
import {
  dataViewGetBigUint64,
  dataViewSetBigUint64,
  dataViewSetInt32,
  dataViewSetUint32,
  ErrorConstructor,
  isInstance,
  objectFreeze,
} from "../intrinsics.ts"
import { readOutcome, waitStatus } from "../outcome.js"
import type { SignalDispatcher } from "./signal-dispatcher.js"
import {
  applySignalDisposition,
  blockedPendingSignals,
  changeSignalMask,
  checkedSignalNumber,
  clearTimerPendingBit,
  defaultSignalTerminates,
  fixedSignalMask,
  isCatchableSignal,
  isJobControlSignal,
  isLocalSignalScopeFor,
  JOB_CONTROL_SIGNALS_MASK,
  requestSignal,
  setSignalDisposition,
  signalDisposition,
  signalMask,
  SignalMaskHow,
  SignalClaim,
  signalPending,
  stopsByDefault,
  takeSignalWithInfo,
  type SignalTransport,
  type SignalView,
  SignalAction,
  SignalDispositionOutcome,
} from "../signals.js"
import { SI_TIMER, type ClaimedTimerSignal } from "../owner/timer-codec.js"
import { ProcessExitKind, ProcessErrno, ProcessError, Signal } from "../types.js"

export { RuntimeSignalMode }

const SIGNAL_IMPORT_NAMES = objectFreeze([
  "interrupted",
  "signal",
  "default_signal",
  "signal_mask",
  "signal_pending",
  "claim_signal",
  "sigsuspend",
] as const)

export type SignalImportName = (typeof SIGNAL_IMPORT_NAMES)[number]

const SI_USER = 0

export interface SignalHandlerBackend {
  readonly dispatcher?: SignalDispatcher
  assertNotLanding(): void
  hasPendingLanding(): boolean
  checkActive(): void
  checkFatal(): void
  parkIfStopped?(): void
  interrupted(): number
  signal(signal: number, mode: number): number
  defaultSignal(signal: number): number
  signalMask(how: number, setPtr: number, oldPtr: number): number
  signalPending(ptr: number): number
  claimSignal(infoPtr: number): number
  sigsuspend(maskPtr: number, maskLen: number): number
}

/** Write the 24-byte `waffle_raw_siginfo` record consumed by libc's `__waffle_signal_dispatch`. */
function writeRawSiginfo(
  view: DataView,
  code = SI_USER,
  pid = 0,
  status = 0,
  valLo = 0,
  valHi = 0,
  overrun = 0,
): void {
  dataViewSetInt32(view, 0, code | 0, true)
  dataViewSetInt32(view, 4, pid | 0, true)
  dataViewSetInt32(view, 8, status | 0, true)
  dataViewSetUint32(view, 12, valLo >>> 0, true)
  dataViewSetUint32(view, 16, valHi >>> 0, true)
  dataViewSetInt32(view, 20, overrun | 0, true)
}

/** Validate and split `runtime_proc.signal(signal, mode)` into `(baseMode, chldFlags)`. */
function parseSignalMode(
  signal: number,
  mode: number,
): { readonly baseMode: number; readonly chldFlags: number } | undefined {
  if (!Number.isInteger(mode)) return undefined
  if (mode === RuntimeSignalMode.QUERY) {
    return { baseMode: RuntimeSignalMode.QUERY, chldFlags: 0 }
  }
  const chldFlags = mode & RuntimeSignalFlags.CHLD_MASK
  const baseMode = mode & ~RuntimeSignalFlags.CHLD_MASK
  if (baseMode < RuntimeSignalMode.DEFAULT || baseMode > RuntimeSignalMode.RAISE) {
    return undefined
  }
  if (chldFlags !== 0 && (signal !== Signal.SIGCHLD || baseMode === RuntimeSignalMode.RAISE)) {
    return undefined
  }
  if (
    (signal === Signal.SIGKILL || signal === Signal.SIGSTOP) &&
    baseMode !== RuntimeSignalMode.RAISE
  ) {
    return undefined
  }
  return { baseMode, chldFlags }
}

interface SigsuspendWaitContext {
  readonly signalView: SignalView
  readonly waitWord: ControlCells
  readonly dispatcher?: SignalDispatcher
  readonly wait?: (milliseconds: number, word: ControlCells, expected: number) => void
  readonly checkFatal: () => void
  readonly parkIfStopped?: () => void
  readonly hasPendingLanding: () => boolean
}

/**
 * Block until a handled signal runs (or a raw no-dispatcher guest observes a pending signal).
 * Never restores the previous mask on Wasm exception (`longjmp`/`siglongjmp`) unwind.
 */
function runSigsuspendWait(ctx: SigsuspendWaitContext): void {
  for (;;) {
    const sequence = controlLoad(ctx.waitWord, 0)
    ctx.checkFatal()
    ctx.parkIfStopped?.()
    ctx.checkFatal()
    if (ctx.hasPendingLanding()) return
    if (signalPending(ctx.signalView.signals)) {
      if (!ctx.dispatcher) return
      if (ctx.dispatcher.isInCriticalSection) return
      const outcome = ctx.dispatcher.dispatchPendingSignals()
      if (outcome.kind !== SignalDispatchKind.dispatched || outcome.handlersRun > 0) {
        return
      }
      if (ctx.hasPendingLanding()) return
      continue
    }
    if (ctx.wait) ctx.wait(Infinity, ctx.waitWord, sequence)
    else controlWait(ctx.waitWord, 0, sequence)
  }
}

export function isSignalImportName(name: string): name is SignalImportName {
  for (let i = 0; i < SIGNAL_IMPORT_NAMES.length; i++) {
    if (SIGNAL_IMPORT_NAMES[i] === name) return true
  }
  return false
}

interface ManagedSignalService {
  kill(pid: number, signal: number): void
  defaultSignal(pid: number, signal: number): void
  signalDisposition?(pid: number, signal: number, mode: number): number
  signalMask?(pid: number, how: number, set?: bigint): bigint
  claimTimerSignal?(pid: number, signo: number): ClaimedTimerSignal | null
}

export interface ManagedSignalBackendOptions {
  readonly service: ManagedSignalService
  readonly pid: number
  readonly signalView: SignalView
  readonly signals: SignalTransport
  readonly dispatcher?: SignalDispatcher
  readonly park?: Int32Array
  readonly wake?: Int32Array
  readonly wait?: (milliseconds: number, word: ControlCells, expected: number) => void
  /**
   * Which pending signals the image takes. An image other than its process's main image takes no
   * catchable signal: it blocks every one, raises none, and cannot claim or wait for one.
   */
  readonly signalClaim?: SignalClaim
  readonly inChildMode: () => boolean
  readonly hasPendingLanding: () => boolean
  readonly assertNotLanding: () => void
  readonly checkActive: () => void
  readonly checkFatal: () => void
  readonly parkIfStopped?: () => void
  readonly afterJobControlAction: () => void
  readonly notifyLocalWake: () => void
  readonly view: (ptr: number, length: number) => DataView
  readonly runResult: (operation: () => number) => number
  readonly exitWasi: (status: number) => never
  readonly exitSignal: (signal: number) => never
}

/**
 * `signal_mask` for an own-memory member or its thread: the mask always blocks every catchable
 * signal, so blocking more changes nothing and unblocking any is `EINVAL`.
 */
function memberMask(baseHow: number, set: bigint | undefined, old?: DataView): number {
  const mask = fixedSignalMask(baseHow, set)
  if (old) dataViewSetBigUint64(old, 0, mask, true)
  return 0
}

/**
 * `signal_mask` for a shared secondary: the owner keeps the thread's own mask. The process mask,
 * which the main image owns and delivery reads, never changes, so nothing is dispatched here.
 */
function threadOwnMask(
  host: ManagedSignalBackendOptions,
  baseHow: number,
  set: bigint | undefined,
  old?: DataView,
): number {
  if (!host.service.signalMask)
    throw new ProcessError(ProcessErrno.NOTSUP, "a thread's signal mask needs its process owner")
  let previous: bigint
  try {
    previous = host.service.signalMask(host.pid, baseHow, set)
  } catch (error) {
    host.checkFatal()
    throw error
  }
  if (old) dataViewSetBigUint64(old, 0, previous, true)
  return 0
}

function applyManagedMaskSet(
  host: ManagedSignalBackendOptions,
  baseHow: number,
  set: bigint | undefined,
  oldPtr: number,
  oldView: DataView | undefined,
  defaultSignal: (sig: number) => number,
): { readonly result: number; readonly previous: bigint } {
  const state = host.signalView.signals.signalState
  if (
    !host.inChildMode() &&
    set !== undefined &&
    host.service.signalMask &&
    (baseHow === SignalMaskHow.SETMASK ||
      baseHow === SignalMaskHow.UNBLOCK ||
      (set & JOB_CONTROL_SIGNALS_MASK) !== 0n)
  ) {
    let previous: bigint
    try {
      previous = host.service.signalMask(host.pid, baseHow, set)
    } catch (error) {
      host.checkFatal()
      throw error
    }
    if (oldPtr !== 0) dataViewSetBigUint64(host.view(oldPtr, SIGSET_BYTES), 0, previous, true)
    host.afterJobControlAction()
    return { result: 0, previous }
  }
  const change =
    set === undefined
      ? { previous: signalMask(state), fatal: 0, stop: 0 }
      : changeSignalMask(state, baseHow, set, host.signalView.signals.interrupt)
  if (oldView) dataViewSetBigUint64(oldView, 0, change.previous, true)
  if (change.fatal) return { result: defaultSignal(change.fatal), previous: change.previous }
  if (!host.inChildMode() && change.stop) {
    requestSignal(host.signalView.signals, change.stop, false)
    host.notifyLocalWake()
    host.afterJobControlAction()
  }
  return { result: 0, previous: change.previous }
}

/**
 * Managed `SignalHandlerBackend` used by `ProcessABI` and attached to `standalone-proc-imports.ts`
 * once `req.runtimeProcess` binds in a Worker.
 */
export function createManagedSignalBackend(
  host: ManagedSignalBackendOptions,
): SignalHandlerBackend {
  const dispatchIfDeliverable = (): void => {
    if (!host.hasPendingLanding()) host.dispatcher?.dispatchPendingSignals()
  }
  const member = host.signalClaim === SignalClaim.MEMBER
  const processWide = (host.signalClaim ?? SignalClaim.MAIN) !== SignalClaim.MAIN

  const defaultSignal = (signal: number): number => {
    checkedSignalNumber(signal)
    if (host.signalView.onTerminalSignal !== undefined) {
      host.checkFatal()
      if (stopsByDefault(signal)) return -ProcessErrno.NOTSUP
      if (signal !== Signal.SIGKILL && !defaultSignalTerminates(signal)) return 0
      return host.signalView.onTerminalSignal(signal)
    }
    let winner = readOutcome(host.signalView.signals.outcome)
    const killed = controlLoad(host.signalView.signals.requestedSignal, 0) === Signal.SIGKILL
    if (!winner && !killed && !defaultSignalTerminates(signal)) {
      if (stopsByDefault(signal)) {
        host.service.defaultSignal(host.pid, signal)
        host.afterJobControlAction()
      }
      return 0
    }
    if (!winner || winner.kind === ProcessExitKind.SIGNALED) {
      host.service.defaultSignal(host.pid, winner?.code ?? (killed ? Signal.SIGKILL : signal))
      winner = readOutcome(host.signalView.signals.outcome)
    }
    if (!winner)
      throw new ErrorConstructor("default signal action did not publish a terminal outcome")
    if (winner.kind !== ProcessExitKind.SIGNALED) host.exitWasi(waitStatus(winner))
    host.exitSignal(winner.code)
  }

  const jobControlSignal = (signal: number, baseMode: number): number => {
    if (baseMode === RuntimeSignalMode.RAISE) {
      if (host.service.signalDisposition) {
        host.service.kill(host.pid, signal)
      } else {
        requestSignal(host.signals, signal, isLocalSignalScopeFor(host.service, host.pid))
        host.notifyLocalWake()
      }
      host.afterJobControlAction()
      dispatchIfDeliverable()
      return 0
    }
    if (host.service.signalDisposition) {
      try {
        host.service.signalDisposition(host.pid, signal, baseMode)
      } catch (error) {
        host.checkFatal()
        throw error
      }
      host.afterJobControlAction()
      return 0
    }
    const outcome = applySignalDisposition(
      host.signals.signalState,
      signal,
      baseMode,
      host.signals.interrupt,
    )
    if (outcome === SignalDispositionOutcome.FATAL) return defaultSignal(signal)
    if (outcome === SignalDispositionOutcome.STOP) {
      requestSignal(host.signals, signal, false)
      host.notifyLocalWake()
      host.afterJobControlAction()
    }
    return 0
  }

  const claimNextSignal = ():
    | {
        readonly signal: number
        readonly source: "standard"
        readonly sigchldInfoWord: bigint
      }
    | {
        readonly signal: number
        readonly source: "timer"
        readonly timer: ClaimedTimerSignal
      }
    | null => {
    for (let attempts = 0; attempts < 64; attempts++) {
      const claimed = takeSignalWithInfo(
        host.signalView.signals.signalState,
        host.signalView.signals.interrupt,
        host.signalView.signals.sigchldInfo,
      )
      host.checkFatal()
      if (claimed.signal === 0) return null
      if (claimed.source === "standard") {
        return {
          signal: claimed.signal,
          source: "standard",
          sigchldInfoWord: claimed.sigchldInfoWord,
        }
      }
      const timer = host.inChildMode()
        ? null
        : (host.service.claimTimerSignal?.(host.pid, claimed.signal) ?? null)
      host.checkFatal()
      if (timer) return { signal: claimed.signal, source: "timer", timer }
      if (!host.service.claimTimerSignal || host.inChildMode()) {
        clearTimerPendingBit(
          host.signalView.signals.signalState,
          claimed.signal,
          host.signalView.signals.interrupt,
        )
      }
    }
    return null
  }

  const interrupted = (): number => {
    host.parkIfStopped?.()
    host.checkFatal()
    if (processWide) return 0
    const claimed = claimNextSignal()
    host.checkFatal()
    return claimed ? claimed.signal : 0
  }

  /**
   * Only a shared-memory thread forwards raised job-control signals to its process.
   * An own-memory member discards every directed catchable signal.
   */
  const raiseProcessWide = (sig: number): number => {
    if (member || !isJobControlSignal(sig)) return 0
    host.service.kill(host.pid, sig)
    host.afterJobControlAction()
    return 0
  }

  const signal = (sig: number, mode: number): number =>
    host.runResult(() => {
      checkedSignalNumber(sig)
      const parsed = parseSignalMode(sig, mode)
      if (!parsed) return -ProcessErrno.INVAL
      if (member && parsed.baseMode !== RuntimeSignalMode.RAISE) {
        if (parsed.baseMode !== RuntimeSignalMode.QUERY) return -ProcessErrno.INVAL
        return host.service.signalDisposition?.(host.pid, sig, parsed.baseMode) ?? -ENOSYS
      }
      if (parsed.baseMode === RuntimeSignalMode.QUERY) {
        return signalDisposition(host.signalView.signals.signalState, sig)
      }
      if (processWide && parsed.baseMode === RuntimeSignalMode.RAISE && isCatchableSignal(sig))
        return raiseProcessWide(sig)
      if (!host.inChildMode() && isJobControlSignal(sig)) {
        return jobControlSignal(sig, parsed.baseMode)
      }
      if (
        host.inChildMode() &&
        parsed.baseMode === RuntimeSignalMode.RAISE &&
        sig === Signal.SIGSTOP
      ) {
        return -ProcessErrno.NOTSUP
      }
      if (parsed.baseMode === RuntimeSignalMode.RAISE) {
        if (!host.inChildMode() && sig === Signal.SIGCHLD && host.service.signalDisposition) {
          host.service.kill(host.pid, sig)
          host.afterJobControlAction()
          dispatchIfDeliverable()
          return 0
        }
        const localScope =
          host.signalView.onTerminalSignal === undefined &&
          isLocalSignalScopeFor(host.service, host.pid)
        const result = requestSignal(host.signalView.signals, sig, localScope)
        if (
          result.action === SignalAction.DEFAULT &&
          result.outcome?.kind === ProcessExitKind.SIGNALED
        ) {
          return defaultSignal(result.outcome.code)
        }
        dispatchIfDeliverable()
        return 0
      }
      if (!host.inChildMode() && host.service.signalDisposition) {
        try {
          host.service.signalDisposition(host.pid, sig, parsed.baseMode | parsed.chldFlags)
        } catch (error) {
          host.checkFatal()
          throw error
        }
        host.afterJobControlAction()
        return 0
      }
      if (
        setSignalDisposition(
          host.signalView.signals.signalState,
          sig,
          parsed.baseMode,
          host.signalView.signals.interrupt,
        )
      ) {
        return defaultSignal(sig)
      }
      return 0
    })

  const signalMaskImport = (how: number, setPtr: number, oldPtr: number): number =>
    host.runResult(() => {
      host.checkFatal()
      const noDispatch = (how & RuntimeSigmaskFlags.NO_DISPATCH) !== 0
      const baseHow = how & ~RuntimeSigmaskFlags.NO_DISPATCH
      if (
        setPtr !== 0 &&
        (!Number.isInteger(how) ||
          (baseHow !== SignalMaskHow.BLOCK &&
            baseHow !== SignalMaskHow.UNBLOCK &&
            baseHow !== SignalMaskHow.SETMASK))
      ) {
        return -ProcessErrno.INVAL
      }
      // Validate both guest spans before mutating the signal mask.
      const old = oldPtr === 0 ? undefined : host.view(oldPtr, SIGSET_BYTES)
      const set =
        setPtr === 0 ? undefined : dataViewGetBigUint64(host.view(setPtr, SIGSET_BYTES), 0, true)
      if (member) return memberMask(baseHow, set, old)
      if (processWide) return threadOwnMask(host, baseHow, set, old)
      const { result } = applyManagedMaskSet(host, baseHow, set, oldPtr, old, defaultSignal)
      if (result !== 0) return result
      if (set !== undefined && !noDispatch) dispatchIfDeliverable()
      return 0
    })

  const claimSignal = (infoPtr: number): number =>
    host.runResult(() => {
      if (processWide) return -ProcessErrno.INVAL
      // Validate output span before consuming any signal.
      host.view(infoPtr, RAW_SIGINFO_BYTES)
      host.parkIfStopped?.()
      host.checkFatal()
      if (host.hasPendingLanding()) return 0
      const claimed = claimNextSignal()
      if (!claimed) return 0
      if (claimed.source === "timer") {
        writeRawSiginfo(
          host.view(infoPtr, RAW_SIGINFO_BYTES),
          SI_TIMER,
          claimed.timer.timerId,
          0,
          claimed.timer.sivalLo,
          claimed.timer.sivalHi,
          claimed.timer.overrun,
        )
        return claimed.signal
      }
      if (claimed.signal === Signal.SIGCHLD) {
        const info = unpackSigchldInfo(claimed.sigchldInfoWord)
        writeRawSiginfo(host.view(infoPtr, RAW_SIGINFO_BYTES), info.code, info.pid, info.status)
      } else {
        writeRawSiginfo(host.view(infoPtr, RAW_SIGINFO_BYTES))
      }
      return claimed.signal
    })

  const sigsuspend = (maskPtr: number, maskLen: number): number =>
    host.runResult(() => {
      if (processWide) return -ProcessErrno.INVAL
      const len = maskLen >>> 0
      if (len !== 0 && len !== SIGSET_BYTES) return -ProcessErrno.INVAL
      host.checkFatal()
      const tempMask =
        len === SIGSET_BYTES
          ? dataViewGetBigUint64(host.view(maskPtr, SIGSET_BYTES), 0, true)
          : undefined
      let oldMask: bigint | undefined
      if (tempMask !== undefined) {
        const swap = applyManagedMaskSet(
          host,
          SignalMaskHow.SETMASK,
          tempMask,
          0,
          undefined,
          defaultSignal,
        )
        if (swap.result !== 0) return swap.result
        oldMask = swap.previous
      }
      const waitWord = host.park ?? host.wake ?? host.signalView.physicalInterrupt
      runSigsuspendWait({
        signalView: host.signalView,
        waitWord,
        dispatcher: host.dispatcher,
        wait: host.wait,
        checkFatal: host.checkFatal,
        parkIfStopped: host.parkIfStopped,
        hasPendingLanding: host.hasPendingLanding,
      })
      if (host.hasPendingLanding()) return 1
      // Normal return only: Wasm exception unwind (longjmp/siglongjmp) skips mask restoration.
      if (oldMask !== undefined) {
        const restored = applyManagedMaskSet(
          host,
          SignalMaskHow.SETMASK,
          oldMask,
          0,
          undefined,
          defaultSignal,
        )
        if (restored.result !== 0) return restored.result
        dispatchIfDeliverable()
        if (host.hasPendingLanding()) return 1
      }
      return -EINTR
    })

  return {
    dispatcher: host.dispatcher,
    assertNotLanding: host.assertNotLanding,
    hasPendingLanding: host.hasPendingLanding,
    checkActive: host.checkActive,
    checkFatal: host.checkFatal,
    parkIfStopped: host.parkIfStopped,
    interrupted,
    signal,
    defaultSignal: (sig) => host.runResult(() => defaultSignal(sig)),
    signalMask: signalMaskImport,
    signalPending: (ptr) =>
      host.runResult(() => {
        dataViewSetBigUint64(
          host.view(ptr, SIGSET_BYTES),
          0,
          member ? 0n : blockedPendingSignals(host.signalView.signals.signalState),
          true,
        )
        return 0
      }),
    claimSignal,
    sigsuspend,
  }
}

/**
 * `runtime_proc.signal(SIGABRT, ABORT)`: the process ends by `SIGABRT` through its arbiter, as
 * `abort()` must, whatever handler, mask or disposition is installed. Returns only on refusal.
 */
function abortProcess(backend: SignalHandlerBackend, signal: number): number {
  if (signal !== Signal.SIGABRT) return -ProcessErrno.INVAL
  let result: number
  try {
    result = backend.defaultSignal(Signal.SIGABRT)
  } catch (error) {
    if (isInstance(error, ProcessError)) return -error.errno
    throw error
  }
  // The published outcome unwinds the guest here; it never resumes after `abort()`.
  backend.checkActive()
  return result
}

/**
 * Canonical `runtime_proc` signal import factory shared by standalone Workers (`standalone-proc-imports.ts`)
 * and `ProcessABI` (`proc/abi.ts`).
 */
export function createSignalHandlers(
  getBackend: () => SignalHandlerBackend,
): Readonly<Record<SignalImportName, (...args: number[]) => number>> {
  const handleSignalZero = (backend: SignalHandlerBackend, mode: number): number => {
    if (mode === RuntimeSignalMode.CRITICAL_ENTER) {
      backend.assertNotLanding()
      backend.checkActive()
      backend.dispatcher?.enterCritical()
      return 0
    }
    if (mode === RuntimeSignalMode.CRITICAL_EXIT) {
      backend.assertNotLanding()
      backend.checkActive()
      backend.dispatcher?.exitCritical()
      return 0
    }
    if (mode === RuntimeSignalMode.CRITICAL_EXIT_DISPATCH) {
      backend.assertNotLanding()
      backend.checkActive()
      const restart = backend.dispatcher?.exitCriticalAndDispatch() ?? 0
      backend.checkActive()
      return restart
    }
    if (mode === RuntimeSignalMode.CHECK_FATAL) {
      if (backend.hasPendingLanding()) {
        backend.checkFatal()
        return 1
      }
      backend.parkIfStopped?.()
      backend.checkFatal()
      return 0
    }
    if (mode === RuntimeSignalMode.DEFAULT) {
      backend.assertNotLanding()
      backend.checkActive()
      const result = backend.interrupted()
      backend.checkActive()
      return result
    }
    backend.assertNotLanding()
    backend.checkActive()
    return -ProcessErrno.INVAL
  }

  return objectFreeze({
    interrupted: () => {
      const backend = getBackend()
      backend.assertNotLanding()
      backend.checkActive()
      const result = backend.interrupted()
      backend.checkActive()
      return result
    },
    signal: (signal?: number, mode?: number) => {
      const backend = getBackend()
      const sig = signal!
      const rawMode = mode!
      if (sig === 0) return handleSignalZero(backend, rawMode)
      backend.assertNotLanding()
      backend.checkActive()
      if (rawMode === RuntimeSignalMode.ABORT) return abortProcess(backend, sig)
      const result = backend.signal(sig, rawMode)
      backend.checkActive()
      return result
    },
    default_signal: (signal?: number) => {
      const backend = getBackend()
      backend.assertNotLanding()
      backend.checkActive()
      try {
        const result = backend.defaultSignal(signal!)
        backend.checkActive()
        return result
      } catch (error) {
        if (isInstance(error, ProcessError)) return -error.errno
        throw error
      }
    },
    signal_mask: (how?: number, setPtr?: number, oldPtr?: number) => {
      const backend = getBackend()
      backend.assertNotLanding()
      backend.checkActive()
      const result = backend.signalMask(how!, setPtr!, oldPtr!)
      backend.checkActive()
      return result
    },
    signal_pending: (ptr?: number) => {
      const backend = getBackend()
      backend.assertNotLanding()
      backend.checkActive()
      const result = backend.signalPending(ptr!)
      backend.checkActive()
      return result
    },
    claim_signal: (infoPtr?: number) => {
      const backend = getBackend()
      backend.assertNotLanding()
      backend.checkActive()
      const result = backend.claimSignal(infoPtr!)
      backend.checkActive()
      return result
    },
    sigsuspend: (maskPtr?: number, maskLen?: number) => {
      const backend = getBackend()
      backend.assertNotLanding()
      backend.checkActive()
      const result = backend.sigsuspend(maskPtr!, maskLen!)
      backend.checkActive()
      return result
    },
  })
}
