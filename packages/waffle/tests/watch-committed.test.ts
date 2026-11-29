import { hostFilesystemClient } from "../testing/fixtures/filesystem-host.js";
import { expect, spyOn, test } from "bun:test";
import { PersistentBackend } from "../fs/persistent.js";
import { nextReservation } from "../fs/storage/file-identity.js";
import { coldPublicationRoot, fixturePayloadHooks } from "./fixtures/publication-storage.js";
import { MemFS } from "../fs/memory.js";
import { WATCH_BYTES } from "../fs/watch/watch-ring.js";
import { SharedFilesystemState } from "../fs/shared.js";
import { MemoryBackend } from "../fs/backend.js";
import { FilesystemClient } from "../fs/client.js";
import { FilesystemService } from "../fs/service.js";
import {
  createFilesystemConnection,
  revokeFilesystem,
  reapFilesystem,
  type FilesystemConnection,
} from "../fs/protocol.js";
import { WatchService } from "../fs/watch/watch-service.js";
import { WatchRouting } from "../fs/watch/watch-routing.js";
import {
  ORDINARY_WATCH_LIMITS,
  RootWatchAccount,
  type WatchResourceLimits,
} from "../fs/watch/watch-account.js";
import { pathByteLength, pathLogicalUnits, projectLegacyPath } from "../core/path-bytes.js";
import { Wasi } from "../core/wasi.js";
import {
  FilesystemError,
  type FileSystem,
  type WatchDrainEntry,
  type WatchFileSystem,
} from "../core/filesystem.js";
import type { Resource } from "../core/descriptors.js";
import { RIGHTS_ALL } from "../core/rights.js";
import { watchGuest, watchGuestModule } from "./fixtures/watch-guest.js";
import {
  FILESYSTEM_REQUEST_LIMITS,
  FilesystemRequestAllocator,
  FilesystemRequestPool,
  REQUEST_CLIENT,
  REQUEST_SERVICE,
  createRequestBudget,
  releaseRequestBuffer,
  type FilesystemRequestBuffer,
} from "../fs/request-memory.js";

async function fixture(backend = new MemoryBackend()) {
  const pair = createFilesystemConnection();
  const service = new FilesystemService(backend);
  service.connect(pair.server);
  const page = hostFilesystemClient(service, pair);
  const guest = new FilesystemClient(page.fork());
  const root = await page.asyncCall("preopen", ["/"]);
  const guestRoot = await guest.asyncCall("preopen", ["/"]);
  const close = async () => {
    page.dispose();
    guest.dispose();
    await service.shutdown();
  };
  return { backend, service, page, guest, root, guestRoot, close };
}

function workerStopped(worker: Worker): Promise<void> {
  return new Promise((resolve) => {
    worker.addEventListener("close", () => resolve(), { once: true });
  });
}

async function stopWorker(
  worker: Worker,
  connection: FilesystemConnection,
  stopped: Promise<void>,
): Promise<void> {
  revokeFilesystem(connection);
  worker.terminate();
  await stopped;
  reapFilesystem(connection);
}

function failureRace<T>(pending: Promise<T>, failed: Promise<never>): Promise<T> {
  const result = Promise.race([pending, failed]);
  // An earlier assertion or startup failure can leave a later operation unawaited.
  void result.catch(() => {});
  return result;
}

test("worker cleanup waits for close before reaping and shares the same completion", async () => {
  const f = await fixture();
  const connection = f.page.fork();
  const worker = new Worker(new URL("./fixtures/watch-lifecycle-worker.ts", import.meta.url).href);
  const stopped = workerStopped(worker);
  try {
    await new Promise<void>((resolve, reject) => {
      worker.onmessage = () => resolve();
      worker.onerror = (event) => reject(event.error ?? new Error(event.message));
    });
    const revocation = new Int32Array(connection.revocations[0]!);
    const stopping = stopWorker(worker, connection, stopped);
    expect(Atomics.load(revocation, 0)).toBe(1);
    await stopping;
    expect(Atomics.load(revocation, 0)).toBe(2);
    await stopWorker(worker, connection, stopped);
  } finally {
    await stopWorker(worker, connection, stopped);
    await f.close();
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

async function file(client: FilesystemClient, root: number, name: string) {
  const path = await client.asyncCall("resolve", [root, name]);
  const handle = await client.asyncCall("create", [path, "file", false]);
  client.retain(handle);
  return handle;
}

test("committed page, guest and direct writes wake an idle watcher without publication", async () => {
  const f = await fixture();
  try {
    const handle = await file(f.guest, f.guestRoot, "one");
    await f.guest.asyncCall("resize", [handle, 65536, false]);
    const watch = await f.page.watch(f.root, { recursive: true });
    expect(f.page.shared.publication).toBeUndefined();
    const pending = watch.next();
    expect(f.guest.write(handle, [new Uint8Array([71])], 0)).toBe(1);
    const batch = await pending;
    expect(batch.kind).toBe("events");
    expect(batch.events).toContainEqual(expect.objectContaining({ type: "change", name: "one" }));
    const bytes = new Uint8Array(1);
    expect(f.guest.read(handle, [bytes], 0)).toBe(1);
    expect(bytes[0]).toBe(71);
    await f.page.asyncCall("writeFile", ["/one", true], new Uint8Array([72]));
    expect((await watch.next()).events.length).toBeGreaterThan(0);
    await watch.close();
  } finally {
    await f.close();
  }
}, 10000);

test("recursive identity graph follows hard links and renamed subtrees, never replacement identity", async () => {
  const f = await fixture();
  try {
    await f.page.asyncCall("mkdirp", ["/tree/sub"]);
    const old = await file(f.guest, f.guestRoot, "tree/sub/a");
    await f.guest.asyncCall("resize", [old, 16, false]);
    const directory = await f.page.asyncCall("resolve", [f.root, "tree"]);
    const watch = await f.page.watch(directory.node, { recursive: true });
    const pageOld = await f.page.asyncCall("resolve", [f.root, "tree/sub/a"]);
    const target = await f.page.watch(pageOld.node);
    const from = await f.guest.asyncCall("resolve", [f.guestRoot, "tree/sub/a"]);
    const to = await f.guest.asyncCall("resolve", [f.guestRoot, "tree/sub/b"]);
    await f.guest.asyncCall("link", [from, to]);
    await watch.read();
    f.guest.write(old, [new Uint8Array([1])], 0);
    const aliases = await watch.read();
    expect(aliases.events.map((event) => event.name).sort()).toEqual(["sub/a", "sub/b"]);
    await f.guest.asyncCall("move", ["/tree/sub", "/tree/moved"]);
    await watch.read();
    f.guest.write(old, [new Uint8Array([2])], 0);
    expect((await watch.read()).events.map((event) => event.name).sort()).toEqual([
      "moved/a",
      "moved/b",
    ]);
    await f.guest.asyncCall("remove", ["/tree/moved/a"]);
    await f.guest.asyncCall("remove", ["/tree/moved/b"]);
    const replacement = await file(f.guest, f.guestRoot, "tree/moved/a");
    await f.guest.asyncCall("resize", [replacement, 16, false]);
    await target.read();
    f.guest.write(replacement, [new Uint8Array([3])], 0);
    expect((await target.read()).events).toEqual([]);
    await watch.read();
    f.guest.write(old, [new Uint8Array([4])], 0);
    expect((await target.read()).events).toContainEqual(
      expect.objectContaining({ type: "change", name: null }),
    );
    expect((await watch.read()).events).toEqual([]);
    await watch.close();
    await target.close();
  } finally {
    await f.close();
  }
}, 10000);

test("overflow is explicit and close or process revocation wakes pending next", async () => {
  const f = await fixture();
  try {
    const handle = await file(f.guest, f.guestRoot, "one");
    await f.guest.asyncCall("resize", [handle, 16, false]);
    const watch = await f.page.watch(f.root);
    for (let i = 0; i < 200; i++) f.guest.write(handle, [new Uint8Array([i])], 0);
    expect((await watch.read()).kind).toBe("overflow");
    await watch.close();
    const waiting = await f.page.watch(f.root);
    const pending = waiting.next();
    await waiting.close();
    expect((await pending).kind).toBe("closed");
    const killed = await f.guest.watch(f.guestRoot);
    const killedNext = killed.next();
    revokeFilesystem(f.guest.connection);
    f.service.sweep();
    await expect(killedNext).rejects.toMatchObject({ errno: 11 });
  } finally {
    await f.close();
  }
}, 10000);

test("registration capture excludes a real DIRECT worker until cursor and subscriber activation commit", async () => {
  const f = await fixture();
  const connection = f.page.fork();
  const worker = new Worker(new URL("./watch-direct-worker.ts", import.meta.url).href);
  const stopped = workerStopped(worker);
  try {
    const handle = await file(f.page, f.root, "one");
    await f.page.asyncCall("resize", [handle, 16, false]);
    const controlBuffer = new SharedArrayBuffer(8);
    const control = new Int32Array(controlBuffer);
    const messages: unknown[] = [];
    let ready!: () => void;
    let finish!: (value: unknown) => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const done = new Promise<unknown>((resolve) => {
      finish = resolve;
    });
    worker.onmessage = ({ data }) => {
      messages.push(data);
      if (data === "ready") ready();
      else finish(data);
    };
    worker.postMessage({ connection, control: controlBuffer }, [connection.port]);
    await started;
    const ensureIdentity = f.backend.ensureIdentity.bind(f.backend);
    let captured = false;
    f.backend.ensureIdentity = (node) => {
      if (node !== f.backend.fs.root || captured) return ensureIdentity(node);
      captured = true;
      expect(Atomics.load(f.backend.shared.cells, 1)).not.toBe(0);
      Atomics.store(control, 0, 1);
      Atomics.notify(control, 0);
      Atomics.wait(control, 1, 0, 2000);
      expect(Atomics.load(control, 1)).toBe(1);
      expect(f.backend.shared.watch.active).toBe(false);
      expect(f.backend.shared.watch.sequence).toBe(0);
      return ensureIdentity(node);
    };
    const watch = await f.page.watch(f.root);
    expect(captured).toBe(true);
    expect(await done).toEqual({ written: 1, sequence: 1 });
    const batch = await watch.next();
    expect(batch.events).toContainEqual(expect.objectContaining({ name: "one", type: "change" }));
    expect((await f.page.asyncCall("readFile", ["/one"]))[0]).toBe(91);
    expect(messages.length).toBe(2);
    await watch.close();
  } finally {
    await stopWorker(worker, connection, stopped);
    await f.close();
  }
}, 10000);

test("names beyond the watch byte bound overflow without failing the filesystem mutation", async () => {
  const f = await fixture();
  try {
    const watch = await f.page.watch(f.root);
    const name = "é".repeat(513);
    const handle = await file(f.guest, f.guestRoot, name);
    expect(typeof handle).toBe("number");
    expect((await f.guest.asyncCall("resolve", [f.guestRoot, name])).node).toBe(handle);
    expect((await watch.read()).kind).toBe("overflow");
    await watch.close();
  } finally {
    await f.close();
  }
}, 10000);

test("client disposal detaches abort listeners and releases every service subscription", async () => {
  const f = await fixture();
  const controller = new AbortController();
  const remove = controller.signal.removeEventListener.bind(controller.signal);
  let removed = 0;
  controller.signal.removeEventListener = (
    ...args: Parameters<AbortSignal["removeEventListener"]>
  ) => {
    removed++;
    remove(...args);
  };
  try {
    await f.guest.watch(f.guestRoot, { signal: controller.signal });
    expect(f.backend.shared.watch.active).toBe(true);
    f.guest.dispose();
    f.service.sweep();
    expect(removed).toBe(1);
    expect(f.backend.shared.watch.active).toBe(false);
  } finally {
    await f.close();
  }
}, 10000);

test("guest subscriptions receive page and peer append, truncate, metadata and reentrant writes", async () => {
  const f = await fixture();
  try {
    const handle = await file(f.guest, f.guestRoot, "one");
    await f.guest.asyncCall("resize", [handle, 65536, false]);
    const watch = await f.guest.watch(f.guestRoot);
    await f.page.asyncCall("writeFile", ["/one", true], new Uint8Array([1]));
    expect((await watch.next()).events.some((event) => event.name === "one")).toBe(true);
    const pending = watch.next();
    expect(f.guest.append(handle, [new Uint8Array([2])])).toEqual({ written: 1, offset: 65538 });
    expect((await pending).events.some((event) => event.name === "one")).toBe(true);
    const pagePath = await f.page.asyncCall("resolve", [f.root, "one"]);
    await f.page.asyncCall("resize", [pagePath.node, 1, true]);
    expect((await watch.next()).events.some((event) => event.name === "one")).toBe(true);
    await f.page.asyncCall("setMode", [pagePath.node, 0o400]);
    expect((await watch.read()).events.some((event) => event.name === "one")).toBe(true);
    await f.page.asyncCall("setMode", [pagePath.node, 0o600]);
    await watch.read();
    expect(f.guest.write(handle, [new Uint8Array([3])], 0)).toBe(1);
    expect((await watch.next()).events.some((event) => event.name === "one")).toBe(true);
    await watch.close();
  } finally {
    await f.close();
  }
}, 10000);

test("directory scope excludes outside aliases and symlink traversal, follows replacement and deletion", async () => {
  const f = await fixture();
  try {
    await f.page.asyncCall("mkdirp", ["/inside/sub"]);
    const handle = await file(f.guest, f.guestRoot, "inside/sub/a");
    await f.guest.asyncCall("resize", [handle, 16, false]);
    const from = await f.guest.asyncCall("resolve", [f.guestRoot, "inside/sub/a"]);
    const outside = await f.guest.asyncCall("resolve", [f.guestRoot, "outside"]);
    await f.guest.asyncCall("link", [from, outside]);
    const link = await f.guest.asyncCall("resolve", [f.guestRoot, "inside/link"]);
    await f.guest.asyncCall("symlink", [link, "/outside"]);
    const directory = await f.page.asyncCall("resolve", [f.root, "inside"]);
    const watch = await f.page.watch(directory.node, { recursive: true });
    f.guest.write(handle, [new Uint8Array([1])], 0);
    expect((await watch.read()).events.map((event) => event.name)).toEqual(["sub/a"]);
    await f.guest.asyncCall("setMode", [from.parent, 0o200]);
    await watch.read();
    f.guest.write(handle, [new Uint8Array([2])], 0);
    expect((await watch.read()).events).toEqual([]);
    await f.guest.asyncCall("setMode", [from.parent, 0o700]);
    await watch.read();
    await f.page.asyncCall("move", ["/inside/sub", "/moved"]);
    await watch.read();
    f.guest.write(handle, [new Uint8Array([3])], 0);
    expect((await watch.read()).events).toEqual([]);
    await f.page.asyncCall("mkdirp", ["/inside/sub"]);
    const replacement = await file(f.guest, f.guestRoot, "inside/sub/a");
    await f.guest.asyncCall("resize", [replacement, 16, false]);
    await watch.read();
    f.guest.write(replacement, [new Uint8Array([4])], 0);
    expect((await watch.read()).events.map((event) => event.name)).toEqual(["sub/a"]);
    await f.page.asyncCall("remove", ["/inside/sub"]);
    expect((await watch.read()).events.some((event) => event.type === "rename")).toBe(true);
    await watch.close();
  } finally {
    await f.close();
  }
}, 10000);

test("UTF8 byte limit, stale ring recovery, and safe-integer exhaustion are explicit", async () => {
  const f = await fixture();
  try {
    const watch = await f.page.watch(f.root);
    const fitting = "é".repeat(512);
    await file(f.guest, f.guestRoot, fitting);
    expect((await watch.read()).events.some((event) => event.name === fitting)).toBe(true);
    const oversized = "é".repeat(513);
    await file(f.guest, f.guestRoot, oversized);
    expect((await watch.read()).kind).toBe("overflow");
    await watch.close();
    try {
      await f.page.watch(f.root);
      throw new Error("accepted");
    } catch (error) {
      expect(error).toMatchObject({ errno: 6 });
    }
    await f.page.asyncCall("remove", ["/" + oversized]);
    const recovered = await f.page.watch(f.root);
    await f.page.asyncCall("remove", ["/" + fitting]);
    expect((await recovered.read()).kind).toBe("events");
    f.backend.shared.mutate(undefined, undefined, () => {
      const cells = f.backend.shared.watch.cells;
      cells[1] = -2;
      cells[2] = 0x1fffff;
    });
    const handle = await file(f.guest, f.guestRoot, "final");
    expect(typeof handle).toBe("number");
    expect((await recovered.read()).kind).toBe("overflow");
    await recovered.close();
    try {
      await f.page.watch(f.root);
      throw new Error("accepted");
    } catch (error) {
      expect(error).toMatchObject({ errno: 6 });
    }
  } finally {
    await f.close();
  }
}, 10000);

test("first index capture is shared beyond 128 watches and idle next performs no scans or RPCs", async () => {
  const f = await fixture();
  try {
    const handle = await file(f.guest, f.guestRoot, "one");
    await f.guest.asyncCall("resize", [handle, 16, false]);
    const identity = f.backend.ensureIdentity.bind(f.backend);
    let visited = 0;
    f.backend.ensureIdentity = (node) => {
      visited++;
      return identity(node);
    };
    const first = await f.page.watch(f.root);
    const captured = visited;
    const watches = [first];
    for (let i = 1; i < 256; i++) watches.push(await f.page.watch(f.root));
    expect(visited - captured).toBe(255);
    const call = f.page.asyncCall.bind(f.page);
    let calls = 0;
    f.page.asyncCall = (...args) => {
      calls++;
      return call(...args);
    };
    const beforeIdle = visited;
    const pending = first.next();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const armed = calls;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(armed).toBe(1);
    expect(calls).toBe(armed);
    expect(visited).toBe(beforeIdle);
    f.guest.write(handle, [new Uint8Array([8])], 0);
    expect((await pending).events.length).toBe(1);
    for (const watch of watches) await watch.close();
    expect(f.backend.shared.watch.active).toBe(false);
    expect(WATCH_BYTES).toBe(147472);
    const ordinary = new SharedFilesystemState();
    expect(ordinary.watch.active).toBe(false);
    expect(ordinary.buffer.byteLength).toBeGreaterThan(147472);
  } finally {
    await f.close();
  }
  const fs = new MemFS();
  for (let index = 0; index < 4096; index++) fs.writeFile("/" + index, new Uint8Array());
  const large = await fixture(new MemoryBackend(fs));
  try {
    const watch = await large.page.watch(large.root);
    expect(large.backend.shared.watch.active).toBe(true);
    await watch.close();
    expect(large.backend.shared.watch.active).toBe(false);
  } finally {
    await large.close();
  }
}, 10000);

test("AbortSignal closes an armed next and enforces subscription ownership", async () => {
  const f = await fixture();
  try {
    const controller = new AbortController();
    const watch = await f.page.watch(f.root, { signal: controller.signal });
    await expect(f.guest.asyncCall("watchRead", [1])).rejects.toMatchObject({ errno: 8 });
    const pending = watch.next();
    controller.abort();
    expect((await pending).kind).toBe("closed");
    await f.page.asyncCall("watchClose", [1]);
    expect(f.backend.shared.watch.active).toBe(false);
    await expect(f.page.watch(f.root, { signal: controller.signal })).rejects.toMatchObject({
      errno: 11,
    });
  } finally {
    await f.close();
  }
}, 10000);

for (const killed of [false, true])
  test(`real guest watcher receives peer direct commit or is forcibly reaped, killed=${killed}`, async () => {
    const f = await fixture();
    const connection = f.page.fork();
    const worker = new Worker(new URL("./watch-direct-worker.ts", import.meta.url).href);
    const stopped = workerStopped(worker);
    try {
      const handle = await file(f.guest, f.guestRoot, "one");
      await f.guest.asyncCall("resize", [handle, 16, false]);
      let ready!: () => void;
      let finish!: (batch: { events: { name: string }[] }) => void;
      // A worker startup failure rejects instead of looking like a missed delivery.
      const failed = new Promise<never>((_, reject) => {
        worker.onerror = (event) => reject(event.error ?? new Error(event.message));
      });
      const started = failureRace(
        new Promise<void>((resolve) => {
          ready = resolve;
        }),
        failed,
      );
      const done = failureRace(
        new Promise<{ events: { name: string }[] }>((resolve) => {
          finish = resolve;
        }),
        failed,
      );
      worker.onmessage = ({ data }) => {
        if (data === "ready") ready();
        else finish(data);
      };
      worker.postMessage({ connection, mode: "watch", control: new SharedArrayBuffer(8) }, [
        connection.port,
      ]);
      await started;
      expect(f.backend.shared.watch.active).toBe(true);
      if (killed) {
        await stopWorker(worker, connection, stopped);
        f.service.sweep();
        expect(f.backend.shared.watch.active).toBe(false);
        return;
      }
      expect(f.guest.write(handle, [new Uint8Array([4])], 0)).toBe(1);
      expect((await done).events.map((event) => event.name)).toEqual(["one"]);
    } finally {
      await stopWorker(worker, connection, stopped);
      await f.close();
    }
  }, 10000);

test("watch registration and idle delivery never hydrate cold persistent contents", async () => {
  const payloads = new Map([["fixture-payload", new Uint8Array([65, 66, 67])]]);
  let reads = 0;
  const backend = await PersistentBackend.open(
    {
      ...fixturePayloadHooks(payloads),
      async reserveIdentity() {
        return nextReservation(undefined);
      },
      async load() {
        return coldPublicationRoot();
      },
      async read() {
        reads++;
        throw new Error("watch hydrated file contents");
      },
      async readRange() {
        reads++;
        throw new Error("watch read a cold payload range");
      },
      async persist() {},
      async flush() {},
      async close() {},
    },
    { intervalMs: 0 },
  );
  const f = await fixture(backend);
  try {
    const watch = await f.page.watch(f.root, { recursive: true });
    const path = await f.page.asyncCall("resolve", [f.root, "file"]);
    const target = await f.page.watch(path.node);
    const pending = watch.next();
    await Bun.sleep(30);
    expect(reads).toBe(0);
    expect(f.page.shared.publication).toBeUndefined();
    await watch.close();
    expect((await pending).kind).toBe("closed");
    await target.close();
    expect(reads).toBe(0);
  } finally {
    await f.close();
  }
}, 10000);

test("observed service revocation detaches the watch AbortSignal listener", async () => {
  const f = await fixture();
  const controller = new AbortController();
  const remove = controller.signal.removeEventListener.bind(controller.signal);
  let removed = 0;
  controller.signal.removeEventListener = (
    ...args: Parameters<AbortSignal["removeEventListener"]>
  ) => {
    removed++;
    remove(...args);
  };
  try {
    const watch = await f.guest.watch(f.guestRoot, { signal: controller.signal });
    const pending = watch.next();
    revokeFilesystem(f.guest.connection);
    f.service.sweep();
    await expect(pending).rejects.toMatchObject({ errno: 11 });
    expect(removed).toBe(1);
    expect((await watch.read()).kind).toBe("closed");
  } finally {
    await f.close();
  }
}, 10000);

test("namespace event names preserve a leading UTF8 BOM", async () => {
  const f = await fixture();
  try {
    const watch = await f.page.watch(f.root);
    await file(f.guest, f.guestRoot, "\ufeffentry");
    expect((await watch.read()).events).toContainEqual(
      expect.objectContaining({ type: "rename", name: "\ufeffentry" }),
    );
    await watch.close();
  } finally {
    await f.close();
  }
}, 10000);

const RECURSIVE = 1;
const CHANGE = 1;
const RENAME = 2;
const OVERFLOW = 3;

/** The real WASI adapter and watch service in one thread; calls are counted at the service.
 * Each call takes a request buffer from a real allocator, as FilesystemClient's calls do. */
function guestWatches(
  hooks: {
    afterOpen?(): void;
    duringRead?(): void;
    withDrain?: boolean;
    watchLimits?: WatchResourceLimits;
    failDrain?: () => number | undefined;
  } = {},
) {
  const backend = new MemoryBackend(
    new MemFS(),
    nextReservation(undefined),
    undefined,
    hooks.watchLimits,
  );
  backend.execute("mkdirp", ["/dir/sub"], new Uint8Array());
  const write = (path: string, byte = 1) =>
    backend.execute("writeFile", [path, false], new Uint8Array([byte]));
  write("/dir/a");
  write("/dir/sub/b");
  const service = new WatchService(backend);
  const calls = { open: 0, read: 0, drain: 0, close: 0 };
  const state = { revoked: false, remote: false };
  const pool = new FilesystemRequestPool(createRequestBudget());
  const allocator = new FilesystemRequestAllocator(pool.take(new SharedArrayBuffer(4)));
  const release = (buffer: FilesystemRequestBuffer) => {
    releaseRequestBuffer(buffer, REQUEST_CLIENT);
    releaseRequestBuffer(buffer, REQUEST_SERVICE);
  };
  const request = <T>(call: () => T): T => {
    const buffer = allocator.allocate(64);
    try {
      return call();
    } finally {
      release(buffer);
    }
  };
  /** Occupy every outstanding request slot until the returned release runs. */
  const saturate = () => {
    const held = Array.from({ length: FILESYSTEM_REQUEST_LIMITS.outstanding }, () =>
      allocator.allocate(64),
    );
    return () => held.forEach(release);
  };
  const source: WatchFileSystem = {
    cells: backend.shared.watch.cells,
    get revoked() {
      return state.revoked;
    },
    get remote() {
      return state.remote;
    },
    get canDrain() {
      return !!hooks.withDrain && !state.remote;
    },
    open: (handle, recursive) =>
      request(() => {
        calls.open++;
        if (state.revoked) throw new FilesystemError(11);
        const id = service.open(1, handle, recursive, () => false);
        hooks.afterOpen?.();
        return id;
      }),
    read: (id) =>
      request(() => {
        calls.read++;
        const batch = service.read(1, id);
        hooks.duringRead?.();
        return batch;
      }),
    ...(hooks.withDrain
      ? {
          drain: () =>
            request(() => {
              calls.drain++;
              const fail = hooks.failDrain?.();
              if (fail !== undefined) throw new FilesystemError(fail);
              const held = service.drainHeld(1);
              try {
                hooks.duringRead?.();
                return { entries: held.entries, more: held.more };
              } finally {
                held.release();
              }
            }),
        }
      : {}),
    close: (id) =>
      request(() => {
        calls.close++;
        service.close(1, id);
      }),
  };
  const fs: FileSystem = Object.assign(backend.fs, { watches: source });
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
  const descriptor = (path: string) => {
    const node = backend.fs.lookup(path)!;
    const handle = backend.fs.handleForNode(node);
    backend.fs.retain(handle);
    const resource: Resource =
      node.kind === "dir"
        ? { kind: "directory", handle }
        : { kind: "file", handle, offset: 0, append: false };
    return wasi.descriptors.open(resource, RIGHTS_ALL, RIGHTS_ALL);
  };
  return { backend, calls, state, wasi, guest: watchGuest(instance), write, descriptor, saturate };
}

/** Readiness neither calls the service nor writes guest memory or the commit counter. */
function expectReady(h: ReturnType<typeof guestWatches>, value: number): void {
  const calls = { ...h.calls };
  const generation = Atomics.load(h.backend.shared.watch.cells, 3);
  const memory = new Uint8Array(h.guest.memory.buffer).slice();
  for (let query = 0; query < 3; query++) expect(h.guest.ready()).toBe(value);
  expect(h.calls).toEqual(calls);
  expect(Atomics.load(h.backend.shared.watch.cells, 3)).toBe(generation);
  expect(new Uint8Array(h.guest.memory.buffer)).toEqual(memory);
}

test("guest watch_ready is non-consuming across idle, partial drains and later commits", () => {
  const h = guestWatches();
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
  // The second watch's service queue is still unread after the first drains the root ring.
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

test("a planned write drains earlier direct watch records and allocates one version per write", async () => {
  const f = await fixture();
  try {
    const direct = await file(f.guest, f.guestRoot, "direct");
    const planned = await file(f.page, f.root, "planned");
    await f.guest.asyncCall("resize", [direct, 1, false]);
    await f.page.asyncCall("resize", [planned, 1, false]);
    const watch = await f.page.watch(f.root);
    const shared = f.backend.shared;
    const available = shared.identities.available;
    const cursor = shared.watch.sequence;
    expect(f.guest.tryWrite(direct, [new Uint8Array([1])], 0)).toBe(1);
    expect(await f.page.asyncCall("write", [planned, 0], new Uint8Array([2]))).toBe(1);
    expect(available - shared.identities.available).toBe(2n);
    expect(shared.watch.sequence - cursor).toBe(3);
    expect((await watch.read()).events.map((event) => event.name)).toEqual(["direct", "planned"]);
    await watch.close();
  } finally {
    await f.close();
  }
});

test("ordinary backend watch failure clears suppression on the same shared state", () => {
  const backend = new MemoryBackend();
  backend.execute("writeFile", ["/file"], new Uint8Array([1]));
  const root = backend.fs.preopen("/");
  const path = backend.fs.resolve(root, "file");
  if (typeof path === "number" || path.node === undefined) throw new Error("missing file");
  const handle = path.node;
  const shared = backend.shared;
  const failure = new Error("ordinary watch delivery failed");
  const deliver = spyOn(shared.watch, "effects").mockImplementation(() => {
    throw failure;
  });
  shared.watch.retain();
  try {
    expect(shared.publication).toBeUndefined();
    expect(() => backend.execute("write", [handle, 0], new Uint8Array([2]))).toThrow(failure);
    expect(deliver).toHaveBeenCalledTimes(1);
    const cursor = shared.watch.sequence;
    const before = shared.identity(handle);
    const mode = shared.stat(handle)?.mode;
    if (!before || mode === undefined) throw new Error("missing file identity or mode");
    const available = shared.identities.available;
    const records = shared.mutate(undefined, undefined, () => {
      expect(shared.write(handle, [new Uint8Array([3])], 0)).toBe(1);
      return shared.watch.read(cursor);
    });
    expect(shared.identity(handle)?.version).not.toBe(before.version);
    expect(available - shared.identities.available).toBe(1n);
    expect(records).toEqual([{ kind: "metadata", file: before.id, mode }]);
  } finally {
    shared.watch.release();
    deliver.mockRestore();
  }
});

test("guest watch_ready retains overflow and end until the registration closes", () => {
  const h = guestWatches();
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

test("guest watch_ready exposes real service permission errors without losing later updates", () => {
  const h = guestWatches();
  const { id } = h.guest.open(h.descriptor("/dir"));
  const handle = h.backend.fs.handleForNode(h.backend.fs.lookup("/dir")!);
  h.backend.execute("setMode", [handle, 0o300], new Uint8Array());
  expectReady(h, 1);
  expect(h.guest.read(id).errno).toBe(2);
  expectReady(h, 1);
  expect(h.guest.read(id).errno).toBe(2);
  expect(h.wasi.filesystemWatches?.pending()).toBe(true);
  h.backend.execute("setMode", [handle, 0o700], new Uint8Array());
  h.write("/dir/a", 9);
  expectReady(h, 1);
  expect(h.guest.drain(id).records).toContainEqual({ type: CHANGE, name: "a" });
  expectReady(h, 0);
  expect(h.guest.close(id)).toBe(0);
});

test("guest watch_ready reports revocation with live registrations while scheduling stays idle", () => {
  const h = guestWatches();
  const first = h.guest.open(h.descriptor("/dir")).id;
  const second = h.guest.open(h.descriptor("/dir")).id;
  expectReady(h, 0);
  h.state.revoked = true;
  expectReady(h, 1);
  expect(h.wasi.filesystemWatches?.pending()).toBe(false);
  expect(h.guest.read(first).errno).toBe(11);
  expectReady(h, 1);
  expect(h.guest.close(first)).toBe(0);
  expectReady(h, 1);
  expect(h.guest.close(second)).toBe(0);
  expectReady(h, 0);
});

test("guest watch_ready sees a reentrant write during a service read", () => {
  let inject = true;
  const h = guestWatches({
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
  const h = guestWatches();
  const { id } = h.guest.open(h.descriptor("/dir"));
  const forEach = Map.prototype.forEach;
  const size = Object.getOwnPropertyDescriptor(Map.prototype, "size")!;
  const load = Atomics.load;
  const poisoned = () => {
    throw new Error("guest replaced intrinsic");
  };
  let idle: number;
  let pending: number;
  let revoked: number;
  try {
    Map.prototype.forEach = poisoned;
    Object.defineProperty(Map.prototype, "size", { get: poisoned, configurable: true });
    Atomics.load = poisoned;
    idle = h.guest.ready();
    // Move the counter as a concurrent commit would.
    Atomics.add(h.backend.shared.watch.cells, 3, 1);
    pending = h.guest.ready();
    h.state.revoked = true;
    revoked = h.guest.ready();
  } finally {
    Map.prototype.forEach = forEach;
    Object.defineProperty(Map.prototype, "size", size);
    Atomics.load = load;
  }
  expect([idle, pending, revoked]).toEqual([0, 1, 1]);
  expect(h.guest.close(id)).toBe(0);
  expectReady(h, 0);
});

test("guest watch imports report direct, recursive and file names as packed records", () => {
  const h = guestWatches();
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
  const h = guestWatches();
  const { id } = h.guest.open(h.descriptor("/dir"), RECURSIVE);
  h.write("/dir/a", 2);
  h.write("/dir/sub/b", 3);
  const short = h.guest.read(id, 11);
  expect(short).toMatchObject({ errno: 42, length: 12 });
  const one = h.guest.read(id, 23);
  expect(one).toMatchObject({ errno: 0, length: 12, records: [{ type: CHANGE, name: "a" }] });
  const reads = h.calls.read;
  expect(h.guest.read(id).records).toEqual([{ type: CHANGE, name: "sub/b" }]);
  expect(h.calls.read).toBe(reads);
});

test("guest watch EAGAIN makes no service call while the commit counter is unchanged", () => {
  const h = guestWatches();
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
  const h = guestWatches();
  const first = h.guest.open(h.descriptor("/dir")).id;
  const second = h.guest.open(h.descriptor("/dir")).id;
  h.write("/dir/a", 2);
  // Reading `first` drains the shared ring into `second`'s service queue without a new commit.
  expect(h.guest.drain(first).records).toEqual([{ type: CHANGE, name: "a" }]);
  expect(h.wasi.filesystemWatches?.pending()).toBe(true);
  expect(h.guest.drain(second).records).toEqual([{ type: CHANGE, name: "a" }]);
  expect(h.wasi.filesystemWatches?.pending()).toBe(false);
});

test("a commit between service activation and watch_open's return reaches the first read", () => {
  let inject = true;
  const h = guestWatches({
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

test("guest watch coalescing merges only events still unread in the service", () => {
  const h = guestWatches();
  const { id } = h.guest.open(h.descriptor("/dir"));
  h.write("/dir/a", 2);
  h.write("/dir/a", 3);
  expect(h.guest.drain(id).records).toEqual([{ type: CHANGE, name: "a" }]);
  h.write("/dir/a", 4);
  expect(h.guest.drain(id).records).toEqual([{ type: CHANGE, name: "a" }]);
});

test("a full guest watch queue yields one terminal overflow record, then end of stream", () => {
  const h = guestWatches();
  const { id } = h.guest.open(h.descriptor("/dir"));
  for (let index = 0; index <= 128; index++) h.write(`/dir/f${index}`);
  const read = h.guest.read(id);
  expect(read).toMatchObject({ errno: 0, length: 8, records: [{ type: OVERFLOW, name: null }] });
  expect(h.calls.close).toBe(1);
  expect(h.backend.shared.watch.active).toBe(false);
  expect(h.guest.read(id)).toMatchObject({ errno: 0, length: 0 });
  expect(h.wasi.filesystemWatches?.pending()).toBe(false);
  expect(h.wasi.filesystemWatches?.active).toBe(false);
  expect(h.guest.close(id)).toBe(0);
  expect(h.calls.close).toBe(1);
});

test("guest watch imports validate before changing state and pass service errnos through", () => {
  const h = guestWatches();
  const root = h.descriptor("/dir");
  expect(h.guest.open(99).errno).toBe(8);
  expect(h.guest.open(1).errno).toBe(28);
  expect(h.guest.open(root, 2).errno).toBe(28);
  expect(h.guest.open(root, 0, 65534).errno).toBe(21);
  expect(h.calls.open).toBe(0);
  // Only the first subscription's capture can miss a node; later graphs keep detached history.
  const detached = h.descriptor("/dir/sub/b");
  h.backend.execute("remove", ["/dir/sub/b"], new Uint8Array());
  expect(h.guest.open(detached).errno).toBe(44);
  const { id } = h.guest.open(root);
  h.write("/dir/a", 2);
  expect(h.guest.read(id, 16, 65530).errno).toBe(21);
  expect(h.guest.read(id, 16, 1024, 65534).errno).toBe(21);
  expect(h.calls.read).toBe(0);
  expect(h.guest.read(id).records).toEqual([{ type: CHANGE, name: "a" }]);
  const locked = h.descriptor("/dir/sub");
  const sub = h.backend.fs.handleForNode(h.backend.fs.lookup("/dir/sub")!);
  h.backend.execute("setMode", [sub, 0o300], new Uint8Array());
  expect(h.guest.open(locked).errno).toBe(2);
  for (let index = 1; index < 256; index++) expect(h.guest.open(root).errno).toBe(0);
  expect(h.guest.open(root).errno).toBe(0);
  h.state.revoked = true;
  expect(h.guest.read(id).errno).toBe(11);
  expect(h.wasi.filesystemWatches?.pending()).toBe(false);
  expect(h.guest.close(id)).toBe(0);
  expect(h.guest.close(id)).toBe(8);
});

test("a filesystem without watches reports ENOTSUP and offers no readiness", () => {
  const fs = new MemFS();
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
  const h = guestWatches({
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
  const h = guestWatches();
  const { id } = h.guest.open(h.descriptor("/dir"));
  h.wasi.dropWatches();
  expectReady(h, 0);
  expect(h.wasi.filesystemWatches?.active).toBe(false);
  expect(h.guest.read(id).errno).toBe(8);
  expect(h.calls.close).toBe(0);
});

test("a guest watch read refused at request admission stays pending and delivers on retry", () => {
  const h = guestWatches();
  const { id } = h.guest.open(h.descriptor("/dir"));
  const release = h.saturate();
  h.write("/dir/a", 2);
  expect(h.guest.read(id).errno).toBe(6);
  expect(h.calls.read).toBe(0);
  expect(h.wasi.filesystemWatches?.pending()).toBe(true);
  expectReady(h, 1);
  release();
  expect(h.guest.drain(id).records).toEqual([{ type: CHANGE, name: "a" }]);
  expect(h.calls.read).toBe(1);
});

test("a guest watch close refused at request admission keeps its id for a retry", () => {
  const h = guestWatches();
  const { id } = h.guest.open(h.descriptor("/dir"));
  const release = h.saturate();
  h.write("/dir/a", 2);
  expectReady(h, 1);
  expect(h.guest.close(id)).toBe(6);
  expectReady(h, 1);
  expect(Atomics.load(h.backend.shared.watch.cells, 0)).toBe(1);
  release();
  expect(h.guest.close(id)).toBe(0);
  expectReady(h, 0);
  expect(Atomics.load(h.backend.shared.watch.cells, 0)).toBe(0);
  expect(h.guest.close(id)).toBe(8);
});

test("batched watchDrain and watch_next deliver only matching watches in one service call", () => {
  const h = guestWatches({ withDrain: true });
  const target = h.guest.open(h.descriptor("/dir/a")).id;
  const idleIds: number[] = [];
  const sub = h.descriptor("/dir/sub");
  for (let index = 0; index < 1500; index++) idleIds.push(h.guest.open(sub).id);
  expectReady(h, 0);
  expect(h.guest.next().errno).toBe(6);
  expect(h.calls.drain).toBe(0);
  expect(h.calls.read).toBe(0);

  h.write("/dir/a", 2);
  expectReady(h, 1);
  expect(h.guest.next()).toMatchObject({
    errno: 0,
    id: target,
    records: [{ type: CHANGE, name: null }],
  });
  expect(h.guest.next().errno).toBe(6);
  expect(h.calls.drain).toBe(1);
  expect(h.calls.read).toBe(0);
  expectReady(h, 0);

  // Unrelated commit makes one drain returning empty and zero per-watch reads.
  h.backend.execute("writeFile", ["/outside", false], new Uint8Array([1]));
  expectReady(h, 1);
  expect(h.guest.next().errno).toBe(6);
  expect(h.calls.drain).toBe(2);
  expect(h.calls.read).toBe(0);
  expectReady(h, 0);

  // Reading a single watch id via watch_read stays scoped to that watch (never drains others).
  h.write("/dir/a", 3);
  expect(h.guest.read(idleIds[0]!).errno).toBe(6);
  expect(h.calls.drain).toBe(2);
  expect(h.calls.read).toBe(1);
  expect(h.guest.read(target).records).toEqual([{ type: CHANGE, name: null }]);
  expect(h.calls.drain).toBe(2);
  expect(h.calls.read).toBe(2);
  expectReady(h, 1);
  // Final watch_next drains remaining unobserved idle watches in one call.
  expect(h.guest.next().errno).toBe(6);
  expect(h.calls.drain).toBe(3);
  expectReady(h, 0);

  expect(h.guest.close(target)).toBe(0);
  for (const id of idleIds) expect(h.guest.close(id)).toBe(0);
  expectReady(h, 0);
});

test("per-ID watch_read keeps coalescing and bounded overflow; interleaved watch_next bounds guest cache", () => {
  // Repro 1a: writing two watched files twice while reading only the second between writes
  // coalesces the first file's changes to a single record.
  const h = guestWatches({ withDrain: true });
  h.write("/dir/b", 1);
  const first = h.guest.open(h.descriptor("/dir/a")).id;
  const second = h.guest.open(h.descriptor("/dir/b")).id;
  h.write("/dir/a", 2);
  h.write("/dir/b", 2);
  expect(h.guest.read(second).records).toEqual([{ type: CHANGE, name: null }]);
  expect(h.calls.drain).toBe(0);
  h.write("/dir/a", 3);
  h.write("/dir/b", 3);
  expect(h.guest.read(second).records).toEqual([{ type: CHANGE, name: null }]);
  expect(h.guest.read(first).records).toEqual([{ type: CHANGE, name: null }]);
  expect(h.calls.drain).toBe(0);
  expectReady(h, 0);

  // Repro 1b: 130 distinct creates in an unread directory while reading another watch
  // yields one terminal overflow instead of accumulating unbounded records.
  const unreadDir = h.guest.open(h.descriptor("/dir/sub")).id;
  for (let i = 0; i < 130; i++) {
    h.write(`/dir/sub/f${i}`, i & 0xff);
    if (i % 40 === 39) {
      h.write("/dir/b", i & 0xff);
      expect(h.guest.read(second).records).toEqual([{ type: CHANGE, name: null }]);
    }
  }
  expect(h.guest.read(unreadDir).records).toEqual([{ type: OVERFLOW, name: null }]);
  expect(h.guest.read(unreadDir)).toMatchObject({ errno: 0, length: 0, records: [] });
  expect(h.guest.close(unreadDir)).toBe(0);

  // Repro 1c: interleaved watch_next delivers buffered batches before starting another drain,
  // so an unread watch cannot evade per-watch overflow across drains.
  const dir2 = h.guest.open(h.descriptor("/dir/sub")).id;
  h.write("/dir/a", 10);
  h.write("/dir/sub/seed", 1);
  // First watch_next drains both watches and returns one, leaving the other buffered.
  const firstNext = h.guest.next();
  expect(firstNext.errno).toBe(0);
  const drainsBeforeBurst = h.calls.drain;
  const pendingId = firstNext.id === first ? dir2 : first;
  // While pendingId is still buffered, 130 creates happen in /dir/sub; reading an unrelated
  // watch (`second`) by ID does not drain /dir/sub again before its buffer is consumed.
  for (let i = 0; i < 130; i++) {
    h.write(`/dir/sub/g${i}`, i & 0xff);
    if (i === 64) {
      h.write("/dir/b", 11);
      expect(h.guest.read(second).records).toEqual([{ type: CHANGE, name: null }]);
    }
  }
  // Consuming the remaining buffered entry uses zero extra drains.
  const secondNext = h.guest.next();
  expect(secondNext.errno).toBe(0);
  expect(secondNext.id).toBe(pendingId);
  expect(h.calls.drain).toBe(drainsBeforeBurst);
  // Next watch_next drains the service and receives dir2's single terminal overflow.
  let sawOverflow = false;
  for (let step = 0; step < 5; step++) {
    const res = h.guest.next();
    if (res.errno === 6) break;
    if (res.id === dir2 && res.records.some((r) => r.type === OVERFLOW)) sawOverflow = true;
  }
  expect(sawOverflow).toBe(true);
  expect(h.guest.close(dir2)).toBe(0);
  expect(h.guest.close(first)).toBe(0);
  expect(h.guest.close(second)).toBe(0);
  expectReady(h, 0);
});

test("bounded watchDrain never overflows healthy watches under a 40,000-unit control budget and rolls back in order", () => {
  // Repro 2: 40,000-unit root control budget, 20 watches on /dir, 16 creates.
  const h = guestWatches({
    withDrain: true,
    watchLimits: { ...ORDINARY_WATCH_LIMITS, controlUnits: 40_000 },
  });
  const ids: number[] = [];
  for (let i = 0; i < 20; i++) ids.push(h.guest.open(h.descriptor("/dir")).id);
  for (let i = 0; i < 16; i++) h.write(`/dir/c${i}`, i);

  const delivered = new Map<number, string[]>();
  for (;;) {
    const res = h.guest.next();
    if (res.errno === 6) break;
    expect(res.errno).toBe(0);
    expect(res.records.some((r) => r.type === OVERFLOW)).toBe(false);
    const list = delivered.get(res.id) ?? [];
    for (const r of res.records) if (r.name) list.push(r.name);
    delivered.set(res.id, list);
  }
  // Multiple drains ran without any extra commit, and every watch received all 16 creates.
  expect(h.calls.drain).toBeGreaterThan(1);
  expect(delivered.size).toBe(20);
  for (const id of ids) {
    const names = new Set(delivered.get(id));
    for (let i = 0; i < 16; i++) expect(names.has(`c${i}`)).toBe(true);
  }
  expectReady(h, 0);
  for (const id of ids) expect(h.guest.close(id)).toBe(0);

  // Service-level rollback preserves event order before subsequent writes and fetches remainder.
  const backend = new MemoryBackend(new MemFS(), nextReservation(undefined), undefined, {
    ...ORDINARY_WATCH_LIMITS,
    controlUnits: 40_000,
  });
  backend.execute("mkdirp", ["/d"], new Uint8Array());
  const svc = new WatchService(backend);
  const rootHandle = backend.fs.handleForNode(backend.fs.lookup("/d")!);
  const svcIds = Array.from({ length: 20 }, () => svc.open(1, rootHandle, false, () => false));
  for (let i = 0; i < 16; i++)
    backend.execute("writeFile", [`/d/k${i}`, false], new Uint8Array([1]));
  const cancelled = svc.drainHeld(1);
  expect(cancelled.more).toBe(true);
  expect(cancelled.entries.length).toBeGreaterThan(0);
  expect(cancelled.entries.length).toBeLessThan(20);
  // A new commit arrives before cancellation rolls back the first partial drain.
  backend.execute("writeFile", ["/d/after", false], new Uint8Array([2]));
  cancelled.rollback();

  const seen = new Map<number, string[]>();
  const recordEvents = (entries: readonly WatchDrainEntry[]) => {
    for (const entry of entries) {
      expect("batch" in entry && entry.batch.kind === "events").toBe(true);
      if ("batch" in entry && entry.batch.kind === "events") {
        seen.set(
          entry.id,
          entry.batch.events.map((e) => e.name ?? ""),
        );
      }
    }
  };
  let more = true;
  let rounds = 0;
  while (more) {
    rounds++;
    const held = svc.drainHeld(1);
    try {
      recordEvents(held.entries);
      more = held.more;
    } finally {
      held.release();
    }
  }
  expect(rounds).toBeGreaterThan(1);
  expect(seen.size).toBe(20);
  for (const id of svcIds) {
    const names = seen.get(id)!;
    // Earlier k0..k15 were restored ahead of "after".
    const firstK = names.indexOf("k0");
    const afterIdx = names.indexOf("after");
    expect(firstK).toBeGreaterThanOrEqual(0);
    expect(afterIdx).toBeGreaterThan(firstK);
  }
  svc.closeOwner(1);
});

test("watch_next initializes out_id on empty/unscoped errors and rejects overlapping spans with EINVAL", () => {
  let injectErrno: number | undefined;
  const h = guestWatches({ withDrain: true, failDrain: () => injectErrno });

  // Before any watch has opened: EAGAIN must clear sentinel 0xdeadbeef in out_id to 0.
  expect(h.guest.next()).toMatchObject({ errno: 6, id: 0 });

  // Open a watch and queue an event.
  const { id } = h.guest.open(h.descriptor("/dir"));
  h.write("/dir/a", 2);

  // Overlapping out_id and out_len (both at offset 16) -> EINVAL without consuming the event.
  const overlapWords = h.guest.next(64, 1024, 16, 16);
  expect(overlapWords.errno).toBe(28);
  // Partial overlap between out_id (16..20) and out_len (18..22) -> EINVAL.
  expect(h.guest.next(64, 1024, 16, 18).errno).toBe(28);
  // Buffer overlapping out_id or out_len when len > 0 -> EINVAL.
  expect(h.guest.next(64, 16, 24, 32).errno).toBe(28);
  expect(h.guest.next(64, 28, 16, 32).errno).toBe(28);
  // Non-overlapping out_id/out_len with empty buf (len === 0) is valid (returns ENOBUFS, nothing consumed).
  expect(h.guest.next(0, 16, 16, 24)).toMatchObject({ errno: 42, id, length: 12 });

  // Event was never consumed by rejected overlapping calls and still returns with exact id.
  expect(h.guest.next()).toMatchObject({
    errno: 0,
    id,
    records: [{ type: CHANGE, name: "a" }],
  });
  expectReady(h, 0);

  // Unscoped FilesystemError during drain clears out_id to 0.
  h.write("/dir/a", 3);
  injectErrno = 29;
  expect(h.guest.next()).toMatchObject({ errno: 29, id: 0 });
  injectErrno = undefined;
  expect(h.guest.next()).toMatchObject({
    errno: 0,
    id,
    records: [{ type: CHANGE, name: "a" }],
  });
  expect(h.guest.close(id)).toBe(0);
});

test("watch_next preserves ENOBUFS, permission errors, overflow, revocation and reentrant writes", () => {
  let inject = false;
  const h = guestWatches({
    withDrain: true,
    duringRead() {
      if (!inject) return;
      inject = false;
      h.write("/dir/sub/b", 8);
    },
  });
  const dir = h.guest.open(h.descriptor("/dir"), RECURSIVE).id;
  const handle = h.backend.fs.handleForNode(h.backend.fs.lookup("/dir")!);

  // ENOBUFS preserves queued records and reports id and needed length.
  h.write("/dir/a", 2);
  expect(h.guest.next(7)).toMatchObject({ errno: 42, id: dir, length: 12 });
  expectReady(h, 1);
  expect(h.guest.next()).toMatchObject({
    errno: 0,
    id: dir,
    records: [{ type: CHANGE, name: "a" }],
  });
  expectReady(h, 0);

  // Reentrant write during drain stays ready and delivers on the next call.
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

  // Permission denial surfaces EACCES with watch id, persists while unreadable, and clears on restore.
  h.backend.execute("setMode", [handle, 0o300], new Uint8Array());
  expectReady(h, 1);
  expect(h.guest.next()).toMatchObject({ errno: 2, id: dir });
  expectReady(h, 1);
  expect(h.guest.next()).toMatchObject({ errno: 2, id: dir });
  h.backend.execute("setMode", [handle, 0o700], new Uint8Array());
  h.write("/dir/a", 4);
  const recovered = h.guest.next();
  expect(recovered.errno).toBe(0);
  expect(recovered.id).toBe(dir);
  expect(recovered.records).toContainEqual({ type: CHANGE, name: "a" });
  expectReady(h, 0);

  // Overflow delivers terminal record then end of stream for that id.
  for (let index = 0; index <= 128; index++) h.write(`/dir/ov${index}`);
  expect(h.guest.next()).toMatchObject({
    errno: 0,
    id: dir,
    records: [{ type: OVERFLOW, name: null }],
  });
  expect(h.guest.next()).toMatchObject({ errno: 0, id: dir, length: 0, records: [] });
  expect(h.guest.close(dir)).toBe(0);
  expectReady(h, 0);

  // Revocation reports ECANCELED with the open watch id.
  const revokedWatch = h.guest.open(h.descriptor("/dir")).id;
  h.state.revoked = true;
  expectReady(h, 1);
  expect(h.guest.next()).toMatchObject({ errno: 11, id: revokedWatch });
  expect(h.guest.close(revokedWatch)).toBe(0);
  expectReady(h, 0);
});

test("FilesystemClient watchDrain RPC drains only ready subscriptions for its session", async () => {
  const f = await fixture();
  try {
    await f.page.asyncCall("create", [
      await f.page.asyncCall("resolve", [f.root, "dirA"]),
      "directory",
    ]);
    await f.page.asyncCall("create", [
      await f.page.asyncCall("resolve", [f.root, "dirB"]),
      "directory",
    ]);
    const guestA = await f.guest.asyncCall("resolve", [f.guestRoot, "dirA"]);
    const guestB = await f.guest.asyncCall("resolve", [f.guestRoot, "dirB"]);
    const a = await f.guest.asyncCall("watchOpen", [guestA.node, false]);
    const b = await f.guest.asyncCall("watchOpen", [guestB.node, false]);
    expect(await f.guest.asyncCall("watchDrain", [])).toEqual({ entries: [], more: false });
    await f.page.asyncCall("writeFile", ["/dirB/file.txt", false], new Uint8Array([1]));
    const drained = await f.guest.asyncCall("watchDrain", []);
    expect(drained.more).toBe(false);
    expect(drained.entries).toHaveLength(1);
    expect(drained.entries[0]).toMatchObject({ id: b, batch: { kind: "events" } });
    if ("batch" in drained.entries[0]! && drained.entries[0].batch.kind === "events") {
      expect(
        drained.entries[0].batch.events.some(
          (event: { type: string; name: string | null }) =>
            event.type === "rename" && event.name === "file.txt",
        ),
      ).toBe(true);
    }
    expect(await f.guest.asyncCall("watchDrain", [])).toEqual({ entries: [], more: false });
    await f.guest.asyncCall("watchClose", [a]);
    await f.guest.asyncCall("watchClose", [b]);
  } finally {
    await f.close();
  }
}, 10000);

test("peer fallback rotates watch_next across busy, permission-denied, and ended watches", () => {
  const h = guestWatches({ withDrain: false });
  h.state.remote = true;
  h.backend.execute("mkdirp", ["/dir1"], new Uint8Array());
  h.backend.execute("mkdirp", ["/dir2"], new Uint8Array());
  const w1 = h.guest.open(h.descriptor("/dir1")).id;
  const w2 = h.guest.open(h.descriptor("/dir2")).id;

  // Busy watch 1 must not starve a ready record queued on watch 2.
  h.write("/dir2/ready", 1);
  const seenBusy: number[] = [];
  for (let i = 0; i < 4; i++) {
    h.write(`/dir1/busy${i}`, i);
    const res = h.guest.next();
    expect(res.errno).toBe(0);
    seenBusy.push(res.id);
  }
  expect(seenBusy).toContain(w1);
  expect(seenBusy).toContain(w2);

  // Permission-denied watch 1 must not starve watch 2.
  const rootHandle = h.backend.execute("preopen", ["/"], new Uint8Array()) as number;
  const dir1Handle = (
    h.backend.execute("resolve", [rootHandle, "dir1"], new Uint8Array()) as { node: number }
  ).node;
  h.backend.execute("setMode", [dir1Handle, 0o000], new Uint8Array());
  h.write("/dir2/after-eacces", 2);
  const seenEacces = [h.guest.next(), h.guest.next()];
  expect(seenEacces.some((r) => r.id === w1 && r.errno === 2)).toBe(true);
  expect(seenEacces.some((r) => r.id === w2 && r.errno === 0 && r.records.length > 0)).toBe(true);
  h.backend.execute("setMode", [dir1Handle, 0o700], new Uint8Array());

  // Drain any stale records, then overflow watch 1 to END and verify watch 2 still makes progress.
  while (h.guest.next().errno === 0) {}
  for (let i = 0; i <= 128; i++) h.write(`/dir1/ov${i}`, i & 0xff);
  const ov = h.guest.read(w1);
  expect(ov.records).toEqual([{ type: OVERFLOW, name: null }]);
  h.write("/dir2/after-end", 3);
  const seenEnd = [h.guest.next(), h.guest.next()];
  expect(seenEnd.some((r) => r.id === w1 && r.errno === 0 && r.length === 0)).toBe(true);
  expect(seenEnd.some((r) => r.id === w2 && r.errno === 0 && r.records.length > 0)).toBe(true);

  expect(h.guest.close(w1)).toBe(0);
  expect(h.guest.close(w2)).toBe(0);
});

test("watchDrain checks queued count before taking a batch and bounds terminal and permission replies", () => {
  const backend = new MemoryBackend();
  const service = new WatchService(backend);
  backend.execute("mkdirp", ["/d1"], new Uint8Array());
  backend.execute("mkdirp", ["/d2"], new Uint8Array());
  const root = backend.execute("preopen", ["/"], new Uint8Array()) as number;
  const h1 = (backend.execute("resolve", [root, "d1"], new Uint8Array()) as { node: number }).node;
  const h2 = (backend.execute("resolve", [root, "d2"], new Uint8Array()) as { node: number }).node;
  const w1 = service.open(1, h1, false, () => false);
  const w2 = service.open(1, h2, false, () => false);

  // Two watches with 91 events each must not exceed the 128-event reply cap.
  for (let i = 0; i < 45; i++) {
    backend.execute("writeFile", [`/d1/f${i}`, false], new Uint8Array([1]));
    backend.execute("writeFile", [`/d2/f${i}`, false], new Uint8Array([1]));
  }
  backend.execute("writeFile", ["/d1/f0", false], new Uint8Array([2]));
  backend.execute("writeFile", ["/d2/f0", false], new Uint8Array([2]));
  const first = service.drainHeld(1);
  const firstEvents = first.entries.reduce(
    (sum, entry) =>
      sum + ("batch" in entry && entry.batch.kind === "events" ? entry.batch.events.length : 0),
    0,
  );
  expect(first.entries).toHaveLength(1);
  expect(firstEvents).toBeLessThanOrEqual(128);
  expect(firstEvents).toBeGreaterThan(80);
  expect(first.more).toBe(true);
  first.release();

  const second = service.drainHeld(1);
  const secondEvents = second.entries.reduce(
    (sum, entry) =>
      sum + ("batch" in entry && entry.batch.kind === "events" ? entry.batch.events.length : 0),
    0,
  );
  expect(second.entries).toHaveLength(1);
  expect(secondEvents).toBeGreaterThan(80);
  expect(second.more).toBe(false);
  second.release();
  service.close(1, w1);
  service.close(1, w2);

  // 150 permission-denied watches must be bounded per drain and rotate to cover all 150 IDs.
  backend.execute("mkdirp", ["/denied"], new Uint8Array());
  const deniedHandle = (
    backend.execute("resolve", [root, "denied"], new Uint8Array()) as { node: number }
  ).node;
  const deniedIds: number[] = [];
  for (let i = 0; i < 150; i++) deniedIds.push(service.open(1, deniedHandle, false, () => false));
  backend.execute("setMode", [deniedHandle, 0o000], new Uint8Array());
  const d1 = service.drainHeld(1);
  expect(d1.entries.length).toBeLessThanOrEqual(128);
  expect(d1.more).toBe(true);
  d1.release();
  const seenDenied = new Set(d1.entries.map((e) => e.id));
  const d2 = service.drainHeld(1);
  expect(d2.entries.length).toBeLessThanOrEqual(128);
  for (const e of d2.entries) seenDenied.add(e.id);
  d2.release();
  expect(seenDenied.size).toBe(150);
  backend.execute("setMode", [deniedHandle, 0o700], new Uint8Array());
  for (const id of deniedIds) service.close(1, id);

  // 150 overflowed watches must be bounded per drain and rotate to cover all 150 IDs.
  backend.execute("mkdirp", ["/ov"], new Uint8Array());
  const ovHandle = (backend.execute("resolve", [root, "ov"], new Uint8Array()) as { node: number })
    .node;
  const ovIds: number[] = [];
  for (let i = 0; i < 150; i++) ovIds.push(service.open(1, ovHandle, false, () => false));
  for (let i = 0; i <= 128; i++)
    backend.execute("writeFile", [`/ov/x${i}`, false], new Uint8Array([1]));
  const o1 = service.drainHeld(1);
  expect(o1.entries.length).toBeLessThanOrEqual(128);
  expect(o1.more).toBe(true);
  o1.release();
  const seenOv = new Set(o1.entries.map((e) => e.id));
  const o2 = service.drainHeld(1);
  expect(o2.entries.length).toBeLessThanOrEqual(128);
  for (const e of o2.entries) seenOv.add(e.id);
  o2.release();
  expect(seenOv.size).toBe(150);
  service.closeOwner(1);
});

test("watch_next delivers every denied watch ID across capped drains without closing them", () => {
  const h = guestWatches({ withDrain: true });
  const root = h.backend.execute("preopen", ["/"], new Uint8Array()) as number;
  const dirHandle = (
    h.backend.execute("resolve", [root, "dir"], new Uint8Array()) as { node: number }
  ).node;
  const ids: number[] = [];
  for (let i = 0; i < 256; i++) ids.push(h.guest.open(h.descriptor("/dir")).id);
  h.backend.execute("setMode", [dirHandle, 0o000], new Uint8Array());
  const seen = new Set<number>();
  for (let i = 0; i < 512; i++) {
    const res = h.guest.next();
    expect(res.errno).toBe(2);
    seen.add(res.id);
  }
  expect(seen.size).toBe(256);
  h.backend.execute("setMode", [dirHandle, 0o700], new Uint8Array());
  for (const id of ids) expect(h.guest.close(id)).toBe(0);
});

test("watch routing and delivery accept migrated legacy paths within 4096 logical units even when UTF-16 length exceeds 4096", () => {
  const segment = projectLegacyPath("\ud800".repeat(80));
  expect(segment.length).toBe(240);
  expect(pathLogicalUnits(segment)).toBe(80);
  const segments = Array.from({ length: 20 }, () => segment);
  const relPath = segments.join("/");
  expect(relPath.length).toBeGreaterThan(4096);
  expect(pathLogicalUnits(relPath)).toBeLessThanOrEqual(4096);
  expect(pathByteLength(relPath)).toBeLessThanOrEqual(12288);

  const account = new RootWatchAccount(ORDINARY_WATCH_LIMITS);
  const routing = new WatchRouting(account);
  try {
    routing.push(1n, relPath);
    expect(routing.pop()).toEqual({ id: 1n, path: relPath });
    const tooLong = projectLegacyPath("\ud800".repeat(4097));
    expect(() => routing.push(1n, tooLong)).toThrow(expect.objectContaining({ errno: 6 }));
  } finally {
    routing.close();
  }

  const backend = new MemoryBackend();
  const service = new WatchService(backend);
  const root = backend.execute("preopen", ["/"], new Uint8Array()) as number;
  const watchId = service.open(1, root, true, () => false);
  const parentDir = `/${segments.slice(0, -1).join("/")}`;
  backend.execute("mkdirp", [parentDir], new Uint8Array());
  service.drainHeld(1).release();
  backend.execute("writeFile", [`/${relPath}`, false], new Uint8Array([1]));
  const drained = service.drainHeld(1);
  try {
    const forWatch = drained.entries.filter((e) => e.id === watchId);
    const names = forWatch.flatMap((e) =>
      "batch" in e && e.batch.kind === "events" ? e.batch.events.map((ev) => ev.name) : [],
    );
    expect(names).toContain(relPath);
    expect(forWatch.some((e) => "batch" in e && e.batch.kind === "overflow")).toBe(false);
  } finally {
    drained.release();
    service.closeOwner(1);
  }
});
