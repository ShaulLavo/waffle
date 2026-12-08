import { Errno, VfsErrnoError } from "../errno.js";
import { BLOCK_SIZE, type ContentRoot, type InodeId } from "../types.js";
import { CowBTree } from "./btree.js";
import { decodeFileBlock, type DiskInode } from "./codec.js";
import type { PhysicalRef } from "./format.js";
import { encodeFileBlockKey } from "./keys.js";

const OPEN_VERSION_SEQ_BITS = 16n;
const MAX_OPEN_VERSION_SEQ = (1n << OPEN_VERSION_SEQ_BITS) - 1n;
const OPEN_VERSION_TAG_MASK = (1n << 48n) - 1n;

export interface OpenVersionCounter {
  tag: bigint;
  seq: bigint;
}

function randomOpenVersionTag(): bigint {
  const buf = new Uint8Array(6);
  crypto.getRandomValues(buf);
  let tag = 0n;
  for (let i = 0; i < buf.length; i++) {
    tag = (tag << 8n) | BigInt(buf[i]!);
  }
  return tag === 0n ? 1n : tag;
}

export function createOpenVersionCounter(): OpenVersionCounter {
  return { tag: randomOpenVersionTag(), seq: 0n };
}

/**
 * Mint a 64-bit content/metadata version from a per-open 48-bit CSPRNG starting tag and
 * never-rolled-back monotonic sequence counter. Rollover advances `tag` deterministically
 * (strict in-open non-reuse for (2^48 - 1) * 65,535 mints, skipping tag 0), while independent
 * crash reopens draw fresh 48-bit CSPRNG starting tags and already-committed durable
 * `EntryVersion` tokens stay unchanged across clean reopens.
 */
export function mintOpenVersion(counter: OpenVersionCounter, current: bigint): bigint {
  const step = (): bigint => {
    if (counter.seq >= MAX_OPEN_VERSION_SEQ) {
      const nextTag = (counter.tag + 1n) & OPEN_VERSION_TAG_MASK;
      counter.tag = nextTag === 0n ? 1n : nextTag;
      counter.seq = 0n;
    }
    counter.seq += 1n;
    return (counter.tag << OPEN_VERSION_SEQ_BITS) | counter.seq;
  };
  const next = step();
  return next === current ? step() : next;
}

/** Read-only lease over one file revision, including uncommitted blocks it references. */
export interface PinnedDiskRevision {
  readonly inode: InodeId;
  readonly size: bigint;
  readonly contentVersion: string;
  readonly inlineData: Uint8Array | undefined;
  readonly fileBlocksRoot: PhysicalRef;
  /** Snapshot of uncommitted pending blocks referenced by this revision if captured before sync. */
  readonly pinnedPending: ReadonlyMap<bigint, Uint8Array>;
  readonly btree: CowBTree;
  readonly minAllocatedBlocks: bigint;
  readonly minHighWaterMark: bigint;
}

export interface PinDiskRevisionInput {
  readonly node: DiskInode;
  readonly contentVersion: string;
  readonly fileBlocksRoot: PhysicalRef;
  readonly pendingBlocks: ReadonlyMap<bigint, Uint8Array>;
  readonly minAllocatedBlocks: bigint;
  readonly minHighWaterMark: bigint;
  /** The volume's live tree. The pin borrows its identity-matched decoded nodes. */
  readonly liveTree: CowBTree;
  readRawBlock(pbn: bigint, pinnedPending: ReadonlyMap<bigint, Uint8Array>): Promise<Uint8Array>;
}

export type ReadPinnedDataBlock = (
  ref: PhysicalRef,
  pinnedPending: ReadonlyMap<bigint, Uint8Array>,
) => Promise<Uint8Array>;

/** Snapshot the pending epoch and file tree root so later commits cannot change what the lease reads. */
export function pinDiskRevision(input: PinDiskRevisionInput): PinnedDiskRevision {
  const pinnedPending = new Map(input.pendingBlocks);
  const btree = new CowBTree(
    {
      readNode: (ref) => input.readRawBlock(ref.pbn, pinnedPending),
      allocateAndWriteNode: async () => {
        throw new VfsErrnoError(Errno.EROFS, "Pinned revision tree is read-only");
      },
      nextIncarnation: () => 0n,
    },
    { maxCachedPages: 32, borrowFrom: input.liveTree },
  );
  const { node } = input;
  return {
    inode: node.ino,
    size: node.size,
    contentVersion: input.contentVersion,
    inlineData: node.inlineData ? new Uint8Array(node.inlineData) : undefined,
    fileBlocksRoot: input.fileBlocksRoot,
    pinnedPending,
    btree,
    minAllocatedBlocks: input.minAllocatedBlocks,
    minHighWaterMark: input.minHighWaterMark,
  };
}

export function hasActiveDiskRevision(
  revisions: ReadonlyMap<bigint, PinnedDiskRevision>,
  inode: InodeId,
): boolean {
  for (const pinned of revisions.values()) {
    if (pinned.inode === inode) return true;
  }
  return false;
}

/**
 * PBNs rollback must never return to the allocator. With any active lease this also covers every
 * block allocated in the uncommitted epoch, including blocks already flushed to disk.
 */
export function collectPinnedPendingPbns(
  revisions: ReadonlyMap<bigint, PinnedDiskRevision>,
  epochAllocatedPbns: readonly ReadonlySet<bigint>[],
): Set<bigint> {
  const out = new Set<bigint>();
  for (const rev of revisions.values()) {
    for (const pbn of rev.pinnedPending.keys()) out.add(pbn);
  }
  if (revisions.size === 0) return out;
  for (const owned of epochAllocatedPbns) {
    for (const pbn of owned) out.add(pbn);
  }
  return out;
}

export function minPinnedAllocation(revisions: ReadonlyMap<bigint, PinnedDiskRevision>): {
  readonly allocatedBlocks: bigint;
  readonly highWaterMark: bigint;
} {
  let allocatedBlocks = 0n;
  let highWaterMark = 0n;
  for (const rev of revisions.values()) {
    if (rev.minAllocatedBlocks > allocatedBlocks) allocatedBlocks = rev.minAllocatedBlocks;
    if (rev.minHighWaterMark > highWaterMark) highWaterMark = rev.minHighWaterMark;
  }
  return { allocatedBlocks, highWaterMark };
}

export async function readPinnedRevisionPages(
  revisions: ReadonlyMap<bigint, PinnedDiskRevision>,
  revision: ContentRoot,
  startPage: bigint,
  pageCount: number,
  readDataBlock: ReadPinnedDataBlock,
): Promise<readonly Uint8Array[]> {
  const pinned = revisions.get(revision.revisionToken);
  if (!pinned || pinned.inode !== revision.inode) {
    throw new VfsErrnoError(Errno.ESTALE, "Revision lease is not active");
  }
  const out: Uint8Array[] = [];
  for (let i = 0; i < pageCount; i++) {
    out.push(await readPinnedRevisionPage(pinned, startPage + BigInt(i), readDataBlock));
  }
  return out;
}

async function readPinnedRevisionPage(
  pinned: PinnedDiskRevision,
  pageIdx: bigint,
  readDataBlock: ReadPinnedDataBlock,
): Promise<Uint8Array> {
  if (pinned.inlineData !== undefined) {
    const out = new Uint8Array(BLOCK_SIZE);
    if (pageIdx === 0n) out.set(pinned.inlineData, 0);
    return out;
  }
  const rawRef = await pinned.btree.get(
    pinned.fileBlocksRoot,
    encodeFileBlockKey(pinned.inode, pageIdx),
  );
  if (!rawRef) return new Uint8Array(BLOCK_SIZE);
  return new Uint8Array(await readDataBlock(decodeFileBlock(rawRef).ref, pinned.pinnedPending));
}

/**
 * Page reads in flight per revision token. A revision released while reads are in flight stays
 * pinned, so collections trace it and rollback preserves it, until the last of them settles.
 */
export class RevisionReadHolds {
  private readonly inFlight = new Map<bigint, number>();
  private readonly releasedWhileReading = new Set<bigint>();
  private readonly drop: (token: bigint) => void;

  /** `drop` unpins a released revision once no read holds it. */
  constructor(drop: (token: bigint) => void) {
    this.drop = drop;
  }

  /** Run one read; a revision already released (even if still pinned) admits no new reads. */
  async run<T>(token: bigint, read: () => Promise<T>): Promise<T> {
    if (this.releasedWhileReading.has(token)) {
      throw new VfsErrnoError(Errno.ESTALE, "Revision lease is not active");
    }
    this.inFlight.set(token, (this.inFlight.get(token) ?? 0) + 1);
    try {
      return await read();
    } finally {
      this.end(token);
    }
  }

  /** Release a revision: drop it now, or once the reads holding it finish. */
  release(token: bigint): void {
    if (this.releasedWhileReading.has(token)) return;
    if (!this.inFlight.has(token)) return this.drop(token);
    this.releasedWhileReading.add(token);
  }

  private end(token: bigint): void {
    const remaining = (this.inFlight.get(token) ?? 1) - 1;
    if (remaining > 0) {
      this.inFlight.set(token, remaining);
      return;
    }
    this.inFlight.delete(token);
    if (this.releasedWhileReading.delete(token)) this.drop(token);
  }

  clear(): void {
    this.inFlight.clear();
    this.releasedWhileReading.clear();
  }
}
