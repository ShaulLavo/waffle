/**
 * Mounts an issued workspace on OPFS, then asks `workspaces.requestTakeover` for it, and prints
 * what the takeover saw as JSON. Opening an OPFS disk reserves the process-wide OPFS handle
 * budget, so the takeover regression runs this in its own Bun process.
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
const workspace = await workspaces.create({ name: "opfs" });
const lockName = `waffle-diskfs-lock-${workspace.id}`;
const Kernel = kernelWorkerClass();
const fs = new SharedFilesystem({
  storage: "opfs",
  mounts: [{ at: "/", type: "tmpfs", rootMode: 0o755 }],
  worker: () => new Kernel() as unknown as Worker,
});
await fs.ready();
await fs.mounts.mount({
  at: "/disk",
  type: "diskfs",
  workspace: workspace.id,
  createMountPoint: true,
});
await fs.writeFile("/disk/kept.txt", "opfs");
const heldWhileMounted = locks.held(lockName);
const takeover = await workspaces.requestTakeover(workspace.id);
const [ioWorker] = OpfsIoWorker.spawned;
const result = {
  heldWhileMounted,
  takeover: takeover.status,
  ownershipLost: fs.ownershipLost,
  ioWorkerStopped: OpfsIoWorker.spawned.length === 1 && ioWorker?.terminated === true,
  heldAfterTakeover: locks.held(lockName),
};
await fs.dispose();
console.log(JSON.stringify(result));
process.exit(0);
