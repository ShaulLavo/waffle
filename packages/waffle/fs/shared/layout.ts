import { SLOT_WORDS } from "../storage/storage-geometry.js";

export const SERVICE_OWNER = 0x7fffffff;
export const USED_PAGES = 2;
export const FILE_SIZE = 1;
export const CAPACITY = 5;
export const HANDLE = 9;
// Bit 0 is residency; the remaining bits extend the revision beyond a 32-bit counter.
export const REVISION_STATE = 11;
export const MODE = 12;
export const RESIDENT = 1;

export function slotWord(slot: number, field: number): number {
  return slot * SLOT_WORDS + field;
}
