import { Int32ArrayConstructor, atomicsLoad } from "./intrinsics.ts";

export * from "../core/control/cells.ts";

/** The owner fault word while the owner is healthy. */
const OWNER_HEALTHY = 0;

/** Whether the process owner behind this fault word has faulted and serves no more requests. */
export function isOwnerFaulted(fault: SharedArrayBuffer): boolean {
  return atomicsLoad(new Int32ArrayConstructor(fault), 0) !== OWNER_HEALTHY;
}
