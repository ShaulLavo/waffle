import { fsErrno as errno } from "../../vfs/runtime-bridge.js";
import { ProcessError } from "../types.js";

/** Live pending or completed-but-untaken executable queries per process. */
export const MAX_ACCESS_REQUESTS = 64;

/** Both process adapters expose the same signed WASI result for admission errors. */
export function executableAccessResult(error: unknown): number {
  const code = (error as { code?: string } | null)?.code;
  switch (code) {
    case "ENOENT":
      return -44;
    case "EACCES":
      return -2;
    case "ENOTDIR":
      return -54;
    case "ELOOP":
      return -32;
    case "ENOEXEC":
      return -45;
    default:
      return -(error instanceof ProcessError ? error.errno : errno(error));
  }
}
