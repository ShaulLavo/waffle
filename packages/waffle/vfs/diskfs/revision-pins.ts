import { Errno, VfsErrnoError } from "../errno.js";
import { BLOCK_SIZE, type ContentRoot, type InodeId } from "../types.js";
import { CowBTree } from "./btree.js";
import { decodeFileBlock, verifyDataBlock, type DiskInode } from "./codec.js";
import type { PhysicalRef } from "./format.js";
import { decodeFileBlockPage, encodeFileBlockKey, encodeFileBlockPrefix } from "./keys.js";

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
  /** The volume's live tree; identity-matched decoded pages are borrowed from its cache. */
  readonly sharedTree?: CowBTree;
  readRawBlock(pbn: bigint, pinnedPending: ReadonlyMap<bigint, Uint8Array>): Promise<Uint8Array>;
}

export type ReadPinnedDataBlock = (
  ref: PhysicalRef,
  pinnedPending: ReadonlyMap<bigint, Uint8Array>,
) => Promise<Uint8Array>;

/** A pending-block map that counts its mutations, so pins can share one snapshot between them. */
export class VersionedBlockMap extends Map<bigint, Uint8Array> {
  version = 0;
  private snapshot: ReadonlyMap<bigint, Uint8Array> | undefined;
  private snapshotVersion = -1;

  override set(key: bigint, value: Uint8Array): this {
    this.version++;
    return super.set(key, value);
  }

  override delete(key: bigint): boolean {
    this.version++;
    return super.delete(key);
  }

  override clear(): void {
    this.version++;
    super.clear();
  }

  /** An immutable copy shared by every pin taken while the map is unchanged. */
  frozenCopy(): ReadonlyMap<bigint, Uint8Array> {
    if (this.snapshot && this.snapshotVersion === this.version) return this.snapshot;
    this.snapshot = new Map(this);
    this.snapshotVersion = this.version;
    return this.snapshot;
  }
}

/** Snapshot the pending epoch and file tree root so later commits cannot change what the lease reads. */
export function pinDiskRevision(input: PinDiskRevisionInput): PinnedDiskRevision {
  const pinnedPending =
    input.pendingBlocks instanceof VersionedBlockMap
      ? input.pendingBlocks.frozenCopy()
      : new Map(input.pendingBlocks);
  const btree = new CowBTree(
    {
      readNode: (ref) => input.readRawBlock(ref.pbn, pinnedPending),
      allocateAndWriteNode: async () => {
        throw new VfsErrnoError(Errno.EROFS, "Pinned revision tree is read-only");
      },
      nextIncarnation: () => 0n,
    },
    { maxCachedPages: 32, sharedCache: input.sharedTree },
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
  prefetch?: PrefetchPinnedBlocks,
): Promise<readonly Uint8Array[]> {
  const pinned = revisions.get(revision.revisionToken);
  if (!pinned || pinned.inode !== revision.inode) {
    throw new VfsErrnoError(Errno.ESTALE, "Revision lease is not active");
  }
  if (prefetch && pageCount >= 2 && pinned.inlineData === undefined) {
    return readPinnedRevisionRun(pinned, startPage, pageCount, readDataBlock, prefetch);
  }
  const out: Uint8Array[] = [];
  for (let i = 0; i < pageCount; i++) {
    out.push(await readPinnedRevisionPage(pinned, startPage + BigInt(i), readDataBlock));
  }
  return out;
}

/** Fetch the given PBNs that are not already in memory in one storage request. */
export type PrefetchPinnedBlocks = (
  pbns: readonly bigint[],
  pinnedPending: ReadonlyMap<bigint, Uint8Array>,
) => Promise<ReadonlyMap<bigint, Uint8Array> | undefined>;

/** One B+tree range scan for the run's block refs, then one batched read for the misses. */
async function readPinnedRevisionRun(
  pinned: PinnedDiskRevision,
  startPage: bigint,
  pageCount: number,
  readDataBlock: ReadPinnedDataBlock,
  prefetch: PrefetchPinnedBlocks,
): Promise<readonly Uint8Array[]> {
  const endPage = startPage + BigInt(pageCount - 1);
  const afterKey = startPage > 0n ? encodeFileBlockKey(pinned.inode, startPage - 1n) : undefined;
  const scanned = await pinned.btree.scanPrefix(
    pinned.fileBlocksRoot,
    encodeFileBlockPrefix(pinned.inode),
    afterKey,
    pageCount,
  );
  const refs = new Map<bigint, PhysicalRef>();
  for (const entry of scanned) {
    const idx = decodeFileBlockPage(entry.key);
    if (idx > endPage) break;
    refs.set(idx, decodeFileBlock(entry.value).ref);
  }
  const fetched = await prefetch(
    Array.from(refs.values(), (ref) => ref.pbn),
    pinned.pinnedPending,
  );
  const out: Uint8Array[] = [];
  for (let i = 0; i < pageCount; i++) {
    out.push(await pinnedRunPage(pinned, refs.get(startPage + BigInt(i)), fetched, readDataBlock));
  }
  return out;
}

async function pinnedRunPage(
  pinned: PinnedDiskRevision,
  ref: PhysicalRef | undefined,
  fetched: ReadonlyMap<bigint, Uint8Array> | undefined,
  readDataBlock: ReadPinnedDataBlock,
): Promise<Uint8Array> {
  if (!ref) return new Uint8Array(BLOCK_SIZE);
  const fast = fetched?.get(ref.pbn);
  if (!fast) return new Uint8Array(await readDataBlock(ref, pinned.pinnedPending));
  verifyDataBlock(fast, ref);
  return new Uint8Array(fast);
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
