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

/** Requests the dispatcher found by polling after a reply, and requests it deferred by one task. */
export interface FastDispatchCounts {
  readonly polledHits: number;
  readonly deferred: number;
}

/** Count post-reply poll hits and task-deferred dispatches from now on. */
export function countFastDispatch(dispatcher: KernelDispatcher): () => FastDispatchCounts {
  let polledHits = 0;
  let deferred = 0;
  const poll = Reflect.get(dispatcher, "pollForNextRequest") as (
    state: unknown,
    polls: number,
  ) => boolean;
  const defer = Reflect.get(dispatcher, "yieldFastDispatch") as () => Promise<void>;
  Reflect.set(dispatcher, "pollForNextRequest", (state: unknown, polls: number) => {
    const hit = poll.call(dispatcher, state, polls);
    if (hit) polledHits++;
    return hit;
  });
  Reflect.set(dispatcher, "yieldFastDispatch", () => {
    deferred++;
    return defer.call(dispatcher);
  });
  return () => ({ polledHits, deferred });
}
