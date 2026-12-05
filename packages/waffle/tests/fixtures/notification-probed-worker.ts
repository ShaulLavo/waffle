import "../../browser/notification-worker.js";
import type { NotificationConnection } from "../../browser/notification-relay.js";
import type { NotificationBlockingRequest } from "../../browser/notification-blocking-wait.js";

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
/** Source-wait completions held from the relay while `holding`, in arrival order. */
let holding = false;
const held: { worker: Worker; event: MessageEvent }[] = [];
const handlers = new WeakMap<Worker, ((event: MessageEvent) => void) | null>();
const workerHandler = workerOnmessage();
Object.defineProperty(Worker.prototype, "onmessage", {
  configurable: true,
  get(this: Worker) {
    return handlers.get(this) ?? null;
  },
  set(this: Worker, value: ((event: MessageEvent) => void) | null) {
    handlers.set(this, value);
    workerHandler.set!.call(this, value ? (event: MessageEvent) => deliver(this, event) : null);
  },
});

/** Passes a blocking child Worker's completion to the relay, or holds it for `release`. */
function deliver(worker: Worker, event: MessageEvent): void {
  if (!holding) return handlers.get(worker)?.(event);
  held.push({ worker, event });
  if (held.length === 1) globalThis.postMessage({ type: "held" });
}

function workerOnmessage(): PropertyDescriptor {
  for (let proto: object | null = Worker.prototype; proto; proto = Object.getPrototypeOf(proto)) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, "onmessage");
    if (descriptor?.set) return descriptor;
  }
  throw new Error("Worker has no onmessage accessor");
}

globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
  timers++;
  return Reflect.apply(timer, globalThis, args);
}) as typeof setTimeout;

globalThis.onmessage = (
  event: MessageEvent<NotificationConnection | NotificationBlockingRequest | { probe: string }>,
) => {
  const data = event.data;
  if (!("probe" in data)) {
    if ("port" in data) answerSyncs(data.port);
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
  if (data.probe === "release") return report("release", undefined, release());
  report(data.probe);
};

/** Delivers every held completion and returns how many there were. */
function release(): number {
  holding = false;
  const released = held.splice(0);
  for (const { worker, event } of released) handlers.get(worker)?.(event);
  return released.length;
}

function report(type: string, elapsed?: number, released?: number): void {
  globalThis.postMessage({
    type,
    registrations,
    timers,
    sources: Array.from(sources.values()),
    elapsed,
    held: held.length,
    released,
  });
}

const portHandler = Object.getOwnPropertyDescriptor(MessagePort.prototype, "onmessage")!;

/** Answers `{ type: "probe-sync" }` on a connection's own port, in order with its other
 * requests: the reply proves the production relay has handled every earlier message. */
function answerSyncs(port: MessagePort): void {
  let handler: ((event: MessageEvent) => void) | null = null;
  Object.defineProperty(port, "onmessage", {
    configurable: true,
    get: () => handler,
    set(value: ((event: MessageEvent) => void) | null) {
      handler = value;
      portHandler.set!.call(
        port,
        syncing(port, () => handler),
      );
    },
  });
}

/** Forwards every message except a sync request, which it answers on the same port. */
function syncing(port: MessagePort, handler: () => ((event: MessageEvent) => void) | null) {
  return (event: MessageEvent) => {
    if ((event.data as { type?: unknown } | null)?.type !== "probe-sync") return handler()?.(event);
    port.postMessage({ type: "synced", registrations });
  };
}
