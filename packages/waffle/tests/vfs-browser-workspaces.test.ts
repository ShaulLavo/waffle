import { afterEach, beforeEach, expect, test } from "bun:test";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import type { RootedFilesystem } from "../vfs/public/types.js";
import {
  createBrowserWorkspacesApi,
  createWorkspacesApi,
  workspaces,
  type WorkspacesApi,
} from "../workspaces.js";

type Key = number | string | readonly Key[];
interface Entry {
  readonly key: Key;
  readonly value: unknown;
}
type StoreData = Map<string, Entry>;

function keyRank(key: Key): number {
  if (typeof key === "number") return 0;
  if (typeof key === "string") return 1;
  return 2;
}

function compareArrays(a: readonly Key[], b: readonly Key[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const order = compareKeys(a[i]!, b[i]!);
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

/** IndexedDB key order: numbers, then strings, then arrays compared element-wise. */
function compareKeys(a: Key, b: Key): number {
  const rank = keyRank(a) - keyRank(b);
  if (rank !== 0) return rank;
  if (Array.isArray(a)) return compareArrays(a, b as readonly Key[]);
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

class FakeKeyRange {
  constructor(
    readonly lower: Key,
    readonly upper: Key,
  ) {}
  static bound(lower: Key, upper: Key): FakeKeyRange {
    return new FakeKeyRange(lower, upper);
  }
  includes(key: Key): boolean {
    return compareKeys(this.lower, key) <= 0 && compareKeys(key, this.upper) <= 0;
  }
}

class FakeRequest<T = unknown> {
  result!: T;
  error: DOMException | null = null;
  transaction: { abort(): void } | null = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onupgradeneeded: (() => void) | null = null;
}

class FakeStore {
  constructor(
    private readonly tx: FakeTransaction,
    private readonly data: StoreData,
  ) {}
  get(key: Key): FakeRequest {
    return this.tx.request(() => structuredClone(this.data.get(JSON.stringify(key))?.value));
  }
  getAll(range?: FakeKeyRange): FakeRequest {
    return this.tx.request(() => this.matching(range).map((entry) => structuredClone(entry.value)));
  }
  getAllKeys(range?: FakeKeyRange): FakeRequest {
    return this.tx.request(() => this.matching(range).map((entry) => entry.key));
  }
  put(value: unknown, key: Key): FakeRequest {
    return this.tx.request(() => {
      this.data.set(JSON.stringify(key), { key, value: structuredClone(value) });
      return key;
    });
  }
  delete(query: Key | FakeKeyRange): FakeRequest {
    const range = query instanceof FakeKeyRange ? query : new FakeKeyRange(query, query);
    return this.tx.request(() => {
      for (const entry of this.matching(range)) this.data.delete(JSON.stringify(entry.key));
    });
  }
  private matching(range: FakeKeyRange | undefined): Entry[] {
    const entries = Array.from(this.data.values()).filter(
      (entry) => !range || range.includes(entry.key),
    );
    return entries.sort((a, b) => compareKeys(a.key, b.key));
  }
}

/** Transactions run one at a time per database and roll back every store on abort. */
class FakeTransaction {
  error: DOMException | null = null;
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  private readonly ops: (() => void)[] = [];
  private aborted = false;
  private finished = false;

  constructor(private readonly db: FakeDatabase) {
    db.enqueue(() => this.run());
  }
  objectStore(name: string): FakeStore {
    return new FakeStore(this, this.db.stores.get(name)!);
  }
  request<T>(op: () => T): FakeRequest<T> {
    const request = new FakeRequest<T>();
    this.ops.push(() => {
      request.result = op();
      request.onsuccess?.();
    });
    return request;
  }
  abort(): void {
    if (this.finished) throw new DOMException("Transaction finished", "InvalidStateError");
    this.aborted = true;
  }
  private async run(): Promise<void> {
    const snapshot = new Map(Array.from(this.db.stores, ([name, data]) => [name, new Map(data)]));
    while (this.ops.length > 0 && !this.aborted) {
      await Promise.resolve();
      this.runOp(this.ops.shift()!);
    }
    this.finished = true;
    if (!this.aborted) {
      this.oncomplete?.();
      return;
    }
    for (const [name, data] of snapshot) this.db.stores.set(name, data);
    this.error ??= new DOMException("Transaction aborted", "AbortError");
    this.onabort?.();
  }
  private runOp(op: () => void): void {
    try {
      op();
    } catch {
      this.aborted = true;
    }
  }
}

class FakeDatabase {
  readonly stores = new Map<string, StoreData>();
  readonly objectStoreNames = { contains: (name: string): boolean => this.stores.has(name) };
  private queue: Promise<void> = Promise.resolve();
  createObjectStore(name: string): void {
    this.stores.set(name, new Map());
  }
  transaction(_name: string): FakeTransaction {
    return new FakeTransaction(this);
  }
  enqueue(work: () => Promise<void>): void {
    this.queue = this.queue.then(work);
  }
  close(): void {}
  row(store: string, key: Key): unknown {
    return this.stores.get(store)?.get(JSON.stringify(key))?.value;
  }
}

class FakeIndexedDb {
  readonly databases = new Map<string, FakeDatabase>();
  readonly opened: string[] = [];
  open(name: string): FakeRequest<FakeDatabase> {
    this.opened.push(name);
    const request = new FakeRequest<FakeDatabase>();
    setTimeout(() => this.finishOpen(name, request), 0);
    return request;
  }
  deleteDatabase(name: string): FakeRequest {
    const request = new FakeRequest();
    setTimeout(() => {
      this.databases.delete(name);
      request.onsuccess?.();
    }, 0);
    return request;
  }
  private finishOpen(name: string, request: FakeRequest<FakeDatabase>): void {
    const existing = this.databases.get(name);
    if (existing) {
      request.result = existing;
      request.onsuccess?.();
      return;
    }
    let aborted = false;
    request.result = new FakeDatabase();
    request.transaction = { abort: () => (aborted = true) };
    request.onupgradeneeded?.();
    if (aborted) {
      request.error = new DOMException("Upgrade aborted", "AbortError");
      request.onerror?.();
      return;
    }
    this.databases.set(name, request.result);
    request.onsuccess?.();
  }
}

class FakeLocks {
  readonly requested: string[] = [];
  private readonly queues = new Map<string, (() => void)[]>();
  request(
    name: string,
    options: { readonly ifAvailable?: boolean },
    callback: (lock: { readonly name: string } | null) => unknown,
  ): Promise<unknown> {
    this.requested.push(name);
    const waiters = this.queues.get(name);
    if (waiters && options.ifAvailable) return Promise.resolve().then(() => callback(null));
    return new Promise((resolve, reject) => {
      const grant = (): void => {
        void Promise.resolve()
          .then(() => callback({ name }))
          .then(resolve, reject)
          .finally(() => this.release(name));
      };
      if (waiters) {
        waiters.push(grant);
        return;
      }
      this.queues.set(name, []);
      grant();
    });
  }
  held(name: string): boolean {
    return this.queues.has(name);
  }
  private release(name: string): void {
    const next = this.queues.get(name)?.shift();
    if (next) return next();
    this.queues.delete(name);
  }
}

const channels = new Map<string, Set<FakeBroadcastChannel>>();

class FakeBroadcastChannel {
  private readonly listeners = new Set<(event: { readonly data: unknown }) => void>();
  constructor(readonly name: string) {
    const peers = channels.get(name) ?? new Set();
    peers.add(this);
    channels.set(name, peers);
  }
  postMessage(data: unknown): void {
    const peers = Array.from(channels.get(this.name) ?? []).filter((peer) => peer !== this);
    setTimeout(() => {
      for (const peer of peers) peer.deliver(structuredClone(data));
    }, 0);
  }
  addEventListener(_type: string, listener: (event: { readonly data: unknown }) => void): void {
    this.listeners.add(listener);
  }
  removeEventListener(_type: string, listener: (event: { readonly data: unknown }) => void): void {
    this.listeners.delete(listener);
  }
  close(): void {
    channels.get(this.name)?.delete(this);
  }
  private deliver(data: unknown): void {
    if (!channels.get(this.name)?.has(this)) return;
    for (const listener of this.listeners) listener({ data });
  }
}

const CATALOG = "waffle-workspace-catalog-v1";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const globals = ["indexedDB", "IDBKeyRange", "BroadcastChannel", "navigator"] as const;
const saved = new Map<string, PropertyDescriptor | undefined>();
let idb: FakeIndexedDb;
let locks: FakeLocks;

function install(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

function setPersisted(persisted: boolean | undefined): void {
  const storage = persisted === undefined ? undefined : { persisted: async () => persisted };
  install("navigator", { locks, storage });
}

beforeEach(() => {
  for (const name of globals) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  idb = new FakeIndexedDb();
  locks = new FakeLocks();
  channels.clear();
  install("indexedDB", idb);
  install("IDBKeyRange", FakeKeyRange);
  install("BroadcastChannel", FakeBroadcastChannel);
  setPersisted(undefined);
});

afterEach(() => {
  for (const [name, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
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

  await api.remove(id);
  expect(idb.databases.has(`waffle-diskfs-${id}`)).toBe(false);
  expect(await api.list()).toEqual([keep]);
  expectErrno(await rejection(api.inspect(id)), Errno.ENOENT);
  expectErrno(await rejection(api.open(id)), Errno.ENOENT);
  expect(idb.databases.get(CATALOG)?.row("workspaces", id)).toMatchObject({
    slots: ["deleted", "deleted"],
  });
  await api.remove(id);
  expectErrno(await rejection(api.remove(crypto.randomUUID())), Errno.ENOENT);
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
