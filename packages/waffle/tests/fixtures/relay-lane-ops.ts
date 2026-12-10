import { guestModule } from "./publication-wasm.js";

/** What a relay test asks the lane on the other thread to do. */
export const RelayLaneOp = {
  READ: "read",
  WRITE: "write",
  CLOSE: "close",
  DUP: "dup",
  READINESS: "readiness",
} as const;
export type RelayLaneOpName = (typeof RelayLaneOp)[keyof typeof RelayLaneOp];

export interface RelayLaneRequest {
  readonly type: "op";
  readonly op: RelayLaneOpName;
  readonly fd: number;
  readonly count?: number;
  readonly text?: string;
}

/** The Preview 1 calls both relay test lanes make. */
export function relayLanePreview1(): WebAssembly.Module {
  return guestModule("wasi_snapshot_preview1", [
    { name: "fd_read", parameters: ["i32", "i32", "i32", "i32"] },
    { name: "fd_write", parameters: ["i32", "i32", "i32", "i32"] },
    { name: "fd_close", parameters: ["i32"] },
  ]);
}
