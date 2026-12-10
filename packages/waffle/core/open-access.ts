import { objectFreeze } from "../proc/intrinsics/core.ts";
/** How an open file description may be used; `search` opens a directory for traversal only. */
export const OpenAccess = objectFreeze({
  READ: "read",
  WRITE: "write",
  READWRITE: "readwrite",
  SEARCH: "search",
} as const);
