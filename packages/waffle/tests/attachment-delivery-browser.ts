import type { AttachmentPortMessage } from "../proc/owner/attachment.js";
import type { DeliveryRun } from "./fixtures/attachment-delivery-worker.js";

export interface DeliveryOptions {
  readonly runs: number;
  readonly mode: DeliveryRun["mode"];
}

export interface DeliveryReport {
  readonly runs: number;
  readonly delivered: number;
  readonly failures: readonly string[];
}

/** Generous caps: they only turn a hang into a failure. */
const POSTED_CAP_MS = 10_000;
const DELIVERY_CAP_MS = 10_000;

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

/** The Worker's next message: "ready" once it runs, "armed" once it holds the port. */
function next(worker: Worker): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  worker.onmessage = () => resolve();
  worker.onerror = (event) => reject(new Error(`worker failed: ${event.message}`));
  return promise;
}

/** Spin without yielding, so the page dispatches nothing before the Worker is terminated. */
function spinUntilPosted(words: Int32Array): boolean {
  const limit = performance.now() + POSTED_CAP_MS;
  while (Atomics.load(words, 0) === 0) if (performance.now() > limit) return false;
  return true;
}

function check(run: number, received: readonly AttachmentPortMessage[]): string | undefined {
  if (received.length !== 2) return `run ${run}: ${received.length} of 2 messages delivered`;
  const [attach, pipe] = received;
  if (attach?.type !== "attach" || attach.id !== 1 || attach.attachment.data?.run !== run)
    return `run ${run}: the attachment arrived malformed or out of order`;
  const entry = attach.attachment.entries[0];
  if (entry?.kind !== "pipe" || !(entry.fdflags instanceof SharedArrayBuffer))
    return `run ${run}: the attachment lost its shared cell`;
  const handle = pipe?.type === "pipe" ? (pipe.handle as { id?: unknown; ring?: unknown }) : null;
  if (handle?.id !== `pipe-${run}` || !(handle.ring instanceof SharedArrayBuffer))
    return `run ${run}: the pipe notice arrived malformed or out of order`;
  return undefined;
}

async function one(run: number, mode: DeliveryRun["mode"]): Promise<string | undefined> {
  const worker = new Worker("/worker.js", { type: "module" });
  const { port1, port2 } = new MessageChannel();
  const received: AttachmentPortMessage[] = [];
  port1.onmessage = ({ data }: MessageEvent<AttachmentPortMessage>) => void received.push(data);
  try {
    await next(worker);
    const words = new Int32Array(new SharedArrayBuffer(12));
    const message: DeliveryRun = {
      port: port2,
      words: words.buffer as SharedArrayBuffer,
      run,
      mode,
    };
    const armed = next(worker);
    worker.postMessage(message, [port2]);
    await armed;
    worker.postMessage("go");
    const posted = spinUntilPosted(words);
    // Terminate in the same task the post was observed in.
    worker.terminate();
    if (!posted) return `run ${run}: the worker never posted`;
    if (Atomics.load(words, 1) !== 1) return `run ${run}: the notice was never counted`;
    const limit = performance.now() + DELIVERY_CAP_MS;
    while (received.length < 2 && performance.now() < limit) await tick();
    return check(run, received);
  } finally {
    worker.terminate();
    port1.close();
  }
}

/**
 * @browserEntry The delivery the attachment join relies on: an `attach` and a `pipe` notice
 * posted on an image's attachment port still reach the page after its Worker is terminated.
 */
export async function deliveries(options: DeliveryOptions): Promise<DeliveryReport> {
  const failures: string[] = [];
  for (let run = 1; run <= options.runs; run++) {
    const failure = await one(run, options.mode);
    if (failure) failures.push(failure);
  }
  return { runs: options.runs, delivered: options.runs - failures.length, failures };
}
