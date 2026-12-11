import { controlStore } from "../../core/control/cells.js"
import {
  activateDirectoryTerminalCredit,
  collectDirectoryProcess,
  confirmDirectoryProcess,
  publishReservedDirectoryRow,
  reserveDirectoryForkRow,
  reserveDirectoryProcess,
  reserveDirectoryTerminalCredit,
  RowPublishKind,
} from "../../proc/directory.js"
import type { RunState } from "../../proc/directory/admission.js"
import { JobLifetime, ProcessExitKind } from "../../proc/types.js"
import { directoryState } from "../../proc/directory/state.js"
import { claimOutcome } from "../../proc/outcome.js"
import { createWorkerProcessTransport, workerProcessState } from "../../proc/worker-client.js"

type Handle = Parameters<typeof directoryState>[0]

/**
 * A process directory as the process owner keeps it, for tests that drive the filesystem kernel
 * without an owner: the root and each added child get a live row bound to a filesystem context,
 * and the owner's later writes to a row are one call each.
 */
export function procRows(rootPid: number, rootContext: number, capacity = 8) {
  const root = createWorkerProcessTransport({ pid: rootPid, capacity })
  bindContext(root, rootContext)
  const state = workerProcessState(root)
  return {
    directory: root.directory,
    /** The root's own row, which the owner binds to its context at registration. */
    root: root as Handle,
    /** Publish a live row for `pid`, a child of the root, running in `context`. */
    add(pid: number, context: number): Handle {
      const child = reserveDirectoryProcess(root, pid, rootPid, state.job, rootPid, state.jobSlot)
      const handle = { ...root, ...child }
      bindContext(handle, context)
      return handle
    },
    /** Publish a thread row `tid` of `process`: one more row under the process's logical pid. */
    thread(process: Handle, tid: number): Handle {
      const row = reserveDirectoryProcess(
        process,
        tid,
        directoryState(process).pid,
        state.job,
        rootPid,
        state.jobSlot,
        true,
        JobLifetime.INDEPENDENT,
        "thread",
      )
      return { ...process, ...row }
    },
    /**
     * A fork child of the root that exits without exec, published as the owner's `FORK_EXIT`
     * publishes it: a zombie whose row names the root image's context, which the child ran a
     * copy of.
     */
    forkExited(pid: number, code: number): Handle {
      reserveDirectoryTerminalCredit(root.directory)
      const { slot } = reserveDirectoryForkRow(root.directory, pid)
      activateDirectoryTerminalCredit(root.directory)
      const published = publishReservedDirectoryRow(
        root,
        slot,
        pid,
        {
          kind: RowPublishKind.PRESET_OUTCOME,
          outcome: { kind: ProcessExitKind.EXITED, code },
        },
        { contextKey: rootContext },
      )
      return { ...root, ...published }
    },
    /** The owner's exec commit: the row now names the successor's context. */
    bindContext,
    /** The owner's `setpgid`/`setsid`: the row's process group and session. */
    setMembership(handle: Handle, pgid: number, sid: number): void {
      const { membership } = directoryState(handle)
      controlStore(membership, 0, pgid)
      controlStore(membership, 1, sid)
    },
    setRunState(handle: Handle, runState: RunState): void {
      controlStore(directoryState(handle).runState, 0, runState)
    },
    /** The process exited: its row stays, a zombie, until its parent reaps it. */
    exit(handle: Handle): void {
      claimOutcome(directoryState(handle).signals.outcome, { kind: "exited", code: 0 })
    },
    /** The parent reaped the zombie: its row is gone. */
    reap(handle: Handle): void {
      confirmDirectoryProcess(handle)
      collectDirectoryProcess(handle)
    },
  }
}

function bindContext(handle: Handle, context: number): void {
  controlStore(directoryState(handle).context, 0, context)
}
