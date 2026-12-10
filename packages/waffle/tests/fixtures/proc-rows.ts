import { controlStore } from "../../core/control/cells.js";
import { reserveDirectoryProcess } from "../../proc/directory.js";
import { directoryState } from "../../proc/directory/state.js";
import { createWorkerProcessTransport, workerProcessState } from "../../proc/worker-client.js";

/**
 * A process directory as the process owner keeps it, for tests that drive the filesystem kernel
 * without an owner: the root and each added child get a live row bound to a filesystem context.
 */
export function procRows(rootPid: number, rootContext: number, capacity = 8) {
  const root = createWorkerProcessTransport({ pid: rootPid, capacity });
  bindContext(root, rootContext);
  const state = workerProcessState(root);
  return {
    directory: root.directory,
    /** Publish a live row for `pid`, a child of the root, running in `context`. */
    add(pid: number, context: number) {
      const child = reserveDirectoryProcess(root, pid, rootPid, state.job, rootPid, state.jobSlot);
      bindContext({ ...root, ...child }, context);
      return child;
    },
  };
}

function bindContext(handle: Parameters<typeof directoryState>[0], context: number): void {
  controlStore(directoryState(handle).context, 0, context);
}
