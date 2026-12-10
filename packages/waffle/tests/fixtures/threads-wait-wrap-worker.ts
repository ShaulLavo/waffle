import { parentPort, workerData } from "node:worker_threads";
import { MAX_WAIT_GENERATION, WaitCell } from "../../core/control/park-lane.js";
import { createSupervisedWaitImports } from "../../interrupt/wait.js";
import type { ThreadWaitEvent } from "../../thread/lane.js";
import type { ThreadKey } from "../../thread/protocol.js";

/** One thread's supervised waits, seeded just before the generation wrap. */
export interface WrapWaiterInput {
  readonly thread: ThreadKey;
  readonly memory: WebAssembly.Memory;
  readonly waits: Int32Array;
  /** `[0]` is the terminal word the test sets to stop the waiter. */
  readonly stop: Int32Array;
  /** `[0]` is the generation registered when the waiter last checked for a terminal stop. */
  readonly checked: Int32Array;
  /** Grow the memory after the sleeping wait registers, so its parked buffer is not current. */
  readonly grow: boolean;
  /** The generation of the wait that sleeps. */
  readonly sleeper: number;
}

export type WrapWaiterReply =
  | ThreadWaitEvent
  | { readonly kind: "returned"; readonly results: readonly number[] };

const input: WrapWaiterInput = workerData;
const port = parentPort;
if (!port) throw new Error("missing owned parent port");
const send = (message: WrapWaiterReply) => port.postMessage(message);
const imports = createSupervisedWaitImports(
  input.memory,
  input.waits,
  () => {
    Atomics.store(input.checked, 0, Atomics.load(input.waits, WaitCell.Generation));
    return Atomics.load(input.stop, 0);
  },
  {
    registered: (registration) => {
      send({ kind: "wait-registered", thread: input.thread, registration });
      if (input.grow && registration.generation === input.sleeper) input.memory.grow(1);
      return true;
    },
    cleared: (generation) => send({ kind: "wait-cleared", thread: input.thread, generation }),
    resumed: () => false,
  },
  MAX_WAIT_GENERATION - 1,
);
// Memory holds 0: the first two waits (MAX, then 1 after the wrap) return "not-equal" at once,
// and the third really sleeps.
const results = [
  imports.__waffle_wait64(8, 1n, -1n, 0),
  imports.__waffle_wait32(8, 1, -1n, 0),
  imports.__waffle_wait64(8, 0n, -1n, 0),
];
send({ kind: "returned", results });
