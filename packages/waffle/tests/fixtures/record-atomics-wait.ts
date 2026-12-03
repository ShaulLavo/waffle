/**
 * Records every `Atomics.wait` call in this Worker: the timeout it asked for and the clock when it
 * returned. Import it before any runtime module: the runtime captures `Atomics.wait` when it
 * loads, so its own waits then pass through this wrapper and a test can check the timeout each
 * wait asked for, not how late the OS woke it.
 */
import type { RecordedWait } from "./deadline-wait-check.js";

export const recordedWaits: RecordedWait[] = [];

type WaitResult = "ok" | "not-equal" | "timed-out";
const wait = Atomics.wait;
const clock = performance.now.bind(performance);

function recordedWait(
  array: Int32Array,
  index: number,
  value: number,
  timeout?: number,
): WaitResult;
function recordedWait(
  array: BigInt64Array,
  index: number,
  value: bigint,
  timeout?: number,
): WaitResult;
function recordedWait(
  array: Int32Array | BigInt64Array,
  index: number,
  value: number | bigint,
  timeout?: number,
): WaitResult {
  const result: WaitResult = Reflect.apply(wait, Atomics, [array, index, value, timeout]);
  // An omitted timeout waits forever; record it as such so the deadline check rejects it.
  recordedWaits.push({ timeout: timeout ?? Infinity, returnedAt: clock() });
  return result;
}
Atomics.wait = recordedWait;
