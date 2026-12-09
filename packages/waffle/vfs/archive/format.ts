import { Ascii, CONTROL_JSON_MAX_DEPTH, U32_MAX, Utf16Surrogate } from "./format-chars.js";
import type { ArchiveLimits } from "../public/types.js";
import { NAME_MAX, PATH_MAX } from "../types.js";

export const ARCHIVE_FORMAT_V1 = "waffle-diskfs-archive-v1" as const;
export const ARCHIVE_MAGIC = new Uint8Array([0x57, 0x41, 0x46, 0x44, 0x41, 0x30, 0x30, 0x31]); // "WAFDA001"
export const ARCHIVE_FRAME_HEADER_BYTES = 8;
const ARCHIVE_MAX_PAYLOAD_BYTES = 65_536;
const ARCHIVE_DATA_HEADER_BYTES = 16;
export const ARCHIVE_MAX_DATA_CHUNK_BYTES = ARCHIVE_MAX_PAYLOAD_BYTES - ARCHIVE_DATA_HEADER_BYTES; // 65,520
const ARCHIVE_HOLE_PAYLOAD_BYTES = 24;

const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = Object.freeze({
  maxEntries: 1_000_000,
  maxLogicalBytes: 1n << 40n,
  maxStoredBytes: 1n << 40n,
});

export const ArchiveFrameKind = {
  MANIFEST: 1,
  DIRECTORY: 2,
  FILE: 3,
  SYMLINK: 4,
  FIFO: 5,
  HARDLINK: 6,
  DATA: 7,
  HOLE: 8,
  FILE_END: 9,
  END: 10,
} as const;

export type ArchiveFrameKindValue = (typeof ArchiveFrameKind)[keyof typeof ArchiveFrameKind];

export type ArchiveErrorCode =
  | "INVALID_MAGIC"
  | "INVALID_FRAME"
  | "INVALID_CONTROL"
  | "INVALID_ORDER"
  | "INVALID_PATH"
  | "INVALID_HARDLINK"
  | "INVALID_SEAL"
  | "UNSUPPORTED_ENTRY"
  | "LIMIT_EXCEEDED"
  | "DIGEST_MISMATCH"
  | "TRAILING_DATA"
  | "TRUNCATED"
  | "ABORTED";

export class ArchiveError extends Error {
  readonly code: ArchiveErrorCode;
  constructor(code: ArchiveErrorCode, message: string) {
    super(message);
    this.name = "ArchiveError";
    this.code = code;
  }
}

export interface ArchiveMetadata {
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly atimeNs: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly inodeSeal: boolean;
  readonly treeSeal: boolean;
}

export interface ManifestFrame {
  readonly format: typeof ARCHIVE_FORMAT_V1;
  readonly sourceUuid: string;
  readonly features: number;
  readonly commit: bigint;
}

export interface DirectoryFrame {
  readonly inodeId: bigint;
  readonly parentId: bigint;
  readonly name: Uint8Array;
  readonly metadata: ArchiveMetadata;
}

export interface FileFrame {
  readonly inodeId: bigint;
  readonly parentId: bigint;
  readonly name: Uint8Array;
  readonly metadata: ArchiveMetadata;
  readonly size: bigint;
}

export interface SymlinkFrame {
  readonly inodeId: bigint;
  readonly parentId: bigint;
  readonly name: Uint8Array;
  readonly metadata: ArchiveMetadata;
  readonly target: Uint8Array;
}

export interface FifoFrame {
  readonly inodeId: bigint;
  readonly parentId: bigint;
  readonly name: Uint8Array;
  readonly metadata: ArchiveMetadata;
}

export interface HardlinkFrame {
  readonly parentId: bigint;
  readonly name: Uint8Array;
  readonly targetInodeId: bigint;
}

export interface DataFrame {
  readonly inodeId: bigint;
  readonly offset: bigint;
  readonly data: Uint8Array;
}

export interface HoleFrame {
  readonly inodeId: bigint;
  readonly offset: bigint;
  readonly length: bigint;
}

export interface FileEndFrame {
  readonly inodeId: bigint;
  readonly finalOffset: bigint;
}

export interface EndFrame {
  readonly entries: bigint;
  readonly inodes: bigint;
  readonly logicalBytes: bigint;
  readonly storedBytes: bigint;
  readonly sha256: string;
}

const U64_MAX = 0xffff_ffff_ffff_ffffn;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;
const B64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64URL_DECODE = new Int8Array(128).fill(-1);
for (let i = 0; i < B64URL_ALPHABET.length; i++) {
  B64URL_DECODE[B64URL_ALPHABET.charCodeAt(i)] = i;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export function bytesToHexLower(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function resolveArchiveLimits(partial?: Partial<ArchiveLimits>): ArchiveLimits {
  const maxEntries = partial?.maxEntries ?? DEFAULT_ARCHIVE_LIMITS.maxEntries;
  const maxLogicalBytes = partial?.maxLogicalBytes ?? DEFAULT_ARCHIVE_LIMITS.maxLogicalBytes;
  const maxStoredBytes = partial?.maxStoredBytes ?? DEFAULT_ARCHIVE_LIMITS.maxStoredBytes;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new ArchiveError("LIMIT_EXCEEDED", "Archive maxEntries must be a positive integer");
  }
  if (maxLogicalBytes < 0n || maxStoredBytes < 0n) {
    throw new ArchiveError("LIMIT_EXCEEDED", "Archive byte limits must be non-negative");
  }
  return { maxEntries, maxLogicalBytes, maxStoredBytes };
}

export function encodeBase64Url(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      B64URL_ALPHABET[(n >>> 18) & 63]! +
      B64URL_ALPHABET[(n >>> 12) & 63]! +
      B64URL_ALPHABET[(n >>> 6) & 63]! +
      B64URL_ALPHABET[n & 63]!;
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const n = bytes[i]! << 16;
    out += B64URL_ALPHABET[(n >>> 18) & 63]! + B64URL_ALPHABET[(n >>> 12) & 63]!;
  } else if (rem === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out +=
      B64URL_ALPHABET[(n >>> 18) & 63]! +
      B64URL_ALPHABET[(n >>> 12) & 63]! +
      B64URL_ALPHABET[(n >>> 6) & 63]!;
  }
  return out;
}

function decodeBase64Url(input: string): Uint8Array {
  const len = input.length;
  if (len === 0) return new Uint8Array(0);
  const rem = len & 3;
  if (rem === 1) {
    throw new ArchiveError("INVALID_CONTROL", "Invalid base64url length");
  }
  let remBytes = 0;
  if (rem === 2) remBytes = 1;
  else if (rem === 3) remBytes = 2;
  const outLen = (len >>> 2) * 3 + remBytes;
  const out = new Uint8Array(outLen);
  let outPos = 0;
  let i = 0;
  for (; i + 3 < len; i += 4) {
    const c0 = decodeB64Char(input, i);
    const c1 = decodeB64Char(input, i + 1);
    const c2 = decodeB64Char(input, i + 2);
    const c3 = decodeB64Char(input, i + 3);
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out[outPos++] = (n >>> 16) & 0xff;
    out[outPos++] = (n >>> 8) & 0xff;
    out[outPos++] = n & 0xff;
  }
  if (rem === 2) {
    const c0 = decodeB64Char(input, i);
    const c1 = decodeB64Char(input, i + 1);
    if ((c1 & 0x0f) !== 0) {
      throw new ArchiveError("INVALID_CONTROL", "Non-canonical base64url trailing bits");
    }
    out[outPos] = (c0 << 2) | (c1 >>> 4);
  } else if (rem === 3) {
    const c0 = decodeB64Char(input, i);
    const c1 = decodeB64Char(input, i + 1);
    const c2 = decodeB64Char(input, i + 2);
    if ((c2 & 0x03) !== 0) {
      throw new ArchiveError("INVALID_CONTROL", "Non-canonical base64url trailing bits");
    }
    out[outPos++] = (c0 << 2) | (c1 >>> 4);
    out[outPos] = ((c1 & 0x0f) << 4) | (c2 >>> 2);
  }
  return out;
}

function decodeB64Char(input: string, idx: number): number {
  const code = input.charCodeAt(idx);
  if (code >= 128) throw new ArchiveError("INVALID_CONTROL", "Invalid base64url character");
  const val = B64URL_DECODE[code]!;
  if (val < 0) throw new ArchiveError("INVALID_CONTROL", "Invalid base64url character");
  return val;
}

function parseCanonicalInt64(
  raw: unknown,
  field: string,
  pattern: RegExp,
  min: bigint,
  max: bigint,
  kind: "u64" | "i64",
): bigint {
  if (typeof raw !== "string") {
    throw new ArchiveError("INVALID_CONTROL", `${field} must be a canonical decimal string`);
  }
  if (raw.length === 0 || raw.length > 20 || !pattern.test(raw)) {
    throw new ArchiveError("INVALID_CONTROL", `${field} is not a canonical ${kind} decimal`);
  }
  const value = BigInt(raw);
  if (value < min || value > max) {
    throw new ArchiveError("INVALID_CONTROL", `${field} exceeds ${kind} range`);
  }
  return value;
}

function formatCanonicalU64(value: bigint): string {
  if (value < 0n || value > U64_MAX) {
    throw new ArchiveError("INVALID_CONTROL", "u64 out of range");
  }
  return value.toString(10);
}

function parseCanonicalU64(raw: unknown, field: string): bigint {
  return parseCanonicalInt64(raw, field, /^(?:0|[1-9][0-9]*)$/, 0n, U64_MAX, "u64");
}

function formatCanonicalI64(value: bigint): string {
  if (value < I64_MIN || value > I64_MAX) {
    throw new ArchiveError("INVALID_CONTROL", "i64 out of range");
  }
  return value.toString(10);
}

function parseCanonicalI64(raw: unknown, field: string): bigint {
  return parseCanonicalInt64(raw, field, /^(?:0|-?[1-9][0-9]*)$/, I64_MIN, I64_MAX, "i64");
}

export function encodeFrame(kind: ArchiveFrameKindValue, payload: Uint8Array): Uint8Array {
  if (payload.byteLength > ARCHIVE_MAX_PAYLOAD_BYTES) {
    throw new ArchiveError("INVALID_FRAME", "Archive frame payload exceeds 65,536 bytes");
  }
  const frame = new Uint8Array(ARCHIVE_FRAME_HEADER_BYTES + payload.byteLength);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  frame[0] = kind;
  frame[1] = 0; // flags
  view.setUint16(2, 0, true); // reserved
  view.setUint32(4, payload.byteLength, true);
  frame.set(payload, ARCHIVE_FRAME_HEADER_BYTES);
  return frame;
}

export function decodeFrameHeader(header: Uint8Array): {
  readonly kind: ArchiveFrameKindValue;
  readonly payloadLength: number;
} {
  if (header.byteLength !== ARCHIVE_FRAME_HEADER_BYTES) {
    throw new ArchiveError("INVALID_FRAME", "Truncated archive frame header");
  }
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const kind = header[0]!;
  const flags = header[1]!;
  const reserved = view.getUint16(2, true);
  const payloadLength = view.getUint32(4, true);
  if (flags !== 0 || reserved !== 0) {
    throw new ArchiveError("INVALID_FRAME", "Non-zero archive frame flags or reserved bits");
  }
  if (kind < ArchiveFrameKind.MANIFEST || kind > ArchiveFrameKind.END) {
    throw new ArchiveError("INVALID_FRAME", `Unknown archive frame kind: ${kind}`);
  }
  if (payloadLength > ARCHIVE_MAX_PAYLOAD_BYTES) {
    throw new ArchiveError("INVALID_FRAME", `Archive payload exceeds limit: ${payloadLength}`);
  }
  return { kind: kind as ArchiveFrameKindValue, payloadLength };
}

function encodeJsonControlFrame(
  kind: ArchiveFrameKindValue,
  obj: Record<string, unknown>,
): Uint8Array {
  const payload = textEncoder.encode(JSON.stringify(obj));
  return encodeFrame(kind, payload);
}

export function encodeDataFrame(inodeId: bigint, offset: bigint, data: Uint8Array): Uint8Array {
  if (data.byteLength < 1 || data.byteLength > ARCHIVE_MAX_DATA_CHUNK_BYTES) {
    throw new ArchiveError("INVALID_FRAME", "DATA frame must carry 1..65,520 bytes");
  }
  const payload = new Uint8Array(ARCHIVE_DATA_HEADER_BYTES + data.byteLength);
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  view.setBigUint64(0, inodeId, true);
  view.setBigUint64(8, offset, true);
  payload.set(data, ARCHIVE_DATA_HEADER_BYTES);
  return encodeFrame(ArchiveFrameKind.DATA, payload);
}

export function decodeDataFrame(payload: Uint8Array): DataFrame {
  if (
    payload.byteLength < ARCHIVE_DATA_HEADER_BYTES + 1 ||
    payload.byteLength > ARCHIVE_MAX_PAYLOAD_BYTES
  ) {
    throw new ArchiveError("INVALID_FRAME", "Invalid DATA frame payload length");
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const inodeId = view.getBigUint64(0, true);
  const offset = view.getBigUint64(8, true);
  return { inodeId, offset, data: payload.subarray(ARCHIVE_DATA_HEADER_BYTES) };
}

export function encodeHoleFrame(inodeId: bigint, offset: bigint, length: bigint): Uint8Array {
  if (length <= 0n) {
    throw new ArchiveError("INVALID_FRAME", "HOLE frame length must be positive");
  }
  const payload = new Uint8Array(ARCHIVE_HOLE_PAYLOAD_BYTES);
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  view.setBigUint64(0, inodeId, true);
  view.setBigUint64(8, offset, true);
  view.setBigUint64(16, length, true);
  return encodeFrame(ArchiveFrameKind.HOLE, payload);
}

export function decodeHoleFrame(payload: Uint8Array): HoleFrame {
  if (payload.byteLength !== ARCHIVE_HOLE_PAYLOAD_BYTES) {
    throw new ArchiveError("INVALID_FRAME", "Invalid HOLE frame payload length");
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const inodeId = view.getBigUint64(0, true);
  const offset = view.getBigUint64(8, true);
  const length = view.getBigUint64(16, true);
  if (length <= 0n) {
    throw new ArchiveError("INVALID_FRAME", "HOLE frame length must be positive");
  }
  return { inodeId, offset, length };
}

function serializeMetadata(meta: ArchiveMetadata): Record<string, unknown> {
  return {
    mode: meta.mode >>> 0,
    uid: meta.uid >>> 0,
    gid: meta.gid >>> 0,
    atimeNs: formatCanonicalI64(meta.atimeNs),
    mtimeNs: formatCanonicalI64(meta.mtimeNs),
    ctimeNs: formatCanonicalI64(meta.ctimeNs),
    inodeSeal: meta.inodeSeal,
    treeSeal: meta.treeSeal,
  };
}

export function encodeManifestFrame(frame: ManifestFrame): Uint8Array {
  return encodeJsonControlFrame(ArchiveFrameKind.MANIFEST, {
    format: frame.format,
    sourceUuid: frame.sourceUuid,
    features: frame.features >>> 0,
    commit: formatCanonicalU64(frame.commit),
  });
}

export function encodeDirectoryFrame(frame: DirectoryFrame): Uint8Array {
  return encodeJsonControlFrame(ArchiveFrameKind.DIRECTORY, {
    inodeId: formatCanonicalU64(frame.inodeId),
    parentId: formatCanonicalU64(frame.parentId),
    name: encodeBase64Url(frame.name),
    metadata: serializeMetadata(frame.metadata),
  });
}

export function encodeFileFrame(frame: FileFrame): Uint8Array {
  return encodeJsonControlFrame(ArchiveFrameKind.FILE, {
    inodeId: formatCanonicalU64(frame.inodeId),
    parentId: formatCanonicalU64(frame.parentId),
    name: encodeBase64Url(frame.name),
    metadata: serializeMetadata(frame.metadata),
    size: formatCanonicalU64(frame.size),
  });
}

export function encodeSymlinkFrame(frame: SymlinkFrame): Uint8Array {
  return encodeJsonControlFrame(ArchiveFrameKind.SYMLINK, {
    inodeId: formatCanonicalU64(frame.inodeId),
    parentId: formatCanonicalU64(frame.parentId),
    name: encodeBase64Url(frame.name),
    metadata: serializeMetadata(frame.metadata),
    target: encodeBase64Url(frame.target),
  });
}

export function encodeFifoFrame(frame: FifoFrame): Uint8Array {
  return encodeJsonControlFrame(ArchiveFrameKind.FIFO, {
    inodeId: formatCanonicalU64(frame.inodeId),
    parentId: formatCanonicalU64(frame.parentId),
    name: encodeBase64Url(frame.name),
    metadata: serializeMetadata(frame.metadata),
  });
}

export function encodeHardlinkFrame(frame: HardlinkFrame): Uint8Array {
  return encodeJsonControlFrame(ArchiveFrameKind.HARDLINK, {
    parentId: formatCanonicalU64(frame.parentId),
    name: encodeBase64Url(frame.name),
    targetInodeId: formatCanonicalU64(frame.targetInodeId),
  });
}

export function encodeFileEndFrame(frame: FileEndFrame): Uint8Array {
  return encodeJsonControlFrame(ArchiveFrameKind.FILE_END, {
    inodeId: formatCanonicalU64(frame.inodeId),
    finalOffset: formatCanonicalU64(frame.finalOffset),
  });
}

export function encodeEndFrame(frame: EndFrame): Uint8Array {
  return encodeJsonControlFrame(ArchiveFrameKind.END, {
    entries: formatCanonicalU64(frame.entries),
    inodes: formatCanonicalU64(frame.inodes),
    logicalBytes: formatCanonicalU64(frame.logicalBytes),
    storedBytes: formatCanonicalU64(frame.storedBytes),
    sha256: frame.sha256,
  });
}

/**
 * Strict recursive-descent JSON parser for control frames:
 * - Rejects duplicate object keys at every depth.
 * - Rejects non-canonical integer tokens (e.g. `-0`, exponents, fractional numbers where u32 expected).
 * - Rejects nesting beyond depth 3 (control records have max depth 2).
 */
function parseStrictControlJson(payload: Uint8Array): Map<string, unknown> {
  let text: string;
  try {
    text = textDecoder.decode(payload);
  } catch {
    throw new ArchiveError("INVALID_CONTROL", "Control frame is not valid UTF-8");
  }
  const parser = new StrictJsonParser(text);
  const value = parser.parseRootObject();
  parser.expectEof();
  return value;
}

class StrictJsonParser {
  private pos = 0;
  constructor(private readonly text: string) {}

  parseRootObject(): Map<string, unknown> {
    this.skipWs();
    const obj = this.parseObject(0);
    this.skipWs();
    return obj;
  }

  expectEof(): void {
    if (this.pos !== this.text.length) {
      throw new ArchiveError("INVALID_CONTROL", "Trailing characters in control JSON");
    }
  }

  private skipWs(): void {
    while (this.pos < this.text.length) {
      const ch = this.text.charCodeAt(this.pos);
      if (
        ch === Ascii.SPACE ||
        ch === Ascii.TAB ||
        ch === Ascii.LINE_FEED ||
        ch === Ascii.CARRIAGE_RETURN
      ) {
        this.pos++;
        continue;
      }
      break;
    }
  }

  private parseObject(depth: number): Map<string, unknown> {
    if (depth > CONTROL_JSON_MAX_DEPTH || this.text.charCodeAt(this.pos) !== Ascii.OPEN_BRACE) {
      throw new ArchiveError("INVALID_CONTROL", "Expected JSON object");
    }
    this.pos++;
    this.skipWs();
    const map = new Map<string, unknown>();
    if (this.text.charCodeAt(this.pos) === Ascii.CLOSE_BRACE) {
      this.pos++;
      return map;
    }
    while (true) {
      this.skipWs();
      const key = this.parseString(true);
      if (map.has(key)) {
        throw new ArchiveError("INVALID_CONTROL", `Duplicate JSON key: ${key}`);
      }
      this.skipWs();
      if (this.text.charCodeAt(this.pos) !== Ascii.COLON) {
        throw new ArchiveError("INVALID_CONTROL", "Expected ':' in JSON object");
      }
      this.pos++;
      this.skipWs();
      map.set(key, this.parseValue(depth + 1));
      this.skipWs();
      const sep = this.text.charCodeAt(this.pos);
      if (sep === Ascii.CLOSE_BRACE) {
        this.pos++;
        return map;
      }
      if (sep !== Ascii.COMMA) {
        throw new ArchiveError("INVALID_CONTROL", "Expected ',' or '}' in JSON object");
      }
      this.pos++;
    }
  }

  private parseValue(depth: number): unknown {
    const ch = this.text.charCodeAt(this.pos);
    if (ch === Ascii.QUOTE) return this.parseString(false);
    if (ch === Ascii.OPEN_BRACE) return this.parseObject(depth);
    if (ch === Ascii.LOWER_T) return this.parseLiteral("true", true);
    if (ch === Ascii.LOWER_F) return this.parseLiteral("false", false);
    if ((ch >= Ascii.DIGIT_ZERO && ch <= Ascii.DIGIT_NINE) || ch === Ascii.MINUS)
      return this.parseStrictU32();
    throw new ArchiveError("INVALID_CONTROL", "Unsupported JSON value in control frame");
  }

  private parseLiteral(lit: string, value: boolean): boolean {
    if (!this.text.startsWith(lit, this.pos)) {
      throw new ArchiveError("INVALID_CONTROL", "Malformed JSON literal");
    }
    this.pos += lit.length;
    return value;
  }

  private parseString(isObjectKey: boolean): string {
    if (this.text.charCodeAt(this.pos) !== Ascii.QUOTE) {
      throw new ArchiveError("INVALID_CONTROL", "Expected JSON string");
    }
    this.pos++;
    let out = "";
    while (this.pos < this.text.length) {
      const ch = this.text.charCodeAt(this.pos);
      if (ch === Ascii.QUOTE) {
        this.pos++;
        return out;
      }
      if (ch === Ascii.BACKSLASH) {
        if (isObjectKey) {
          throw new ArchiveError("INVALID_CONTROL", "Escapes are forbidden in control object keys");
        }
        out += this.parseEscape();
        continue;
      }
      if (ch < Ascii.SPACE) {
        throw new ArchiveError("INVALID_CONTROL", "Invalid control char in JSON");
      }
      if (ch >= Utf16Surrogate.HIGH_MIN && ch <= Utf16Surrogate.HIGH_MAX) {
        const next = this.pos + 1 < this.text.length ? this.text.charCodeAt(this.pos + 1) : 0;
        if (next < Utf16Surrogate.LOW_MIN || next > Utf16Surrogate.LOW_MAX) {
          throw new ArchiveError("INVALID_CONTROL", "Unpaired high surrogate in JSON");
        }
        out += this.text.slice(this.pos, this.pos + 2);
        this.pos += 2;
        continue;
      }
      if (ch >= Utf16Surrogate.LOW_MIN && ch <= Utf16Surrogate.LOW_MAX) {
        throw new ArchiveError("INVALID_CONTROL", "Unpaired low surrogate in JSON");
      }
      out += this.text[this.pos]!;
      this.pos++;
    }
    throw new ArchiveError("INVALID_CONTROL", "Unterminated JSON string");
  }

  private parseEscape(): string {
    this.pos++; // skip '\'
    if (this.pos >= this.text.length) {
      throw new ArchiveError("INVALID_CONTROL", "Truncated JSON string escape");
    }
    const esc = this.text.charCodeAt(this.pos++);
    switch (esc) {
      case Ascii.QUOTE:
        return '"';
      case Ascii.BACKSLASH:
        return "\\";
      case Ascii.SLASH:
        return "/";
      case Ascii.LOWER_B:
        return "\b";
      case Ascii.LOWER_F:
        return "\f";
      case Ascii.LOWER_N:
        return "\n";
      case Ascii.LOWER_R:
        return "\r";
      case Ascii.LOWER_T:
        return "\t";
      case Ascii.LOWER_U:
        return this.parseUnicodeEscape();
      default:
        throw new ArchiveError("INVALID_CONTROL", "Invalid JSON escape sequence");
    }
  }

  private parseUnicodeEscape(): string {
    const code = this.readHex4();
    if (code >= Utf16Surrogate.LOW_MIN && code <= Utf16Surrogate.LOW_MAX) {
      throw new ArchiveError("INVALID_CONTROL", "Lone low surrogate in JSON string");
    }
    if (code >= Utf16Surrogate.HIGH_MIN && code <= Utf16Surrogate.HIGH_MAX) {
      if (
        this.pos + 2 > this.text.length ||
        this.text.charCodeAt(this.pos) !== Ascii.BACKSLASH ||
        this.text.charCodeAt(this.pos + 1) !== Ascii.LOWER_U
      ) {
        throw new ArchiveError("INVALID_CONTROL", "Lone high surrogate in JSON string");
      }
      this.pos += 2;
      const low = this.readHex4();
      if (low < Utf16Surrogate.LOW_MIN || low > Utf16Surrogate.LOW_MAX) {
        throw new ArchiveError("INVALID_CONTROL", "Invalid surrogate pair in JSON string");
      }
      return String.fromCharCode(code, low);
    }
    return String.fromCharCode(code);
  }

  private readHex4(): number {
    if (this.pos + 4 > this.text.length) {
      throw new ArchiveError("INVALID_CONTROL", "Truncated \\uXXXX escape");
    }
    const hex = this.text.slice(this.pos, this.pos + 4);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
      throw new ArchiveError("INVALID_CONTROL", `Invalid \\uXXXX hex escape: ${hex}`);
    }
    this.pos += 4;
    return Number.parseInt(hex, 16);
  }

  private parseStrictU32(): number {
    const start = this.pos;
    while (this.pos < this.text.length) {
      const ch = this.text.charCodeAt(this.pos);
      if (
        (ch >= Ascii.DIGIT_ZERO && ch <= Ascii.DIGIT_NINE) ||
        ch === Ascii.MINUS ||
        ch === Ascii.PLUS ||
        ch === Ascii.DOT ||
        ch === Ascii.LOWER_E ||
        ch === Ascii.UPPER_E
      ) {
        this.pos++;
        continue;
      }
      break;
    }
    const token = this.text.slice(start, this.pos);
    if (!/^(?:0|[1-9][0-9]*)$/.test(token)) {
      throw new ArchiveError("INVALID_CONTROL", `Non-canonical JSON integer: ${token}`);
    }
    const num = Number(token);
    if (!Number.isSafeInteger(num) || num < 0 || num > U32_MAX) {
      throw new ArchiveError("INVALID_CONTROL", `u32 out of range: ${token}`);
    }
    return num;
  }
}

function assertExactKeys(map: Map<string, unknown>, keys: readonly string[], label: string): void {
  if (map.size !== keys.length) {
    throw new ArchiveError("INVALID_CONTROL", `${label} has unexpected or missing fields`);
  }
  for (const k of keys) {
    if (!map.has(k)) {
      throw new ArchiveError("INVALID_CONTROL", `${label} missing field ${k}`);
    }
  }
}

function requireU32(raw: unknown, field: string): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > U32_MAX) {
    throw new ArchiveError("INVALID_CONTROL", `${field} must be a u32 integer`);
  }
  return raw;
}

function requireBool(raw: unknown, field: string): boolean {
  if (typeof raw !== "boolean") {
    throw new ArchiveError("INVALID_CONTROL", `${field} must be a boolean`);
  }
  return raw;
}

function requireBase64UrlBytes(raw: unknown, field: string): Uint8Array {
  if (typeof raw !== "string") {
    throw new ArchiveError("INVALID_CONTROL", `${field} must be a base64url string`);
  }
  return decodeBase64Url(raw);
}

function decodeMetadata(raw: unknown): ArchiveMetadata {
  if (!(raw instanceof Map)) {
    throw new ArchiveError("INVALID_CONTROL", "metadata must be an object");
  }
  assertExactKeys(
    raw,
    ["mode", "uid", "gid", "atimeNs", "mtimeNs", "ctimeNs", "inodeSeal", "treeSeal"],
    "metadata",
  );
  const mode = requireU32(raw.get("mode"), "metadata.mode");
  if (mode > 0o7777) {
    throw new ArchiveError(
      "INVALID_CONTROL",
      `metadata.mode exceeds permission/special bits: ${mode}`,
    );
  }
  return {
    mode,
    uid: requireU32(raw.get("uid"), "metadata.uid"),
    gid: requireU32(raw.get("gid"), "metadata.gid"),
    atimeNs: parseCanonicalI64(raw.get("atimeNs"), "metadata.atimeNs"),
    mtimeNs: parseCanonicalI64(raw.get("mtimeNs"), "metadata.mtimeNs"),
    ctimeNs: parseCanonicalI64(raw.get("ctimeNs"), "metadata.ctimeNs"),
    inodeSeal: requireBool(raw.get("inodeSeal"), "metadata.inodeSeal"),
    treeSeal: requireBool(raw.get("treeSeal"), "metadata.treeSeal"),
  };
}

export function validateEntryNameBytes(name: Uint8Array): void {
  if (name.byteLength === 0 || name.byteLength > NAME_MAX) {
    throw new ArchiveError("INVALID_PATH", "Entry name must be 1..255 bytes");
  }
  if (name.byteLength === 1 && name[0] === Ascii.DOT) {
    throw new ArchiveError("INVALID_PATH", "Entry name '.' is forbidden");
  }
  if (name.byteLength === 2 && name[0] === Ascii.DOT && name[1] === Ascii.DOT) {
    throw new ArchiveError("INVALID_PATH", "Entry name '..' is forbidden");
  }
  for (let i = 0; i < name.byteLength; i++) {
    const b = name[i]!;
    if (b === Ascii.NUL || b === Ascii.SLASH) {
      throw new ArchiveError("INVALID_PATH", "Entry name contains NUL or '/'");
    }
  }
}

function validateSymlinkTargetBytes(target: Uint8Array): void {
  if (target.byteLength === 0 || target.byteLength > PATH_MAX) {
    throw new ArchiveError("INVALID_PATH", "Symlink target must be 1..4096 bytes");
  }
  for (let i = 0; i < target.byteLength; i++) {
    if (target[i] === Ascii.NUL) {
      throw new ArchiveError("INVALID_PATH", "Symlink target contains NUL");
    }
  }
}

export function decodeManifestFrame(payload: Uint8Array): ManifestFrame {
  const map = parseStrictControlJson(payload);
  assertExactKeys(map, ["format", "sourceUuid", "features", "commit"], "manifest");
  const format = map.get("format");
  if (format !== ARCHIVE_FORMAT_V1) {
    throw new ArchiveError("INVALID_CONTROL", `Unsupported archive format: ${String(format)}`);
  }
  const sourceUuid = map.get("sourceUuid");
  if (typeof sourceUuid !== "string" || sourceUuid.length === 0 || sourceUuid.length > 128) {
    throw new ArchiveError("INVALID_CONTROL", "manifest.sourceUuid must be a non-empty string");
  }
  const features = requireU32(map.get("features"), "manifest.features");
  if (features !== 0) {
    throw new ArchiveError("INVALID_CONTROL", `Unsupported archive feature bits: ${features}`);
  }
  const commit = parseCanonicalU64(map.get("commit"), "manifest.commit");
  return { format, sourceUuid, features, commit };
}

export function decodeDirectoryFrame(payload: Uint8Array): DirectoryFrame {
  const map = parseStrictControlJson(payload);
  assertExactKeys(map, ["inodeId", "parentId", "name", "metadata"], "directory");
  return {
    inodeId: parseCanonicalU64(map.get("inodeId"), "directory.inodeId"),
    parentId: parseCanonicalU64(map.get("parentId"), "directory.parentId"),
    name: requireBase64UrlBytes(map.get("name"), "directory.name"),
    metadata: decodeMetadata(map.get("metadata")),
  };
}

function decodeNonDirEntryBase(
  payload: Uint8Array,
  extraKeys: readonly string[],
  label: string,
): {
  readonly map: Map<string, unknown>;
  readonly inodeId: bigint;
  readonly parentId: bigint;
  readonly name: Uint8Array;
  readonly metadata: ArchiveMetadata;
} {
  const map = parseStrictControlJson(payload);
  assertExactKeys(map, ["inodeId", "parentId", "name", "metadata"].concat(extraKeys), label);
  const metadata = decodeMetadata(map.get("metadata"));
  if (metadata.treeSeal) {
    throw new ArchiveError("INVALID_SEAL", "treeSeal is only valid on directories");
  }
  const name = requireBase64UrlBytes(map.get("name"), `${label}.name`);
  validateEntryNameBytes(name);
  return {
    map,
    inodeId: parseCanonicalU64(map.get("inodeId"), `${label}.inodeId`),
    parentId: parseCanonicalU64(map.get("parentId"), `${label}.parentId`),
    name,
    metadata,
  };
}

export function decodeFileFrame(payload: Uint8Array): FileFrame {
  const base = decodeNonDirEntryBase(payload, ["size"], "file");
  return {
    inodeId: base.inodeId,
    parentId: base.parentId,
    name: base.name,
    metadata: base.metadata,
    size: parseCanonicalU64(base.map.get("size"), "file.size"),
  };
}

export function decodeSymlinkFrame(payload: Uint8Array): SymlinkFrame {
  const base = decodeNonDirEntryBase(payload, ["target"], "symlink");
  const target = requireBase64UrlBytes(base.map.get("target"), "symlink.target");
  validateSymlinkTargetBytes(target);
  return {
    inodeId: base.inodeId,
    parentId: base.parentId,
    name: base.name,
    metadata: base.metadata,
    target,
  };
}

export function decodeFifoFrame(payload: Uint8Array): FifoFrame {
  const base = decodeNonDirEntryBase(payload, [], "fifo");
  return {
    inodeId: base.inodeId,
    parentId: base.parentId,
    name: base.name,
    metadata: base.metadata,
  };
}

export function decodeHardlinkFrame(payload: Uint8Array): HardlinkFrame {
  const map = parseStrictControlJson(payload);
  assertExactKeys(map, ["parentId", "name", "targetInodeId"], "hardlink");
  const name = requireBase64UrlBytes(map.get("name"), "hardlink.name");
  validateEntryNameBytes(name);
  return {
    parentId: parseCanonicalU64(map.get("parentId"), "hardlink.parentId"),
    name,
    targetInodeId: parseCanonicalU64(map.get("targetInodeId"), "hardlink.targetInodeId"),
  };
}

export function decodeFileEndFrame(payload: Uint8Array): FileEndFrame {
  const map = parseStrictControlJson(payload);
  assertExactKeys(map, ["inodeId", "finalOffset"], "fileEnd");
  return {
    inodeId: parseCanonicalU64(map.get("inodeId"), "fileEnd.inodeId"),
    finalOffset: parseCanonicalU64(map.get("finalOffset"), "fileEnd.finalOffset"),
  };
}

export function decodeEndFrame(payload: Uint8Array): EndFrame {
  const map = parseStrictControlJson(payload);
  assertExactKeys(map, ["entries", "inodes", "logicalBytes", "storedBytes", "sha256"], "end");
  const sha256 = map.get("sha256");
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new ArchiveError("INVALID_CONTROL", "end.sha256 must be 64 lowercase hex characters");
  }
  return {
    entries: parseCanonicalU64(map.get("entries"), "end.entries"),
    inodes: parseCanonicalU64(map.get("inodes"), "end.inodes"),
    logicalBytes: parseCanonicalU64(map.get("logicalBytes"), "end.logicalBytes"),
    storedBytes: parseCanonicalU64(map.get("storedBytes"), "end.storedBytes"),
    sha256,
  };
}
