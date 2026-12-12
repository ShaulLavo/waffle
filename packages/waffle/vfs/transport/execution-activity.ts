import {
  IMAGE_INACTIVE,
  MAIN_IMAGE,
  ParkLaneWord,
  PermitState,
} from "../../core/control/park-lane.js"
import type { AttachedLaneState } from "./dispatcher-state.js"

export interface ExecutionCounts {
  tasks: number
  running: number
}

/** Only the lane named by the image can count it. A cloned handle on another lane is an alias. */
function imageActivity(lane: AttachedLaneState): number {
  const words = lane.park
  if (!words || words.length <= ParkLaneWord.ACTIVITY) return IMAGE_INACTIVE
  const activity = Atomics.load(words, ParkLaneWord.ACTIVITY)
  return Math.abs(activity) === lane.view.laneId ? activity : IMAGE_INACTIVE
}

/** A guest waits for its own procfs reply while the kernel is executing its read. */
function matchesParkedImage(
  lane: AttachedLaneState,
  secondary: number,
  reader?: AbortSignal,
): boolean {
  const words = lane.park
  if (!words || words.length <= ParkLaneWord.SECONDARY_TASK) return false
  if (reader && lane.cancelController?.signal === reader) return false
  if (imageActivity(lane) >= IMAGE_INACTIVE) return false
  const permit = secondary === MAIN_IMAGE ? PermitState.GRANTED : PermitState.ENTERED
  return (
    Atomics.load(words, ParkLaneWord.PERMIT) === permit &&
    Atomics.load(words, ParkLaneWord.SECONDARY_TASK) === secondary
  )
}

/** Read the dispatcher's live guest attachments without retaining a lane after detach. */
export class ExecutionActivity {
  constructor(
    private readonly lanes: ReadonlyMap<number, AttachedLaneState>,
    private readonly current: (lane: AttachedLaneState) => boolean,
  ) {}

  /** Load follows the image that owns the lane, including during a private fork. */
  counts(): ReadonlyMap<number, ExecutionCounts> {
    const counts = new Map<number, ExecutionCounts>()
    for (const lane of this.lanes.values()) {
      if (!this.current(lane)) continue
      const activity = imageActivity(lane)
      if (activity === IMAGE_INACTIVE) continue
      const entry = counts.get(lane.baseContext) ?? { tasks: 0, running: 0 }
      entry.tasks++
      if (activity > IMAGE_INACTIVE) entry.running++
      counts.set(lane.baseContext, entry)
    }
    return counts
  }

  /** Task state follows the active context, including a child borrowing its parent's lane. */
  taskParked(context: number, secondary: number, reader?: AbortSignal): boolean {
    for (const lane of this.lanes.values()) {
      if (lane.context !== context || !this.current(lane)) continue
      if (matchesParkedImage(lane, secondary, reader)) return true
    }
    return false
  }
}
