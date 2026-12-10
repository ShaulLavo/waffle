import { fileURLToPath } from "node:url";
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { SharedFilesystem, type SharedFilesystemOptions } from "../browser/shared-fs.js";
import {
  connectRuntimeView,
  createRuntime,
  type RootedFilesystem,
  type Runtime,
} from "../index.js";
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js";
import { DiskfsDriver } from "../vfs/diskfs/engine.js";
import { VfsEngine } from "../vfs/engine.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import {
  TakeoverCoordinator,
  TakeoverDeclinedError,
  WORKSPACE_TAKEOVER_CHANNEL,
  type CoordinationMessage,
} from "../vfs/ownership/takeover.js";
import type { KernelProcessTable } from "../vfs/kernel/process-table.js";
import { DurableWriteError, isVfsIdentityRevoked } from "../vfs/runtime-bridge.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import { DriverKind } from "../vfs/types.js";
import { VfsGuestClient } from "../vfs/transport/guest-client.js";
import type { VfsKernelDispatcher } from "../vfs/transport/kernel-dispatcher.js";
import {
  LaneState,
  VfsOwnerLostError,
  WORD_OWNER_EPOCH,
  WORD_STATE,
} from "../vfs/transport/lane-layout.js";
import type { LaneSupervisor } from "../vfs/transport/supervisor.js";
import type { KernelWorkerInitConfig, KernelWorkerRequest } from "../vfs/worker/protocol.js";
import { SocketScopeRegistry, unlinkSocketEntry } from "../vfs/worker/socket-scopes.js";
import type { WorkspaceTakeover } from "../vfs/worker/workspace-takeover.js";
import { VfsWorkerHostClient } from "../vfs/worker/host-client.js";
import { createBrowserWorkspacesApi } from "../workspaces.js";
import { ProcessOwnerHost } from "../browser/process-broker/process-owner.js";
import type { OwnerControlMessage } from "../proc/owner/service.js";
import { PipePublicationRegistry } from "../proc/pipes.js";
import { createWorkerProcessTransport } from "../proc/worker-client.js";
import { bytes, declareSharedMemoryPlatform, SharedMemoryLedger } from "../memory/reservations.js";
import { collectGarbage } from "./collect-garbage.ts";
import { InProcessOwnerWorker, pipeFreeOwnerHost } from "./owner-page-helpers.js";
import { testReservations } from "./fixtures/shared-memory-platform.js";
import { FakeLocks, PAGE_CLIENT } from "./fixtures/fake-locks.js";
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js";
import {
  hookKernelRequests,
  kernelWorkerClass,
  useKernelWorkerLocation,
  type KernelWorkerFake,
  type KernelWorkerFakeOptions,
} from "./fixtures/runtime-kernel-worker.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

const encode = (text: string) => new TextEncoder().encode(text);
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse())
    await Promise.resolve()
      .then(stop)
      .catch(() => {});
});

// Settle through `.then`: Bun's `expect(promise).rejects` does not pump Worker replies.
function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => new Error("expected a rejection"),
    (error: unknown) => error,
  );
}

function mountListOutcome(fs: SharedFilesystem): unknown {
  try {
    return fs.mounts.list();
  } catch (error) {
    return error;
  }
}

function realWorker(options: SharedFilesystemOptions = {}): SharedFilesystem {
  const fs = new SharedFilesystem({
    storage: "memory",
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
    ...options,
  });
  cleanup.push(() => fs.dispose());
  return fs;
}

type FakeWorker = KernelWorkerFake & {
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: KernelWorkerRequest): void;
  terminate(): void;
};

/** The test played the owner of every lane it opened: it lets go of them, then disposes. */
function disposeAsOwner(fs: SharedFilesystem): Promise<void> {
  for (const laneId of Array.from(authorityLaneIds(fs))) fs.releaseSpawnLane(laneId);
  return fs.dispose();
}

const authorityLaneIds = (fs: SharedFilesystem) =>
  (Reflect.get(fs, "authorityLanes") as Map<number, unknown>).keys();

function inRealm(options: SharedFilesystemOptions = {}) {
  const Kernel = kernelWorkerClass();
  const fake = new Kernel() as FakeWorker;
  const fs = new SharedFilesystem({
    storage: "memory",
    ...options,
    worker: () => fake as unknown as Worker,
  });
  cleanup.push(() => disposeAsOwner(fs));
  return { fs, fake, engine: Reflect.get(fake.kernel, "engine") as VfsEngine };
}

function laneCount(fake: KernelWorkerFake): number {
  const supervisor = Reflect.get(fake.kernel, "supervisor") as LaneSupervisor;
  return (Reflect.get(supervisor, "lanes") as ReadonlyMap<number, unknown>).size;
}

const authorityLaneCount = (fs: SharedFilesystem) =>
  (Reflect.get(fs, "authorityLanes") as Map<number, unknown>).size;

async function mountMemoryDisk(engine: VfsEngine, at: string) {
  const driver = await DiskfsDriver.open(new FaultingMemoryDisk(), {
    formatIfEmpty: true,
    uid: 1000,
    gid: 1000,
  });
  return engine.mount({ at, driver, type: "diskfs", createMountPoint: true });
}

function runtimeWith(fake: KernelWorkerFake): Runtime {
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: { fs: () => fake as unknown as Worker },
  });
  cleanup.push(() => runtime.dispose());
  return runtime;
}

function gate() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { promise, open: resolve };
}

test("a host write that runs out of space keeps the previous bytes", async () => {
  const fs = realWorker({ filesystemBudget: { tmpfsBytes: 256 * 1024 } });
  const previous = new Uint8Array(64 * 1024).fill(97);
  await fs.writeFile("/file", previous);
  const failed = await rejection(fs.writeFile("/file", new Uint8Array(300 * 1024).fill(98)));
  expect(failed).toBeInstanceOf(VfsErrnoError);
  expect(await fs.readFile("/file")).toEqual(previous);
  // The failed write left no private staging file behind.
  const leftovers = (await fs.listFiles("/")).filter((path) => !/^\/(dev|proc)\//u.test(path));
  expect(leftovers).toEqual(["/file"]);
  expect(await fs.writeFile("/empty", new Uint8Array())).toBeUndefined();
  expect(await fs.readFile("/empty")).toEqual(new Uint8Array());
});

test("a replaced file keeps its mode", async () => {
  const { fs, fake } = inRealm();
  await fs.writeFile("/tool", "v1");
  await fake.request({ type: "writeFile", path: "/script", bytes: encode("a"), mode: 0o755 });
  await fs.writeFile("/script", "b");
  expect((await fs.stat("/script"))?.mode).toBe(0o755);
  expect((await fs.stat("/tool"))?.mode).toBe(0o644);
});

test("a host overwrite swaps contents in place and wakes watchers once", async () => {
  const fs = realWorker();
  await fs.writeFile("/doc", "v1");
  const before = await fs.lookup("/doc");
  const names: (string | null)[] = [];
  let wake: (() => void) | undefined;
  const watch = fs.watch("/", {
    recursive: true,
    onBatch: (batch) => {
      for (const event of batch.events) names.push(event.name);
      wake?.();
    },
  });
  cleanup.push(() => watch.close());
  // Each probe write is followed by its own event, so seeing it proves earlier events arrived.
  const settledThrough = async (probe: number) => {
    await fs.writeFile("/probe", new Uint8Array([probe]));
    while (!names.includes("probe")) {
      await new Promise<void>((resolve) => {
        wake = resolve;
        setTimeout(resolve, 20);
      });
    }
  };
  await settledThrough(0);
  names.length = 0;
  await fs.writeFile("/doc", "v2");
  await settledThrough(1);
  expect(names).toEqual(["doc", "probe"]);
  expect((await fs.lookup("/doc"))?.ino).toBe(before?.ino);
  expect(await fs.readText("/doc")).toBe("v2");
});

test("a host write through a dangling symlink creates its referent", async () => {
  const fs = realWorker();
  await fs.mkdirp("/dir");
  await fs.host.symlink("target", "/dir/link");
  await fs.writeFile("/dir/link", "made");
  expect(await fs.readText("/dir/target")).toBe("made");
  expect(await fs.lookup("/dir/link")).toMatchObject({ kind: "symlink" });
  await fs.host.symlink("/missing/target", "/broken");
  expect(await rejection(fs.writeFile("/broken", "x"))).toMatchObject({ errno: Errno.ENOENT });
});

test("writeFileDurable resolves only for a durable commit receipt", async () => {
  const { fs, engine } = inRealm();
  await fs.ready();
  await mountMemoryDisk(engine, "/disk");
  expect(await fs.writeFileDurable("/disk/file", "kept")).toEqual({
    path: "/disk/file",
    durable: true,
  });
  expect(await fs.readText("/disk/file")).toBe("kept");
  const volatile = await rejection(fs.writeFileDurable("/tmp/file", "lost on reload"));
  expect(volatile).toBeInstanceOf(DurableWriteError);
  // tmpfs cannot earn a receipt, so the refusal comes before any visible write.
  expect(await fs.readFile("/tmp/file")).toBeUndefined();
});

test("conditional remove keeps a replacement made after it read the bytes", async () => {
  const { fs, fake, engine } = inRealm();
  const marker = encode("marker");
  const replacement = encode("replacement");
  await fs.writeFile("/file", marker);
  const open = engine.openParentRootForPath.bind(engine);
  let raced = false;
  engine.openParentRootForPath = async (
    ...args: Parameters<VfsEngine["openParentRootForPath"]>
  ) => {
    const parent = await open(...args);
    if (raced) return parent;
    raced = true;
    const root = parent.parentRoot;
    const readFile: typeof root.readFile = async (...readArgs) => {
      const read = await root.readFile(...readArgs);
      await fake.request({ type: "writeFile", path: "/file", bytes: replacement });
      return read;
    };
    const parentRoot = new Proxy(root, {
      get: (target, key) => {
        if (key === "readFile") return readFile;
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return { ...parent, parentRoot };
  };
  expect(await fs.remove("/file", { ifContent: marker })).toBe(false);
  expect(await fs.readFile("/file")).toEqual(replacement);
});

test("dispose joins admitted host I/O before the kernel stops", async () => {
  const { fs, engine } = inRealm();
  await fs.writeFile("/slow", "data");
  const held = gate();
  const statPath = engine.statPath.bind(engine);
  engine.statPath = async (...args: Parameters<VfsEngine["statPath"]>) => {
    await held.promise;
    return statPath(...args);
  };
  const order: string[] = [];
  const pending = fs.stat("/slow").then((stat) => order.push(`stat:${stat?.kind}`));
  await Bun.sleep(10);
  const disposing = fs.dispose().then(() => order.push("disposed"));
  await Bun.sleep(20);
  expect(order).toEqual([]);
  // Sealed admission: no new host work starts once disposal began.
  expect(await rejection(fs.readFile("/slow"))).toMatchObject({ errno: 11 });
  held.open();
  await Promise.all([pending, disposing]);
  expect(order).toEqual(["stat:file", "disposed"]);
});

test("Runtime.dispose surfaces the kernel's final sync barrier failure", async () => {
  const Kernel = kernelWorkerClass();
  const fake = new Kernel();
  const runtime = runtimeWith(fake);
  await runtime.filesystem.ready();
  const engine = Reflect.get(fake.kernel, "engine") as VfsEngine;
  engine.syncAll = () => Promise.reject(new Error("final barrier failed"));
  const failure = await rejection(runtime.dispose());
  expect(String(failure)).toContain("final barrier failed");
  // The page guard is released: a new runtime can start.
  const next = runtimeWith(new Kernel());
  expect(next.disposed).toBe(false);
});

test("a kernel Worker crash fences every call, lane and watch", async () => {
  const { fs, fake, engine } = inRealm();
  await fs.ready();
  const identity = fs.createIdentity();
  const primary = fs.connect(identity);
  const thread = fs.connectSibling(identity);
  let lost = 0;
  fs.onOwnershipLost = () => lost++;
  const watch = fs.watch("/", {});
  engine.statPath = () => new Promise(() => {});
  const pending = rejection(fs.stat("/hang"));
  await Bun.sleep(10);
  fake.onerror?.({ message: "kernel crashed" } as ErrorEvent);
  expect(await pending).toBeInstanceOf(VfsOwnerLostError);
  expect(await rejection(fs.readFile("/later"))).toBeInstanceOf(VfsOwnerLostError);
  expect(fs.ownershipLost).toBe(true);
  expect(lost).toBe(1);
  expect(fs.state.status).toBe("failed");
  await watch.closed;
  for (const lane of [primary, thread, fs.rootIdentity]) {
    expect(Atomics.load(new Int32Array(lane.sab, 0, 64), WORD_STATE)).toBe(LaneState.OWNER_LOST);
  }
  fake.onerror?.({ message: "again" } as ErrorEvent);
  expect(lost).toBe(1);
  await fs.dispose();
});

/** A filesystem whose kernel Worker records its stop in `events`, next to the test's own. */
function stopRecordingRealm(events: string[]) {
  const Kernel = kernelWorkerClass({ onStop: () => events.push("kernel stopped") });
  const fake = new Kernel() as FakeWorker;
  const fs = new SharedFilesystem({ storage: "memory", worker: () => fake as unknown as Worker });
  cleanup.push(() => disposeAsOwner(fs));
  return { fs, fake };
}

function laneWords(lane: { readonly sab: SharedArrayBuffer }) {
  const ctrl = new Int32Array(lane.sab, 0, 64);
  return { epoch: Atomics.load(ctrl, WORD_OWNER_EPOCH), state: Atomics.load(ctrl, WORD_STATE) };
}

test("a kernel Worker crash wakes the owner's lane, then reports the stop once", async () => {
  const events: string[] = [];
  const { fs, fake } = stopRecordingRealm(events);
  await fs.ready();
  const lane = fs.openSpawnLane(() => events.push("owner told"));
  await until(() => laneCount(fake) === 1, "the authority lane's admission");
  fake.onerror?.({ message: "kernel crashed" } as ErrorEvent);
  // The epoch latch is cleared and the lane woken; the stop proof follows the real stop.
  expect(laneWords(lane)).toEqual({ epoch: 0, state: LaneState.OWNER_LOST });
  expect(events).toEqual(["kernel stopped", "owner told"]);
  fake.onerror?.({ message: "again" } as ErrorEvent);
  expect(events).toEqual(["kernel stopped", "owner told"]);
});

test("a lane opened after the kernel stopped is lost and told of the stop at once", async () => {
  const events: string[] = [];
  const { fs, fake } = stopRecordingRealm(events);
  await fs.ready();
  fake.onerror?.({ message: "kernel crashed" } as ErrorEvent);
  const lane = fs.openSpawnLane(() => events.push("owner told"));
  expect(events).toEqual(["kernel stopped", "owner told"]);
  expect(laneWords(lane)).toEqual({ epoch: 0, state: LaneState.OWNER_LOST });
  // A stopped kernel holds nothing under the lane: the owner's release alone retires it.
  expect(await authorityLane(fs).admission).toBe("refused");
  fs.releaseSpawnLane(lane.laneId);
  expect(authorityLaneCount(fs)).toBe(0);
});

test("a kernel lost while it admits the owner's lane still wakes it and reports the stop", async () => {
  const events: string[] = [];
  const { fs, fake } = stopRecordingRealm(events);
  await fs.ready();
  const lane = fs.openSpawnLane(() => events.push("owner told"));
  // The admission request is in flight; the loss lands before its reply.
  fake.onerror?.({ message: "kernel crashed" } as ErrorEvent);
  expect(laneWords(lane)).toEqual({ epoch: 0, state: LaneState.OWNER_LOST });
  await fs.fenceSpawnLane(lane.laneId);
  expect(events).toEqual(["kernel stopped", "owner told"]);
});

test("a refused lane admission wakes the lane as lost and reports the stop", async () => {
  const events: string[] = [];
  const { fs, fake } = stopRecordingRealm(events);
  await fs.ready();
  const taken = fs.openSpawnLane(() => events.push("first told"));
  await until(() => laneCount(fake) === 1, "the first lane's admission");
  // A second admission of the same lane id is refused; nothing ran under it.
  const supervisor = Reflect.get(fake.kernel, "supervisor") as LaneSupervisor;
  const next = new Int32Array(Reflect.get(fs, "allocator") as SharedArrayBuffer);
  Atomics.store(next, 0, taken.laneId);
  const refused = fs.openSpawnLane(() => events.push("second told"));
  await until(() => events.includes("second told"), "the refusal's stop report");
  expect(laneWords(refused)).toEqual({ epoch: 0, state: LaneState.OWNER_LOST });
  expect(supervisor.hasLane(taken.laneId)).toBe(true);
  expect(events).toEqual(["second told"]);
});

test("an ordinary guest lane attached after the owner's lane never takes its id", async () => {
  const { fs, fake } = inRealm();
  await fs.ready();
  const lane = fs.openSpawnLane(() => {});
  await until(() => laneCount(fake) === 1, "the authority lane's admission");
  const guest = fs.connect(fs.createIdentity());
  await until(() => laneCount(fake) === 2, "the guest lane's attach");
  expect(guest.laneId).not.toBe(lane.laneId);
  const supervisor = Reflect.get(fake.kernel, "supervisor") as LaneSupervisor;
  expect(supervisor.hasLane(lane.laneId)).toBe(true);
  expect(laneWords(lane).state).toBe(LaneState.IDLE);
});

test("the fence returns the owner's lane: the kernel forgets it and a late request goes unserved", async () => {
  const { fs, fake } = inRealm();
  await fs.ready();
  const lane = fs.openSpawnLane(() => {});
  await until(() => laneCount(fake) === 1, "the authority lane's admission");
  await fs.fenceSpawnLane(lane.laneId);
  expect(laneCount(fake)).toBe(0);
  expect(laneWords(lane).state).toBe(LaneState.OWNER_LOST);
  // The kernel let go; the lane retires once the owner is proven to have let go too.
  expect(authorityLaneCount(fs)).toBe(1);
  fs.releaseSpawnLane(lane.laneId);
  expect(authorityLaneCount(fs)).toBe(0);
});

/** A kernel Worker that answers only `init`, refusing it when the test says so. */
function refusingKernel() {
  const posted: KernelWorkerRequest[] = [];
  let terminated = false;
  const worker = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    onerror: null,
    addEventListener() {},
    terminate() {
      terminated = true;
    },
    postMessage(message: KernelWorkerRequest) {
      posted.push(message);
    },
  };
  const refuseInit = () => {
    const init = posted.find((message) => message.type === "init")!;
    worker.onmessage?.(
      new MessageEvent("message", { data: { id: init.id, ok: false, message: "refused" } }),
    );
  };
  return { worker, posted, refuseInit, terminated: () => terminated };
}

for (const when of ["outstanding", "after"] as const)
  test(`an owner lane admission sent ${when === "outstanding" ? "before" : "after"} a refused filesystem startup settles`, async () => {
    const kernel = refusingKernel();
    const fs = new SharedFilesystem({
      storage: "memory",
      worker: () => kernel.worker as unknown as Worker,
    });
    let told = 0;
    const open = () => fs.openSpawnLane(() => told++);
    const early = when === "outstanding" ? open() : undefined;
    kernel.refuseInit();
    await rejection(fs.ready());
    expect(kernel.terminated()).toBe(true);
    const lane = early ?? open();
    expect(told).toBe(1);
    // The admission settles as refused: the lane reads lost, and the fence and disposal finish.
    expect(await settlesWithin(fs.fenceSpawnLane(lane.laneId))).toBe(true);
    expect(laneWords(lane)).toEqual({ epoch: 0, state: LaneState.OWNER_LOST });
    fs.releaseSpawnLane(lane.laneId);
    expect(authorityLaneCount(fs)).toBe(0);
    expect(await settlesWithin(fs.dispose())).toBe(true);
    expect(told).toBe(1);
  });

/**
 * A ready filesystem charging its lanes to its own ledger; `charges` counts the lanes held, guest
 * lanes and the owner's authority lane (owner control memory) alike.
 */
async function ledgerRealm(embedderKernel = false) {
  const reservations = testReservations();
  const Kernel = kernelWorkerClass();
  const fake = new Kernel() as FakeWorker;
  const fs = new SharedFilesystem(
    { storage: "memory", worker: () => fake as unknown as Worker },
    undefined,
    reservations,
    embedderKernel,
  );
  cleanup.push(() => disposeAsOwner(fs));
  await fs.ready();
  const charges = () =>
    reservations
      .snapshot()
      .holders.filter((holder) => holder.label === "filesystem-root" || holder.label === "control")
      .length;
  return { fs, fake, charges };
}

/** The owner host's kernel hooks on `fs`, with native, uncharged owner buffers. */
function ledgerKernelHost(fs: Awaited<ReturnType<typeof ledgerRealm>>["fs"]) {
  return {
    kernel: {
      open: (stopped: () => void) => fs.openSpawnLane(stopped),
      fence: (laneId: number) => fs.fenceSpawnLane(laneId),
      release: (laneId: number) => fs.releaseSpawnLane(laneId),
    },
    allocate: (length: number) => new SharedArrayBuffer(length),
    allocateGrowable: (initial: number, maximum: number) =>
      new SharedArrayBuffer(initial, { maxByteLength: maximum }),
  };
}

/** A process-owner Worker that keeps nothing it is sent, so a fenced lane can be collected. */
function forgetfulOwnerWorker() {
  let onclose: ((event: Pick<Event, "isTrusted">) => void) | undefined;
  const worker = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    onerror: null as ((event: ErrorEvent) => void) | null,
    postMessage() {},
    // Bun proves a Worker's exit by its trusted close event.
    addEventListener(type: string, listener: (event: Pick<Event, "isTrusted">) => void) {
      if (type === "close") onclose = listener;
    },
    terminate() {
      onclose?.({ isTrusted: true });
    },
  };
  return worker;
}

for (const stop of ["dispose", "fault"] as const) {
  test(`an owner ${stop} returns its authority lane and charge, and the embedder keeps its filesystem`, async () => {
    const { fs, fake, charges } = await ledgerRealm();
    const worker = forgetfulOwnerWorker();
    let fenced: Promise<boolean> | undefined;
    const host = new ProcessOwnerHost({
      ...pipeFreeOwnerHost,
      worker: () => worker as unknown as Worker,
      ...ledgerKernelHost(fs),
      launch() {},
      fault: (_error, fence) => {
        fenced = fence;
      },
    });
    cleanup.push(() => host.dispose());
    const root = createWorkerProcessTransport({ capacity: 4 });
    root.data = { pipeRegistry: new PipePublicationRegistry().handle() };
    const identity = fs.createIdentity();
    const before = charges();
    // The first image starts the owner, which opens its authority lane.
    host.registerImage(host.registerRoot(root, identity), root, identity);
    expect(charges()).toBe(before + 1);
    await until(() => laneCount(fake) === 1, "the authority lane's admission");
    if (stop === "dispose") host.dispose();
    else worker.onerror?.({ message: "owner crashed" } as ErrorEvent);
    if (stop === "fault") await fenced;
    await until(() => laneCount(fake) === 0, "the kernel's release of the lane");
    expect((Reflect.get(fs, "authorityLanes") as Map<number, unknown>).size).toBe(0);
    for (let round = 0; round < 500 && charges() > before; round++) {
      Bun.gc(true);
      await Bun.sleep(5);
    }
    expect(charges()).toBe(before);
    // The root's identity stays charged; using it here keeps it reachable through the collection.
    expect(identity.laneId).toBeGreaterThan(0);
    // The owner's stop is not the filesystem's: the embedder still reads and writes.
    expect(fs.ownershipLost).toBe(false);
    await fs.writeFile("/after-owner", "kept");
    expect(await fs.readText("/after-owner")).toBe("kept");
  });
}

test("a refused owner lane admission keeps its charge until the owner drops its own view", async () => {
  const { fs, fake, charges } = await ledgerRealm();
  // An admitted lane's id is handed out again below, so the owner's admission is refused.
  const taken = fs.openSpawnLane(() => {});
  await until(() => laneCount(fake) === 1, "the first lane's admission");
  // A real owner service in this realm. Like a Worker, it gets its own wrapper of the lane, which
  // the ledger never sees, and the stop proof waits until the test delivers it.
  const worker = new InProcessOwnerWorker();
  const post = worker.postMessage.bind(worker);
  const stops: OwnerControlMessage[] = [];
  worker.postMessage = (message: OwnerControlMessage) => {
    if (message.type === "kernel-stopped") stops.push(message);
    else if (message.type === "kernel") post({ ...message, lane: structuredClone(message.lane) });
    else post(message);
  };
  const host = new ProcessOwnerHost({
    ...pipeFreeOwnerHost,
    worker: () => worker as unknown as Worker,
    ...ledgerKernelHost(fs),
    launch() {},
    fault() {},
  });
  cleanup.push(() => host.dispose());
  const root = createWorkerProcessTransport({ capacity: 4 });
  root.data = { pipeRegistry: new PipePublicationRegistry().handle() };
  const identity = fs.createIdentity();
  Atomics.store(new Int32Array(Reflect.get(fs, "allocator") as SharedArrayBuffer), 0, taken.laneId);
  const before = charges();
  host.registerImage(host.registerRoot(root, identity), root, identity);
  expect(charges()).toBe(before + 1);
  await until(() => stops.length === 1, "the refusal's stop proof");
  await until(() => Reflect.get(worker.service, "kernel") !== undefined, "the owner's lane");
  // The owner still holds the lane: the page keeps it, and its charge, through every collection.
  for (let round = 0; round < 50; round++) {
    Bun.gc(true);
    await Bun.sleep(5);
  }
  expect(charges()).toBe(before + 1);
  post(stops[0]!);
  await until(() => Reflect.get(worker.service, "kernelStopped") === true, "the stop proof");
  for (let round = 0; round < 500 && charges() > before; round++) {
    Bun.gc(true);
    await Bun.sleep(5);
  }
  expect(charges()).toBe(before);
  // The owner's lane reused the first lane's id, so the page tracked only the owner's: now none.
  expect((Reflect.get(fs, "authorityLanes") as Map<number, unknown>).size).toBe(0);
  // Still running: the refusal is not an owner fault.
  expect(host.failed).toBeUndefined();
  // Both stay reachable through the collection: the admitted lane and the root's identity.
  expect(taken.laneId).toBeGreaterThan(0);
  expect(identity.laneId).toBeGreaterThan(0);
});

/** A real owner service behind a recording page port; `sent` lists what the page posted it. */
function recordedOwner(host: ConstructorParameters<typeof ProcessOwnerHost>[0]["kernel"]) {
  const worker = new InProcessOwnerWorker();
  const post = worker.postMessage.bind(worker);
  const sent: string[] = [];
  worker.postMessage = (message: OwnerControlMessage) => {
    sent.push(message.type);
    // A Worker gets its own wrapper of the lane, which the page's ledger never sees.
    if (message.type === "kernel") post({ ...message, lane: structuredClone(message.lane) });
    else post(message);
  };
  const owner = new ProcessOwnerHost({
    ...pipeFreeOwnerHost,
    worker: () => worker as unknown as Worker,
    kernel: host,
    allocate: (length) => new SharedArrayBuffer(length),
    allocateGrowable: (initial, maximum) =>
      new SharedArrayBuffer(initial, { maxByteLength: maximum }),
    launch() {},
    fault() {},
  });
  return { worker, owner, sent };
}

function startOwner(fs: SharedFilesystem, owner: ProcessOwnerHost) {
  const root = createWorkerProcessTransport({ capacity: 4 });
  root.data = { pipeRegistry: new PipePublicationRegistry().handle() };
  const identity = fs.createIdentity();
  owner.registerImage(owner.registerRoot(root, identity), root, identity);
  return identity;
}

/** The one authority lane `fs` tracks. */
function authorityLane(fs: SharedFilesystem) {
  const lanes = Reflect.get(fs, "authorityLanes") as Map<number, { admission: Promise<string> }>;
  expect(lanes.size).toBe(1);
  return Array.from(lanes.values())[0]!;
}

/** The kernel fails its first `terminate`: it, and every record it holds, lives on. */
function kernelStopFailsOnce(fake: FakeWorker) {
  const terminate = fake.terminate.bind(fake);
  let failures = 1;
  fake.terminate = () => {
    if (failures-- > 0) throw new Error("terminate failed");
    terminate();
  };
}

/** The kernel serves `type` but its reply never reaches the page. */
function dropReplies(fake: FakeWorker, type: KernelWorkerRequest["type"]) {
  const deliver = fake.deliver.bind(fake);
  const dropped = new Set<number>();
  const post = fake.postMessage.bind(fake);
  fake.postMessage = (message: KernelWorkerRequest) => {
    if (message.type === type) dropped.add(message.id);
    post(message);
  };
  fake.deliver = (data) => {
    const id = (data as { id?: number }).id ?? 0;
    if (!dropped.has(id)) deliver(data);
  };
  return dropped;
}

/** The kernel never receives `type`: the request is held for good. */
function holdRequests(fake: FakeWorker, type: KernelWorkerRequest["type"]) {
  const held: KernelWorkerRequest[] = [];
  const post = fake.postMessage.bind(fake);
  fake.postMessage = (message: KernelWorkerRequest) => {
    if (message.type === type) held.push(message);
    else post(message);
  };
  return held;
}

test("an admission reply lost before the owner stops retires the lane once the kernel stops", async () => {
  const { fs, fake, charges } = await ledgerRealm();
  dropReplies(fake, "attachAuthorityLane");
  kernelStopFailsOnce(fake);
  const { owner, sent } = recordedOwner({
    open: (stopped) => fs.openSpawnLane(stopped),
    fence: (laneId) => fs.fenceSpawnLane(laneId),
    release: (laneId) => fs.releaseSpawnLane(laneId),
  });
  cleanup.push(() => owner.dispose());
  const identity = startOwner(fs, owner);
  // The root identity's lane stays charged; only the authority lane comes and goes.
  const before = charges() - 1;
  await until(() => laneCount(fake) === 1, "the kernel's admission of the owner's lane");
  fake.onerror?.({ message: "kernel crashed" } as ErrorEvent);
  const admission = await authorityLane(fs).admission;
  // No stop proof: the owner's held exits and rollbacks keep waiting for a real stop.
  expect(sent).not.toContain("kernel-stopped");
  expect(admission).toBe("lost");
  // The owner let go first; nothing proves the kernel did: the lane and its charge stay.
  owner.dispose();
  await Promise.resolve();
  authorityLane(fs);
  expect(charges()).toBe(before + 1);
  // The kernel's stop is the other half: the lane retires and its charge returns.
  await fs.dispose().catch(() => {});
  expect(authorityLaneCount(fs)).toBe(0);
  expect(charges()).toBe(before);
  expect(fs.stopped).toBe(true);
  expect(identity.laneId).toBeGreaterThan(0);
});

test("a fence reply lost after admission keeps the lane until the kernel Worker stops", async () => {
  const { fs, fake, charges } = await ledgerRealm();
  const fences = holdRequests(fake, "fenceSpawnLane");
  kernelStopFailsOnce(fake);
  const { owner } = recordedOwner({
    open: (stopped) => fs.openSpawnLane(stopped),
    fence: (laneId) => fs.fenceSpawnLane(laneId),
    release: (laneId) => fs.releaseSpawnLane(laneId),
  });
  cleanup.push(() => owner.dispose());
  const identity = startOwner(fs, owner);
  const before = charges() - 1;
  expect(await authorityLane(fs).admission).toBe("admitted");
  // The owner stopped and the fence went out, but its acknowledgement never comes back.
  owner.dispose();
  await until(() => fences.length === 1, "the fence request");
  // The kernel is lost to the page, but its stop fails: it still holds the lane.
  fake.onerror?.({ message: "kernel crashed" } as ErrorEvent);
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
  expect(laneCount(fake)).toBe(1);
  authorityLane(fs);
  expect(charges()).toBe(before + 1);
  expect(fs.stopped).toBe(false);
  await fs.dispose().catch(() => {});
  expect(authorityLaneCount(fs)).toBe(0);
  expect(charges()).toBe(before);
  expect(fs.stopped).toBe(true);
  expect(identity.laneId).toBeGreaterThan(0);
});

test("a refusal that arrives before the host is lost still reads as refused", async () => {
  const { fs, fake } = await ledgerRealm();
  kernelStopFailsOnce(fake);
  const taken = fs.openSpawnLane(() => {});
  await until(() => laneCount(fake) === 1, "the first lane's admission");
  Atomics.store(new Int32Array(Reflect.get(fs, "allocator") as SharedArrayBuffer), 0, taken.laneId);
  // The host is lost right after the refusal arrives, before its continuation runs.
  const deliver = fake.deliver.bind(fake);
  fake.deliver = (data) => {
    deliver(data);
    if ((data as { ok?: boolean }).ok === false)
      queueMicrotask(() => fake.onerror?.({ message: "kernel crashed" } as ErrorEvent));
  };
  let told = 0;
  fs.openSpawnLane(() => told++);
  const lanes = Reflect.get(fs, "authorityLanes") as Map<number, { admission: Promise<string> }>;
  const refused = lanes.get(taken.laneId)!;
  expect(await refused.admission).toBe("refused");
  // The kernel did not stop, but its refusal proves it holds nothing under the lane.
  expect(told).toBe(1);
});

for (const first of ["dispose", "fault"] as const)
  test(`an owner terminate that throws in ${first} is retried, and the stop then retires its lane`, async () => {
    const { fs, fake, charges } = await ledgerRealm();
    const { worker, owner } = recordedOwner({
      open: (stopped) => fs.openSpawnLane(stopped),
      fence: (laneId) => fs.fenceSpawnLane(laneId),
      release: (laneId) => fs.releaseSpawnLane(laneId),
    });
    const identity = startOwner(fs, owner);
    const before = charges() - 1;
    expect(await authorityLane(fs).admission).toBe("admitted");
    const terminate = worker.terminate.bind(worker);
    let attempts = 0;
    worker.terminate = () => {
      if (attempts++ === 0) throw new Error("terminate failed");
      terminate();
    };
    if (first === "dispose") owner.dispose();
    else owner.terminate();
    // The kernel sealed the lane, but the owner may still map it: it stays, with its charge.
    await until(() => laneCount(fake) === 0, "the kernel's fence");
    await authorityLane(fs).admission;
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    authorityLane(fs);
    expect(charges()).toBe(before + 1);
    expect(owner.stopFailure).toMatchObject({ error: { message: "terminate failed" } });
    owner.retryStop();
    expect(attempts).toBe(2);
    expect(owner.stopFailure).toBeUndefined();
    await until(() => authorityLaneCount(fs) === 0, "the lane's retirement");
    expect(charges()).toBe(before);
    await fs.dispose();
    expect(fs.stopped).toBe(true);
    expect(identity.laneId).toBeGreaterThan(0);
  });

test("a process owner whose stop throws keeps its lane charged past disposal until its exit is proven", async () => {
  const { fs, charges } = await ledgerRealm();
  const { worker, owner } = recordedOwner({
    open: (stopped) => fs.openSpawnLane(stopped),
    fence: (laneId) => fs.fenceSpawnLane(laneId),
    release: (laneId) => fs.releaseSpawnLane(laneId),
  });
  cleanup.push(() => owner.dispose());
  const identity = startOwner(fs, owner);
  const before = charges() - 1;
  expect(await authorityLane(fs).admission).toBe("admitted");
  const terminate = worker.terminate.bind(worker);
  worker.terminate = () => {
    throw new Error("terminate failed");
  };
  // The failure is kept for the broker's retry, and the stop stays unproven meanwhile.
  owner.dispose();
  await fs.dispose();
  // The kernel's exit is proven, but the owner may still map its lane: it stays, with its charge.
  expect(fs.stopped).toBe(true);
  authorityLane(fs);
  expect(charges()).toBe(before + 1);
  // A retried stop whose exit is proven ends the owner's half, after the filesystem's disposal.
  worker.terminate = terminate;
  owner.retryStop();
  await until(() => authorityLaneCount(fs) === 0, "the lane's retirement");
  expect(charges()).toBe(before);
  expect(identity.laneId).toBeGreaterThan(0);
});

const OPFS_LOST_PROBE = `
const { OpfsExtentDisk } = await import(process.argv[1]);
const settle = (promise) => promise.then(() => "resolved", (error) => error.errno);
const { port1, port2 } = new MessageChannel();
port2.onmessage = (event) => {
  if (event.data.kind === "open") port2.postMessage({ id: event.data.id, ok: true });
};
const disk = await OpfsExtentDisk.open({ port: port1, dirName: "lost", incarnation: 1 });
const pending = settle(disk.read({ extent: 0, block: 0 }, new Uint8Array(4096)));
port1.dispatchEvent(new MessageEvent("messageerror"));
const results = [await pending];
results.push(await settle(disk.read({ extent: 0, block: 0 }, new Uint8Array(4096))));
results.push(await settle(disk.close()));
port2.close();
console.log(JSON.stringify(results));
`;

test("a lost OPFS I/O worker rejects pending and later disk requests", async () => {
  const module = fileURLToPath(new URL("../vfs/diskfs/opfs-disk.ts", import.meta.url));
  const probe = Bun.spawn([process.execPath, "-e", OPFS_LOST_PROBE, module], {
    stdout: "pipe",
    stderr: "inherit",
  });
  const output = await new Response(probe.stdout).text();
  expect(await probe.exited).toBe(0);
  expect(JSON.parse(output)).toEqual([Errno.EIO, Errno.EIO, Errno.EIO]);
});

test("the kernel init message carries no dead machineId", async () => {
  let config: KernelWorkerInitConfig | undefined;
  const recorder = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    onerror: null,
    addEventListener() {},
    terminate() {},
    postMessage(message: KernelWorkerRequest) {
      if (message.type === "init") config = message.config;
      queueMicrotask(() =>
        recorder.onmessage?.(
          new MessageEvent("message", { data: { id: message.id, ok: false, message: "recorded" } }),
        ),
      );
    },
  };
  const fs = new SharedFilesystem({
    storage: "indexeddb",
    worker: () => recorder as unknown as Worker,
  });
  await rejection(fs.ready());
  await fs.dispose();
  expect(config).toBeDefined();
  expect("machineId" in config!).toBe(false);
  // A persistent root still gets a volatile, sticky /tmp.
  expect(config!.mounts[0]).toMatchObject({ at: "/", type: "diskfs", backend: "indexeddb" });
  expect(config!.mounts.find((mount) => mount.at === "/tmp")).toEqual({
    at: "/tmp",
    type: "tmpfs",
    rootMode: 0o1777,
    createMountPoint: true,
  });
});

test("lane buffers are reserved in the runtime's shared-memory ledger", async () => {
  const Kernel = kernelWorkerClass();
  const runtime = runtimeWith(new Kernel());
  const lanes = () =>
    runtime.sharedMemory.snapshot().holders.filter((holder) => holder.label === "filesystem-root")
      .length;
  const before = lanes();
  expect(before).toBeGreaterThanOrEqual(1);
  runtime.filesystem.createIdentity();
  expect(lanes()).toBe(before + 1);
  expect(
    runtime.sharedMemory.snapshot().holders.find((holder) => holder.label === "filesystem-root"),
  ).toMatchObject({ declaredBytes: 68 * 1024 });
});

test("thread churn retains no sibling lanes or kernel lane registrations", async () => {
  const { fs, fake } = inRealm();
  await fs.ready();
  const identity = fs.createIdentity();
  fs.connect(identity);
  for (let i = 0; i < 24; i++) {
    const thread = fs.connectSibling(identity);
    await fs.drain();
    fs.detachSibling({ ...thread });
  }
  await fs.drain();
  expect((Reflect.get(fs, "siblingLanes") as Map<number, unknown>).size).toBe(0);
  expect(laneCount(fake)).toBe(1);
  // A process exit alone (no explicit detach) releases its lane registration.
  const other = fs.createIdentity();
  fs.connect(other);
  fs.connectSibling(other);
  await fs.drain();
  expect(laneCount(fake)).toBe(3);
  fs.reap(other);
  await fs.drain();
  expect(laneCount(fake)).toBe(1);
  await fs.quiesce(identity);
  expect(laneCount(fake)).toBe(0);
});

async function boundedFilesystemFixture() {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(64 * 1024 ** 2),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  });
  const ledger = new SharedMemoryLedger(platform);
  const reservations = ledger.openRuntime(platform);
  const Kernel = kernelWorkerClass();
  const fake = new Kernel() as FakeWorker;
  const fs = new SharedFilesystem(
    { storage: "memory", worker: () => fake as unknown as Worker },
    undefined,
    reservations,
  );
  cleanup.push(async () => {
    await fs.dispose();
    reservations.dispose();
  });
  await fs.ready();
  const rootLanes = () =>
    reservations.snapshot().holders.filter((holder) => holder.label === "filesystem-root").length;
  return { platform, reservations, Kernel, fake, fs, rootLanes };
}

test("detached sibling lanes unpin after kernel detach so thread churn returns receipts while the pid lives", async () => {
  const { platform, Kernel, fs, rootLanes } = await boundedFilesystemFixture();
  const chargedLanes = Reflect.get(fs, "chargedLanes") as Map<
    number,
    { readonly lanes: Map<number, unknown> }
  >;

  const churnOnce = (identity: ReturnType<SharedFilesystem["createPrivateIdentity"]>) => {
    const thread = fs.connectSibling(identity);
    const ref = new WeakRef(thread.sab);
    thread.port.close();
    fs.detachSibling({ ...thread });
    return ref;
  };

  // Private PID: detached siblings unpin once the kernel detach settles and return receipts under GC.
  const privateId = fs.createPrivateIdentity();
  const privatePrimary = fs.connect(privateId);
  cleanup.push(() => privatePrimary.port.close());
  const privateBaseline = rootLanes();
  const privateRefs: WeakRef<SharedArrayBuffer>[] = [];
  for (let i = 0; i < 16; i++) privateRefs.push(churnOnce(privateId));
  await fs.drain();
  expect(
    await collectGarbage(
      () =>
        privateRefs.every((ref) => ref.deref() === undefined) && rootLanes() === privateBaseline,
    ),
  ).toBe(true);
  // A subsequent thread prunes already-collected detached entries from the live PID's map.
  const pruneRef = churnOnce(privateId);
  await fs.drain();
  expect(
    await collectGarbage(() => pruneRef.deref() === undefined && rootLanes() === privateBaseline),
  ).toBe(true);
  const afterPruneRef = churnOnce(privateId);
  expect(chargedLanes.get(privateId.contextKey)?.lanes.size).toBe(2);
  await fs.drain();
  expect(
    await collectGarbage(
      () => afterPruneRef.deref() === undefined && rootLanes() === privateBaseline,
    ),
  ).toBe(true);

  // Exposed PID: detached siblings drop from chargedLanes immediately on detach and collect while PID lives.
  const exposedId = fs.createPrivateIdentity();
  const exposedPrimary = fs.connect(exposedId);
  cleanup.push(() => exposedPrimary.port.close());
  fs.exposeProcess(exposedId.contextKey);
  const exposedBaseline = rootLanes();
  const exposedRefs: WeakRef<SharedArrayBuffer>[] = [];
  for (let i = 0; i < 16; i++) exposedRefs.push(churnOnce(exposedId));
  await fs.drain();
  expect(chargedLanes.get(exposedId.contextKey)?.lanes.size).toBe(1);
  expect(
    await collectGarbage(
      () =>
        exposedRefs.every((ref) => ref.deref() === undefined) && rootLanes() === exposedBaseline,
    ),
  ).toBe(true);

  // Detach in flight: a sibling stays pinned until the kernel confirms detach, then collects.
  const detachGate = Promise.withResolvers<void>();
  const detachGuestLane = fs.host.detachGuestLane.bind(fs.host);
  let gatedLaneId: number | undefined;
  fs.host.detachGuestLane = (laneId) => {
    const pending = detachGuestLane(laneId);
    if (gatedLaneId === undefined) {
      gatedLaneId = laneId;
      return detachGate.promise.then(() => pending);
    }
    return pending;
  };
  const pendingRef = churnOnce(privateId);
  await collectGarbage();
  expect(pendingRef.deref()).toBeDefined();
  expect(rootLanes()).toBe(exposedBaseline + 1);
  detachGate.resolve();
  await fs.drain();
  expect(
    await collectGarbage(() => pendingRef.deref() === undefined && rootLanes() === exposedBaseline),
  ).toBe(true);

  // Withheld finalization: detached private siblings still refund on PID release after detach.
  const withheldLedger = new SharedMemoryLedger(platform, undefined, () => ({ register() {} }));
  const withheldReservations = withheldLedger.openRuntime(platform);
  const withheldFake = new Kernel() as FakeWorker;
  const withheldFs = new SharedFilesystem(
    { storage: "memory", worker: () => withheldFake as unknown as Worker },
    undefined,
    withheldReservations,
  );
  cleanup.push(async () => {
    await withheldFs.dispose();
    withheldReservations.dispose();
  });
  await withheldFs.ready();
  const withheldLanes = () =>
    withheldReservations.snapshot().holders.filter((holder) => holder.label === "filesystem-root")
      .length;
  const withheldBase = withheldLanes();
  const withheldId = withheldFs.createPrivateIdentity();
  const withheldPrimary = withheldFs.connect(withheldId);
  const withheldSibling = withheldFs.connectSibling(withheldId);
  withheldSibling.port.close();
  withheldFs.detachSibling({ ...withheldSibling });
  await withheldFs.drain();
  // Still charged before PID release because finalization is withheld and the process is live.
  expect(withheldLanes()).toBe(withheldBase + 2);
  withheldPrimary.port.close();
  await withheldFs.reapProcess(withheldId);
  withheldFs.releaseLanes(withheldId, true);
  expect(withheldLanes()).toBe(withheldBase);
});

test("a refused ordinary or sibling lane attach rolls back kernel registration before unpinning", async () => {
  const { fake, fs, rootLanes } = await boundedFilesystemFixture();
  const supervisor = Reflect.get(fake.kernel, "supervisor") as LaneSupervisor;
  const chargedLanes = Reflect.get(fs, "chargedLanes") as Map<
    number,
    { readonly lanes: Map<number, { pinned: SharedArrayBuffer | undefined }> }
  >;
  const lanesMap = Reflect.get(fs, "lanes") as Map<number, unknown>;

  // Intercept attachGuestLane so we can gate kernel execution and observe reply delivery before page catch.
  const hooks = hookKernelRequests(fake.kernel);
  let gate: PromiseWithResolvers<void> | undefined;
  hooks.onRequest = (req) => {
    if (req.type !== "attachLane" || !gate) return;
    const held = gate.promise;
    gate = undefined;
    return held;
  };
  let onReplyRejection: ((error: unknown) => void) | undefined;
  let lastAttach: Promise<void> | undefined;
  const attachGuestLane = fs.host.attachGuestLane.bind(fs.host);
  fs.host.attachGuestLane = (...args) => {
    const pending = attachGuestLane(...args).then(
      () => {},
      (error: unknown) => {
        const inspect = onReplyRejection;
        onReplyRejection = undefined;
        inspect?.(error);
        throw error;
      },
    );
    lastAttach = pending;
    return pending;
  };

  // Case 1: connectSibling() races with kernel exitProcess (processTable.ensureProcess throws EBADF after registerExternalLane).
  const retiredParent = fs.createPrivateIdentity();
  const retiredConn = fs.connect(retiredParent);
  cleanup.push(() => retiredConn.port.close());
  await lastAttach;
  const baseline = rootLanes();

  const siblingGate = Promise.withResolvers<void>();
  gate = siblingGate;
  let siblingLaneId = -1;
  const siblingRef = (() => {
    const conn = fs.connectSibling(retiredParent);
    siblingLaneId = conn.laneId;
    conn.port.close();
    return new WeakRef(conn.sab);
  })();
  // Process exits in the kernel while the sibling attachLane request is still in flight.
  await fake.request({ type: "exitProcess", context: retiredParent.contextKey });
  // Real accounting pin holds the sibling lane before the refusal arrives.
  expect(chargedLanes.get(retiredParent.contextKey)?.lanes.get(siblingLaneId)?.pinned).toBe(
    siblingRef.deref(),
  );
  expect(siblingRef.deref()).toBeDefined();

  let siblingReplyObserved = false;
  let siblingMappedAtReply: boolean | undefined;
  let siblingPinnedAtReply = false;
  let siblingErr: unknown;
  onReplyRejection = (err) => {
    siblingReplyObserved = true;
    siblingErr = err;
    // At reply delivery, the kernel has already rolled back supervisor registration while the page still holds its pin.
    siblingMappedAtReply = supervisor.hasLane(siblingLaneId);
    siblingPinnedAtReply =
      chargedLanes.get(retiredParent.contextKey)?.lanes.get(siblingLaneId)?.pinned ===
      siblingRef.deref();
  };
  siblingGate.resolve();
  await lastAttach?.catch(() => {});
  expect(siblingReplyObserved).toBe(true);
  expect(siblingErr).toBeInstanceOf(VfsErrnoError);
  expect((siblingErr as VfsErrnoError).errno).toBe(Errno.EBADF);
  expect(siblingMappedAtReply).toBe(false);
  expect(siblingPinnedAtReply).toBe(true);
  await Promise.resolve();
  await Promise.resolve();
  expect(
    chargedLanes.get(retiredParent.contextKey)?.lanes.get(siblingLaneId)?.pinned,
  ).toBeUndefined();
  // Kernel refusal drops the page pin so the wrapper collects, while keeping the guest hold
  // until the sibling or process proves exit.
  expect(await collectGarbage(() => siblingRef.deref() === undefined)).toBe(true);
  expect(rootLanes()).toBe(baseline + 1);
  await fs.reapProcess(retiredParent);
  fs.releaseLanes(retiredParent, true);
  await Promise.resolve();
  expect(rootLanes()).toBe(baseline - 1);

  // Case 2: connect() whose attachLane fails in dispatcher.attachLane also rolls back supervisor registration and unpins.
  const directBaseline = rootLanes();
  const directGate = Promise.withResolvers<void>();
  gate = directGate;
  let directLaneId = -1;
  let directPid = -1;
  const directRef = (() => {
    const identity = fs.createPrivateIdentity();
    directLaneId = identity.laneId;
    directPid = identity.contextKey;
    const conn = fs.connect(identity);
    conn.port.close();
    return new WeakRef(identity.sab);
  })();
  // Force dispatcher.attachLaneSettled to throw ESRCH after registerExternalLane has registered directLaneId.
  const dispatcher = Reflect.get(fake.kernel, "dispatcher") as VfsKernelDispatcher;
  const origAttach = dispatcher.attachLaneSettled.bind(dispatcher);
  dispatcher.attachLaneSettled = (...args) => {
    dispatcher.attachLaneSettled = origAttach;
    if (args[0].laneId === directLaneId) throw new VfsErrnoError(Errno.ESRCH, "retired process");
    return origAttach(...args);
  };
  expect(chargedLanes.get(directPid)?.lanes.get(directLaneId)?.pinned).toBe(directRef.deref());
  expect(directRef.deref()).toBeDefined();

  let directReplyObserved = false;
  let directMappedAtReply: boolean | undefined;
  let directPinnedAtReply = false;
  let directErr: unknown;
  onReplyRejection = (err) => {
    directReplyObserved = true;
    directErr = err;
    directMappedAtReply = supervisor.hasLane(directLaneId);
    directPinnedAtReply =
      chargedLanes.get(directPid)?.lanes.get(directLaneId)?.pinned === directRef.deref();
  };
  directGate.resolve();
  await lastAttach?.catch(() => {});
  expect(directReplyObserved).toBe(true);
  expect(directErr).toBeInstanceOf(VfsErrnoError);
  expect((directErr as VfsErrnoError).errno).toBe(Errno.ESRCH);
  expect(directMappedAtReply).toBe(false);
  expect(directPinnedAtReply).toBe(true);
  await Promise.resolve();
  await Promise.resolve();
  expect(lanesMap.has(directLaneId)).toBe(false);
  expect(chargedLanes.get(directPid)?.lanes.get(directLaneId)?.pinned).toBeUndefined();
  expect(await collectGarbage(() => directRef.deref() === undefined)).toBe(true);
  expect(rootLanes()).toBe(directBaseline + 1);
  // Guest exit proof then returns the refused attach's lane charge.
  await fs.reapProcess({
    pid: directPid,
    laneId: directLaneId,
    sab: new SharedArrayBuffer(fs.rootIdentity.sab.byteLength),
    sections: new SharedArrayBuffer(4),
    revocations: [],
  } as unknown as Parameters<SharedFilesystem["reapProcess"]>[0]);
  fs.releaseLanes({ contextKey: directPid }, true);
  await Promise.resolve();
  expect(rootLanes()).toBe(directBaseline);
});

test("reconnecting a lane supersedes a failing earlier attach without revoking or unpinning", async () => {
  const { fake, fs } = await boundedFilesystemFixture();
  const supervisor = Reflect.get(fake.kernel, "supervisor") as LaneSupervisor;
  const chargedLanes = Reflect.get(fs, "chargedLanes") as Map<
    number,
    { readonly lanes: Map<number, { pinned: SharedArrayBuffer | undefined }> }
  >;
  const lanesMap = Reflect.get(fs, "lanes") as Map<number, unknown>;

  const identity = fs.createPrivateIdentity();
  const firstReject = Promise.withResolvers<void>();
  const attachGuestLane = fs.host.attachGuestLane.bind(fs.host);
  let calls = 0;
  let secondAttach: Promise<void> | undefined;
  fs.host.attachGuestLane = (...args) => {
    calls++;
    if (calls === 1) {
      args[3].close();
      return firstReject.promise;
    }
    secondAttach = attachGuestLane(...args);
    return secondAttach;
  };

  // First connect's attach RPC is still pending when a second connect replaces it.
  const first = fs.connect(identity);
  first.port.close();
  const replacement = fs.connect(identity);
  cleanup.push(() => replacement.port.close());
  await secondAttach;

  // Now the superseded first attach fails: its catch must leave the newer attachment intact.
  firstReject.reject(new VfsErrnoError(Errno.EIO, "superseded attach"));
  await Promise.resolve();
  await Promise.resolve();
  await fs.drain();

  const ctrl = new Int32Array(identity.sab, 0, 64);
  expect(supervisor.hasLane(identity.laneId)).toBe(true);
  expect(lanesMap.get(identity.laneId)).toBe(identity);
  expect(chargedLanes.get(identity.contextKey)?.lanes.get(identity.laneId)?.pinned).toBe(
    identity.sab,
  );
  expect(isVfsIdentityRevoked(identity)).toBe(false);
  expect(Atomics.load(ctrl, WORD_STATE)).toBe(LaneState.IDLE);

  const guest = new VfsGuestClient({
    laneId: replacement.laneId,
    sab: replacement.sab,
    doorbellPort: replacement.port,
    ownerEpoch: replacement.ownerEpoch,
    caller: replacement.caller,
    attachGeneration: replacement.attachGeneration,
  });
  await guest.mkdir("/after-reconnect");
  expect(await fs.stat("/after-reconnect")).toMatchObject({ kind: "dir" });
});

async function socketFixture() {
  const engine = new VfsEngine();
  await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o777 }) });
  const root = await engine.openRoot("/");
  await root.mkdir("scope");
  const scope = await root.stat("scope");
  const mountId = engine.listMounts()[0]!.id;
  const directory = { kind: "vfs", file: { mountId, inode: scope.ino } };
  const processTable = {
    getProcess: () => ({ fds: { heldEntries: () => [{ ofd: { resource: directory } }] } }),
  };
  const registry = new SocketScopeRegistry(engine, processTable as unknown as KernelProcessTable);
  return { engine, root, registry };
}

const caller = { uid: 0, gid: 0, groups: [], contextKey: 7, umask: 0 };

test("a socket scope stays bound to the authenticated directory across a rename", async () => {
  const { engine, root, registry } = await socketFixture();
  const { handle } = await registry.openDirHandle("/scope");
  // Any path re-walk during admission sees the directory renamed and a decoy in its place.
  const openRoot = engine.openRoot.bind(engine);
  let swapped = false;
  engine.openRoot = async (...args: Parameters<VfsEngine["openRoot"]>) => {
    if (!swapped) {
      swapped = true;
      await root.rename("scope", "moved");
      await root.mkdir("scope");
    }
    return openRoot(...args);
  };
  const { scopeId } = await registry.openScope(7, handle, caller);
  const bound = await registry.bind(scopeId, "/listener");
  expect(bound).toMatchObject({ name: "listener" });
  engine.openRoot = openRoot;
  if (!swapped) {
    await root.rename("scope", "moved");
    await root.mkdir("scope");
  }
  expect((await root.stat("moved/listener", { follow: false })).kind).toBe("socket");
  expect(await rejection(root.stat("scope/listener"))).toMatchObject({ errno: Errno.ENOENT });
  await registry.closeAll();
  await root.close();
});

test("socket unlink keeps a replacement created after its identity check", async () => {
  const { engine, root, registry } = await socketFixture();
  const { handle } = await registry.openDirHandle("/scope");
  const { scopeId } = await registry.openScope(7, handle, caller);
  const bound = await registry.bind(scopeId, "/listener");
  if ("error" in bound) throw new Error(`bind failed: ${bound.error}`);
  const parent = await engine.openRoot("/scope");
  const racing = new Proxy(parent, {
    get: (target, key) => {
      if (key === "stat") {
        return async (...args: Parameters<typeof target.stat>) => {
          const observed = await target.stat(...args);
          await target.unlink("listener");
          await engine.createSocketNode(encode("/scope/listener"));
          return observed;
        };
      }
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  expect(await unlinkSocketEntry(racing, encode("listener"), BigInt(bound.binding.ino))).toBe(
    false,
  );
  const survivor = await root.stat("scope/listener", { follow: false });
  expect(survivor.kind).toBe("socket");
  expect(Number(survivor.ino)).not.toBe(bound.binding.ino);
  await parent.close();
  await registry.closeAll();
  await root.close();
});

async function stageText(root: RootedFilesystem, text: string) {
  const stage = await root.stageFile();
  await stage.write(encode(text));
  await stage.finish();
  return stage;
}

test("runtime.filesystem.root serves Spec §12 roots from the kernel Worker", async () => {
  const Kernel = kernelWorkerClass();
  const runtime = runtimeWith(new Kernel());
  const root = await runtime.filesystem.root("/");
  await root.mkdir("dir");
  const first = await root.replaceFile("dir/file", await stageText(root, "one"), {
    operation: "op-1",
    durability: "visible",
  });
  expect(first.durability).toBe("visible");
  const second = await root.replaceFile("dir/file", await stageText(root, "two"), {
    operation: "op-2",
    durability: "visible",
    ifVersion: first.version,
  });
  const stale = await rejection(
    root.replaceFile("dir/file", await stageText(root, "three"), {
      operation: "op-3",
      durability: "visible",
      ifVersion: first.version,
    }),
  );
  expect(stale).toBeInstanceOf(VfsErrnoError);
  const read = await root.readFile("dir/file");
  expect(new TextDecoder().decode(read.bytes)).toBe("two");
  expect(read.version.file).toBe(second.version.file);
  const names: string[] = [];
  for await (const page of root.readdir("dir")) {
    for (const entry of page) names.push(new TextDecoder().decode(entry.name));
  }
  expect(names).toEqual(["file"]);
  const file = await root.open("dir/file", { access: "read" });
  const into = new Uint8Array(3);
  expect(await file.read(into, { offset: 0n })).toBe(3);
  expect(new TextDecoder().decode(into)).toBe("two");
  await file.close();
  expect(await rejection(file.stat())).toMatchObject({ errno: Errno.EBADF });
  expect((await runtime.filesystem.sync()).length).toBeGreaterThan(0);
  await root.close();
});

test("durable publication returns a durable receipt and reconciles", async () => {
  const Kernel = kernelWorkerClass();
  const fake = new Kernel();
  const runtime = runtimeWith(fake);
  await runtime.filesystem.ready();
  await mountMemoryDisk(Reflect.get(fake.kernel, "engine") as VfsEngine, "/disk");
  const disk = await runtime.filesystem.root("/disk");
  const published = await disk.replaceFile("saved", await stageText(disk, "kept"), {
    operation: "op-durable",
    durability: "durable",
  });
  expect(published.receipt.kind).toBe("durable");
  expect(published.receipt.operation).toBe("op-durable");
  expect(await runtime.filesystem.reconcile(disk.volume, "op-durable")).toMatchObject({
    status: "committed",
  });
  const tmp = await runtime.filesystem.root("/tmp");
  const refused = await rejection(
    tmp.replaceFile("x", await stageText(tmp, "x"), { operation: "op-tmp", durability: "durable" }),
  );
  expect(refused).toMatchObject({ errno: Errno.ENOTSUP });
  await tmp.close();
  await disk.close();
});

test("runtime.mounts lists, mounts, binds and unmounts", async () => {
  const Kernel = kernelWorkerClass();
  const runtime = runtimeWith(new Kernel());
  await runtime.filesystem.ready();
  const at = (path: string) => (info: { at: Uint8Array }) =>
    new TextDecoder().decode(info.at) === path;
  const tmp = runtime.mounts.list().find(at("/tmp"));
  expect(tmp?.type).toBe("tmpfs");
  expect(((await runtime.filesystem.stat("/tmp"))?.mode ?? 0) & 0o7777).toBe(0o1777);
  const mounted = await runtime.mounts.mount({ at: "/mnt", type: "tmpfs", createMountPoint: true });
  expect(runtime.mounts.list().some(at("/mnt"))).toBe(true);
  const root = await runtime.filesystem.root("/");
  await root.mkdir("bound");
  await root.mkdir("source");
  const source = await runtime.filesystem.root("/source");
  const bound = await runtime.mounts.bind(source, "/bound", { readOnly: true });
  expect(bound).toMatchObject({ type: "bind", readOnly: true });
  await runtime.mounts.unmount(bound.id);
  await runtime.mounts.unmount(mounted.id);
  expect(runtime.mounts.list().some(at("/mnt"))).toBe(false);
  await source.close();
  await root.close();
});

test("createViewPort grants an owner-issued root to connectRuntimeView", async () => {
  const Kernel = kernelWorkerClass();
  const runtime = runtimeWith(new Kernel());
  await runtime.filesystem.writeFile("/shared/note", "hello");
  const root = await runtime.filesystem.root("/shared");
  const view = await connectRuntimeView(
    runtime.createViewPort({ filesystem: { root, writable: false } }),
  );
  const read = await view.filesystem!.readFile("note");
  expect(new TextDecoder().decode(read.bytes)).toBe("hello");
  view.disconnect();
  const forged = { volume: "x" } as unknown as RootedFilesystem;
  expect(() => runtime.createViewPort({ filesystem: { root: forged, writable: true } })).toThrow(
    "owner-issued",
  );
  await root.close();
});

test("host paths resolve `..` after following symlinks", async () => {
  const fs = realWorker();
  await fs.mkdirp("/real/sub");
  await fs.mkdirp("/a");
  await fs.host.symlink("/real/sub", "/a/link");
  await fs.writeFile("/a/link/../file", "canonical");
  expect(await fs.readText("/real/file")).toBe("canonical");
  expect(await fs.readFile("/a/file")).toBeUndefined();
  expect(await fs.stat("/a/link/../file")).toMatchObject({ kind: "file" });
});

// Unmount, disposal, lane detach, and takeover channel lifecycle.

/** Fake storage and observe the kernel's takeover channels in this realm. */
function withBrowserStorage() {
  const storage = installFakeBrowserStorage();
  cleanup.push(() => storage.restore());
  return storage;
}

/** Whether `promise` settles within `ms`: a hang fails the assertion instead of the run. */
async function settlesWithin(promise: Promise<unknown>, ms = 2_000): Promise<boolean> {
  const settled = promise.then(
    () => true,
    () => true,
  );
  const timeout = Bun.sleep(ms).then(() => false);
  return Promise.race([settled, timeout]);
}

/** Poll until `ready` holds; a condition that never comes fails the test instead of hanging it. */
async function until(ready: () => boolean, what: string, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(1);
  }
}

async function eventually<T>(attempt: () => Promise<T>, tries = 50): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await attempt();
    } catch (error) {
      if (i >= tries) throw error;
      await Bun.sleep(10);
    }
  }
}

const diskMount = (workspace: string, at: string) =>
  ({ at, type: "diskfs", workspace, createMountPoint: true }) as const;

/** Issue a workspace through the catalog: runtime mounts accept only catalog ids. */
async function issuedWorkspace(name: string): Promise<string> {
  return (await createBrowserWorkspacesApi().create({ name })).id;
}

test("a visible write survives an immediate unmount", async () => {
  withBrowserStorage();
  const runtime = runtimeWith(new (kernelWorkerClass())());
  await runtime.filesystem.ready();
  const workspace = await issuedWorkspace("unmount-ws");
  const mounted = await runtime.mounts.mount(diskMount(workspace, "/mnt"));
  await runtime.filesystem.writeFile("/mnt/file", "kept");
  await runtime.mounts.unmount(mounted.id);
  await runtime.mounts.mount(diskMount(workspace, "/again"));
  expect(await runtime.filesystem.readText("/again/file")).toBe("kept");
});

test("a disk close failure rejects unmount and clears the page mount table", async () => {
  withBrowserStorage();
  const workspace = await issuedWorkspace("unmount-close-fails");
  const spec = diskMount(workspace, "/mnt");
  const { fs, mounted } = await workspaceFilesystem([{ at: "/", type: "tmpfs" }, spec]);
  const mount = fs.mounts.list().find(({ volume }) => volume === `diskfs:${workspace}`)!;
  await fs.writeFile("/mnt/kept.txt", "kept");

  const disk = mounted[0]!;
  mounted[0] = {
    ...disk,
    closeDisk: async () => {
      await disk.closeDisk();
      throw new VfsErrnoError(Errno.EIO, "disk close failed");
    },
  };

  const failed = await rejection(fs.mounts.unmount(mount.id));
  expect(failed).toMatchObject({ errno: Errno.EIO, message: "disk close failed" });
  expect(fs.mounts.list()).not.toContainEqual(mount);

  const reopened = await fs.mounts.mount(spec);
  expect(reopened.id).not.toBe(mount.id);
  expect(await fs.readText("/mnt/kept.txt")).toBe("kept");
});

test("a busy unmount keeps the mount in the page table", async () => {
  const fs = realWorker();
  const mount = await fs.mounts.mount({ at: "/mnt", type: "tmpfs", createMountPoint: true });
  const root = await fs.root("/mnt");
  try {
    expect(await rejection(fs.mounts.unmount(mount.id))).toMatchObject({ errno: Errno.EBUSY });
    expect(fs.mounts.list()).toContainEqual(mount);
  } finally {
    await root.close();
  }
});

test("a replacement mounted while the removed disk closes survives the refresh", async () => {
  withBrowserStorage();
  const workspace = await issuedWorkspace("unmount-replaced");
  const spec = diskMount(workspace, "/mnt");
  const { fs, mounted } = await workspaceFilesystem([{ at: "/", type: "tmpfs" }, spec]);
  const mount = fs.mounts.list().find(({ volume }) => volume === `diskfs:${workspace}`)!;
  const closing = gate();
  const reportFailure = gate();
  const disk = mounted[0]!;
  mounted[0] = {
    ...disk,
    closeDisk: async () => {
      await disk.closeDisk();
      closing.open();
      await reportFailure.promise;
      throw new VfsErrnoError(Errno.EIO, "old disk close failed");
    },
  };

  const removing = rejection(fs.mounts.unmount(mount.id));
  try {
    await closing.promise;
    const replacement = await fs.mounts.mount(spec);
    reportFailure.open();
    expect(await removing).toMatchObject({ errno: Errno.EIO, message: "old disk close failed" });
    expect(fs.mounts.list()).toContainEqual(replacement);
    expect(fs.mounts.list()).not.toContainEqual(mount);
  } finally {
    reportFailure.open();
    await removing;
  }
});

test("reported worker death rejects a pending unmount and invalidates the mount table", async () => {
  withBrowserStorage();
  const workspace = await issuedWorkspace("unmount-worker-died");
  const spec = diskMount(workspace, "/mnt");
  const { fs, fake, mounted } = await workspaceFilesystem([{ at: "/", type: "tmpfs" }, spec]);
  const snapshot = fs.mounts.list();
  const mount = snapshot.find(({ volume }) => volume === `diskfs:${workspace}`)!;
  const closing = gate();
  const finishClose = gate();
  const disk = mounted[0]!;
  mounted[0] = {
    ...disk,
    closeDisk: async () => {
      closing.open();
      await finishClose.promise;
      await disk.closeDisk();
    },
  };

  const removing = rejection(fs.mounts.unmount(mount.id));
  try {
    await closing.promise;
    fake.onerror?.({ message: "kernel worker stopped" } as ErrorEvent);
    const lost = fs.host.failure;
    expect(lost).toBeInstanceOf(VfsOwnerLostError);
    expect(await removing).toBe(lost);
    expect(mountListOutcome(fs)).toBe(lost);
    expect(await rejection(fs.mounts.unmount(mount.id))).toBe(lost);
  } finally {
    finishClose.open();
    await fake.kernel.dispose();
  }
});

test("a refused unmount leaves the worker running until takeover finishes", async () => {
  withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const workspace = await issuedWorkspace("unmount-during-takeover");
  const retiring = await issuedWorkspace("close-during-takeover");
  let stopped = 0;
  const { fs, fake, mounted } = await workspaceFilesystem(
    [{ at: "/", type: "tmpfs" }, diskMount(workspace, "/mnt"), diskMount(retiring, "/old")],
    {},
    { onStop: () => stopped++ },
  );
  const mount = fs.mounts.list().find(({ volume }) => volume === `diskfs:${workspace}`)!;
  const oldMount = fs.mounts.list().find(({ volume }) => volume === `diskfs:${retiring}`)!;
  const closing = gate();
  const reportFailure = gate();
  const disk = mounted[1]!;
  mounted[1] = {
    ...disk,
    closeDisk: async () => {
      await disk.closeDisk();
      closing.open();
      await reportFailure.promise;
      throw new VfsErrnoError(Errno.EIO, "old disk close failed");
    },
  };
  const finishCommit = gate();
  const driver = mounted[0]!.driver;
  const sync = driver.sync.bind(driver);
  driver.sync = async (through) => {
    if (responderOf(fake.kernel).takenOver) await finishCommit.promise;
    return sync(through);
  };
  const removing = rejection(fs.mounts.unmount(oldMount.id));
  await closing.promise;
  const takeover = workspaces.requestTakeover(workspace, { timeoutMs: 2_000 });
  try {
    await until(() => responderOf(fake.kernel).takenOver, "the takeover to begin");
    fs.onOwnershipLost = () => {
      throw new Error("unexpected early ownership loss");
    };
    expect(await rejection(fs.mounts.unmount(mount.id))).toMatchObject({
      errno: Errno.EIO,
      message: "Workspace was taken over",
    });
    expect(stopped).toBe(0);
    reportFailure.open();
    expect(await removing).toMatchObject({ errno: Errno.EIO, message: "old disk close failed" });
    expect(fs.mounts.list()).not.toContainEqual(oldMount);
    expect(stopped).toBe(0);
  } finally {
    delete fs.onOwnershipLost;
    reportFailure.open();
    finishCommit.open();
    await takeover;
  }
  expect(await takeover).toMatchObject({ status: "released" });
  expect(stopped).toBe(1);
});

test.each(["before", "after"] as const)(
  "owner loss invalidates a delayed refresh delivered %s the notice",
  async (order) => {
    withBrowserStorage();
    const workspaces = createBrowserWorkspacesApi();
    const slow = await issuedWorkspace("slow-close");
    const moving = await issuedWorkspace("moving-to-successor");
    const retiring = await issuedWorkspace("failed-unmount");
    let stopped = 0;
    const { fs, fake, mounted } = await workspaceFilesystem(
      [
        { at: "/", type: "tmpfs" },
        diskMount(slow, "/slow"),
        diskMount(moving, "/moving"),
        diskMount(retiring, "/retiring"),
      ],
      {},
      { onStop: () => stopped++ },
    );
    const snapshot = fs.mounts.list();
    const oldMount = snapshot.find(({ volume }) => volume === `diskfs:${retiring}`)!;
    const closing = gate();
    const reportFailure = gate();
    const oldDisk = mounted[2]!;
    mounted[2] = {
      ...oldDisk,
      closeDisk: async () => {
        await oldDisk.closeDisk();
        closing.open();
        await reportFailure.promise;
        throw new VfsErrnoError(Errno.EIO, "retiring disk close failed");
      },
    };
    const slowClosing = gate();
    const finishTakeover = gate();
    const slowDisk = mounted[0]!;
    mounted[0] = {
      ...slowDisk,
      closeDisk: async () => {
        slowClosing.open();
        await finishTakeover.promise;
        await slowDisk.closeDisk();
      },
    };
    const finishCommit = gate();
    const movingDriver = mounted[1]!.driver;
    const sync = movingDriver.sync.bind(movingDriver);
    movingDriver.sync = async (through) => {
      if (responderOf(fake.kernel).takenOver) await finishCommit.promise;
      return sync(through);
    };
    const loss = gate();
    fs.onOwnershipLost = loss.open;
    const refreshPosted = gate();
    let refreshId: number | undefined;
    let heldReply: MessageEvent | undefined;
    const handleRequest = fake.kernel.handleRequest.bind(fake.kernel);
    fake.kernel.handleRequest = (req, ...rest) => {
      if (req.type === "mountList") refreshId = req.id;
      return handleRequest(req, ...rest);
    };
    const receive = fake.onmessage!;
    const deliverRefresh = () => {
      const reply = heldReply;
      heldReply = undefined;
      if (reply) receive(reply);
    };
    fake.onmessage = (event) => {
      if (refreshId !== undefined && event.data.id === refreshId) {
        heldReply = event;
        refreshPosted.open();
        return;
      }
      receive(event);
    };

    const removing = rejection(fs.mounts.unmount(oldMount.id));
    let takeover: ReturnType<typeof workspaces.requestTakeover> | undefined;
    try {
      await Promise.race([
        closing.promise,
        removing.then((error) => {
          throw error;
        }),
      ]);
      takeover = workspaces.requestTakeover(moving, { timeoutMs: 2_000 });
      await until(() => responderOf(fake.kernel).takenOver, "the takeover to begin");
      reportFailure.open();
      await refreshPosted.promise;
      expect(heldReply?.data).toMatchObject({ ok: true });
      finishCommit.open();
      await slowClosing.promise;
      const successor = inRealm().fs;
      try {
        const mountedBySuccessor = await successor.mounts.mount(diskMount(moving, "/moving"));
        expect(mountedBySuccessor.volume).toBe(`diskfs:${moving}`);

        if (order === "before") {
          deliverRefresh();
          await removing;
          expect(fs.mounts.list()).not.toContainEqual(oldMount);
        }
        expect(stopped).toBe(0);
      } finally {
        await successor.dispose();
      }
      finishTakeover.open();
      if (!(await settlesWithin(loss.promise)))
        throw new Error("Timed out waiting for owner-loss notice");
      const lost = fs.host.failure;
      expect(lost).toBeInstanceOf(VfsOwnerLostError);
      expect(mountListOutcome(fs)).toBe(lost);
      if (order === "after") deliverRefresh();
      expect(await removing).toMatchObject({
        errno: Errno.EIO,
        message: "retiring disk close failed",
      });
      expect(mountListOutcome(fs)).toBe(lost);
      expect(Reflect.get(fs.host, "mountTable")).toEqual([]);
    } finally {
      fake.onmessage = receive;
      deliverRefresh();
      reportFailure.open();
      finishCommit.open();
      finishTakeover.open();
      await takeover;
    }
    expect(await takeover).toMatchObject({ status: "released" });
    expect(stopped).toBe(1);
  },
);

test("a detached disk serves open files until the last one closes", async () => {
  withBrowserStorage();
  const runtime = runtimeWith(new (kernelWorkerClass())());
  await runtime.filesystem.ready();
  const workspace = await issuedWorkspace("detach-ws");
  const mounted = await runtime.mounts.mount(diskMount(workspace, "/mnt"));
  await runtime.filesystem.writeFile("/mnt/file", "held");
  const root = await runtime.filesystem.root("/mnt");
  const file = await root.open("file", { access: "read" });
  await runtime.mounts.unmount(mounted.id, { detach: true });
  const into = new Uint8Array(4);
  expect(await file.read(into, { offset: 0n })).toBe(4);
  expect(new TextDecoder().decode(into)).toBe("held");
  // The detached volume still holds its disk, and with it the workspace lock.
  const busy = await rejection(runtime.mounts.mount(diskMount(workspace, "/again")));
  expect(busy).toMatchObject({ errno: Errno.EBUSY });
  await file.close();
  await root.close();
  await eventually(() => runtime.mounts.mount(diskMount(workspace, "/again")));
  expect(await runtime.filesystem.readText("/again/file")).toBe("held");
});

test("an idle rooted watch never blocks drain or disposal", async () => {
  const runtime = runtimeWith(new (kernelWorkerClass())());
  const root = await runtime.filesystem.root("/");
  const parked = root.watch()[Symbol.asyncIterator]().next();
  await Bun.sleep(10);
  expect(await settlesWithin(runtime.filesystem.drain())).toBe(true);
  expect(await settlesWithin(runtime.dispose())).toBe(true);
  expect(await settlesWithin(parked)).toBe(true);
});

test("disposal cancels a startup waiting on a busy workspace", async () => {
  const { locks } = withBrowserStorage();
  const workspace = await issuedWorkspace("busy-ws");
  const holder = gate();
  void locks.request(`waffle-diskfs-lock-${workspace}`, {}, () => holder.promise);
  cleanup.push(() => holder.open());
  const Kernel = kernelWorkerClass();
  const runtime = createRuntime({
    mounts: [{ at: "/", type: "diskfs", workspace }],
    workspaceOwnership: { onBusy: "wait" },
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  cleanup.push(() => runtime.dispose());
  await Bun.sleep(20);
  expect(runtime.filesystem.state.status).toBe("opening");
  expect(await settlesWithin(runtime.dispose())).toBe(true);
  expect(runtime.disposed).toBe(true);
});

/** A connected lane whose kernel side is running a request until `active` opens. */
async function laneWithActiveRequest() {
  const { fs, fake } = inRealm();
  await fs.ready();
  const identity = fs.createIdentity();
  fs.connect(identity);
  await fs.drain();
  const dispatcher = Reflect.get(fake.kernel, "dispatcher") as VfsKernelDispatcher;
  const lanes = Reflect.get(dispatcher, "attached") as Map<number, { activeTask?: Promise<void> }>;
  const active = gate();
  lanes.get(identity.laneId)!.activeTask = active.promise;
  return { fs, fake, identity, dispatcher, lanes, active };
}

test("a repeated lane detach waits for the lane's active request", async () => {
  const { identity, dispatcher, active } = await laneWithActiveRequest();
  const order: string[] = [];
  const revoke = dispatcher.detachLaneSettled(identity.laneId).then(() => order.push("revoke"));
  const quiesce = dispatcher.detachLaneSettled(identity.laneId).then(() => order.push("quiesce"));
  await Bun.sleep(10);
  expect(order).toEqual([]);
  active.open();
  await Promise.all([revoke, quiesce]);
  expect(order).toEqual(["revoke", "quiesce"]);
});

/** Settles once the kernel's own exit of `pid` settled, before the page hears of it. */
function kernelExitSettled(processTable: KernelProcessTable, pid: number): Promise<unknown> {
  const exitProcess = processTable.exitProcess.bind(processTable);
  const settled = Promise.withResolvers<void>();
  processTable.exitProcess = (target) => {
    const exit = exitProcess(target);
    if (target === pid) void exit.then(settled.resolve, settled.resolve);
    return exit;
  };
  return settled.promise;
}

for (const detached of ["the exit retired", "a revoke detached first"] as const)
  test(`an exit acknowledgement waits for the request running on a lane ${detached}`, async () => {
    const { fs, fake, identity, lanes, active } = await laneWithActiveRequest();
    const processTable = Reflect.get(fake.kernel, "processTable") as KernelProcessTable;
    if (detached === "a revoke detached first") {
      fs.revoke(identity);
      await until(() => !lanes.has(identity.laneId), "the revoke's detach");
    }
    const host = Reflect.get(fs, "host") as { exitProcess(pid: number): Promise<void> };
    const kernelExit = kernelExitSettled(processTable, identity.contextKey);
    let acknowledged = false;
    const exit = host.exitProcess(identity.contextKey).then(() => {
      acknowledged = true;
    });
    // The kernel finished its own exit, and an acknowledgement would have crossed by now.
    await kernelExit;
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The request may still write the lane: the page must not take the lane back yet.
    expect(lanes.has(identity.laneId)).toBe(false);
    expect(acknowledged).toBe(false);
    active.open();
    await exit;
    expect(acknowledged).toBe(true);
  });

test("quiesce reports a kernel release failure", async () => {
  const { fs, fake } = inRealm();
  await fs.ready();
  const identity = fs.createIdentity();
  fs.connect(identity);
  await fs.drain();
  const processTable = Reflect.get(fake.kernel, "processTable") as KernelProcessTable;
  processTable.exitProcess = () => Promise.reject(new Error("exit failed"));
  expect(String(await rejection(fs.quiesce(identity)))).toContain("exit failed");
});

test("a throwing watch callback cannot skip the crash fence", async () => {
  const { fs, fake } = inRealm();
  await fs.ready();
  const lane = fs.connect(fs.createIdentity());
  let lost = 0;
  fs.onOwnershipLost = () => lost++;
  const watch = fs.watch("/", {
    onBatch: () => {
      throw new Error("listener bug");
    },
  });
  const listeners = Reflect.get(fs.host, "watchListeners") as Map<number, unknown>;
  while (listeners.size === 0) await Bun.sleep(1);
  fake.onerror?.({ message: "kernel crashed" } as ErrorEvent);
  expect(fs.ownershipLost).toBe(true);
  expect(lost).toBe(1);
  expect(Atomics.load(new Int32Array(lane.sab, 0, 64), WORD_STATE)).toBe(LaneState.OWNER_LOST);
  expect(await settlesWithin(watch.closed)).toBe(true);
});

// Opening an OPFS disk locks the process-wide OPFS handle budget: run in a separate process.
const KERNEL_OPFS_LOST_PROBE = `
const [sharedFsModule, fixtureModule] = process.argv.slice(1);
const { SharedFilesystem } = await import(sharedFsModule);
const { kernelWorkerClass, useKernelWorkerLocation } = await import(fixtureModule);
useKernelWorkerLocation();
const fixtures = "file://" + fixtureModule;
const { attachOpfsIoWorkerPort } = await import(new URL("../../vfs/diskfs/opfs-io-worker.ts", fixtures).href);
const { FakeOpfsDirectory } = await import(new URL("./fake-opfs.ts", fixtures).href);
const opfsRoot = new FakeOpfsDirectory();
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { ...globalThis.navigator, storage: { getDirectory: async () => opfsRoot } },
});
const spawned = [];
/** Kernel-created OPFS I/O Workers; one built with \`serve\` answers its port in this realm. */
globalThis.Worker = class {
  static serve = false;
  listeners = new Map();
  terminated = false;
  constructor() { spawned.push(this); }
  addEventListener(type, listener) { this.listeners.set(type, (this.listeners.get(type) ?? []).concat(listener)); }
  removeEventListener() {}
  postMessage(message) { if (globalThis.Worker.serve && message?.port) attachOpfsIoWorkerPort(message.port); }
  terminate() { this.terminated = true; }
  fail() { for (const listener of this.listeners.get("error") ?? []) listener(new Event("error")); }
};
const outcome = (error) => error.errno ?? error.constructor.name;
const Kernel = kernelWorkerClass();
async function probe(name, afterReady) {
  globalThis.Worker.serve = afterReady;
  let lost = 0;
  const fs = new SharedFilesystem({ storage: "opfs", name, worker: () => new Kernel() });
  fs.onOwnershipLost = () => lost++;
  const mounting = fs.ready().then(() => "mounted", outcome);
  while (spawned.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
  const io = spawned.pop();
  if (afterReady) await mounting;
  io.fail();
  const mount = await mounting;
  const deadline = Date.now() + 1000;
  while (afterReady && !fs.ownershipLost && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  const later = await fs.stat("/").then(() => "resolved", outcome);
  const seen = { mount, later, lost, ownershipLost: fs.ownershipLost, terminated: io.terminated };
  await fs.dispose().catch(() => {});
  return seen;
}
const startup = await probe("lost-at-startup", false);
const running = await probe("lost-while-running", true);
console.log(JSON.stringify({ startup, running }));
process.exit(0);
`;

test("a lost kernel-created OPFS worker fails startup with EIO, and fences a running runtime", async () => {
  const sharedFs = fileURLToPath(new URL("../browser/shared-fs.ts", import.meta.url));
  const fixture = fileURLToPath(new URL("./fixtures/runtime-kernel-worker.ts", import.meta.url));
  const probe = Bun.spawn([process.execPath, "-e", KERNEL_OPFS_LOST_PROBE, sharedFs, fixture], {
    stdout: "pipe",
    stderr: "inherit",
  });
  const output = await new Response(probe.stdout).text();
  expect(await probe.exited).toBe(0);
  expect(JSON.parse(output)).toEqual({
    // Either way the kernel stops the lost I/O Worker; at startup it does so before init answers.
    startup: {
      mount: Errno.EIO,
      later: Errno.EIO,
      lost: 0,
      ownershipLost: false,
      terminated: true,
    },
    running: {
      mount: "mounted",
      later: "VfsOwnerLostError",
      lost: 1,
      ownershipLost: true,
      terminated: true,
    },
  });
});

test("a host overwrite needs write permission on the file, not its directory", async () => {
  const { fs } = inRealm();
  await fs.ready();
  await fs.writeFile("/open/readonly", "v1");
  await fs.writeFile("/sealed/writable", "v1");
  const root = await fs.root("/");
  await root.chmod("open/readonly", 0o444);
  await root.chmod("sealed", 0o555);
  const refused = await rejection(fs.writeFile("/open/readonly", "v2"));
  expect(refused).toMatchObject({ errno: Errno.EACCES });
  expect(await fs.readText("/open/readonly")).toBe("v1");
  await fs.writeFile("/sealed/writable", "v2");
  expect(await fs.readText("/sealed/writable")).toBe("v2");
  // Creating a file still needs a writable directory.
  expect(await rejection(fs.writeFile("/sealed/new", "x"))).toMatchObject({ errno: Errno.EACCES });
  await root.close();
});

test("a refused disk mount releases the workspace lock", async () => {
  withBrowserStorage();
  const runtime = runtimeWith(new (kernelWorkerClass())());
  await runtime.filesystem.ready();
  const workspace = await issuedWorkspace("refused-ws");
  const missing = { ...diskMount(workspace, "/missing/sub"), createMountPoint: false };
  const refused = await rejection(runtime.mounts.mount(missing));
  expect(refused).toMatchObject({ errno: Errno.ENOENT });
  const mounted = await runtime.mounts.mount(diskMount(workspace, "/mnt"));
  expect(mounted.type).toBe("diskfs");
});

test("a Spec §12 runtime mounts its workspace and hands it over on takeover", async () => {
  withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const workspace = await workspaces.create({ name: "main" });
  const Kernel = kernelWorkerClass();
  const runtime = await createRuntime({
    mounts: [
      { at: "/", type: "diskfs", workspace: workspace.id },
      { at: "/tmp", type: "tmpfs", rootMode: 0o1777, createMountPoint: true },
    ],
    workspaceOwnership: { onBusy: "error", reloadGraceMs: 50 },
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  cleanup.push(() => runtime.dispose());
  let lost = 0;
  runtime.filesystem.onOwnershipLost = () => lost++;
  const root = await runtime.filesystem.root("/");
  await root.mkdir("workspace");
  const project = await runtime.filesystem.root("/workspace");
  const saved = await project.replaceFile("hello.ts", await stageText(project, "hello = 1"), {
    operation: crypto.randomUUID(),
    durability: "durable",
  });
  expect(saved.receipt.kind).toBe("durable");
  // A second owner is refused while this runtime holds the workspace.
  const busy = await rejection(workspaces.open(workspace.id, { writable: false }));
  expect(busy).toMatchObject({ errno: Errno.EBUSY });
  const takeover = await workspaces.requestTakeover(workspace.id);
  expect(takeover).toMatchObject({ status: "released", lastCommit: { kind: "durable" } });
  expect(runtime.filesystem.ownershipLost).toBe(true);
  expect(lost).toBe(1);
  expect(await rejection(runtime.filesystem.stat("/workspace"))).toBeInstanceOf(VfsOwnerLostError);
  const session = await workspaces.open(workspace.id, { writable: false });
  const read = await session.filesystem.readFile("workspace/hello.ts");
  expect(new TextDecoder().decode(read.bytes)).toBe("hello = 1");
  await session.close();
});

/** A runtime whose root is the `workspace` diskfs volume, on the in-realm kernel. */
function workspaceRuntime(
  workspace: string,
  workspaceOwnership: NonNullable<Parameters<typeof createRuntime>[0]>["workspaceOwnership"],
): Runtime {
  const Kernel = kernelWorkerClass();
  const runtime = createRuntime({
    mounts: [{ at: "/", type: "diskfs", workspace }],
    workspaceOwnership,
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  cleanup.push(() => runtime.dispose());
  return runtime;
}

test("reloadGraceMs waits for a reloading owner, then fails busy", async () => {
  const { locks } = withBrowserStorage();
  const workspace = await issuedWorkspace("reload-ws");
  const unloading = gate();
  void locks.request(`waffle-diskfs-lock-${workspace}`, {}, () => unloading.promise);
  const reloaded = workspaceRuntime(workspace, { onBusy: "error", reloadGraceMs: 2_000 });
  await Bun.sleep(20);
  unloading.open();
  await reloaded.filesystem.ready();
  await reloaded.dispose();
  const holder = gate();
  void locks.request(`waffle-diskfs-lock-${workspace}`, {}, () => holder.promise);
  cleanup.push(() => holder.open());
  const refused = workspaceRuntime(workspace, { onBusy: "error", reloadGraceMs: 30 });
  expect(await rejection(refused.filesystem.ready())).toMatchObject({ code: "WORKSPACE_BUSY" });
});

test("an aborted ownership signal abandons a waiting startup", async () => {
  const { locks } = withBrowserStorage();
  const workspace = await issuedWorkspace("abandon-ws");
  const holder = gate();
  void locks.request(`waffle-diskfs-lock-${workspace}`, {}, () => holder.promise);
  cleanup.push(() => holder.open());
  const abandon = new AbortController();
  const runtime = workspaceRuntime(workspace, { onBusy: "wait", signal: abandon.signal });
  await Bun.sleep(20);
  abandon.abort(new Error("page left"));
  expect(String(await rejection(runtime.filesystem.ready()))).toContain("page left");
  expect(await settlesWithin(runtime.dispose())).toBe(true);
});

test("retained roots and open files reject after disposal", async () => {
  const fake = new (kernelWorkerClass())();
  // A terminated Worker answers nothing: a call that reaches it would hang.
  const deliver = fake.postMessage.bind(fake);
  let terminated = false;
  fake.terminate = () => {
    terminated = true;
  };
  fake.postMessage = (message) => {
    if (!terminated) deliver(message);
  };
  const runtime = runtimeWith(fake);
  await runtime.filesystem.writeFile("/kept", "x");
  const root = await runtime.filesystem.root("/");
  const file = await root.open("kept", { access: "read" });
  await runtime.dispose();
  expect(terminated).toBe(true);
  const stat = rejection(root.stat("/"));
  const read = rejection(file.read(new Uint8Array(1)));
  expect(await settlesWithin(stat, 500)).toBe(true);
  expect(await stat).toMatchObject({ errno: Errno.EBADF });
  expect(await read).toMatchObject({ errno: Errno.EBADF });
});

test("a scoped socket bind with a trailing slash fails ENOTDIR", async () => {
  const { root, registry } = await socketFixture();
  const { handle } = await registry.openDirHandle("/scope");
  const { scopeId } = await registry.openScope(7, handle, caller);
  expect(await registry.bind(scopeId, "/sock/")).toEqual({ error: 54 });
  expect(await rejection(root.stat("scope/sock"))).toMatchObject({ errno: Errno.ENOENT });
  await registry.closeAll();
  await root.close();
});

// Takeover admission fences and multi-workspace isolation.

/** Read `path` from a fresh read-only session of `workspace`, or the errno it fails with. */
async function readFromSession(
  workspaces: ReturnType<typeof createBrowserWorkspacesApi>,
  workspace: string,
  path: string,
): Promise<string | number> {
  const session = await workspaces.open(workspace, { writable: false });
  try {
    const read = await session.filesystem.readFile(path);
    return new TextDecoder().decode(read.bytes);
  } catch (error) {
    if (error instanceof VfsErrnoError) return error.errno;
    throw error;
  } finally {
    await session.close();
  }
}

test("disposal cancels a dynamic mount waiting on a busy workspace", async () => {
  const { locks } = withBrowserStorage();
  const workspace = await issuedWorkspace("busy-mount-ws");
  const lockName = `waffle-diskfs-lock-${workspace}`;
  const holder = gate();
  void locks.request(lockName, {}, () => holder.promise);
  cleanup.push(() => holder.open());
  const Kernel = kernelWorkerClass();
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workspaceOwnership: { onBusy: "wait" },
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  cleanup.push(() => runtime.dispose());
  await runtime.filesystem.ready();
  const mounting = rejection(runtime.mounts.mount(diskMount(workspace, "/busy")));
  // Cancel only once the mount's own lock request waits behind the holder.
  expect(await settlesWithin(locks.whenQueued(lockName))).toBe(true);
  expect(await settlesWithin(runtime.dispose())).toBe(true);
  expect(runtime.disposed).toBe(true);
  expect(await settlesWithin(mounting)).toBe(true);
  expect(await mounting).toMatchObject({ errno: Errno.ECANCELED });
  expect(locks.abandoned).toEqual([lockName]);
});

test("once takeover begins, no guest lane or RuntimeView write reaches the commit", async () => {
  withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const workspace = await workspaces.create({ name: "fenced" });
  // Runs once, at the start of the kernel's next join of admitted work.
  let beforeJoin: (() => Promise<void>) | undefined;
  const joinAdmitted = async (join: () => Promise<void>) => {
    const hook = beforeJoin;
    beforeJoin = undefined;
    await hook?.();
    return join();
  };
  const fake = new (kernelWorkerClass({ host: { joinAdmitted } }))();
  const fs = new SharedFilesystem({
    mounts: [{ at: "/", type: "diskfs", workspace: workspace.id }],
    worker: () => fake as unknown as Worker,
  });
  cleanup.push(() => fs.dispose());
  await fs.ready();
  const root = await fs.root("/");
  await root.chmod(".", 0o777);
  const lane = fs.connect(fs.createIdentity());
  await fs.drain();
  const guest = new VfsGuestClient({
    laneId: lane.laneId,
    sab: lane.sab,
    doorbellPort: lane.port,
    ownerEpoch: lane.ownerEpoch,
    caller: lane.caller,
  });
  await guest.mkdir("/guest-before");
  const view = await connectRuntimeView(
    fs.createViewPort({ filesystem: { root, writable: true } }),
  );
  await view.filesystem!.mkdir("view-before");
  // Both writes arrive after takeover has started and before it joins admitted work.
  let late: Promise<unknown>[] = [];
  beforeJoin = async () => {
    late = [rejection(guest.mkdir("/guest-late")), rejection(view.filesystem!.mkdir("view-late"))];
    await Bun.sleep(20);
  };
  expect(await workspaces.requestTakeover(workspace.id)).toMatchObject({ status: "released" });
  expect(fs.ownershipLost).toBe(true);
  expect(late).toHaveLength(2);
  expect(await settlesWithin(Promise.all(late))).toBe(true);
  for (const refused of await Promise.all(late)) expect(refused).toBeInstanceOf(Error);
  const session = await workspaces.open(workspace.id, { writable: false });
  expect((await session.filesystem.stat("guest-before")).kind).toBe("directory");
  expect((await session.filesystem.stat("view-before")).kind).toBe("directory");
  expect(await rejection(session.filesystem.stat("guest-late"))).toMatchObject({
    errno: Errno.ENOENT,
  });
  expect(await rejection(session.filesystem.stat("view-late"))).toMatchObject({
    errno: Errno.ENOENT,
  });
  await session.close();
});

test("taking over one workspace keeps visible writes on another", async () => {
  withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const first = await workspaces.create({ name: "first" });
  const second = await workspaces.create({ name: "second" });
  const Kernel = kernelWorkerClass();
  const fs = new SharedFilesystem({
    mounts: [
      { at: "/", type: "diskfs", workspace: first.id },
      { at: "/b", type: "diskfs", workspace: second.id, createMountPoint: true },
    ],
    worker: () => new Kernel() as unknown as Worker,
  });
  cleanup.push(() => fs.dispose());
  await fs.ready();
  for (const path of ["/", "/b"]) {
    const root = await fs.root(path);
    await root.chmod(".", 0o777);
    await root.close();
  }
  await fs.writeFile("/a.txt", "first");
  await fs.writeFile("/b/keep.txt", "kept");
  expect(await workspaces.requestTakeover(first.id)).toMatchObject({ status: "released" });
  expect(fs.ownershipLost).toBe(true);
  expect(await readFromSession(workspaces, first.id, "a.txt")).toBe("first");
  expect(await readFromSession(workspaces, second.id, "keep.txt")).toBe("kept");
});

test("an OPFS-only owner hands its own last commit to takeover", async () => {
  const script = fileURLToPath(new URL("./fixtures/opfs-takeover-probe.ts", import.meta.url));
  const probe = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "inherit" });
  const output = await new Response(probe.stdout).text();
  expect(await probe.exited).toBe(0);
  const { lastCommit, ownerCommit, ...seen } = JSON.parse(output);
  expect(seen).toEqual({
    heldWhileMounted: true,
    takeover: "released",
    ownershipLost: true,
    ioWorkerStopped: true,
    heldAfterTakeover: false,
    indexedDbOpened: [],
  });
  expect(ownerCommit).toMatchObject({ kind: "durable", volume: "diskfs:opfs-only-ws" });
  expect(lastCommit).toEqual(ownerCommit);
});

test("concurrent detaches retire a shared disk once and keep the other disk registered", async () => {
  withBrowserStorage();
  const shared = await issuedWorkspace("detach-shared");
  const other = await issuedWorkspace("detach-other");
  const { fs, fake, mounted } = await workspaceFilesystem([
    { at: "/", type: "tmpfs" },
    diskMount(shared, "/source"),
    diskMount(other, "/other"),
  ]);
  const source = fs.mounts.list().find(({ volume }) => volume === `diskfs:${shared}`)!;
  const root = await fs.root("/source");
  await fs.mkdirp("/bind");
  const bind = await fs.mounts.bind(root, "/bind", { readOnly: false });
  await root.close();

  const record = mounted[0]!;
  const transportClosed = gate();
  let closes = 0;
  mounted[0] = {
    ...record,
    closeDisk: async () => {
      closes++;
      await record.closeDisk();
      transportClosed.open();
    },
  };
  const engine = Reflect.get(fake.kernel, "engine") as VfsEngine;
  const remove = engine.unmount.bind(engine);
  const bothRemoved = gate();
  let removed = 0;
  engine.unmount = async (id, options) => {
    await remove(id, options);
    if (id !== source.id && id !== bind.id) return;
    if (++removed === 2) bothRemoved.open();
    await bothRemoved.promise;
  };
  const detaching = Promise.all([
    fs.mounts.unmount(source.id, { detach: true }),
    fs.mounts.unmount(bind.id, { detach: true }),
  ]);
  try {
    expect(await settlesWithin(detaching)).toBe(true);
    await detaching;
    expect(await settlesWithin(transportClosed.promise)).toBe(true);
    expect(closes).toBe(1);
    expect(mounted.map(({ workspace }) => workspace)).toEqual([other]);
  } finally {
    bothRemoved.open();
  }
});

test("terminating the in-realm kernel after takeover closes its channel", async () => {
  const { channels } = withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const { id } = await workspaces.create({ name: "terminate-after-takeover" });
  const active = () => channels.get(WORKSPACE_TAKEOVER_CHANNEL);
  const before = new Set(active());
  const { fs } = await workspaceFilesystem([{ at: "/", type: "diskfs", workspace: id }]);
  const kernelChannel = Array.from(active() ?? []).find((channel) => !before.has(channel));
  expect(kernelChannel).toBeDefined();
  expect(await workspaces.requestTakeover(id)).toMatchObject({ status: "released" });
  expect(fs.ownershipLost).toBe(true);
  await fs.dispose();
  await until(
    () => !active()?.has(kernelChannel),
    "the terminated kernel's takeover channel to close",
  );
});

test("a normal unmount does not wait on a detached bind's open file", async () => {
  withBrowserStorage();
  const runtime = runtimeWith(new (kernelWorkerClass())());
  await runtime.filesystem.ready();
  const workspace = await issuedWorkspace("bind-ws");
  const mounted = await runtime.mounts.mount(diskMount(workspace, "/m"));
  await runtime.filesystem.writeFile("/m/file", "bound");
  await runtime.filesystem.mkdirp("/b");
  const source = await runtime.filesystem.root("/m");
  const bound = await runtime.mounts.bind(source, "/b", { readOnly: false });
  await source.close();
  const viaBind = await runtime.filesystem.root("/b");
  const file = await viaBind.open("file", { access: "read" });
  await runtime.mounts.unmount(bound.id, { detach: true });
  expect(await settlesWithin(runtime.mounts.unmount(mounted.id))).toBe(true);
  expect(runtime.mounts.list().some((info) => info.id === mounted.id)).toBe(false);
  const into = new Uint8Array(5);
  expect(await file.read(into, { offset: 0n })).toBe(5);
  expect(new TextDecoder().decode(into)).toBe("bound");
  // The open file still holds the disk, and with it the workspace lock.
  const busy = await rejection(runtime.mounts.mount(diskMount(workspace, "/again")));
  expect(busy).toMatchObject({ errno: Errno.EBUSY });
  await file.close();
  await viaBind.close();
  await eventually(() => runtime.mounts.mount(diskMount(workspace, "/again")));
  expect(await runtime.filesystem.readText("/again/file")).toBe("bound");
});

test("filesystemBudget accepts only the enforced tmpfsBytes", async () => {
  // @ts-expect-error Budgets the kernel does not enforce are not accepted.
  const unenforced: Parameters<typeof createRuntime>[0] = { filesystemBudget: { cleanBytes: 1 } };
  expect(unenforced).toBeDefined();
  const Kernel = kernelWorkerClass();
  const runtime = createRuntime({
    filesystemBudget: { tmpfsBytes: 128 * 1024 },
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  cleanup.push(() => runtime.dispose());
  await runtime.filesystem.writeFile("/small", new Uint8Array(32 * 1024));
  const refused = await rejection(runtime.filesystem.writeFile("/big", new Uint8Array(256 * 1024)));
  expect(refused).toBeInstanceOf(VfsErrnoError);
  expect(await runtime.filesystem.stat("/big")).toBeUndefined();
});

// Takeover failure recovery, flock unwinding, and async polling.

interface MountedDisk {
  readonly workspace: string;
  readonly driver: DiskfsDriver;
  readonly closeDisk: () => Promise<void>;
}

/** A diskfs-rooted runtime on the in-realm kernel, its root opened to every guest user. */
async function workspaceFilesystem(
  mounts: SharedFilesystemOptions["mounts"],
  options: SharedFilesystemOptions = {},
  kernel: KernelWorkerFakeOptions = {},
) {
  const fake = new (kernelWorkerClass(kernel))();
  const fs = new SharedFilesystem({ ...options, mounts, worker: () => fake as unknown as Worker });
  cleanup.push(() => fs.dispose());
  await fs.ready();
  const root = await fs.root("/");
  await root.chmod(".", 0o777);
  await root.close();
  return { fs, fake, mounted: Reflect.get(fake.kernel, "mountedDisks") as MountedDisk[] };
}

function guestOf(fs: SharedFilesystem): VfsGuestClient {
  const lane = fs.connect(fs.createIdentity());
  return new VfsGuestClient({
    laneId: lane.laneId,
    sab: lane.sab,
    doorbellPort: lane.port,
    ownerEpoch: lane.ownerEpoch,
    caller: lane.caller,
  });
}

test("takeover unwinds a mount waiting on a lock and a guest blocked in flock", async () => {
  const { locks } = withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const workspace = await workspaces.create({ name: "blocked" });
  const elsewhere = await issuedWorkspace("elsewhere-ws");
  const elsewhereLock = `waffle-diskfs-lock-${elsewhere}`;
  const holder = gate();
  void locks.request(elsewhereLock, {}, () => holder.promise);
  cleanup.push(() => holder.open());
  const { fs } = await workspaceFilesystem([{ at: "/", type: "diskfs", workspace: workspace.id }], {
    workspaceOwnership: { onBusy: "wait" },
  });
  const [holding, waiting] = [guestOf(fs), guestOf(fs)];
  await fs.drain();
  const held = await holding.open("/lock", { access: "readwrite", create: true });
  const contended = await waiting.open("/lock", { access: "readwrite" });
  await holding.flock(held, "exclusive");
  const blocked = rejection(waiting.flock(contended, "exclusive"));
  const mounting = rejection(fs.mounts.mount(diskMount(elsewhere, "/elsewhere")));
  // Take over only once the mount's own lock request waits behind the holder.
  expect(await settlesWithin(locks.whenQueued(elsewhereLock))).toBe(true);
  const takeover = workspaces.requestTakeover(workspace.id, { timeoutMs: 1_000 });
  expect(await takeover).toMatchObject({ status: "released", lastCommit: { kind: "durable" } });
  expect(fs.ownershipLost).toBe(true);
  expect(await settlesWithin(mounting)).toBe(true);
  expect(await mounting).toMatchObject({ errno: Errno.ECANCELED });
  expect(locks.abandoned).toEqual([elsewhereLock]);
  expect(await settlesWithin(blocked)).toBe(true);
  expect(await readFromSession(workspaces, workspace.id, "lock")).toBe("");
});

test("a failed takeover commit reopens host and guest admission", async () => {
  withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const workspace = await workspaces.create({ name: "kept" });
  const { fs, fake, mounted } = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: workspace.id },
  ]);
  const guest = guestOf(fs);
  await fs.drain();
  const { driver } = mounted[0]!;
  const sync = driver.sync.bind(driver);
  driver.sync = () => {
    driver.sync = sync;
    return Promise.reject(new VfsErrnoError(Errno.EIO, "commit failed"));
  };
  expect(await workspaces.requestTakeover(workspace.id, { timeoutMs: 500 })).toEqual({
    status: "busy",
    reason: "flush-failed",
  });
  expect((Reflect.get(fake.kernel, "takeover") as WorkspaceTakeover).takenOver).toBe(false);
  expect(fs.ownershipLost).toBe(false);
  await fs.writeFile("/host.txt", "host");
  await guest.mkdir("/guest-dir");
  expect(await fs.readText("/host.txt")).toBe("host");
  expect((await fs.stat("/guest-dir"))?.kind).toBe("dir");
  // The same runtime can still hand its workspace over.
  expect(await workspaces.requestTakeover(workspace.id)).toMatchObject({ status: "released" });
  expect(await readFromSession(workspaces, workspace.id, "host.txt")).toBe("host");
});

test("a disk that fails to close still reports the loss, never a silent seal", async () => {
  withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const workspace = await workspaces.create({ name: "close-fails" });
  const { fs, mounted } = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: workspace.id },
  ]);
  let lost = 0;
  fs.onOwnershipLost = () => lost++;
  const disk = mounted[0]!;
  mounted[0] = {
    ...disk,
    closeDisk: async () => {
      await disk.closeDisk();
      throw new VfsErrnoError(Errno.EIO, "close failed");
    },
  };
  await workspaces.requestTakeover(workspace.id, { timeoutMs: 500 });
  expect(lost).toBe(1);
  expect(fs.ownershipLost).toBe(true);
  expect(await rejection(fs.stat("/"))).toBeInstanceOf(VfsOwnerLostError);
});

test("concurrent takeovers report the loss only after every disk closes", async () => {
  const { idb } = withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const first = await workspaces.create({ name: "first" });
  const second = await workspaces.create({ name: "second" });
  const { fs, mounted } = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: first.id },
    { at: "/b", type: "diskfs", workspace: second.id, createMountPoint: true },
  ]);
  // Takeover closes the last-mounted disk first; hold that close open.
  const closing = gate();
  const index = mounted.findIndex((disk) => disk.workspace === second.id);
  const slow = mounted[index]!;
  let closeStarted = false;
  mounted[index] = {
    ...slow,
    closeDisk: async () => {
      closeStarted = true;
      await closing.promise;
      await slow.closeDisk();
    },
  };
  const takeovers = Promise.all([
    workspaces.requestTakeover(first.id),
    workspaces.requestTakeover(second.id),
  ]);
  while (!closeStarted) await Bun.sleep(1);
  await Bun.sleep(20);
  expect(fs.ownershipLost).toBe(false);
  closing.open();
  const [firstResult, secondResult] = await takeovers;
  expect(fs.ownershipLost).toBe(true);
  expect(firstResult).toMatchObject({
    status: "released",
    lastCommit: { kind: "durable", volume: `diskfs:${first.id}` },
  });
  expect(secondResult).toMatchObject({
    status: "released",
    lastCommit: { kind: "durable", volume: `diskfs:${second.id}` },
  });
  // The retired runtime owns nothing now: only the workspace's new owner answers, over the
  // channel, so the requester never opens the disk itself.
  await workspaces.open(first.id);
  const opens = idb.opened.length;
  const later = await workspaces.requestTakeover(first.id);
  expect(later).toMatchObject({ status: "released", lastCommit: { volume: first.id } });
  expect(idb.opened.slice(opens)).toEqual([]);
});

test("takeover commits a write made through a detached volume's open file", async () => {
  withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const first = await workspaces.create({ name: "first" });
  const second = await workspaces.create({ name: "second" });
  const { fs } = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: first.id },
    { at: "/b", type: "diskfs", workspace: second.id, createMountPoint: true },
  ]);
  const detached = await fs.root("/b");
  const file = await detached.open("detached.txt", { access: "write", create: true });
  const mount = fs.mounts.list().find((info) => new TextDecoder().decode(info.at) === "/b");
  await fs.mounts.unmount(mount!.id, { detach: true });
  expect(await file.write(encode("survived"), { offset: 0n })).toBe(8);
  expect(await workspaces.requestTakeover(first.id)).toMatchObject({ status: "released" });
  expect(await readFromSession(workspaces, second.id, "detached.txt")).toBe("survived");
});

const NO_WAIT_ASYNC_PROBE = `
Reflect.deleteProperty(Atomics, "waitAsync");
const [sharedFsModule, fixtureModule, guestModule] = process.argv.slice(1);
const { SharedFilesystem } = await import(sharedFsModule);
const { kernelWorkerClass } = await import(fixtureModule);
const { VfsGuestClient } = await import(guestModule);
const Kernel = kernelWorkerClass();
const fs = new SharedFilesystem({ storage: "memory", worker: () => new Kernel() });
await fs.ready();
const lane = fs.connect(fs.createIdentity());
await fs.drain();
const guest = new VfsGuestClient({
  laneId: lane.laneId,
  sab: lane.sab,
  doorbellPort: lane.port,
  ownerEpoch: lane.ownerEpoch,
  caller: lane.caller,
});
await guest.mkdir("/tmp/made");
const made = (await guest.stat("/tmp/made")).kind;
await fs.dispose();
console.log(JSON.stringify({ waitAsync: typeof Atomics.waitAsync, made }));
process.exit(0);
`;

test("async guest calls poll a timer where Atomics.waitAsync is missing", async () => {
  const modules = [
    "../browser/shared-fs.ts",
    "./fixtures/runtime-kernel-worker.ts",
    "../vfs/transport/guest-client.ts",
  ].map((path) => fileURLToPath(new URL(path, import.meta.url)));
  const probe = Bun.spawn([process.execPath, "-e", NO_WAIT_ASYNC_PROBE].concat(modules), {
    stdout: "pipe",
    stderr: "inherit",
  });
  const output = await new Response(probe.stdout).text();
  expect(await probe.exited).toBe(0);
  expect(JSON.parse(output)).toEqual({ waitAsync: "undefined", made: "directory" });
});

// Takeover receipt ordering and disposal coordination.

/** Replace `mounted`'s disk close for `workspace`; `before` runs first and may hold it open. */
function holdClose(
  mounted: MountedDisk[],
  workspace: string,
  before: () => Promise<void>,
): { readonly disk: MountedDisk; readonly closed: () => boolean } {
  const index = mounted.findIndex((disk) => disk.workspace === workspace);
  const disk = mounted[index]!;
  let closed = false;
  mounted[index] = {
    ...disk,
    closeDisk: async () => {
      await before();
      await disk.closeDisk();
      closed = true;
    },
  };
  return { disk, closed: () => closed };
}

/** Log every message posted on any BroadcastChannel, after the post succeeds. */
function recordPosts(timeline: string[]): void {
  const prototype = BroadcastChannel.prototype;
  const post = prototype.postMessage;
  prototype.postMessage = function (this: BroadcastChannel, message: unknown) {
    post.call(this, message);
    timeline.push(`posted ${(message as { readonly kind: string }).kind}`);
  };
  cleanup.push(() => {
    prototype.postMessage = post;
  });
}

test("every joined takeover receipt is posted before the page hears of the loss", async () => {
  withBrowserStorage();
  const timeline: string[] = [];
  recordPosts(timeline);
  const workspaces = createBrowserWorkspacesApi();
  const first = await workspaces.create({ name: "first" });
  const second = await workspaces.create({ name: "second" });
  const { fs, mounted } = await workspaceFilesystem(
    [
      { at: "/", type: "diskfs", workspace: first.id },
      { at: "/b", type: "diskfs", workspace: second.id, createMountPoint: true },
    ],
    {},
    { onStop: () => timeline.push("worker stopped") },
  );
  fs.onOwnershipLost = () => timeline.push("owner lost");
  // Both requests join one retirement: hold its first disk close until both are posted.
  const closing = gate();
  holdClose(mounted, second.id, () => closing.promise);
  const takeovers = Promise.all([
    workspaces.requestTakeover(first.id),
    workspaces.requestTakeover(second.id),
  ]);
  while (timeline.filter((entry) => entry === "posted takeover-request").length < 2) {
    await Bun.sleep(1);
  }
  // Let the kernel receive both requests before the retirement can finish.
  await Bun.sleep(20);
  closing.open();
  const [firstResult, secondResult] = await takeovers;
  expect(firstResult).toMatchObject({
    status: "released",
    lastCommit: { volume: `diskfs:${first.id}` },
  });
  expect(secondResult).toMatchObject({
    status: "released",
    lastCommit: { volume: `diskfs:${second.id}` },
  });
  expect(fs.ownershipLost).toBe(true);
  expect(timeline.filter((entry) => entry === "posted takeover-ack")).toHaveLength(2);
  expect(timeline.filter((entry) => entry !== "posted takeover-ack")).toEqual([
    "posted takeover-request",
    "posted takeover-request",
    "posted takeover-released",
    "posted takeover-released",
    "worker stopped",
    "owner lost",
  ]);
  expect(timeline.lastIndexOf("posted takeover-ack")).toBeLessThan(
    timeline.indexOf("posted takeover-released"),
  );
});

test("a cooperative takeover lets the main thread answer before the page hears of the loss", async () => {
  // The page stops the kernel Worker on `owner-lost`: WebKit must first finish delivering the
  // closing disks' IndexedDB replies (vfs/worker/main-thread-grace.ts).
  const storage = withBrowserStorage();
  const timeline: string[] = [];
  recordPosts(timeline);
  const workspaces = createBrowserWorkspacesApi();
  const workspace = await workspaces.create({ name: "graced" });
  const { fs } = await workspaceFilesystem(
    [{ at: "/", type: "diskfs", workspace: workspace.id }],
    {},
    { onStop: () => timeline.push("worker stopped") },
  );
  fs.onOwnershipLost = () => timeline.push("owner lost");
  const answer = gate();
  cleanup.push(() => answer.open());
  const query = storage.locks.query.bind(storage.locks);
  storage.locks.query = async () => {
    timeline.push("grace query");
    await answer.promise;
    timeline.push("grace answered");
    return query();
  };
  const takeover = workspaces.requestTakeover(workspace.id);
  await until(() => timeline.includes("grace query"), "the loss grace query");
  expect(fs.ownershipLost).toBe(false);
  answer.open();
  expect(await takeover).toMatchObject({ status: "released" });
  await until(() => fs.ownershipLost, "the owner loss");
  expect(timeline.filter((entry) => entry !== "posted takeover-ack")).toEqual([
    "posted takeover-request",
    "posted takeover-released",
    "grace query",
    "grace answered",
    "worker stopped",
    "owner lost",
  ]);
});

test("a requester waits for its receipt while the owner's other disk still closes", async () => {
  const { idb } = withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const first = await workspaces.create({ name: "first" });
  const second = await workspaces.create({ name: "second" });
  // Takeover closes the last-mounted disk first: `first` is free while `second` still closes.
  const { fs, mounted } = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: second.id },
    { at: "/a", type: "diskfs", workspace: first.id, createMountPoint: true },
  ]);
  const slow = holdClose(mounted, second.id, () => Bun.sleep(200));
  const opens = idb.opened.length;
  const result = await workspaces.requestTakeover(first.id, { timeoutMs: 2_000 });
  expect(slow.closed()).toBe(true);
  expect(result).toMatchObject({
    status: "released",
    lastCommit: { kind: "durable", volume: `diskfs:${first.id}` },
  });
  // The owner's receipt answered: the requester never opened the disk to commit it again.
  expect(idb.opened.slice(opens)).toEqual([]);
  expect(fs.ownershipLost).toBe(true);
});

test("disposal joins a takeover under way before it closes the channel", async () => {
  withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const workspace = await workspaces.create({ name: "disposed" });
  const { fs, mounted } = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: workspace.id },
  ]);
  const closing = gate();
  let closeStarted = false;
  const slow = holdClose(mounted, workspace.id, () => {
    closeStarted = true;
    return closing.promise;
  });
  const takeover = workspaces.requestTakeover(workspace.id, { timeoutMs: 2_000 });
  while (!closeStarted) await Bun.sleep(1);
  const disposed = fs.dispose().then(slow.closed);
  await Bun.sleep(20);
  closing.open();
  // Disposal ended only after the takeover's disk close finished.
  expect(await disposed).toBe(true);
  expect(await takeover).toMatchObject({
    status: "released",
    lastCommit: { kind: "durable", volume: `diskfs:${workspace.id}` },
  });
});

test("a detached volume released before takeover hands over its final commit", async () => {
  withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const first = await workspaces.create({ name: "first" });
  const second = await workspaces.create({ name: "second" });
  const { fs, mounted } = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: first.id },
    { at: "/b", type: "diskfs", workspace: second.id, createMountPoint: true },
  ]);
  // Hold the released driver's disk close: its workspace lock stays held meanwhile.
  const disk = mounted.find((entry) => entry.workspace === second.id)!;
  const extents = Reflect.get(disk.driver, "disk") as { close(): Promise<void> };
  const closeExtents = extents.close.bind(extents);
  const closing = gate();
  let closeStarted = false;
  extents.close = async () => {
    closeStarted = true;
    await closing.promise;
    await closeExtents();
  };
  const detached = await fs.root("/b");
  const file = await detached.open("detached.txt", { access: "write", create: true });
  const mount = fs.mounts.list().find((info) => new TextDecoder().decode(info.at) === "/b");
  await fs.mounts.unmount(mount!.id, { detach: true });
  expect(await file.write(encode("final"), { offset: 0n })).toBe(5);
  // The last reference releases the driver; its disk close is held open.
  await file.close();
  // Closing the last reference releases the driver and waits for its disk to close.
  const lastReference = detached.close();
  while (!closeStarted) await Bun.sleep(1);
  expect(disk.driver.isReleased).toBe(true);
  const takeover = workspaces.requestTakeover(second.id, { timeoutMs: 2_000 });
  await Bun.sleep(20);
  closing.open();
  await lastReference;
  expect(await takeover).toEqual({
    status: "released",
    lastCommit: disk.driver.releaseReceipt!,
  });
  expect(disk.driver.releaseReceipt).toMatchObject({ volume: `diskfs:${second.id}` });
  expect(await readFromSession(workspaces, second.id, "detached.txt")).toBe("final");
});

// Takeover quiesce races during mount and disposal.

/** Hold the kernel's next diskfs mount after it took its workspace lock, before it attaches. */
function holdAttach(kernel: object, onAttach: (driver: DiskfsDriver) => void = () => {}) {
  const engine = Reflect.get(kernel, "engine") as VfsEngine;
  const mount = engine.mount.bind(engine);
  const attaching = gate();
  const resume = gate();
  let held = true;
  const spy = spyOn(engine, "mount");
  const release = () => {
    if (!held) return;
    held = false;
    spy.mockRestore();
  };
  spy.mockImplementation(async (...args) => {
    if (args[0].type !== DriverKind.DISKFS) return mount(...args);
    release();
    attaching.open();
    await resume.promise;
    onAttach(args[0].driver as DiskfsDriver);
    return mount(...args);
  });
  cleanup.push(() => {
    release();
    resume.open();
  });
  return { attaching: attaching.promise, resume: resume.open };
}

const responderOf = (kernel: object) => Reflect.get(kernel, "takeover") as WorkspaceTakeover;
/** A retirement holds diskfs mounts while it settles the ones attaching. */
const mountsHeld = (kernel: object) => Reflect.get(kernel, "mountsHeld") === true;

test("a mount that finishes while takeover drains must commit before any disk closes", async () => {
  withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const first = await workspaces.create({ name: "first" });
  const late = await workspaces.create({ name: "late" });
  const { fs, fake, mounted } = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: first.id },
  ]);
  const kernel = fake.kernel;
  // The late disk's commit fails only while a takeover retires the runtime.
  const held = holdAttach(kernel, (driver) => {
    const sync = driver.sync.bind(driver);
    driver.sync = (through) =>
      responderOf(kernel).takenOver
        ? Promise.reject(new VfsErrnoError(Errno.EIO, "late commit failed"))
        : sync(through);
  });
  const mounting = fs.mounts.mount(diskMount(late.id, "/late"));
  await held.attaching;
  const takeover = workspaces.requestTakeover(first.id, { timeoutMs: 1_000 });
  // The retirement holds new mounts and waits for this attaching one; only now does it finish.
  await until(() => mountsHeld(kernel), "the retirement to hold mounts");
  held.resume();
  expect(await takeover).toEqual({ status: "busy", reason: "flush-failed" });
  await mounting;
  // The failed commit aborted the takeover before any disk closed: both stay mounted.
  expect(responderOf(kernel).takenOver).toBe(false);
  expect(fs.ownershipLost).toBe(false);
  expect(mounted.map((disk) => disk.workspace)).toEqual([first.id, late.id]);
  const lateRoot = await fs.root("/late");
  await lateRoot.chmod(".", 0o777);
  await lateRoot.close();
  await fs.writeFile("/late/kept.txt", "kept");
  await fs.writeFile("/kept.txt", "kept");
  expect(await fs.readText("/late/kept.txt")).toBe("kept");
  expect(await fs.readText("/kept.txt")).toBe("kept");
});

test("disposal joins no takeover request that arrives while its watches close", async () => {
  withBrowserStorage();
  const timeline: string[] = [];
  recordPosts(timeline);
  const workspaces = createBrowserWorkspacesApi();
  const workspace = await workspaces.create({ name: "disposing" });
  const { fs, fake } = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: workspace.id },
  ]);
  const remote = Reflect.get(fake.kernel, "remote") as { closeWatches(): Promise<void> };
  const closeWatches = remote.closeWatches.bind(remote);
  const watchesClosing = gate();
  const holdWatches = gate();
  remote.closeWatches = async () => {
    remote.closeWatches = closeWatches;
    watchesClosing.open();
    await holdWatches.promise;
    return closeWatches();
  };
  const disposed = fs.dispose();
  await watchesClosing.promise;
  const takeover = workspaces.requestTakeover(workspace.id, { timeoutMs: 500 });
  await Bun.sleep(20);
  holdWatches.open();
  await disposed;
  // Disposal freed the workspace itself; the request found it idle.
  expect(await takeover).toMatchObject({ status: "released" });
  expect(responderOf(fake.kernel).takenOver).toBe(false);
  expect(timeline).toEqual(["posted takeover-request"]);
});

test("a disposing kernel joins no new request to the retirement under way", async () => {
  withBrowserStorage();
  const timeline: string[] = [];
  recordPosts(timeline);
  const workspaces = createBrowserWorkspacesApi();
  const workspace = await workspaces.create({ name: "retiring" });
  const { fs, fake, mounted } = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: workspace.id },
  ]);
  // Hold the driver's disk close: the workspace lock stays held while the retirement closes it.
  const extents = Reflect.get(mounted[0]!.driver, "disk") as { close(): Promise<void> };
  const closeExtents = extents.close.bind(extents);
  const closing = gate();
  // Teardown disposes the runtime too: a failed wait must not leave its disk close held.
  cleanup.push(() => closing.open());
  let closeStarted = false;
  extents.close = async () => {
    closeStarted = true;
    await closing.promise;
    await closeExtents();
  };
  const joined = workspaces.requestTakeover(workspace.id, { timeoutMs: 2_000 });
  await until(() => closeStarted, "the retirement to close the disk");
  const disposed = fs.dispose();
  await until(() => Reflect.get(responderOf(fake.kernel), "closing"), "disposal to fence takeover");
  const late = workspaces.requestTakeover(workspace.id, { timeoutMs: 300 });
  const requests = () => timeline.filter((entry) => entry === "posted takeover-request").length;
  await until(() => requests() >= 2, "the second takeover request");
  await Bun.sleep(20);
  closing.open();
  await disposed;
  expect(await joined).toMatchObject({
    status: "released",
    lastCommit: { kind: "durable", volume: `diskfs:${workspace.id}` },
  });
  expect(await late).toMatchObject({ status: "released" });
  // Only the request joined before disposal began heard from the retiring kernel.
  expect(timeline.filter((entry) => entry === "posted takeover-released")).toHaveLength(1);
});

test("a mount that finishes during disposal starts no takeover responder", async () => {
  const { channels } = withBrowserStorage();
  const fake = new (kernelWorkerClass())();
  const fs = new SharedFilesystem({ storage: "memory", worker: () => fake as unknown as Worker });
  cleanup.push(() => fs.dispose());
  await fs.ready();
  const kernel = fake.kernel;
  const workspace = await issuedWorkspace("disposing-mount-ws");
  // The issuing catalog keeps its own takeover channel open.
  const catalogChannels = channels.get(WORKSPACE_TAKEOVER_CHANNEL)?.size ?? 0;
  const held = holdAttach(kernel);
  const mounting = fs.mounts.mount(diskMount(workspace, "/late"));
  await held.attaching;
  // The page drains before it disposes; the kernel's own disposal must hold without that.
  const disposed = kernel.dispose();
  held.resume();
  expect(await settlesWithin(disposed)).toBe(true);
  expect(await settlesWithin(mounting)).toBe(true);
  expect(responderOf(kernel)).toBeUndefined();
  expect(channels.get(WORKSPACE_TAKEOVER_CHANNEL)?.size ?? 0).toBe(catalogChannels);
});

test("a driver whose root publication faulted leaves no release receipt", async () => {
  const disk = new FaultingMemoryDisk();
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, uid: 1000, gid: 1000 });
  const engine = new VfsEngine();
  await engine.mount({ at: "/", driver });
  const root = await engine.openRoot("/");
  const file = await root.open("unpublished.txt", { access: "write", create: true });
  await file.write(encode("unpublished"));
  await file.close();
  // The root write may have reached the disk before its flush failed.
  disk.faults.failMetaFlush = true;
  expect(await rejection(driver.sync(0n))).toMatchObject({ errno: Errno.EIO });
  await root.close();
  await driver.release();
  expect(driver.isReleased).toBe(true);
  expect(driver.releaseReceipt).toBeUndefined();
});

test("an owner's busy reply after its volume came free declines the takeover", async () => {
  withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const first = await workspaces.create({ name: "first" });
  const second = await workspaces.create({ name: "second" });
  // Takeover closes the last-mounted disk first: `first` is free while `second` still closes.
  const { fs, mounted } = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: second.id },
    { at: "/a", type: "diskfs", workspace: first.id, createMountPoint: true },
  ]);
  const index = mounted.findIndex((disk) => disk.workspace === second.id);
  const failing = mounted[index]!;
  mounted[index] = {
    ...failing,
    closeDisk: async () => {
      await Bun.sleep(200);
      await failing.closeDisk();
      throw new VfsErrnoError(Errno.EIO, "close failed");
    },
  };
  const result = await workspaces.requestTakeover(first.id, { timeoutMs: 2_000 });
  expect(result).toEqual({ status: "busy", reason: "flush-failed" });
  expect(fs.ownershipLost).toBe(true);
});

// Takeover responder precedence and late-reply arbitration.

test("a mount that finishes while takeover quiesces answers a request for its workspace", async () => {
  withBrowserStorage();
  const timeline: string[] = [];
  recordPosts(timeline);
  const workspaces = createBrowserWorkspacesApi();
  const first = await workspaces.create({ name: "first" });
  const late = await workspaces.create({ name: "late" });
  const blocker = await workspaces.create({ name: "blocker" });
  const { fs, fake } = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: first.id },
  ]);
  const kernel = fake.kernel;
  // The late disk's commit fails only while a takeover retires the runtime.
  const lateHeld = holdAttach(kernel, (driver) => {
    const sync = driver.sync.bind(driver);
    driver.sync = (through) =>
      responderOf(kernel).takenOver
        ? Promise.reject(new VfsErrnoError(Errno.EIO, "late commit failed"))
        : sync(through);
  });
  const lateMount = fs.mounts.mount(diskMount(late.id, "/late"));
  await lateHeld.attaching;
  // A second admitted mount keeps quiescing after the late mount finished.
  const blockerHeld = holdAttach(kernel);
  const blockerMount = fs.mounts.mount(diskMount(blocker.id, "/blocker"));
  await blockerHeld.attaching;
  const takeover = workspaces.requestTakeover(first.id, { timeoutMs: 1_000 });
  await until(() => mountsHeld(kernel), "the retirement to hold mounts");
  lateHeld.resume();
  await lateMount;
  const lateTakeover = workspaces.requestTakeover(late.id, { timeoutMs: 500 });
  const requests = () => timeline.filter((entry) => entry === "posted takeover-request").length;
  await until(() => requests() >= 2, "the late workspace's takeover request");
  await Bun.sleep(20);
  blockerHeld.resume();
  await blockerMount;
  // The late workspace joined the retirement, so its requester hears the failed commit.
  expect(await lateTakeover).toEqual({ status: "busy", reason: "flush-failed" });
  expect(await takeover).toEqual({ status: "busy", reason: "flush-failed" });
  expect(responderOf(kernel).takenOver).toBe(false);
  expect(fs.ownershipLost).toBe(false);
});

/** An in-memory coordination bus delivering each post to every subscriber on a later task. */
function coordinationBus() {
  const listeners = new Set<(message: CoordinationMessage) => void>();
  const deliver = (message: CoordinationMessage) => {
    for (const listener of Array.from(listeners)) listener(message);
  };
  const post = (message: CoordinationMessage) => setTimeout(deliver, 0, message);
  return {
    post,
    channel: {
      postMessage: post,
      subscribe(listener: (message: CoordinationMessage) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      close() {},
    },
  };
}

const receiptOnWire = (commit: bigint) => ({
  volume: "vol",
  commit: commit.toString(),
  throughMutation: commit.toString(),
});

/** Run `onRetry(requestId, probe)` on each probe after the first EBUSY triggers a takeover request. */
function scriptedProbe(
  bus: ReturnType<typeof coordinationBus>,
  onRetry: (requestId: string, probe: number) => Promise<void>,
): () => Promise<void> {
  let requestId: string | undefined;
  bus.channel.subscribe((message) => {
    if (message.kind === "takeover-request") requestId = message.requestId;
  });
  let probes = 0;
  return async () => {
    probes += 1;
    if (probes === 1) throw new VfsErrnoError(Errno.EBUSY, "held");
    await until(() => requestId !== undefined, "the takeover request");
    return onRetry(requestId!, probes);
  };
}

/**
 * Answer the next takeover request with `replies` while the requester's free probe is pending,
 * and optional `afterProbe` messages once `probeFree` has returned.
 */
/** The newer owner's refusal: its flush failed, so it keeps the volume. */
const nextOwnerBusy = (requestId: string): CoordinationMessage => ({
  kind: "takeover-busy",
  requestId,
  volumeId: "vol",
  ownerId: "next",
  refusal: "flush-failed",
  reason: "flush failed",
});

/** A release request over `channel` ends in the newer owner's flush-failed decline. */
async function expectFlushFailedDecline(
  channel: ConstructorParameters<typeof TakeoverCoordinator>[0],
  probeFree: Parameters<TakeoverCoordinator["requestRelease"]>[2],
): Promise<void> {
  const coordinator = new TakeoverCoordinator(channel);
  const declined = await rejection(
    coordinator.requestRelease("vol", "requester", probeFree, { graceMs: 1_000 }),
  );
  expect(declined).toBeInstanceOf(TakeoverDeclinedError);
  expect(declined).toMatchObject({ reason: "flush-failed" });
  coordinator.close();
}

function repliesDuringProbe(
  bus: ReturnType<typeof coordinationBus>,
  replies: (requestId: string) => readonly CoordinationMessage[],
  afterProbe?: (requestId: string) => readonly CoordinationMessage[],
): () => Promise<void> {
  return scriptedProbe(bus, async (id) => {
    for (const reply of replies(id)) bus.post(reply);
    await Bun.sleep(20);
    if (!afterProbe) return;
    setTimeout(() => {
      for (const reply of afterProbe(id)) bus.post(reply);
    }, 30);
  });
}

test("an explicit decline wins over another owner's release reply", async () => {
  const bus = coordinationBus();
  const probeFree = repliesDuringProbe(bus, (requestId) => [
    {
      kind: "takeover-released",
      requestId,
      volumeId: "vol",
      ownerId: "retired",
      receipt: receiptOnWire(4n),
    },
    nextOwnerBusy(requestId),
  ]);
  await expectFlushFailedDecline(bus.channel, probeFree);
});

test("a retired owner's late release reply keeps the newer owner's receipt", async () => {
  const bus = coordinationBus();
  const released = (requestId: string, ownerId: string, commit: bigint): CoordinationMessage => ({
    kind: "takeover-released",
    requestId,
    volumeId: "vol",
    ownerId,
    receipt: receiptOnWire(commit),
  });
  const probeFree = repliesDuringProbe(bus, (requestId) => [
    released(requestId, "next", 9n),
    released(requestId, "retired", 4n),
  ]);
  const coordinator = new TakeoverCoordinator(bus.channel);
  const result = await coordinator.requestRelease("vol", "requester", probeFree, {
    graceMs: 1_000,
  });
  expect(result.released).toMatchObject({ commit: 9n });
  coordinator.close();
});

// Multi-owner takeover reply ordering.

/** Both owners acknowledge the request, and the retired one releases first. */
const retiredBeforeNext = (requestId: string): readonly CoordinationMessage[] => [
  { kind: "takeover-ack", requestId, volumeId: "vol", ownerId: "retired" },
  { kind: "takeover-ack", requestId, volumeId: "vol", ownerId: "next" },
  {
    kind: "takeover-released",
    requestId,
    volumeId: "vol",
    ownerId: "retired",
    receipt: receiptOnWire(4n),
  },
];

test("an earlier release reply waits for an acknowledging owner's later decline", async () => {
  const bus = coordinationBus();
  const probeFree = repliesDuringProbe(bus, retiredBeforeNext, (requestId) => [
    nextOwnerBusy(requestId),
  ]);
  await expectFlushFailedDecline(bus.channel, probeFree);
});

test("an earlier release reply waits for an acknowledging owner's newer receipt", async () => {
  const bus = coordinationBus();
  const probeFree = repliesDuringProbe(bus, retiredBeforeNext, (requestId) => [
    {
      kind: "takeover-released",
      requestId,
      volumeId: "vol",
      ownerId: "next",
      receipt: receiptOnWire(9n),
    },
  ]);
  const coordinator = new TakeoverCoordinator(bus.channel);
  const result = await coordinator.requestRelease("vol", "requester", probeFree, {
    graceMs: 1_000,
  });
  expect(result.released).toMatchObject({ commit: 9n });
  coordinator.close();
});

/** Record the `kind` of every BroadcastChannel message posted for `volumeId`. */
function recordVolumePosts(volumeId: string): string[] {
  const kinds: string[] = [];
  const prototype = BroadcastChannel.prototype;
  const origPost = prototype.postMessage;
  prototype.postMessage = function (this: BroadcastChannel, message: unknown) {
    origPost.call(this, message);
    const msg = message as { readonly kind: string; readonly volumeId?: string };
    if (msg.volumeId === volumeId) kinds.push(msg.kind);
  };
  cleanup.push(() => {
    prototype.postMessage = origPost;
  });
  return kinds;
}

test("a retiring kernel stops answering for a workspace once its disk closes", async () => {
  withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const first = await workspaces.create({ name: "first" });
  const second = await workspaces.create({ name: "second" });
  const third = await workspaces.create({ name: "third" });
  const firstMessages = recordVolumePosts(first.id);
  // Kernel 1 mounts `second` then `first`; retirement closes `first` first while `second` is held.
  const firstOwner = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: second.id },
    { at: "/a", type: "diskfs", workspace: first.id, createMountPoint: true },
  ]);
  const secondGate = gate();
  cleanup.push(() => secondGate.open());
  let secondCloseStarted = false;
  holdClose(firstOwner.mounted, second.id, () => {
    secondCloseStarted = true;
    return secondGate.promise;
  });
  const firstTakeover = workspaces.requestTakeover(second.id, { timeoutMs: 2_000 });
  // Once `second` starts closing, `first` has already closed and freed its workspace lock.
  await until(() => secondCloseStarted, "kernel 1 to reach second disk close");
  // Kernel 2 acquires `first` while kernel 1 is still retiring `second`, and fails closing `third`.
  const nextOwner = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: third.id },
    { at: "/a", type: "diskfs", workspace: first.id, createMountPoint: true },
  ]);
  const thirdIdx = nextOwner.mounted.findIndex((disk) => disk.workspace === third.id);
  const thirdDisk = nextOwner.mounted[thirdIdx]!;
  nextOwner.mounted[thirdIdx] = {
    ...thirdDisk,
    closeDisk: async () => {
      await Bun.sleep(80);
      await thirdDisk.closeDisk();
      throw new VfsErrnoError(Errno.EIO, "next owner close failed");
    },
  };
  const nextTakeover = workspaces.requestTakeover(first.id, { timeoutMs: 2_000 });
  // Let kernel 1 finish retiring BEFORE kernel 2 fails closing `third`.
  await Bun.sleep(10);
  secondGate.open();
  expect(await firstTakeover).toMatchObject({ status: "released" });
  // Kernel 1 must NOT have answered for `first`; only kernel 2 acknowledged and declined it.
  expect(await nextTakeover).toEqual({ status: "busy", reason: "flush-failed" });
  expect(firstMessages).toEqual(["takeover-request", "takeover-ack", "takeover-busy"]);
});

// Detached-disk close races during takeover quiesce.

test("a detached disk that finishes closing during quiesce stops claiming ownership", async () => {
  withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const first = await workspaces.create({ name: "first" });
  const detachedWs = await workspaces.create({ name: "detached-quiesce" });
  const blocker = await workspaces.create({ name: "blocker" });
  const firstOwner = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: first.id },
    { at: "/b", type: "diskfs", workspace: detachedWs.id, createMountPoint: true },
  ]);
  // Fail closing `first` on kernel 1 so joining a successor's request would wrongly decline it.
  const firstIdx = firstOwner.mounted.findIndex((disk) => disk.workspace === first.id);
  const firstDisk = firstOwner.mounted[firstIdx]!;
  firstOwner.mounted[firstIdx] = {
    ...firstDisk,
    closeDisk: async () => {
      await firstDisk.closeDisk();
      throw new VfsErrnoError(Errno.EIO, "kernel 1 unrelated disk close failed");
    },
  };
  // Hold an attaching mount so kernel 1's retirement stays open while the detached disk closes.
  const blockerHeld = holdAttach(firstOwner.fake.kernel);
  const blockerMount = firstOwner.fs.mounts.mount(diskMount(blocker.id, "/blocker"));
  await blockerHeld.attaching;
  // Detach `/b`, hold its extents close behind a gate, and start closing its last reference.
  const detachedDisk = firstOwner.mounted.find((disk) => disk.workspace === detachedWs.id)!;
  const extents = Reflect.get(detachedDisk.driver, "disk") as { close(): Promise<void> };
  const closeExtents = extents.close.bind(extents);
  const detachedCloseGate = gate();
  cleanup.push(() => detachedCloseGate.open());
  let detachedCloseStarted = false;
  extents.close = async () => {
    detachedCloseStarted = true;
    await detachedCloseGate.promise;
    await closeExtents();
  };
  const detached = await firstOwner.fs.root("/b");
  const mount = firstOwner.fs.mounts
    .list()
    .find((info) => new TextDecoder().decode(info.at) === "/b");
  await firstOwner.fs.mounts.unmount(mount!.id, { detach: true });
  const closingDetached = detached.close();
  await until(() => detachedCloseStarted, "detached disk close to start");
  // Start retiring kernel 1 while `blocker` keeps it waiting and `detachedWs` is still closing.
  const firstTakeover = workspaces.requestTakeover(first.id, { timeoutMs: 2_000 });
  await until(() => mountsHeld(firstOwner.fake.kernel), "kernel 1 retirement to start");
  // Now let `detachedWs` finish closing and leave `retiringDisks` while the retirement waits.
  detachedCloseGate.open();
  await closingDetached;
  // A successor acquires `detachedWs` while kernel 1 still waits on `blocker`.
  const successor = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: detachedWs.id },
  ]);
  await successor.fs.writeFile("/from-successor.txt", "ok");
  const detachedMessages = recordVolumePosts(detachedWs.id);
  const successorTakeover = workspaces.requestTakeover(detachedWs.id, { timeoutMs: 2_000 });
  // Keep kernel 1 inside quiesce until the takeover request is delivered and acknowledged.
  await until(
    () => detachedMessages.includes("takeover-ack"),
    "successor to acknowledge takeover while kernel 1 is still quiescing",
  );
  blockerHeld.resume();
  await blockerMount.catch(() => {});
  expect(await firstTakeover).toEqual({ status: "busy", reason: "flush-failed" });
  // Kernel 1 must not have joined or declined the successor's takeover of `detachedWs`.
  expect(await successorTakeover).toMatchObject({
    status: "released",
    lastCommit: { kind: "durable", volume: `diskfs:${detachedWs.id}` },
  });
  expect(detachedMessages).toEqual(["takeover-request", "takeover-ack", "takeover-released"]);
});

/**
 * Retired owner replies before a still-busy probe proves a successor holds the lock; the successor
 * then frees the lock and posts its ACK + final reply only after the free probe returns.
 */
function staleBeforeBusyProbe(
  bus: ReturnType<typeof coordinationBus>,
  afterFreeProbe: (requestId: string) => readonly CoordinationMessage[],
): () => Promise<void> {
  return scriptedProbe(bus, async (id, probes) => {
    if (probes === 2) {
      bus.post({
        kind: "takeover-released",
        requestId: id,
        volumeId: "vol",
        ownerId: "retired",
        receipt: receiptOnWire(4n),
      });
      await Bun.sleep(15);
      throw new VfsErrnoError(Errno.EBUSY, "held by successor");
    }
    if (probes === 3) {
      // Still held by the successor in a fresh probe started AFTER retired already posted release.
      throw new VfsErrnoError(Errno.EBUSY, "still held by successor");
    }
    // Probe 4 finds the volume free BEFORE the successor's ACK arrives on BroadcastChannel.
    setTimeout(() => {
      bus.post({ kind: "takeover-ack", requestId: id, volumeId: "vol", ownerId: "next" });
      for (const reply of afterFreeProbe(id)) bus.post(reply);
    }, 30);
  });
}

test("stale release before a busy probe waits even if successor ACK arrives after free probe (decline)", async () => {
  const bus = coordinationBus();
  const probeFree = staleBeforeBusyProbe(bus, (requestId) => [nextOwnerBusy(requestId)]);
  await expectFlushFailedDecline(bus.channel, probeFree);
});

test("stale release before a busy probe waits even if successor ACK arrives after free probe (newer receipt)", async () => {
  const bus = coordinationBus();
  const probeFree = staleBeforeBusyProbe(bus, (requestId) => [
    {
      kind: "takeover-released",
      requestId,
      volumeId: "vol",
      ownerId: "next",
      receipt: receiptOnWire(9n),
    },
  ]);
  const coordinator = new TakeoverCoordinator(bus.channel);
  const result = await coordinator.requestRelease("vol", "requester", probeFree, {
    graceMs: 1_000,
  });
  expect(result.released).toMatchObject({ commit: 9n });
  coordinator.close();
});

// Concurrent takeover probe lock sharing.

/** Buffer `expected` distinct `takeover-released` receipts for `volumeId`, then flush all callbacks together. */
function batchReceiptDeliveries(volumeId: string, expected: number): () => number {
  const proto = BroadcastChannel.prototype;
  const origAdd = proto.addEventListener;
  const origRemove = proto.removeEventListener;
  const wrapped = new WeakMap<EventListenerOrEventListenerObject, EventListener>();
  const queued: (() => void)[] = [];
  const seenRequests = new Set<string>();
  let flushing = false;
  let delivered = 0;
  cleanup.push(() => {
    for (const deliver of queued.splice(0)) deliver();
    proto.addEventListener = origAdd;
    proto.removeEventListener = origRemove;
  });
  const wrap =
    (channel: BroadcastChannel, listener: EventListener): EventListener =>
    (event) => {
      const msg = (event as MessageEvent).data as {
        readonly kind?: string;
        readonly volumeId?: string;
        readonly requestId?: string;
      };
      if (msg?.kind !== "takeover-released" || msg.volumeId !== volumeId || !msg.requestId) {
        listener.call(channel, event);
        return;
      }
      queued.push(() => listener.call(channel, event));
      seenRequests.add(msg.requestId);
      if (flushing || seenRequests.size < expected) return;
      flushing = true;
      queueMicrotask(() => {
        for (const deliver of queued.splice(0)) deliver();
        delivered = expected;
      });
    };
  proto.addEventListener = function (
    this: BroadcastChannel,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (type !== "message" || typeof listener !== "function") {
      return origAdd.call(this, type, listener, options);
    }
    const fn = wrap(this, listener);
    wrapped.set(listener, fn);
    return origAdd.call(this, type, fn, options);
  };
  proto.removeEventListener = function (
    this: BroadcastChannel,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) {
    const fn = wrapped.get(listener) ?? listener;
    return origRemove.call(this, type, fn, options);
  };
  return () => delivered;
}

test("concurrent takeover probes share the availability lock and keep the owner's receipt", async () => {
  const { idb, locks } = withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const workspace = await workspaces.create({ name: "concurrent-probes" });
  const { mounted } = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: workspace.id },
  ]);
  const messages = recordVolumePosts(workspace.id);
  const deliveredReceipts = batchReceiptDeliveries(workspace.id, 2);
  // Hold the driver's extents close so the workspace lock stays held until both requests join.
  const extents = Reflect.get(mounted[0]!.driver, "disk") as { close(): Promise<void> };
  const closeExtents = extents.close.bind(extents);
  const releaseGate = gate();
  cleanup.push(() => releaseGate.open());
  extents.close = async () => {
    await releaseGate.promise;
    await closeExtents();
  };
  // Keep probes busy until both receipts are processed, then force the two probes to overlap.
  const origRequest = locks.request.bind(locks);
  const overlap = gate();
  cleanup.push(() => overlap.open());
  let releasing = false;
  let postReleaseProbes = 0;
  locks.request = (name, options, callback) => {
    if (!options.ifAvailable || !releasing) return origRequest(name, options, callback);
    if (deliveredReceipts() < 2) return Promise.resolve().then(() => callback(null));
    postReleaseProbes += 1;
    const probeNumber = postReleaseProbes;
    return origRequest(name, options, async (lock) => {
      if (probeNumber === 1) await overlap.promise;
      if (probeNumber === 2) overlap.open();
      return callback(lock);
    });
  };
  const opens = idb.opened.length;
  const takeovers = Promise.all([
    workspaces.requestTakeover(workspace.id, { timeoutMs: 300 }),
    workspaces.requestTakeover(workspace.id, { timeoutMs: 300 }),
  ]);
  await until(
    () => messages.filter((kind) => kind === "takeover-ack").length >= 2,
    "both takeover requests to be acknowledged",
  );
  releasing = true;
  releaseGate.open();
  const results = await takeovers;
  expect(postReleaseProbes).toBeGreaterThanOrEqual(2);
  for (const result of results) {
    expect(result).toMatchObject({
      status: "released",
      lastCommit: { kind: "durable", volume: `diskfs:${workspace.id}` },
    });
  }
  // Every requester used the owner's receipt: none invalidated it or opened IndexedDB.
  expect(idb.opened.slice(opens)).toEqual([]);
});

test("mid-open dispose cancels a hung IndexedDB open, closes a late DB, and frees the workspace", async () => {
  const { idb, locks } = withBrowserStorage();
  const origOpen = idb.open.bind(idb);
  let held = false;
  let deliverLateSuccess: (() => void) | undefined;
  let lateDbClosed = false;
  idb.open = (name: string) => {
    if (held || !name.startsWith("waffle-diskfs-")) return origOpen(name);
    held = true;
    const req: {
      result: { close(): void };
      error: null;
      transaction: null;
      onsuccess: ((event: Event) => void) | null;
      onerror: ((event: Event) => void) | null;
      onupgradeneeded: ((event: IDBVersionChangeEvent) => void) | null;
    } = {
      result: {
        close() {
          lateDbClosed = true;
        },
      },
      error: null,
      transaction: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
    };
    deliverLateSuccess = () => req.onsuccess?.(new Event("success"));
    return req as unknown as ReturnType<typeof origOpen>;
  };
  const Kernel = kernelWorkerClass();
  const runtime = createRuntime({
    filesystem: { storage: "indexeddb", name: "hung-open-ws" },
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  cleanup.push(() => runtime.dispose());
  await until(() => held, "IndexedDB open to stall");
  expect(runtime.filesystem.state.status).toBe("opening");
  expect(await settlesWithin(runtime.dispose())).toBe(true);
  expect(runtime.disposed).toBe(true);
  expect(locks.held("waffle-diskfs-lock-hung-open-ws")).toBe(false);
  // A late success arriving after cancellation must close its database immediately.
  deliverLateSuccess?.();
  expect(lateDbClosed).toBe(true);
  // A replacement runtime on the same workspace opens cleanly.
  const replacement = createRuntime({
    filesystem: { storage: "indexeddb", name: "hung-open-ws" },
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  cleanup.push(() => replacement.dispose());
  await replacement.filesystem.ready();
  await replacement.filesystem.writeFile("/ok.txt", "restarted");
  expect(await replacement.filesystem.readText("/ok.txt")).toBe("restarted");
});

test("page-side readFile enforces file read and directory search modes", async () => {
  const { fs } = inRealm();
  await fs.ready();
  await fs.writeFile("/modes/read-denied", "secret");
  await fs.writeFile("/modes/read-only", "visible");
  await fs.writeFile("/modes/no-search/child", "hidden");
  const root = await fs.root("/");
  await root.chmod("modes/read-denied", 0o200);
  await root.chmod("modes/read-only", 0o400);
  await root.chmod("modes/no-search", 0o600);
  expect(await rejection(fs.readFile("/modes/read-denied"))).toMatchObject({ errno: Errno.EACCES });
  expect(await rejection(fs.readFile("/modes/no-search/child"))).toMatchObject({
    errno: Errno.EACCES,
  });
  expect(await fs.readText("/modes/read-only")).toBe("visible");
  await root.chmod("modes/read-denied", 0o600);
  expect(await fs.readText("/modes/read-denied")).toBe("secret");
  await root.close();
});

test("reloadGraceMs does not misreport a post-lock IndexedDB failure as EBUSY", async () => {
  const { idb } = withBrowserStorage();
  const origOpen = idb.open.bind(idb);
  idb.open = (name: string) => {
    if (!name.startsWith("waffle-diskfs-")) return origOpen(name);
    const req: {
      result: undefined;
      error: DOMException | null;
      transaction: null;
      onsuccess: ((event: Event) => void) | null;
      onerror: ((event: Event) => void) | null;
      onupgradeneeded: ((event: IDBVersionChangeEvent) => void) | null;
    } = {
      result: undefined,
      error: new DOMException("disk read boom", "UnknownError"),
      transaction: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
    };
    setTimeout(() => req.onerror?.(new Event("error")), 45);
    return req as unknown as ReturnType<typeof origOpen>;
  };
  const Kernel = kernelWorkerClass();
  const runtime = createRuntime({
    filesystem: { storage: "indexeddb", name: "post-lock-fail-ws" },
    workspaceOwnership: { onBusy: "error", reloadGraceMs: 15 },
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  cleanup.push(() => runtime.dispose());
  const err = await rejection(runtime.filesystem.ready());
  expect(String(err)).toContain("disk read boom");
  expect(err).not.toMatchObject({ code: "WORKSPACE_BUSY" });
});

test("OPFS disposal cancels hung legacy probe, hung bootstrap, and cancelled handshakes without leaking handles", async () => {
  const probeStorage = withBrowserStorage();
  const origStorage = navigator.storage;
  const hungDir = new Promise<FileSystemDirectoryHandle>(() => {});
  let probeEntered = false;
  Object.defineProperty(navigator, "storage", {
    configurable: true,
    value: {
      getDirectory: () => {
        probeEntered = true;
        return hungDir;
      },
    },
  });
  cleanup.push(() => {
    Object.defineProperty(navigator, "storage", { configurable: true, value: origStorage });
  });
  cleanup.push(useKernelWorkerLocation());
  const Kernel = kernelWorkerClass();
  // A named root outside the catalog reaches the OPFS legacy probe under its workspace lock.
  const probeStalled = createRuntime({
    filesystem: { storage: "opfs", name: "opfs-probe-hang" },
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  cleanup.push(() => probeStalled.dispose());
  await until(() => probeEntered, "the OPFS legacy probe to call getDirectory()");
  expect(probeStorage.locks.held("waffle-diskfs-lock-opfs-probe-hang")).toBe(true);
  expect(await settlesWithin(probeStalled.dispose())).toBe(true);
  expect(probeStorage.locks.held("waffle-diskfs-lock-opfs-probe-hang")).toBe(false);

  // Restore clean storage probe, then cancel two hung OPFS handshakes and confirm a third open succeeds.
  Object.defineProperty(navigator, "storage", { configurable: true, value: undefined });
  const { OpfsExtentDisk } = await import("../vfs/diskfs/opfs-disk.js");
  for (let i = 0; i < 3; i++) {
    const ch = new MessageChannel();
    const ac = new AbortController();
    const pending = OpfsExtentDisk.open({
      port: ch.port1,
      dirName: `opfs-cancel-${i}`,
      incarnation: 1,
      signal: ac.signal,
    });
    await Bun.sleep(5);
    ac.abort(new VfsErrnoError(Errno.ECANCELED, "cancelled"));
    expect(await rejection(pending)).toMatchObject({ errno: Errno.ECANCELED });
    ch.port1.close();
    ch.port2.close();
  }
  // A 4th handshake answers immediately and must not fail EMFILE (32-handle runtime budget).
  const okChannel = new MessageChannel();
  okChannel.port2.onmessage = (event: MessageEvent) => {
    const req = event.data as { id: number; kind: string };
    okChannel.port2.postMessage({ id: req.id, ok: true });
  };
  const disk = await OpfsExtentDisk.open({
    port: okChannel.port1,
    dirName: "opfs-healthy-after-cancels",
    incarnation: 1,
  });
  await disk.close();
  okChannel.port1.close();
  okChannel.port2.close();

  // Hung OPFS bootstrap I/O after the handshake must settle on disposal without queueing close.
  const { locks } = withBrowserStorage();
  const stalledIo = new MessageChannel();
  let bootstrapReadSeen = false;
  stalledIo.port2.onmessage = (event: MessageEvent) => {
    const req = event.data as { id: number; kind: string };
    if (req.kind === "open") {
      stalledIo.port2.postMessage({ id: req.id, ok: true });
      return;
    }
    // Stall the first bootstrap metadata read (leaving any subsequent close queued behind it).
    bootstrapReadSeen = true;
  };
  const opfsKernel = new Kernel();
  const opfsInit = opfsKernel.request({
    type: "init",
    config: {
      mounts: [
        {
          at: "/",
          type: "diskfs",
          workspace: "opfs-boot-io-hang",
          backend: "opfs",
          opfsPort: stalledIo.port1,
        },
      ],
    },
  });
  opfsInit.catch(() => {});
  await until(() => bootstrapReadSeen, "OPFS bootstrap I/O request to arrive");
  expect(locks.held("waffle-diskfs-lock-opfs-boot-io-hang")).toBe(true);
  expect(await settlesWithin(opfsKernel.request({ type: "dispose" }))).toBe(true);
  expect(locks.held("waffle-diskfs-lock-opfs-boot-io-hang")).toBe(false);
  stalledIo.port2.close();
  // Confirm handle budget was released by opening a healthy OPFS disk afterwards.
  const verifyChannel = new MessageChannel();
  verifyChannel.port2.onmessage = (event: MessageEvent) => {
    const req = event.data as { id: number };
    verifyChannel.port2.postMessage({ id: req.id, ok: true });
  };
  const healthyAfterBootCancel = await OpfsExtentDisk.open({
    port: verifyChannel.port1,
    dirName: "opfs-after-boot-io-cancel",
    incarnation: 1,
  });
  await healthyAfterBootCancel.close();
  verifyChannel.port1.close();
  verifyChannel.port2.close();
});

test("a lane admission still in flight settles when the page stops the kernel itself", async () => {
  const { fs, fake } = await ledgerRealm();
  // The kernel took the lane, but this page stops it before the reply: no reply can come now.
  dropReplies(fake, "attachAuthorityLane");
  const lane = fs.openSpawnLane(() => {});
  await until(() => laneCount(fake) === 1, "the kernel's admission of the owner's lane");
  const { admission } = authorityLane(fs);
  // Disposal that stops waiting on the kernel (#911) stops it directly, without its dispose reply.
  (Reflect.get(fs, "stopKernel") as () => void).call(fs);
  expect(await settlesWithin(admission)).toBe(true);
  expect(await settlesWithin(fs.fenceSpawnLane(lane.laneId))).toBe(true);
  fs.releaseSpawnLane(lane.laneId);
  expect(authorityLaneCount(fs)).toBe(0);
});

/** An owner Worker whose terminate returns at once, while its exit is proven only by `exit()`. */
function slowExitOwnerWorker() {
  const worker = new InProcessOwnerWorker();
  let onclose: ((event: Pick<Event, "isTrusted">) => void) | undefined;
  worker.addEventListener = (type: string, listener: (event: Pick<Event, "isTrusted">) => void) => {
    if (type === "close") onclose = listener;
  };
  const terminate = worker.terminate.bind(worker);
  let stopRequested = false;
  worker.terminate = () => {
    stopRequested = true;
  };
  const exit = () => {
    expect(stopRequested).toBe(true);
    worker.terminate = terminate;
    terminate();
    onclose?.({ isTrusted: true });
  };
  return { worker, exit };
}

test("a returned owner terminate releases no authority lane until the owner's exit is proven", async () => {
  const { fs, fake, charges } = await ledgerRealm();
  const { worker, exit } = slowExitOwnerWorker();
  const owner = new ProcessOwnerHost({
    ...pipeFreeOwnerHost,
    worker: () => worker as unknown as Worker,
    kernel: {
      open: (stopped) => fs.openSpawnLane(stopped),
      fence: (laneId) => fs.fenceSpawnLane(laneId),
      release: (laneId) => fs.releaseSpawnLane(laneId),
    },
    allocate: (length) => new SharedArrayBuffer(length),
    allocateGrowable: (initial, maximum) =>
      new SharedArrayBuffer(initial, { maxByteLength: maximum }),
    launch() {},
    fault() {},
  });
  cleanup.push(() => owner.dispose());
  const identity = startOwner(fs, owner);
  const before = charges() - 1;
  expect(await authorityLane(fs).admission).toBe("admitted");
  owner.dispose();
  // The kernel's half is done once it acknowledged the fence and forgot the lane.
  await until(() => laneCount(fake) === 0, "the kernel's fence");
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
  // Chromium can keep running an owner turn after terminate returns: the lane stays charged.
  expect(owner.stopFailure).toBeUndefined();
  expect(authorityLaneCount(fs)).toBe(1);
  expect(charges()).toBe(before + 1);
  exit();
  await until(() => authorityLaneCount(fs) === 0, "the lane's retirement");
  expect(charges()).toBe(before);
  expect(identity.laneId).toBeGreaterThan(0);
});

test("the kernel's half of an authority lane waits for its exit proof, not its terminate", async () => {
  const events: string[] = [];
  const { fs } = stopRecordingRealm(events);
  await fs.ready();
  const lane = fs.openSpawnLane(() => events.push("owner told"));
  expect(await authorityLane(fs).admission).toBe("admitted");
  fs.releaseSpawnLane(lane.laneId);
  // The kernel's terminate returns, but its exit proof is still due.
  const host = Reflect.get(fs, "host") as { stopOwnedWorker(): void | Promise<void> };
  const stop = host.stopOwnedWorker.bind(host);
  const proof = Promise.withResolvers<void>();
  host.stopOwnedWorker = () => {
    stop();
    return proof.promise;
  };
  let retired = false;
  void fs.retire().then(() => (retired = true));
  await until(() => events.includes("kernel stopped"), "the kernel's terminate");
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
  expect(events).toEqual(["kernel stopped"]);
  expect(authorityLaneCount(fs)).toBe(1);
  expect(fs.stopped).toBe(false);
  expect(retired).toBe(false);
  proof.resolve();
  await until(() => retired, "the filesystem's retirement");
  expect(events).toEqual(["kernel stopped", "owner told"]);
  expect(authorityLaneCount(fs)).toBe(0);
  expect(fs.stopped).toBe(true);
});

test("a kernel stop the page asked for keeps the kernel's lifetime watch for its exit proof", async () => {
  // Bun has no Web Locks: hand the owned kernel's client a lock manager to arm its watch on.
  const locks = new FakeLocks();
  const worker = { postMessage() {}, terminate() {} } as unknown as Worker;
  const { client, ready } = VfsWorkerHostClient.createForOwner(
    { mounts: [] },
    worker,
    locks as unknown as LockManager,
  );
  void ready.catch(() => {});
  cleanup.push(() => client.stopExitWatch());
  await until(() => locks.entries(PAGE_CLIENT) > 0, "the lifetime anchors");
  // FakeLocks releases a hold in a promise continuation: count from its snapshot after a task
  // turn, once it has processed any release.
  const held = async () => {
    await Bun.sleep(0);
    const snapshot = await locks.query();
    return snapshot.held?.filter((lock) => lock.clientId === PAGE_CLIENT).length ?? 0;
  };
  const anchors = await held();
  expect(anchors).toBeGreaterThan(0);
  const watch = Reflect.get(client, "lifetimeWatch") as object | undefined;
  expect(watch).toBeDefined();
  client.stopped(new Error("stopped"));
  expect(await held()).toBe(anchors);
  expect(Reflect.get(client, "lifetimeWatch")).toBe(watch);
});

for (const handOut of ["before", "after"] as const)
  test(`an authority lane handed out ${handOut} it opens keeps its charge after both sides let go`, async () => {
    const { fs, charges } = await ledgerRealm();
    // An embedder's kernel or owner Worker received the lane: only its receipt proves it gone.
    if (handOut === "before") fs.handOutLanes();
    const before = charges();
    const lane = fs.openSpawnLane(() => {});
    if (handOut === "after") fs.handOutLanes();
    expect(await authorityLane(fs).admission).toBe("admitted");
    await fs.fenceSpawnLane(lane.laneId);
    fs.releaseSpawnLane(lane.laneId);
    expect(authorityLaneCount(fs)).toBe(0);
    expect(charges()).toBe(before + 1);
  });

test("an authority lane posted to an embedder kernel Worker keeps its charge after both sides let go", async () => {
  const { fs, charges } = await ledgerRealm(true);
  const before = charges();
  const lane = fs.openSpawnLane(() => {});
  expect(await authorityLane(fs).admission).toBe("admitted");
  await fs.fenceSpawnLane(lane.laneId);
  fs.releaseSpawnLane(lane.laneId);
  expect(authorityLaneCount(fs)).toBe(0);
  expect(charges()).toBe(before + 1);
});

for (const request of ["admission", "fence"] as const)
  test(`a terminated kernel whose exit is unproven is never sent an authority lane ${request}`, async () => {
    const { fs, fake } = inRealm();
    await fs.ready();
    const early = request === "fence" ? fs.openSpawnLane(() => {}) : undefined;
    if (early) expect(await authorityLane(fs).admission).toBe("admitted");
    // The kernel's terminate returns, but its exit proof is still due.
    const host = Reflect.get(fs, "host") as { stopOwnedWorker(): void | Promise<void> };
    const stop = host.stopOwnedWorker.bind(host);
    const proof = Promise.withResolvers<void>();
    host.stopOwnedWorker = () => {
      stop();
      return proof.promise;
    };
    // A stop outside disposal, as a refused startup's: the facade is not sealed.
    let retired = false;
    void (Reflect.get(fs, "stopWorkers") as () => Promise<void>)
      .call(fs)
      .then(() => (retired = true));
    expect(Reflect.get(fs, "kernelExit")).toBeDefined();
    const posted: string[] = [];
    const post = fake.postMessage.bind(fake);
    fake.postMessage = (message: KernelWorkerRequest) => {
      posted.push(message.type);
      post(message);
    };
    const lane = early ?? fs.openSpawnLane(() => {});
    if (!early) expect(await authorityLane(fs).admission).toBe("refused");
    if (early) expect(await settlesWithin(fs.fenceSpawnLane(lane.laneId))).toBe(true);
    expect(posted).toEqual([]);
    fs.releaseSpawnLane(lane.laneId);
    // A lane the kernel never received retires with its owner; one it holds waits for the proof.
    expect(authorityLaneCount(fs)).toBe(early ? 1 : 0);
    proof.resolve();
    await until(() => retired, "the filesystem's retirement");
    expect(authorityLaneCount(fs)).toBe(0);
  });

test("OPFS I/O Worker retirement waits for exit proof before posting retired", async () => {
  const { createPageOpfsIo } = await import("../vfs/worker/opfs-io-host.js");
  const listeners = new Map<string, Set<(event: Event) => void>>();
  let terminateCalls = 0;
  let attachedPort: MessagePort | undefined;
  const fakeWorker = {
    addEventListener(type: string, listener: (event: Event) => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.get(type)?.delete(listener);
    },
    postMessage(message: { readonly type?: string; readonly port?: MessagePort }) {
      if (message.type === "attach-port") attachedPort = message.port;
    },
    terminate() {
      terminateCalls++;
    },
  };
  const io = createPageOpfsIo(fakeWorker as unknown as Worker);
  let retired = false;
  io.mount.opfsControl.onmessage = (event: MessageEvent<unknown>) => {
    if (event.data === "retired") retired = true;
  };
  try {
    expect(attachedPort).toBeDefined();
    io.mount.opfsControl.postMessage("retire");
    await until(() => terminateCalls === 1, "OPFS I/O Worker terminate call");
    // Untrusted close event cannot prove exit.
    for (const listener of Array.from(listeners.get("close") ?? []))
      listener({ isTrusted: false } as Event);
    for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(retired).toBe(false);
    // Repeated stop() returns a pending proof promise until trusted close arrives.
    const stopping = io.stop();
    expect(stopping).toBeInstanceOf(Promise);
    let stopResolved = false;
    void Promise.resolve(stopping).then(() => (stopResolved = true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(stopResolved).toBe(false);
    for (const listener of Array.from(listeners.get("close") ?? []))
      listener({ isTrusted: true } as Event);
    await until(() => retired && stopResolved, "OPFS retirement after trusted close");
    expect(retired).toBe(true);
    expect(stopResolved).toBe(true);
  } finally {
    attachedPort?.close();
    io.mount.opfsPort.close();
    io.mount.opfsControl.close();
  }
});

function fakeOpfsLifetimeWorker(onAttachPort?: () => void) {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const posted: string[] = [];
  let holdArmExit: string | undefined;
  let terminateCalls = 0;
  const worker = {
    addEventListener(type: string, listener: (event: Event) => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.get(type)?.delete(listener);
    },
    postMessage(message: { readonly type?: string; readonly arm?: { readonly exit: string } }) {
      if (message.type) posted.push(message.type);
      if (message.type === "holdLifetime" && message.arm) holdArmExit = message.arm.exit;
      if (message.type === "attach-port") onAttachPort?.();
    },
    terminate() {
      terminateCalls++;
    },
  };
  const replyLifetime = (client: string) => {
    for (const listener of Array.from(listeners.get("message") ?? [])) {
      listener(
        new MessageEvent("message", {
          data: { type: "worker-lifetime", name: holdArmExit, client },
        }),
      );
    }
  };
  return {
    worker: worker as unknown as Worker,
    posted,
    holdArmExit: () => holdArmExit,
    terminateCalls: () => terminateCalls,
    replyLifetime,
  };
}

test("OPFS I/O Worker that loses lifetime proof before attach still posts retired without attaching the port", async () => {
  const { createPageOpfsIo } = await import("../vfs/worker/opfs-io-host.js");
  // LockManager that refuses every anchor request so LifetimeAnchors.awaitExit() reports loss synchronously.
  const refusingLocks: LockManager = {
    request: (_name: string, optionsOrCb: unknown, maybeCb?: unknown) => {
      const cb = (
        typeof optionsOrCb === "function" ? optionsOrCb : maybeCb
      ) as LockGrantedCallback<unknown>;
      return Promise.resolve(cb(null));
    },
    query: async () => ({ held: [], pending: [] }),
  };
  const fake = fakeOpfsLifetimeWorker();
  const io = createPageOpfsIo(fake.worker, refusingLocks);
  const controlMessages: unknown[] = [];
  io.mount.opfsControl.onmessage = (event: MessageEvent<unknown>) => {
    controlMessages.push(event.data);
  };
  try {
    expect(fake.posted).toEqual(["holdLifetime"]);
    expect(fake.holdArmExit()).toBeDefined();
    // Let the refused anchor requests drop so live.size reaches 0 before the reply arrives.
    await Bun.sleep(0);
    fake.replyLifetime("worker-1");
    await until(
      () => controlMessages.includes("lost") && controlMessages.includes("retired"),
      "control peer receives lost and retired",
    );
    expect(fake.posted).toEqual(["holdLifetime"]);
    expect(fake.terminateCalls()).toBe(1);
    expect(controlMessages).toEqual(["lost", "retired"]);
    // Repeated stop() settles immediately since the I/O port was never attached.
    expect(io.stop()).toBeUndefined();
  } finally {
    io.mount.opfsPort.close();
    io.mount.opfsControl.close();
  }
});

test("OPFS I/O Worker whose attach-port transfer throws retires without stranding the kernel", async () => {
  const { createPageOpfsIo } = await import("../vfs/worker/opfs-io-host.js");
  const storage = installFakeBrowserStorage();
  cleanup.push(() => storage.restore());
  let attachAttempts = 0;
  const fake = fakeOpfsLifetimeWorker(() => {
    attachAttempts++;
    throw new DOMException("Port transfer failed", "DataCloneError");
  });
  const io = createPageOpfsIo(fake.worker, storage.locks as unknown as LockManager);
  const controlMessages: unknown[] = [];
  io.mount.opfsControl.onmessage = (event: MessageEvent<unknown>) => {
    controlMessages.push(event.data);
  };
  try {
    expect(fake.holdArmExit()).toBeDefined();
    await Bun.sleep(0);
    fake.replyLifetime("worker-2");
    await until(
      () => controlMessages.includes("lost") && controlMessages.includes("retired"),
      "control peer receives lost and retired after attach-port throw",
    );
    expect(attachAttempts).toBe(1);
    expect(fake.terminateCalls()).toBe(1);
    expect(controlMessages).toEqual(["lost", "retired"]);
    expect(io.stop()).toBeUndefined();
  } finally {
    io.mount.opfsPort.close();
    io.mount.opfsControl.close();
  }
});
