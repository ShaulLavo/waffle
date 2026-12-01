import {
  decodePathBytes,
  encodePathBytes,
  hasLoneSurrogate,
  isCanonicalPath,
  pathByteLength,
  writePathBytes,
} from "../../core/path-bytes.js";
import type { InodeMetadata } from "../workspace/workspace-types.js";
import type { CheckpointPublication } from "../storage.js";
import { parseFileIdentity, type FileIdentity } from "../storage/file-identity.js";
import {
  arrayAppend,
  typedArrayLength,
  typedArrayBuffer,
  typedArrayByteOffset,
  reflectApply,
} from "../../proc/intrinsics/core.js";
import {
  bigintToString,
  Uint8ArrayConstructor,
  DataViewConstructor,
  dataViewGetUint32,
  dataViewSetUint32,
  typedArrayByteLength,
  typedArraySubarray,
  typedArraySet,
} from "../../proc/intrinsics/host.js";
import {
  FilesystemError,
  isFileTime,
  type FileTime,
  type ResolvedPath,
  type SocketBinding,
} from "../../core/filesystem.js";
import type { PublicationLimits } from "../publication-internal.js";
import {
  isFilesystemVersion,
  optionalRequireDir,
  rootedBinding,
  rootedPath,
  type FilesystemVersion,
  type RootedFilesystemBinding,
  type RootedRequireDir,
} from "../rooted.js";

export interface MutationId {
  readonly session: number;
  readonly sequence: number;
}
export interface PublicationCut {
  readonly history: string;
  readonly generation: number;
}
export interface FileKey {
  readonly birthHistory: string;
  readonly ino: number;
}
export type MutationIntent =
  | {
      readonly kind: "bindSocketPath";
      readonly directory: number;
      readonly path: string;
      readonly lease: number;
    }
  | {
      readonly kind: "bindSocket";
      readonly parent: number;
      readonly name: string;
      readonly lease: number;
    }
  | {
      readonly kind: "unbindSocket";
      readonly binding: SocketBinding;
      readonly name: string;
      readonly lease: number;
      readonly unlink: boolean;
    }
  | { readonly kind: "write"; readonly handle: number; readonly offset: number }
  | { readonly kind: "append"; readonly handle: number }
  | {
      readonly kind: "resize";
      readonly handle: number;
      readonly size: number;
      readonly truncate: boolean;
    }
  | { readonly kind: "setMode"; readonly handle: number; readonly mode: number }
  /** Each time is resolved before admission; null leaves it alone. */
  | {
      readonly kind: "setTimes";
      readonly handle: number;
      readonly atime: FileTime | null;
      readonly mtime: FileTime | null;
    }
  | { readonly kind: "preopen"; readonly path: string }
  | {
      readonly kind: "mkdirp";
      readonly path: string;
      readonly root?: RootedFilesystemBinding;
      readonly requireDir?: RootedRequireDir;
      readonly noCreateInSymlink?: boolean;
    }
  /** With ifContent, the mutation input holds the expected bytes. */
  | {
      readonly kind: "remove";
      readonly path: string;
      readonly ifContent: boolean;
      readonly root?: RootedFilesystemBinding;
      readonly ifVersion?: FilesystemVersion;
    }
  | {
      readonly kind: "writeFile";
      readonly path: string;
      readonly append: boolean;
      readonly exclusive: boolean;
      readonly root?: RootedFilesystemBinding;
      readonly follow?: boolean;
      readonly ifVersion?: FilesystemVersion;
      readonly ifSize?: number;
      readonly ifSingleLink?: boolean;
      readonly requireDir?: RootedRequireDir;
      readonly noCreateInSymlink?: boolean;
    }
  | {
      readonly kind: "move";
      readonly from: string;
      readonly to: string;
      readonly root?: RootedFilesystemBinding;
      readonly requireDir?: RootedRequireDir;
      readonly noCreateInSymlink?: boolean;
    }
  | {
      readonly kind: "create";
      readonly path: ResolvedPath;
      readonly nodeKind: "file" | "directory" | "socket";
      readonly exclusive: boolean;
    }
  | { readonly kind: "symlink"; readonly path: ResolvedPath; readonly target: string }
  | { readonly kind: "link" | "rename"; readonly from: ResolvedPath; readonly to: ResolvedPath }
  | { readonly kind: "removePath"; readonly path: ResolvedPath; readonly directory: boolean };
export type MutationResult =
  | { readonly kind: "socket-path-binding"; readonly binding: SocketBinding; readonly name: string }
  | { readonly kind: "socket-binding"; readonly binding: SocketBinding }
  | { readonly kind: "void" }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "file-version"; readonly value: FilesystemVersion }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "append"; readonly written: number; readonly offset: number }
  | { readonly kind: "error"; readonly errno: number }
  | { readonly kind: "create-error"; readonly errno: number };
/** Every reference carries the resulting group revision, including removed namespace edges.
 * The private key and numeric content version retain their separate history-local roles. */
export interface PublicationFile extends FileKey, FileIdentity {}
export type PublicationEffect<F extends FileKey = PublicationFile> =
  | {
      readonly kind: "bytes";
      readonly file: F;
      readonly offset: number;
      readonly bytes: Uint8Array;
      readonly size: number;
      readonly version: number;
    }
  | {
      readonly kind: "resize";
      readonly file: F;
      readonly size: number;
      readonly version: number;
    }
  | {
      readonly kind: "metadata";
      readonly file: F;
      readonly mode: number;
      readonly mtime: number;
    }
  | {
      readonly kind: "entry";
      readonly parent: F;
      readonly name: string;
      readonly before: F | null;
      readonly after: F | null;
    }
  | (InodeMetadata & {
      readonly kind: "inode";
      readonly file: F;
      readonly mode: number;
      readonly mtime: number;
    });
export interface PublicationReceipt {
  readonly id: MutationId;
  readonly cut: PublicationCut;
  readonly result: MutationResult;
  readonly durability: { readonly kind: "untracked" };
}
export interface Publication {
  readonly receipt: PublicationReceipt;
  readonly changes: readonly PublicationEffect[];
}
export type ReceiptLookup =
  | { readonly kind: "committed"; readonly receipt: PublicationReceipt }
  | { readonly kind: "pending" }
  | { readonly kind: "retired" }
  | { readonly kind: "unknown" };
export type ChangePage =
  | {
      readonly kind: "changes";
      readonly publications: readonly Publication[];
      readonly next: PublicationCut;
    }
  | { readonly kind: "gap"; readonly current: PublicationCut };
export interface PublicationAdmission {
  readonly slot: number;
  readonly ticket: number;
  readonly id: MutationId;
}
export type AdmissionResult =
  | {
      readonly kind: "admitted";
      readonly admission: PublicationAdmission;
      readonly input: Uint8Array;
    }
  | { readonly kind: "duplicate"; readonly receipt: PublicationReceipt };
export interface PreparedPublication {
  readonly admission: PublicationAdmission;
  readonly receipt: PublicationReceipt;
  readonly result: Uint8Array;
  readonly effects: Uint8Array;
  readonly changed: boolean;
  readonly versions: readonly { slot: number; version: number }[];
}
export interface PublicationPin {
  readonly id: number;
  readonly cut: PublicationCut;
  readonly file: FileKey;
  readonly version: number;
  readonly bytes: Uint8Array;
}

export const CONTROL_WORDS = 11;
export const SESSION_WORDS = 4;
export const OP_WORDS = 9;
export const LOG_WORDS = 3;
export const PIN_WORDS = 3;
export const VERSION_SLOTS = 4096;
export const VERSION_WORDS = 3;
export const MAX_COUNTER = 0x7ffffffe;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const encode = TextEncoder.prototype.encode;
const decode = TextDecoder.prototype.decode;
const stringify = JSON.stringify;
const parse = JSON.parse;
function encodeText(value: string): Uint8Array {
  return reflectApply(encode, encoder, [value]);
}
function decodeText(bytes: Uint8Array): string {
  return reflectApply(decode, decoder, [bytes]);
}

export function bounded(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_COUNTER)
    throw new RangeError("publication limits must be positive bounded integers");
  return value;
}
export function validatePublicationLimits(limits: PublicationLimits): PublicationLimits {
  for (const value of Object.values(limits)) bounded(value);
  if (
    limits.operationsPerSession !== undefined &&
    limits.operationsPerSession * limits.sessions > limits.operations
  )
    throw new RangeError("publication pool cannot reserve every session quota");
  if (limits.effectBytes > Math.floor(limits.logBytes / limits.logRecords))
    throw new RangeError("publication log record cannot hold the effect bound");
  const allocation =
    limits.operations *
      (limits.inputBytes + limits.argumentBytes + limits.resultBytes + OP_WORDS * 4) +
    limits.sessions * SESSION_WORDS * 4 +
    limits.logRecords * LOG_WORDS * 4 +
    limits.logBytes +
    limits.pins * PIN_WORDS * 4 +
    limits.pinBytes +
    CONTROL_WORDS * 4;
  if (!Number.isSafeInteger(allocation) || allocation > MAX_COUNTER)
    throw new RangeError("publication arena is too large");
  return Object.freeze({ ...limits });
}
export function same(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false;
  return true;
}
export function words(value: number): readonly [number, number] {
  return [value >>> 0, Math.floor(value / 0x100000000)];
}
export function number(low: number, high: number): number {
  return (low >>> 0) + high * 0x100000000;
}
/** File times in intents are bigint; their canonical text is the decimal count. */
function canonicalValue(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? `${value}` : value;
}
function json(value: unknown, bound: number): Uint8Array {
  const result = encodeText(stringify(value, canonicalValue));
  if (result.length > bound) throw new FilesystemError(6, "publication record bound exceeded");
  return result;
}
function appendTailBytes(
  tails: Uint8Array[],
  offset: number,
  bytes: Uint8Array,
): { readonly at: number; readonly length: number; readonly next: number } {
  const length = typedArrayLength(bytes);
  arrayAppend(tails, bytes);
  return { at: offset, length, next: offset + length };
}
export function encodeResultBytes(result: MutationResult, bound: number): Uint8Array {
  if (result.kind !== "socket-path-binding" || !hasLoneSurrogate(result.name)) {
    return json(result, bound);
  }
  const nameBytes = encodePathBytes(result.name);
  const header = json({ kind: "socket-path-binding", binding: result.binding }, bound);
  const total = 5 + typedArrayLength(header) + 4 + typedArrayLength(nameBytes);
  if (total > bound) throw new FilesystemError(6, "publication record bound exceeded");
  const framed = new Uint8ArrayConstructor(total);
  const view = new DataViewConstructor(typedArrayBuffer(framed));
  framed[0] = 0;
  dataViewSetUint32(view, 1, typedArrayLength(header), true);
  typedArraySet(framed, header, 5);
  dataViewSetUint32(view, 5 + typedArrayLength(header), typedArrayLength(nameBytes), true);
  typedArraySet(framed, nameBytes, 9 + typedArrayLength(header));
  return framed;
}
function parseCompactResult(bytes: Uint8Array): MutationResult {
  if (typedArrayLength(bytes) < 9) throw new FilesystemError(29, "invalid publication result");
  const view = new DataViewConstructor(
    typedArrayBuffer(bytes),
    typedArrayByteOffset(bytes),
    typedArrayByteLength(bytes),
  );
  const headerLen = dataViewGetUint32(view, 1, true);
  if (headerLen > typedArrayLength(bytes) - 9)
    throw new FilesystemError(29, "invalid publication result");
  const nameLen = dataViewGetUint32(view, 5 + headerLen, true);
  if (9 + headerLen + nameLen !== typedArrayLength(bytes))
    throw new FilesystemError(29, "invalid publication result");
  const value: unknown = parse(decodeText(typedArraySubarray(bytes, 5, 5 + headerLen)));
  if (
    !value ||
    typeof value !== "object" ||
    !("kind" in value) ||
    value.kind !== "socket-path-binding" ||
    !("binding" in value)
  )
    throw new FilesystemError(29, "invalid publication result");
  const name = decodePathBytes(typedArraySubarray(bytes, 9 + headerLen, 9 + headerLen + nameLen));
  return { kind: "socket-path-binding", binding: socketBinding(value.binding), name };
}
export function parseResult(bytes: Uint8Array): MutationResult {
  if (typedArrayLength(bytes) > 0 && bytes[0] === 0) return parseCompactResult(bytes);
  const value: unknown = parse(decodeText(bytes));
  if (!value || typeof value !== "object" || !("kind" in value)) throw new FilesystemError(29);
  if (value.kind === "socket-path-binding" && "binding" in value && "name" in value)
    return {
      kind: "socket-path-binding",
      binding: socketBinding(value.binding),
      name: pathText(value.name),
    };
  if (value.kind === "socket-binding" && "binding" in value)
    return { kind: "socket-binding", binding: socketBinding(value.binding) };
  if (value.kind === "void") return { kind: "void" };
  if (value.kind === "number" && "value" in value && typeof value.value === "number")
    return { kind: "number", value: value.value };
  if (value.kind === "file-version" && "value" in value && isFilesystemVersion(value.value))
    return { kind: "file-version", value: value.value };
  if (value.kind === "boolean" && "value" in value && typeof value.value === "boolean")
    return { kind: "boolean", value: value.value };
  if (
    (value.kind === "error" || value.kind === "create-error") &&
    "errno" in value &&
    typeof value.errno === "number"
  )
    return { kind: value.kind, errno: value.errno };
  if (
    value.kind === "append" &&
    "written" in value &&
    typeof value.written === "number" &&
    "offset" in value &&
    typeof value.offset === "number"
  )
    return { kind: "append", written: value.written, offset: value.offset };
  throw new FilesystemError(29, "invalid publication result");
}

const INTENT_BINARY_TAG = 1;
const INTENT_CREATE_KIND: Record<"file" | "directory" | "socket", number> = {
  file: 0,
  directory: 1,
  socket: 2,
};

function varintSize(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new FilesystemError(28);
  let size = 1;
  let rest = Math.floor(value / 128);
  while (rest > 0) {
    size++;
    rest = Math.floor(rest / 128);
  }
  return size;
}

function writeVarint(target: Uint8Array, offset: number, value: number): number {
  let at = offset;
  let rest = value;
  while (rest >= 128) {
    target[at++] = (rest % 128) | 0x80;
    rest = Math.floor(rest / 128);
  }
  target[at++] = rest;
  return at;
}

function rawPathSize(value: string): number {
  if (!isCanonicalPath(value)) throw new FilesystemError(28);
  const length = pathByteLength(value);
  return varintSize(length) + length;
}

function writeRawPath(target: Uint8Array, offset: number, value: string): number {
  const length = pathByteLength(value);
  const at = writeVarint(target, offset, length);
  writePathBytes(value, typedArraySubarray(target, at, at + length));
  return at + length;
}

function resolvedPathSize(path: ResolvedPath): number {
  let size = 1 + rawPathSize(path.name);
  if (path.parent !== undefined) size += varintSize(path.parent);
  if (path.node !== undefined) size += varintSize(path.node);
  return size;
}

function writeResolvedPath(target: Uint8Array, offset: number, path: ResolvedPath): number {
  let flags = 0;
  if (path.parent !== undefined) flags |= 1;
  if (path.node !== undefined) flags |= 2;
  if (path.trailingSlash) flags |= 4;
  if (path.terminalDot) flags |= 8;
  let at = offset;
  target[at++] = flags;
  if (path.parent !== undefined) at = writeVarint(target, at, path.parent);
  if (path.node !== undefined) at = writeVarint(target, at, path.node);
  return writeRawPath(target, at, path.name);
}

function allocIntent(opCode: number, bodySize: number, bound: number): Uint8Array {
  const total = 2 + bodySize;
  if (total > bound) throw new FilesystemError(6, "publication record bound exceeded");
  const bytes = new Uint8ArrayConstructor(total);
  bytes[0] = INTENT_BINARY_TAG;
  bytes[1] = opCode;
  return bytes;
}

function encodePairIntent(opCode: number, from: string, to: string, bound: number): Uint8Array {
  const bytes = allocIntent(opCode, rawPathSize(from) + rawPathSize(to), bound);
  const afterFrom = writeRawPath(bytes, 2, from);
  writeRawPath(bytes, afterFrom, to);
  return bytes;
}

function encodeResolvedPairIntent(
  opCode: number,
  from: ResolvedPath,
  to: ResolvedPath,
  bound: number,
): Uint8Array {
  const bytes = allocIntent(opCode, resolvedPathSize(from) + resolvedPathSize(to), bound);
  const afterFrom = writeResolvedPath(bytes, 2, from);
  writeResolvedPath(bytes, afterFrom, to);
  return bytes;
}

function encodeUnbindSocketIntent(
  intent: Extract<MutationIntent, { kind: "unbindSocket" }>,
  bound: number,
): Uint8Array {
  const { binding, lease, unlink, name } = intent;
  const size =
    varintSize(binding.node) +
    varintSize(binding.parent) +
    varintSize(binding.ino) +
    varintSize(binding.parentIno) +
    varintSize(lease) +
    1 +
    rawPathSize(name);
  const bytes = allocIntent(8, size, bound);
  let at = writeVarint(bytes, 2, binding.node);
  at = writeVarint(bytes, at, binding.parent);
  at = writeVarint(bytes, at, binding.ino);
  at = writeVarint(bytes, at, binding.parentIno);
  at = writeVarint(bytes, at, lease);
  bytes[at++] = unlink ? 1 : 0;
  writeRawPath(bytes, at, name);
  return bytes;
}

function encodePathIntent(intent: MutationIntent, bound: number): Uint8Array | undefined {
  switch (intent.kind) {
    case "preopen":
    case "mkdirp": {
      const opCode = intent.kind === "preopen" ? 1 : 2;
      const bytes = allocIntent(opCode, rawPathSize(intent.path), bound);
      writeRawPath(bytes, 2, intent.path);
      return bytes;
    }
    case "remove": {
      const bytes = allocIntent(3, 1 + rawPathSize(intent.path), bound);
      bytes[2] = intent.ifContent ? 1 : 0;
      writeRawPath(bytes, 3, intent.path);
      return bytes;
    }
    case "writeFile": {
      const bytes = allocIntent(4, 1 + rawPathSize(intent.path), bound);
      bytes[2] = (intent.append ? 1 : 0) | (intent.exclusive ? 2 : 0);
      writeRawPath(bytes, 3, intent.path);
      return bytes;
    }
    case "move":
      return encodePairIntent(5, intent.from, intent.to, bound);
    case "bindSocketPath": {
      if (!isCanonicalPath(intent.path)) return undefined;
      const size =
        varintSize(intent.directory) + varintSize(intent.lease) + rawPathSize(intent.path);
      const bytes = allocIntent(6, size, bound);
      let at = writeVarint(bytes, 2, intent.directory);
      at = writeVarint(bytes, at, intent.lease);
      writeRawPath(bytes, at, intent.path);
      return bytes;
    }
    case "bindSocket": {
      const size = varintSize(intent.parent) + varintSize(intent.lease) + rawPathSize(intent.name);
      const bytes = allocIntent(7, size, bound);
      let at = writeVarint(bytes, 2, intent.parent);
      at = writeVarint(bytes, at, intent.lease);
      writeRawPath(bytes, at, intent.name);
      return bytes;
    }
    case "unbindSocket":
      return encodeUnbindSocketIntent(intent, bound);
    case "create": {
      const bytes = allocIntent(9, 1 + resolvedPathSize(intent.path), bound);
      bytes[2] = INTENT_CREATE_KIND[intent.nodeKind] | (intent.exclusive ? 4 : 0);
      writeResolvedPath(bytes, 3, intent.path);
      return bytes;
    }
    case "symlink": {
      const bytes = allocIntent(
        10,
        resolvedPathSize(intent.path) + rawPathSize(intent.target),
        bound,
      );
      const afterPath = writeResolvedPath(bytes, 2, intent.path);
      writeRawPath(bytes, afterPath, intent.target);
      return bytes;
    }
    case "link":
      return encodeResolvedPairIntent(11, intent.from, intent.to, bound);
    case "rename":
      return encodeResolvedPairIntent(12, intent.from, intent.to, bound);
    case "removePath": {
      const bytes = allocIntent(13, 1 + resolvedPathSize(intent.path), bound);
      bytes[2] = intent.directory ? 1 : 0;
      writeResolvedPath(bytes, 3, intent.path);
      return bytes;
    }
    default:
      return undefined;
  }
}

/** Compact binary framing keeps legacy ASCII, Unicode, and migrated path intents within 8 KiB. */
export function encodeIntent(intent: MutationIntent, bound: number): Uint8Array {
  const path = encodePathIntent(intent, bound);
  if (!path) return json(intent, bound);
  if (!("root" in intent) || !intent.root) return path;
  const { root } = intent;
  const id = bigintToString(root.id, 16);
  const version = "ifVersion" in intent ? (intent.ifVersion ?? "") : "";
  const size = intent.kind === "writeFile" ? intent.ifSize : undefined;
  const requireDir = "requireDir" in intent ? intent.requireDir : undefined;
  const noCreateInSymlink = "noCreateInSymlink" in intent && intent.noCreateInSymlink === true;
  const requireDirBytes = requireDir
    ? rawPathSize(requireDir.path) + rawPathSize(requireDir.nodeId)
    : 0;
  const bytes = allocIntent(
    14,
    1 +
      rawPathSize(root.path) +
      rawPathSize(root.workspace) +
      rawPathSize(id) +
      rawPathSize(version) +
      (size === undefined ? 0 : varintSize(size)) +
      requireDirBytes +
      typedArrayLength(path),
    bound,
  );
  let flags = size === undefined ? 0 : 4;
  if (intent.kind === "writeFile") {
    if (intent.follow) flags |= 1;
    if (intent.ifSingleLink) flags |= 2;
  }
  if (noCreateInSymlink) flags |= 8;
  if (requireDir) flags |= 16;
  bytes[2] = flags;
  let at = writeRawPath(bytes, 3, root.path);
  at = writeRawPath(bytes, at, root.workspace);
  at = writeRawPath(bytes, at, id);
  at = writeRawPath(bytes, at, version);
  if (size !== undefined) at = writeVarint(bytes, at, size);
  if (requireDir) {
    at = writeRawPath(bytes, at, requireDir.path);
    at = writeRawPath(bytes, at, requireDir.nodeId);
  }
  typedArraySet(bytes, path, at);
  return bytes;
}

function checkpointObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new FilesystemError(29, "invalid publication checkpoint");
  return Object.fromEntries(Object.entries(value));
}
function checkpointInteger(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max)
    throw new FilesystemError(29, "invalid checkpoint counter");
  return value;
}
function checkpointLimits(value: unknown): PublicationLimits {
  const limits = checkpointObject(value);
  return validatePublicationLimits({
    sessions: checkpointInteger(limits.sessions),
    operations: checkpointInteger(limits.operations),
    ...(limits.operationsPerSession === undefined
      ? {}
      : { operationsPerSession: checkpointInteger(limits.operationsPerSession) }),
    inputBytes: checkpointInteger(limits.inputBytes),
    argumentBytes: checkpointInteger(limits.argumentBytes),
    effectBytes: checkpointInteger(limits.effectBytes),
    effects: checkpointInteger(limits.effects),
    resultBytes: checkpointInteger(limits.resultBytes),
    logRecords: checkpointInteger(limits.logRecords),
    logBytes: checkpointInteger(limits.logBytes),
    pins: checkpointInteger(limits.pins),
    pinBytes: checkpointInteger(limits.pinBytes),
  });
}
export function sameLimits(left: PublicationLimits, right: PublicationLimits): boolean {
  return (
    Object.entries(left).every(([key, value]) => Reflect.get(right, key) === value) &&
    Object.keys(left).length === Object.keys(right).length
  );
}
function checkpointReceipt(
  value: unknown,
  cut: PublicationCut,
  serial: number,
  resultBytes: number,
): PublicationReceipt {
  const receipt = decodeReceipt(value);
  checkpointInteger(receipt.id.session, serial);
  checkpointInteger(receipt.id.sequence, MAX_COUNTER);
  checkpointInteger(receipt.cut.generation, cut.generation);
  if (!receipt.id.session || !receipt.id.sequence || receipt.cut.history !== cut.history)
    throw new FilesystemError(29, "invalid checkpoint receipt identity");
  encodeResultBytes(receipt.result, resultBytes);
  return receipt;
}
export function snapshotPublicationCheckpoint(value: unknown): CheckpointPublication {
  const data = checkpointObject(value);
  if (data.kind !== "settled-publication-v1")
    throw new FilesystemError(29, "invalid publication checkpoint kind");
  const limits = checkpointLimits(data.limits),
    cut = publicationCut(data.cut);
  if (!cut.history.length || cut.history.length > 256)
    throw new FilesystemError(29, "invalid checkpoint history bound");
  const sessionSerial = checkpointInteger(data.sessionSerial, MAX_COUNTER);
  if (
    !Array.isArray(data.receipts) ||
    data.receipts.length > limits.operations ||
    !Array.isArray(data.changes) ||
    data.changes.length > limits.logRecords ||
    !Array.isArray(data.contentVersions) ||
    data.contentVersions.length > VERSION_SLOTS
  )
    throw new FilesystemError(29, "checkpoint publication bound exceeded");
  const ids = new Set<string>();
  const receipts = data.receipts.map((value: unknown) => {
    const receipt = checkpointReceipt(value, cut, sessionSerial, limits.resultBytes);
    const key = `${receipt.id.session}:${receipt.id.sequence}`;
    if (ids.has(key)) throw new FilesystemError(29, "duplicate checkpoint receipt");
    ids.add(key);
    return receipt;
  });
  let generation = cut.generation - data.changes.length;
  const changes = data.changes.map((value: unknown) => {
    if (!(value instanceof Uint8ArrayConstructor) || typedArrayLength(value) > limits.effectBytes)
      throw new FilesystemError(29, "invalid checkpoint change bytes");
    const bytes = new Uint8ArrayConstructor(typedArrayLength(value));
    typedArraySet(bytes, value);
    const publication = decodeEffects(bytes);
    const receipt = checkpointReceipt(publication.receipt, cut, sessionSerial, limits.resultBytes);
    if (
      receipt.cut.generation !== ++generation ||
      publication.changes.length === 0 ||
      publication.changes.length > limits.effects
    )
      throw new FilesystemError(29, "checkpoint changes are not a settled suffix");
    for (const effect of publication.changes) {
      if (effect.kind !== "bytes" && effect.kind !== "resize") continue;
      checkpointInteger(effect.size);
      checkpointInteger(effect.version, receipt.cut.generation);
      if (effect.kind === "bytes")
        checkpointInteger(effect.offset, effect.size - typedArrayLength(effect.bytes));
    }
    return bytes;
  });
  const inos = new Set<number>();
  const contentVersions = data.contentVersions.map((value: unknown) => {
    const entry = checkpointObject(value),
      ino = checkpointInteger(entry.ino, MAX_COUNTER),
      version = checkpointInteger(entry.version, cut.generation);
    if (!ino || inos.has(ino)) throw new FilesystemError(29, "invalid checkpoint content identity");
    inos.add(ino);
    return { ino, version };
  });
  return {
    kind: "settled-publication-v1",
    cut,
    sessionSerial,
    limits,
    receipts,
    changes,
    contentVersions,
  };
}

export function mapPublicationFiles<F extends FileKey, G extends FileKey>(
  effect: PublicationEffect<F>,
  map: (file: F) => G,
): PublicationEffect<G> {
  if (effect.kind === "entry")
    return {
      ...effect,
      parent: map(effect.parent),
      before: effect.before && map(effect.before),
      after: effect.after && map(effect.after),
    };
  return { ...effect, file: map(effect.file) };
}
function storedPublicationFile(file: PublicationFile) {
  return { ...file, id: bigintToString(file.id, 16), version: bigintToString(file.version, 16) };
}

function encodeWireReceipt(
  receipt: PublicationReceipt,
  tails: Uint8Array[],
  offset: number,
): { readonly wire: unknown; readonly next: number } {
  if (receipt.result.kind !== "socket-path-binding" || !hasLoneSurrogate(receipt.result.name)) {
    return { wire: receipt, next: offset };
  }
  const appended = appendTailBytes(tails, offset, encodePathBytes(receipt.result.name));
  return {
    wire: {
      ...receipt,
      result: {
        kind: "socket-path-binding",
        binding: receipt.result.binding,
        nameBytes: { at: appended.at, length: appended.length },
      },
    },
    next: appended.next,
  };
}

// Effects use one bounded JSON header and raw byte tails. Encoding finishes before the first
// visible effect. The log stores owned copies; decoded byte ranges never alias shared storage.
export function encodeEffects(
  receipt: PublicationReceipt,
  changes: readonly PublicationEffect[],
  bound: number,
): Uint8Array {
  const tails: Uint8Array[] = [];
  const wireReceipt = encodeWireReceipt(receipt, tails, 0);
  let length = wireReceipt.next;
  const metadata: unknown[] = [];
  for (let index = 0; index < changes.length; index++) {
    const change = mapPublicationFiles(changes[index]!, storedPublicationFile);
    if (change.kind === "entry") {
      if (!isCanonicalPath(change.name)) throw new FilesystemError(28);
      if (!hasLoneSurrogate(change.name)) {
        arrayAppend(metadata, change);
        continue;
      }
      const appended = appendTailBytes(tails, length, encodePathBytes(change.name));
      length = appended.next;
      arrayAppend(metadata, {
        kind: "entry",
        parent: change.parent,
        before: change.before,
        after: change.after,
        nameBytes: { at: appended.at, length: appended.length },
      });
      continue;
    }
    if (change.kind === "inode" && change.nodeKind === "symlink") {
      if (!isCanonicalPath(change.target)) throw new FilesystemError(28);
      if (!hasLoneSurrogate(change.target)) {
        arrayAppend(metadata, change);
        continue;
      }
      const appended = appendTailBytes(tails, length, encodePathBytes(change.target));
      length = appended.next;
      arrayAppend(metadata, {
        kind: "inode",
        file: change.file,
        mode: change.mode,
        mtime: change.mtime,
        nodeKind: "symlink",
        targetBytes: { at: appended.at, length: appended.length },
      });
      continue;
    }
    if (change.kind !== "bytes") {
      arrayAppend(metadata, change);
      continue;
    }
    const appended = appendTailBytes(tails, length, change.bytes);
    length = appended.next;
    arrayAppend(metadata, { ...change, bytes: { at: appended.at, length: appended.length } });
  }
  const header = json({ receipt: wireReceipt.wire, changes: metadata }, bound);
  if (4 + typedArrayLength(header) + length > bound)
    throw new FilesystemError(6, "publication effect bytes exceeded");
  const bytes = new Uint8ArrayConstructor(4 + typedArrayLength(header) + length);
  dataViewSetUint32(
    new DataViewConstructor(typedArrayBuffer(bytes)),
    0,
    typedArrayLength(header),
    true,
  );
  typedArraySet(bytes, header, 4);
  let at = 4 + typedArrayLength(header);
  for (let index = 0; index < tails.length; index++) {
    const tail = tails[index]!;
    typedArraySet(bytes, tail, at);
    at += typedArrayLength(tail);
  }
  return bytes;
}
function decodeTailRange(range: unknown, tail: Uint8Array): Uint8Array {
  if (
    !range ||
    typeof range !== "object" ||
    !("at" in range) ||
    typeof range.at !== "number" ||
    !("length" in range) ||
    typeof range.length !== "number" ||
    !Number.isSafeInteger(range.at) ||
    !Number.isSafeInteger(range.length) ||
    range.at < 0 ||
    range.length < 0 ||
    range.at + range.length > typedArrayLength(tail)
  )
    throw new FilesystemError(29);
  return typedArraySubarray(tail, range.at, range.at + range.length);
}
export function decodeEffects(bytes: Uint8Array): Publication {
  const length = dataViewGetUint32(
    new DataViewConstructor(
      typedArrayBuffer(bytes),
      typedArrayByteOffset(bytes),
      typedArrayByteLength(bytes),
    ),
    0,
    true,
  );
  // This is the private paired codec, not a guest RPC argument. Validate before narrowing.
  const value: unknown = parse(decodeText(typedArraySubarray(bytes, 4, 4 + length)));
  if (
    !value ||
    typeof value !== "object" ||
    !("receipt" in value) ||
    !("changes" in value) ||
    !Array.isArray(value.changes)
  )
    throw new FilesystemError(29);
  const tail = typedArraySubarray(bytes, 4 + length);
  const receipt = decodeReceipt(value.receipt, tail);
  const changes: PublicationEffect[] = [];
  for (let index = 0; index < value.changes.length; index++)
    arrayAppend(changes, decodeEffect(value.changes[index], tail));
  return { receipt, changes };
}
function decodeReceiptResult(value: unknown, tail?: Uint8Array): MutationResult {
  if (
    tail &&
    value &&
    typeof value === "object" &&
    "kind" in value &&
    value.kind === "socket-path-binding" &&
    "binding" in value &&
    "nameBytes" in value
  ) {
    return {
      kind: "socket-path-binding",
      binding: socketBinding(value.binding),
      name: decodePathBytes(decodeTailRange(value.nameBytes, tail)),
    };
  }
  return parseResult(encodeText(stringify(value)));
}
function decodeReceipt(value: unknown, tail?: Uint8Array): PublicationReceipt {
  if (
    !value ||
    typeof value !== "object" ||
    !("id" in value) ||
    !("cut" in value) ||
    !("result" in value)
  )
    throw new FilesystemError(29);
  const id = value.id,
    cut = value.cut;
  if (
    !id ||
    typeof id !== "object" ||
    !("session" in id) ||
    typeof id.session !== "number" ||
    !("sequence" in id) ||
    typeof id.sequence !== "number"
  )
    throw new FilesystemError(29);
  if (
    !cut ||
    typeof cut !== "object" ||
    !("history" in cut) ||
    typeof cut.history !== "string" ||
    !("generation" in cut) ||
    typeof cut.generation !== "number"
  )
    throw new FilesystemError(29);
  return {
    id: { session: id.session, sequence: id.sequence },
    cut: { history: cut.history, generation: cut.generation },
    result: decodeReceiptResult(value.result, tail),
    durability: { kind: "untracked" },
  };
}
function fileKey(value: unknown): FileKey {
  if (
    !value ||
    typeof value !== "object" ||
    !("birthHistory" in value) ||
    typeof value.birthHistory !== "string" ||
    !("ino" in value) ||
    typeof value.ino !== "number"
  )
    throw new FilesystemError(29);
  return { birthHistory: value.birthHistory, ino: value.ino };
}
function publicationFile(value: unknown): PublicationFile {
  const key = fileKey(value);
  try {
    return { ...key, ...parseFileIdentity(value) };
  } catch {
    throw new FilesystemError(29, "invalid publication file identity");
  }
}
function decodeEffect(value: unknown, tail: Uint8Array): PublicationEffect {
  if (!value || typeof value !== "object" || !("kind" in value)) throw new FilesystemError(29);
  if (value.kind === "entry" && "parent" in value && "before" in value && "after" in value) {
    let name: string;
    if ("nameBytes" in value) {
      name = decodePathBytes(decodeTailRange(value.nameBytes, tail));
    } else if ("name" in value && typeof value.name === "string" && isCanonicalPath(value.name)) {
      name = value.name;
    } else throw new FilesystemError(29);
    return {
      kind: "entry",
      parent: publicationFile(value.parent),
      name,
      before: value.before === null ? null : publicationFile(value.before),
      after: value.after === null ? null : publicationFile(value.after),
    };
  }
  if (!("file" in value)) throw new FilesystemError(29);
  const file = publicationFile(value.file);
  if (
    (value.kind === "metadata" || value.kind === "inode") &&
    "mode" in value &&
    typeof value.mode === "number" &&
    "mtime" in value &&
    typeof value.mtime === "number"
  ) {
    if (value.kind === "metadata")
      return { kind: "metadata", file, mode: value.mode, mtime: value.mtime };
    return {
      kind: "inode",
      file,
      mode: value.mode,
      mtime: value.mtime,
      ...decodeInodeMetadata(value, tail),
    };
  }
  return decodeContentEffect(value, file, tail);
}
function decodeInodeMetadata(value: object, tail: Uint8Array): InodeMetadata {
  if (!("nodeKind" in value)) throw new FilesystemError(29);
  const target = "target" in value ? value.target : undefined;
  if (value.nodeKind === "file" || value.nodeKind === "directory" || value.nodeKind === "socket") {
    if (target !== undefined || "targetBytes" in value) throw new FilesystemError(29);
    return { nodeKind: value.nodeKind };
  }
  if (value.nodeKind !== "symlink") throw new FilesystemError(29);
  let decodedTarget: string;
  if ("targetBytes" in value) {
    decodedTarget = decodePathBytes(decodeTailRange(value.targetBytes, tail));
  } else if (typeof target === "string" && isCanonicalPath(target)) {
    decodedTarget = target;
  } else throw new FilesystemError(29);
  if (!decodedTarget || decodedTarget.includes("\0")) throw new FilesystemError(29);
  return { nodeKind: "symlink", target: decodedTarget };
}
function decodeContentEffect(
  value: object & { readonly kind: unknown },
  file: PublicationFile,
  tail: Uint8Array,
): PublicationEffect {
  if (
    !("size" in value) ||
    typeof value.size !== "number" ||
    !("version" in value) ||
    typeof value.version !== "number"
  )
    throw new FilesystemError(29);
  if (value.kind === "resize")
    return { kind: "resize", file, size: value.size, version: value.version };
  if (
    value.kind !== "bytes" ||
    !("offset" in value) ||
    typeof value.offset !== "number" ||
    !("bytes" in value)
  )
    throw new FilesystemError(29);
  const range = value.bytes;
  if (
    !range ||
    typeof range !== "object" ||
    !("at" in range) ||
    typeof range.at !== "number" ||
    !("length" in range) ||
    typeof range.length !== "number" ||
    !Number.isSafeInteger(range.at) ||
    !Number.isSafeInteger(range.length) ||
    range.at < 0 ||
    range.length < 0 ||
    range.at + range.length > typedArrayLength(tail)
  )
    throw new FilesystemError(29);
  return {
    kind: "bytes",
    file,
    size: value.size,
    version: value.version,
    offset: value.offset,
    bytes: copyEffectBytes(tail, range.at, range.length),
  };
}
function copyEffectBytes(tail: Uint8Array, at: number, length: number): Uint8Array {
  const bytes = new Uint8ArrayConstructor(length);
  typedArraySet(bytes, typedArraySubarray(tail, at, at + length));
  return bytes;
}
function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new FilesystemError(28);
  return value;
}
function text(value: unknown): string {
  if (typeof value !== "string") throw new FilesystemError(28);
  return value;
}
function pathText(value: unknown): string {
  if (typeof value !== "string" || !isCanonicalPath(value)) throw new FilesystemError(28);
  return value;
}
function fileTime(value: unknown): FileTime | null {
  if (value !== null && !isFileTime(value)) throw new FilesystemError(28);
  return value;
}
function path(value: unknown): ResolvedPath {
  if (!value || typeof value !== "object" || !("name" in value)) throw new FilesystemError(28);
  return {
    parent: !("parent" in value) || value.parent === undefined ? undefined : integer(value.parent),
    node: !("node" in value) || value.node === undefined ? undefined : integer(value.node),
    name: pathText(value.name),
    trailingSlash: "trailingSlash" in value && value.trailingSlash === true,
    terminalDot: "terminalDot" in value && value.terminalDot === true,
  };
}
function hostWriteIntent(args: readonly unknown[]): Extract<MutationIntent, { kind: "writeFile" }> {
  const [
    path,
    append,
    exclusive,
    scope,
    follow,
    version,
    size,
    singleLink,
    requireDir,
    noCreateInSymlink,
  ] = args;
  if (scope === undefined)
    return {
      kind: "writeFile",
      path: pathText(path),
      append: append === true,
      exclusive: exclusive === true,
    };
  if (
    append === true ||
    (exclusive === true && (version !== undefined || size !== undefined || singleLink === true))
  )
    throw new FilesystemError(28);
  return {
    kind: "writeFile",
    path: rootedPath(path),
    append: false,
    exclusive: exclusive === true,
    root: rootedBinding(scope),
    follow: follow === true,
    ifVersion: optionalVersion(version),
    ifSize: size === undefined ? undefined : integer(size),
    ifSingleLink: singleLink === true,
    requireDir: optionalRequireDir(requireDir),
    noCreateInSymlink: noCreateInSymlink === true,
  };
}
function optionalVersion(value: unknown): FilesystemVersion | undefined {
  if (value === undefined) return;
  if (!isFilesystemVersion(value)) throw new FilesystemError(28);
  return value;
}
/** Normalize the legacy string boundary once, before admission or asynchronous preparation. */
export function mutationIntent(
  operation: string,
  args: readonly unknown[],
): MutationIntent | undefined {
  const [a, b, c] = args;
  switch (operation) {
    case "bindSocketPath":
      return {
        kind: "bindSocketPath",
        directory: integer(a),
        path: text(b),
        lease: integer(c),
      };
    case "bindSocket":
      return { kind: "bindSocket", parent: integer(a), name: pathText(b), lease: integer(c) };
    case "unbindSocket":
      return {
        kind: "unbindSocket",
        binding: socketBinding(a),
        name: pathText(b),
        lease: integer(c),
        unlink: args[3] === true,
      };
    case "write":
      return { kind: "write", handle: integer(a), offset: integer(b) };
    case "append":
      return { kind: "append", handle: integer(a) };
    case "resize":
      return { kind: "resize", handle: integer(a), size: integer(b), truncate: c === true };
    case "setMode":
      return { kind: "setMode", handle: integer(a), mode: integer(b) };
    case "setTimes":
      return { kind: "setTimes", handle: integer(a), atime: fileTime(b), mtime: fileTime(c) };
    case "preopen":
      return { kind: operation, path: pathText(a) };
    case "mkdirp":
      return b === undefined
        ? { kind: operation, path: pathText(a) }
        : {
            kind: operation,
            path: rootedPath(a, true),
            root: rootedBinding(b),
            requireDir: optionalRequireDir(c),
            noCreateInSymlink: args[3] === true,
          };
    case "remove":
      if (b !== undefined && typeof b !== "boolean") throw new FilesystemError(28);
      return c === undefined
        ? { kind: operation, path: pathText(a), ifContent: b === true }
        : {
            kind: operation,
            path: rootedPath(a),
            ifContent: b === true,
            root: rootedBinding(c),
            ifVersion: optionalVersion(args[3]),
          };
    case "writeFile":
      return hostWriteIntent(args);
    case "move":
      return c === undefined
        ? { kind: operation, from: pathText(a), to: pathText(b) }
        : {
            kind: operation,
            from: rootedPath(a),
            to: rootedPath(b),
            root: rootedBinding(c),
            requireDir: optionalRequireDir(args[3]),
            noCreateInSymlink: args[4] === true,
          };
    case "create":
      if (b !== "file" && b !== "directory" && b !== "socket") throw new FilesystemError(28);
      return { kind: "create", path: path(a), nodeKind: b, exclusive: c !== false };
    case "symlink":
      return { kind: "symlink", path: path(a), target: pathText(b) };
    case "link":
    case "rename":
      return { kind: operation, from: path(a), to: path(b) };
    case "removePath":
      return { kind: "removePath", path: path(a), directory: b === true };
    default:
      return undefined;
  }
}
export function publicationAdmission(value: unknown): PublicationAdmission {
  if (
    !value ||
    typeof value !== "object" ||
    !("slot" in value) ||
    !("ticket" in value) ||
    !("id" in value)
  )
    throw new FilesystemError(28);
  const id = value.id;
  if (!id || typeof id !== "object" || !("session" in id) || !("sequence" in id))
    throw new FilesystemError(28);
  return {
    slot: integer(value.slot),
    ticket: integer(value.ticket),
    id: { session: integer(id.session), sequence: integer(id.sequence) },
  };
}
export function publicationCut(value: unknown): PublicationCut {
  if (!value || typeof value !== "object" || !("history" in value) || !("generation" in value))
    throw new FilesystemError(28);
  return { history: text(value.history), generation: integer(value.generation) };
}
function socketBinding(value: unknown): SocketBinding {
  if (
    !value ||
    typeof value !== "object" ||
    !("node" in value) ||
    !("parent" in value) ||
    !("ino" in value) ||
    !("parentIno" in value)
  )
    throw new FilesystemError(28);
  return {
    node: integer(value.node),
    parent: integer(value.parent),
    ino: integer(value.ino),
    parentIno: integer(value.parentIno),
  };
}
export function mutationValue(
  result: MutationResult,
):
  | number
  | boolean
  | FilesystemVersion
  | SocketBinding
  | { binding: SocketBinding; name: string }
  | { written: number; offset: number }
  | { error: number }
  | undefined {
  switch (result.kind) {
    case "socket-path-binding":
      return { binding: result.binding, name: result.name };
    case "socket-binding":
      return result.binding;
    case "void":
      return;
    case "number":
    case "file-version":
      return result.value;
    case "boolean":
      return result.value;
    case "append":
      return { written: result.written, offset: result.offset };
    case "error":
      throw new FilesystemError(result.errno);
    case "create-error":
      return { error: result.errno };
    default: {
      const exhaustive: never = result;
      return exhaustive;
    }
  }
}
