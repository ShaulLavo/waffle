import { afterEach, beforeEach, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import {
  MAX_WORKSPACE_METADATA_BYTES,
  createBrowserWorkspacesApi,
  type WorkspaceMetadata,
} from "../workspaces.js";
import {
  installFakeBrowserStorage,
  type FakeBrowserStorage,
} from "./fixtures/fake-browser-storage.js";

const CATALOG = "waffle-workspace-catalog-v1";
let storage: FakeBrowserStorage;

beforeEach(() => {
  storage = installFakeBrowserStorage();
});

afterEach(() => {
  storage.restore();
});

function rejection(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => new Error("expected a rejection"),
    (error: unknown) => error,
  );
}

/** Disk and lock activity so far: metadata reads and writes must add none. */
function storageTouches(): { readonly disks: number; readonly locks: number } {
  const disks = storage.idb.opened.filter((name) => name.startsWith("waffle-diskfs-")).length;
  return { disks, locks: storage.locks.requested.length };
}

/** A metadata object whose JSON text is exactly `bytes` long. */
function metadataOfBytes(bytes: number): WorkspaceMetadata {
  const overhead = JSON.stringify({ text: "" }).length;
  return { text: "x".repeat(bytes - overhead) };
}

test("metadata is set and read from the catalog without opening the workspace", async () => {
  const api = createBrowserWorkspacesApi();
  const created = await api.create({ name: "app", metadata: { title: "Notes", pinned: true } });
  expect(created).toMatchObject({ metadata: { title: "Notes", pinned: true }, metadataVersion: 1 });
  const before = storageTouches();
  expect(await api.list()).toEqual([created]);
  const updated = await api.setMetadata(created.id, { title: "Notes", tags: ["a", "b"] });
  expect(updated).toEqual({
    ...created,
    metadata: { title: "Notes", tags: ["a", "b"] },
    metadataVersion: 2,
  });
  expect(await api.inspect(created.id)).toEqual(updated);
  expect(await api.list()).toEqual([updated]);
  expect(storageTouches()).toEqual(before);
});

test("a write keeps a detached copy, and an open session carries the metadata", async () => {
  const api = createBrowserWorkspacesApi();
  const metadata = { nested: { count: 1 } };
  const { id } = await api.create({ name: "copy" });
  await api.setMetadata(id, metadata);
  metadata.nested.count = 2;
  expect((await api.inspect(id)).metadata).toEqual({ nested: { count: 1 } });
  const session = await api.open(id, { writable: false });
  expect(session.info.metadata).toEqual({ nested: { count: 1 } });
  await session.close();
});

test("metadata is bounded at MAX_WORKSPACE_METADATA_BYTES of UTF-8 JSON", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "bounded" });
  const fits = metadataOfBytes(MAX_WORKSPACE_METADATA_BYTES);
  expect((await api.setMetadata(id, fits)).metadataVersion).toBe(2);
  expect(
    await rejection(api.setMetadata(id, metadataOfBytes(MAX_WORKSPACE_METADATA_BYTES + 1))),
  ).toMatchObject({
    errno: Errno.EFBIG,
  });
  // Bytes, not UTF-16 units: each "é" takes two.
  const accented = { text: "é".repeat(MAX_WORKSPACE_METADATA_BYTES / 2) };
  expect(await rejection(api.setMetadata(id, accented))).toMatchObject({ errno: Errno.EFBIG });
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  expect(await rejection(api.setMetadata(id, cyclic as WorkspaceMetadata))).toMatchObject({
    errno: Errno.EFBIG,
  });
  expect(
    await rejection(api.create({ name: "big", metadata: metadataOfBytes(5000) })),
  ).toMatchObject({
    errno: Errno.EFBIG,
  });
  expect(await api.inspect(id)).toMatchObject({ metadata: fits, metadataVersion: 2 });
});

/** `[1, <hole>, 3]`: JSON has no holes. */
function sparseArray(): unknown[] {
  const holes: unknown[] = [];
  holes[0] = 1;
  holes[2] = 3;
  return holes;
}

test("metadata accepts only what JSON carries exactly", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "json" });
  const refused: unknown[] = [
    [],
    "text",
    null,
    { missing: undefined },
    { call: () => 1 },
    { count: Number.NaN },
    { count: Number.POSITIVE_INFINITY },
    { when: new Date(0) },
    { map: new Map() },
    { big: 1n },
    { holes: sparseArray() },
  ];
  for (const metadata of refused) {
    const error = await rejection(api.setMetadata(id, metadata as WorkspaceMetadata));
    expect(error).toMatchObject({ errno: Errno.EINVAL });
  }
  expect(await api.inspect(id)).toMatchObject({ metadata: {}, metadataVersion: 1 });
});

test("ifVersion writes only over the version the caller read", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "cas" });
  const first = await api.setMetadata(id, { step: 1 }, { ifVersion: 1 });
  expect(first.metadataVersion).toBe(2);
  const stale = await rejection(api.setMetadata(id, { step: "lost" }, { ifVersion: 1 }));
  expect(stale).toMatchObject({ errno: Errno.ESTALE });
  expect(await api.inspect(id)).toMatchObject({ metadata: { step: 1 }, metadataVersion: 2 });
  // Without ifVersion the last write wins.
  expect(await api.setMetadata(id, { step: 3 })).toMatchObject({ metadataVersion: 3 });
});

test("metadata survives a reload and leaves with the workspace", async () => {
  const { id } = await createBrowserWorkspacesApi().create({
    name: "kept",
    metadata: { owner: "app" },
  });
  const reloaded = createBrowserWorkspacesApi();
  expect(await reloaded.inspect(id)).toMatchObject({ metadata: { owner: "app" } });
  expect(await reloaded.remove(id)).toEqual({ status: "deleted" });
  expect(await rejection(reloaded.inspect(id))).toMatchObject({ errno: Errno.ENOENT });
  expect(await rejection(reloaded.setMetadata(id, { owner: "late" }))).toMatchObject({
    errno: Errno.ENOENT,
  });
  // The tombstone row that keeps the id holds none of the app's data.
  const row = storage.idb.databases.get(CATALOG)?.row("workspaces", id) as {
    readonly info: { readonly metadata: WorkspaceMetadata };
  };
  expect(row.info.metadata).toEqual({});
});

test("a catalog row written before metadata existed reads as fresh, and its writes stay versioned", async () => {
  const api = createBrowserWorkspacesApi();
  const { id, name, backend, format, retention } = await api.create({ name: "legacy" });
  // Rewrite the row in the shape the catalog stored before workspaces carried metadata.
  const db = storage.idb.databases.get(CATALOG)!;
  const store = db.stores.get("workspaces")!;
  const key = JSON.stringify(id);
  const legacy = { id, name, backend, format, retention };
  store.set(key, { key: id, value: { info: legacy, state: "active" } });
  const reloaded = createBrowserWorkspacesApi();
  expect(await reloaded.inspect(id)).toMatchObject({ metadata: {}, metadataVersion: 1 });
  expect(await reloaded.list()).toEqual([expect.objectContaining({ metadataVersion: 1 })]);
  const written = await reloaded.setMetadata(id, { title: "kept" }, { ifVersion: 1 });
  expect(written).toMatchObject({ metadata: { title: "kept" }, metadataVersion: 2 });
  expect(await reloaded.setMetadata(id, { title: "next" }, { ifVersion: 2 })).toMatchObject({
    metadataVersion: 3,
  });
});

test("metadata is read once from own data properties, never from accessors or iterators", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "views" });
  let reads = 0;
  const accessor = {
    get title() {
      reads += 1;
      return reads === 1 ? "first" : undefined;
    },
  };
  const iterated = [1, 2];
  Object.defineProperty(iterated, Symbol.iterator, {
    value: function* () {
      yield 1;
      yield () => 2;
    },
  });
  // A plain object whose only own key is not enumerable.
  const hidden: object = Object.create(Object.prototype, { secret: { value: 1 } });
  const refused: unknown[] = [
    accessor,
    { list: iterated },
    hidden,
    { [Symbol("tag")]: 1 },
    { zero: -0 },
  ];
  for (const metadata of refused) {
    const error = await rejection(api.setMetadata(id, metadata as WorkspaceMetadata));
    expect(error).toMatchObject({ errno: Errno.EINVAL });
  }
  expect(await rejection(api.create({ name: "null", metadata: null as never }))).toMatchObject({
    errno: Errno.EINVAL,
  });
  expect(await api.inspect(id)).toMatchObject({ metadata: {}, metadataVersion: 1 });
});

test("oversized metadata fails EFBIG before anything serializes it", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "bounded" });
  const huge = "x".repeat(4 * 1024 * 1024);
  const stringify = JSON.stringify;
  const serialized: number[] = [];
  JSON.stringify = ((value: unknown, ...rest: never[]) => {
    if (typeof value === "string" || typeof value === "object") {
      serialized.push(typeof value === "string" ? value.length : -1);
    }
    return stringify(value, ...rest);
  }) as typeof JSON.stringify;
  try {
    const nested = { deep: {} as Record<string, unknown> };
    let level = nested.deep;
    for (let depth = 0; depth < 100; depth++) level = level.next = {};
    for (const metadata of [{ huge }, { many: Array.from({ length: 10_000 }, () => 0) }, nested]) {
      expect(await rejection(api.setMetadata(id, metadata as WorkspaceMetadata))).toMatchObject({
        errno: Errno.EFBIG,
      });
    }
  } finally {
    JSON.stringify = stringify;
  }
  // Only short strings were ever serialized: never the huge one, never a whole object.
  expect(serialized.every((length) => length >= 0 && length <= MAX_WORKSPACE_METADATA_BYTES)).toBe(
    true,
  );
});

test("a catalog write that runs out of quota fails ENOSPC, and other storage failures EIO", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "full" });
  const db = storage.idb.databases.get(CATALOG)!;
  const transaction = db.transaction.bind(db);
  let failure = new DOMException("quota", "QuotaExceededError");
  db.transaction = (name: string, mode?: IDBTransactionMode) => {
    const tx = transaction(name);
    if (mode !== "readwrite") return tx;
    tx.error = failure;
    tx.abort();
    return tx;
  };
  expect(await rejection(api.setMetadata(id, { a: 1 }))).toMatchObject({ errno: Errno.ENOSPC });
  failure = new DOMException("disk", "UnknownError");
  expect(await rejection(api.setMetadata(id, { a: 1 }))).toMatchObject({ errno: Errno.EIO });
  db.transaction = transaction;
  expect(await api.inspect(id)).toMatchObject({ metadata: {}, metadataVersion: 1 });
});

test("simultaneous conditional writes on separate connections: one wins, one is stale", async () => {
  const { id } = await createBrowserWorkspacesApi().create({ name: "race" });
  const left = createBrowserWorkspacesApi();
  const right = createBrowserWorkspacesApi();
  // Both connections open and have read the row, so only the write transactions race.
  await Promise.all([left.inspect(id), right.inspect(id)]);
  const results = await Promise.allSettled([
    left.setMetadata(id, { by: "a" }, { ifVersion: 1 }),
    right.setMetadata(id, { by: "b" }, { ifVersion: 1 }),
  ]);
  const won = results.filter((result) => result.status === "fulfilled");
  const lost = results.filter((result) => result.status === "rejected");
  expect(won).toHaveLength(1);
  expect(lost).toEqual([
    expect.objectContaining({ reason: expect.objectContaining({ errno: Errno.ESTALE }) }),
  ]);
  expect(await createBrowserWorkspacesApi().inspect(id)).toMatchObject({ metadataVersion: 2 });
});

test("a JSON key named __proto__ is kept as data on create and setMetadata", async () => {
  const api = createBrowserWorkspacesApi();
  const text = '{"__proto__":{"x":1},"a":2}';
  const { id } = await api.create({ name: "proto", metadata: JSON.parse(text) });
  const created = await api.inspect(id);
  expect(Object.hasOwn(created!.metadata, "__proto__")).toBe(true);
  expect(JSON.stringify(created!.metadata)).toBe(text);
  await api.setMetadata(id, JSON.parse('{"__proto__":[1],"b":3}'));
  expect(JSON.stringify((await api.inspect(id))!.metadata)).toBe('{"__proto__":[1],"b":3}');
});

test("JSON objects and arrays from another realm round-trip; its class instances still fail", async () => {
  const api = createBrowserWorkspacesApi();
  const foreign = runInNewContext(
    'JSON.parse(\'{"tags":["a",{"b":1}],"n":2}\')',
  ) as WorkspaceMetadata;
  expect(Object.getPrototypeOf(foreign)).not.toBe(Object.prototype);
  const { id } = await api.create({ name: "realm", metadata: foreign });
  expect((await api.inspect(id))!.metadata).toEqual({ tags: ["a", { b: 1 }], n: 2 });
  const list = runInNewContext("[1, [2], { c: 3 }]") as WorkspaceMetadata[];
  await api.setMetadata(id, { list });
  expect((await api.inspect(id))!.metadata).toEqual({ list: [1, [2], { c: 3 }] });
  const date = runInNewContext("new Date(0)") as WorkspaceMetadata;
  expect(await rejection(api.setMetadata(id, { date }))).toMatchObject({ errno: Errno.EINVAL });
});

test("a revoked Proxy, or a trap that throws anything, fails EINVAL", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "proxy" });
  const top = Proxy.revocable({}, {});
  const nested = Proxy.revocable([], {});
  top.revoke();
  nested.revoke();
  // Traps that throw a revoked proxy, which `instanceof` cannot inspect, or a storage-looking errno.
  const throwsRevoked = new Proxy(
    {},
    {
      ownKeys: () => {
        throw top.proxy;
      },
    },
  );
  const throwsEio = new Proxy(
    {},
    {
      ownKeys: () => {
        throw new VfsErrnoError(Errno.EIO, "trap");
      },
    },
  );
  const refused = [top.proxy, { nested: nested.proxy }, throwsRevoked, { inner: throwsEio }];
  for (const metadata of refused) {
    const error = await rejection(api.setMetadata(id, metadata as WorkspaceMetadata));
    expect(error).toMatchObject({ errno: Errno.EINVAL });
    const created = await rejection(
      api.create({ name: "refused", metadata: metadata as WorkspaceMetadata }),
    );
    expect(created).toMatchObject({ errno: Errno.EINVAL });
  }
  expect(await api.inspect(id)).toMatchObject({ metadata: {}, metadataVersion: 1 });
});

test("a trap that rethrows an earlier call's EFBIG fails EINVAL", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "rethrow" });
  const earlier = await rejection(
    api.setMetadata(id, metadataOfBytes(MAX_WORKSPACE_METADATA_BYTES + 1)),
  );
  expect(earlier).toMatchObject({ errno: Errno.EFBIG });
  const rethrows = new Proxy(
    {},
    {
      ownKeys: () => {
        throw earlier;
      },
    },
  );
  const error = await rejection(api.setMetadata(id, rethrows as WorkspaceMetadata));
  expect(error).toMatchObject({ errno: Errno.EINVAL });
});

test("an IndexedDB open that throws synchronously fails with an errno", async () => {
  const open = storage.idb.open.bind(storage.idb);
  let failure = new DOMException("denied", "SecurityError");
  storage.idb.open = () => {
    throw failure;
  };
  expect(
    await rejection(createBrowserWorkspacesApi().create({ name: "x", metadata: { a: 1 } })),
  ).toMatchObject({
    errno: Errno.EACCES,
  });
  failure = new DOMException("disk", "UnknownError");
  expect(await rejection(createBrowserWorkspacesApi().list())).toMatchObject({ errno: Errno.EIO });
  storage.idb.open = open;
});
