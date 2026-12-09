import {
  DataViewConstructor,
  dataViewGetBigInt64,
  dataViewGetInt32,
  dataViewGetUint32,
  dataViewSetBigInt64,
  dataViewSetInt32,
  dataViewSetUint32,
  objectFreeze,
  typedArrayBuffer,
  typedArrayByteLength,
  typedArrayByteOffset,
  Uint8ArrayConstructor,
} from "../intrinsics.ts";
import { ProcessErrno, ProcessError } from "../types.js";

const REQUEST_VERSION = 1;

export const TimerOwnerRequestKind = objectFreeze({
  ITIMER_GET: 25,
  ITIMER_SET: 26,
  TIMER_CREATE: 27,
  TIMER_SETTIME: 28,
  TIMER_GETTIME: 29,
  TIMER_GETOVERRUN: 30,
  TIMER_DELETE: 31,
  CLAIM_TIMER_SIGNAL: 32,
} as const);

export const ItimerWhich = objectFreeze({
  REAL: 0,
  VIRTUAL: 1,
  PROF: 2,
} as const);

export const TimerClock = objectFreeze({
  REALTIME: 0,
  MONOTONIC: 1,
} as const);

export const TimerNotify = objectFreeze({
  SIGNAL: 0,
  NONE: 1,
  THREAD: 2,
  THREAD_ID: 4,
} as const);

/** Internal `timer_create` notify flag set by libc when `sevp == NULL` (`sival_int = timer_id`). */
export const TIMER_DEFAULT_SIVAL_FLAG = 0x100;
export const TIMER_ABSTIME = 1;
export const MAX_HOST_TIMEOUT_MS = 0x7fffffff;
export const DELAYTIMER_MAX = 0x7fffffff;
export const MAX_POSIX_TIMERS = 64;
export const SI_TIMER = -2;

export const RAW_TIMESPEC_BYTES = 16;
export const RAW_ITIMERVAL_BYTES = 32;
export const RAW_ITIMERSPEC_BYTES = 32;
const CLAIM_TIMER_REPLY_BYTES = 16;

export interface RawItimerval {
  readonly intervalSec: bigint;
  readonly intervalUsec: bigint;
  readonly valueSec: bigint;
  readonly valueUsec: bigint;
}

export interface RawItimerspec {
  readonly intervalSec: bigint;
  readonly intervalNsec: number;
  readonly valueSec: bigint;
  readonly valueNsec: number;
}

export interface ClaimedTimerSignal {
  readonly timerId: number;
  readonly sivalLo: number;
  readonly sivalHi: number;
  readonly overrun: number;
}

export type DecodedTimerOwnerRequest =
  | { readonly kind: typeof TimerOwnerRequestKind.ITIMER_GET; readonly which: number }
  | {
      readonly kind: typeof TimerOwnerRequestKind.ITIMER_SET;
      readonly which: number;
      readonly value: RawItimerval;
    }
  | {
      readonly kind: typeof TimerOwnerRequestKind.TIMER_CREATE;
      readonly clockId: number;
      readonly notify: number;
      readonly signo: number;
      readonly sivalLo: number;
      readonly sivalHi: number;
    }
  | {
      readonly kind: typeof TimerOwnerRequestKind.TIMER_SETTIME;
      readonly timerId: number;
      readonly flags: number;
      readonly value: RawItimerspec;
      readonly callerMonoOriginNs: bigint;
    }
  | { readonly kind: typeof TimerOwnerRequestKind.TIMER_GETTIME; readonly timerId: number }
  | { readonly kind: typeof TimerOwnerRequestKind.TIMER_GETOVERRUN; readonly timerId: number }
  | { readonly kind: typeof TimerOwnerRequestKind.TIMER_DELETE; readonly timerId: number }
  | { readonly kind: typeof TimerOwnerRequestKind.CLAIM_TIMER_SIGNAL; readonly signo: number };

const malformed = () => new ProcessError(ProcessErrno.INVAL, "malformed timer owner frame");

function frameView(size: number, kind: number): { bytes: Uint8Array; view: DataView } {
  const bytes = new Uint8ArrayConstructor(size);
  const view = new DataViewConstructor(typedArrayBuffer(bytes), 0, size);
  bytes[0] = REQUEST_VERSION;
  bytes[1] = kind;
  return { bytes, view };
}

function viewOf(bytes: Uint8Array, expected: number): DataView {
  if (typedArrayByteLength(bytes) !== expected) throw malformed();
  return new DataViewConstructor(typedArrayBuffer(bytes), typedArrayByteOffset(bytes), expected);
}

export function encodeOwnerItimerGet(which: number): Uint8Array {
  const { bytes, view } = frameView(6, TimerOwnerRequestKind.ITIMER_GET);
  dataViewSetInt32(view, 2, which | 0, true);
  return bytes;
}

export function encodeOwnerItimerSet(which: number, value: RawItimerval): Uint8Array {
  const { bytes, view } = frameView(38, TimerOwnerRequestKind.ITIMER_SET);
  dataViewSetInt32(view, 2, which | 0, true);
  dataViewSetBigInt64(view, 6, value.intervalSec, true);
  dataViewSetBigInt64(view, 14, value.intervalUsec, true);
  dataViewSetBigInt64(view, 22, value.valueSec, true);
  dataViewSetBigInt64(view, 30, value.valueUsec, true);
  return bytes;
}

export function encodeOwnerTimerCreate(
  clockId: number,
  notify: number,
  signo: number,
  sivalLo: number,
  sivalHi: number,
): Uint8Array {
  const { bytes, view } = frameView(22, TimerOwnerRequestKind.TIMER_CREATE);
  dataViewSetInt32(view, 2, clockId | 0, true);
  dataViewSetInt32(view, 6, notify | 0, true);
  dataViewSetInt32(view, 10, signo | 0, true);
  dataViewSetUint32(view, 14, sivalLo >>> 0, true);
  dataViewSetUint32(view, 18, sivalHi >>> 0, true);
  return bytes;
}

export function encodeOwnerTimerSettime(
  timerId: number,
  flags: number,
  value: RawItimerspec,
  callerMonoOriginNs: bigint,
): Uint8Array {
  const { bytes, view } = frameView(42, TimerOwnerRequestKind.TIMER_SETTIME);
  dataViewSetInt32(view, 2, timerId | 0, true);
  dataViewSetInt32(view, 6, flags | 0, true);
  dataViewSetBigInt64(view, 10, value.intervalSec, true);
  dataViewSetInt32(view, 18, value.intervalNsec | 0, true);
  dataViewSetBigInt64(view, 22, value.valueSec, true);
  dataViewSetInt32(view, 30, value.valueNsec | 0, true);
  dataViewSetBigInt64(view, 34, callerMonoOriginNs, true);
  return bytes;
}

export function encodeOwnerTimerGettime(timerId: number): Uint8Array {
  const { bytes, view } = frameView(6, TimerOwnerRequestKind.TIMER_GETTIME);
  dataViewSetInt32(view, 2, timerId | 0, true);
  return bytes;
}

export function encodeOwnerTimerGetoverrun(timerId: number): Uint8Array {
  const { bytes, view } = frameView(6, TimerOwnerRequestKind.TIMER_GETOVERRUN);
  dataViewSetInt32(view, 2, timerId | 0, true);
  return bytes;
}

export function encodeOwnerTimerDelete(timerId: number): Uint8Array {
  const { bytes, view } = frameView(6, TimerOwnerRequestKind.TIMER_DELETE);
  dataViewSetInt32(view, 2, timerId | 0, true);
  return bytes;
}

export function encodeOwnerClaimTimerSignal(signo: number): Uint8Array {
  const { bytes, view } = frameView(6, TimerOwnerRequestKind.CLAIM_TIMER_SIGNAL);
  dataViewSetInt32(view, 2, signo | 0, true);
  return bytes;
}

export function isTimerOwnerRequestKind(kind: number): boolean {
  return (
    kind >= TimerOwnerRequestKind.ITIMER_GET && kind <= TimerOwnerRequestKind.CLAIM_TIMER_SIGNAL
  );
}

export function decodeTimerOwnerRequestFrame(
  kind: number,
  bytes: Uint8Array,
  frameLength: number,
): DecodedTimerOwnerRequest {
  const view = new DataViewConstructor(
    typedArrayBuffer(bytes),
    typedArrayByteOffset(bytes),
    frameLength,
  );
  switch (kind) {
    case TimerOwnerRequestKind.ITIMER_GET:
      if (frameLength !== 6) throw malformed();
      return { kind, which: dataViewGetInt32(view, 2, true) };
    case TimerOwnerRequestKind.ITIMER_SET:
      if (frameLength !== 38) throw malformed();
      return {
        kind,
        which: dataViewGetInt32(view, 2, true),
        value: {
          intervalSec: dataViewGetBigInt64(view, 6, true),
          intervalUsec: dataViewGetBigInt64(view, 14, true),
          valueSec: dataViewGetBigInt64(view, 22, true),
          valueUsec: dataViewGetBigInt64(view, 30, true),
        },
      };
    case TimerOwnerRequestKind.TIMER_CREATE:
      if (frameLength !== 22) throw malformed();
      return {
        kind,
        clockId: dataViewGetInt32(view, 2, true),
        notify: dataViewGetInt32(view, 6, true),
        signo: dataViewGetInt32(view, 10, true),
        sivalLo: dataViewGetUint32(view, 14, true),
        sivalHi: dataViewGetUint32(view, 18, true),
      };
    case TimerOwnerRequestKind.TIMER_SETTIME:
      if (frameLength !== 42) throw malformed();
      return {
        kind,
        timerId: dataViewGetInt32(view, 2, true),
        flags: dataViewGetInt32(view, 6, true),
        value: {
          intervalSec: dataViewGetBigInt64(view, 10, true),
          intervalNsec: dataViewGetInt32(view, 18, true),
          valueSec: dataViewGetBigInt64(view, 22, true),
          valueNsec: dataViewGetInt32(view, 30, true),
        },
        callerMonoOriginNs: dataViewGetBigInt64(view, 34, true),
      };
    case TimerOwnerRequestKind.TIMER_GETTIME:
    case TimerOwnerRequestKind.TIMER_GETOVERRUN:
    case TimerOwnerRequestKind.TIMER_DELETE:
      if (frameLength !== 6) throw malformed();
      return { kind, timerId: dataViewGetInt32(view, 2, true) };
    case TimerOwnerRequestKind.CLAIM_TIMER_SIGNAL:
      if (frameLength !== 6) throw malformed();
      return { kind, signo: dataViewGetInt32(view, 2, true) };
    default:
      throw malformed();
  }
}

export function encodeItimervalReply(val: RawItimerval): Uint8Array {
  const bytes = new Uint8ArrayConstructor(RAW_ITIMERVAL_BYTES);
  const view = new DataViewConstructor(typedArrayBuffer(bytes), 0, RAW_ITIMERVAL_BYTES);
  dataViewSetBigInt64(view, 0, val.intervalSec, true);
  dataViewSetBigInt64(view, 8, val.intervalUsec, true);
  dataViewSetBigInt64(view, 16, val.valueSec, true);
  dataViewSetBigInt64(view, 24, val.valueUsec, true);
  return bytes;
}

export function decodeItimervalReply(bytes: Uint8Array): RawItimerval {
  const view = viewOf(bytes, RAW_ITIMERVAL_BYTES);
  return {
    intervalSec: dataViewGetBigInt64(view, 0, true),
    intervalUsec: dataViewGetBigInt64(view, 8, true),
    valueSec: dataViewGetBigInt64(view, 16, true),
    valueUsec: dataViewGetBigInt64(view, 24, true),
  };
}

export function encodeItimerspecReply(val: RawItimerspec): Uint8Array {
  const bytes = new Uint8ArrayConstructor(RAW_ITIMERSPEC_BYTES);
  const view = new DataViewConstructor(typedArrayBuffer(bytes), 0, RAW_ITIMERSPEC_BYTES);
  dataViewSetBigInt64(view, 0, val.intervalSec, true);
  dataViewSetInt32(view, 8, val.intervalNsec | 0, true);
  dataViewSetInt32(view, 12, 0, true);
  dataViewSetBigInt64(view, 16, val.valueSec, true);
  dataViewSetInt32(view, 24, val.valueNsec | 0, true);
  dataViewSetInt32(view, 28, 0, true);
  return bytes;
}

export function decodeItimerspecReply(bytes: Uint8Array): RawItimerspec {
  const view = viewOf(bytes, RAW_ITIMERSPEC_BYTES);
  return {
    intervalSec: dataViewGetBigInt64(view, 0, true),
    intervalNsec: dataViewGetInt32(view, 8, true),
    valueSec: dataViewGetBigInt64(view, 16, true),
    valueNsec: dataViewGetInt32(view, 24, true),
  };
}

export function encodeClaimTimerSignalReply(claimed: ClaimedTimerSignal): Uint8Array {
  const bytes = new Uint8ArrayConstructor(CLAIM_TIMER_REPLY_BYTES);
  const view = new DataViewConstructor(typedArrayBuffer(bytes), 0, CLAIM_TIMER_REPLY_BYTES);
  dataViewSetInt32(view, 0, claimed.timerId | 0, true);
  dataViewSetUint32(view, 4, claimed.sivalLo >>> 0, true);
  dataViewSetUint32(view, 8, claimed.sivalHi >>> 0, true);
  dataViewSetInt32(view, 12, claimed.overrun | 0, true);
  return bytes;
}

export function decodeClaimTimerSignalReply(bytes: Uint8Array): ClaimedTimerSignal {
  const view = viewOf(bytes, CLAIM_TIMER_REPLY_BYTES);
  return {
    timerId: dataViewGetInt32(view, 0, true),
    sivalLo: dataViewGetUint32(view, 4, true),
    sivalHi: dataViewGetUint32(view, 8, true),
    overrun: dataViewGetInt32(view, 12, true),
  };
}
