import type { NotificationWaitSet } from "../../browser/notification-wait.js";

/** One native `Atomics.wait` made by the runtime, as seen by `record-atomics-wait.ts`. */
export interface RecordedWait {
  timeout: number;
  returnedAt: number;
}

type Sample = ReturnType<NotificationWaitSet["sample"]>;

/**
 * One `NotificationWaitSet.wait(observed, deadline)` call: the native waits it made, plus what the
 * guest saw right after it returned (a fresh sample and the set's disposal flag).
 */
export interface DeadlineCall {
  startedAt: number;
  observed: Sample;
  result: ReturnType<NotificationWaitSet["wait"]>;
  returnedAt: number;
  after: Sample;
  disposed: boolean;
  waits: readonly RecordedWait[];
}

/**
 * Checks each call against the absolute deadline. Every native wait must ask for a finite,
 * non-negative timeout no longer than the time left, measured from the latest clock reading known
 * to come before the runtime's own: the guest's reading before the call, then the return time of
 * the previous native wait in the same call. The runtime reads the same clock later, so a correct
 * timeout never exceeds that bound, however the Worker is scheduled or however late the OS wakes
 * it. A call may return without a native wait only on a path where the runtime correctly skips
 * parking, and only with evidence from the guest's side, not the runtime's result alone:
 * "not-equal" needs a sampled value that really changed, "closed" needs the set to be disposed,
 * and "timed-out" needs the guest's clock at or past the deadline.
 */
export function deadlineFailure(deadline: number, calls: readonly DeadlineCall[]): string | null {
  for (const call of calls) {
    const failure = callFailure(deadline, call);
    if (failure) return failure;
  }
  return null;
}

function callFailure(deadline: number, call: DeadlineCall): string | null {
  if (call.waits.length === 0 && !skippedPark(deadline, call))
    return `deadline wait returned "${call.result}" without parking`;
  let known = call.startedAt;
  for (const wait of call.waits) {
    // NaN and Infinity both park until notified, so neither may pass the bound.
    if (!Number.isFinite(wait.timeout) || wait.timeout < 0)
      return "deadline wait requested a non-finite or negative timeout";
    if (wait.timeout > deadline - known) return "absolute deadline restarted after an early wake";
    known = wait.returnedAt;
  }
  return null;
}

function skippedPark(deadline: number, call: DeadlineCall): boolean {
  if (call.result === "not-equal") return sampleChanged(call.observed, call.after);
  if (call.result === "closed") return call.disposed;
  return call.result === "timed-out" && call.returnedAt >= deadline;
}

function sampleChanged(before: Sample, after: Sample): boolean {
  return (
    before.sequence !== after.sequence ||
    before.filesystem !== after.filesystem ||
    before.network !== after.network ||
    before.process !== after.process
  );
}
