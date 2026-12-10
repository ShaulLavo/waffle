import type { KernelProcessTable } from "../../vfs/kernel/process-table.js";
import type { VfsKernelDispatcher as KernelDispatcher } from "../../vfs/transport/kernel-dispatcher.js";
import type { LaneSupervisor } from "../../vfs/transport/supervisor.js";
import type { CallerContext } from "../../vfs/types.js";

// Test-only views into a kernel dispatcher's private state. Production code reaches the same
// state through lane attachment and process exit, never through these helpers.

function processTableOf(dispatcher: KernelDispatcher): KernelProcessTable {
  return Reflect.get(dispatcher, "processTable") as KernelProcessTable;
}

/** Exit `context`: retire its lanes, release its POSIX locks, and close its descriptors. */
export function closeProcess(dispatcher: KernelDispatcher, context: number): Promise<void> {
  return processTableOf(dispatcher).exitProcess(context);
}

export function openFdCount(dispatcher: KernelDispatcher, context: number): number {
  return processTableOf(dispatcher).getProcess(context)?.fds.size ?? 0;
}

export function activeScratchBytes(dispatcher: KernelDispatcher): number {
  return (Reflect.get(dispatcher, "scratchBudget") as { usedBytes: number }).usedBytes;
}

/** Change `context`'s kernel-owned credentials and bump the namespace epoch, as lane admission does. */
export function setProcessCaller(
  dispatcher: KernelDispatcher,
  context: number,
  caller: CallerContext,
): void {
  const table = processTableOf(dispatcher);
  const normalized = { ...caller, contextKey: context, groups: caller.groups?.slice() };
  if (table.getProcess(context)) table.setCaller(context, normalized);
  else table.ensureProcess(normalized);
  (Reflect.get(dispatcher, "supervisor") as LaneSupervisor).bumpNamespaceEpoch();
}

/** Thread-cancel hooks registered for `context`'s lane `laneId`; an attached lane holds exactly one. */
export function laneCancelHookCount(
  dispatcher: KernelDispatcher,
  context: number,
  laneId: number,
): number {
  return processTableOf(dispatcher).getProcess(context)?.threadCancels.get(laneId)?.size ?? 0;
}
