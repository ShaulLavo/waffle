import type { PipeEndpointHandle } from "../../proc/pipes.js";

/** The pipe's relay supervisor in its own thread. It parks once inside its first delivery,
 * after Ring.write published the bytes and before it clears the staged count (control word 4),
 * so the handoff stays open while the test drives readers and writers. With `release` it resumes
 * by itself after that many milliseconds, for a test thread that blocks meanwhile. Gate words: 0
 * is set by the test (1 pump, 2 resume, 3 pump again), 1 by this worker (1 parked, 2 first pump
 * done, 3 second pump done). */
const isolated = import("./pipes-intrinsics.ts").then(({ isolatedPipes }) => isolatedPipes());

function publish(gate: Int32Array, state: number): void {
  Atomics.store(gate, 1, state);
  Atomics.notify(gate, 1);
}

self.onmessage = async ({
  data,
}: MessageEvent<{ handle: PipeEndpointHandle; gate: Int32Array; release?: number }>) => {
  const { pipes, atomics } = await isolated;
  const supervisor = new pipes.PipeController({ relay: "manual" }, data.handle);
  const { gate } = data;
  const store = atomics.store;
  let parked = false;
  atomics.store = ((array: Int32Array, index: number, value: number) => {
    const clear =
      !parked && array.buffer === data.handle.buffer && array.byteOffset === 0 && index === 4;
    if (clear && value === 0) {
      parked = true;
      publish(gate, 1);
      Atomics.wait(gate, 0, 1, data.release);
    }
    return Reflect.apply(store, Atomics, [array, index, value]) as number;
  }) as typeof Atomics.store;
  self.postMessage("ready");
  Atomics.wait(gate, 0, 0);
  supervisor.pumpRelay();
  publish(gate, 2);
  Atomics.wait(gate, 0, 2);
  supervisor.pumpRelay();
  publish(gate, 3);
};
