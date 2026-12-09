import { objectFreeze } from "../proc/intrinsics/core.js";
/** The kinds of one watch batch, shared by the guest watch codec, the transport and the Worker
 * notifications that carry it. */
export const WatchBatchKind = objectFreeze({
  events: "events",
  overflow: "overflow",
  closed: "closed",
} as const);
export type WatchBatchKind = (typeof WatchBatchKind)[keyof typeof WatchBatchKind];

/** The marker a watch drain entry carries when its next event must be fetched by a WATCH_READ of its own. */
export const WatchDrainKind = objectFreeze({ READ: "read" } as const);
