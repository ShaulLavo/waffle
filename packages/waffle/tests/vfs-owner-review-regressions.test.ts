import { afterEach, expect, test } from "bun:test";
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
import type { KernelProcessTable } from "../vfs/kernel/process-table.js";
import { DurableWriteError } from "../vfs/runtime-bridge.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import { LaneState, VfsOwnerLostError, WORD_STATE } from "../vfs/transport/lane-layout.js";
import type { LaneSupervisor } from "../vfs/transport/supervisor.js";
import type { KernelWorkerInitConfig, KernelWorkerRequest } from "../vfs/worker/protocol.js";
import { SocketScopeRegistry, unlinkSocketEntry } from "../vfs/worker/socket-scopes.js";
import { kernelWorkerClass, type KernelWorkerFake } from "./fixtures/runtime-kernel-worker.js";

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
};

function inRealm(options: SharedFilesystemOptions = {}) {
  const Kernel = kernelWorkerClass();
  const fake = new Kernel() as FakeWorker;
  const fs = new SharedFilesystem({
    storage: "memory",
    ...options,
    worker: () => fake as unknown as Worker,
  });
  cleanup.push(() => fs.dispose());
  return { fs, fake, engine: Reflect.get(fake.kernel, "engine") as VfsEngine };
}

function laneCount(fake: KernelWorkerFake): number {
  return (Reflect.get(fake.kernel, "supervisor") as LaneSupervisor).activeLaneCount;
}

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

test("P1 #1: a host write that runs out of space keeps the previous bytes", async () => {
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

test("P1 #1: a replaced file keeps its mode", async () => {
  const { fs, fake } = inRealm();
  await fs.writeFile("/tool", "v1");
  await fake.request({ type: "writeFile", path: "/script", bytes: encode("a"), mode: 0o755 });
  await fs.writeFile("/script", "b");
  expect((await fs.stat("/script"))?.mode).toBe(0o755);
  expect((await fs.stat("/tool"))?.mode).toBe(0o644);
});

test("P1 #1: a host overwrite swaps contents in place and wakes watchers once", async () => {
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

test("P1 #1: a host write through a dangling symlink creates its referent", async () => {
  const fs = realWorker();
  await fs.mkdirp("/dir");
  await fs.host.symlink("target", "/dir/link");
  await fs.writeFile("/dir/link", "made");
  expect(await fs.readText("/dir/target")).toBe("made");
  expect(await fs.lookup("/dir/link")).toMatchObject({ kind: "symlink" });
  await fs.host.symlink("/missing/target", "/broken");
  expect(await rejection(fs.writeFile("/broken", "x"))).toMatchObject({ errno: Errno.ENOENT });
});

test("P1 #1: writeFileDurable resolves only for a durable commit receipt", async () => {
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

test("P1 #2: conditional remove keeps a replacement made after it read the bytes", async () => {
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

test("P1 #3: dispose joins admitted host I/O before the kernel stops", async () => {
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

test("P1 #3: Runtime.dispose surfaces the kernel's final sync barrier failure", async () => {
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

test("P1 #4: a kernel Worker crash fences every call, lane and watch", async () => {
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

// Opening an OPFS disk locks the process-wide OPFS handle budget, which vfs-diskfs-1a configures
// before its first open, so this probe runs in its own process.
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

test("P1 #4: a lost OPFS I/O worker rejects pending and later disk requests", async () => {
  const module = new URL("../vfs/diskfs/opfs-disk.ts", import.meta.url).pathname;
  const probe = Bun.spawn([process.execPath, "-e", OPFS_LOST_PROBE, module], {
    stdout: "pipe",
    stderr: "inherit",
  });
  const output = await new Response(probe.stdout).text();
  expect(await probe.exited).toBe(0);
  expect(JSON.parse(output)).toEqual([Errno.EIO, Errno.EIO, Errno.EIO]);
});

test("P1 #4: the kernel init message carries no dead machineId", async () => {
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
  // P2 #3: a persistent root still gets a volatile, sticky /tmp.
  expect(config!.mounts[0]).toMatchObject({ at: "/", type: "diskfs", backend: "indexeddb" });
  expect(config!.mounts.find((mount) => mount.at === "/tmp")).toEqual({
    at: "/tmp",
    type: "tmpfs",
    rootMode: 0o1777,
    createMountPoint: true,
  });
});

test("P1 #5: lane buffers are reserved in the runtime's shared-memory ledger", async () => {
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

test("P1 #5: thread churn retains no sibling lanes or kernel lane registrations", async () => {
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

async function socketFixture() {
  const engine = new VfsEngine();
  await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o777 }) });
  const root = await engine.openRoot("/");
  await root.mkdir("scope");
  const scope = await root.stat("scope");
  const mountId = engine.listMounts()[0]!.id;
  const directory = { kind: "dir_cap", root: { mountId, rootInode: scope.ino } };
  const processTable = {
    getProcess: () => ({ fds: { listEntries: () => [{ ofd: { resource: directory } }] } }),
  };
  const registry = new SocketScopeRegistry(engine, processTable as unknown as KernelProcessTable);
  return { engine, root, registry };
}

const caller = { uid: 0, gid: 0, groups: [], pid: 7, umask: 0 };

test("P1 #8: a socket scope stays bound to the authenticated directory across a rename", async () => {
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

test("P1 #8: socket unlink keeps a replacement created after its identity check", async () => {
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

test("P1 #10: runtime.filesystem.root serves Spec §12 roots from the kernel Worker", async () => {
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

test("P1 #10: durable publication returns a durable receipt and reconciles", async () => {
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

test("P1 #10 + P2 #3: runtime.mounts lists, mounts, binds and unmounts", async () => {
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

test("P1 #10: createViewPort grants an owner-issued root to connectRuntimeView", async () => {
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

test("P2 #2: host paths resolve `..` after following symlinks", async () => {
  const fs = realWorker();
  await fs.mkdirp("/real/sub");
  await fs.mkdirp("/a");
  await fs.host.symlink("/real/sub", "/a/link");
  await fs.writeFile("/a/link/../file", "canonical");
  expect(await fs.readText("/real/file")).toBe("canonical");
  expect(await fs.readFile("/a/file")).toBeUndefined();
  expect(await fs.stat("/a/link/../file")).toMatchObject({ kind: "file" });
});
