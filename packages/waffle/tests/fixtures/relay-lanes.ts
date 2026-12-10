import {
  KernelMappedPipes,
  kernelEndpointServer,
  MappedDirectories,
} from "../../browser/process-broker/mapped-directories.js";
import { ServedCursors } from "../../browser/process-broker/served-cursors.js";
import { ServedPipes } from "../../browser/process-broker/served-pipes.js";
import { SharedFilesystem } from "../../browser/shared-fs.js";
import {
  TerminalOutputBudget,
  type TerminalOutputConnection,
  type TerminalOutputReader,
} from "../../browser/terminal-output.js";
import { describeResource, type Stream } from "../../core/descriptors.js";
import { PipeController } from "../../proc/pipes.js";
import type { VfsConnection, VfsIdentity } from "../../vfs/runtime-bridge.js";
import { createKernelLane, type KernelLane } from "./kernel-lane.js";
import type { TtyLaneArea } from "./tty-lane-transport.js";
import {
  PIPE_READ_RIGHTS,
  PIPE_WRITE_RIGHTS,
  RELAY_CONTROL_BYTES,
  relayLanePreview1,
  type RelayLaneOpName,
  type RelayLaneRequest,
} from "./relay-lane-ops.js";

// Lane A runs on the test's thread and lane B in a Worker: two lanes of one process in separate
// realms. B cannot map a pipe ring A created, so it reaches A's pipe ends through the kernel.

/** The pid every relay test pipe's ends are retained for. */
export const PIPE_PID = 4242;
/** The root of the lanes' process: lane A's pipes and cursor posts are kept under it. */
export const LANES_ROOT = 1;
/** The root's process directory, which the kernel's pipe mappings are charged to. */
const ROOT_DIRECTORY = "root";
const IOVEC = 64;
const NBYTES = 96;
const DATA = 512;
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
  /** The fs context each pipe request named as the end's installer, in order. */
  readonly pipeInstallers: number[];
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
  /** Terminal holds the kernel retired, as `[endpointId, installer]`, in order. */
  readonly releasedTerminals: [number, number][];
  /**
   * Hold lane A's pipe notices and cursor posts back from the page, as notices still in flight on
   * the image's attachment port are. `deliver` hands them to the page; `lose` drops them, as an
   * image whose join released before they arrived does.
   */
  holdNotices(): HeldNotices;
  /** The root's page terminal: lane B writes it through a buffer of its own. */
  readonly terminal: RootTerminal;
  /** A pipe `lane` (A by default) installs. */
  pipe(options?: PipeOptions, lane?: KernelLane): RelayPipe;
  /**
   * A pipe whose notice reached the page, as `pipe` makes one, that no lane installed yet: the
   * page serves it to the kernel should the kernel release a ring of it.
   */
  servedPipe(): PipeController;
  /** The Worker lane B runs in. */
  readonly bWorker: Worker;
}

interface HeldNotices {
  deliver(): void;
  lose(): void;
}

/** What the lanes' process has beyond its descriptors. */
export interface RelayLaneOptions {
  /** Lane B's image's owner request area, when the process holds terminals (`tty-lanes.ts`). */
  readonly tty?: TtyLaneArea;
  /** The page's handling of a terminal hold the kernel retired, after it is recorded. */
  readonly terminalReleased?: (endpointId: number, installer: number) => void;
  /** Lane B's image's bootstrap claim word, which marks its release section. */
  readonly bootstrapClaim?: SharedArrayBuffer;
  /** Where lane B stops between claiming a reply's releases and running them (`ReleaseGate`). */
  readonly releaseGate?: SharedArrayBuffer;
}

/** What lane B's start carries besides its connection and wait cells. */
type RemoteLaneStart = Pick<RelayLaneOptions, "tty" | "bootstrapClaim" | "releaseGate">;

/** Start lane B in `worker` on `connection`, and run each operation in order. */
async function startRemoteLane(
  worker: Worker,
  connection: VfsConnection,
  wake: Int32Array,
  control: Int32Array,
  terminal: TerminalOutputConnection,
  extra: RemoteLaneStart,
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
    {
      type: "start",
      connection,
      wake: wake.buffer,
      control: control.buffer,
      terminal,
      tty: extra.tty,
      bootstrapClaim: extra.bootstrapClaim,
      releaseGate: extra.releaseGate,
    },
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

export async function withRelayLanes(
  run: (lanes: RelayLanes) => Promise<void>,
  options: RelayLaneOptions = {},
): Promise<void> {
  const sharedFs = new SharedFilesystem({ storage: "memory" });
  const wake = new Int32Array(new SharedArrayBuffer(4));
  const control = new Int32Array(new SharedArrayBuffer(RELAY_CONTROL_BYTES));
  const aRequests: number[] = [];
  const mapped: string[] = [];
  const unmapped: string[] = [];
  const faults: Error[] = [];
  const terminal = new RootTerminal();
  let heldNotices: (() => void)[] | undefined;
  // The root's one image counts each notice it holds back; nothing else is in flight.
  const roots = {
    rootOf: () => LANES_ROOT,
    noticesArrived: () => heldNotices === undefined,
  };
  const cursors = new ServedCursors(roots);
  // Pipes whose notices reached the page, as the process broker's pipe broker attaches them.
  const attached = new Map<string, PipeController>();
  const pipes = new ServedPipes(
    {
      sharedHandle: (id) => attached.get(id)?.sharedHandle(),
      rootOf: (id) => (attached.has(id) ? LANES_ROOT : undefined),
    },
    roots,
  );
  const pipeInstallers: number[] = [];
  const postedCursors: string[] = [];
  const cursorRequests: string[] = [];
  const cursorInstallers: number[] = [];
  const releasedCursors: string[] = [];
  const releasedTerminals: [number, number][] = [];
  let a: KernelLane | undefined;
  let worker: Worker | undefined;
  try {
    await sharedFs.ready();
    // The page serves the pipes whose notices arrived, and the cursors lanes posted, to the kernel,
    // through the process broker's server.
    const ledger = new KernelMappedPipes(new MappedDirectories(), () => ROOT_DIRECTORY);
    const server = kernelEndpointServer(
      { pipes, cursors },
      ledger,
      (endpointId, installer) => {
        releasedTerminals.push([endpointId, installer]);
        options.terminalReleased?.(endpointId, installer);
      },
      (error) => faults.push(error as Error),
    );
    await sharedFs.serveKernelEndpoints({
      map: (id, installer) => {
        mapped.push(id);
        pipeInstallers.push(installer);
        return server.map(id, installer);
      },
      unmap: (id) => {
        unmapped.push(id);
        server.unmap(id);
      },
      fault: (error) => server.fault(error),
      cursor: (id, installer) => {
        cursorRequests.push(id);
        cursorInstallers.push(installer);
        return server.cursor(id, installer);
      },
      cursorReleased: (id) => {
        releasedCursors.push(id);
        server.cursorReleased(id);
      },
      terminalReleased: (endpointId, installer) => server.terminalReleased(endpointId, installer),
    });
    const identity = sharedFs.createIdentity();
    a = createKernelLane(
      { client: sharedFs.connect(identity), dispose() {} },
      relayLanePreview1(),
      {
        onRequest: (opcode) => aRequests.push(opcode),
      },
    );
    // A notice reaches the page at once, unless the test holds the image's notices back.
    const noticed = (notice: () => void) => {
      if (heldNotices) heldNotices.push(notice);
      else notice();
    };
    // Lane A posts each synthetic file's cursor to the page, as its image's attachment port does.
    a.fs.publishCursors({
      post: (cell) => {
        const id = crypto.randomUUID();
        postedCursors.push(id);
        noticed(() => cursors.post(LANES_ROOT, id, cell));
        return id;
      },
      withdraw: (id) => cursors.withdrawn(id),
    });
    const holdNotices = (): HeldNotices => {
      const held: (() => void)[] = [];
      heldNotices = held;
      const end = (arrive: boolean) => {
        heldNotices = undefined;
        if (arrive) for (const notice of held) notice();
        cursors.noticed(LANES_ROOT);
        pipes.noticed(LANES_ROOT);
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
      options,
    );
    const first = a;
    const servedPipe = (ownWake = false): PipeController => {
      const controller = new PipeController(
        ownWake
          ? { capacity: 64, wake: new Int32Array(new SharedArrayBuffer(4)) }
          : { capacity: 64, wake, sharedDirectoryWake: true },
      );
      const id = controller.sharedHandle().id;
      noticed(() => {
        attached.set(id, controller);
        pipes.attached(id);
      });
      return controller;
    };
    const pipe = (options: PipeOptions = {}, lane = first): RelayPipe => {
      const controller = servedPipe(options.ownWake);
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
      pipeInstallers,
      unmapped,
      faults,
      cursors,
      postedCursors,
      cursorRequests,
      cursorInstallers,
      releasedCursors,
      releasedTerminals,
      holdNotices,
      terminal,
      pipe,
      servedPipe: () => servedPipe(),
      bWorker: worker,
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
