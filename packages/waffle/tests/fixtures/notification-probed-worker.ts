import "../../browser/notification-worker.js";
import type { NotificationRelayControl } from "../../browser/notification-relay.js";
import type { NotificationBlockingRequest } from "../../browser/notification-blocking-wait.js";
import { interceptEventHandler } from "./event-handler-property.js";

// Keep the production handler, including its real blocking child Workers. Probes
// share that realm so page progress cannot stand in for relay progress.
const production = globalThis.onmessage;
const timer = globalThis.setTimeout;
const send = Worker.prototype.postMessage;
let registrations = 0;
let timers = 0;
const sources = new Map<Worker, number>();
Worker.prototype.postMessage = function (
  message: unknown,
  options?: Transferable[] | StructuredSerializeOptions,
) {
  if (message && typeof message === "object" && "type" in message && message.type === "wait") {
    registrations++;
    sources.set(this, (sources.get(this) ?? 0) + 1);
  }
  return Reflect.apply(send, this, [message, options]);
};
/** While `holding`, source-wait completions are held from the relay in arrival order. */
let holding = false;
const held: { worker: Worker; event: MessageEvent }[] = [];
const handlers = new WeakMap<Worker, ((event: MessageEvent) => void) | null>();
/** The relay connection whose blocking waits each child Worker serves. */
const owners = new WeakMap<Worker, number>();
/** The connection whose port message the relay is handling; it creates children lazily there. */
let handling: number | undefined;
const workerHandler = workerOnmessage();
Object.defineProperty(Worker.prototype, "onmessage", {
  configurable: true,
  get(this: Worker) {
    return handlers.get(this) ?? null;
  },
  set(this: Worker, value: ((event: MessageEvent) => void) | null) {
    if (handling !== undefined && !owners.has(this)) owners.set(this, handling);
    handlers.set(this, value);
    workerHandler.set!.call(this, value ? (event: MessageEvent) => deliver(this, event) : null);
  },
});

/** Passes a blocking child Worker's completion to the relay, or holds it. The first completion
 * held for each connection is announced as `held-<connection>`. */
function deliver(worker: Worker, event: MessageEvent): void {
  if (!holding) return handlers.get(worker)?.(event);
  const owner = owners.get(worker);
  if (!held.some((entry) => owners.get(entry.worker) === owner))
    globalThis.postMessage({ type: `held-${owner}` });
  held.push({ worker, event });
}

function workerOnmessage(): PropertyDescriptor {
  for (let proto: object | null = Worker.prototype; proto; proto = Object.getPrototypeOf(proto)) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, "onmessage");
    if (descriptor?.set) return descriptor;
  }
  throw new Error("Worker has no onmessage accessor");
}

/** Each connection's notification state view, used to attribute Atomics.notify wakes. */
const connectionStates = new Map<number, Int32Array>();

interface DrainObservation {
  readonly before: Map<number, number>;
  readonly notified: Record<string, number>;
}

const nativeNotify = Atomics.notify;
let drainObservation: DrainObservation | undefined;
Atomics.notify = ((
  typedArray: Int32Array<ArrayBufferLike> | BigInt64Array<ArrayBufferLike>,
  index: number,
  count?: number,
) => {
  const woken =
    count === undefined
      ? Reflect.apply(nativeNotify, Atomics, [typedArray, index])
      : Reflect.apply(nativeNotify, Atomics, [typedArray, index, count]);
  if (drainObservation && woken > 0) recordDrainNotify(drainObservation, typedArray, index, woken);
  return woken;
}) as typeof Atomics.notify;

function recordDrainNotify(
  observation: DrainObservation,
  typedArray: Int32Array<ArrayBufferLike> | BigInt64Array<ArrayBufferLike>,
  index: number,
  woken: number,
): void {
  const byteOffset = typedArray.byteOffset + index * typedArray.BYTES_PER_ELEMENT;
  for (const [id, state] of connectionStates) {
    if (typedArray.buffer !== state.buffer || byteOffset !== state.byteOffset) continue;
    // Count only wakes sent after the sequence word actually advanced during this drain.
    if (Atomics.load(state, 0) === observation.before.get(id)) return;
    const key = String(id);
    observation.notified[key] = (observation.notified[key] ?? 0) + woken;
    return;
  }
}

globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
  timers++;
  return Reflect.apply(timer, globalThis, args);
}) as typeof setTimeout;

globalThis.onmessage = (
  event: MessageEvent<NotificationRelayControl | NotificationBlockingRequest | { probe: string }>,
) => {
  const data = event.data;
  if (!("probe" in data)) {
    if ("port" in data) {
      connectionStates.set(data.id, data.state);
      answerSyncs(data.id, data.port);
    } else if ("drop" in data) {
      connectionStates.delete(data.drop);
    }
    if (production) Reflect.apply(production, globalThis, [event]);
    return;
  }
  if (data.probe === "timer") {
    const start = performance.now();
    timer(() => report("timer", performance.now() - start), 25);
    globalThis.postMessage({ type: "entered" });
    return;
  }
  if (data.probe === "hold") holding = true;
  if (data.probe === "drain") return drainHeld();
  if (data.probe === "open") open();
  report(data.probe);
};

/** Drains held completions and reports both deliveries and real wakes after settlement. */
function drainHeld(): void {
  const before = new Map<number, number>();
  for (const [id, state] of connectionStates) before.set(id, Atomics.load(state, 0));
  const observation: DrainObservation = { before, notified: {} };
  drainObservation = observation;
  const delivered = drain();
  // Blocking wait promises settle in microtasks before posting the drain reply.
  queueMicrotask(() => {
    drainObservation = undefined;
    report("drain", undefined, delivered, observation.notified);
  });
}

/** Stops holding and delivers everything still held. */
function open(): void {
  holding = false;
  drain();
}

/** Delivers the completions held so far, by connection, while later ones stay held. */
function drain(): Record<string, number> {
  const delivered: Record<string, number> = {};
  for (const { worker, event } of held.splice(0)) {
    const owner = String(owners.get(worker));
    delivered[owner] = (delivered[owner] ?? 0) + 1;
    handlers.get(worker)?.(event);
  }
  return delivered;
}

function report(
  type: string,
  elapsed?: number,
  delivered?: Record<string, number>,
  notified?: Record<string, number>,
): void {
  globalThis.postMessage({
    type,
    registrations,
    timers,
    sources: Array.from(sources.values()),
    elapsed,
    delivered,
    notified,
  });
}

const portHandler = Object.getOwnPropertyDescriptor(MessagePort.prototype, "onmessage")!;

/** Answers `{ type: "probe-sync" }` on a connection's own port, in order with its other
 * requests: the reply proves the production relay has handled every earlier message. */
function answerSyncs(id: number, port: MessagePort): void {
  let handler: ((event: MessageEvent) => void) | null = null;
  interceptEventHandler(port, "onmessage", {
    get: () => handler,
    set(value: ((event: MessageEvent) => void) | null) {
      handler = value;
      portHandler.set!.call(
        port,
        syncing(id, port, () => handler),
      );
    },
  });
}

/** Forwards every message except a sync request, which it answers on the same port. */
function syncing(
  id: number,
  port: MessagePort,
  handler: () => ((event: MessageEvent) => void) | null,
) {
  return (event: MessageEvent) => {
    if ((event.data as { type?: unknown } | null)?.type !== "probe-sync")
      return owned(id, handler(), event);
    port.postMessage({ type: "synced" });
  };
}

/** Runs a connection's port handler, tagging any blocking child Worker it creates. */
function owned(id: number, handler: ((event: MessageEvent) => void) | null, event: MessageEvent) {
  handling = id;
  try {
    handler?.(event);
  } finally {
    handling = undefined;
  }
}
