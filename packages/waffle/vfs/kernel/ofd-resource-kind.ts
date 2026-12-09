import { objectFreeze } from "../../proc/intrinsics/core.js";

// Kept apart from ofd.ts so page code can name drop kinds without loading the kernel tables.
/** Which kind of backing an open file description holds. */
export const OfdResourceKind = objectFreeze({
  VFS: "vfs",
  PIPE_END: "pipe-end",
  SOCKET_END: "socket-end",
  TTY: "tty",
  DEVICE: "device",
} as const);
