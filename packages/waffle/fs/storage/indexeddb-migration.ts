import {
  STAGED_FORMAT,
  StagingCapacity,
  commitRoots,
  decodeCommit,
  encodeCommit,
  invalidCommit,
  type CommitEnvelope,
} from "../safe-staging.js";
import {
  chunkError,
  copyLegacyChunks,
  preparePayload,
  type ChunkManifest,
} from "./indexeddb-chunks.js";
import { INDEXEDDB_FORMAT, LEGACY_STAGED_FORMAT } from "../vfs-format.js";
import {
  LEGACY_NAMESPACE_METADATA_POLICY,
  RAW_BYTES_NAMESPACE_METADATA_POLICY,
} from "../namespace-budget.js";
import {
  exclusiveMaintenanceLock,
  holdLock,
  type StorageLockManager,
} from "../storage-maintenance.js";
import { VfsError } from "../vfs.js";
import {
  measurePersistedIndexWireBytes,
  metadataCapacityError,
  recordJsonBytes,
  recordWithinDecodeBounds,
  validatePersistedIndex,
  validInteger,
  type ChecksummedRecord,
  type PersistenceBatch,
  type PersistedIndex,
} from "../storage.js";
import {
  INDEXEDDB_SCHEMA_VERSION,
  IndexedDBStorageBusyError,
  IndexedDBStorageMissingError,
  NativeDatabaseOpening,
  NativeUpgradeOpening,
  completed,
  hasExpectedStores,
  request,
  type IndexedDBStorageOptions,
  type Journal,
  type State,
  type TreeState,
} from "./indexeddb-open.js";
import {
  applyChanges,
  decodeIndex,
  decodeJournalRecord,
  encodeSelection,
  formatAndManifests,
  hasPayloads,
  isChunkedFormat,
  isLegacyOrdinaryFormat,
  matchPayloadSizes,
  recoveryDecodeLimits,
  referenceIndex,
  snapshotSlot,
  stageChanges,
  validateChunks,
  validateDatabaseLayout,
  type RecoveryDecodeLimits,
  type StagedChanges,
} from "./indexeddb-records.js";

type ExistingDatabaseStatus = "ready" | "needs-migration" | "incompatible";
export async function classifyExistingDatabase(
  db: IDBDatabase,
  committedMode: boolean,
  signal?: AbortSignal,
): Promise<ExistingDatabaseStatus> {
  signal?.throwIfAborted();
  if (db.version > INDEXEDDB_SCHEMA_VERSION || !hasExpectedStores(db)) return "incompatible";
  const { format, hasFormatKey } = await runMigrationTx(
    db,
    "metadata",
    "readonly",
    signal,
    (tx) => {
      const store = tx.objectStore("metadata");
      const valueReq = request(store.get("format"));
      const keyReq =
        typeof store.getKey === "function"
          ? request(store.getKey("format")).then((key) => key !== undefined)
          : Promise.resolve(false);
      return Promise.all([valueReq, keyReq]).then(([format, hasFormatKey]) => ({
        format,
        hasFormatKey,
      }));
    },
  );
  if (format === undefined && hasFormatKey) return "incompatible";
  if (!committedMode) {
    if (db.version === INDEXEDDB_SCHEMA_VERSION) {
      if (format === INDEXEDDB_FORMAT) return "ready";
      return isLegacyOrdinaryFormat(format) ? "needs-migration" : "incompatible";
    }
    if (db.version === 1) {
      return isLegacyOrdinaryFormat(format) ? "needs-migration" : "incompatible";
    }
    return "incompatible";
  }
  if (db.version === INDEXEDDB_SCHEMA_VERSION && format === STAGED_FORMAT) return "ready";
  if (format === LEGACY_STAGED_FORMAT) return "needs-migration";
  if (format !== undefined) return "incompatible";
  const [metadataKeys, journalKeys, dataKeys] = await runMigrationTx(
    db,
    ["metadata", "journal", "data"],
    "readonly",
    signal,
    (tx) =>
      Promise.all([
        request(tx.objectStore("metadata").getAllKeys()),
        request(tx.objectStore("journal").getAllKeys()),
        request(tx.objectStore("data").getAllKeys()),
      ]),
  );
  const emptyStaged =
    !metadataKeys.includes("format") &&
    metadataKeys.every((key) => key === "epoch" || key === "lastExclusiveEpoch") &&
    journalKeys.length === 0 &&
    dataKeys.length === 0;
  if (!emptyStaged) return "incompatible";
  return db.version === INDEXEDDB_SCHEMA_VERSION ? "ready" : "needs-migration";
}
async function readMigrationSnapshot(db: IDBDatabase, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const tx = db.transaction(["metadata", "journal", "data"], "readonly");
  const abort = () => {
    try {
      tx.abort();
    } catch {}
  };
  const settled = completed(tx);
  void settled.catch(() => {});
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const metadata = tx.objectStore("metadata");
    const journal = tx.objectStore("journal");
    const data = tx.objectStore("data");
    const result = await Promise.all([
      request(metadata.get(0)),
      request(metadata.get(1)),
      request(metadata.getAllKeys()),
      request(journal.getAll()),
      request(journal.getAllKeys()),
      request(data.getAllKeys()),
      formatAndManifests(metadata, data),
      request(metadata.get("commit")),
      request(metadata.get("active")),
      request(metadata.get("epoch")),
      settled,
    ]);
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    abort();
    signal?.throwIfAborted();
    throw error;
  } finally {
    await settled.catch(() => {});
    signal?.removeEventListener("abort", abort);
  }
}
async function runMigrationTx<T>(
  db: IDBDatabase,
  stores: string | string[],
  mode: IDBTransactionMode,
  signal: AbortSignal | undefined,
  work: (tx: IDBTransaction) => Promise<T> | T,
): Promise<T> {
  signal?.throwIfAborted();
  const tx =
    mode === "readwrite"
      ? db.transaction(stores, mode, { durability: "strict" })
      : db.transaction(stores, mode);
  const abort = () => {
    try {
      tx.abort();
    } catch {}
  };
  const settled = completed(tx);
  void settled.catch(() => {});
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const result = await work(tx);
    await settled;
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    abort();
    signal?.throwIfAborted();
    throw error;
  } finally {
    await settled.catch(() => {});
    signal?.removeEventListener("abort", abort);
  }
}
async function prepareLegacyChunks(
  db: IDBDatabase,
  keys: readonly IDBValidKey[],
  signal?: AbortSignal,
): Promise<Map<string, ChunkManifest>> {
  const strings = new Set(keys.filter((key): key is string => typeof key === "string"));
  for (const key of keys) {
    if (typeof key === "string") continue;
    if (
      !Array.isArray(key) ||
      key.length !== 2 ||
      typeof key[0] !== "string" ||
      !strings.has(key[0]) ||
      !validInteger(key[1])
    )
      chunkError(String(key));
  }
  const manifests = new Map<string, ChunkManifest>();
  for (const key of strings) {
    const value = await runMigrationTx(db, "data", "readonly", signal, (tx) =>
      request(tx.objectStore("data").get(key)),
    );
    if (!(value instanceof Uint8Array)) chunkError(key);
    const prepared = await preparePayload(value, signal);
    signal?.throwIfAborted();
    await runMigrationTx(db, "data", "readwrite", signal, (tx) => {
      copyLegacyChunks(tx.objectStore("data"), key, prepared);
    });
    manifests.set(key, prepared.manifest);
  }
  return manifests;
}
function journalWindowBudget(limits: RecoveryDecodeLimits): number {
  return Math.max(0, Math.floor(limits.maxJournalTotalBytes / 2) - limits.bounds.maxJsonBytes);
}

function newestBaseGeneration(bases: State["bases"]): number {
  let newest = -1;
  for (const base of bases) {
    if (base && base.generation > newest) newest = base.generation;
  }
  return newest;
}

function newestBaseRecordBytes(bases: State["bases"], baseBytes: State["baseBytes"]): number {
  let newest = -1;
  let bytes = 0;
  for (const slot of [0, 1] as const) {
    const base = bases[slot];
    if (base && base.generation > newest) {
      newest = base.generation;
      bytes = baseBytes[slot];
    }
  }
  return bytes;
}

function journalOverflowError(committedMode: boolean): never {
  if (committedMode) invalidCommit();
  throw new VfsError(
    "INVALID_VFS_FORMAT",
    "indexeddb",
    "Existing filesystem storage journal metadata exceeds recovery bound",
  );
}

interface JournalCandidate {
  readonly key: IDBValidKey;
  readonly value: unknown;
  readonly bytes: number;
}

function selectJournalCandidates(
  journalValues: readonly unknown[],
  journalKeys: readonly IDBValidKey[],
  bases: State["bases"],
  allowLegacy: boolean,
  limits: RecoveryDecodeLimits,
): JournalCandidate[] {
  const candidates: JournalCandidate[] = [];
  let totalBytes = 0;
  for (let i = 0; i < journalValues.length; i++) {
    const value = journalValues[i];
    if (!recordWithinDecodeBounds(value, limits.bounds)) continue;
    const bytes = recordJsonBytes(value);
    totalBytes += bytes;
    candidates.push({ key: journalKeys[i]!, value, bytes });
  }
  if (totalBytes <= limits.maxJournalTotalBytes) return candidates;
  const newestBase = newestBaseGeneration(bases);
  if (allowLegacy && newestBase >= 0) {
    const tail: JournalCandidate[] = [];
    let tailBytes = 0;
    for (const item of candidates) {
      if (typeof item.key !== "number" || item.key <= newestBase) continue;
      tailBytes += item.bytes;
      tail.push(item);
    }
    if (tailBytes <= limits.maxJournalTotalBytes) return tail;
  }
  journalOverflowError(limits.committedMode);
}

export async function decodeBasesAndJournals(
  first: unknown,
  second: unknown,
  journalValues: readonly unknown[],
  journalKeys: readonly IDBValidKey[],
  available: ReadonlySet<string>,
  physical: Map<string, ChunkManifest> | undefined,
  allowLegacy: boolean,
  limits: RecoveryDecodeLimits,
  signal?: AbortSignal,
  strictSizeMatch = false,
): Promise<{
  bases: State["bases"];
  baseBytes: State["baseBytes"];
  journals: Map<number, Journal>;
  journalBytes: Map<number, number>;
}> {
  const decoded = await Promise.all([
    decodeIndex(first, allowLegacy, limits.bounds),
    decodeIndex(second, allowLegacy, limits.bounds),
  ]);
  signal?.throwIfAborted();
  const bases: State["bases"] = [decoded[0], decoded[1]];
  const baseBytes: State["baseBytes"] = [
    decoded[0] ? recordJsonBytes(first) : 0,
    decoded[1] ? recordJsonBytes(second) : 0,
  ];
  for (const slot of [0, 1] as const) {
    if (!bases[slot]) continue;
    const hasAll = hasPayloads(bases[slot]!.nodes, available);
    const sizeMatches = matchPayloadSizes(bases[slot]!.nodes, physical);
    if (strictSizeMatch && hasAll && !sizeMatches) {
      throw new VfsError(
        "INVALID_VFS_FORMAT",
        "indexeddb",
        "Existing filesystem storage is corrupt; payload size mismatch",
      );
    }
    if (!hasAll || !sizeMatches) {
      bases[slot] = undefined;
      baseBytes[slot] = 0;
    }
  }
  const selected = selectJournalCandidates(journalValues, journalKeys, bases, allowLegacy, limits);
  const journals = new Map<number, Journal>();
  const journalBytes = new Map<number, number>();
  await Promise.all(
    selected.map(async ({ key, value, bytes }) => {
      const entry = await decodeJournalRecord(value, allowLegacy, limits.bounds);
      if (!entry || entry.generation !== key) return;
      const hasAll = hasPayloads(entry.upserts, available);
      const sizeMatches = matchPayloadSizes(entry.upserts, physical);
      if (strictSizeMatch && hasAll && !sizeMatches) {
        throw new VfsError(
          "INVALID_VFS_FORMAT",
          "indexeddb",
          "Existing filesystem storage is corrupt; payload size mismatch",
        );
      }
      if (hasAll && sizeMatches) {
        journals.set(entry.generation, entry);
        journalBytes.set(entry.generation, bytes);
      }
    }),
  );
  signal?.throwIfAborted();
  return { bases, baseBytes, journals, journalBytes };
}
async function validateLegacyCommittedHead(
  storedCommit: unknown,
  active: unknown,
  epoch: unknown,
  newest: PersistedIndex | undefined,
  physical: Map<string, ChunkManifest> | undefined,
  journalKeys: readonly IDBValidKey[],
  dataKeys: readonly IDBValidKey[],
): Promise<CommitEnvelope> {
  const envelope = await decodeCommit(storedCommit, LEGACY_NAMESPACE_METADATA_POLICY);
  const currentEpoch = validInteger(epoch) ? epoch : 0;
  if (
    envelope.head.epoch < 1 ||
    (currentEpoch > 0 && envelope.head.epoch > currentEpoch) ||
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
  for (const [key, size] of commitRoots(envelope)) {
    if (physical?.get(key)?.size !== size) invalidCommit();
  }
  return envelope;
}
async function reconcileMigratedRecords(
  bases: State["bases"],
  journals: ReadonlyMap<number, Journal>,
  newest: PersistedIndex | undefined,
  committedMode: boolean,
): Promise<{
  encodedBases: [ChecksummedRecord | undefined, ChecksummedRecord | undefined];
  encodedJournals: Map<number, ChecksummedRecord>;
}> {
  const targetLimits = recoveryDecodeLimits(committedMode, true);
  const maxRecord = targetLimits.bounds.maxJsonBytes;
  const windowLimit = journalWindowBudget(targetLimits);
  const encodedBases: [ChecksummedRecord | undefined, ChecksummedRecord | undefined] = [
    bases[0] ? await encodeSelection(bases[0]) : undefined,
    bases[1] ? await encodeSelection(bases[1]) : undefined,
  ];
  const encodedJournals = new Map<number, ChecksummedRecord>();
  await Promise.all(
    Array.from(journals.entries()).map(async ([generation, entry]) => {
      encodedJournals.set(generation, await encodeSelection(entry));
    }),
  );
  const newestBase = newestBaseGeneration(bases);
  let totalJournalBytes = 0;
  let tailJournalBytes = 0;
  let oversizedJournal = false;
  for (const [generation, encoded] of encodedJournals) {
    const size = encoded.json.length * 2;
    if (size > maxRecord) oversizedJournal = true;
    totalJournalBytes += size;
    if (generation > newestBase) tailJournalBytes += size;
  }
  const basesFit = encodedBases.every((base) => !base || base.json.length * 2 <= maxRecord);
  if (
    basesFit &&
    !oversizedJournal &&
    totalJournalBytes <= targetLimits.maxJournalTotalBytes &&
    tailJournalBytes <= windowLimit
  ) {
    return { encodedBases, encodedJournals };
  }
  if (!newest) journalOverflowError(committedMode);
  const encodedNewest = await encodeSelection(newest);
  if (encodedNewest.json.length * 2 > maxRecord) {
    if (committedMode) invalidCommit();
    throw new VfsError(
      "INVALID_VFS_FORMAT",
      "indexeddb",
      "Migrated IndexedDB snapshot metadata exceeds durable recovery bound",
    );
  }
  const keptBases: [ChecksummedRecord | undefined, ChecksummedRecord | undefined] = [
    encodedBases[0] && encodedBases[0].json.length * 2 <= maxRecord ? encodedBases[0] : undefined,
    encodedBases[1] && encodedBases[1].json.length * 2 <= maxRecord ? encodedBases[1] : undefined,
  ];
  const validBaseRefs: State["bases"] = [
    keptBases[0] ? bases[0] : undefined,
    keptBases[1] ? bases[1] : undefined,
  ];
  const targetSlot = snapshotSlot(validBaseRefs);
  keptBases[targetSlot] = encodedNewest;
  return { encodedBases: keptBases, encodedJournals: new Map() };
}

async function migrateLegacyDatabase(
  db: IDBDatabase,
  committedMode: boolean,
  signal?: AbortSignal,
): Promise<void> {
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
    epoch,
  ] = await readMigrationSnapshot(db, signal);
  if (!committedMode && format === INDEXEDDB_FORMAT) return;
  if (committedMode && format === STAGED_FORMAT) return;
  const stagedEmpty = validateDatabaseLayout(
    committedMode,
    format,
    metadataKeys,
    journalKeys,
    dataKeys,
    true,
  );
  if (stagedEmpty) return;
  if (
    !committedMode &&
    !metadataKeys.includes(0) &&
    !metadataKeys.includes(1) &&
    journalKeys.length === 0 &&
    dataKeys.length === 0
  ) {
    await runMigrationTx(db, "metadata", "readwrite", signal, (tx) => {
      tx.objectStore("metadata").put(INDEXEDDB_FORMAT, "format");
    });
    return;
  }
  const preparedManifests = isChunkedFormat(format)
    ? undefined
    : await prepareLegacyChunks(db, dataKeys, signal);
  const physical = preparedManifests ?? (manifests && validateChunks(dataKeys, manifests));
  const available = physical ? new Set(physical.keys()) : new Set<string>();
  const { bases, journals } = await decodeBasesAndJournals(
    first,
    second,
    journalValues,
    journalKeys,
    available,
    physical,
    true,
    recoveryDecodeLimits(committedMode, false),
    signal,
    preparedManifests !== undefined,
  );
  const newest = recoverIndex(bases, journals, available);
  let encodedCommit: ChecksummedRecord | undefined;
  if (committedMode) {
    const envelope = await validateLegacyCommittedHead(
      storedCommit,
      active,
      epoch,
      newest,
      physical,
      journalKeys,
      dataKeys,
    );
    encodedCommit = await encodeCommit(envelope, RAW_BYTES_NAMESPACE_METADATA_POLICY);
  } else if (!newest) {
    throw new VfsError(
      "INVALID_VFS_FORMAT",
      "indexeddb",
      "Existing filesystem storage is corrupt; no valid snapshot can be recovered",
    );
  }
  const { encodedBases, encodedJournals } = await reconcileMigratedRecords(
    bases,
    journals,
    newest,
    committedMode,
  );
  await runMigrationTx(db, ["metadata", "journal", "data"], "readwrite", signal, (tx) => {
    const metadataStore = tx.objectStore("metadata");
    const journalStore = tx.objectStore("journal");
    const dataStore = tx.objectStore("data");
    if (preparedManifests) {
      for (const [key, manifest] of preparedManifests) dataStore.put(manifest, key);
    }
    for (const slot of [0, 1] as const) {
      if (encodedBases[slot]) metadataStore.put(encodedBases[slot], slot);
      else if (metadataKeys.includes(slot)) metadataStore.delete(slot);
    }
    for (const key of journalKeys) {
      if (typeof key !== "number" || !encodedJournals.has(key)) journalStore.delete(key);
    }
    for (const [generation, encoded] of encodedJournals) journalStore.put(encoded, generation);
    if (encodedCommit) metadataStore.put(encodedCommit, "commit");
    metadataStore.put(committedMode ? STAGED_FORMAT : INDEXEDDB_FORMAT, "format");
  });
}
export async function ensureUpgradedAndMigrated(
  factory: IDBFactory,
  locks: StorageLockManager,
  name: string,
  options: IndexedDBStorageOptions,
  committedMode: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const wait = options.whenBusy !== "ifAvailable";
  const maintenance = await exclusiveMaintenanceLock(locks, name, wait, signal, options.onWaiting);
  if (maintenance === "busy") throw new IndexedDBStorageBusyError();
  let writer: Awaited<ReturnType<typeof holdLock>>;
  try {
    const writerLockOptions = wait
      ? { mode: "exclusive" as const, signal }
      : { mode: "exclusive" as const, ifAvailable: true as const };
    writer = await holdLock(
      locks,
      `bun-wasm:filesystem:indexeddb:${name}`,
      writerLockOptions,
      signal,
    );
  } catch (error) {
    await maintenance.release().catch(() => {});
    throw error;
  }
  if (writer === "busy") {
    await maintenance.release().catch(() => {});
    throw new IndexedDBStorageBusyError();
  }
  const ownedWriter = writer;
  const debts: Promise<void>[] = [];
  const trackDebt = (debt: Promise<void>) => {
    debts.push(debt);
    options.retainOpeningDebt?.(debt);
  };
  const releaseAll = async () => {
    await ownedWriter.release().catch(() => {});
    await maintenance.release().catch(() => {});
  };
  const releaseAfterDebts = (awaitDebt: boolean): Promise<void> => {
    const retirement = Promise.allSettled(debts).then(releaseAll, releaseAll);
    options.retainOpeningDebt?.(retirement);
    if (awaitDebt) return retirement;
    void retirement.catch(() => {});
    return Promise.resolve();
  };
  if (options.createIfMissing === false) {
    const check = new NativeDatabaseOpening(factory, name, signal, undefined, {
      retainOpeningDebt: trackDebt,
    });
    let existing: IDBDatabase | undefined;
    try {
      existing = await check.ready;
    } catch (error) {
      await check.retire().catch(() => {});
      await releaseAfterDebts(false);
      throw error;
    }
    await check.retire().catch(() => {});
    if (!existing) {
      await releaseAfterDebts(true);
      throw new IndexedDBStorageMissingError();
    }
  }
  const upgrade = new NativeUpgradeOpening(
    factory,
    name,
    committedMode,
    false,
    signal,
    options.retainOpeningDebt,
  );
  let db: IDBDatabase | "retry";
  try {
    db = await upgrade.ready;
  } catch (error) {
    const retirement = upgrade.settled.then(releaseAll, releaseAll);
    options.retainOpeningDebt?.(retirement);
    void retirement.catch(() => {});
    throw error;
  }
  if (db === "retry") {
    await upgrade.settled.catch(() => {});
    await releaseAll();
    return;
  }
  db.onversionchange = () => {
    try {
      db.close();
    } catch {}
  };
  try {
    await migrateLegacyDatabase(db, committedMode, signal);
  } finally {
    upgrade.retire();
    await upgrade.settled.catch(() => {});
    await releaseAll();
  }
}

export async function openOrFailMissingDatabase(
  factory: IDBFactory,
  locks: StorageLockManager,
  name: string,
  options: IndexedDBStorageOptions,
  committedMode: boolean,
  signal?: AbortSignal,
): Promise<void> {
  if (options.createIfMissing === false) throw new IndexedDBStorageMissingError();
  await createFreshDatabase(factory, locks, name, options, committedMode, signal);
}

export function throwIncompatibleDatabase(committedMode: boolean): never {
  if (committedMode) invalidCommit();
  throw new VfsError(
    "INVALID_VFS_FORMAT",
    "indexeddb",
    "Incompatible IndexedDB database schema or format",
  );
}

async function createFreshDatabase(
  factory: IDBFactory,
  locks: StorageLockManager,
  name: string,
  options: IndexedDBStorageOptions,
  committedMode: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const wait = options.whenBusy !== "ifAvailable";
  const maintenance = await exclusiveMaintenanceLock(locks, name, wait, signal, options.onWaiting);
  if (maintenance === "busy") throw new IndexedDBStorageBusyError();
  const debts: Promise<void>[] = [];
  const trackDebt = (debt: Promise<void>) => {
    debts.push(debt);
    options.retainOpeningDebt?.(debt);
  };
  const releaseMaintenance = (awaitDebt: boolean): Promise<void> => {
    const retirement = Promise.allSettled(debts).then(() => maintenance.release());
    options.retainOpeningDebt?.(retirement);
    if (awaitDebt) return retirement;
    void retirement.catch(() => {});
    return Promise.resolve();
  };
  let recheck: NativeDatabaseOpening | undefined;
  try {
    recheck = new NativeDatabaseOpening(factory, name, signal, undefined, {
      retainOpeningDebt: trackDebt,
    });
    const existing = await recheck.ready;
    await recheck.retire();
    recheck = undefined;
    if (existing) {
      await releaseMaintenance(true);
      return;
    }
  } catch (error) {
    await recheck?.retire().catch(() => {});
    await releaseMaintenance(false);
    throw error;
  }
  const created = new NativeUpgradeOpening(factory, name, committedMode, true, signal, trackDebt);
  try {
    await created.ready;
  } catch (error) {
    await releaseMaintenance(false);
    throw error;
  }
  created.retire();
  await created.settled.catch(() => {});
  await releaseMaintenance(true);
}

function materializeCandidateIndex(
  old: State | undefined,
  staged: StagedChanges,
  batch: PersistenceBatch,
): PersistedIndex {
  const nodes = new Map(old?.nodes);
  for (const ino of staged.removes) nodes.delete(ino);
  for (const [ino, node] of staged.upserts) nodes.set(ino, node);
  const index: PersistedIndex = {
    version: 1,
    generation: batch.generation,
    root: batch.root,
    ...(batch.publication ? { publication: batch.publication } : {}),
    nodes: Array.from(nodes.values()),
  };
  validatePersistedIndex(index);
  return index;
}

function liveJournalTotals(
  old: State | undefined,
  discarded: ReadonlySet<IDBValidKey>,
  newestBaseGen: number,
): { totalBytes: number; windowBytes: number } {
  if (!old) return { totalBytes: 0, windowBytes: 0 };
  let totalBytes = 0;
  let windowBytes = 0;
  for (const [gen, bytes] of old.journalBytes) {
    if (discarded.has(gen)) continue;
    totalBytes += bytes;
    if (gen > newestBaseGen) windowBytes += bytes;
  }
  return { totalBytes, windowBytes };
}

function sumJournalBytesAfter(
  old: State | undefined,
  discarded: ReadonlySet<IDBValidKey>,
  cutoff: number,
): number {
  if (!old) return 0;
  let total = 0;
  for (const [gen, bytes] of old.journalBytes) {
    if (!discarded.has(gen) && gen > cutoff) total += bytes;
  }
  return total;
}

interface IndexedDBCommitPlan {
  readonly compact: boolean;
  readonly entry: Journal | undefined;
  readonly encodedJournal: ChecksummedRecord | undefined;
  readonly nextJournalBytes: number;
  readonly encodedSnapshot: ChecksummedRecord | undefined;
  readonly bases: State["bases"];
  readonly baseBytes: State["baseBytes"];
  readonly slot: 0 | 1;
  readonly cutoff: number;
}

export async function planIndexedDBCommit(
  old: State | undefined,
  batch: PersistenceBatch,
  staged: StagedChanges,
  discarded: ReadonlySet<IDBValidKey>,
  compactEvery: number,
  committedMode: boolean,
): Promise<IndexedDBCommitPlan> {
  const limits = recoveryDecodeLimits(committedMode, true);
  const maxRecord = limits.bounds.maxJsonBytes;
  const failCapacity = (): never => {
    throw committedMode ? new StagingCapacity() : metadataCapacityError();
  };
  let entry: Journal | undefined = old && {
    version: 1,
    previous: old.generation,
    generation: batch.generation,
    root: batch.root,
    upserts: batch.upserts,
    removes: batch.removes,
    publication: batch.publication,
  };
  let encodedJournal = entry && (await encodeSelection(entry));
  let nextJournalBytes = encodedJournal ? encodedJournal.json.length * 2 : 0;
  if (nextJournalBytes > maxRecord) failCapacity();

  const newestBaseGen = old ? newestBaseGeneration(old.bases) : -1;
  const { totalBytes, windowBytes } = liveJournalTotals(old, discarded, newestBaseGen);
  const windowLimit = journalWindowBudget(limits);
  const compact =
    !old ||
    old.sinceCompaction + 1 >= compactEvery ||
    windowBytes + nextJournalBytes > windowLimit ||
    totalBytes + nextJournalBytes > limits.maxJournalTotalBytes;

  const bases: State["bases"] = old ? [old.bases[0], old.bases[1]] : [undefined, undefined];
  const baseBytes: State["baseBytes"] = old ? [old.baseBytes[0], old.baseBytes[1]] : [0, 0];
  let slot: 0 | 1 = 0;
  let encodedSnapshot: ChecksummedRecord | undefined;
  let cutoff = -1;

  if (compact) {
    const snapshot = materializeCandidateIndex(old, staged, batch);
    encodedSnapshot = await encodeSelection(snapshot);
    const snapshotBytes = encodedSnapshot.json.length * 2;
    if (snapshotBytes > maxRecord) failCapacity();
    slot = snapshotSlot(bases);
    bases[slot] = snapshot;
    baseBytes[slot] = snapshotBytes;
    cutoff = Math.min(
      ...bases.filter((base): base is PersistedIndex => !!base).map((base) => base.generation),
    );
    const retainedBytes = sumJournalBytesAfter(old, discarded, cutoff) + nextJournalBytes;
    if (retainedBytes > limits.maxJournalTotalBytes) {
      cutoff = batch.generation;
      entry = undefined;
      encodedJournal = undefined;
      nextJournalBytes = 0;
    }
  } else {
    const baseSize = newestBaseRecordBytes(old.bases, old.baseBytes);
    if (baseSize + windowBytes + nextJournalBytes > maxRecord) {
      const candidate = materializeCandidateIndex(old, staged, batch);
      if (measurePersistedIndexWireBytes(candidate) > maxRecord) failCapacity();
    }
  }
  return {
    compact,
    entry,
    encodedJournal,
    nextJournalBytes,
    encodedSnapshot,
    bases,
    baseBytes,
    slot,
    cutoff,
  };
}

/** Recover newest-first, copying the full tree only for a candidate with a complete chain. */
export function recoverIndex(
  bases: readonly (PersistedIndex | undefined)[],
  journals: ReadonlyMap<number, Journal>,
  payloadKeys: ReadonlySet<string>,
): PersistedIndex | undefined {
  const generations = Array.from(
    new Set(
      Array.from(journals.keys()).concat(bases.flatMap((base) => (base ? [base.generation] : []))),
    ),
  );
  generations.sort((a, b) => b - a);
  for (const generation of generations) {
    let current = generation;
    let base = bases.find((base) => base?.generation === current);
    const chain: Journal[] = [];
    while (!base) {
      const entry = journals.get(current);
      if (!entry || entry.previous >= current || !hasPayloads(entry.upserts, payloadKeys)) break;
      chain.push(entry);
      current = entry.previous;
      base = bases.find((base) => base?.generation === current);
    }
    if (!base) continue;
    const nodes = new Map(base.nodes.map((node) => [node.ino, node]));
    const tree: TreeState = {
      generation: base.generation,
      root: base.root,
      publication: base.publication,
      nodes,
      ...referenceIndex(nodes.values()),
    };
    chain.reverse();
    try {
      for (const entry of chain) applyChanges(tree, stageChanges(tree, entry), entry);
      const index: PersistedIndex = {
        version: 1,
        generation: tree.generation,
        root: tree.root,
        ...(tree.publication ? { publication: tree.publication } : {}),
        nodes: Array.from(nodes.values()),
      };
      validatePersistedIndex(index);
      return index;
    } catch {
      /* Invalid graph: try the next older committed chain, never an empty tree. */
    }
  }
  return undefined;
}

/** One lock-owning connection. Writes are strict atomic transactions, never in-place payload edits. */
