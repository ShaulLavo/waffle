import { SharedFilesystem } from "../browser/shared-fs.js";
import { TerminalOutputBudget } from "../browser/terminal-output.js";
import { RIGHT_FD_READ, RIGHT_FD_SEEK, RIGHT_FD_TELL } from "../core/rights.js";
import { SyntheticFile, syntheticFileText } from "../core/synthetic-files.js";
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
// task, as a one-shot reply port is.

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
