import { ServedCursors } from "../../browser/process-broker/served-cursors.js";
import { SharedFilesystem } from "../../browser/shared-fs.js";
import {
  TerminalOutputBudget,
  type TerminalOutputConnection,
  type TerminalOutputReader,
} from "../../browser/terminal-output.js";
import { describeResource, type Stream } from "../../core/descriptors.js";
import { RIGHT_FD_READ, RIGHT_FD_WRITE, RIGHT_POLL_FD_READWRITE } from "../../core/rights.js";
import { PipeController } from "../../proc/pipes.js";
import type { VfsConnection, VfsIdentity } from "../../vfs/runtime-bridge.js";
import { createKernelLane, type KernelLane } from "./kernel-lane.js";
import {
  RELAY_CONTROL_BYTES,
  relayLanePreview1,
  type RelayLaneOpName,
  type RelayLaneRequest,
} from "./relay-lane-ops.js";

// Lane A runs on the test's thread and lane B in a Worker: two lanes of one process in separate
// realms. B cannot map a pipe ring A created, so it reaches A's pipe ends through the kernel.

/** The pid every relay test pipe's ends are retained for. */
export const PIPE_PID = 4242;
/** The root lane A's cursor posts are kept under. */
export const CURSOR_ROOT = 1;
const IOVEC = 64;
const NBYTES = 96;
const DATA = 512;
const PIPE_READ_RIGHTS = RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE;
const PIPE_WRITE_RIGHTS = RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE;
/** How long a test waits for a lane in another realm before it fails rather than hangs. */
const HANG_CAP_MS = 10_000;
/** How long a blocked operation gets to show it is still blocked. */
const BLOCKED_WINDOW_MS = 100;
const POLL_MS = 5;
/** Each test's own cap: several lane round trips, each under `HANG_CAP_MS`. */
export const TEST_CAP_MS = 30_000;
const utf8 = new TextEncoder();
const text = new TextDecoder();

export interface ReadResult {
  readonly errno: number;
  readonly text: string;
}
export interface WriteResult {
  readonly errno: number;
  readonly written: number;
}

/**
 * A root's page terminal destination, as the process broker's terminal outputs keep it: each
 * image writes through a buffer of its own, and the page delivers every buffer to the destination.
 */
class RootTerminal {
  readonly #budget = new TerminalOutputBudget();
  #stdout = "";
  #stderr = "";

  /** A new image's buffer. */
  open(): TerminalOutputReader {
    return this.#budget.open();
  }

  /** Buffers whose writers wait for credit. */
  wanting(): number {
    let wanting = 0;
    for (const reader of this.#budget.readers) if (reader.wants()) wanting++;
    return wanting;
  }

  /** Deliver what the buffers hold, and return everything delivered to stdout and stderr. */
  service(): { readonly stdout: string; readonly stderr: string } {
    this.#budget.service((target, data) => {
      if (target === 2) this.#stderr += text.decode(data);
      else this.#stdout += text.decode(data);
      return data.length;
    });
    return { stdout: this.#stdout, stderr: this.#stderr };
  }
}

/** Lane B on its own thread. */
export interface RemoteLane {
  run<T>(op: RelayLaneOpName, fd: number, extra?: Partial<RelayLaneRequest>): Promise<T>;
}

/** A pipe a lane installed: its read and write ends at their slot numbers. */
interface RelayPipe {
  readonly read: number;
  readonly write: number;
  readonly controller: PipeController;
}

interface PipeOptions {
  readonly readBase?: bigint;
  readonly writeBase?: bigint;
  /**
   * The pipe's ring notifies a word of its own, as a pipe created under another root does, rather
   * than the `wake` word the lanes wait on.
   */
  readonly ownWake?: boolean;
}

export interface RelayLanes {
  readonly sharedFs: SharedFilesystem;
  readonly identity: VfsIdentity;
  readonly a: KernelLane;
  readonly b: RemoteLane;
  /** The process directory wake word the lanes wait on, which every pipe not `ownWake` notifies. */
  readonly wake: Int32Array;
  /** Lane B's wait cells (`RelayControl`). */
  readonly control: Int32Array;
  /** Each request lane A published, by opcode. */
  readonly aRequests: number[];
  /** Pipes the kernel asked the page for, in order. */
  readonly mapped: string[];
  /** Pipes the kernel let go of, in order. */
  readonly unmapped: string[];
  /** Ring releases the kernel reported it could not make. */
  readonly faults: Error[];
  /** The page's posted synthetic-file cursors, as the process broker keeps them. */
  readonly cursors: ServedCursors;
  /** Cursors lane A posted, in order. */
  readonly postedCursors: string[];
  /** Cursors the kernel asked the page for, in order. */
  readonly cursorRequests: string[];
  /** The fs context each request named as the description's installer, in order. */
  readonly cursorInstallers: number[];
  /** Cursors whose descriptions the kernel said are gone, in order. */
  readonly releasedCursors: string[];
  /**
   * Hold lane A's cursor posts back from the page, as a post still in flight on the image's
   * attachment port is. `deliver` hands them to the page; `lose` drops them, as an image whose
   * join released before they arrived does.
   */
  holdCursorPosts(): HeldCursorPosts;
  /** The root's page terminal: lane B writes it through a buffer of its own. */
  readonly terminal: RootTerminal;
  /** A pipe `lane` (A by default) installs. */
  pipe(options?: PipeOptions, lane?: KernelLane): RelayPipe;
}

interface HeldCursorPosts {
  deliver(): void;
  lose(): void;
}

/** Start lane B in `worker` on `connection`, and run each operation in order. */
async function startRemoteLane(
  worker: Worker,
  connection: VfsConnection,
  wake: Int32Array,
  control: Int32Array,
  terminal: TerminalOutputConnection,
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
  worker.postMessage(
    { type: "start", connection, wake: wake.buffer, control: control.buffer, terminal },
    [connection.port],
  );
  await ready;
  return {
    run<T>(op: RelayLaneOpName, fd: number, extra: Partial<RelayLaneRequest> = {}) {
      const reply = queue.then(() => {
        const answered = answer();
        worker.postMessage({ type: "op", op, fd, ...extra } satisfies RelayLaneRequest);
        return answered as Promise<T>;
      });
      queue = reply.catch(() => undefined);
      return reply;
    },
  };
}

export async function withRelayLanes(run: (lanes: RelayLanes) => Promise<void>): Promise<void> {
  const sharedFs = new SharedFilesystem({ storage: "memory" });
  const wake = new Int32Array(new SharedArrayBuffer(4));
  const control = new Int32Array(new SharedArrayBuffer(RELAY_CONTROL_BYTES));
  const aRequests: number[] = [];
  const mapped: string[] = [];
  const unmapped: string[] = [];
  const faults: Error[] = [];
  const terminal = new RootTerminal();
  let heldPosts: (() => void)[] | undefined;
  // The root's one image counts each post it holds back; nothing else is in flight.
  const cursors = new ServedCursors({
    rootOf: () => CURSOR_ROOT,
    noticesArrived: () => heldPosts === undefined,
  });
  const postedCursors: string[] = [];
  const cursorRequests: string[] = [];
  const cursorInstallers: number[] = [];
  const releasedCursors: string[] = [];
  let a: KernelLane | undefined;
  let worker: Worker | undefined;
  const controllers = new Map<string, PipeController>();
  try {
    await sharedFs.ready();
    // The page serves the pipes it made, and the cursors lanes posted, to the kernel, as the
    // process broker does.
    await sharedFs.serveKernelEndpoints({
      map: (id) => {
        mapped.push(id);
        return controllers.get(id)?.sharedHandle();
      },
      unmap: (id) => unmapped.push(id),
      fault: (error) => faults.push(error),
      cursor: (id, installer) => {
        cursorRequests.push(id);
        cursorInstallers.push(installer);
        return cursors.cursor(id, installer);
      },
      cursorReleased: (id) => {
        releasedCursors.push(id);
        cursors.released(id);
      },
    });
    const identity = sharedFs.createIdentity();
    a = createKernelLane(
      { client: sharedFs.connect(identity), dispose() {} },
      relayLanePreview1(),
      {
        onRequest: (opcode) => aRequests.push(opcode),
      },
    );
    // Lane A posts each synthetic file's cursor to the page, as its image's attachment port does.
    a.fs.publishCursors({
      post: (cell) => {
        const id = crypto.randomUUID();
        postedCursors.push(id);
        const post = () => cursors.post(CURSOR_ROOT, id, cell);
        if (heldPosts) heldPosts.push(post);
        else post();
        return id;
      },
      withdraw: (id) => cursors.withdrawn(id),
    });
    const holdCursorPosts = (): HeldCursorPosts => {
      const held: (() => void)[] = [];
      heldPosts = held;
      const end = (arrive: boolean) => {
        heldPosts = undefined;
        if (arrive) for (const post of held) post();
        cursors.noticed(CURSOR_ROOT);
      };
      return { deliver: () => end(true), lose: () => end(false) };
    };
    worker = new Worker(new URL("./relay-lane-worker.ts", import.meta.url).href, {
      type: "module",
    });
    const b = await startRemoteLane(
      worker,
      sharedFs.connectSibling(identity),
      wake,
      control,
      terminal.open().connection,
    );
    const first = a;
    const pipe = (options: PipeOptions = {}, lane = first): RelayPipe => {
      const controller = new PipeController(
        options.ownWake
          ? { capacity: 64, wake: new Int32Array(new SharedArrayBuffer(4)) }
          : { capacity: 64, wake, sharedDirectoryWake: true },
      );
      controllers.set(controller.sharedHandle().id, controller);
      const [read, write] = lane.wasi.descriptors.addPipe(
        describeResource(controller.retain(PIPE_PID, "read")),
        describeResource(controller.retain(PIPE_PID, "write")),
        {
          readBase: options.readBase ?? PIPE_READ_RIGHTS,
          writeBase: options.writeBase ?? PIPE_WRITE_RIGHTS,
        },
      );
      return { read, write, controller };
    };
    await run({
      sharedFs,
      identity,
      a,
      b,
      wake,
      control,
      aRequests,
      mapped,
      unmapped,
      faults,
      cursors,
      postedCursors,
      cursorRequests,
      cursorInstallers,
      releasedCursors,
      holdCursorPosts,
      terminal,
      pipe,
    });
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

export function readText(lane: KernelLane, fd: number, count: number): ReadResult {
  const view = setIovec(lane, count);
  const errno = lane.call("fd_read", fd, IOVEC, 1, NBYTES);
  const length = errno === 0 ? view.getUint32(NBYTES, true) : 0;
  return {
    errno,
    text: text.decode(new Uint8Array(lane.memory.buffer, DATA, length)),
  };
}

export function writeText(lane: KernelLane, fd: number, value: string): number {
  const bytes = utf8.encode(value);
  new Uint8Array(lane.memory.buffer, DATA, bytes.byteLength).set(bytes);
  setIovec(lane, bytes.byteLength);
  return lane.call("fd_write", fd, IOVEC, 1, NBYTES);
}

/** A pipe end's stream, read without waiting: its bytes, `0` at EOF, or a negative errno. */
export function tryReadStream(stream: Stream): number | string {
  const buffer = new Uint8Array(16);
  const read = stream.tryRead!([buffer]);
  return read > 0 ? text.decode(buffer.subarray(0, read)) : read;
}

/** A lane's read end, read without waiting. */
export function tryReadA(lane: KernelLane, fd: number): number | string {
  return tryReadStream(lane.wasi.descriptors.get(fd)!.resource as Stream);
}

/** Wait until `probe` returns `expected`, failing at the hang cap. */
export async function eventually<T>(probe: () => T, expected: T): Promise<void> {
  const deadline = Date.now() + HANG_CAP_MS;
  while (probe() !== expected) {
    if (Date.now() >= deadline)
      throw new Error(`expected ${String(expected)}, got ${String(probe())}`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/** Let a blocked lane show it stays blocked. */
export function blockedWindow(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, BLOCKED_WINDOW_MS));
}

/** The preopened `/` lane A starts with. */
const ROOT_FD = 3;
const PATH = 1792;
const OPENED_FD = 1784;

/** Open `path` on lane A through `path_open` from `/`, with `rights` for the new descriptor. */
export function openPath(lane: KernelLane, path: string, rights: bigint): number {
  const bytes = utf8.encode(path.replace(/^\//, ""));
  new Uint8Array(lane.memory.buffer, PATH, bytes.byteLength).set(bytes);
  const errno = lane.call(
    "path_open",
    ROOT_FD,
    0,
    PATH,
    bytes.byteLength,
    0,
    rights,
    0n,
    0,
    OPENED_FD,
  );
  if (errno !== 0) throw new Error(`path_open ${path} failed with ${errno}`);
  return new DataView(lane.memory.buffer).getUint32(OPENED_FD, true);
}
