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
import { configureRuntimeOpfsHandleBudget } from "../../vfs/diskfs/opfs-disk.js";
import { attachOpfsIoWorkerPort } from "../../vfs/diskfs/opfs-io-worker.js";
import { Errno, VfsErrnoError } from "../../vfs/errno.js";
import {
  DEFAULT_TAKEOVER_GRACE_MS,
  WORKSPACE_TAKEOVER_CHANNEL,
  broadcastCoordination,
} from "../../vfs/ownership/takeover.js";
import { VfsWorkerHostClient } from "../../vfs/worker/host-client.js";
import type { KernelWorkerRequest } from "../../vfs/worker/protocol.js";
import { createBrowserWorkspacesApi } from "../../workspaces.js";
import { installFakeBrowserStorage } from "./fake-browser-storage.js";
import { FakeOpfsDirectory } from "./fake-opfs.js";
import { kernelWorkerClass, useKernelWorkerLocation } from "./runtime-kernel-worker.js";

const { locks } = installFakeBrowserStorage();
useKernelWorkerLocation();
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
  onUnansweredClose?: () => void;
  terminateCalls = 0;
  commits = 0;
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
    const handle = engine.handle.bind(engine);
    engine.handle = (request) => {
      if (request.kind === "publish-root") this.commits++;
      if (request.kind !== "close" || !this.onUnansweredClose) return handle(request);
      this.onUnansweredClose();
      return new Promise(() => {});
    };
  }
  terminate(): void {
    this.terminateCalls++;
    this.onTerminate?.();
    for (const listener of Array.from(this.listeners.get("close") ?? []))
      listener({ isTrusted: true } as Event);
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
    // Both settle on their own events; a regression that never settles them hits the test's
    // hang cap rather than a wall-clock guess that a slow host can also miss.
    const result = await outcome(fs.mounts.unmount(mount.id));
    return {
      result,
      listed: fs.mounts.list().some(({ id }) => id === mount.id),
      heldAfter: locks.held(lock),
      stopped: (await stopped.promise) === "ok",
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
async function requestTakeover(workspace: string): Promise<string> {
  const channel = broadcastCoordination(WORKSPACE_TAKEOVER_CHANNEL);
  if (!channel) throw new Error("Missing workspace coordination channel");
  const requestId = "close-timeout-probe";
  const reply = Promise.withResolvers<string>();
  const unsubscribe = channel.subscribe((message) => {
    if (message.requestId !== requestId) return;
    if (message.kind === "takeover-busy") reply.resolve(message.refusal);
    if (message.kind === "takeover-released") reply.resolve("ok");
  });
  try {
    channel.postMessage({
      kind: "takeover-request",
      requestId,
      requesterId: requestId,
      volumeId: workspace,
    });
    return await reply.promise;
  } finally {
    unsubscribe();
    channel.close();
  }
}

/** Let the I/O Worker receive the close before expiring its deadline. */
function holdCloseDeadline() {
  const set = globalThis.setTimeout;
  const deadline = Promise.withResolvers<() => void>();
  globalThis.setTimeout = new Proxy(set, {
    apply(target, receiver, args) {
      if (args[1] !== DEFAULT_TAKEOVER_GRACE_MS) return Reflect.apply(target, receiver, args);
      const token = set(() => {}, 0);
      clearTimeout(token);
      deadline.resolve(args[0]);
      return token;
    },
  });
  return {
    restore: () => {
      globalThis.setTimeout = set;
    },
    expire: async () => (await deadline.promise)(),
  };
}

async function probeUnansweredClose(operation: "unmount" | "dispose" | "takeover") {
  const name = `opfs-unanswered-close-${operation}`;
  const lock = `waffle-diskfs-lock-${name}`;
  const fs = new SharedFilesystem({ storage: "opfs", name, worker: "./kernel-worker.js" });
  await fs.ready();
  const [root, ...support] = fs.mounts.list();
  for (const mount of support.reverse()) await fs.mounts.unmount(mount.id);
  const heldBefore = locks.held(lock);
  const lost = Promise.withResolvers<void>();
  fs.onOwnershipLost = () => lost.resolve();
  const io = PageWorker.io[0]!;
  const received = Promise.withResolvers<void>();
  io.onUnansweredClose = () => received.resolve();
  const stopped = Promise.withResolvers<void>();
  io.onTerminate = () => stopped.resolve();
  const close = {
    unmount: () => outcome(fs.mounts.unmount(root!.id)),
    dispose: () => outcome(fs.dispose()),
    takeover: () => requestTakeover(name),
  };
  const clock = holdCloseDeadline();
  try {
    const closing = close[operation]();
    await received.promise;
    await clock.expire();
    const result = await closing;
    await stopped.promise;
    if (operation === "takeover") await lost.promise;
    return {
      result,
      heldBefore,
      heldAfter: locks.held(lock),
      ownerLost: fs.ownershipLost,
      terminateCalls: io.terminateCalls,
    };
  } finally {
    clock.restore();
    await fs.dispose().catch(() => {});
  }
}

async function probeDetachedClose() {
  const healthy = "healthy-root";
  const stuck = "detached-stuck";
  const kernel = new (class extends Kernel {
    override postMessage(message: KernelWorkerRequest): void {
      if (message.type !== "init") return super.postMessage(message);
      const mounts = message.config.mounts.concat({
        at: "/stuck",
        type: "diskfs",
        workspace: stuck,
        backend: "opfs",
        createMountPoint: true,
      });
      super.postMessage({ ...message, config: { ...message.config, mounts } });
    }
  })();
  const fs = new SharedFilesystem({
    storage: "opfs",
    name: healthy,
    worker: () => kernel as unknown as Worker,
  });
  await fs.ready();
  // Leave the acknowledged write pending until the test explicitly flushes it.
  (Reflect.get(kernel.kernel, "unsubAutoSync") as () => void)();
  const [healthyIo, stuckIo] = PageWorker.io;
  if (!healthyIo || !stuckIo) throw new Error("Expected an I/O Worker for each workspace");
  const root = await fs.root("/stuck");
  const mount = fs.mounts.list().find(({ volume }) => volume === `diskfs:${stuck}`)!;
  await fs.mounts.unmount(mount.id, { detach: true });
  healthyIo.commits = 0;
  const write = await fs.host.writeFile("/pending.txt", new TextEncoder().encode("kept"), {
    durable: false,
  });
  const commitsBeforeClose = healthyIo.commits;
  const lock = `waffle-diskfs-lock-${stuck}`;
  const heldBefore = locks.held(lock);
  const received = Promise.withResolvers<void>();
  stuckIo.onUnansweredClose = () => received.resolve();
  const stopped = Promise.withResolvers<void>();
  stuckIo.onTerminate = () => stopped.resolve();
  const remote = Reflect.get(Reflect.get(kernel.kernel, "remote"), "objects") as Map<
    number,
    object
  >;
  const handlesBeforeClose = remote.size;
  const clock = holdCloseDeadline();
  try {
    const closing = root.close().then(
      () => "ok",
      (error: Error) => `${(error as { errno?: string }).errno}: ${error.message}`,
    );
    await received.promise;
    await clock.expire();
    const closed = await closing;
    const rootHandleReleased = remote.size === handlesBeforeClose - 1;
    await stopped.promise;
    const flushed = await outcome(fs.flush());
    const text = await fs.readText("/pending.txt").catch((error) => error.constructor.name);
    return {
      closed,
      rootHandleReleased,
      write,
      commitsBeforeClose,
      committed: healthyIo.commits > commitsBeforeClose,
      flushed,
      text,
      heldBefore,
      heldAfter: locks.held(lock),
      healthyLeaseHeld: locks.held(`waffle-diskfs-lock-${healthy}`),
      healthyWorkerRunning: !healthyIo.terminated,
      ownerLost: fs.ownershipLost,
      terminateCalls: stuckIo.terminateCalls,
    };
  } finally {
    clock.restore();
    await fs.dispose().catch(() => {});
  }
}

/** Hold the kernel's "retire" request to the page until the probe delivers it. */
function holdRetire() {
  const sent = Promise.withResolvers<() => void>();
  const post = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = new Proxy(post, {
    apply(send, port, args) {
      if (args[0] !== "retire") return Reflect.apply(send, port, args);
      sent.resolve(() => Reflect.apply(send, port, args));
    },
  });
  return {
    sent: sent.promise,
    restore: () => {
      MessagePort.prototype.postMessage = post;
    },
  };
}

/** Yield whole event-loop turns, so every message and lock grant already queued is delivered. */
async function drain(turns = 20) {
  for (let turn = 0; turn < turns; turn++) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * Time out the close of a page-owned root while a successor already waits on its workspace
 * lock, and hold the kernel's "retire" request before the page sees it. The successor must not
 * get the lock until the page has stopped the old I/O Worker; then it reads the acknowledged write.
 */
async function probeLockHandoff() {
  const name = "opfs-close-timeout-handoff";
  const lock = `waffle-diskfs-lock-${name}`;
  const fs = new SharedFilesystem({ storage: "opfs", name, worker: "./kernel-worker.js" });
  await fs.ready();
  await fs.writeFile("/handoff.txt", "kept");
  const [root, ...support] = fs.mounts.list();
  for (const mount of support.reverse()) await fs.mounts.unmount(mount.id);
  const events: string[] = [];
  const io = PageWorker.io[0]!;
  const received = Promise.withResolvers<void>();
  io.onUnansweredClose = () => received.resolve();
  io.onTerminate = () => events.push("old worker terminated");
  const request = locks.request.bind(locks);
  locks.request = (lockName, options, callback) =>
    request(lockName, options, (granted) => {
      if (granted && lockName === lock) events.push("successor granted");
      return callback(granted);
    });
  const successor = new SharedFilesystem({
    storage: "opfs",
    name,
    worker: "./kernel-worker.js",
    onBusy: "wait",
  });
  const waiting = Date.now() + 2_000;
  while (locks.requested.filter((requested) => requested === lock).length < 2) {
    if (Date.now() > waiting) throw new Error("The successor never waited on the workspace lock");
    await Bun.sleep(1);
  }
  const retire = holdRetire();
  const clock = holdCloseDeadline();
  try {
    let unmountSettled = false;
    const unmounting = outcome(fs.mounts.unmount(root!.id)).finally(() => (unmountSettled = true));
    await received.promise;
    await clock.expire();
    const deliver = await retire.sent;
    await drain();
    const whileRetireHeld = {
      events: events.slice(),
      lockHeld: locks.held(lock),
      unmountSettled,
    };
    deliver();
    const result = await unmounting;
    await successor.ready();
    return {
      whileRetireHeld,
      result,
      events,
      text: await successor.readText("/handoff.txt"),
      ownerLost: fs.ownershipLost,
    };
  } finally {
    clock.restore();
    retire.restore();
    await successor.dispose().catch(() => {});
    await fs.dispose().catch(() => {});
  }
}

/**
 * Close a page-owned OPFS root whose I/O Worker then fails, and report whether only that volume
 * ended. `after-deadline` and `mid-close` detach the root behind an open reference, mount an
 * IndexedDB replacement and close the reference; the Worker fails after the close deadline (the
 * page reports "lost" before it handles "retire") or after it received the close but before the
 * deadline. `last-volume` unmounts the root, the only volume, and fails the Worker mid-close; the
 * replacement mounts afterwards.
 */
async function probeLossWhileRetiring(mode: "after-deadline" | "mid-close" | "last-volume") {
  const name = `opfs-loss-while-retiring-${mode}`;
  const lock = `waffle-diskfs-lock-${name}`;
  const { id: replacement } = await createBrowserWorkspacesApi().create({ name: "replacement" });
  const fs = new SharedFilesystem({ storage: "opfs", name, worker: "./kernel-worker.js" });
  await fs.ready();
  const [root, ...support] = fs.mounts.list();
  for (const mount of support.reverse()) await fs.mounts.unmount(mount.id);
  const io = PageWorker.io.at(-1)!;
  const received = Promise.withResolvers<void>();
  io.onUnansweredClose = () => received.resolve();
  const reference = mode === "last-volume" ? undefined : await fs.root("/");
  if (reference) {
    await fs.mounts.unmount(root!.id, { detach: true });
    await fs.mounts.mount({ at: "/", type: "diskfs", workspace: replacement });
  }
  const retire = holdRetire();
  const clock = holdCloseDeadline();
  try {
    let closeSettled = false;
    const closing = outcome(reference ? reference.close() : fs.mounts.unmount(root!.id)).finally(
      () => (closeSettled = true),
    );
    await received.promise;
    if (mode === "after-deadline") {
      await clock.expire();
      await retire.sent;
    }
    io.fail();
    await drain();
    const afterLoss = { closeSettled, lockHeld: locks.held(lock), ownerLost: fs.ownershipLost };
    (await retire.sent)();
    const closed = await closing;
    if (!reference) await fs.mounts.mount({ at: "/", type: "diskfs", workspace: replacement });
    const write = await outcome(fs.writeFile("/after.txt", "fresh"));
    return {
      afterLoss,
      closed,
      heldAfter: locks.held(lock),
      ownerLost: fs.ownershipLost,
      write,
      text: await fs.readText("/after.txt").catch((error: Error) => error.constructor.name),
      terminateCalls: io.terminateCalls,
    };
  } finally {
    clock.restore();
    retire.restore();
    await fs.dispose().catch(() => {});
  }
}

/**
 * With a 16-handle runtime budget that the page-owned root fills, unmount the root while its I/O
 * Worker never answers close, and hold the kernel's "retire" request. Either the close times out
 * (the Worker may still hold every handle) or the Worker is lost (the page stops it and confirms).
 * A second OPFS workspace may spend the root's reservation only once the old Worker is retired.
 */
async function probeCloseHandleBudget(mode: "timeout" | "lost") {
  configureRuntimeOpfsHandleBudget(16);
  const name = `opfs-close-budget-${mode}`;
  const fs = new SharedFilesystem({ storage: "opfs", name, worker: "./kernel-worker.js" });
  await fs.ready();
  const kernel = (Reflect.get(fs, "kernelWorker") as InstanceType<typeof Kernel>).kernel;
  const [mounted] = Reflect.get(kernel, "mountedDisks") as { driver: object }[];
  const budget = Reflect.get(Reflect.get(mounted!.driver, "disk"), "runtimeHandleBudget") as {
    readonly reservedHandles: number;
  };
  // Workspaces the catalog issues are IndexedDB; the kernel mounts an uncatalogued OPFS one.
  const mountSecond = (at: string) =>
    outcome(
      Reflect.apply(Reflect.get(kernel, "mountDiskfs"), kernel, [
        {
          at,
          type: "diskfs",
          workspace: `${name}-second`,
          backend: "opfs",
          createMountPoint: true,
        },
        Reflect.get(kernel, "config"),
      ]),
    );
  const [root, ...support] = fs.mounts.list();
  for (const mount of support.reverse()) await fs.mounts.unmount(mount.id);
  const beforeClose = await mountSecond("/second");
  const io = PageWorker.io[0]!;
  const received = Promise.withResolvers<void>();
  io.onUnansweredClose = () => received.resolve();
  const retire = holdRetire();
  const clock = holdCloseDeadline();
  try {
    const unmounting = outcome(fs.mounts.unmount(root!.id));
    await received.promise;
    if (mode === "timeout") await clock.expire();
    else io.fail();
    const deliver = await retire.sent;
    await drain();
    const whileRetireHeld = { reserved: budget.reservedHandles, mount: await mountSecond("/") };
    deliver();
    const unmounted = await unmounting;
    const afterRetired = whileRetireHeld.mount === "ok" ? "mounted" : await mountSecond("/");
    await fs.writeFile("/after.txt", "fresh");
    return {
      beforeClose,
      whileRetireHeld,
      unmounted,
      afterRetired,
      reserved: budget.reservedHandles,
      text: await fs.readText("/after.txt"),
      ownerLost: fs.ownershipLost,
    };
  } finally {
    clock.restore();
    retire.restore();
    await fs.dispose().catch(() => {});
  }
}

switch (process.argv[2]) {
  case "budget-timeout":
  case "budget-lost":
    console.log(
      JSON.stringify(
        await probeCloseHandleBudget(process.argv[2] === "budget-lost" ? "lost" : "timeout"),
      ),
    );
    process.exit(0);
  case "after-deadline":
  case "mid-close":
  case "last-volume":
    console.log(JSON.stringify(await probeLossWhileRetiring(process.argv[2])));
    process.exit(0);
  case "handoff":
    console.log(JSON.stringify(await probeLockHandoff()));
    process.exit(0);
  case "unmount":
  case "dispose":
  case "takeover":
    console.log(JSON.stringify(await probeUnansweredClose(process.argv[2])));
    process.exit(0);
  case "detached":
    console.log(JSON.stringify(await probeDetachedClose()));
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
