/**
 * Bidirectional WASI Preview1 errno name/code lookup table.
 * Kept separate from `core/control/errno.ts` so bundles that only need numeric constants
 * pay zero bytes for string name tables.
 */
import {
  E2BIG,
  EACCES,
  EADDRINUSE,
  EADDRNOTAVAIL,
  EAFNOSUPPORT,
  EAGAIN,
  EALREADY,
  EBADF,
  EBUSY,
  ECANCELED,
  ECHILD,
  ECONNREFUSED,
  ECONNRESET,
  EDEADLK,
  EEXIST,
  EFAULT,
  EFBIG,
  EHOSTUNREACH,
  EINPROGRESS,
  EINTR,
  EINVAL,
  EIO,
  EISCONN,
  EISDIR,
  ELOOP,
  EMFILE,
  EMLINK,
  ENAMETOOLONG,
  ENETUNREACH,
  ENFILE,
  ENOBUFS,
  ENODEV,
  ENOENT,
  ENOEXEC,
  ENOLCK,
  ENOMEM,
  ENOPROTOOPT,
  ENOSPC,
  ENOSYS,
  ENOTCAPABLE,
  ENOTCONN,
  ENOTDIR,
  ENOTEMPTY,
  ENOTSOCK,
  ENOTSUP,
  ENOTTY,
  ENXIO,
  EOVERFLOW,
  EPERM,
  EPIPE,
  EPROTONOSUPPORT,
  EPROTOTYPE,
  ERANGE,
  EROFS,
  ESPIPE,
  ESRCH,
  ESTALE,
  ETIMEDOUT,
  ETXTBSY,
  EXDEV,
} from "./errno.js";
import { ErrnoName } from "./errno-name.js";

const WASI_CODE_ENTRIES: readonly (readonly [string, number])[] = [
  ["E2BIG", E2BIG],
  [ErrnoName.EACCES, EACCES],
  ["EADDRINUSE", EADDRINUSE],
  ["EADDRNOTAVAIL", EADDRNOTAVAIL],
  ["EAFNOSUPPORT", EAFNOSUPPORT],
  ["EAGAIN", EAGAIN],
  ["EALREADY", EALREADY],
  ["EBADF", EBADF],
  ["EBUSY", EBUSY],
  ["ECANCELED", ECANCELED],
  ["ECHILD", ECHILD],
  ["ECONNREFUSED", ECONNREFUSED],
  ["ECONNRESET", ECONNRESET],
  ["EDEADLK", EDEADLK],
  ["EEXIST", EEXIST],
  ["EFAULT", EFAULT],
  ["EFBIG", EFBIG],
  ["EHOSTUNREACH", EHOSTUNREACH],
  ["EINPROGRESS", EINPROGRESS],
  ["EINTR", EINTR],
  ["EINVAL", EINVAL],
  ["EIO", EIO],
  ["EISCONN", EISCONN],
  ["EISDIR", EISDIR],
  [ErrnoName.ELOOP, ELOOP],
  ["EMFILE", EMFILE],
  ["EMLINK", EMLINK],
  ["ENAMETOOLONG", ENAMETOOLONG],
  ["ENETUNREACH", ENETUNREACH],
  ["ENFILE", ENFILE],
  ["ENOBUFS", ENOBUFS],
  ["ENODEV", ENODEV],
  [ErrnoName.ENOENT, ENOENT],
  [ErrnoName.ENOEXEC, ENOEXEC],
  ["ENOLCK", ENOLCK],
  ["ENOMEM", ENOMEM],
  ["ENOPROTOOPT", ENOPROTOOPT],
  ["ENOSPC", ENOSPC],
  ["ENOSYS", ENOSYS],
  ["ENOTCONN", ENOTCONN],
  [ErrnoName.ENOTDIR, ENOTDIR],
  ["ENOTEMPTY", ENOTEMPTY],
  ["ENOTSOCK", ENOTSOCK],
  ["ENOTSUP", ENOTSUP],
  ["ENOTTY", ENOTTY],
  ["ENXIO", ENXIO],
  ["EOVERFLOW", EOVERFLOW],
  ["EPERM", EPERM],
  ["EPIPE", EPIPE],
  ["EPROTONOSUPPORT", EPROTONOSUPPORT],
  ["EPROTOTYPE", EPROTOTYPE],
  ["ERANGE", ERANGE],
  ["EROFS", EROFS],
  ["ESPIPE", ESPIPE],
  ["ESRCH", ESRCH],
  ["ESTALE", ESTALE],
  ["ETIMEDOUT", ETIMEDOUT],
  ["ETXTBSY", ETXTBSY],
  ["EXDEV", EXDEV],
  ["ENOTCAPABLE", ENOTCAPABLE],
];

const WASI_CODE_TO_ERRNO: Record<string, number | undefined> = Object.create(null);
const WASI_ERRNO_TO_CODE: Record<number, string | undefined> = Object.create(null);
for (const [code, value] of WASI_CODE_ENTRIES) {
  WASI_CODE_TO_ERRNO[code] = value;
  WASI_ERRNO_TO_CODE[value] = code;
}

/** Standard POSIX/WASI errno name for a WASI Preview1 number, or `undefined` when unmapped. */
export function wasiErrnoName(errno: number): string | undefined {
  return WASI_ERRNO_TO_CODE[errno];
}

/** Look up a WASI Preview1 errno number by its standard `E*` name, defaulting to `fallback`. */
export function wasiErrnoFromCode(code: string | undefined, fallback = EIO): number {
  if (!code) return fallback;
  return WASI_CODE_TO_ERRNO[code] ?? fallback;
}
