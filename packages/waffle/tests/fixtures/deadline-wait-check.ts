/** One native `Atomics.wait` made by the runtime, as seen by `record-atomics-wait.ts`. */
export interface RecordedWait {
  timeout: number;
  returnedAt: number;
}

/** One `NotificationWaitSet.wait(sample, deadline)` call and the native waits it made. */
export interface DeadlineCall {
  startedAt: number;
  result: string;
  returnedAt: number;
  waits: readonly RecordedWait[];
}

/**
 * Checks that every native wait asked for no more than the time left before the absolute
 * deadline. The bound for each wait uses the latest clock reading known to come before the
 * runtime's own: the guest's reading just before the call, then the return time of the
 * previous native wait in the same call. The runtime reads the same clock later, so a correct
 * timeout never exceeds that bound, however the Worker is scheduled or however late the OS wakes
 * it. A call with no native wait is expected only when the deadline had already passed.
 */
export function deadlineFailure(deadline: number, calls: readonly DeadlineCall[]): string | null {
  if (calls.some((call) => restarted(deadline, call)))
    return "absolute deadline restarted after an early wake";
  if (calls.some((call) => call.waits.length > 0 || expired(deadline, call))) return null;
  return "deadline waits were not observed";
}

function restarted(deadline: number, call: DeadlineCall): boolean {
  let known = call.startedAt;
  for (const wait of call.waits) {
    if (wait.timeout > deadline - known) return true;
    known = wait.returnedAt;
  }
  return false;
}

function expired(deadline: number, call: DeadlineCall): boolean {
  return call.result === "timed-out" && call.returnedAt >= deadline;
}
