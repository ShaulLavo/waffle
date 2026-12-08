import { fsErrno as errno } from "../../vfs/runtime-bridge.js";
import { isValidExecAccessInput } from "../exec.js";
import type { CommandPrograms, ExecutableRegistry } from "../registry.js";
import type { ProcessImage, ProcessRecord, ProcessTable } from "../table.js";
import { ProcessErrno, ProcessError } from "../types.js";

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

export interface SupervisorExecAccessHost {
  readonly table: ProcessTable;
  readonly registry: ExecutableRegistry;
  commandPrograms?(rootPid: number | undefined): CommandPrograms | undefined;
  accessOwner(pid: number): ProcessRecord;
  registerImageRevocation(record: ProcessRecord, image: ProcessImage, hook: () => void): () => void;
}

export async function runSupervisorExecAccess(
  host: SupervisorExecAccessHost,
  pid: number,
  path: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<number> {
  let record: ProcessRecord;
  try {
    record = host.accessOwner(pid);
  } catch (error) {
    return executableAccessResult(error);
  }
  if (!isValidExecAccessInput(path, cwd)) return -ProcessErrno.INVAL;
  if (signal?.aborted) return -ProcessErrno.CANCELED;
  const image = record.image;
  const abort = new AbortController();
  const onExternalAbort = (): void => abort.abort(signal?.reason);
  signal?.addEventListener("abort", onExternalAbort, { once: true });
  const unregister = host.registerImageRevocation(record, image, () => abort.abort());
  const active = (): void => {
    if (host.accessOwner(pid).image !== image || image.phase !== "current") {
      throw new ProcessError(ProcessErrno.SRCH, "executable query image was replaced");
    }
    if (abort.signal.aborted) {
      throw new ProcessError(
        signal?.aborted ? ProcessErrno.CANCELED : ProcessErrno.SRCH,
        "executable query cancelled",
      );
    }
  };
  try {
    active();
    const commandPrograms = record.commandPrograms ?? host.commandPrograms?.(record.rootPid);
    const cwdArg = cwd === "" ? null : cwd;
    const cwdContext = cwd === "" ? { pid } : undefined;
    await host.registry.check(path, cwdArg, active, commandPrograms, cwdContext, abort.signal);
    active();
    return 0;
  } catch (error) {
    if (signal?.aborted && host.table.get(pid)?.image === image) return -ProcessErrno.CANCELED;
    return executableAccessResult(error);
  } finally {
    unregister();
    signal?.removeEventListener("abort", onExternalAbort);
  }
}

export function runSupervisorExecAccessSync(
  host: SupervisorExecAccessHost,
  pid: number,
  path: string,
  cwd: string,
): number {
  let record: ProcessRecord;
  try {
    record = host.accessOwner(pid);
  } catch (error) {
    return executableAccessResult(error);
  }
  if (!isValidExecAccessInput(path, cwd)) return -ProcessErrno.INVAL;
  if (!host.registry.isSynchronous) return -ProcessErrno.NOTSUP;
  try {
    const commandPrograms = record.commandPrograms ?? host.commandPrograms?.(record.rootPid);
    host.registry.checkSync(path, commandPrograms);
    return 0;
  } catch (error) {
    return executableAccessResult(error);
  }
}
