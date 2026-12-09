import { atomicsLoad, atomicsStore, atomicsWait } from "../../proc/intrinsics/core.js";
import { pollActive, type SyncWaitControl } from "./guest-client-encoding.js";
import {
  LaneState,
  WORD_OWNER_EPOCH,
  WORD_STATE,
  WORD_WAIT_SEQ,
  type LaneView,
} from "./lane-layout.js";

/** The guest lane a cancellable synchronous wait parks on and cancels. */
export interface CancellableLane {
  readonly view: LaneView;
  readonly ownerEpoch: number;
  requestCancel(): void;
}

/**
 * Park untimed on the per-Worker park word (or lane wait sequence without one), cancelling the
 * kernel call once a signal, job-stop, or fatal unwind arrives. Fatal unwinds rethrow only after
 * the kernel settles, and job-stop parks only after the lane returns to IDLE (I10).
 */
export function waitCancellableSync(
  lane: CancellableLane,
  park: Int32Array | undefined,
  control: SyncWaitControl,
): { readonly state: number; readonly stoppedByJob: boolean } {
  const ctrl = lane.view.ctrl;
  let unwind: { readonly error: unknown } | undefined;
  let cancelled = false;
  let stoppedByJob = false;
  while (true) {
    const seq = park ? atomicsLoad(park, 0) : atomicsLoad(ctrl, WORD_WAIT_SEQ);
    const st = settledLaneState(lane);
    if (st !== undefined) {
      rethrowIfUnwound(ctrl, st, unwind);
      return { state: st, stoppedByJob };
    }
    if (!cancelled) {
      const trigger = pollCancelTrigger(lane, control);
      unwind = trigger.unwind;
      cancelled = trigger.cancelled;
      stoppedByJob = trigger.stoppedByJob;
    }
    if (park) atomicsWait(park, 0, seq);
    else atomicsWait(ctrl, WORD_WAIT_SEQ, seq);
  }
}

function rethrowIfUnwound(
  ctrl: Int32Array,
  state: number,
  unwind: { readonly error: unknown } | undefined,
): void {
  if (!unwind) return;
  if (state === LaneState.DONE) atomicsStore(ctrl, WORD_STATE, LaneState.IDLE);
  throw unwind.error;
}

function pollCancelTrigger(
  lane: CancellableLane,
  control: SyncWaitControl,
): {
  readonly unwind: { readonly error: unknown } | undefined;
  readonly cancelled: boolean;
  readonly stoppedByJob: boolean;
} {
  const unwind = pollActive(control);
  const stopped = control.isJobStopped?.() === true;
  const interrupted = control.interruptPending?.() === true;
  const cancelled = unwind !== undefined || stopped || interrupted;
  if (cancelled) lane.requestCancel();
  return {
    unwind,
    cancelled,
    stoppedByJob: cancelled && stopped && unwind === undefined && !interrupted,
  };
}

function settledLaneState(lane: CancellableLane): number | undefined {
  const ctrl = lane.view.ctrl;
  const st = atomicsLoad(ctrl, WORD_STATE);
  if (st === LaneState.DONE || st === LaneState.FRAME_TO_GUEST || st === LaneState.OWNER_LOST) {
    return st;
  }
  if (atomicsLoad(ctrl, WORD_OWNER_EPOCH) !== lane.ownerEpoch) return LaneState.OWNER_LOST;
  return undefined;
}
