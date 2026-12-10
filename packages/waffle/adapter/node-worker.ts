// A DOM-shaped Worker over a `worker_threads` thread, for the Node host (./node-workers.ts).
import { MessageChannel, type MessagePort, Worker as Thread } from "node:worker_threads";
import { registerSendOrThrowPost } from "../core/worker-post.js";

/** Bootstrap that installs a worker scope over `parentPort` and then imports the entry. */
const scopeEntry = new URL("./node-worker-scope.ts", import.meta.url);

/** What a thread's scope reports on its control port. */
export interface NodeWorkerFault {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
}

/** The bootstrap's `workerData`. */
export interface NodeWorkerData {
  readonly entry: string;
  readonly name: string;
  readonly control: MessagePort;
}

export interface NodeWorkerOptions {
  readonly name?: string;
}

/** A DOM `ErrorEvent` for a thread whose scope did not handle an error. */
class NodeWorkerErrorEvent extends Event {
  readonly message: string;
  readonly error: unknown;
  constructor(message: string, error: unknown) {
    super("error", { cancelable: true });
    this.message = message;
    this.error = error;
  }
}

type Listener<E extends Event> = ((event: E) => void) | null;

function reviveFault(fault: NodeWorkerFault): Error {
  const error = new Error(fault.message);
  error.name = fault.name;
  if (fault.stack !== undefined) error.stack = fault.stack;
  return error;
}

/**
 * Parent flags that belong to the parent's own entry, not to a service thread: the inline
 * script and its input type, the test runner, watch mode and the inspector's port.
 */
const entryFlags = [
  "--eval",
  "-e",
  "--print",
  "-p",
  "--input-type",
  "--test",
  "--watch",
  "--inspect",
];
/** Of those, the ones whose value may follow as its own argument. */
const separateValueFlags = new Set(["--eval", "-e", "--print", "-p", "--input-type"]);

function entryFlag(argument: string): boolean {
  return entryFlags.some(
    (flag) =>
      argument === flag || argument.startsWith(`${flag}=`) || argument.startsWith(`${flag}-`),
  );
}

/**
 * The parent's `execArgv` for a service thread, so a consumer's `--conditions`, `--import` and
 * similar flags reach it, without the flags that belong to the parent's own entry.
 */
export function threadExecArgv(parent: readonly string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index < parent.length; index++) {
    const argument = parent[index]!;
    if (!entryFlag(argument)) kept.push(argument);
    else if (separateValueFlags.has(argument)) index++;
  }
  return kept;
}

/** Transfer lists as a DOM caller writes them: an array or `{ transfer }`. */
export function transferList(options: unknown): readonly Transferable[] | undefined {
  if (Array.isArray(options)) return options;
  if (options === null || typeof options !== "object") return undefined;
  const { transfer } = options as { readonly transfer?: readonly Transferable[] };
  return transfer;
}

/**
 * A DOM-shaped Worker over a `worker_threads` thread. An error the thread's scope leaves
 * unhandled fires `error` and the thread keeps running, as in a browser. A thread that ends
 * without `terminate()` fires `error` once, because a browser Worker never stops by itself.
 */
export class NodeWorker extends EventTarget {
  onmessage: Listener<MessageEvent> = null;
  onmessageerror: Listener<MessageEvent> = null;
  onerror: Listener<NodeWorkerErrorEvent> = null;
  readonly #thread: Thread;
  readonly #control: MessagePort;
  readonly #exited: Promise<void>;
  #termination: Promise<number> | undefined;
  /** The thread failed outright; its exit that follows is not a second failure. */
  #died = false;

  constructor(entry: string | URL, options: NodeWorkerOptions = {}) {
    super();
    const { port1, port2 } = new MessageChannel();
    const name = options.name ?? "";
    const data: NodeWorkerData = { entry: String(entry), name, control: port2 };
    this.#thread = new Thread(scopeEntry, {
      workerData: data,
      transferList: [port2],
      execArgv: threadExecArgv(process.execArgv),
      name,
    });
    this.#control = port1;
    port1.on("message", (fault: NodeWorkerFault) => this.#fail(reviveFault(fault)));
    port1.unref();
    this.#thread.on("message", (data: unknown) =>
      this.#emit(new MessageEvent("message", { data })),
    );
    this.#thread.on("messageerror", (data: unknown) =>
      this.#emit(new MessageEvent("messageerror", { data })),
    );
    this.#thread.on("error", (error: unknown) => {
      this.#fail(error);
      this.#died = true;
    });
    this.#exited = new Promise((resolve) => {
      this.#thread.once("exit", (code: number) => {
        port1.close();
        if (!this.#died) this.#fail(new Error(`Worker thread exited with code ${code}`));
        resolve();
      });
    });
  }

  /** Settles once the thread has exited, however it stopped. */
  get exited(): Promise<void> {
    return this.#exited;
  }

  postMessage(message: unknown, options?: readonly Transferable[] | StructuredSerializeOptions) {
    const transfer = transferList(options);
    this.#thread.postMessage(message, transfer as Parameters<Thread["postMessage"]>[1]);
  }

  /**
   * Stops the thread. Unlike a browser's, the result fulfills once the thread has ended: on Node
   * the runtime's Worker lifetime proof needs that report (core/lifetime.ts, `expectExit`).
   */
  terminate(): Promise<number> {
    if (!this.#termination) {
      this.#control.close();
      this.#termination = this.#thread.terminate();
    }
    return this.#termination;
  }

  #emit(event: MessageEvent): void {
    // A browser's terminate() disentangles the port: nothing already queued is delivered.
    if (this.#termination) return;
    const handler = event.type === "message" ? this.onmessage : this.onmessageerror;
    handler?.call(this, event);
    this.dispatchEvent(event);
  }

  #fail(error: unknown): void {
    if (this.#termination) return;
    const message = error instanceof Error ? error.message : String(error);
    const event = new NodeWorkerErrorEvent(message, error);
    this.onerror?.call(this, event);
    this.dispatchEvent(event);
  }
}

// Node's post serializes the whole message before it sends anything, as a browser's does.
registerSendOrThrowPost(NodeWorker.prototype.postMessage);
