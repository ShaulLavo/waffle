// Node host for the runtime's service Workers: each `WorkerSource` starts a `worker_threads`
// thread that runs the production Worker entry behind a DOM-shaped Worker object. Only the
// transport differs from the browser; the entries, their policy and their tables are the same.
import { runtimeKernelWorker } from "../browser/shared-fs.js";
import { NodeWorker } from "./node-worker.js";

/** Service Worker sources for `createRuntime({ workers })`, plus the threads they started. */
export interface NodeWorkers {
  readonly fs: () => Worker;
  readonly processOwner: () => Worker;
  readonly preview1: () => Worker;
  readonly notification: () => Worker;
  /** Threads these sources started that have not exited. */
  readonly running: number;
  /** Settles once every thread these sources started so far has exited. */
  exited(): Promise<void>;
}

/** The package's `./workers/*` entries: their `node` condition names the generated Node output. */
const entries = {
  fs: import.meta.resolve("@waffle-os/runtime/workers/fs"),
  processOwner: import.meta.resolve("@waffle-os/runtime/workers/process-owner"),
  preview1: import.meta.resolve("@waffle-os/runtime/workers/preview1"),
  notification: import.meta.resolve("@waffle-os/runtime/workers/notification"),
} as const;

const names: Record<keyof typeof entries, string> = {
  fs: "waffle-fs",
  processOwner: "waffle-process-owner",
  preview1: "waffle-preview1",
  notification: "waffle-notify",
};

/**
 * Worker sources backed by `worker_threads` for one runtime. Each call returns independent
 * sources with their own thread accounting; nothing is shared between calls or pooled.
 */
export function nodeWorkers(): NodeWorkers {
  const live = new Set<NodeWorker>();
  const source = (key: keyof typeof entries) => (): Worker => {
    const worker = new NodeWorker(entries[key], { name: names[key] });
    live.add(worker);
    void worker.exited.then(() => live.delete(worker));
    return worker as unknown as Worker;
  };
  return {
    fs: runtimeKernelWorker(source("fs")),
    processOwner: source("processOwner"),
    preview1: source("preview1"),
    notification: source("notification"),
    get running() {
      return live.size;
    },
    async exited() {
      await Promise.all(Array.from(live, (worker) => worker.exited));
    },
  };
}
