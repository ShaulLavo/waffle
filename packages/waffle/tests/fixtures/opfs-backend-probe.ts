/**
 * Opens two named OPFS roots through the page's OPFS I/O Worker: one whose name is an IndexedDB
 * catalog workspace, and one OPFS-only. For each it fails the I/O Worker after startup and prints
 * what the runtime saw as JSON. Opening an OPFS disk reserves the process-wide OPFS handle
 * budget, so the regression runs this in its own Bun process.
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

/** The page's OPFS I/O Worker served in this realm; any other Worker is the in-realm kernel. */
class PageWorker {
  static readonly io: PageWorker[] = [];
  terminated = false;
  readonly listeners = new Map<string, Set<(event: Event) => void>>();
  constructor(_url: URL | string, options?: WorkerOptions) {
    if (options?.name !== "waffle-opfs-io") return new Kernel() as unknown as PageWorker;
    PageWorker.io.push(this);
  }
  addEventListener(type: string, listener: (event: Event) => void): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }
  removeEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  postMessage(message: { readonly type?: string; readonly port?: MessagePort }): void {
    if (message.type === "attach-port" && message.port) attachOpfsIoWorkerPort(message.port);
  }
  terminate(): void {
    this.terminated = true;
  }
  fail(): void {
    for (const listener of this.listeners.get("error") ?? []) listener(new Event("error"));
  }
}
Object.defineProperty(globalThis, "Worker", { configurable: true, value: PageWorker });

/** Open `name` as a named OPFS root, write, fail its I/O Worker, and report the outcome. */
async function probe(name: string) {
  const fs = new SharedFilesystem({ storage: "opfs", name, worker: "./kernel-worker.js" });
  await fs.ready();
  await fs.writeFile("/kept.txt", name);
  const io = PageWorker.io.at(-1)!;
  const stoppedAtReady = io.terminated;
  io.fail();
  const writeAfter = await fs.writeFile("/after.txt", "after").then(
    () => "ok",
    (error: unknown) => (error as Error).constructor.name,
  );
  const seen = { stoppedAtReady, ownershipLost: fs.ownershipLost, writeAfter };
  await fs.dispose();
  return seen;
}

const { id } = await createBrowserWorkspacesApi().create({ name: "on IndexedDB" });
const indexedDb = await probe(id);
const opfs = await probe("opfs-only-ws");
console.log(JSON.stringify({ indexedDb, opfs }));
process.exit(0);
