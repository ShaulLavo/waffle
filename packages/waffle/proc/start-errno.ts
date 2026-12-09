import { ErrnoName } from "../core/control/errno-name.ts";
import { objectKeys } from "./intrinsics.ts";
/** Host outcomes retain Linux errno numbers; only the guest ABI uses WASI numbers. */
export const failures = {
  [ErrnoName.ENOENT]: { code: 2, wasi: 44 },
  [ErrnoName.EACCES]: { code: 13, wasi: 2 },
  [ErrnoName.ENOTDIR]: { code: 20, wasi: 54 },
  [ErrnoName.ELOOP]: { code: 40, wasi: 32 },
  [ErrnoName.ENOEXEC]: { code: 8, wasi: 45 },
  ENOMEM: { code: 12, wasi: 48 },
  EAGAIN: { code: 11, wasi: 6 },
  EIO: { code: 5, wasi: 29 },
} as const;
export type StartFailure = keyof typeof failures;

export class ExecutableFormatError extends Error {
  readonly code = ErrnoName.ENOEXEC;
}
const failureNames = objectKeys(failures) as StartFailure[];
/** Indexed, so a guest that replaced the array iterator cannot break start-failed classification. */
export function startFailureName(code: number): StartFailure {
  for (let index = 0; index < failureNames.length; index++) {
    const name = failureNames[index]!;
    if (failures[name].code === code) return name;
  }
  throw new RangeError("unknown process startup errno");
}
export function startFailureErrno(error: StartFailure): number {
  return failures[error].wasi;
}
