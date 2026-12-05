import { afterEach, expect, test, setDefaultTimeout } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import {
  FilesystemError,
  type WatchBatch,
  type WatchEvent,
  type WatchFileSystem,
} from "../core/filesystem.js";
import { decodePathBytes, encodePathBytes } from "../core/path-bytes.js";
import { Wasi } from "../core/wasi.js";
import { VfsRuntimeClient, revokeVfsIdentity, type VfsConnection } from "../vfs/runtime-bridge.js";
import { createWatchKernel, writeThrough } from "./fixtures/watch-kernel.js";
import type { WatchGuestBatch } from "./fixtures/watch-kernel-guest.js";
import { watchGuest, watchGuestModule, type WatchRecord } from "./fixtures/watch-guest.js";
import {
  CHANGE,
  OVERFLOW,
  RECURSIVE,
  RENAME,
  expectReady,
  guestWatches,
  longQueue,
  settleWatches,
} from "./fixtures/watch-vfs.js";
import { TestVfs } from "./vfs-test-fs.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

function track<T extends { close(): void | Promise<void> }>(value: T): T {
  cleanup.push(() => value.close());
  return value;
}

function harness(hooks: Parameters<typeof guestWatches>[0] = {}) {
  const h = guestWatches(hooks);
  cleanup.push(() => h.fs.close());
  return h;
}

function page(): SharedFilesystem {
  const fs = new SharedFilesystem({
    storage: "memory",
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
  });
  cleanup.push(() => fs.dispose());
  return fs;
}

function guestOf(fs: SharedFilesystem): VfsRuntimeClient {
  const client = new VfsRuntimeClient(fs.fork());
  cleanup.push(() => client.dispose());
  return client;
}

function workerStopped(worker: Worker): Promise<void> {
  return new Promise((resolve) => {
    worker.addEventListener("close", () => resolve(), { once: true });
  });
}

async function stopWorker(
  fs: SharedFilesystem,
  worker: Worker,
  connection: VfsConnection,
  stopped: Promise<void>,
): Promise<void> {
  fs.revoke(connection);
  worker.terminate();
  await stopped;
  fs.reap(connection);
}

function failureRace<T>(pending: Promise<T>, failed: Promise<never>): Promise<T> {
  const result = Promise.race([pending, failed]);
  // An earlier assertion or startup failure can leave a later operation unawaited.
  void result.catch(() => {});
  return result;
}

/** Resolve and retain `path` as an open handle of `client`. */
function retained(client: VfsRuntimeClient | TestVfs, path: string): number {
  const resolved = client.resolve(client.preopen("/"), path.slice(1), true);
  if (typeof resolved === "number" || resolved.node === undefined) {
    throw new FilesystemError(typeof resolved === "number" ? resolved : 44);
  }
  client.retain(resolved.node);
  return resolved.node;
}

/** Create a file through the WASI filesystem API; returns its WASI errno. */
function createErrno(fs: TestVfs, path: string): number {
  const resolved = fs.resolve(fs.preopen("/"), path, false);
  if (typeof resolved === "number") return resolved;
  const created = fs.create(resolved, "file");
  return typeof created === "object" ? created.error : 0;
}

const names = (batch: WatchBatch) => batch.events.map((event) => event.name);

/** Read `id` until `done` accepts the accumulated events, waiting on the lane's watch word. */
function readUntil(
  watches: WatchFileSystem,
  id: number,
  done: (events: readonly WatchEvent[]) => boolean,
  timeout = 2000,
): readonly WatchEvent[] {
  const deadline = performance.now() + timeout;
  let events: readonly WatchEvent[] = [];
  for (;;) {
    const seen = Atomics.load(watches.cells, 3);
    events = events.concat(watches.read(id).events);
    if (done(events)) return events;
    const left = deadline - performance.now();
    if (left <= 0) throw new Error(`watch ${id} did not deliver: ${JSON.stringify(events)}`);
    Atomics.wait(watches.cells, 3, seen, Math.min(left, 50));
  }
}

const named = (name: string | null) => (events: readonly WatchEvent[]) =>
  events.some((event) => event.name === name);

/** A page watch with an inbox; it is armed once a probe write proves registration. */
async function pageWatch(fs: SharedFilesystem, path: string, probe: string, recursive = true) {
  const batches: WatchBatch[] = [];
  let closed = false;
  let wake: (() => void) | undefined;
  const handle = fs.watch(path, {
    recursive,
    onBatch: (batch) => {
      batches.push(batch);
      wake?.();
    },
    onClose: () => {
      closed = true;
      wake?.();
    },
  });
  cleanup.push(() => handle.close());
  const next = async (timeout = 2000): Promise<WatchBatch | undefined> => {
    const deadline = performance.now() + timeout;
    while (!batches.length && !closed && performance.now() < deadline) {
      await new Promise<void>((resolve) => {
        wake = resolve;
        setTimeout(resolve, 20);
      });
    }
    return batches.shift();
  };
  for (let attempt = 0; ; attempt++) {
    if (attempt > 100) throw new Error("page watch never armed");
    await fs.writeFile(probe, new Uint8Array([attempt & 0xff]));
    if (await next(20)) break;
  }
  batches.length = 0;
  return { handle, next, closed: () => closed };
}

test("worker cleanup waits for close before reaping and shares the same completion", async () => {
  const fs = page();
  const connection = fs.fork();
  const worker = new Worker(new URL("./fixtures/watch-lifecycle-worker.ts", import.meta.url).href);
  const stopped = workerStopped(worker);
  try {
    await new Promise<void>((resolve, reject) => {
      worker.onmessage = () => resolve();
      worker.onerror = (event) => reject(event.error ?? new Error(event.message));
    });
    const revocation = new Int32Array(connection.revocations.at(-1)!);
    const stopping = stopWorker(fs, worker, connection, stopped);
    expect(Atomics.load(revocation, 0)).toBe(1);
    await stopping;
    expect(Atomics.load(revocation, 0)).toBe(2);
    await stopWorker(fs, worker, connection, stopped);
  } finally {
    await stopWorker(fs, worker, connection, stopped);
  }
});

for (const stage of ["startup", "delivery"])
  test(`worker ${stage} errors remain observable without orphan rejections`, async () => {
    const url =
      stage === "startup"
        ? new URL("./fixtures/watch-startup-error-worker.ts", import.meta.url)
        : new URL("./fixtures/watch-delivery-error-worker.ts", import.meta.url);
    const worker = new Worker(url.href);
    const stopped = workerStopped(worker);
    const failed = new Promise<never>((_, reject) => {
      worker.onerror = (event) => reject(event.error ?? new Error(event.message));
    });
    let ready!: () => void;
    const started = failureRace(
      new Promise<void>((resolve) => {
        ready = resolve;
      }),
      failed,
    );
    const done = failureRace(new Promise<never>(() => {}), failed);
    worker.onmessage = () => ready();
    try {
      if (stage === "startup") {
        await expect(started).rejects.toThrow("watch worker startup failure");
        return;
      }
      await started;
      await expect(done).rejects.toThrow("watch worker delivery failure");
    } finally {
      worker.terminate();
      await stopped;
    }
  });

test("committed page and guest writes wake an idle page watcher", async () => {
  const fs = page();
  await fs.writeFile("/one", new Uint8Array(65536));
  const guest = guestOf(fs);
  const watch = await pageWatch(fs, "/", "/probe");
  guest.writeFile("/one", new Uint8Array([71]));
  const batch = await watch.next();
  expect(batch?.kind).toBe("events");
  expect(batch?.events).toContainEqual(expect.objectContaining({ type: "change", name: "one" }));
  expect(await fs.readFile("/one")).toEqual(new Uint8Array([71]));
  await fs.writeFile("/one", new Uint8Array([72]));
  expect((await watch.next())?.events.length).toBeGreaterThan(0);
  watch.handle.close();
  await watch.handle.closed;
}, 10000);

test("recursive watches follow hard links and renamed subtrees; a file watch follows its identity", () => {
  const fs = track(new TestVfs());
  const w = fs.watches;
  fs.writeFile("/tree/sub/a", new Uint8Array(16));
  const old = fs.lookupHandle("/tree/sub/a")!;
  fs.retain(old);
  const tree = fs.lookupHandle("/tree")!;
  fs.retain(tree);
  const watch = w.open(tree, true, 0);
  const target = w.open(old, false, 0);
  expect(fs.link(fs.resolveAbsolute("/tree/sub/a"), fs.resolveAbsolute("/tree/sub/b"))).toBe(0);
  settleWatches(w);
  w.read(watch);
  expect(fs.write(old, [new Uint8Array([1])], 0)).toBe(1);
  settleWatches(w);
  expect(names(w.read(watch)).sort()).toEqual(["sub/a", "sub/b"]);
  expect(fs.rename(fs.resolveAbsolute("/tree/sub"), fs.resolveAbsolute("/tree/moved"))).toBe(0);
  settleWatches(w);
  w.read(watch);
  fs.write(old, [new Uint8Array([2])], 0);
  settleWatches(w);
  expect(names(w.read(watch)).sort()).toEqual(["moved/a", "moved/b"]);
  expect(fs.remove("/tree/moved/a")).toBe(true);
  expect(fs.remove("/tree/moved/b")).toBe(true);
  fs.writeFile("/tree/moved/a", new Uint8Array(16));
  const replacement = fs.lookupHandle("/tree/moved/a")!;
  fs.retain(replacement);
  settleWatches(w);
  w.read(target);
  fs.write(replacement, [new Uint8Array([3])], 0);
  settleWatches(w);
  expect(w.read(target).events).toEqual([]);
  w.read(watch);
  fs.write(old, [new Uint8Array([4])], 0);
  settleWatches(w);
  expect(w.read(target).events).toContainEqual(
    expect.objectContaining({ type: "change", name: null }),
  );
  expect(w.read(watch).events).toEqual([]);
  w.close(watch);
  w.close(target);
});

test("overflow is explicit and never fails the committed mutations", () => {
  const fs = track(new TestVfs());
  const w = fs.watches;
  const watch = w.open(fs.preopen("/"), false, 0);
  for (let index = 0; index < 200; index++) fs.writeFile(`/f${index}`, new Uint8Array([index]));
  settleWatches(w);
  expect(w.read(watch).kind).toBe("overflow");
  for (let index = 0; index < 200; index++)
    expect(fs.readFile(`/f${index}`)).toEqual(new Uint8Array([index]));
  w.close(watch);
});

test("closing a page watch settles its waiter and close callback", async () => {
  const fs = page();
  const watch = await pageWatch(fs, "/", "/probe");
  const pending = watch.next(5000);
  watch.handle.close();
  expect(await pending).toBeUndefined();
  expect(watch.closed()).toBe(true);
  await watch.handle.closed;
}, 10000);

test("revocation wakes a guest blocked on its watch word and reads report ECANCELED", async () => {
  const kernel = await createWatchKernel();
  cleanup.push(() => kernel.close());
  const guest = await kernel.spawn();
  const opened = await guest.call({ op: "open", path: "/", recursive: true });
  expect(opened.ok).toBe(true);
  const seq = await guest.call({ op: "seq" });
  if (!seq.ok) throw new Error("seq failed");
  const waiting = guest.call({ op: "wait", from: Number(seq.value), timeout: 5000 });
  await Bun.sleep(20);
  const started = performance.now();
  revokeVfsIdentity(guest.connection);
  const woke = await waiting;
  expect(woke.ok && woke.value !== seq.value).toBe(true);
  expect(performance.now() - started).toBeLessThan(2000);
  expect(await guest.call({ op: "read", id: Number(opened.ok && opened.value) })).toEqual({
    ok: false,
    errno: 11,
  });
}, 10000);

test("closing a rooted capability detaches its watch AbortSignal listener and subscription", async () => {
  const kernel = await createWatchKernel();
  cleanup.push(() => kernel.close());
  const controller = new AbortController();
  const remove = controller.signal.removeEventListener.bind(controller.signal);
  let removed = 0;
  controller.signal.removeEventListener = (
    ...args: Parameters<AbortSignal["removeEventListener"]>
  ) => {
    removed++;
    remove(...args);
  };
  const root = await kernel.engine.openRoot("/");
  root.watch({ signal: controller.signal });
  root.watch();
  expect(kernel.subscriptions()).toBe(2);
  await root.close();
  expect(removed).toBe(1);
  expect(kernel.subscriptions()).toBe(0);
});

test("guest subscriptions receive page and peer append, truncate, metadata and own writes", async () => {
  const fs = page();
  await fs.writeFile("/one", new Uint8Array(65536));
  const guest = guestOf(fs);
  const peer = guestOf(fs);
  const handle = retained(guest, "/one");
  const peerHandle = retained(peer, "/one");
  const w = guest.watches;
  const watch = w.open(guest.preopen("/"), false, 0);
  await fs.writeFile("/one", new Uint8Array([1]));
  expect(readUntil(w, watch, named("one")).length).toBeGreaterThan(0);
  expect(guest.append(handle, [new Uint8Array([2])])).toMatchObject({ written: 1 });
  expect(readUntil(w, watch, named("one")).length).toBeGreaterThan(0);
  expect(peer.resize(peerHandle, 1, true)).toBe(0);
  expect(readUntil(w, watch, named("one")).length).toBeGreaterThan(0);
  expect(peer.setMode(peerHandle, 0o400)).toBe(0);
  expect(readUntil(w, watch, named("one")).length).toBeGreaterThan(0);
  expect(peer.setMode(peerHandle, 0o600)).toBe(0);
  readUntil(w, watch, named("one"));
  expect(guest.write(handle, [new Uint8Array([3])], 0)).toBe(1);
  expect(readUntil(w, watch, named("one")).length).toBeGreaterThan(0);
  w.close(watch);
}, 10000);

test("an entry-bound root's expiry ends its pending watch and detaches the AbortSignal listener", async () => {
  const kernel = await createWatchKernel();
  cleanup.push(() => kernel.close());
  const client = kernel.page();
  await client.mkdir("/w");
  const controller = new AbortController();
  const remove = controller.signal.removeEventListener.bind(controller.signal);
  let removed = 0;
  controller.signal.removeEventListener = (
    ...args: Parameters<AbortSignal["removeEventListener"]>
  ) => {
    removed++;
    remove(...args);
  };
  const root = await kernel.engine.openRoot("/w");
  const iterator = root.watch({ signal: controller.signal })[Symbol.asyncIterator]();
  const pending = iterator.next();
  await client.rename("/w", "/elsewhere");
  expect(await pending).toEqual({ done: false, value: { kind: "gap", reason: "replaced" } });
  expect(await iterator.next()).toEqual({ done: true, value: undefined });
  expect(removed).toBe(1);
  expect(kernel.subscriptions()).toBe(0);
  await root.close();
});

test("AbortSignal ends an armed watch and other processes cannot use its id", async () => {
  const kernel = await createWatchKernel();
  cleanup.push(() => kernel.close());
  const root = await kernel.engine.openRoot("/");
  const controller = new AbortController();
  const iterator = root.watch({ signal: controller.signal })[Symbol.asyncIterator]();
  const pending = iterator.next();
  controller.abort();
  expect(await pending).toEqual({ done: true, value: undefined });
  expect(kernel.subscriptions()).toBe(0);
  const aborted = root.watch({ signal: controller.signal })[Symbol.asyncIterator]();
  expect(await aborted.next()).toEqual({ done: true, value: undefined });
  expect(kernel.subscriptions()).toBe(0);
  const owner = await kernel.spawn();
  const other = await kernel.spawn();
  const opened = await owner.call({ op: "open", path: "/" });
  if (!opened.ok) throw new Error("open failed");
  const id = Number(opened.value);
  expect(await other.call({ op: "read", id })).toEqual({ ok: false, errno: 8 });
  expect(await other.call({ op: "close", id })).toMatchObject({ ok: true });
  expect(kernel.subscriptions()).toBe(1);
  expect(await owner.call({ op: "read", id })).toMatchObject({ ok: true });
  expect(await owner.call({ op: "close", id })).toMatchObject({ ok: true });
  expect(kernel.subscriptions()).toBe(0);
  await root.close();
}, 10000);

for (const killed of [false, true])
  test(`a guest watcher receives a peer commit or is forcibly reaped, killed=${killed}`, async () => {
    const kernel = await createWatchKernel();
    cleanup.push(() => kernel.close());
    const peer = kernel.page();
    await writeThrough(peer, "/one", new Uint8Array(16));
    const guest = await kernel.spawn();
    const opened = await guest.call({ op: "open", path: "/" });
    if (!opened.ok) throw new Error("open failed");
    expect(kernel.subscriptions()).toBe(1);
    if (killed) {
      guest.worker.terminate();
      await guest.stopped;
      await kernel.exit(guest.connection.pid);
      expect(kernel.subscriptions()).toBe(0);
      return;
    }
    const seq = await guest.call({ op: "seq" });
    if (!seq.ok) throw new Error("seq failed");
    const fd = await peer.open("/one", { access: "write" });
    expect(await peer.writev(fd, [new Uint8Array([4])], 0n)).toBe(1);
    await peer.closeFd(fd);
    await guest.call({ op: "wait", from: Number(seq.value), timeout: 2000 });
    const read = await guest.call({ op: "read", id: Number(opened.value) });
    if (!read.ok) throw new Error("read failed");
    const batch = read.value as WatchGuestBatch;
    expect(batch.events.map((event) => event.name)).toEqual(["one"]);
  }, 10000);

test("writes from two lanes reach a watch in commit order", async () => {
  const fs = page();
  await fs.writeFile("/direct", new Uint8Array(1));
  await fs.writeFile("/planned", new Uint8Array(1));
  const guest = guestOf(fs);
  const w = guest.watches;
  const watch = w.open(guest.preopen("/"), false, 0);
  guest.write(retained(guest, "/direct"), [new Uint8Array([1])], 0);
  await fs.writeFile("/planned", new Uint8Array([2]));
  const events = readUntil(w, watch, named("planned"));
  expect(events.map((event) => event.name)).toEqual(["direct", "planned"]);
  w.close(watch);
}, 10000);

test("event names keep UTF-8 up to NAME_MAX and a leading BOM; longer names fail without events", () => {
  const h = harness();
  const { id } = h.guest.open(h.descriptor("/dir"));
  const fitting = "é".repeat(127);
  h.write(`/dir/${fitting}`);
  expect(h.guest.drain(id).records).toContainEqual({ type: RENAME, name: fitting });
  h.write("/dir/\ufeffentry");
  expect(h.guest.drain(id).records).toContainEqual({ type: RENAME, name: "\ufeffentry" });
  expect(createErrno(h.fs, `dir/${"é".repeat(128)}`)).toBe(37);
  h.settle();
  expect(h.guest.drain(id)).toEqual({ errno: 0, ended: false, records: [] });
  expect(h.guest.close(id)).toBe(0);
});

test("raw path bytes and deep paths near PATH_MAX are delivered losslessly", () => {
  const fs = track(new TestVfs());
  const w = fs.watches;
  const segment = decodePathBytes(new Uint8Array(200).fill(0x80));
  const parts = Array.from({ length: 19 }, (_, index) => `${segment}${index}`);
  fs.mkdirp(`/${parts.join("/")}`);
  const watch = w.open(fs.preopen("/"), true, 0);
  const leaf = `${parts.join("/")}/${segment}`;
  expect(encodePathBytes(leaf).byteLength).toBeGreaterThan(3900);
  fs.writeFile(`/${leaf}`, new Uint8Array([1]));
  settleWatches(w);
  const batch = w.read(watch);
  expect(batch.kind).toBe("events");
  expect(batch.events).toContainEqual(expect.objectContaining({ type: "rename", name: leaf }));
  expect(encodePathBytes(batch.events[0]!.name!)).toEqual(encodePathBytes(leaf));
  w.close(watch);
});

test("watches beyond 128 per process are admitted and idle reads make no service calls", () => {
  const h = harness();
  const root = h.descriptor("/dir");
  const ids = Array.from({ length: 256 }, () => h.guest.open(root).id);
  expect(new Set(ids).size).toBe(256);
  expect(h.calls.open).toBe(256);
  for (let index = 0; index < 50; index++) expect(h.guest.read(ids[0]!).errno).toBe(6);
  expect(h.calls.read).toBe(0);
  h.write("/dir/a", 8);
  expect(h.guest.read(ids[0]!).records).toEqual([{ type: CHANGE, name: "a" }]);
  expect(h.calls.read).toBe(1);
  for (const id of ids) expect(h.guest.close(id)).toBe(0);
  expect(h.wasi.filesystemWatches?.active).toBe(false);
  for (let index = 0; index < 4096; index++) h.fs.writeFile(`/big/${index}`, new Uint8Array());
  const big = h.guest.open(h.descriptor("/big")).id;
  h.write("/big/0", 1);
  expect(h.guest.drain(big).records).toEqual([{ type: CHANGE, name: "0" }]);
  expect(h.guest.close(big)).toBe(0);
});

test("guest watch_ready is non-consuming across idle, partial drains and later commits", () => {
  const h = harness();
  expectReady(h, 0);
  const first = h.guest.open(h.descriptor("/dir"), RECURSIVE).id;
  const second = h.guest.open(h.descriptor("/dir")).id;
  expectReady(h, 0);
  h.write("/dir/a", 2);
  h.write("/dir/sub/b", 3);
  expectReady(h, 1);
  expect(h.guest.read(first, 11)).toMatchObject({ errno: 42, length: 12 });
  expectReady(h, 1);
  expect(h.guest.read(first, 12).records).toEqual([{ type: CHANGE, name: "a" }]);
  expectReady(h, 1);
  expect(h.guest.drain(first).records).toEqual([{ type: CHANGE, name: "sub/b" }]);
  // The second watch's kernel queue is still unread after the first drains.
  expectReady(h, 1);
  expect(h.guest.drain(second).records).toEqual([{ type: CHANGE, name: "a" }]);
  expectReady(h, 0);
  expect(h.wasi.filesystemWatches?.pending()).toBe(false);
  h.write("/dir/a", 4);
  expectReady(h, 1);
  expect(h.guest.drain(first).records).toEqual([{ type: CHANGE, name: "a" }]);
  expect(h.guest.close(second)).toBe(0);
  expectReady(h, 0);
  expect(h.guest.close(first)).toBe(0);
  h.write("/dir/a", 5);
  expectReady(h, 0);
});

test("guest watch_ready retains overflow and end until the registration closes", () => {
  const h = harness();
  const { id } = h.guest.open(h.descriptor("/dir"));
  for (let index = 0; index <= 128; index++) h.write(`/dir/f${index}`);
  expectReady(h, 1);
  expect(h.guest.read(id, 7)).toMatchObject({ errno: 42, length: 8 });
  expectReady(h, 1);
  expect(h.guest.read(id).records).toEqual([{ type: OVERFLOW, name: null }]);
  expect(h.wasi.filesystemWatches?.pending()).toBe(false);
  expect(h.wasi.filesystemWatches?.active).toBe(false);
  expectReady(h, 1);
  expect(h.guest.read(id)).toMatchObject({ errno: 0, length: 0 });
  expectReady(h, 1);
  expect(h.guest.close(id)).toBe(0);
  expectReady(h, 0);
});

test("guest watch_ready reports revocation with live registrations while scheduling stays idle", () => {
  const h = harness();
  const first = h.guest.open(h.descriptor("/dir")).id;
  const second = h.guest.open(h.descriptor("/dir")).id;
  expectReady(h, 0);
  h.revoke();
  expectReady(h, 1);
  expect(h.wasi.filesystemWatches?.pending()).toBe(false);
  expect(h.guest.read(first).errno).toBe(11);
  expectReady(h, 1);
  expect(h.guest.close(first)).toBe(0);
  expectReady(h, 1);
  expect(h.guest.close(second)).toBe(0);
  expectReady(h, 0);
  expect(h.calls.close).toBe(0);
});

test("guest watch_ready sees a reentrant write during a service read", () => {
  let inject = true;
  const h = harness({
    duringRead() {
      if (!inject) return;
      inject = false;
      h.write("/dir/sub/b", 8);
    },
  });
  const { id } = h.guest.open(h.descriptor("/dir"), RECURSIVE);
  h.write("/dir/a", 7);
  expect(h.guest.read(id).records).toEqual([{ type: CHANGE, name: "a" }]);
  expectReady(h, 1);
  expect(h.guest.drain(id).records).toEqual([{ type: CHANGE, name: "sub/b" }]);
  expectReady(h, 0);
  expect(h.guest.close(id)).toBe(0);
});

test("guest watch_ready uses captured collection and atomic intrinsics", () => {
  const h = harness();
  const { id } = h.guest.open(h.descriptor("/dir"));
  const forEach = Map.prototype.forEach;
  const size = Object.getOwnPropertyDescriptor(Map.prototype, "size")!;
  const load = Atomics.load;
  const poisoned = () => {
    throw new Error("guest replaced intrinsic");
  };
  let idle: number;
  let pending: number;
  try {
    Map.prototype.forEach = poisoned;
    Object.defineProperty(Map.prototype, "size", { get: poisoned, configurable: true });
    Atomics.load = poisoned;
    idle = h.guest.ready();
    // Move the counter as a concurrent commit would.
    Atomics.add(h.real.cells, 3, 1);
    pending = h.guest.ready();
  } finally {
    Map.prototype.forEach = forEach;
    Object.defineProperty(Map.prototype, "size", size);
    Atomics.load = load;
  }
  h.revoke();
  let revoked: number;
  try {
    Atomics.load = poisoned;
    revoked = h.guest.ready();
  } finally {
    Atomics.load = load;
  }
  expect([idle, pending, revoked]).toEqual([0, 1, 1]);
  expect(h.guest.close(id)).toBe(0);
  expectReady(h, 0);
});

test("guest watch imports report direct, recursive and file names as packed records", () => {
  const h = harness();
  const direct = h.guest.open(h.descriptor("/dir"));
  const recursive = h.guest.open(h.descriptor("/dir"), RECURSIVE);
  const file = h.guest.open(h.descriptor("/dir/a"), RECURSIVE);
  expect([direct.errno, recursive.errno, file.errno]).toEqual([0, 0, 0]);
  expect([direct.id, recursive.id, file.id]).toEqual([1, 2, 3]);
  expect(h.guest.read(direct.id).errno).toBe(6);
  h.write("/dir/a", 2);
  h.write("/dir/sub/b", 3);
  expect(h.guest.drain(direct.id).records).toEqual([{ type: CHANGE, name: "a" }]);
  expect(h.guest.drain(recursive.id).records).toEqual([
    { type: CHANGE, name: "a" },
    { type: CHANGE, name: "sub/b" },
  ]);
  expect(h.guest.drain(file.id).records).toEqual([{ type: CHANGE, name: null }]);
  h.write("/dir/né");
  expect(h.guest.drain(recursive.id).records).toContainEqual({ type: RENAME, name: "né" });
  expect(h.guest.close(direct.id)).toBe(0);
  expect(h.guest.close(direct.id)).toBe(8);
  expect(h.guest.read(direct.id).errno).toBe(8);
  expect(h.guest.open(h.descriptor("/dir")).id).toBe(4);
  expect(h.wasi.filesystemWatches?.active).toBe(true);
});

test("guest watch read returns ENOBUFS with the needed size and loses nothing", () => {
  const h = harness();
  const { id } = h.guest.open(h.descriptor("/dir"), RECURSIVE);
  h.write("/dir/a", 2);
  h.write("/dir/sub/b", 3);
  expect(h.guest.read(id, 11)).toMatchObject({ errno: 42, length: 12 });
  expect(h.guest.read(id, 23)).toMatchObject({
    errno: 0,
    length: 12,
    records: [{ type: CHANGE, name: "a" }],
  });
  const reads = h.calls.read;
  expect(h.guest.read(id).records).toEqual([{ type: CHANGE, name: "sub/b" }]);
  expect(h.calls.read).toBe(reads);
});

test("guest watch EAGAIN makes no service call while the commit counter is unchanged", () => {
  const h = harness();
  const { id } = h.guest.open(h.descriptor("/dir"), RECURSIVE);
  h.write("/dir/a", 2);
  expect(h.guest.drain(id).records).toEqual([{ type: CHANGE, name: "a" }]);
  const reads = h.calls.read;
  for (let index = 0; index < 100; index++) expect(h.guest.read(id).errno).toBe(6);
  expect(h.calls.read).toBe(reads);
  expect(h.wasi.filesystemWatches?.pending()).toBe(false);
  h.write("/dir/a", 3);
  expect(h.wasi.filesystemWatches?.pending()).toBe(true);
  expect(h.guest.drain(id).records).toEqual([{ type: CHANGE, name: "a" }]);
  expect(h.calls.read).toBe(reads + 1);
});

test("each guest watch keeps its own observed counter across interleaved reads", () => {
  const h = harness();
  const first = h.guest.open(h.descriptor("/dir")).id;
  const second = h.guest.open(h.descriptor("/dir")).id;
  h.write("/dir/a", 2);
  expect(h.guest.drain(first).records).toEqual([{ type: CHANGE, name: "a" }]);
  expect(h.wasi.filesystemWatches?.pending()).toBe(true);
  expect(h.guest.drain(second).records).toEqual([{ type: CHANGE, name: "a" }]);
  expect(h.wasi.filesystemWatches?.pending()).toBe(false);
});

test("watch_next drains only its own table's watches when tables share a session", () => {
  const h = harness();
  const peer = h.process();
  h.guest.open(h.descriptor("/dir/sub"));
  const theirs = peer.guest.open(peer.descriptor("/dir")).id;
  h.write("/dir/a", 2);
  expect(h.guest.next().errno).toBe(6);
  expect(peer.guest.next()).toMatchObject({
    errno: 0,
    id: theirs,
    records: [{ type: CHANGE, name: "a" }],
  });
  expect(peer.guest.next().errno).toBe(6);
});

test("drain groups are named by the kernel, so direct openers and tables never share one", () => {
  const h = harness();
  const mine = h.guest.open(h.descriptor("/dir/sub")).id;
  const direct = h.real.open(retained(h.fs, "/dir"), false, 0);
  h.write("/dir/a", 2);
  expect(h.guest.next().errno).toBe(6);
  expect(h.real.drain!(direct).entries).toEqual([
    { id: direct, batch: { kind: "events", events: [expect.objectContaining({ name: "a" })] } },
  ]);
  h.write("/dir/sub/b", 3);
  expect(h.guest.next()).toMatchObject({ errno: 0, id: mine });
  expect(() => h.real.open(retained(h.fs, "/dir"), false, 999_999)).toThrow(
    expect.objectContaining({ errno: 28 }),
  );
  h.real.close(direct);
  // The kernel reclaims a group with its last watch, so its name no longer joins.
  expect(() => h.real.open(retained(h.fs, "/dir"), false, direct)).toThrow(
    expect.objectContaining({ errno: 28 }),
  );
  // A table whose watches all closed starts a fresh group and still drains its own.
  h.guest.close(mine);
  const again = h.guest.open(h.descriptor("/dir")).id;
  h.write("/dir/a", 4);
  expect(h.guest.next()).toMatchObject({
    errno: 0,
    id: again,
    records: [{ type: CHANGE, name: "a" }],
  });
});

test("a commit between service activation and watch_open's return reaches the first read", () => {
  let inject = true;
  const h = harness({
    afterOpen() {
      if (!inject) return;
      inject = false;
      h.write("/dir/a", 9);
    },
  });
  const { id } = h.guest.open(h.descriptor("/dir"));
  expect(h.wasi.filesystemWatches?.pending()).toBe(true);
  expect(h.guest.drain(id).records).toEqual([{ type: CHANGE, name: "a" }]);
});

test("guest watch coalescing merges only events still unread in the kernel", () => {
  const h = harness();
  const { id } = h.guest.open(h.descriptor("/dir"));
  h.write("/dir/a", 2);
  h.write("/dir/a", 3);
  expect(h.guest.drain(id).records).toEqual([{ type: CHANGE, name: "a" }]);
  h.write("/dir/a", 4);
  expect(h.guest.drain(id).records).toEqual([{ type: CHANGE, name: "a" }]);
});

test("a full guest watch queue yields one terminal overflow record, then end of stream", () => {
  const h = harness();
  const { id } = h.guest.open(h.descriptor("/dir"));
  for (let index = 0; index <= 128; index++) h.write(`/dir/f${index}`);
  const read = h.guest.read(id);
  expect(read).toMatchObject({ errno: 0, length: 8, records: [{ type: OVERFLOW, name: null }] });
  expect(h.calls.close).toBe(1);
  expect(h.guest.read(id)).toMatchObject({ errno: 0, length: 0 });
  expect(h.wasi.filesystemWatches?.pending()).toBe(false);
  expect(h.wasi.filesystemWatches?.active).toBe(false);
  expect(h.guest.close(id)).toBe(0);
  expect(h.calls.close).toBe(1);
});

test("guest watch imports validate before changing state and pass kernel errnos through", () => {
  const h = harness();
  const root = h.descriptor("/dir");
  expect(h.guest.open(99).errno).toBe(8);
  expect(h.guest.open(1).errno).toBe(28);
  expect(h.guest.open(root, 2).errno).toBe(28);
  expect(h.guest.open(root, 0, 65534).errno).toBe(21);
  expect(h.calls.open).toBe(0);
  // An unlinked node is refused, like a detached legacy node.
  const detached = h.descriptor("/dir/sub/b");
  expect(h.fs.remove("/dir/sub/b")).toBe(true);
  expect(h.guest.open(detached).errno).toBe(44);
  const { id } = h.guest.open(root);
  h.write("/dir/a", 2);
  expect(h.guest.read(id, 16, 65530).errno).toBe(21);
  expect(h.guest.read(id, 16, 1024, 65534).errno).toBe(21);
  expect(h.calls.read).toBe(0);
  expect(h.guest.read(id).records).toEqual([{ type: CHANGE, name: "a" }]);
  // Registration needs read and search permission on the node, as inotify_add_watch does.
  const locked = h.descriptor("/dir/sub");
  expect(h.fs.setMode(h.fs.lookupHandle("/dir/sub")!, 0o300)).toBe(0);
  expect(h.guest.open(locked).errno).toBe(2);
  for (let index = 1; index < 256; index++) expect(h.guest.open(root).errno).toBe(0);
  expect(h.guest.open(root).errno).toBe(0);
  h.revoke();
  expect(h.guest.read(id).errno).toBe(11);
  expect(h.wasi.filesystemWatches?.pending()).toBe(false);
  expect(h.guest.close(id)).toBe(0);
  expect(h.guest.close(id)).toBe(8);
});

test("a filesystem without watches reports ENOTSUP and offers no readiness", () => {
  const fs = track(new TestVfs());
  Object.defineProperty(fs, "watches", { value: undefined, configurable: true });
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens: { "/": "/" },
    stdout() {},
    stderr() {},
    sleep() {},
  });
  const module = watchGuestModule();
  const instance = new WebAssembly.Instance(module, wasi.imports(module));
  wasi.start(instance);
  const guest = watchGuest(instance);
  expect(guest.ready()).toBe(0);
  expect(guest.open(3).errno).toBe(58);
  expect(guest.read(1).errno).toBe(8);
  expect(guest.close(1)).toBe(8);
  expect(wasi.filesystemWatches).toBeUndefined();
});

test("guest watch_read writes records through memory views reacquired after the service call", () => {
  const h = harness({
    duringRead: () => {
      h.guest.memory.grow(1);
    },
  });
  const { id } = h.guest.open(h.descriptor("/dir"));
  h.write("/dir/a", 2);
  const before = h.guest.memory.buffer.byteLength;
  expect(h.guest.read(id).records).toEqual([{ type: CHANGE, name: "a" }]);
  expect(h.guest.memory.buffer.byteLength).toBe(before + 65536);
});

test("proc_exit drops guest watch ids without service calls", () => {
  const h = harness();
  const { id } = h.guest.open(h.descriptor("/dir"));
  h.wasi.dropWatches();
  expectReady(h, 0);
  expect(h.wasi.filesystemWatches?.active).toBe(false);
  expect(h.guest.read(id).errno).toBe(8);
  expect(h.calls.close).toBe(0);
});

test("a guest watch read refused by a busy transport stays pending and delivers on retry", () => {
  const h = harness();
  const { id } = h.guest.open(h.descriptor("/dir"));
  h.write("/dir/a", 2);
  h.state.busy = true;
  expect(h.guest.read(id).errno).toBe(6);
  expect(h.calls.read).toBe(0);
  expect(h.wasi.filesystemWatches?.pending()).toBe(true);
  expectReady(h, 1);
  h.state.busy = false;
  expect(h.guest.drain(id).records).toEqual([{ type: CHANGE, name: "a" }]);
  expect(h.calls.read).toBe(1);
});

test("a guest watch close refused by a busy transport keeps its id for a retry", () => {
  const h = harness();
  const { id } = h.guest.open(h.descriptor("/dir"));
  h.write("/dir/a", 2);
  expectReady(h, 1);
  h.state.busy = true;
  expect(h.guest.close(id)).toBe(6);
  expectReady(h, 1);
  h.state.busy = false;
  expect(h.guest.close(id)).toBe(0);
  expectReady(h, 0);
  expect(h.calls.close).toBe(1);
  expect(h.guest.close(id)).toBe(8);
});

test("watch_next delivers only watches with matching records and read stays scoped to its id", () => {
  const h = harness();
  const target = h.guest.open(h.descriptor("/dir/a")).id;
  const sub = h.descriptor("/dir/sub");
  const idle = Array.from({ length: 64 }, () => h.guest.open(sub).id);
  expectReady(h, 0);
  expect(h.guest.next()).toMatchObject({ errno: 6, id: 0 });
  expect(h.calls.read).toBe(0);
  h.write("/dir/a", 2);
  expectReady(h, 1);
  expect(h.guest.next()).toMatchObject({
    errno: 0,
    id: target,
    records: [{ type: CHANGE, name: null }],
  });
  expect(h.guest.next().errno).toBe(6);
  expectReady(h, 0);
  h.write("/dir/a", 3);
  expect(h.guest.read(idle[0]!).errno).toBe(6);
  expect(h.guest.read(target).records).toEqual([{ type: CHANGE, name: null }]);
  expect(h.guest.next().errno).toBe(6);
  expectReady(h, 0);
  expect(h.guest.close(target)).toBe(0);
  for (const id of idle) expect(h.guest.close(id)).toBe(0);
  expectReady(h, 0);
});

test("per-id watch_read keeps coalescing and an unread directory ends in one overflow", () => {
  const h = harness();
  h.write("/dir/b", 1);
  const first = h.guest.open(h.descriptor("/dir/a")).id;
  const second = h.guest.open(h.descriptor("/dir/b")).id;
  h.write("/dir/a", 2);
  h.write("/dir/b", 2);
  expect(h.guest.read(second).records).toEqual([{ type: CHANGE, name: null }]);
  h.write("/dir/a", 3);
  h.write("/dir/b", 3);
  expect(h.guest.read(second).records).toEqual([{ type: CHANGE, name: null }]);
  expect(h.guest.read(first).records).toEqual([{ type: CHANGE, name: null }]);
  expectReady(h, 0);
  const unread = h.guest.open(h.descriptor("/dir/sub")).id;
  for (let index = 0; index < 130; index++) {
    h.write(`/dir/sub/f${index}`, index & 0xff);
    if (index % 40 !== 39) continue;
    h.write("/dir/b", index & 0xff);
    expect(h.guest.read(second).records).toEqual([{ type: CHANGE, name: null }]);
  }
  expect(h.guest.read(unread).records).toEqual([{ type: OVERFLOW, name: null }]);
  expect(h.guest.read(unread)).toMatchObject({ errno: 0, length: 0, records: [] });
  expect(h.guest.close(unread)).toBe(0);
  expect(h.guest.close(first)).toBe(0);
  expect(h.guest.close(second)).toBe(0);
  expectReady(h, 0);
});

test("watch_next delivers every create to 20 healthy watches without overflow", () => {
  const h = harness();
  const ids = Array.from({ length: 20 }, () => h.guest.open(h.descriptor("/dir")).id);
  for (let index = 0; index < 16; index++) h.write(`/dir/c${index}`, index);
  const delivered = new Map<number, Set<string>>();
  for (;;) {
    const res = h.guest.next();
    if (res.errno === 6) break;
    expect(res.errno).toBe(0);
    expect(res.records.some((record) => record.type === OVERFLOW)).toBe(false);
    const seen = delivered.get(res.id) ?? new Set<string>();
    for (const record of res.records) if (record.name) seen.add(record.name);
    delivered.set(res.id, seen);
  }
  expect(delivered.size).toBe(20);
  for (const id of ids)
    for (let index = 0; index < 16; index++) expect(delivered.get(id)?.has(`c${index}`)).toBe(true);
  expectReady(h, 0);
  for (const id of ids) expect(h.guest.close(id)).toBe(0);
});

test("watch_next initializes out_id when idle and rejects overlapping spans with EINVAL", () => {
  const h = harness();
  expect(h.guest.next()).toMatchObject({ errno: 6, id: 0 });
  const { id } = h.guest.open(h.descriptor("/dir"));
  h.write("/dir/a", 2);
  expect(h.guest.next(64, 1024, 16, 16).errno).toBe(28);
  expect(h.guest.next(64, 1024, 16, 18).errno).toBe(28);
  expect(h.guest.next(64, 16, 24, 32).errno).toBe(28);
  expect(h.guest.next(64, 28, 16, 32).errno).toBe(28);
  expect(h.guest.next(0, 16, 16, 24)).toMatchObject({ errno: 42, id, length: 12 });
  expect(h.guest.next()).toMatchObject({ errno: 0, id, records: [{ type: CHANGE, name: "a" }] });
  expectReady(h, 0);
  expect(h.guest.close(id)).toBe(0);
});

test("watch_next preserves ENOBUFS, reentrant writes, overflow and revocation", () => {
  let inject = false;
  const h = harness({
    duringRead() {
      if (!inject) return;
      inject = false;
      h.write("/dir/sub/b", 8);
    },
  });
  const dir = h.guest.open(h.descriptor("/dir"), RECURSIVE).id;
  h.write("/dir/a", 2);
  expect(h.guest.next(7)).toMatchObject({ errno: 42, id: dir, length: 12 });
  expectReady(h, 1);
  expect(h.guest.next()).toMatchObject({
    errno: 0,
    id: dir,
    records: [{ type: CHANGE, name: "a" }],
  });
  expectReady(h, 0);
  inject = true;
  h.write("/dir/a", 3);
  expect(h.guest.next()).toMatchObject({
    errno: 0,
    id: dir,
    records: [{ type: CHANGE, name: "a" }],
  });
  expectReady(h, 1);
  expect(h.guest.next()).toMatchObject({
    errno: 0,
    id: dir,
    records: [{ type: CHANGE, name: "sub/b" }],
  });
  expectReady(h, 0);
  for (let index = 0; index <= 128; index++) h.write(`/dir/ov${index}`);
  expect(h.guest.next()).toMatchObject({
    errno: 0,
    id: dir,
    records: [{ type: OVERFLOW, name: null }],
  });
  expect(h.guest.next()).toMatchObject({ errno: 0, id: dir, length: 0, records: [] });
  expect(h.guest.close(dir)).toBe(0);
  expectReady(h, 0);
  const revoked = h.guest.open(h.descriptor("/dir")).id;
  h.revoke();
  expectReady(h, 1);
  expect(h.guest.next()).toMatchObject({ errno: 11, id: revoked });
  expect(h.guest.close(revoked)).toBe(0);
  expectReady(h, 0);
});

test("watch_next reports only the directory watch whose scope changed", () => {
  const h = harness();
  h.fs.mkdirp("/dirA");
  h.fs.mkdirp("/dirB");
  const a = h.guest.open(h.descriptor("/dirA")).id;
  const b = h.guest.open(h.descriptor("/dirB")).id;
  expect(h.guest.next().errno).toBe(6);
  h.write("/dirB/file.txt");
  const next = h.guest.next();
  expect(next).toMatchObject({ errno: 0, id: b });
  expect(next.records).toContainEqual({ type: RENAME, name: "file.txt" });
  expect(h.guest.next().errno).toBe(6);
  expect(h.guest.close(a)).toBe(0);
  expect(h.guest.close(b)).toBe(0);
});

test("watch_next rotates across busy and ended watches", () => {
  const h = harness();
  h.fs.mkdirp("/dir1");
  h.fs.mkdirp("/dir2");
  const w1 = h.guest.open(h.descriptor("/dir1")).id;
  const w2 = h.guest.open(h.descriptor("/dir2")).id;
  // A busy watch 1 must not starve a ready record queued on watch 2.
  h.write("/dir2/ready", 1);
  const seenBusy: number[] = [];
  for (let index = 0; index < 4; index++) {
    h.write(`/dir1/busy${index}`, index);
    const res = h.guest.next();
    expect(res.errno).toBe(0);
    seenBusy.push(res.id);
  }
  expect(seenBusy).toContain(w1);
  expect(seenBusy).toContain(w2);
  while (h.guest.next().errno === 0) {}
  // An ended watch 1 keeps reporting end of stream without starving watch 2.
  for (let index = 0; index <= 128; index++) h.write(`/dir1/ov${index}`, index & 0xff);
  expect(h.guest.read(w1).records).toEqual([{ type: OVERFLOW, name: null }]);
  h.write("/dir2/after-end", 3);
  const seenEnd = [h.guest.next(), h.guest.next()];
  expect(seenEnd.some((r) => r.id === w1 && r.errno === 0 && r.length === 0)).toBe(true);
  expect(seenEnd.some((r) => r.id === w2 && r.errno === 0 && r.records.length > 0)).toBe(true);
  expect(h.guest.close(w1)).toBe(0);
  expect(h.guest.close(w2)).toBe(0);
});

/** Step watch_next until EAGAIN, collecting each watch's records in delivery order. */
function pumpNext(h: ReturnType<typeof harness>): Map<number, WatchRecord[]> {
  const delivered = new Map<number, WatchRecord[]>();
  for (;;) {
    const res = h.guest.next();
    if (res.errno === 6) return delivered;
    expect(res.errno).toBe(0);
    delivered.set(res.id, (delivered.get(res.id) ?? []).concat(res.records));
  }
}

test("watch_next over 1,500 directory watches drains the written ones in one service call", () => {
  const h = harness();
  const ids = Array.from({ length: 1500 }, (_, index) => {
    h.fs.mkdirp(`/tree/d${index}`);
    return h.guest.open(h.descriptor(`/tree/d${index}`)).id;
  });
  expectReady(h, 0);
  const pages = [7, 700, 1400];
  for (const page of pages) h.write(`/tree/d${page}/page.ts`, page & 0xff);
  const before = { ...h.calls };
  const delivered = pumpNext(h);
  expect(h.calls.drain - before.drain).toBe(1);
  expect(h.calls.read - before.read).toBe(0);
  expect(Array.from(delivered.keys()).toSorted((a, b) => a - b)).toEqual(
    pages.map((page) => ids[page]!),
  );
  for (const records of delivered.values())
    expect(records.map((record) => record.name)).toContain("page.ts");
  expectReady(h, 0);
  expect(h.guest.next().errno).toBe(6);
  expect(h.calls.drain - before.drain).toBe(1);
  for (const id of ids) expect(h.guest.close(id)).toBe(0);
});

test("a drain larger than one reply continues until every ready watch is delivered", () => {
  const h = harness();
  const ids = Array.from({ length: 1500 }, () => h.guest.open(h.descriptor("/dir")).id);
  h.write("/dir/a", 9);
  const before = { ...h.calls };
  const delivered = pumpNext(h);
  // 1,500 entries exceed one 64 KiB lane reply, so the kernel reports more and the guest drains on.
  expect(h.calls.drain - before.drain).toBeGreaterThan(1);
  expect(h.calls.drain - before.drain).toBeLessThanOrEqual(4);
  expect(h.calls.read - before.read).toBe(0);
  expect(delivered.size).toBe(1500);
  for (const id of ids) expect(delivered.get(id)).toEqual([{ type: CHANGE, name: "a" }]);
  expectReady(h, 0);
  for (const id of ids) expect(h.guest.close(id)).toBe(0);
});

test("one watch whose queue exceeds a drain reply keeps its exact order across pages", () => {
  const h = harness();
  const other = h.guest.open(h.descriptor("/dir/sub")).id;
  h.write("/dir/sub/b", 4);
  const { id, expected } = longQueue(h);
  const before = { ...h.calls };
  let records: WatchRecord[] = [];
  let otherRecords: WatchRecord[] = [];
  for (;;) {
    const res = h.guest.next();
    if (res.errno === 6) break;
    expect(res.errno).toBe(0);
    if (res.id === other) otherRecords = otherRecords.concat(res.records);
    else records = records.concat(res.records);
    // Every page but the last leaves records behind, and the watch must say so.
    if (records.length < expected.length) expectReady(h, 1);
  }
  expect(h.calls.drain - before.drain).toBeGreaterThan(1);
  expect(h.calls.read - before.read).toBe(0);
  expect(records).toEqual(expected);
  expect(otherRecords).toEqual([{ type: CHANGE, name: "b" }]);
  expectReady(h, 0);
  expect(h.guest.close(id)).toBe(0);
  expect(h.guest.close(other)).toBe(0);
});

test("a watch split across drain replies stays ready and readable until its records are read", () => {
  const h = harness();
  const { id, expected } = longQueue(h);
  // Room for a whole drain reply's records, so the first page empties the guest's buffer.
  h.guest.memory.grow(3);
  const page = h.guest.next(180_000);
  expect(page).toMatchObject({ errno: 0, id });
  expect(page.records.length).toBeGreaterThan(0);
  expect(page.records.length).toBeLessThan(expected.length);
  // Nothing was committed since; the records the reply had no room for keep the watch ready.
  expectReady(h, 1);
  const rest = h.guest.drain(id);
  expect(rest).toMatchObject({ errno: 0, ended: false });
  expect(page.records.concat(rest.records)).toEqual(expected);
  // Scoped reads that reach EAGAIN leave nothing pending, without another drain.
  expectReady(h, 0);
  expect(h.wasi.filesystemWatches?.pending()).toBe(false);
  expect(h.guest.close(id)).toBe(0);
});

const CONTROL_COMPONENT = "\x01".repeat(255);
/** A control byte JSON-escapes to six bytes, so a component plus its slash encodes to 1,531. */
const CONTROL_COMPONENT_BYTES = JSON.stringify(CONTROL_COMPONENT).length - 2 + 1;
const CONTROL_DEPTH = 42;

/**
 * Create CONTROL_DEPTH control-byte directories below `root`, one at a time so no request carries
 * the whole path, which is far longer than PATH_MAX. Returns the deepest directory.
 */
function controlTree(h: ReturnType<typeof harness>, root: number): number {
  let directory = root;
  for (let level = 0; level < CONTROL_DEPTH; level++) {
    const resolved = h.fs.resolve(directory, CONTROL_COMPONENT, false);
    if (typeof resolved === "number") throw new FilesystemError(resolved);
    const created = h.fs.create(resolved, "directory");
    if (typeof created === "object") throw new FilesystemError(created.error);
    directory = created;
  }
  return directory;
}

/** Create a file in the control tree whose path below the tree's root JSON-encodes to `escaped` bytes. */
function controlFile(h: ReturnType<typeof harness>, deepest: number, escaped: number): string {
  const left = escaped - CONTROL_DEPTH * CONTROL_COMPONENT_BYTES;
  const file = "\x01".repeat(Math.floor(left / 6)) + "a".repeat(left % 6);
  const resolved = h.fs.resolve(deepest, file, false);
  if (typeof resolved === "number") throw new FilesystemError(resolved);
  const created = h.fs.create(resolved, "file");
  if (typeof created === "object") throw new FilesystemError(created.error);
  const name = Array.from({ length: CONTROL_DEPTH }, () => CONTROL_COMPONENT)
    .concat(file)
    .join("/");
  expect(JSON.stringify(name).length - 2).toBe(escaped);
  return name;
}

test("an event that exactly fills a WATCH_READ reply arrives by read and drain; one byte more overflows", () => {
  const h = harness();
  const w = h.real;
  for (const [path, extra] of [
    ["/fits", 0],
    ["/over", 1],
  ] as const) {
    h.fs.mkdirp(path);
    const root = retained(h.fs, path);
    const deepest = controlTree(h, root);
    const read = w.open(root, true, 0);
    const drained = w.open(root, true, 0);
    const other = w.open(retained(h.fs, "/dir"), false, drained);
    h.write("/dir/a", 6);
    // WATCH_READ's reply is the bare batch {"kind":"events","events":[EVENT]}, EVENT being
    // {"type":"rename","id":"1","name":"…"}: the same capacity as before drains existed.
    const frame = JSON.stringify({ kind: "events", events: [] }).length;
    const eventFrame = JSON.stringify({ type: "rename", id: "1", name: "" }).length;
    const name = controlFile(h, deepest, 65_536 - frame - eventFrame + extra);
    settleWatches(w);
    const expected =
      extra === 0
        ? { kind: "events", events: [expect.objectContaining({ type: "rename", name })] }
        : { kind: "overflow", events: [] };
    expect(w.read(read)).toMatchObject(expected);
    const result = w.drain!(drained);
    expect(result.more).toBe(false);
    expect(result.entries).toEqual([
      {
        id: other,
        batch: { kind: "events", events: [expect.objectContaining({ type: "change", name: "a" })] },
      },
      { id: drained, batch: expect.objectContaining(expected) },
    ]);
    // Delivered or discarded, nothing is left behind for a later drain.
    expect(w.drain!(drained)).toEqual({ more: false, entries: [] });
    for (const id of [read, drained, other]) w.close(id);
  }
});
