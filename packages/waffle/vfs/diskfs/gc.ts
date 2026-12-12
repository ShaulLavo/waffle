import { BLOCK_SIZE } from "../types.js"
import type { DiskfsAllocator } from "./allocator.js"
import type { CowBTree } from "./btree.js"
import {
  EXTENT_STATE_ACTIVE,
  decodeFileBlock,
  verifyDataBlock,
  type FreeIntervalRecord,
} from "./codec.js"
import type { ExtentDisk } from "./disk.js"
import {
  BLOCKS_PER_EXTENT,
  CorruptDiskError,
  NULL_PBN,
  decodeSuperblockSlot,
  packPbn,
  unpackPbn,
} from "./format.js"
import { decodeRootRecord, type DiskfsRoots, type RootRecord } from "./root-record.js"

const WORD_SHIFT = 5
const WORD_BITS = 1 << WORD_SHIFT
const BIT_MASK = WORD_BITS - 1
const FULL_WORD = -1 // Bitwise OR returns a signed 32-bit value.
const NO_RUN = -1
const MARK_PAGE_WORDS = BLOCKS_PER_EXTENT / WORD_BITS

export interface GcOptions {
  /** Also read & verify CRC-32 of every live data block during trace (for cold-GC/scrub gates). */
  readonly verifyDataCrc?: boolean
  /** Minimum contiguous dead tail blocks before shrinking an extent via `truncateExtent`. Default 16. */
  readonly minTailTruncateBlocks?: number
  /** Reclaim completely empty non-zero extents via `RECLAIMING` + fallback rotation. Default true. */
  readonly reclaimEmptyExtents?: boolean
}

export interface GcMetrics {
  readonly metadataPagesScanned: number
  readonly dataBlocksVerified: number
  readonly bytesScanned: number
  readonly durationMs: number
  readonly blocksReclaimed: bigint
  readonly bytesReclaimed: bigint
  readonly extentsTruncated: number
  readonly extentsReclaimed: number
  readonly markSetBytes: number
  readonly reclamationDisabled: boolean
}

interface GcPinnedRevision {
  readonly fileBlocksRoot: DiskfsRoots["fileBlocks"]
  readonly pinnedPending: ReadonlyMap<bigint, Uint8Array>
  readonly btree: CowBTree
}

export interface DiskfsGcHost {
  readonly disk: ExtentDisk
  readonly btree: CowBTree
  readonly allocator: DiskfsAllocator
  /** Read at the start of each cycle: a commit between cycles flips it. */
  readonly activeSlot: () => 0 | 1
  readonly workingRoots: DiskfsRoots
  readonly pendingBlocks: ReadonlyMap<bigint, Uint8Array>
  /** Iterated once per cycle; it must yield the revisions pinned at that moment every time. */
  readonly pinnedRevisions: Iterable<GcPinnedRevision>
  /** Resolves once every read that started before the call has finished. */
  readonly drainReads: () => Promise<void>
  readonly readRawBlock: (pbn: bigint) => Promise<Uint8Array>
  readonly readRawBlockDirect: (pbn: bigint) => Promise<Uint8Array>
  readonly markDirty: () => void
  readonly isReclamationDisabled: () => boolean
  readonly setReclamationDisabled: (disabled: boolean) => void
  readonly onExtentReclaimed: (extentId: number) => void
  readonly commitDurable: (options?: {
    readonly pendingGcFree?: readonly FreeIntervalRecord[]
  }) => Promise<void>
  readonly rotateFallbackSlot: () => Promise<void>
}

/**
 * Bounded paged mark bitmap (§7.4): 1 bit per 4 KiB block = 256 bytes per 8 MiB extent.
 * A full 2 GiB volume (256 extents) uses strictly 64 KiB of mark memory!
 */
export class PagedMarkSet {
  private readonly pages = new Map<number, Uint32Array>()

  mark(pbn: bigint): boolean {
    const { extent, block } = unpackPbn(pbn)
    let page = this.pages.get(extent)
    if (!page) {
      page = new Uint32Array(MARK_PAGE_WORDS)
      this.pages.set(extent, page)
    }
    const word = block >>> WORD_SHIFT
    const bitMask = 1 << (block & BIT_MASK)
    const wasSet = (page[word]! & bitMask) !== 0
    page[word] = page[word]! | bitMask
    return !wasSet
  }

  /** Append maximal runs below limit that are neither live nor already free or reserved. */
  collectUnreachableIntervals(
    extent: number,
    limit: number,
    excluded: PagedMarkSet,
    out: FreeIntervalRecord[],
  ): void {
    if (limit === 0) return
    // Validate the last address even when every block is excluded.
    packPbn({ extent, block: limit - 1 })
    const live = this.pages.get(extent)
    const skip = excluded.pages.get(extent)
    let runStart = NO_RUN
    for (let first = 0; first < limit; first += WORD_BITS) {
      const index = first >>> WORD_SHIFT
      const occupied = (live?.[index] ?? 0) | (skip?.[index] ?? 0)
      // A uniform word that continues the current run has no boundary to report.
      if (occupied === (runStart === NO_RUN ? FULL_WORD : 0)) continue
      const end = Math.min(first + WORD_BITS, limit)
      for (let block = first; block < end; block++) {
        const dead = (occupied & (1 << (block - first))) === 0
        if (dead && runStart === NO_RUN) runStart = block
        if (dead || runStart === NO_RUN) continue
        appendInterval(out, extent, runStart, block)
        runStart = NO_RUN
      }
    }
    if (runStart !== NO_RUN) appendInterval(out, extent, runStart, limit)
  }

  get byteLength(): number {
    return this.pages.size * MARK_PAGE_WORDS * Uint32Array.BYTES_PER_ELEMENT
  }

  extentStats(
    extentId: number,
    allocatedBlocks: number,
  ): { readonly liveBlocks: number; readonly highestLiveBlock: number } {
    const page = this.pages.get(extentId)
    if (!page || allocatedBlocks <= 0) return { liveBlocks: 0, highestLiveBlock: -1 }
    let live = 0
    let highest = -1
    for (let b = 0; b < allocatedBlocks; b++) {
      if ((page[b >>> WORD_SHIFT]! & (1 << (b & BIT_MASK))) !== 0) {
        live++
        highest = b
      }
    }
    return { liveBlocks: live, highestLiveBlock: highest }
  }
}

const ALL_TREE_KEYS: readonly (keyof DiskfsRoots)[] = [
  "inodes",
  "openOrphans",
  "dirEntries",
  "fileBlocks",
  "reverseLinks",
  "extents",
  "receipts",
  "stages",
  "retiringTrees",
  "freeIntervals",
  "reservedIntervals",
]

async function traceSingleRootSet(
  host: DiskfsGcHost,
  roots: DiskfsRoots,
  marks: PagedMarkSet,
  tracedNodes: Set<bigint>,
  verifiedDataFromDisk: Set<bigint>,
  verifyDataCrc: boolean,
  bypassCache: boolean,
  counters: { metadataPages: number; dataVerified: number },
): Promise<void> {
  // Never deduplicate fallback direct-from-disk reads against cached active-slot traces!
  const nodeDedup = bypassCache ? new Set<bigint>() : tracedNodes
  for (const key of ALL_TREE_KEYS) {
    const rootRef = roots[key]
    if (rootRef.pbn === NULL_PBN || nodeDedup.has(rootRef.pbn)) continue
    const isFileBlocks = key === "fileBlocks"
    const visited = await host.btree.visitAllNodes(
      rootRef,
      async (nodeRef, leafEntries) => {
        marks.mark(nodeRef.pbn)
        if (!isFileBlocks || !leafEntries) return
        for (const entry of leafEntries) {
          const fb = decodeFileBlock(entry.value)
          const firstSeen = marks.mark(fb.ref.pbn)
          if (!verifyDataCrc) continue
          const needDirect = bypassCache && !verifiedDataFromDisk.has(fb.ref.pbn)
          if (!firstSeen && !needDirect) continue
          const raw =
            bypassCache || !host.pendingBlocks.has(fb.ref.pbn)
              ? await host.readRawBlockDirect(fb.ref.pbn)
              : await host.readRawBlock(fb.ref.pbn)
          verifyDataBlock(raw, fb.ref)
          if (bypassCache || !host.pendingBlocks.has(fb.ref.pbn)) {
            verifiedDataFromDisk.add(fb.ref.pbn)
          }
          if (firstSeen) counters.dataVerified++
        }
      },
      { bypassCache, visitedNodes: nodeDedup },
    )
    counters.metadataPages += visited
  }
}

async function tracePinnedRevisions(
  host: DiskfsGcHost,
  marks: PagedMarkSet,
  tracedNodes: Set<bigint>,
  verifyDataCrc: boolean,
  counters: { metadataPages: number; dataVerified: number },
): Promise<void> {
  for (const rev of host.pinnedRevisions) {
    // Always trace the pinned revision's B+tree using `tracedNodes` (NEVER `marks`!), so a pin
    // taken over uncommitted writes whose root PBN is in `pinnedPending` STILL traces all of its
    // on-disk leaves and data blocks!
    if (rev.fileBlocksRoot.pbn !== NULL_PBN && !tracedNodes.has(rev.fileBlocksRoot.pbn)) {
      const visited = await rev.btree.visitAllNodes(
        rev.fileBlocksRoot,
        async (nodeRef, leafEntries) => {
          marks.mark(nodeRef.pbn)
          if (!leafEntries) return
          for (const entry of leafEntries) {
            const fb = decodeFileBlock(entry.value)
            const firstSeen = marks.mark(fb.ref.pbn)
            if (verifyDataCrc && firstSeen) {
              const raw = rev.pinnedPending.get(fb.ref.pbn) ?? (await host.readRawBlock(fb.ref.pbn))
              verifyDataBlock(raw, fb.ref)
              counters.dataVerified++
            }
          }
        },
        { visitedNodes: tracedNodes },
      )
      counters.metadataPages += visited
    }
    for (const pbn of rev.pinnedPending.keys()) marks.mark(pbn)
  }
}

async function readAndTraceSuperblockSlot(
  host: DiskfsGcHost,
  slot: 0 | 1,
  marks: PagedMarkSet,
  tracedNodes: Set<bigint>,
  verifiedDataFromDisk: Set<bigint>,
  verifyDataCrc: boolean,
  counters: { metadataPages: number; dataVerified: number },
  isFallback: boolean,
): Promise<{
  readonly valid: boolean
  readonly damagedFallback: boolean
  readonly root?: RootRecord
}> {
  const slotBuf = new Uint8Array(BLOCK_SIZE)
  await host.disk.readMeta(slot, slotBuf)
  if (isAllZeroBytes(slotBuf)) return { valid: false, damagedFallback: false }
  const env = decodeSuperblockSlot(slotBuf)
  if (!env || env.rootRef.pbn === NULL_PBN) {
    return { valid: false, damagedFallback: false }
  }
  try {
    // Always read the superblock-referenced RootRecord page directly from disk, and for the
    // fallback slot also bypass B+tree/data caches on EVERY child node so on-disk corruption
    // anywhere in the fallback graph disables reclamation!
    const rootPage = new Uint8Array(BLOCK_SIZE)
    await host.disk.read(unpackPbn(env.rootRef.pbn), rootPage)
    const rootRec = decodeRootRecord(rootPage, env.rootRef)
    marks.mark(env.rootRef.pbn)
    counters.metadataPages++
    await traceSingleRootSet(
      host,
      rootRec.roots,
      marks,
      tracedNodes,
      verifiedDataFromDisk,
      verifyDataCrc,
      isFallback,
      counters,
    )
    return { valid: true, damagedFallback: false, root: rootRec }
  } catch (err) {
    if (isFallback) {
      return { valid: false, damagedFallback: true }
    }
    throw err instanceof CorruptDiskError
      ? err
      : new CorruptDiskError("CORRUPT_DISK", `Active root trace failed: ${String(err)}`)
  }
}

/**
 * Execute one bounded tracing GC cycle (Spec §7.4):
 * 1. Snapshot U0 (H0, F0, R0, reclaimingExtents).
 * 2. Trace BOTH superblock slots (active + fallback read directly from disk bypassing caches),
 *    working roots, pending blocks, and ALL runtime RevisionReader pins into a bounded
 *    PagedMarkSet (<= 64 KiB for 2 GiB).
 * 3. Latch `reclamationDisabled: true` if a readable fallback slot has any damaged page.
 * 4. Compute U0 \ marked, shrink eligible dead tails, commit newly freed intervals durably via
 *    `commitDurable({ pendingGcFree })` BEFORE exposing any freed block for reuse, truncate
 *    verified tails, and reclaim empty non-zero extents via `RECLAIMING`.
 */
export async function runBoundedTracingGc(
  host: DiskfsGcHost,
  options: GcOptions = {},
): Promise<GcMetrics> {
  const verifyDataCrc = Boolean(options.verifyDataCrc)
  const minTail = Math.max(1, options.minTailTruncateBlocks ?? 16)
  const reclaimEmpty = options.reclaimEmptyExtents ?? true

  // A read in flight may still walk roots older than the ones traced below; let it finish before
  // anything it can reach is freed. Reads that start later walk the roots this cycle marks.
  await host.drainReads()
  const startedAt = performance.now()
  const universe = host.allocator.snapshotForGc()
  const marks = new PagedMarkSet()
  const tracedNodes = new Set<bigint>()
  const verifiedDataFromDisk = new Set<bigint>()
  const counters = { metadataPages: 0, dataVerified: 0 }

  // Mark active superblock slot + fallback superblock slot (bypassing cache on fallback!).
  const activeSlot = host.activeSlot()
  const fallbackSlot: 0 | 1 = activeSlot === 0 ? 1 : 0
  await readAndTraceSuperblockSlot(
    host,
    activeSlot,
    marks,
    tracedNodes,
    verifiedDataFromDisk,
    verifyDataCrc,
    counters,
    false,
  )
  const fbRes = await readAndTraceSuperblockSlot(
    host,
    fallbackSlot,
    marks,
    tracedNodes,
    verifiedDataFromDisk,
    verifyDataCrc,
    counters,
    true,
  )
  if (fbRes.damagedFallback) {
    host.setReclamationDisabled(true)
    return buildDisabledMetrics(counters, marks.byteLength, performance.now() - startedAt)
  }
  if (host.isReclamationDisabled()) {
    // Only clear sticky latch once a valid fallback slot has been verified cleanly from disk!
    if (!fbRes.valid) {
      return buildDisabledMetrics(counters, marks.byteLength, performance.now() - startedAt)
    }
    host.setReclamationDisabled(false)
  }

  // Mark working roots, uncommitted pending blocks, and ALL runtime RevisionReader pins!
  await traceSingleRootSet(
    host,
    host.workingRoots,
    marks,
    tracedNodes,
    verifiedDataFromDisk,
    verifyDataCrc,
    false,
    counters,
  )
  await tracePinnedRevisions(host, marks, tracedNodes, verifyDataCrc, counters)
  for (const pbn of host.pendingBlocks.keys()) marks.mark(pbn)

  // Exclude F0 (already free) and R0 (reserved allocator metadata) from U0 sweep.
  const { newlyFreed, liveByExtent, truncatableTails, emptyActiveExtents, blocksReclaimed } =
    sweepGcExtents(host.allocator, universe, marks, minTail)

  // Step 6 (§7.4): Persist `newlyFreed` into `freeIntervals` BEFORE exposing any of them to
  // allocation! `commitDurable({ pendingGcFree })` merges `newlyFreed` into live `freeIntervals`
  // ONLY AFTER the durable superblock barrier settles.
  host.allocator.updateExtentLiveCounts(liveByExtent)
  let extentsTruncated = 0
  for (const tail of truncatableTails) {
    if (host.allocator.shrinkExtentTail(tail.extentId, tail.newBlockCount) > 0) {
      extentsTruncated++
    }
  }

  if (blocksReclaimed > 0n || extentsTruncated > 0 || host.allocator.isDirty) {
    host.markDirty()
    await host.commitDurable({ pendingGcFree: newlyFreed })
  }

  // Physically truncate tails AFTER the metadata commit settled, verifying commit didn't grow them!
  for (const tail of truncatableTails) {
    const afterCommit =
      host.allocator.getExtent(tail.extentId)?.allocatedBlocks ?? tail.oldBlockCount
    if (afterCommit < tail.oldBlockCount) {
      await host.disk.truncateExtent(tail.extentId, afterCommit)
    }
  }

  // Step 7 (§7.4): Reclaim completely empty non-zero extents via exclusive `RECLAIMING` state!
  let extentsReclaimed = 0
  if (reclaimEmpty && emptyActiveExtents.length > 0) {
    extentsReclaimed = await reclaimEmptyExtentsList(host, emptyActiveExtents)
  }

  const durationMs = performance.now() - startedAt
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
  }
}

/**
 * Resume any extents left in `RECLAIMING` state after a crash/reopen (§7.4):
 * rotates fallback slot if needed, invokes idempotent `disk.reclaimExtent(extId)`, and removes
 * the extent record from the committed `EXTENT` tree.
 */
export async function resumeReclaimingExtents(host: DiskfsGcHost): Promise<number> {
  const reclaiming = Array.from(host.allocator.getReclaimingExtents())
  reclaiming.sort((a, b) => a - b)
  if (reclaiming.length === 0) return 0
  await host.rotateFallbackSlot()
  let completed = 0
  for (const extId of reclaiming) {
    await host.disk.reclaimExtent(extId)
    host.allocator.finishExtentReclaimed(extId)
    host.onExtentReclaimed(extId)
    completed++
  }
  if (completed > 0) {
    host.markDirty()
    await host.commitDurable()
  }
  return completed
}

async function reclaimEmptyExtentsList(
  host: DiskfsGcHost,
  extentIds: readonly number[],
): Promise<number> {
  const marked: number[] = []
  for (const extId of extentIds) {
    if (host.allocator.markExtentReclaiming(extId)) marked.push(extId)
  }
  if (marked.length === 0) return 0
  host.markDirty()
  await host.commitDurable()
  await host.rotateFallbackSlot()
  let reclaimed = 0
  for (const extId of marked) {
    await host.disk.reclaimExtent(extId)
    host.allocator.finishExtentReclaimed(extId)
    host.onExtentReclaimed(extId)
    reclaimed++
  }
  if (reclaimed > 0) {
    host.markDirty()
    await host.commitDurable()
  }
  return reclaimed
}

function sweepGcExtents(
  allocator: DiskfsAllocator,
  universe: ReturnType<DiskfsAllocator["snapshotForGc"]>,
  marks: PagedMarkSet,
  minTail: number,
): {
  readonly newlyFreed: FreeIntervalRecord[]
  readonly liveByExtent: Map<number, number>
  readonly truncatableTails: {
    readonly extentId: number
    readonly oldBlockCount: number
    readonly newBlockCount: number
  }[]
  readonly emptyActiveExtents: number[]
  readonly blocksReclaimed: bigint
} {
  const excluded = new PagedMarkSet()
  for (const iv of universe.freeIntervals) {
    for (let i = 0n; i < iv.blockCount; i++) excluded.mark(iv.startPbn + i)
  }
  for (const pbn of universe.reservedBlocks) excluded.mark(pbn)

  const newlyFreed: FreeIntervalRecord[] = []
  const liveByExtent = new Map<number, number>()
  const truncatableTails: {
    readonly extentId: number
    readonly oldBlockCount: number
    readonly newBlockCount: number
  }[] = []
  const emptyActiveExtents: number[] = []

  for (const ext of allocator.listExtents()) {
    if (ext.state !== EXTENT_STATE_ACTIVE || universe.reclaimingExtents.has(ext.extentId)) continue
    const stats = marks.extentStats(ext.extentId, ext.allocatedBlocks)
    liveByExtent.set(ext.extentId, stats.liveBlocks)

    if (ext.extentId > 0 && stats.liveBlocks === 0) {
      emptyActiveExtents.push(ext.extentId)
      marks.collectUnreachableIntervals(ext.extentId, ext.allocatedBlocks, excluded, newlyFreed)
      continue
    }

    let sweepLimit = ext.allocatedBlocks
    const desiredEnd = stats.highestLiveBlock + 1
    const tailBlocks = ext.allocatedBlocks - desiredEnd
    if (
      desiredEnd > 0 &&
      tailBlocks >= minTail &&
      !hasReservedInRange(universe.reservedBlocks, ext.extentId, desiredEnd, ext.allocatedBlocks)
    ) {
      truncatableTails.push({
        extentId: ext.extentId,
        oldBlockCount: ext.allocatedBlocks,
        newBlockCount: desiredEnd,
      })
      sweepLimit = desiredEnd
    }
    marks.collectUnreachableIntervals(ext.extentId, sweepLimit, excluded, newlyFreed)
  }

  let blocksReclaimed = 0n
  for (const iv of newlyFreed) blocksReclaimed += iv.blockCount
  for (const tail of truncatableTails) {
    blocksReclaimed += BigInt(tail.oldBlockCount - tail.newBlockCount)
  }
  return { newlyFreed, liveByExtent, truncatableTails, emptyActiveExtents, blocksReclaimed }
}

function appendInterval(
  out: FreeIntervalRecord[],
  extent: number,
  start: number,
  end: number,
): void {
  out.push({ startPbn: packPbn({ extent, block: start }), blockCount: BigInt(end - start) })
}

function hasReservedInRange(
  reservedBlocks: readonly bigint[],
  extentId: number,
  startBlock: number,
  endBlock: number,
): boolean {
  for (const pbn of reservedBlocks) {
    const pos = unpackPbn(pbn)
    if (pos.extent === extentId && pos.block >= startBlock && pos.block < endBlock) return true
  }
  return false
}

function isAllZeroBytes(buf: Uint8Array): boolean {
  for (let i = 0; i < buf.byteLength; i++) {
    if (buf[i] !== 0) return false
  }
  return true
}

function buildDisabledMetrics(
  counters: { metadataPages: number; dataVerified: number },
  markSetBytes: number,
  durationMs: number,
): GcMetrics {
  return {
    metadataPagesScanned: counters.metadataPages,
    dataBlocksVerified: counters.dataVerified,
    bytesScanned: (counters.metadataPages + counters.dataVerified) * BLOCK_SIZE,
    durationMs,
    blocksReclaimed: 0n,
    bytesReclaimed: 0n,
    extentsTruncated: 0,
    extentsReclaimed: 0,
    markSetBytes,
    reclamationDisabled: true,
  }
}
