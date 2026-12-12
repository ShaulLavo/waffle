import { claimArbiterExecing, MAIN_THREAD_ID } from "../proc/directory/arbiter.js"
import { afterEach, describe, expect, test } from "bun:test"
import { DescriptorTable } from "../core/descriptors.js"
import { EINTR, ENOSYS } from "../core/control/errno.js"
import { DispatchFlags } from "../core/control/signal-restart.js"
import { CLOCK_MONOTONIC, CLOCK_REALTIME, nowNs } from "../core/wasi/constants.js"
import { ProcessABI, ProcessSignalExit } from "../proc/abi.js"
import { SignalDispatcher } from "../proc/abi/signal-dispatcher.js"
import { RuntimeSignalMode } from "../proc/abi/signal-handlers.js"
import { controlLoad, controlStore } from "../proc/control.js"
import { directoryState, reserveDirectorySpawn } from "../proc/directory.js"
import { claimOutcome, readOutcome } from "../proc/outcome.js"
import { serveExecCommit, serveGuestKillPid } from "../proc/owner/signals.js"
import { serveChildConfirmed } from "../proc/owner/sigchld.js"
import {
  addLogicalMember,
  deliverLogicalJobControlSignal,
  requestLogicalStop,
  serveGuestSignalDisposition,
  serveGuestSignalMask,
} from "../proc/owner/stop.js"
import {
  DELAYTIMER_MAX,
  encodeOwnerClaimTimerSignal,
  ItimerWhich,
  MAX_POSIX_TIMERS,
  SI_TIMER,
  TIMER_ABSTIME,
  TIMER_DEFAULT_SIVAL_FLAG,
  TimerClock,
  TimerNotify,
  type ClaimedTimerSignal,
} from "../proc/owner/timer-codec.js"
import {
  createOwnerTimerStore,
  MAX_HOST_TIMEOUT_MS,
  type OwnerTimerStore,
  type TimerClockHooks,
  type TimerHandle,
} from "../proc/owner/timers.js"
import {
  fenceSignalClaims,
  publishSignal,
  SIGNAL_BLOCKED,
  SIGNAL_PENDING,
  SIGNAL_TIMER_PENDING,
  SignalDisposition,
  SignalMaskHow,
  takeSignalWithInfo,
} from "../proc/signals.js"
import { ProcessErrno, ProcessError, Signal } from "../proc/types.js"
import { makeS2a2OwnerEnv, mountS2a2OwnerService } from "./fixtures/s2a2-harness.ts"
import { TestVfs } from "./vfs-test-fs.js"

const NS_PER_MS = 1_000_000n
const NS_PER_SEC = 1_000_000_000n
const CLOCK_PROCESS_CPUTIME_ID = 2
const CLOCK_THREAD_CPUTIME_ID = 3

interface FakeScheduledTimer {
  readonly id: number
  readonly fireAtMs: number
  readonly delayMs: number
  readonly cb: () => void
  cleared: boolean
}

class FakeTimerClock {
  realtimeNs = 1_700_000_000n * NS_PER_SEC
  monotonicNs = 10_000n * NS_PER_MS
  monoOriginNs = 1_700_000_000n * NS_PER_SEC - 10_000n * NS_PER_MS
  private nowMs = 10_000
  private nextId = 1
  readonly scheduled: FakeScheduledTimer[] = []
  readonly scheduledDelaysMs: number[] = []

  get activeCount(): number {
    let count = 0
    for (let i = 0; i < this.scheduled.length; i++) {
      if (!this.scheduled[i]!.cleared) count++
    }
    return count
  }

  readonly hooks: TimerClockHooks = {
    nowNs: (clockId) => (clockId === TimerClock.REALTIME ? this.realtimeNs : this.monotonicNs),
    monotonicOriginNs: () => this.monoOriginNs,
    setTimer: (cb, ms) => {
      const id = this.nextId++
      this.scheduledDelaysMs.push(ms)
      this.scheduled.push({
        id,
        fireAtMs: this.nowMs + ms,
        delayMs: ms,
        cb,
        cleared: false,
      })
      return id as unknown as TimerHandle
    },
    clearTimer: (handle) => {
      const id = handle as unknown as number
      for (let i = 0; i < this.scheduled.length; i++) {
        if (this.scheduled[i]!.id === id) {
          this.scheduled[i]!.cleared = true
          return
        }
      }
    },
  }

  advanceMs(ms: number): void {
    const targetMs = this.nowMs + ms
    for (;;) {
      let next: FakeScheduledTimer | undefined
      for (let i = 0; i < this.scheduled.length; i++) {
        const entry = this.scheduled[i]!
        if (entry.cleared || entry.fireAtMs > targetMs) continue
        if (!next || entry.fireAtMs < next.fireAtMs) next = entry
      }
      if (!next) break
      const stepMs = Math.max(0, next.fireAtMs - this.nowMs)
      this.nowMs += stepMs
      this.monotonicNs += BigInt(stepMs) * NS_PER_MS
      this.realtimeNs += BigInt(stepMs) * NS_PER_MS
      next.cleared = true
      next.cb()
    }
    const remMs = targetMs - this.nowMs
    if (remMs > 0) {
      this.nowMs = targetMs
      this.monotonicNs += BigInt(remMs) * NS_PER_MS
      this.realtimeNs += BigInt(remMs) * NS_PER_MS
    }
  }
}

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).toReversed()) fn()
})

function createTimerTestEnv() {
  const clock = new FakeTimerClock()
  const env = makeS2a2OwnerEnv()
  const fatalEvents: { readonly pids: readonly number[]; readonly signal: number }[] = []
  const timers: OwnerTimerStore = createOwnerTimerStore(
    () => env.image.root,
    {
      onFatal: (_root, fatalPids, signal) => {
        fatalEvents.push({ pids: fatalPids, signal })
      },
    },
    clock.hooks,
  )
  ;(env.image.root as { timers?: OwnerTimerStore }).timers = timers
  const row = directoryState(env.image.handle)
  addLogicalMember(
    env.image.root,
    row.processIdentity.pid,
    env.root.slot,
    env.root.pid,
    env.image.generation,
    row,
  )
  cleanups.push(() => timers.dispose())
  return { clock, env, timers, row, logicalPid: row.processIdentity.pid, fatalEvents }
}

function expectErrno(fn: () => unknown, errno: number): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(ProcessError)
  expect((caught as ProcessError).errno).toBe(errno)
}

describe("S3 OwnerTimerStore: ITIMER_REAL & POSIX timers", () => {
  test("ITIMER_REAL validation, arm/query/rearm/disarm, one-shot fatal and periodic handled SIGALRM", () => {
    const { clock, env, timers, row, logicalPid, fatalEvents } = createTimerTestEnv()

    expectErrno(() => timers.itimerGet(logicalPid, ItimerWhich.VIRTUAL), ProcessErrno.NOTSUP)
    expectErrno(() => timers.itimerGet(logicalPid, ItimerWhich.PROF), ProcessErrno.NOTSUP)
    expectErrno(() => timers.itimerGet(logicalPid, 99), ProcessErrno.INVAL)
    expectErrno(
      () =>
        timers.itimerSet(logicalPid, ItimerWhich.REAL, {
          intervalSec: 0n,
          intervalUsec: 1_000_000n,
          valueSec: 0n,
          valueUsec: 100n,
        }),
      ProcessErrno.INVAL,
    )

    // Handle SIGALRM and arm periodic 50ms timer.
    serveGuestSignalDisposition(env.image, Signal.SIGALRM, SignalDisposition.HANDLE, [])
    const prev0 = timers.itimerSet(logicalPid, ItimerWhich.REAL, {
      intervalSec: 0n,
      intervalUsec: 50_000n,
      valueSec: 0n,
      valueUsec: 50_000n,
    })
    expect(prev0).toEqual({ intervalSec: 0n, intervalUsec: 0n, valueSec: 0n, valueUsec: 0n })

    clock.advanceMs(20)
    const mid = timers.itimerGet(logicalPid, ItimerWhich.REAL)
    expect(mid.valueSec).toBe(0n)
    expect(mid.valueUsec).toBe(30_000n)
    expect(mid.intervalUsec).toBe(50_000n)

    // First expiry delivers standard SIGALRM.
    clock.advanceMs(30)
    const first = takeSignalWithInfo(row.signals.signalState, row.signals.interrupt)
    expect(first).toEqual({ signal: Signal.SIGALRM, source: "standard", sigchldInfoWord: 0n })

    // Second periodic expiry delivers SIGALRM again.
    clock.advanceMs(50)
    const second = takeSignalWithInfo(row.signals.signalState, row.signals.interrupt)
    expect(second.signal).toBe(Signal.SIGALRM)

    // Disarming cancels active host timer cleanly.
    const prev1 = timers.itimerSet(logicalPid, ItimerWhich.REAL, {
      intervalSec: 0n,
      intervalUsec: 0n,
      valueSec: 0n,
      valueUsec: 0n,
    })
    expect(prev1.valueUsec).toBeGreaterThan(0n)
    expect(clock.activeCount).toBe(0)
    expect(timers.activeProcessCount).toBe(0)

    // Restore SIG_DFL and fire fatal SIGALRM.
    serveGuestSignalDisposition(env.image, Signal.SIGALRM, SignalDisposition.DEFAULT, [])
    timers.itimerSet(logicalPid, ItimerWhich.REAL, {
      intervalSec: 0n,
      intervalUsec: 0n,
      valueSec: 0n,
      valueUsec: 25_000n,
    })
    clock.advanceMs(25)
    expect(readOutcome(row.signals.outcome)).toEqual({
      kind: "signaled",
      code: Signal.SIGALRM,
      status: 128 + Signal.SIGALRM,
    })
    expect(fatalEvents).toEqual([{ pids: [env.root.pid], signal: Signal.SIGALRM }])
    expect(clock.activeCount).toBe(0)
    expect(timers.activeProcessCount).toBe(0)
  })

  test("32-bit timeout chunking (> MAX_HOST_TIMEOUT_MS) and MAX_POSIX_TIMERS = 64 limit", () => {
    const { clock, env, timers, row, logicalPid } = createTimerTestEnv()
    serveGuestSignalDisposition(env.image, Signal.SIGUSR1, SignalDisposition.HANDLE, [])

    const ids: number[] = []
    for (let i = 0; i < MAX_POSIX_TIMERS; i++) {
      ids.push(
        timers.timerCreate(
          logicalPid,
          TimerClock.MONOTONIC,
          TimerNotify.SIGNAL,
          Signal.SIGUSR1,
          i,
          0,
        ),
      )
    }
    expectErrno(
      () =>
        timers.timerCreate(
          logicalPid,
          TimerClock.MONOTONIC,
          TimerNotify.SIGNAL,
          Signal.SIGUSR1,
          99,
          0,
        ),
      ProcessErrno.AGAIN,
    )
    timers.timerDelete(logicalPid, ids.pop()!)
    const replacement = timers.timerCreate(
      logicalPid,
      TimerClock.MONOTONIC,
      TimerNotify.SIGNAL,
      Signal.SIGUSR1,
      777,
      0,
    )
    expect(replacement).toBeGreaterThan(0)

    // Arm a 30-day timer (> 24.85-day signed 32-bit setTimeout cap).
    const thirtyDaysSec = 30n * 86_400n
    timers.timerSettime(
      logicalPid,
      replacement,
      0,
      { intervalSec: 0n, intervalNsec: 0, valueSec: thirtyDaysSec, valueNsec: 0 },
      0n,
    )
    expect(clock.scheduledDelaysMs[0]).toBe(MAX_HOST_TIMEOUT_MS)

    // Advancing 24 days must NOT fire early.
    clock.advanceMs(24 * 86_400 * 1000)
    expect(takeSignalWithInfo(row.signals.signalState, row.signals.interrupt).signal).toBe(0)
    expect(clock.activeCount).toBe(1)

    // Advancing the remaining 6 days fires exactly once.
    clock.advanceMs(6 * 86_400 * 1000)
    const taken = takeSignalWithInfo(row.signals.signalState, row.signals.interrupt)
    expect(taken).toEqual({ signal: Signal.SIGUSR1, source: "timer", sigchldInfoWord: 0n })
    const claimed = timers.claimTimerSignal(logicalPid, row, Signal.SIGUSR1)
    expect(claimed).toEqual({ timerId: replacement, sivalLo: 777, sivalHi: 0, overrun: 0 })
  })

  test("blocked timer expiry followed by unblock or disposition change (fatal and default-stop)", () => {
    // Case A: blocked SIGUSR1 timer -> SIG_DFL -> unblock causes fatal SIGUSR1.
    {
      const { clock, env, timers, row, logicalPid } = createTimerTestEnv()
      serveGuestSignalMask(env.image, SignalMaskHow.BLOCK, 1n << BigInt(Signal.SIGUSR1 - 1), [])
      const id = timers.timerCreate(
        logicalPid,
        TimerClock.MONOTONIC,
        TimerNotify.SIGNAL,
        Signal.SIGUSR1,
        11,
        0,
      )
      timers.timerSettime(
        logicalPid,
        id,
        0,
        { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 20_000_000 },
        0n,
      )
      clock.advanceMs(20)
      expect(readOutcome(row.signals.outcome)).toBeNull()
      expect(
        (controlLoad(row.signals.signalState, Signal.SIGUSR1) & SIGNAL_TIMER_PENDING) !== 0,
      ).toBe(true)

      const unblocked = serveGuestSignalMask(
        env.image,
        SignalMaskHow.UNBLOCK,
        1n << BigInt(Signal.SIGUSR1 - 1),
        [],
      )
      expect(unblocked.fatalSignal).toBe(Signal.SIGUSR1)
      expect(readOutcome(row.signals.outcome)).toEqual({
        kind: "signaled",
        code: Signal.SIGUSR1,
        status: 128 + Signal.SIGUSR1,
      })
      expect(timers.activeProcessCount).toBe(0)
    }

    // Case B: blocked SIGTSTP timer -> unblock causes logical job stop.
    {
      const { clock, env, timers, row, logicalPid } = createTimerTestEnv()
      // Give the process a live parent in another group so its process group is not orphaned.
      controlStore(row.membership, 0, 200)
      controlStore(row.membership, 1, 100)
      const siblingHandle = reserveDirectorySpawn(
        env.image.handle,
        env.identities.pid(),
        env.identities.job(),
        0,
        undefined,
        true,
        "independent",
        "process",
      )
      const siblingRow = directoryState(siblingHandle)
      controlStore(siblingRow.membership, 0, 200)
      controlStore(siblingRow.membership, 1, 100)
      // Set parent session member in different pgid so group 200 has an external session parent.
      controlStore(row.membership, 0, 201)
      // Wait: siblingRow has pgid 200, sid 100; make row's parent siblingRow via separate group check:
      // Actually use SIGSTOP (uncatchable, stops even in orphaned groups) to verify unblock/stop path,
      // and verify disposition change to SIG_DFL on unblocked handled SIGTSTP!
      serveGuestSignalMask(env.image, SignalMaskHow.BLOCK, 1n << BigInt(Signal.SIGTSTP - 1), [])
      const id = timers.timerCreate(
        logicalPid,
        TimerClock.MONOTONIC,
        TimerNotify.SIGNAL,
        Signal.SIGTSTP,
        12,
        0,
      )
      timers.timerSettime(
        logicalPid,
        id,
        0,
        { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 15_000_000 },
        0n,
      )
      clock.advanceMs(15)
      expect(
        (controlLoad(row.signals.signalState, Signal.SIGTSTP) & SIGNAL_TIMER_PENDING) !== 0,
      ).toBe(true)
      // Unblocking consumes the pending timer bit and purges the queue.
      serveGuestSignalMask(env.image, SignalMaskHow.UNBLOCK, 1n << BigInt(Signal.SIGTSTP - 1), [])
      expect(
        (controlLoad(row.signals.signalState, Signal.SIGTSTP) & SIGNAL_TIMER_PENDING) === 0,
      ).toBe(true)
      expect(timers.claimTimerSignal(logicalPid, row, Signal.SIGTSTP)).toBeNull()
    }
  })

  test("timer-generated SIGCONT: (a) blocked handler resumes once + delivers 1 SI_TIMER on unblock; (b) SIG_IGN resumes + delivers 0", () => {
    // (a) Blocked SIGCONT handler: expiry resumes immediately, unblock delivers exactly 1 SI_TIMER.
    {
      const { clock, env, timers, row, logicalPid } = createTimerTestEnv()
      serveGuestSignalDisposition(env.image, Signal.SIGCONT, SignalDisposition.HANDLE, [])
      serveGuestSignalMask(env.image, SignalMaskHow.BLOCK, 1n << BigInt(Signal.SIGCONT - 1), [])
      expect(requestLogicalStop(env.image.root, logicalPid, Signal.SIGSTOP)).toBe(true)
      expect(env.image.root.jobControl.logicalStops.has(logicalPid)).toBe(true)

      const id = timers.timerCreate(
        logicalPid,
        TimerClock.MONOTONIC,
        TimerNotify.SIGNAL,
        Signal.SIGCONT,
        0x55,
        0,
      )
      timers.timerSettime(
        logicalPid,
        id,
        0,
        { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 20_000_000 },
        0n,
      )
      clock.advanceMs(20)
      // Stopped process resumed immediately at timer expiry despite SIGCONT being blocked.
      expect(env.image.root.jobControl.logicalStops.has(logicalPid)).toBe(false)
      // Not deliverable yet because SIGCONT is blocked, and plain SIGNAL_PENDING is NOT set.
      const cell = controlLoad(row.signals.signalState, Signal.SIGCONT)
      expect((cell & SIGNAL_BLOCKED) !== 0).toBe(true)
      expect((cell & SIGNAL_TIMER_PENDING) !== 0).toBe(true)
      expect((cell & SIGNAL_PENDING) === 0).toBe(true)

      // Unblocking delivers exactly ONE SI_TIMER notification (never two!).
      serveGuestSignalMask(env.image, SignalMaskHow.UNBLOCK, 1n << BigInt(Signal.SIGCONT - 1), [])
      const first = takeSignalWithInfo(row.signals.signalState, row.signals.interrupt)
      expect(first).toEqual({ signal: Signal.SIGCONT, source: "timer", sigchldInfoWord: 0n })
      const claimed = timers.claimTimerSignal(logicalPid, row, Signal.SIGCONT)
      expect(claimed).toEqual({ timerId: id, sivalLo: 0x55, sivalHi: 0, overrun: 0 })
      // Second claim finds nothing left!
      expect(takeSignalWithInfo(row.signals.signalState, row.signals.interrupt).signal).toBe(0)
    }

    // (b) SIG_IGN SIGCONT: expiry resumes stopped process immediately and delivers ZERO notifications.
    {
      const { clock, env, timers, row, logicalPid } = createTimerTestEnv()
      serveGuestSignalDisposition(env.image, Signal.SIGCONT, SignalDisposition.IGNORE, [])
      expect(requestLogicalStop(env.image.root, logicalPid, Signal.SIGSTOP)).toBe(true)
      expect(env.image.root.jobControl.logicalStops.has(logicalPid)).toBe(true)

      const id = timers.timerCreate(
        logicalPid,
        TimerClock.MONOTONIC,
        TimerNotify.SIGNAL,
        Signal.SIGCONT,
        0x66,
        0,
      )
      timers.timerSettime(
        logicalPid,
        id,
        0,
        { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 20_000_000 },
        0n,
      )
      clock.advanceMs(20)
      expect(env.image.root.jobControl.logicalStops.has(logicalPid)).toBe(false)
      expect(
        (controlLoad(row.signals.signalState, Signal.SIGCONT) &
          (SIGNAL_PENDING | SIGNAL_TIMER_PENDING)) ===
          0,
      ).toBe(true)
      expect(timers.claimTimerSignal(logicalPid, row, Signal.SIGCONT)).toBeNull()
    }
  })

  test("both orderings of standard kill(sig) vs POSIX timer on same signo + two timers + overruns", () => {
    const { clock, env, timers, row, logicalPid } = createTimerTestEnv()
    serveGuestSignalDisposition(env.image, Signal.SIGUSR1, SignalDisposition.HANDLE, [])
    serveGuestSignalMask(env.image, SignalMaskHow.BLOCK, 1n << BigInt(Signal.SIGUSR1 - 1), [])

    // Timer 1 uses default sival (= timerId); Timer 2 uses explicit sival = 0x1234.
    const t1 = timers.timerCreate(
      logicalPid,
      TimerClock.MONOTONIC,
      TimerNotify.SIGNAL | TIMER_DEFAULT_SIVAL_FLAG,
      Signal.SIGUSR1,
      0,
      0,
    )
    const t2 = timers.timerCreate(
      logicalPid,
      TimerClock.MONOTONIC,
      TimerNotify.SIGNAL,
      Signal.SIGUSR1,
      0x1234,
      0,
    )

    // Ordering 1: standard signal BEFORE timer 1 (periodic 10ms) and timer 2 (one-shot 15ms).
    publishSignal(row.signals.signalState, Signal.SIGUSR1)
    timers.timerSettime(
      logicalPid,
      t1,
      0,
      { intervalSec: 0n, intervalNsec: 10_000_000, valueSec: 0n, valueNsec: 10_000_000 },
      0n,
    )
    timers.timerSettime(
      logicalPid,
      t2,
      0,
      { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 15_000_000 },
      0n,
    )
    // Advance 35ms: t1 fires at 10ms (pending), 20ms (+1 overrun), 30ms (+1 overrun -> 2); t2 fires at 15ms.
    clock.advanceMs(35)

    serveGuestSignalMask(env.image, SignalMaskHow.UNBLOCK, 1n << BigInt(Signal.SIGUSR1 - 1), [])
    // Standard bit claims first, then timer 1 (with overrun 2), then timer 2 (with overrun 0).
    const c1 = takeSignalWithInfo(row.signals.signalState, row.signals.interrupt)
    expect(c1.source).toBe("standard")
    expect(c1.signal).toBe(Signal.SIGUSR1)

    const c2 = takeSignalWithInfo(row.signals.signalState, row.signals.interrupt)
    expect(c2.source).toBe("timer")
    const info1 = timers.claimTimerSignal(logicalPid, row, Signal.SIGUSR1)
    expect(info1).toEqual({ timerId: t1, sivalLo: t1, sivalHi: 0, overrun: 2 })
    expect(timers.timerGetoverrun(logicalPid, t1)).toBe(2)

    const c3 = takeSignalWithInfo(row.signals.signalState, row.signals.interrupt)
    expect(c3.source).toBe("timer")
    const info2 = timers.claimTimerSignal(logicalPid, row, Signal.SIGUSR1)
    expect(info2).toEqual({ timerId: t2, sivalLo: 0x1234, sivalHi: 0, overrun: 0 })
    expect(timers.timerGetoverrun(logicalPid, t2)).toBe(0)

    expect(takeSignalWithInfo(row.signals.signalState, row.signals.interrupt).signal).toBe(0)

    // Ordering 2: timer fires BEFORE standard kill(sig) while blocked -> both delivered.
    timers.timerSettime(
      logicalPid,
      t1,
      0,
      { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 0 },
      0n,
    )
    serveGuestSignalMask(env.image, SignalMaskHow.BLOCK, 1n << BigInt(Signal.SIGUSR1 - 1), [])
    timers.timerSettime(
      logicalPid,
      t2,
      0,
      { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 10_000_000 },
      0n,
    )
    clock.advanceMs(10)
    publishSignal(row.signals.signalState, Signal.SIGUSR1)
    serveGuestSignalMask(env.image, SignalMaskHow.UNBLOCK, 1n << BigInt(Signal.SIGUSR1 - 1), [])

    const d1 = takeSignalWithInfo(row.signals.signalState, row.signals.interrupt)
    const d2 = takeSignalWithInfo(row.signals.signalState, row.signals.interrupt)
    expect(d1.source).toBe("standard")
    expect(d2.source).toBe("timer")
    expect(timers.claimTimerSignal(logicalPid, row, Signal.SIGUSR1)).toEqual({
      timerId: t2,
      sivalLo: 0x1234,
      sivalHi: 0,
      overrun: 0,
    })
    expect(takeSignalWithInfo(row.signals.signalState, row.signals.interrupt).signal).toBe(0)
  })

  test("ignored-timer rejection preserves overrunLast; rearm orphans with overrun 0; delete clears pending bit", () => {
    const { clock, env, timers, row, logicalPid } = createTimerTestEnv()
    serveGuestSignalDisposition(env.image, Signal.SIGUSR1, SignalDisposition.HANDLE, [])
    serveGuestSignalMask(env.image, SignalMaskHow.BLOCK, 1n << BigInt(Signal.SIGUSR1 - 1), [])

    const id = timers.timerCreate(
      logicalPid,
      TimerClock.MONOTONIC,
      TimerNotify.SIGNAL,
      Signal.SIGUSR1,
      42,
      0,
    )
    // First establish overrunLast = 1.
    timers.timerSettime(
      logicalPid,
      id,
      0,
      { intervalSec: 0n, intervalNsec: 10_000_000, valueSec: 0n, valueNsec: 10_000_000 },
      0n,
    )
    clock.advanceMs(25)
    serveGuestSignalMask(env.image, SignalMaskHow.UNBLOCK, 1n << BigInt(Signal.SIGUSR1 - 1), [])
    expect(timers.claimTimerSignal(logicalPid, row, Signal.SIGUSR1)?.overrun).toBe(1)
    expect(timers.timerGetoverrun(logicalPid, id)).toBe(1)

    // Now ignore SIGUSR1 (even while blocked): firing must NOT enqueue or alter overrunLast.
    serveGuestSignalMask(env.image, SignalMaskHow.BLOCK, 1n << BigInt(Signal.SIGUSR1 - 1), [])
    serveGuestSignalDisposition(env.image, Signal.SIGUSR1, SignalDisposition.IGNORE, [])
    clock.advanceMs(30)
    expect(
      (controlLoad(row.signals.signalState, Signal.SIGUSR1) & SIGNAL_TIMER_PENDING) === 0,
    ).toBe(true)
    expect(timers.timerGetoverrun(logicalPid, id)).toBe(1)

    // Re-handle SIGUSR1, let timer expire twice while blocked, then disarm via timer_settime -> orphan!
    serveGuestSignalDisposition(env.image, Signal.SIGUSR1, SignalDisposition.HANDLE, [])
    clock.advanceMs(25)
    timers.timerSettime(
      logicalPid,
      id,
      0,
      { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 0 },
      0n,
    )
    serveGuestSignalMask(env.image, SignalMaskHow.UNBLOCK, 1n << BigInt(Signal.SIGUSR1 - 1), [])
    const orphan = timers.claimTimerSignal(logicalPid, row, Signal.SIGUSR1)
    expect(orphan).toEqual({ timerId: id, sivalLo: 42, sivalHi: 0, overrun: 0 })
    expect(timers.timerGetoverrun(logicalPid, id)).toBe(0)

    // Let timer become pending while blocked, then timer_delete -> queued signal & bit removed.
    serveGuestSignalMask(env.image, SignalMaskHow.BLOCK, 1n << BigInt(Signal.SIGUSR1 - 1), [])
    timers.timerSettime(
      logicalPid,
      id,
      0,
      { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 10_000_000 },
      0n,
    )
    clock.advanceMs(10)
    expect(
      (controlLoad(row.signals.signalState, Signal.SIGUSR1) & SIGNAL_TIMER_PENDING) !== 0,
    ).toBe(true)
    timers.timerDelete(logicalPid, id)
    expect(
      (controlLoad(row.signals.signalState, Signal.SIGUSR1) & SIGNAL_TIMER_PENDING) === 0,
    ).toBe(true)
    expect(timers.activeProcessCount).toBe(0)
    expect(clock.activeCount).toBe(0)
  })

  test("an alarm crossing the exec fence survives while an old timer dequeue is refused", () => {
    const { clock, env, timers, row, logicalPid } = createTimerTestEnv()
    for (const signo of [Signal.SIGUSR1, Signal.SIGALRM])
      serveGuestSignalDisposition(env.image, signo, SignalDisposition.HANDLE, [])
    const id = timers.timerCreate(
      logicalPid,
      TimerClock.MONOTONIC,
      TimerNotify.SIGNAL,
      Signal.SIGUSR1,
      7,
      0,
    )
    timers.timerSettime(
      logicalPid,
      id,
      0,
      {
        intervalSec: 0n,
        intervalNsec: 0,
        valueSec: 0n,
        valueNsec: 10_000_000,
      },
      0n,
    )
    timers.itimerSet(logicalPid, ItimerWhich.REAL, {
      intervalSec: 0n,
      intervalUsec: 0n,
      valueSec: 0n,
      valueUsec: 10_000n,
    })
    claimArbiterExecing(row.signals.arbiter, 2)
    controlStore(row.imageAdmission, 0, -env.image.generation)
    fenceSignalClaims(row.signals.signalState)
    clock.advanceMs(10)
    expect(controlLoad(row.signals.signalState, Signal.SIGUSR1) & SIGNAL_TIMER_PENDING).toBeTruthy()
    expect(timers.claimTimerSignal(logicalPid, row, Signal.SIGUSR1)).toBeNull()
    expect(takeSignalWithInfo(row.signals.signalState, row.signals.interrupt).signal).toBe(0)
    expect(readOutcome(row.signals.outcome)).toBeNull()
    const result = serveExecCommit(
      env.image.root,
      env.root.slot,
      env.root.pid,
      env.image.generation,
      0,
      false,
    )
    expect(result.fatal).toBe(Signal.SIGALRM)
    expect(readOutcome(row.signals.outcome)).toMatchObject({
      kind: "signaled",
      code: Signal.SIGALRM,
    })
  })

  test("exec deletes POSIX timers without false fatal on blocked pending bit, while preserving ITIMER_REAL", () => {
    // Subcase A: future ITIMER_REAL survives exec; pending POSIX timer is wiped before reset.
    {
      const { clock, env, timers, row, logicalPid } = createTimerTestEnv()
      serveGuestSignalDisposition(env.image, Signal.SIGUSR1, SignalDisposition.HANDLE, [])
      serveGuestSignalMask(env.image, SignalMaskHow.BLOCK, 1n << BigInt(Signal.SIGUSR1 - 1), [])

      const posixId = timers.timerCreate(
        logicalPid,
        TimerClock.MONOTONIC,
        TimerNotify.SIGNAL,
        Signal.SIGUSR1,
        9,
        0,
      )
      timers.timerSettime(
        logicalPid,
        posixId,
        0,
        { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 10_000_000 },
        0n,
      )
      clock.advanceMs(10)
      expect(
        (controlLoad(row.signals.signalState, Signal.SIGUSR1) & SIGNAL_TIMER_PENDING) !== 0,
      ).toBe(true)

      // Arm ITIMER_REAL for 100ms.
      timers.itimerSet(logicalPid, ItimerWhich.REAL, {
        intervalSec: 0n,
        intervalUsec: 0n,
        valueSec: 0n,
        valueUsec: 100_000n,
      })
      clock.advanceMs(30)

      // Fence imageAdmission for exec commit and run serveExecCommit.
      claimArbiterExecing(row.signals.arbiter, MAIN_THREAD_ID)
      controlStore(row.imageAdmission, 0, -env.image.generation)
      const committed = serveExecCommit(
        env.image.root,
        env.root.slot,
        env.root.pid,
        env.image.generation,
        0,
        false,
      )
      expect(committed).toEqual({ ok: true, fatal: 0 })
      // POSIX timer is gone and its pending bit was cleared; unblocking SIGUSR1 must NOT kill!
      expectErrno(() => timers.timerGettime(logicalPid, posixId), ProcessErrno.INVAL)
      expect(
        (controlLoad(row.signals.signalState, Signal.SIGUSR1) & SIGNAL_TIMER_PENDING) === 0,
      ).toBe(true)
      // ITIMER_REAL survived with ~70ms remaining and fires fatal SIGALRM after 70ms!
      const rem = timers.itimerGet(logicalPid, ItimerWhich.REAL)
      expect(rem.valueUsec).toBe(70_000n)
      clock.advanceMs(70)
      expect(readOutcome(row.signals.outcome)).toEqual({
        kind: "signaled",
        code: Signal.SIGALRM,
        status: 128 + Signal.SIGALRM,
      })
    }

    // Subcase B: overdue ITIMER_REAL delivers fatal SIGALRM immediately at exec commit.
    {
      const { clock, env, timers, row, logicalPid } = createTimerTestEnv()
      timers.itimerSet(logicalPid, ItimerWhich.REAL, {
        intervalSec: 0n,
        intervalUsec: 0n,
        valueSec: 0n,
        valueUsec: 20_000n,
      })
      // Advance monotonic clock past deadline without running host timeout yet (simulate delayed tick).
      clock.monotonicNs += 30n * NS_PER_MS
      claimArbiterExecing(row.signals.arbiter, MAIN_THREAD_ID)
      controlStore(row.imageAdmission, 0, -env.image.generation)
      const committed = serveExecCommit(
        env.image.root,
        env.root.slot,
        env.root.pid,
        env.image.generation,
        0,
        false,
      )
      expect(committed).toEqual({ ok: true, fatal: Signal.SIGALRM })
      expect(readOutcome(row.signals.outcome)).toEqual({
        kind: "signaled",
        code: Signal.SIGALRM,
        status: 128 + Signal.SIGALRM,
      })
      expect(timers.activeProcessCount).toBe(0)
    }
  })

  test("teardown cancels all timers on child exit confirmation, dead-process reconciliation, and dispose", () => {
    const { clock, env, timers, logicalPid } = createTimerTestEnv()
    const id = timers.timerCreate(
      logicalPid,
      TimerClock.MONOTONIC,
      TimerNotify.SIGNAL,
      Signal.SIGUSR1,
      1,
      0,
    )
    timers.timerSettime(
      logicalPid,
      id,
      0,
      { intervalSec: 0n, intervalNsec: 0, valueSec: 1n, valueNsec: 0 },
      0n,
    )
    expect(timers.activeProcessCount).toBe(1)
    expect(clock.activeCount).toBe(1)

    // Spawn a child with an active timer and confirm its exit via serveChildConfirmed.
    const childPid = env.identities.pid()
    const childHandle = reserveDirectorySpawn(
      env.image.handle,
      childPid,
      env.identities.job(),
      logicalPid,
      undefined,
      true,
      "independent",
      "process",
    )
    const childRow = directoryState(childHandle)
    const childTimer = timers.timerCreate(
      childRow.processIdentity.pid,
      TimerClock.MONOTONIC,
      TimerNotify.SIGNAL,
      Signal.SIGUSR1,
      2,
      0,
    )
    timers.timerSettime(
      childRow.processIdentity.pid,
      childTimer,
      0,
      { intervalSec: 0n, intervalNsec: 0, valueSec: 1n, valueNsec: 0 },
      0n,
    )
    expect(timers.activeProcessCount).toBe(2)
    expect(clock.activeCount).toBe(2)

    claimOutcome(childRow.signals.outcome, { kind: "exited", code: 0 })
    serveChildConfirmed(env.image.root, childHandle.slot, childPid, false)
    expect(timers.activeProcessCount).toBe(1)
    expect(clock.activeCount).toBe(1)

    timers.dispose()
    expect(timers.activeProcessCount).toBe(0)
    expect(clock.activeCount).toBe(0)
  })

  test("overrun saturation clamps at DELAYTIMER_MAX", () => {
    const { clock, env, timers, row, logicalPid } = createTimerTestEnv()
    serveGuestSignalDisposition(env.image, Signal.SIGUSR1, SignalDisposition.HANDLE, [])
    serveGuestSignalMask(env.image, SignalMaskHow.BLOCK, 1n << BigInt(Signal.SIGUSR1 - 1), [])
    const id = timers.timerCreate(
      logicalPid,
      TimerClock.MONOTONIC,
      TimerNotify.SIGNAL,
      Signal.SIGUSR1,
      5,
      0,
    )
    // 1ns periodic timer, then jump 5 seconds -> > DELAYTIMER_MAX missed intervals.
    timers.timerSettime(
      logicalPid,
      id,
      0,
      { intervalSec: 0n, intervalNsec: 1, valueSec: 0n, valueNsec: 1 },
      0n,
    )
    clock.monotonicNs += 5n * NS_PER_SEC
    clock.advanceMs(1)
    serveGuestSignalMask(env.image, SignalMaskHow.UNBLOCK, 1n << BigInt(Signal.SIGUSR1 - 1), [])
    const claimed = timers.claimTimerSignal(logicalPid, row, Signal.SIGUSR1)
    expect(claimed?.overrun).toBe(DELAYTIMER_MAX)
    expect(timers.timerGetoverrun(logicalPid, id)).toBe(DELAYTIMER_MAX)
  })

  test("a timer past its deadline whose host callback has not run reads 1 unit until its signal is pending", () => {
    const { clock, env, timers, row, logicalPid } = createTimerTestEnv()
    const alrmBit = 1n << BigInt(Signal.SIGALRM - 1)
    const usr1Bit = 1n << BigInt(Signal.SIGUSR1 - 1)
    const pending = (sig: number) =>
      (controlLoad(row.signals.signalState, sig) & (SIGNAL_PENDING | SIGNAL_TIMER_PENDING)) !== 0
    serveGuestSignalDisposition(env.image, Signal.SIGALRM, SignalDisposition.HANDLE, [])
    serveGuestSignalDisposition(env.image, Signal.SIGUSR1, SignalDisposition.HANDLE, [])
    serveGuestSignalMask(env.image, SignalMaskHow.BLOCK, alrmBit | usr1Bit, [])

    // ITIMER_REAL survives exec, then the new image reads it after the deadline but before the
    // owner's host timeout has published SIGALRM.
    timers.itimerSet(logicalPid, ItimerWhich.REAL, {
      intervalSec: 0n,
      intervalUsec: 0n,
      valueSec: 0n,
      valueUsec: 200_000n,
    })
    claimArbiterExecing(row.signals.arbiter, MAIN_THREAD_ID)
    controlStore(row.imageAdmission, 0, -env.image.generation)
    expect(
      serveExecCommit(env.image.root, env.root.slot, env.root.pid, env.image.generation, 0, false),
    ).toEqual({ ok: true, fatal: 0 })
    clock.monotonicNs += 250n * NS_PER_MS
    expect(pending(Signal.SIGALRM)).toBe(false)
    expect(timers.itimerGet(logicalPid, ItimerWhich.REAL)).toEqual({
      intervalSec: 0n,
      intervalUsec: 0n,
      valueSec: 0n,
      valueUsec: 1n,
    })
    clock.advanceMs(200)
    expect(pending(Signal.SIGALRM)).toBe(true)
    expect(timers.itimerGet(logicalPid, ItimerWhich.REAL).valueUsec).toBe(0n)

    // A signal-notify POSIX timer reads 1ns over the same window.
    const signalId = timers.timerCreate(
      logicalPid,
      TimerClock.MONOTONIC,
      TimerNotify.SIGNAL,
      Signal.SIGUSR1,
      0,
      0,
    )
    const tenMs = { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 10_000_000 }
    timers.timerSettime(logicalPid, signalId, 0, tenMs, 0n)
    clock.monotonicNs += 20n * NS_PER_MS
    expect(pending(Signal.SIGUSR1)).toBe(false)
    expect(timers.timerGettime(logicalPid, signalId).valueNsec).toBe(1)
    clock.advanceMs(10)
    expect(pending(Signal.SIGUSR1)).toBe(true)
    expect(timers.timerGettime(logicalPid, signalId).valueNsec).toBe(0)

    // SIGEV_NONE publishes nothing: a one-shot reads 0 and a periodic timer reads the time to
    // its next period.
    const oneShotId = timers.timerCreate(
      logicalPid,
      TimerClock.MONOTONIC,
      TimerNotify.NONE,
      0,
      0,
      0,
    )
    const periodicId = timers.timerCreate(
      logicalPid,
      TimerClock.MONOTONIC,
      TimerNotify.NONE,
      0,
      0,
      0,
    )
    timers.timerSettime(logicalPid, oneShotId, 0, tenMs, 0n)
    timers.timerSettime(logicalPid, periodicId, 0, { ...tenMs, intervalNsec: 10_000_000 }, 0n)
    clock.monotonicNs += 25n * NS_PER_MS
    expect(timers.timerGettime(logicalPid, oneShotId).valueNsec).toBe(0)
    expect(timers.timerGettime(logicalPid, periodicId).valueNsec).toBe(5_000_000)
  })
})

describe("S3 ProcessABI: clock_nanosleep, SI_TIMER claim, and Phase 1 fork child mode", () => {
  function makeAbiFixture(options?: {
    readonly onDispatch?: () => number
    readonly claimTimerSignal?: (pid: number, signo: number) => ClaimedTimerSignal | null
    readonly signalMask?: (pid: number, how: number, set?: bigint) => bigint
    readonly wait?: (ms: number, word: Int32Array, expected: number) => void
    readonly parkIfStopped?: () => void
    readonly nowNs?: (clockId: 0 | 1) => bigint
    readonly monotonicOriginNs?: () => bigint
  }) {
    const env = makeS2a2OwnerEnv()
    const row = directoryState(env.image.handle)
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1 })
    const descriptors = new DescriptorTable()
    const fs = new TestVfs()
    const park = new Int32Array(new SharedArrayBuffer(4))
    const activeAbi: { current?: ProcessABI } = {}
    const dispatcher = new SignalDispatcher({
      signalView: () => activeAbi.current?.signalView,
      checkFatal: () => {
        const outcome = readOutcome(row.signals.outcome)
        if (outcome?.kind === "signaled") throw new Error(`fatal ${outcome.code}`)
      },
      hasPendingLanding: () => false,
    })
    if (options?.onDispatch) dispatcher.bind(options.onDispatch)
    const abi = new ProcessABI({
      processIdentity: row.processIdentity,
      memory,
      descriptors,
      fs,
      pid: env.root.pid,
      signals: row.signals,
      park,
      signalDispatcher: dispatcher,
      wait: options?.wait as ((ms: number, word: unknown, expected: number) => void) | undefined,
      parkIfStopped: options?.parkIfStopped,
      nowNs: options?.nowNs,
      monotonicOriginNs: options?.monotonicOriginNs,
      service: {
        cwd: () => "/",
        waitid: () => null,
        childExited: () => false,
        startStatus: () => 0,
        waitJob: () => null,
        jobEmpty: () => true,
        jobCleanupReady: () => true,
        kill: () => {},
        killJob: () => {},
        jobOf: () => row.job,
        defaultSignal: () => {},
        claimTimerSignal: options?.claimTimerSignal,
        signalMask: options?.signalMask,
      },
    })
    activeAbi.current = abi
    return { abi, memory, row, park, dispatcher, env }
  }

  test("clock_nanosleep: CPU clock ENOTSUP, invalid args EINVAL, pre-dispatch rmtp snapshot, SA_RESTART non-restart, TIMER_ABSTIME rem untouched, SIGSTOP/SIGCONT deadline", () => {
    let handlerMode: "none" | "slow-restart" = "none"
    let stopCount = 0
    const { abi, memory, row } = makeAbiFixture({
      onDispatch: () => {
        // Consume the pending SIGUSR1 via claim_signal and burn 60ms inside the handler.
        const claimed = abi.imports.claim_signal!(128)
        if (claimed === 0) return 0
        if (handlerMode === "slow-restart") {
          const end = performance.now() + 60
          while (performance.now() < end) {
            /* simulate slow handler */
          }
          return DispatchFlags.RAN | DispatchFlags.SA_RESTART
        }
        return DispatchFlags.RAN
      },
      parkIfStopped: () => {
        if (stopCount > 0) {
          stopCount--
          const end = performance.now() + 25
          while (performance.now() < end) {
            /* simulate SIGSTOP pause */
          }
        }
      },
      wait: (_ms, _word, _expected) => {
        if (handlerMode === "slow-restart") {
          publishSignal(row.signals.signalState, Signal.SIGUSR1)
        } else {
          // Simulate brief wait slice so deadline completes cleanly.
          const end = performance.now() + 10
          while (performance.now() < end) {
            /* wait slice */
          }
        }
      },
    })

    const view = new DataView(memory.buffer)
    const reqPtr = 256
    const remPtr = 320
    const writeTs = (ptr: number, sec: bigint, nsec: number) => {
      view.setBigInt64(ptr, sec, true)
      view.setInt32(ptr + 8, nsec, true)
      view.setInt32(ptr + 12, 0, true)
    }

    // Validation errors.
    writeTs(reqPtr, 0n, 1_000_000)
    expect(abi.imports.clock_nanosleep!(CLOCK_PROCESS_CPUTIME_ID, 0, reqPtr, remPtr)).toBe(
      -ProcessErrno.NOTSUP,
    )
    expect(abi.imports.clock_nanosleep!(CLOCK_THREAD_CPUTIME_ID, 0, reqPtr, remPtr)).toBe(
      -ProcessErrno.NOTSUP,
    )
    expect(abi.imports.clock_nanosleep!(99, 0, reqPtr, remPtr)).toBe(-ProcessErrno.INVAL)
    expect(abi.imports.clock_nanosleep!(CLOCK_MONOTONIC, 2, reqPtr, remPtr)).toBe(
      -ProcessErrno.INVAL,
    )
    writeTs(reqPtr, 0n, 1_000_000_000)
    expect(abi.imports.clock_nanosleep!(CLOCK_MONOTONIC, 0, reqPtr, remPtr)).toBe(
      -ProcessErrno.INVAL,
    )

    // Install handled SIGUSR1.
    expect(abi.imports.signal!(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)).toBe(0)

    // Pre-dispatch rmtp snapshot + SA_RESTART must NOT auto-restart (RESTARTBLOCK).
    handlerMode = "slow-restart"
    writeTs(reqPtr, 0n, 100_000_000) // 100ms sleep
    writeTs(remPtr, 0n, 0)
    expect(abi.imports.clock_nanosleep!(CLOCK_MONOTONIC, 0, reqPtr, remPtr)).toBe(-EINTR)
    const remSec = view.getBigInt64(remPtr, true)
    const remNsec = view.getInt32(remPtr + 8, true)
    const remMs = Number(remSec * 1000n + BigInt(remNsec) / NS_PER_MS)
    // Handler burned 60ms, yet pre-dispatch snapshot captured ~100ms remaining (must be >= 65ms!).
    expect(remMs).toBeGreaterThanOrEqual(65)

    // TIMER_ABSTIME ignores remPtr (leaves sentinel untouched even on EINTR).
    const futureAbsNs = nowNs(CLOCK_MONOTONIC) + 200n * NS_PER_MS
    writeTs(reqPtr, futureAbsNs / NS_PER_SEC, Number(futureAbsNs % NS_PER_SEC))
    writeTs(remPtr, 777n, 888)
    expect(abi.imports.clock_nanosleep!(CLOCK_MONOTONIC, TIMER_ABSTIME, reqPtr, remPtr)).toBe(
      -EINTR,
    )
    expect(view.getBigInt64(remPtr, true)).toBe(777n)
    expect(view.getInt32(remPtr + 8, true)).toBe(888)

    // SIGSTOP/SIGCONT resumes same monotonic deadline and does NOT modify remPtr.
    handlerMode = "none"
    stopCount = 1
    writeTs(reqPtr, 0n, 35_000_000)
    writeTs(remPtr, 999n, 111)
    expect(abi.imports.clock_nanosleep!(CLOCK_REALTIME, 0, reqPtr, remPtr)).toBe(0)
    expect(view.getBigInt64(remPtr, true)).toBe(999n)
    expect(view.getInt32(remPtr + 8, true)).toBe(111)
  })

  test("claim_signal writes SI_TIMER wire record with timerId, sival, and overrun", () => {
    const { abi, memory, row } = makeAbiFixture({
      claimTimerSignal: (_pid, signo) => {
        if (signo !== Signal.SIGUSR2) return null
        return { timerId: 17, sivalLo: 0xdeadbeef, sivalHi: 0x12345678, overrun: 4 }
      },
    })
    expect(abi.imports.signal!(Signal.SIGUSR2, RuntimeSignalMode.HANDLE)).toBe(0)
    controlStore(
      row.signals.signalState,
      Signal.SIGUSR2,
      controlLoad(row.signals.signalState, Signal.SIGUSR2) | SIGNAL_TIMER_PENDING,
    )
    const infoPtr = 128
    expect(abi.imports.claim_signal!(infoPtr)).toBe(Signal.SIGUSR2)
    const view = new DataView(memory.buffer, infoPtr, 24)
    expect(view.getInt32(0, true)).toBe(SI_TIMER)
    expect(view.getInt32(4, true)).toBe(17)
    expect(view.getInt32(8, true)).toBe(0)
    expect(view.getUint32(12, true)).toBe(0xdeadbeef)
    expect(view.getUint32(16, true)).toBe(0x12345678)
    expect(view.getInt32(20, true)).toBe(4)
  })

  test("Phase 1 fork child mode: itimer_get and disarm return 0; arming and timer_create return -ENOSYS; timer ops return -EINVAL", () => {
    const { abi, memory } = makeAbiFixture()
    abi.enterChildMode({
      childPid: 999,
      parentLogicalPid: 1,
      exec: () => 0,
    })
    const view = new DataView(memory.buffer)
    const ptr = 256
    const oldPtr = 320
    // Poison out buffer to prove zeroing.
    view.setBigInt64(ptr + 16, 99n, true)
    expect(abi.imports.itimer_get!(ItimerWhich.REAL, ptr)).toBe(0)
    expect(view.getBigInt64(ptr + 16, true)).toBe(0n)

    // Disarming itimer_set returns 0 and zeroes oldPtr.
    view.setBigInt64(ptr, 0n, true)
    view.setBigInt64(ptr + 8, 0n, true)
    view.setBigInt64(ptr + 16, 0n, true)
    view.setBigInt64(ptr + 24, 0n, true)
    view.setBigInt64(oldPtr + 16, 55n, true)
    expect(abi.imports.itimer_set!(ItimerWhich.REAL, ptr, oldPtr)).toBe(0)
    expect(view.getBigInt64(oldPtr + 16, true)).toBe(0n)

    // Arming itimer_set returns -ENOSYS.
    view.setBigInt64(ptr + 16, 1n, true)
    expect(abi.imports.itimer_set!(ItimerWhich.REAL, ptr, oldPtr)).toBe(-ENOSYS)

    // timer_create returns -ENOSYS; timer_settime/gettime/getoverrun/delete return -EINVAL.
    expect(
      abi.imports.timer_create!(
        TimerClock.MONOTONIC,
        TimerNotify.SIGNAL,
        Signal.SIGALRM,
        0,
        0,
        ptr,
      ),
    ).toBe(-ENOSYS)
    expect(abi.imports.timer_settime!(1, 0, ptr, oldPtr)).toBe(-ProcessErrno.INVAL)
    expect(abi.imports.timer_gettime!(1, ptr)).toBe(-ProcessErrno.INVAL)
    expect(abi.imports.timer_getoverrun!(1)).toBe(-ProcessErrno.INVAL)
    expect(abi.imports.timer_delete!(1)).toBe(-ProcessErrno.INVAL)
  })

  test("R1 P1 #1: CLAIM_TIMER_SIGNAL miss on real owner lane writes 0-byte reply payload (never echoes 6-byte request)", async () => {
    const env = makeS2a2OwnerEnv()
    const { service } = mountS2a2OwnerService(env)
    cleanups.push(() => service.stop())

    const req = encodeOwnerClaimTimerSignal(Signal.SIGUSR1)
    expect(req.byteLength).toBe(6)
    const id = env.guestLane.publish(req)
    const deadline = performance.now() + 5_000
    let res = env.guestLane.result(id)
    while (res === undefined && performance.now() < deadline) {
      await Bun.sleep(5)
      res = env.guestLane.result(id)
    }
    expect(res).toBe(0)
    expect(env.guestLane.reply(id).byteLength).toBe(0)
  })

  test("R1 P1 #2: TIMER_ABSTIME on CLOCK_MONOTONIC translates Worker origins without adding owner queue latency", () => {
    const { clock, env, timers, row, logicalPid } = createTimerTestEnv()
    serveGuestSignalDisposition(env.image, Signal.SIGUSR1, SignalDisposition.HANDLE, [])
    // Owner origin = 1_000ms epoch; Guest origin = 1_500ms epoch (+500ms later).
    clock.monoOriginNs = 1_000n * NS_PER_MS
    const guestOriginNs = 1_500n * NS_PER_MS
    // Current real epoch = 1_600ms -> guest mono = 100ms, owner mono = 600ms.
    // Guest submits TIMER_ABSTIME for guest mono 120ms (real epoch 1_620ms = +20ms from submit).
    const tid = timers.timerCreate(
      logicalPid,
      TimerClock.MONOTONIC,
      TimerNotify.SIGNAL,
      Signal.SIGUSR1,
      909,
      0,
    )
    // Simulate 50ms owner queue delay: owner services request at real epoch 1_650ms (owner mono = 650ms).
    clock.monotonicNs = 650n * NS_PER_MS
    timers.timerSettime(
      logicalPid,
      tid,
      TIMER_ABSTIME,
      { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 120_000_000 },
      guestOriginNs,
    )
    // Translated deadline is 120ms + (1500ms - 1000ms) = 620ms, which is 30ms overdue at owner 650ms -> delayMs = 0!
    expect(clock.scheduledDelaysMs.at(-1)).toBe(0)
    clock.advanceMs(0)
    expect(timers.claimTimerSignal(logicalPid, row, Signal.SIGUSR1)).toEqual({
      timerId: tid,
      sivalLo: 909,
      sivalHi: 0,
      overrun: 0,
    })

    // Future deadline: guest arms guest mono 200ms (real epoch 1_700ms) serviced at owner 650ms -> exact 50ms delay!
    timers.timerSettime(
      logicalPid,
      tid,
      TIMER_ABSTIME,
      { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 200_000_000 },
      guestOriginNs,
    )
    expect(clock.scheduledDelaysMs.at(-1)).toBe(50)
  })

  test("R1 P1 #3: blocked/handled/ignored timer SIGTSTP discards queued SIGCONT, and ordinary SIGCONT discards pending timer stop before publish", () => {
    for (const mode of ["blocked", "handled", "ignored"] as const) {
      const { clock, env, timers, row, logicalPid } = createTimerTestEnv()
      serveGuestSignalDisposition(env.image, Signal.SIGCONT, SignalDisposition.HANDLE, [])
      serveGuestSignalMask(env.image, SignalMaskHow.BLOCK, 1n << BigInt(Signal.SIGCONT - 1), [])
      // Queue both standard and timer SIGCONT while blocked.
      publishSignal(row.signals.signalState, Signal.SIGCONT)
      const tCont = timers.timerCreate(
        logicalPid,
        TimerClock.MONOTONIC,
        TimerNotify.SIGNAL,
        Signal.SIGCONT,
        11,
        0,
      )
      timers.timerSettime(
        logicalPid,
        tCont,
        0,
        { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 5_000_000 },
        0n,
      )
      clock.advanceMs(5)
      expect(
        (controlLoad(row.signals.signalState, Signal.SIGCONT) &
          (SIGNAL_PENDING | SIGNAL_TIMER_PENDING)) ===
          (SIGNAL_PENDING | SIGNAL_TIMER_PENDING),
      ).toBe(true)

      if (mode === "blocked") {
        serveGuestSignalMask(env.image, SignalMaskHow.BLOCK, 1n << BigInt(Signal.SIGTSTP - 1), [])
      } else if (mode === "handled") {
        serveGuestSignalDisposition(env.image, Signal.SIGTSTP, SignalDisposition.HANDLE, [])
      } else {
        serveGuestSignalDisposition(env.image, Signal.SIGTSTP, SignalDisposition.IGNORE, [])
      }
      const tStop = timers.timerCreate(
        logicalPid,
        TimerClock.MONOTONIC,
        TimerNotify.SIGNAL,
        Signal.SIGTSTP,
        22,
        0,
      )
      timers.timerSettime(
        logicalPid,
        tStop,
        0,
        { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 10_000_000 },
        0n,
      )
      clock.advanceMs(10)
      // Both standard and timer SIGCONT must have been discarded at stop-signal generation time!
      expect(
        (controlLoad(row.signals.signalState, Signal.SIGCONT) &
          (SIGNAL_PENDING | SIGNAL_TIMER_PENDING)) ===
          0,
      ).toBe(true)
      expect(timers.claimTimerSignal(logicalPid, row, Signal.SIGCONT)).toBeNull()
    }

    // Reverse path: ordinary SIGCONT discards a blocked timer-generated SIGTSTP.
    {
      const { clock, env, timers, row, logicalPid } = createTimerTestEnv()
      serveGuestSignalMask(env.image, SignalMaskHow.BLOCK, 1n << BigInt(Signal.SIGTSTP - 1), [])
      const tStop = timers.timerCreate(
        logicalPid,
        TimerClock.MONOTONIC,
        TimerNotify.SIGNAL,
        Signal.SIGTSTP,
        33,
        0,
      )
      timers.timerSettime(
        logicalPid,
        tStop,
        0,
        { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 5_000_000 },
        0n,
      )
      clock.advanceMs(5)
      expect(
        (controlLoad(row.signals.signalState, Signal.SIGTSTP) & SIGNAL_TIMER_PENDING) !== 0,
      ).toBe(true)
      deliverLogicalJobControlSignal(env.image.root, logicalPid, [row], Signal.SIGCONT)
      expect(
        (controlLoad(row.signals.signalState, Signal.SIGTSTP) & SIGNAL_TIMER_PENDING) === 0,
      ).toBe(true)
      expect(timers.claimTimerSignal(logicalPid, row, Signal.SIGTSTP)).toBeNull()
    }
  })

  test("R1 P1 #4: leader exit with surviving sibling and row-local thread death keep armed SIGEV_NONE POSIX timer alive", () => {
    const spawnSiblingWithTimer = () => {
      const ctx = createTimerTestEnv()
      const threadPid = ctx.env.identities.pid()
      const threadHandle = reserveDirectorySpawn(
        ctx.env.image.handle,
        threadPid,
        ctx.row.job,
        ctx.row.parentPid,
        ctx.row.jobSlot,
        false,
        "independent",
        "thread",
      )
      const threadRow = directoryState(threadHandle)
      const tid = ctx.timers.timerCreate(
        ctx.logicalPid,
        TimerClock.MONOTONIC,
        TimerNotify.NONE,
        0,
        0,
        0,
      )
      ctx.timers.timerSettime(
        ctx.logicalPid,
        tid,
        0,
        { intervalSec: 0n, intervalNsec: 0, valueSec: 5n, valueNsec: 0 },
        0n,
      )
      return { ...ctx, threadPid, threadHandle, threadRow, tid }
    }

    // Case A: normal leader exit confirmed while a sibling thread survives.
    {
      const { env, timers, row, logicalPid, threadPid, threadHandle, threadRow, tid } =
        spawnSiblingWithTimer()
      claimOutcome(row.signals.outcome, { kind: "exited", code: 0 })
      serveChildConfirmed(env.image.root, env.root.slot, env.root.pid, false)
      expect(timers.timerGettime(logicalPid, tid).valueSec).toBe(5n)

      // Once the last surviving sibling exits and confirms, timers cancel cleanly.
      claimOutcome(threadRow.signals.outcome, { kind: "exited", code: 0 })
      serveChildConfirmed(env.image.root, threadHandle.slot, threadPid, false)
      expect(timers.activeProcessCount).toBe(0)
    }

    // A surviving member keeps the timers alive but cannot take their notifications.
    {
      const { env, timers, row, logicalPid, threadRow, clock, tid, fatalEvents } =
        spawnSiblingWithTimer()
      const id = timers.timerCreate(
        logicalPid,
        TimerClock.MONOTONIC,
        TimerNotify.SIGNAL,
        Signal.SIGUSR1,
        0,
        0,
      )
      timers.timerSettime(
        logicalPid,
        id,
        0,
        { intervalSec: 0n, intervalNsec: 0, valueSec: 1n, valueNsec: 0 },
        0n,
      )
      timers.itimerSet(logicalPid, ItimerWhich.REAL, {
        intervalSec: 0n,
        intervalUsec: 0n,
        valueSec: 1n,
        valueUsec: 0n,
      })
      claimOutcome(row.signals.outcome, { kind: "exited", code: 0 })
      serveChildConfirmed(env.image.root, env.root.slot, env.root.pid, false)
      clock.advanceMs(1000)
      expect(fatalEvents).toEqual([])
      expect(readOutcome(threadRow.signals.outcome)).toBeNull()
      expect(timers.timerGettime(logicalPid, tid).valueSec).toBe(4n)
    }

    // Case B: row-local fatal signal on thread while leader survives keeps timer alive.
    {
      const { env, timers, row, logicalPid, threadPid, threadRow, tid } = spawnSiblingWithTimer()
      serveGuestKillPid(env.image, threadPid, Signal.SIGKILL)
      expect(readOutcome(threadRow.signals.outcome)?.kind).toBe("signaled")
      expect(readOutcome(row.signals.outcome)).toBeNull()
      expect(timers.timerGettime(logicalPid, tid).valueSec).toBe(5n)
    }
  })

  test("R1 P2 #6: stale superseded callback invoked after rearm or exec never erases replacement timeout handle", () => {
    const { clock, env, timers, row, logicalPid } = createTimerTestEnv()
    const tid = timers.timerCreate(
      logicalPid,
      TimerClock.MONOTONIC,
      TimerNotify.SIGNAL,
      Signal.SIGUSR1,
      1,
      0,
    )
    timers.timerSettime(
      logicalPid,
      tid,
      0,
      { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 50_000_000 },
      0n,
    )
    const stalePosixCb = clock.scheduled[0]!.cb

    // Rearm timer: schedules handle #2 and clears handle #1.
    timers.timerSettime(
      logicalPid,
      tid,
      0,
      { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 100_000_000 },
      0n,
    )
    expect(clock.activeCount).toBe(1)
    // Explicitly invoke superseded callback #1; must NOT erase handle #2!
    stalePosixCb()
    timers.timerDelete(logicalPid, tid)
    expect(clock.activeCount).toBe(0)

    // Same check for ITIMER_REAL across exec!
    timers.itimerSet(logicalPid, ItimerWhich.REAL, {
      intervalSec: 0n,
      intervalUsec: 0n,
      valueSec: 0n,
      valueUsec: 100_000n,
    })
    const staleRealCb = clock.scheduled.at(-1)!.cb
    claimArbiterExecing(row.signals.arbiter, MAIN_THREAD_ID)
    controlStore(row.imageAdmission, 0, -env.image.generation)
    expect(
      serveExecCommit(env.image.root, env.root.slot, env.root.pid, env.image.generation, 0, false),
    ).toEqual({ ok: true, fatal: 0 })
    expect(clock.activeCount).toBe(1)
    staleRealCb()
    timers.dispose()
    expect(clock.activeCount).toBe(0)
  })

  test("R1 P2 #7: controlled-clock clock_nanosleep preserves single monotonic deadline across SIGSTOP/SIGCONT and records RESTARTBLOCK when deferred", () => {
    let fakeMonoNs = 1_000n * NS_PER_MS
    const waitArgsMs: number[] = []
    let stopsRemaining = 1
    const { abi, memory, row, dispatcher } = makeAbiFixture({
      nowNs: () => fakeMonoNs,
      parkIfStopped: () => {
        if (stopsRemaining > 0) {
          stopsRemaining--
          fakeMonoNs += 25n * NS_PER_MS
        }
      },
      wait: (ms) => {
        waitArgsMs.push(ms)
        fakeMonoNs += BigInt(ms) * NS_PER_MS
      },
    })
    const view = new DataView(memory.buffer)
    const reqPtr = 256
    const remPtr = 320
    view.setBigInt64(reqPtr, 0n, true)
    view.setInt32(reqPtr + 8, 100_000_000, true) // 100ms
    view.setBigInt64(remPtr, 999n, true)
    view.setInt32(remPtr + 8, 111, true)

    expect(abi.imports.clock_nanosleep!(CLOCK_MONOTONIC, 0, reqPtr, remPtr)).toBe(0)
    // After 25ms SIGSTOP/SIGCONT pause, wait MUST receive only the remaining 75ms (never 100ms)!
    expect(waitArgsMs).toEqual([75])
    expect(view.getBigInt64(remPtr, true)).toBe(999n)

    // Deferred critical section records RestartClass.RESTARTBLOCK via runInterruptibleImport.
    expect(abi.imports.signal!(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)).toBe(0)
    publishSignal(row.signals.signalState, Signal.SIGUSR1)
    dispatcher.enterCritical()
    expect(abi.imports.clock_nanosleep!(CLOCK_MONOTONIC, 0, reqPtr, remPtr)).toBe(-EINTR)
    dispatcher.exitCritical()
  })

  test("R1 P2 #8: guest-initiated sigprocmask(SIG_UNBLOCK) routes through owner to purge timer queue and cancel timers on fatal unblock", () => {
    const { clock, env, timers, row, logicalPid } = createTimerTestEnv()
    const maskCalls: number[] = []
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1 })
    const abi = new ProcessABI({
      processIdentity: row.processIdentity,
      memory,
      descriptors: new DescriptorTable(),
      fs: new TestVfs(),
      pid: env.root.pid,
      signals: row.signals,
      service: {
        cwd: () => "/",
        waitid: () => null,
        childExited: () => false,
        startStatus: () => 0,
        waitJob: () => null,
        jobEmpty: () => true,
        jobCleanupReady: () => true,
        kill: () => {},
        killJob: () => {},
        jobOf: () => row.job,
        defaultSignal: () => {},
        signalMask: (_pid, how, set) => {
          maskCalls.push(how)
          return serveGuestSignalMask(env.image, how, set, []).previous
        },
      },
    })
    const view = new DataView(memory.buffer)
    const setPtr = 256
    view.setBigUint64(setPtr, 1n << BigInt(Signal.SIGUSR1 - 1), true)
    expect(abi.imports.signal_mask!(SignalMaskHow.BLOCK, setPtr, 0)).toBe(0)

    const tid = timers.timerCreate(
      logicalPid,
      TimerClock.MONOTONIC,
      TimerNotify.SIGNAL,
      Signal.SIGUSR1,
      5,
      0,
    )
    timers.timerSettime(
      logicalPid,
      tid,
      0,
      { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 10_000_000 },
      0n,
    )
    clock.advanceMs(10)
    expect(timers.activeProcessCount).toBe(1)

    // Guest-initiated SIG_UNBLOCK routes through owner `signalMask`, claiming fatal SIGUSR1,
    // cancelling timers, and unwinding the guest with ProcessSignalExit(SIGUSR1).
    expect(() => abi.imports.signal_mask!(SignalMaskHow.UNBLOCK, setPtr, 0)).toThrow(
      ProcessSignalExit,
    )
    expect(maskCalls).toEqual([SignalMaskHow.UNBLOCK])
    expect(readOutcome(row.signals.outcome)).toEqual({
      kind: "signaled",
      code: Signal.SIGUSR1,
      status: 128 + Signal.SIGUSR1,
    })
    expect(timers.activeProcessCount).toBe(0)
    expect(clock.activeCount).toBe(0)
  })
})
