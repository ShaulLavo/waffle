import { objectFreeze } from "../proc/intrinsics/core.js";
/** The kind names shared by inodes, stat results and open resources, plus the stream kinds a
 * descriptor can hold that have no inode. */
export const NodeKinds = objectFreeze({
  FILE: "file",
  DIRECTORY: "directory",
  SYMLINK: "symlink",
  SOCKET: "socket",
  FIFO: "fifo",
  DEVICE: "device",
  PIPE: "pipe",
  TERMINAL: "terminal",
} as const);
