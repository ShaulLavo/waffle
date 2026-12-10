import {
  KernelMappedPipes,
  kernelEndpointServer,
  MappedDirectories,
} from "../browser/process-broker/mapped-directories.js";
import { ServedCursors } from "../browser/process-broker/served-cursors.js";
import { ServedPipes } from "../browser/process-broker/served-pipes.js";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { TerminalOutputBudget } from "../browser/terminal-output.js";
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js";
import {
  RIGHT_FD_READ,
  RIGHT_FD_SEEK,
  RIGHT_FD_TELL,
  RIGHT_FD_WRITE,
  RIGHT_POLL_FD_READWRITE,
} from "../core/rights.js";
import { SyntheticFile, syntheticFileText } from "../core/synthetic-files.js";
import { PipePublicationRegistry } from "../proc/pipes.js";
import { WorkerPipeBroker } from "../proc/worker-pipes.js";
import type { VfsConnection } from "../vfs/runtime-bridge.js";
import {
  RELAY_CONTROL_BYTES,
  RelayLaneOp,
  type OpenResult,
  type RelayLaneOpName,
  type RelayLaneRequest,
} from "./fixtures/relay-lane-ops.js";

// Two lanes of one process, each in a Worker of its own, around the page's real filesystem kernel.
// Lane B reads a synthetic file lane A opened, so the kernel asks the page for the offset cell A
// posted, and the page answers with that `SharedArrayBuffer`. Every engine must deliver the
// answer: Firefox fails to deliver shared memory posted on a port its sender closes in the same
// task, as a one-shot reply port is. Two lanes in Workers also share a FIFO through the kernel. The
// reader opens again while a writer holds the pipe, so the page relays it, and the relay ends the
// reader's delivery at the first writer's close: the reader still sees no end of file while a
// second writer is open, receives the second writer's bytes, and sees end of file after it closes.

/** Generous cap: a lane answers within milliseconds unless the kernel never gets the cell. */
const HANG_CAP_MS = 15_000;
/** `/etc/hosts`, under the `/` preopen lane A opens names in. */
const HOSTS = `etc/${SyntheticFile.HOSTS}`;
const COUNT = 9;

interface ReadResult {
  readonly errno: number;
  readonly text: string;
}

interface CursorAnswerReport {
  /** Lane B's read at the start of the file lane A opened, served from the page's answer. */
  readonly relayed: ReadResult;
  /** Lane A's next read: it continues where B's left the one offset. */
  readonly local: ReadResult;
  /** What the two reads must return, in order. */
  readonly expected: readonly [string, string];
  /** Cursors the kernel asked the page for. */
  readonly requested: number;
}

/** A relay test lane in its own Worker; it answers one message at a time. */
class LaneWorker {
  private readonly worker = new Worker("/relay-lane.js", { type: "module" });
  private pending: PromiseWithResolvers<unknown> | undefined;
  private label = "start";

  constructor(onCursor: (cursor: string, cell: SharedArrayBuffer) => void = () => {}) {
    this.worker.onmessage = ({ data }) => {
      if (data.cursor !== undefined) {
        onCursor(data.cursor, data.cell);
        return;
      }
      const pending = this.pending;
      this.pending = undefined;
      if (data.error) pending?.reject(new Error(`the lane's ${this.label} failed: ${data.error}`));
      else pending?.resolve(data.result);
    };
  }

  async post<T>(message: unknown, transfer: Transferable[] = []): Promise<T> {
    const pending = Promise.withResolvers<unknown>();
    this.pending = pending;
    const label = (message as { op?: string }).op ?? "start";
    this.label = label;
    const timer = setTimeout(
      () => pending.reject(new Error(`the lane did not answer its ${label}`)),
      HANG_CAP_MS,
    );
    this.worker.postMessage(message, transfer);
    try {
      return (await pending.promise) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  op<T>(op: RelayLaneOpName, fd: number, extra: Partial<RelayLaneRequest> = {}): Promise<T> {
    return this.post<T>({ type: "op", op, fd, ...extra } satisfies RelayLaneRequest);
  }

  terminate(): void {
    this.worker.terminate();
  }
}

/**
 * @browserEntry Lane B reads the synthetic file lane A opened, then A reads on: the report says
 * what each read returned and how many cursors the kernel asked the page for.
 */
export async function cursorAcrossLanes(): Promise<CursorAnswerReport> {
  const fs = new SharedFilesystem({
    storage: "memory",
    worker: () => new Worker("/fs-worker.js", { type: "module" }),
  });
  const cells = new Map<string, SharedArrayBuffer>();
  let requested = 0;
  let finished = false;
  const lanes: LaneWorker[] = [];
  try {
    await fs.ready();
    await fs.serveKernelEndpoints({
      map: () => Promise.resolve(undefined),
      create: () => undefined,
      unmap() {},
      fault() {},
      cursor: (cursor) => {
        requested++;
        return Promise.resolve(cells.get(cursor));
      },
      cursorReleased: (cursor) => void cells.delete(cursor),
      terminalReleased() {},
    });
    const identity = fs.createIdentity();
    const a = new LaneWorker((cursor, cell) => cells.set(cursor, cell));
    lanes.push(a);
    const opener = fs.connect(identity);
    await a.post({ type: "start-opener", connection: opener }, [opener.port]);
    const b = new LaneWorker();
    lanes.push(b);
    const sibling = fs.connectSibling(identity);
    await b.post(
      {
        type: "start",
        connection: sibling,
        wake: new SharedArrayBuffer(4),
        control: new SharedArrayBuffer(RELAY_CONTROL_BYTES),
        terminal: new TerminalOutputBudget().open().connection,
      },
      [sibling.port],
    );
    const rights = RIGHT_FD_READ | RIGHT_FD_SEEK | RIGHT_FD_TELL;
    const opened = await a.op<OpenResult>(RelayLaneOp.OPEN, 0, { text: HOSTS, rights });
    if (opened.errno !== 0)
      throw new Error(`lane A could not open ${HOSTS}: errno ${opened.errno}`);
    const fd = opened.fd;
    const relayed = await b.op<ReadResult>(RelayLaneOp.READ, fd, { count: COUNT });
    const local = await a.op<ReadResult>(RelayLaneOp.READ, fd, { count: COUNT });
    const text = syntheticFileText(SyntheticFile.HOSTS, undefined) ?? "";
    finished = true;
    return {
      relayed,
      local,
      expected: [text.slice(0, COUNT), text.slice(COUNT, 2 * COUNT)],
      requested,
    };
  } finally {
    for (const lane of lanes) lane.terminate();
    // A kernel still waiting on an answer cannot stop cleanly: the lane's failure is the finding.
    await fs.dispose().catch((error: unknown) => {
      if (finished) throw error;
    });
  }
}

/** The FIFO's ends' rights. */
const FIFO_READ = RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE;
const FIFO_WRITE = RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE;
const FIFO = "p";
/** The root every lane's context belongs to, and its process directory. */
const FIFO_ROOT = 1;
const FIFO_ROOT_DIRECTORY = "root";
/** How long the reader's read waits unanswered to show it saw no end of file. */
const NO_EOF_WINDOW_MS = 200;

interface FifoReport {
  readonly mkfifo: number;
  /** The opens' errnos: the first reader, the first writer, the reader again, the second writer. */
  readonly opens: readonly [number, number, number, number];
  /** The reader's read after the first writer wrote and closed. */
  readonly first: ReadResult;
  /** Whether the reader's next read was still waiting with the second writer open. */
  readonly waitedForSecond: boolean;
  /** That read, once the second writer wrote. */
  readonly second: ReadResult;
  /** The reader's read after the second writer closed: end of file. */
  readonly end: ReadResult;
  /** Pipes the kernel asked the page to make. */
  readonly created: number;
}

async function startFifoLane(lane: LaneWorker, connection: VfsConnection, own: boolean) {
  await lane.post(
    {
      type: "start",
      connection,
      wake: new SharedArrayBuffer(4),
      control: new SharedArrayBuffer(RELAY_CONTROL_BYTES),
      terminal: new TerminalOutputBudget().open().connection,
      own,
      fifos: true,
    },
    [connection.port],
  );
}

function opened(result: OpenResult, what: string): number {
  if (result.errno !== 0) throw new Error(`${what} failed: errno ${result.errno}`);
  return result.fd;
}

/**
 * @browserEntry Lane A makes FIFO `p` and opens two writers, one after the other. Lane B opens a
 * nonblocking reader, then closes it while A's first writer holds the pipe and opens a blocking
 * reader again, which puts the pipe in relay mode. The report says what each of B's reads returned.
 */
export async function fifoAcrossWorkers(): Promise<FifoReport> {
  const fs = new SharedFilesystem({
    storage: "memory",
    worker: () => new Worker("/fs-worker.js", { type: "module" }),
  });
  // The page's pipe broker and the root's registry make the kernel's FIFO pipes.
  const broker = new WorkerPipeBroker();
  const roots = { rootOf: () => FIFO_ROOT, noticesArrived: () => true };
  const registry = new PipePublicationRegistry();
  const ledger = new KernelMappedPipes(
    new MappedDirectories(),
    () => FIFO_ROOT_DIRECTORY,
    () => registry,
  );
  const server = kernelEndpointServer(
    {
      pipes: new ServedPipes({ sharedHandle: () => undefined, rootOf: () => undefined }, roots),
      cursors: new ServedCursors(roots),
    },
    ledger,
    broker,
    () => FIFO_ROOT,
    () => {},
    (error) => console.error(error),
  );
  let created = 0;
  let finished = false;
  const lanes: LaneWorker[] = [];
  try {
    await fs.ready();
    await fs.serveKernelEndpoints({
      map: (id, installer) => server.map(id, installer),
      create: (opener) => {
        created++;
        return server.create(opener);
      },
      unmap: (id) => server.unmap(id),
      fault: (error) => server.fault(error),
      cursor: (id, installer) => server.cursor(id, installer),
      cursorReleased: (id) => server.cursorReleased(id),
      terminalReleased: (endpointId, installer) => server.terminalReleased(endpointId, installer),
    });
    const identity = fs.createIdentity();
    const a = new LaneWorker();
    const b = new LaneWorker();
    lanes.push(a, b);
    await startFifoLane(a, fs.connect(identity), true);
    await startFifoLane(b, fs.connectSibling(identity), false);
    const mkfifo = (await a.op<{ errno: number }>(RelayLaneOp.MKFIFO, 0, { text: FIFO })).errno;
    const probe = await b.op<OpenResult>(RelayLaneOp.OPEN, 0, {
      text: FIFO,
      rights: FIFO_READ,
      fdflags: FDFLAG_NONBLOCK,
    });
    const first = await a.op<OpenResult>(RelayLaneOp.OPEN, 0, { text: FIFO, rights: FIFO_WRITE });
    await b.op(RelayLaneOp.CLOSE, opened(probe, "the first reader's open"));
    const reader = await b.op<OpenResult>(RelayLaneOp.OPEN, 0, { text: FIFO, rights: FIFO_READ });
    const r = opened(reader, "the reader's second open");
    const w1 = opened(first, "the first writer's open");
    await a.op(RelayLaneOp.WRITE, w1, { text: "one" });
    await a.op(RelayLaneOp.CLOSE, w1);
    // The relay delivers `one` and ends the reader's delivery behind it.
    const firstRead = await b.op<ReadResult>(RelayLaneOp.READ, r, { count: 16 });
    const second = await a.op<OpenResult>(RelayLaneOp.OPEN, 0, { text: FIFO, rights: FIFO_WRITE });
    const w2 = opened(second, "the second writer's open");
    // With the second writer open, B's next read waits instead of returning end of file.
    let settled = false;
    const waiting = b.op<ReadResult>(RelayLaneOp.READ, r, { count: 16 });
    void waiting.then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, NO_EOF_WINDOW_MS));
    const waitedForSecond = !settled;
    await a.op(RelayLaneOp.WRITE, w2, { text: "two" });
    const secondRead = await waiting;
    await a.op(RelayLaneOp.CLOSE, w2);
    const end = await b.op<ReadResult>(RelayLaneOp.READ, r, { count: 16 });
    await b.op(RelayLaneOp.CLOSE, r);
    finished = true;
    return {
      mkfifo,
      opens: [probe.errno, first.errno, reader.errno, second.errno],
      first: firstRead,
      waitedForSecond,
      second: secondRead,
      end,
      created,
    };
  } finally {
    for (const lane of lanes) lane.terminate();
    broker.dispose();
    // A kernel still waiting on an answer cannot stop cleanly: the lane's failure is the finding.
    await fs.dispose().catch((error: unknown) => {
      if (finished) throw error;
    });
  }
}
