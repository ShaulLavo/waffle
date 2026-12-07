import {
  ATTACHMENT_DRAIN_MS,
  AttachmentJoins,
} from "../browser/process-broker/spawn-attachments.js";
import type { SpawnAttachment } from "../proc/owner/attachment.js";
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerLaneView,
} from "../proc/owner/lane.js";
import { ProcessErrno } from "../proc/types.js";
import type { DeliveryRun } from "./fixtures/attachment-delivery-worker.js";

/**
 * blocked and spinning: the page terminates the image as soon as it counted its messages.
 * delivered: the page first lets both messages arrive, so nothing is outstanding.
 * missing: the image counts an attachment it never posts, so the drain runs out.
 */
export type DeliveryMode = "blocked" | "spinning" | "delivered" | "missing";

interface DeliveryOptions {
  readonly runs: number;
  readonly mode: DeliveryMode;
}

interface DeliveryReport {
  readonly runs: number;
  /** Runs whose attachment reached its payload before the Worker was terminated. */
  readonly delivered: number;
  /** Runs whose payload was refused at once because the drain ran out. */
  readonly refused: number;
  readonly failures: readonly string[];
}

/** Generous caps: they only turn a hang into a failure, far below the 60 s backstop. */
const POSTED_CAP_MS = 10_000;
const STOP_CAP_MS = 5_000;

const KEY = 1;

/** The Worker's next message: "ready" once it runs, "armed" once it holds the port. */
function next(worker: Worker): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  worker.onmessage = () => resolve();
  worker.onerror = (event) => reject(new Error(`worker failed: ${event.message}`));
  return promise;
}

/** Spin without yielding, so the page dispatches nothing before the drain begins. */
function spinUntilCounted(view: OwnerLaneView): boolean {
  const limit = performance.now() + POSTED_CAP_MS;
  while (view.announced() === 0) if (performance.now() > limit) return false;
  return true;
}

async function until(condition: () => boolean): Promise<boolean> {
  const limit = performance.now() + POSTED_CAP_MS;
  while (!condition()) {
    if (performance.now() > limit) return false;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  return true;
}

/** The timers `body` starts. */
function timersDuring<T>(body: () => T): { result: T; timers: number } {
  const original = globalThis.setTimeout;
  let timers = 0;
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    timers++;
    return original(...args);
  }) as typeof setTimeout;
  try {
    return { result: body(), timers };
  } finally {
    globalThis.setTimeout = original;
  }
}

function malformed(run: number, attachment: SpawnAttachment): string | undefined {
  const entry = attachment.entries[0];
  if (attachment.data?.run !== run || entry?.kind !== "pipe")
    return `run ${run}: the attachment arrived malformed`;
  if (!(entry.fdflags instanceof SharedArrayBuffer))
    return `run ${run}: the attachment lost its shared cell`;
  return undefined;
}

type Outcome = "delivered" | "refused" | string;

async function one(run: number, mode: DeliveryMode): Promise<Outcome> {
  const worker = new Worker("/worker.js", { type: "module" });
  const { port1, port2 } = new MessageChannel();
  const area = allocateOwnerRequestArea();
  const view = new OwnerLaneView(area);
  const notices: unknown[] = [];
  const reports: unknown[] = [];
  const joins = new AttachmentJoins({
    attachPipe: (handle) => (notices.push(handle), "accepted"),
    rootLive: () => true,
    forward: () => {},
    announced: () => view.announced(),
    attached: () => view.attached(),
    published: () => view.published(),
    settlePorts: () => {},
    report: (error) => reports.push(error),
  });
  joins.open(KEY, 1, port1);
  try {
    await next(worker);
    const message: DeliveryRun = {
      port: port2,
      area,
      doorbell: new SharedArrayBuffer(OWNER_DOORBELL_BYTES),
      park: new SharedArrayBuffer(4),
      run,
      blocked: mode !== "spinning",
      missing: mode === "missing",
    };
    const armed = next(worker);
    worker.postMessage(message, [port2]);
    await armed;
    // The owner's launch payload for request 1 waits on its attachment.
    let settled: Outcome | undefined;
    const payload = joins.payload(KEY, 1, true).then(
      (attachment) => (settled = malformed(run, attachment!) ?? "delivered"),
      (error: { errno?: number }) =>
        (settled = error?.errno === ProcessErrno.SRCH ? "refused" : String(error)),
    );
    worker.postMessage("go");
    if (!spinUntilCounted(view)) return `run ${run}: the image never counted its messages`;
    if (mode === "delivered" && !(await until(() => settled !== undefined && notices.length > 0)))
      return `run ${run}: the messages never arrived while the image ran`;
    // The stop: drain, terminate, then refuse whatever never arrived.
    const start = performance.now();
    const { result: draining, timers } = timersDuring(() => joins.drain(KEY, ATTACHMENT_DRAIN_MS));
    if (mode === "delivered" && (draining || timers))
      return `run ${run}: a stop with nothing outstanding waited or started a timer`;
    if (draining) await draining;
    worker.terminate();
    joins.terminated(KEY);
    const elapsed = performance.now() - start;
    // A refusal is immediate: the payload settles before the next task.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await Promise.resolve();
    if (settled === undefined) return `run ${run}: the payload still waits after the stop`;
    if (elapsed > STOP_CAP_MS) return `run ${run}: the stop took ${elapsed} ms`;
    if (mode === "missing" && (settled !== "refused" || elapsed < ATTACHMENT_DRAIN_MS - 1))
      return `run ${run}: a missing attachment was ${settled} after ${elapsed} ms`;
    joins.ownerSettled(KEY);
    joins.stopSettled(KEY);
    if (joins.has(KEY)) return `run ${run}: the join still waits after the stop`;
    if (reports.length) return `run ${run}: ${String(reports[0])}`;
    if (settled === "delivered" && notices.length !== 1)
      return `run ${run}: the attachment arrived without its notice`;
    await payload;
    return settled;
  } finally {
    worker.terminate();
    joins.releaseAll(new Error("run over"));
  }
}

/**
 * @browserEntry A stopping image's attachment port. Firefox drops messages a Worker posted
 * just before terminate(), so the stop drains what the image counted, within its cap: each
 * payload is delivered, or refused at once when the cap ran out, and never waits for the
 * 60 s backstop. A stop with nothing outstanding neither waits nor starts a timer.
 */
export async function deliveries(options: DeliveryOptions): Promise<DeliveryReport> {
  const failures: string[] = [];
  let delivered = 0;
  let refused = 0;
  for (let run = 1; run <= options.runs; run++) {
    const outcome = await one(run, options.mode);
    if (outcome === "delivered") delivered++;
    else if (outcome === "refused") refused++;
    else failures.push(outcome);
  }
  return { runs: options.runs, delivered, refused, failures };
}
