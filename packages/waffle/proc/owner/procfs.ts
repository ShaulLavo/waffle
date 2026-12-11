import { MAX_USER_TICKS } from "../../core/control/clock-ticks.js"
import { parkLaneUserTicks } from "../../core/control/park-lane.js"
import { controlLoad, controlStore } from "../control.js"
import { directoryRow, SLOT_USER_TICKS } from "../directory/admission.js"
import {
  directoryState,
  isCollectedProcess,
  peekDirectoryProcess,
  type DirectoryHandle,
} from "../directory.js"

/**
 * One absolute sample per image. Threads have distinct park lanes and charge the leader.
 * The owner is the sole writer of both totals. Retirement takes a final sample before the page
 * can unmap the lane, including across exec, where the process and its totals survive.
 */
export function imageUsage(handle: DirectoryHandle, lane: SharedArrayBuffer): () => void {
  const sample = parkLaneUserTicks(lane)
  const raw = directoryRow(handle.directory, handle.slot)
  let seen = 0
  return () => {
    const ticks = Atomics.load(sample, 0) >>> 0
    if (ticks <= seen) return
    const delta = ticks - seen
    seen = ticks
    try {
      const state = directoryState(handle)
      const process =
        state.processKind === "thread"
          ? peekDirectoryProcess(handle.directory, state.processIdentity.pid)
          : state
      // Publish the machine total first. It can never trail the task that contributed to it.
      Atomics.add(raw, SLOT_USER_TICKS, BigInt(delta))
      if (!process) return
      const user = process.userTicks
      const total = (controlLoad(user) >>> 0) + delta
      controlStore(user, 0, Math.min(MAX_USER_TICKS, total))
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
    }
  }
}

export function publishControllingTty(
  directory: SharedArrayBuffer,
  pid: number,
  slot: number | undefined,
): void {
  const row = peekDirectoryProcess(directory, pid)
  if (!row) return
  try {
    controlStore(row.controllingTty, 0, slot === undefined ? 0 : slot + 1)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

/** The root's row names the filesystem context its image runs in, as a spawn's row does. */
export function bindRootContext(
  directory: SharedArrayBuffer,
  slot: number,
  pid: number,
  contextKey: number,
): void {
  try {
    controlStore(directoryState({ directory, slot, pid }).context, 0, contextKey)
  } catch (error) {
    // A root that is already gone has nothing to show.
    if (!isCollectedProcess(error)) throw error
  }
}
