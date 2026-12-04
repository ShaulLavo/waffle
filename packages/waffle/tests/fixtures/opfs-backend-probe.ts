/**
 * Opens named OPFS roots through the page's OPFS I/O Worker: one whose name is an IndexedDB
 * catalog workspace, and one OPFS-only. Each opens twice, once with the I/O Worker failing as soon
 * as the page watches it (before the kernel has read the catalog), once with it failing after a
 * write. A third OPFS-only root fails its I/O Worker while the kernel's legacy probe waits in
 * `getDirectory()`. Prints what the runtime saw as JSON. Opening an OPFS disk reserves the process-wide
 * OPFS handle budget, so the regression runs this in its own Bun process.
 */
import { SharedFilesystem } from "../../browser/shared-fs.js";
import type { ExtentDisk } from "../../vfs/diskfs/disk.js";
import { attachOpfsIoWorkerPort } from "../../vfs/diskfs/opfs-io-worker.js";
import { Errno, VfsErrnoError } from "../../vfs/errno.js";
import {
  TakeoverCoordinator,
  TakeoverDeclinedError,
  WORKSPACE_TAKEOVER_CHANNEL,
  broadcastCoordination,
} from "../../vfs/ownership/takeover.js";
import { VfsWorkerHostClient } from "../../vfs/worker/host-client.js";
import { createBrowserWorkspacesApi } from "../../workspaces.js";
import { installFakeBrowserStorage } from "./fake-browser-storage.js";
import { FakeOpfsDirectory } from "./fake-opfs.js";
import { kernelWorkerClass } from "./runtime-kernel-worker.js";

const { locks } = installFakeBrowserStorage();
const opfsRoot = new FakeOpfsDirectory();
/** While set, `getDirectory()` records its caller's entry and never answers. */
let directoryHang: { entered: boolean } | undefined;
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    locks,
    storage: {
      getDirectory: async () => {
        if (!directoryHang) return opfsRoot;
        directoryHang.entered = true;
        return new Promise<never>(() => {});
      },
    },
  },
});

const Kernel = kernelWorkerClass();

/** The page's OPFS I/O Worker served in this realm; any other Worker is the in-realm kernel. */
class PageWorker {
  static readonly io: PageWorker[] = [];
  /** Fail each I/O Worker as soon as anything listens for its errors. */
  static failEarly = false;
  static onUnansweredClose: (() => void) | undefined;
  terminateCalls = 0;
  onTerminate?: () => void;
  get terminated(): boolean {
    return this.terminateCalls !== 0;
  }
  readonly listeners = new Map<string, Set<(event: Event) => void>>();
  constructor(_url: URL | string, options?: WorkerOptions) {
    if (options?.name !== "waffle-opfs-io") return new Kernel() as unknown as PageWorker;
    PageWorker.io.push(this);
  }
  addEventListener(type: string, listener: (event: Event) => void): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
    if (type === "error" && PageWorker.failEarly) queueMicrotask(() => this.fail());
  }
  removeEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  postMessage(message: { readonly type?: string; readonly port?: MessagePort }): void {
    if (message.type !== "attach-port" || !message.port) return;
    const engine = attachOpfsIoWorkerPort(message.port);
    const onClose = PageWorker.onUnansweredClose;
    if (!onClose) return;
    const handle = engine.handle.bind(engine);
    engine.handle = (request) => {
      if (request.kind !== "close") return handle(request);
      onClose();
      return new Promise(() => {});
    };
  }
  terminate(): void {
    this.terminateCalls++;
    this.onTerminate?.();
  }
  fail(): void {
    for (const listener of this.listeners.get("error") ?? []) listener(new Event("error"));
  }
}
Object.defineProperty(globalThis, "Worker", { configurable: true, value: PageWorker });

/** "ok", the failure's errno, or the failure's class when it carries none. */
const outcome = (pending: Promise<unknown>) =>
  pending.then(
    () => "ok",
    (error: unknown) => (error as { errno?: string }).errno ?? (error as Error).constructor.name,
  );

/** Open `name` as a named OPFS root, write, and fail its I/O Worker before or after readiness. */
async function probe(name: string, failEarly: boolean) {
  PageWorker.failEarly = failEarly;
  const fs = new SharedFilesystem({ storage: "opfs", name, worker: "./kernel-worker.js" });
  const io = PageWorker.io.at(-1)!;
  const ready = await outcome(fs.ready());
  const stoppedAtReady = io.terminated;
  const storage = fs.vfs.storage;
  if (ready === "ok") await fs.writeFile("/kept.txt", name);
  io.fail();
  // A Worker still in use reports to the kernel over its own port, which then reports the loss.
  const deadline = Date.now() + (stoppedAtReady ? 0 : 1_000);
  while (!fs.ownershipLost && Date.now() < deadline) await Bun.sleep(5);
  const writeAfter = await outcome(fs.writeFile("/after.txt", "after"));
  const seen = { ready, storage, stoppedAtReady, ownershipLost: fs.ownershipLost, writeAfter };
  await fs.dispose().catch(() => {});
  return seen;
}

/** Wait up to `ms` for `pending` to settle; "pending" when it did not. */
const settled = (pending: Promise<string>, ms: number) =>
  Promise.race([pending, Bun.sleep(ms).then(() => "pending")]);

/**
 * Fail the I/O Worker while the kernel's legacy OPFS probe waits in `getDirectory()`, and report
 * how startup settles and whether the workspace lock is still held, without disposing.
 */
async function probeMidLegacyCheck(name: string) {
  PageWorker.failEarly = false;
  const hang = { entered: false };
  directoryHang = hang;
  const fs = new SharedFilesystem({ storage: "opfs", name, worker: "./kernel-worker.js" });
  const io = PageWorker.io.at(-1)!;
  const ready = outcome(fs.ready());
  const deadline = Date.now() + 2_000;
  while (!hang.entered && Date.now() < deadline) await Bun.sleep(5);
  const lock = `waffle-diskfs-lock-${name}`;
  const lockHeldInProbe = locks.held(lock);
  io.fail();
  const readyOutcome = await settled(ready, 1_000);
  // The kernel unwinds the cancelled mount on its own; nothing here disposes it.
  const released = Date.now() + 1_000;
  while (locks.held(lock) && Date.now() < released) await Bun.sleep(5);
  const seen = {
    entered: hang.entered,
    lockHeldInProbe,
    ready: readyOutcome,
    lockHeldAfter: locks.held(lock),
  };
  directoryHang = undefined;
  await fs.dispose().catch(() => {});
  return seen;
}

/**
 * Start a kernel whose OPFS root has mounted while a second startup mount waits on a lock another
 * owner holds, fail the root's I/O Worker, and report how `init` settles and whether the root's
 * lease is still held.
 */
async function probeLostWhileStartupWaits() {
  PageWorker.failEarly = false;
  const busy = "startup-busy-ws";
  let letGo = () => {};
  void locks.request(
    `waffle-diskfs-lock-${busy}`,
    { mode: "exclusive" },
    () => new Promise<void>((resolve) => (letGo = resolve)),
  );
  const kernel = new Kernel();
  const init = kernel.kernel.handleRequest({
    id: 1,
    type: "init",
    config: {
      onBusy: "wait",
      mounts: [
        { at: "/", type: "diskfs", workspace: "startup-root-ws", backend: "opfs" },
        {
          at: "/busy",
          type: "diskfs",
          workspace: busy,
          backend: "indexeddb",
          createMountPoint: true,
        },
      ],
    },
  });
  const deadline = Date.now() + 2_000;
  const waiting = () => locks.requested.filter((name) => name.endsWith(busy)).length >= 2;
  while (!waiting() && Date.now() < deadline) await Bun.sleep(5);
  PageWorker.io.at(-1)!.fail();
  const settled = await Promise.race([
    init.then(({ response }) => (response.ok ? "ok" : (response.errno ?? response.message))),
    Bun.sleep(1_000).then(() => "pending"),
  ]);
  const released = Date.now() + 1_000;
  while (locks.held("waffle-diskfs-lock-startup-root-ws") && Date.now() < released) {
    await Bun.sleep(5);
  }
  const seen = { settled, rootLeaseHeld: locks.held("waffle-diskfs-lock-startup-root-ws") };
  letGo();
  await kernel.kernel.handleRequest({ id: 2, type: "dispose" }).catch(() => {});
  return seen;
}

async function probeUnmountCloseError() {
  const workspace = "opfs-unmount-close-failure";
  const lock = `waffle-diskfs-lock-${workspace}`;
  const fake = new Kernel();
  const { client, ready } = VfsWorkerHostClient.create(
    {
      mounts: [
        { at: "/", type: "tmpfs" },
        { at: "/mnt", type: "diskfs", backend: "opfs", workspace, createMountPoint: true },
      ],
    },
    { worker: fake as unknown as Worker },
  );
  try {
    await ready;
    const mount = client.mounts.list().find(({ volume }) => volume === `diskfs:${workspace}`)!;
    const [mounted] = Reflect.get(fake.kernel, "mountedDisks") as { driver: object }[];
    const disk = Reflect.get(mounted!.driver, "disk") as ExtentDisk;
    const close = disk.close.bind(disk);
    disk.close = async () => {
      disk.close = close;
      await close();
      throw new VfsErrnoError(Errno.EIO, "OPFS disk close failed");
    };
    const heldBefore = locks.held(lock);
    const result = await outcome(client.mounts.unmount(mount.id));
    return {
      heldBefore,
      result,
      listed: client.mounts.list().some(({ id }) => id === mount.id),
      heldAfter: locks.held(lock),
      workerStopped: PageWorker.io[0]?.terminated,
      disposed: await outcome(client.dispose()),
    };
  } finally {
    await client.dispose().catch(() => {});
  }
}

if (process.argv[2] === "unmount-close-error") {
  console.log(JSON.stringify(await probeUnmountCloseError()));
  process.exit(0);
}

function interceptDiskClose(
  kernel: InstanceType<typeof Kernel>["kernel"],
  intercept: () => void,
): void {
  const [mounted] = Reflect.get(kernel, "mountedDisks") as { driver: object }[];
  const disk = Reflect.get(mounted!.driver, "disk") as object;
  const port = Reflect.get(disk, "port") as MessagePort;
  port.postMessage = new Proxy(port.postMessage, {
    apply(send, target, args) {
      if (args[0]?.kind === "close") return intercept();
      return Reflect.apply(send, target, args);
    },
  });
}

async function probePageClose(withholdReply: boolean) {
  const name = withholdReply ? "page-close-withheld-reply" : "page-close-send-error";
  const lock = `waffle-diskfs-lock-${name}`;
  const fs = new SharedFilesystem({
    storage: "opfs",
    name,
    worker: "./kernel-worker.js",
  });
  // Capture the in-realm kernel that SharedFilesystem actually launched.
  const kernel = Reflect.get(fs, "kernelWorker") as InstanceType<typeof Kernel>;
  const io = PageWorker.io[0]!;
  const stopped = Promise.withResolvers<string>();
  io.onTerminate = () => stopped.resolve("ok");
  const post = MessagePort.prototype.postMessage;
  try {
    await fs.ready();
    for (const support of fs.mounts.list().slice(1).reverse()) await fs.mounts.unmount(support.id);
    if (withholdReply) {
      MessagePort.prototype.postMessage = new Proxy(post, {
        apply(send, target, args) {
          if (args[0] === "retired") return;
          return Reflect.apply(send, target, args);
        },
      });
    } else {
      interceptDiskClose(kernel.kernel, () => {
        throw new VfsErrnoError(Errno.EIO, "close send failed before reaching the I/O worker");
      });
    }
    const mount = fs.mounts.list()[0]!;
    const result = await settled(outcome(fs.mounts.unmount(mount.id)), 1_500);
    return {
      result,
      listed: fs.mounts.list().some(({ id }) => id === mount.id),
      heldAfter: locks.held(lock),
      stopped: (await settled(stopped.promise, 1_500)) === "ok",
    };
  } finally {
    MessagePort.prototype.postMessage = post;
    await fs.dispose().catch(() => {});
  }
}

async function probeLossDuringKernelClose() {
  const fake = new Kernel();
  const { client, ready } = VfsWorkerHostClient.create(
    {
      mounts: [
        { at: "/", type: "tmpfs" },
        {
          at: "/mnt",
          type: "diskfs",
          backend: "opfs",
          workspace: "kernel-close-loss",
          createMountPoint: true,
        },
      ],
    },
    { worker: fake as unknown as Worker },
  );
  try {
    await ready;
    const io = PageWorker.io[0]!;
    interceptDiskClose(fake.kernel, () => queueMicrotask(() => io.fail()));
    const mount = client.mounts.list().find(({ type }) => type === "diskfs")!;
    const { response } = await fake.kernel.handleRequest({
      id: -1,
      type: "mountRemove",
      mountId: mount.id,
    });
    return { result: response.ok ? "ok" : response.errno, terminateCalls: io.terminateCalls };
  } finally {
    await fake.kernel.dispose().catch(() => {});
  }
}

if (
  process.argv[2] === "page-close-send-error" ||
  process.argv[2] === "page-close-withheld-reply"
) {
  console.log(
    JSON.stringify(await probePageClose(process.argv[2] === "page-close-withheld-reply")),
  );
  process.exit(0);
}
async function requestTakeover(name: string, lock: string): Promise<string> {
  const channel = broadcastCoordination(WORKSPACE_TAKEOVER_CHANNEL);
  if (!channel) throw new Error("Missing workspace coordination channel");
  const coordinator = new TakeoverCoordinator(channel);
  try {
    await coordinator.requestRelease(
      name,
      "close-timeout-probe",
      async () => {
        if (locks.held(lock)) throw new VfsErrnoError(Errno.EBUSY, "Workspace is held");
      },
      { graceMs: 3_500 },
    );
    return "ok";
  } catch (error) {
    if (error instanceof TakeoverDeclinedError) return error.reason;
    throw error;
  } finally {
    coordinator.close();
    channel.close();
  }
}

async function probeUnansweredClose(operation: "unmount" | "dispose" | "takeover") {
  const name = `opfs-unanswered-close-${operation}`;
  const lock = `waffle-diskfs-lock-${name}`;
  let closeRequests = 0;
  PageWorker.onUnansweredClose = () => closeRequests++;
  const fs = new SharedFilesystem({ storage: "opfs", name, worker: "./kernel-worker.js" });
  await fs.ready();
  // Remove support mounts so the named root can be unmounted by the page.
  const [root, ...support] = fs.mounts.list();
  for (const mount of support.reverse()) await fs.mounts.unmount(mount.id);
  const heldBefore = locks.held(lock);
  const lost = Promise.withResolvers<string>();
  fs.onOwnershipLost = () => lost.resolve("ok");
  const close = {
    unmount: () => outcome(fs.mounts.unmount(root!.id)),
    dispose: () => outcome(fs.dispose()),
    takeover: () => requestTakeover(name, lock),
  };
  const result = await settled(close[operation](), 4_000);
  if (operation === "takeover" && result === "flush-failed") await settled(lost.promise, 1_000);
  const seen = {
    result,
    closeRequests,
    heldBefore,
    heldAfter: locks.held(lock),
    ownerLost: fs.ownershipLost,
    terminateCalls: PageWorker.io[0]?.terminateCalls,
  };
  if (!seen.heldAfter) await fs.dispose().catch(() => {});
  return seen;
}

switch (process.argv[2]) {
  case "unmount":
  case "dispose":
  case "takeover":
    console.log(JSON.stringify(await probeUnansweredClose(process.argv[2])));
    process.exit(0);
}

if (process.argv[2] === "kernel-close-loss") {
  console.log(JSON.stringify(await probeLossDuringKernelClose()));
  process.exit(0);
}

const { id } = await createBrowserWorkspacesApi().create({ name: "on IndexedDB" });
const result = {
  indexedDbEarly: await probe(id, true),
  indexedDbLate: await probe(id, false),
  opfsEarly: await probe("opfs-early-ws", true),
  opfsLate: await probe("opfs-late-ws", false),
  opfsMidProbe: await probeMidLegacyCheck("opfs-mid-probe-ws"),
  opfsLostWhileStartupWaits: await probeLostWhileStartupWaits(),
};
console.log(JSON.stringify(result));
process.exit(0);
