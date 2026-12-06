import type { KernelProcessTable } from "../../vfs/kernel/process-table.js";
import type { VfsKernelDispatcher as KernelDispatcher } from "../../vfs/transport/kernel-dispatcher.js";
import type { LaneSupervisor } from "../../vfs/transport/supervisor.js";
import type { CallerContext } from "../../vfs/types.js";

// Test-only views into a kernel dispatcher's private state. Production code reaches the same
// state through lane attachment and process exit, never through these helpers.

function processTableOf(dispatcher: KernelDispatcher): KernelProcessTable {
  return Reflect.get(dispatcher, "processTable") as KernelProcessTable;
}

/** Exit `pid`: retire its lanes, release its POSIX locks, and close its descriptors. */
export function closeProcess(dispatcher: KernelDispatcher, pid: number): Promise<void> {
  return processTableOf(dispatcher).exitProcess(pid);
}

export function openFdCount(dispatcher: KernelDispatcher, pid: number): number {
  return processTableOf(dispatcher).getProcess(pid)?.fds.size ?? 0;
}

export function activeScratchBytes(dispatcher: KernelDispatcher): number {
  return (Reflect.get(dispatcher, "scratchBudget") as { usedBytes: number }).usedBytes;
}

/** Change `pid`'s kernel-owned credentials and bump the namespace epoch, as lane admission does. */
export function setProcessCaller(
  dispatcher: KernelDispatcher,
  pid: number,
  caller: CallerContext,
): void {
  const table = processTableOf(dispatcher);
  const normalized = { ...caller, pid, groups: caller.groups?.slice() };
  if (table.getProcess(pid)) table.setCaller(pid, normalized);
  else table.ensureProcess(normalized);
  (Reflect.get(dispatcher, "supervisor") as LaneSupervisor).bumpNamespaceEpoch();
}

/** Thread-cancel hooks registered for `pid`'s lane `laneId`; an attached lane holds exactly one. */
export function laneCancelHookCount(
  dispatcher: KernelDispatcher,
  pid: number,
  laneId: number,
): number {
  return processTableOf(dispatcher).getProcess(pid)?.threadCancels.get(laneId)?.size ?? 0;
}
