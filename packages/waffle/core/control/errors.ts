import { objectFreeze } from "../../proc/intrinsics/core.ts";

export class ProcessError extends Error {
  readonly errno: number;
  constructor(errno: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.errno = errno;
    this.name = "ProcessError";
  }
}
export const ProcessErrno = objectFreeze({
  TOOBIG: 1,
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
