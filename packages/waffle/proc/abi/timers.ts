import { EINTR, ENOSYS } from "../../core/control/errno.js";
import {
  RestartClass,
  RestartError,
  runInterruptibleImport,
} from "../../core/control/signal-restart.js";
import {
  CLOCK_MONOTONIC,
  CLOCK_REALTIME,
  monotonicOriginNs,
  nowNs,
  type SupportedClock,
} from "../../core/wasi/constants.js";
import { type ControlCells, controlLoad, controlWait } from "../control.js";
import {
  dataViewGetBigInt64,
  dataViewGetInt32,
  dataViewSetBigInt64,
  dataViewSetInt32,
} from "../intrinsics.ts";
import {
  ItimerWhich,
  MAX_HOST_TIMEOUT_MS,
  RAW_ITIMERSPEC_BYTES,
  RAW_ITIMERVAL_BYTES,
  RAW_TIMESPEC_BYTES,
  TIMER_ABSTIME,
  type RawItimerspec,
  type RawItimerval,
} from "../owner/timer-codec.js";
import { signalPending, type SignalView } from "../signals.js";
import { ProcessErrno } from "../types.js";
import type { SignalDispatcher } from "./signal-dispatcher.js";

const NS_PER_MS = 1_000_000n;
const NS_PER_SEC = 1_000_000_000n;
const CLOCK_PROCESS_CPUTIME_ID = 2;
const CLOCK_THREAD_CPUTIME_ID = 3;

export interface TimerService {
  itimerGet?(pid: number, which: number): RawItimerval;
  itimerSet?(pid: number, which: number, value: RawItimerval): RawItimerval;
  timerCreate?(
    pid: number,
    clockId: number,
    notify: number,
    signo: number,
    sivalLo: number,
    sivalHi: number,
  ): number;
  timerSettime?(
    pid: number,
    timerId: number,
    flags: number,
    value: RawItimerspec,
    callerMonoOriginNs: bigint,
  ): RawItimerspec;
  timerGettime?(pid: number, timerId: number): RawItimerspec;
  timerGetoverrun?(pid: number, timerId: number): number;
  timerDelete?(pid: number, timerId: number): void;
}

export interface TimerAbiHost {
  readonly pid: number;
  readonly service: TimerService;
  readonly signalView: SignalView;
  readonly dispatcher?: SignalDispatcher;
  readonly park?: Int32Array;
  readonly wake?: Int32Array;
  readonly wait?: (milliseconds: number, word: ControlCells, expected: number) => void;
  readonly inChildMode: () => boolean;
  readonly hasPendingLanding: () => boolean;
  readonly checkFatal: () => void;
  readonly parkIfStopped?: () => void;
  readonly view: (ptr: number, length: number) => DataView;
  readonly nowNs?: (clockId: SupportedClock) => bigint;
  readonly monotonicOriginNs?: () => bigint;
}

function readRawItimerval(view: DataView): RawItimerval {
  return {
    intervalSec: dataViewGetBigInt64(view, 0, true),
    intervalUsec: dataViewGetBigInt64(view, 8, true),
    valueSec: dataViewGetBigInt64(view, 16, true),
    valueUsec: dataViewGetBigInt64(view, 24, true),
  };
}

function writeRawItimerval(view: DataView, val: RawItimerval): void {
  dataViewSetBigInt64(view, 0, val.intervalSec, true);
  dataViewSetBigInt64(view, 8, val.intervalUsec, true);
  dataViewSetBigInt64(view, 16, val.valueSec, true);
  dataViewSetBigInt64(view, 24, val.valueUsec, true);
}

function readRawItimerspec(view: DataView): RawItimerspec {
  return {
    intervalSec: dataViewGetBigInt64(view, 0, true),
    intervalNsec: dataViewGetInt32(view, 8, true),
    valueSec: dataViewGetBigInt64(view, 16, true),
    valueNsec: dataViewGetInt32(view, 24, true),
  };
}

function writeRawItimerspec(view: DataView, val: RawItimerspec): void {
  dataViewSetBigInt64(view, 0, val.intervalSec, true);
  dataViewSetInt32(view, 8, val.intervalNsec | 0, true);
  dataViewSetInt32(view, 12, 0, true);
  dataViewSetBigInt64(view, 16, val.valueSec, true);
  dataViewSetInt32(view, 24, val.valueNsec | 0, true);
  dataViewSetInt32(view, 28, 0, true);
}

function writeRawTimespec(view: DataView, ns: bigint): void {
  const clamped = ns > 0n ? ns : 0n;
  dataViewSetBigInt64(view, 0, clamped / NS_PER_SEC, true);
  dataViewSetInt32(view, 8, Number(clamped % NS_PER_SEC), true);
  dataViewSetInt32(view, 12, 0, true);
}

function validateWhich(which: number): number {
  if (which === ItimerWhich.REAL) return 0;
  if (which === ItimerWhich.VIRTUAL || which === ItimerWhich.PROF) return -ProcessErrno.NOTSUP;
  return -ProcessErrno.INVAL;
}

function validRawTimeval(sec: bigint, usec: bigint): boolean {
  return sec >= 0n && usec >= 0n && usec < 1_000_000n;
}

function nsToWaitMs(remainingNs: bigint): number {
  if (remainingNs <= 0n) return 0;
  const msBig = (remainingNs + NS_PER_MS - 1n) / NS_PER_MS;
  return msBig > BigInt(MAX_HOST_TIMEOUT_MS) ? MAX_HOST_TIMEOUT_MS : Number(msBig);
}

const ZERO_ITIMERVAL: RawItimerval = {
  intervalSec: 0n,
  intervalUsec: 0n,
  valueSec: 0n,
  valueUsec: 0n,
};

export function runItimerGet(host: TimerAbiHost, which: number, outPtr: number): number {
  const err = validateWhich(which);
  if (err !== 0) return err;
  const outView = host.view(outPtr, RAW_ITIMERVAL_BYTES);
  if (host.inChildMode()) {
    writeRawItimerval(outView, ZERO_ITIMERVAL);
    return 0;
  }
  if (!host.service.itimerGet) return -ENOSYS;
  const current = host.service.itimerGet(host.pid, which);
  writeRawItimerval(host.view(outPtr, RAW_ITIMERVAL_BYTES), current);
  return 0;
}

export function runItimerSet(
  host: TimerAbiHost,
  which: number,
  newPtr: number,
  oldPtr: number,
): number {
  const err = validateWhich(which);
  if (err !== 0) return err;
  const next = readRawItimerval(host.view(newPtr, RAW_ITIMERVAL_BYTES));
  if (oldPtr !== 0) host.view(oldPtr, RAW_ITIMERVAL_BYTES);
  if (
    !validRawTimeval(next.valueSec, next.valueUsec) ||
    !validRawTimeval(next.intervalSec, next.intervalUsec)
  ) {
    return -ProcessErrno.INVAL;
  }
  if (host.inChildMode()) {
    if (next.valueSec !== 0n || next.valueUsec !== 0n) return -ENOSYS;
    if (oldPtr !== 0) writeRawItimerval(host.view(oldPtr, RAW_ITIMERVAL_BYTES), ZERO_ITIMERVAL);
    return 0;
  }
  if (!host.service.itimerSet) return -ENOSYS;
  const previous = host.service.itimerSet(host.pid, which, next);
  if (oldPtr !== 0) writeRawItimerval(host.view(oldPtr, RAW_ITIMERVAL_BYTES), previous);
  return 0;
}

export function runTimerCreate(
  host: TimerAbiHost,
  clockId: number,
  notify: number,
  signo: number,
  sivalLo: number,
  sivalHi: number,
  outIdPtr: number,
): number {
  host.view(outIdPtr, 4);
  if (host.inChildMode()) return -ENOSYS;
  if (!host.service.timerCreate) return -ENOSYS;
  const id = host.service.timerCreate(host.pid, clockId, notify, signo, sivalLo, sivalHi);
  dataViewSetInt32(host.view(outIdPtr, 4), 0, id | 0, true);
  return 0;
}

export function runTimerSettime(
  host: TimerAbiHost,
  timerId: number,
  flags: number,
  newPtr: number,
  oldPtr: number,
): number {
  const next = readRawItimerspec(host.view(newPtr, RAW_ITIMERSPEC_BYTES));
  if (oldPtr !== 0) host.view(oldPtr, RAW_ITIMERSPEC_BYTES);
  if (host.inChildMode()) return -ProcessErrno.INVAL;
  if (!host.service.timerSettime) return -ENOSYS;
  const callerMonoOriginNs =
    (flags & TIMER_ABSTIME) !== 0 ? (host.monotonicOriginNs ?? monotonicOriginNs)() : 0n;
  const previous = host.service.timerSettime(host.pid, timerId, flags, next, callerMonoOriginNs);
  if (oldPtr !== 0) writeRawItimerspec(host.view(oldPtr, RAW_ITIMERSPEC_BYTES), previous);
  return 0;
}

export function runTimerGettime(host: TimerAbiHost, timerId: number, outPtr: number): number {
  host.view(outPtr, RAW_ITIMERSPEC_BYTES);
  if (host.inChildMode()) return -ProcessErrno.INVAL;
  if (!host.service.timerGettime) return -ENOSYS;
  const current = host.service.timerGettime(host.pid, timerId);
  writeRawItimerspec(host.view(outPtr, RAW_ITIMERSPEC_BYTES), current);
  return 0;
}

export function runTimerGetoverrun(host: TimerAbiHost, timerId: number): number {
  if (host.inChildMode()) return -ProcessErrno.INVAL;
  if (!host.service.timerGetoverrun) return -ENOSYS;
  return host.service.timerGetoverrun(host.pid, timerId);
}

export function runTimerDelete(host: TimerAbiHost, timerId: number): number {
  if (host.inChildMode()) return -ProcessErrno.INVAL;
  if (!host.service.timerDelete) return -ENOSYS;
  host.service.timerDelete(host.pid, timerId);
  return 0;
}

/**
 * Interruptible POSIX `clock_nanosleep` (`RestartClass.RESTARTBLOCK`):
 * - Relative sleeps use one `CLOCK_MONOTONIC` deadline across spurious wakes and `SIGSTOP`/`SIGCONT`.
 * - `TIMER_ABSTIME` uses the requested clock directly and ignores `remPtr`.
 * - Snapshots remaining time strictly before signal handler dispatch and uses canonical
 *   `runInterruptibleImport` (`RestartClass.RESTARTBLOCK`) so `SA_RESTART` never restarts it.
 */
export function runClockNanosleep(
  host: TimerAbiHost,
  clockId: number,
  flags: number,
  reqPtr: number,
  remPtr: number,
): number {
  if ((flags & ~TIMER_ABSTIME) !== 0) return -ProcessErrno.INVAL;
  if (clockId === CLOCK_PROCESS_CPUTIME_ID || clockId === CLOCK_THREAD_CPUTIME_ID) {
    return -ProcessErrno.NOTSUP;
  }
  if (clockId !== CLOCK_REALTIME && clockId !== CLOCK_MONOTONIC) {
    return -ProcessErrno.INVAL;
  }
  const reqView = host.view(reqPtr, RAW_TIMESPEC_BYTES);
  const sec = dataViewGetBigInt64(reqView, 0, true);
  const nsec = dataViewGetInt32(reqView, 8, true);
  if (sec < 0n || nsec < 0 || nsec >= 1_000_000_000) return -ProcessErrno.INVAL;

  const isAbstime = (flags & TIMER_ABSTIME) !== 0;
  if (!isAbstime && remPtr !== 0) host.view(remPtr, RAW_TIMESPEC_BYTES);

  const readNow = host.nowNs ?? nowNs;
  const clock: SupportedClock = isAbstime ? clockId : CLOCK_MONOTONIC;
  const requestedNs = sec * NS_PER_SEC + BigInt(nsec);
  const deadlineNs = isAbstime ? requestedNs : readNow(CLOCK_MONOTONIC) + requestedNs;
  const waitWord = host.park ?? host.wake ?? host.signalView.physicalInterrupt;
  let snappedRemNs = 0n;

  return runInterruptibleImport(
    host.dispatcher,
    () => {
      for (;;) {
        const sequence = controlLoad(waitWord, 0);
        host.checkFatal();
        host.parkIfStopped?.();
        host.checkFatal();
        if (host.hasPendingLanding()) return -EINTR;
        if (signalPending(host.signalView.signals)) {
          // Snapshot remaining time strictly before invoking user handlers (`S-DESIGN.md §4.5.2`).
          snappedRemNs = !isAbstime ? deadlineNs - readNow(CLOCK_MONOTONIC) : 0n;
          throw new RestartError(RestartClass.RESTARTBLOCK);
        }
        const remainingNs = deadlineNs - readNow(clock);
        if (remainingNs <= 0n) return 0;
        const waitMs = nsToWaitMs(remainingNs);
        if (host.wait) host.wait(waitMs, waitWord, sequence);
        else controlWait(waitWord, 0, sequence, waitMs);
      }
    },
    () => {
      host.checkFatal();
      if (!isAbstime && remPtr !== 0 && !host.hasPendingLanding()) {
        writeRawTimespec(host.view(remPtr, RAW_TIMESPEC_BYTES), snappedRemNs);
      }
      return -EINTR;
    },
  );
}
