import type { PipeEndpointHandle } from "../../proc/pipes.js";

/** A reader's readiness scan in its own thread, stopped once at its read of control word 4
 * (the relay's staged count) so the supervisor can move bytes while the scan is in progress.
 * Gate words: 0 is set by the test (1 scan, 2 resume), 1 by this worker (1 paused, 2 done),
 * 2 holds the scan's nbytes. */
const isolated = import("./pipes-intrinsics.ts").then(({ isolatedPipes }) => isolatedPipes());

function publish(gate: Int32Array, state: number): void {
  Atomics.store(gate, 1, state);
  Atomics.notify(gate, 1);
}

self.onmessage = async ({
  data,
}: MessageEvent<{ handle: PipeEndpointHandle; gate: Int32Array; stop: "before" | "after" }>) => {
  const { pipes, atomics } = await isolated;
  const reader = pipes.attachPipeEndpoint(data.handle);
  const { gate, stop } = data;
  const load = atomics.load;
  let stopped = false;
  const pause = () => {
    stopped = true;
    publish(gate, 1);
    Atomics.wait(gate, 0, 1);
  };
  atomics.load = ((array: Int32Array, index: number) => {
    const staged =
      !stopped && array.buffer === data.handle.buffer && array.byteOffset === 0 && index === 4;
    if (staged && stop === "before") pause();
    const value = Reflect.apply(load, Atomics, [array, index]) as number;
    if (staged && stop === "after") pause();
    return value;
  }) as typeof Atomics.load;
  self.postMessage("ready");
  Atomics.wait(gate, 0, 0);
  const nbytes = reader.readiness().nbytes ?? -1;
  atomics.load = load;
  Atomics.store(gate, 2, nbytes);
  publish(gate, 2);
};
