import { Errno, VfsErrnoError } from "../errno.js";
import { CowBTree, computeBulkLoadPageCount, type BTreeEntry } from "./btree.js";
import {
  EXTENT_GROUP_DATA,
  EXTENT_GROUP_METADATA,
  EXTENT_STATE_ACTIVE,
  EXTENT_STATE_RECLAIMING,
  decodeExtentState,
  decodeFreeIntervalCount,
  encodeExtentState,
  encodeFreeIntervalCount,
  type ExtentLocalityGroup,
  type ExtentStateRecord,
  type FreeIntervalRecord,
} from "./codec.js";
import {
  BLOCKS_PER_EXTENT,
  NULL_PHYSICAL_REF,
  packPbn,
  unpackPbn,
  type PhysicalRef,
} from "./format.js";
import { KeyTag, decodeU64Key, encodeU64Key } from "./keys.js";

const BLOCKS_PER_EXTENT_BIG = BigInt(BLOCKS_PER_EXTENT);

export interface AllocatorSnapshot {
  readonly freeIntervals: readonly FreeIntervalRecord[];
  readonly reservedBlocks: readonly bigint[];
  readonly extents: ReadonlyMap<number, ExtentStateRecord>;
  readonly extentCursors: ReadonlyMap<number, number>;
  readonly allocatedBlocks: bigint;
  readonly highWaterMark: bigint;
  readonly nextExtentId: number;
  readonly activeMetaExtent: number;
  readonly activeDataExtent: number;
}

export interface GcUniverseSnapshot {
  readonly highWaterMark: bigint;
  readonly freeIntervals: readonly FreeIntervalRecord[];
  readonly reservedBlocks: readonly bigint[];
  readonly reclaimingExtents: ReadonlySet<number>;
}

export interface AllocateBlockOptions {
  readonly group: ExtentLocalityGroup;
  readonly excludeExtents?: ReadonlySet<number>;
}

export interface CommitSerializationOptions {
  readonly btree: CowBTree;
  readonly existingExtentsRoot: PhysicalRef;
  readonly existingFreeRoot: PhysicalRef;
  readonly excludeExtents: ReadonlySet<number> | undefined;
  readonly maxBlocks: bigint;
  readonly pendingGcFree: readonly FreeIntervalRecord[] | undefined;
  readonly ensureExtentProvisioned: (extentId: number, group: ExtentLocalityGroup) => Promise<void>;
}

export interface CommitSerializationResult {
  readonly extents: PhysicalRef;
  readonly freeIntervals: PhysicalRef;
  readonly reservedIntervals: PhysicalRef;
  readonly rootPbn: bigint;
}

/**
 * Coalesced per-extent free-interval allocator with:
 * - Exact pre-computed bulk-loaded commit serialization from an isolated reserve pool `R`
 *   breaking free-tree self-recursion with zero scratch leakage and zero post-plan bumping (§7.4)
 * - Strict physical `maxBlocks` cap on total extent lengths (`sum(extentCursors) <= maxBlocks`)
 * - Separate metadata vs data locality-group extent placement (falling back seamlessly on small caps)
 * - Exclusive `RECLAIMING` extent gating so reclaiming/truncating extents never admit allocations
 */
export class DiskfsAllocator {
  private freeIntervals: FreeIntervalRecord[] = [];
  private reservedBlocks: bigint[] = [];
  private readonly extents = new Map<number, ExtentStateRecord>();
  private readonly extentCursors = new Map<number, number>();
  private allocatedBlocks = 0n;
  private highWaterMark = 0n;
  private nextExtentId = 0;
  private activeMetaExtent = 0;
  private activeDataExtent = -1;
  private serializingMetadata = false;
  private commitScratchBlocks: bigint[] = [];
  private dirtyTrees = false;

  get currentAllocatedBlocks(): bigint {
    return this.allocatedBlocks;
  }

  get currentHighWaterMark(): bigint {
    return this.highWaterMark;
  }

  get freeBlockCount(): bigint {
    let total = 0n;
    for (const iv of this.freeIntervals) total += iv.blockCount;
    return total;
  }

  get reservedMetadataCount(): number {
    return this.reservedBlocks.length;
  }

  /** Net non-free, non-reserved blocks (live + pending + commit scratch). */
  get liveAllocatedBlocks(): bigint {
    const free = this.freeBlockCount;
    const reserved = BigInt(this.reservedBlocks.length);
    const available = free + reserved;
    return this.allocatedBlocks > available ? this.allocatedBlocks - available : 0n;
  }

  get isDirty(): boolean {
    return this.dirtyTrees;
  }

  getExtent(extentId: number): ExtentStateRecord | undefined {
    const rec = this.extents.get(extentId);
    if (!rec) return undefined;
    const cursor = this.extentCursors.get(extentId) ?? rec.allocatedBlocks;
    return { ...rec, allocatedBlocks: cursor };
  }

  listExtents(): ExtentStateRecord[] {
    const out: ExtentStateRecord[] = [];
    for (const rec of this.extents.values()) {
      const cursor = this.extentCursors.get(rec.extentId) ?? rec.allocatedBlocks;
      out.push({ ...rec, allocatedBlocks: cursor });
    }
    out.sort((a, b) => a.extentId - b.extentId);
    return out;
  }

  getReclaimingExtents(): Set<number> {
    const out = new Set<number>();
    for (const ext of this.extents.values()) {
      if (ext.state === EXTENT_STATE_RECLAIMING) out.add(ext.extentId);
    }
    return out;
  }

  listFreeIntervals(): readonly FreeIntervalRecord[] {
    return this.freeIntervals.slice();
  }

  listReservedBlocks(): readonly bigint[] {
    return this.reservedBlocks.slice();
  }

  /** Initialize allocator state strictly from the saved `EXTENT`, `FREE`, and `RESERVED` trees. */
  async loadFromTrees(
    btree: CowBTree,
    extentsRoot: PhysicalRef,
    freeRoot: PhysicalRef,
    reservedRoot: PhysicalRef,
    allocatedBlocks: bigint,
    highWaterMark: bigint,
  ): Promise<void> {
    this.freeIntervals = [];
    this.reservedBlocks = [];
    this.extents.clear();
    this.extentCursors.clear();
    this.allocatedBlocks = 0n;
    this.highWaterMark = highWaterMark;
    this.nextExtentId = 0;
    this.activeMetaExtent = 0;
    this.activeDataExtent = -1;
    this.serializingMetadata = false;
    this.commitScratchBlocks = [];
    this.dirtyTrees = false;

    for (const entry of await btree.scanAll(extentsRoot)) {
      const rec = decodeExtentState(entry.value);
      this.extents.set(rec.extentId, rec);
      this.extentCursors.set(rec.extentId, rec.allocatedBlocks);
      this.allocatedBlocks += BigInt(rec.allocatedBlocks);
      if (rec.extentId >= this.nextExtentId) this.nextExtentId = rec.extentId + 1;
      if (rec.state === EXTENT_STATE_ACTIVE) {
        if (rec.localityGroup === EXTENT_GROUP_DATA) this.activeDataExtent = rec.extentId;
        else this.activeMetaExtent = rec.extentId;
      }
    }

    if (this.extents.size === 0) {
      this.allocatedBlocks = allocatedBlocks;
    } else {
      this.recomputeHighWaterMark();
    }

    for (const entry of await btree.scanAll(freeRoot)) {
      const startPbn = decodeU64Key(entry.key);
      const blockCount = decodeFreeIntervalCount(entry.value);
      this.insertFreeInterval(this.freeIntervals, startPbn, blockCount);
    }

    for (const entry of await btree.scanAll(reservedRoot)) {
      const startPbn = decodeU64Key(entry.key);
      const blockCount = decodeFreeIntervalCount(entry.value);
      for (let i = 0n; i < blockCount; i++) {
        this.reservedBlocks.push(startPbn + i);
      }
    }
    this.dirtyTrees = false;
  }

  captureSnapshot(): AllocatorSnapshot {
    return {
      freeIntervals: this.freeIntervals.map((iv) => ({ ...iv })),
      reservedBlocks: this.reservedBlocks.slice(),
      extents: new Map(Array.from(this.extents.entries(), ([k, v]) => [k, { ...v }])),
      extentCursors: new Map(this.extentCursors),
      allocatedBlocks: this.allocatedBlocks,
      highWaterMark: this.highWaterMark,
      nextExtentId: this.nextExtentId,
      activeMetaExtent: this.activeMetaExtent,
      activeDataExtent: this.activeDataExtent,
    };
  }

  restoreSnapshot(
    snap: AllocatorSnapshot,
    options: {
      readonly preserveHighWater: boolean;
      readonly minAllocatedBlocks: bigint;
      readonly minHighWaterMark: bigint;
      readonly pinnedPbns?: Iterable<bigint>;
    },
  ): void {
    const prevCursors = new Map(this.extentCursors);
    const prevExtents = new Map(this.extents);
    const prevNextExtent = this.nextExtentId;
    this.freeIntervals = snap.freeIntervals.map((iv) => ({ ...iv }));
    this.reservedBlocks = snap.reservedBlocks.slice();
    this.extents.clear();
    for (const [k, v] of snap.extents) this.extents.set(k, { ...v });
    this.extentCursors.clear();
    for (const [k, v] of snap.extentCursors) this.extentCursors.set(k, v);

    const preserveCursors =
      options.preserveHighWater || options.minHighWaterMark > snap.highWaterMark;
    if (!options.preserveHighWater) {
      this.activeMetaExtent = snap.activeMetaExtent;
      this.activeDataExtent = snap.activeDataExtent;
    }
    this.nextExtentId = preserveCursors
      ? Math.max(snap.nextExtentId, prevNextExtent)
      : snap.nextExtentId;
    if (preserveCursors) {
      this.mergeExtentCursors(prevCursors, prevExtents);
    }
    this.recomputePhysicalTotals(
      options.preserveHighWater ? 0n : options.minAllocatedBlocks,
      options.preserveHighWater ? 0n : options.minHighWaterMark,
    );
    if (options.pinnedPbns) {
      this.excludePinnedPbns(options.pinnedPbns);
    }
    this.serializingMetadata = false;
    this.commitScratchBlocks = [];
    // The snapshot may predate tree changes the working epoch still needs (an op rollback
    // inside a dirty epoch), and restoring may move cursors or exclude pinned blocks: the next
    // commit always reserializes the allocator trees.
    this.dirtyTrees = true;
  }

  private mergeExtentCursors(
    prevCursors: ReadonlyMap<number, number>,
    prevExtents: ReadonlyMap<number, ExtentStateRecord>,
  ): void {
    for (const [extId, prevCur] of prevCursors) {
      const cur = this.extentCursors.get(extId) ?? 0;
      if (prevCur > cur) {
        this.extentCursors.set(extId, prevCur);
        const existing = this.extents.get(extId) ?? prevExtents.get(extId);
        if (existing) {
          this.extents.set(extId, { ...existing, allocatedBlocks: prevCur });
        }
      }
    }
  }

  private excludePinnedPbns(pinnedPbns: Iterable<bigint>): void {
    const pinnedSet = new Set<bigint>(pinnedPbns);
    if (pinnedSet.size === 0) return;
    for (const pbn of pinnedSet) this.subtractFreeRange(pbn, pbn + 1n);
    this.reservedBlocks = this.reservedBlocks.filter((p) => !pinnedSet.has(p));
  }

  snapshotForGc(): GcUniverseSnapshot {
    return {
      highWaterMark: this.highWaterMark,
      freeIntervals: this.freeIntervals.map((iv) => ({ ...iv })),
      reservedBlocks: this.reservedBlocks.slice(),
      reclaimingExtents: this.getReclaimingExtents(),
    };
  }

  /**
   * Allocate one physical 4 KiB block obeying:
   * 1. In `serializingMetadata` mode: pops strictly from pre-sized `commitScratchBlocks` (zero
   *    bumping, zero free-tree access, zero re-dirtying).
   * 2. Otherwise: enforces `liveAllocatedBlocks < limitBlocks` (preserving crash-recovery headroom)
   *    AND strict physical cap `allocatedBlocks < maxBlocks` (never growing extents past `maxBlocks`).
   */
  async allocatePbn(
    opts: AllocateBlockOptions,
    limitBlocks: bigint,
    maxBlocks: bigint,
    ensureExtentProvisioned: (extentId: number, group: ExtentLocalityGroup) => Promise<void>,
  ): Promise<bigint> {
    if (this.serializingMetadata) {
      const scratch = this.popCommitScratch(opts.excludeExtents);
      if (scratch !== undefined) return scratch;
      throw new VfsErrnoError(Errno.ENOSPC, "Allocator commit scratch pool exhausted");
    }

    if (this.liveAllocatedBlocks >= limitBlocks) {
      throw new VfsErrnoError(Errno.ENOSPC, "Diskfs storage growth limit reached");
    }

    // 1. Prefer a free interval in an active extent matching the requested locality group.
    const sameGroup = this.popFreeBlock(opts.group, opts.excludeExtents, true);
    if (sameGroup !== undefined) {
      this.dirtyTrees = true;
      return sameGroup;
    }

    // 2. When volume cap permits separate locality extents (>= 2 extents) AND physical extent
    //    length has room below `maxBlocks`, prefer keeping metadata and data in separate extents.
    const separateGroups = maxBlocks >= BLOCKS_PER_EXTENT_BIG * 2n;
    if (separateGroups && this.allocatedBlocks < maxBlocks) {
      const bumped = await this.tryBumpInGroup(
        opts.group,
        opts.excludeExtents,
        maxBlocks,
        ensureExtentProvisioned,
      );
      if (bumped !== undefined) return bumped;
    }

    // 3. Reuse any non-reclaiming, non-excluded free interval across any group (zero physical growth!).
    const anyFree = this.popFreeBlock(opts.group, opts.excludeExtents, false);
    if (anyFree !== undefined) {
      this.dirtyTrees = true;
      return anyFree;
    }

    // 4. Fall back to monotonic bump strictly within `maxBlocks`!
    return this.allocateByBump(
      opts.group,
      opts.excludeExtents,
      maxBlocks,
      separateGroups,
      ensureExtentProvisioned,
    );
  }

  /**
   * Prepare and bulk-serialize allocator trees (`extents`, `freeIntervals`, `reservedIntervals`)
   * plus allocate the exact `rootPbn` from an isolated `commitScratchBlocks` slice of `R`:
   * - Computes exact bulk-load page counts deterministically BEFORE entering serialization.
   * - Tops up `R` (respecting `excludeExtents`, never touching `pendingGcFree`!) BEFORE finalizing
   *   `extEntries`, so zero bumps occur during serialization and saved extent cursors match 100%.
   * - Consumes 100% of `commitScratchBlocks` (zero leaked scratch blocks!).
   */
  async prepareAndSerializeCommit(
    opts: CommitSerializationOptions,
  ): Promise<CommitSerializationResult> {
    const hasGcFree = Boolean(opts.pendingGcFree && opts.pendingGcFree.length > 0);
    let rewriteAll =
      this.dirtyTrees || opts.existingExtentsRoot.pbn === NULL_PHYSICAL_REF.pbn || hasGcFree;

    // 1. Ensure `reservedBlocks` holds enough usable blocks for this commit. Only replenish when
    //    we actually need more blocks (or on a GC commit to maintain a live reserve R > 0); when
    //    replenishing, top up by a batch margin (+12) so subsequent metadata-only commits reuse R
    //    directly (2 blocks/commit: RootRecord + reservedIntervals) without re-dirtying extents/free!
    let plan = this.computeCommitPlan(rewriteAll, opts.excludeExtents, opts.pendingGcFree);
    const minReserveAfter = hasGcFree ? 4 : 0;
    const batchMargin = this.freeBlockCount > 0n ? 12 : minReserveAfter;
    for (let pass = 0; pass < 4; pass++) {
      if (plan.exact && plan.usableReserved >= plan.totalNeed + minReserveAfter) break;
      const neededBase = Math.max(plan.totalNeed, plan.exact ? 0 : plan.usableReserved + 1);
      const target = neededBase + Math.max(plan.exact ? 0 : 1, batchMargin);
      const added = await this.replenishMetadataReserve(
        target,
        opts.maxBlocks,
        opts.excludeExtents,
        opts.ensureExtentProvisioned,
      );
      if (added > 0) rewriteAll = true;
      plan = this.computeCommitPlan(rewriteAll, opts.excludeExtents, opts.pendingGcFree);
      if (plan.exact && plan.usableReserved >= plan.totalNeed + minReserveAfter) break;
      if (added === 0) break;
    }

    if (!plan.exact || plan.usableReserved < plan.totalNeed) {
      throw new VfsErrnoError(
        Errno.ENOSPC,
        "Insufficient reserved space for exact allocator commit",
      );
    }

    // 2. Pop EXACTLY `plan.totalNeed` blocks from `reservedBlocks` into `commitScratchBlocks`.
    this.beginExactSerialization(plan.totalNeed, opts.excludeExtents);
    try {
      const extents = rewriteAll
        ? await opts.btree.bulkLoadSorted(plan.extEntries)
        : opts.existingExtentsRoot;
      const freeIntervals = rewriteAll
        ? await opts.btree.bulkLoadSorted(plan.freeEntries)
        : opts.existingFreeRoot;
      const reservedIntervals = await opts.btree.bulkLoadSorted(plan.resEntries);
      const rootPbn = this.popCommitScratch(opts.excludeExtents);
      if (rootPbn === undefined) {
        throw new VfsErrnoError(Errno.ENOSPC, "Missing commit scratch block for RootRecord");
      }
      if (this.commitScratchBlocks.length !== 0) {
        throw new VfsErrnoError(
          Errno.EIO,
          `Allocator commit scratch mismatch: ${this.commitScratchBlocks.length} unconsumed blocks`,
        );
      }
      this.dirtyTrees = false;
      return { extents, freeIntervals, reservedIntervals, rootPbn };
    } finally {
      this.endMetadataSerialization();
    }
  }

  /**
   * Merge `pendingGcFree` into live `freeIntervals` ONLY AFTER the durable GC commit barrier
   * has succeeded (Spec §7.4 steps 3 & 6). Does NOT set `dirtyTrees` because those exact intervals
   * are already persisted in the just-committed `freeIntervals` tree.
   */
  applyCommittedGcFree(intervals: readonly FreeIntervalRecord[]): void {
    for (const iv of intervals) {
      if (iv.blockCount <= 0n) continue;
      this.insertFreeInterval(this.freeIntervals, iv.startPbn, iv.blockCount);
    }
  }

  /** Record newly provisioned extent metadata in the in-memory extent table. */
  registerExtent(extentId: number, localityGroup: ExtentLocalityGroup): void {
    if (this.extents.has(extentId)) return;
    this.extents.set(extentId, {
      extentId,
      allocatedBlocks: this.extentCursors.get(extentId) ?? 0,
      liveBlocks: 0,
      state: EXTENT_STATE_ACTIVE,
      localityGroup,
    });
    if (extentId >= this.nextExtentId) this.nextExtentId = extentId + 1;
    if (localityGroup === EXTENT_GROUP_DATA && this.activeDataExtent < 0) {
      this.activeDataExtent = extentId;
    }
    this.dirtyTrees = true;
  }

  /** Update per-extent live block counts discovered by tracing GC. */
  updateExtentLiveCounts(liveByExtent: ReadonlyMap<number, number>): void {
    for (const [extId, rec] of this.extents) {
      const live = liveByExtent.get(extId) ?? 0;
      const alloc = this.extentCursors.get(extId) ?? rec.allocatedBlocks;
      if (rec.liveBlocks !== live || rec.allocatedBlocks !== alloc) {
        this.extents.set(extId, { ...rec, allocatedBlocks: alloc, liveBlocks: live });
        this.dirtyTrees = true;
      }
    }
  }

  /** Shrink an extent's allocated tail cursor and strip any free intervals inside the truncated tail. */
  shrinkExtentTail(extentId: number, newBlockCount: number): number {
    const rec = this.extents.get(extentId);
    if (!rec || rec.state !== EXTENT_STATE_ACTIVE) return 0;
    const oldCount = this.extentCursors.get(extentId) ?? rec.allocatedBlocks;
    if (newBlockCount >= oldCount || newBlockCount < 0) return 0;
    const removed = oldCount - newBlockCount;
    const tailStart = packPbn({ extent: extentId, block: newBlockCount });
    const tailEnd = packPbn({ extent: extentId, block: oldCount - 1 }) + 1n;
    this.subtractFreeRange(tailStart, tailEnd);
    this.extentCursors.set(extentId, newBlockCount);
    this.extents.set(extentId, { ...rec, allocatedBlocks: newBlockCount });
    const removedBig = BigInt(removed);
    this.allocatedBlocks =
      this.allocatedBlocks > removedBig ? this.allocatedBlocks - removedBig : 0n;
    this.recomputeHighWaterMark();
    this.dirtyTrees = true;
    return removed;
  }

  /** Transition an empty active extent into `RECLAIMING`, stripping its free/reserved entries. */
  markExtentReclaiming(extentId: number): boolean {
    const rec = this.extents.get(extentId);
    if (!rec || extentId === 0) return false;
    if (rec.state === EXTENT_STATE_RECLAIMING) return true;
    const extStart = packPbn({ extent: extentId, block: 0 });
    const extEnd = extStart + BLOCKS_PER_EXTENT_BIG;
    this.subtractFreeRange(extStart, extEnd);
    this.reservedBlocks = this.reservedBlocks.filter((pbn) => unpackPbn(pbn).extent !== extentId);
    const cursor = this.extentCursors.get(extentId) ?? rec.allocatedBlocks;
    this.extents.set(extentId, {
      ...rec,
      allocatedBlocks: cursor,
      liveBlocks: 0,
      state: EXTENT_STATE_RECLAIMING,
    });
    if (this.activeMetaExtent === extentId) this.activeMetaExtent = 0;
    if (this.activeDataExtent === extentId) this.activeDataExtent = -1;
    this.dirtyTrees = true;
    return true;
  }

  /** Remove a `RECLAIMING` extent record after `disk.reclaimExtent(extentId)` has settled. */
  finishExtentReclaimed(extentId: number): void {
    const rec = this.extents.get(extentId);
    if (!rec) return;
    const cursor = BigInt(this.extentCursors.get(extentId) ?? rec.allocatedBlocks);
    this.extents.delete(extentId);
    this.extentCursors.delete(extentId);
    this.allocatedBlocks = this.allocatedBlocks > cursor ? this.allocatedBlocks - cursor : 0n;
    this.recomputeHighWaterMark();
    this.dirtyTrees = true;
  }

  private computeCommitPlan(
    rewriteAll: boolean,
    excludeExtents: ReadonlySet<number> | undefined,
    pendingGcFree: readonly FreeIntervalRecord[] | undefined,
  ): {
    readonly exact: boolean;
    readonly extEntries: BTreeEntry[];
    readonly freeEntries: BTreeEntry[];
    readonly resEntries: BTreeEntry[];
    readonly totalNeed: number;
    readonly usableReserved: number;
  } {
    const extEntries = rewriteAll ? this.buildExtentEntries() : [];
    const freeEntries = rewriteAll ? this.buildFreeEntries(pendingGcFree) : [];
    const extPages = computeBulkLoadPageCount(extEntries);
    const freePages = computeBulkLoadPageCount(freeEntries);
    const usableReserved = this.countUsableReserved(excludeExtents);

    let resPages = 0;
    let resEntries: BTreeEntry[] = [];
    let exact = false;
    for (let iter = 0; iter < 6; iter++) {
      const need = extPages + freePages + resPages + 1;
      const remaining = this.simulateRemainingReserved(need, excludeExtents);
      resEntries = buildReservedEntries(remaining);
      const nextResPages = computeBulkLoadPageCount(resEntries);
      if (nextResPages === resPages) {
        exact = true;
        break;
      }
      resPages = nextResPages;
    }
    return {
      exact,
      extEntries,
      freeEntries,
      resEntries,
      totalNeed: extPages + freePages + resPages + 1,
      usableReserved,
    };
  }

  private buildExtentEntries(): BTreeEntry[] {
    return this.listExtents().map((rec) => ({
      key: encodeU64Key(KeyTag.EXTENT, BigInt(rec.extentId)),
      value: encodeExtentState(rec),
    }));
  }

  private buildFreeEntries(pendingGcFree: readonly FreeIntervalRecord[] | undefined): BTreeEntry[] {
    const merged = this.freeIntervals.map((iv) => ({ ...iv }));
    if (pendingGcFree) {
      for (const iv of pendingGcFree) {
        if (iv.blockCount > 0n) this.insertFreeInterval(merged, iv.startPbn, iv.blockCount);
      }
    }
    return merged.map((iv) => ({
      key: encodeU64Key(KeyTag.FREE_INTERVAL, iv.startPbn),
      value: encodeFreeIntervalCount(iv.blockCount),
    }));
  }

  private countUsableReserved(excludeExtents: ReadonlySet<number> | undefined): number {
    let count = 0;
    for (const pbn of this.reservedBlocks) {
      if (this.isUsableReserved(pbn, excludeExtents)) count++;
    }
    return count;
  }

  private isUsableReserved(pbn: bigint, excludeExtents: ReadonlySet<number> | undefined): boolean {
    const ext = unpackPbn(pbn).extent;
    if (excludeExtents?.has(ext)) return false;
    return this.extents.get(ext)?.state !== EXTENT_STATE_RECLAIMING;
  }

  private simulateRemainingReserved(
    popCount: number,
    excludeExtents: ReadonlySet<number> | undefined,
  ): bigint[] {
    const remaining: bigint[] = [];
    let taken = 0;
    for (const pbn of this.reservedBlocks) {
      if (taken < popCount && this.isUsableReserved(pbn, excludeExtents)) {
        taken++;
        continue;
      }
      remaining.push(pbn);
    }
    return remaining;
  }

  private beginExactSerialization(
    scratchCount: number,
    excludeExtents: ReadonlySet<number> | undefined,
  ): void {
    this.serializingMetadata = true;
    this.commitScratchBlocks = [];
    const remaining: bigint[] = [];
    for (const pbn of this.reservedBlocks) {
      if (
        this.commitScratchBlocks.length < scratchCount &&
        this.isUsableReserved(pbn, excludeExtents)
      ) {
        this.commitScratchBlocks.push(pbn);
      } else {
        remaining.push(pbn);
      }
    }
    this.reservedBlocks = remaining;
  }

  private endMetadataSerialization(): void {
    // Return any unconsumed scratch blocks (only possible on exception before rollback) — NEVER leak!
    if (this.commitScratchBlocks.length > 0) {
      this.reservedBlocks.push(...this.commitScratchBlocks);
      this.commitScratchBlocks = [];
    }
    this.serializingMetadata = false;
  }

  private async replenishMetadataReserve(
    targetUsableCount: number,
    maxBlocks: bigint,
    excludeExtents: ReadonlySet<number> | undefined,
    ensureExtentProvisioned: (extentId: number, group: ExtentLocalityGroup) => Promise<void>,
  ): Promise<number> {
    if (this.serializingMetadata) return 0;
    let added = 0;
    while (this.countUsableReserved(excludeExtents) < targetUsableCount) {
      if (this.liveAllocatedBlocks >= maxBlocks) break;
      try {
        const pbn = await this.allocatePbn(
          { group: EXTENT_GROUP_METADATA, excludeExtents },
          maxBlocks,
          maxBlocks,
          ensureExtentProvisioned,
        );
        this.reservedBlocks.push(pbn);
        this.dirtyTrees = true;
        added++;
      } catch (err) {
        if (err instanceof VfsErrnoError && err.errno === Errno.ENOSPC) break;
        throw err;
      }
    }
    return added;
  }

  private popCommitScratch(excludeExtents?: ReadonlySet<number>): bigint | undefined {
    for (let i = this.commitScratchBlocks.length - 1; i >= 0; i--) {
      const pbn = this.commitScratchBlocks[i]!;
      if (!this.isUsableReserved(pbn, excludeExtents)) continue;
      this.commitScratchBlocks.splice(i, 1);
      return pbn;
    }
    return undefined;
  }

  private popFreeBlock(
    preferredGroup: ExtentLocalityGroup,
    excludeExtents: ReadonlySet<number> | undefined,
    requireSameGroup: boolean,
  ): bigint | undefined {
    for (let i = 0; i < this.freeIntervals.length; i++) {
      const iv = this.freeIntervals[i]!;
      const extId = unpackPbn(iv.startPbn).extent;
      if (excludeExtents?.has(extId)) continue;
      const extRec = this.extents.get(extId);
      if (extRec?.state === EXTENT_STATE_RECLAIMING) continue;
      const extGroup = extRec?.localityGroup ?? EXTENT_GROUP_METADATA;
      if (requireSameGroup && extGroup !== preferredGroup) continue;
      const pbn = iv.startPbn;
      if (iv.blockCount === 1n) {
        this.freeIntervals.splice(i, 1);
      } else {
        this.freeIntervals[i] = { startPbn: pbn + 1n, blockCount: iv.blockCount - 1n };
      }
      return pbn;
    }
    return undefined;
  }

  private async tryBumpInGroup(
    group: ExtentLocalityGroup,
    excludeExtents: ReadonlySet<number> | undefined,
    maxBlocks: bigint,
    ensureExtentProvisioned: (extentId: number, group: ExtentLocalityGroup) => Promise<void>,
  ): Promise<bigint | undefined> {
    if (this.allocatedBlocks >= maxBlocks) return undefined;
    const targetExt = this.pickActiveExtentForGroup(group, excludeExtents, true);
    if (targetExt < 0) return undefined;
    return this.bumpInExtent(targetExt, group, ensureExtentProvisioned);
  }

  private async allocateByBump(
    group: ExtentLocalityGroup,
    excludeExtents: ReadonlySet<number> | undefined,
    maxBlocks: bigint,
    separateGroups: boolean,
    ensureExtentProvisioned: (extentId: number, group: ExtentLocalityGroup) => Promise<void>,
  ): Promise<bigint> {
    if (this.allocatedBlocks >= maxBlocks) {
      throw new VfsErrnoError(Errno.ENOSPC, "Diskfs physical storage capacity reached");
    }
    const targetExt = this.pickActiveExtentForGroup(group, excludeExtents, separateGroups);
    return this.bumpInExtent(targetExt, group, ensureExtentProvisioned);
  }

  private pickActiveExtentForGroup(
    group: ExtentLocalityGroup,
    excludeExtents: ReadonlySet<number> | undefined,
    separateGroups: boolean,
  ): number {
    const preferred =
      group === EXTENT_GROUP_DATA && separateGroups ? this.activeDataExtent : this.activeMetaExtent;
    if (preferred >= 0 && this.canBumpExtent(preferred, excludeExtents)) return preferred;
    for (const rec of this.listExtents()) {
      if (rec.state !== EXTENT_STATE_ACTIVE) continue;
      if (excludeExtents?.has(rec.extentId)) continue;
      if (separateGroups && (rec.localityGroup ?? EXTENT_GROUP_METADATA) !== group) continue;
      if (this.canBumpExtent(rec.extentId, excludeExtents)) return rec.extentId;
    }
    let next = this.nextExtentId;
    while (excludeExtents?.has(next) || this.extents.has(next)) next++;
    return next;
  }

  private canBumpExtent(extentId: number, excludeExtents?: ReadonlySet<number>): boolean {
    if (excludeExtents?.has(extentId)) return false;
    const rec = this.extents.get(extentId);
    if (rec && rec.state !== EXTENT_STATE_ACTIVE) return false;
    const cursor = this.extentCursors.get(extentId) ?? 0;
    return cursor < BLOCKS_PER_EXTENT;
  }

  private async bumpInExtent(
    extentId: number,
    group: ExtentLocalityGroup,
    ensureExtentProvisioned: (extentId: number, group: ExtentLocalityGroup) => Promise<void>,
  ): Promise<bigint> {
    await ensureExtentProvisioned(extentId, group);
    this.registerExtent(extentId, group);
    const cursor = this.extentCursors.get(extentId) ?? 0;
    const pbn = packPbn({ extent: extentId, block: cursor });
    this.extentCursors.set(extentId, cursor + 1);
    const rec = this.extents.get(extentId)!;
    this.extents.set(extentId, { ...rec, allocatedBlocks: cursor + 1 });
    this.allocatedBlocks++;
    if (pbn + 1n > this.highWaterMark) this.highWaterMark = pbn + 1n;
    if (extentId >= this.nextExtentId) this.nextExtentId = extentId + 1;
    if (group === EXTENT_GROUP_DATA) this.activeDataExtent = extentId;
    else this.activeMetaExtent = extentId;
    this.dirtyTrees = true;
    return pbn;
  }

  private insertFreeInterval(
    target: FreeIntervalRecord[],
    startPbn: bigint,
    blockCount: bigint,
  ): void {
    if (blockCount <= 0n) return;
    const extId = unpackPbn(startPbn).extent;
    let newStart = startPbn;
    let newEnd = startPbn + blockCount;
    let idx = 0;
    while (idx < target.length && target[idx]!.startPbn + target[idx]!.blockCount < newStart) {
      idx++;
    }
    while (idx < target.length) {
      const cur = target[idx]!;
      const curExt = unpackPbn(cur.startPbn).extent;
      const curEnd = cur.startPbn + cur.blockCount;
      if (cur.startPbn > newEnd) break;
      if (curExt !== extId && curEnd === newStart) {
        idx++;
        continue;
      }
      if (curExt !== extId && cur.startPbn === newEnd) break;
      if (cur.startPbn < newStart) newStart = cur.startPbn;
      if (curEnd > newEnd) newEnd = curEnd;
      target.splice(idx, 1);
    }
    target.splice(idx, 0, { startPbn: newStart, blockCount: newEnd - newStart });
  }

  private subtractFreeRange(rangeStart: bigint, rangeEnd: bigint): void {
    const next: FreeIntervalRecord[] = [];
    for (const iv of this.freeIntervals) {
      const ivEnd = iv.startPbn + iv.blockCount;
      if (ivEnd <= rangeStart || iv.startPbn >= rangeEnd) {
        next.push(iv);
        continue;
      }
      if (iv.startPbn < rangeStart) {
        next.push({ startPbn: iv.startPbn, blockCount: rangeStart - iv.startPbn });
      }
      if (ivEnd > rangeEnd) {
        next.push({ startPbn: rangeEnd, blockCount: ivEnd - rangeEnd });
      }
    }
    this.freeIntervals = next;
  }

  private recomputePhysicalTotals(minAllocated: bigint, minHwm: bigint): void {
    let total = 0n;
    let maxPbn = 0n;
    for (const [extId, count] of this.extentCursors) {
      total += BigInt(count);
      if (count <= 0) continue;
      const end = packPbn({ extent: extId, block: count - 1 }) + 1n;
      if (end > maxPbn) maxPbn = end;
    }
    this.allocatedBlocks = total > minAllocated ? total : minAllocated;
    this.highWaterMark = maxPbn > minHwm ? maxPbn : minHwm;
  }

  private recomputeHighWaterMark(): void {
    let maxPbn = 0n;
    for (const [extId, count] of this.extentCursors) {
      if (count <= 0) continue;
      const end = packPbn({ extent: extId, block: count - 1 }) + 1n;
      if (end > maxPbn) maxPbn = end;
    }
    this.highWaterMark = maxPbn;
  }
}

function compareBigint(a: bigint, b: bigint): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function coalescePbnsToIntervals(pbns: readonly bigint[]): FreeIntervalRecord[] {
  if (pbns.length === 0) return [];
  const sorted = pbns.toSorted(compareBigint);
  const out: FreeIntervalRecord[] = [];
  let start = sorted[0]!;
  let count = 1n;
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    if (cur === start + count - 1n) continue;
    const sameExt = unpackPbn(cur).extent === unpackPbn(start).extent;
    if (sameExt && cur === start + count) {
      count++;
      continue;
    }
    out.push({ startPbn: start, blockCount: count });
    start = cur;
    count = 1n;
  }
  out.push({ startPbn: start, blockCount: count });
  return out;
}

function buildReservedEntries(pbns: readonly bigint[]): BTreeEntry[] {
  return coalescePbnsToIntervals(pbns).map((iv) => ({
    key: encodeU64Key(KeyTag.RESERVED_INTERVAL, iv.startPbn),
    value: encodeFreeIntervalCount(iv.blockCount),
  }));
}
