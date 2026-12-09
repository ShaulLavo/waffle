import { objectFreeze } from "../intrinsics/core.js";
import type { TtyCaller } from "./caller.js";
import type { TtyParkContext } from "./controller.js";
import type { Termios, TtyRole } from "./table.js";

/** Which blocked tty call a parked waiter is: a read, a write or a drain. */
export const TtyWaiterKind = objectFreeze({
  READ: "read",
  WRITE: "write",
  DRAIN: "drain",
} as const);

export interface ReadWaiter {
  readonly kind: typeof TtyWaiterKind.READ;
  readonly imageKey: number;
  readonly caller: TtyCaller;
  readonly role: TtyRole;
  readonly maxBytes: number;
  readonly keepOpenOnSlaveHup: boolean;
  readonly park: TtyParkContext;
  timer?: ReturnType<typeof setTimeout>;
  timerStarted: boolean;
  timerExpired: boolean;
  lastInputEpoch: number;
  lastInputResetEpoch: number;
  lastTermiosEpoch: number;
  interrupted: boolean;
  settled: boolean;
}

export interface WriteWaiter {
  readonly kind: typeof TtyWaiterKind.WRITE;
  readonly imageKey: number;
  readonly caller: TtyCaller;
  readonly role: TtyRole;
  readonly bytes: Uint8Array;
  readonly park: TtyParkContext;
  interrupted: boolean;
  settled: boolean;
}

export interface DrainWaiter {
  readonly kind: typeof TtyWaiterKind.DRAIN;
  readonly imageKey: number;
  readonly caller: TtyCaller;
  readonly role: TtyRole;
  readonly termios?: Termios;
  readonly flushInput: boolean;
  readonly park: TtyParkContext;
  interrupted: boolean;
  settled: boolean;
}

export type TtyWaiter = ReadWaiter | WriteWaiter | DrainWaiter;
