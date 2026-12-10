import { parentPort, workerData } from "node:worker_threads";
import { createJobStopController } from "../../browser/worker/job-stop.js";
import { createFrontEndWaitImports } from "../../browser/worker/supervised-waits.js";
import { ParkLaneWord, parkLaneStopAck } from "../../core/control/park-lane.js";
import { terminalInterrupt } from "../../interrupt/check.js";
import type { OutcomeWord } from "../../proc/outcome.js";

/** The front-end's supervised waits over a real park lane and job-stop cells, in their own Worker. */
export interface FrontEndWaitInput {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly memory: WebAssembly.Memory;
  readonly parkLane: SharedArrayBuffer;
  readonly jobStop: SharedArrayBuffer;
  readonly outcome: OutcomeWord;
  /** `[0]` is set once the waiter sits between its terminal check and its sleep; `[1]` lets it on. */
  readonly gate: Int32Array;
  readonly address: number;
  readonly expected: number | bigint;
  /** Hold the waiter in the check-to-sleep window until the test opens the gate. */
  readonly window: boolean;
}

export type FrontEndWaitReply =
  | { readonly kind: "returned"; readonly result: number; readonly parks: number }
  | { readonly kind: "trapped"; readonly native: boolean; readonly parks: number };

const input: FrontEndWaitInput = workerData;
const port = parentPort;
if (!port) throw new Error("missing owned parent port");
let checks = 0;
let parks = 0;
const terminal = () => {
  // The waiter reads its terminal state, then sits in the window before it sleeps.
  const value = terminalInterrupt(input.outcome);
  checks++;
  if (!input.window || checks !== 1) return value;
  Atomics.store(input.gate, 0, 1);
  Atomics.notify(input.gate, 0);
  Atomics.wait(input.gate, 1, 0);
  return value;
};
// The outcome word stands in for the fatal interrupt word here. The front-end's fatal check does
// not throw for a fatal interrupt that is published but not yet claimed, so this one never
// throws: a kill published during a stop reaches the guest only through the wait's terminal check.
const jobStop = createJobStopController(
  undefined,
  () => true,
  () => {},
);
jobStop.bind(
  new Int32Array(input.jobStop),
  // An owner-registered image acknowledges in its park lane's own STOP_ACK word.
  parkLaneStopAck(input.parkLane),
  undefined,
  new Int32Array(input.parkLane, ParkLaneWord.PARK * 4, 1),
);
const waits = createFrontEndWaitImports({
  parkLane: input.parkLane,
  memory: () => input.memory,
  terminal,
  stop: {
    onFutexWaitEnter: () => jobStop.onFutexWaitEnter(),
    onFutexWaitExit: () => jobStop.onFutexWaitExit(),
    isStopped: () => jobStop.isStopped(),
    parkWhileStopped: () => {
      parks++;
      jobStop.parkWhileStopped();
    },
  },
});
try {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(input.bytes), {
    env: { memory: input.memory, value: () => 17 },
    runtime_proc: { __waffle_fatal: () => terminalInterrupt(input.outcome), ...waits },
  });
  const run = instance.exports.run;
  if (typeof run !== "function") throw new Error("missing test entry");
  const result = run(input.address, input.expected, -1n);
  port.postMessage({ kind: "returned", result, parks } satisfies FrontEndWaitReply);
} catch (error) {
  const native = error instanceof WebAssembly.RuntimeError;
  port.postMessage({ kind: "trapped", native, parks } satisfies FrontEndWaitReply);
} finally {
  port.close();
}
