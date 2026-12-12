import { expect, test } from "bun:test"
import { DescriptorTable } from "../core/descriptors.js"
import { ProcessABI } from "../proc/abi.js"
import { ProcessErrno, ProcessError, Signal } from "../proc/types.js"
import { TestVfs } from "./vfs-test-fs.js"
import { TaggedCells, controlLoad } from "../proc/control.js"
import { outcomeWord, readOutcome } from "../proc/outcome.js"
import { RuntimeSignalMode } from "../proc/abi/signal-handlers.js"
import {
  CATCHABLE_SIGNALS_MASK,
  SignalClaim,
  SIGNAL_BLOCKED,
  SIGNAL_PENDING,
  SignalDisposition,
  SignalMaskHow,
  blockedPendingSignals,
  changeSignalMask,
  createSignalState,
  initializeSpawnSignals,
  publishSignal,
  requestSignal,
  resetImageSignalsWithStop,
  setSignalDisposition,
  signalMask,
  signalPending,
  takeSignal,
  type SignalTransport,
} from "../proc/signals.js"

const { BLOCK, UNBLOCK, SETMASK } = SignalMaskHow
const { DEFAULT, IGNORE, HANDLE } = SignalDisposition
const set = (...signals: number[]) =>
  signals.reduce((bits, signal) => bits | (1n << BigInt(signal - 1)), 0n)

/** Cells that run one step of the other side just before the next CAS on a chosen cell, that
 * is, between that writer's load and its CAS. */
class SteppedCells extends TaggedCells {
  private pending?: { readonly cell: number; readonly step: () => void }
  constructor() {
    // Every cell carries this incarnation's identity tag over a zero value.
    super(new BigInt64Array(new SharedArrayBuffer(65 * 8)).fill(1n << 32n), 1)
  }
  private runPending(index: number): void {
    const pending = this.pending
    if (pending?.cell !== index) return
    this.pending = undefined
    pending.step()
  }
  override compareExchange(index: number, expected: number, replacement: number): number {
    this.runPending(index)
    return super.compareExchange(index, expected, replacement)
  }
  override compareExchangeCommitted(index: number, expected: number, replacement: number): boolean {
    this.runPending(index)
    return super.compareExchangeCommitted(index, expected, replacement)
  }
  /** Run `step` before the next CAS on `cell` made inside `run`, and require that it ran. */
  interleave<T>(cell: number, step: () => void, run: () => T): T {
    this.pending = { cell, step }
    const result = run()
    expect(this.pending).toBeUndefined()
    return result
  }
  /** From inside a step: run `step` before the writer's following CAS on `cell` too. */
  next(cell: number, step: () => void): void {
    this.pending = { cell, step }
  }
}

function transport(): SignalTransport & { readonly signalState: SteppedCells } {
  return {
    signalState: new SteppedCells(),
    interrupt: new Int32Array(new SharedArrayBuffer(4)),
    requestedSignal: new Int32Array(new SharedArrayBuffer(4)),
    outcome: outcomeWord(),
  }
}

test("a blocked default SIGINT stays pending without an outcome and acts on unblock", () => {
  const signals = transport()
  const state = signals.signalState
  expect(changeSignalMask(state, BLOCK, set(2)).previous).toBe(0n)
  expect(requestSignal(signals, 2)).toEqual({ action: "blocked", outcome: null })
  expect(controlLoad(state, 2)).toBe(DEFAULT | SIGNAL_PENDING | SIGNAL_BLOCKED)
  expect(controlLoad(signals.interrupt, 0)).toBe(0)
  expect(blockedPendingSignals(state)).toBe(set(2))
  // A repeated delivery coalesces into the same pending bit.
  expect(requestSignal(signals, 2).action).toBe("blocked")
  const change = changeSignalMask(state, UNBLOCK, set(2))
  expect(change).toEqual({ previous: set(2), fatal: 2 })
  // The claiming CAS consumed the delivery: it authorizes one claim only.
  expect(controlLoad(state, 2)).toBe(DEFAULT)
  expect(changeSignalMask(state, UNBLOCK, set(2)).fatal).toBe(0)
})

test("a blocked handled signal is invisible to dequeue and waits until unblocked", () => {
  const signals = transport()
  const state = signals.signalState
  setSignalDisposition(state, 10, HANDLE, signals.interrupt)
  changeSignalMask(state, BLOCK, set(10), signals.interrupt)
  expect(requestSignal(signals, 10).action).toBe("blocked")
  expect(takeSignal(state, signals.interrupt)).toBe(0)
  expect(signalPending(signals)).toBe(false)
  expect(controlLoad(signals.interrupt, 0)).toBe(0)
  expect(changeSignalMask(state, UNBLOCK, set(10), signals.interrupt).fatal).toBe(0)
  // Unblocking re-arms the wake hint, so the image dequeues before sigprocmask returns.
  expect(controlLoad(signals.interrupt, 0)).toBe(10)
  expect(signalPending(signals)).toBe(true)
  expect(takeSignal(state, signals.interrupt)).toBe(10)
  expect(takeSignal(state, signals.interrupt)).toBe(0)
})

test("disposition changes keep or discard a blocked pending delivery", () => {
  const state = createSignalState()
  changeSignalMask(state, SETMASK, set(2, 15, 17))
  for (const signal of [2, 15, 17]) setSignalDisposition(state, signal, HANDLE)
  for (const signal of [2, 15, 17]) expect(publishSignal(state, signal)).toBe("blocked")
  // HANDLE to a terminating default, and back, keeps the delivery and claims nothing.
  expect(setSignalDisposition(state, 2, DEFAULT)).toBe(false)
  expect(controlLoad(state, 2)).toBe(DEFAULT | SIGNAL_PENDING | SIGNAL_BLOCKED)
  expect(setSignalDisposition(state, 2, HANDLE)).toBe(false)
  expect(controlLoad(state, 2)).toBe(HANDLE | SIGNAL_PENDING | SIGNAL_BLOCKED)
  // SIG_IGN discards it even though it is blocked.
  expect(setSignalDisposition(state, 15, IGNORE)).toBe(false)
  expect(controlLoad(state, 15)).toBe(IGNORE | SIGNAL_BLOCKED)
  // SIG_DFL for a signal whose default ignores it discards it too.
  expect(setSignalDisposition(state, 17, DEFAULT)).toBe(false)
  expect(controlLoad(state, 17)).toBe(DEFAULT | SIGNAL_BLOCKED)
  expect(blockedPendingSignals(state)).toBe(set(2))
  expect(changeSignalMask(state, SETMASK, 0n)).toEqual({ previous: set(2, 15, 17), fatal: 0 })
  expect(takeSignal(state)).toBe(2)
})

test("unblocking discards a delivery the disposition ignores", () => {
  const state = createSignalState()
  changeSignalMask(state, BLOCK, set(1, 17))
  setSignalDisposition(state, 1, IGNORE)
  // Blocked signals stay pending whatever their disposition, as on Linux.
  expect(publishSignal(state, 1)).toBe("blocked")
  expect(publishSignal(state, 17)).toBe("blocked")
  expect(blockedPendingSignals(state)).toBe(set(1, 17))
  expect(changeSignalMask(state, UNBLOCK, set(1, 17)).fatal).toBe(0)
  expect(controlLoad(state, 1)).toBe(IGNORE)
  expect(controlLoad(state, 17)).toBe(DEFAULT)
  // Unblocked, the same signals are discarded at publication.
  expect(publishSignal(state, 1)).toBe("ignore")
  expect(publishSignal(state, 17)).toBe("ignore")
})

test("SIGKILL and SIGSTOP cannot be blocked and the mask operations follow sigprocmask", () => {
  const state = createSignalState()
  const all = (1n << 64n) - 1n
  expect(changeSignalMask(state, SETMASK, all).previous).toBe(0n)
  // Masking them is a silent no-op; bits 32 and 33 name no signal.
  const expected = all & ~set(9, 19) & ~(3n << 31n)
  expect(signalMask(state)).toBe(expected)
  expect(publishSignal(state, 9)).toBe("default")
  expect(changeSignalMask(state, UNBLOCK, set(2, 64)).previous).toBe(expected)
  expect(signalMask(state)).toBe(expected & ~set(2, 64))
  expect(changeSignalMask(state, BLOCK, set(64)).previous).toBe(expected & ~set(2, 64))
  expect(signalMask(state)).toBe(expected & ~set(2))
  expect(changeSignalMask(state, SETMASK, set(3)).previous).toBe(expected & ~set(2))
  expect(signalMask(state)).toBe(set(3))
  expect(() => changeSignalMask(state, 3, 0n)).toThrow("invalid signal mask operation")
  expect(signalMask(state)).toBe(set(3))
})

test("a stale classification cannot claim: discard then unblock claims nothing", () => {
  const signals = transport()
  const state = signals.signalState
  changeSignalMask(state, BLOCK, set(2))
  // The publisher loads a blocked default SIGINT. Before its CAS, the image discards any
  // delivery with SIG_IGN and unblocks. The publisher's CAS fails, and it reclassifies.
  const result = state.interleave(
    2,
    () => {
      setSignalDisposition(state, 2, IGNORE)
      expect(changeSignalMask(state, UNBLOCK, set(2)).fatal).toBe(0)
    },
    () => requestSignal(signals, 2),
  )
  expect(result).toEqual({ action: "ignore", outcome: null })
  expect(readOutcome(signals.outcome)).toBeNull()
  expect(controlLoad(state, 2)).toBe(IGNORE)
})

test("a published delivery discarded before unblocking never claims", () => {
  const signals = transport()
  const state = signals.signalState
  changeSignalMask(state, BLOCK, set(2))
  expect(requestSignal(signals, 2).action).toBe("blocked")
  setSignalDisposition(state, 2, IGNORE)
  setSignalDisposition(state, 2, DEFAULT)
  expect(changeSignalMask(state, UNBLOCK, set(2)).fatal).toBe(0)
  expect(readOutcome(signals.outcome)).toBeNull()
})

test("a publisher retrying across discard, restore and re-block sees the current delivery", () => {
  const signals = transport()
  const state = signals.signalState
  changeSignalMask(state, BLOCK, set(2))
  const first = state.interleave(
    2,
    () => {
      // The image discards with SIG_IGN, restores SIG_DFL and keeps SIGINT blocked; a second
      // publisher's delivery is now the current one.
      setSignalDisposition(state, 2, IGNORE)
      setSignalDisposition(state, 2, DEFAULT)
      expect(publishSignal(state, 2)).toBe("blocked")
    },
    () => requestSignal(signals, 2),
  )
  expect(first.action).toBe("blocked")
  expect(readOutcome(signals.outcome)).toBeNull()
  expect(changeSignalMask(state, UNBLOCK, set(2)).fatal).toBe(2)
})

test("a default-fatal publication claims only through its own CAS", () => {
  // The unblock lands between the publisher's load and CAS, and a re-block lands before its
  // retry CAS. The retry that would claim fails, and the delivery stays pending and blocked.
  const reblocked = transport()
  const state = reblocked.signalState
  changeSignalMask(state, BLOCK, set(15))
  const published = state.interleave(
    15,
    () => {
      expect(changeSignalMask(state, UNBLOCK, set(15)).fatal).toBe(0)
      state.next(15, () => expect(changeSignalMask(state, BLOCK, set(15)).fatal).toBe(0))
    },
    () => requestSignal(reblocked, 15),
  )
  expect(published).toEqual({ action: "blocked", outcome: null })
  expect(controlLoad(state, 15)).toBe(DEFAULT | SIGNAL_PENDING | SIGNAL_BLOCKED)
  expect(changeSignalMask(state, UNBLOCK, set(15)).fatal).toBe(15)
  expect(changeSignalMask(state, UNBLOCK, set(15)).fatal).toBe(0)

  // Without the re-block, the retry's CAS claims and consumes the delivery.
  const unblocked = transport()
  changeSignalMask(unblocked.signalState, BLOCK, set(15))
  const claimed = unblocked.signalState.interleave(
    15,
    () => expect(changeSignalMask(unblocked.signalState, UNBLOCK, set(15)).fatal).toBe(0),
    () => requestSignal(unblocked, 15),
  )
  expect(claimed.action).toBe("default")
  expect(readOutcome(unblocked.outcome)).toMatchObject({ kind: "signaled", code: 15 })
  expect(controlLoad(unblocked.signalState, 15)).toBe(DEFAULT)
})

test("the unblock's retry claims a publication that lands between its load and CAS", () => {
  const late = transport()
  changeSignalMask(late.signalState, BLOCK, set(15))
  const change = late.signalState.interleave(
    15,
    () => expect(requestSignal(late, 15).action).toBe("blocked"),
    () => changeSignalMask(late.signalState, UNBLOCK, set(15)),
  )
  expect(change.fatal).toBe(15)
  expect(readOutcome(late.outcome)).toBeNull()
  expect(controlLoad(late.signalState, 15)).toBe(DEFAULT)
})

test("a publisher held before its claiming CAS claims nothing once the cell changes", () => {
  // The publisher loads an unblocked default SIGTERM, which it would claim.
  const ignored = transport()
  const ignoredResult = ignored.signalState.interleave(
    15,
    () => setSignalDisposition(ignored.signalState, 15, IGNORE),
    () => requestSignal(ignored, 15),
  )
  expect(ignoredResult).toEqual({ action: "ignore", outcome: null })
  expect(controlLoad(ignored.signalState, 15)).toBe(IGNORE)

  const handled = transport()
  const handledResult = handled.signalState.interleave(
    15,
    () => setSignalDisposition(handled.signalState, 15, HANDLE, handled.interrupt),
    () => requestSignal(handled, 15),
  )
  expect(handledResult).toEqual({ action: "handled", outcome: null })
  expect(takeSignal(handled.signalState, handled.interrupt)).toBe(15)

  const blocked = transport()
  const blockedResult = blocked.signalState.interleave(
    15,
    () => changeSignalMask(blocked.signalState, BLOCK, set(15)),
    () => requestSignal(blocked, 15),
  )
  expect(blockedResult).toEqual({ action: "blocked", outcome: null })
  expect(controlLoad(blocked.signalState, 15)).toBe(DEFAULT | SIGNAL_PENDING | SIGNAL_BLOCKED)
  expect(changeSignalMask(blocked.signalState, UNBLOCK, set(15)).fatal).toBe(15)
  expect(changeSignalMask(blocked.signalState, UNBLOCK, set(15)).fatal).toBe(0)

  for (const { outcome } of [ignored, handled, blocked]) expect(readOutcome(outcome)).toBeNull()
})

test("exec keeps a handled blocked pending signal pending and blocked, with no claim", () => {
  const signals = transport()
  const state = signals.signalState
  setSignalDisposition(state, 10, HANDLE, signals.interrupt)
  changeSignalMask(state, BLOCK, set(10), signals.interrupt)
  expect(requestSignal(signals, 10).action).toBe("blocked")
  expect(resetImageSignalsWithStop(state, signals.interrupt).fatal).toBe(0)
  expect(controlLoad(state, 10)).toBe(DEFAULT | SIGNAL_PENDING | SIGNAL_BLOCKED)
  expect(changeSignalMask(state, UNBLOCK, set(10)).fatal).toBe(10)
})

test("exec keeps a blocked default SIGINT pending, and unblocking it later claims", () => {
  const signals = transport()
  const state = signals.signalState
  changeSignalMask(state, BLOCK, set(2))
  expect(requestSignal(signals, 2).action).toBe("blocked")
  expect(resetImageSignalsWithStop(state, signals.interrupt).fatal).toBe(0)
  expect(controlLoad(state, 2)).toBe(DEFAULT | SIGNAL_PENDING | SIGNAL_BLOCKED)
  expect(changeSignalMask(state, UNBLOCK, set(2)).fatal).toBe(2)
})

test("exec keeps a blocked SIGCHLD pending, and unblocking it later discards it", () => {
  const signals = transport()
  const state = signals.signalState
  setSignalDisposition(state, 17, HANDLE, signals.interrupt)
  changeSignalMask(state, BLOCK, set(17), signals.interrupt)
  expect(requestSignal(signals, 17).action).toBe("blocked")
  expect(resetImageSignalsWithStop(state, signals.interrupt).fatal).toBe(0)
  expect(controlLoad(state, 17)).toBe(DEFAULT | SIGNAL_PENDING | SIGNAL_BLOCKED)
  expect(blockedPendingSignals(state)).toBe(set(17))
  expect(changeSignalMask(state, UNBLOCK, set(17)).fatal).toBe(0)
  expect(controlLoad(state, 17)).toBe(DEFAULT)
  expect(readOutcome(signals.outcome)).toBeNull()
})

test("exec of an unblocked handled pending terminating signal claims at once", () => {
  const signals = transport()
  const state = signals.signalState
  setSignalDisposition(state, 15, HANDLE, signals.interrupt)
  expect(requestSignal(signals, 15).action).toBe("handled")
  expect(resetImageSignalsWithStop(state, signals.interrupt).fatal).toBe(15)
  expect(controlLoad(state, 15)).toBe(DEFAULT)
})

test("a spawned child inherits the parent's mask with default dispositions", () => {
  const parent = createSignalState()
  changeSignalMask(parent, SETMASK, set(2, 3))
  setSignalDisposition(parent, 15, IGNORE)
  const child = createSignalState()
  initializeSpawnSignals(child, signalMask(parent))
  expect(signalMask(child)).toBe(set(2, 3))
  expect(controlLoad(child, 2)).toBe(DEFAULT | SIGNAL_BLOCKED)
  expect(controlLoad(child, 15)).toBe(DEFAULT)
})

function processABI(
  signalClaim: SignalClaim = SignalClaim.MAIN,
  kill?: (pid: number, signal: number) => void,
  ownerMask?: (pid: number, how: number, set?: bigint) => bigint,
) {
  const signals = transport()
  const memory = new WebAssembly.Memory({ initial: 1 })
  const descriptors = new DescriptorTable()
  const unused = (): never => {
    throw new Error("unexpected service operation")
  }
  const abi = new ProcessABI({
    processIdentity: { pid: 1, parentPid: 0 },
    memory,
    descriptors,
    fs: new TestVfs(),
    pid: 1,
    signals,
    signalClaim,
    service: {
      cwd: unused,
      startStatus: unused,
      waitJob: unused,
      jobEmpty: unused,
      jobCleanupReady: unused,
      wait: unused,
      waitid: unused,
      childExited: unused,
      kill: kill ?? unused,
      killJob: unused,
      jobOf: unused,
      defaultSignal: unused,
      ...(ownerMask ? { signalMask: ownerMask } : {}),
    },
  })
  return { abi, signals, words: new BigUint64Array(memory.buffer), descriptors }
}

test("runtime_proc.signal mode 5 reads the kernel disposition", () => {
  const f = processABI()
  try {
    expect(f.abi.imports.signal!(15, 5)).toBe(DEFAULT)
    setSignalDisposition(f.signals.signalState, 15, IGNORE)
    setSignalDisposition(f.signals.signalState, 10, HANDLE, f.signals.interrupt)
    expect(f.abi.imports.signal!(15, 5)).toBe(IGNORE)
    expect(f.abi.imports.signal!(10, 5)).toBe(HANDLE)
    expect(f.abi.imports.signal!(9, 5)).toBe(DEFAULT)
    expect(f.abi.imports.signal!(32, 5)).toBe(-28)
    expect(f.abi.imports.signal!(65, 5)).toBe(-28)
    // Reading changes nothing.
    expect(controlLoad(f.signals.signalState, 15)).toBe(IGNORE)
  } finally {
    f.descriptors.dispose()
  }
})

test("a member always blocks catchable signals and cannot write the leader mask", () => {
  const member = processABI(SignalClaim.MEMBER)
  const leader = processABI()
  try {
    member.words[1] = set(2)
    expect(member.abi.imports.signal_mask!(BLOCK, 8, 16)).toBe(0)
    expect(member.abi.imports.signal_mask!(BLOCK, 0, 16)).toBe(0)
    expect(member.words[2]).toBe(CATCHABLE_SIGNALS_MASK)
    expect(member.abi.imports.signal_mask!(UNBLOCK, 8, 16)).toBe(EINVAL)
    expect(signalMask(member.signals.signalState)).toBe(0n)
    leader.words[1] = set(2)
    expect(leader.abi.imports.signal_mask!(BLOCK, 8, 16)).toBe(0)
    expect(leader.words[2]).toBe(0n)
    expect(signalMask(leader.signals.signalState)).toBe(set(2))
  } finally {
    member.descriptors.dispose()
    leader.descriptors.dispose()
  }
})

// A thread other than its process's main image takes no catchable signal (SignalClaim.PROCESS_WIDE).
const SIGUSR1 = 10
const SIGKILL = 9
const EINVAL = -28
const MASK_IN = 8
const MASK_OUT = 16
const SIGINFO_OUT = 64

// A thread image keeps its own mask in the process owner: the image sends every operation there,
// including a read, and never touches the process's cells, which its main image owns.
test("a thread image's mask operations all go to its owner and leave the process mask", () => {
  const SIGPIPE = 13
  const NO_DISPATCH = 0x100
  const calls: (readonly [number, number, bigint | undefined])[] = []
  let own = set(SIGPIPE)
  const thread = processABI(SignalClaim.PROCESS_WIDE, undefined, (pid, how, value) => {
    calls.push([pid, how, value])
    const previous = own
    if (value !== undefined) own = value
    return previous
  })
  try {
    const mask = (how: number, value?: bigint) => {
      if (value !== undefined) thread.words[MASK_IN / 8] = value
      return thread.abi.imports.signal_mask!(how, value === undefined ? 0 : MASK_IN, MASK_OUT)
    }
    expect(mask(BLOCK)).toBe(0)
    expect(thread.words[MASK_OUT / 8]).toBe(set(SIGPIPE))
    expect(mask(SETMASK, 0n)).toBe(0)
    expect(thread.words[MASK_OUT / 8]).toBe(set(SIGPIPE))
    expect(mask(UNBLOCK | NO_DISPATCH, set(SIGUSR1))).toBe(0)
    expect(mask(BLOCK, set(SIGUSR1, SIGKILL))).toBe(0)
    expect(calls).toEqual([
      [1, BLOCK, undefined],
      [1, SETMASK, 0n],
      [1, UNBLOCK, set(SIGUSR1)],
      [1, BLOCK, set(SIGUSR1, SIGKILL)],
    ])
    // An unknown `how` with a set fails before the owner hears of it.
    expect(mask(SETMASK + 5, set(SIGUSR1))).toBe(EINVAL)
    expect(calls.length).toBe(4)
    // The process's own mask, which its main image owns, never changes.
    expect(signalMask(thread.signals.signalState)).toBe(0n)
  } finally {
    thread.descriptors.dispose()
  }
})

test("a thread image returns the owner's refusal of a mask change", () => {
  const thread = processABI(SignalClaim.PROCESS_WIDE, undefined, () => {
    throw new ProcessError(ProcessErrno.SRCH, "image is no longer current")
  })
  try {
    thread.words[MASK_IN / 8] = set(SIGUSR1)
    expect(thread.abi.imports.signal_mask!(BLOCK, MASK_IN, MASK_OUT)).toBe(-ProcessErrno.SRCH)
    expect(thread.words[MASK_OUT / 8]).toBe(0n)
  } finally {
    thread.descriptors.dispose()
  }
})

test.each([SignalClaim.PROCESS_WIDE, SignalClaim.MEMBER])(
  "%s raises, claims and waits for no catchable signal",
  (claim) => {
    const thread = processABI(claim)
    const main = processABI()
    try {
      for (const f of [thread, main])
        setSignalDisposition(f.signals.signalState, SIGUSR1, HANDLE, f.signals.interrupt)
      expect(thread.abi.imports.signal!(SIGUSR1, RuntimeSignalMode.RAISE)).toBe(0)
      expect(controlLoad(thread.signals.signalState, SIGUSR1) & SIGNAL_PENDING).toBe(0)
      // A signal sent to the process stays pending for its main image.
      for (const f of [thread, main]) requestSignal(f.signals, SIGUSR1)
      expect(thread.abi.imports.interrupted!()).toBe(0)
      expect(thread.abi.imports.claim_signal!(SIGINFO_OUT)).toBe(EINVAL)
      expect(thread.abi.imports.sigsuspend!(0, 0)).toBe(EINVAL)
      expect(signalPending(thread.signals)).toBe(true)
      expect(main.abi.imports.interrupted!()).toBe(SIGUSR1)
    } finally {
      thread.descriptors.dispose()
      main.descriptors.dispose()
    }
  },
)

test("a thread image sends a raised job-control signal to its whole process", () => {
  const sent: number[][] = []
  const thread = processABI(SignalClaim.PROCESS_WIDE, (pid, signal) => {
    sent.push([pid, signal])
  })
  try {
    // A stop signal stops the whole process, as it stops a thread group; SIGCONT continues it.
    const jobControl: number[] = [Signal.SIGTSTP, Signal.SIGTTIN, Signal.SIGTTOU, Signal.SIGCONT]
    for (const signal of jobControl)
      expect(thread.abi.imports.signal!(signal, RuntimeSignalMode.RAISE)).toBe(0)
    expect(thread.abi.imports.signal!(SIGUSR1, RuntimeSignalMode.RAISE)).toBe(0)
    expect(sent).toEqual(jobControl.map((signal) => [1, signal]))
    for (const signal of jobControl.concat(SIGUSR1))
      expect(controlLoad(thread.signals.signalState, signal) & SIGNAL_PENDING).toBe(0)
  } finally {
    thread.descriptors.dispose()
  }
})
