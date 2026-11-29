import {
  decodePathBytes,
  encodePathBytes,
  hasLoneSurrogate,
  isCanonicalPath,
} from "../core/path-bytes.js";
import {
  beginIdentityAllocation,
  recordIdentityAllocationFailure,
  type FilesystemIdentityAllocation,
} from "./storage/identity-allocation.js";
import { allocateSharedControl } from "../memory/control.js";
import { wakeFilesystemWatch } from "./watch/watch-ring.js";
import { FilesystemSection } from "../core/filesystem-section.js";
export { FilesystemSection, isRevoked } from "../core/filesystem-section.js";
import {
  workspacePublication,
  type WorkspaceConfiguration,
} from "./workspace/workspace-protocol.js";
import {
  atomicsAdd,
  atomicsNotify,
  Int32ArrayConstructor,
  typedArrayBuffer,
  objectDefineProperty,
} from "../proc/intrinsics/core.js";
import {
  BigIntConstructor,
  bigintToString,
  objectHasOwn,
  objectKeys,
  stringIncludes,
  SharedArrayBufferConstructor,
  Uint8ArrayConstructor,
} from "../proc/intrinsics/host.js";
import type { ResidentDescriptor } from "./publication-grant.js";
import {
  createPublicationBuffers,
  publicationBufferPlan,
  PublicationDomain,
  forkPublication,
} from "./publication.js";
import type { PublicationConfiguration, PublicationConnection } from "./publication-internal.js";
import { FilesystemError } from "../core/filesystem.js";
import {
  createRequestBudget,
  FilesystemRequestPool,
  REQUEST_ARENA_BYTES,
  REQUEST_BUDGET_BYTES,
  REQUEST_CONTROL_BYTES,
  REQUEST_HEADER,
  type FilesystemRequestMemory,
} from "./request-memory.js";
import type { ArenaSource, Headroom } from "../memory/reservations.js";
import {
  DEFAULT_SHARED_MAX_BYTES,
  SHARED_SEGMENT_BYTES,
  MAX_SHARED_SEGMENTS,
} from "./storage/shared-capacity.js";
export {
  DEFAULT_SHARED_MAX_BYTES,
  SHARED_SEGMENT_BYTES,
  MAX_SHARED_SEGMENTS,
  PAGE,
} from "./storage/shared-capacity.js";
export { FilesystemError } from "../core/filesystem.js";
// Original shared-memory protocol. Ports schedule work; request/response bytes and completion
// state live in the SAB. The service never waits on a guest, including a terminated one.
// Guest browser-engine polyfills replace MessageChannel; transport endpoints must stay native.
const NativeMessageChannel = globalThis.MessageChannel;
/** One full data segment. Only the filesystem owner constructs it, when a page in it is first
 * needed. It is fixed: Safari reserves a growable buffer's whole maximum up front, so an empty
 * growable placeholder for future data is never free. See docs/shared-memory.md. */
export function createFilesystemSegment(): SharedArrayBuffer {
  return new SharedArrayBufferConstructor(SHARED_SEGMENT_BYTES);
}
/** Extra segment `index` lives at directory entry `index - 1`. A later indexed announcement only
 * adds what this agent lacks; the first accepted wrapper for an index stays. */
export type SegmentAnnouncement = { readonly segment: number; readonly buffer: SharedArrayBuffer };
/** The union of two directories of one tree, preferring `known`. Holes stay holes. */
export function mergeSegmentDirectories(
  known: readonly SharedArrayBuffer[],
  other: readonly SharedArrayBuffer[],
): SharedArrayBuffer[] {
  const merged = known.slice();
  for (let index = 0; index < other.length; index++) {
    const buffer = other[index];
    if (buffer && !merged[index]) merged[index] = buffer;
  }
  return merged;
}
export function normalizeSharedMaxBytes(maxBytes: number): number {
  if (Number.isNaN(maxBytes)) throw new RangeError("invalid shared filesystem storage cap");
  return (
    Math.max(1, Math.min(MAX_SHARED_SEGMENTS, Math.floor(maxBytes / SHARED_SEGMENT_BYTES))) *
    SHARED_SEGMENT_BYTES
  );
}
export const HEADER = REQUEST_HEADER;
export const TRANSIENT_HANDLES = 256;
/** The `signal` word that changes only on revocation, reap or transport failure. */
export const SIGNAL_TRANSPORT = 1;
export const SIGNAL_BYTES = 8;
export const CAPABILITY_SLOTS = 4096;
// One candidate-count word, then reusable [handle, open-reference count, transfer count] records. A negative
// reference count revokes an entry. Handles never recycle, but these per-session entries do.
export const CAPABILITY_HEADER = 1;
export const FILESYSTEM_SECTION_BYTES = 8;
export const CAPABILITY_WORDS = 3;
export const MAX_CONNECTION_OWNERS = 65536;
export { SHARED_ROOT_BYTES as CONNECTION_SHARED_BYTES } from "./storage/storage-geometry.js";
import { SHARED_ROOT_BYTES } from "./storage/storage-geometry.js";
export const CAPABILITY_LENGTH = CAPABILITY_HEADER + CAPABILITY_SLOTS * CAPABILITY_WORDS;
export const enum State {
  Pending,
  Complete,
  Cancelled,
  Failed,
  Overflow,
  /** A staged write whose client committed it in attached metadata; the owner applies its bytes. */
  Committed,
}
export interface FilesystemConnection {
  residentPublication?: ResidentDescriptor;
  publication?: PublicationConnection;
  port: MessagePort;
  requests: FilesystemRequestMemory;
  requestBudget: SharedArrayBuffer;
  epoch: SharedArrayBuffer;
  /** Shared by the whole identity tree. Word 0 changes on every completion, release and
   * revocation, and blocked guests wait on it. Word 1 (`SIGNAL_TRANSPORT`) changes only when an
   * identity in the tree is revoked or reaped or loses its transport, so watchers that need only
   * those events are not woken once per request. */
  signal: SharedArrayBuffer;
  /** This connection's revocation word, then its ancestors. Never reused. */
  revocations: SharedArrayBuffer[];
  shared: SharedArrayBuffer;
  /** Extra data segments this agent already holds, segment k at index k - 1, with holes for the
   * rest. Only the owner constructs them. A page in a segment missing here is served by the
   * owner through `requests`, so a blocked agent never needs a new buffer delivered. */
  segments: SharedArrayBuffer[];
  /** Private to this connection, not its descendants: capabilities and local open references. */
  capabilities: SharedArrayBuffer;
  /** Active sections in word 0; service-only identity probe in word 1. Never reused. */
  sections: SharedArrayBuffer;
  /** Nonzero lock owner token; service clears it when this identity is reaped. */
  owner: number;
  /** Optional logical-process POSIX lock owner token (shared by exec successors and thread members). */
  posixOwner?: number;
  maxBytes: number;
  /** Service revocation in word 0, then per-owner liveness for independent process identities. */
  ownerStates: SharedArrayBuffer;
  /** Synchronous reservations adopted when this identity reaches the service. */
  reservations: FilesystemReservation[];
}
export interface FilesystemReservation {
  handle: number;
  source: SharedArrayBuffer;
  sourceKey: number;
  target: SharedArrayBuffer;
  targetKey: number;
  targetOwner: number;
  /** Closed once; transfer state: 0 pending, 1 adopted, 2 cancelled. */
  state: SharedArrayBuffer;
  /** Shared open-file control block when transferring a file or directory description. */
  ofd?: SharedArrayBuffer;
}
export type FilesystemIdentity = Omit<FilesystemConnection, "port" | "requests">;
export interface FilesystemOwnerConstruction {
  readonly shared: SharedArrayBuffer;
  readonly arenas?: ArenaSource;
  allocateShared(bytes: number, maximum?: number): SharedArrayBuffer;
  allocatePublication?(bytes: number): SharedArrayBuffer;
}
export function filesystemOwnerPlan(publication: PublicationConfiguration) {
  const arena = publicationBufferPlan(publication.limits, publication.observe);
  // No data segment is constructed with the identity; the owner builds each one on demand.
  const allocations = 9 + arena.allocations;
  return {
    bytes:
      MAX_CONNECTION_OWNERS * 4 +
      CAPABILITY_LENGTH * 4 +
      // Epoch and revocation words, then the signal.
      8 +
      SIGNAL_BYTES +
      FILESYSTEM_SECTION_BYTES +
      arena.bytes +
      REQUEST_BUDGET_BYTES +
      REQUEST_CONTROL_BYTES,
    allocations,
    references: allocations,
    leases: 0,
  };
}
/** Guests can allocate a child identity while blocked; its controller creates the ports.
 * Firefox does not activate guest-created channels until that guest returns to its event loop.
 */
export function createFilesystemIdentity(
  parent?: FilesystemIdentity,
  maxBytes = DEFAULT_SHARED_MAX_BYTES,
  publication?: PublicationConfiguration | WorkspaceConfiguration,
  construction?: FilesystemOwnerConstruction,
): FilesystemIdentity {
  if (construction && parent) throw new TypeError("owner construction cannot fork an identity");
  maxBytes = parent?.maxBytes ?? normalizeSharedMaxBytes(maxBytes);
  const allocation = beginIdentityAllocation(parent !== undefined, construction !== undefined);
  try {
    return constructFilesystemIdentity(parent, maxBytes, publication, construction, allocation);
  } catch (error) {
    recordIdentityAllocationFailure(error, allocation);
    throw error;
  }
}
function constructFilesystemIdentity(
  parent: FilesystemIdentity | undefined,
  maxBytes: number,
  publication: PublicationConfiguration | WorkspaceConfiguration | undefined,
  construction: FilesystemOwnerConstruction | undefined,
  allocation: FilesystemIdentityAllocation,
): FilesystemIdentity {
  const allocate = (bytes: number) =>
    construction ? construction.allocateShared(bytes) : allocateSharedControl(bytes);
  const shared = parent?.shared ?? construction?.shared ?? allocateSharedControl(SHARED_ROOT_BYTES);
  allocation.rootComplete = true;
  allocation.stage = "identity";
  const owner = Atomics.add(new Int32Array(shared), 5, 1) + 1;
  if (owner >= MAX_CONNECTION_OWNERS)
    throw new FilesystemError(33, "filesystem identity table exhausted");
  const ownerStates = parent?.ownerStates ?? allocate(MAX_CONNECTION_OWNERS * 4);
  const workspace = parent?.residentPublication?.kind === "workspace";
  const capabilityBytes = (CAPABILITY_LENGTH + (workspace ? 1 : 0)) * 4;
  const capabilities = construction
    ? construction.allocateShared(capabilityBytes)
    : allocateSharedControl(capabilityBytes);
  const entries = new Int32ArrayConstructor(capabilities, 0, CAPABILITY_LENGTH);
  entries.fill(-1);
  entries[0] = 0;
  if (workspace) new Int32ArrayConstructor(capabilities, CAPABILITY_LENGTH * 4, 1)[0] = 0;
  const domain = identityPublication(parent, publication, owner, construction);
  return {
    ...(domain ? { publication: domain } : {}),
    ...(parent?.residentPublication ? { residentPublication: parent.residentPublication } : {}),
    epoch: parent?.epoch ?? allocate(4),
    requestBudget: parent?.requestBudget ?? createRequestBudget(construction),
    // Every descendant waits here too, so root revocation can wake blocked guests after a crash.
    signal: parent?.signal ?? allocate(SIGNAL_BYTES),
    revocations: [allocate(4)].concat(parent?.revocations ?? []),
    shared,
    // An independent identity starts with no extra backing at all. A fork shares its parent's
    // directory, so segments the parent attaches later reach forks made in this realm too.
    segments: parent?.segments ?? [],
    capabilities,
    sections: allocate(FILESYSTEM_SECTION_BYTES),
    owner,
    maxBytes,
    ownerStates,
    reservations: [],
  };
}
function identityPublication(
  parent: FilesystemIdentity | undefined,
  publication: PublicationConfiguration | WorkspaceConfiguration | undefined,
  owner: number,
  construction: FilesystemOwnerConstruction | undefined,
): PublicationConnection | undefined {
  let domain: PublicationConnection | undefined;
  if (parent?.publication)
    domain = forkPublication(parent.publication, parent.owner, new FilesystemSection(parent));
  else if (!parent && publication) {
    const configuration = "workspace" in publication ? workspacePublication : publication;
    const buffers = createPublicationBuffers(configuration.limits, configuration.observe, {
      checkpoint: configuration.restore,
      ...(construction
        ? {
            backing: {
              kind: "construction",
              construction: {
                allocateShared: (bytes: number, maximum?: number) =>
                  construction.allocatePublication?.(bytes) ??
                  construction.allocateShared(bytes, maximum),
              },
            },
          }
        : {}),
    });
    const session = new PublicationDomain(buffers, owner).openSession();
    domain = {
      buffers,
      session,
      ...(configuration.observe ? { observer: crypto.randomUUID() } : {}),
    };
  }
  return domain;
}
/** Processes share storage, not the lifetime of the process that spawned them. */
export function createProcessFilesystemIdentity(
  parent: FilesystemIdentity,
  posixOwner?: number,
): FilesystemIdentity {
  const identity = createFilesystemIdentity(parent);
  identity.revocations = identity.revocations.slice(0, 1);
  if (posixOwner !== undefined) identity.posixOwner = posixOwner;
  return identity;
}
/** Idempotent across the controller and guest copies of a transferred description.
 * Returns true for the single call that transitioned the reservation to closed. */
export function releaseFilesystemReservation(reservation: FilesystemReservation): boolean {
  const state = new Int32Array(reservation.state);
  if (Atomics.exchange(state, 0, 1)) return false;
  const target = new Int32ArrayConstructor(reservation.target, 0, CAPABILITY_LENGTH);
  for (;;) {
    const count = Atomics.load(target, reservation.targetKey + 1);
    if (
      count <= 0 ||
      Atomics.compareExchange(target, reservation.targetKey + 1, count, count - 1) === count
    )
      break;
  }
  if (Atomics.compareExchange(state, 1, 0, 2) === 0) {
    if (reservation.ofd) Atomics.sub(new Int32ArrayConstructor(reservation.ofd), 6, 1);
    Atomics.sub(
      new Int32ArrayConstructor(reservation.source, 0, CAPABILITY_LENGTH),
      reservation.sourceKey + 2,
      1,
    );
  }
  return true;
}
export function reserveIdentityCapability(
  source: FilesystemIdentity,
  handle: number,
  target: FilesystemIdentity,
): FilesystemReservation {
  const section = new FilesystemSection(source);
  section.enter();
  try {
    return reserveCapability(source, handle, target);
  } finally {
    section.exit();
  }
}
function reserveCapability(
  source: FilesystemIdentity,
  handle: number,
  target: FilesystemIdentity,
): FilesystemReservation {
  const entries = new Int32Array(source.capabilities, 0, CAPABILITY_LENGTH);
  const destination = new Int32Array(target.capabilities, 0, CAPABILITY_LENGTH);
  let sourceKey = CAPABILITY_HEADER;
  while (
    sourceKey < entries.length &&
    (Atomics.load(entries, sourceKey) !== handle || Atomics.load(entries, sourceKey + 1) < 0)
  )
    sourceKey += CAPABILITY_WORDS;
  if (sourceKey === entries.length) throw new FilesystemError(76);
  Atomics.add(entries, sourceKey + 2, 1);
  try {
    if (Atomics.load(entries, sourceKey) !== handle || Atomics.load(entries, sourceKey + 1) < 0)
      throw new FilesystemError(76);
    let targetKey = CAPABILITY_HEADER;
    while (targetKey < destination.length && Atomics.load(destination, targetKey + 1) >= 0)
      targetKey += CAPABILITY_WORDS;
    if (targetKey === destination.length) throw new FilesystemError(51);
    const reservation = {
      handle,
      source: source.capabilities,
      sourceKey,
      target: target.capabilities,
      targetKey,
      targetOwner: target.owner,
      state: allocateSharedControl(8),
    };
    Atomics.store(destination, targetKey, handle);
    Atomics.store(destination, targetKey + 2, 0);
    Atomics.store(destination, targetKey + 1, 1);
    target.reservations.push(reservation);
    return reservation;
  } catch (error) {
    Atomics.sub(entries, sourceKey + 2, 1);
    throw error;
  }
}
export function sameFilesystemIdentity(
  expected: FilesystemIdentity,
  incoming: Pick<FilesystemIdentity, "owner" | "sections">,
): boolean {
  if (
    expected.owner !== incoming.owner ||
    incoming.sections.byteLength !== FILESYSTEM_SECTION_BYTES
  )
    return false;
  const own = new Int32Array(expected.sections),
    other = new Int32Array(incoming.sections);
  const previous = Atomics.load(own, 1);
  const challenges = crypto.getRandomValues(new Int32Array(2));
  const first = challenges[0]!;
  const second = challenges[1] === first ? first ^ -1 : challenges[1]!;
  try {
    Atomics.store(own, 1, first);
    if (Atomics.load(other, 1) !== first) return false;
    Atomics.store(own, 1, second);
    return Atomics.load(other, 1) === second;
  } finally {
    Atomics.store(own, 1, previous);
  }
}
export function connectFilesystemIdentity(
  identity: FilesystemIdentity,
  pool = new FilesystemRequestPool(identity.requestBudget),
  construction?: FilesystemOwnerConstruction,
  headroom: Headroom | null = null,
) {
  pool.assertBudget(identity.requestBudget);
  const requests = pool.take(identity.revocations[0]!, construction, headroom);
  const channel = new NativeMessageChannel();
  const pair = {
    client: { ...identity, port: channel.port1, requests },
    server: { ...identity, port: channel.port2, requests },
    pool,
  };
  const descriptor = { __proto__: null, value: pool, enumerable: false };
  objectDefineProperty(pair, "pool", descriptor);
  return pair;
}
export function createFilesystemConnection(
  parent?: FilesystemIdentity,
  publication?: PublicationConfiguration | WorkspaceConfiguration,
  construction?: FilesystemOwnerConstruction,
) {
  const identity = createFilesystemIdentity(parent, undefined, publication, construction);
  const pool = construction?.arenas
    ? new FilesystemRequestPool(
        identity.requestBudget,
        REQUEST_ARENA_BYTES,
        construction.arenas,
        construction.allocateShared,
      )
    : undefined;
  return connectFilesystemIdentity(identity, pool, construction);
}
/** The service lifetime is shared even by processes with independent parent lifetimes. */
export function revokeFilesystemService(connection: FilesystemIdentity): void {
  Atomics.store(new Int32Array(connection.ownerStates), 0, 1);
  wakeFilesystemWatch(connection.shared, true);
  wakeTransport(connection);
}
export function revokeFilesystem(connection: FilesystemIdentity): void {
  Atomics.compareExchange(new Int32Array(connection.revocations[0]!), 0, 0, 1);
  Atomics.compareExchange(new Int32Array(connection.ownerStates), connection.owner, 0, 1);
  // Revocation can make a watch readable, so it moves the observed watch generation: a waiter
  // that registers after this notify still sees the change by value.
  wakeFilesystemWatch(connection.shared, true);
  wakeTransport(connection);
}
/** Revokes synchronously, then waits without blocking the supervisor's event loop. Resolving
 * proves this identity cannot touch filesystem storage again, even if its worker is still alive.
 * Descendants have their own sections; their controllers must quiesce each identity separately. */
export async function waitForFilesystemQuiescence(connection: FilesystemIdentity): Promise<void> {
  revokeFilesystem(connection);
  const cells = new Int32Array(connection.sections);
  const revocation = new Int32Array(connection.revocations[0]!);
  const asyncAtomics = Atomics as typeof Atomics & {
    waitAsync(
      array: Int32Array,
      index: number,
      value: number,
    ): { async: boolean; value: string | Promise<string> };
  };
  for (;;) {
    const observed = Atomics.load(cells, 0);
    if (!observed || Atomics.load(revocation, 0) === 2) return;
    const waiting = asyncAtomics.waitAsync(cells, 0, observed);
    // A proven-dead reap may have notified between the check and registration without
    // changing an abandoned count. Recheck after registration and release that waiter too.
    if (Atomics.load(revocation, 0) === 2) {
      Atomics.notify(cells, 0);
      return;
    }
    if (waiting.async) await waiting.value;
  }
}
/** Call only after the guest has stopped, after waitForFilesystemQuiescence(), or from its own
 * quiescent dispose path. A stopped worker can leave an unfinished section and abandoned locks. */
export function reapFilesystem(connection: FilesystemIdentity): void {
  Atomics.store(new Int32Array(connection.revocations[0]!), 0, 2);
  Atomics.store(new Int32Array(connection.ownerStates), connection.owner, 2);
  wakeFilesystemWatch(connection.shared, true);
  if (connection.publication)
    new PublicationDomain(connection.publication.buffers).retireSession(
      connection.publication.session,
    );
  Atomics.notify(new Int32Array(connection.sections), 0);
  wakeTransport(connection);
}
export function wake(connection: FilesystemIdentity): void {
  const signal = new Int32ArrayConstructor(connection.signal);
  atomicsAdd(signal, 0, 1);
  atomicsNotify(signal, 0);
}
/** For a revocation, reap or transport failure already stored: wakes the transport watchers on
 * word 1, then everything waiting on word 0. */
export function wakeTransport(connection: FilesystemIdentity): void {
  const signal = new Int32ArrayConstructor(connection.signal);
  atomicsAdd(signal, SIGNAL_TRANSPORT, 1);
  atomicsNotify(signal, SIGNAL_TRANSPORT);
  wake(connection);
}
const encoder = new TextEncoder();
const decoder = new TextDecoder();
export function packJsonFragment(value: unknown, rawStrings: Uint8Array[]): Uint8Array {
  return encoder.encode(
    JSON.stringify(value, (key, item: unknown) => storedTransportValue(key, item, rawStrings)),
  );
}
export function packedPathWireDelta(
  path: string,
  rawCount: number,
): { readonly bytes: number; readonly rawAdded: number } {
  if (hasLoneSurrogate(path) && isCanonicalPath(path)) {
    const raw = encodePathBytes(path);
    const jsonBytes = 9 + String(rawCount).length; // `{"$raw":<index>}`
    const headerDelta = rawCount === 0 ? 5 : 0;
    return { bytes: jsonBytes + headerDelta + 4 + raw.byteLength, rawAdded: 1 };
  }
  return { bytes: encoder.encode(JSON.stringify(path)).byteLength, rawAdded: 0 };
}
export function framePackedPayload(
  jsonChunks: readonly Uint8Array[],
  jsonByteLength: number,
  rawStrings: readonly Uint8Array[],
): Uint8Array<ArrayBuffer> {
  if (!rawStrings.length) {
    const out = new Uint8ArrayConstructor(jsonByteLength);
    let offset = 0;
    for (let index = 0; index < jsonChunks.length; index++) {
      const chunk = jsonChunks[index]!;
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }
  let tailLength = 0;
  for (let index = 0; index < rawStrings.length; index++) {
    tailLength += 4 + rawStrings[index]!.length;
  }
  const framed = new Uint8ArrayConstructor(5 + jsonByteLength + tailLength);
  framed[0] = 0;
  const view = new DataView(framed.buffer);
  view.setUint32(1, jsonByteLength, true);
  let at = 5;
  for (let index = 0; index < jsonChunks.length; index++) {
    const chunk = jsonChunks[index]!;
    framed.set(chunk, at);
    at += chunk.byteLength;
  }
  for (let index = 0; index < rawStrings.length; index++) {
    const raw = rawStrings[index]!;
    view.setUint32(at, raw.length, true);
    framed.set(raw, at + 4);
    at += 4 + raw.length;
  }
  return framed;
}
export function pack(value: unknown): Uint8Array {
  const rawStrings: Uint8Array[] = [];
  const jsonBytes = packJsonFragment(value, rawStrings);
  if (!rawStrings.length) return jsonBytes;
  return framePackedPayload([jsonBytes], jsonBytes.length, rawStrings);
}
function storedTransportValue(_key: string, item: unknown, rawStrings: Uint8Array[]): unknown {
  if (item === undefined) return { $undefined: true };
  if (typeof item === "bigint") return { $bigint: bigintToString(item) };
  if (typeof item === "string") {
    if (!hasLoneSurrogate(item) || !isCanonicalPath(item)) return item;
    const index = rawStrings.length;
    rawStrings.push(encodePathBytes(item));
    return { $raw: index };
  }
  if (item instanceof Uint8ArrayConstructor) return { $bytes: Array.from(item) };
  if (item instanceof Map) return { $map: Array.from(item) };
  if (!item || typeof item !== "object" || Array.isArray(item)) return item;
  // Replacer results are not visited again. Escape literal records before their children
  // are encoded, so even bare tags and nested escape records retain their meaning.
  if (
    "$undefined" in item ||
    "$bigint" in item ||
    "$bytes" in item ||
    "$map" in item ||
    "$raw" in item ||
    "$record" in item
  )
    return { $record: Object.entries(item) };
  return item;
}
/** Whether TextDecoder accepts a view over this backing directly. The two local constructors
 * answer the common cases with one check; a buffer from another realm takes the slow brand test. */
function decodable(buffer: ArrayBufferLike): boolean {
  if (SharedArrayBufferConstructor !== undefined && buffer instanceof SharedArrayBufferConstructor)
    return false;
  if (buffer instanceof ArrayBuffer) return !(buffer as { resizable?: boolean }).resizable;
  return !(
    Reflect.get(buffer, "resizable") ||
    Object.prototype.toString.call(buffer) === "[object SharedArrayBuffer]"
  );
}
function decodeRawTail(tail: Uint8Array): string[] {
  const strings: string[] = [];
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let at = 0;
  while (at < tail.byteLength) {
    if (at + 4 > tail.byteLength) throw new FilesystemError(28, "truncated raw transport tail");
    const length = view.getUint32(at, true);
    at += 4;
    if (length > tail.byteLength - at)
      throw new FilesystemError(28, "truncated raw transport string");
    strings.push(decodePathBytes(tail.subarray(at, at + length)));
    at += length;
  }
  return strings;
}
export function unpack(bytes: Uint8Array): any {
  const safe = decodable(typedArrayBuffer(bytes)) ? bytes : new Uint8ArrayConstructor(bytes);
  let jsonSlice = safe;
  let rawStrings: readonly string[] | undefined;
  if (safe.byteLength > 0 && safe[0] === 0) {
    if (safe.byteLength < 5) throw new FilesystemError(28, "truncated transport frame");
    const jsonLength = new DataView(safe.buffer, safe.byteOffset, 5).getUint32(1, true);
    if (jsonLength > safe.byteLength - 5) throw new FilesystemError(28, "invalid transport frame");
    jsonSlice = safe.subarray(5, 5 + jsonLength);
    rawStrings = decodeRawTail(safe.subarray(5 + jsonLength));
  }
  const text = decoder.decode(jsonSlice);
  const value: unknown = JSON.parse(text);
  // A tag is an own object key beginning with "$", which JSON writes as `"$` or as the escape
  // for U+0024. Without either, no object is tagged and the parsed tree is already the answer.
  if (!stringIncludes(text, '"$') && !stringIncludes(text, "\\u0024")) return value;
  return transportValue(value, rawStrings);
}
function transportRecord(
  value: unknown,
  rawStrings: readonly string[] | undefined,
): Record<string, unknown> {
  if (!Array.isArray(value)) throw new FilesystemError(28, "invalid record transport value");
  const entries: [string, unknown][] = [];
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2)
      throw new FilesystemError(28, "invalid record transport entry");
    const rawKey = typeof entry[0] === "string" ? entry[0] : transportValue(entry[0], rawStrings);
    if (typeof rawKey !== "string") throw new FilesystemError(28, "invalid record transport entry");
    const decoded = transportValue(entry[1], rawStrings);
    if (decoded !== undefined) entries.push([rawKey, decoded]);
  }
  return Object.fromEntries(entries);
}
// JSON.parse results are private to this call, so untagged containers are decoded in place.
function transportArray(value: unknown[], rawStrings: readonly string[] | undefined): unknown[] {
  for (let index = 0; index < value.length; index++) {
    const item = value[index];
    if (!item || typeof item !== "object") continue;
    const decoded = transportValue(item, rawStrings);
    if (decoded === item) continue;
    // Match JSON reviver deletion without erasing unvalidated byte positions.
    if (decoded === undefined) delete value[index];
    else value[index] = decoded;
  }
  return value;
}
function transportPlain(
  item: Record<string, unknown>,
  rawStrings: readonly string[] | undefined,
): Record<string, unknown> {
  // Own keys only, like the tag checks: an inherited property is never ours to rewrite.
  const keys = objectKeys(item);
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    const child = item[key];
    if (!child || typeof child !== "object") continue;
    const decoded = transportValue(child, rawStrings);
    if (decoded === child) continue;
    if (decoded === undefined) delete item[key];
    else item[key] = decoded;
  }
  return item;
}
function transportMap(
  value: unknown,
  rawStrings: readonly string[] | undefined,
): Map<unknown, unknown> {
  if (!Array.isArray(value)) throw new FilesystemError(28, "invalid map transport value");
  const entries: [unknown, unknown][] = [];
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2)
      throw new FilesystemError(28, "invalid map transport entry");
    entries.push([transportValue(entry[0], rawStrings), transportValue(entry[1], rawStrings)]);
  }
  return new Map(entries);
}
function transportValue(item: unknown, rawStrings: readonly string[] | undefined): unknown {
  if (!item || typeof item !== "object") return item;
  if (Array.isArray(item)) return transportArray(item, rawStrings);
  // Tags are own keys, so a property inherited from a polluted prototype cannot forge one.
  const record = item as Record<string, unknown>;
  if (objectHasOwn(item, "$record")) return transportRecord(record.$record, rawStrings);
  if (objectHasOwn(item, "$undefined")) {
    if (record.$undefined !== true)
      throw new FilesystemError(28, "invalid undefined transport value");
    return undefined;
  }
  if (objectHasOwn(item, "$raw")) {
    const index = record.$raw;
    if (
      !rawStrings ||
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= rawStrings.length
    )
      throw new FilesystemError(28, "invalid raw string transport value");
    return rawStrings[index]!;
  }
  if (objectHasOwn(item, "$map")) return transportMap(record.$map, rawStrings);
  if (objectHasOwn(item, "$bigint")) {
    const digits = record.$bigint;
    if (typeof digits !== "string" || !/^(0|-?[1-9][0-9]*)$/.test(digits))
      throw new FilesystemError(28, "invalid bigint transport value");
    return BigIntConstructor(digits);
  }
  if (objectHasOwn(item, "$bytes")) return transportBytes(record.$bytes);
  return transportPlain(record, rawStrings);
}
function transportBytes(value: unknown): Uint8Array {
  if (!Array.isArray(value)) throw new FilesystemError(28, "invalid byte transport value");
  for (let index = 0; index < value.length; index++) {
    const byte: unknown = value[index];
    if (
      !Object.hasOwn(value, index) ||
      typeof byte !== "number" ||
      !Number.isInteger(byte) ||
      byte < 0 ||
      byte > 255
    )
      throw new FilesystemError(28, "invalid byte transport value");
  }
  return new Uint8ArrayConstructor(value);
}
export type RequestMessage =
  | { id: number; generation: number; offset: number; length: number; payload?: ArrayBuffer }
  | { transportClosed: true }
  | { sweep: true }
  | { trim: true }
  | { discard: number };
export function errno(error: unknown): number {
  if (error instanceof FilesystemError) return error.errno;
  if (error instanceof RangeError) return 22; // EFBIG
  if (
    (error as { code?: unknown })?.code === "ENOSPC" ||
    (error as { name?: unknown })?.name === "QuotaExceededError"
  )
    return 51;
  return 29; // EIO, never invent ENOENT for an internal failure.
}
