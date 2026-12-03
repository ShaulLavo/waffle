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

/** One worker driven through a shared gate: word 0 is the test's command, word 1 the worker's
 * state, word 2 its result. */
class GatedWorker {
  readonly gate = new Int32Array(new SharedArrayBuffer(12));
  private readonly worker: Worker;
  constructor(fixture: string) {
    this.worker = new Worker(new URL(`./fixtures/${fixture}`, import.meta.url));
  }
  async start(message: object): Promise<void> {
    const ready = new Promise((resolve) => this.worker.addEventListener("message", resolve));
    this.worker.postMessage({ ...message, gate: this.gate });
    await ready;
  }
  set(value: number): void {
    Atomics.store(this.gate, 0, value);
    Atomics.notify(this.gate, 0);
  }
  /** Wait until the worker reports one of `states`, and return it. */
  until(...states: number[]): number {
    for (let seen = Atomics.load(this.gate, 1); ; seen = Atomics.load(this.gate, 1)) {
      if (states.includes(seen)) return seen;
      if (Atomics.wait(this.gate, 1, seen, 10_000) === "timed-out")
        throw new Error("worker stalled");
    }
  }
  get result(): number {
    return Atomics.load(this.gate, 2);
  }
  terminate(): void {
    this.worker.terminate();
  }
}

/** Scan `reader` in a worker that stops once at its read of the staged count, and move the
 * relay's bytes while it is stopped. Returns the scan's nbytes. */
async function scanAcrossHandoff(after: boolean): Promise<number> {
  const { page, pipe, reader } = relayPipe();
  const scan = new GatedWorker("pipe-scan-worker.ts");
  try {
    await scan.start({ handle: reader.handle(), stop: { byteOffset: 0, index: 4, after } });
    if (!after) {
      // The scan reads the writer ring, then stops; staging moves the bytes to word 4.
      scan.set(1);
      scan.until(1);
      page.pause("relay.deliver", () => {
        scan.set(2);
        scan.until(2);
      });
      pipe.pumpRelay();
    }
    if (after) {
      // Staged bytes: the scan reads word 4, then stops; delivery moves them to its ring.
      page.pause("relay.deliver", () => {
        scan.set(1);
        scan.until(1);
      });
      pipe.pumpRelay();
      scan.set(2);
      scan.until(2);
    }
    expect(page.settled).toBe(true);
    return scan.result;
  } finally {
    scan.terminate();
  }
}

test("a scan that reads the writer ring before staging and word 4 after it counts once", async () => {
  expect(await scanAcrossHandoff(false)).toBe(4);
}, 30_000);

test("a scan that reads word 4 before delivery and the delivery ring after it counts once", async () => {
  expect(await scanAcrossHandoff(true)).toBe(4);
}, 30_000);

// A supervisor parked inside a handoff forces the reader past its consistent scans. Whatever
// that reader reports then must not pair a ring cursor from before a drain and a second
// delivery with one from after them: the pipe never holds more than four bytes here.
test("a scan that gives up during a handoff never reports more bytes than the pipe held", async () => {
  const { page, writer, reader, streams } = relayPipe();
  const consumed = page.pipes.pipeRingOffset(reader.handle()) + 16;
  const supervisor = new GatedWorker("pipe-supervisor-worker.ts");
  const scan = new GatedWorker("pipe-scan-worker.ts");
  try {
    await supervisor.start({ handle: writer.handle() });
    await scan.start({
      handle: reader.handle(),
      stop: { byteOffset: consumed, index: 0, after: true },
    });
    supervisor.set(1);
    supervisor.until(1);
    scan.set(1);
    const stopped = scan.until(1, 2) === 1;
    // While a scan may hold the old consumed cursor: drain, queue four more, deliver them.
    expect(streams.take(reader, 4)).toBe(4);
    expect(streams.take(reader, 4)).toBe(AGAIN);
    expect(streams.write(writer, 0, 4)).toBe(4);
    supervisor.set(2);
    supervisor.until(2);
    supervisor.set(3);
    supervisor.until(3);
    if (stopped) scan.set(2);
    scan.until(2);
    expect(scan.result).toBeLessThanOrEqual(4);
    expect(reader.readiness().nbytes).toBe(4);
    expect(streams.take(reader, 8)).toBe(4);
  } finally {
    supervisor.terminate();
    scan.terminate();
  }
}, 30_000);

test("attaching a pipe buffer from another layout version names both versions", () => {
  const { pipes } = new PipeRealm();
  const pipe = new pipes.PipeController({ relay: "manual" });
  const handle = pipe.retain(1, "read").handle();
  const word = new Int32Array(handle.buffer, 44, 1);
  const stamped = Atomics.load(word, 0);
  expect(stamped >>> 16).toBe(0x5750);
  const bytes = handle.buffer.byteLength;
  const remedy = "Use the same @waffle-os/runtime version for the host and every bundled worker.";
  Atomics.store(word, 0, (stamped & ~0xffff) | 3);
  const newer = `pipe buffer has layout version 3 and ${bytes} bytes, but this @waffle-os/runtime expects pipe layout version ${stamped & 0xffff} and ${bytes} bytes. ${remedy}`;
  expect(() => pipes.attachPipeEndpoint(handle)).toThrow(newer);
  expect(() => new pipes.PipeController({ relay: "manual" }, handle)).toThrow(newer);
  // The unversioned 40-byte header kept ring 0's first words here.
  Atomics.store(word, 0, 0);
  expect(() => pipes.attachPipeEndpoint(handle)).toThrow(
    `pipe buffer has no layout version and ${bytes} bytes`,
  );
});

test("attaching a pipe buffer smaller than its layout names both sizes", () => {
  const { pipes } = new PipeRealm();
  const pipe = new pipes.PipeController({ relay: "manual" });
  const handle = pipe.retain(1, "read").handle();
  const bytes = handle.buffer.byteLength;
  const word = Atomics.load(new Int32Array(handle.buffer, 44, 1), 0);
  // The previous layout's buffer for the same limits was eight bytes shorter.
  const short = new SharedArrayBuffer(bytes - 8);
  const remedy = "Use the same @waffle-os/runtime version for the host and every bundled worker.";
  const unversioned = { ...handle, buffer: short };
  expect(() => pipes.attachPipeEndpoint(unversioned)).toThrow(
    `pipe buffer has no layout version and ${bytes - 8} bytes, but this @waffle-os/runtime expects pipe layout version ${word & 0xffff} and ${bytes} bytes. ${remedy}`,
  );
  Atomics.store(new Int32Array(short, 44, 1), 0, word);
  expect(() => new pipes.PipeController({ relay: "manual" }, unversioned)).toThrow(
    `pipe buffer has layout version ${word & 0xffff} and ${bytes - 8} bytes`,
  );
  expect(() => pipes.attachPipeEndpoint({ ...handle, buffer: new SharedArrayBuffer(8) })).toThrow(
    "pipe buffer has no layout version and 8 bytes",
  );
});
