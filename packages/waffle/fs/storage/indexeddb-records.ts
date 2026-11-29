import { STAGED_FORMAT, invalidCommit, sameRecord } from "./safe-staging.js";
import {
  CHUNK_SIZE,
  chunkChecksum,
  chunkError,
  chunkLength,
  parseChunk,
  parseManifest,
  type ChunkManifest,
  type IndexedDBRange,
} from "./indexeddb-chunks.js";
import {
  INDEXEDDB_FORMAT,
  INDEXEDDB_WORKSPACE_OWNER_KEY,
  LEGACY_INDEXEDDB_CHUNKS_V2_FORMAT,
  LEGACY_INDEXEDDB_V1_FORMAT,
  LEGACY_STAGED_FORMAT,
} from "../vfs-format.js";
import { type StorageLockManager } from "../storage-maintenance.js";
import {
  LEGACY_NAMESPACE_METADATA_POLICY,
  RAW_BYTES_NAMESPACE_METADATA_POLICY,
} from "./namespace-budget.js";
import { VfsError } from "../vfs.js";
import {
  PERSISTED_RAW_ENCODING,
  PayloadCorruption,
  decodeBoundedRecord,
  decodePersistedIndexRecord,
  decodePersistedNodeWire,
  decodePublicationWire,
  encodePersistedNodeWire,
  encodePublicationWire,
  encodeSnapshotWire,
  recordJsonBytes,
  encodeRecord,
  validatePersistedNode,
  validInteger,
  type ChecksummedRecord,
  type CheckpointPublication,
  type PersistenceBatch,
  type PersistedIndex,
  type PersistedNode,
  type RecordDecodeBounds,
} from "../storage.js";
import {
  type CommittedTransaction,
  type IndexedDBStorageOptions,
  type Journal,
  type State,
  type TreeState,
} from "./indexeddb-open.js";

export function isChunkedFormat(format: unknown): boolean {
  return (
    format === INDEXEDDB_FORMAT ||
    format === STAGED_FORMAT ||
    format === LEGACY_INDEXEDDB_CHUNKS_V2_FORMAT ||
    format === LEGACY_STAGED_FORMAT
  );
}
export function isLegacyOrdinaryFormat(format: unknown): boolean {
  return (
    format === undefined ||
    format === LEGACY_INDEXEDDB_V1_FORMAT ||
    format === LEGACY_INDEXEDDB_CHUNKS_V2_FORMAT
  );
}
export function validateDatabaseLayout(
  committed: boolean,
  format: unknown,
  keys: IDBValidKey[],
  journalKeys: IDBValidKey[],
  dataKeys: IDBValidKey[],
  allowLegacy = false,
): boolean {
  const empty =
    committed &&
    !keys.includes("format") &&
    keys.every((key) => key === "epoch" || key === "lastExclusiveEpoch") &&
    !journalKeys.length &&
    !dataKeys.length;
  const validCommittedFormat =
    format === STAGED_FORMAT || (allowLegacy && format === LEGACY_STAGED_FORMAT);
  if (committed && !empty && !validCommittedFormat) invalidCommit();
  const markedWorkspace = keys.includes(INDEXEDDB_WORKSPACE_OWNER_KEY);
  const validOrdinaryFormat =
    format === INDEXEDDB_FORMAT ||
    (allowLegacy && !markedWorkspace && isLegacyOrdinaryFormat(format));
  if (!committed && (markedWorkspace || keys.includes("format")) && !validOrdinaryFormat)
    throw new VfsError(
      "INVALID_VFS_FORMAT",
      "indexeddb",
      "Incompatible IndexedDB filesystem format identity",
    );
  const allowed: IDBValidKey[] = [
    0,
    1,
    "epoch",
    "lastExclusiveEpoch",
    "active",
    "format",
    "identity",
  ];
  if (committed) allowed.push("commit");
  if (!committed) allowed.push(INDEXEDDB_WORKSPACE_OWNER_KEY);
  if (keys.some((key) => !allowed.includes(key)))
    throw new VfsError("INVALID_VFS_FORMAT", "indexeddb", "Incompatible IndexedDB metadata layout");
  return empty;
}
export function requiredPayloads(
  nodes: Iterable<PersistedNode>,
  durable: ReadonlyMap<string, number>,
): Map<string, number> {
  const expected = new Map(durable);
  for (const node of nodes) {
    if (node.data === undefined) continue;
    if (expected.has(node.data) && expected.get(node.data) !== node.size) metadataError();
    expected.set(node.data, node.size);
  }
  return expected;
}
export function transactionFailure(
  tx: IDBTransaction,
  ownership: unknown,
  failure: { cause: unknown } | undefined,
  committed?: CommittedTransaction,
): unknown {
  if (committed && failure) return failure.cause;
  return (
    ownership ??
    failure?.cause ??
    committed?.control.abortReason ??
    tx.error ??
    new Error("Filesystem transaction aborted")
  );
}
export function checkCommitHead(
  tx: IDBTransaction,
  committed: CommittedTransaction,
  checked: () => void,
  abort: (error: unknown) => void,
): void {
  const head = tx.objectStore("metadata").get("commit");
  head.onsuccess = () => {
    if (!sameRecord(head.result, committed.expected)) {
      abort(new Error("Staged commit head changed"));
      return;
    }
    checked();
  };
}
export function snapshotSlot(bases: State["bases"]): 0 | 1 {
  if (!bases[0]) return 0;
  if (!bases[1]) return 1;
  return bases[0].generation <= bases[1].generation ? 0 : 1;
}
function metadataError(): never {
  throw new VfsError("INVALID_VFS_FORMAT", "indexeddb", "Invalid persisted filesystem metadata");
}
function manifestKeyRange(): IDBKeyRange {
  return IDBKeyRange.bound("", new ArrayBuffer(0), false, true);
}
/** Pairs a bulk manifest read; each result is read once (see formatAndManifests). */
function pairManifests(
  names: readonly IDBValidKey[],
  records: readonly unknown[],
): Map<IDBValidKey, unknown> {
  if (names.length !== records.length)
    throw new VfsError("INVALID_VFS_FORMAT", "indexeddb", "Invalid payload manifests");
  const manifests = new Map<IDBValidKey, unknown>();
  for (const [index, key] of names.entries()) manifests.set(key, records[index]);
  return manifests;
}
interface FormatRecords {
  readonly format: unknown;
  /** Manifest records by payload key, read only for chunked formats. */
  readonly manifests?: ReadonlyMap<IDBValidKey, unknown>;
}
/** Reads the format and, for chunked formats, every manifest in the same snapshot. Legacy
 * formats keep whole payloads at string keys, so those are never read here. */
export function formatAndManifests(
  metadata: IDBObjectStore,
  data: IDBObjectStore,
): Promise<FormatRecords> {
  return new Promise<FormatRecords>((resolve, reject) => {
    const format = metadata.get("format");
    format.onerror = requestFailed(format, reject);
    format.onsuccess = () => {
      if (!isChunkedFormat(format.result)) {
        resolve({ format: format.result });
        return;
      }
      // Placed from the format's success callback, so they read the same snapshot.
      placeManifestReads(data, format.result, resolve, reject);
    };
  });
}
function requestFailed(failure: IDBRequest, reject: (error: unknown) => void): () => void {
  return () => reject(failure.error ?? new Error("IndexedDB request failed"));
}
/** Requests complete in order, so the keys are ready when the values arrive. */
function placeManifestReads(
  data: IDBObjectStore,
  format: unknown,
  resolve: (records: FormatRecords) => void,
  reject: (error: unknown) => void,
): void {
  const range = manifestKeyRange();
  const keys = data.getAllKeys(range);
  const values = data.getAll(range);
  keys.onerror = requestFailed(keys, reject);
  values.onerror = requestFailed(values, reject);
  values.onsuccess = () => {
    // Read each result once: WebKit builds a new array on every `result` access, which made an
    // indexed loop over 17,000 manifests take 6.5 s.
    try {
      resolve({ format, manifests: pairManifests(keys.result, values.result) });
    } catch (error) {
      reject(error);
    }
  };
}
/**
 * The epoch read of a readwrite transaction whose scope holds "metadata": whether the epoch
 * matched, or `undefined` when the transaction ended before reading it. No connection can change
 * the epoch while that transaction holds "metadata", so a match stays current until it ends.
 */
export type EpochWitness = Promise<boolean | undefined>;

/** Settles with `promise`, or rejects with the signal's reason once it aborts. */
export function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

interface ChunkCheck {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly checksum: string;
}
/** One range read in progress: bytes copied as chunks arrive and the checksums still owed. */
export interface PayloadRead {
  readonly key: string;
  readonly range: IndexedDBRange;
  /** The payload size the read expects, when the caller or the index knows it. */
  readonly expectedSize: number | undefined;
  manifest?: ChunkManifest;
  result?: Uint8Array<ArrayBuffer>;
  /** End of the clamped range, and the next chunk index to request. */
  end: number;
  next: number;
  readonly checks: ChunkCheck[];
  /** Chunk requests placed and not yet answered. */
  pending: number;
  failure?: { cause: unknown };
  /** Called once the manifest and every chunk have arrived. */
  arrived: () => void;
  fail: (error: unknown) => void;
}
function corruption<T>(parse: () => T, fallback: string): T {
  try {
    return parse();
  } catch (error) {
    throw new PayloadCorruption(error instanceof Error ? error.message : fallback);
  }
}
/** Chunk gets one read keeps in flight. Each answer places the next from its success callback,
 * so a large read stays one transaction without queueing every chunk at once. */
const CHUNK_READ_WINDOW = 16;
/** Starts the gets for every chunk the range touches in a payload of `size` bytes. */
export function placeChunkReads(store: IDBObjectStore, size: number, read: PayloadRead): void {
  const range = read.range;
  const length = Math.max(0, Math.min(range.length, size - range.offset));
  read.result = new Uint8Array(length);
  read.end = range.offset + length;
  read.next = Math.floor(range.offset / CHUNK_SIZE);
  // An empty range, or one past the end, takes no byte from any chunk.
  if (length) placeMoreChunks(store, read);
}
function placeMoreChunks(store: IDBObjectStore, read: PayloadRead): void {
  while (read.pending < CHUNK_READ_WINDOW && read.next * CHUNK_SIZE < read.end)
    placeChunk(store, read, read.next++);
}
function placeChunk(store: IDBObjectStore, read: PayloadRead, index: number): void {
  read.pending++;
  const get = store.get([read.key, index]);
  get.onsuccess = () => {
    try {
      copyChunk(get.result, index, read);
      read.pending--;
      placeMoreChunks(store, read);
      if (read.pending === 0 && read.manifest) read.arrived();
    } catch (error) {
      read.fail(error);
    }
  };
}
/** Runs first among the read's requests, which complete in the order they were placed. */
export function acceptManifest(store: IDBObjectStore, value: unknown, read: PayloadRead): void {
  const key = read.key;
  if (value === undefined) throw new Error(`Missing filesystem payload: ${key}`);
  const manifest = corruption(() => parseManifest(value, key), "Invalid payload manifest");
  if (read.expectedSize !== undefined && manifest.size !== read.expectedSize)
    throw new PayloadCorruption("Retained payload size mismatch");
  read.manifest = manifest;
  // Without a known size, the chunk requests wait for the manifest, still in this transaction.
  if (read.expectedSize === undefined) placeChunkReads(store, manifest.size, read);
  if (read.pending === 0) read.arrived();
}
/** Copies the chunk's part of the range now and keeps what its checksum covers. A chunk the
 * range covers whole is checked from the copy, so only the two edge chunks stay alive. */
function copyChunk(record: unknown, index: number, read: PayloadRead): void {
  const offset = read.range.offset;
  const length = chunkLength(read.manifest!, index);
  const chunk = corruption(() => parseChunk(record, length, read.key), "Invalid payload chunk");
  const base = index * CHUNK_SIZE;
  const start = Math.max(offset, base);
  const stop = Math.min(read.end, base + length);
  const result = read.result!;
  result.set(chunk.bytes.subarray(start - base, stop - base), start - offset);
  const whole = start === base && stop === base + length;
  read.checks.push({
    checksum: chunk.checksum,
    bytes: whole ? result.subarray(start - offset, stop - offset) : chunk.bytes,
  });
}
/** Digests run concurrently in small batches: digest() copies its input, so a batch bounds the
 * extra memory while the browser overlaps the work. `admit` runs before each batch, so a read
 * that lost its owner or its caller starts no further checksum work. */
const CHECKSUM_BATCH = 16;
export async function verifyChecksums(
  key: string,
  checks: readonly ChunkCheck[],
  admit: () => void,
): Promise<void> {
  for (let start = 0; start < checks.length; start += CHECKSUM_BATCH) {
    admit();
    const batch = checks.slice(start, start + CHECKSUM_BATCH);
    const digests = await Promise.all(batch.map((check) => chunkChecksum(check.bytes)));
    if (digests.some((digest, index) => digest !== batch[index]!.checksum))
      throw new PayloadCorruption(`Invalid filesystem payload chunks: ${key}`);
  }
  admit();
}
export function payloads(nodes: Iterable<PersistedNode>, keys: Set<string>): void {
  for (const node of nodes) if (node.data !== undefined) keys.add(node.data);
}
export function hasPayloads(nodes: readonly PersistedNode[], keys: ReadonlySet<string>): boolean {
  return nodes.every((node) => node.data === undefined || keys.has(node.data));
}
function recoveryManifest(value: unknown, key: string): ChunkManifest | undefined {
  try {
    return parseManifest(value, key);
  } catch {
    return undefined;
  }
}
/** Manifests whose chunk keys are exactly 0 to count - 1. `records` holds every manifest record
 * read in the same snapshot as `keys`. */
export function validateChunks(
  keys: readonly IDBValidKey[],
  records: ReadonlyMap<IDBValidKey, unknown>,
): Map<string, ChunkManifest> {
  const manifests = new Map<string, ChunkManifest>();
  const chunks = new Map<string, Set<number>>();
  for (const key of keys) {
    if (typeof key === "string") {
      const manifest = recoveryManifest(records.get(key), key);
      if (manifest) manifests.set(key, manifest);
      continue;
    }
    if (
      !Array.isArray(key) ||
      key.length !== 2 ||
      typeof key[0] !== "string" ||
      !validInteger(key[1])
    )
      chunkError(String(key));
    const indices = chunks.get(key[0]) ?? new Set<number>();
    indices.add(key[1]);
    chunks.set(key[0], indices);
  }
  for (const [key, manifest] of manifests) {
    const indices = chunks.get(key);
    if ((indices?.size ?? 0) !== manifest.count) {
      manifests.delete(key);
      continue;
    }
    if (indices && Array.from(indices).some((index) => index >= manifest.count))
      manifests.delete(key);
  }
  return manifests;
}
export function referenceIndex(
  nodes: Iterable<PersistedNode>,
): Pick<State, "references" | "parents"> {
  const references = new Map<number, number>(),
    parents = new Map<number, number>();
  for (const node of nodes)
    for (const [, ino] of node.children ?? []) {
      references.set(ino, (references.get(ino) ?? 0) + 1);
      parents.set(ino, node.ino);
    }
  return { references, parents };
}
export async function encodeSelection(
  selection: Journal | PersistedIndex,
): Promise<ChecksummedRecord> {
  if ("nodes" in selection) return encodeRecord(encodeSnapshotWire(selection));
  const publication = selection.publication;
  return encodeRecord({
    ...selection,
    encoding: PERSISTED_RAW_ENCODING,
    upserts: selection.upserts.map(encodePersistedNodeWire),
    ...(publication ? { publication: encodePublicationWire(publication) } : {}),
  });
}
export interface RecoveryDecodeLimits {
  readonly bounds: RecordDecodeBounds;
  readonly maxJournalTotalBytes: number;
  readonly committedMode: boolean;
}

export function recoveryDecodeLimits(
  committedMode: boolean,
  isCurrentFormat: boolean,
): RecoveryDecodeLimits {
  const policy = isCurrentFormat
    ? RAW_BYTES_NAMESPACE_METADATA_POLICY
    : LEGACY_NAMESPACE_METADATA_POLICY;
  const maxJsonBytes = committedMode ? policy.stagingMetadataBytes : policy.recoveryRecordBytes;
  return {
    bounds: isCurrentFormat ? { maxJsonBytes } : { maxJsonBytes, legacyMaxJsonBytes: maxJsonBytes },
    maxJournalTotalBytes: committedMode
      ? policy.stagingRecoveryJournalTotalBytes
      : policy.recoveryJournalTotalBytes,
    committedMode,
  };
}

export async function decodeIndex(
  value: unknown,
  allowLegacy: boolean,
  bounds: RecordDecodeBounds,
): Promise<PersistedIndex | undefined> {
  const record = await decodeBoundedRecord(value, bounds);
  try {
    const decoded = decodePersistedIndexRecord(record);
    if (decoded.legacy && !allowLegacy) return undefined;
    if (
      decoded.legacy &&
      bounds.legacyMaxJsonBytes !== undefined &&
      recordJsonBytes(value) > bounds.legacyMaxJsonBytes
    ) {
      return undefined;
    }
    return decoded.index;
  } catch {
    return undefined;
  }
}
function validateLegacyPublicationShell(value: unknown): void {
  if (value === undefined) return;
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !("kind" in value) ||
    value.kind !== "settled-publication-v1" ||
    !("receipts" in value) ||
    !Array.isArray(value.receipts) ||
    !("changes" in value) ||
    !Array.isArray(value.changes) ||
    !("contentVersions" in value) ||
    !Array.isArray(value.contentVersions)
  ) {
    metadataError();
  }
}
export async function decodeJournalRecord(
  value: unknown,
  allowLegacy: boolean,
  bounds: RecordDecodeBounds,
): Promise<Journal | undefined> {
  const record = await decodeBoundedRecord(value, bounds);
  if (!record || typeof record !== "object" || Array.isArray(record)) return undefined;
  const raw = record as Record<string, unknown>;
  const encoding = raw.encoding;
  if (encoding !== undefined && encoding !== PERSISTED_RAW_ENCODING) return undefined;
  const legacy = encoding === undefined;
  if (legacy && !allowLegacy) return undefined;
  if (
    legacy &&
    bounds.legacyMaxJsonBytes !== undefined &&
    recordJsonBytes(value) > bounds.legacyMaxJsonBytes
  ) {
    return undefined;
  }
  if (!Array.isArray(raw.upserts)) return undefined;
  try {
    const upserts = raw.upserts.map((node) => decodePersistedNodeWire(node, legacy));
    let publication: CheckpointPublication | undefined;
    if (legacy) {
      validateLegacyPublicationShell(raw.publication);
    } else if (raw.publication !== undefined) {
      publication = decodePublicationWire(raw.publication);
    }
    const candidate: Journal = {
      version: raw.version as 1,
      previous: raw.previous as number,
      generation: raw.generation as number,
      root: raw.root as number,
      upserts,
      removes: raw.removes as number[],
      ...(publication !== undefined ? { publication } : {}),
    };
    return validateJournal(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}
function validateJournal(value: unknown): value is Journal {
  try {
    if (!value || typeof value !== "object") return false;
    const entry = value as Journal;
    if (
      entry.version !== 1 ||
      !validInteger(entry.previous) ||
      !validInteger(entry.generation) ||
      entry.generation <= entry.previous ||
      !validInteger(entry.root) ||
      !Array.isArray(entry.upserts) ||
      !Array.isArray(entry.removes)
    )
      return false;
    const seen = new Set<number>();
    for (const node of entry.upserts) {
      validatePersistedNode(node);
      if (seen.has(node.ino)) return false;
      seen.add(node.ino);
    }
    for (const ino of entry.removes) {
      if (!validInteger(ino) || seen.has(ino)) return false;
      seen.add(ino);
    }
    return true;
  } catch {
    return false;
  }
}

export interface StagedChanges {
  upserts: Map<number, PersistedNode>;
  removes: Set<number>;
  references: Map<number, number>;
  parents: Map<number, number | undefined>;
}

function validateDirectoryAncestry(
  ino: number,
  root: number,
  parents: ReadonlyMap<number, number | undefined>,
  state: TreeState | undefined,
): void {
  const seen = new Set<number>();
  let current: number | undefined = ino;
  while (current !== root) {
    if (current === undefined || seen.has(current)) metadataError();
    seen.add(current);
    current = parents.has(current) ? parents.get(current) : state?.parents.get(current);
  }
}

function validateTouchedNode(
  ino: number,
  root: number,
  node: PersistedNode | undefined,
  count: number,
  parents: ReadonlyMap<number, number | undefined>,
  state: TreeState | undefined,
): void {
  if (!node) {
    if (count !== 0) metadataError();
    return;
  }
  if (ino === root) {
    if (node.kind !== "dir" || count !== 0) metadataError();
  } else if (count < 1 || (node.kind === "dir" && count !== 1)) {
    metadataError();
  }
  if (node.kind === "dir") validateDirectoryAncestry(ino, root, parents, state);
}

function collectBatchEdgeDeltas(
  state: TreeState | undefined,
  upserts: ReadonlyMap<number, PersistedNode>,
  removes: ReadonlySet<number>,
): { references: Map<number, number>; parents: Map<number, number | undefined> } {
  const references = new Map<number, number>(),
    parents = new Map<number, number | undefined>();
  const adjust = (ino: number, delta: number) =>
    references.set(ino, (references.get(ino) ?? state?.references.get(ino) ?? 0) + delta);
  for (const ino of Array.from(upserts.keys()).concat(Array.from(removes))) {
    for (const [, child] of state?.nodes.get(ino)?.children ?? []) {
      adjust(child, -1);
      parents.set(child, undefined);
    }
  }
  for (const node of upserts.values()) {
    for (const [, child] of node.children ?? []) {
      adjust(child, 1);
      parents.set(child, node.ino);
    }
  }
  return { references, parents };
}

/** Validate just the changed edges/inodes. Full-tree work is reserved for startup and compaction. */
export function stageChanges(
  state: TreeState | undefined,
  batch: Pick<PersistenceBatch, "generation" | "root" | "upserts" | "removes">,
): StagedChanges {
  if (!validInteger(batch.generation) || (state && batch.generation <= state.generation))
    throw new Error("Filesystem generation must increase");
  if (!validInteger(batch.root)) metadataError();
  const upserts = new Map<number, PersistedNode>(),
    removes = new Set<number>();
  for (const node of batch.upserts) {
    validatePersistedNode(node);
    if (upserts.has(node.ino)) metadataError();
    upserts.set(node.ino, node);
  }
  for (const ino of batch.removes) {
    if (!validInteger(ino) || removes.has(ino) || upserts.has(ino)) metadataError();
    removes.add(ino);
  }
  const nodeAt = (ino: number) =>
    removes.has(ino) ? undefined : (upserts.get(ino) ?? state?.nodes.get(ino));
  if (nodeAt(batch.root)?.kind !== "dir") metadataError();
  const { references, parents } = collectBatchEdgeDeltas(state, upserts, removes);
  const touched = new Set(
    Array.from(upserts.keys()).concat(Array.from(removes), Array.from(references.keys()), [
      batch.root,
    ]),
  );
  if (state) touched.add(state.root);
  for (const ino of touched) {
    const count = references.get(ino) ?? state?.references.get(ino) ?? 0;
    validateTouchedNode(ino, batch.root, nodeAt(ino), count, parents, state);
  }
  return { upserts, removes, references, parents };
}

export function applyChanges(
  state: TreeState,
  staged: StagedChanges,
  selection: Pick<PersistenceBatch, "generation" | "root" | "publication">,
): void {
  for (const ino of staged.removes) state.nodes.delete(ino);
  for (const [ino, node] of staged.upserts) state.nodes.set(ino, node);
  for (const [ino, count] of staged.references) {
    if (count) state.references.set(ino, count);
    else state.references.delete(ino);
  }
  for (const [ino, parent] of staged.parents) {
    if (parent === undefined) state.parents.delete(ino);
    else state.parents.set(ino, parent);
  }
  state.generation = selection.generation;
  state.root = selection.root;
  state.publication = selection.publication;
}

/** Moves payload sizes from the nodes a commit replaces or removes to the ones it writes. */
export function replaceNodes(state: State, staged: StagedChanges): void {
  for (const ino of Array.from(staged.removes).concat(Array.from(staged.upserts.keys()))) {
    const previous = state.nodes.get(ino);
    if (previous) state.payloadSizes.remove([previous]);
  }
  state.payloadSizes.add(staged.upserts.values());
}
export function installBases(state: State, bases: State["bases"]): void {
  for (const slot of [0, 1] as const) {
    if (state.bases[slot] === bases[slot]) continue;
    state.payloadSizes.remove(state.bases[slot]?.nodes ?? []);
    state.payloadSizes.add(bases[slot]?.nodes ?? []);
  }
  state.bases = bases;
}
export function dropJournal(state: State, generation: number): void {
  state.journalBytes.delete(generation);
  const journal = state.journals.get(generation);
  if (!journal) return;
  state.journals.delete(generation);
  state.payloadSizes.remove(journal.upserts);
}

export function combineAbortSignals(
  first: AbortSignal | undefined,
  second: AbortSignal | undefined,
): AbortSignal | undefined {
  if (first && second) return AbortSignal.any([first, second]);
  return first ?? second;
}
export function storageLockOptions(
  whenBusy: IndexedDBStorageOptions["whenBusy"],
  signal: AbortSignal | undefined,
): Parameters<StorageLockManager["request"]>[1] {
  if (whenBusy === "wait") return { mode: "exclusive", signal };
  if (whenBusy === "ifAvailable") return { mode: "exclusive", ifAvailable: true };
  return { mode: "exclusive", steal: true };
}
export function matchPayloadSizes(
  nodes: readonly PersistedNode[],
  manifests?: ReadonlyMap<string, ChunkManifest>,
): boolean {
  return (
    !manifests ||
    nodes.every((node) => node.data === undefined || manifests.get(node.data)?.size === node.size)
  );
}
