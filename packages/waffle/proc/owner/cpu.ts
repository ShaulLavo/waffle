import { MAX_USER_TICKS } from "../../core/clock-ticks.js"
import { parkLaneUserTicks } from "../../core/control/park-lane.js"
import { controlLoad, controlStore } from "../control.js"
import { directoryRow, SLOT_USER_TICKS } from "../directory/admission.js"
import { directoryState, isCollectedProcess, type DirectoryHandle } from "../directory.js"

/**
 * One absolute sample per image. Threads have distinct park lanes, but the same process row.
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
      const user = directoryState(handle).userTicks
      const total = (controlLoad(user) >>> 0) + delta
      // Publish the machine total first. It can never trail the task that contributed to it.
      Atomics.add(raw, SLOT_USER_TICKS, BigInt(delta))
      controlStore(user, 0, Math.min(MAX_USER_TICKS, total))
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
    }
  }
}
