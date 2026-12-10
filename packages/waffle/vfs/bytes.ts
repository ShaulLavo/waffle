import { encodePathBytes, isCanonicalPath } from "../core/path-bytes.js";
import { Errno, VfsErrnoError } from "./errno.js";
import {
  MAX_DIR_PAGE_ENTRIES,
  NAME_MAX,
  PATH_MAX,
  type BytePath,
  type DirectoryCursor,
  type DirectoryEntry,
  type DirectoryPage,
} from "./types.js";

const utf8Encoder = new TextEncoder();
const loneSurrogate = /\p{Surrogate}/u;

/**
 * Encode a BytePath to raw bytes. Copies Uint8Array inputs to prevent caller mutation.
 *
 * Strings use the canonical path codec of `core/path-bytes.ts` (PEP 383 surrogateescape):
 * valid UTF-8 stays as is, and U+DC80..U+DCFF stand for the single raw bytes 0x80..0xff that
 * are not valid UTF-8. Any other unpaired surrogate, or escapes that together spell valid
 * UTF-8, is an alternate spelling and fails with `EINVAL` (Spec Section 3.1).
 */
export function encodeBytePath(path: BytePath): Uint8Array {
  if (typeof path !== "string") return new Uint8Array(path);
  if (!loneSurrogate.test(path)) return utf8Encoder.encode(path);
  if (!isCanonicalPath(path)) {
    throw new VfsErrnoError(Errno.EINVAL, "Pathname is not a canonical byte-path string");
  }
  return encodePathBytes(path);
}

/** Bijective string key for exact raw-byte Map lookups without UTF-8 loss or normalization. */
export function bytesToKey(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
}

/** Copy `bytes` from `offset` into `into`; past the end reads nothing. */
export function copyBytesFrom(bytes: Uint8Array, offset: bigint, into: Uint8Array): number {
  if (offset >= BigInt(bytes.byteLength) || into.byteLength === 0) return 0;
  const start = Number(offset);
  const count = Math.min(into.byteLength, bytes.byteLength - start);
  into.set(bytes.subarray(start, start + count), 0);
  return count;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Unsigned lexicographic byte comparison (Spec Section 6). */
export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.byteLength, b.byteLength);
  for (let i = 0; i < len; i++) {
    const diff = a[i]! - b[i]!;
    if (diff !== 0) return diff;
  }
  return a.byteLength - b.byteLength;
}

export function isDot(name: Uint8Array): boolean {
  return name.byteLength === 1 && name[0] === 0x2e;
}

export function isDotDot(name: Uint8Array): boolean {
  return name.byteLength === 2 && name[0] === 0x2e && name[1] === 0x2e;
}

/** Validate a single directory entry name (nonempty, no NUL/slash, not ./.., <= 255 bytes). */
export function validateEntryName(name: Uint8Array): void {
  if (name.byteLength === 0) throw new VfsErrnoError(Errno.ENOENT, "Empty entry name");
  if (name.byteLength > NAME_MAX)
    throw new VfsErrnoError(Errno.ENAMETOOLONG, "Name exceeds NAME_MAX");
  if (isDot(name) || isDotDot(name)) {
    throw new VfsErrnoError(Errno.EINVAL, "Entry name cannot be . or ..");
  }
  for (let i = 0; i < name.byteLength; i++) {
    const byte = name[i]!;
    if (byte === 0 || byte === 0x2f) {
      throw new VfsErrnoError(Errno.EINVAL, "Entry name contains NUL or slash");
    }
  }
}

export interface ParsedBytePath {
  readonly absolute: boolean;
  readonly trailingSlash: boolean;
  readonly components: readonly Uint8Array[];
}

/** A symlink target is a pathname: non-empty, at most PATH_MAX bytes and NUL-free. */
export function validateSymlinkTarget(target: Uint8Array): void {
  if (target.byteLength === 0) throw new VfsErrnoError(Errno.ENOENT, "Empty symlink target");
  if (target.byteLength > PATH_MAX)
    throw new VfsErrnoError(Errno.ENAMETOOLONG, "Symlink target exceeds PATH_MAX");
  if (target.includes(0)) throw new VfsErrnoError(Errno.EINVAL, "Symlink target contains NUL");
}

/** Parse a raw byte path, validating PATH_MAX, NUL bytes, and per-component NAME_MAX. */
export function parseBytePath(raw: Uint8Array): ParsedBytePath {
  if (raw.byteLength === 0) throw new VfsErrnoError(Errno.ENOENT, "Empty pathname");
  if (raw.byteLength > PATH_MAX) {
    throw new VfsErrnoError(Errno.ENAMETOOLONG, "Pathname exceeds PATH_MAX");
  }
  for (let i = 0; i < raw.byteLength; i++) {
    if (raw[i] === 0) throw new VfsErrnoError(Errno.EINVAL, "Pathname contains NUL byte");
  }
  const absolute = raw[0] === 0x2f;
  const trailingSlash = raw[raw.byteLength - 1] === 0x2f;
  const components: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i <= raw.byteLength; i++) {
    if (i < raw.byteLength && raw[i] !== 0x2f) continue;
    if (i > start) {
      const len = i - start;
      if (len > NAME_MAX) {
        throw new VfsErrnoError(Errno.ENAMETOOLONG, "Path component exceeds NAME_MAX");
      }
      components.push(raw.slice(start, i));
    }
    start = i + 1;
  }
  return { absolute, trailingSlash, components };
}

export function parseMountPath(raw: Uint8Array): ParsedBytePath {
  const parsed = parseBytePath(raw);
  if (!parsed.absolute) throw new VfsErrnoError(Errno.EINVAL, "Mount path must be absolute");
  return parsed;
}

/** Join raw path components with '/' (leading '/' when absolute). */
export function joinPathComponents(
  components: readonly Uint8Array[],
  absolute: boolean,
): Uint8Array {
  if (components.length === 0) return absolute ? new Uint8Array([0x2f]) : new Uint8Array(0);
  let total = absolute ? 1 : 0;
  for (let i = 0; i < components.length; i++) {
    if (i > 0) total++;
    total += components[i]!.byteLength;
  }
  const out = new Uint8Array(total);
  let pos = 0;
  if (absolute) out[pos++] = 0x2f;
  for (let i = 0; i < components.length; i++) {
    if (i > 0) out[pos++] = 0x2f;
    const part = components[i]!;
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

/** Parse a canonical ASCII non-negative decimal integer (no leading zeroes except "0"). */
export function parseDecimalUint(bytes: Uint8Array, maxDigits = 10): number | undefined {
  if (bytes.byteLength === 0 || bytes.byteLength > maxDigits) return undefined;
  let value = 0;
  for (let i = 0; i < bytes.byteLength; i++) {
    const ch = bytes[i]!;
    if (ch < 0x30 || ch > 0x39) return undefined;
    if (i === 0 && ch === 0x30 && bytes.byteLength > 1) return undefined;
    value = value * 10 + (ch - 0x30);
  }
  return Number.isSafeInteger(value) ? value : undefined;
}

/** Clamp requested directory page size to [1, MAX_DIR_PAGE_ENTRIES]. */
export function clampDirPageLimit(limit: number): number {
  if (!Number.isFinite(limit) || limit < 1) return 1;
  return Math.min(Math.floor(limit), MAX_DIR_PAGE_ENTRIES);
}

/** Binary search for the first index whose entry name is strictly greater than `afterName`. */
function findFirstIndexAfter<T>(
  sorted: readonly T[],
  getName: (item: T) => Uint8Array,
  afterName: Uint8Array | undefined,
): number {
  if (!afterName) return 0;
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareBytes(getName(sorted[mid]!), afterName) <= 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const MAX_RETAINED_DIR_CURSORS = 256;

interface RetainedCursorEntry {
  readonly inode: bigint;
  readonly entries: readonly DirectoryEntry[];
  readonly onRelease: (() => void) | undefined;
  offset: number;
}

/**
 * Bounded retained directory snapshot cursor table shared by in-memory and virtual drivers.
 * Captures (or borrows) the directory listing once on first page, clones returned names,
 * caps active cursors, and invokes optional release hooks on exhaustion or explicit close.
 */
export class RetainedDirCursorTable {
  private readonly cursors = new Map<number, RetainedCursorEntry>();
  private nextId = 1;

  readPage(
    inode: bigint,
    cursor: DirectoryCursor,
    limit: number,
    captureSnapshot: () => {
      readonly entries: readonly DirectoryEntry[];
      readonly onRelease?: () => void;
    },
  ): DirectoryPage {
    const maxItems = clampDirPageLimit(limit);
    let handleId = cursor.handleId;
    let state = handleId !== undefined ? this.cursors.get(handleId) : undefined;
    if (!state) {
      if (handleId !== undefined) {
        throw new VfsErrnoError(Errno.EBADF, "Directory cursor is no longer active");
      }
      if (this.cursors.size >= MAX_RETAINED_DIR_CURSORS) {
        throw new VfsErrnoError(Errno.EMFILE, "Too many open directory cursors");
      }
      const captured = captureSnapshot();
      const start = findFirstIndexAfter(captured.entries, (e) => e.name, cursor.afterName);
      if (start >= captured.entries.length) {
        captured.onRelease?.();
        return { entries: [], nextCursor: undefined, done: true };
      }
      handleId = this.nextId++;
      state = { inode, entries: captured.entries, onRelease: captured.onRelease, offset: start };
      this.cursors.set(handleId, state);
    } else if (state.inode !== inode) {
      throw new VfsErrnoError(Errno.EINVAL, "Directory cursor belongs to a different directory");
    }

    const end = Math.min(state.entries.length, state.offset + maxItems);
    const entries: DirectoryEntry[] = [];
    for (let i = state.offset; i < end; i++) {
      const item = state.entries[i]!;
      entries.push({ name: new Uint8Array(item.name), ino: item.ino, kind: item.kind });
    }
    state.offset = end;
    const done = end >= state.entries.length;
    if (done) {
      this.cursors.delete(handleId!);
      state.onRelease?.();
      return { entries, nextCursor: undefined, done: true };
    }
    const last = entries[entries.length - 1]!;
    return {
      entries,
      nextCursor: { handleId: handleId!, afterName: new Uint8Array(last.name) },
      done: false,
    };
  }

  close(cursor: DirectoryCursor): void {
    if (cursor.handleId === undefined) return;
    const state = this.cursors.get(cursor.handleId);
    if (!state) return;
    this.cursors.delete(cursor.handleId);
    state.onRelease?.();
  }

  clear(): void {
    for (const state of this.cursors.values()) {
      state.onRelease?.();
    }
    this.cursors.clear();
  }
}

/** Concatenate byte chunks into one new buffer. */
export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}
