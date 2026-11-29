import {
  withUncontendedMaintenance,
  settleStorageFixture,
} from "./fixtures/storage-maintenance.js";
import { describe, expect, test } from "bun:test";
import {
  decodeSnapshot,
  encodeSnapshot,
  PayloadRetentions,
  snapshotBatch,
  validatePersistedIndex,
  type PersistedIndex,
  type PersistenceBatch,
} from "../fs/storage";
import { IndexedDBStorage, recoverIndex, type StorageLockManager } from "../fs/indexeddb";
import { INDEXEDDB_FORMAT } from "../fs/vfs-format";
import { storedTimes } from "../testing/fixtures/file-times";

const index = (): PersistedIndex => ({
  version: 1,
  generation: 1,
  root: 1,
  nodes: [
    { ino: 1, kind: "dir", ...storedTimes(0), size: 0, children: [["hello", 2]] },
    { ino: 2, kind: "file", ...storedTimes(1), size: 2, data: "2:1" },
  ],
});

describe("durable metadata", () => {
  test("round trips checksummed metadata and rejects a changed copy", async () => {
    const value = index();
    const snapshot = await encodeSnapshot(value);
    expect(await decodeSnapshot(snapshot)).toEqual(value);
    expect(
      await decodeSnapshot({
        ...snapshot,
        json: snapshot.json.replace('"generation":1', '"generation":2'),
      }),
    ).toBeUndefined();
    expect(await decodeSnapshot({ json: "{}", checksum: snapshot.checksum })).toBeUndefined();
    expect(await decodeSnapshot(undefined)).toBeUndefined();
  });

  test("rejects unsupported versions, dangling children, missing payload keys, and duplicate names", () => {
    expect(() => validatePersistedIndex({ ...index(), version: 2 })).toThrow();
    const dangling = index();
    dangling.nodes[0]!.children![0]![1] = 99;
    expect(() => validatePersistedIndex(dangling)).toThrow();
    const missing = index();
    delete missing.nodes[1]!.data;
    expect(() => validatePersistedIndex(missing)).toThrow();
    const duplicate = index();
    duplicate.nodes[0]!.children!.push(["hello", 2]);
    expect(() => validatePersistedIndex(duplicate)).toThrow();
  });

  test("rejects directory cycles, unreachable nodes, and non-finite metadata", () => {
    const cycle = index();
    cycle.nodes[0]!.children!.push(["cycle", 1]);
    expect(() => validatePersistedIndex(cycle)).toThrow();
    const unreachable = index();
    unreachable.nodes.push({ ino: 3, kind: "file", ...storedTimes(0), size: 0 });
    expect(() => validatePersistedIndex(unreachable)).toThrow();
    for (const time of ["1.5", "-1", "01", "18446744073709551616", "", "1e3"]) {
      const invalid = index();
      invalid.nodes[1]!.ctime = time;
      expect(() => validatePersistedIndex(invalid)).toThrow();
    }
    const numeric = index() as unknown as { nodes: Record<string, unknown>[] };
    numeric.nodes[1]!.mtime = 1;
    expect(() => validatePersistedIndex(numeric)).toThrow();
    const largest = index();
    largest.nodes[1]!.atime = "18446744073709551615";
    expect(() => validatePersistedIndex(largest)).not.toThrow();
  });

  test("allows hard-linked files and payload-free empty files", async () => {
    const value = index();
    value.nodes[0]!.children!.push(["hardlink", 2], ["empty", 3]);
    value.nodes.push({ ino: 3, kind: "file", ...storedTimes(0), size: 0 });
    expect(await decodeSnapshot(await encodeSnapshot(value))).toEqual(value);
  });

  test("snapshotBatch isolates caller mutations across upserts, children, identity, removes and bytes", () => {
    const payload = new Uint8Array([1, 2, 3]);
    const batch: PersistenceBatch = {
      generation: 2,
      root: 1,
      upserts: [
        {
          ino: 1,
          kind: "dir",
          identity: {
            format: "waffle-file-identity-v1",
            workspace: "ws",
            id: "1",
            version: "1",
          },
          ...storedTimes(1),
          size: 0,
          children: [["a", 2]],
        },
        { ino: 2, kind: "file", ...storedTimes(1), size: 3, data: "k1" },
      ],
      removes: [9],
      retainedData: ["pin"],
      data: new Map([["k1", payload]]),
    };
    const copy = snapshotBatch(batch);
    batch.upserts[0]!.children![0]![0] = "mutated";
    (batch.upserts[0]!.identity as { id: string }).id = "999";
    batch.removes.push(10);
    batch.retainedData!.push("extra");
    payload[0] = 99;
    expect(copy.upserts[0]!.children).toEqual([["a", 2]]);
    expect(copy.upserts[0]!.identity!.id).toBe("1");
    expect(copy.removes).toEqual([9]);
    expect(copy.retainedData).toEqual(["pin"]);
    expect(Array.from(copy.data.get("k1")!)).toEqual([1, 2, 3]);
  });

  test("snapshotBatch rejects non-cloneable own serializers and isolates nested extra properties", () => {
    const serializerNode = {
      ino: 1,
      kind: "dir" as const,
      ...storedTimes(1),
      size: 0,
      children: [] as [string, number][],
      toJSON: () => ({ ino: 1, kind: "dir", ...storedTimes(1), size: 0 }),
    };
    expect(() =>
      snapshotBatch({
        generation: 1,
        root: 1,
        upserts: [serializerNode],
        removes: [],
        data: new Map(),
      }),
    ).toThrow(/DataCloneError|could not be cloned|clone/i);

    const nested = { tag: "before" };
    const extraNode = {
      ino: 1,
      kind: "dir" as const,
      ...storedTimes(1),
      size: 0,
      children: [] as [string, number][],
      extra: nested,
    };
    const copy = snapshotBatch({
      generation: 1,
      root: 1,
      upserts: [extraNode as PersistenceBatch["upserts"][number]],
      removes: [],
      data: new Map(),
    });
    nested.tag = "after";
    expect((copy.upserts[0] as unknown as { extra: { tag: string } }).extra.tag).toBe("before");
  });

  test("PayloadRetentions.recovery accepts any lookup object without copying root sets", () => {
    const retentions = new PayloadRetentions();
    const handle = retentions.retain("k1", 10);
    handle.release();
    expect(retentions.resources().readerStorageDebt).toBe(10);
    retentions.recovery({ has: (key) => key === "k1" });
    expect(retentions.resources().readerStorageDebt).toBe(0);
    expect(retentions.resources().readerStorageBytes).toBe(0);
  });
});

describe("journal recovery", () => {
  const journal = (generation: number, previous: number) => ({
    version: 1 as const,
    generation,
    previous,
    root: 1,
    upserts: [
      {
        ino: 2,
        kind: "file" as const,
        ...storedTimes(generation),
        size: 2,
        data: `2:${generation}`,
      },
    ],
    removes: [] as number[],
  });

  test("selects the newest valid branch, not the first old branch", () => {
    // Recovery may append a new branch after rejecting a damaged journal. If an old
    // branch becomes readable again, it must not hide the newer committed generation.
    const journals = new Map([
      [2, journal(2, 1)],
      [3, journal(3, 1)],
      [4, journal(4, 3)],
    ]);
    const recovered = recoverIndex(
      [index(), undefined],
      journals,
      new Set(["2:1", "2:2", "2:3", "2:4"]),
    );
    expect(recovered?.generation).toBe(4);
    expect(recovered?.nodes.find((node) => node.ino === 2)?.data).toBe("2:4");
  });

  test("does not revalidate unchanged inodes for every journal entry", () => {
    let reads = 0;
    const base = index();
    base.nodes[0]!.children!.push(["unchanged", 3]);
    base.nodes.push({
      ino: 3,
      get kind() {
        reads++;
        return "file" as const;
      },
      ...storedTimes(0),
      size: 0,
    });
    const journals = new Map(Array.from({ length: 127 }, (_, i) => [i + 2, journal(i + 2, i + 1)]));
    const keys = new Set(Array.from({ length: 128 }, (_, i) => `2:${i + 1}`));
    expect(recoverIndex([base], journals, keys)?.generation).toBe(128);
    expect(reads).toBeLessThan(10);
  });

  test("falls back when the newest chain has a missing link or invalid graph", () => {
    const invalid = { ...journal(4, 2), root: 999, upserts: [], removes: [1, 2] };
    const journals = new Map([
      [2, journal(2, 1)],
      [3, journal(3, 99)],
      [4, invalid],
    ]);
    expect(
      recoverIndex([index(), undefined], journals, new Set(["2:1", "2:2", "2:3"]))?.generation,
    ).toBe(2);
  });
});

describe("single-writer acquisition", () => {
  test("does not request a writer lock when opening the database fails", async () => {
    let held = false;
    const locks: StorageLockManager = withUncontendedMaintenance({
      query: () => Promise.resolve(undefined),
      async request(_name, _options, callback) {
        held = true;
        try {
          return await callback({});
        } finally {
          held = false;
        }
      },
    });
    const factory = {
      open() {
        throw new Error("open failed");
      },
    } as unknown as IDBFactory;
    await expect(IndexedDBStorage.open("failed", { indexedDB: factory, locks })).rejects.toThrow(
      "open failed",
    );
    expect(held).toBe(false);
  });
});

for (const whenBusy of ["takeover", "wait"] as const) {
  test(`IndexedDB ${whenBusy} aborts a hanging open and closes a late success without acquiring ownership`, async () => {
    const controller = new AbortController();
    let opening!: IDBOpenDBRequest;
    let closed = 0,
      locksRequested = 0;
    const database = {
      close() {
        closed++;
      },
    } as unknown as IDBDatabase;
    const factory = {
      open() {
        return (opening = { result: database } as IDBOpenDBRequest);
      },
    } as unknown as IDBFactory;
    const locks: StorageLockManager = withUncontendedMaintenance({
      query: () => Promise.resolve(undefined),
      async request() {
        locksRequested++;
        throw new Error("late open requested ownership");
      },
    });
    const aborted = new DOMException("test cancellation", "AbortError");
    const result = IndexedDBStorage.open("hanging", {
      indexedDB: factory,
      locks,
      signal: controller.signal,
      whenBusy,
    }).catch((error) => error);
    await settleStorageFixture();
    await settleStorageFixture();
    controller.abort(aborted);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        result,
        new Promise((resolve) => {
          timeout = setTimeout(() => resolve("still pending"), 250);
        }),
      ]);
      expect(outcome).toBe(aborted);
      expect(locksRequested).toBe(0);
    } finally {
      clearTimeout(timeout);
      await settleStorageFixture();
      opening.onsuccess!(new Event("success"));
      expect(closed).toBe(1);
      await result;
    }
    expect(closed).toBe(1);
    expect(locksRequested).toBe(0);
  });
}

function formatReadonlyTransaction(): IDBTransaction {
  const tx: Record<string, unknown> = {
    oncomplete: null,
    onabort: null,
    abort() {},
    objectStore: () => ({
      get() {
        const req: Record<string, unknown> = {
          result: INDEXEDDB_FORMAT,
          onsuccess: null,
          onerror: null,
        };
        queueMicrotask(() => {
          (req.onsuccess as (() => void) | null)?.();
          (tx.oncomplete as (() => void) | null)?.();
        });
        return req;
      },
    }),
  };
  return tx as unknown as IDBTransaction;
}

for (const whenBusy of ["takeover", "wait"] as const)
  for (const abortAt of ["allocation", "epoch-resolved", "publication"] as const) {
    test(`IndexedDB ${whenBusy} cancellation at ${abortAt} never publishes acquired storage`, async () => {
      const controller = new AbortController();
      const aborted = new DOMException("cancel granted startup", "AbortError");
      const opening = {} as IDBOpenDBRequest;
      let requested!: () => void;
      const allocating = new Promise<void>((resolve) => {
        requested = resolve;
      });
      let closeCount = 0,
        abortCount = 0,
        lockHeld = false;
      let acknowledgeAbort!: () => void;
      const transaction = {
        objectStore: () => ({}),
        abort() {
          abortCount++;
          acknowledgeAbort = () => transaction.onabort!(new Event("abort"));
        },
        onabort: null as IDBTransaction["onabort"],
        oncomplete: null as IDBTransaction["oncomplete"],
      } as unknown as IDBTransaction;
      // Epoch data is irrelevant: hold completion, not the ownership protocol.
      const get = {} as IDBRequest;
      transaction.objectStore = (() => ({
        get: () => {
          requested();
          return get;
        },
        put() {},
      })) as unknown as IDBTransaction["objectStore"];
      const database = {
        version: 2,
        objectStoreNames: {
          length: 3,
          contains: (name: string) => ["metadata", "journal", "data"].includes(name),
        },
        close() {
          closeCount++;
        },
        transaction: (_stores: string | string[], mode?: IDBTransactionMode) =>
          mode === "readonly" ? formatReadonlyTransaction() : transaction,
      } as unknown as IDBDatabase;
      const factory = { open: () => opening } as unknown as IDBFactory;
      const locks: StorageLockManager = withUncontendedMaintenance({
        query: () => Promise.resolve(undefined),
        async request(_name, _options, callback) {
          lockHeld = true;
          try {
            return await callback({});
          } finally {
            lockHeld = false;
          }
        },
      });
      let physicalDebt: Promise<void> | undefined;
      let debtSettled = false;
      const pending = IndexedDBStorage.open("granted", {
        retainOpeningDebt(debt) {
          physicalDebt = debt;
          void debt.then(() => {
            debtSettled = true;
          });
        },
        indexedDB: factory,
        locks,
        whenBusy,
        signal: controller.signal,
        onStartupStage(stage) {
          if (stage !== "filesystem-epoch-resolved") return;
          if (abortAt === "epoch-resolved") controller.abort(aborted);
          if (abortAt === "publication") queueMicrotask(() => controller.abort(aborted));
        },
      }).catch((error) => error);
      Object.defineProperty(opening, "result", { value: database });
      await settleStorageFixture();
      opening.onsuccess!(new Event("success"));
      await allocating;
      if (abortAt === "allocation") {
        await settleStorageFixture();
        await settleStorageFixture();
        controller.abort(aborted);
        expect(abortCount).toBe(1);
        expect(lockHeld).toBe(true);
        expect(closeCount).toBe(0);
        expect(debtSettled).toBe(false);
        acknowledgeAbort();
      } else transaction.oncomplete!(new Event("complete"));
      const result = await pending;
      // Always release a pre-fix owner, so this regression is safe as a negative control.
      if (result instanceof IndexedDBStorage) await result.close();
      expect(result).toBe(aborted);
      await physicalDebt;
      expect(debtSettled).toBe(true);
      expect(closeCount).toBe(1);
      expect(lockHeld).toBe(false);
    });
  }

test("IndexedDB publishes its close attempt before synchronous versionchange reentry", async () => {
  const failure = new Error("original reentrant close failure");
  const requested = Promise.withResolvers<void>();
  const claim = Promise.withResolvers<never>();
  let originalDebt: Promise<void> | undefined;
  let closed = 0;
  const change = () =>
    database.onversionchange!(
      Object.assign(new Event("versionchange"), { oldVersion: 1, newVersion: 2 }),
    );
  const database = {
    version: 2,
    objectStoreNames: { length: 3, contains: () => true },
    onversionchange: null,
    transaction: () => formatReadonlyTransaction(),
    close() {
      closed++;
      if (closed === 1) change();
      throw failure;
    },
  } as unknown as IDBDatabase;
  const opening = { result: database } as IDBOpenDBRequest;
  const locks: StorageLockManager = withUncontendedMaintenance({
    query: () => Promise.resolve(undefined),
    request(_name, options) {
      if ("signal" in options)
        options.signal?.addEventListener("abort", () => claim.reject(options.signal?.reason), {
          once: true,
        });
      requested.resolve();
      return claim.promise;
    },
  });
  const result = IndexedDBStorage.open("reentrant-close", {
    indexedDB: { open: () => opening } as unknown as IDBFactory,
    locks,
    whenBusy: "wait",
    retainOpeningDebt(debt) {
      originalDebt = debt;
    },
  }).catch((error: unknown) => error);
  await settleStorageFixture();
  opening.onsuccess!(new Event("success"));
  await requested.promise;
  const failed = originalDebt!.catch((error: unknown) => error);
  change();
  expect(closed).toBe(1);
  expect(await result).toBe(failure);
  expect(await failed).toBe(failure);
  change();
  await expect(originalDebt!).rejects.toBe(failure);
  expect(closed).toBe(1);
});

test("IndexedDB retains the original debt before native request and preserves a late close failure", async () => {
  const controller = new AbortController();
  const failure = new Error("original physical close failure");
  let originalDebt: Promise<void> | undefined;
  let closed = 0;
  const opening = {
    result: {
      close() {
        closed++;
        throw failure;
      },
    },
  } as unknown as IDBOpenDBRequest;
  const factory = {
    open() {
      expect(originalDebt).toBeInstanceOf(Promise);
      return opening;
    },
  } as unknown as IDBFactory;
  const result = IndexedDBStorage.open("late-close-failure", {
    indexedDB: factory,
    locks: withUncontendedMaintenance({
      query: () => Promise.resolve(undefined),
      async request() {
        throw new Error("claim must not start");
      },
    }),
    signal: controller.signal,
    whenBusy: "wait",
    retainOpeningDebt(debt) {
      originalDebt = debt;
    },
  }).catch((error: unknown) => error);
  const aborted = new DOMException("cancel physical request", "AbortError");
  await settleStorageFixture();
  controller.abort(aborted);
  expect(await result).toBe(aborted);
  const failed = originalDebt!.catch((error: unknown) => error);
  await settleStorageFixture();
  opening.onsuccess!(new Event("success"));
  expect(await failed).toBe(failure);
  await expect(originalDebt!).rejects.toBe(failure);
  expect(closed).toBe(1);
});

for (const whenBusy of ["wait", "takeover"] as const)
  test(`IndexedDB ${whenBusy} request setup failure joins the original started epoch transaction`, async () => {
    const failure = new Error("synchronous epoch request setup failure");
    const retired = Promise.withResolvers<void>();
    let debt: Promise<void> | undefined;
    let debtSettled = false;
    let closed = 0;
    let aborted = 0;
    let terminal = false;
    const transaction = {
      onabort: null as IDBTransaction["onabort"],
      oncomplete: null as IDBTransaction["oncomplete"],
      abort() {
        aborted++;
      },
      objectStore() {
        return {
          get() {
            throw failure;
          },
        };
      },
    } as unknown as IDBTransaction;
    const database = {
      version: 2,
      objectStoreNames: { length: 3, contains: () => true },
      transaction: (_stores: string | string[], mode?: IDBTransactionMode) =>
        mode === "readonly" ? formatReadonlyTransaction() : transaction,
      close() {
        closed++;
      },
    } as unknown as IDBDatabase;
    const opening = { result: database } as IDBOpenDBRequest;
    const locks: StorageLockManager = withUncontendedMaintenance({
      query: () => Promise.resolve(undefined),
      async request(_name, _options, callback) {
        try {
          return await callback({});
        } finally {
          retired.resolve();
        }
      },
    });
    const result = IndexedDBStorage.open("setup-failure", {
      whenBusy,
      indexedDB: { open: () => opening } as unknown as IDBFactory,
      locks,
      retainOpeningDebt(original) {
        debt = original;
        void original.then(
          () => {
            debtSettled = true;
          },
          () => {
            debtSettled = true;
          },
        );
      },
    }).catch((error: unknown) => error);
    try {
      await settleStorageFixture();
      opening.onsuccess!(new Event("success"));
      await retired.promise;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(debtSettled).toBe(false);
      expect(closed).toBe(0);
      expect(aborted).toBeGreaterThan(0);
      transaction.onabort!(new Event("abort"));
      terminal = true;
      expect(await result).toBe(failure);
      await debt;
      expect(closed).toBe(1);
    } finally {
      if (!terminal) transaction.oncomplete!(new Event("complete"));
      await result;
      await debt;
    }
  });

test("durable sockets cannot acquire hard links or payload data", () => {
  const value: PersistedIndex = {
    version: 1,
    generation: 1,
    root: 1,
    nodes: [
      { ino: 1, kind: "dir", ...storedTimes(0), size: 0, children: [["socket", 2]] },
      { ino: 2, kind: "socket", ...storedTimes(0), mode: 0o600, size: 0 },
    ],
  };
  expect(() => validatePersistedIndex(value)).not.toThrow();
  value.nodes[0]!.children!.push(["hardlink", 2]);
  expect(() => validatePersistedIndex(value)).toThrow();
  value.nodes[0]!.children!.pop();
  value.nodes[1]!.data = "payload";
  expect(() => validatePersistedIndex(value)).toThrow();
});
