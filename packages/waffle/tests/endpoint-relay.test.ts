import { expect, test } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { describeResource, type Stream } from "../core/descriptors.js";
import { RIGHT_FD_READ, RIGHT_FD_WRITE, RIGHT_POLL_FD_READWRITE } from "../core/rights.js";
import { SlotKind } from "../core/slot-kind.js";
import { PipeController } from "../proc/pipes.js";
import { SlotAccess } from "../vfs/kernel/index.js";
import { VfsOpcode } from "../vfs/transport/lane-layout.js";
import { createKernelLane, type KernelLane } from "./fixtures/kernel-lane.js";
import {
  relayLanePreview1,
  RelayLaneOp,
  type RelayLaneOpName,
  type RelayLaneRequest,
} from "./fixtures/relay-lane-ops.js";

// Lane A runs on the test's thread and lane B in a Worker: two lanes of one process in separate
// realms. B cannot map a pipe ring A created, so it reaches A's pipe ends through the kernel.

const PID = 4242;
const IOVEC = 64;
const NBYTES = 96;
const DATA = 512;
const PIPE_READ_RIGHTS = RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE;
const PIPE_WRITE_RIGHTS = RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE;
const WASI_EAGAIN = 6;
const WASI_EPIPE = 64;
/** How long a test waits for a lane in another realm before it fails rather than hangs. */
const HANG_CAP_MS = 10_000;
/** How long a blocked read gets to show it is still blocked before data arrives. */
const BLOCKED_WINDOW_MS = 100;
const POLL_MS = 5;
/** Each test's own cap: several lane round trips, each under `HANG_CAP_MS`. */
const TEST_CAP_MS = 30_000;
const utf8 = new TextEncoder();
const text = new TextDecoder();

interface ReadResult {
  readonly errno: number;
  readonly text: string;
}
interface WriteResult {
  readonly errno: number;
  readonly written: number;
}

/** Lane B on its own thread. */
interface RemoteLane {
  run<T>(op: RelayLaneOpName, fd: number, extra?: Partial<RelayLaneRequest>): Promise<T>;
}

/** The guest client's one synchronous request path, which a test wraps to count requests. */
interface RequestSeam {
  runSimpleSync(this: unknown, opcode: number, ...rest: unknown[]): unknown;
}

interface RelayLanes {
  readonly sharedFs: SharedFilesystem;
  readonly a: KernelLane;
  readonly b: RemoteLane;
  /** A pipe A creates: its read and write ends at their slot numbers. */
  pipe(): { readonly read: number; readonly write: number };
}

/** Start lane B in `worker` on `connection`, and run each operation in order. */
async function startRemoteLane(
  worker: Worker,
  connection: unknown,
  wake: Int32Array,
): Promise<RemoteLane> {
  let queue: Promise<unknown> = Promise.resolve();
  const answer = () =>
    new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("lane B did not answer")), HANG_CAP_MS);
      worker.onmessage = ({ data }) => {
        clearTimeout(timer);
        if (data.error) reject(new Error(data.error));
        else resolve(data.result);
      };
    });
  const ready = answer();
  worker.postMessage({ type: "start", connection, wake: wake.buffer }, [
    (connection as { readonly port: MessagePort }).port,
  ]);
  await ready;
  return {
    run<T>(op: RelayLaneOpName, fd: number, extra: Partial<RelayLaneRequest> = {}) {
      const reply = queue.then(() => {
        const answered = answer();
        worker.postMessage({
          type: "op",
          op,
          fd,
          ...extra,
        } satisfies RelayLaneRequest);
        return answered as Promise<T>;
      });
      queue = reply.catch(() => undefined);
      return reply;
    },
  };
}

async function withRelayLanes(run: (lanes: RelayLanes) => Promise<void>): Promise<void> {
  const sharedFs = new SharedFilesystem({ storage: "memory" });
  const wake = new Int32Array(new SharedArrayBuffer(4));
  let a: KernelLane | undefined;
  let worker: Worker | undefined;
  const controllers = new Map<string, PipeController>();
  try {
    await sharedFs.ready();
    // The page serves the pipes it made to the kernel, as the process broker does.
    await sharedFs.servePipeRings((id) => controllers.get(id)?.sharedHandle());
    const identity = sharedFs.createIdentity();
    a = createKernelLane({ client: sharedFs.connect(identity), dispose() {} }, relayLanePreview1());
    worker = new Worker(new URL("./fixtures/relay-lane-worker.ts", import.meta.url).href, {
      type: "module",
    });
    const b = await startRemoteLane(worker, sharedFs.connectSibling(identity), wake);
    const lane = a;
    const pipe = () => {
      const controller = new PipeController({ capacity: 64, wake });
      controllers.set(controller.sharedHandle().id, controller);
      const [read, write] = lane.wasi.descriptors.addPipe(
        describeResource(controller.retain(PID, "read")),
        describeResource(controller.retain(PID, "write")),
        { readBase: PIPE_READ_RIGHTS, writeBase: PIPE_WRITE_RIGHTS },
      );
      return { read, write };
    };
    await run({ sharedFs, a: lane, b, pipe });
  } finally {
    worker?.terminate();
    a?.dispose();
    await sharedFs.dispose();
  }
}

function setIovec(lane: KernelLane, length: number): DataView {
  const view = new DataView(lane.memory.buffer);
  view.setUint32(IOVEC, DATA, true);
  view.setUint32(IOVEC + 4, length, true);
  return view;
}

function readText(lane: KernelLane, fd: number, count: number): ReadResult {
  const view = setIovec(lane, count);
  const errno = lane.call("fd_read", fd, IOVEC, 1, NBYTES);
  const length = errno === 0 ? view.getUint32(NBYTES, true) : 0;
  return {
    errno,
    text: text.decode(new Uint8Array(lane.memory.buffer, DATA, length)),
  };
}

function writeText(lane: KernelLane, fd: number, value: string): number {
  const bytes = utf8.encode(value);
  new Uint8Array(lane.memory.buffer, DATA, bytes.byteLength).set(bytes);
  setIovec(lane, bytes.byteLength);
  return lane.call("fd_write", fd, IOVEC, 1, NBYTES);
}

/** A's read end, read without waiting: its bytes, `0` at EOF, or a negative errno. */
function tryReadA(lane: KernelLane, fd: number): number | string {
  const stream = lane.wasi.descriptors.get(fd)!.resource as Stream;
  const buffer = new Uint8Array(16);
  const read = stream.tryRead!([buffer]);
  return read > 0 ? text.decode(buffer.subarray(0, read)) : read;
}

/** Wait until `probe` returns `expected`, failing at the hang cap. */
async function eventually<T>(probe: () => T, expected: T): Promise<void> {
  const deadline = Date.now() + HANG_CAP_MS;
  while (probe() !== expected) {
    if (Date.now() >= deadline)
      throw new Error(`expected ${String(expected)}, got ${String(probe())}`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

test(
  "B reads and writes a pipe A created, in both directions",
  async () => {
    await withRelayLanes(async ({ a, b, pipe }) => {
      const ab = pipe();
      expect(writeText(a, ab.write, "ping")).toBe(0);
      expect(await b.run<ReadResult>(RelayLaneOp.READ, ab.read, { count: 16 })).toEqual({
        errno: 0,
        text: "ping",
      });

      const ba = pipe();
      expect(await b.run<WriteResult>(RelayLaneOp.WRITE, ba.write, { text: "pong" })).toEqual({
        errno: 0,
        written: 4,
      });
      expect(readText(a, ba.read, 16)).toEqual({ errno: 0, text: "pong" });

      // Poll readiness reaches the ring too: B's read end is readable once A writes.
      expect((await b.run<{ readable: boolean }>(RelayLaneOp.READINESS, ab.read)).readable).toBe(
        false,
      );
      expect(writeText(a, ab.write, "more")).toBe(0);
      expect((await b.run<{ readable: boolean }>(RelayLaneOp.READINESS, ab.read)).readable).toBe(
        true,
      );
    });
  },
  TEST_CAP_MS,
);

test(
  "B's blocking read wakes when A writes",
  async () => {
    await withRelayLanes(async ({ a, b, pipe }) => {
      const { read, write } = pipe();
      let answered = false;
      const reply = b.run<ReadResult>(RelayLaneOp.READ, read, { count: 16 }).finally(() => {
        answered = true;
      });
      await new Promise((resolve) => setTimeout(resolve, BLOCKED_WINDOW_MS));
      expect(answered).toBe(false);
      expect(writeText(a, write, "wake")).toBe(0);
      expect(await reply).toEqual({ errno: 0, text: "wake" });
    });
  },
  TEST_CAP_MS,
);

test(
  "B's last close of A's write end gives A EOF, and of A's read end gives A EPIPE",
  async () => {
    await withRelayLanes(async ({ a, b, pipe }) => {
      const first = pipe();
      expect(writeText(a, first.write, "tail")).toBe(0);
      expect((await b.run<{ errno: number }>(RelayLaneOp.CLOSE, first.write)).errno).toBe(0);
      expect(readText(a, first.read, 16)).toEqual({ errno: 0, text: "tail" });
      await eventually(() => tryReadA(a, first.read), 0);

      const second = pipe();
      expect((await b.run<{ errno: number }>(RelayLaneOp.CLOSE, second.read)).errno).toBe(0);
      await eventually(() => writeText(a, second.write, "x"), WASI_EPIPE);
    });
  },
  TEST_CAP_MS,
);

test(
  "a close that is not the process's last keeps the end open until the last one",
  async () => {
    await withRelayLanes(async ({ a, b, pipe }) => {
      const { read, write } = pipe();
      const { fd: copy } = await b.run<{ fd: number }>(RelayLaneOp.DUP, write);
      // A's close leaves B's copy: no EOF yet.
      expect(a.call("fd_close", write)).toBe(0);
      expect(tryReadA(a, read)).toBe(-WASI_EAGAIN);
      expect((await b.run<WriteResult>(RelayLaneOp.WRITE, copy, { text: "via B" })).errno).toBe(0);
      expect(readText(a, read, 16)).toEqual({ errno: 0, text: "via B" });
      // B's close of the last copy retires the write end.
      expect((await b.run<{ errno: number }>(RelayLaneOp.CLOSE, copy)).errno).toBe(0);
      await eventually(() => tryReadA(a, read), 0);
    });
  },
  TEST_CAP_MS,
);

test(
  "T-I8: B's last close replies while A pins the slot, and the end retires after A unpins",
  async () => {
    await withRelayLanes(async ({ a, b, pipe }) => {
      const { read, write } = pipe();
      const slot = a.fs.client.readSlot(write)!;
      expect(
        a.fs.client.pinSlot(write, SlotKind.PIPE, SlotAccess.WRITE, slot.slotIncarnation),
      ).toBeDefined();
      expect((await b.run<{ errno: number }>(RelayLaneOp.CLOSE, write)).errno).toBe(0);
      expect(a.fs.client.readSlot(write)).toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, BLOCKED_WINDOW_MS));
      expect(tryReadA(a, read)).toBe(-WASI_EAGAIN);
      a.fs.client.unpinSlot();
      await eventually(() => tryReadA(a, read), 0);
    });
  },
  TEST_CAP_MS,
);

test(
  "a lane alone with its pipe makes no request beyond install and close",
  async () => {
    await withRelayLanes(async ({ a, pipe }) => {
      // Every synchronous lane request leaves through `runSimpleSync`.
      const client = a.fs.client as unknown as RequestSeam;
      const run = client.runSimpleSync;
      const opcodes: number[] = [];
      client.runSimpleSync = function (this: unknown, opcode, ...rest) {
        opcodes.push(opcode);
        return run.call(this, opcode, ...rest);
      };
      const { read, write } = pipe();
      expect(writeText(a, write, "solo")).toBe(0);
      expect(readText(a, read, 16)).toEqual({ errno: 0, text: "solo" });
      expect(a.call("fd_close", write)).toBe(0);
      // The single-lane close still retires the end at once: EOF with no kernel round trip.
      expect(tryReadA(a, read)).toBe(0);
      expect(a.call("fd_close", read)).toBe(0);
      expect(opcodes).toEqual([VfsOpcode.INSTALL_PIPE, VfsOpcode.CLOSE, VfsOpcode.CLOSE]);
    });
  },
  TEST_CAP_MS,
);

test(
  "the kernel maps a pipe only while it relays or releases one of its ends",
  async () => {
    await withRelayLanes(async ({ sharedFs, a, b, pipe }) => {
      // A lane alone never makes the kernel map its pipe.
      const solo = pipe();
      expect(writeText(a, solo.write, "solo")).toBe(0);
      expect(a.call("fd_close", solo.write)).toBe(0);
      expect(a.call("fd_close", solo.read)).toBe(0);
      expect(sharedFs.kernelPipeCount).toBe(0);

      // B's transfer maps the pipe; A's own last closes of both ends unmap it.
      const relayed = pipe();
      expect(writeText(a, relayed.write, "hop")).toBe(0);
      expect(await b.run<ReadResult>(RelayLaneOp.READ, relayed.read, { count: 16 })).toEqual({
        errno: 0,
        text: "hop",
      });
      expect(sharedFs.kernelPipeCount).toBe(1);
      expect(a.call("fd_close", relayed.read)).toBe(0);
      expect(a.call("fd_close", relayed.write)).toBe(0);
      await eventually(() => sharedFs.kernelPipeCount, 0);

      // B's last close maps the pipe to release A's reference, then unmaps it.
      const retired = pipe();
      expect((await b.run<{ errno: number }>(RelayLaneOp.CLOSE, retired.write)).errno).toBe(0);
      await eventually(() => tryReadA(a, retired.read), 0);
      await eventually(() => sharedFs.kernelPipeCount, 0);
    });
  },
  TEST_CAP_MS,
);
