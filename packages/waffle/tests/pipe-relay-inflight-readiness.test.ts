import { expect, test } from "bun:test";
import { PipeRealm, PipeStreams as Streams, plainRealm } from "./fixtures/pipe-interleave.ts";

const AGAIN = -6;
const ATOMICS = [
  "load",
  "store",
  "compareExchange",
  "add",
  "sub",
  "and",
  "or",
  "exchange",
  "notify",
];

/** A relay pipe whose writer queued four bytes and whose `reader` posted demand for them. */
function relayPipe() {
  const page = new PipeRealm();
  const pipe = new page.pipes.PipeController({ relay: "manual" });
  const host = pipe.retain(1, "read");
  const writer = pipe.retain(4, "write");
  const reader = plainRealm.adopt(host.forProcess(2));
  const other = plainRealm.adopt(host.forProcess(3));
  host.close();
  expect(pipe.mode).toBe("relay");
  const streams = new Streams();
  expect(streams.write(writer, 0, 4)).toBe(4);
  expect(streams.take(reader, 4)).toBe(AGAIN);
  return { page, pipe, writer, reader, other, streams };
}

/** Run `observe` before every atomic operation the supervisor's realm makes. */
function beforeEachAtomic(page: PipeRealm, observe: () => void): () => void {
  const target = page.atomics as unknown as Record<string, (...args: unknown[]) => unknown>;
  const originals = ATOMICS.map((name) => [name, target[name]!] as const);
  for (const [name, original] of originals) {
    target[name] = (...args: unknown[]) => {
      observe();
      return Reflect.apply(original, Atomics, args);
    };
  }
  return () => {
    for (const [name, original] of originals) target[name] = original;
  };
}

// Control word 4 counts bytes the relay took from a writer and has not delivered yet. A reader
// may drain a delivery the moment Ring.write publishes it, before the relay's next store. Its
// poll must then block for EOF, not report the drained bytes as readable a second time.
test("a reader that drains a relay delivery at once sees no phantom bytes, then hangup", () => {
  const { page, pipe, writer, reader, other, streams } = relayPipe();
  other.close();
  const control = writer.handle().buffer;
  const store = page.atomics.store;
  const observed: { taken: number; readable: boolean; nbytes: number | undefined }[] = [];
  let wake = 0;
  // Run the reader just before each relay store to the in-flight word, including the one that
  // follows Ring.write publishing the delivery, and sample its readiness once it drains it.
  page.atomics.store = ((array: Int32Array, index: number, value: number) => {
    if (
      observed.length === 0 &&
      array.buffer === control &&
      array.byteOffset === 0 &&
      index === 4
    ) {
      const taken = streams.take(reader, 4);
      wake = Atomics.load(pipe.notification, 0);
      const state = reader.readiness();
      if (taken === 4) observed.push({ taken, readable: state.readable, nbytes: state.nbytes });
    }
    return Reflect.apply(store, Atomics, [array, index, value]);
  }) as typeof Atomics.store;
  try {
    pipe.pumpRelay();
  } finally {
    page.atomics.store = store;
  }
  expect(observed).toEqual([{ taken: 4, readable: false, nbytes: 0 }]);
  // Its poll sleeps on the wake word it read before that scan: something must bump it.
  expect(Atomics.load(pipe.notification, 0)).not.toBe(wake);
  writer.close();
  pipe.pumpRelay();
  const state = reader.readiness();
  expect({ readable: state.readable, hangup: state.hangup }).toEqual({
    readable: true,
    hangup: true,
  });
});

// The reader the relay selected closes after the relay claimed its demand, so Ring.write fails
// and the four bytes stay staged. Another reader that scans at any step meanwhile must never
// count them twice, and if it saw fewer than four it must get a wake once the relay is done.
test("a reader scanning at every step of a failed delivery is never left asleep", () => {
  const { page, pipe, reader, other } = relayPipe();
  const observed: { wake: number; nbytes: number }[] = [];
  page.pause("relay.deliver", () => reader.close());
  const restore = beforeEachAtomic(page, () => {
    const wake = Atomics.load(pipe.notification, 0);
    observed.push({ wake, nbytes: other.readiness().nbytes ?? -1 });
  });
  try {
    pipe.pumpRelay();
  } finally {
    restore();
  }
  expect(page.settled).toBe(true);
  expect(other.readiness().nbytes).toBe(4);
  const wake = Atomics.load(pipe.notification, 0);
  expect(observed.length).toBeGreaterThan(0);
  expect(observed.filter((seen) => seen.nbytes > 4)).toEqual([]);
  expect(observed.filter((seen) => seen.nbytes < 4 && seen.wake === wake)).toEqual([]);
});

/** Scan `reader` in a worker that stops once at its read of the staged count, and move the
 * relay's bytes while it is stopped. Returns the scan's nbytes. */
async function scanAcrossHandoff(stop: "before" | "after"): Promise<number> {
  const { page, pipe, reader } = relayPipe();
  const gate = new Int32Array(new SharedArrayBuffer(12));
  const set = (value: number) => {
    Atomics.store(gate, 0, value);
    Atomics.notify(gate, 0);
  };
  const until = (state: number) => {
    for (let seen = Atomics.load(gate, 1); seen !== state; seen = Atomics.load(gate, 1)) {
      if (Atomics.wait(gate, 1, seen, 10_000) === "timed-out") throw new Error("scan stalled");
    }
  };
  const worker = new Worker(new URL("./fixtures/pipe-scan-worker.ts", import.meta.url));
  try {
    const ready = new Promise((resolve) => worker.addEventListener("message", resolve));
    worker.postMessage({ handle: reader.handle(), gate, stop });
    await ready;
    if (stop === "before") {
      // The scan reads the writer ring, then stops; staging moves the bytes to word 4.
      set(1);
      until(1);
      page.pause("relay.deliver", () => {
        set(2);
        until(2);
      });
      pipe.pumpRelay();
    }
    if (stop === "after") {
      // Staged bytes: the scan reads word 4, then stops; delivery moves them to its ring.
      page.pause("relay.deliver", () => {
        set(1);
        until(1);
      });
      pipe.pumpRelay();
      set(2);
      until(2);
    }
    expect(page.settled).toBe(true);
    return Atomics.load(gate, 2);
  } finally {
    worker.terminate();
  }
}

test("a scan that reads the writer ring before staging and word 4 after it counts once", async () => {
  expect(await scanAcrossHandoff("before")).toBe(4);
}, 30_000);

test("a scan that reads word 4 before delivery and the delivery ring after it counts once", async () => {
  expect(await scanAcrossHandoff("after")).toBe(4);
}, 30_000);
