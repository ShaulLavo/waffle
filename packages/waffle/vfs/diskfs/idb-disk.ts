import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js";
import { BLOCK_SIZE } from "../types.js";
import type { ExtentDisk, ExtentWriteBatchItem } from "./disk.js";
import {
  BLOCKS_PER_EXTENT,
  CorruptDiskError,
  decodeSuperblockSlot,
  isAllZeroBytes,
  type BlockAddress,
} from "./format.js";
import { acquireWorkspaceLock } from "./workspace-lock.js";
import { workspaceDatabaseName } from "./workspace-database.js";

const STORE_NAME = "disk";
const ADAPTER_SCHEMA_V1 = 1;

interface EpochControlRecord {
  readonly schema: number;
  readonly epoch: number;
}

/** A control-record field for a diagnostic: primitives verbatim, never a value's own code. */
function describeField(value: unknown): string {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return String(value);
  }
  return typeof value === "function" ? "a function" : "an object";
}

/**
 * Validates the stored ownership-epoch control record. Only a record whose every stable field is
 * well formed, whose epoch can still advance, and whose schema is newer than this build is
 * UNSUPPORTED_FORMAT; anything else is CORRUPT_DISK, so damage is never reported as a format the
 * caller may discard.
 */
export function decodeEpochControl(raw: unknown): EpochControlRecord {
  if (!isPlainRecord(raw)) {
    throw new CorruptDiskError("CORRUPT_DISK", "IndexedDB adapter control record is malformed");
  }
  const schema = ownField(raw, "schema");
  const epoch = ownField(raw, "epoch");
  if (!Number.isSafeInteger(schema) || (schema as number) < ADAPTER_SCHEMA_V1) {
    throw new CorruptDiskError(
      "CORRUPT_DISK",
      `Malformed IndexedDB adapter control schema: ${describeField(schema)}`,
    );
  }
  if (!Number.isSafeInteger(epoch) || (epoch as number) < 1) {
    throw new CorruptDiskError(
      "CORRUPT_DISK",
      `Malformed IndexedDB adapter ownership epoch: ${describeField(epoch)}`,
    );
  }
  if ((epoch as number) >= Number.MAX_SAFE_INTEGER) {
    throw new CorruptDiskError("CORRUPT_DISK", "IndexedDB adapter ownership epoch is exhausted");
  }
  if (schema !== ADAPTER_SCHEMA_V1) {
    throw new CorruptDiskError(
      "UNSUPPORTED_FORMAT",
      `Unknown IndexedDB adapter control schema: ${String(schema)}`,
    );
  }
  return { schema, epoch: epoch as number };
}

/** A record IndexedDB stored from an object literal: not an array, class instance or primitive. */
function isPlainRecord(raw: unknown): raw is object {
  if (typeof raw !== "object" || raw === null) return false;
  const prototype: unknown = Object.getPrototypeOf(raw);
  return prototype === Object.prototype || prototype === null;
}

/** `key` only as the record's own property; nothing inherited stands in for a stored field. */
function ownField(record: object, key: keyof EpochControlRecord): unknown {
  return Object.hasOwn(record, key) ? (record as Record<string, unknown>)[key] : undefined;
}

/** The stored control record, or undefined when the key is absent (a new volume). */
interface StoredControl {
  readonly value: unknown;
}

/**
 * The epoch the next owner records over `stored`. Only an absent key starts a new volume; any
 * stored value, `undefined` included, must decode. Every reader of the control record goes
 * through here, so validation and classification stay in one place.
 */
export function nextOwnerEpoch(stored: StoredControl | undefined): number {
  if (!stored) return 1;
  return decodeEpochControl(stored.value).epoch + 1;
}

/** Fence the ownership epoch from the stored control record, or abort the transaction. */
function advanceOwnerEpoch(
  store: IDBObjectStore,
  stored: StoredControl | undefined,
  create: boolean,
  setResult: (epoch: number) => void,
  abortWith: (err: Error) => void,
): void {
  if (!stored && !create) {
    abortWith(new VfsErrnoError(Errno.ENOENT, "IndexedDB workspace does not exist"));
    return;
  }
  let nextEpoch: number;
  try {
    nextEpoch = nextOwnerEpoch(stored);
  } catch (error) {
    abortWith(error as Error);
    return;
  }
  store.put({ schema: ADAPTER_SCHEMA_V1, epoch: nextEpoch } satisfies EpochControlRecord, [
    "ctrl",
    "epoch",
  ]);
  setResult(nextEpoch);
}

/**
 * Copy a stored meta record into a 4 KiB slot buffer. An absent record reads as an empty slot;
 * any other value that is not exactly one CRC-checkable 4 KiB slot reads as an all-ones slot,
 * which never passes the superblock CRC, so a padded or truncated record is never trusted.
 */
export function copyMetaSlot(stored: unknown, into: Uint8Array): void {
  if (stored === undefined) {
    into.fill(0);
    return;
  }
  const bytes = toBytesOrUndefined(stored);
  if (!bytes || bytes.byteLength !== BLOCK_SIZE || isAllZeroBytes(bytes)) {
    into.fill(0xff);
    return;
  }
  into.set(bytes);
}

function abortReason(signal: AbortSignal, fallback: string): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return new VfsErrnoError(Errno.ECANCELED, fallback);
}

function mapOpenError(dbName: string, rejectedMissing: boolean, error: DOMException | null): Error {
  if (rejectedMissing) {
    return new VfsErrnoError(Errno.ENOENT, `IndexedDB workspace "${dbName}" does not exist`);
  }
  return error ?? new VfsErrnoError(Errno.EIO, "IndexedDB open failed");
}

function openDatabase(dbName: string, create: boolean, signal?: AbortSignal): Promise<IDBDatabase> {
  if (signal?.aborted) return Promise.reject(abortReason(signal, "IndexedDB open cancelled"));
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, 1);
    let settled = false;
    let rejectedMissing = false;
    const finish = (error: Error | undefined, db?: IDBDatabase) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(db!);
    };
    const onAbort = () => finish(abortReason(signal!, "IndexedDB open cancelled"));
    req.onupgradeneeded = () => {
      if (settled || !create) {
        rejectedMissing = !settled && !create;
        req.transaction?.abort();
        return;
      }
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
    };
    req.onsuccess = () => {
      if (settled) req.result.close();
      else finish(undefined, req.result);
    };
    req.onerror = () => finish(mapOpenError(dbName, rejectedMissing, req.error));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function mapIdbError(
  err: DOMException | Error | null,
  fallbackErrno: ErrnoCode,
  label: string,
): Error {
  if (err && err.name === "QuotaExceededError") {
    return new VfsErrnoError(Errno.ENOSPC, err.message || "IndexedDB quota exceeded");
  }
  return err ?? new VfsErrnoError(fallbackErrno, label);
}

function toBytesOrUndefined(val: unknown): Uint8Array | undefined {
  if (val instanceof Uint8Array) return val;
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  return undefined;
}

function runTx<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  durability: IDBTransactionDurability | undefined,
  body: (
    store: IDBObjectStore,
    setResult: (value: T) => void,
    abortWith: (err: Error) => void,
  ) => void,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortReason(signal, "IndexedDB tx cancelled"));
  return new Promise<T>((resolve, reject) => {
    const tx = durability
      ? db.transaction(STORE_NAME, mode, { durability })
      : db.transaction(STORE_NAME, mode);
    let result!: T;
    let customError: Error | undefined;
    let settled = false;
    const finish = (error: Error | undefined) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(result);
    };
    const abortWith = (err: Error): void => {
      if (!customError) customError = err;
      try {
        tx.abort();
      } catch {}
    };
    const onAbort = () => {
      const err = abortReason(signal!, "IndexedDB tx cancelled");
      abortWith(err);
      finish(err);
    };
    tx.oncomplete = () => finish(undefined);
    tx.onerror = () =>
      finish(customError ?? mapIdbError(tx.error, Errno.EIO, "IndexedDB tx failed"));
    tx.onabort = () =>
      finish(customError ?? mapIdbError(tx.error, Errno.ESTALE, "IndexedDB tx aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      body(
        tx.objectStore(STORE_NAME),
        (v) => {
          result = v;
        },
        abortWith,
      );
    } catch (err) {
      abortWith(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export interface IdbDiskOpenOptions {
  readonly workspaceId: string;
  readonly dbName?: string;
  readonly create?: boolean;
  readonly readOnly?: boolean;
  /** Test-only bypass for simulating split-brain epoch fencing; forbidden for normal opens. */
  readonly unsafeSkipWebLockForTest?: boolean;
  readonly onBusy?: "error" | "wait";
  /** Cancels open stages (lock wait, IndexedDB open, epoch fence); open rejects with its reason. */
  readonly signal?: AbortSignal;
  /** Adopts a workspace Web Lock already acquired by the caller (released on error or close). */
  readonly heldLockRelease?: () => void;
}

/**
 * IndexedDB ExtentDisk fallback (Spec Section 8):
 * - Single object store ("disk") holding ["block", extent, block], ["meta", slot], and ["ctrl", "epoch"].
 * - Lifetime Web Lock + strict readwrite epoch-increment fence before recovery/allocation.
 * - Every mutating transaction checks the durable epoch synchronously inside IDB callbacks (never
 *   awaiting Promises mid-transaction so WebKit/Firefox/Chromium never auto-commit prematurely).
 * - publishRoot adds root sequence CAS and coalesces its final bounded data batch into one
 *   durability:"strict" transaction.
 */
export class IndexedDbExtentDisk implements ExtentDisk {
  readonly backend = "indexeddb" as const;
  readonly readOnly: boolean;
  readonly dbName: string;
  readonly ownerEpoch: number;

  private readonly db: IDBDatabase;
  private releaseLock: (() => void) | undefined;
  private closed = false;

  private constructor(
    dbName: string,
    db: IDBDatabase,
    ownerEpoch: number,
    readOnly: boolean,
    releaseLock: (() => void) | undefined,
  ) {
    this.dbName = dbName;
    this.db = db;
    this.ownerEpoch = ownerEpoch;
    this.readOnly = readOnly;
    this.releaseLock = releaseLock;
  }

  static async open(options: IdbDiskOpenOptions): Promise<IndexedDbExtentDisk> {
    const readOnly = Boolean(options.readOnly);
    const create = options.create ?? !readOnly;
    if (readOnly && create) {
      throw new VfsErrnoError(
        Errno.EROFS,
        "Cannot open read-only IndexedDB volume with create: true",
      );
    }
    const dbName = options.dbName ?? workspaceDatabaseName(options.workspaceId);
    let releaseLock = options.heldLockRelease;
    if (!releaseLock && !options.unsafeSkipWebLockForTest) {
      releaseLock = await acquireWorkspaceLock(
        options.workspaceId,
        options.onBusy ?? "error",
        options.signal,
      );
    }
    try {
      const db = await openDatabase(dbName, create, options.signal);
      try {
        // Section 8: even read-only sessions execute the adapter's ownership-epoch fence
        // (without changing filesystem data, roots, or lifecycle) and reject unknown control schema.
        const epoch = await fenceOwnerEpoch(db, create, options.signal);
        return new IndexedDbExtentDisk(dbName, db, epoch, readOnly, releaseLock);
      } catch (error) {
        db.close();
        throw error;
      }
    } catch (error) {
      releaseLock?.();
      throw error;
    }
  }

  async provisionExtent(_extent: number): Promise<void> {
    this.assertWritable();
    await this.runFencedWrite(() => {});
  }

  async read(address: BlockAddress, into: Uint8Array): Promise<void> {
    this.assertOpen();
    if (into.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Read buffer must be 4 KiB");
    }
    const val = await runTx<Uint8Array | ArrayBuffer | undefined>(
      this.db,
      "readonly",
      undefined,
      (store, setResult) => {
        const req = store.get(["block", address.extent, address.block]);
        req.onsuccess = () => setResult(req.result as Uint8Array | ArrayBuffer | undefined);
      },
    );
    if (!val) {
      throw new CorruptDiskError(
        "CORRUPT_DISK",
        `Missing IDB block e${address.extent}:${address.block}`,
      );
    }
    const bytes = val instanceof Uint8Array ? val : new Uint8Array(val);
    if (bytes.byteLength !== BLOCK_SIZE) {
      throw new CorruptDiskError("CORRUPT_DISK", `Short IDB block (${bytes.byteLength} B)`);
    }
    into.set(bytes, 0);
  }

  async readBatch(addresses: readonly BlockAddress[]): Promise<readonly Uint8Array[]> {
    this.assertOpen();
    if (addresses.length === 0) return [];
    return runTx<Uint8Array[]>(this.db, "readonly", undefined, (store, setResult, abortWith) => {
      const out: Uint8Array[] = [];
      out.length = addresses.length;
      let remaining = addresses.length;
      for (let i = 0; i < addresses.length; i++) {
        const addr = addresses[i]!;
        const req = store.get(["block", addr.extent, addr.block]);
        req.onsuccess = () => {
          const val = req.result as Uint8Array | ArrayBuffer | undefined;
          if (!val) {
            abortWith(
              new CorruptDiskError(
                "CORRUPT_DISK",
                `Missing IDB block e${addr.extent}:${addr.block}`,
              ),
            );
            return;
          }
          const bytes = val instanceof Uint8Array ? val : new Uint8Array(val);
          if (bytes.byteLength !== BLOCK_SIZE) {
            abortWith(
              new CorruptDiskError("CORRUPT_DISK", `Short IDB block (${bytes.byteLength} B)`),
            );
            return;
          }
          out[i] = bytes;
          if (--remaining === 0) setResult(out);
        };
      }
    });
  }

  async readAhead(
    address: BlockAddress,
    maxBlocks: number,
  ): Promise<readonly { readonly block: number; readonly bytes: Uint8Array }[]> {
    this.assertOpen();
    const endBlock = Math.min(BLOCKS_PER_EXTENT - 1, address.block + Math.max(1, maxBlocks) - 1);
    return runTx<{ readonly block: number; readonly bytes: Uint8Array }[]>(
      this.db,
      "readonly",
      undefined,
      (store, setResult, abortWith) => {
        const range = IDBKeyRange.bound(
          ["block", address.extent, address.block],
          ["block", address.extent, endBlock],
        );
        const keysReq = store.getAllKeys(range);
        const valsReq = store.getAll(range);
        let keys: unknown[] | undefined;
        let vals: unknown[] | undefined;
        const finish = (): void => {
          if (!keys || !vals) return;
          const out: { readonly block: number; readonly bytes: Uint8Array }[] = [];
          let foundFirst = false;
          for (let i = 0; i < keys.length && i < vals.length; i++) {
            const k = keys[i] as [string, number, number];
            const blk = k[2];
            const raw = vals[i];
            const bytes = toBytesOrUndefined(raw);
            if (!bytes || bytes.byteLength !== BLOCK_SIZE) {
              if (blk === address.block) {
                abortWith(
                  new CorruptDiskError("CORRUPT_DISK", `Short IDB block e${address.extent}:${blk}`),
                );
                return;
              }
              continue;
            }
            if (blk === address.block) foundFirst = true;
            out.push({ block: blk, bytes });
          }
          if (!foundFirst) {
            abortWith(
              new CorruptDiskError(
                "CORRUPT_DISK",
                `Missing IDB block e${address.extent}:${address.block}`,
              ),
            );
            return;
          }
          setResult(out);
        };
        keysReq.onsuccess = () => {
          keys = keysReq.result as unknown[];
          finish();
        };
        valsReq.onsuccess = () => {
          vals = valsReq.result as unknown[];
          finish();
        };
      },
    );
  }

  async write(address: BlockAddress, bytes: Uint8Array): Promise<void> {
    await this.writeBatch([{ address, bytes }]);
  }

  async writeBatch(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    this.assertWritable();
    if (items.length === 0) return;
    const copies = items.map((item) => {
      if (item.bytes.byteLength !== BLOCK_SIZE) {
        throw new VfsErrnoError(Errno.EINVAL, "Write block must be 4 KiB");
      }
      return {
        extent: item.address.extent,
        block: item.address.block,
        bytes: new Uint8Array(item.bytes),
      };
    });
    await this.runFencedWrite((store) => {
      for (const item of copies) {
        store.put(item.bytes, ["block", item.extent, item.block]);
      }
    });
  }

  async readMeta(slot: 0 | 1, into: Uint8Array): Promise<void> {
    this.assertOpen();
    if (into.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Meta buffer must be 4 KiB");
    }
    const stored = await runTx<unknown>(this.db, "readonly", undefined, (store, setResult) => {
      const req = store.get(["meta", slot]);
      req.onsuccess = () => setResult(req.result as unknown);
    });
    copyMetaSlot(stored, into);
  }

  async publishRoot(
    expectedSequence: bigint,
    slot: 0 | 1,
    bytes: Uint8Array,
    finalBatch?: readonly ExtentWriteBatchItem[],
  ): Promise<void> {
    this.assertWritable();
    if (bytes.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Superblock slot must be 4 KiB");
    }
    const slotCopy = new Uint8Array(bytes);
    const batchCopies = (finalBatch ?? []).map((item) => {
      if (item.bytes.byteLength !== BLOCK_SIZE) {
        throw new VfsErrnoError(Errno.EINVAL, "Write block must be 4 KiB");
      }
      return {
        extent: item.address.extent,
        block: item.address.block,
        bytes: new Uint8Array(item.bytes),
      };
    });
    await runTx<void>(this.db, "readwrite", "strict", (store, _setResult, abortWith) => {
      const epochReq = store.get(["ctrl", "epoch"]);
      epochReq.onsuccess = () => {
        const ctrl = epochReq.result as EpochControlRecord | undefined;
        if (!ctrl || ctrl.schema !== ADAPTER_SCHEMA_V1 || ctrl.epoch !== this.ownerEpoch) {
          abortWith(new VfsErrnoError(Errno.ESTALE, "IndexedDB ownership epoch fenced"));
          return;
        }
        verifyMetaAndPutRoot(store, expectedSequence, slot, slotCopy, batchCopies, abortWith);
      };
    });
  }

  async truncateExtent(extent: number, blockCount: number): Promise<void> {
    this.assertWritable();
    if (blockCount >= BLOCKS_PER_EXTENT) return;
    await this.runFencedWrite((store) => {
      const range = IDBKeyRange.bound(
        ["block", extent, blockCount],
        ["block", extent, BLOCKS_PER_EXTENT - 1],
      );
      store.delete(range);
    });
  }

  async reclaimExtent(extent: number): Promise<void> {
    this.assertWritable();
    await this.runFencedWrite((store) => {
      const range = IDBKeyRange.bound(
        ["block", extent, 0],
        ["block", extent, BLOCKS_PER_EXTENT - 1],
      );
      store.delete(range);
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
    const rel = this.releaseLock;
    this.releaseLock = undefined;
    rel?.();
  }

  private assertOpen(): void {
    if (this.closed) throw new VfsErrnoError(Errno.EIO, "IndexedDB disk is closed");
  }

  private assertWritable(): void {
    this.assertOpen();
    if (this.readOnly) throw new VfsErrnoError(Errno.EROFS, "IndexedDB disk is read-only");
  }

  private runFencedWrite(fn: (store: IDBObjectStore) => void): Promise<void> {
    return runTx<void>(this.db, "readwrite", "strict", (store, _setResult, abortWith) => {
      const epochReq = store.get(["ctrl", "epoch"]);
      epochReq.onsuccess = () => {
        const ctrl = epochReq.result as EpochControlRecord | undefined;
        if (!ctrl || ctrl.schema !== ADAPTER_SCHEMA_V1 || ctrl.epoch !== this.ownerEpoch) {
          abortWith(new VfsErrnoError(Errno.ESTALE, "IndexedDB ownership epoch fenced"));
          return;
        }
        fn(store);
      };
    });
  }
}

function fenceOwnerEpoch(db: IDBDatabase, create: boolean, signal?: AbortSignal): Promise<number> {
  return runTx<number>(
    db,
    "readwrite",
    "strict",
    (store, setResult, abortWith) => {
      // `getAll` tells an absent key ([]) from a stored `undefined` ([undefined]); `get` cannot.
      const req = store.getAll(["ctrl", "epoch"]);
      req.onsuccess = () => {
        const rows = req.result as unknown[];
        const stored = rows.length > 0 ? { value: rows[0] } : undefined;
        advanceOwnerEpoch(store, stored, create, setResult, abortWith);
      };
    },
    signal,
  );
}

function verifyMetaAndPutRoot(
  store: IDBObjectStore,
  expectedSequence: bigint,
  slot: 0 | 1,
  slotCopy: Uint8Array,
  batchCopies: readonly {
    readonly extent: number;
    readonly block: number;
    readonly bytes: Uint8Array;
  }[],
  abortWith: (err: Error) => void,
): void {
  const m0Req = store.get(["meta", 0]);
  const m1Req = store.get(["meta", 1]);
  let raw0: Uint8Array | undefined;
  let done = 0;
  const finish = (): void => {
    const curMax = maxSlotSequence(raw0, toBytesOrUndefined(m1Req.result));
    if (curMax !== expectedSequence) {
      abortWith(
        new VfsErrnoError(
          Errno.ESTALE,
          `IndexedDB root CAS mismatch: expected ${expectedSequence}, current ${curMax}`,
        ),
      );
      return;
    }
    for (const item of batchCopies) {
      store.put(item.bytes, ["block", item.extent, item.block]);
    }
    store.put(slotCopy, ["meta", slot]);
  };
  m0Req.onsuccess = () => {
    raw0 = toBytesOrUndefined(m0Req.result);
    if (++done === 2) finish();
  };
  m1Req.onsuccess = () => {
    if (++done === 2) finish();
  };
}

function maxSlotSequence(raw0: Uint8Array | undefined, raw1: Uint8Array | undefined): bigint {
  const s0 = raw0 ? decodeSuperblockSlot(raw0) : undefined;
  const s1 = raw1 ? decodeSuperblockSlot(raw1) : undefined;
  if (s0 && s1)
    return s0.commitSequence >= s1.commitSequence ? s0.commitSequence : s1.commitSequence;
  if (s0) return s0.commitSequence;
  if (s1) return s1.commitSequence;
  return 0n;
}
