/**
 * Opens two named OPFS roots: one whose name is an IndexedDB catalog workspace, and one
 * OPFS-only. Each opens twice, once with every OPFS I/O Worker failing as soon as it is watched
 * (before readiness), once with it failing after a write, and prints what the runtime saw as JSON.
 * Opening an OPFS disk reserves the process-wide OPFS handle budget, so the regression runs this
 * in its own Bun process.
 */
import { SharedFilesystem } from "../../browser/shared-fs.js";
import { attachOpfsIoWorkerPort } from "../../vfs/diskfs/opfs-io-worker.js";
import { createBrowserWorkspacesApi } from "../../workspaces.js";
import { installFakeBrowserStorage } from "./fake-browser-storage.js";
import { FakeOpfsDirectory } from "./fake-opfs.js";
import { kernelWorkerClass } from "./runtime-kernel-worker.js";

const { locks } = installFakeBrowserStorage();
const opfsRoot = new FakeOpfsDirectory();
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { locks, storage: { getDirectory: async () => opfsRoot } },
});

const Kernel = kernelWorkerClass();

/** An OPFS I/O Worker served in this realm; any other Worker is the in-realm kernel. */
class IoWorker {
  static readonly started: IoWorker[] = [];
  /** Fail each I/O Worker as soon as anything listens for its errors. */
  static failEarly = false;
  readonly listeners = new Map<string, Set<(event: Event) => void>>();
  constructor(_url: URL | string, options?: WorkerOptions) {
    if (options?.name !== "waffle-opfs-io") return new Kernel() as unknown as IoWorker;
    IoWorker.started.push(this);
  }
  addEventListener(type: string, listener: (event: Event) => void): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
    if (type === "error" && IoWorker.failEarly) queueMicrotask(() => this.fail());
  }
  removeEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  postMessage(message: { readonly type?: string; readonly port?: MessagePort }): void {
    if (message.type === "attach-port" && message.port) attachOpfsIoWorkerPort(message.port);
  }
  terminate(): void {}
  fail(): void {
    for (const listener of this.listeners.get("error") ?? []) listener(new Event("error"));
  }
}
Object.defineProperty(globalThis, "Worker", { configurable: true, value: IoWorker });

const outcome = (pending: Promise<unknown>) =>
  pending.then(
    () => "ok",
    (error: unknown) => (error as Error).constructor.name,
  );

/** Open `name` as a named OPFS root, write, and fail its I/O Workers before or after readiness. */
async function probe(name: string, failEarly: boolean) {
  IoWorker.failEarly = failEarly;
  const before = IoWorker.started.length;
  const fs = new SharedFilesystem({ storage: "opfs", name, worker: "./kernel-worker.js" });
  const ready = await outcome(fs.ready());
  const ioWorkers = IoWorker.started.length - before;
  if (ready === "ok") await fs.writeFile("/kept.txt", name);
  for (const io of IoWorker.started.slice(before)) io.fail();
  const writeAfter = await outcome(fs.writeFile("/after.txt", "after"));
  const seen = { ioWorkers, ready, ownershipLost: fs.ownershipLost, writeAfter };
  await fs.dispose().catch(() => {});
  return seen;
}

const { id } = await createBrowserWorkspacesApi().create({ name: "on IndexedDB" });
const result = {
  indexedDbEarly: await probe(id, true),
  indexedDbLate: await probe(id, false),
  opfsEarly: await probe("opfs-early-ws", true),
  opfsLate: await probe("opfs-late-ws", false),
};
console.log(JSON.stringify(result));
process.exit(0);
