import { afterEach, beforeEach, expect, test } from "bun:test";
import { CorruptDiskError } from "../vfs/diskfs/format.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import type { RootedFilesystem } from "../vfs/public/types.js";
import {
  createBrowserWorkspacesApi,
  createWorkspacesApi,
  workspaces,
  type WorkspaceCatalogStore,
  type WorkspacesApi,
} from "../workspaces.js";
import {
  installFakeBrowserStorage,
  type FakeBrowserStorage,
  type FakeIndexedDb,
  type FakeLocks,
} from "./fixtures/fake-browser-storage.js";

const CATALOG = "waffle-workspace-catalog-v1";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
let storage: FakeBrowserStorage;
let idb: FakeIndexedDb;
let locks: FakeLocks;
let channels: FakeBrowserStorage["channels"];

function setPersisted(persisted: boolean | undefined): void {
  storage.setPersisted(persisted);
}

beforeEach(() => {
  storage = installFakeBrowserStorage();
  ({ idb, locks, channels } = storage);
});

afterEach(() => {
  storage.restore();
});

async function writeText(fs: RootedFilesystem, path: string, text: string): Promise<void> {
  const file = await fs.open(path, { access: "write", create: true, truncate: true });
  try {
    await file.write(encoder.encode(text));
  } finally {
    await file.close();
  }
}

async function readText(api: WorkspacesApi, id: string, path: string): Promise<string> {
  const session = await api.open(id, { writable: false });
  try {
    return decoder.decode((await session.filesystem.readFile(path)).bytes);
  } finally {
    await session.close();
  }
}

async function rejection(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => {
      throw new Error("Expected rejection");
    },
    (error: unknown) => error,
  );
}

function expectErrno(error: unknown, errno: number): void {
  expect(error).toBeInstanceOf(VfsErrnoError);
  expect<number>((error as VfsErrnoError).errno).toBe(errno);
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const diskOpens = (): number =>
  idb.opened.filter((name) => name.startsWith("waffle-diskfs-")).length;

test("the workspaces entry point exports a lazy browser-backed API", async () => {
  expect(typeof createWorkspacesApi).toBe("function");
  expect(typeof createBrowserWorkspacesApi).toBe("function");
  expect(Object.keys(workspaces).toSorted()).toEqual(
    [
      "create",
      "export",
      "import",
      "inspect",
      "list",
      "open",
      "remove",
      "requestTakeover",
      "setMetadata",
    ].toSorted(),
  );
  expect(idb.opened).toEqual([]);
  expect(channels.size).toBe(0);

  expect(await workspaces.list()).toEqual([]);
  expect(idb.opened).toEqual([CATALOG]);
});

test("create formats an IndexedDB volume and list/inspect read only the catalog", async () => {
  setPersisted(true);
  const api = createBrowserWorkspacesApi();
  const info = await api.create({ name: "main" });
  expect(info).toEqual({
    id: info.id,
    name: "main",
    backend: "indexeddb",
    format: "waffle-diskfs-v1",
    retention: "persistent",
    metadata: {},
    metadataVersion: 1,
  });
  expect(idb.databases.has(`waffle-diskfs-${info.id}`)).toBe(true);
  expectErrno(await rejection(api.create({ name: " " })), Errno.EINVAL);

  const opens = diskOpens();
  const lockRequests = locks.requested.length;
  expect(await api.list()).toEqual([info]);
  expect(await api.inspect(info.id)).toEqual(info);
  expectErrno(await rejection(api.inspect(crypto.randomUUID())), Errno.ENOENT);
  expect(diskOpens()).toBe(opens);
  expect(locks.requested.length).toBe(lockRequests);
});

test("retention reports unknown without the storage API", async () => {
  const info = await createBrowserWorkspacesApi().create({ name: "plain" });
  expect(info.retention).toBe("unknown");
});

test("writes persist across close and reopen in a fresh API instance", async () => {
  const api = createBrowserWorkspacesApi();
  const info = await api.create({ name: "main" });
  const session = await api.open(info.id);
  await session.filesystem.mkdir("src");
  await writeText(session.filesystem, "src/hello.txt", "hello");
  await session.close();
  await session.close();
  expect(locks.held(`waffle-diskfs-lock-${info.id}`)).toBe(false);

  expect(await readText(createBrowserWorkspacesApi(), info.id, "src/hello.txt")).toBe("hello");
});

test("a second owner fails fast with onBusy error and waits with onBusy wait", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "main" });
  const holder = await api.open(id);
  expectErrno(await rejection(api.open(id)), Errno.EBUSY);

  const controller = new AbortController();
  const aborted = api.open(id, { onBusy: "wait", signal: controller.signal });
  controller.abort();
  expectErrno(await rejection(aborted), Errno.EINTR);

  let waited = false;
  const waiting = api.open(id, { onBusy: "wait" }).then((session) => {
    waited = true;
    return session;
  });
  await writeText(holder.filesystem, "file", "first");
  expect(waited).toBe(false);
  await holder.close();
  const next = await waiting;
  expect(decoder.decode((await next.filesystem.readFile("file")).bytes)).toBe("first");
  await next.close();
});

test("requestTakeover closes another owner's session and returns its last commit", async () => {
  const owner = createBrowserWorkspacesApi();
  const successor = createBrowserWorkspacesApi();
  const { id } = await owner.create({ name: "main" });
  const session = await owner.open(id);
  await writeText(session.filesystem, "file", "owned");

  const result = await successor.requestTakeover(id, { timeoutMs: 2_000 });
  expect(result.status).toBe("released");
  if (result.status !== "released") throw new Error("takeover was not released");
  expect(result.lastCommit.kind).toBe("durable");
  expect(result.lastCommit.commit).toBeGreaterThan(0n);
  await session.close();
  expect(await readText(successor, id, "file")).toBe("owned");
});

test("a taken-over session posts its receipt before it closes its channel", async () => {
  const owner = createBrowserWorkspacesApi();
  const successor = createBrowserWorkspacesApi();
  const { id } = await owner.create({ name: "main" });
  const session = await owner.open(id);
  await writeText(session.filesystem, "file", "owned");
  const opens = diskOpens();
  const subscribers = channels.get("waffle-workspaces-v1");
  expect(subscribers?.size).toBe(1);
  const [sessionChannel] = subscribers!;

  const result = await successor.requestTakeover(id, { timeoutMs: 2_000 });
  expect(result).toMatchObject({ status: "released", lastCommit: { kind: "durable", volume: id } });
  if (result.status !== "released") throw new Error("takeover was not released");
  expect(result.lastCommit.commit).toBeGreaterThan(0n);
  // The receipt came over the channel: the successor never opened the disk to commit it.
  expect(diskOpens()).toBe(opens);
  expect(subscribers?.has(sessionChannel)).toBe(false);
  await session.close();
  expect(await readText(successor, id, "file")).toBe("owned");
});

test("a read-only session in a fresh API hands over the volume's durable commit", async () => {
  const writer = createBrowserWorkspacesApi();
  const { id } = await writer.create({ name: "main" });
  const written = await writer.open(id);
  await writeText(written.filesystem, "file", "owned");
  await written.close();
  // This API never synced the volume: only its read-only release knows the commit.
  const reader = await createBrowserWorkspacesApi().open(id, { writable: false });

  const result = await createBrowserWorkspacesApi().requestTakeover(id, { timeoutMs: 2_000 });
  expect(result).toMatchObject({ status: "released", lastCommit: { kind: "durable", volume: id } });
  if (result.status !== "released") throw new Error("takeover was not released");
  expect(result.lastCommit.commit).toBeGreaterThan(0n);
  await reader.close();
});

test("a closed session closes its channel", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "main" });
  const session = await api.open(id);
  expect(channels.get("waffle-workspaces-v1")?.size).toBe(1);
  await session.close();
  expect(channels.get("waffle-workspaces-v1")?.size).toBe(0);
});

test("requestTakeover reports busy when the holder never answers", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "main" });
  let releaseHolder!: () => void;
  void locks.request(
    `waffle-diskfs-lock-${id}`,
    {},
    () => new Promise<void>((r) => (releaseHolder = r)),
  );
  expect(await api.requestTakeover(id, { timeoutMs: 50 })).toEqual({
    status: "busy",
    reason: "unresponsive",
  });
  releaseHolder();
});

test("remove deletes the volume database and keeps a tombstone anchor", async () => {
  const api = createBrowserWorkspacesApi();
  const keep = await api.create({ name: "keep" });
  const { id } = await api.create({ name: "doomed" });
  const session = await api.open(id);
  expectErrno(await rejection(api.remove(id)), Errno.EBUSY);
  expect(await api.inspect(id)).toMatchObject({ id });
  await session.close();

  expect(await api.remove(id)).toEqual({ status: "deleted" });
  expect(idb.databases.has(`waffle-diskfs-${id}`)).toBe(false);
  expect(await api.list()).toEqual([keep]);
  expectErrno(await rejection(api.inspect(id)), Errno.ENOENT);
  expectErrno(await rejection(api.open(id)), Errno.ENOENT);
  expect(idb.databases.get(CATALOG)?.row("workspaces", id)).toMatchObject({
    slots: ["deleted", "deleted"],
  });
  expect(await api.remove(id)).toEqual({ status: "deleted" });
  expectErrno(await rejection(api.remove(crypto.randomUUID())), Errno.ENOENT);
});

test("remove bounds a silent Firefox-stalled deleteDatabase and keeps the lock held until settled", async () => {
  const api = createBrowserWorkspacesApi({ deleteTimeoutMs: 25 });
  const { id } = await api.create({ name: "stalled" });
  const lockName = `waffle-diskfs-lock-${id}`;
  let finishDelete!: () => void;
  idb.onDelete = (name, _request, finish) => {
    if (name === `waffle-diskfs-${id}`) {
      finishDelete = finish;
      return;
    }
    finish();
  };

  const result = await api.remove(id);
  expect(result.status).toBe("queued");
  if (result.status !== "queued") throw new Error("expected queued removal");
  // Claims stay held while the browser delete is pending, and the tombstone already hides the workspace.
  expect(locks.held(lockName)).toBe(true);
  expect(idb.databases.has(`waffle-diskfs-${id}`)).toBe(true);
  expect(await api.list()).toEqual([]);
  expectErrno(await rejection(api.inspect(id)), Errno.ENOENT);
  expectErrno(await rejection(api.open(id)), Errno.ENOENT);
  expectErrno(await rejection(api.remove(id)), Errno.EBUSY);
  expect(idb.databases.get(CATALOG)?.row("workspaces", id)).toMatchObject({
    slots: ["deleting", "deleting"],
  });

  finishDelete();
  await result.settled;
  expect(locks.held(lockName)).toBe(false);
  expect(idb.databases.has(`waffle-diskfs-${id}`)).toBe(false);
  expect(idb.databases.get(CATALOG)?.row("workspaces", id)).toMatchObject({
    slots: ["deleted", "deleted"],
  });
});

test("remove returns queued immediately on onblocked and resumes cleanly after a deferred error", async () => {
  const api = createBrowserWorkspacesApi({ deleteTimeoutMs: 10_000 });
  const { id } = await api.create({ name: "blocked" });
  const lockName = `waffle-diskfs-lock-${id}`;
  let failDelete!: () => void;
  idb.onDelete = (name, request, finish) => {
    if (name !== `waffle-diskfs-${id}`) return finish();
    request.onblocked?.();
    failDelete = () => {
      request.error = new DOMException("Native delete failed", "UnknownError");
      request.onerror?.();
    };
  };

  const result = await api.remove(id, { timeoutMs: 10_000 });
  expect(result.status).toBe("queued");
  if (result.status !== "queued") throw new Error("expected queued removal");
  expect(locks.held(lockName)).toBe(true);

  failDelete();
  const deferredError = await rejection(result.settled);
  expect(deferredError).toBeInstanceOf(DOMException);
  expect(locks.held(lockName)).toBe(false);
  expect(idb.databases.get(CATALOG)?.row("workspaces", id)).toMatchObject({
    slots: ["deleting", "deleting"],
  });

  idb.onDelete = undefined;
  expect(await api.remove(id)).toEqual({ status: "deleted" });
  expect(idb.databases.has(`waffle-diskfs-${id}`)).toBe(false);
  expect(idb.databases.get(CATALOG)?.row("workspaces", id)).toMatchObject({
    slots: ["deleted", "deleted"],
  });
});

test("remove validates timeoutMs and BrowserWorkspacesOptions.deleteTimeoutMs", async () => {
  expect(() => createBrowserWorkspacesApi({ deleteTimeoutMs: -1 })).toThrow(VfsErrnoError);
  expect(() => createBrowserWorkspacesApi({ deleteTimeoutMs: Number.NaN })).toThrow(VfsErrnoError);
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "valid" });
  expectErrno(await rejection(api.remove(id, { timeoutMs: -1 })), Errno.EINVAL);
  expectErrno(
    await rejection(api.remove(id, { timeoutMs: Number.POSITIVE_INFINITY })),
    Errno.EINVAL,
  );
});

test("export and import round-trip a workspace and clean up a failed import draft", async () => {
  const api = createBrowserWorkspacesApi();
  const source = await api.create({ name: "source" });
  const session = await api.open(source.id);
  await writeText(session.filesystem, "notes.txt", "exported");
  await session.close();

  const archive = await collect(api.export(source.id));
  const copy = await api.import(new Blob([new Uint8Array(archive)]).stream(), { name: "copy" });
  expect(copy).toMatchObject({ name: "copy", backend: "indexeddb" });
  expect(copy.id).not.toBe(source.id);
  expect((await api.list()).map((info) => info.name).toSorted()).toEqual(["copy", "source"]);
  expect(await readText(api, copy.id, "notes.txt")).toBe("exported");

  const databases = Array.from(idb.databases.keys()).toSorted();
  const garbage = new Blob([new Uint8Array([1, 2, 3, 4])]).stream();
  await rejection(api.import(garbage, { name: "broken" }));
  expect(Array.from(idb.databases.keys()).toSorted()).toEqual(databases);
  expect((await api.list()).map((info) => info.name).toSorted()).toEqual(["copy", "source"]);
});

test("queued failed import cleanup removes the draft catalog row once deletion settles", async () => {
  const api = createBrowserWorkspacesApi({ deleteTimeoutMs: 25 });
  const stalledDeletes = new Map<string, () => void>();
  idb.onDelete = (name, _request, finish) => {
    if (name.startsWith("waffle-diskfs-") && !stalledDeletes.has(name)) {
      stalledDeletes.set(name, finish);
      return;
    }
    finish();
  };

  const garbage = new Blob([new Uint8Array([1, 2, 3, 4])]).stream();
  await rejection(api.import(garbage, { name: "stalled-draft" }));
  expect(stalledDeletes.size).toBe(1);
  const [disk, finishDelete] = Array.from(stalledDeletes.entries())[0]!;
  const draftId = disk.slice("waffle-diskfs-".length);
  expect(locks.held(`waffle-diskfs-lock-${draftId}`)).toBe(true);
  expect(await api.list()).toEqual([]);

  idb.onDelete = undefined;
  finishDelete();
  for (let attempt = 0; attempt < 100; attempt++) {
    if (
      !locks.held(`waffle-diskfs-lock-${draftId}`) &&
      !idb.databases.get(CATALOG)?.row("workspaces", draftId)
    ) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(locks.held(`waffle-diskfs-lock-${draftId}`)).toBe(false);
  expect(idb.databases.has(disk)).toBe(false);
  expect(idb.databases.get(CATALOG)?.row("workspaces", draftId)).toBeUndefined();
});

type SlotState = "active" | "deleting" | "deleted";

function settleRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Leave `id`'s catalog row as a page that closed mid-removal would: tombstoned with `slots`. */
async function interruptRemoval(id: string, slots: readonly [SlotState, SlotState]): Promise<void> {
  const db = await settleRequest(indexedDB.open(CATALOG));
  const row = idb.databases.get(CATALOG)?.row("workspaces", id) as { info: object };
  const tx = db.transaction("workspaces", "readwrite");
  tx.objectStore("workspaces").put({ ...row, info: { ...row.info, metadata: {} }, slots }, id);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

/** Wait for `done`, giving up after a generous bound; the caller asserts the outcome. */
async function until(done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400 && !done(); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const slotsOf = (id: string): unknown =>
  (idb.databases.get(CATALOG)?.row("workspaces", id) as { slots?: unknown } | undefined)?.slots;

const removalFinished = (id: string): boolean =>
  JSON.stringify(slotsOf(id)) === JSON.stringify(["deleted", "deleted"]) &&
  !idb.databases.has(`waffle-diskfs-${id}`) &&
  !locks.held(`waffle-diskfs-lock-${id}`);

test.each(["list", "create"] as const)(
  "%s finishes a removal a closed page left queued, including its database",
  async (call) => {
    const { id } = await createBrowserWorkspacesApi().create({ name: "orphan" });
    await interruptRemoval(id, ["deleting", "deleting"]);
    expect(idb.databases.has(`waffle-diskfs-${id}`)).toBe(true);

    const next = createBrowserWorkspacesApi();
    if (call === "list") expect(await next.list()).toEqual([]);
    else await next.create({ name: "fresh" });
    await until(() => removalFinished(id));
    expect(idb.databases.has(`waffle-diskfs-${id}`)).toBe(false);
    expect(slotsOf(id)).toEqual(["deleted", "deleted"]);
    expect(locks.held(`waffle-diskfs-lock-${id}`)).toBe(false);
    expect(await next.remove(id)).toEqual({ status: "deleted" });
  },
);

test("the sweep leaves a tombstoned workspace another owner holds, and finishes it once freed", async () => {
  const api = createBrowserWorkspacesApi();
  const keep = await api.create({ name: "keep" });
  const { id } = await api.create({ name: "held" });
  await interruptRemoval(id, ["deleting", "deleting"]);
  const lockName = `waffle-diskfs-lock-${id}`;
  const holder = Promise.withResolvers<void>();
  void locks.request(lockName, { mode: "exclusive" }, () => holder.promise);
  const attempts = (): number => locks.requested.filter((name) => name === lockName).length;
  const before = attempts();

  expect(await api.list()).toEqual([keep]);
  await until(() => attempts() > before);
  expect(attempts()).toBe(before + 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(idb.databases.has(`waffle-diskfs-${id}`)).toBe(true);
  expect(slotsOf(id)).toEqual(["deleting", "deleting"]);
  expect(locks.held(lockName)).toBe(true);

  holder.resolve();
  await until(() => !locks.held(lockName));
  expect(await api.list()).toEqual([keep]);
  await until(() => removalFinished(id));
  expect(removalFinished(id)).toBe(true);
  expect(await api.list()).toEqual([keep]);
});

test.each([
  { crash: "between the two DELETING publishes", slots: ["deleting", "active"], disk: true },
  { crash: "before the native delete", slots: ["deleting", "deleting"], disk: true },
  { crash: "after the native delete", slots: ["deleting", "deleting"], disk: false },
  { crash: "between the two DELETED publishes", slots: ["deleted", "deleting"], disk: false },
] as const)("a sweep that crashed $crash finishes on the next one", async ({ slots, disk }) => {
  const { id } = await createBrowserWorkspacesApi().create({ name: "crashed" });
  if (!disk) await settleRequest(indexedDB.deleteDatabase(`waffle-diskfs-${id}`));
  await interruptRemoval(id, slots);

  const api = createBrowserWorkspacesApi();
  expect(await api.list()).toEqual([]);
  await until(() => removalFinished(id));
  expect(removalFinished(id)).toBe(true);
  expectErrno(await rejection(api.open(id)), Errno.ENOENT);
});

test("a sweep whose native delete fails keeps the tombstone, and the next page finishes it", async () => {
  const { id } = await createBrowserWorkspacesApi().create({ name: "failing" });
  await interruptRemoval(id, ["deleting", "deleting"]);
  const lockName = `waffle-diskfs-lock-${id}`;
  let failures = 0;
  idb.onDelete = (name, request, finish) => {
    if (name !== `waffle-diskfs-${id}`) return finish();
    failures++;
    request.error = new DOMException("Native delete failed", "UnknownError");
    request.onerror?.();
  };

  expect(await createBrowserWorkspacesApi().list()).toEqual([]);
  await until(() => failures > 0 && !locks.held(lockName));
  expect(failures).toBe(1);
  expect(locks.held(lockName)).toBe(false);
  expect(idb.databases.has(`waffle-diskfs-${id}`)).toBe(true);
  expect(slotsOf(id)).toEqual(["deleting", "deleting"]);

  idb.onDelete = undefined;
  expect(await createBrowserWorkspacesApi().list()).toEqual([]);
  await until(() => removalFinished(id));
  expect(removalFinished(id)).toBe(true);
});

test("remove reports a removal the sweep is finishing instead of failing EBUSY", async () => {
  const { id } = await createBrowserWorkspacesApi().create({ name: "joined" });
  await interruptRemoval(id, ["deleting", "deleting"]);
  const lockName = `waffle-diskfs-lock-${id}`;
  let finishDelete: (() => void) | undefined;
  idb.onDelete = (name, _request, finish) => {
    if (name !== `waffle-diskfs-${id}`) return finish();
    finishDelete = finish;
  };

  const api = createBrowserWorkspacesApi({ deleteTimeoutMs: 25 });
  expect(await api.list()).toEqual([]);
  await until(() => finishDelete !== undefined);
  expect(locks.held(lockName)).toBe(true);
  const result = await api.remove(id);
  expect(result.status).toBe("queued");
  if (result.status !== "queued") throw new Error("expected queued removal");

  finishDelete!();
  await result.settled;
  await until(() => removalFinished(id));
  expect(removalFinished(id)).toBe(true);
});

/** Stall the native delete of `id`'s database until the returned `finish` runs. */
function stallDelete(id: string): () => (() => void) | undefined {
  let finishDelete: (() => void) | undefined;
  idb.onDelete = (name, _request, finish) => {
    if (name !== `waffle-diskfs-${id}`) return finish();
    finishDelete = finish;
  };
  return () => finishDelete;
}

test("only one remove caller takes over a removal the sweep is finishing", async () => {
  const { id } = await createBrowserWorkspacesApi().create({ name: "contended" });
  await interruptRemoval(id, ["deleting", "deleting"]);
  const stalled = stallDelete(id);

  const api = createBrowserWorkspacesApi({ deleteTimeoutMs: 25 });
  expect(await api.list()).toEqual([]);
  await until(() => stalled() !== undefined);
  const [first, second] = await Promise.allSettled([api.remove(id), api.remove(id)]);
  if (first.status !== "fulfilled" || first.value.status !== "queued") {
    throw new Error("expected the first caller to take over the queued removal");
  }
  if (second.status !== "rejected") throw new Error("expected the second caller to fail");
  expectErrno(second.reason, Errno.EBUSY);
  expectErrno(await rejection(api.remove(id)), Errno.EBUSY);

  stalled()!();
  await first.value.settled;
  // Settled means the sweep let go of `id`: a retry right away sees the finished removal.
  expect(await api.remove(id)).toEqual({ status: "deleted" });
  expect(removalFinished(id)).toBe(true);
});

test("remove honors its own timeout when it takes over the sweep's removal", async () => {
  const { id } = await createBrowserWorkspacesApi().create({ name: "deadline" });
  await interruptRemoval(id, ["deleting", "deleting"]);
  const stalled = stallDelete(id);

  const api = createBrowserWorkspacesApi({ deleteTimeoutMs: 10_000 });
  let removal: Observed | undefined;
  try {
    expect(await api.list()).toEqual([]);
    await until(() => stalled() !== undefined);
    // The native delete stays gated, so only the caller's own deadline can answer before the
    // sweep's 10 s timeout; `until` gives up well short of that.
    removal = observe(api.remove(id, { timeoutMs: 0 }));
    await until(removal.done);
    expect(removal.done()).toBe(true);
    expect(removal.value()).toMatchObject({ status: "queued" });
    expect(locks.held(`waffle-diskfs-lock-${id}`)).toBe(true);
  } finally {
    stalled()?.();
  }
  await (removal.value() as { readonly settled: Promise<void> }).settled;
  expect(await api.remove(id)).toEqual({ status: "deleted" });
  expect(removalFinished(id)).toBe(true);
});

/**
 * Log each `getAll` and `put` the catalog database runs from now on. `onPut` sees each written
 * row first; a throw fails that write.
 */
function logCatalogOps(onPut?: (row: { readonly slots?: readonly string[] }) => void): string[] {
  const db = idb.databases.get(CATALOG)! as unknown as {
    transaction(...args: unknown[]): { objectStore(name: string): Record<string, unknown> };
  };
  const transaction = db.transaction.bind(db);
  const log: string[] = [];
  db.transaction = (...args) => {
    const tx = transaction(...args);
    const objectStore = tx.objectStore.bind(tx);
    tx.objectStore = (name) => {
      const store = objectStore(name);
      for (const op of ["getAll", "put"]) {
        const call = (store[op] as (...a: unknown[]) => unknown).bind(store);
        store[op] = (...a: unknown[]) => {
          log.push(op);
          if (op === "put") onPut?.(a[0] as { readonly slots?: readonly string[] });
          return call(...a);
        };
      }
      return store;
    };
    return tx;
  };
  return log;
}

test("create writes its record before the removal sweep scans the catalog", async () => {
  const api = createBrowserWorkspacesApi();
  await api.create({ name: "first" });
  const log = logCatalogOps();

  // The draft and the published row are written before any scan could hold the write back.
  await api.create({ name: "second" });
  await until(() => log.includes("getAll"));
  expect(log).toEqual(["put", "put", "getAll"]);
});

test("list reads the catalog once, and its sweep reuses that read", async () => {
  const api = createBrowserWorkspacesApi();
  const keep = await api.create({ name: "keep" });
  const { id } = await api.create({ name: "orphan" });
  await interruptRemoval(id, ["deleting", "deleting"]);
  const log = logCatalogOps();

  expect(await api.list()).toEqual([keep]);
  await until(() => removalFinished(id));
  expect(removalFinished(id)).toBe(true);
  expect(log.filter((op) => op === "getAll")).toEqual(["getAll"]);
});

test("remove fails EBUSY when the sweep it would take over is refused the lock late", async () => {
  const api = createBrowserWorkspacesApi({ deleteTimeoutMs: 10_000 });
  const { id } = await api.create({ name: "held-late" });
  await interruptRemoval(id, ["deleting", "deleting"]);
  const lockName = `waffle-diskfs-lock-${id}`;
  const holder = Promise.withResolvers<void>();
  void locks.request(lockName, { mode: "exclusive" }, () => holder.promise);
  // The browser's lock manager answers `ifAvailable` requests for this lock only once let through.
  const refusal = Promise.withResolvers<void>();
  const request = locks.request.bind(locks);
  let asked = 0;
  locks.request = (name, options, callback) => {
    if (name !== lockName || !options.ifAvailable) return request(name, options, callback);
    asked++;
    return refusal.promise.then(() => request(name, options, callback));
  };

  try {
    expect(await api.list()).toEqual([]);
    await until(() => asked === 1);
    let answered = false;
    const removal = api.remove(id, { timeoutMs: 0 }).finally(() => (answered = true));
    void removal.catch(() => undefined);
    // `remove` joined the sweep: it waits for the sweep's answer and asks for no lock of its own.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(asked).toBe(1);
    expect(answered).toBe(false);

    refusal.resolve();
    expectErrno(await rejection(removal), Errno.EBUSY);
    expect(asked).toBe(2);
    expect(idb.databases.has(`waffle-diskfs-${id}`)).toBe(true);
    expect(slotsOf(id)).toEqual(["deleting", "deleting"]);
  } finally {
    holder.resolve();
  }

  await until(() => !locks.held(lockName));
  expect(await api.remove(id, { timeoutMs: 0 })).toEqual({ status: "deleted" });
  expect(removalFinished(id)).toBe(true);
});

interface Observed {
  readonly value: () => unknown;
  readonly done: () => boolean;
}

/** Settle `work` into its value or its rejection, readable without awaiting. */
function observe(work: Promise<unknown>): Observed {
  let done = false;
  let value: unknown;
  void work.then(
    (result) => ((value = result), (done = true)),
    (error: unknown) => ((value = error), (done = true)),
  );
  return { value: () => value, done: () => done };
}

test("remove reports a removal backend that throws synchronously instead of hanging", async () => {
  const id = crypto.randomUUID();
  const failure = new VfsErrnoError(Errno.EIO, "The removal backend threw");
  let opens = 0;
  const api = createWorkspacesApi({
    catalog: {
      listRecords: async () => ({ records: [], pendingRemovals: [id] }),
    } as unknown as WorkspaceCatalogStore,
    leaseProvider: { acquire: () => Promise.reject(new Error("No lease in this test")) },
    removalBackend: {
      openExclusiveExisting() {
        opens++;
        throw failure;
      },
    },
  });

  expect(await api.list()).toEqual([]);
  const removal = observe(api.remove(id, { timeoutMs: 0 }));
  await until(removal.done);
  expect(removal.done()).toBe(true);
  expect(removal.value()).toBe(failure);
  expect(opens).toBe(1);
});

test("remove reports the sweep's failure after it held the lock instead of removing again", async () => {
  const { id } = await createBrowserWorkspacesApi().create({ name: "fails-late" });
  await interruptRemoval(id, ["deleting", "deleting"]);
  let deletes = 0;
  let finishDelete: (() => void) | undefined;
  idb.onDelete = (name, _request, finish) => {
    if (name !== `waffle-diskfs-${id}`) return finish();
    deletes++;
    if (deletes === 1) finishDelete = finish;
    else finish();
  };
  let failNextDeleted = false;
  logCatalogOps((row) => {
    if (!failNextDeleted || row.slots?.[0] !== "deleted") return;
    failNextDeleted = false;
    throw new DOMException("Catalog write aborted", "AbortError");
  });

  const api = createBrowserWorkspacesApi({ deleteTimeoutMs: 10_000 });
  expect(await api.list()).toEqual([]);
  await until(() => finishDelete !== undefined);
  const removal = observe(api.remove(id));
  failNextDeleted = true;
  finishDelete!();
  await until(removal.done);
  expectErrno(removal.value(), Errno.EIO);
  expect(deletes).toBe(1);
  expect(idb.databases.has(`waffle-diskfs-${id}`)).toBe(false);
  expect(slotsOf(id)).toEqual(["deleting", "deleting"]);
  await until(() => !locks.held(`waffle-diskfs-lock-${id}`));

  expect(await api.list()).toEqual([]);
  await until(() => removalFinished(id));
  expect(removalFinished(id)).toBe(true);
});

test("remove starts its deadline when the sweep takes the lock, before any catalog read", async () => {
  const { id } = await createBrowserWorkspacesApi().create({ name: "slow-catalog" });
  await interruptRemoval(id, ["deleting", "deleting"]);
  const lockName = `waffle-diskfs-lock-${id}`;
  const catalog = idb.databases.get(CATALOG)!;
  // Every catalog transaction after the sweep takes the lock waits for this gate.
  const gate = Promise.withResolvers<void>();
  const request = locks.request.bind(locks);
  locks.request = (name, options, callback) =>
    request(name, options, (lock) => {
      if (name === lockName && lock) catalog.enqueue(() => gate.promise);
      return callback(lock);
    });

  const api = createBrowserWorkspacesApi({ deleteTimeoutMs: 10_000 });
  let removal: Observed | undefined;
  try {
    expect(await api.list()).toEqual([]);
    await until(() => locks.held(lockName));
    removal = observe(api.remove(id, { timeoutMs: 0 }));
    await until(removal.done);
    expect(removal.done()).toBe(true);
    expect(removal.value()).toMatchObject({ status: "queued" });
    expect(locks.held(lockName)).toBe(true);
  } finally {
    gate.resolve();
  }
  const result = removal!.value() as { readonly settled: Promise<void> };
  await result.settled;
  expect(removalFinished(id)).toBe(true);
});

test("remove reports a sweep's lock failure other than a refusal instead of retrying", async () => {
  const { id } = await createBrowserWorkspacesApi().create({ name: "lock-aborted" });
  await interruptRemoval(id, ["deleting", "deleting"]);
  const lockName = `waffle-diskfs-lock-${id}`;
  const failure = new DOMException("Lock request aborted", "AbortError");
  // The sweep's lock request rejects once let through; any later request goes to the lock manager.
  const gate = Promise.withResolvers<void>();
  const request = locks.request.bind(locks);
  let asked = 0;
  locks.request = (name, options, callback) => {
    if (name !== lockName || !options.ifAvailable) return request(name, options, callback);
    asked++;
    if (asked > 1) return request(name, options, callback);
    return gate.promise.then(() => Promise.reject(failure));
  };

  const api = createBrowserWorkspacesApi();
  let removal: Observed | undefined;
  try {
    expect(await api.list()).toEqual([]);
    await until(() => asked === 1);
    removal = observe(api.remove(id));
  } finally {
    gate.resolve();
  }
  await until(removal.done);
  expect(removal.value()).toBe(failure);
  expect(asked).toBe(1);
  expect(idb.databases.has(`waffle-diskfs-${id}`)).toBe(true);
  expect(slotsOf(id)).toEqual(["deleting", "deleting"]);

  expect(await api.list()).toEqual([]);
  await until(() => removalFinished(id));
  expect(removalFinished(id)).toBe(true);
});

test("an aborted remove does not start its own removal when the sweep it joined is refused", async () => {
  const { id } = await createBrowserWorkspacesApi().create({ name: "aborted-join" });
  await interruptRemoval(id, ["deleting", "deleting"]);
  const lockName = `waffle-diskfs-lock-${id}`;
  const holder = Promise.withResolvers<void>();
  void locks.request(lockName, { mode: "exclusive" }, () => holder.promise);
  // The lock manager refuses the sweep at once, but its answer arrives only once let through.
  const answer = Promise.withResolvers<void>();
  const request = locks.request.bind(locks);
  let asked = 0;
  locks.request = (name, options, callback) => {
    if (name !== lockName || !options.ifAvailable) return request(name, options, callback);
    asked++;
    return request(name, options, (lock) => answer.promise.then(() => callback(lock)));
  };

  const api = createBrowserWorkspacesApi();
  const controller = new AbortController();
  let removal: Observed | undefined;
  try {
    expect(await api.list()).toEqual([]);
    await until(() => asked === 1);
    removal = observe(api.remove(id, { signal: controller.signal }));
    controller.abort();
    holder.resolve();
    await until(() => !locks.held(lockName) || asked > 1);
  } finally {
    holder.resolve();
    answer.resolve();
  }
  await until(removal.done);
  expectErrno(removal.value(), Errno.EINTR);
  expect(asked).toBe(1);
  expect(idb.databases.has(`waffle-diskfs-${id}`)).toBe(true);
  expect(slotsOf(id)).toEqual(["deleting", "deleting"]);
});

test("create resolves with its published workspace when the sweep's scan throws", async () => {
  const info = {
    id: crypto.randomUUID(),
    name: "published",
    backend: "indexeddb",
    format: "waffle-diskfs-v1",
    retention: "unknown",
    metadata: {},
    metadataVersion: 1,
  } as const;
  let scans = 0;
  const api = createWorkspacesApi({
    catalog: {
      createRecord: async () => info,
      listRecords() {
        scans++;
        throw new VfsErrnoError(Errno.EIO, "The catalog scan threw");
      },
    } as unknown as WorkspaceCatalogStore,
    leaseProvider: { acquire: () => Promise.reject(new Error("No lease in this test")) },
    removalBackend: { openExclusiveExisting: () => Promise.reject(new Error("No removal")) },
  });

  expect(await api.create({ name: "published" })).toEqual(info);
  expect(scans).toBe(1);
});

test("failed import cleanup and a concurrent sweep delete the draft once and never restore its row", async () => {
  const api = createBrowserWorkspacesApi();
  let draftId: string | undefined;
  let deletes = 0;
  let sweepAsked = 0;
  // The sweep's lock request arrives while the cleanup holds the lock, so it is granted the
  // moment the cleanup's failed removal lets go.
  const request = locks.request.bind(locks);
  locks.request = (name, options, callback) => {
    if (!draftId || name !== `waffle-diskfs-lock-${draftId}` || !options.ifAvailable) {
      return request(name, options, callback);
    }
    sweepAsked++;
    return request(name, { mode: "exclusive" }, callback);
  };
  idb.onDelete = (name, request, finish) => {
    if (!name.startsWith("waffle-diskfs-")) return finish();
    draftId ??= name.slice("waffle-diskfs-".length);
    deletes++;
    if (deletes > 1) return finish();
    // The draft's first native delete fails before it queues, once a list's sweep is waiting.
    void (async () => {
      void api.list();
      await until(() => sweepAsked === 1);
      request.error = new DOMException("Native delete failed", "UnknownError");
      request.onerror?.();
    })();
  };

  const garbage = new Blob([new Uint8Array([1, 2, 3, 4])]).stream();
  await rejection(api.import(garbage, { name: "raced-draft" }));
  await until(() => !locks.held(`waffle-diskfs-lock-${draftId}`));
  expect(sweepAsked).toBe(1);
  expect(deletes).toBe(2);
  expect(idb.databases.has(`waffle-diskfs-${draftId}`)).toBe(false);
  expect(idb.databases.get(CATALOG)?.row("workspaces", draftId!)).toBeUndefined();
  expect(locks.held(`waffle-diskfs-lock-${draftId}`)).toBe(false);
});

/** Apply `edit` to `id`'s disk store in one committed readwrite transaction. */
async function editDisk(id: string, edit: (store: IDBObjectStore) => void): Promise<void> {
  const db = await settleRequest(indexedDB.open(`waffle-diskfs-${id}`));
  const tx = db.transaction("disk", "readwrite");
  edit(tx.objectStore("disk"));
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

/** Store `record` as `id`'s disk control record, as a build on another schema would leave it. */
async function seedDiskControl(id: string, record: unknown): Promise<void> {
  await editDisk(id, (store) => store.put(record, ["ctrl", "epoch"]));
}

/** Delete both superblock slots, and the blocks too unless `keepBlocks`. */
async function dropSlots(id: string, keepBlocks: boolean): Promise<void> {
  await editDisk(id, (store) => {
    store.delete(["meta", 0]);
    store.delete(["meta", 1]);
    if (!keepBlocks) store.delete(IDBKeyRange.bound(["block"], ["block", []]));
  });
}

const diskKeys = (id: string): string[] =>
  Array.from(idb.databases.get(`waffle-diskfs-${id}`)?.stores.get("disk")?.keys() ?? []).sort();

const diskControl = (id: string): unknown =>
  idb.databases.get(`waffle-diskfs-${id}`)?.row("disk", ["ctrl", "epoch"]);

function expectUnsupportedFormat(error: unknown): void {
  expect(error).toBeInstanceOf(CorruptDiskError);
  expect((error as CorruptDiskError).code).toBe("UNSUPPORTED_FORMAT");
}

test("the sweep leaves a tombstoned volume on a newer control schema for a build that reads it", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "newer" });
  const newer = { schema: 2, epoch: 1 };
  await seedDiskControl(id, newer);
  await interruptRemoval(id, ["deleting", "deleting"]);

  expect(await api.list()).toEqual([]);
  // Joined to the sweep or on its own, the removal refuses and deletes nothing.
  expectUnsupportedFormat(await rejection(api.remove(id)));
  await until(() => !locks.held(`waffle-diskfs-lock-${id}`));
  expect(idb.databases.has(`waffle-diskfs-${id}`)).toBe(true);
  expect(diskControl(id)).toEqual(newer);
  expect(slotsOf(id)).toEqual(["deleting", "deleting"]);
  expect(locks.held(`waffle-diskfs-lock-${id}`)).toBe(false);

  expect(await api.list()).toEqual([]);
  expectUnsupportedFormat(await rejection(api.remove(id)));
  expect(idb.databases.has(`waffle-diskfs-${id}`)).toBe(true);
  expect(slotsOf(id)).toEqual(["deleting", "deleting"]);
});

test("remove refuses a workspace on a newer control schema before it tombstones it", async () => {
  const api = createBrowserWorkspacesApi();
  const info = await api.create({ name: "newer-active" });
  await seedDiskControl(info.id, { schema: 2, epoch: 1 });

  expectUnsupportedFormat(await rejection(api.remove(info.id)));
  expect(await api.inspect(info.id)).toEqual(info);
  expect(slotsOf(info.id)).toBeUndefined();
  expect(idb.databases.has(`waffle-diskfs-${info.id}`)).toBe(true);
  expect(locks.held(`waffle-diskfs-lock-${info.id}`)).toBe(false);
});

test("remove refuses a newer control schema behind a tombstone holding one deleted slot", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "one-slot" });
  const newer = { schema: 2, epoch: 1 };
  await seedDiskControl(id, newer);
  // A stored array short of slot 1 has not proven the removal finished.
  await interruptRemoval(id, ["deleted"] as unknown as [SlotState, SlotState]);

  expect(await api.list()).toEqual([]);
  expectUnsupportedFormat(await rejection(api.remove(id)));
  await until(() => !locks.held(`waffle-diskfs-lock-${id}`));
  expect(idb.databases.has(`waffle-diskfs-${id}`)).toBe(true);
  expect(diskControl(id)).toEqual(newer);
  expect(slotsOf(id)).toEqual(["deleted"]);
  expect(locks.held(`waffle-diskfs-lock-${id}`)).toBe(false);
});

test("failed import cleanup keeps a draft a newer build took over, database and row", async () => {
  const api = createBrowserWorkspacesApi();
  const newer = { schema: 2, epoch: 1 };
  const asked = new Map<string, number>();
  let draftId: string | undefined;
  // The draft's format takes the lock first; a newer build writes its control record before
  // the import's lease, the second request.
  const request = locks.request.bind(locks);
  locks.request = (name, options, callback) => {
    if (!name.startsWith("waffle-diskfs-lock-")) return request(name, options, callback);
    const count = (asked.get(name) ?? 0) + 1;
    asked.set(name, count);
    if (count !== 2) return request(name, options, callback);
    draftId = name.slice("waffle-diskfs-lock-".length);
    return seedDiskControl(draftId, newer).then(() => request(name, options, callback));
  };

  const garbage = new Blob([new Uint8Array([1, 2, 3, 4])]).stream();
  expectUnsupportedFormat(await rejection(api.import(garbage, { name: "taken-over" })));
  await until(() => !locks.held(`waffle-diskfs-lock-${draftId}`));
  expect(draftId).toBeDefined();
  expect(idb.databases.has(`waffle-diskfs-${draftId}`)).toBe(true);
  expect(diskControl(draftId!)).toEqual(newer);
  expect(idb.databases.get(CATALOG)?.row("workspaces", draftId!)).toMatchObject({
    state: "draft",
  });
  expect(slotsOf(draftId!)).toBeUndefined();
  expect(locks.held(`waffle-diskfs-lock-${draftId}`)).toBe(false);
});

test.each([
  ["an infinite epoch on a newer schema", { schema: 2, epoch: Infinity }],
  ["a string schema", { schema: "2", epoch: 1 }],
  ["an array", [2, 1]],
  ["a stored undefined", undefined],
] as const)(
  "the sweep finishes a volume whose control record is %s, as damage",
  async (_what, record) => {
    const api = createBrowserWorkspacesApi();
    const { id } = await api.create({ name: "malformed" });
    await seedDiskControl(id, record);
    await interruptRemoval(id, ["deleting", "deleting"]);

    expect(await api.list()).toEqual([]);
    await until(() => removalFinished(id));
    expect(removalFinished(id)).toBe(true);
  },
);

test.each([
  ["no superblock slots or blocks", false],
  ["blocks but no superblock slots", true],
] as const)("remove refuses a newer control schema over %s", async (_what, keepBlocks) => {
  const api = createBrowserWorkspacesApi();
  const info = await api.create({ name: "newer-slotless" });
  const newer = { schema: 2, epoch: 1 };
  await seedDiskControl(info.id, newer);
  await dropSlots(info.id, keepBlocks);
  const keys = diskKeys(info.id);
  expect(keys.some((key) => key.startsWith('["block"'))).toBe(keepBlocks);

  if (keepBlocks) {
    // A mount calls this damage, but only the control record decides removal.
    const mounted = await rejection(api.open(info.id, { writable: false }));
    expect(mounted).toBeInstanceOf(CorruptDiskError);
    expect((mounted as CorruptDiskError).code).toBe("CORRUPT_DISK");
  }
  expectUnsupportedFormat(await rejection(api.remove(info.id)));
  expect(await api.inspect(info.id)).toEqual(info);
  expect(slotsOf(info.id)).toBeUndefined();
  expect(diskControl(info.id)).toEqual(newer);
  expect(diskKeys(info.id)).toEqual(keys);
  expect(locks.held(`waffle-diskfs-lock-${info.id}`)).toBe(false);
});

test.each([
  ["a string schema", { schema: "2", epoch: 1 }],
  ["an exhausted epoch on a newer schema", { schema: 2, epoch: Number.MAX_SAFE_INTEGER }],
  ["a newer schema missing its epoch", { schema: 2 }],
] as const)(
  "remove deletes a volume whose control record is %s, as damage",
  async (_what, record) => {
    const api = createBrowserWorkspacesApi();
    const { id } = await api.create({ name: "malformed-remove" });
    await seedDiskControl(id, record);
    await dropSlots(id, true);

    await api.remove(id);
    await until(() => removalFinished(id));
    expect(removalFinished(id)).toBe(true);
  },
);
