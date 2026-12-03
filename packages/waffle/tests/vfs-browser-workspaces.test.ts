import { afterEach, beforeEach, expect, test } from "bun:test";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import type { RootedFilesystem } from "../vfs/public/types.js";
import {
  createBrowserWorkspacesApi,
  createWorkspacesApi,
  workspaces,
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
  expect(channels.has("waffle-workspaces-v1")).toBe(true);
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
  expect(await api.list()).toEqual([{ ...info, openElsewhere: false }]);
  expect(await api.inspect(info.id)).toEqual({ ...info, openElsewhere: false });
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
  // Both APIs and the session each hold a channel.
  expect(channels.get("waffle-workspaces-v1")?.size).toBe(3);

  const result = await successor.requestTakeover(id, { timeoutMs: 2_000 });
  expect(result).toMatchObject({ status: "released", lastCommit: { kind: "durable", volume: id } });
  if (result.status !== "released") throw new Error("takeover was not released");
  expect(result.lastCommit.commit).toBeGreaterThan(0n);
  // The receipt came over the channel: the successor never opened the disk to commit it.
  expect(diskOpens()).toBe(opens);
  expect(channels.get("waffle-workspaces-v1")?.size).toBe(2);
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
  expect(channels.get("waffle-workspaces-v1")?.size).toBe(2);
  await session.close();
  expect(channels.get("waffle-workspaces-v1")?.size).toBe(1);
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
  expect(await api.list()).toEqual([{ ...keep, openElsewhere: false }]);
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
