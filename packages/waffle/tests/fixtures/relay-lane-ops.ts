import { guestModule } from "./publication-wasm.js";

/** What a relay test asks the lane on the other thread to do. */
export const RelayLaneOp = {
  READ: "read",
  WRITE: "write",
  CLOSE: "close",
  DUP: "dup",
  READINESS: "readiness",
  /** The kernel slot (`fd`, incarnation) the lane's descriptor `fd` binds. */
  SLOT: "slot",
  /** One `ENDPOINT_IO` on `slot`, straight through the relay client. */
  RELAY: "relay",
  /**
   * One nonblocking read of `fd`'s stream, past the WASI layer's own right check, as a transfer
   * that passed that check before another lane narrowed the slot does.
   */
  STREAM_READ: "stream-read",
  /** One `poll_oneoff` for `fd` readable, with no timeout. */
  POLL: "poll",
  SPAWN: "spawn",
  EXEC: "exec",
} as const;
export type RelayLaneOpName = (typeof RelayLaneOp)[keyof typeof RelayLaneOp];

/** The relay client operation a `RelayLaneOp.RELAY` request makes. */
export const RelayIo = {
  READ: "read",
  WRITE: "write",
  POLL: "poll",
} as const;
export type RelayIoName = (typeof RelayIo)[keyof typeof RelayIo];

/** The relay lane's wait cells, one Int32 each in the control buffer the test shares with it. */
export const RelayControl = {
  /** Non-zero: a signal is pending, so a blocked transfer returns EINTR. */
  INTERRUPT: 0,
  /** Non-zero: the job is stopped, so a transfer parks until it clears. */
  STOP: 1,
} as const;
export const RELAY_CONTROL_BYTES = 8;

export interface RelaySlotRef {
  readonly fd: number;
  readonly incarnation: number;
}

export interface RelayLaneRequest {
  readonly type: "op";
  readonly op: RelayLaneOpName;
  readonly fd: number;
  readonly count?: number;
  readonly text?: string;
  readonly io?: RelayIoName;
  readonly slot?: RelaySlotRef;
}

/** What a `RelayLaneOp.RELAY` transfer returned: bytes or a negative errno, or readiness. */
export interface RelayIoResult {
  readonly result?: number;
  readonly text?: string;
  readonly error?: number;
}

/** What a `RelayLaneOp.POLL` returned: its errno, and each event's type. */
export interface PollResult {
  readonly errno: number;
  readonly events: readonly number[];
}

/** A spawn or exec attempt: the process errno it was refused with, or `0`. */
export interface ProcessAttempt {
  readonly errno: number;
  readonly posted: number;
}

/** The Preview 1 calls both relay test lanes make. */
export function relayLanePreview1(): WebAssembly.Module {
  return guestModule("wasi_snapshot_preview1", [
    { name: "fd_read", parameters: ["i32", "i32", "i32", "i32"] },
    { name: "fd_write", parameters: ["i32", "i32", "i32", "i32"] },
    { name: "fd_close", parameters: ["i32"] },
    { name: "fd_fdstat_set_rights", parameters: ["i32", "i64", "i64"] },
    { name: "poll_oneoff", parameters: ["i32", "i32", "i32", "i32"] },
  ]);
}
