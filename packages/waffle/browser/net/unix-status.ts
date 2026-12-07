// WASI errno values carried in unix-* reply cells. No namespace, FS or loader dependencies.
import {
  EADDRINUSE,
  EBADF,
  ECANCELED,
  ECONNREFUSED,
  EINVAL,
  ENAMETOOLONG,
  ENOBUFS,
  ENOENT,
  ENOTCAPABLE,
  ENOTSUP,
} from "../../core/control/errno.js";
import { wasiErrnoName } from "../../core/control/errno-names.js";

export {
  EADDRINUSE,
  EBADF,
  ECANCELED,
  ECONNREFUSED,
  EINVAL,
  ENAMETOOLONG,
  ENOBUFS,
  ENOENT,
  ENOTCAPABLE,
  ENOTSUP,
};

/** Node-style code for a unix-* reply errno; unknown values keep their number visible. */
export function unixCode(errno: number): string {
  return wasiErrnoName(errno) ?? `EUNKNOWN${errno}`;
}

/** Longest accepted path, in UTF-8 bytes, before the FS walk. */
export const PATH_LIMIT = 4096;
