import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { createRuntime, type Runtime } from "../index.js";
import { WORKSPACE_CATALOG_NAME } from "../vfs/diskfs/workspace-catalog.js";
import { Errno } from "../vfs/errno.js";
import { createBrowserWorkspacesApi } from "../workspaces.js";
import {
  installFakeBrowserStorage,
  type FakeBrowserStorage,
  type FakeIndexedDb,
} from "./fixtures/fake-browser-storage.js";
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js";
import type { MountSpec } from "../vfs/public/types.js";
import type { KernelWorkerRequest } from "../vfs/worker/protocol.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse())
    await Promise.resolve()
      .then(stop)
      .catch(() => {});
});

function withBrowserStorage(): FakeBrowserStorage {
  const storage = installFakeBrowserStorage();
  cleanup.push(() => storage.restore());
  return storage;
}

// Settle through `.then`: Bun's `expect(promise).rejects` does not pump Worker replies.
function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => new Error("expected a rejection"),
    (error: unknown) => error,
  );
}

function memoryRuntime(): Runtime {
  const Kernel = kernelWorkerClass();
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  cleanup.push(() => runtime.dispose());
  return runtime;
}

const diskMount = (workspace: string, at = "/mnt") =>
  ({ at, type: "diskfs", workspace, createMountPoint: true }) as const;

const volumeName = (id: string): string => `waffle-diskfs-${id}`;

test("a runtime mount of a removed catalog workspace fails ENOENT and formats nothing", async () => {
  const { idb } = withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const { id } = await workspaces.create({ name: "removed" });
  expect(await workspaces.remove(id)).toEqual({ status: "deleted" });
  expect(idb.databases.has(volumeName(id))).toBe(false);
  const runtime = memoryRuntime();
  await runtime.filesystem.ready();
  const refused = await rejection(runtime.mounts.mount(diskMount(id)));
  expect(refused).toMatchObject({ errno: Errno.ENOENT });
  expect(idb.databases.has(volumeName(id))).toBe(false);
});

test("a runtime mount of an id the catalog never issued fails ENOENT and formats nothing", async () => {
  const { idb } = withBrowserStorage();
  const runtime = memoryRuntime();
  await runtime.filesystem.ready();
  const unknown = crypto.randomUUID();
  const refused = await rejection(runtime.mounts.mount(diskMount(unknown)));
  expect(refused).toMatchObject({ errno: Errno.ENOENT });
  expect(idb.databases.has(volumeName(unknown))).toBe(false);
  // Refusing an id leaves no catalog behind in an origin that never made one.
  expect(idb.databases.has(WORKSPACE_CATALOG_NAME)).toBe(false);
});

test("a startup mount list naming a removed workspace fails ENOENT", async () => {
  const { idb } = withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const { id } = await workspaces.create({ name: "stale route" });
  await workspaces.remove(id);
  const Kernel = kernelWorkerClass();
  const runtime = createRuntime({
    mounts: [{ at: "/", type: "diskfs", workspace: id }],
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  cleanup.push(() => runtime.dispose());
  expect(await rejection(runtime.filesystem.ready())).toMatchObject({ errno: Errno.ENOENT });
  expect(idb.databases.has(volumeName(id))).toBe(false);
});

test("dispose after a startup that failed ENOENT resolves and frees the page for a retry", async () => {
  const { idb, locks } = withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const { id } = await workspaces.create({ name: "looked up" });
  // The embedder's lookup sees the workspace; it is removed before the runtime opens it.
  const listed = await workspaces.list();
  expect(listed.map((workspace) => workspace.id)).toContain(id);
  await workspaces.remove(id);
  const Kernel = kernelWorkerClass();
  const failed = createRuntime({
    mounts: [{ at: "/", type: "diskfs", workspace: id }],
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  cleanup.push(() => failed.dispose());
  expect(await rejection(failed.filesystem.ready())).toMatchObject({ errno: Errno.ENOENT });
  // The open failure was reported once, by ready(); teardown has nothing new to report.
  expect(await failed.dispose()).toBeUndefined();
  expect(failed.disposed).toBe(true);
  expect(failed.filesystem.state.status).toBe("disposed");
  expect((await locks.query()).held).toEqual([]);
  expect(idb.databases.has(volumeName(id))).toBe(false);
  const fresh = await workspaces.create({ name: "fresh" });
  const retry = createRuntime({
    mounts: [{ at: "/", type: "diskfs", workspace: fresh.id }],
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  cleanup.push(() => retry.dispose());
  await retry.filesystem.ready();
  await retry.filesystem.writeFile("/retry.txt", "ok");
  await retry.dispose();
});

test("dispose after a failed startup still reports a new teardown failure", async () => {
  withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const { id } = await workspaces.create({ name: "removed" });
  await workspaces.remove(id);
  const Kernel = kernelWorkerClass();
  const runtime = createRuntime({
    mounts: [{ at: "/", type: "diskfs", workspace: id }],
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  cleanup.push(() => runtime.dispose());
  const teardown = new Error("cleanup hook failed");
  runtime.onDispose(() => {
    throw teardown;
  });
  expect(await rejection(runtime.filesystem.ready())).toMatchObject({ errno: Errno.ENOENT });
  expect(await rejection(runtime.dispose())).toBe(teardown);
});

/** A startup whose root opens and whose second mount names a removed workspace. */
async function secondMountFails(): Promise<{
  readonly mounts: readonly MountSpec[];
  readonly removed: string;
}> {
  const workspaces = createBrowserWorkspacesApi();
  const root = await workspaces.create({ name: "root" });
  const { id: removed } = await workspaces.create({ name: "removed" });
  await workspaces.remove(removed);
  return {
    mounts: [{ at: "/", type: "diskfs", workspace: root.id }, diskMount(removed)],
    removed,
  };
}

const pageOwner = Symbol.for("waffle.runtime.owner");

/** A runtime that keeps the page because a Worker never stopped; the test must free it. */
function releaseRetainedPage(): void {
  Reflect.deleteProperty(globalThis, pageOwner);
}

test("a failed startup whose kernel stop fails reports ENOENT and keeps the page on dispose", async () => {
  withBrowserStorage();
  const { mounts } = await secondMountFails();
  const Kernel = kernelWorkerClass({
    onStop: () => {
      throw new Error("terminate failed");
    },
  });
  const stages: [string, unknown][] = [];
  const runtime = createRuntime({
    mounts,
    workers: { fs: () => new Kernel() as unknown as Worker },
    onStartupStage: (stage, detail) => stages.push([stage, detail]),
  });
  cleanup.push(releaseRetainedPage);
  // The open error reaches both readiness channels, not the stop failure.
  expect(await rejection(runtime.filesystem.ready())).toMatchObject({ errno: Errno.ENOENT });
  expect(stages.at(-1)).toMatchObject(["failed", { errno: Errno.ENOENT }]);
  // An unstopped kernel is a new teardown failure: disposal rejects and keeps the page.
  expect(await rejection(runtime.dispose())).toBeInstanceOf(Error);
  expect(() => createRuntime({ filesystem: { storage: "memory" } })).toThrow(
    "A live page runtime already owns this page",
  );
});

test("dispose retries a kernel stop that failed at startup and then frees the page", async () => {
  withBrowserStorage();
  const { mounts } = await secondMountFails();
  let stops = 0;
  const Kernel = kernelWorkerClass({
    onStop: () => {
      stops++;
      if (stops === 1) throw new Error("terminate failed once");
    },
  });
  const runtime = createRuntime({
    mounts,
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  cleanup.push(releaseRetainedPage);
  expect(await rejection(runtime.filesystem.ready())).toMatchObject({ errno: Errno.ENOENT });
  await runtime.dispose();
  expect(stops).toBe(2);
  const retry = memoryRuntime();
  await retry.filesystem.ready();
});

test("filesystem.drain() keeps rejecting after a failed startup", async () => {
  withBrowserStorage();
  const { removed } = await secondMountFails();
  const Kernel = kernelWorkerClass();
  const fs = new SharedFilesystem({
    mounts: [{ at: "/", type: "diskfs", workspace: removed }],
    worker: () => new Kernel() as unknown as Worker,
  });
  cleanup.push(() => fs.dispose());
  expect(await rejection(fs.ready())).toMatchObject({ errno: Errno.ENOENT });
  expect(await rejection(fs.drain())).toMatchObject({ errno: Errno.ENOENT });
});

test("filesystem.drain() rejects when a ready callback throws while the kernel runs", async () => {
  const Kernel = kernelWorkerClass();
  const thrown = new Error("ready observer failed");
  const fs = new SharedFilesystem(
    { storage: "memory", worker: () => new Kernel() as unknown as Worker },
    (stage) => {
      if (stage === "ready") throw thrown;
    },
  );
  cleanup.push(() => fs.dispose());
  expect(await rejection(fs.ready())).toBe(thrown);
  expect(await rejection(fs.drain())).toBe(thrown);
  await fs.dispose();
});

test("a mount queued in the kernel when startup fails rejects, and dispose settles", async () => {
  withBrowserStorage();
  const { mounts, removed } = await secondMountFails();
  const Kernel = kernelWorkerClass();
  // The kernel never answers the queued mount: startup fails and the Worker stops first.
  class HoldingKernel extends Kernel {
    override postMessage(message: KernelWorkerRequest): void {
      if (message.type === "mountAdd") return;
      super.postMessage(message);
    }
  }
  const fs = new SharedFilesystem({
    mounts,
    worker: () => new HoldingKernel() as unknown as Worker,
  });
  cleanup.push(() => fs.dispose());
  const queued = rejection(fs.mounts.mount(diskMount(removed, "/late")));
  expect(await rejection(fs.ready())).toMatchObject({ errno: Errno.ENOENT });
  const hung = Symbol("hung");
  const settled = (pending: Promise<unknown>) =>
    Promise.race([pending, Bun.sleep(5_000).then(() => hung)]);
  expect(await settled(queued)).toMatchObject({ errno: Errno.ENOENT });
  expect(await settled(fs.dispose().then(() => "disposed"))).toBe("disposed");
});

test("a named root reusing a removed catalog id fails ENOENT instead of formatting", async () => {
  const { idb } = withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const { id } = await workspaces.create({ name: "named" });
  await workspaces.remove(id);
  const Kernel = kernelWorkerClass();
  const fs = new SharedFilesystem({
    storage: "indexeddb",
    name: id,
    worker: () => new Kernel() as unknown as Worker,
  });
  cleanup.push(() => fs.dispose());
  expect(await rejection(fs.ready())).toMatchObject({ errno: Errno.ENOENT });
  expect(idb.databases.has(volumeName(id))).toBe(false);
});

interface IndexedDbOverrides {
  /** Stands in for `indexedDB.databases()`; undefined leaves the fake's missing method. */
  readonly databases?: () => Promise<readonly { readonly name: string }[]>;
  /** Opening the catalog fails with this error. */
  readonly catalogOpenFails?: DOMException;
}

/** Install `idb` behind overrides of the factory's listing and catalog open. */
function overrideIndexedDb(idb: FakeIndexedDb, overrides: IndexedDbOverrides): void {
  const failedOpen = (error: DOMException) => {
    const request: { error: DOMException | null; onerror: (() => void) | null } = {
      error: null,
      onerror: null,
    };
    setTimeout(() => {
      request.error = error;
      request.onerror?.();
    }, 0);
    return request;
  };
  const factory = new Proxy(idb, {
    get(target, key) {
      if (key === "databases") return overrides.databases;
      if (key === "open" && overrides.catalogOpenFails) {
        const error = overrides.catalogOpenFails;
        return (name: string) =>
          name === WORKSPACE_CATALOG_NAME ? failedOpen(error) : target.open(name);
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  Object.defineProperty(globalThis, "indexedDB", {
    value: factory,
    configurable: true,
    writable: true,
  });
}

/** Expose `indexedDB.databases()` the way browsers do, listing the fake's stored databases. */
function listDatabases(idb: FakeIndexedDb): void {
  overrideIndexedDb(idb, {
    databases: async () => Array.from(idb.databases.keys(), (name) => ({ name })),
  });
}

test("a named root in an origin without a catalog opens only its own volume", async () => {
  const { idb } = withBrowserStorage();
  listDatabases(idb);
  const Kernel = kernelWorkerClass();
  const fs = new SharedFilesystem({
    storage: "indexeddb",
    name: "plain",
    worker: () => new Kernel() as unknown as Worker,
  });
  cleanup.push(() => fs.dispose());
  await fs.ready();
  expect(idb.opened).toEqual([volumeName("plain")]);
  // Once the origin has a catalog, the listing finds it and mounts read their row from it.
  const { id } = await createBrowserWorkspacesApi().create({ name: "listed" });
  await fs.dispose();
  const runtime = memoryRuntime();
  await runtime.filesystem.ready();
  idb.opened.length = 0;
  await runtime.mounts.mount(diskMount(id));
  expect(idb.opened).toEqual([WORKSPACE_CATALOG_NAME, volumeName(id)]);
});

test("create then mount opens the created volume, and the data reaches workspaces.open", async () => {
  withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const { id } = await workspaces.create({ name: "created" });
  const runtime = memoryRuntime();
  await runtime.filesystem.ready();
  const mounted = await runtime.mounts.mount(diskMount(id));
  expect(mounted.type).toBe("diskfs");
  await runtime.filesystem.writeFile("/mnt/kept.txt", "mounted");
  await runtime.filesystem.drain();
  await runtime.mounts.unmount(mounted.id);
  const session = await workspaces.open(id, { writable: false });
  const read = await session.filesystem.readFile("kept.txt");
  expect(new TextDecoder().decode(read.bytes)).toBe("mounted");
  await session.close();
});

test("an IndexedDB workspace mounted at // is the root, and vfs.storage reports it", async () => {
  withBrowserStorage();
  const { id } = await createBrowserWorkspacesApi().create({ name: "slashes" });
  const fs = new SharedFilesystem({
    storage: "opfs",
    mounts: [{ at: "//", type: "diskfs", workspace: id }],
    worker: () => new (kernelWorkerClass())() as unknown as Worker,
  });
  cleanup.push(() => fs.dispose());
  await fs.ready();
  expect(fs.vfs.storage).toBe("indexeddb");
});

test("the mount reads the catalog under the workspace lock and keeps it while mounted", async () => {
  const { idb, locks } = withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const { id } = await workspaces.create({ name: "leased" });
  const lockName = `waffle-diskfs-lock-${id}`;
  const heldAtCatalogRead: boolean[] = [];
  const open = idb.open.bind(idb);
  idb.open = (name: string) => {
    if (name === WORKSPACE_CATALOG_NAME) heldAtCatalogRead.push(locks.held(lockName));
    return open(name);
  };
  const runtime = memoryRuntime();
  await runtime.filesystem.ready();
  heldAtCatalogRead.length = 0;
  await runtime.mounts.mount(diskMount(id));
  // The kernel's catalog read happened with the lease `workspaces.open` and `remove` take.
  expect(heldAtCatalogRead).toEqual([true]);
  expect(locks.held(lockName)).toBe(true);
  const busy = await rejection(workspaces.open(id));
  expect(busy).toMatchObject({ errno: Errno.EBUSY });
  expect(await rejection(workspaces.remove(id))).toMatchObject({ errno: Errno.EBUSY });
});

test("a queued remove refuses the mount and stays retryable after its deletion fails", async () => {
  const { idb } = withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi({ deleteTimeoutMs: 0 });
  const { id } = await workspaces.create({ name: "queued" });
  const failDelete = Promise.withResolvers<void>();
  idb.onDelete = (_name, request, finish) => {
    idb.onDelete = undefined;
    void failDelete.promise.then(() => {
      request.error = new DOMException("deletion failed", "UnknownError");
      request.onerror?.();
    });
    void finish;
  };
  const removed = await workspaces.remove(id);
  expect(removed.status).toBe("queued");
  const runtime = memoryRuntime();
  await runtime.filesystem.ready();
  // The queued removal still holds the workspace lock.
  expect(await rejection(runtime.mounts.mount(diskMount(id)))).toMatchObject({
    errno: Errno.EBUSY,
  });
  failDelete.resolve();
  if (removed.status === "queued") await removed.settled.catch(() => undefined);
  // The tombstone stands: the volume is never mounted again, but removal can finish.
  expect(await rejection(runtime.mounts.mount(diskMount(id)))).toMatchObject({
    errno: Errno.ENOENT,
  });
  expect(await workspaces.remove(id)).toEqual({ status: "deleted" });
  expect(idb.databases.has(volumeName(id))).toBe(false);
});

test("a database listing that rejects still mounts a published workspace", async () => {
  const { idb } = withBrowserStorage();
  const { id } = await createBrowserWorkspacesApi().create({ name: "listed" });
  expect(id).toHaveLength(36);
  overrideIndexedDb(idb, {
    databases: () => Promise.reject(new DOMException("listing refused", "UnknownError")),
  });
  const runtime = memoryRuntime();
  await runtime.filesystem.ready();
  expect((await runtime.mounts.mount(diskMount(id))).type).toBe("diskfs");
  // A named root reusing the id opens the existing volume too, never a fresh one.
  await runtime.filesystem.writeFile("/mnt/kept.txt", "kept");
  await runtime.filesystem.drain();
  const Kernel = kernelWorkerClass();
  await runtime.dispose();
  const named = new SharedFilesystem({
    storage: "indexeddb",
    name: id,
    worker: () => new Kernel() as unknown as Worker,
  });
  cleanup.push(() => named.dispose());
  await named.ready();
  expect(named.mounts.list()[0]?.volume).toBe(`diskfs:${id}`);
  const decode = new TextDecoder();
  expect(named.mounts.list().map(({ at }) => decode.decode(at))).toEqual([
    "/",
    "/tmp",
    "/run",
    "/proc",
    "/dev",
  ]);
  expect(await named.readText("/kept.txt")).toBe("kept");
});

test("a catalog that cannot be read fails EIO, or EACCES where storage is denied", async () => {
  const { idb } = withBrowserStorage();
  const { id } = await createBrowserWorkspacesApi().create({ name: "unreadable" });
  const runtime = memoryRuntime();
  await runtime.filesystem.ready();
  overrideIndexedDb(idb, { catalogOpenFails: new DOMException("disk error", "UnknownError") });
  expect(await rejection(runtime.mounts.mount(diskMount(id)))).toMatchObject({
    errno: Errno.EIO,
  });
  overrideIndexedDb(idb, {
    databases: () => Promise.reject(new DOMException("denied", "SecurityError")),
    catalogOpenFails: new DOMException("denied", "SecurityError"),
  });
  expect(await rejection(runtime.mounts.mount(diskMount(id)))).toMatchObject({
    errno: Errno.EACCES,
  });
});

test("unmount releases an OPFS workspace lock and worker when the disk close rejects", async () => {
  const script = fileURLToPath(new URL("./fixtures/opfs-backend-probe.ts", import.meta.url));
  const probe = Bun.spawn([process.execPath, script, "unmount-close-error"], {
    stdout: "pipe",
    stderr: "inherit",
  });
  const output = await new Response(probe.stdout).text();
  expect(await probe.exited).toBe(0);
  expect(JSON.parse(output)).toEqual({
    heldBefore: true,
    result: Errno.EIO,
    listed: false,
    heldAfter: false,
    workerStopped: true,
    disposed: "ok",
  });
});

test.each([
  ["page-close-send-error", { result: Errno.EIO, listed: false, heldAfter: false, stopped: true }],
  ["page-close-withheld-reply", { result: "ok", listed: false, heldAfter: false, stopped: true }],
  ["kernel-close-loss", { result: Errno.EIO, terminateCalls: 1 }],
] as const)(
  "OPFS close retires its worker and releases the lease: %s",
  async (scenario, expected) => {
    const script = fileURLToPath(new URL("./fixtures/opfs-backend-probe.ts", import.meta.url));
    const probe = Bun.spawn([process.execPath, script, scenario], {
      stdout: "pipe",
      stderr: "inherit",
      signal: AbortSignal.timeout(4_000),
    });
    const output = await new Response(probe.stdout).text();
    expect(await probe.exited).toBe(0);
    expect(JSON.parse(output)).toEqual(expected);
  },
);

test("an OPFS worker failure, early, mid-probe or late, ends only a root whose disk uses that worker", async () => {
  const script = fileURLToPath(new URL("./fixtures/opfs-backend-probe.ts", import.meta.url));
  const probe = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "inherit" });
  const output = await new Response(probe.stdout).text();
  expect(await probe.exited).toBe(0);
  // A catalog workspace on IndexedDB, opened as a named `storage: "opfs"` root, reports where
  // it actually opened.
  const healthy = {
    ready: "ok",
    storage: "indexeddb",
    stoppedAtReady: true,
    ownershipLost: false,
    writeAfter: "ok",
  };
  expect(JSON.parse(output)).toEqual({
    indexedDbEarly: healthy,
    indexedDbLate: healthy,
    // During startup the loss fails the mount with EIO, like any other mount failure.
    opfsEarly: {
      ready: Errno.EIO,
      storage: "opfs",
      stoppedAtReady: true,
      ownershipLost: false,
      writeAfter: Errno.EIO,
    },
    // A running filesystem loses ownership.
    opfsLate: {
      ready: "ok",
      storage: "opfs",
      stoppedAtReady: false,
      ownershipLost: true,
      writeAfter: "VfsOwnerLostError",
    },
    // A failure while the legacy probe waits in getDirectory() fails startup and frees the lock.
    opfsMidProbe: { entered: true, lockHeldInProbe: true, ready: Errno.EIO, lockHeldAfter: false },
    // A startup mount still waiting on a lock fails too, and the root lets go of its lease.
    opfsLostWhileStartupWaits: { settled: Errno.EIO, rootLeaseHeld: false },
  });
});
