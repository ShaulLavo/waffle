import type { GpuConnection, SliceBudget, SliceResult } from "../../../browser/gpu/scheduler.js";
import { LogicalAppend } from "../../../browser/gpu/transport.js";

export type Publication = "replayed" | "suspended" | "terminal";

export interface PublishOptions {
  /** Slice budget; the default is the scheduler's 4 ms budget. */
  readonly budget?: SliceBudget;
  /** Return "suspended" once the append is done and a call is suspended, instead of waiting. */
  readonly stopAtSuspension?: boolean;
}

/** Slices one publication may take before it fails. */
export const publicationBound = 100_000;

/**
 * The reader found the ring empty with no call in progress. A slice also ends with "await"
 * after a surface present and while a call is suspended, so only an empty read counts: "idle",
 * or "await" from a slice that consumed nothing (a present always consumes its record).
 */
function drained(connection: GpuConnection, slice: SliceResult): boolean {
  if (connection.replay.busy) return false;
  return slice.kind === "idle" || (slice.kind === "await" && slice.bytes === 0);
}

/**
 * Appends `bytes` and replays them, and anything appended meanwhile, before returning. A slice
 * stops at its budget, after a present, or at a suspended call, so a finished append alone does
 * not mean the connection has run its records. A suspended call resumes in a later slice; one
 * that stays suspended fails at the bound unless the caller asked to stop there.
 */
export function publishReplayed(
  connection: GpuConnection,
  bytes: Uint8Array,
  options: PublishOptions = {},
): Publication {
  const append = new LogicalAppend(connection.commands, bytes);
  let outcome: Publication | undefined;
  let suspended = false;
  try {
    for (let turn = 0; turn < publicationBound; turn++) {
      const state = append.advance();
      const slice = connection.slice(options.budget);
      if (state === "terminal" || slice.kind === "terminal") return (outcome = "terminal");
      // A zero-byte yield did no work, so the suspension seen before it still holds.
      if (slice.kind !== "yield" || slice.bytes > 0)
        suspended = connection.replay.busy && slice.kind === "await";
      if (state !== "done") continue;
      if (suspended && options.stopAtSuspension) return (outcome = "suspended");
      if (drained(connection, slice)) return (outcome = "replayed");
    }
    throw new Error(
      suspended
        ? "GPU fixture publication stayed suspended past its bound"
        : "GPU fixture publication exceeded its bound",
    );
  } finally {
    if (outcome === undefined || outcome === "terminal") append.cancel();
  }
}
