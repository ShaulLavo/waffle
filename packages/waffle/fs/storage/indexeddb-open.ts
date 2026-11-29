import { type StorageLockManager } from "../storage-maintenance.js";
import {
  INDEXEDDB_FORMAT,
  INDEXEDDB_WORKSPACE_OWNER,
  INDEXEDDB_WORKSPACE_OWNER_KEY,
} from "../vfs-format.js";
import { VfsError } from "../vfs.js";
import { reportRuntimeStartup, type RuntimeStartupObserver } from "../startup.js";
import {
  type CommitEnvelope,
  type NativeCommitControl,
  type PreparedDurableGroup,
} from "./safe-staging.js";
import {
  validInteger,
  type ChecksummedRecord,
  type CheckpointPublication,
  type PersistedIndex,
  type PersistedNode,
} from "../storage.js";
export type { StorageLockManager } from "../storage-maintenance.js";

export const INDEXEDDB_SCHEMA_VERSION = 2;

export const OWNERSHIP_LOST_MESSAGE =
  "This workspace was opened in another tab. Reload to continue here.";
export const INDEXEDDB_WRITER_LOCK_PREFIX = "bun-wasm:filesystem:indexeddb:";
export const INDEXEDDB_ARB_LOCK_PREFIX = "bun-wasm:filesystem:indexeddb-arb:";

/** @public */
export class ExpectedEpochMismatchError extends Error {
  override readonly name = "ExpectedEpochMismatchError";
  constructor(
    readonly expectedEpoch: number,
    readonly actualEpoch: number,
  ) {
    super(`Expected IndexedDB epoch ${expectedEpoch}, found ${actualEpoch}`);
  }
}

export class StealTargetMismatchError extends Error {
  override readonly name = "StealTargetMismatchError";
  constructor(message = "IndexedDB steal target verification failed") {
    super(message);
  }
}

export class IndexedDBStorageBusyError extends Error {
  override readonly name = "IndexedDBStorageBusyError";
  constructor(message = "IndexedDB storage lock is currently held") {
    super(message);
  }
}

export class IndexedDBStorageMissingError extends Error {
  override readonly name = "IndexedDBStorageMissingError";
  constructor(message = "IndexedDB storage database does not exist") {
    super(message);
  }
}

export interface IndexedDBStorageOptions {
  readonly retainOpeningDebt?: (debt: Promise<void>) => void;
  indexedDB?: IDBFactory;
  locks?: StorageLockManager;
  /** Number of incremental saves between full snapshots. */
  compactEvery?: number;
  onOwnershipLost?: () => void;
  onStartupStage?: RuntimeStartupObserver;
  signal?: AbortSignal;
  /** Aborts only pre-steal setup and arbitration; disconnected synchronously when steal submits. */
  preStealSignal?: AbortSignal;
  onWaiting?: () => void;
  whenBusy?: "takeover" | "wait" | "ifAvailable";
  /** "exclusive" writes lastExclusiveEpoch; "attach" reads it without overwriting. */
  epochOwner?: "exclusive" | "attach";
  /** Atomic CAS check inside allocateEpoch; mismatch aborts with ExpectedEpochMismatchError. */
  expectedEpoch?: number;
  /** Verified under exclusive arbLock before submitting steal:true on the writer lock. */
  verifyStealTarget?: (snapshot: LockManagerSnapshot) => boolean;
  /**
   * When false, opening an absent database aborts the upgrade transaction while holding the
   * maintenance lock and rejects with IndexedDBStorageMissingError without creating the database
   * or allocating epoch 1. Defaults to true.
   */
  createIfMissing?: boolean;
}
function openFailureError(
  error: DOMException | null,
  fallback: string,
  schemaError?: Error,
): Error {
  if (schemaError) return schemaError;
  if (error?.name === "VersionError") {
    return new VfsError(
      "INVALID_VFS_FORMAT",
      "indexeddb",
      "Incompatible IndexedDB database version",
    );
  }
  return error ?? new Error(fallback);
}

/** Existing-only unversioned opening. Never fires versionchange on live v1 or v2 connections. */
export class NativeDatabaseOpening {
  private readonly outcome = Promise.withResolvers<IDBDatabase | undefined>();
  readonly ready = this.outcome.promise;
  private readonly completion = Promise.withResolvers<void>();
  private database: IDBDatabase | undefined;
  private closing: Promise<void> | undefined;
  private settled = false;
  private retired = false;
  private blocked = false;
  private missing = false;
  private readonly abort = () => this.outcome.reject(this.signal?.reason);

  constructor(
    factory: IDBFactory,
    name: string,
    private readonly signal: AbortSignal | undefined,
    private readonly versionChangeAbort: AbortController | undefined,
    options: Pick<IndexedDBStorageOptions, "retainOpeningDebt" | "onStartupStage">,
  ) {
    void this.completion.promise.catch(() => {});
    options.retainOpeningDebt?.(this.completion.promise);
    reportRuntimeStartup(options.onStartupStage, "indexeddb-open-requested");
    if (signal?.aborted) {
      this.settled = true;
      this.outcome.reject(signal.reason);
      this.completion.resolve();
      return;
    }
    try {
      const request = factory.open(name);
      signal?.addEventListener("abort", this.abort, { once: true });
      request.onupgradeneeded = () => {
        this.missing = true;
        request.transaction?.abort();
      };
      request.onsuccess = () => this.delivered(request.result);
      request.onerror = () => this.failed(request.error);
      request.onblocked = () => this.blockedRequest();
      if (signal?.aborted) this.abort();
    } catch (error) {
      this.settled = true;
      this.stopObserving();
      this.outcome.reject(error);
      this.completion.resolve();
    }
  }
  private stopObserving(): void {
    this.signal?.removeEventListener("abort", this.abort);
  }
  private delivered(database: IDBDatabase): void {
    this.settled = true;
    this.stopObserving();
    this.database = database;
    if (this.missing) {
      this.outcome.resolve(undefined);
      void this.closeAndComplete().catch(() => {});
      return;
    }
    if (this.retired || this.signal?.aborted || this.blocked) {
      void this.closeAndComplete().catch(() => {});
      return;
    }
    database.onversionchange = () => {
      this.versionChangeAbort?.abort(new Error("Filesystem database changed while opening"));
      void this.close().catch(() => {});
    };
    this.outcome.resolve(database);
  }
  private failed(error: DOMException | null): void {
    this.settled = true;
    this.stopObserving();
    if (this.missing) {
      this.outcome.resolve(undefined);
      this.completion.resolve();
      return;
    }
    this.outcome.reject(openFailureError(error, "Cannot open filesystem storage"));
    this.completion.resolve();
  }
  private blockedRequest(): void {
    this.stopObserving();
    this.blocked = true;
    this.outcome.reject(new Error("Filesystem database upgrade is blocked"));
  }
  private close(): Promise<void> {
    if (!this.database) return Promise.resolve();
    if (this.closing) return this.closing;
    const closing = Promise.withResolvers<void>();
    this.closing = closing.promise;
    try {
      this.database.close();
      closing.resolve();
    } catch (error) {
      closing.reject(error);
    }
    return closing.promise;
  }
  private async closeAndComplete(): Promise<void> {
    try {
      await this.close();
      this.completion.resolve();
    } catch (error) {
      this.completion.reject(error);
      throw error;
    }
  }
  async retire(): Promise<void> {
    this.retired = true;
    if (!this.settled) return;
    await this.closeAndComplete();
  }
  transfer(): void {
    this.completion.resolve();
  }
}

/**
 * Owned native version-2 upgrade attempt held under the exclusive maintenance lease.
 * Returns a bounded refusal/cancellation if blocked or aborted, aborts any late upgradeneeded
 * transaction, and retains its settlement promise as teardown debt until native completion.
 */
export class NativeUpgradeOpening {
  private readonly outcome = Promise.withResolvers<IDBDatabase | "retry">();
  readonly ready = this.outcome.promise;
  private readonly completion = Promise.withResolvers<void>();
  readonly settled = this.completion.promise;
  private database: IDBDatabase | undefined;
  private settledNative = false;
  private cancelled = false;
  private retryExisting = false;
  private createdSchema = false;
  private committedCreation = false;
  get created(): boolean {
    return this.committedCreation;
  }
  private schemaError: Error | undefined;
  private readonly onAbort = () => {
    this.cancelled = true;
    this.outcome.reject(this.signal?.reason);
  };

  constructor(
    factory: IDBFactory,
    name: string,
    committedMode: boolean,
    private readonly creatingOnly: boolean,
    private readonly signal: AbortSignal | undefined,
    retainDebt?: (debt: Promise<void>) => void,
  ) {
    void this.completion.promise.catch(() => {});
    retainDebt?.(this.completion.promise);
    if (signal?.aborted) {
      this.settledNative = true;
      this.cancelled = true;
      this.outcome.reject(signal.reason);
      this.completion.resolve();
      return;
    }
    try {
      const request = factory.open(name, INDEXEDDB_SCHEMA_VERSION);
      signal?.addEventListener("abort", this.onAbort, { once: true });
      request.onupgradeneeded = (event) =>
        this.handleUpgrade(request, event.oldVersion, committedMode);
      request.onsuccess = () => this.handleSuccess(request.result);
      request.onerror = () => this.handleError(request.error);
      request.onblocked = () => this.handleBlocked();
      if (signal?.aborted) this.onAbort();
    } catch (error) {
      this.settledNative = true;
      this.stopObserving();
      this.outcome.reject(error);
      this.completion.resolve();
    }
  }

  private stopObserving(): void {
    this.signal?.removeEventListener("abort", this.onAbort);
  }

  private handleUpgrade(
    request: IDBOpenDBRequest,
    oldVersion: number,
    committedMode: boolean,
  ): void {
    if (this.cancelled || this.signal?.aborted) {
      this.cancelled = true;
      try {
        request.transaction?.abort();
      } catch {}
      return;
    }
    if (oldVersion === 0) {
      this.createdSchema = true;
      createStores(request.result);
      if (!committedMode) {
        const metadata = request.transaction?.objectStore("metadata");
        metadata?.put(INDEXEDDB_WORKSPACE_OWNER, INDEXEDDB_WORKSPACE_OWNER_KEY);
        metadata?.put(INDEXEDDB_FORMAT, "format");
      }
      return;
    }
    if (this.creatingOnly) {
      this.retryExisting = true;
      try {
        request.transaction?.abort();
      } catch {}
      return;
    }
    if (!hasExpectedStores(request.result)) {
      this.schemaError = new VfsError(
        "INVALID_VFS_FORMAT",
        "indexeddb",
        "Incompatible IndexedDB database schema",
      );
      try {
        request.transaction?.abort();
      } catch {}
    }
  }

  private handleSuccess(database: IDBDatabase): void {
    this.committedCreation = this.createdSchema;
    this.settledNative = true;
    this.stopObserving();
    this.database = database;
    if (this.cancelled || this.signal?.aborted) {
      this.closeAndResolveDebt();
      return;
    }
    this.outcome.resolve(database);
  }

  private handleError(error: DOMException | null): void {
    this.settledNative = true;
    this.stopObserving();
    if (this.retryExisting) {
      this.outcome.resolve("retry");
      this.completion.resolve();
      return;
    }
    if (!this.cancelled) {
      this.outcome.reject(
        openFailureError(error, "Cannot upgrade filesystem storage", this.schemaError),
      );
    }
    this.completion.resolve();
  }

  private handleBlocked(): void {
    this.stopObserving();
    this.cancelled = true;
    this.outcome.reject(new Error("Filesystem database upgrade is blocked"));
  }

  private closeAndResolveDebt(): void {
    try {
      this.database?.close();
      this.completion.resolve();
    } catch (error) {
      this.completion.reject(error);
    }
  }

  retire(): void {
    this.cancelled = true;
    if (this.settledNative) this.closeAndResolveDebt();
  }
}

function createStores(database: IDBDatabase): void {
  for (const store of ["metadata", "journal", "data"]) database.createObjectStore(store);
}
export function hasExpectedStores(database: IDBDatabase): boolean {
  return (
    database.objectStoreNames.length === 3 &&
    ["metadata", "journal", "data"].every((name) => database.objectStoreNames.contains(name))
  );
}
export function validateSchema(database: IDBDatabase, allowLegacy = false): void {
  const validVersion = allowLegacy
    ? database.version === 1 || database.version === INDEXEDDB_SCHEMA_VERSION
    : database.version === INDEXEDDB_SCHEMA_VERSION;
  if (!validVersion || !hasExpectedStores(database))
    throw new VfsError("INVALID_VFS_FORMAT", "indexeddb", "Incompatible IndexedDB database schema");
}
export function requestStorageLock<T>(
  locks: StorageLockManager,
  name: string,
  options: Parameters<StorageLockManager["request"]>[1],
  callback: (lock: unknown | null) => Promise<T>,
): Promise<T> {
  try {
    return locks.request(name, options, callback);
  } catch (error) {
    return Promise.reject(error);
  }
}
interface AllocatedEpoch {
  readonly epoch: number;
  readonly lastExclusiveEpoch: number;
}

export function allocateEpoch(
  transaction: IDBTransaction,
  completedEpoch: Promise<void>,
  epochOwner: "exclusive" | "attach" = "exclusive",
  expectedEpoch?: number,
): Promise<AllocatedEpoch> {
  let epoch = 0;
  let lastExclusiveEpoch = 0;
  let mismatch: ExpectedEpochMismatchError | undefined;
  const store = transaction.objectStore("metadata");
  const request = store.get("epoch");
  const exclusiveRequest = store.get("lastExclusiveEpoch");
  let epochLoaded = false;
  let exclusiveLoaded = false;
  let previous: unknown;
  let previousExclusive: unknown;
  const finish = () => {
    if (!epochLoaded || !exclusiveLoaded) return;
    if (
      previous !== undefined &&
      (!validInteger(previous) || previous >= Number.MAX_SAFE_INTEGER)
    ) {
      transaction.abort();
      return;
    }
    if (
      previousExclusive !== undefined &&
      (!validInteger(previousExclusive) || previousExclusive >= Number.MAX_SAFE_INTEGER)
    ) {
      transaction.abort();
      return;
    }
    const prevNumber = typeof previous === "number" ? previous : 0;
    if (expectedEpoch !== undefined && prevNumber !== expectedEpoch) {
      mismatch = new ExpectedEpochMismatchError(expectedEpoch, prevNumber);
      transaction.abort();
      return;
    }
    epoch = prevNumber + 1;
    store.put(epoch, "epoch");
    if (epochOwner === "exclusive") {
      lastExclusiveEpoch = epoch;
      store.put(lastExclusiveEpoch, "lastExclusiveEpoch");
    } else {
      lastExclusiveEpoch = typeof previousExclusive === "number" ? previousExclusive : 0;
    }
  };
  request.onsuccess = () => {
    previous = request.result;
    epochLoaded = true;
    finish();
  };
  exclusiveRequest.onsuccess = () => {
    previousExclusive = exclusiveRequest.result;
    exclusiveLoaded = true;
    finish();
  };
  return completedEpoch.then(
    () => ({ epoch, lastExclusiveEpoch }),
    (error) => {
      if (mismatch) throw mismatch;
      throw error;
    },
  );
}

/**
 * Bounded, cancellable existing-only unversioned readonly read of IndexedDB epoch metadata.
 * Authorizes recovery only for databases at completed current schema version and format.
 */
export async function readIndexedDBEpochMetadata(
  name: string,
  options: { indexedDB?: IDBFactory; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ epoch: number; lastExclusiveEpoch: number } | undefined> {
  const factory = options.indexedDB ?? globalThis.indexedDB;
  if (!factory) return undefined;
  const controller = new AbortController();
  const timer =
    options.timeoutMs !== undefined
      ? setTimeout(
          () => controller.abort(new Error("IndexedDB epoch check timed out")),
          options.timeoutMs,
        )
      : undefined;
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  signal.throwIfAborted();
  let db: IDBDatabase | undefined;
  let tx: IDBTransaction | undefined;
  const onAbort = () => {
    try {
      tx?.abort();
    } catch {}
    try {
      db?.close();
    } catch {}
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    db = await new Promise<IDBDatabase | undefined>((resolve, reject) => {
      const openReq = factory.open(name);
      let settled = false;
      let missing = false;
      const rejectAbort = () => {
        if (settled) return;
        settled = true;
        reject(signal.reason);
      };
      signal.addEventListener("abort", rejectAbort, { once: true });
      openReq.onupgradeneeded = () => {
        missing = true;
        try {
          openReq.transaction?.abort();
        } catch {}
      };
      openReq.onsuccess = () => {
        signal.removeEventListener("abort", rejectAbort);
        const opened = openReq.result;
        if (settled || signal.aborted || missing) {
          try {
            opened.close();
          } catch {}
          if (!settled && missing) {
            settled = true;
            resolve(undefined);
          }
          return;
        }
        opened.onversionchange = () => {
          try {
            opened.close();
          } catch {}
        };
        settled = true;
        resolve(opened);
      };
      openReq.onerror = () => {
        signal.removeEventListener("abort", rejectAbort);
        if (settled) return;
        settled = true;
        if (missing) {
          resolve(undefined);
          return;
        }
        reject(openReq.error ?? new Error("Failed to open IndexedDB for epoch metadata"));
      };
      openReq.onblocked = () => {
        signal.removeEventListener("abort", rejectAbort);
        if (settled) return;
        settled = true;
        reject(new Error("IndexedDB blocked during epoch check"));
      };
    });
    if (signal.aborted) throw signal.reason;
    if (
      !db ||
      db.version !== INDEXEDDB_SCHEMA_VERSION ||
      !db.objectStoreNames.contains("metadata")
    ) {
      return undefined;
    }
    tx = db.transaction("metadata", "readonly");
    const store = tx.objectStore("metadata");
    const result = await new Promise<{
      epoch: number;
      lastExclusiveEpoch: number;
      format: unknown;
    }>((resolve, reject) => {
      let epochVal = 0;
      let exclusiveVal = 0;
      let formatVal: unknown;
      const g1 = store.get("epoch");
      const g2 = store.get("lastExclusiveEpoch");
      const g3 = store.get("format");
      g1.onsuccess = () => {
        if (typeof g1.result === "number" && validInteger(g1.result)) epochVal = g1.result;
      };
      g2.onsuccess = () => {
        if (typeof g2.result === "number" && validInteger(g2.result)) exclusiveVal = g2.result;
      };
      g3.onsuccess = () => {
        formatVal = g3.result;
      };
      tx!.oncomplete = () =>
        resolve({ epoch: epochVal, lastExclusiveEpoch: exclusiveVal, format: formatVal });
      tx!.onerror = () => reject(tx!.error ?? new Error("Epoch metadata transaction failed"));
      tx!.onabort = () =>
        reject(
          signal.aborted
            ? signal.reason
            : (tx!.error ?? new Error("Epoch metadata transaction aborted")),
        );
    });
    if (result.format !== INDEXEDDB_FORMAT) return undefined;
    return { epoch: result.epoch, lastExclusiveEpoch: result.lastExclusiveEpoch };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    try {
      db?.close();
    } catch {}
  }
}
export interface Journal {
  version: 1;
  previous: number;
  generation: number;
  root: number;
  upserts: PersistedNode[];
  removes: number[];
  publication?: CheckpointPublication;
}
export interface TreeState {
  publication?: CheckpointPublication;
  generation: number;
  root: number;
  nodes: Map<number, PersistedNode>;
  references: Map<number, number>;
  parents: Map<number, number>;
}
export interface State extends TreeState {
  bases: [PersistedIndex | undefined, PersistedIndex | undefined];
  baseBytes: [number, number];
  journals: Map<number, Journal>;
  journalBytes: Map<number, number>;
  journalKeys: IDBValidKey[];
  payloadKeys: Set<string>;
  /** Payload sizes named by `nodes`, `bases` and `journals`, kept with every change to them. */
  payloadSizes: PayloadSizes;
  sinceCompaction: number;
}
/** The size of each payload that a node of the current tree, a recovery base or a kept journal
 * names, counted per naming node so a lookup never scans the tree. Validation keeps every node
 * naming one key at the size of its stored manifest. */
export class PayloadSizes {
  private readonly entries = new Map<string, { size: number; count: number }>();
  add(nodes: Iterable<PersistedNode>): void {
    for (const node of nodes) {
      if (node.data === undefined) continue;
      const entry = this.entries.get(node.data);
      if (entry) entry.count++;
      else this.entries.set(node.data, { size: node.size, count: 1 });
    }
  }
  remove(nodes: Iterable<PersistedNode>): void {
    for (const node of nodes) {
      if (node.data === undefined) continue;
      const entry = this.entries.get(node.data);
      if (entry && --entry.count === 0) this.entries.delete(node.data);
    }
  }
  size(key: string): number | undefined {
    return this.entries.get(key)?.size;
  }
  has(key: string): boolean {
    return this.entries.has(key);
  }
}
export interface CommittedTransaction {
  group: PreparedDurableGroup;
  envelope: CommitEnvelope;
  expected: ChecksummedRecord;
  control: NativeCommitControl;
}
export function request<T>(value: IDBRequest<T>): Promise<T> {
  const result = new Promise<T>((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error ?? new Error("IndexedDB request failed"));
  });
  void result.catch(() => {});
  return result;
}
/** Every string key in the data store, which in chunked formats names a payload manifest. Keys
 * order numbers, dates, strings, binary, arrays: the empty binary key is the least binary key, so
 * values under invalid number, date or binary keys are never loaded. Layout validation still
 * rejects those keys from the key listing. */
export function completed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}
