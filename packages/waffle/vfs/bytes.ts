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

export const DOT_BYTES = new Uint8Array([0x2e]);
export const DOTDOT_BYTES = new Uint8Array([0x2e, 0x2e]);
export const SLASH_BYTES = new Uint8Array([0x2f]);

/** Reject unpaired UTF-16 surrogates in JS strings (Spec Section 3.1). */
export function assertValidUnicodeString(value: string): void {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        throw new VfsErrnoError(Errno.EINVAL, "Unpaired high surrogate in pathname");
      }
      i++;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      throw new VfsErrnoError(Errno.EINVAL, "Unpaired low surrogate in pathname");
    }
  }
}

/** Encode a BytePath to raw bytes. Copies Uint8Array inputs to prevent caller mutation. */
export function encodeBytePath(path: BytePath): Uint8Array {
  if (typeof path === "string") {
    assertValidUnicodeString(path);
    return utf8Encoder.encode(path);
  }
  return new Uint8Array(path);
}

/** Bijective string key for exact raw-byte Map lookups without UTF-8 loss or normalization. */
export function bytesToKey(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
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
export function findFirstIndexAfter<T>(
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

/** Paginate a byte-sorted directory entry array using key-based continuation. */
export function sliceSortedDirectoryPage(
  sorted: readonly DirectoryEntry[],
  cursor: DirectoryCursor,
  limit: number,
): DirectoryPage {
  const maxItems = clampDirPageLimit(limit);
  const start = findFirstIndexAfter(sorted, (entry) => entry.name, cursor.afterName);
  if (start >= sorted.length) return { entries: [], nextCursor: undefined, done: true };
  const slice = sorted.slice(start, start + maxItems).map((entry) => ({
    name: new Uint8Array(entry.name),
    ino: entry.ino,
    kind: entry.kind,
  }));
  const done = start + slice.length >= sorted.length;
  const last = slice[slice.length - 1]!;
  return {
    entries: slice,
    nextCursor: done ? undefined : { afterName: new Uint8Array(last.name) },
    done,
  };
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

interface BindingRecord<T> {
  readonly key: string;
  readonly value: T;
  openRefs: number;
}

/** Refcounted, bounded inode binding table for virtual drivers (procfs/devfs). */
export class BoundedBindingTable<T> {
  private readonly keyToIno = new Map<string, bigint>();
  private readonly inoToRecord = new Map<bigint, BindingRecord<T>>();
  private nextIno: bigint;

  constructor(
    firstIno: bigint,
    private readonly maxIdle = 256,
  ) {
    this.nextIno = firstIno;
  }

  intern(key: string, value: T): bigint {
    const existing = this.keyToIno.get(key);
    if (existing !== undefined) {
      const rec = this.inoToRecord.get(existing)!;
      this.inoToRecord.delete(existing);
      this.inoToRecord.set(existing, rec);
      return existing;
    }
    const ino = this.nextIno++;
    this.keyToIno.set(key, ino);
    this.inoToRecord.set(ino, { key, value, openRefs: 0 });
    this.pruneIdle();
    return ino;
  }

  get(ino: bigint): T | undefined {
    return this.inoToRecord.get(ino)?.value;
  }

  retain(ino: bigint): void {
    const rec = this.inoToRecord.get(ino);
    if (rec) rec.openRefs++;
  }

  release(ino: bigint, isAlive: (value: T) => boolean): void {
    const rec = this.inoToRecord.get(ino);
    if (!rec) return;
    rec.openRefs = Math.max(0, rec.openRefs - 1);
    if (rec.openRefs > 0) return;
    if (!isAlive(rec.value)) {
      this.inoToRecord.delete(ino);
      this.keyToIno.delete(rec.key);
      return;
    }
    this.pruneIdle();
  }

  clear(): void {
    this.keyToIno.clear();
    this.inoToRecord.clear();
  }

  private pruneIdle(): void {
    if (this.inoToRecord.size <= this.maxIdle) return;
    let idleCount = 0;
    for (const rec of this.inoToRecord.values()) {
      if (rec.openRefs === 0) idleCount++;
    }
    if (idleCount <= this.maxIdle) return;
    for (const [ino, rec] of this.inoToRecord) {
      if (idleCount <= this.maxIdle) break;
      if (rec.openRefs > 0) continue;
      this.inoToRecord.delete(ino);
      this.keyToIno.delete(rec.key);
      idleCount--;
    }
  }
}
