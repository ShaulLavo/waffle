/**
 * Opens an OPFS-only named root, one with no IndexedDB volume, then asks
 * `workspaces.requestTakeover` for it, and prints what the takeover saw as JSON. Opening an OPFS
 * disk reserves the process-wide OPFS handle budget, so the takeover regression runs this in
 * its own Bun process.
 */
import { SharedFilesystem } from "../../browser/shared-fs.js";
import type { DiskfsDriver } from "../../vfs/diskfs/engine.js";
import { attachOpfsIoWorkerPort } from "../../vfs/diskfs/opfs-io-worker.js";
import type { CommitReceipt } from "../../vfs/types.js";
import { createBrowserWorkspacesApi } from "../../workspaces.js";
import { installFakeBrowserStorage } from "./fake-browser-storage.js";
import { FakeOpfsDirectory } from "./fake-opfs.js";
import { kernelWorkerClass, useKernelWorkerLocation } from "./runtime-kernel-worker.js";

const { idb, locks } = installFakeBrowserStorage();
useKernelWorkerLocation();
const opfsRoot = new FakeOpfsDirectory();
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { locks, storage: { getDirectory: async () => opfsRoot } },
});

/** The kernel's OPFS I/O Worker, served in this realm. */
class OpfsIoWorker {
  static readonly spawned: OpfsIoWorker[] = [];
  terminated = false;
  constructor() {
    OpfsIoWorker.spawned.push(this);
  }
  addEventListener(): void {}
  removeEventListener(): void {}
  postMessage(message: { readonly type?: string; readonly port?: MessagePort }): void {
    if (message.type === "attach-port" && message.port) attachOpfsIoWorkerPort(message.port);
  }
  terminate(): void {
    this.terminated = true;
  }
}
Object.defineProperty(globalThis, "Worker", { configurable: true, value: OpfsIoWorker });

const workspaces = createBrowserWorkspacesApi();
// An OPFS-only workspace: the catalog never issued it and no IndexedDB database backs it.
const workspace = "opfs-only-ws";
const lockName = `waffle-diskfs-lock-${workspace}`;
const fake = new (kernelWorkerClass())();
const fs = new SharedFilesystem({
  storage: "opfs",
  name: workspace,
  worker: () => fake as unknown as Worker,
});
await fs.ready();
await fs.writeFileDurable("/kept.txt", "opfs");
const [mounted] = Reflect.get(fake.kernel, "mountedDisks") as { driver: DiskfsDriver }[];
const ownerCommit = await mounted!.driver.sync(0n);
const heldWhileMounted = locks.held(lockName);
const takeover = await workspaces.requestTakeover(workspace);
const [ioWorker] = OpfsIoWorker.spawned;
const wire = (receipt: CommitReceipt) => ({
  kind: receipt.kind,
  volume: receipt.volume,
  commit: String(receipt.commit),
  throughMutation: String(receipt.throughMutation),
});
const result = {
  heldWhileMounted,
  takeover: takeover.status,
  lastCommit: takeover.status === "released" ? wire(takeover.lastCommit) : undefined,
  ownerCommit: wire(ownerCommit),
  ownershipLost: fs.ownershipLost,
  ioWorkerStopped: OpfsIoWorker.spawned.length === 1 && (ioWorker?.terminated ?? false),
  heldAfterTakeover: locks.held(lockName),
  // The kernel reads the catalog before mounting, but never opens an IndexedDB volume.
  indexedDbOpened: idb.opened.filter((name) => name.startsWith("waffle-diskfs-")),
};
await fs.dispose();
console.log(JSON.stringify(result));
process.exit(0);
