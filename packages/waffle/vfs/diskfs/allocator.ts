import { Errno, VfsErrnoError } from "../errno.js";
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
import { CowBTree } from "./btree.js";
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
  readonly allowGrowthBeyondHwm?: boolean;
}

/**
 * Coalesced per-extent free-interval allocator with:
 * - Reserved metadata block pool breaking free-tree self-recursion during commit serialization (§7.4)
 * - Separate metadata vs data locality-group extent placement (falling back seamlessly on small caps)
 * - Exclusive `RECLAIMING` extent gating so reclaiming/truncating extents never admit allocations
 */
export class DiskfsAllocator {
  private freeIntervals: FreeIntervalRecord[] = [];
  private reservedBlocks: bigint[] = [];
  private commitScratchBlocks: bigint[] = [];
  private readonly extents = new Map<number, ExtentStateRecord>();
  private readonly extentCursors = new Map<number, number>();
  private allocatedBlocks = 0n;
  private highWaterMark = 0n;
  private nextExtentId = 0;
  private activeMetaExtent = 0;
  private activeDataExtent = -1;
  private serializingMetadata = false;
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

  get isDirty(): boolean {
    return this.dirtyTrees;
  }

  get isSerializingMetadata(): boolean {
    return this.serializingMetadata;
  }

  /** Number of physical blocks currently accounted as in-use (allocated minus pooled free blocks). */
  get liveAllocatedBlocks(): bigint {
    const free = this.freeBlockCount;
    return this.allocatedBlocks > free ? this.allocatedBlocks - free : 0n;
  }

  listExtents(): ExtentStateRecord[] {
    return Array.from(this.extents.values()).sort((a, b) => a.extentId - b.extentId);
  }

  getExtent(extentId: number): ExtentStateRecord | undefined {
    return this.extents.get(extentId);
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

  /** Initialize allocator state from a freshly opened or formatted RootRecord's trees. */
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
    this.allocatedBlocks = allocatedBlocks;
    this.highWaterMark = highWaterMark;
    this.nextExtentId = 0;
    this.activeMetaExtent = 0;
    this.activeDataExtent = -1;
    this.serializingMetadata = false;
    this.dirtyTrees = false;

    for (const entry of await btree.scanAll(extentsRoot)) {
      const rec = decodeExtentState(entry.value);
      this.extents.set(rec.extentId, rec);
      this.extentCursors.set(rec.extentId, rec.allocatedBlocks);
      if (rec.extentId >= this.nextExtentId) this.nextExtentId = rec.extentId + 1;
      if (rec.state === EXTENT_STATE_ACTIVE) {
        if (rec.localityGroup === EXTENT_GROUP_DATA) this.activeDataExtent = rec.extentId;
        else this.activeMetaExtent = rec.extentId;
      }
    }

    // Seed extent 0 cursor from legacy/initial highWaterMark when extents tree has 0 allocatedBlocks recorded.
    const hwmExtent = highWaterMark > 0n ? Number((highWaterMark - 1n) / BLOCKS_PER_EXTENT_BIG) : 0;
    if (this.nextExtentId <= hwmExtent) this.nextExtentId = hwmExtent + 1;
    const lastExtBlocks =
      highWaterMark > 0n ? Number(((highWaterMark - 1n) % BLOCKS_PER_EXTENT_BIG) + 1n) : 0;
    for (let e = 0; e <= hwmExtent; e++) {
      const cur = this.extentCursors.get(e) ?? 0;
      const hwmInExt = e < hwmExtent ? BLOCKS_PER_EXTENT : lastExtBlocks;
      if (cur < hwmInExt) this.extentCursors.set(e, hwmInExt);
    }

    for (const entry of await btree.scanAll(freeRoot)) {
      const startPbn = decodeU64Key(entry.key);
      const blockCount = decodeFreeIntervalCount(entry.value);
      this.insertFreeInterval(startPbn, blockCount);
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
      this.allocatedBlocks =
        snap.allocatedBlocks > options.minAllocatedBlocks
          ? snap.allocatedBlocks
          : options.minAllocatedBlocks;
      this.highWaterMark =
        snap.highWaterMark > options.minHighWaterMark
          ? snap.highWaterMark
          : options.minHighWaterMark;
      this.activeMetaExtent = snap.activeMetaExtent;
      this.activeDataExtent = snap.activeDataExtent;
    }
    this.nextExtentId = preserveCursors
      ? Math.max(snap.nextExtentId, prevNextExtent)
      : snap.nextExtentId;
    if (preserveCursors) {
      this.mergeExtentCursors(prevCursors);
    }
    if (options.pinnedPbns) {
      this.excludePinnedPbns(options.pinnedPbns);
    }
    this.serializingMetadata = false;
    this.commitScratchBlocks = [];
    this.dirtyTrees = false;
  }

  private mergeExtentCursors(prevCursors: ReadonlyMap<number, number>): void {
    for (const [extId, prevCur] of prevCursors) {
      const cur = this.extentCursors.get(extId) ?? 0;
      if (prevCur > cur) this.extentCursors.set(extId, prevCur);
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
   * Enter allocator metadata serialization mode (§7.4):
   * Pops up to `scratchCount` blocks OUT of `reservedBlocks` into an isolated `commitScratchBlocks`
   * pool BEFORE serializing `reservedIntervals`, so `reservedBlocks` is 100% immutable and strictly
   * disjoint from `RootRecord` and every allocator B+tree page written during this commit!
   */
  beginMetadataSerialization(scratchCount: number, excludeExtents?: ReadonlySet<number>): void {
    this.serializingMetadata = true;
    this.commitScratchBlocks = [];
    const remaining: bigint[] = [];
    for (let i = 0; i < this.reservedBlocks.length; i++) {
      const pbn = this.reservedBlocks[i]!;
      const ext = unpackPbn(pbn).extent;
      const usable =
        this.commitScratchBlocks.length < scratchCount &&
        !excludeExtents?.has(ext) &&
        this.extents.get(ext)?.state !== EXTENT_STATE_RECLAIMING;
      if (usable) {
        this.commitScratchBlocks.push(pbn);
      } else {
        remaining.push(pbn);
      }
    }
    this.reservedBlocks = remaining;
  }

  endMetadataSerialization(): void {
    this.commitScratchBlocks = [];
    this.serializingMetadata = false;
  }

  /**
   * Allocate one physical 4 KiB block obeying:
   * 1. In `serializingMetadata` mode: pops strictly from `reservedBlocks` (breaking self-recursion!).
   * 2. Otherwise: prefers matching locality-group free intervals, then locality-group bump (when
   *    `separateLocalityGroups` is enabled by volume cap), then any non-reclaiming free interval,
   *    then monotonic bump.
   */
  async allocatePbn(
    opts: AllocateBlockOptions,
    limitBlocks: bigint,
    maxBlocks: bigint,
    ensureExtentProvisioned: (extentId: number, group: ExtentLocalityGroup) => Promise<void>,
  ): Promise<bigint> {
    if (this.serializingMetadata) {
      const reserved = this.popReservedBlock(opts.excludeExtents);
      if (reserved !== undefined) {
        this.dirtyTrees = true;
        return reserved;
      }
      // Emergency fallback during metadata serialization: bump ONLY (never touch dirty freeIntervals!).
      return this.allocateByBump(
        opts.group,
        opts.excludeExtents,
        maxBlocks,
        false,
        ensureExtentProvisioned,
      );
    }

    // 1. Prefer a free interval in an active extent matching the requested locality group.
    const sameGroup = this.popFreeBlock(opts.group, opts.excludeExtents, true);
    if (sameGroup !== undefined) {
      this.dirtyTrees = true;
      return sameGroup;
    }

    // 2. When volume cap permits separate locality extents (>= 2 extents), prefer keeping data
    //    and metadata separated before mixing across groups.
    const separateGroups = maxBlocks >= BLOCKS_PER_EXTENT_BIG * 2n;
    if (separateGroups) {
      const bumped = await this.tryBumpInGroup(
        opts.group,
        opts.excludeExtents,
        limitBlocks,
        ensureExtentProvisioned,
      );
      if (bumped !== undefined) return bumped;
    }

    // 3. Reuse any non-reclaiming, non-excluded free interval across any group.
    const anyFree = this.popFreeBlock(opts.group, opts.excludeExtents, false);
    if (anyFree !== undefined) {
      this.dirtyTrees = true;
      return anyFree;
    }

    // 4. Fall back to monotonic bump under `limitBlocks`.
    return this.allocateByBump(
      opts.group,
      opts.excludeExtents,
      limitBlocks,
      separateGroups,
      ensureExtentProvisioned,
    );
  }

  /**
   * Replenish the reserved allocator metadata pool (`R`) OUTSIDE metadata serialization mode so
   * `commitInternal()` can serialize `freeIntervals`, `reservedIntervals`, `extents`, and
   * `RootRecord` without ever recursively asking the dirty free tree for space (§7.4).
   */
  async replenishMetadataReserve(
    targetCount: number,
    limitBlocks: bigint,
    maxBlocks: bigint,
    ensureExtentProvisioned: (extentId: number, group: ExtentLocalityGroup) => Promise<void>,
  ): Promise<void> {
    if (this.serializingMetadata) return;
    while (this.reservedBlocks.length < targetCount) {
      const effectiveCap = this.liveAllocatedBlocks < limitBlocks ? limitBlocks : maxBlocks;
      if (this.liveAllocatedBlocks >= effectiveCap) break;
      const pbn = await this.allocatePbn(
        { group: EXTENT_GROUP_METADATA },
        effectiveCap,
        maxBlocks,
        ensureExtentProvisioned,
      );
      this.reservedBlocks.push(pbn);
      this.dirtyTrees = true;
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

  /** Expose GC-proven unreachable intervals (`U0 \ marked`) into `freeIntervals` (coalesced per extent). */
  addFreedIntervals(intervals: readonly FreeIntervalRecord[]): bigint {
    let added = 0n;
    for (const iv of intervals) {
      if (iv.blockCount <= 0n) continue;
      this.insertFreeInterval(iv.startPbn, iv.blockCount);
      added += iv.blockCount;
    }
    if (added > 0n) this.dirtyTrees = true;
    return added;
  }

  /**
   * Compute trailing free tail of `extentId` that can be truncated via `disk.truncateExtent`
   * (only when `liveCount === 0` above `newEnd` and no reserved block sits in `[newEnd, cursor)`).
   */
  shrinkExtentTail(extentId: number, newBlockCount: number): number {
    const rec = this.extents.get(extentId);
    if (!rec || rec.state !== EXTENT_STATE_ACTIVE) return 0;
    const oldCursor = this.extentCursors.get(extentId) ?? rec.allocatedBlocks;
    if (newBlockCount >= oldCursor || newBlockCount < 0) return 0;
    const startPbn = packPbn({ extent: extentId, block: newBlockCount });
    const endPbn = packPbn({ extent: extentId, block: oldCursor - 1 }) + 1n;
    // Remove truncated tail blocks from freeIntervals & reservedBlocks.
    this.subtractFreeRange(startPbn, endPbn);
    this.reservedBlocks = this.reservedBlocks.filter((p) => p < startPbn || p >= endPbn);
    this.extentCursors.set(extentId, newBlockCount);
    this.extents.set(extentId, { ...rec, allocatedBlocks: newBlockCount });
    const shrunk = BigInt(oldCursor - newBlockCount);
    this.allocatedBlocks = this.allocatedBlocks > shrunk ? this.allocatedBlocks - shrunk : 0n;
    this.recomputeHighWaterMark();
    this.dirtyTrees = true;
    return oldCursor - newBlockCount;
  }

  /** Transition an empty active extent into exclusive `RECLAIMING` state, purging its free intervals. */
  markExtentReclaiming(extentId: number): boolean {
    const rec = this.extents.get(extentId);
    if (!rec || rec.state !== EXTENT_STATE_ACTIVE || extentId === 0) return false;
    const extStart = packPbn({ extent: extentId, block: 0 });
    const extEnd = extStart + BLOCKS_PER_EXTENT_BIG;
    this.subtractFreeRange(extStart, extEnd);
    this.reservedBlocks = this.reservedBlocks.filter((p) => p < extStart || p >= extEnd);
    this.extents.set(extentId, { ...rec, state: EXTENT_STATE_RECLAIMING, liveBlocks: 0 });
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

  /**
   * Persist `extents`, `freeIntervals`, and `reservedIntervals` into fresh B+tree roots.
   * Must be invoked inside `beginMetadataSerialization()` so serialization uses ONLY `R`!
   */
  async serializeAllocatorTrees(btree: CowBTree): Promise<{
    readonly extents: PhysicalRef;
    readonly freeIntervals: PhysicalRef;
    readonly reservedIntervals: PhysicalRef;
  }> {
    let extentsRoot = NULL_PHYSICAL_REF;
    for (const rec of this.listExtents()) {
      const allocated = this.extentCursors.get(rec.extentId) ?? rec.allocatedBlocks;
      extentsRoot = await btree.put(
        extentsRoot,
        encodeU64Key(KeyTag.EXTENT, BigInt(rec.extentId)),
        encodeExtentState({ ...rec, allocatedBlocks: allocated }),
      );
    }
    let freeRoot = NULL_PHYSICAL_REF;
    for (const iv of this.freeIntervals) {
      freeRoot = await btree.put(
        freeRoot,
        encodeU64Key(KeyTag.FREE_INTERVAL, iv.startPbn),
        encodeFreeIntervalCount(iv.blockCount),
      );
    }
    let reservedRoot = NULL_PHYSICAL_REF;
    for (const iv of coalescePbnsToIntervals(this.reservedBlocks)) {
      reservedRoot = await btree.put(
        reservedRoot,
        encodeU64Key(KeyTag.RESERVED_INTERVAL, iv.startPbn),
        encodeFreeIntervalCount(iv.blockCount),
      );
    }
    this.dirtyTrees = false;
    return { extents: extentsRoot, freeIntervals: freeRoot, reservedIntervals: reservedRoot };
  }

  private popReservedBlock(excludeExtents?: ReadonlySet<number>): bigint | undefined {
    for (let i = this.commitScratchBlocks.length - 1; i >= 0; i--) {
      const pbn = this.commitScratchBlocks[i]!;
      const ext = unpackPbn(pbn).extent;
      if (excludeExtents?.has(ext)) continue;
      if (this.extents.get(ext)?.state === EXTENT_STATE_RECLAIMING) continue;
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
    limitBlocks: bigint,
    ensureExtentProvisioned: (extentId: number, group: ExtentLocalityGroup) => Promise<void>,
  ): Promise<bigint | undefined> {
    if (this.liveAllocatedBlocks >= limitBlocks) return undefined;
    const targetExt = this.pickActiveExtentForGroup(group, excludeExtents, true);
    if (targetExt < 0) return undefined;
    return this.bumpInExtent(targetExt, group, ensureExtentProvisioned);
  }

  private async allocateByBump(
    group: ExtentLocalityGroup,
    excludeExtents: ReadonlySet<number> | undefined,
    limitBlocks: bigint,
    separateGroups: boolean,
    ensureExtentProvisioned: (extentId: number, group: ExtentLocalityGroup) => Promise<void>,
  ): Promise<bigint> {
    if (this.liveAllocatedBlocks >= limitBlocks) {
      throw new VfsErrnoError(Errno.ENOSPC, "Diskfs storage growth limit reached");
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
    // Allocate a brand-new extent ID (skipping excluded or reclaiming IDs).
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

  private insertFreeInterval(startPbn: bigint, blockCount: bigint): void {
    if (blockCount <= 0n) return;
    // Split at extent boundaries so no interval ever crosses two extents.
    let curStart = startPbn;
    let remaining = blockCount;
    while (remaining > 0n) {
      const addr = unpackPbn(curStart);
      const roomInExt = BigInt(BLOCKS_PER_EXTENT - addr.block);
      const take = remaining < roomInExt ? remaining : roomInExt;
      this.insertSingleExtentInterval(curStart, take);
      curStart += take;
      remaining -= take;
    }
  }

  private insertSingleExtentInterval(startPbn: bigint, blockCount: bigint): void {
    const endPbn = startPbn + blockCount;
    const extId = unpackPbn(startPbn).extent;
    let mergedStart = startPbn;
    let mergedEnd = endPbn;
    const next: FreeIntervalRecord[] = [];
    let inserted = false;
    for (const iv of this.freeIntervals) {
      const ivEnd = iv.startPbn + iv.blockCount;
      const ivExt = unpackPbn(iv.startPbn).extent;
      const touchesSameExt = ivExt === extId && ivEnd >= mergedStart && iv.startPbn <= mergedEnd;
      if (touchesSameExt) {
        if (iv.startPbn < mergedStart) mergedStart = iv.startPbn;
        if (ivEnd > mergedEnd) mergedEnd = ivEnd;
        continue;
      }
      if (!inserted && iv.startPbn > mergedEnd) {
        next.push({ startPbn: mergedStart, blockCount: mergedEnd - mergedStart });
        inserted = true;
      }
      next.push(iv);
    }
    if (!inserted) next.push({ startPbn: mergedStart, blockCount: mergedEnd - mergedStart });
    this.freeIntervals = next;
  }

  private subtractFreeRange(startPbn: bigint, endPbn: bigint): void {
    const next: FreeIntervalRecord[] = [];
    for (const iv of this.freeIntervals) {
      const ivEnd = iv.startPbn + iv.blockCount;
      if (ivEnd <= startPbn || iv.startPbn >= endPbn) {
        next.push(iv);
        continue;
      }
      if (iv.startPbn < startPbn) {
        next.push({ startPbn: iv.startPbn, blockCount: startPbn - iv.startPbn });
      }
      if (ivEnd > endPbn) {
        next.push({ startPbn: endPbn, blockCount: ivEnd - endPbn });
      }
    }
    this.freeIntervals = next;
  }

  private recomputeHighWaterMark(): void {
    let maxPbn = 0n;
    for (const [extId, cursor] of this.extentCursors) {
      if (cursor <= 0) continue;
      const endPbn = packPbn({ extent: extId, block: cursor - 1 }) + 1n;
      if (endPbn > maxPbn) maxPbn = endPbn;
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
