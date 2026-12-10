import { objectFreeze } from "../proc/intrinsics/core.ts";
/** POSIX errno values used across Waffle's VFS and WASI boundaries. */
export const Errno = objectFreeze({
  EPERM: 1,
  ENOENT: 2,
  ESRCH: 3,
  EINTR: 4,
  EIO: 5,
  ENXIO: 6,
  E2BIG: 7,
  ENOEXEC: 8,
  EBADF: 9,
  EAGAIN: 11,
  ENOMEM: 12,
  EACCES: 13,
  EBUSY: 16,
  EEXIST: 17,
  EXDEV: 18,
  ENODEV: 19,
  ENOTDIR: 20,
  EISDIR: 21,
  EINVAL: 22,
  ENFILE: 23,
  EMFILE: 24,
  ENOTTY: 25,
  ETXTBSY: 26,
  EFBIG: 27,
  ENOSPC: 28,
  EROFS: 30,
  EMLINK: 31,
  EPIPE: 32,
  ERANGE: 34,
  EDEADLK: 35,
  ENAMETOOLONG: 36,
  ENOLCK: 37,
  ENOSYS: 38,
  ENOTEMPTY: 39,
  ELOOP: 40,
  EOVERFLOW: 75,
  ENOTSOCK: 88,
  EPROTOTYPE: 91,
  ENOTSUP: 95,
  EADDRINUSE: 98,
  ECONNRESET: 104,
  EISCONN: 106,
  ENOTCONN: 107,
  ECONNREFUSED: 111,
  EALREADY: 114,
  ESTALE: 116,
  ECANCELED: 125,
  /** A descriptor's WASI grant lacks a right the operation needs (WASI `ENOTCAPABLE`). Linux has
   * no such errno, so the value sits above its errno range. */
  ENOTCAPABLE: 134,
} as const);

export type ErrnoCode = (typeof Errno)[keyof typeof Errno];

export class VfsErrnoError extends Error {
  override readonly name = "VfsErrnoError";
  readonly errno: ErrnoCode;

  constructor(errno: ErrnoCode, message?: string) {
    super(message ?? `VFS error (${errno})`);
    this.errno = errno;
  }
}

export function isVfsErrnoError(error: unknown): error is VfsErrnoError {
  return error instanceof VfsErrnoError;
}
