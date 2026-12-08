import { objectHasOwn, objectKeys, RangeErrorConstructor } from "./intrinsics.ts";
import { isGuestWasmThrow } from "../core/control/signal-restart.js";
import { ExecutionUnwind } from "../core/unwind.js";
import { FilesystemError } from "../core/filesystem.js";
import { ProcessError, type ProcessExit } from "./types.ts";

import { failures, type StartFailure } from "./start-errno.ts";
import { startErrorMessage, errorInstance } from "./start-diagnostic.ts";
export { ExecutableFormatError, startFailureErrno, type StartFailure } from "./start-errno.ts";

const failureNames = objectKeys(failures) as StartFailure[];

/** Indexed, so a guest that replaced Array.prototype.find cannot break start-failed classification. */
function failureByWasi(wasi: number | undefined): StartFailure | undefined {
  if (wasi === undefined) return undefined;
  for (let index = 0; index < failureNames.length; index++) {
    const name = failureNames[index]!;
    if (failures[name].wasi === wasi) return name;
  }
  return undefined;
}

/** Only explicit executable defects mean ENOEXEC, never arbitrary loader/host errors. */
export function startFailure(error: unknown): Extract<ProcessExit, { kind: "start-failed" }> {
  let name: unknown;
  try {
    name = (error as { code?: unknown } | null)?.code;
  } catch {
    // A diagnostic accessor must not replace the original startup failure.
  }
  const wasi =
    errorInstance(error, ProcessError) || errorInstance(error, FilesystemError)
      ? error.errno
      : undefined;
  let failure = failureByWasi(wasi);
  if (errorInstance(error, RangeErrorConstructor) || wasi === 48) failure = "ENOMEM";
  else if (wasi === 6 || wasi === 33 || wasi === 41 || wasi === 51) failure = "EAGAIN";
  else if (failure === undefined && typeof name === "string" && objectHasOwn(failures, name))
    failure = name as StartFailure;
  failure ??= "EIO";
  return { kind: "start-failed", code: failures[failure].code, error: failure, status: null };
}

/** Reservation failures remain spawn syscall errors, not collectable child outcomes. */
export function spawnError(error: unknown): ProcessError {
  if (errorInstance(error, ExecutionUnwind) || isGuestWasmThrow(error)) throw error;
  if (errorInstance(error, ProcessError) && error.errno !== 41) return error;
  const errno = spawnFailureErrno(error);
  return new ProcessError(errno, startErrorMessage(error), { cause: error });
}

function spawnFailureErrno(error: unknown): number {
  if (errorInstance(error, RangeErrorConstructor)) return 48;
  if (!errorInstance(error, ProcessError) && !errorInstance(error, FilesystemError)) return 29;
  return error.errno === 33 || error.errno === 41 || error.errno === 51 ? 6 : error.errno;
}
