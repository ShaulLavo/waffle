import type { PipeEndpointHandle } from "../../proc/pipes.js";

/** A reader's readiness scan in its own thread. With `stop` it stops once at one atomic load of
 * the pipe buffer (its byte offset and index, and whether to stop before or after the load) so
 * the supervisor can move bytes while the scan is in progress. Gate words: 0 is set by the
 * test (1 scan, 2 resume), 1 by this worker (1 stopped, 3 waiting for a relay handoff to end,
 * 2 done), 2 holds the scan's nbytes. */
interface ScanStop {
  byteOffset: number;
  index: number;
  after: boolean;
}

const isolated = import("./pipes-intrinsics.ts").then(({ isolatedPipes }) => isolatedPipes());

function publish(gate: Int32Array, state: number): void {
  Atomics.store(gate, 1, state);
  Atomics.notify(gate, 1);
}

self.onmessage = async ({
  data,
}: MessageEvent<{ handle: PipeEndpointHandle; gate: Int32Array; stop?: ScanStop }>) => {
  const { pipes, atomics } = await isolated;
  const reader = pipes.attachPipeEndpoint(data.handle);
  const { gate, stop } = data;
  const { load, wait } = atomics;
  let stopped = false;
  let waited = false;
  const pause = () => {
    stopped = true;
    publish(gate, 1);
    Atomics.wait(gate, 0, 1);
  };
  atomics.load = ((array: Int32Array, index: number) => {
    const target =
      stop !== undefined &&
      !stopped &&
      array.buffer === data.handle.buffer &&
      array.byteOffset === stop.byteOffset &&
      index === stop.index;
    if (target && !stop.after) pause();
    const value = Reflect.apply(load, Atomics, [array, index]) as number;
    if (target && stop.after) pause();
    return value;
  }) as typeof Atomics.load;
  atomics.wait = ((...args: Parameters<typeof Atomics.wait>) => {
    if (!waited && args[0].buffer === data.handle.buffer) {
      waited = true;
      publish(gate, 3);
    }
    return Reflect.apply(wait, Atomics, args) as ReturnType<typeof Atomics.wait>;
  }) as typeof Atomics.wait;
  self.postMessage("ready");
  Atomics.wait(gate, 0, 0);
  const nbytes = reader.readiness().nbytes ?? -1;
  atomics.load = load;
  atomics.wait = wait;
  Atomics.store(gate, 2, nbytes);
  publish(gate, 2);
};
