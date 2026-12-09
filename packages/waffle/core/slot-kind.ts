import { objectFreeze } from "../proc/intrinsics/core.ts";

// Slot kinds live in core so descriptor code can name them without loading the slot table.
/** Descriptor kind encoded in `SLOT_FLAGS` bits `0..3`. */
export const SlotKind = objectFreeze({
  EMPTY: 0,
  VFS: 1,
  PIPE: 2,
  SOCKET: 3,
  TTY: 4,
  DEVICE: 5,
} as const);

export type SlotKindValue = (typeof SlotKind)[keyof typeof SlotKind];
