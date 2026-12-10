import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { Worker } from "node:worker_threads";
import { FIRST_WAIT_GENERATION, MAX_WAIT_GENERATION } from "../core/control/park-lane.ts";
import { ThreadWaitOwner } from "../thread/lane.ts";
import type { WrapWaiterInput, WrapWaiterReply } from "./fixtures/threads-wait-wrap-worker.ts";
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.ts";

// A real waiter whose supervised wait generations wrap, owned by a real ThreadWaitOwner.
setDefaultTimeout(testCap());

const NOT_EQUAL = 1;
const TRAP = -1;
const SLEEPER = FIRST_WAIT_GENERATION + 1;
const workers = new Set<Worker>();

afterEach(async () => {
  for (const worker of workers) await worker.terminate();
  workers.clear();
});

async function until(ready: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + CHILD_LIMIT_MS;
  while (!ready()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(1);
  }
}

for (const grow of [false, true]) {
  test(`a waiter parked after the wrap is retained and woken by a terminal stop${grow ? " after growth" : ""}`, async () => {
    const input: WrapWaiterInput = {
      thread: { directory: "wait-wrap", pid: 1, tid: 2 },
      memory: new WebAssembly.Memory({ initial: 1, maximum: 4, shared: true }),
      waits: new Int32Array(new SharedArrayBuffer(12)),
      stop: new Int32Array(new SharedArrayBuffer(4)),
      checked: new Int32Array(new SharedArrayBuffer(4)),
      grow,
      sleeper: SLEEPER,
    };
    const retained: number[] = [];
    const released: number[] = [];
    const failures: unknown[] = [];
    const owner = new ThreadWaitOwner({
      thread: input.thread,
      memory: input.memory,
      waits: input.waits,
      terminal: () => Atomics.load(input.stop, 0) !== 0,
      retain(registration) {
        retained.push(registration.generation);
        return () => {
          released.push(registration.generation);
        };
      },
      failed: (cause) => {
        failures.push(cause);
      },
    });
    const worker = new Worker(new URL("./fixtures/threads-wait-wrap-worker.ts", import.meta.url), {
      workerData: input,
    });
    workers.add(worker);
    const returned = Promise.withResolvers<readonly number[]>();
    worker.on("message", (message: WrapWaiterReply) => {
      if (message.kind === "returned") returned.resolve(message.results);
      else owner.receive(message);
    });
    worker.once("error", (error) => returned.reject(error));
    // The sleeping wait has registered and passed its terminal check: stop it.
    await until(() => Atomics.load(input.checked, 0) === SLEEPER, "the sleeping wait");
    Atomics.store(input.stop, 0, 1);
    owner.beginTerminal();
    expect(await returned.promise).toEqual([NOT_EQUAL, NOT_EQUAL, TRAP]);
    // The port delivered every registration and clear before the result. Every generation,
    // before and after the wrap, retained its buffer until cleared.
    owner.receive({ kind: "host-idle", thread: input.thread });
    expect(retained).toEqual([MAX_WAIT_GENERATION, FIRST_WAIT_GENERATION, SLEEPER]);
    expect(released).toEqual(retained);
    expect(failures).toEqual([]);
  });
}
