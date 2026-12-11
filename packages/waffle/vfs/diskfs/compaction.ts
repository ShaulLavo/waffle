import { Errno, isVfsErrnoError } from "../errno.js"
import type { DiskfsAllocator } from "./allocator.js"
import type { CowBTree } from "./btree.js"
import { EXTENT_STATE_ACTIVE, decodeFileBlock, encodeFileBlock, verifyDataBlock } from "./codec.js"
import { BLOCKS_PER_EXTENT, unpackPbn, type PhysicalRef } from "./format.js"
import { runBoundedTracingGc, type DiskfsGcHost, type GcMetrics } from "./gc.js"
import type { DiskfsRoots } from "./root-record.js"

export interface CompactionOptions {
  /** Compact active non-zero extents with `liveBlocks / BLOCKS_PER_EXTENT <= maxFillRatio`. Default 0.5. */
  readonly maxFillRatio?: number
  /** Optional explicit extent IDs to evacuate. */
  readonly targetExtents?: readonly number[]
  /** Upper bound on data blocks relocated in one compaction pass. Default 4096. */
  readonly maxRelocatedBlocks?: number
}

export interface CompactionResult {
  readonly status: "compacted" | "noop" | "pressure"
  readonly targetExtents: readonly number[]
  readonly relocatedDataBlocks: number
  readonly relocatedMetadataNodes: number
  readonly gc?: GcMetrics
}

export interface DiskfsCompactionHost extends DiskfsGcHost {
  readonly roots: DiskfsRoots
  readonly withOpRollback: <T>(fn: () => Promise<T>) => Promise<T>
  readonly setExcludedAllocationExtents: (extents: ReadonlySet<number> | undefined) => void
  readonly allocateDataBlock: (bytes: Uint8Array) => Promise<PhysicalRef>
}

/**
 * Relocate live file data blocks and B+tree metadata nodes out of sparse extents into fresh
 * locality-grouped extents (Spec §7.4). Preserves all inode identities, content/metadata versions,
 * timestamps, and seals verbatim; reports `{ status: "pressure" }` on ENOSPC without losing any
 * live revision or mutating state.
 */
export async function compactSparseExtents(
  host: DiskfsCompactionHost,
  options: CompactionOptions = {},
): Promise<CompactionResult> {
  const maxFillRatio = options.maxFillRatio ?? 0.5
  const maxRelocated = Math.max(1, options.maxRelocatedBlocks ?? 4096)

  // First ensure per-extent live counts are fresh before selecting sparse candidates.
  const preGc = await runBoundedTracingGc(host, { reclaimEmptyExtents: true })
  if (preGc.reclamationDisabled) {
    return {
      status: "noop",
      targetExtents: [],
      relocatedDataBlocks: 0,
      relocatedMetadataNodes: 0,
      gc: preGc,
    }
  }

  const targets = selectCompactionTargets(host.allocator, maxFillRatio, options.targetExtents)
  if (targets.size === 0) {
    return {
      status: "noop",
      targetExtents: [],
      relocatedDataBlocks: 0,
      relocatedMetadataNodes: 0,
      gc: preGc,
    }
  }

  let relocatedDataBlocks = 0
  let relocatedMetadataNodes = 0
  let relocationCommitted = false
  host.setExcludedAllocationExtents(targets)
  try {
    const moved = await host.withOpRollback(async () => {
      const dataMoved = await relocateFileDataBlocks(host, targets, maxRelocated)
      const metaMoved = await relocateMetadataTrees(host.btree, host.roots, targets)
      return { dataMoved, metaMoved }
    })
    relocatedDataBlocks = moved.dataMoved
    relocatedMetadataNodes = moved.metaMoved
    if (relocatedDataBlocks > 0 || relocatedMetadataNodes > 0) {
      host.markDirty()
      await host.commitDurable()
      relocationCommitted = true
      // Rotate fallback slot so the older superblock drops its references to the evacuated extents!
      await host.rotateFallbackSlot()
    }
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ENOSPC) {
      return {
        status: "pressure",
        targetExtents: sortedExtents(targets),
        relocatedDataBlocks: relocationCommitted ? relocatedDataBlocks : 0,
        relocatedMetadataNodes: relocationCommitted ? relocatedMetadataNodes : 0,
      }
    }
    throw err
  } finally {
    host.setExcludedAllocationExtents(undefined)
  }

  const postGc = await runBoundedTracingGc(host, { reclaimEmptyExtents: true })
  return {
    status: "compacted",
    targetExtents: sortedExtents(targets),
    relocatedDataBlocks,
    relocatedMetadataNodes,
    gc: postGc,
  }
}

function sortedExtents(targets: ReadonlySet<number>): number[] {
  const ids = Array.from(targets)
  ids.sort((a, b) => a - b)
  return ids
}

function selectCompactionTargets(
  allocator: DiskfsAllocator,
  maxFillRatio: number,
  explicitTargets?: readonly number[],
): Set<number> {
  const targets = new Set<number>()
  if (explicitTargets) {
    for (const extId of explicitTargets) {
      const rec = allocator.getExtent(extId)
      if (rec && rec.state === EXTENT_STATE_ACTIVE && extId > 0) targets.add(extId)
    }
    return targets
  }
  for (const rec of allocator.listExtents()) {
    if (rec.extentId === 0 || rec.state !== EXTENT_STATE_ACTIVE) continue
    if (rec.liveBlocks <= 0) continue
    if (rec.liveBlocks / BLOCKS_PER_EXTENT <= maxFillRatio) {
      targets.add(rec.extentId)
    }
  }
  return targets
}

async function relocateFileDataBlocks(
  host: DiskfsCompactionHost,
  targets: ReadonlySet<number>,
  maxRelocated: number,
): Promise<number> {
  let relocated = 0
  let afterKey: Uint8Array | undefined
  while (relocated < maxRelocated) {
    const batch = await host.btree.scanPrefix(
      host.roots.fileBlocks,
      new Uint8Array(0),
      afterKey,
      128,
    )
    if (batch.length === 0) break
    for (const entry of batch) {
      if (relocated >= maxRelocated) break
      const fb = decodeFileBlock(entry.value)
      if (!targets.has(unpackPbn(fb.ref.pbn).extent)) continue
      const raw = await host.readRawBlock(fb.ref.pbn)
      verifyDataBlock(raw, fb.ref)
      const freshRef = await host.allocateDataBlock(raw)
      host.roots.fileBlocks = await host.btree.put(
        host.roots.fileBlocks,
        entry.key,
        encodeFileBlock({ ref: freshRef }),
      )
      relocated++
    }
    if (batch.length < 128) break
    afterKey = batch[batch.length - 1]!.key
  }
  return relocated
}

async function relocateMetadataTrees(
  btree: CowBTree,
  roots: DiskfsRoots,
  targets: ReadonlySet<number>,
): Promise<number> {
  const keys: (keyof DiskfsRoots)[] = [
    "inodes",
    "openOrphans",
    "dirEntries",
    "fileBlocks",
    "reverseLinks",
    "receipts",
    "stages",
    "retiringTrees",
  ]
  let total = 0
  for (const k of keys) {
    const res = await btree.rewriteNodesInExtents(roots[k], targets)
    roots[k] = res.root
    total += res.relocatedNodes
  }
  return total
}
