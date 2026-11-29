import { storageReleaseCases } from "./storage-release-browser.js";
import {
  assert,
  rejects,
  bytes,
  batch,
  type BrowserStorageTest,
  type StorageContractCase,
} from "./storage-browser-helpers.js";
export {
  assert,
  rejects,
  bytes,
  batch,
  type BrowserStorageTest,
  type StorageContractCase,
} from "./storage-browser-helpers.js";
import { withStorageCleanup, type StorageAllocationHooks } from "./storage-allocation.js";
import { idleWorkspaceAdminCases } from "./idle-workspace-admin-browser.js";
import { idleWorkspaceCases } from "./idle-workspace-browser.js";
import { checkpointFailureCases } from "./checkpoint-failure-browser.js";
import { hostFilesystemClient } from "./fixtures/filesystem-host.js";
import { permissionStorageCase } from "./fixtures/permissions-storage.js";
import { rootedSymlinkStorageCase } from "./fixtures/rooted-symlinks-storage.js";
import { fileTimesStorageCase } from "./fixtures/file-times-storage.js";
import { k10RawPathStorageCase } from "./fixtures/k10-raw-path-storage.js";
import { withVfsImplementation, type VfsImplementation } from "../fs/vfs-internal.js";
/** Real browser storage tests. Shared contract cases run unchanged against both backends. */
import { createRuntime, VfsError, type RuntimeStartupStage } from "../index.js";
import { deleteWorkspace, openIdleWorkspace } from "../workspaces.js";
import {
  FilesystemClient,
  FilesystemService,
  PersistentBackend,
  createFilesystemConnection,
} from "../fs/index.js";
import { existingDatabase } from "../fs/storage/idle-database.js";
import {
  INDEXEDDB_FORMAT,
  INDEXEDDB_WORKSPACE_OWNER_KEY,
  LEGACY_INDEXEDDB_CHUNKS_V2_FORMAT,
  STAGED_FORMAT,
} from "../fs/vfs-format.js";
import {
  LEGACY_NAMESPACE_METADATA_POLICY,
  RAW_BYTES_NAMESPACE_METADATA_POLICY,
} from "../fs/storage/namespace-budget.js";
import { maintenanceLock, type StorageLockManager } from "../fs/storage-maintenance.js";
import {
  StagedCommitDriver,
  encodeCommit,
  initialEnvelope,
  operationKey,
} from "../fs/storage/safe-staging.js";
import { CHUNK_SIZE, preparePayload } from "../fs/storage/indexeddb-chunks.js";
import {
  IndexedDBStorage,
  IndexedDBStorageBusyError,
  IndexedDBStorageMissingError,
  readIndexedDBEpochMetadata,
} from "../fs/indexeddb.js";
import { projectLegacyPath } from "../core/path-bytes.js";
import { workspacePublication } from "../fs/workspace/workspace-protocol.js";
import { FilesystemError, PAGE } from "../fs/protocol.js";
import { gatedIndexedDB } from "./gated-indexeddb.js";
import { assertRuntimeStartupTrace } from "./runtime-startup-proof.js";
import {
  encodeRecord,
  measurePersistedBatchWireBytes,
  type ChecksummedRecord,
  type PersistenceBatch,
  type PersistedNode,
  type StorageBackend,
} from "../fs/storage.js";
import { storedTimes } from "./fixtures/file-times.js";
import {
  busyDeletesNothingCase,
  isChecksummedRecord,
  oldFormatRecord,
  startFreshCase,
} from "./fixtures/workspace-recovery.js";

function request<T>(value: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error);
  });
}
/** One directory of `files` small files, each with its own payload. */
function wideBatch(generation: number, files: number): PersistenceBatch {
  const saved = batch(generation);
  const file = saved.upserts[1]!;
  const root = { ...saved.upserts[0]!, children: [] as [string, number][] };
  const upserts: PersistedNode[] = [root];
  const data = new Map<string, Uint8Array>();
  for (let index = 0; index < files; index++) {
    const content = bytes(`file ${index}`);
    const key = `wide:${generation}:${index}`;
    root.children.push([`f${index}`, index + 2]);
    upserts.push({ ...file, ino: index + 2, size: content.length, data: key });
    data.set(key, content);
  }
  return { ...saved, upserts, data };
}
async function countTransactions<T>(
  action: () => Promise<T>,
): Promise<{ result: T; count: number }> {
  const transaction = IDBDatabase.prototype.transaction;
  let count = 0;
  IDBDatabase.prototype.transaction = function (
    this: IDBDatabase,
    ...args: Parameters<IDBDatabase["transaction"]>
  ) {
    count++;
    return transaction.apply(this, args);
  } as IDBDatabase["transaction"];
  try {
    return { result: await action(), count };
  } finally {
    IDBDatabase.prototype.transaction = transaction;
  }
}
/** One file of `size` bytes, each byte its index modulo 251. */
function chunkedBatch(size: number): PersistenceBatch {
  const saved = batch(1);
  saved.upserts[1]!.size = size;
  saved.data = new Map([["file:1", Uint8Array.from({ length: size }, (_, index) => index % 251)]]);
  return saved;
}
/** Chunk gets the action placed, and the most that were unanswered at once. */
async function observeChunkGets<T>(
  action: () => Promise<T>,
): Promise<{ result: T; gets: number; inFlight: number }> {
  const get = IDBObjectStore.prototype.get;
  let gets = 0;
  let open = 0;
  let inFlight = 0;
  const answered = () => open--;
  IDBObjectStore.prototype.get = function (key: IDBValidKey | IDBKeyRange) {
    const request = get.call(this, key);
    if (this.name !== "data" || !Array.isArray(key)) return request;
    gets++;
    inFlight = Math.max(inFlight, ++open);
    request.addEventListener("success", answered);
    request.addEventListener("error", answered);
    return request;
  };
  try {
    return { result: await action(), gets, inFlight };
  } finally {
    IDBObjectStore.prototype.get = get;
  }
}
/** Runs a read, closes the storage as soon as it returns, and reports whether every readonly
 * transaction had settled when the connection closed. */
async function settledBeforeClose(
  storage: IndexedDBStorage,
  read: () => Promise<unknown>,
): Promise<boolean> {
  const transaction = IDBDatabase.prototype.transaction;
  const close = IDBDatabase.prototype.close;
  let unsettled = 0;
  let settled = true;
  const done = () => unsettled--;
  IDBDatabase.prototype.transaction = function (
    this: IDBDatabase,
    ...args: Parameters<IDBDatabase["transaction"]>
  ) {
    const tx = transaction.apply(this, args);
    if (tx.mode !== "readonly") return tx;
    unsettled++;
    tx.addEventListener("complete", done);
    tx.addEventListener("abort", done);
    return tx;
  } as IDBDatabase["transaction"];
  IDBDatabase.prototype.close = function (this: IDBDatabase) {
    settled &&= unsettled === 0;
    close.call(this);
  };
  try {
    await read();
    await storage.close();
    return settled;
  } finally {
    IDBDatabase.prototype.transaction = transaction;
    IDBDatabase.prototype.close = close;
  }
}
function binaryBytes(values: readonly unknown[]): number {
  let total = 0;
  for (const value of values) if (value instanceof Uint8Array) total += value.byteLength;
  return total;
}
/** Bytes of Uint8Array values that bulk data-store reads returned while `action` ran. */
async function bulkBytesDuring(
  action: () => Promise<unknown>,
): Promise<{ bytes: number; failure: unknown }> {
  const getAll = IDBObjectStore.prototype.getAll;
  let bytes = 0;
  IDBObjectStore.prototype.getAll = function (...args: Parameters<IDBObjectStore["getAll"]>) {
    const request = getAll.apply(this, args);
    if (this.name !== "data") return request;
    request.addEventListener("success", () => (bytes += binaryBytes(request.result)));
    return request;
  };
  try {
    const failure = await action().then(
      () => undefined,
      (error: unknown) => error,
    );
    return { bytes, failure };
  } finally {
    IDBObjectStore.prototype.getAll = getAll;
  }
}
async function raw(name: string, work: (db: IDBDatabase) => Promise<void>): Promise<void> {
  const db = await request(indexedDB.open(name));
  try {
    await work(db);
  } finally {
    db.close();
  }
}
async function change(
  name: string,
  store: string,
  key: IDBValidKey,
  value?: unknown,
): Promise<void> {
  await raw(
    name,
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(store, "readwrite", { durability: "strict" });
        if (value === undefined) tx.objectStore(store).delete(key);
        else tx.objectStore(store).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      }),
  );
}

/** Rewrites every saved snapshot and journal record into the record shape Waffle wrote before
 * nanosecond file times. Re-encoding awaits, so records are read and written in two steps. */
async function ageIndexedDbStore(name: string): Promise<void> {
  const stored: [store: string, key: IDBValidKey, value: unknown][] = [];
  await raw(name, async (db) => {
    const tx = db.transaction(["metadata", "journal"]);
    for (const store of ["metadata", "journal"]) {
      const [keys, values] = await Promise.all([
        request(tx.objectStore(store).getAllKeys()),
        request(tx.objectStore(store).getAll()),
      ]);
      keys.forEach((key, index) => stored.push([store, key, values[index]]));
    }
  });
  const aged = await Promise.all(
    stored
      .filter(([, , value]) => isChecksummedRecord(value))
      .map(async ([store, key, value]) => {
        const record = await oldFormatRecord(value as ChecksummedRecord);
        return [store, key, record] as const;
      }),
  );
  assert(aged.length > 0, "the saved workspace has records to age");
  for (const [store, key, record] of aged) await change(name, store, key, record);
}

async function reseedLegacy(name: string): Promise<void> {
  await raw(name, async (db) => {
    const tx = db.transaction(["metadata", "data"], "readwrite", { durability: "strict" });
    tx.objectStore("metadata").delete("format");
    tx.objectStore("metadata").delete(INDEXEDDB_WORKSPACE_OWNER_KEY);
    tx.objectStore("data").put(bytes("legacy data"), "file:1");
    tx.objectStore("data").delete(["file:1", 0]);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  });
}

type Register = (label: string, run: StorageContractCase["run"], compactEvery?: number) => void;

async function exclusiveFilesystemCase(open: () => Promise<StorageBackend>): Promise<void> {
  const storage = await open();
  const backend = await PersistentBackend.open(storage, { intervalMs: 0 });
  const service = new FilesystemService(backend);
  const connection = createFilesystemConnection();
  service.connect(connection.server);
  const client = hostFilesystemClient(service, connection);
  const sibling = new FilesystemClient(client.fork());
  try {
    await client.asyncCall("writeFile", ["/created", false, true], bytes("winner"));
    await rejects(client.asyncCall("writeFile", ["/created", false, true], bytes("clobber")), "20");
    await client.asyncCall("mkdirp", ["/directory"]);
    await rejects(
      client.asyncCall("writeFile", ["/directory", false, true], bytes("not a directory")),
      "20",
    );
    await rejects(client.asyncCall("writeFile", ["/new/", false, true], bytes("not a file")), "54");
    await rejects(
      client.asyncCall("writeFile", ["/fresh/file/", false, true], bytes("not a file")),
      "54",
    );
    assert(
      (await client.asyncCall("lookup", ["/fresh"])) === undefined,
      "failed trailing slash does not create parents",
    );
    await rejects(
      client.asyncCall("writeFile", ["/directory/.", false, true], bytes("not a directory")),
      "20",
    );
    await rejects(client.asyncCall("writeFile", ["/", false, true], bytes("not root")), "20");
    await rejects(
      client.asyncCall("writeFile", ["/created/child", false, true], bytes("not nested")),
      "54",
    );
    await rejects(
      client.asyncCall("writeFile", ["/created", true, true], bytes("invalid modes")),
      "28",
    );
    await client.asyncCall("mkdirp", ["/a"]);
    await client.asyncCall("writeFile", ["/a/../canonical", false, true], bytes("canonical"));
    assert(
      new TextDecoder().decode(await client.asyncCall("readFile", ["/canonical"])) === "canonical",
      "canonical target receives bytes",
    );
    const canonical = await client.asyncCall("lookup", ["/canonical"]);
    const throughDots = await client.asyncCall("lookup", ["/a/../canonical"]);
    assert(
      canonical?.kind === "file" &&
        throughDots?.kind === "file" &&
        throughDots.ino === canonical.ino,
      "dot path resolves the canonical inode",
    );
    const traversed = await client.asyncCall("lookup", ["/a"]);
    assert(
      traversed?.kind === "dir" && traversed.children.size === 0,
      "raw dot path is not a duplicate entry",
    );
    assert(
      (await client.asyncCall("listFiles", ["/"])).join("\n") === "/canonical\n/created",
      "only canonical file entries are present",
    );
    await rejects(
      client.asyncCall("writeFile", ["/a/../canonical", false, true], bytes("clobber")),
      "20",
    );
    assert(
      new TextDecoder().decode(await client.asyncCall("readFile", ["/canonical"])) === "canonical",
      "exclusive dot-path refusal preserves canonical bytes",
    );
    await client.asyncCall("writeFile", ["/a/./nested/file", false, true], bytes("nested"));
    assert(
      new TextDecoder().decode(await client.asyncCall("readFile", ["/a/nested/file"])) === "nested",
      "dot path writes its canonical target",
    );
    await client.asyncCall("writeFile", ["/a/./nested/file", false, false], bytes("ordinary"));
    assert(
      new TextDecoder().decode(await client.asyncCall("readFile", ["/a/nested/file"])) ===
        "ordinary",
      "ordinary write uses the canonical target",
    );
    assert(
      new TextDecoder().decode(await client.asyncCall("readFile", ["/a/./nested/file"])) ===
        "ordinary",
      "canonical target is readable through dot path",
    );
    await client.asyncCall("writeFile", ["/a/../other/file", false, true], bytes("other"));
    assert(
      new TextDecoder().decode(await client.asyncCall("readFile", ["/other/file"])) === "other",
      "parent traversal writes its canonical target",
    );
    await rejects(
      client.asyncCall("writeFile", ["/new/.", false, true], bytes("not a file")),
      "44",
    );
    assert(
      (await client.asyncCall("lookup", ["/new"])) === undefined,
      "failed dot path does not create parents",
    );
    await rejects(
      client.asyncCall("writeFile", ["/missing/../x", false, true], bytes("not a file")),
      "44",
    );
    assert(
      (await client.asyncCall("lookup", ["/missing"])) === undefined,
      "failed parent traversal does not create parents",
    );

    const outcomes = await Promise.allSettled([
      client.asyncCall("writeFile", ["/race", false, true], bytes("first")),
      sibling.asyncCall("writeFile", ["/race", false, true], bytes("second")),
    ]);
    assert(
      outcomes.filter((result) => result.status === "fulfilled").length === 1,
      "one exclusive writer must win",
    );
    assert(
      outcomes.filter((result) => result.status === "rejected").length === 1,
      "one exclusive writer must lose",
    );
    const rejected = outcomes.find((result) => result.status === "rejected");
    assert(rejected && String(rejected.reason).includes("20"), "losing writer must receive EEXIST");
    assert(
      /^(first|second)$/.test(
        new TextDecoder().decode(await client.asyncCall("readFile", ["/race"])),
      ),
      "winner bytes survive",
    );

    await client.asyncCall("writeFile", ["/created", false, false], bytes("updated"));
    assert(
      new TextDecoder().decode(await client.asyncCall("readFile", ["/created"])) === "updated",
      "ordinary writes still replace",
    );
  } finally {
    sibling.dispose();
    client.dispose();
    service.dispose();
    await backend.close();
  }
}

/** A page served from the owner's verified cold cache is still fenced by storage ownership. */
async function warmColdReadTakeoverCase(open: () => Promise<StorageBackend>): Promise<void> {
  const page = new Uint8Array(PAGE).fill(7);
  const seeded = await PersistentBackend.open(await open(), { intervalMs: 0 });
  const seedService = new FilesystemService(seeded);
  const seedConnection = createFilesystemConnection();
  seedService.connect(seedConnection.server);
  const seed = hostFilesystemClient(seedService, seedConnection);
  try {
    await seed.asyncCall("writeFile", ["/cold"], page);
    await seeded.flush();
  } finally {
    seed.dispose();
    seedService.dispose();
    await seeded.close();
  }
  const backend = await PersistentBackend.open(await open(), { intervalMs: 0 });
  const service = new FilesystemService(backend);
  const connection = createFilesystemConnection();
  service.connect(connection.server);
  const client = hostFilesystemClient(service, connection);
  try {
    const root = await client.asyncCall("preopen", ["/"]);
    const handle: number = (await client.asyncCall("resolve", [root, "cold"])).node;
    for (let pass = 0; pass < 2; pass++) {
      const read: Uint8Array = await client.asyncCall("read", [handle, PAGE, 0]);
      assert(read.length === PAGE && read[0] === 7, "cold page reads before takeover");
    }
    // Opening the same workspace again takes ownership away from the first storage.
    await open();
    const outcome = await client.asyncCall("read", [handle, PAGE, 0]).then(
      () => "served",
      (error: unknown) => String(error),
    );
    assert(outcome !== "served", "a warm cached page is not served after takeover");
  } finally {
    client.dispose();
    service.dispose();
    await backend.close().catch(() => {});
  }
}

/** Backend-independent behavior, with no assumptions about the physical persistence layout. */
export function storageContractCases(): StorageContractCase[] {
  const cases: StorageContractCase[] = [];
  const test: Register = (label, run, compactEvery) => {
    cases.push({ label, run, compactEvery });
  };
  test("inode permissions persist across replacement and reopen", async (_name, open) => {
    await permissionStorageCase(open);
  });
  test("absolute symlink targets resolve in the root namespace after reopen", async (_name, open) => {
    await rootedSymlinkStorageCase(open);
  });
  test("nanosecond file times persist across reopen", async (_name, open) => {
    await fileTimesStorageCase(open);
  });
  test("K10 raw-byte pathnames, watches, links, modes, and v3 export persist across reopen", async (_name, open) => {
    await k10RawPathStorageCase(open);
  });
  test("deleteWorkspace deletes nothing while either store's writer lock is held", (name, open) =>
    busyDeletesNothingCase(name, open, batch(1)));
  test("host writeFile exclusive creation is atomic", async (_name, open) => {
    await exclusiveFilesystemCase(open);
  });
  test("empty, atomic save, reload, payload copies", async (_name, open) => {
    const storage = await open();
    assert((await storage.load()) === undefined, "fresh storage must be empty");
    const first = batch(1);
    const saved = storage.persist(first);
    first.data.get("file:1")!.fill(0);
    first.upserts[1]!.size = 1000;
    await saved;
    await storage.flush();
    await storage.close();
    const reopened = await open();
    const loaded = await reopened.load();
    assert(loaded?.generation === 1, "generation survives reopen");
    loaded.nodes.length = 0;
    assert((await reopened.load())?.nodes.length === 2, "load must return owned metadata");
    assert(
      new TextDecoder().decode(await reopened.read("file:1")) === "v1",
      "caller mutation cannot change queued payload",
    );
    const copy = await reopened.read("file:1");
    copy.fill(0);
    assert(
      new TextDecoder().decode(await reopened.read("file:1")) === "v1",
      "read must return owned bytes",
    );
    await rejects(reopened.read("missing"), /Missing|ENOENT|NotFound/);
  });

  test("storage close is idempotent", async (_name, open) => {
    const storage = await open();
    await storage.close();
    await storage.close();
    await rejects(storage.load(), "closed");
    await rejects(storage.persist(batch(1)), "closed");
    await rejects(storage.read("file:1"), "closed");
    await rejects(storage.flush(), "closed");
    const next = await open();
    assert((await next.load()) === undefined, "lock released on close");
  });

  test("immutable keys, missing payloads, monotonic generations, and flush errors", async (_name, open) => {
    const storage = await open();
    await storage.persist(batch(1));
    const collision = batch(2);
    collision.upserts[1]!.data = "file:1";
    collision.data = new Map([["file:1", bytes("xx")]]);
    await rejects(storage.persist(collision), "immutable");
    await rejects(storage.flush(), "immutable");
    const missing = batch(2);
    missing.data.clear();
    await rejects(storage.persist(missing), "Missing");
    await rejects(storage.persist(batch(1)), "generation");
    assert(
      (await storage.load())?.generation === 1,
      "failed saves leave committed index untouched",
    );
    await storage.persist(batch(2));
    await storage.flush();
    const metadataOnly = batch(3);
    metadataOnly.upserts = [metadataOnly.upserts[1]!];
    metadataOnly.upserts[0]!.data = "file:2";
    metadataOnly.data.clear();
    await storage.persist(metadataOnly);
    await storage.flush();
    await storage.close();
    const reopened = await open();
    assert(
      (await reopened.load())?.generation === 3,
      "incremental metadata can reuse an existing immutable payload without resending it",
    );
    assert(
      new TextDecoder().decode(await reopened.read("file:2")) === "v2",
      "unchanged payload remains intact after metadata-only update",
    );
    const duplicate = batch(4);
    duplicate.upserts[1]!.data = "file:2";
    duplicate.data = new Map([["file:2", bytes("v2")]]);
    await reopened.persist(duplicate);
    await reopened.flush();
    assert(
      new TextDecoder().decode(await reopened.read("file:2")) === "v2",
      "resubmitting identical immutable bytes works even after a cached read",
    );
  });

  test("runtime payload pins survive collection but expire without a new pin", async (_name, open) => {
    const storage = await open();
    await storage.persist(batch(1));
    for (let n = 2; n <= 5; n++) await storage.persist({ ...batch(n), retainedData: ["file:1"] });
    assert(
      new TextDecoder().decode(await storage.read("file:1")) === "v1",
      "cold detached descriptor payload must stay pinned",
    );
    for (let n = 6; n <= 7; n++) await storage.persist(batch(n));
    await rejects(storage.read("file:1"), /Missing|ENOENT|NotFound/);
  });

  test("incremental removals and directory validation", async (_name, open) => {
    const storage = await open();
    await storage.persist(batch(1));
    await rejects(
      storage.persist({ generation: 2, root: 999, upserts: [], removes: [], data: new Map() }),
      "metadata",
    );
    await rejects(
      storage.persist({ generation: 2, root: 999, upserts: [], removes: [1, 2], data: new Map() }),
      "metadata",
    );
    await storage.persist({ generation: 2, root: 1, upserts: [], removes: [999], data: new Map() });
    await rejects(
      storage.persist({ generation: 3, root: 1, upserts: [], removes: [2], data: new Map() }),
      "metadata",
    );
    const root: PersistedNode = { ino: 1, kind: "dir", size: 0, ...storedTimes(3), children: [] };
    await storage.persist({
      generation: 3,
      root: 1,
      upserts: [root],
      removes: [2],
      data: new Map(),
    });
    assert((await storage.load())?.nodes.length === 1, "removed inode disappears");
  });

  return cases;
}

export async function runtimeStartupCase(
  name: string,
  storage: "indexeddb" | "opfs" | false,
  workerURL: string | URL,
): Promise<void> {
  const seen: [RuntimeStartupStage, number][] = [];
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const implementation = storage === "opfs" ? "opfs-memory" : "indexeddb";
  const runtime = createRuntime({
    workers: { fs: new URL(workerURL, location.href) },
    filesystem: withVfsImplementation(storage === false ? "memory" : implementation, {
      name,
      mode: storage === false ? "memory" : "fast",
    }),
    onStartupStage(stage, timestamp) {
      seen.push([stage, timestamp]);
      if (stage === "filesystem-ready") resolveReady();
      return Promise.reject(new Error("ignored observer rejection"));
    },
  });
  try {
    assert(
      (await runtime.filesystem.listFiles()).length === 0,
      "filesystem works despite rejected observers",
    );
    // The diagnostic and filesystem response use different ports.
    await ready;
    const expected: RuntimeStartupStage[] = [
      "filesystem-worker-created",
      "filesystem-connect-requested",
      "filesystem-connected",
    ];
    if (storage === "indexeddb")
      expected.push("indexeddb-open-requested", "indexeddb-open-resolved");
    if (storage !== false) expected.push("filesystem-lock-requested", "filesystem-lock-acquired");
    if (storage === "indexeddb")
      expected.push("filesystem-epoch-requested", "filesystem-epoch-resolved");
    expected.push("filesystem-ready");
    assertRuntimeStartupTrace(seen, expected, performance.timeOrigin);
  } finally {
    await runtime.dispose();
    // Worker.terminate() returns before Chromium releases that worker's Web Locks.
    // Fence test cleanup before the outer fixture deletes the OPFS workspace.
    if (storage === "opfs")
      await navigator.locks.request(`bun-wasm:filesystem:${name}`, { mode: "exclusive" }, () => {});
  }
}

/** Verify the selector opens existing data, not a newly named/empty workspace. */
export async function runtimeVfsCase(
  name: string,
  vfs: VfsImplementation,
  workerURL: string | URL,
  open: () => Promise<StorageBackend>,
): Promise<void> {
  const storage = await open();
  try {
    await storage.persist(batch(1, "saved before explicit VFS selection"));
    await storage.flush();
  } finally {
    await storage.close();
  }
  const runtime = createRuntime({
    workers: { fs: new URL(workerURL, location.href) },
    filesystem: withVfsImplementation(vfs, {
      name,
      mode: vfs === "memory" ? "memory" : "fast",
    }),
  });
  try {
    assert(runtime.filesystem.vfs.implementation === vfs, "selected descriptor");
    assert(
      new TextDecoder().decode(await runtime.filesystem.readFile("/file")) ===
        "saved before explicit VFS selection",
      "existing workspace is retained",
    );
    await runtime.filesystem.writeFile("/selected", "same format");
    await runtime.filesystem.flush("/selected");
  } finally {
    await runtime.dispose();
  }
  const reopened = await open();
  try {
    const backend = await PersistentBackend.open(reopened, { intervalMs: 0 });
    try {
      await backend.prepare("readFile", ["/selected"]);
      const value = await backend.execute("readFile", ["/selected"], new Uint8Array());
      assert(
        new TextDecoder().decode(value as Uint8Array) === "same format",
        "selector preserves persisted format",
      );
    } finally {
      await backend.close();
    }
  } finally {
    await reopened.close();
  }
}

/** Assert an established invalid store fails through the production worker without a fallback. */
export async function runtimeInvalidStorageCase(
  name: string,
  vfs: VfsImplementation,
  workerURL: string | URL,
): Promise<void> {
  const runtime = createRuntime({
    workers: { fs: new URL(workerURL, location.href) },
    filesystem: withVfsImplementation(vfs, {
      name,
      mode: vfs === "memory" ? "memory" : "fast",
    }),
  });
  const error = await runtime.filesystem.listFiles().catch((failure) => failure);
  try {
    assert(
      error instanceof VfsError && error.code === "INVALID_VFS_FORMAT" && error.vfs === vfs,
      "typed invalid format and VFS identity survive startup",
    );
    assert(runtime.filesystem.state.status === "failed", "invalid format never becomes ready");
  } finally {
    await runtime
      .dispose()
      .catch((failure) =>
        assert(failure === error, "failed-runtime disposal reports the original startup failure"),
      );
  }
}

async function runtimeInvalidFormatCase(name: string, workerURL: string | URL): Promise<void> {
  // An existing higher database version is incompatible, not a new empty workspace.
  const db = await request(indexedDB.open(name, 3));
  db.close();
  await runtimeInvalidStorageCase(name, "indexeddb", workerURL);
  const unchanged = await request(indexedDB.open(name));
  try {
    assert(unchanged.version === 3, "incompatible database was not reset");
  } finally {
    unchanged.close();
  }
}

async function runtimeInvalidSchemaCase(name: string, workerURL: string | URL): Promise<void> {
  const opening = indexedDB.open(name, 1);
  opening.onupgradeneeded = () => opening.result.createObjectStore("not-a-filesystem");
  const db = await request(opening);
  db.close();
  await runtimeInvalidStorageCase(name, "indexeddb", workerURL);
  const unchanged = await request(indexedDB.open(name));
  try {
    assert(
      unchanged.objectStoreNames.length === 1 &&
        unchanged.objectStoreNames.contains("not-a-filesystem"),
      "incompatible schema was not changed",
    );
  } finally {
    unchanged.close();
  }
}

async function promptly<T>(pending: Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error("IndexedDB startup cancellation did not finish promptly")),
          2000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function pendingRuntimeOpenCase(
  name: string,
  whenBusy: "takeover" | "wait",
  workerURL: string | URL,
  gatedWorkerURL: string | URL,
): Promise<void> {
  // Seed an existing v2 store so the cancelled open holds shared maintenance (not exclusive
  // fresh-database creation) while the mocked non-terminating worker keeps the gate pending.
  const seeded = await IndexedDBStorage.open(name);
  await seeded.close();
  const NativeWorker = globalThis.Worker;
  let worker: Worker | undefined;
  let opened!: () => void, failed!: (error: Error) => void, closed!: () => void;
  const opening = new Promise<void>((resolve, reject) => {
    opened = resolve;
    failed = reject;
  });
  const lateClosed = new Promise<void>((resolve) => {
    closed = resolve;
  });
  const messages: string[] = [];
  const states: string[] = [];
  let terminations = 0;
  // Keep the cancelled worker alive only for the late-success probe. Count the production
  // terminate call, then physically terminate in finally after proving it cannot publish.
  globalThis.Worker = class extends NativeWorker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      // oxlint-disable-next-line typescript/no-this-alias -- This test records the actual callback/Worker receiver.
      worker = this;
      this.addEventListener("message", (event) => {
        if (typeof event.data?.type === "string") messages.push(event.data.type);
        if (event.data?.type === "filesystem-state" && typeof event.data.status === "string")
          states.push(event.data.status);
        if (event.data?.type === "probe-open-pending") opened();
        if (event.data?.type === "probe-open-error" || event.data?.type === "filesystem-error")
          failed(new Error(event.data.message));
        if (event.data?.type === "probe-late-database-closed") closed();
      });
    }
    terminate(): void {
      terminations++;
    }
  };
  let runtime: ReturnType<typeof createRuntime> | undefined;
  let disposal: Promise<void> | undefined;
  let restarted: ReturnType<typeof createRuntime> | undefined;
  try {
    runtime = createRuntime({
      workers: { fs: new URL(gatedWorkerURL, location.href) },
      filesystem: { name, whenBusy, mode: "fast" },
    });
    globalThis.Worker = NativeWorker;
    const operation = runtime.filesystem.mkdirp("/cancelled").catch((error) => error);
    await opening;
    disposal = runtime.dispose();
    await promptly(disposal);
    const error = await operation;
    assert(
      error instanceof FilesystemError && error.errno === 11,
      "queued host mkdirp must reject with typed ECANCELED",
    );
    assert(terminations === 1, "startup acknowledgement must terminate exactly once");
    assert(
      messages.includes("filesystem-disposed"),
      "worker must acknowledge cancellation before termination",
    );
    assert(
      runtime.filesystem.state.status === "disposed",
      "cancelled filesystem must stay disposed",
    );
    // Restart before the first open is released: neither a lock nor an epoch may escape.
    restarted = createRuntime({
      workers: { fs: new URL(workerURL, location.href) },
      filesystem: { name, whenBusy, mode: "fast" },
    });
    await promptly(restarted.filesystem.writeFile("/restarted", "new owner"));
    await restarted.filesystem.flush();
    worker!.postMessage({ probeReleaseOpen: true });
    await promptly(lateClosed);
    assert(
      messages.filter((message) => message === "probe-late-database-closed").length === 1,
      "late database must close once",
    );
    assert(!states.includes("ready"), "cancelled worker must never publish a ready backend");
    assert(
      (await restarted.filesystem.lookup("/cancelled")) === undefined,
      "cancelled mkdirp must never replay",
    );
    assert(
      new TextDecoder().decode(await restarted.filesystem.readFile("/restarted")) === "new owner",
      "late open must not displace the restarted owner",
    );
  } finally {
    globalThis.Worker = NativeWorker;
    try {
      worker?.postMessage({ probeReleaseOpen: true });
      await (disposal ?? runtime?.dispose())?.catch(() => {});
    } finally {
      if (worker) NativeWorker.prototype.terminate.call(worker);
      await restarted?.dispose();
    }
  }
}

/**
 * A multitab Host renews its lease with verifyEpoch. A readonly epoch read queues behind the
 * connection's own checkpoint commit, which on a loaded device can hold "metadata" for seconds,
 * so the lease lapsed and running calls were cancelled. The commit's own epoch read answers:
 * right after that read, once its last write succeeds, and after explicit commit starts.
 */
async function epochCheckDuringCommitCase(open: () => Promise<StorageBackend>): Promise<void> {
  const storage = (await open()) as IndexedDBStorage;
  await storage.persist(batch(1));
  await epochCheckDuring(storage, "get", "epoch", 2, "success");
  await epochCheckDuring(storage, "put", "active", 3, "success");
  await epochCheckDuring(storage, "put", "active", 4, "committing");
  await storage.close();
}

/**
 * Checks the epoch when the metadata request succeeds, with an explicit commit for the
 * committing-state case.
 */
async function epochCheckDuring(
  storage: IndexedDBStorage,
  method: "get" | "put",
  key: string,
  generation: number,
  when: "success" | "committing",
): Promise<void> {
  const order: string[] = [];
  let checked: Promise<boolean> | undefined;
  const original = IDBObjectStore.prototype[method] as (...args: unknown[]) => IDBRequest;
  const watched = function (this: IDBObjectStore, ...args: unknown[]): IDBRequest {
    const request = original.apply(this, args);
    const requestKey = method === "get" ? args[0] : args[1];
    if (requestKey !== key || this.transaction.mode !== "readwrite" || checked) return request;
    const check = () =>
      storage.verifyEpoch().then((owned) => {
        order.push("verified");
        return owned;
      });
    const { promise, resolve } = Promise.withResolvers<boolean>();
    checked = promise;
    request.addEventListener("success", () => {
      if (when === "committing") this.transaction.commit();
      resolve(check());
    });
    return request;
  };
  Object.assign(IDBObjectStore.prototype, { [method]: watched });
  try {
    await storage.persist(batch(generation));
    order.push("committed");
  } finally {
    Object.assign(IDBObjectStore.prototype, { [method]: original });
  }
  assert(checked !== undefined, `the commit issued ${method} ${key}`);
  assert((await checked) === true, `the owner's epoch is confirmed at ${method} ${key}`);
  assert(
    order.join() === "verified,committed",
    `epoch check at ${method} ${key} (${when}): ${order}`,
  );
}

function indexedDBCases(
  filesystemWorkerURL?: string | URL,
  gatedWorkerURL?: string | URL,
  allocation?: StorageAllocationHooks,
): StorageContractCase[] {
  const cases: StorageContractCase[] = [];
  const test: Register = (label, run, compactEvery) => {
    cases.push({ label, run, compactEvery });
  };
  test("IndexedDB takeover fences cold pages served from memory", async (_name, open) =>
    warmColdReadTakeoverCase(open));
  test("IndexedDB epoch check answers during an open commit", async (_name, open) =>
    epochCheckDuringCommitCase(open));
  test("IndexedDB persists format identity and adopts validated unmarked data", async (name, open) => {
    const storage = await open();
    await storage.persist(batch(1, "legacy data"));
    await storage.close();
    await raw(name, async (db) => {
      assert(
        (await request(db.transaction("metadata").objectStore("metadata").get("format"))) ===
          INDEXEDDB_FORMAT,
        "new workspace has format identity",
      );
    });
    await reseedLegacy(name);
    const adopted = await open();
    assert((await adopted.load())?.generation === 1, "legacy namespace survives adoption");
    assert(
      new TextDecoder().decode(await adopted.read("file:1")) === "legacy data",
      "legacy payload survives adoption",
    );
    await adopted.close();
    await raw(name, async (db) => {
      assert(
        (await request(db.transaction("metadata").objectStore("metadata").get("format"))) ===
          INDEXEDDB_FORMAT,
        "validated legacy data receives identity",
      );
    });
  });
  for (const identity of ["another-format-v9", undefined])
    test(`IndexedDB rejects identity ${String(identity)} without replacing saved data`, async (name, open) => {
      const storage = await open();
      await storage.persist(batch(1, "preserved"));
      await storage.close();
      await raw(
        name,
        (db) =>
          new Promise<void>((resolve, reject) => {
            const tx = db.transaction("metadata", "readwrite", { durability: "strict" });
            tx.objectStore("metadata").put(identity, "format");
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error);
          }),
      );
      const error = await open().then(
        async (reopened) => {
          try {
            return await reopened.load().then(
              () => undefined,
              (failure) => failure,
            );
          } finally {
            await reopened.close();
          }
        },
        (failure) => failure,
      );
      assert(
        error instanceof VfsError && error.code === "INVALID_VFS_FORMAT",
        "malformed identity produces the typed format error",
      );
      if (filesystemWorkerURL !== undefined)
        await runtimeInvalidStorageCase(name, "indexeddb", filesystemWorkerURL);
      await raw(name, async (db) => {
        const metadata = db.transaction("metadata").objectStore("metadata");
        const [keys, value] = await Promise.all([
          request(metadata.getAllKeys()),
          request(metadata.get("format")),
        ]);
        assert(keys.includes("format") && value === identity, "malformed marker remains untouched");
        assert(
          new TextDecoder().decode(
            (await request(db.transaction("data").objectStore("data").get(["file:1", 0]))).bytes,
          ) === "preserved",
          "foreign workspace payload remains untouched",
        );
      });
      await change(name, "metadata", "format", INDEXEDDB_FORMAT);
      const restored = await open();
      assert(
        (await restored.load())?.generation === 1,
        "rejected open preserves the saved namespace",
      );
      assert(
        new TextDecoder().decode(await restored.read("file:1")) === "preserved",
        "saved payload remains recoverable",
      );
      await restored.close();
    });
  test("IndexedDB does not adopt unmarked unknown metadata", async (name, open) => {
    const storage = await open();
    await storage.persist(batch(1));
    await storage.close();
    await change(name, "metadata", "format");
    await change(name, "metadata", INDEXEDDB_WORKSPACE_OWNER_KEY);
    await change(name, "metadata", "foreign-layout", "untouched");
    await rejects(open(), "metadata layout");
    if (filesystemWorkerURL !== undefined)
      await runtimeInvalidStorageCase(name, "indexeddb", filesystemWorkerURL);
    await raw(name, async (db) => {
      assert(
        (await request(db.transaction("metadata").objectStore("metadata").get("format"))) ===
          undefined,
        "unknown layout is not stamped",
      );
      assert(
        (await request(
          db.transaction("metadata").objectStore("metadata").get("foreign-layout"),
        )) === "untouched",
        "unknown metadata is preserved",
      );
    });
  });
  // Backend-suite consumers need not serve a Waffle runtime worker. Its URL opts in to runtime probes.
  if (filesystemWorkerURL !== undefined) {
    test("runtime VFS selection preserves existing IndexedDB workspaces", (name, open) =>
      runtimeVfsCase(name, "indexeddb", filesystemWorkerURL, open));
    test("runtime VFS selection reports incompatible formats without resetting data", (name) =>
      runtimeInvalidFormatCase(name, filesystemWorkerURL));
    test("runtime VFS selection reports incompatible schemas without changing their stores", (name) =>
      runtimeInvalidSchemaCase(name, filesystemWorkerURL));
    test("runtime startup milestones cross the actual filesystem worker boundary", (name) =>
      runtimeStartupCase(name, "indexeddb", filesystemWorkerURL));
    test("deleteWorkspace lets an old-format IndexedDB workspace start fresh", (name) =>
      startFreshCase(name, "indexeddb", filesystemWorkerURL, ageIndexedDbStore));
    test("memory startup milestones exclude storage stages across the actual filesystem worker boundary", (name) =>
      runtimeStartupCase(name, false, filesystemWorkerURL));
  }
  if (filesystemWorkerURL !== undefined && gatedWorkerURL !== undefined) {
    test("pending IndexedDB constructor failure restores the native Worker", async (name) => {
      const NativeWorker = globalThis.Worker;
      const owner = createRuntime({
        workers: { fs: new URL(filesystemWorkerURL, location.href) },
        filesystem: {
          name,
          mode: "memory",
        },
      });
      try {
        await rejects(
          pendingRuntimeOpenCase(name, "takeover", filesystemWorkerURL, gatedWorkerURL),
          "live page runtime",
        );
        assert(
          globalThis.Worker === NativeWorker,
          "constructor failure must restore the Worker override",
        );
      } finally {
        await owner.dispose();
      }
    });
  }
  for (const whenBusy of ["takeover", "wait"] as const) {
    test(`pending IndexedDB ${whenBusy} open cancels before a late success`, async (name) => {
      const gate = gatedIndexedDB(indexedDB);
      const controller = new AbortController();
      let lockRequests = 0;
      const pending = IndexedDBStorage.open(name, {
        indexedDB: gate.factory,
        whenBusy,
        signal: controller.signal,
        locks: {
          query: () => navigator.locks.query(),
          request(...args) {
            if (args[0] === `bun-wasm:filesystem:indexeddb:${name}`) lockRequests++;
            return navigator.locks.request(...args);
          },
        },
      }).catch((error) => error);
      try {
        await gate.ready;
        controller.abort();
        const outcome = await promptly(pending);
        assert(
          outcome instanceof DOMException && outcome.name === "AbortError",
          "pending open must reject with its abort reason",
        );
        gate.release();
        assert(gate.closed === 1, "late open success must close its database");
        assert(
          lockRequests === 0,
          "cancelled open must never request ownership or publish storage",
        );
        const restarted = await IndexedDBStorage.open(name, { whenBusy });
        await restarted.close();
      } finally {
        gate.release();
        const result = await pending;
        if (result instanceof IndexedDBStorage) await result.close();
      }
    });
    if (filesystemWorkerURL !== undefined && gatedWorkerURL !== undefined) {
      test(`runtime pending IndexedDB ${whenBusy} open cancels and restarts`, (name) =>
        pendingRuntimeOpenCase(name, whenBusy, filesystemWorkerURL, gatedWorkerURL));
    }
  }
  test("IndexedDB whenBusy wait queues ownership without takeover", async (name) => {
    const owner = await IndexedDBStorage.open(name);
    const controller = new AbortController();
    let waiting: Promise<IndexedDBStorage> | undefined;
    try {
      await owner.persist(batch(1, "durable marker"));
      await owner.flush();
      let reportWaiting!: () => void;
      const reported = new Promise<void>((resolve) => {
        reportWaiting = resolve;
      });
      waiting = IndexedDBStorage.open(name, {
        whenBusy: "wait",
        signal: controller.signal,
        onWaiting: reportWaiting,
      });
      await reported;
      await owner.close();
      const next = await waiting;
      assert(
        (await next.load())?.generation === 1,
        "IndexedDB waiter did not recover the saved generation",
      );
      assert(
        new TextDecoder().decode(await next.read("file:1")) === "durable marker",
        "IndexedDB waiter did not recover saved bytes",
      );
    } finally {
      controller.abort();
      await owner.close();
      await waiting?.then(
        (storage) => storage.close(),
        () => {},
      );
    }
  });

  test("IndexedDB waiters close on versionchange instead of blocking database deletion", async (name) => {
    let releaseOwner!: () => void, reportOwner!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseOwner = resolve;
    });
    const acquired = new Promise<void>((resolve) => {
      reportOwner = resolve;
    });
    const lockName = `bun-wasm:filesystem:indexeddb:${name}`;
    // Hold ownership independently of an IDB connection, so versionchange cannot
    // release it and accidentally turn this queued-waiter case into a grant race.
    const owner = navigator.locks.request(lockName, { mode: "exclusive" }, async () => {
      reportOwner();
      await held;
    });
    const controller = new AbortController();
    let result: Promise<{ storage?: IndexedDBStorage; error?: unknown }> | undefined;
    try {
      await acquired;
      let reportWaiting!: () => void;
      const reported = new Promise<void>((resolve) => {
        reportWaiting = resolve;
      });
      let ownershipLost = false;
      result = IndexedDBStorage.open(name, {
        whenBusy: "wait",
        signal: controller.signal,
        onWaiting: reportWaiting,
        onOwnershipLost() {
          ownershipLost = true;
        },
      }).then(
        (storage) => ({ storage }),
        (error) => ({ error }),
      );
      await reported;
      const before = await navigator.locks.query();
      assert(
        before.pending?.filter((lock) => lock.name === lockName).length === 1,
        "deletion test must hold the waiter in the queue",
      );
      await request(indexedDB.deleteDatabase(name));
      const outcome = await result;
      assert(
        outcome.storage === undefined && String(outcome.error).includes("database changed"),
        "waiting connection did not reject versionchange",
      );
      assert(!ownershipLost, "database deletion was misreported as a takeover");
      const snapshot = await navigator.locks.query();
      assert(
        !snapshot.pending?.some((lock) => lock.name === lockName),
        "versionchange left an abandoned lock request",
      );
    } finally {
      controller.abort();
      releaseOwner();
      await owner;
      await result?.then((outcome) => outcome.storage?.close());
    }
  });

  test("epoch fencing rejects a stale writer before payload, journal and compaction writes", async (name) => {
    // No loss notification simulates a frozen tab waking while its hash was pending.
    const locks = {
      query: () => Promise.resolve(undefined),
      async request<T>(_name: string, _options: unknown, callback: (lock: unknown) => Promise<T>) {
        return callback({});
      },
    };
    for (const compactEvery of [1, 128]) {
      const database = `${name}-${compactEvery}`;
      await allocation?.allocate({ kind: "indexeddb", name: database });
      const stale = await IndexedDBStorage.open(database, { locks, compactEvery });
      await stale.persist(batch(1));
      const original = crypto.subtle.digest.bind(crypto.subtle);
      let entered!: () => void, resume!: () => void;
      const hashing = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const held = new Promise<void>((resolve) => {
        resume = resolve;
      });
      crypto.subtle.digest = async (...args) => {
        entered();
        await held;
        return original(...args);
      };
      const obsolete = batch(2, "stale");
      obsolete.upserts[1]!.data = "stale-only";
      obsolete.data = new Map([["stale-only", bytes("stale")]]);
      const pending = stale.persist(obsolete);
      const rejected = rejects(pending, "opened in another tab");
      let newest: IndexedDBStorage | undefined;
      try {
        await hashing;
        crypto.subtle.digest = original;
        newest = await IndexedDBStorage.open(database, { locks, compactEvery });
        assert((await newest.load())?.generation === 1, "takeover reloads acknowledged state");
        await newest.persist(batch(2, "newest"));
        resume();
        await rejected;
        await raw(database, async (db) => {
          const tx = db.transaction(["data", "metadata", "journal"], "readonly");
          const payload = (await request(tx.objectStore("data").get(["file:2", 0]))).bytes;
          assert(new TextDecoder().decode(payload) === "newest", "latest payload remains durable");
          assert(
            (await request(tx.objectStore("data").get("stale-only"))) === undefined,
            "stale payload never commits",
          );
        });
        assert(
          (await newest.load())?.generation === 2,
          "stale compaction cannot replace latest snapshot",
        );
        await rejects(stale.persist(batch(3)), "opened in another tab");
      } finally {
        crypto.subtle.digest = original;
        resume();
        await stale.close();
        await newest?.close();
        await request(indexedDB.deleteDatabase(database));
      }
    }
  });

  test("epoch fencing stops queued persistence when the lock is stolen", async (name) => {
    let losses = 0;
    const stale = await IndexedDBStorage.open(name, {
      onOwnershipLost() {
        losses++;
      },
    });
    await stale.persist(batch(1));
    const original = crypto.subtle.digest.bind(crypto.subtle);
    let entered!: () => void, resume!: () => void;
    const hashing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    crypto.subtle.digest = async (...args) => {
      entered();
      await held;
      return original(...args);
    };
    const pending = rejects(stale.persist(batch(2)), "opened in another tab");
    const queued = rejects(stale.persist(batch(3)), "opened in another tab");
    let newest: IndexedDBStorage | undefined;
    try {
      await hashing;
      crypto.subtle.digest = original;
      newest = await IndexedDBStorage.open(name);
      assert(losses === 1, "lock loss is reported without waiting for queued writes");
      assert((await newest.load())?.generation === 1, "new holder loads only acknowledged state");
      await newest.persist(batch(2, "new owner"));
      resume();
      await Promise.all([pending, queued]);
      assert(
        new TextDecoder().decode(await newest.read("file:2")) === "new owner",
        "queued old writes never replace new data",
      );
    } finally {
      crypto.subtle.digest = original;
      resume();
      await stale.close();
      await newest?.close();
    }
  });

  test("epoch fencing serializes concurrent takeovers and stops displaced queues", async (name) => {
    const first = await IndexedDBStorage.open(name);
    await first.persist(batch(1));
    const opened = await Promise.allSettled(
      Array.from({ length: 4 }, () => IndexedDBStorage.open(name)),
    );
    const owners = opened.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    let writers = 0;
    try {
      for (const result of opened)
        if (result.status === "rejected") {
          assert(
            String(result.reason).includes(
              "This workspace was opened in another tab. Reload to continue here.",
            ),
            "startup takeover reports the complete ownership message",
          );
        }
      await rejects(first.persist(batch(2)), "opened in another tab");
      for (const owner of owners) {
        try {
          await owner.persist(batch(2));
          writers++;
        } catch (error) {
          assert(String(error).includes("opened in another tab"), String(error));
        }
      }
      assert(writers === 1, `exactly one concurrent contender writes, got ${writers}`);
    } finally {
      await first.close();
      await Promise.all(owners.map((owner) => owner.close()));
    }
  });

  test("incremental journal without full metadata rewrites", async (name, open) => {
    const storage = await open();
    await storage.persist(batch(1));
    await storage.persist({ ...batch(2), upserts: [batch(2).upserts[1]!] });
    await raw(name, async (db) => {
      const tx = db.transaction(["metadata", "journal"], "readonly");
      const [snapshots, journal] = await Promise.all([
        request(tx.objectStore("metadata").get(0)),
        request(tx.objectStore("journal").get(2)),
      ]);
      assert(
        snapshots.json.includes('"generation":1'),
        "ordinary save must not rewrite base snapshot",
      );
      assert(JSON.parse(journal.json).upserts.length === 1, "only changed inode is journaled");
    });
    await storage.close();
    const reopened = await open();
    assert(
      (await reopened.load())?.nodes.find((node) => node.ino === 2)?.data === "file:2",
      "journal replay restores changed inode",
    );
  });

  test("corrupt journal recovers previous generation, never an empty tree", async (name, open) => {
    const storage = await open();
    await storage.persist(batch(1));
    await storage.persist(batch(2));
    await storage.close();
    await change(name, "journal", 2, { json: "corrupt", checksum: "wrong" });
    const reopened = await open();
    assert((await reopened.load())?.generation === 1, "bad journal must fall back to intact base");
    assert(
      new TextDecoder().decode(await reopened.read("file:1")) === "v1",
      "previous data retained",
    );
    await reopened.persist(batch(3));
    await reopened.close();
    assert(
      (await (await open()).load())?.generation === 3,
      "recovery can append a new valid chain",
    );
  });

  test(
    "generation reuse cannot resurrect abandoned journal successors",
    async (name, open) => {
      const original = await open();
      for (let n = 1; n <= 3; n++) await original.persist(batch(n));
      await original.close();
      await change(name, "journal", 2, { json: "corrupt middle journal", checksum: "wrong" });
      const recovered = await open();
      assert(
        (await recovered.load())?.generation === 1,
        "broken chain must recover generation one",
      );
      const replacement = batch(2, "new recovery edit");
      replacement.upserts[1]!.data = "recovered:2";
      replacement.data = new Map([["recovered:2", bytes("new recovery edit")]]);
      await recovered.persist(replacement);
      await recovered.close();
      const reopened = await open();
      const index = await reopened.load();
      assert(
        index?.generation === 2,
        "abandoned journal three must not reconnect to reused generation two",
      );
      assert(
        index.nodes.find((node) => node.ino === 2)?.data === "recovered:2",
        "new recovered edit must remain current",
      );
      assert(
        new TextDecoder().decode(await reopened.read("recovered:2")) === "new recovery edit",
        "recovered edit bytes survive",
      );
      await raw(name, async (db) => {
        assert(
          (await request(db.transaction("journal").objectStore("journal").get(3))) === undefined,
          "abandoned successor must be discarded",
        );
      });
    },
    128,
  );

  test("IndexedDB reopen reads every payload manifest in one transaction", async (_name, open) => {
    const files = 300;
    const storage = await open();
    await storage.persist(wideBatch(1, files));
    await storage.close();
    const cold = await open();
    const result = Object.getOwnPropertyDescriptor(IDBRequest.prototype, "result")!;
    let resultReads = 0;
    Object.defineProperty(IDBRequest.prototype, "result", {
      ...result,
      get(this: IDBRequest) {
        resultReads++;
        return result.get!.call(this);
      },
    });
    const reopen = await countTransactions(() => cold.load()).finally(() =>
      Object.defineProperty(IDBRequest.prototype, "result", result),
    );
    assert(reopen.result?.nodes.length === files + 1, "every file survives reopen");
    assert(reopen.count === 1, `reopen used ${reopen.count} transactions for ${files} payloads`);
    // WebKit rebuilds a request's whole result array on every read of `result`.
    assert(resultReads < files, `reopen read IDBRequest.result ${resultReads} times`);
    for (const index of [0, 150, files - 1])
      assert(
        new TextDecoder().decode(await cold.read(`wide:1:${index}`)) === `file ${index}`,
        "payload bytes survive reopen",
      );
    await cold.close();
  });

  test("IndexedDB cold reads take one transaction and verify every chunk", async (name, open) => {
    const size = 3 * CHUNK_SIZE + 100;
    const content = Uint8Array.from({ length: size }, (_, index) => index % 251);
    const saved = batch(1);
    saved.upserts[1]!.size = size;
    saved.data = new Map([["file:1", content]]);
    const storage = await open();
    await storage.persist(saved);
    await storage.close();
    const cold = await open();
    await cold.load();
    const full = await countTransactions(() => cold.read("file:1"));
    assert(full.count === 1, `a full read used ${full.count} transactions`);
    assert(
      full.result.length === size && full.result.every((byte, index) => byte === index % 251),
      "full read bytes match",
    );
    const part = await countTransactions(() =>
      cold.readRange("file:1", { offset: 10, length: 2 * CHUNK_SIZE }),
    );
    assert(part.count === 1, `a range read used ${part.count} transactions`);
    assert(
      part.result.length === 2 * CHUNK_SIZE &&
        part.result.every((byte, index) => byte === (index + 10) % 251),
      "range bytes match",
    );
    await cold.close();
    // Damage a chunk that a range covers whole, keeping its stored checksum.
    let middle: { bytes: Uint8Array; checksum: string } | undefined;
    await raw(name, async (db) => {
      middle = await request(db.transaction("data").objectStore("data").get(["file:1", 1]));
    });
    middle!.bytes[7] = middle!.bytes[7]! ^ 1;
    await change(name, "data", ["file:1", 1], middle);
    const damaged = await open();
    await damaged.load();
    await rejects(
      damaged.readRange("file:1", { offset: 0, length: 3 * CHUNK_SIZE }),
      "Invalid filesystem payload chunks",
    );
    await rejects(damaged.read("file:1"), "Invalid filesystem payload chunks");
    const edge = await damaged.readRange("file:1", { offset: 5, length: 100 });
    assert(
      edge.every((byte, index) => byte === (index + 5) % 251),
      "an undamaged chunk still reads",
    );
    await damaged.close();
  });

  test("IndexedDB cold reads of empty ranges and large files stay bounded", async (_name, open) => {
    const chunks = 40;
    const size = chunks * CHUNK_SIZE + 10;
    const storage = await open();
    await storage.persist(chunkedBatch(size));
    await storage.close();
    const cold = await open();
    await cold.load();
    const empty = await observeChunkGets(() =>
      Promise.all([
        cold.readRange("file:1", { offset: 17, length: 0 }),
        cold.readRange("file:1", { offset: size, length: 1 }),
        cold.readRange("file:1", { offset: size + 5 * CHUNK_SIZE, length: 1 }),
      ]),
    );
    assert(
      empty.result.every((bytes) => bytes.length === 0),
      "empty ranges return no bytes",
    );
    assert(empty.gets === 0, `empty ranges requested ${empty.gets} chunks`);
    const whole = await observeChunkGets(() => cold.read("file:1"));
    assert(
      whole.result.length === size && whole.result.every((byte, index) => byte === index % 251),
      "large read bytes match",
    );
    assert(whole.gets === chunks + 1, `large read requested ${whole.gets} chunks`);
    assert(
      whole.inFlight < chunks / 2,
      `large read kept ${whole.inFlight} of ${chunks + 1} chunk requests in flight`,
    );
    await cold.close();
  });

  test("IndexedDB cold reads stop checksums on takeover and settle before close", async (name) => {
    const chunks = 40;
    const stale = await IndexedDBStorage.open(name);
    await stale.persist(chunkedBatch(chunks * CHUNK_SIZE));
    const original = crypto.subtle.digest.bind(crypto.subtle);
    const entered = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    let digests = 0;
    crypto.subtle.digest = async (...args) => {
      if (++digests === 1) {
        entered.resolve();
        await held.promise;
      }
      return original(...args);
    };
    const reading = stale.read("file:1").then(
      () => undefined,
      (error: unknown) => error,
    );
    let newest: IndexedDBStorage | undefined;
    try {
      await entered.promise;
      newest = await IndexedDBStorage.open(name);
      held.resolve();
      const outcome = await reading;
      assert(
        String(outcome).includes("opened in another tab"),
        `stale read got ${String(outcome)}`,
      );
      assert(digests < chunks, `the displaced read still hashed ${digests} of ${chunks} chunks`);
    } finally {
      crypto.subtle.digest = original;
      held.resolve();
      await reading;
      await stale.close();
    }
    const settled = await settledBeforeClose(newest!, () =>
      newest!.readRange("file:1", { offset: 0, length: 0 }),
    );
    assert(settled, "close released the connection before a returned read settled");
  });

  test("IndexedDB cold reads check the caller once more before returning bytes", async (_name, open) => {
    const storage = await open();
    await storage.persist(chunkedBatch(3 * CHUNK_SIZE));
    await storage.close();
    const cold = await open();
    await cold.load();
    const controller = new AbortController();
    const reason = new Error("cancelled after the last checksum");
    const original = crypto.subtle.digest.bind(crypto.subtle);
    let digests = 0;
    crypto.subtle.digest = async (...args) => {
      const digest = await original(...args);
      digests++;
      return digest;
    };
    // The first caller check after every chunk was hashed schedules the cancellation, so it
    // lands before the read resumes from its verifier.
    const signal = controller.signal;
    signal.throwIfAborted = function (this: AbortSignal) {
      if (digests === 3) queueMicrotask(() => controller.abort(reason));
      return AbortSignal.prototype.throwIfAborted.call(this);
    };
    try {
      const outcome = await cold
        .readRange("file:1", { offset: 0, length: 3 * CHUNK_SIZE, signal })
        .then(
          (bytes) => bytes,
          (error: unknown) => error,
        );
      assert(
        outcome === reason,
        outcome instanceof Uint8Array
          ? `a read cancelled after its checksums returned ${outcome.length} bytes`
          : `a read cancelled after its checksums rejected with ${String(outcome)}`,
      );
    } finally {
      crypto.subtle.digest = original;
      await cold.close();
    }
  });

  test("IndexedDB cold reads abort their transaction when setup throws", async (_name, open) => {
    const storage = await open();
    await storage.persist(chunkedBatch(CHUNK_SIZE));
    await storage.close();
    const cold = await open();
    await cold.load();
    const failure = new Error("injected setup failure");
    const get = IDBObjectStore.prototype.get;
    const transaction = IDBDatabase.prototype.transaction;
    const outcomes: string[] = [];
    IDBObjectStore.prototype.get = function (key: IDBValidKey | IDBKeyRange) {
      if (this.name === "data" && typeof key === "string") throw failure;
      return get.call(this, key);
    };
    IDBDatabase.prototype.transaction = function (
      this: IDBDatabase,
      ...args: Parameters<IDBDatabase["transaction"]>
    ) {
      const tx = transaction.apply(this, args);
      tx.addEventListener("complete", () => outcomes.push("complete"));
      tx.addEventListener("abort", () => outcomes.push("abort"));
      return tx;
    } as IDBDatabase["transaction"];
    const controller = new AbortController();
    let listeners = 0;
    const signal = controller.signal;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
      listeners++;
      add(...args);
    }) as AbortSignal["addEventListener"];
    signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
      listeners--;
      remove(...args);
    }) as AbortSignal["removeEventListener"];
    try {
      const outcome = await cold.readRange("file:1", { offset: 0, length: 1, signal }).then(
        () => undefined,
        (error: unknown) => error,
      );
      assert(outcome === failure, `setup failure surfaced as ${String(outcome)}`);
    } finally {
      IDBObjectStore.prototype.get = get;
      IDBDatabase.prototype.transaction = transaction;
    }
    await cold.close();
    assert(
      outcomes.length === 1 && outcomes[0] === "abort",
      `the failed read's transaction ended with ${JSON.stringify(outcomes)}`,
    );
    assert(listeners === 0, `${listeners} abort listeners left on the caller's signal`);
  });

  test("IndexedDB payload sizes follow commits, recovery bases and journals", async (_name, open) => {
    const storage = await open();
    const retain = (key: string, size: number) => storage.retainPayload(key, size).release();
    await storage.persist(batch(1, "one"));
    retain("file:1", 3);
    await rejects(
      Promise.resolve().then(() => retain("file:1", 4)),
      "size mismatch",
    );
    for (let generation = 2; generation <= 4; generation++)
      await storage.persist(batch(generation, "x".repeat(generation)));
    // Replaced in the tree, file:3 is still named by a recovery base or a kept journal.
    retain("file:3", 3);
    retain("file:4", 4);
    for (let generation = 5; generation <= 8; generation++)
      await storage.persist(batch(generation, "x".repeat(generation)));
    await rejects(
      Promise.resolve().then(() => retain("file:1", 3)),
      "Missing",
    );
    retain("file:8", 8);
    await storage.close();
    const reopened = await open();
    await reopened.load();
    reopened.retainPayload("file:8", 8).release();
    await rejects(
      Promise.resolve().then(() => reopened.retainPayload("file:8", 7)),
      "size mismatch",
    );
    await reopened.close();
  });

  test("IndexedDB reopen rejects binary data keys without loading their values", async (name, open) => {
    const storage = await open();
    await storage.persist(batch(1));
    await storage.close();
    const binary = new Uint8Array([1, 2, 3]).buffer;
    await change(name, "data", binary, new Uint8Array(8 * 1024 * 1024));
    const reopened = await open();
    const loaded = await bulkBytesDuring(() => reopened.load());
    await reopened.close();
    assert(
      String(loaded.failure).includes("Invalid"),
      `binary key must stay fatal, got ${String(loaded.failure)}`,
    );
    assert(loaded.bytes === 0, `reopen loaded ${loaded.bytes} bytes under invalid keys`);
    await raw(name, async (db) => {
      const kept = await request(db.transaction("data").objectStore("data").getKey(binary));
      assert(kept !== undefined, "fatal reopen keeps the invalid record");
    });
  });

  test("IndexedDB pin validation does not hydrate cold payloads", async (_name, open) => {
    const storage = await open();
    await storage.persist(batch(1));
    const originalGet = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (key: IDBValidKey | IDBKeyRange) {
      if (this.name === "data" && key === "file:1")
        throw new Error("pin validation must not hydrate cold payload bytes");
      return originalGet.call(this, key);
    };
    try {
      for (let n = 2; n <= 5; n++) await storage.persist({ ...batch(n), retainedData: ["file:1"] });
    } finally {
      IDBObjectStore.prototype.get = originalGet;
    }
    assert(
      new TextDecoder().decode(await storage.read("file:1")) === "v1",
      "cold detached descriptor payload must stay pinned",
    );
    for (let n = 6; n <= 7; n++) await storage.persist(batch(n));
    await rejects(storage.read("file:1"), "Missing");
  });

  test("both corrupt base snapshots reject instead of erasing existing storage", async (name, open) => {
    const storage = await open();
    for (let n = 1; n <= 3; n++) await storage.persist(batch(n));
    await storage.close();
    await change(name, "metadata", 0, { json: "bad", checksum: "bad" });
    await change(name, "metadata", 1, { json: "bad", checksum: "bad" });
    const reopened = await open();
    await rejects(reopened.load(), "corrupt");
    await rejects(reopened.persist(batch(4)), "corrupt");
    await reopened.close();
    if (filesystemWorkerURL !== undefined)
      await runtimeInvalidStorageCase(name, "indexeddb", filesystemWorkerURL);
  });

  test("compaction keeps both snapshots and collects only unreachable old data", async (_name, open) => {
    const storage = await open();
    for (let n = 1; n <= 5; n++) await storage.persist(batch(n));
    assert(
      new TextDecoder().decode(await storage.read("file:3")) === "v3",
      "previous compacted snapshot data survives",
    );
    assert(
      new TextDecoder().decode(await storage.read("file:4")) === "v4",
      "retained journal payload survives",
    );
    assert(
      new TextDecoder().decode(await storage.read("file:5")) === "v5",
      "current data survives",
    );
    await rejects(storage.read("file:1"), "Missing");
    await rejects(storage.read("file:2"), "Missing");
  });

  test("missing latest snapshot payload recovers older valid copy", async (name, open) => {
    const storage = await open();
    for (let n = 1; n <= 3; n++) await storage.persist(batch(n));
    await storage.close();
    await change(name, "data", "file:3");
    const reopened = await open();
    assert(
      (await reopened.load())?.generation === 2,
      "invalid payload reference must not win recovery",
    );
  });

  test("strict write transactions abort payload and metadata together", async (name, open) => {
    const storage = await open();
    await storage.persist(batch(1));
    const originalPut = IDBObjectStore.prototype.put;
    const originalTransaction = IDBDatabase.prototype.transaction;
    let strict = false;
    IDBDatabase.prototype.transaction = function (...args: Parameters<IDBDatabase["transaction"]>) {
      if (args[1] === "readwrite") {
        assert(args[2]?.durability === "strict", "durability must be strict");
        strict = true;
      }
      return originalTransaction.apply(this, args);
    };
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      if (this.name === "journal") throw new DOMException("injected quota", "QuotaExceededError");
      return originalPut.call(this, value, key);
    };
    try {
      await rejects(storage.persist(batch(2)), "quota");
    } finally {
      IDBObjectStore.prototype.put = originalPut;
      IDBDatabase.prototype.transaction = originalTransaction;
    }
    assert(strict, "strict transaction observed");
    await storage.close();
    const reopened = await open();
    assert((await reopened.load())?.generation === 1, "abort retains prior commit");
    await rejects(reopened.read("file:2"), "Missing");
    await raw(name, async (db) => {
      assert(
        (await request(db.transaction("metadata").objectStore("metadata").get("active"))) === 1,
        "commit marker must remain old generation",
      );
    });
  });

  test("persist rejects own serializer nodes without corrupting reopen and isolates nested extra fields", async (name, open) => {
    const storage = await open();
    const bad = batch(1);
    Object.assign(bad.upserts[0]!, {
      toJSON() {
        return { ino: 1, kind: "dir", atime: "0", mtime: "0", ctime: "0", size: 0 };
      },
    });
    let rejected = false;
    try {
      await storage.persist(bad);
    } catch (error) {
      rejected = /DataCloneError|clone/i.test(String(error));
    }
    assert(rejected, "own serializer node must reject with clone error");
    await storage.close();
    const clean = await open();
    assert((await clean.load()) === undefined, "reopen after rejected serializer stays empty");

    const nested = { tag: "before" };
    const extraBatch = batch(1);
    Object.assign(extraBatch.upserts[0]!, { extra: nested });
    const saving = clean.persist(extraBatch);
    nested.tag = "after";
    await saving;
    await raw(name, async (db) => {
      const snap = (await request(db.transaction("metadata").objectStore("metadata").get(0))) as {
        json: string;
      };
      assert(snap.json.includes('"before"'), "persisted snapshot kept pre-mutation nested field");
      assert(!snap.json.includes('"after"'), "post-submission nested mutation must not leak");
    });
    await clean.close();
    const reloaded = await open();
    assert((await reloaded.load())?.generation === 1, "reopen succeeds cleanly");
  });

  test("recovery root lookup matches full retention across commit, abort, retry, compaction and journal reopen", async (_name, open) => {
    const storage = await open();
    await storage.persist(batch(1));
    const pin1 = storage.retainPayload("file:1", 2);
    const originalPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      if (this.name === "journal") throw new DOMException("injected abort", "AbortError");
      return originalPut.call(this, value, key);
    };
    try {
      await rejects(storage.persist(batch(2)), "abort");
    } finally {
      IDBObjectStore.prototype.put = originalPut;
    }
    storage.checkPayload("file:1", 2);
    await storage.persist(batch(2));
    await storage.persist({ ...batch(3), retainedData: ["file:1"] });
    pin1.release();
    storage.checkPayload("file:1", 2);
    await storage.persist(batch(4));
    await storage.close();
    const reopened = await open();
    assert((await reopened.load())?.generation === 4, "reopen recovers generation 4");
    assert(
      new TextDecoder().decode(await reopened.read("file:4")) === "v4",
      "latest payload readable",
    );
  });

  test("open with createIfMissing false rejects absent database without creating it", async (name) => {
    const assertAbsent = async (phase: string) => {
      const existing = await existingDatabase(name);
      existing?.close();
      assert(existing === undefined, `${phase}: database must remain absent`);
      if (typeof indexedDB.databases === "function") {
        const names = (await indexedDB.databases()).map((entry) => entry.name);
        assert(!names.includes(name), `${phase}: indexedDB.databases() must not list ${name}`);
      }
    };
    await assertAbsent("initial");
    let openError: unknown;
    try {
      await IndexedDBStorage.open(name, { createIfMissing: false });
    } catch (error) {
      openError = error;
    }
    assert(
      openError instanceof IndexedDBStorageMissingError &&
        openError.name === "IndexedDBStorageMissingError",
      `expected IndexedDBStorageMissingError from open, got ${String(openError)}`,
    );
    await assertAbsent("after open");

    let committedError: unknown;
    try {
      await IndexedDBStorage.openCommitted(name, { createIfMissing: false });
    } catch (error) {
      committedError = error;
    }
    assert(
      committedError instanceof IndexedDBStorageMissingError,
      `expected IndexedDBStorageMissingError from openCommitted, got ${String(committedError)}`,
    );
    await assertAbsent("after openCommitted");
    assert(
      (await deleteWorkspace({ mode: "fast", name })) === "missing",
      "maintenance lock must already be released after missing rejection",
    );
  });

  test("open with createIfMissing false opens existing workspace for writes and respects busy locks", async (name, open) => {
    const initial = await open();
    await initial.persist(batch(1));
    await initial.close();

    const writable = await IndexedDBStorage.open(name, { createIfMissing: false });
    try {
      assert((await writable.load())?.generation === 1, "existing generation 1 loaded");
      let busyError: unknown;
      try {
        await IndexedDBStorage.open(name, { createIfMissing: false, whenBusy: "ifAvailable" });
      } catch (error) {
        busyError = error;
      }
      assert(
        busyError instanceof IndexedDBStorageBusyError,
        `expected IndexedDBStorageBusyError while writer holds lock, got ${String(busyError)}`,
      );
      await writable.persist(batch(2));
    } finally {
      await writable.close();
    }

    const reopened = await IndexedDBStorage.open(name, { createIfMissing: false });
    try {
      assert((await reopened.load())?.generation === 2, "persisted generation 2 recovered");
    } finally {
      await reopened.close();
    }

    const committedName = `${name}-committed`;
    await allocation?.allocate({ kind: "indexeddb", name: committedName });
    try {
      const seeded = await IndexedDBStorage.openCommitted(committedName);
      await seeded.close();
      const committed = await IndexedDBStorage.openCommitted(committedName, {
        createIfMissing: false,
      });
      try {
        assert(
          (await committed.recoverCommitted()).index === undefined,
          "existing committed database opens cleanly",
        );
      } finally {
        await committed.close();
      }
    } finally {
      await request(indexedDB.deleteDatabase(committedName));
    }
  });

  test("delete-vs-open race with createIfMissing false never recreates an absent database", async (name, open) => {
    const seed = await open();
    await seed.persist(batch(1));
    await seed.close();

    const idle = await openIdleWorkspace({ mode: "fast", name });
    assert(
      typeof idle !== "string" && idle.status === "open",
      `expected idle handle, got ${String(idle)}`,
    );
    const waiting = Promise.withResolvers<void>();
    const queuedOpen = IndexedDBStorage.open(name, {
      createIfMissing: false,
      onWaiting: () => waiting.resolve(),
    });
    await waiting.promise;
    const evicted = await idle.evict();
    if (typeof evicted === "object") await evicted.settled;
    let queuedError: unknown;
    try {
      const storage = await queuedOpen;
      await storage.close();
    } catch (error) {
      queuedError = error;
    }
    assert(
      queuedError instanceof IndexedDBStorageMissingError,
      `queued existing-only open after idle.evict() must throw IndexedDBStorageMissingError, got ${String(queuedError)}`,
    );
    const afterIdleDelete = await existingDatabase(name);
    afterIdleDelete?.close();
    assert(afterIdleDelete === undefined, "idle.evict() race must not recreate database");

    for (let round = 0; round < 10; round++) {
      const target = `${name}-race-${round}`;
      await allocation?.allocate({ kind: "indexeddb", name: target });
      const writer = await IndexedDBStorage.open(target, { compactEvery: 2 });
      await writer.persist(batch(1));
      await writer.close();
      const [deleteOutcome, openOutcome] = await Promise.allSettled([
        deleteWorkspace({ mode: "fast", name: target }),
        IndexedDBStorage.open(target, { createIfMissing: false }),
      ]);
      assert(deleteOutcome.status === "fulfilled", `round ${round}: deleteWorkspace must fulfill`);
      const deletion =
        typeof deleteOutcome.value === "object"
          ? await deleteOutcome.value.settled
          : deleteOutcome.value;
      if (deletion === "deleted") {
        assert(
          openOutcome.status === "rejected" &&
            openOutcome.reason instanceof IndexedDBStorageMissingError,
          `round ${round}: open after delete must reject with IndexedDBStorageMissingError`,
        );
        const probe = await existingDatabase(target);
        probe?.close();
        assert(probe === undefined, `round ${round}: deleted database must never be recreated`);
        continue;
      }
      assert(deletion === "busy", `round ${round}: unexpected delete outcome ${deletion}`);
      assert(openOutcome.status === "fulfilled", `round ${round}: winning open must fulfill`);
      try {
        assert(
          (await openOutcome.value.load())?.generation === 1,
          `round ${round}: winning open reads existing workspace`,
        );
      } finally {
        await openOutcome.value.close();
      }
      const cleanup = await deleteWorkspace({ mode: "fast", name: target });
      const cleaned = typeof cleanup === "object" ? await cleanup.settled : cleanup;
      assert(cleaned === "deleted", `round ${round}: cleanup delete returned ${cleaned}`);
    }
  });

  test("K10 IndexedDB v1 migration, fencing, blocked probe, and read-only inspection", async (name) => {
    // Seed a real browser version-1 IndexedDB (waffle-indexeddb-chunks-v2) with lone surrogates and legacy publication.
    const payload = bytes("legacy-browser-bytes");
    const prepared = await preparePayload(payload);
    const legacySnapshot = await encodeRecord({
      version: 1,
      generation: 2,
      root: 1,
      publication: {
        kind: "settled-publication-v1",
        cut: { history: "old-browser-history", generation: 2 },
        sessionSerial: 1,
        limits: workspacePublication.limits,
        receipts: [],
        changes: [],
        contentVersions: [],
      },
      nodes: [
        {
          ino: 1,
          kind: "dir",
          ...storedTimes(5),
          mode: 0o700,
          size: 0,
          children: [
            ["bad\ud800", 2],
            ["\ufffd", 3],
            ["sym", 4],
          ],
        },
        { ino: 2, kind: "file", ...storedTimes(6), mode: 0o600, size: payload.length, data: "p:1" },
        { ino: 3, kind: "file", ...storedTimes(7), mode: 0o600, size: 0 },
        { ino: 4, kind: "symlink", ...storedTimes(8), mode: 0o600, size: 3, target: "\udc80" },
      ],
    });
    const seededDb = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore("metadata");
        db.createObjectStore("journal");
        db.createObjectStore("data");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = seededDb.transaction(["metadata", "data"], "readwrite", {
          durability: "strict",
        });
        tx.objectStore("metadata").put(LEGACY_INDEXEDDB_CHUNKS_V2_FORMAT, "format");
        tx.objectStore("metadata").put(legacySnapshot, 0);
        tx.objectStore("metadata").put(2, "active");
        tx.objectStore("metadata").put(5, "epoch");
        tx.objectStore("metadata").put(5, "lastExclusiveEpoch");
        tx.objectStore("data").put(prepared.manifest, "p:1");
        for (const [index, chunk] of prepared.chunks.entries()) {
          tx.objectStore("data").put(chunk, ["p:1", index]);
        }
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      seededDb.close();
    }

    // Unversioned epoch probe must refuse authorization on v1 legacy storage.
    const beforeProbe = await readIndexedDBEpochMetadata(name);
    assert(beforeProbe === undefined, "epoch probe must return undefined on v1 legacy database");

    // Read-only idle inspection projects legacy names without upgrading version 1 -> 2.
    const roDb = await existingDatabase(name);
    assert(roDb !== undefined && roDb.version === 1, "existing database starts at version 1");
    const ro = IndexedDBStorage.readOnlyConnection(roDb, async () => {});
    try {
      const inspected = await ro.storage.load();
      assert(
        inspected?.publication === undefined,
        "read-only projection strips legacy publication",
      );
      assert(
        inspected?.nodes.find((node) => node.ino === 4)?.target === "\udced\udcb2\udc80",
        "read-only projection maps lone surrogate target via WTF-8",
      );
      assert(
        new TextDecoder().decode(await ro.storage.read("p:1")) === "legacy-browser-bytes",
        "read-only inspection reads legacy chunked payload",
      );
    } finally {
      await ro.storage.close();
    }
    const stillV1 = await existingDatabase(name);
    assert(stillV1 !== undefined && stillV1.version === 1, "read-only inspection did not upgrade");
    stillV1.close();

    // Parked unleased v1 connection blocks v2 upgrade with bounded refusal; closing allows retry to migrate.
    const parked = await request(indexedDB.open(name, 1));
    parked.onversionchange = () => {
      /* Deliberately ignore versionchange to simulate an unleased legacy probe. */
    };
    const debts: Promise<void>[] = [];
    try {
      await rejects(
        IndexedDBStorage.open(name, {
          retainOpeningDebt: (debt) => debts.push(debt),
        }),
        "blocked",
      );
    } finally {
      parked.close();
    }
    await Promise.all(debts);

    // Retry migrates atomically to version 2 + waffle-indexeddb-chunks-v3.
    const migrated = await IndexedDBStorage.open(name);
    try {
      const loaded = await migrated.load();
      assert(loaded?.generation === 2, "migrated generation preserved");
      assert(loaded?.publication === undefined, "migrated publication stripped");
      const root = loaded?.nodes.find((node) => node.ino === 1);
      assert(
        root?.children?.some(([entry]) => entry === projectLegacyPath("bad\ud800")),
        "migrated lone surrogate filename projected",
      );
      assert(
        root?.children?.some(([entry]) => entry === "\ufffd"),
        "literal U+FFFD preserved",
      );
      assert(
        loaded?.nodes.find((node) => node.ino === 4)?.target === "\udced\udcb2\udc80",
        "migrated symlink target projected",
      );
      assert(
        new TextDecoder().decode(await migrated.read("p:1")) === "legacy-browser-bytes",
        "migrated payload preserved",
      );

      // Old v1 open is now natively fenced with VersionError.
      const v1Error = await new Promise<DOMException | null>((resolve) => {
        const req = indexedDB.open(name, 1);
        req.onerror = () => resolve(req.error);
        req.onsuccess = () => {
          req.result.close();
          resolve(null);
        };
      });
      assert(v1Error?.name === "VersionError", `expected VersionError, got ${String(v1Error)}`);

      // Unversioned epoch probe now succeeds on completed v2/chunks-v3 storage.
      const afterProbe = await readIndexedDBEpochMetadata(name);
      assert(afterProbe?.epoch === 6, `expected epoch 6, got ${JSON.stringify(afterProbe)}`);
    } finally {
      await migrated.close();
    }
  });

  test("K10 missing-probe legacy v1 writer race and pre-decode recovery bounds", (name) =>
    k10MissingProbeRaceAndBoundsCase(name));

  return cases;
}

async function seedLegacyV1WriterDatabase(name: string): Promise<IDBDatabase> {
  const payload = await preparePayload(new TextEncoder().encode("raced-legacy-v1"));
  const snapshot = await encodeRecord({
    version: 1,
    generation: 1,
    root: 1,
    nodes: [
      { ino: 1, kind: "dir", size: 0, ...storedTimes(10), children: [["race\ud800", 2]] },
      { ino: 2, kind: "file", size: 15, ...storedTimes(11), data: "p:race" },
    ],
  });
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("metadata");
      req.result.createObjectStore("journal");
      req.result.createObjectStore("data");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["metadata", "data"], "readwrite");
    const meta = tx.objectStore("metadata");
    meta.put(LEGACY_INDEXEDDB_CHUNKS_V2_FORMAT, "format");
    meta.put(1, "epoch");
    meta.put(1, "active");
    meta.put(snapshot, 0);
    const data = tx.objectStore("data");
    data.put(payload.manifest, "p:race");
    payload.chunks.forEach((chunk, index) => data.put(chunk, ["p:race", index]));
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  return db;
}

async function seedOversizedIdbStore(
  name: string,
  version: number,
  format: string,
  oversizedJson: string,
  includeCommit: boolean,
): Promise<void> {
  const commit = includeCommit
    ? await encodeCommit(initialEnvelope(1), RAW_BYTES_NAMESPACE_METADATA_POLICY)
    : undefined;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(name, version);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("metadata");
      req.result.createObjectStore("journal");
      req.result.createObjectStore("data");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(["metadata"], "readwrite");
      const meta = tx.objectStore("metadata");
      meta.put(format, "format");
      meta.put(1, "epoch");
      meta.put(1, "active");
      meta.put({ json: oversizedJson, checksum: "0".repeat(64) }, 0);
      if (commit) meta.put(commit, "commit");
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function observeOversizedJsonParses(
  minLength: number,
  run: () => Promise<void>,
): Promise<number> {
  const nativeParse = JSON.parse;
  let oversized = 0;
  JSON.parse = function (text: string, reviver?: Parameters<typeof JSON.parse>[1]) {
    if (typeof text === "string" && text.length >= minLength) oversized++;
    return nativeParse.call(this, text, reviver);
  };
  try {
    await run();
    return oversized;
  } finally {
    JSON.parse = nativeParse;
  }
}

function makeK10SymlinkBatch(generation: number, count: number, target: string): PersistenceBatch {
  const children: [string, number][] = [];
  const upserts: PersistedNode[] = [];
  for (let i = 0; i < count; i++) {
    const ino = i + 2;
    children.push([`k-${ino}`, ino]);
    upserts.push({
      ino,
      kind: "symlink",
      size: target.length,
      ...storedTimes(generation + 10),
      target,
    });
  }
  upserts.unshift({ ino: 1, kind: "dir", size: 0, ...storedTimes(generation + 10), children });
  return { generation, root: 1, upserts, removes: [], data: new Map() };
}

async function k10SustainedBrowserDurability(baseName: string): Promise<void> {
  const ordName = `${baseName}-sustained-ord`;
  const stagedName = `${baseName}-sustained-staged`;
  const target = projectLegacyPath("\ud800".repeat(300));
  const hugeTarget = projectLegacyPath("\ud800".repeat(1200));
  try {
    // 1. Sustained ordinary IndexedDB checkpoints (compactEvery=128) crossing the 24 MiB journal
    // window rotate automatically by bytes and reopen at exact generation 14.
    const ord = await IndexedDBStorage.open(ordName, { compactEvery: 128 });
    try {
      for (let gen = 1; gen <= 14; gen++) {
        await ord.persist(makeK10SymlinkBatch(gen, 750, target));
      }
      await ord.flush();
      // Over-bound complete snapshot (~27 MiB > 24 MiB) rejects with ENOSPC before touching disk.
      let capError: unknown;
      try {
        await ord.persist(makeK10SymlinkBatch(15, 2700, hugeTarget));
      } catch (error) {
        capError = error;
      }
      assert(
        (capError as { code?: unknown })?.code === "ENOSPC",
        `over-bound IndexedDB write must reject with ENOSPC, got ${String(capError)}`,
      );
    } finally {
      await ord.close();
    }
    // Inject an oversized corrupt newest journal -> fallback recovers gen 14 with 0 oversized parses.
    const oversizedChars = RAW_BYTES_NAMESPACE_METADATA_POLICY.recoveryRecordBytes / 2 + 64;
    const rawDb = await request(indexedDB.open(ordName));
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = rawDb.transaction(["journal"], "readwrite");
        tx.objectStore("journal").put(
          { json: "z".repeat(oversizedChars), checksum: "0".repeat(64) },
          15,
        );
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      rawDb.close();
    }
    const fallbackParses = await observeOversizedJsonParses(oversizedChars, async () => {
      const reopened = await IndexedDBStorage.open(ordName, { compactEvery: 128 });
      try {
        const loaded = await reopened.load();
        assert(
          loaded?.generation === 14,
          `sustained IndexedDB reopen expected gen 14, got ${loaded?.generation}`,
        );
      } finally {
        await reopened.close();
      }
    });
    assert(
      fallbackParses === 0,
      `oversized journal must skip before JSON.parse (${fallbackParses})`,
    );

    // 2. Sustained staged IndexedDB checkpoints (compactEvery=128) crossing the 9 MiB staged window
    // rotate automatically by bytes and reopen at the exact latest committed head (gen 14).
    const staged = await IndexedDBStorage.openCommitted(stagedName, { compactEvery: 128 });
    try {
      const driver = await StagedCommitDriver.open(staged);
      for (let seq = 1; seq <= 14; seq++) {
        const next = makeK10SymlinkBatch(seq, 400, target);
        const outcome = await driver.submit({
          key: operationKey(1n, BigInt(seq)),
          request: { digest: seq.toString(16).padStart(64, "0"), length: 0 },
          charge: {
            inputBytes: 0,
            payloadBytes: 0,
            metadataBytes: measurePersistedBatchWireBytes(next) + 4096,
            publicationBytes: 0,
          },
          async prepare() {
            return {
              batch: next,
              cut: { history: "h-browser-sustained", generation: seq },
              result: { kind: "value", value: seq },
              retained: [],
              orphans: [],
              publish() {},
              release() {},
            };
          },
        });
        assert(outcome.kind === "committed", `staged commit ${seq} committed`);
      }
    } finally {
      await staged.close();
    }
    const reopenedStaged = await IndexedDBStorage.openCommitted(stagedName, { compactEvery: 128 });
    try {
      const recovery = await reopenedStaged.recoverCommitted();
      assert(
        recovery.index?.generation === 14 && recovery.envelope.head.generation === 14,
        `sustained staged reopen expected gen 14, got ${recovery.index?.generation}`,
      );
    } finally {
      await reopenedStaged.close();
    }
  } finally {
    await request(indexedDB.deleteDatabase(ordName)).catch(() => {});
    await request(indexedDB.deleteDatabase(stagedName)).catch(() => {});
  }
}

async function k10MissingProbeRaceAndBoundsCase(name: string): Promise<void> {
  // Part 1: Legacy v1 writer appears right after the initial missing unversioned probe.
  let versionChanges = 0;
  let injected = false;
  let v1Lease: Awaited<ReturnType<typeof maintenanceLock>> | undefined;
  let v1Db: IDBDatabase | undefined;
  const v1Started = Promise.withResolvers<void>();
  const maintenanceLockName = `bun-wasm:filesystem:indexeddb-maintenance:${name}`;
  const racingLocks: StorageLockManager = {
    query: () => navigator.locks.query(),
    async request(lockName, options, callback) {
      if (lockName === maintenanceLockName && options.mode === "exclusive" && !injected) {
        injected = true;
        v1Lease = await maintenanceLock(navigator.locks, name, "shared");
        v1Db = await seedLegacyV1WriterDatabase(name);
        v1Db.onversionchange = () => {
          versionChanges++;
        };
        v1Started.resolve();
      }
      return navigator.locks.request(lockName, options, callback);
    },
  };

  const waitOpen = IndexedDBStorage.open(name, {
    locks: racingLocks,
    whenBusy: "wait",
  });
  await v1Started.promise;
  // While the legacy v1 writer is alive, an ifAvailable opener refuses without sending versionchange.
  let busyError: unknown;
  try {
    await IndexedDBStorage.open(name, { whenBusy: "ifAvailable" });
  } catch (error) {
    busyError = error;
  }
  assert(
    busyError instanceof IndexedDBStorageBusyError,
    `expected busy error while legacy v1 writer active, got ${String(busyError)}`,
  );
  assert(versionChanges === 0, `legacy v1 writer must never get versionchange (${versionChanges})`);

  // Release the legacy v1 writer; waitOpen rechecks under exclusive maintenance and migrates cleanly.
  v1Db?.close();
  if (v1Lease && v1Lease !== "busy") await v1Lease.release();
  const migrated = await waitOpen;
  try {
    const loaded = await migrated.load();
    const root = loaded?.nodes.find((node) => node.ino === 1);
    assert(
      root?.children?.some(([entry]) => entry === projectLegacyPath("race\ud800")),
      "raced legacy v1 writer file must survive and project cleanly",
    );
    assert(
      new TextDecoder().decode(await migrated.read("p:race")) === "raced-legacy-v1",
      "raced legacy v1 writer payload must survive",
    );
    assert(versionChanges === 0, "legacy v1 writer received zero versionchange events");
  } finally {
    await migrated.close();
  }

  // Part 2: Format-aware pre-decode recovery metadata bounds reject BEFORE JSON.parse.
  const legacyOversizedName = `${name}-legacy-oversized`;
  const stagedOversizedName = `${name}-staged-oversized`;
  try {
    const legacyChars = LEGACY_NAMESPACE_METADATA_POLICY.recoveryRecordBytes / 2 + 16;
    await seedOversizedIdbStore(
      legacyOversizedName,
      1,
      LEGACY_INDEXEDDB_CHUNKS_V2_FORMAT,
      "x".repeat(legacyChars),
      false,
    );
    let legacyError: unknown;
    const legacyParses = await observeOversizedJsonParses(legacyChars, async () => {
      try {
        const opened = await IndexedDBStorage.open(legacyOversizedName);
        await opened.close();
      } catch (error) {
        legacyError = error;
      }
    });
    assert(
      legacyError instanceof VfsError && legacyError.code === "INVALID_VFS_FORMAT",
      `oversized legacy IndexedDB base must fail format check, got ${String(legacyError)}`,
    );
    assert(
      legacyParses === 0,
      `oversized legacy IndexedDB base must reject before JSON.parse (${legacyParses})`,
    );

    const stagedChars = RAW_BYTES_NAMESPACE_METADATA_POLICY.stagingMetadataBytes / 2 + 16;
    await seedOversizedIdbStore(
      stagedOversizedName,
      2,
      STAGED_FORMAT,
      "y".repeat(stagedChars),
      true,
    );
    let stagedError: unknown;
    const stagedParses = await observeOversizedJsonParses(stagedChars, async () => {
      try {
        const opened = await IndexedDBStorage.openCommitted(stagedOversizedName);
        await opened.close();
      } catch (error) {
        stagedError = error;
      }
    });
    assert(
      stagedError instanceof VfsError && stagedError.code === "INVALID_VFS_FORMAT",
      `oversized staged IndexedDB base must fail format check, got ${String(stagedError)}`,
    );
    assert(
      stagedParses === 0,
      `oversized staged IndexedDB base must reject before JSON.parse (${stagedParses})`,
    );
  } finally {
    await request(indexedDB.deleteDatabase(legacyOversizedName)).catch(() => {});
    await request(indexedDB.deleteDatabase(stagedOversizedName)).catch(() => {});
  }

  // Part 3: Sustained ordinary & staged checkpoints rotate by bytes and preserve writer/reader parity.
  await k10SustainedBrowserDurability(name);
}

/** Pass the consumer-owned worker URL to include runtime startup probes. Omit it for backend-only tests. */
export function storageTests(
  filesystemWorkerURL?: string | URL,
  gatedWorkerURL?: string | URL,
  allocation?: StorageAllocationHooks,
): BrowserStorageTest[] {
  return storageContractCases()
    .concat(
      indexedDBCases(filesystemWorkerURL, gatedWorkerURL, allocation),
      idleWorkspaceCases(filesystemWorkerURL, allocation),
      idleWorkspaceAdminCases(allocation),
      storageReleaseCases(allocation),
      checkpointFailureCases(),
    )
    .map(({ label, run, compactEvery = 2 }) => ({
      label,
      async run() {
        const name = allocation?.name() ?? `bun-wasm-storage-test-${crypto.randomUUID()}`;
        await allocation?.allocate({ kind: "indexeddb", name });
        const opened: IndexedDBStorage[] = [];
        const open = async () => {
          const backend = await IndexedDBStorage.open(name, { compactEvery });
          opened.push(backend);
          return backend;
        };
        await withStorageCleanup(
          () => run(name, open),
          async () => {
            for (const backend of opened) await backend.close().catch(() => {});
            await request(indexedDB.deleteDatabase(name));
          },
        );
      },
    }));
}

/** @public Exposed by the package testing/storage-browser export for external browser runners. */
export async function runStorageTests(filter?: string): Promise<string[]> {
  const passed: string[] = [];
  for (const test of storageTests())
    if (!filter || test.label.includes(filter)) {
      await test.run();
      passed.push(test.label);
    }
  return passed;
}
