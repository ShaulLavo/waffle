import { BLOCK_SIZE } from "../types.js";
import type { DiskfsAllocator } from "./allocator.js";
import type { CowBTree } from "./btree.js";
import {
  EXTENT_STATE_ACTIVE,
  decodeFileBlock,
  verifyDataBlock,
  type FreeIntervalRecord,
} from "./codec.js";
import type { ExtentDisk } from "./disk.js";
import {
  BLOCKS_PER_EXTENT,
  CorruptDiskError,
  NULL_PBN,
  decodeSuperblockSlot,
  isAllZeroBytes,
  packPbn,
  unpackPbn,
  type PhysicalRef,
} from "./format.js";
import { decodeRootRecord, type DiskfsRoots, type RootRecord } from "./root-record.js";

const BYTES_PER_EXTENT_BITMAP = BLOCKS_PER_EXTENT / 8; // 256 B per 8 MiB extent (64 KiB for 2 GiB)

/**
 * Bounded paged mark bitmap (§7.4): 256 bytes per 8 MiB extent (64 KiB max for a 2 GiB volume).
 * Never allocates an unbounded Set<bigint> over physical blocks.
 */
export class PagedMarkSet {
  private readonly pages = new Map<number, Uint8Array>();

  mark(pbn: bigint): boolean {
    if (pbn === NULL_PBN) return false;
    const { extent, block } = unpackPbn(pbn);
    let page = this.pages.get(extent);
    if (!page) {
      page = new Uint8Array(BYTES_PER_EXTENT_BITMAP);
      this.pages.set(extent, page);
    }
    const byteIdx = block >>> 3;
    const bitMask = 1 << (block & 7);
    if ((page[byteIdx]! & bitMask) !== 0) return false;
    page[byteIdx] = page[byteIdx]! | bitMask;
    return true;
  }

  has(pbn: bigint): boolean {
    if (pbn === NULL_PBN) return false;
    const { extent, block } = unpackPbn(pbn);
    const page = this.pages.get(extent);
    if (!page) return false;
    return (page[block >>> 3]! & (1 << (block & 7))) !== 0;
  }

  hasBlock(extent: number, block: number): boolean {
    const page = this.pages.get(extent);
    if (!page) return false;
    return (page[block >>> 3]! & (1 << (block & 7))) !== 0;
  }

  extentStats(
    extent: number,
    allocatedBlocks: number,
  ): {
    readonly liveBlocks: number;
    readonly highestLiveBlock: number;
  } {
    const page = this.pages.get(extent);
    if (!page || allocatedBlocks <= 0) return { liveBlocks: 0, highestLiveBlock: -1 };
    let liveBlocks = 0;
    let highestLiveBlock = -1;
    for (let b = 0; b < allocatedBlocks; b++) {
      if ((page[b >>> 3]! & (1 << (b & 7))) === 0) continue;
      liveBlocks++;
      highestLiveBlock = b;
    }
    return { liveBlocks, highestLiveBlock };
  }

  get byteLength(): number {
    return this.pages.size * BYTES_PER_EXTENT_BITMAP;
  }
}

export interface GcOptions {
  /** Also read and verify CRC-32 of every reachable data block (full scrub). Default false. */
  readonly verifyDataCrc?: boolean;
  /** Minimum trailing free blocks in an active extent before calling `disk.truncateExtent`. Default 16. */
  readonly minTailTruncateBlocks?: number;
  /** Whether to delete empty non-zero extents via `RECLAIMING` + `reclaimExtent`. Default true. */
  readonly reclaimEmptyExtents?: boolean;
}

export interface GcMetrics {
  readonly metadataPagesScanned: number;
  readonly dataBlocksVerified: number;
  readonly bytesScanned: number;
  readonly durationMs: number;
  readonly blocksReclaimed: bigint;
  readonly bytesReclaimed: bigint;
  readonly extentsTruncated: number;
  readonly extentsReclaimed: number;
  readonly markSetBytes: number;
  readonly reclamationDisabled: boolean;
}

export interface PinnedGcRevision {
  readonly fileBlocksRoot: PhysicalRef;
  readonly pinnedPending: ReadonlyMap<bigint, Uint8Array>;
  readonly btree: CowBTree;
}

export interface DiskfsGcHost {
  readonly disk: ExtentDisk;
  readonly btree: CowBTree;
  readonly allocator: DiskfsAllocator;
  readonly activeSlot: 0 | 1;
  readonly workingRoots: DiskfsRoots;
  readonly committedRoots: DiskfsRoots;
  readonly pendingBlocks: ReadonlyMap<bigint, Uint8Array>;
  readonly pinnedRevisions: Iterable<PinnedGcRevision>;
  readonly readRawBlock: (pbn: bigint) => Promise<Uint8Array>;
  readonly markDirty: () => void;
  readonly commitDurable: () => Promise<void>;
  readonly rotateFallbackSlot: () => Promise<void>;
  readonly onExtentReclaimed?: (extentId: number) => void;
}

function listTreeRoots(roots: DiskfsRoots): readonly PhysicalRef[] {
  return [
    roots.inodes,
    roots.openOrphans,
    roots.dirEntries,
    roots.fileBlocks,
    roots.reverseLinks,
    roots.receipts,
    roots.stages,
    roots.retiringTrees,
    roots.extents,
    roots.freeIntervals,
    roots.reservedIntervals,
  ];
}

async function traceSingleRootSet(
  host: DiskfsGcHost,
  roots: DiskfsRoots,
  marks: PagedMarkSet,
  verifyDataCrc: boolean,
  counters: { metadataPages: number; dataVerified: number },
): Promise<void> {
  const refs = listTreeRoots(roots);
  for (let i = 0; i < refs.length; i++) {
    const treeRoot = refs[i]!;
    if (treeRoot.pbn === NULL_PBN || marks.has(treeRoot.pbn)) continue;
    const isFileBlocks = i === 3;
    const visited = await host.btree.visitAllNodes(treeRoot, async (nodeRef, leafEntries) => {
      marks.mark(nodeRef.pbn);
      if (!isFileBlocks || !leafEntries) return;
      for (const entry of leafEntries) {
        const fb = decodeFileBlock(entry.value);
        const firstSeen = marks.mark(fb.ref.pbn);
        if (verifyDataCrc && firstSeen) {
          const raw = await host.readRawBlock(fb.ref.pbn);
          verifyDataBlock(raw, fb.ref);
          counters.dataVerified++;
        }
      }
    });
    counters.metadataPages += visited;
  }
}

async function tracePinnedRevisions(
  host: DiskfsGcHost,
  marks: PagedMarkSet,
  verifyDataCrc: boolean,
  counters: { metadataPages: number; dataVerified: number },
): Promise<void> {
  for (const rev of host.pinnedRevisions) {
    for (const pbn of rev.pinnedPending.keys()) marks.mark(pbn);
    if (rev.fileBlocksRoot.pbn === NULL_PBN || marks.has(rev.fileBlocksRoot.pbn)) continue;
    const visited = await rev.btree.visitAllNodes(
      rev.fileBlocksRoot,
      async (nodeRef, leafEntries) => {
        marks.mark(nodeRef.pbn);
        if (!leafEntries) return;
        for (const entry of leafEntries) {
          const fb = decodeFileBlock(entry.value);
          const firstSeen = marks.mark(fb.ref.pbn);
          if (verifyDataCrc && firstSeen) {
            const raw = rev.pinnedPending.get(fb.ref.pbn) ?? (await host.readRawBlock(fb.ref.pbn));
            verifyDataBlock(raw, fb.ref);
            counters.dataVerified++;
          }
        }
      },
    );
    counters.metadataPages += visited;
  }
}

async function readAndTraceSuperblockSlot(
  host: DiskfsGcHost,
  slot: 0 | 1,
  marks: PagedMarkSet,
  verifyDataCrc: boolean,
  counters: { metadataPages: number; dataVerified: number },
  isFallback: boolean,
): Promise<{
  readonly valid: boolean;
  readonly damagedFallback: boolean;
  readonly root?: RootRecord;
}> {
  const slotBuf = new Uint8Array(BLOCK_SIZE);
  await host.disk.readMeta(slot, slotBuf);
  if (isAllZeroBytes(slotBuf)) return { valid: false, damagedFallback: false };
  const env = decodeSuperblockSlot(slotBuf);
  if (!env || env.rootRef.pbn === NULL_PBN) {
    return { valid: false, damagedFallback: false };
  }
  try {
    // Always read the superblock-referenced RootRecord page directly from disk so on-disk corruption
    // in either active or fallback root cannot be masked by an in-RAM cache hit!
    const rootPage = new Uint8Array(BLOCK_SIZE);
    await host.disk.read(unpackPbn(env.rootRef.pbn), rootPage);
    const rootRec = decodeRootRecord(rootPage, env.rootRef);
    marks.mark(env.rootRef.pbn);
    counters.metadataPages++;
    await traceSingleRootSet(host, rootRec.roots, marks, verifyDataCrc, counters);
    return { valid: true, damagedFallback: false, root: rootRec };
  } catch (err) {
    if (isFallback) {
      // Spec §7.4: older readable envelope whose referenced graph cannot be validated disables
      // reclamation until a safe no-reuse slot rotation replaces it!
      return { valid: false, damagedFallback: true };
    }
    throw err instanceof CorruptDiskError
      ? err
      : new CorruptDiskError("CORRUPT_DISK", `Active root trace failed: ${String(err)}`);
  }
}

/**
 * Execute one bounded tracing GC cycle (Spec §7.4):
 * 1. Snapshot U0 (H0, F0, R0, reclaimingExtents).
 * 2. Trace BOTH superblock slots (active + fallback), working roots, pending blocks, and ALL pins
 *    into a bounded PagedMarkSet (<= 64 KiB for 2 GiB).
 * 3. Abort with `reclamationDisabled: true` if a readable fallback slot has a damaged graph.
 * 4. Compute U0 \ marked, commit newly freed intervals durably before exposing for reuse,
 *    truncate unreferenced extent tails, and reclaim empty non-zero extents via `RECLAIMING`.
 */
export async function runBoundedTracingGc(
  host: DiskfsGcHost,
  options: GcOptions = {},
): Promise<GcMetrics> {
  const startedAt = performance.now();
  const verifyDataCrc = Boolean(options.verifyDataCrc);
  const minTail = Math.max(1, options.minTailTruncateBlocks ?? 16);
  const reclaimEmpty = options.reclaimEmptyExtents ?? true;

  const universe = host.allocator.snapshotForGc();
  const marks = new PagedMarkSet();
  const counters = { metadataPages: 0, dataVerified: 0 };

  // Mark active superblock slot + fallback superblock slot!
  const activeSlot = host.activeSlot;
  const fallbackSlot: 0 | 1 = activeSlot === 0 ? 1 : 0;
  await readAndTraceSuperblockSlot(host, activeSlot, marks, verifyDataCrc, counters, false);
  const fbRes = await readAndTraceSuperblockSlot(
    host,
    fallbackSlot,
    marks,
    verifyDataCrc,
    counters,
    true,
  );
  if (fbRes.damagedFallback) {
    const durationMs = performance.now() - startedAt;
    return {
      metadataPagesScanned: counters.metadataPages,
      dataBlocksVerified: counters.dataVerified,
      bytesScanned: (counters.metadataPages + counters.dataVerified) * BLOCK_SIZE,
      durationMs,
      blocksReclaimed: 0n,
      bytesReclaimed: 0n,
      extentsTruncated: 0,
      extentsReclaimed: 0,
      markSetBytes: marks.byteLength,
      reclamationDisabled: true,
    };
  }

  // Mark working roots, committed roots, uncommitted pending blocks, and ALL runtime pins!
  await traceSingleRootSet(host, host.workingRoots, marks, verifyDataCrc, counters);
  for (const pbn of host.pendingBlocks.keys()) marks.mark(pbn);
  await tracePinnedRevisions(host, marks, verifyDataCrc, counters);

  // Exclude F0 (already free) and R0 (reserved allocator metadata) from U0 sweep.
  const excluded = new PagedMarkSet();
  for (const iv of universe.freeIntervals) {
    for (let i = 0n; i < iv.blockCount; i++) excluded.mark(iv.startPbn + i);
  }
  for (const pbn of universe.reservedBlocks) excluded.mark(pbn);

  const newlyFreed: FreeIntervalRecord[] = [];
  const liveByExtent = new Map<number, number>();
  const truncatableTails: {
    readonly extentId: number;
    readonly oldBlockCount: number;
    readonly newBlockCount: number;
  }[] = [];
  const emptyActiveExtents: number[] = [];

  for (const ext of host.allocator.listExtents()) {
    if (ext.state !== EXTENT_STATE_ACTIVE || universe.reclaimingExtents.has(ext.extentId)) continue;
    const stats = marks.extentStats(ext.extentId, ext.allocatedBlocks);
    liveByExtent.set(ext.extentId, stats.liveBlocks);

    collectUnreachableIntervals(ext.extentId, ext.allocatedBlocks, marks, excluded, newlyFreed);

    if (ext.extentId > 0 && stats.liveBlocks === 0) {
      emptyActiveExtents.push(ext.extentId);
      continue;
    }
    const desiredEnd = stats.highestLiveBlock + 1;
    const tailBlocks = ext.allocatedBlocks - desiredEnd;
    if (desiredEnd > 0 && tailBlocks >= minTail) {
      const hasReservedInTail = hasReservedInRange(
        universe.reservedBlocks,
        ext.extentId,
        desiredEnd,
        ext.allocatedBlocks,
      );
      if (!hasReservedInTail) {
        truncatableTails.push({
          extentId: ext.extentId,
          oldBlockCount: ext.allocatedBlocks,
          newBlockCount: desiredEnd,
        });
      }
    }
  }

  // Step 6 (§7.4): Commit U0 \ marked into `freeIntervals` BEFORE exposing for allocation!
  host.allocator.updateExtentLiveCounts(liveByExtent);
  const blocksReclaimed = host.allocator.addFreedIntervals(newlyFreed);

  let extentsTruncated = 0;
  for (const tail of truncatableTails) {
    if (host.allocator.shrinkExtentTail(tail.extentId, tail.newBlockCount) > 0) {
      extentsTruncated++;
    }
  }

  if (blocksReclaimed > 0n || extentsTruncated > 0 || host.allocator.isDirty) {
    host.markDirty();
    await host.commitDurable();
  }

  // Physically truncate tails AFTER the metadata commit settled, verifying commit didn't grow the tail!
  for (const tail of truncatableTails) {
    const afterCommit =
      host.allocator.getExtent(tail.extentId)?.allocatedBlocks ?? tail.oldBlockCount;
    if (afterCommit < tail.oldBlockCount) {
      await host.disk.truncateExtent(tail.extentId, afterCommit);
    }
  }

  // Step 7 (§7.4): Reclaim completely empty non-zero extents via exclusive `RECLAIMING` state!
  let extentsReclaimed = 0;
  if (reclaimEmpty && emptyActiveExtents.length > 0) {
    extentsReclaimed = await reclaimEmptyExtentsList(host, emptyActiveExtents);
  }

  const durationMs = performance.now() - startedAt;
  return {
    metadataPagesScanned: counters.metadataPages,
    dataBlocksVerified: counters.dataVerified,
    bytesScanned: (counters.metadataPages + counters.dataVerified) * BLOCK_SIZE,
    durationMs,
    blocksReclaimed,
    bytesReclaimed: blocksReclaimed * BigInt(BLOCK_SIZE),
    extentsTruncated,
    extentsReclaimed,
    markSetBytes: marks.byteLength,
    reclamationDisabled: false,
  };
}

/**
 * Resume any `EXTENT_STATE_RECLAIMING` extents left over after a crash on reopen (§7.4 step 7).
 */
export async function resumeReclaimingExtents(host: DiskfsGcHost): Promise<number> {
  const reclaiming = Array.from(host.allocator.getReclaimingExtents()).sort((a, b) => a - b);
  if (reclaiming.length === 0) return 0;
  // Rotate fallback slot once (no reuse of reclaiming extents) so neither slot can reference them.
  await host.rotateFallbackSlot();
  for (const extId of reclaiming) {
    await host.disk.reclaimExtent(extId);
    host.onExtentReclaimed?.(extId);
    host.allocator.finishExtentReclaimed(extId);
  }
  host.markDirty();
  await host.commitDurable();
  return reclaiming.length;
}

async function reclaimEmptyExtentsList(
  host: DiskfsGcHost,
  extentIds: readonly number[],
): Promise<number> {
  const marked: number[] = [];
  for (const extId of extentIds) {
    if (host.allocator.markExtentReclaiming(extId)) marked.push(extId);
  }
  if (marked.length === 0) return 0;
  // Durable commit #1: mark extents RECLAIMING (excluding them from all allocations).
  host.markDirty();
  await host.commitDurable();
  // Lightweight follow-up commit #2: rotate fallback slot so NEITHER valid slot references them!
  await host.rotateFallbackSlot();
  for (const extId of marked) {
    await host.disk.reclaimExtent(extId);
    host.onExtentReclaimed?.(extId);
    host.allocator.finishExtentReclaimed(extId);
  }
  // Durable commit #3: remove finished RECLAIMING extent records from the extent table.
  host.markDirty();
  await host.commitDurable();
  return marked.length;
}

function collectUnreachableIntervals(
  extentId: number,
  allocatedBlocks: number,
  marks: PagedMarkSet,
  excluded: PagedMarkSet,
  out: FreeIntervalRecord[],
): void {
  let runStart = -1;
  for (let b = 0; b < allocatedBlocks; b++) {
    const unreachable = !marks.hasBlock(extentId, b) && !excluded.hasBlock(extentId, b);
    if (unreachable) {
      if (runStart < 0) runStart = b;
      continue;
    }
    if (runStart >= 0) {
      out.push({
        startPbn: packPbn({ extent: extentId, block: runStart }),
        blockCount: BigInt(b - runStart),
      });
      runStart = -1;
    }
  }
  if (runStart >= 0) {
    out.push({
      startPbn: packPbn({ extent: extentId, block: runStart }),
      blockCount: BigInt(allocatedBlocks - runStart),
    });
  }
}

function hasReservedInRange(
  reserved: readonly bigint[],
  extentId: number,
  startBlock: number,
  endBlock: number,
): boolean {
  const lo = packPbn({ extent: extentId, block: startBlock });
  const hi = packPbn({ extent: extentId, block: endBlock - 1 }) + 1n;
  for (const pbn of reserved) {
    if (pbn >= lo && pbn < hi) return true;
  }
  return false;
}
