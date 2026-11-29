import {
  snapshotPublicationCheckpoint,
  type PublicationCut,
  type PublicationReceipt,
} from "./publication.js";
import type { PublicationLimits } from "./publication-internal.js";
import {
  parseStoredIdentity,
  type StoredIdentity,
  type IdentityReservation,
} from "./storage/file-identity.js";
import { MAX_FILE_TIME, permissionsFor, type FileTime } from "../core/filesystem.js";
import type { NamespaceMetadataPolicy } from "./storage/namespace-budget.js";
import {
  decodePathBase64Url,
  encodePathBase64Url,
  hasLoneSurrogate,
  isCanonicalPath,
  pathByteLength,
  projectLegacyPath,
  wtf8ByteLength,
} from "../core/path-bytes.js";

/** Explicit checksummed encoding discriminator for raw-byte persisted snapshots and journals. */
export const PERSISTED_RAW_ENCODING = "raw-bytes-v1";
/** A file time as the decimal count of nanoseconds since 1970. JSON numbers cannot carry
 * nanoseconds exactly. */
export type StoredTime = string;
export function storeTime(time: FileTime): StoredTime {
  return `${time}`;
}
export function restoreTime(time: StoredTime): FileTime {
  return BigInt(time);
}
function validTime(value: unknown): boolean {
  return (
    typeof value === "string" &&
    /^(0|[1-9][0-9]{0,19})$/.test(value) &&
    BigInt(value) <= MAX_FILE_TIME
  );
}
/** Durable inode metadata. Payload keys are immutable, including across snapshots. */
interface PersistedMetadata {
  identity?: StoredIdentity;
  ino: number;
  atime: StoredTime;
  mtime: StoredTime;
  ctime: StoredTime;
  /** Absent only in saved metadata predating permission adoption. */
  mode?: number;
  size: number;
  children?: [string, number][];
  data?: string;
}
export type PersistedNode = PersistedMetadata &
  ({ kind: "file" | "dir" | "socket"; target?: never } | { kind: "symlink"; target: string });

export interface CheckpointPublication {
  readonly kind: "settled-publication-v1";
  readonly cut: PublicationCut;
  readonly sessionSerial: number;
  readonly limits: PublicationLimits;
  readonly receipts: readonly PublicationReceipt[];
  readonly changes: readonly Uint8Array[];
  readonly contentVersions: readonly { readonly ino: number; readonly version: number }[];
}

export interface PersistedIndex {
  publication?: CheckpointPublication;
  version: 1;
  generation: number;
  root: number;
  nodes: PersistedNode[];
}

/** One logical generation. Unchanged inode and immutable payload identities are preserved. */
export interface PersistenceBatch {
  publication?: CheckpointPublication;
  generation: number;
  root: number;
  upserts: PersistedNode[];
  removes: number[];
  data: Map<string, Uint8Array>;
  /** Runtime-only pins, for example cold open-but-unlinked files. Never restored on reload. */
  retainedData?: string[];
}

const NODE_KEYS = new Set([
  "ino",
  "kind",
  "atime",
  "mtime",
  "ctime",
  "mode",
  "size",
  "children",
  "data",
  "target",
  "identity",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneStoredIdentity(value: unknown): StoredIdentity | undefined {
  if (!isPlainObject(value)) return undefined;
  const keys = Object.keys(value);
  if (
    keys.length !== 4 ||
    typeof value.format !== "string" ||
    typeof value.workspace !== "string" ||
    typeof value.id !== "string" ||
    typeof value.version !== "string"
  )
    return undefined;
  return {
    format: value.format as StoredIdentity["format"],
    workspace: value.workspace,
    id: value.id,
    version: value.version,
  };
}

function clonePersistedNode(node: PersistedNode): PersistedNode {
  if (!isPlainObject(node)) return structuredClone(node);
  const keys = Object.keys(node);
  for (let i = 0; i < keys.length; i++) {
    if (!NODE_KEYS.has(keys[i]!)) return structuredClone(node);
  }
  if (
    typeof node.ino !== "number" ||
    typeof node.kind !== "string" ||
    typeof node.atime !== "string" ||
    typeof node.mtime !== "string" ||
    typeof node.ctime !== "string" ||
    typeof node.size !== "number" ||
    (node.mode !== undefined && typeof node.mode !== "number") ||
    (node.data !== undefined && typeof node.data !== "string") ||
    (node.target !== undefined && typeof node.target !== "string")
  )
    return structuredClone(node);
  let identity: StoredIdentity | undefined;
  if (node.identity !== undefined) {
    identity = cloneStoredIdentity(node.identity);
    if (!identity) return structuredClone(node);
  }
  let children: [string, number][] | undefined;
  if (node.children !== undefined) {
    if (!Array.isArray(node.children)) return structuredClone(node);
    children = Array.from<[string, number]>({ length: node.children.length });
    for (let i = 0; i < node.children.length; i++) {
      const entry = node.children[i];
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== "string" ||
        typeof entry[1] !== "number"
      )
        return structuredClone(node);
      children[i] = [entry[0], entry[1]];
    }
  }
  const copy: Record<string, unknown> = {
    ino: node.ino,
    kind: node.kind,
    atime: node.atime,
    mtime: node.mtime,
    ctime: node.ctime,
    size: node.size,
  };
  if ("mode" in node) copy.mode = node.mode;
  if ("data" in node) copy.data = node.data;
  if ("target" in node) copy.target = node.target;
  if ("children" in node) copy.children = children;
  if ("identity" in node) copy.identity = identity;
  return copy as unknown as PersistedNode;
}

function cloneNumberArray(values: number[]): number[] {
  if (!Array.isArray(values)) return structuredClone(values);
  for (let i = 0; i < values.length; i++) {
    if (typeof values[i] !== "number") return structuredClone(values);
  }
  return values.slice();
}

function cloneStringArray(values: string[]): string[] {
  if (!Array.isArray(values)) return structuredClone(values);
  for (let i = 0; i < values.length; i++) {
    if (typeof values[i] !== "string") return structuredClone(values);
  }
  return values.slice();
}

/** Snapshot before enqueueing so caller mutation cannot change pending persistence. */
export function snapshotBatch(batch: PersistenceBatch): PersistenceBatch {
  const data = new Map<string, Uint8Array>();
  for (const [key, bytes] of batch.data) data.set(key, new Uint8Array(bytes));
  return {
    generation: batch.generation,
    root: batch.root,
    upserts: Array.isArray(batch.upserts)
      ? batch.upserts.map(clonePersistedNode)
      : structuredClone(batch.upserts),
    removes: cloneNumberArray(batch.removes),
    ...(batch.retainedData !== undefined
      ? { retainedData: cloneStringArray(batch.retainedData) }
      : {}),
    ...(batch.publication ? { publication: snapshotPublicationCheckpoint(batch.publication) } : {}),
    data,
  };
}

export interface StorageBackend {
  readonly metadataPolicy?: NamespaceMetadataPolicy;
  readonly ownershipLost?: boolean;
  reserveIdentity(workspace?: string): Promise<IdentityReservation>;
  load(): Promise<PersistedIndex | undefined>;
  read(key: string): Promise<Uint8Array>;
  readRange(
    key: string,
    range: { offset: number; length: number; signal?: AbortSignal },
  ): Promise<Uint8Array>;
  retainPayload(
    key: string,
    expectedSize: number,
    metadata?: ReaderMetadataBudget,
  ): PayloadRetention;
  /** Throws when this storage could not serve the payload now: it is closed, another owner took
   * it over, or it no longer holds the key. Retains nothing, so a caller that already holds the
   * verified bytes can check before handing them out. */
  checkPayload(key: string, expectedSize: number): void;
  persist(batch: PersistenceBatch): Promise<void>;
  /** Make the selected immutable payloads durable; omitted means all outstanding payloads. */
  flush(keys?: readonly string[]): Promise<void>;
  close(): Promise<void>;
  isTerminallyFailed?(): boolean;
  terminalFailureReason?(): unknown;
  setTerminalFailureListener?(listener: (reason: unknown) => void): void;
}

export interface ChecksummedRecord {
  json: string;
  checksum: string;
}

function invalid(): never {
  throw new Error("Invalid persisted filesystem metadata");
}
export function validInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validateMode(node: PersistedNode): void {
  if (node.mode === undefined) return;
  const mask = permissionsFor(node.kind === "dir" ? "directory" : node.kind, 0).modeSupported;
  if (!validInteger(node.mode) || node.mode > mask || (node.mode & ~mask) !== 0) invalid();
}

function validateSymlink(node: PersistedNode): void {
  if (
    typeof node.target !== "string" ||
    !node.target ||
    node.target.includes("\0") ||
    !isCanonicalPath(node.target) ||
    node.children !== undefined ||
    node.data !== undefined ||
    node.size !== pathByteLength(node.target)
  )
    invalid();
}

function validateFile(node: PersistedNode): void {
  if (
    node.target !== undefined ||
    node.children !== undefined ||
    (node.data !== undefined && (typeof node.data !== "string" || !node.data)) ||
    (node.size > 0 && node.data === undefined)
  )
    invalid();
}

function validateSocket(node: PersistedNode): void {
  if (
    node.target !== undefined ||
    node.children !== undefined ||
    node.data !== undefined ||
    node.size !== 0
  )
    invalid();
}

export function validatePersistedNode(value: unknown): asserts value is PersistedNode {
  if (!value || typeof value !== "object") invalid();
  const node = value as PersistedNode;
  if (
    !validInteger(node.ino) ||
    !validInteger(node.size) ||
    !validTime(node.atime) ||
    !validTime(node.mtime) ||
    !validTime(node.ctime)
  )
    invalid();
  validateMode(node);
  if (node.identity !== undefined) parseStoredIdentity(node.identity);
  if (node.kind === "file") {
    validateFile(node);
  } else if (node.kind === "dir") {
    if (node.target !== undefined || node.data !== undefined || !Array.isArray(node.children))
      invalid();
    const names = new Set<string>();
    for (const entry of node.children) {
      if (!Array.isArray(entry) || entry.length !== 2) invalid();
      const [name, ino] = entry;
      if (
        typeof name !== "string" ||
        !name ||
        name === "." ||
        name === ".." ||
        /[/\0]/.test(name) ||
        !isCanonicalPath(name) ||
        !validInteger(ino) ||
        names.has(name)
      )
        invalid();
      names.add(name);
    }
  } else if (node.kind === "socket") {
    validateSocket(node);
  } else if (node.kind === "symlink") {
    validateSymlink(node);
  } else invalid();
}

export function validatePersistedIndex(value: unknown): asserts value is PersistedIndex {
  if (!value || typeof value !== "object") invalid();
  const index = value as PersistedIndex;
  if (
    index.version !== 1 ||
    !validInteger(index.generation) ||
    !validInteger(index.root) ||
    !Array.isArray(index.nodes)
  )
    invalid();
  if (index.publication !== undefined) snapshotPublicationCheckpoint(index.publication);
  const nodes = new Map<number, PersistedNode>();
  for (const node of index.nodes) {
    validatePersistedNode(node);
    if (nodes.has(node.ino)) invalid();
    nodes.set(node.ino, node);
  }
  if (nodes.get(index.root)?.kind !== "dir") invalid();
  const identity = nodes.get(index.root)?.identity;
  const ids = new Set<string>();
  for (const node of nodes.values()) {
    if (!!node.identity !== !!identity) invalid();
    if (!node.identity) continue;
    if (node.identity.workspace !== identity?.workspace || ids.has(node.identity.id)) invalid();
    ids.add(node.identity.id);
  }
  const seen = new Set<number>();
  const pending = [index.root];
  while (pending.length) {
    const ino = pending.pop()!;
    const node = nodes.get(ino);
    if (!node) invalid();
    if (seen.has(ino)) {
      if (node.kind === "dir" || node.kind === "socket") invalid();
      continue;
    }
    seen.add(ino);
    if (node.kind === "dir") for (const [, child] of node.children!) pending.push(child);
  }
  if (seen.size !== nodes.size) invalid();
}

async function checksum(json: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json)),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function encodeRecord(value: unknown): Promise<ChecksummedRecord> {
  const json = JSON.stringify(value);
  return { json, checksum: await checksum(json) };
}

export interface RecordDecodeBounds {
  readonly maxJsonBytes: number;
  readonly legacyMaxJsonBytes?: number;
}

const RAW_ENCODING_JSON_MARKER = `"encoding":"${PERSISTED_RAW_ENCODING}"`;

export function recordJsonBytes(value: unknown): number {
  if (!value || typeof value !== "object") return 0;
  const json = (value as { json?: unknown }).json;
  return typeof json === "string" ? json.length * 2 : 0;
}

export function metadataCapacityError(): Error {
  return Object.assign(new Error("Filesystem metadata exceeds durable recovery bound"), {
    code: "ENOSPC",
  });
}

function exceedsDecodeBounds(json: string, bounds?: RecordDecodeBounds): boolean {
  if (!bounds) return false;
  const bytes = json.length * 2;
  if (bytes > bounds.maxJsonBytes) return true;
  if (bounds.legacyMaxJsonBytes === undefined || bytes <= bounds.legacyMaxJsonBytes) return false;
  return !json.includes(RAW_ENCODING_JSON_MARKER);
}

export function recordWithinDecodeBounds(value: unknown, bounds: RecordDecodeBounds): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as ChecksummedRecord;
  if (typeof record.json !== "string" || typeof record.checksum !== "string") return false;
  return !exceedsDecodeBounds(record.json, bounds);
}

async function decodeRecordWithBounds(
  value: unknown,
  bounds?: RecordDecodeBounds,
): Promise<unknown> {
  if (!value || typeof value !== "object") return undefined;
  const record = value as ChecksummedRecord;
  if (typeof record.json !== "string" || typeof record.checksum !== "string") return undefined;
  if (exceedsDecodeBounds(record.json, bounds)) return undefined;
  if ((await checksum(record.json)) !== record.checksum) return undefined;
  try {
    return JSON.parse(record.json);
  } catch {
    return undefined;
  }
}

export function decodeBoundedRecord(value: unknown, bounds: RecordDecodeBounds): Promise<unknown> {
  return decodeRecordWithBounds(value, bounds);
}

export function decodeRecord(value: unknown): Promise<unknown> {
  return decodeRecordWithBounds(value);
}

export type WirePath = string | { readonly b64: string };

export function encodeWirePath(value: string): WirePath {
  if (!isCanonicalPath(value)) invalid();
  if (!hasLoneSurrogate(value)) return value;
  return { b64: encodePathBase64Url(value) };
}

export function decodeWirePath(value: unknown): string {
  if (typeof value === "string") {
    if (hasLoneSurrogate(value)) invalid();
    return value;
  }
  if (!isPlainObject(value)) invalid();
  const keys = Object.keys(value);
  if (keys.length !== 1 || typeof value.b64 !== "string") invalid();
  const decoded = decodePathBase64Url(value.b64);
  if (decoded === undefined || !hasLoneSurrogate(decoded)) invalid();
  return decoded;
}

export function encodePersistedNodeWire(node: PersistedNode): Record<string, unknown> {
  if (node.kind === "dir") {
    return {
      ...node,
      children: (node.children ?? []).map(([name, ino]) => [encodeWirePath(name), ino]),
    };
  }
  if (node.kind === "symlink") {
    return { ...node, target: encodeWirePath(node.target) };
  }
  return { ...node };
}

function decodeDirChildrenWire(value: unknown, legacy: boolean): [string, number][] {
  if (!Array.isArray(value)) invalid();
  return value.map((entry: unknown) => {
    if (!Array.isArray(entry) || entry.length !== 2) invalid();
    const rawName = entry[0];
    const ino = entry[1];
    if (!validInteger(ino)) invalid();
    if (legacy) {
      if (typeof rawName !== "string") invalid();
      return [projectLegacyPath(rawName), ino];
    }
    return [decodeWirePath(rawName), ino];
  });
}

export function decodePersistedNodeWire(value: unknown, legacy: boolean): PersistedNode {
  if (!isPlainObject(value)) invalid();
  if (value.kind === "dir") {
    return {
      ...value,
      kind: "dir",
      children: decodeDirChildrenWire(value.children, legacy),
    } as unknown as PersistedNode;
  }
  if (value.kind === "symlink") {
    if (legacy) {
      if (typeof value.target !== "string" || !value.target || value.target.includes("\0")) {
        invalid();
      }
      if (value.size !== wtf8ByteLength(value.target)) invalid();
      return {
        ...value,
        kind: "symlink",
        target: projectLegacyPath(value.target),
      } as unknown as PersistedNode;
    }
    return {
      ...value,
      kind: "symlink",
      target: decodeWirePath(value.target),
    } as unknown as PersistedNode;
  }
  return value as unknown as PersistedNode;
}

function encodeReceiptWire(receipt: PublicationReceipt): unknown {
  if (receipt.result.kind !== "socket-path-binding" || !hasLoneSurrogate(receipt.result.name)) {
    return receipt;
  }
  return {
    ...receipt,
    result: {
      kind: "socket-path-binding",
      binding: receipt.result.binding,
      name: encodeWirePath(receipt.result.name),
    },
  };
}

function decodeReceiptWire(value: unknown): unknown {
  if (!isPlainObject(value) || !isPlainObject(value.result)) return value;
  if (value.result.kind !== "socket-path-binding" || !("name" in value.result)) return value;
  return {
    ...value,
    result: {
      ...value.result,
      name: decodeWirePath(value.result.name),
    },
  };
}

export function encodePublicationWire(publication: CheckpointPublication) {
  return {
    ...publication,
    receipts: publication.receipts.map(encodeReceiptWire),
    changes: publication.changes.map((change) => Array.from(change)),
  };
}

function decodeChangeBytes(value: unknown, maxLength: number): Uint8Array {
  if (
    !Array.isArray(value) ||
    value.length > maxLength ||
    !value.every((byte) => validInteger(byte) && byte <= 255)
  )
    invalid();
  return Uint8Array.from(value);
}

export function decodePublicationWire(value: unknown): CheckpointPublication {
  if (!isPlainObject(value) || !("changes" in value) || !Array.isArray(value.changes)) invalid();
  const receipts = Array.isArray(value.receipts)
    ? value.receipts.map(decodeReceiptWire)
    : value.receipts;
  const checkedPublication = snapshotPublicationCheckpoint({
    ...value,
    receipts,
    changes: [],
  });
  if (value.changes.length > checkedPublication.limits.logRecords) invalid();
  return snapshotPublicationCheckpoint({
    ...checkedPublication,
    changes: value.changes.map((change) =>
      decodeChangeBytes(change, checkedPublication.limits.effectBytes),
    ),
  });
}

function validateLegacyChangeEntry(value: unknown, maxBytes: number): void {
  if (!Array.isArray(value) || value.length > maxBytes) invalid();
  for (let index = 0; index < value.length; index++) {
    const byte: unknown = value[index];
    if (typeof byte !== "number" || !Number.isInteger(byte) || byte < 0 || byte > 255) invalid();
  }
}

function validateLegacyPublicationShell(value: unknown): void {
  if (value === undefined) return;
  if (
    !isPlainObject(value) ||
    value.kind !== "settled-publication-v1" ||
    !isPlainObject(value.limits) ||
    !validInteger(value.limits.logRecords) ||
    !validInteger(value.limits.effectBytes) ||
    !Array.isArray(value.receipts) ||
    !Array.isArray(value.changes) ||
    value.changes.length > value.limits.logRecords ||
    !Array.isArray(value.contentVersions)
  ) {
    invalid();
  }
  for (const change of value.changes) {
    validateLegacyChangeEntry(change, value.limits.effectBytes);
  }
}

export function encodeSnapshotWire(index: PersistedIndex): Record<string, unknown> {
  const { publication, nodes, ...snapshot } = index;
  const wireNodes = nodes.map(encodePersistedNodeWire);
  if (!publication) return { ...snapshot, encoding: PERSISTED_RAW_ENCODING, nodes: wireNodes };
  return {
    ...snapshot,
    encoding: PERSISTED_RAW_ENCODING,
    nodes: wireNodes,
    publication: encodePublicationWire(publication),
  };
}

export interface DecodedSnapshot {
  readonly index: PersistedIndex;
  readonly legacy: boolean;
}

export function decodePersistedIndexRecord(record: unknown): DecodedSnapshot {
  if (!isPlainObject(record) || !Array.isArray(record.nodes)) invalid();
  const encoding = record.encoding;
  if (encoding !== undefined && encoding !== PERSISTED_RAW_ENCODING) invalid();
  const legacy = encoding === undefined;
  const nodes = record.nodes.map((node) => decodePersistedNodeWire(node, legacy));
  if (legacy) {
    validateLegacyPublicationShell(record.publication);
    const index: PersistedIndex = {
      version: record.version as 1,
      generation: record.generation as number,
      root: record.root as number,
      nodes,
    };
    validatePersistedIndex(index);
    return { index, legacy: true };
  }
  const publication =
    record.publication === undefined ? undefined : decodePublicationWire(record.publication);
  const index: PersistedIndex = {
    version: record.version as 1,
    generation: record.generation as number,
    root: record.root as number,
    nodes,
    ...(publication !== undefined ? { publication } : {}),
  };
  validatePersistedIndex(index);
  return { index, legacy: false };
}

export async function encodeSnapshot(index: PersistedIndex): Promise<ChecksummedRecord> {
  validatePersistedIndex(index);
  return encodeRecord(encodeSnapshotWire(index));
}

export async function decodeSnapshotWithFormat(
  value: unknown,
  bounds?: RecordDecodeBounds,
): Promise<DecodedSnapshot | undefined> {
  const record = bounds ? await decodeBoundedRecord(value, bounds) : await decodeRecord(value);
  try {
    const decoded = decodePersistedIndexRecord(record);
    if (
      decoded.legacy &&
      bounds?.legacyMaxJsonBytes !== undefined &&
      recordJsonBytes(value) > bounds.legacyMaxJsonBytes
    ) {
      return undefined;
    }
    return decoded;
  } catch {
    return undefined;
  }
}

export async function decodeSnapshot(value: unknown): Promise<PersistedIndex | undefined> {
  const decoded = await decodeSnapshotWithFormat(value);
  return decoded?.index;
}

/** Measure serialized wire metadata bytes of a PersistedIndex without 6x lone-surrogate JSON bloat. */
export function measurePersistedIndexWireBytes(index: PersistedIndex): number {
  return JSON.stringify(encodeSnapshotWire(index)).length * 2;
}

/** Measure serialized wire metadata bytes of a PersistenceBatch without 6x lone-surrogate JSON bloat. */
export function measurePersistedBatchWireBytes(batch: PersistenceBatch): number {
  return (
    JSON.stringify({
      version: 1,
      previous: batch.generation,
      generation: batch.generation,
      root: batch.root,
      encoding: PERSISTED_RAW_ENCODING,
      upserts: batch.upserts.map(encodePersistedNodeWire),
      removes: batch.removes,
      retainedData: batch.retainedData,
      publication: batch.publication && encodePublicationWire(batch.publication),
      keys: Array.from(batch.data.keys()),
    }).length * 2
  );
}

export interface ReaderMetadataBudget {
  takeMetadata(bytes: number): void;
  releaseMetadata(bytes: number): void;
}
export interface PayloadRetention {
  release(): void;
}
export class PayloadRetentionPressure extends Error {}
export class PayloadMetadataPressure extends Error {}
export class PayloadCorruption extends Error {}

export interface RecoveryRootLookup {
  has(key: string): boolean;
}

/** Runtime references, never recovery metadata. Released reader-only keys stay charged until deletion. */
export class PayloadRetentions {
  private readonly entries = new Map<
    string,
    {
      size: number;
      refs: number;
      metadata: number;
      budget?: ReaderMetadataBudget;
    }
  >();
  private metadata = 0;
  private metadataPeak = 0;
  private roots: RecoveryRootLookup = new Set();
  private bytes = 0;
  private peak = 0;
  size(key: string): number | undefined {
    return this.entries.get(key)?.size;
  }
  has(key: string): boolean {
    return (this.entries.get(key)?.refs ?? 0) > 0;
  }
  retain(key: string, size: number, budget?: ReaderMetadataBudget): PayloadRetention {
    const entry = this.entry(key, size, budget);
    if (budget && entry.budget !== budget) {
      if (entry.budget) throw new PayloadMetadataPressure();
      budget.takeMetadata(entry.metadata);
      entry.budget = budget;
    }
    entry.refs++;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        entry.refs--;
        if (!entry.refs && this.roots.has(key)) this.deleted(key);
      },
    };
  }
  private entry(key: string, size: number, budget?: ReaderMetadataBudget) {
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.size !== size) throw new Error("Retained payload size mismatch");
      return existing;
    }
    if (size > 512 * 1024 * 1024 - this.bytes) throw new PayloadRetentionPressure();
    const metadata = 256 + key.length * 2;
    if (metadata > 2 * 1024 * 1024 - this.metadata) throw new PayloadMetadataPressure();
    budget?.takeMetadata(metadata);
    const entry: { size: number; refs: number; metadata: number; budget?: ReaderMetadataBudget } = {
      size,
      refs: 0,
      metadata,
      budget,
    };
    this.entries.set(key, entry);
    this.bytes += size;
    this.peak = Math.max(this.peak, this.bytes);
    this.metadata += metadata;
    this.metadataPeak = Math.max(this.metadataPeak, this.metadata);
    return entry;
  }
  recovery(roots: RecoveryRootLookup): void {
    this.roots = roots;
    for (const [key, entry] of this.entries) {
      if (!entry.refs && roots.has(key)) this.deleted(key);
    }
  }
  deleted(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    if (entry.refs) throw new Error("Deleting retained payload");
    this.bytes -= entry.size;
    this.metadata -= entry.metadata;
    entry.budget?.releaseMetadata(entry.metadata);
    this.entries.delete(key);
  }
  resources(): Record<string, number> {
    let debt = 0;
    for (const [key, entry] of this.entries)
      if (!entry.refs && !this.roots.has(key)) debt += entry.size;
    return {
      readerStorageMetadataBytes: this.metadata,
      readerStorageMetadataPeak: this.metadataPeak,
      readerStorageBytes: this.bytes,
      readerStorageDebt: debt,
      readerStoragePeak: this.peak,
    };
  }
}
