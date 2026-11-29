import {
  STAGED_FORMAT,
  STAGING_LIMITS,
  StagingCapacity,
  NativeCommitControl,
  initialEnvelope,
  encodeCommit,
  decodeCommit,
  commitRoots,
  invalidCommit,
  validateGroup,
  type CommitEnvelope,
  type CommittedRecovery,
  type CommittedStorage,
  type NativeCommit,
  type PreparedDurableGroup,
} from "./storage/safe-staging.js";
import {
  nextReservation,
  storeReservation,
  type IdentityReservation,
} from "./storage/file-identity.js";
import {
  checkPayload,
  chunkError,
  deletePayload,
  preparePayloads,
  putPayload,
  validateRange,
  type ChunkManifest,
  type IndexedDBRange,
} from "./storage/indexeddb-chunks.js";
import {
  INDEXEDDB_FORMAT,
  INDEXEDDB_WORKSPACE_OWNER_KEY,
  LEGACY_STAGED_FORMAT,
} from "./vfs-format.js";
import { maintenanceLock, type StorageLockManager } from "./storage-maintenance.js";
import {
  LEGACY_NAMESPACE_METADATA_POLICY,
  RAW_BYTES_NAMESPACE_METADATA_POLICY,
  stagingWithinBudget,
} from "./storage/namespace-budget.js";
import { attemptCleanup, throwCleanupFailures } from "./storage/cleanup.js";
import { VfsError } from "./vfs.js";
import { reportRuntimeStartup } from "./startup.js";
import {
  PayloadRetentions,
  PayloadCorruption,
  measurePersistedBatchWireBytes,
  measurePersistedIndexWireBytes,
  type ChecksummedRecord,
  type PayloadRetention,
  type ReaderMetadataBudget,
  snapshotBatch,
  type PersistenceBatch,
  type PersistedIndex,
  type StorageBackend,
} from "./storage.js";
import {
  INDEXEDDB_ARB_LOCK_PREFIX,
  INDEXEDDB_WRITER_LOCK_PREFIX,
  IndexedDBStorageBusyError,
  IndexedDBStorageMissingError,
  NativeDatabaseOpening,
  OWNERSHIP_LOST_MESSAGE,
  PayloadSizes,
  StealTargetMismatchError,
  allocateEpoch,
  completed,
  request,
  requestStorageLock,
  validateSchema,
  type CommittedTransaction,
  type IndexedDBStorageOptions,
  type State,
} from "./storage/indexeddb-open.js";
import {
  acceptManifest,
  applyChanges,
  checkCommitHead,
  combineAbortSignals,
  dropJournal,
  formatAndManifests,
  installBases,
  isChunkedFormat,
  payloads,
  placeChunkReads,
  raceAbort,
  recoveryDecodeLimits,
  referenceIndex,
  replaceNodes,
  requiredPayloads,
  stageChanges,
  storageLockOptions,
  transactionFailure,
  validateChunks,
  validateDatabaseLayout,
  verifyChecksums,
  type EpochWitness,
  type PayloadRead,
} from "./storage/indexeddb-records.js";
import {
  classifyExistingDatabase,
  decodeBasesAndJournals,
  ensureUpgradedAndMigrated,
  openOrFailMissingDatabase,
  planIndexedDBCommit,
  recoverIndex,
  throwIncompatibleDatabase,
} from "./storage/indexeddb-migration.js";

export type { IndexedDBStorageOptions, StorageLockManager } from "./storage/indexeddb-open.js";
export {
  ExpectedEpochMismatchError,
  INDEXEDDB_ARB_LOCK_PREFIX,
  IndexedDBStorageBusyError,
  IndexedDBStorageMissingError,
  OWNERSHIP_LOST_MESSAGE,
  StealTargetMismatchError,
  readIndexedDBEpochMetadata,
} from "./storage/indexeddb-open.js";
export { recoverIndex } from "./storage/indexeddb-migration.js";

/** One lock-owning connection. Writes are strict atomic transactions, never in-place payload edits. */
export class IndexedDBStorage implements StorageBackend {
  readonly metadataPolicy = RAW_BYTES_NAMESPACE_METADATA_POLICY;
  private tail: Promise<void> = Promise.resolve();
  private readonly readers = new PayloadRetentions();
  private readonly readerWork = new Set<Promise<unknown>>();
  /** Read transactions whose bytes may already be returned but which have not settled. */
  private readonly nativeReads = new Set<Promise<void>>();
  private readonly deletingPayloads = new Set<string>();
  private persistenceError: unknown;
  private initialized = false;
  private state?: State;
  private closed = false;
  private closing?: Promise<void>;
  private ownershipError?: Error;
  private ownershipRetirement?: Promise<void>;
  private transactions = new Set<IDBTransaction>();
  /** Epoch reads of this connection's open readwrite transactions; see verifyEpoch. */
  private readonly epochWitnesses = new Set<EpochWitness>();
  private committedEnvelope: CommitEnvelope | undefined;
  private committedRecord: ChecksummedRecord | undefined;
  private committedPending = false;
  private readOnlyLegacy = false;

  private constructor(
    private readonly db: IDBDatabase,
    private readonly unlock: () => Promise<void>,
    private readonly compactEvery: number,
    private readonly epoch: number,
    private readonly onOwnershipLost: (() => void) | undefined,
    private readonly committedMode = false,
    private readonly readOnly = false,
    private readonly retireMaintenance: () => Promise<void> = () => Promise.resolve(),
    private readonly initialLastExclusiveEpoch = 0,
  ) {
    db.onversionchange = () => {
      if (this.readOnly) this.loseOwnership();
      void this.close().catch(() => {});
    };
  }

  get currentEpoch(): number {
    return this.epoch;
  }

  get ownershipLost(): boolean {
    return this.ownershipError !== undefined;
  }

  get lastExclusiveEpoch(): number {
    return this.initialLastExclusiveEpoch;
  }

  /**
   * Verifies this connection still owns the latest epoch. While one of its own readwrite
   * transactions holds "metadata", that transaction's epoch read answers: a readonly transaction
   * would only queue behind it, and a large checkpoint commit can hold it for seconds.
   *
   * A witness leaves the set in its transaction's complete or abort event, a task after the
   * transaction released "metadata". That gap does not weaken the answer for the multitab lease:
   * only a connection that took the storage Web Lock writes a new epoch, and the lease renewal
   * confirms this connection still holds that lock before it asks here.
   */
  async verifyEpoch(signal?: AbortSignal): Promise<boolean> {
    if (this.closed || this.ownershipError) return false;
    signal?.throwIfAborted();
    const witnessed = await this.witnessedEpoch(signal);
    if (witnessed !== undefined) return witnessed && !this.closed && !this.ownershipError;
    return this.readEpoch(signal);
  }

  private async witnessedEpoch(signal?: AbortSignal): Promise<boolean | undefined> {
    for (const witness of Array.from(this.epochWitnesses)) {
      const result = await raceAbort(witness, signal);
      if (result !== undefined) return result;
    }
    return undefined;
  }

  /** Records the epoch read of a readwrite transaction holding "metadata" until it ends. */
  private witnessEpoch(tx: IDBTransaction, read: IDBRequest): void {
    const { promise: witness, resolve } = Promise.withResolvers<boolean | undefined>();
    const end = () => {
      this.epochWitnesses.delete(witness);
      resolve(undefined);
    };
    read.addEventListener("success", () => resolve(read.result === this.epoch));
    read.addEventListener("error", () => resolve(undefined));
    tx.addEventListener("complete", end);
    tx.addEventListener("abort", end);
    this.epochWitnesses.add(witness);
  }

  private async readEpoch(signal?: AbortSignal): Promise<boolean> {
    let tx: IDBTransaction | undefined;
    const onAbort = () => {
      try {
        tx?.abort();
      } catch {}
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      tx = this.db.transaction("metadata", "readonly");
      const current = await new Promise<unknown>((resolve, reject) => {
        const req = tx!.objectStore("metadata").get("epoch");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        tx!.onabort = () => reject(signal?.aborted ? signal.reason : tx!.error);
      });
      if (signal?.aborted) throw signal.reason;
      return current === this.epoch && !this.closed && !this.ownershipError;
    } catch (_error) {
      if (signal?.aborted) throw signal.reason;
      return false;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  static open(name: string, options: IndexedDBStorageOptions = {}): Promise<IndexedDBStorage> {
    return IndexedDBStorage.openMode(name, options, false);
  }
  /** The caller owns the Web Lock and supplies an existing, unchanged database. */
  static readOnlyConnection(
    database: IDBDatabase,
    unlock: () => Promise<void>,
  ): { storage: IndexedDBStorage; revoke: () => void; assertOwned: () => void } {
    validateSchema(database, true);
    const storage = new IndexedDBStorage(database, unlock, 128, 0, undefined, false, true);
    return {
      storage,
      assertOwned: () => storage.assertOwner(),
      revoke: () => {
        storage.loseOwnership();
      },
    };
  }
  /** Opens a writable connection while the caller owns the exclusive maintenance and writer claims. */
  static async claimedConnection(db: IDBDatabase, signal: AbortSignal): Promise<IndexedDBStorage> {
    signal.throwIfAborted();
    validateSchema(db);
    const allocation = db.transaction("metadata", "readwrite", { durability: "strict" });
    const { epoch, lastExclusiveEpoch } = await allocateEpoch(allocation, completed(allocation));
    signal.throwIfAborted();
    return new IndexedDBStorage(
      db,
      () => Promise.resolve(),
      128,
      epoch,
      undefined,
      false,
      false,
      undefined,
      lastExclusiveEpoch,
    );
  }
  static async openCommitted(
    name: string,
    options: IndexedDBStorageOptions = {},
  ): Promise<CommittedStorage> {
    const storage = await IndexedDBStorage.openMode(name, options, true);
    try {
      await storage.recoverCommitted();
      return storage;
    } catch (error) {
      const failures: unknown[] = [error];
      await attemptCleanup(failures, () => storage.close());
      throwCleanupFailures(failures, "Committed recovery cleanup failed");
      throw error;
    }
  }
  private static async openMode(
    name: string,
    options: IndexedDBStorageOptions,
    committedMode: boolean,
  ): Promise<IndexedDBStorage> {
    const factory = options.indexedDB ?? globalThis.indexedDB;
    const locks = options.locks ?? globalThis.navigator?.locks;
    const compactEvery = options.compactEvery ?? 128;
    if (!factory || !locks) throw new Error("IndexedDB storage requires IndexedDB and Web Locks");
    if (!Number.isSafeInteger(compactEvery) || compactEvery < 1)
      throw new Error("Invalid compaction interval");
    const preSignal = combineAbortSignals(options.preStealSignal, options.signal);
    let reportedOpenRequested = false;
    const reportOpenRequestedOnce: IndexedDBStorageOptions["onStartupStage"] =
      options.onStartupStage
        ? (stage, timestamp) => {
            if (reportedOpenRequested) return;
            reportedOpenRequested = true;
            return options.onStartupStage?.(stage, timestamp);
          }
        : undefined;
    for (let attempt = 0; attempt < 6; attempt++) {
      preSignal?.throwIfAborted();
      const maintenance = await maintenanceLock(
        locks,
        name,
        "shared",
        preSignal,
        options.onWaiting,
        options.whenBusy !== "ifAvailable",
      );
      if (maintenance === "busy") throw new IndexedDBStorageBusyError();
      const debts: Promise<void>[] = [];
      const versionChangeAbort = options.whenBusy === "wait" ? new AbortController() : undefined;
      const postStealSignal = combineAbortSignals(options.signal, versionChangeAbort?.signal);
      const openSignal = combineAbortSignals(options.preStealSignal, postStealSignal);
      const trackDebt = (debt: Promise<void>) => {
        debts.push(debt);
        options.retainOpeningDebt?.(debt);
      };
      const releaseShared = async (awaitDebt: boolean): Promise<void> => {
        const cleanup = Promise.all(debts)
          .then(() => maintenance.release())
          .catch(() => {});
        if (awaitDebt) await cleanup;
        else void cleanup;
      };
      let opening: NativeDatabaseOpening | undefined;
      try {
        opening = new NativeDatabaseOpening(factory, name, openSignal, versionChangeAbort, {
          ...options,
          onStartupStage: reportOpenRequestedOnce,
          retainOpeningDebt: trackDebt,
        });
        const db = await opening.ready;
        if (openSignal?.aborted) {
          await opening.retire();
          throw openSignal.reason;
        }
        if (!db) {
          await opening.retire();
          await releaseShared(true);
          await openOrFailMissingDatabase(factory, locks, name, options, committedMode, preSignal);
          continue;
        }
        const status = await classifyExistingDatabase(db, committedMode, openSignal);
        if (status === "needs-migration") {
          await opening.retire();
          await releaseShared(true);
          await ensureUpgradedAndMigrated(factory, locks, name, options, committedMode, preSignal);
          continue;
        }
        if (status === "incompatible") {
          await opening.retire();
          await releaseShared(true);
          throwIncompatibleDatabase(committedMode);
        }
        reportRuntimeStartup(options.onStartupStage, "indexeddb-open-resolved");
        return await IndexedDBStorage.openOwned(
          name,
          { ...options, compactEvery, retainOpeningDebt: trackDebt },
          committedMode,
          () => maintenance.release(),
          opening,
          db,
          postStealSignal,
          openSignal,
        );
      } catch (error) {
        await opening?.retire().catch(() => {});
        await releaseShared(error instanceof IndexedDBStorageMissingError);
        throw error;
      }
    }
    throw new Error("IndexedDB storage state changed repeatedly while opening");
  }
  private static async openOwned(
    name: string,
    options: IndexedDBStorageOptions,
    committedMode: boolean,
    retireMaintenance: () => Promise<void>,
    opening: NativeDatabaseOpening,
    db: IDBDatabase,
    postStealSignal: AbortSignal | undefined,
    preSignal: AbortSignal | undefined,
  ): Promise<IndexedDBStorage> {
    const locks: StorageLockManager = options.locks ?? globalThis.navigator!.locks;
    const compactEvery = options.compactEvery ?? 128;
    try {
      validateSchema(db, false);
    } catch (error) {
      await opening.retire();
      throw error;
    }
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let acquired!: (storage: IndexedDBStorage) => void, refused!: (error: unknown) => void;
    const ready = new Promise<IndexedDBStorage>((resolve, reject) => {
      acquired = resolve;
      refused = reject;
    });
    let owner: IndexedDBStorage | undefined, allocation: IDBTransaction | undefined;
    let allocationDone: Promise<void> | undefined;
    let lost = false;
    let granted = false;
    let grantedResolve: (() => void) | undefined;
    const grantedPromise = new Promise<void>((resolve) => {
      grantedResolve = resolve;
    });
    const abortAllocation = () => {
      try {
        allocation?.abort();
      } catch {
        /* Completion already won. */
      }
    };
    postStealSignal?.addEventListener("abort", abortAllocation, { once: true });
    const storageLockName = INDEXEDDB_WRITER_LOCK_PREFIX + name;
    const arbLockName = `${INDEXEDDB_ARB_LOCK_PREFIX}${name}`;
    const lockOptions = storageLockOptions(options.whenBusy, postStealSignal);
    const startStorageRequest = () => {
      const lifetimePromise = requestStorageLock(
        locks,
        storageLockName,
        lockOptions,
        async (lock) => {
          if (lock === null) {
            grantedResolve?.();
            refused(new IndexedDBStorageBusyError());
            return;
          }
          granted = true;
          grantedResolve?.();
          if (lost) return;
          if (postStealSignal?.aborted) {
            refused(postStealSignal.reason);
            return;
          }
          reportRuntimeStartup(options.onStartupStage, "filesystem-lock-acquired");
          reportRuntimeStartup(options.onStartupStage, "filesystem-epoch-requested");
          if (postStealSignal?.aborted) throw postStealSignal.reason;
          allocation = db.transaction("metadata", "readwrite", { durability: "strict" });
          allocationDone = completed(allocation);
          const allocated = await allocateEpoch(
            allocation,
            allocationDone,
            options.epochOwner ?? "exclusive",
            options.expectedEpoch,
          );
          reportRuntimeStartup(options.onStartupStage, "filesystem-epoch-resolved");
          allocation = undefined;
          if (lost) return;
          if (postStealSignal?.aborted) throw postStealSignal.reason;
          owner = new IndexedDBStorage(
            db,
            async () => {
              release();
              await lifetimePromise.catch(() => {});
            },
            compactEvery,
            allocated.epoch,
            options.onOwnershipLost,
            committedMode,
            false,
            retireMaintenance,
            allocated.lastExclusiveEpoch,
          );
          acquired(owner);
          await held;
        },
      );
      reportRuntimeStartup(options.onStartupStage, "filesystem-lock-requested");
      void lifetimePromise.catch((error) => {
        lost = true;
        grantedResolve?.();
        try {
          allocation?.abort();
        } catch {
          /* A completed allocation is already durable. */
        }
        owner?.loseOwnership();
        const stolen =
          !postStealSignal?.aborted && error instanceof DOMException && error.name === "AbortError";
        refused(owner?.ownershipError ?? (stolen ? new Error(OWNERSHIP_LOST_MESSAGE) : error));
        if (stolen && !owner) options.onOwnershipLost?.();
      });
      return lifetimePromise;
    };
    let lifetime: Promise<void> | undefined;
    try {
      if (options.verifyStealTarget) {
        await requestStorageLock(
          locks,
          arbLockName,
          { mode: "exclusive", signal: preSignal },
          async () => {
            if (preSignal?.aborted) throw preSignal.reason;
            const snapshot = (await locks.query?.()) as LockManagerSnapshot | undefined;
            if (preSignal?.aborted) throw preSignal.reason;
            if (!snapshot || !options.verifyStealTarget!(snapshot)) {
              throw new StealTargetMismatchError();
            }
            lifetime = startStorageRequest();
            await grantedPromise;
          },
        );
      } else {
        await requestStorageLock(
          locks,
          arbLockName,
          { mode: "shared", signal: preSignal },
          async () => {
            if (preSignal?.aborted) throw preSignal.reason;
            lifetime = startStorageRequest();
            if (options.whenBusy === "wait") {
              await Promise.race([grantedPromise, Promise.resolve().then(() => locks.query?.())]);
            } else {
              await grantedPromise;
            }
          },
        );
      }
    } catch (error) {
      release();
      await allocationDone?.catch(() => {});
      await lifetime?.catch(() => {});
      await opening.retire();
      postStealSignal?.removeEventListener("abort", abortAllocation);
      throw preSignal?.aborted && !lifetime ? preSignal.reason : error;
    }
    queueMicrotask(() => {
      if (options.whenBusy === "wait" && !granted && !lost && !postStealSignal?.aborted) {
        try {
          options.onWaiting?.();
        } catch {
          /* Observation cannot change ownership. */
        }
      }
    });
    try {
      const storage = await ready;
      if (postStealSignal?.aborted) throw postStealSignal.reason;
      opening.transfer();
      return storage;
    } catch (error) {
      release();
      await allocationDone?.catch(() => {});
      await lifetime?.catch(() => {});
      await opening.retire();
      throw postStealSignal?.aborted ? postStealSignal.reason : error;
    } finally {
      postStealSignal?.removeEventListener("abort", abortAllocation);
    }
  }

  private loseOwnership(): Error {
    if (this.ownershipError) return this.ownershipError;
    const error = new Error(OWNERSHIP_LOST_MESSAGE);
    this.ownershipError = error;
    for (const tx of this.transactions) {
      try {
        tx.abort();
      } catch {}
    }
    this.db.close();
    this.ownershipRetirement = Promise.allSettled(Array.from(this.readerWork).concat([this.tail]))
      .then(() => this.joinNativeReads())
      .then(() => this.retireMaintenance());
    void this.ownershipRetirement.catch(() => {});
    this.onOwnershipLost?.();
    return error;
  }
  private assertOwner(): void {
    if (this.ownershipError) throw this.ownershipError;
  }

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Filesystem storage is closed"));
    const result = this.tail.then(() => {
      this.assertOwner();
      return action();
    });
    this.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  load(signal?: AbortSignal): Promise<PersistedIndex | undefined> {
    return this.enqueue(async () => {
      await this.initialize(signal);
      signal?.throwIfAborted();
      if (!this.state) return;
      const index = this.index(this.state);
      return this.readOnly ? index : structuredClone(index);
    });
  }

  reserveIdentity(workspace?: string): Promise<IdentityReservation> {
    return this.enqueue(() => this.reserveCurrentIdentity(workspace));
  }
  private async reserveCurrentIdentity(workspace?: string): Promise<IdentityReservation> {
    await this.initialize();
    const observed: { value?: IdentityReservation; failure?: unknown } = {};
    await this.fencedWrite((_data, metadata) => {
      this.readIdentityReservation(metadata, workspace, observed);
    }).catch((error) => {
      throw observed.failure ?? error;
    });
    if (!observed.value) throw new Error("Missing filesystem identity reservation");
    return observed.value;
  }
  private readIdentityReservation(
    metadata: IDBObjectStore,
    workspace: string | undefined,
    observed: { value?: IdentityReservation; failure?: unknown },
  ): void {
    const previous = metadata.get("identity");
    previous.onsuccess = () => {
      try {
        observed.value = nextReservation(previous.result, workspace);
        metadata.put(storeReservation(observed.value), "identity");
      } catch (error) {
        observed.failure = error;
        metadata.transaction.abort();
      }
    };
  }

  read(key: string): Promise<Uint8Array> {
    return this.readReadonly(key);
  }
  readReadonly(key: string, signal?: AbortSignal): Promise<Uint8Array> {
    return this.enqueue(async () => {
      signal?.throwIfAborted();
      await this.initialize(signal);
      if (this.readOnlyLegacy) {
        const value = await this.readRecord(key, signal);
        if (!(value instanceof Uint8Array)) chunkError(key);
        if (value.length !== this.payloadSize(key)) chunkError(key);
        // readRecord awaits its transaction again after its own check.
        signal?.throwIfAborted();
        this.assertOwner();
        return value;
      }
      return this.readPayload(
        key,
        { offset: 0, length: Number.MAX_SAFE_INTEGER, signal },
        this.knownSize(key),
      );
    });
  }

  retainPayload(
    key: string,
    expectedSize: number,
    metadata?: ReaderMetadataBudget,
  ): PayloadRetention {
    this.assertOwner();
    if (this.closed || !this.state?.payloadKeys.has(key) || this.deletingPayloads.has(key))
      throw new Error("Missing retained filesystem payload");
    if (this.payloadSize(key) !== expectedSize)
      throw new Error("Retained filesystem payload size mismatch");
    return this.readers.retain(key, expectedSize, metadata);
  }
  /** The size was verified when the caller's bytes were read; finding it again scans the index. */
  checkPayload(key: string): void {
    this.assertOwner();
    if (this.closed || !this.state?.payloadKeys.has(key) || this.deletingPayloads.has(key))
      throw new Error("Missing retained filesystem payload");
  }
  private payloadSize(key: string): number | undefined {
    return this.readers.size(key) ?? this.state!.payloadSizes.size(key);
  }
  /** The size a read can expect before its manifest arrives, when anything names the payload. */
  private knownSize(key: string): number | undefined {
    return this.readers.size(key) ?? this.state?.payloadSizes.size(key);
  }
  resources(): Record<string, number> {
    return { ...this.readers.resources(), indexeddbReaderWork: this.readerWork.size };
  }
  private retainedRange(key: string, range: IndexedDBRange): Promise<Uint8Array> {
    if (this.closed) return Promise.reject(new Error("Filesystem storage is closed"));
    const size = this.readers.size(key);
    const work =
      size === undefined
        ? Promise.reject(new PayloadCorruption("Retained payload size mismatch"))
        : this.readPayload(key, range, size);
    this.readerWork.add(work);
    void work.then(
      () => this.readerWork.delete(work),
      () => this.readerWork.delete(work),
    );
    return work;
  }
  readRange(key: string, options: IndexedDBRange): Promise<Uint8Array> {
    const range = { offset: options.offset, length: options.length, signal: options.signal };
    try {
      validateRange(range);
    } catch (error) {
      return Promise.reject(error);
    }
    if (this.readers.has(key)) return this.retainedRange(key, range);
    return this.enqueue(async () => {
      range.signal?.throwIfAborted();
      await this.initialize(range.signal);
      return this.readPayload(key, range, this.knownSize(key));
    }).catch((error: unknown) => {
      range.signal?.throwIfAborted();
      throw error;
    });
  }

  private async readRecord(key: IDBValidKey, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    this.assertOwner();
    const tx = this.db.transaction("data", "readonly");
    this.transactions.add(tx);
    const abort = () => {
      try {
        tx.abort();
      } catch {}
    };
    signal?.addEventListener("abort", abort, { once: true });
    const settled = completed(tx);
    void settled.catch(() => {});
    try {
      const value = await request(tx.objectStore("data").get(key));
      await settled;
      signal?.throwIfAborted();
      this.assertOwner();
      return value;
    } catch (error) {
      throw signal?.aborted ? signal.reason : (this.ownershipError ?? error);
    } finally {
      await settled.catch(() => {});
      signal?.removeEventListener("abort", abort);
      this.transactions.delete(tx);
    }
  }

  /** One readonly transaction for the manifest and every chunk the range touches. With a known
   * size (`expectedSize`) all requests go out together, so the read costs one round trip; the
   * manifest must then match that size. The bytes are returned once every request has answered,
   * without waiting for the transaction's commit, and only after every checksum is verified. */
  private async readPayload(
    key: string,
    range: IndexedDBRange,
    expectedSize: number | undefined,
  ): Promise<Uint8Array> {
    const signal = range.signal;
    signal?.throwIfAborted();
    this.assertOwner();
    const tx = this.db.transaction("data", "readonly");
    this.transactions.add(tx);
    const abort = () => {
      try {
        tx.abort();
      } catch {}
    };
    signal?.addEventListener("abort", abort, { once: true });
    const settled = completed(tx);
    // The bytes may be returned before the native transaction settles. Ownership loss aborts it
    // and close and ownership retirement join it until then.
    const native: Promise<void> = settled.then(
      (): void => this.nativeSettled(tx, native),
      (): void => this.nativeSettled(tx, native),
    );
    this.nativeReads.add(native);
    const arrival = Promise.withResolvers<void>();
    const read: PayloadRead = {
      key,
      range,
      expectedSize,
      end: 0,
      next: 0,
      checks: [],
      pending: 0,
      arrived: arrival.resolve,
      fail: (error) => {
        read.failure ??= { cause: error };
        abort();
      },
    };
    try {
      // Setup can throw synchronously; the catch then aborts the transaction it opened.
      this.placePayloadReads(tx, read);
      await Promise.race([arrival.promise, settled.then(() => arrival.promise)]);
    } catch (error) {
      abort();
      throw signal?.aborted ? signal.reason : (this.ownershipError ?? read.failure?.cause ?? error);
    } finally {
      signal?.removeEventListener("abort", abort);
    }
    const admit = () => {
      signal?.throwIfAborted();
      this.assertOwner();
    };
    await verifyChecksums(key, read.checks, admit);
    // Revocation can land while the verifier's result is delivered: check once more with no
    // await between this check and handing out the bytes.
    admit();
    return read.result!;
  }
  private placePayloadReads(tx: IDBTransaction, read: PayloadRead): void {
    const store = tx.objectStore("data");
    const manifest = store.get(read.key);
    manifest.onsuccess = () => {
      try {
        acceptManifest(store, manifest.result, read);
      } catch (error) {
        read.fail(error);
      }
    };
    if (read.expectedSize !== undefined) placeChunkReads(store, read.expectedSize, read);
  }
  private joinNativeReads(): Promise<unknown> {
    return Promise.all(Array.from(this.nativeReads));
  }
  private nativeSettled(tx: IDBTransaction, native: Promise<void>): void {
    this.transactions.delete(tx);
    this.nativeReads.delete(native);
  }

  recoverCommitted(): Promise<CommittedRecovery> {
    return this.enqueue(async () => {
      if (!this.committedMode) invalidCommit();
      await this.initialize();
      if (!this.committedEnvelope) invalidCommit();
      return structuredClone({
        index: this.state && this.index(this.state),
        envelope: this.committedEnvelope,
        epoch: this.epoch,
      });
    });
  }
  beginCommit(group: PreparedDurableGroup): NativeCommit {
    const control = new NativeCommitControl();
    let copy: PreparedDurableGroup;
    try {
      if (!this.committedMode) invalidCommit();
      if (this.committedPending) throw new StagingCapacity();
      const bytes = Array.from(group.batch.data.values()).reduce(
        (sum, bytes) => sum + bytes.byteLength,
        0,
      );
      const metadata = measurePersistedBatchWireBytes(group.batch);
      const base = this.state ? measurePersistedIndexWireBytes(this.index(this.state)) : 0;
      const envelopeBytes = group.envelope.json.length * 2;
      if (
        metadata + base > this.metadataPolicy.stagingMetadataBytes ||
        envelopeBytes > this.metadataPolicy.stagingMetadataBytes ||
        !stagingWithinBudget(
          bytes * 6,
          metadata + base,
          envelopeBytes,
          this.metadataPolicy,
          STAGING_LIMITS.bytes,
        )
      )
        throw new StagingCapacity();
      copy = {
        ...structuredClone({
          expectedHead: group.expectedHead,
          envelope: group.envelope,
          receipt: group.receipt,
        }),
        batch: snapshotBatch(group.batch),
      };
    } catch (error) {
      control.finish(error);
      return control;
    }
    this.committedPending = true;
    void this.enqueue(async () => {
      control.checkAbort();
      await this.initialize();
      if (!this.committedEnvelope || !this.committedRecord) invalidCommit();
      const envelope = await validateGroup(
        copy,
        {
          index: this.state && this.index(this.state),
          envelope: this.committedEnvelope,
          epoch: this.epoch,
        },
        this.metadataPolicy,
      );
      await this.commit(copy.batch, {
        group: copy,
        envelope,
        expected: this.committedRecord,
        control,
      });
    }).then(
      () => {
        this.committedPending = false;
        control.finish();
      },
      (error: unknown) => {
        this.committedPending = false;
        try {
          if (control.durable) this.loseOwnership();
        } catch {}
        control.finish(error);
      },
    );
    return control;
  }

  persist(batch: PersistenceBatch): Promise<void> {
    // Snapshot at submission, not when this operation reaches the asynchronous write queue.
    let copy: PersistenceBatch;
    try {
      copy = snapshotBatch(batch);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.enqueue(async () => {
      try {
        await this.initialize();
        await this.commit(copy);
        this.persistenceError = undefined;
      } catch (error) {
        this.persistenceError = error;
        throw error;
      }
    });
  }

  async flush(): Promise<void> {
    if (this.closed) throw new Error("Filesystem storage is closed");
    await this.tail;
    this.assertOwner();
    if (this.persistenceError !== undefined) throw this.persistenceError;
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.closed = true;
      this.closing = Promise.all(Array.from(this.readerWork).concat([this.tail])).then(async () => {
        // Admitted work has finished; reads it started may still be settling natively.
        await this.joinNativeReads();
        this.db.close();
        if (this.readOnly) {
          this.state = undefined;
          this.readers.recovery(new Set());
        }
        await this.unlock();
        await (this.ownershipRetirement ?? this.retireMaintenance());
      });
    }
    return this.closing;
  }

  private index(state: State): PersistedIndex {
    return {
      version: 1,
      generation: state.generation,
      root: state.root,
      ...(state.publication ? { publication: state.publication } : {}),
      nodes: Array.from(state.nodes.values()),
    };
  }

  private async indexRecords(signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.assertOwner();
    const tx = this.db.transaction(["metadata", "journal", "data"], "readonly");
    this.transactions.add(tx);
    const abort = () => {
      try {
        tx.abort();
      } catch {}
    };
    const settled = completed(tx);
    void settled.catch(() => {});
    signal?.addEventListener("abort", abort, { once: true });
    const metadata = tx.objectStore("metadata"),
      journal = tx.objectStore("journal"),
      data = tx.objectStore("data");
    try {
      const records = await Promise.all([
        request(metadata.get(0)),
        request(metadata.get(1)),
        request(metadata.getAllKeys()),
        request(journal.getAll()),
        request(journal.getAllKeys()),
        request(data.getAllKeys()),
        formatAndManifests(metadata, data),
        request(metadata.get("commit")),
        request(metadata.get("active")),
        settled,
      ]);
      signal?.throwIfAborted();
      this.assertOwner();
      return records;
    } catch (error) {
      throw signal?.aborted ? signal.reason : (this.ownershipError ?? error);
    } finally {
      await settled.catch(() => {});
      signal?.removeEventListener("abort", abort);
      this.transactions.delete(tx);
    }
  }

  private async initialize(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.initialized) return;
    const [
      first,
      second,
      metadataKeys,
      journalValues,
      journalKeys,
      dataKeys,
      { format, manifests },
      storedCommit,
      active,
    ] = await this.indexRecords(signal);
    const allowLegacy = this.readOnly;
    const stagedEmpty = validateDatabaseLayout(
      this.committedMode,
      format,
      metadataKeys,
      journalKeys,
      dataKeys,
      allowLegacy,
    );
    const payloadKeys = new Set<string>();
    for (const key of dataKeys) {
      if (typeof key === "string") payloadKeys.add(key);
      else if (Array.isArray(key) && typeof key[0] === "string") payloadKeys.add(key[0]);
    }
    const physical = manifests && validateChunks(dataKeys, manifests);
    const available = physical ? new Set(physical.keys()) : payloadKeys;
    const isCurrentFormat = this.committedMode
      ? format === STAGED_FORMAT
      : format === INDEXEDDB_FORMAT;
    const { bases, baseBytes, journals, journalBytes } = await decodeBasesAndJournals(
      first,
      second,
      journalValues,
      journalKeys,
      available,
      physical,
      allowLegacy,
      recoveryDecodeLimits(this.committedMode, isCurrentFormat),
      signal,
    );
    const newest = recoverIndex(bases, journals, available);
    if (this.committedMode && !stagedEmpty) {
      const commitPolicy =
        this.readOnly && format === LEGACY_STAGED_FORMAT
          ? LEGACY_NAMESPACE_METADATA_POLICY
          : this.metadataPolicy;
      await this.recoverRequiredHead(
        storedCommit,
        active,
        newest,
        physical,
        journalKeys,
        dataKeys,
        commitPolicy,
      );
    }
    if (
      !newest &&
      (metadataKeys.filter(
        (key) =>
          key !== "format" &&
          key !== "identity" &&
          key !== "lastExclusiveEpoch" &&
          key !== INDEXEDDB_WORKSPACE_OWNER_KEY &&
          (!this.committedMode || key !== "commit"),
      ).length > 1 ||
        journalKeys.length > 0 ||
        dataKeys.length > 0)
    ) {
      throw new VfsError(
        "INVALID_VFS_FORMAT",
        "indexeddb",
        "Existing filesystem storage is corrupt; no valid snapshot can be recovered",
      );
    }
    if (newest) {
      const nodes = new Map(newest.nodes.map((node) => [node.ino, node]));
      const payloadSizes = new PayloadSizes();
      payloadSizes.add(nodes.values());
      for (const base of bases) if (base) payloadSizes.add(base.nodes);
      for (const journal of journals.values()) payloadSizes.add(journal.upserts);
      const lastBase = Math.max(
        ...bases.filter((base): base is PersistedIndex => !!base).map((base) => base.generation),
      );
      this.state = {
        generation: newest.generation,
        root: newest.root,
        publication: newest.publication,
        nodes,
        ...referenceIndex(nodes.values()),
        bases,
        baseBytes,
        journals,
        journalBytes,
        journalKeys,
        payloadKeys,
        payloadSizes,
        sinceCompaction: Array.from(journals.values()).filter(
          (entry) => entry.generation > lastBase,
        ).length,
      };
    }
    if (stagedEmpty) {
      const envelope = initialEnvelope(this.epoch),
        encoded = await encodeCommit(envelope, this.metadataPolicy);
      await this.fencedWrite((_data, metadata) => {
        metadata.put(STAGED_FORMAT, "format");
        metadata.put(encoded, "commit");
      }, signal);
      this.committedEnvelope = envelope;
      this.committedRecord = encoded;
    }
    this.readOnlyLegacy = this.readOnly && !isChunkedFormat(format);
    if (this.state)
      this.recordRecovery(
        this.state,
        this.committedEnvelope && Array.from(commitRoots(this.committedEnvelope).keys()),
      );
    this.initialized = true;
  }

  private async recoverRequiredHead(
    storedCommit: unknown,
    active: unknown,
    newest: PersistedIndex | undefined,
    physical: Map<string, ChunkManifest> | undefined,
    journalKeys: IDBValidKey[],
    dataKeys: IDBValidKey[],
    policy: typeof this.metadataPolicy | typeof LEGACY_NAMESPACE_METADATA_POLICY,
  ): Promise<void> {
    const envelope = await decodeCommit(storedCommit, policy);
    if (
      envelope.head.epoch < 1 ||
      envelope.head.epoch > this.epoch ||
      (envelope.head.sequence === 0n ? active !== undefined : active !== envelope.head.generation)
    )
      invalidCommit();
    if (
      envelope.head.sequence === 0n
        ? !!newest || journalKeys.length > 0 || dataKeys.length > 0
        : !newest ||
          newest.generation !== envelope.head.generation ||
          newest.root !== envelope.head.root
    )
      invalidCommit();
    for (const [key, size] of commitRoots(envelope))
      if (physical?.get(key)?.size !== size) invalidCommit();
    this.committedEnvelope = envelope;
    this.committedRecord = await encodeCommit(envelope, policy);
  }

  private recordRecovery(state: State, extra?: readonly string[]): void {
    if (!extra?.length) {
      this.readers.recovery(state.payloadSizes);
      return;
    }
    const extraRoots = new Set(extra);
    this.readers.recovery({
      has: (key) => extraRoots.has(key) || state.payloadSizes.has(key),
    });
  }

  private async fencedWrite(
    work: (data: IDBObjectStore, metadata: IDBObjectStore) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    this.assertOwner();
    const tx = this.db.transaction(["metadata", "data"], "readwrite", { durability: "strict" });
    this.transactions.add(tx);
    let failure: unknown;
    const abort = () => {
      try {
        tx.abort();
      } catch {}
    };
    signal?.addEventListener("abort", abort, { once: true });
    const done = completed(tx);
    const metadata = tx.objectStore("metadata");
    const epoch = metadata.get("epoch");
    this.witnessEpoch(tx, epoch);
    epoch.onsuccess = () => {
      try {
        if (epoch.result !== this.epoch) throw this.loseOwnership();
        signal?.throwIfAborted();
        work(tx.objectStore("data"), metadata);
      } catch (error) {
        failure = error;
        abort();
      }
    };
    try {
      await done;
      this.assertOwner();
      signal?.throwIfAborted();
    } catch (error) {
      throw signal?.aborted ? signal.reason : (this.ownershipError ?? failure ?? error);
    } finally {
      signal?.removeEventListener("abort", abort);
      this.transactions.delete(tx);
    }
  }

  private async commit(batch: PersistenceBatch, committed?: CommittedTransaction): Promise<void> {
    if (this.committedMode !== !!committed)
      throw new Error("Committed storage requires a complete durable group");
    const checkActive = () => {
      committed?.control.checkAbort();
      this.assertOwner();
    };
    const prepared = await preparePayloads(batch.data, true, checkActive);
    checkActive();
    const staged = stageChanges(this.state, batch),
      old = this.state;
    // A recovered generation may be reused. Its abandoned successors must not reconnect
    // to the replacement journal, or an old edit could become current again on reload.
    const discarded = new Set(
      old?.journalKeys.filter((key) => typeof key !== "number" || key > old.generation),
    );
    const plan = await planIndexedDBCommit(
      old,
      batch,
      staged,
      discarded,
      this.compactEvery,
      this.committedMode,
    );
    const { compact, entry, encodedJournal, nextJournalBytes, encodedSnapshot, bases, baseBytes } =
      plan;
    const { slot, cutoff } = plan;
    const durableRoots = committed ? commitRoots(committed.envelope) : new Map<string, number>();
    const expected = requiredPayloads(staged.upserts.values(), durableRoots);
    const checking = new Set(Array.from(expected.keys()).concat(Array.from(batch.data.keys())));
    const pinChecks = new Set(batch.retainedData?.filter((key) => !checking.has(key)));
    const retained = new Set((batch.retainedData ?? []).concat(Array.from(durableRoots.keys())));
    if (compact) {
      for (const base of bases) if (base) payloads(base.nodes, retained);
      for (const journal of old?.journals.values() ?? []) {
        if (journal.generation > cutoff && !discarded.has(journal.generation))
          payloads(journal.upserts, retained);
      }
      if (entry && entry.generation > cutoff) payloads(entry.upserts, retained);
    }
    const deletedReaders: string[] = [];
    // No await inside this transaction: all hashes and compaction preparation are complete.
    committed?.control.checkAbort();
    this.assertOwner();
    const tx = this.db.transaction(["metadata", "journal", "data"], "readwrite", {
      durability: "strict",
    });
    this.transactions.add(tx);
    committed?.control.attach(tx);
    const data = tx.objectStore("data");
    await new Promise<void>((resolve, reject) => {
      let failure: { cause: unknown } | undefined;
      const abort = (error: unknown) => {
        if (!committed || !failure) failure = { cause: error };
        try {
          tx.abort();
        } catch {}
      };
      tx.oncomplete = () => {
        this.transactions.delete(tx);
        committed?.control.committed(committed.group.receipt);
        resolve();
      };
      tx.onabort = () => {
        this.transactions.delete(tx);
        for (const key of deletedReaders) this.deletingPayloads.delete(key);
        const cause = transactionFailure(tx, this.ownershipError, failure, committed);
        committed?.control.aborted(cause);
        reject(cause);
      };
      const compactOldEntries = () => {
        for (const key of old?.journalKeys ?? []) {
          if (typeof key === "number" && key <= cutoff) tx.objectStore("journal").delete(key);
        }
        const candidates = Array.from(old?.payloadKeys ?? []).concat(Array.from(batch.data.keys()));
        for (const key of candidates) {
          if (retained.has(key) || this.readers.has(key)) continue;
          this.deletingPayloads.add(key);
          deletedReaders.push(key);
          deletePayload(data, key);
        }
      };
      const finish = () => {
        try {
          for (const key of discarded) tx.objectStore("journal").delete(key);
          for (const slot of [0, 1] as const)
            if (old && !old.bases[slot]) tx.objectStore("metadata").delete(slot);
          if (encodedJournal) tx.objectStore("journal").put(encodedJournal, batch.generation);
          if (encodedSnapshot) tx.objectStore("metadata").put(encodedSnapshot, slot);
          tx.objectStore("metadata").put(batch.generation, "active");
          if (committed) tx.objectStore("metadata").put(committed.group.envelope, "commit");
          if (compact) compactOldEntries();
        } catch (error) {
          abort(error);
        }
      };
      const newKeys: string[] = [];
      const verifyKeys: string[] = [];
      for (const key of checking) {
        if (prepared.has(key) && !old?.payloadKeys.has(key)) newKeys.push(key);
        else verifyKeys.push(key);
      }
      let remaining = 1 + verifyKeys.length + pinChecks.size + (committed ? 1 : 0);
      const checked = () => {
        if (--remaining === 0) finish();
      };
      const checkEpoch = tx.objectStore("metadata").get("epoch");
      this.witnessEpoch(tx, checkEpoch);
      checkEpoch.onsuccess = () => {
        if (checkEpoch.result !== this.epoch) {
          abort(this.loseOwnership());
          return;
        }
        try {
          for (const key of newKeys) {
            const supplied = prepared.get(key)!;
            const size = expected.get(key);
            if (size !== undefined && supplied.manifest.size !== size)
              throw new Error(`Invalid filesystem payload size: ${key}`);
            putPayload(data, key, supplied);
          }
          checked();
        } catch (error) {
          abort(error);
        }
      };
      if (committed) checkCommitHead(tx, committed, checked, abort);
      try {
        for (const key of verifyKeys) {
          const get = data.get(key);
          get.onsuccess = () => {
            try {
              checkPayload(
                data,
                key,
                get.result,
                prepared.get(key),
                expected.get(key),
                checked,
                abort,
              );
            } catch (error) {
              abort(error);
            }
          };
        }
        // Pinning cold open-but-unlinked files must never materialize their payloads.
        for (const key of pinChecks) {
          const get = data.getKey(key);
          get.onsuccess = () => {
            if (get.result === undefined) abort(new Error(`Missing filesystem payload: ${key}`));
            else if (--remaining === 0) finish();
          };
        }
      } catch (error) {
        abort(error);
      }
    });
    const state: State = old ?? {
      generation: batch.generation,
      root: batch.root,
      nodes: new Map(),
      references: new Map(),
      parents: new Map(),
      bases: [undefined, undefined],
      baseBytes: [0, 0],
      journals: new Map(),
      journalBytes: new Map(),
      journalKeys: [],
      payloadKeys: new Set(),
      payloadSizes: new PayloadSizes(),
      sinceCompaction: 0,
    };
    for (const key of discarded) if (typeof key === "number") dropJournal(state, key);
    state.journalKeys = state.journalKeys.filter((key) => !discarded.has(key));
    replaceNodes(state, staged);
    applyChanges(state, staged, batch);
    installBases(state, bases);
    state.baseBytes = baseBytes;
    if (entry) {
      state.journals.set(entry.generation, entry);
      state.journalBytes.set(entry.generation, nextJournalBytes);
      state.journalKeys.push(entry.generation);
      state.payloadSizes.add(entry.upserts);
    }
    for (const key of batch.data.keys()) state.payloadKeys.add(key);
    if (compact) {
      for (const key of state.journals.keys()) if (key <= cutoff) dropJournal(state, key);
      state.journalKeys = state.journalKeys.filter(
        (key) => typeof key !== "number" || key > cutoff,
      );
      for (const key of deletedReaders) {
        state.payloadKeys.delete(key);
        this.deletingPayloads.delete(key);
        this.readers.deleted(key);
      }
      this.readers.recovery(retained);
    }
    state.sinceCompaction = compact ? 0 : state.sinceCompaction + 1;
    this.installCommit(
      state,
      (batch.retainedData ?? []).concat(Array.from(durableRoots.keys())),
      committed,
    );
  }
  private installCommit(state: State, retained: string[], committed?: CommittedTransaction): void {
    if (committed) {
      this.committedEnvelope = committed.envelope;
      this.committedRecord = committed.group.envelope;
    }
    this.state = state;
    this.recordRecovery(state, retained);
  }
}
