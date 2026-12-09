import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js";
import { BLOCK_SIZE } from "../types.js";
import {
  VolumeChangedError,
  type ExtentDisk,
  type ExtentWriteBatchItem,
  type SelectVolumeRoot,
  type VolumeHead,
} from "./disk.js";
import {
  BLOCKS_PER_EXTENT,
  CorruptDiskError,
  decodeSuperblockSlot,
  isAllZeroBytes,
  type BlockAddress,
} from "./format.js";
import { acquireWorkspaceLock, WorkspaceBusy } from "./workspace-lock.js";
import { IdbTxMode, workspaceDatabaseName } from "./workspace-database.js";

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

/**
 * The epoch the next owner records over `stored`. Only an absent key starts a new volume; any
 * stored value, `undefined` included, must decode. Every reader of the control record goes
 * through here, so validation and classification stay in one place.
 */
export function nextOwnerEpoch(stored: StoredRecord | undefined): number {
  if (!stored) return 1;
  return decodeEpochControl(stored.value).epoch + 1;
}

function isUnsupportedFormat(error: unknown): boolean {
  return error instanceof CorruptDiskError && error.code === "UNSUPPORTED_FORMAT";
}

/**
 * The reason a well-formed control record is from a newer build, or undefined for version 1.
 * Malformed or exhausted records throw CORRUPT_DISK.
 */
function newerControlSchema(stored: StoredRecord | undefined): string | undefined {
  try {
    nextOwnerEpoch(stored);
    return undefined;
  } catch (error) {
    if (isUnsupportedFormat(error)) return (error as Error).message;
    throw error;
  }
}

/**
 * Run `done` unless the store holds a key in `range`, the whole store when undefined; a surviving
 * key fails with CORRUPT_DISK `message`. What `done` throws aborts the transaction.
 */
function refuseSurvivingKeys(
  store: IDBObjectStore,
  range: IDBKeyRange | undefined,
  message: string,
  abortWith: (err: Error) => void,
  done: () => void,
): void {
  const keys = store.getAllKeys(range, 1);
  keys.onsuccess = () => {
    if (keys.result.length > 0) {
      abortWith(new CorruptDiskError("CORRUPT_DISK", message));
      return;
    }
    try {
      done();
    } catch (error) {
      abortWith(error instanceof Error ? error : new Error(String(error)));
    }
  };
}

/**
 * Blocks left without either superblock slot under a newer control schema are damage. Under a
 * version 1 record they are a first format that crashed before publishing, which formats again.
 */
function refuseSlotlessBlocks(
  store: IDBObjectStore,
  abortWith: (err: Error) => void,
  done: () => void,
): void {
  // Every block key sorts between ["block"] and ["block", []]: arrays sort after numbers.
  const blocks = IDBKeyRange.bound(["block"], ["block", []]);
  refuseSurvivingKeys(
    store,
    blocks,
    "IndexedDB volume has blocks but no superblock slots",
    abortWith,
    done,
  );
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
  readonly onBusy?: WorkspaceBusy;
  /** Cancels open stages (lock wait, IndexedDB open, epoch fence); open rejects with its reason. */
  readonly signal?: AbortSignal;
  /** Adopts a workspace Web Lock already acquired by the caller (released on error or close). */
  readonly heldLockRelease?: () => void;
}

/** What an open learned before constructing the disk. */
interface IdbDiskState {
  readonly create: boolean;
  readonly openSignal: AbortSignal | undefined;
  readonly readOnly: boolean;
  readonly releaseLock: (() => void) | undefined;
}

/**
 * IndexedDB ExtentDisk fallback (Spec Section 8):
 * - Single object store ("disk") holding ["block", extent, block], ["meta", slot], and ["ctrl", "epoch"].
 * - Lifetime Web Lock + strict readwrite epoch-increment fence before recovery/allocation. Open
 *   only checks the control record; `claimOwnership()` advances the epoch once diskfs has
 *   validated the superblock and root record, so those refusals change nothing.
 * - `readVolumeHead` reads the control record, both slots and the selected root in one readonly
 *   transaction, a snapshot no earlier owner's commit or schema change can split. A newer
 *   control schema is reported through it, after diskfs checks the slots and root.
 * - Every mutating transaction checks the durable epoch synchronously inside IDB callbacks (never
 *   awaiting Promises mid-transaction so WebKit/Firefox/Chromium never auto-commit prematurely).
 * - publishRoot adds root sequence CAS and coalesces its final bounded data batch into one
 *   durability:"strict" transaction.
 */
export class IndexedDbExtentDisk implements ExtentDisk {
  readonly backend = "indexeddb" as const;
  readonly readOnly: boolean;
  readonly dbName: string;

  private readonly db: IDBDatabase;
  private readonly create: boolean;
  /**
   * The open's cancellation, which also cancels the volume head reads and the claim that
   * complete the open. A claim cancelled before IndexedDB commits rolls back. One cancelled while
   * the commit is landing may still store its epoch; no session holds that epoch, and the next
   * owner's claim fences it.
   */
  private readonly openSignal: AbortSignal | undefined;
  /** The epoch this session claimed; 0 until `claimOwnership()`, matching no durable epoch. */
  private ownerEpoch = 0;
  private releaseLock: (() => void) | undefined;
  private closed = false;

  private constructor(dbName: string, db: IDBDatabase, state: IdbDiskState) {
    this.dbName = dbName;
    this.db = db;
    this.create = state.create;
    this.openSignal = state.openSignal;
    this.readOnly = state.readOnly;
    this.releaseLock = state.releaseLock;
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
        options.onBusy ?? WorkspaceBusy.ERROR,
        options.signal,
      );
    }
    try {
      const db = await openDatabase(dbName, create, options.signal);
      try {
        // A missing volume and a malformed control record fail before diskfs reads anything.
        await checkOwnerControl(db, create, options.signal);
        return new IndexedDbExtentDisk(dbName, db, {
          create,
          openSignal: options.signal,
          readOnly,
          releaseLock,
        });
      } catch (error) {
        db.close();
        throw error;
      }
    } catch (error) {
      releaseLock?.();
      throw error;
    }
  }

  /**
   * Section 8: advance the ownership epoch so a previous owner that lost its Web Lock can no longer
   * write. Read-only sessions claim too, without changing filesystem data, roots, or lifecycle.
   */
  async claimOwnership(): Promise<void> {
    this.assertOpen();
    if (this.ownerEpoch !== 0) return;
    this.ownerEpoch = await claimOwnerEpoch(this.db, this.create, this.openSignal);
  }

  async readVolumeHead(selectRoot: SelectVolumeRoot): Promise<VolumeHead> {
    this.assertOpen();
    // The head is read only while opening, so the open's cancellation stops it.
    return runTx<VolumeHead>(
      this.db,
      IdbTxMode.READONLY,
      undefined,
      (store, setResult, abortWith) => {
        readControlRecord(store, this.create, abortWith, (stored, slots) => {
          readHead(store, slots, newerControlSchema(stored), selectRoot, abortWith, setResult);
        });
      },
      this.openSignal,
    );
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
      IdbTxMode.READONLY,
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
    return runTx<Uint8Array[]>(
      this.db,
      IdbTxMode.READONLY,
      undefined,
      (store, setResult, abortWith) => {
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
      },
    );
  }

  async readAhead(
    address: BlockAddress,
    maxBlocks: number,
  ): Promise<readonly { readonly block: number; readonly bytes: Uint8Array }[]> {
    this.assertOpen();
    const endBlock = Math.min(BLOCKS_PER_EXTENT - 1, address.block + Math.max(1, maxBlocks) - 1);
    return runTx<{ readonly block: number; readonly bytes: Uint8Array }[]>(
      this.db,
      IdbTxMode.READONLY,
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
    const record = await runTx<StoredRecord | undefined>(
      this.db,
      IdbTxMode.READONLY,
      undefined,
      (store, setResult, abortWith) => {
        readMetaRecords(store, abortWith, (records) => setResult(records[slot]));
      },
    );
    into.set(metaSlotImage(record));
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
    await runTx<void>(this.db, IdbTxMode.READWRITE, "strict", (store, _setResult, abortWith) => {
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
    if (this.ownerEpoch === 0) {
      throw new VfsErrnoError(Errno.ESTALE, "IndexedDB ownership is not claimed");
    }
  }

  private runFencedWrite(fn: (store: IDBObjectStore) => void): Promise<void> {
    return runTx<void>(this.db, IdbTxMode.READWRITE, "strict", (store, _setResult, abortWith) => {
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

type MetaRecords = readonly [StoredRecord | undefined, StoredRecord | undefined];

/**
 * The stored control record and both superblock slots, by key presence: `get` cannot tell an
 * absent key from a stored `undefined`. Every write follows a claim, which stores the control
 * record first, so slots or any other record without one are a lost record, never an empty volume
 * to format. Only a store with no record at all is absent without `create`, or formats with it.
 * What `done` throws aborts the transaction.
 */
function readControlRecord(
  store: IDBObjectStore,
  create: boolean,
  abortWith: (err: Error) => void,
  done: (stored: StoredRecord | undefined, slots: MetaRecords) => void,
): void {
  const req = requestControlRow(store);
  // Requests in one transaction complete in order, so the control row is in with the slots.
  readMetaRecords(store, abortWith, (slots) => {
    const stored = storedRow(req.result as unknown[]);
    if (stored) {
      done(stored, slots);
      return;
    }
    if (slots[0] || slots[1]) throw lostControlRecord();
    // Only a store with no record at all is a volume never claimed: absent, or one to format.
    refuseSurvivingKeys(store, undefined, RECORD_WITHOUT_CONTROL, abortWith, () => {
      if (!create) throw new VfsErrnoError(Errno.ENOENT, "IndexedDB workspace does not exist");
      done(undefined, slots);
    });
  });
}

/**
 * Check the control record before diskfs reads anything, in a readonly transaction: a missing
 * volume and a malformed record fail here. A well-formed newer schema passes; `readVolumeHead`
 * reports it once diskfs has checked the slots and root.
 */
function checkOwnerControl(db: IDBDatabase, create: boolean, signal?: AbortSignal): Promise<void> {
  return runTx<void>(
    db,
    IdbTxMode.READONLY,
    undefined,
    (store, _setResult, abortWith) => {
      readControlRecord(store, create, abortWith, (stored) => {
        newerControlSchema(stored);
      });
    },
    signal,
  );
}

/**
 * The epoch a claim stores over `stored`. Diskfs claims only after a volume head read under
 * version 1, so a newer schema here was written since then, over a volume diskfs never validated.
 */
function claimedEpoch(stored: StoredRecord | undefined): number {
  if (newerControlSchema(stored)) {
    throw new VolumeChangedError("IndexedDB control schema changed during the mount");
  }
  return nextOwnerEpoch(stored);
}

/** Store the next ownership epoch in a strict readwrite transaction and return it. */
function claimOwnerEpoch(db: IDBDatabase, create: boolean, signal?: AbortSignal): Promise<number> {
  return runTx<number>(
    db,
    IdbTxMode.READWRITE,
    "strict",
    (store, setResult, abortWith) => {
      readControlRecord(store, create, abortWith, (stored) => {
        const epoch = claimedEpoch(stored);
        store.put({ schema: ADAPTER_SCHEMA_V1, epoch } satisfies EpochControlRecord, [
          "ctrl",
          "epoch",
        ]);
        setResult(epoch);
      });
    },
    signal,
  );
}

/**
 * Refuse to remove a volume whose control record names a newer adapter schema: a version 1
 * build never touches it, so a compatible build can finish the removal. The caller holds the
 * workspace lock. The control record alone decides, read by the same exact-key request and
 * decoder as `readVolumeHead`, never by the head's verdict: a newer schema over torn slots, a
 * missing root or slotless blocks still refuses, since a newer build may read them. A missing
 * database, store or record has nothing to protect, and a malformed record is damage to a
 * version 1 volume, which never blocks removal.
 */
export async function refuseNewerSchemaRemoval(dbName: string): Promise<void> {
  const db = await openDatabase(dbName, false).catch((error: unknown) => {
    if (error instanceof VfsErrnoError && error.errno === Errno.ENOENT) return undefined;
    throw error;
  });
  if (!db) return;
  try {
    if (!db.objectStoreNames.contains(STORE_NAME)) return;
    const stored = await runTx<StoredRecord | undefined>(
      db,
      IdbTxMode.READONLY,
      undefined,
      (store, setResult) => {
        const req = requestControlRow(store);
        req.onsuccess = () => setResult(storedRow(req.result as unknown[]));
      },
    );
    const newer = removalBlockingSchema(stored);
    if (newer) throw new CorruptDiskError("UNSUPPORTED_FORMAT", newer);
  } finally {
    db.close();
  }
}

/** A well-formed newer schema's reason; a malformed or exhausted record is version 1 damage. */
function removalBlockingSchema(stored: StoredRecord | undefined): string | undefined {
  try {
    return newerControlSchema(stored);
  } catch (error) {
    if (error instanceof CorruptDiskError) return undefined;
    throw error;
  }
}

/** The control record by exact key: `getAll` returns [] when absent, unlike `get`. */
function requestControlRow(store: IDBObjectStore): IDBRequest {
  return store.getAll(["ctrl", "epoch"], 1);
}

const RECORD_WITHOUT_CONTROL =
  "IndexedDB volume has a record but no ownership control record or superblock slots";

/**
 * Superblock slots without a control record: every root publish runs under a claimed epoch, so
 * the record is gone, and claiming epoch 1 again would let an earlier owner's writes through.
 */
function lostControlRecord(): CorruptDiskError {
  return new CorruptDiskError(
    "CORRUPT_DISK",
    "IndexedDB volume has superblock slots but no ownership control record",
  );
}

/** A stored record, present even when the value stored under its key is `undefined`. */
export interface StoredRecord {
  readonly value: unknown;
}

/** The record stored under exactly `rows`' key: `getAll` returns [] when absent. */
function storedRow(rows: unknown[]): StoredRecord | undefined {
  return rows.length > 0 ? { value: rows[0] } : undefined;
}

/**
 * Collect the stored superblock slots by exact key, since `get()` cannot tell an absent key from
 * a stored `undefined` and a key range also holds longer keys such as `["meta", 0, "x"]`. What
 * `done` throws aborts the transaction.
 */
function readMetaRecords(
  store: IDBObjectStore,
  abortWith: (err: Error) => void,
  done: (records: MetaRecords) => void,
): void {
  const slot0 = store.getAll(["meta", 0], 1);
  const slot1 = store.getAll(["meta", 1], 1);
  // Requests in one transaction complete in order, so slot 0 is in when slot 1 arrives.
  slot1.onsuccess = () => {
    try {
      done([storedRow(slot0.result as unknown[]), storedRow(slot1.result as unknown[])]);
    } catch (error) {
      abortWith(error instanceof Error ? error : new Error(String(error)));
    }
  };
}

/** The volume head over `slots`, reading the root `selectRoot` picks in the caller's transaction. */
function readHead(
  store: IDBObjectStore,
  slots: MetaRecords,
  unsupportedFormat: string | undefined,
  selectRoot: SelectVolumeRoot,
  abortWith: (err: Error) => void,
  done: (head: VolumeHead) => void,
): void {
  const slot0 = metaSlotImage(slots[0]);
  const slot1 = metaSlotImage(slots[1]);
  const address = selectRoot(slot0, slot1, unsupportedFormat);
  const head: VolumeHead = unsupportedFormat
    ? { slot0, slot1, unsupportedFormat }
    : { slot0, slot1 };
  if (address) {
    readRootBlock(store, address, abortWith, (root) => done({ ...head, root }));
    return;
  }
  if (!unsupportedFormat || slots[0] || slots[1]) {
    done(head);
    return;
  }
  refuseSlotlessBlocks(store, abortWith, () => done(head));
}

function readRootBlock(
  store: IDBObjectStore,
  address: BlockAddress,
  abortWith: (err: Error) => void,
  done: (root: Uint8Array) => void,
): void {
  const req = store.get(["block", address.extent, address.block]);
  req.onsuccess = () => {
    const root = toBytesOrUndefined(req.result);
    if (root?.byteLength === BLOCK_SIZE) done(root);
    else abortWith(new CorruptDiskError("CORRUPT_DISK", "Missing root record block"));
  };
}

/**
 * The image of a stored superblock slot. Only an absent slot reads as zeros, which diskfs
 * treats as empty. `publishRoot` stores full, non-zero blocks, so any other stored value is
 * damage: it reads as 0xff, which never passes superblock validation and never looks empty, as
 * a torn OPFS slot does.
 */
export function metaSlotImage(record: StoredRecord | undefined): Uint8Array {
  const image = new Uint8Array(BLOCK_SIZE);
  if (!record) return image;
  const bytes = toBytesOrUndefined(record.value);
  if (!bytes || bytes.byteLength !== BLOCK_SIZE || isAllZeroBytes(bytes)) return image.fill(0xff);
  image.set(bytes);
  return image;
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
