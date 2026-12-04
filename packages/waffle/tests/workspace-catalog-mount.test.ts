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
import type { KernelWorkerRequest, KernelWorkerResponse } from "../vfs/worker/protocol.js";
import { postPageReply } from "../vfs/worker/page-replies.js";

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

test.each(["unknown", "busy"])(
  "a failed %s mount leaves no directories after reopen",
  async (reason) => {
    withBrowserStorage();
    const workspaces = createBrowserWorkspacesApi();
    const { id } = await workspaces.create({ name: "busy target" });
    const held = reason === "busy" ? await workspaces.open(id) : undefined;
    if (held) cleanup.push(() => held.close());
    const openRoot = () =>
      new SharedFilesystem({
        storage: "indexeddb",
        name: "rollback-root",
        worker: () => new (kernelWorkerClass())() as unknown as Worker,
      });
    const fs = openRoot();
    cleanup.push(() => fs.dispose());
    await fs.ready();
    const workspace = reason === "busy" ? id : crypto.randomUUID();
    expect(
      await rejection(fs.mounts.mount(diskMount(workspace, "/failed-mount/nested"))),
    ).toMatchObject({ errno: reason === "busy" ? Errno.EBUSY : Errno.ENOENT });
    expect(await fs.lookup("/failed-mount")).toBeUndefined();
    await fs.sync();
    await fs.dispose();
    const reopened = openRoot();
    cleanup.push(() => reopened.dispose());
    await reopened.ready();
    expect(await reopened.lookup("/failed-mount")).toBeUndefined();
  },
);

test("invalid disk mount paths fail before locking or opening storage", async () => {
  const { idb, locks } = withBrowserStorage();
  const { id } = await createBrowserWorkspacesApi().create({ name: "invalid mount" });
  const runtime = memoryRuntime();
  await runtime.filesystem.ready();
  const opened = idb.opened.length;
  const requested = locks.requested.length;
  const at = new TextEncoder().encode("relative");
  const refused = await rejection(
    runtime.mounts.mount({
      at,
      type: "diskfs",
      workspace: id,
    }),
  );
  expect(refused).toMatchObject({ errno: Errno.EINVAL });
  expect(locks.requested.length).toBe(requested);
  expect(idb.opened.length).toBe(opened);

  const fs = new SharedFilesystem({
    storage: "indexeddb",
    mounts: [{ at, type: "diskfs", workspace: id }],
    worker: () => new (kernelWorkerClass())() as unknown as Worker,
  });
  cleanup.push(() => fs.dispose());
  expect(await rejection(fs.ready())).toMatchObject({ errno: Errno.EINVAL });
  expect(locks.requested.length).toBe(requested);
  expect(idb.opened.length).toBe(opened);
});

test("missing mount ancestors fail before storage opens at runtime and startup", async () => {
  const { idb, locks } = withBrowserStorage();
  const { id } = await createBrowserWorkspacesApi().create({ name: "missing parent" });
  const runtime = memoryRuntime();
  await runtime.filesystem.ready();
  const opened = idb.opened.length;
  const requested = locks.requested.length;
  const spec = {
    at: "/missing/../target",
    type: "diskfs",
    workspace: id,
    createMountPoint: false,
  } as const;
  expect(await rejection(runtime.mounts.mount(spec))).toMatchObject({ errno: Errno.ENOENT });
  expect(locks.requested.length).toBe(requested);
  expect(idb.opened.length).toBe(opened);
  const fs = new SharedFilesystem({
    storage: "memory",
    mounts: [{ at: "/", type: "tmpfs", rootMode: 0o755 }, spec],
    worker: () => new (kernelWorkerClass())() as unknown as Worker,
  });
  cleanup.push(() => fs.dispose());
  expect(await rejection(fs.ready())).toMatchObject({ errno: Errno.ENOENT });
  expect(locks.requested.length).toBe(requested);
  expect(idb.opened.length).toBe(opened);
});

test("dry-run detects read-only and file components after a missing directory", async () => {
  const { idb, locks } = withBrowserStorage();
  const { id } = await createBrowserWorkspacesApi().create({ name: "dry run" });
  const runtime = memoryRuntime();
  await runtime.filesystem.ready();
  await runtime.filesystem.writeFile("/regular", "file");
  const opened = idb.opened.length;
  const requested = locks.requested.length;
  for (const [path, errno] of [
    ["/proc/missing", Errno.EROFS],
    ["/missing/../regular", Errno.EEXIST],
    ["/missing/nested/../../proc/missing", Errno.EROFS],
    ["/missing/nested/../../regular", Errno.EEXIST],
  ] as const) {
    expect(await rejection(runtime.mounts.mount(diskMount(id, path)))).toMatchObject({ errno });
    expect(locks.requested.length).toBe(requested);
    expect(idb.opened.length).toBe(opened);
  }
  expect(await runtime.filesystem.lookup("/missing")).toBeUndefined();
});

test("a mount under a removed bind root fails before locking or reading the catalog", async () => {
  const { idb, locks } = withBrowserStorage();
  const { id } = await createBrowserWorkspacesApi().create({ name: "removed bind root" });
  const runtime = memoryRuntime();
  await runtime.filesystem.ready();
  await runtime.filesystem.mkdirp("/source");
  await runtime.filesystem.mkdirp("/bind");
  const source = await runtime.filesystem.root("/source");
  await runtime.mounts.bind(source, "/bind", { readOnly: false });
  await source.close();
  expect(await runtime.filesystem.remove("/source")).toBe(true);
  const opened = idb.opened.length;
  const requested = locks.requested.length;
  expect(await rejection(runtime.mounts.mount(diskMount(id, "/bind/child")))).toMatchObject({
    errno: Errno.ENOENT,
  });
  expect(locks.requested.length).toBe(requested);
  expect(idb.opened.length).toBe(opened);
});

test("workspace length errors precede invalid mount path errors", async () => {
  withBrowserStorage();
  const runtime = memoryRuntime();
  await runtime.filesystem.ready();
  expect(
    await rejection(
      runtime.mounts.mount({
        at: "relative",
        type: "diskfs",
        workspace: "w".repeat(1025),
      }),
    ),
  ).toMatchObject({ errno: Errno.ENAMETOOLONG });
});

test.each(["/made/../mounted", "/partial//child"])(
  "mount creation follows normal path traversal for %s",
  async (at) => {
    withBrowserStorage();
    const { id } = await createBrowserWorkspacesApi().create({ name: "mount path" });
    const runtime = memoryRuntime();
    await runtime.filesystem.ready();
    const mounted = await runtime.mounts.mount(diskMount(id, at));
    expect(mounted.type).toBe("diskfs");
  },
);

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
  const stuck = new Error("terminate failed");
  let stops = 0;
  const Kernel = kernelWorkerClass({
    onStop: () => {
      stops++;
      throw stuck;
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
  // An unstopped kernel is a new teardown failure: disposal retries the stop, then rejects with
  // exactly that failure and keeps the page.
  expect(await rejection(runtime.dispose())).toBe(stuck);
  expect(stops).toBe(2);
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
  const held: (() => void)[] = [];
  // The kernel never answers the queued mount: startup fails and the Worker stops first.
  class HoldingKernel extends Kernel {
    override postMessage(message: KernelWorkerRequest): void {
      if (message.type !== "mountAdd") return super.postMessage(message);
      held.push(() => super.postMessage(message));
    }
  }
  const fs = new SharedFilesystem({
    mounts,
    worker: () => new HoldingKernel() as unknown as Worker,
  });
  cleanup.push(() => fs.dispose());
  // Runs first: a disposal still joining the held mount settles once it is answered.
  cleanup.push(() => {
    for (const release of held.splice(0)) release();
  });
  const queued = rejection(fs.mounts.mount(diskMount(removed, "/late")));
  expect(await rejection(fs.ready())).toMatchObject({ errno: Errno.ENOENT });
  const hung = Symbol("hung");
  const settled = (pending: Promise<unknown>) =>
    Promise.race([pending, Bun.sleep(5_000).then(() => hung)]);
  expect(await settled(queued)).toMatchObject({ errno: Errno.ENOENT });
  expect(await settled(fs.dispose().then(() => "disposed"))).toBe("disposed");
});

test("a started kernel whose ready reply was lost keeps answering, and dispose closes it", async () => {
  withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const root = await workspaces.create({ name: "root" });
  const late = await workspaces.create({ name: "late" });
  const Kernel = kernelWorkerClass();
  let stops = 0;
  const requests: string[] = [];
  // The kernel starts, but the reply carrying that cannot be sent; the first terminate throws.
  class LostReadyKernel extends Kernel {
    override postMessage(message: KernelWorkerRequest): void {
      requests.push(message.type);
      if (message.type !== "init") return super.postMessage(message);
      void this.replyLost(message);
    }
    private async replyLost(init: KernelWorkerRequest): Promise<void> {
      const post = (reply: KernelWorkerResponse) => {
        if (reply.id === init.id && reply.ok) throw new DOMException("lost", "DataCloneError");
        queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data: reply })));
      };
      await postPageReply(post, init, await this.kernel.handleRequest(init));
    }
    override terminate(): void {
      stops++;
      if (stops === 1) throw new Error("terminate failed once");
      super.terminate();
    }
  }
  const fs = new SharedFilesystem({
    mounts: [{ at: "/", type: "diskfs", workspace: root.id }],
    worker: () => new LostReadyKernel() as unknown as Worker,
  });
  cleanup.push(() => fs.dispose());
  const mounted = fs.mounts.mount(diskMount(late.id));
  expect(await rejection(fs.ready())).toMatchObject({ errno: Errno.EIO, succeeded: true });
  // The running kernel's answer to the queued mount still reaches the page.
  expect(await mounted).toMatchObject({ type: "diskfs", volume: `diskfs:${late.id}` });
  await fs.dispose();
  // Disposal closed the started kernel gracefully, then stopped its Worker.
  expect(requests).toContain("dispose");
  expect(stops).toBe(2);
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
  readonly volumeOpenFails?: string;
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
  const open = (name: string) => {
    if (name === WORKSPACE_CATALOG_NAME && overrides.catalogOpenFails)
      return failedOpen(overrides.catalogOpenFails);
    if (name === overrides.volumeOpenFails)
      return failedOpen(new DOMException("open failed", "UnknownError"));
    return idb.open(name);
  };
  const factory = new Proxy(idb, {
    get(target, key) {
      if (key === "databases") return overrides.databases;
      if (key === "open" && (overrides.catalogOpenFails || overrides.volumeOpenFails)) return open;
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

test("a disk open failure leaves the created mount directories", async () => {
  const { idb } = withBrowserStorage();
  const { id } = await createBrowserWorkspacesApi().create({ name: "open failure" });
  const openRoot = () =>
    new SharedFilesystem({
      storage: "indexeddb",
      name: "open-failure-root",
      worker: () => new (kernelWorkerClass())() as unknown as Worker,
    });
  const fs = openRoot();
  cleanup.push(() => fs.dispose());
  await fs.ready();
  await fs.mkdirp("/existing");
  overrideIndexedDb(idb, { volumeOpenFails: volumeName(id) });
  expect(await rejection(fs.mounts.mount(diskMount(id, "/existing/new/nested")))).toMatchObject({
    message: "open failed",
  });
  expect(await fs.lookup("/existing/new/nested")).toMatchObject({ kind: "dir" });
  expect(await fs.lookup("/existing")).toMatchObject({ kind: "dir" });
  overrideIndexedDb(idb, {});
  await fs.sync();
  await fs.dispose();
  const reopened = openRoot();
  cleanup.push(() => reopened.dispose());
  await reopened.ready();
  expect(await reopened.lookup("/existing/new/nested")).toMatchObject({ kind: "dir" });
  expect(await reopened.lookup("/existing")).toMatchObject({ kind: "dir" });
});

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
  // One catalog read checks the row before the lock, the other re-reads it under the lock.
  expect(idb.opened).toEqual([WORKSPACE_CATALOG_NAME, WORKSPACE_CATALOG_NAME, volumeName(id)]);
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
  // The kernel checks the catalog before it requests the lock, then reads it again under the
  // lease `workspaces.open` and `remove` take.
  expect(heldAtCatalogRead).toEqual([false, true]);
  expect(locks.held(lockName)).toBe(true);
  const busy = await rejection(workspaces.open(id));
  expect(busy).toMatchObject({ errno: Errno.EBUSY });
  expect(await rejection(workspaces.remove(id))).toMatchObject({ errno: Errno.EBUSY });
});

test.each(["error", "wait"] as const)(
  "an unknown workspace with its lock held fails ENOENT without requesting the lock (onBusy %s)",
  async (onBusy) => {
    const { locks } = withBrowserStorage();
    const unknown = crypto.randomUUID();
    const lockName = `waffle-diskfs-lock-${unknown}`;
    const holding = Promise.withResolvers<void>();
    cleanup.push(() => holding.resolve());
    void locks.request(lockName, {}, () => holding.promise);
    const fs = new SharedFilesystem({
      storage: "memory",
      onBusy,
      worker: () => new (kernelWorkerClass())() as unknown as Worker,
    });
    cleanup.push(() => fs.dispose());
    await fs.ready();
    const requested = locks.requested.filter((name) => name === lockName).length;
    expect(await rejection(fs.mounts.mount(diskMount(unknown)))).toMatchObject({
      errno: Errno.ENOENT,
    });
    expect(locks.requested.filter((name) => name === lockName).length).toBe(requested);
    expect(locks.held(lockName)).toBe(true);
  },
);

test("a removal that lands between the catalog check and the lock refuses the mount", async () => {
  const { idb, locks } = withBrowserStorage();
  const workspaces = createBrowserWorkspacesApi();
  const { id } = await workspaces.create({ name: "racing removal" });
  const lockName = `waffle-diskfs-lock-${id}`;
  const runtime = memoryRuntime();
  await runtime.filesystem.ready();
  const request = locks.request.bind(locks);
  const removal = Promise.withResolvers<unknown>();
  let armed = true;
  // The mount's lock request runs the removal to completion first, after its catalog check passed.
  locks.request = (name, options, callback) => {
    if (name !== lockName || !armed) return request(name, options, callback);
    armed = false;
    removal.resolve(workspaces.remove(id));
    return removal.promise.then(() => request(name, options, callback));
  };
  // The re-read under the lock sees the tombstone, so the mount never reaches the deleted volume.
  expect(await rejection(runtime.mounts.mount(diskMount(id)))).toMatchObject({
    errno: Errno.ENOENT,
    message: `Workspace ${id} was removed`,
  });
  expect(await removal.promise).toEqual({ status: "deleted" });
  expect(idb.databases.has(volumeName(id))).toBe(false);
  expect(locks.held(lockName)).toBe(false);
});

test("a queued remove refuses the mount and stays retryable after its deletion fails", async () => {
  const { idb, locks } = withBrowserStorage();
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
  // The queued removal still holds the workspace lock; its tombstone refuses the mount first.
  const requested = locks.requested.length;
  expect(await rejection(runtime.mounts.mount(diskMount(id)))).toMatchObject({
    errno: Errno.ENOENT,
  });
  expect(locks.requested.length).toBe(requested);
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

/** Run one scenario of the OPFS backend probe in its own process and parse what it printed. */
async function runOpfsProbe(scenario: string, timeoutMs: number): Promise<unknown> {
  const script = fileURLToPath(new URL("./fixtures/opfs-backend-probe.ts", import.meta.url));
  const probe = Bun.spawn([process.execPath, script, scenario], {
    stdout: "pipe",
    stderr: "inherit",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const output = await new Response(probe.stdout).text();
  expect(await probe.exited).toBe(0);
  return JSON.parse(output);
}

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
    expect(await runOpfsProbe(scenario, 4_000)).toEqual(expected);
  },
);

test.each([
  ["unmount", Errno.EIO, false],
  ["dispose", Errno.EIO, false],
  ["takeover", "flush-failed", true],
] as const)(
  "an unanswered OPFS close retires the worker and releases the lease: %s",
  async (scenario, result, ownerLost) => {
    expect(await runOpfsProbe(scenario, 7_000)).toEqual({
      result,
      heldBefore: true,
      heldAfter: false,
      ownerLost,
      terminateCalls: 1,
    });
  },
  8_000,
);

test("a detached OPFS close timeout preserves an acknowledged write on a healthy workspace", async () => {
  expect(await runOpfsProbe("detached", 4_000)).toEqual({
    closed: `${Errno.EIO}: OPFS I/O worker close timed out`,
    rootHandleReleased: true,
    write: { durable: false },
    commitsBeforeClose: 0,
    committed: true,
    flushed: "ok",
    text: "kept",
    heldBefore: true,
    heldAfter: false,
    healthyLeaseHeld: true,
    healthyWorkerRunning: true,
    ownerLost: false,
    terminateCalls: 1,
  });
});

test("a workspace lock waits for the page to stop an I/O Worker whose close timed out", async () => {
  expect(await runOpfsProbe("handoff", 6_000)).toEqual({
    whileRetireHeld: { events: [], lockHeld: true, unmountSettled: false },
    result: Errno.EIO,
    events: ["old worker terminated", "successor granted"],
    text: "kept",
    ownerLost: false,
  });
});

test.each(["after-deadline", "mid-close", "last-volume"] as const)(
  "an I/O Worker lost while its volume closes ends only that volume: %s",
  async (mode) => {
    expect(await runOpfsProbe(mode, 6_000)).toEqual({
      // The page's stop after the loss confirms retirement, so the lock is free once it lands.
      afterLoss: { closeSettled: true, lockHeld: false, ownerLost: false },
      closed: Errno.EIO,
      heldAfter: false,
      ownerLost: false,
      write: "ok",
      text: "fresh",
      terminateCalls: 1,
    });
  },
);

test.each([
  [
    "budget-timeout",
    // The timed-out Worker may still hold every handle until the page retires it.
    { reserved: 16, mount: Errno.EMFILE },
    "ok",
  ],
  [
    "budget-lost",
    // A lost Worker is stopped and confirmed by the page, so its reservation is free.
    { reserved: 0, mount: "ok" },
    "mounted",
  ],
] as const)(
  "an unanswered OPFS close keeps its handle reservation until the Worker retires: %s",
  async (mode, whileRetireHeld, afterRetired) => {
    expect(await runOpfsProbe(mode, 6_000)).toEqual({
      beforeClose: Errno.EMFILE,
      whileRetireHeld,
      unmounted: Errno.EIO,
      afterRetired,
      reserved: 16,
      text: "fresh",
      ownerLost: false,
    });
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
