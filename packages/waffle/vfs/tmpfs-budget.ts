import { compareBytes } from "./bytes.js";
import { Errno, VfsErrnoError } from "./errno.js";
import { BLOCK_SIZE, DEFAULT_TMPFS_MAX_BYTES, MAX_FILE_SIZE, type InodeId } from "./types.js";

const BLOCK_SIZE_BIG = BigInt(BLOCK_SIZE);

export interface CowPage {
  readonly bytes: Uint8Array;
  refs: number;
}

/** Aggregate RAM budget shared across all tmpfs mounts in a runtime (Spec Section 4.3). */
export class TmpfsBudget {
  readonly maxBytes: number;
  private usedBytes = 0;

  constructor(maxBytes: number = DEFAULT_TMPFS_MAX_BYTES) {
    if (!Number.isFinite(maxBytes) || maxBytes < 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid tmpfs memory budget");
    }
    this.maxBytes = Math.floor(maxBytes);
  }

  get used(): number {
    return this.usedBytes;
  }

  get available(): number {
    return Math.max(0, this.maxBytes - this.usedBytes);
  }

  reserve(bytes: number): void {
    if (bytes <= 0) return;
    if (this.usedBytes + bytes > this.maxBytes) {
      throw new VfsErrnoError(Errno.ENOSPC, "tmpfs memory budget exhausted");
    }
    this.usedBytes += bytes;
  }

  release(bytes: number): void {
    if (bytes <= 0) return;
    this.usedBytes = Math.max(0, this.usedBytes - bytes);
  }
}

export function nowNs(): bigint {
  return BigInt(Date.now()) * 1_000_000n;
}

export function parentLinkKey(parent: InodeId, nameKey: string): string {
  return `${parent.toString(16)}:${nameKey}`;
}

export function assertValidRange(offset: bigint, length: bigint): bigint {
  if (offset < 0n || length < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative file offset");
  const end = offset + length;
  if (end > MAX_FILE_SIZE) throw new VfsErrnoError(Errno.EFBIG, "File offset exceeds maximum size");
  return end;
}

export function insertSortedEntry<T extends { readonly name: Uint8Array }>(
  sorted: T[],
  entry: T,
): void {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareBytes(sorted[mid]!.name, entry.name) < 0) lo = mid + 1;
    else hi = mid;
  }
  sorted.splice(lo, 0, entry);
}

export function removeSortedEntry<T extends { readonly name: Uint8Array }>(
  sorted: T[],
  name: Uint8Array,
): void {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const cmp = compareBytes(sorted[mid]!.name, name);
    if (cmp < 0) lo = mid + 1;
    else if (cmp > 0) hi = mid;
    else {
      sorted.splice(mid, 1);
      return;
    }
  }
}

export function readSparsePages(
  pages: ReadonlyMap<number, CowPage>,
  offset: bigint,
  into: Uint8Array,
  length: number,
): void {
  let written = 0;
  let pos = offset;
  while (written < length) {
    const pageIdx = Number(pos / BLOCK_SIZE_BIG);
    const pageOff = Number(pos % BLOCK_SIZE_BIG);
    const chunk = Math.min(length - written, BLOCK_SIZE - pageOff);
    const cow = pages.get(pageIdx);
    if (cow) into.set(cow.bytes.subarray(pageOff, pageOff + chunk), written);
    else into.fill(0, written, written + chunk);
    written += chunk;
    pos += BigInt(chunk);
  }
}
