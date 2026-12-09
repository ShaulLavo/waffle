import { objectFreeze } from "../proc/intrinsics/core.js";
/** The kinds of one watch batch, shared by the guest watch codec, the transport and the Worker
 * notifications that carry it. */
export const WatchBatchKind = objectFreeze({
  events: "events",
  overflow: "overflow",
  closed: "closed",
} as const);
export type WatchBatchKind = (typeof WatchBatchKind)[keyof typeof WatchBatchKind];
