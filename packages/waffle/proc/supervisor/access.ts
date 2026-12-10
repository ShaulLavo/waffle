import { ErrnoName } from "../../core/control/errno-name.ts";
import { fsErrno as errno } from "../../vfs/runtime-bridge.js";
import { isValidExecAccessInput } from "../exec.js";
import type { ExecutableRegistry } from "../registry.js";
import { ImagePhase, type ProcessImage, type ProcessRecord, type ProcessTable } from "../table.js";
import { CommandPrograms, ProcessErrno, ProcessError } from "../types.js";

/** Both process adapters expose the same signed WASI result for admission errors. */
export function executableAccessResult(error: unknown): number {
  const code = (error as { code?: string } | null)?.code;
  switch (code) {
    case ErrnoName.ENOENT:
      return -44;
    case ErrnoName.EACCES:
      return -2;
    case ErrnoName.ENOTDIR:
      return -54;
    case ErrnoName.ELOOP:
      return -32;
    case ErrnoName.ENOEXEC:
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

export interface SupervisorExecAccessOptions {
  readonly signal?: AbortSignal;
  readonly trackPendingVfs?: (pending: Promise<unknown>) => void;
  /**
   * The caller's filesystem context key, which a relative path with an empty `cwd` resolves
   * against. The process table does not know it, and a task's pid is not one: without it such a
   * query is unsupported. Absolute paths never need it.
   */
  readonly filesystemContextKey?: number;
}

async function runSupervisorExecAccess(
  host: SupervisorExecAccessHost,
  pid: number,
  path: string,
  cwd: string,
  options?: SupervisorExecAccessOptions,
): Promise<number> {
  const signal = options?.signal;
  const trackPendingVfs = options?.trackPendingVfs;
  let record: ProcessRecord;
  try {
    record = host.accessOwner(pid);
  } catch (error) {
    return executableAccessResult(error);
  }
  if (!isValidExecAccessInput(path, cwd)) return -ProcessErrno.INVAL;
  const filesystemContextKey = options?.filesystemContextKey;
  const relativeToContext = cwd === "" && !path.startsWith("/");
  if (relativeToContext && filesystemContextKey === undefined) return -ProcessErrno.NOTSUP;
  if (signal?.aborted) return -ProcessErrno.CANCELED;
  const image = record.image;
  const abort = new AbortController();
  const onExternalAbort = (): void => abort.abort(signal?.reason);
  signal?.addEventListener("abort", onExternalAbort, { once: true });
  let imageRevoked = false;
  const unregister = host.registerImageRevocation(record, image, () => {
    imageRevoked = true;
    abort.abort(new ProcessError(ProcessErrno.SRCH, "executable query image was replaced"));
  });
  const active = (): void => {
    if (host.accessOwner(pid).image !== image || image.phase !== ImagePhase.CURRENT) {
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
    const cwdContext =
      relativeToContext && filesystemContextKey !== undefined
        ? { context: filesystemContextKey }
        : undefined;
    await host.registry.check(
      path,
      cwdArg,
      active,
      commandPrograms,
      cwdContext,
      abort.signal,
      trackPendingVfs,
    );
    active();
    return 0;
  } catch (error) {
    if (
      imageRevoked ||
      host.table.get(pid)?.image !== image ||
      image.phase !== ImagePhase.CURRENT
    ) {
      return -ProcessErrno.SRCH;
    }
    if (signal?.aborted) return -ProcessErrno.CANCELED;
    return executableAccessResult(error);
  } finally {
    unregister();
    signal?.removeEventListener("abort", onExternalAbort);
  }
}

function runSupervisorExecAccessSync(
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

export interface SupervisorExecAccess {
  check(
    pid: number,
    path: string,
    cwd: string,
    options?: SupervisorExecAccessOptions,
  ): Promise<number>;
  checkSync(pid: number, path: string, cwd: string): number;
}

export function createSupervisorExecAccess(host: SupervisorExecAccessHost): SupervisorExecAccess {
  return {
    check: (pid, path, cwd, options) => runSupervisorExecAccess(host, pid, path, cwd, options),
    checkSync: (pid, path, cwd) => runSupervisorExecAccessSync(host, pid, path, cwd),
  };
}
