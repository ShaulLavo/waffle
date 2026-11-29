import {
  DATA_OFFSET,
  DATA_PAGE_BYTES,
  DATA_PAGES_PER_SEGMENT,
  DIRECT_LEAVES,
  FILE_ROOT_WORDS,
  MAX_FILE_PAGES,
  PAGE_CELLS,
  PAGE_CELL_OFFSET,
  ROOT_CELL_BASE,
  TABLE_BLOCKS,
  TABLE_ENTRIES,
  TABLE_OWNER_OFFSET,
} from "../storage/storage-geometry.js";
import { FilesystemError, createFilesystemSegment } from "../protocol.js";
import { SHARED_SEGMENT_BYTES } from "../storage/shared-capacity.js";
import { ReaderPagePressure, SharedPageVersion } from "./shared-version-pages.js";
import type { DirtyAdmission } from "../storage/dirty-admission.js";
import { CAPACITY, FILE_SIZE, SERVICE_OWNER, USED_PAGES, slotWord } from "./layout.js";

export class MissingSegmentError extends Error {}

export interface SharedSegment {
  buffer: SharedArrayBuffer;
  index: number;
}

const RETIRED_PAGE = -1;
// Global-lock accelerators. Nothing below a hint is free; ownership stays authoritative.
const PHYSICAL_HINT = 27;
const TABLE_HINT = 28;
const PINNED_PAGES = 29;

/** Owns physical backing and logical mappings. The caller holds the lock for each operation. */
export class SharedFilesystemPages {
  readonly pages: Int32Array;
  readonly segments: SharedArrayBuffer[];
  readonly pendingSegments: SharedSegment[] = [];
  private readonly tableOwners: Int32Array;
  private readonly firstBytes: Uint8Array;
  private readonly pageViews: (Uint8Array | undefined)[] = [];

  constructor(
    private readonly buffer: SharedArrayBuffer,
    private readonly cells: Int32Array,
    private readonly owners: Int32Array,
    private readonly slots: Int32Array,
    private readonly dirtyAdmission: DirtyAdmission,
    private readonly lockOwner: number,
    private readonly pageReaders: Int32Array | undefined,
    segments: readonly SharedArrayBuffer[],
    private readonly checkDirty: (slot: number, size: number, resident: number) => void,
  ) {
    this.tableOwners = new Int32Array(buffer, TABLE_OWNER_OFFSET * 4, TABLE_BLOCKS);
    this.pages = new Int32Array(buffer, PAGE_CELL_OFFSET * 4, PAGE_CELLS);
    this.firstBytes = new Uint8Array(buffer, DATA_OFFSET, SHARED_SEGMENT_BYTES);
    this.segments = [buffer].concat(segments);
  }

  resetHints(): void {
    Atomics.store(this.cells, PHYSICAL_HINT, 0);
    Atomics.store(this.cells, TABLE_HINT, 0);
    Atomics.store(this.cells, PINNED_PAGES, 0);
  }
  clearBacking(): void {
    this.tableOwners.fill(0);
    this.pages.fill(0);
    this.firstBytes.fill(0);
    this.pageViews.length = 0;
    this.pendingSegments.length = 0;
  }
  resetSegments(retainedSegments: readonly (SharedArrayBuffer | undefined)[]): void {
    this.segments.length = 1;
    this.segments[0] = this.buffer;
    for (let i = 0; i < retainedSegments.length; i++) {
      const seg = retainedSegments[i];
      if (!seg) continue;
      new Uint8Array(seg).fill(0);
      this.segments[i + 1] = seg;
    }
  }

  assertRetention(): void {
    if (!this.pageReaders) throw new FilesystemError(58, "page retention is not enabled");
  }
  retainVersionPages(
    slot: number,
    offset: number,
    length: number,
    size: number,
    release: (pages: Uint32Array) => void,
  ): SharedPageVersion {
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 0 ||
      offset > Number.MAX_SAFE_INTEGER - length ||
      offset + length > size
    )
      throw new RangeError("invalid retained extent");
    const pageReaders = this.pageReaders!;
    let additional = 0;
    for (
      let logical = Math.floor(offset / DATA_PAGE_BYTES);
      length && logical < Math.ceil((offset + length) / DATA_PAGE_BYTES);
      logical++
    ) {
      if (!pageReaders[this.pages[this.pageAt(slot, logical)]! - 1]) additional += DATA_PAGE_BYTES;
    }
    if (additional > 256 * 1024 * 1024 - this.readerPinBytes())
      throw new ReaderPagePressure("reader page capacity exhausted");
    const first = Math.floor(offset / DATA_PAGE_BYTES);
    const count = length ? Math.ceil((offset + length) / DATA_PAGE_BYTES) - first : 0;
    const pages = new Uint32Array(count);
    for (let index = 0; index < count; index++) {
      pages[index] = this.pages[this.pageAt(slot, first + index)]! - 1;
      this.segmentBuffer(pages[index]!);
    }
    const version = new SharedPageVersion(
      offset,
      length,
      pages,
      (physical, target, targetAt, start, bytes) =>
        target.set(this.pageView(physical).subarray(start, start + bytes), targetAt),
      () => release(pages),
    );
    for (const physical of pages)
      if (Atomics.add(pageReaders, physical, 1) === 0) this.cells[PINNED_PAGES]!++;
    return version;
  }
  readerPinBytes(): number {
    return this.pageReaders ? this.cells[PINNED_PAGES]! * DATA_PAGE_BYTES : 0;
  }
  releaseVersionPages(pages: Uint32Array): void {
    for (const physical of pages) {
      if (Atomics.sub(this.pageReaders!, physical, 1) !== 1) continue;
      this.cells[PINNED_PAGES]!--;
      if (this.owners[physical] === RETIRED_PAGE) this.detachVersionPage(physical);
    }
  }
  residentBytes(): number {
    return Atomics.load(this.cells, USED_PAGES) * DATA_PAGE_BYTES;
  }
  resources(files: number) {
    const usedBytes = this.residentBytes();
    const poolBytes = this.segments
      .slice(1)
      .reduce((bytes, buffer) => bytes + buffer.byteLength, SHARED_SEGMENT_BYTES);
    const metadataBytes =
      this.buffer.byteLength - SHARED_SEGMENT_BYTES + (this.pageReaders?.byteLength ?? 0);
    return {
      bytes: poolBytes + metadataBytes,
      poolBytes,
      metadataBytes,
      usedBytes,
      freeBytes: poolBytes - usedBytes,
      maxBytes: Atomics.load(this.cells, 4) * SHARED_SEGMENT_BYTES,
      files,
    };
  }
  private detachVersionPage(physical: number): void {
    if (this.pageReaders?.[physical]) {
      this.owners[physical] = RETIRED_PAGE;
      return;
    }
    this.pageView(physical).fill(0);
    this.releasePhysical(physical);
    Atomics.sub(this.cells, USED_PAGES, 1);
    this.dirtyAdmission.capacityReleased();
  }
  /** The hint falls before ownership clears, so death in between costs only a rescan. */
  private releasePhysical(physical: number): void {
    if (physical < this.cells[PHYSICAL_HINT]!) this.cells[PHYSICAL_HINT] = physical;
    this.owners[physical] = 0;
  }
  private physicalPageLimit(): number {
    return Atomics.load(this.cells, 4) * DATA_PAGES_PER_SEGMENT;
  }
  /** The lowest free physical page, or -1. A miss rescans so a hint never reports exhaustion. */
  private freePhysical(): number {
    const limit = this.physicalPageLimit();
    const hinted = this.owners.indexOf(0, this.cells[PHYSICAL_HINT]!);
    if (hinted >= 0 && hinted < limit) return hinted;
    const lowest = this.owners.indexOf(0);
    return lowest >= 0 && lowest < limit ? lowest : -1;
  }
  private reserveVersionPage(slot: number): number {
    const physical = this.freePhysical();
    if (physical < 0) throw new FilesystemError(6, "retained page copy capacity exhausted");
    this.ensureSegment(Math.floor(physical / DATA_PAGES_PER_SEGMENT));
    this.owners[physical] = slot;
    this.cells[PHYSICAL_HINT] = physical + 1;
    return physical;
  }
  prepareVersionPages(slot: number, offset: number, end: number, dirtySize?: number): () => void {
    if (!this.pageReaders || offset === end) return () => {};
    // A cold replacement's old size can exceed capacity; unbacked pages have no mapping or pin.
    const last = Math.min(Math.ceil(end / DATA_PAGE_BYTES), this.slots[slotWord(slot, CAPACITY)]!);
    let additional = 0;
    for (let logical = Math.floor(offset / DATA_PAGE_BYTES); logical < last; logical++) {
      if (this.pageReaders[this.pages[this.pageAt(slot, logical)]! - 1])
        additional += DATA_PAGE_BYTES;
    }
    const resident = this.residentBytes() + additional;
    if (dirtySize === undefined) this.dirtyAdmission.resident(resident);
    else this.checkDirty(slot, dirtySize, resident);
    const replacements: { entry: number; previous: number; physical: number }[] = [];
    try {
      for (let logical = Math.floor(offset / DATA_PAGE_BYTES); logical < last; logical++) {
        const entry = this.pageAt(slot, logical);
        const previous = this.pages[entry]! - 1;
        if (!this.pageReaders[previous]) continue;
        const physical = this.reserveVersionPage(slot);
        replacements.push({ entry, previous, physical });
        this.pageView(physical).set(this.pageView(previous));
      }
    } catch (error) {
      for (const replacement of replacements) this.releasePhysical(replacement.physical);
      // A copy page can need a new segment. A native refusal there is exhaustion, not EFBIG.
      if (error instanceof RangeError)
        throw new FilesystemError(51, "shared filesystem segment allocation failed");
      throw error;
    }
    for (const { entry, previous, physical } of replacements) {
      this.pages[entry] = physical + 1;
      this.owners[previous] = RETIRED_PAGE;
    }
    Atomics.add(this.cells, USED_PAGES, replacements.length);
    return () => {
      for (const { entry, previous, physical } of replacements) {
        this.pages[entry] = previous + 1;
        this.owners[previous] = slot;
        this.detachVersionPage(physical);
      }
    };
  }
  /** Reserves growth and every COW page before publication can change any logical state. */
  reserveVersionWrite(slot: number, offset: number, length: number, size: number): () => void {
    const capacity = this.slots[slotWord(slot, CAPACITY)]!;
    let undo: () => void;
    try {
      this.allocate(slot, Math.ceil(size / DATA_PAGE_BYTES));
      undo = this.prepareVersionPages(slot, offset, offset + length);
    } catch (error) {
      this.trimCapacity(slot, capacity);
      throw error;
    }
    return () => {
      undo();
      this.trimCapacity(slot, capacity);
    };
  }
  versionWrite(undo: () => void): { rollback(): void; commit(): void } {
    let active = true;
    return {
      commit: () => {
        active = false;
      },
      rollback: () => {
        if (!active) return;
        active = false;
        undo();
      },
    };
  }
  private trimCapacity(slot: number, needed: number): void {
    const capacity = this.slots[slotWord(slot, CAPACITY)]!;
    for (let logical = needed; logical < capacity; logical++) {
      const entry = this.pageAt(slot, logical);
      this.detachVersionPage(this.pages[entry]! - 1);
      this.pages[entry] = 0;
    }
    this.slots[slotWord(slot, CAPACITY)] = needed;
    this.trimPageTables(slot, needed);
  }
  /** Attaches an announced segment at its index. A segment is always complete when it is
   * announced. Delivery can repeat, arrive out of order or follow a launch snapshot, so the
   * first wrapper accepted for an index stays and later ones are ignored. */
  addSegment(buffer: SharedArrayBuffer, index: number): void {
    if (
      buffer.byteLength !== SHARED_SEGMENT_BYTES ||
      !Number.isInteger(index) ||
      index < 1 ||
      index >= Atomics.load(this.cells, 4)
    )
      throw new RangeError("invalid shared filesystem segment");
    this.segments[index] ??= buffer;
  }
  takeNewSegments(): SharedSegment[] {
    const out = this.pendingSegments.slice();
    this.pendingSegments.length = 0;
    return out;
  }
  private segmentBuffer(page: number): SharedArrayBuffer {
    const buffer = this.segments[Math.floor(page / DATA_PAGES_PER_SEGMENT)];
    if (!buffer)
      throw new MissingSegmentError("shared filesystem segment has not reached this guest");
    return buffer;
  }
  /** Resolves the backing of logical pages [first, end) in this agent's directory. Callers run
   * it under the file lock before they change a destination, a page or any accounting, so a
   * MissingSegmentError always means nothing happened. Every page in the range must be mapped. */
  requireBacking(slot: number, first: number, end: number): void {
    for (let logical = first; logical < end; logical++)
      this.segmentBuffer(this.pages[this.pageAt(slot, logical)]! - 1);
  }
  /** The page views of logical pages [first, end), resolved once and then used for the copy, so
   * resolving them before the first byte moves costs a read almost nothing. Throws
   * MissingSegmentError, with nothing copied, for a page this agent cannot reach. `views` is the
   * state's scratch array unless a read is already using it: a guest iovec getter can reenter
   * another read during the copy. */
  sourcePages(slot: number, first: number, end: number, views: Uint8Array[]): void {
    const pages = this.pages;
    for (let index = 0; index < end - first; index++)
      views[index] = this.pageView(pages[this.pageAt(slot, first + index)]! - 1);
  }
  /** A write over reader-pinned pages copies each one to the lowest free page. Only the owner
   * can build the segment such a page may need, so any other agent checks here, before it
   * prepares anything, that its directory already holds every copy target. */
  requireCopyBacking(slot: number, first: number, end: number): void {
    if (!this.pageReaders || this.lockOwner === SERVICE_OWNER) return;
    const limit = this.physicalPageLimit();
    let from = this.cells[PHYSICAL_HINT]!;
    for (let logical = first; logical < end; logical++) {
      if (!this.pageReaders[this.pages[this.pageAt(slot, logical)]! - 1]) continue;
      const free = this.owners.indexOf(0, from);
      // Exhaustion is reported by the copy itself, with its own errno.
      if (free < 0 || free >= limit) return;
      this.segmentBuffer(free);
      from = free + 1;
    }
  }
  hasPinnedPage(slot: number, first: number, end: number): boolean {
    if (!this.pageReaders) return false;
    for (let logical = first; logical < end; logical++)
      if (this.pageReaders[this.pages[this.pageAt(slot, logical)]! - 1]) return true;
    return false;
  }
  pageView(page: number): Uint8Array {
    const cached = this.pageViews[page];
    if (cached) return cached;
    const segment = Math.floor(page / DATA_PAGES_PER_SEGMENT);
    const local = page % DATA_PAGES_PER_SEGMENT;
    const buffer = this.segmentBuffer(page);
    // Physical pages may be recycled between files, but their backing buffer and byte offset
    // never change, so a page view stays valid for the life of this state.
    const bytes =
      segment === 0
        ? this.firstBytes.subarray(local * DATA_PAGE_BYTES, (local + 1) * DATA_PAGE_BYTES)
        : new Uint8Array(buffer, local * DATA_PAGE_BYTES, DATA_PAGE_BYTES);
    this.pageViews[page] = bytes;
    return bytes;
  }
  private rootCell(slot: number, index: number): number {
    return ROOT_CELL_BASE + slot * FILE_ROOT_WORDS + index;
  }
  /** Follows a published link to the first cell of its child block. */
  private childCells(cell: number): number {
    return (Atomics.load(this.pages, cell) - 1) * TABLE_ENTRIES;
  }
  /** The cell holding a leaf's block. A logical index alone selects direct or tail. */
  private leafCell(slot: number, leaf: number): number {
    if (leaf < DIRECT_LEAVES) return this.rootCell(slot, leaf);
    const tail = leaf - DIRECT_LEAVES;
    const top = this.childCells(this.rootCell(slot, DIRECT_LEAVES));
    return this.childCells(top + Math.floor(tail / TABLE_ENTRIES)) + (tail % TABLE_ENTRIES);
  }
  private pageAt(slot: number, logical: number): number {
    const leaf = Math.floor(logical / TABLE_ENTRIES);
    return this.childCells(this.leafCell(slot, leaf)) + (logical % TABLE_ENTRIES);
  }
  private takeBlock(slot: number): number {
    const hinted = this.tableOwners.indexOf(0, this.cells[TABLE_HINT]!);
    const block = hinted >= 0 ? hinted : this.tableOwners.indexOf(0);
    if (block < 0) throw new FilesystemError(51, "shared filesystem page tables exhausted");
    Atomics.store(this.tableOwners, block, slot);
    this.cells[TABLE_HINT] = block + 1;
    return block;
  }
  /** Links an existing or new child. Pool blocks are zero whenever they are free. */
  private ensureLink(slot: number, cell: number): void {
    if (!Atomics.load(this.pages, cell)) Atomics.store(this.pages, cell, this.takeBlock(slot) + 1);
  }
  private ensureLeaf(slot: number, leaf: number): void {
    if (leaf < DIRECT_LEAVES) return this.ensureLink(slot, this.rootCell(slot, leaf));
    const tail = leaf - DIRECT_LEAVES;
    const topLink = this.rootCell(slot, DIRECT_LEAVES);
    this.ensureLink(slot, topLink);
    const branchLink = this.childCells(topLink) + Math.floor(tail / TABLE_ENTRIES);
    this.ensureLink(slot, branchLink);
    this.ensureLink(slot, this.childCells(branchLink) + (tail % TABLE_ENTRIES));
  }
  /** Earlier leaves are complete, so a growth pass starts at the first missing one. */
  private reservePageTables(slot: number, from: number, needed: number): void {
    const last = Math.ceil(needed / TABLE_ENTRIES);
    for (let leaf = Math.ceil(from / TABLE_ENTRIES); leaf < last; leaf++)
      this.ensureLeaf(slot, leaf);
  }
  private releaseCell(cell: number): void {
    const block = Atomics.exchange(this.pages, cell, 0) - 1;
    if (block < 0) return;
    this.pages.fill(0, block * TABLE_ENTRIES, (block + 1) * TABLE_ENTRIES);
    if (block < this.cells[TABLE_HINT]!) this.cells[TABLE_HINT] = block;
    Atomics.store(this.tableOwners, block, 0);
  }
  /** Releases the branch's leaves from keep on, and the branch itself once none remain. */
  private trimBranch(cell: number, keep: number): void {
    if (!Atomics.load(this.pages, cell)) return;
    const branch = this.childCells(cell);
    for (let entry = keep; entry < TABLE_ENTRIES; entry++) this.releaseCell(branch + entry);
    if (!keep) this.releaseCell(cell);
  }
  private trimPageTables(slot: number, needed: number): void {
    const keep = Math.ceil(needed / TABLE_ENTRIES);
    for (let leaf = keep; leaf < DIRECT_LEAVES; leaf++) this.releaseCell(this.rootCell(slot, leaf));
    const topLink = this.rootCell(slot, DIRECT_LEAVES);
    if (!Atomics.load(this.pages, topLink)) return;
    const tailKeep = Math.max(0, keep - DIRECT_LEAVES);
    const top = this.childCells(topLink);
    const partial = tailKeep % TABLE_ENTRIES;
    if (partial) this.trimBranch(top + Math.floor(tailKeep / TABLE_ENTRIES), partial);
    for (let entry = Math.ceil(tailKeep / TABLE_ENTRIES); entry < TABLE_ENTRIES; entry++)
      this.trimBranch(top + entry, 0);
    if (!tailKeep) this.releaseCell(topLink);
  }
  /** The slot of a registered regular file, or 0. A live handle keeps its slot until it is freed. */
  private ensureSegment(segment: number): void {
    if (segment >= Atomics.load(this.cells, 4))
      throw new FilesystemError(51, "shared filesystem storage exhausted");
    if (segment === 0 || this.segments[segment]) return;
    // A second builder would create backing the owner never sees. Everyone else asks the owner.
    if (this.lockOwner !== SERVICE_OWNER)
      throw new MissingSegmentError("only the filesystem owner creates segments");
    // A native refusal leaves the directory unchanged, and a later request may try again. A
    // segment that was built stays, even when the allocation that needed it then fails.
    const buffer = createFilesystemSegment();
    this.segments[segment] = buffer;
    this.pendingSegments.push({ buffer, index: segment });
  }
  grow(slot: number, size: number): void {
    const needed = Math.ceil(size / DATA_PAGE_BYTES);
    const capacity = this.slots[slotWord(slot, CAPACITY)]!;
    this.checkDirty(
      slot,
      size,
      this.residentBytes() + Math.max(0, needed - capacity) * DATA_PAGE_BYTES,
    );
    this.allocate(slot, needed);
  }
  allocate(slot: number, needed: number): void {
    const current = Atomics.load(this.slots, slotWord(slot, CAPACITY));
    if (needed <= current) return;
    if (needed > MAX_FILE_PAGES) throw new RangeError("shared filesystem file is too large");
    const target = this.dirtyAdmission.enabled
      ? needed
      : Math.max(needed, Math.min(MAX_FILE_PAGES, Math.max(1, current * 2)));
    this.dirtyAdmission.resident(this.residentBytes() + (target - current) * DATA_PAGE_BYTES);
    const allocated: number[] = [];
    const rollback = () => {
      for (const physical of allocated) {
        this.pageView(physical).fill(0);
        this.releasePhysical(physical);
      }
      allocated.length = 0;
      this.trimPageTables(slot, current);
    };
    const take = (count: number) => {
      while (allocated.length < count) {
        const physical = this.freePhysical();
        if (physical < 0) return;
        this.ensureSegment(Math.floor(physical / DATA_PAGES_PER_SEGMENT));
        Atomics.store(this.owners, physical, slot);
        this.cells[PHYSICAL_HINT] = physical + 1;
        allocated.push(physical);
      }
    };
    try {
      take(target - current);
      if (allocated.length !== target - current && target !== needed) {
        rollback();
        take(needed - current);
      }
      if (allocated.length !== needed - current && allocated.length !== target - current)
        throw new FilesystemError(51, "shared filesystem storage exhausted");
      // Finish potentially throwing initialization before publishing any page-table entries.
      for (const physical of allocated) this.pageView(physical).fill(0);
      this.reservePageTables(slot, current, current + allocated.length);
      for (let i = 0; i < allocated.length; i++)
        Atomics.store(this.pages, this.pageAt(slot, current + i), allocated[i]! + 1);
      Atomics.store(this.slots, slotWord(slot, CAPACITY), current + allocated.length);
      Atomics.add(this.cells, USED_PAGES, allocated.length);
      this.trimPageTables(slot, current + allocated.length);
    } catch (error) {
      rollback();
      if (error instanceof RangeError)
        throw new FilesystemError(51, "shared filesystem segment allocation failed");
      throw error;
    }
  }

  /** Read a mapping protected by the file lock, as used by direct I/O. */
  mappedPage(slot: number, logical: number): Uint8Array {
    return this.pageView(this.pages[this.pageAt(slot, logical)]! - 1);
  }
  loadPhysical(slot: number, logical: number): number {
    return Atomics.load(this.pages, this.pageAt(slot, logical)) - 1;
  }
  snapshot(slot: number, size: number): Uint8Array {
    const data = new Uint8Array(size);
    for (let position = 0; position < data.length; position += DATA_PAGE_BYTES) {
      const count = Math.min(DATA_PAGE_BYTES, data.length - position);
      const page = this.pageView(this.pages[this.pageAt(slot, position / DATA_PAGE_BYTES)]! - 1);
      data.set(count === DATA_PAGE_BYTES ? page : page.subarray(0, count), position);
    }
    return data;
  }
  /** Both global and file locks are held. */
  reclaim(slot: number): void {
    const needed = Math.ceil(Atomics.load(this.slots, slotWord(slot, FILE_SIZE)) / DATA_PAGE_BYTES);
    const capacity = Atomics.load(this.slots, slotWord(slot, CAPACITY));
    for (let logical = needed; logical < capacity; logical++) {
      const physical = Atomics.load(this.pages, this.pageAt(slot, logical)) - 1;
      this.detachVersionPage(physical);
      Atomics.store(this.pages, this.pageAt(slot, logical), 0);
    }
    Atomics.store(this.slots, slotWord(slot, CAPACITY), needed);
    this.trimPageTables(slot, needed);
  }
  /** Both global and file locks are held. */
  freePagesLocked(slot: number): void {
    const count = Atomics.load(this.slots, slotWord(slot, CAPACITY));
    for (let logical = 0; logical < count; logical++) {
      const physical = Atomics.load(this.pages, this.pageAt(slot, logical)) - 1;
      if (physical >= 0) this.detachVersionPage(physical);
      Atomics.store(this.pages, this.pageAt(slot, logical), 0);
    }

    this.trimPageTables(slot, 0);
    Atomics.store(this.slots, slotWord(slot, CAPACITY), 0);
  }
  zeroTruncatedPages(slot: number, size: number, old: number): void {
    let position = size;
    while (position < old) {
      const page =
        Atomics.load(this.pages, this.pageAt(slot, Math.floor(position / DATA_PAGE_BYTES))) - 1;
      const count = Math.min(old - position, DATA_PAGE_BYTES - (position % DATA_PAGE_BYTES));
      // Whole pinned pages leave the live mapping in reclaimLocked, unchanged for readers.
      if (position % DATA_PAGE_BYTES || !this.pageReaders?.[page])
        this.pageView(page).fill(
          0,
          position % DATA_PAGE_BYTES,
          (position % DATA_PAGE_BYTES) + count,
        );
      position += count;
    }
  }
}
