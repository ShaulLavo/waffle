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
  TOOBIG: 1,
  ACCES: 2,
  AGAIN: 6,
  BADF: 8,
  CANCELED: 11,
  CHILD: 12,
  INVAL: 28,
  NOMEM: 48,
  NOTSUP: 58,
  NOTTY: 59,
  PERM: 63,
  SRCH: 71,
});
