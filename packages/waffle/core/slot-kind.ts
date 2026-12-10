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

/** Device kinds of `SlotKind.DEVICE` endpoint slots; the kernel refuses any other. */
export const DeviceEndpoint = objectFreeze({
  NULL: 1,
  /** A synthetic `/etc` file (core/synthetic-files.ts). */
  SYNTHETIC_FILE: 2,
  /** A stream the host serves (stdio callbacks, launch sockets, page outputs). */
  HOST_STREAM: 3,
} as const);

export type DeviceEndpointValue = (typeof DeviceEndpoint)[keyof typeof DeviceEndpoint];

/** The end of a pipe an endpoint holds; the write end is the pipe's secondary endpoint. */
export const PipeDirection = objectFreeze({ READ: "read", WRITE: "write" } as const);
export type PipeDirection = (typeof PipeDirection)[keyof typeof PipeDirection];
