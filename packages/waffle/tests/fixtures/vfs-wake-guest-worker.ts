import { Errno, ROOT_CALLER, VfsErrnoError } from "../../vfs/index.js";
import { VfsGuestClient, VfsOwnerLostError } from "../../vfs/transport/index.js";

/** One burst of back-to-back synchronous calls on a freshly attached lane. */
export interface WakeGuestJob {
  readonly mode: "open-close" | "framed-write";
  readonly laneId: number;
  readonly sab: SharedArrayBuffer;
  readonly ownerEpoch: number;
  readonly pid: number;
  readonly path: string;
  /** Int32 words: [0] calls completed, [1] stop requested by the test. */
  readonly progress: SharedArrayBuffer;
  /** Stop on its own after this many calls (0: only when the test asks). */
  readonly calls: number;
  /** Calls after which the burst gives up and reports `capped`, so a starved kernel fails the test. */
  readonly maxCalls: number;
}

export interface WakeGuestResult {
  readonly calls: number;
  readonly ownerLost: boolean;
  readonly capped: boolean;
  /** Framed writes: count per result, keyed by bytes written or `EINTR`. */
  readonly outcomes: Record<string, number>;
  readonly error?: string;
}

export const FRAMED_WRITE_BYTES = 140_000;

function runJob(job: WakeGuestJob, port: MessagePort): WakeGuestResult {
  const client = new VfsGuestClient({
    laneId: job.laneId,
    sab: job.sab,
    doorbellPort: port,
    ownerEpoch: job.ownerEpoch,
    caller: { ...ROOT_CALLER, pid: job.pid },
  });
  const progress = new Int32Array(job.progress);
  const outcomes: Record<string, number> = {};
  const step = stepFor(job, client, outcomes);
  let calls = 0;
  let capped = false;
  try {
    while (Atomics.load(progress, 1) === 0 && (job.calls === 0 || calls < job.calls)) {
      if (calls >= job.maxCalls) {
        capped = true;
        break;
      }
      step();
      calls++;
      Atomics.store(progress, 0, calls);
    }
    return { calls, ownerLost: false, capped, outcomes };
  } catch (error) {
    if (error instanceof VfsOwnerLostError) return { calls, ownerLost: true, capped, outcomes };
    throw error;
  } finally {
    client.close();
  }
}

function stepFor(
  job: WakeGuestJob,
  client: VfsGuestClient,
  outcomes: Record<string, number>,
): () => void {
  if (job.mode === "open-close") {
    return () => client.closeFdSync(client.openSync(job.path, { access: "read" }));
  }
  const fd = client.openSync(job.path, { access: "readwrite", create: true });
  const data = new Uint8Array(FRAMED_WRITE_BYTES).fill(0x5a);
  return () => {
    const key = framedWrite(client, fd, data);
    outcomes[key] = (outcomes[key] ?? 0) + 1;
    client.statSync(job.path);
  };
}

function framedWrite(client: VfsGuestClient, fd: number, data: Uint8Array): string {
  try {
    return String(client.writevSync(fd, [data], 0n));
  } catch (error) {
    if (error instanceof VfsErrnoError && error.errno === Errno.EINTR) return "EINTR";
    throw error;
  }
}

self.onmessage = (event: MessageEvent<WakeGuestJob>) => {
  try {
    self.postMessage(runJob(event.data, event.ports[0]!));
  } catch (error) {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    self.postMessage({ calls: 0, ownerLost: false, capped: false, outcomes: {}, error: message });
  }
};
