import { Int32ArrayConstructor, atomicsLoad, atomicsStore } from "./intrinsics.ts";

export * from "../core/control/cells.ts";

/** Values of the owner fault word. */
const OWNER_HEALTHY = 0;
const OWNER_FAULTED = 1;

/** Mark the process owner behind this fault word faulted: its guests stop issuing requests. */
export function markOwnerFaulted(fault: SharedArrayBuffer): void {
  atomicsStore(new Int32ArrayConstructor(fault), 0, OWNER_FAULTED);
}

/** Whether the process owner behind this fault word has faulted and serves no more requests. */
export function isOwnerFaulted(fault: SharedArrayBuffer): boolean {
  return atomicsLoad(new Int32ArrayConstructor(fault), 0) !== OWNER_HEALTHY;
}
