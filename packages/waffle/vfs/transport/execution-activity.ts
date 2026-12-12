import {
  IMAGE_INACTIVE,
  MAIN_IMAGE,
  ParkLaneWord,
  PermitState,
} from "../../core/control/park-lane.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { FsContext } from "../kernel/process-table.js"
import type { CreatorLane } from "./lane-layout.js"
import type { AttachedLaneState } from "./dispatcher-state.js"

export interface ExecutionCounts {
  tasks: number
  running: number
}

const EMPTY_COMM = new Uint8Array(0)

function secondaryId(lane: AttachedLaneState): number | undefined {
  if (!lane.park || lane.park.length <= ParkLaneWord.SECONDARY_TASK) return undefined
  return Atomics.load(lane.park, ParkLaneWord.SECONDARY_TASK)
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

  /** A start section can spawn before ENTERED. Attachment identity is independent of activity. */
  inheritComm(creator: CreatorLane, context: FsContext): Uint8Array {
    const lane = this.lanes.get(creator.laneId)
    if (
      !lane ||
      lane.attachGeneration !== creator.generation ||
      !this.current(lane) ||
      lane.context !== context.context ||
      lane.baseContext !== context.context ||
      lane.processGeneration !== context.incarnation
    )
      throw new VfsErrnoError(Errno.ESRCH, "Thread creator is no longer attached")
    if (lane.comm) return lane.comm
    if (secondaryId(lane) !== MAIN_IMAGE)
      throw new VfsErrnoError(Errno.ESRCH, "Thread creator has no name binding")
    return context.image?.comm ?? EMPTY_COMM
  }

  /** Join the owner's published ID to the exact named attachment, even before guest entry. */
  secondary(context: number, tid: number): AttachedLaneState | undefined {
    for (const lane of this.lanes.values()) {
      if (lane.comm && lane.context === context && secondaryId(lane) === tid && this.current(lane))
        return lane
    }
    return undefined
  }

  /** A framed control write can finish after its requesting image has retired. */
  writer(context: number, signal: AbortSignal): number | undefined {
    for (const lane of this.lanes.values()) {
      if (
        lane.cancelController?.signal !== signal ||
        lane.context !== context ||
        !this.current(lane)
      )
        continue
      if (!lane.comm) return MAIN_IMAGE
      const tid = secondaryId(lane)
      return tid === MAIN_IMAGE ? undefined : tid
    }
    return undefined
  }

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
