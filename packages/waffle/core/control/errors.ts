import {
  E2BIG,
  EACCES,
  EAGAIN,
  EBADF,
  ECANCELED,
  ECHILD,
  EINVAL,
  ENOMEM,
  ENOTSUP,
  ENOTTY,
  EPERM,
  ESRCH,
} from "./errno.ts";
import { objectFreeze } from "../../proc/intrinsics/core.ts";

export class ProcessError extends Error {
  readonly errno: number;
  constructor(errno: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.errno = errno;
    this.name = "ProcessError";
  }
}
/**
 * A process's revocation hook and its exit notice both failed. `errors` keeps both, revocation
 * first. A guest sees the notice's failure, which is what it saw before the hook was isolated.
 */
export class ExitCompletionError extends AggregateError {
  readonly notice: unknown;
  constructor(revocation: unknown, notice: unknown) {
    super([revocation, notice], "process revocation and exit notice both failed");
    this.notice = notice;
    this.name = "ExitCompletionError";
  }
}
export const ProcessErrno = objectFreeze({
  TOOBIG: E2BIG,
  ACCES: EACCES,
  AGAIN: EAGAIN,
  BADF: EBADF,
  CANCELED: ECANCELED,
  CHILD: ECHILD,
  INVAL: EINVAL,
  NOMEM: ENOMEM,
  NOTSUP: ENOTSUP,
  NOTTY: ENOTTY,
  PERM: EPERM,
  SRCH: ESRCH,
});
