import { objectFreeze } from "../../proc/intrinsics/core.ts";

/** The errno names code branches on, so producers and consumers share one spelling. */
export const ErrnoName = objectFreeze({
  EACCES: "EACCES",
  ELOOP: "ELOOP",
  ENOENT: "ENOENT",
  ENOEXEC: "ENOEXEC",
  ENOTDIR: "ENOTDIR",
} as const);
export type ErrnoName = (typeof ErrnoName)[keyof typeof ErrnoName];
