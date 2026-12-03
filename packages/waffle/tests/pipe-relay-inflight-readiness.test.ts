import { expect, test } from "bun:test";
import { DescriptorTable } from "../core/descriptors.js";
import { MemFS } from "../fs/memory.js";
import { ProcessABI } from "../proc/abi.js";
import type { PipeEndpoint } from "../proc/pipes.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessSupervisor } from "../proc/supervisor.js";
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

const ALL = (1n << 29n) - 1n;
const SUBSCRIPTIONS = 256;
const EVENTS = 512;
const BYTES = 4096;

/** A process whose descriptor 3 is `reader`, driven through its ABI's poll and read imports. */
function pollProcess(reader: PipeEndpoint) {
  const descriptors = new DescriptorTable();
  const supervisor = new ProcessSupervisor({
    registry: new ExecutableRegistry(),
    launch() {
      throw new Error("not launched by this test");
    },
  });
  const pid = supervisor.createRoot({ descriptors });
  const memory = new WebAssembly.Memory({ initial: 1 });
  let waits = 0;
  const abi = new ProcessABI({
    processIdentity: supervisor.get(pid)!.processIdentity,
    memory,
    descriptors,
    fs: new MemFS(),
    pid,
    service: supervisor,
    signals: supervisor.get(pid)!,
    wait() {
      waits++;
    },
  });
  const fd = descriptors.open(reader, ALL, ALL);
  const view = new DataView(memory.buffer);
  view.setUint32(SUBSCRIPTIONS, 0, true);
  view.setUint32(SUBSCRIPTIONS + 4, fd, true);
  view.setBigUint64(SUBSCRIPTIONS + 8, 1n, true);
  return {
    poll: (timeout: number) => abi.imports.poll!(SUBSCRIPTIONS, 1, timeout, EVENTS),
    read: (count: number) => abi.imports.read!(fd, BYTES, count),
    get waits() {
      return waits;
    },
    close() {
      descriptors.dispose();
      supervisor.dispose();
    },
  };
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

// The reader the relay selected closes after the relay claimed its demand, so Ring.write fails
// and the four bytes stay staged. Another reader that scans at any step between handoffs (on
// this thread a scan inside one would wait for itself) must never count them twice, and if it
// saw fewer than four it must get a wake once the relay is done.
test("a reader scanning at every step of a failed delivery is never left asleep", () => {
  const { page, pipe, reader, other } = relayPipe();
  const generation = new Int32Array(reader.handle().buffer, 40, 1);
  const observed: { wake: number; nbytes: number }[] = [];
  page.pause("relay.deliver", () => reader.close());
  const restore = beforeEachAtomic(page, () => {
    if (Atomics.load(generation, 0) & 1) return;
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

// A scan holds the reader ring's consumed cursor from before the reader drains a delivery and
// the relay delivers four more bytes. Pairing it with the published cursor from after them
// would report eight bytes, but the pipe never holds more than four here.
test("a scan that loads a ring cursor before a drain and a delivery counts the bytes once", async () => {
  const { page, pipe, writer, reader, streams } = relayPipe();
  pipe.pumpRelay();
  const consumed = page.pipes.pipeRingOffset(reader.handle()) + 16;
  const scan = new GatedWorker("pipe-scan-worker.ts");
  try {
    await scan.start({
      handle: reader.handle(),
      stop: { byteOffset: consumed, index: 0, after: true },
    });
    scan.set(1);
    scan.until(1);
    expect(streams.take(reader, 4)).toBe(4);
    expect(streams.take(reader, 4)).toBe(AGAIN);
    expect(streams.write(writer, 0, 4)).toBe(4);
    pipe.pumpRelay();
    scan.set(2);
    scan.until(2);
    expect(scan.result).toBe(4);
    expect(streams.take(reader, 8)).toBe(4);
  } finally {
    scan.terminate();
  }
}, 30_000);

/** `relayPipe` with its supervisor in a worker, parked inside its first delivery after the
 * reader's bytes were published and before the staged count was cleared. */
async function parkedDelivery(release?: number) {
  const pipe = relayPipe();
  const supervisor = new GatedWorker("pipe-supervisor-worker.ts");
  await supervisor.start({ handle: pipe.writer.handle(), release });
  supervisor.set(1);
  supervisor.until(1);
  return { ...pipe, supervisor };
}

// The reader drains the delivery the parked supervisor just published, then scans while word 4
// still counts those bytes. The scan must wait for the handoff and then see no phantom bytes.
test("a reader that drains a delivery inside its handoff sees no phantom bytes, then hangup", async () => {
  const { writer, reader, streams, supervisor } = await parkedDelivery();
  const scan = new GatedWorker("pipe-scan-worker.ts");
  try {
    await scan.start({ handle: reader.handle() });
    expect(streams.take(reader, 4)).toBe(4);
    scan.set(1);
    expect(scan.until(2, 3)).toBe(3);
    supervisor.set(2);
    supervisor.until(2);
    scan.until(2);
    expect(scan.result).toBe(0);
    expect(reader.readiness()).toMatchObject({ readable: false, hangup: false, nbytes: 0 });
    writer.close();
    supervisor.set(3);
    supervisor.until(3);
    expect(reader.readiness()).toMatchObject({ readable: true, hangup: true, nbytes: 0 });
  } finally {
    supervisor.terminate();
    scan.terminate();
  }
}, 30_000);

// bash-web's `read -t 0` decides from one zero-timeout process poll. While the parked
// supervisor's handoff is open, that poll must wait for it and report the bytes a read takes.
test("a zero-timeout process poll that overlaps a delivery reports the bytes a read returns", async () => {
  const { reader, supervisor } = await parkedDelivery(250);
  const process = pollProcess(reader);
  try {
    expect(process.poll(0)).toBe(1);
    expect(supervisor.until(2)).toBe(2);
    expect(process.read(8)).toBe(4);
    expect(process.waits).toBe(0);
  } finally {
    process.close();
    supervisor.terminate();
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
