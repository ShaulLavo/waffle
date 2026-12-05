import type { GpuConnection, SliceBudget } from "../../../browser/gpu/scheduler.js";
import { LogicalAppend } from "../../../browser/gpu/transport.js";

export type Publication = "replayed" | "terminal";

/**
 * Appends `bytes` and replays them before returning. One slice stops at its time budget, so a
 * finished append can still leave records unread; only a slice that stops for another reason
 * (idle, awaiting a completion, terminal) proves the connection consumed the whole publication.
 */
export function publishReplayed(
  connection: GpuConnection,
  bytes: Uint8Array,
  budget?: SliceBudget,
): Publication {
  const append = new LogicalAppend(connection.commands, bytes);
  let outcome: Publication | undefined;
  try {
    for (let turn = 0; turn < 100_000; turn++) {
      const state = append.advance();
      const slice = connection.slice(budget);
      if (state === "terminal" || slice.kind === "terminal") return (outcome = "terminal");
      if (state === "done" && slice.kind !== "yield") return (outcome = "replayed");
    }
    throw new Error("GPU fixture publication exceeded its bound");
  } finally {
    if (outcome !== "replayed") append.cancel();
  }
}
