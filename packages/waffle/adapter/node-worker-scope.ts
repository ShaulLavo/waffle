// Runs first in every Node host thread: gives this thread's own realm the dedicated Worker
// scope a browser provides (`self`, `postMessage`, message and error events,
// `crossOriginIsolated`, nested `Worker`), then imports the service entry. Nothing here touches
// the page realm.
import { parentPort, workerData } from "node:worker_threads";
import {
  NodeWorker,
  transferList,
  type NodeWorkerData,
  type NodeWorkerFault,
} from "./node-worker.js";

type Handler = ((event: Event) => unknown) | null;

/** The dedicated Worker scope members the service entries read. */
interface WorkerScope {
  self: WorkerScope;
  name: string;
  crossOriginIsolated: boolean;
  Worker: typeof NodeWorker;
  onmessage: Handler;
  onmessageerror: Handler;
  onerror: Handler;
  onunhandledrejection: Handler;
  postMessage(
    message: unknown,
    options?: readonly Transferable[] | StructuredSerializeOptions,
  ): void;
  addEventListener: EventTarget["addEventListener"];
  removeEventListener: EventTarget["removeEventListener"];
  dispatchEvent: EventTarget["dispatchEvent"];
}

/** A DOM `ErrorEvent` for an uncaught exception. */
class ScopeErrorEvent extends Event {
  readonly message: string;
  constructor(readonly error: unknown) {
    super("error", { cancelable: true });
    this.message = error instanceof Error ? error.message : String(error);
  }
}

/** A DOM `PromiseRejectionEvent` for an unhandled rejection. */
class ScopeRejectionEvent extends Event {
  constructor(
    readonly reason: unknown,
    readonly promise: Promise<unknown>,
  ) {
    super("unhandledrejection", { cancelable: true });
  }
}

function fault(error: unknown): NodeWorkerFault {
  if (!(error instanceof Error)) return { name: "Error", message: String(error) };
  return {
    name: error.name,
    message: error.message,
    ...(error.stack ? { stack: error.stack } : {}),
  };
}

const port = parentPort;
if (!port) throw new Error("The Node Worker scope runs only inside a worker thread");
const { entry, name, control } = workerData as NodeWorkerData;
const events = new EventTarget();
const scope = globalThis as unknown as WorkerScope;

/** Runs the `on…` handler, then listeners, as a browser scope does; true when unhandled. */
function dispatch(event: Event, handler: Handler): boolean {
  if (handler?.call(scope, event) === true) event.preventDefault();
  events.dispatchEvent(event);
  return !event.defaultPrevented;
}

scope.self = scope;
scope.name = name;
scope.crossOriginIsolated = true;
scope.Worker = NodeWorker;
scope.onmessage = null;
scope.onmessageerror = null;
scope.onerror = null;
scope.onunhandledrejection = null;
scope.postMessage = (message, options) =>
  port.postMessage(message, transferList(options) as Parameters<typeof port.postMessage>[1]);
scope.addEventListener = events.addEventListener.bind(events);
scope.removeEventListener = events.removeEventListener.bind(events);
scope.dispatchEvent = events.dispatchEvent.bind(events);

// An uncaught error reaches the scope's handlers, then the Worker object; the thread lives on.
process.on("uncaughtException", (error) => {
  if (dispatch(new ScopeErrorEvent(error), scope.onerror)) control.postMessage(fault(error));
});
process.on("unhandledRejection", (reason, promise) => {
  if (dispatch(new ScopeRejectionEvent(reason, promise), scope.onunhandledrejection))
    console.error("Uncaught (in promise)", reason);
});

// Messages that arrive while the entry loads wait for its handlers, as a browser's queue does.
let queued: MessageEvent[] | undefined = [];
const deliver = (event: MessageEvent) =>
  dispatch(event, event.type === "message" ? scope.onmessage : scope.onmessageerror);
const receive = (type: string) => (data: unknown) => {
  const event = new MessageEvent(type, { data });
  if (queued) queued.push(event);
  else deliver(event);
};
port.on("message", receive("message"));
port.on("messageerror", receive("messageerror"));

try {
  await import(entry);
} catch (error) {
  control.postMessage(fault(error));
}
const pending = queued;
queued = undefined;
for (const event of pending) deliver(event);
