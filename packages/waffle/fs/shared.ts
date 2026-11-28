import { WatchRing } from "./watch-ring.js";
import type { MemoryBudget } from "./memory-budget.js";
import { allocateStartupRoot } from "./root-memory-budget.js";
import { DirtyAdmission, DIRTY_NODE_UNITS } from "./dirty-admission.js";
import {
  ReaderPagePressure,
  SharedPageVersion,
  truncateBoundaryEnd,
} from "./shared-version-pages.js";
import {
  IdentityAllocator,
  readIdentityWords,
  writeIdentityWords,
  type FileIdentity,
  type FileId,
  type FileVersion,
} from "./file-identity.js";
import { Int32ArrayConstructor, atomicsLoad, typedArraySet } from "../proc/intrinsics.js";
import {
  PublicationDomain,
  type PublicationAdmission,
  type PreparedPublication,
} from "./publication.js";
import type { PublicationBuffers, PublicationConnection } from "./publication-internal.js";
import type { FileHandle, FileStat, FileTime } from "../core/index.js";
import { fileTimeMs, fileTimeNow, msFileTime } from "../core/filesystem.js";
import {
  FilesystemError,
  DEFAULT_SHARED_MAX_BYTES,
  State,
  createFilesystemSegment,
  normalizeSharedMaxBytes,
  type FilesystemSection,
} from "./protocol.js";
export { SHARED_SEGMENT_BYTES, DEFAULT_SHARED_MAX_BYTES } from "./protocol.js";

import {
  DATA_PAGE_BYTES,
  DATA_PAGES_PER_SEGMENT,
  TOTAL_DATA_PAGES,
  MAX_FILE_PAGES,
  TABLE_ENTRIES,
  DIRECT_LEAVES,
  FILE_ROOT_WORDS,
  MAX_FILES,
  TABLE_BLOCKS,
  ROOT_CELL_BASE,
  PAGE_CELLS,
  SLOT_WORDS,
  HEADER_WORDS,
  MACHINE_ID_OFFSET,
  SLOT_OFFSET,
  TABLE_OWNER_OFFSET,
  PAGE_CELL_OFFSET,
  WATCH_OFFSET,
  DATA_OFFSET,
  SHARED_ROOT_BYTES,
} from "./storage-geometry.js";
import { validateMachineId } from "../core/devices.js";
import { SHARED_SEGMENT_BYTES } from "./shared-capacity.js";
export { SLOT_WORDS } from "./storage-geometry.js";

const MAGIC = 0x42574653;
const NLINK = 23;
const FILE_ID = 13;
const FILE_VERSION = 17;
const DIRTY_SIZE = 21;
const DIRTY_MARK = 22;
const GLOBAL_LOCK = 1;
const SERVICE_OWNER = 0x7fffffff;
const USED_PAGES = 2;
const RETIRED_PAGE = -1;
// Allocator-protected floor for reincarnated handles, even when a collision moves their slot.
// Header words 5 and 6 belong to connection owner allocation and attachment probing.
const FREED_REVISION_LOW = 7;
const FREED_REVISION_HIGH = 8;
// Slots with a nonzero kind word, maintained under the global lock, so a resource check does
// not scan the whole identity table. Other header words: 9 and 10 are DirtyAdmission's
// signals, 16 to 24 the identity allocator, and 32 onward the dirty-admission ledger.
const REGISTERED_SLOTS = 11;
const CHANGE_SEQUENCE = 12;
/** Active POSIX byte-range lock count maintained by FilesystemService so fd_close skips RPCs when 0. */
export const POSIX_LOCK_COUNT = 13;
// Unlinks of this table, for capability trimming. Kept across remount, so it never repeats.
const UNLINK_GENERATION = 31;
// Global-lock accelerators. Nothing below a hint is free; ownership stays authoritative.
const PHYSICAL_HINT = 27;
const TABLE_HINT = 28;
const PINNED_PAGES = 29;
export const CLIENT_MODE = 30;
export const CLIENT_MODE_NO_DIRECT_IO = 1;
export const CLIENT_MODE_NO_CLIENT_CACHE = 2;
export const CLIENT_MODE_NO_WATCH_DRAIN = 4;
const MODE = 12;
const FILE_SIZE = 1;
// File times are unsigned 64-bit nanoseconds in two words each, starting on an even word.
const MTIME = 2;
const ATIME = 24;
const CTIME = 26;
const INO = 4;
const CAPACITY = 5;
const REFS = 6;
const UNLINKED = 7;
const FILE_LOCK = 8;
const HANDLE = 9;
const REVISION = 10;
// Bit 0 is residency; the remaining bits extend the revision beyond a 32-bit counter.
const REVISION_STATE = 11;
const RESIDENT = 1;

// The intrinsic copy, so a guest iovec subclass's set() cannot reenter under a file lock. WASI
// iovecs are plain views; a subclass's overridden length/buffer/byteOffset getters still run there.
const copyBytes = Uint8Array.prototype.set;
const HEX_DIGITS = "0123456789abcdef";

function hexWord(word: number): string {
  let out = "";
  for (let shift = 28; shift >= 0; shift -= 4) out += HEX_DIGITS[(word >>> shift) & 0xf]!;
  return out;
}

/** Derive a stable 32-char lowercase hex machine-id(5) from a UUID workspace identifier. */
export function machineIdFromWorkspace(workspaceId: string): string {
  return validateMachineId(workspaceId.replaceAll("-", "").toLowerCase());
}

/** Publish a 32-char lowercase hex machine-id into the shared root header using a seqlock. */
export function writeSharedMachineId(cells: Int32Array, machineId: string): void {
  const valid = validateMachineId(machineId);
  const seqWord = MACHINE_ID_OFFSET + 4;
  const current = Atomics.load(cells, seqWord) >>> 0;
  const base = current & ~1;
  Atomics.store(cells, seqWord, (base + 1) | 0);
  for (let i = 0; i < 4; i++) {
    const word = Number.parseInt(valid.slice(i * 8, i * 8 + 8), 16) | 0;
    Atomics.store(cells, MACHINE_ID_OFFSET + i, word);
  }
  const nextEven = (base + 2) | 0;
  Atomics.store(cells, seqWord, nextEven === 0 ? 2 : nextEven);
}

/** Lock-free read of the shared root header's 32-char lowercase hex machine-id. */
export function readSharedMachineId(cells: Int32Array): string | undefined {
  const seqWord = MACHINE_ID_OFFSET + 4;
  for (let attempt = 0; attempt < 64; attempt++) {
    const seq1 = atomicsLoad(cells, seqWord);
    if (seq1 === 0) return undefined;
    if ((seq1 & 1) !== 0) continue;
    const w0 = atomicsLoad(cells, MACHINE_ID_OFFSET);
    const w1 = atomicsLoad(cells, MACHINE_ID_OFFSET + 1);
    const w2 = atomicsLoad(cells, MACHINE_ID_OFFSET + 2);
    const w3 = atomicsLoad(cells, MACHINE_ID_OFFSET + 3);
    const seq2 = atomicsLoad(cells, seqWord);
    if (seq1 === seq2) return hexWord(w0) + hexWord(w1) + hexWord(w2) + hexWord(w3);
  }
  return undefined;
}

export class MissingSegmentError extends Error {}
export class MissingDataError extends Error {}
export interface SharedFileSnapshot {
  stat: FileStat;
  data: Uint8Array;
  revision: number;
}
export interface SharedFileInfo extends FileStat {
  capacity: number;
}
export interface SharedSegment {
  buffer: SharedArrayBuffer;
  index: number;
}
/** The owner's private record of one write staged for a client that lacks the target segment.
 * `cells` is that stage request's own header: word 0 is its state and word 1 the position the
 * client committed at. `bytes` is the owner's private copy, dropped once the stage settles. */
export interface StagedWrite {
  readonly slot: number;
  readonly handle: FileHandle;
  readonly cells: Int32Array;
  bytes: Uint8Array | undefined;
}
const STAGE_STATE = 0;
const STAGE_POSITION = 1;

/** Fix only growable shared sources; ordinary/fixed WASM sources keep their original iovec.
 * A source can grow while waiting for a lock or copying another iovec. Capacity checks,
 * byte counts and the copy must all use the same bounds, including a nonzero byteOffset.
 */
export function fixedWriteSources(chunks: readonly Uint8Array[]): readonly Uint8Array[] {
  let fixed: Uint8Array[] | undefined;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const buffer = chunk.buffer;
    if (buffer instanceof SharedArrayBuffer && "growable" in buffer && buffer.growable) {
      fixed ??= chunks.slice();
      fixed[i] = new Uint8Array(buffer, chunk.byteOffset, chunk.byteLength);
    }
  }
  return fixed ?? chunks;
}

interface PlannedIdentityRevision {
  readonly identity: FileIdentity;
  readonly allocation: IdentityAllocator;
}
/** Shared metadata and a pool of fixed data segments. The owner state builds a segment when a
 * page in it is first needed; every other state holds only the segments it was given. A page
 * table entry can name a page in a segment this agent lacks: each path below resolves its
 * backing before it changes anything, and a miss sends that operation to the owner. */
export class SharedFilesystemState {
  readonly buffer: SharedArrayBuffer;
  readonly dirtyAdmission: DirtyAdmission;
  readonly identities: IdentityAllocator;
  identityGroup = false;
  readonly cells: Int32Array;
  readonly owners: Int32Array;
  readonly slots: Int32Array;
  /** The slot table again, as 64-bit cells for the time fields. */
  private readonly times: BigUint64Array;
  readonly pages: Int32Array;
  private readonly tableOwners: Int32Array;
  readonly segments: SharedArrayBuffer[];
  readonly pendingSegments: SharedSegment[] = [];
  private readonly firstBytes: Uint8Array;
  private readonly pageViews: (Uint8Array | undefined)[] = [];
  /** Scratch for one direct read's resolved source pages; see sourcePages. */
  private readonly readViews: Uint8Array[] = [];
  private readViewsBusy = false;
  /** Owner only: unsettled staged writes by file slot. Empty on every client state. */
  private readonly staged = new Map<number, StagedWrite[]>();
  private serviceMutation = false;
  private globalOwner: number | undefined;
  private globalDepth = 0;
  private fileOwnsGlobal = new Set<number>();
  private currentOwner: number | undefined;
  readonly publication?: PublicationDomain;
  readonly watch: WatchRing;
  private readonly pageReaders?: Int32Array;
  /** Slots this state has registered or seen registered, so listing them need not walk the
   * whole identity table. Entries whose slot was freed since are dropped as they are found. */
  private registeredIndex?: Set<number>;
  /** The index in ascending slot order, rebuilt only after the index changes. */
  private registeredOrder?: number[];
  onContention?: () => void;
  constructor(
    buffer?: SharedArrayBuffer,
    maxBytes = DEFAULT_SHARED_MAX_BYTES,
    readonly lockOwner = SERVICE_OWNER,
    segments: readonly SharedArrayBuffer[] = [],
    private readonly section?: FilesystemSection,
    publication?: PublicationBuffers,
    readonly startupMemoryBudget?: MemoryBudget,
  ) {
    if (buffer && startupMemoryBudget)
      throw new TypeError("an imported root cannot use startup allocation admission");
    const allocation = startupMemoryBudget
      ? allocateStartupRoot(startupMemoryBudget, SHARED_ROOT_BYTES)
      : undefined;
    this.buffer = buffer ?? allocation?.buffer ?? SharedFilesystemState.createBuffer();
    buffer = this.buffer;
    try {
      this.dirtyAdmission = new DirtyAdmission(buffer);
      if (publication) this.publication = new PublicationDomain(publication, lockOwner, section);
      if (publication?.pageReaders) this.pageReaders = new Int32Array(publication.pageReaders);
      this.cells = new Int32Array(buffer, 0, HEADER_WORDS);
      this.watch = new WatchRing(buffer, WATCH_OFFSET);
      this.identities = new IdentityAllocator(new Int32Array(buffer, 16 * 4, 9));
      const initialized = Atomics.compareExchange(this.cells, 0, 0, MAGIC);
      if (initialized === 0) {
        Atomics.store(this.cells, USED_PAGES, 0);
        Atomics.store(this.cells, 4, normalizeSharedMaxBytes(maxBytes) / SHARED_SEGMENT_BYTES);
      }
      while (initialized !== 0 && Atomics.load(this.cells, 0) !== MAGIC) {
        /* another connection initializes */
      }
      this.owners = new Int32Array(buffer, HEADER_WORDS * 4, TOTAL_DATA_PAGES);
      this.slots = new Int32Array(buffer, SLOT_OFFSET * 4, MAX_FILES * SLOT_WORDS);
      this.times = new BigUint64Array(buffer, SLOT_OFFSET * 4, (MAX_FILES * SLOT_WORDS) / 2);
      this.tableOwners = new Int32Array(buffer, TABLE_OWNER_OFFSET * 4, TABLE_BLOCKS);
      this.pages = new Int32Array(buffer, PAGE_CELL_OFFSET * 4, PAGE_CELLS);
      this.firstBytes = new Uint8Array(buffer, DATA_OFFSET, SHARED_SEGMENT_BYTES);
      this.segments = [buffer].concat(segments);
      allocation?.publish();
    } catch (error) {
      allocation?.cancel();
      throw error;
    }
  }
  retainVersionPages(handle: FileHandle, offset: number, length: number): SharedPageVersion {
    this.globalLock();
    try {
      const slot = this.slot(handle);
      this.settleUnderLock(slot);
      this.checkFile(slot, handle);
      this.checkAccess(slot, 4);
      if (!this.pageReaders) throw new FilesystemError(58, "page retention is not enabled");
      const size = this.slots[this.at(slot, FILE_SIZE)]!;
      if (!(this.slots[this.at(slot, REVISION_STATE)]! & RESIDENT))
        throw new MissingDataError("shared filesystem file has not been loaded");
      if (
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(length) ||
        offset < 0 ||
        length < 0 ||
        offset > Number.MAX_SAFE_INTEGER - length ||
        offset + length > size
      )
        throw new RangeError("invalid retained extent");
      let additional = 0;
      for (
        let logical = Math.floor(offset / DATA_PAGE_BYTES);
        length && logical < Math.ceil((offset + length) / DATA_PAGE_BYTES);
        logical++
      ) {
        if (!this.pageReaders[this.pages[this.pageAt(slot, logical)]! - 1])
          additional += DATA_PAGE_BYTES;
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
          target.set(this.segmentFor(physical).subarray(start, start + bytes), targetAt),
        () => this.releaseVersionPages(pages),
      );
      for (const physical of pages)
        if (Atomics.add(this.pageReaders, physical, 1) === 0) this.cells[PINNED_PAGES]!++;
      return version;
    } finally {
      this.globalUnlock();
    }
  }
  readerPinBytes(): number {
    return this.pageReaders ? this.cells[PINNED_PAGES]! * DATA_PAGE_BYTES : 0;
  }
  setClientMode(mode: number): void {
    Atomics.store(this.cells, CLIENT_MODE, mode | 0);
  }
  setMachineId(machineId: string): void {
    writeSharedMachineId(this.cells, machineId);
  }
  getMachineId(): string | undefined {
    return readSharedMachineId(this.cells);
  }
  isDirectDisabled(): boolean {
    return (atomicsLoad(this.cells, CLIENT_MODE) & CLIENT_MODE_NO_DIRECT_IO) !== 0;
  }
  isClientCacheDisabled(): boolean {
    return (atomicsLoad(this.cells, CLIENT_MODE) & CLIENT_MODE_NO_CLIENT_CACHE) !== 0;
  }
  isWatchDrainDisabled(): boolean {
    return (atomicsLoad(this.cells, CLIENT_MODE) & CLIENT_MODE_NO_WATCH_DRAIN) !== 0;
  }
  /** Reset all per-mount filesystem state in place across Host remount/demotion while preserving
   * tab-lifetime header invariants (`MAGIC`, `maxSegments`, owner/probe words, `WATCH_OFFSET`,
   * `watch.cells[3]`, `CLIENT_MODE`, `UNLINK_GENERATION`, `MACHINE_ID_OFFSET..76`) and reusing
   * tab-lifetime segments at their exact indexes. */
  resetForRemount(retainedSegments: readonly (SharedArrayBuffer | undefined)[] = []): void {
    Atomics.store(this.cells, GLOBAL_LOCK, 0);
    Atomics.store(this.cells, USED_PAGES, 0);
    for (let i = 7; i <= 25; i++) Atomics.store(this.cells, i, 0);
    Atomics.store(this.cells, PHYSICAL_HINT, 0);
    Atomics.store(this.cells, TABLE_HINT, 0);
    Atomics.store(this.cells, PINNED_PAGES, 0);
    for (let i = 32; i < MACHINE_ID_OFFSET; i++) Atomics.store(this.cells, i, 0);
    this.owners.fill(0);
    this.slots.fill(0);
    this.tableOwners.fill(0);
    this.pages.fill(0);
    this.firstBytes.fill(0);
    this.pageViews.length = 0;
    this.pendingSegments.length = 0;
    this.staged.clear();
    this.serviceMutation = false;
    this.globalOwner = undefined;
    this.globalDepth = 0;
    this.fileOwnsGlobal.clear();
    this.currentOwner = undefined;
    this.segments.length = 1;
    this.segments[0] = this.buffer;
    for (let i = 0; i < retainedSegments.length; i++) {
      const seg = retainedSegments[i];
      if (!seg) continue;
      new Uint8Array(seg).fill(0);
      this.segments[i + 1] = seg;
    }
  }
  private releaseVersionPages(pages: Uint32Array): void {
    this.globalLock(undefined, this.lockOwner, false, "release");
    try {
      for (const physical of pages) {
        if (Atomics.sub(this.pageReaders!, physical, 1) !== 1) continue;
        this.cells[PINNED_PAGES]!--;
        if (this.owners[physical] === RETIRED_PAGE) this.detachVersionPage(physical);
      }
    } finally {
      this.globalUnlock();
    }
  }
  private detachVersionPage(physical: number): void {
    if (this.pageReaders?.[physical]) {
      this.owners[physical] = RETIRED_PAGE;
      return;
    }
    this.segmentFor(physical).fill(0);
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
  private prepareVersionPages(
    slot: number,
    offset: number,
    end: number,
    dirtySize?: number,
  ): () => void {
    if (!this.pageReaders || offset === end) return () => {};
    // A cold replacement's old size can exceed capacity; unbacked pages have no mapping or pin.
    const last = Math.min(Math.ceil(end / DATA_PAGE_BYTES), this.slots[this.at(slot, CAPACITY)]!);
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
        this.segmentFor(physical).set(this.segmentFor(previous));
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
  prepareVersionWrite(
    handle: FileHandle,
    offset: number,
    length: number,
    size: number,
  ): { rollback(): void; commit(): void } {
    const slot = this.slot(handle);
    this.lock(this.at(slot, FILE_LOCK));
    const capacity = this.slots[this.at(slot, CAPACITY)]!;
    let undo: (() => void) | undefined;
    try {
      this.allocate(slot, Math.ceil(size / DATA_PAGE_BYTES));
      undo = this.prepareVersionPages(slot, offset, offset + length);
    } catch (error) {
      this.trimCapacity(slot, capacity);
      throw error;
    } finally {
      this.unlock(this.at(slot, FILE_LOCK));
    }
    let active = true;
    return {
      commit: () => {
        active = false;
      },
      rollback: () => {
        if (!active) return;
        active = false;
        undo();
        this.trimCapacity(slot, capacity);
      },
    };
  }
  private trimCapacity(slot: number, needed: number): void {
    const capacity = this.slots[this.at(slot, CAPACITY)]!;
    for (let logical = needed; logical < capacity; logical++) {
      const entry = this.pageAt(slot, logical);
      this.detachVersionPage(this.pages[entry]! - 1);
      this.pages[entry] = 0;
    }
    this.slots[this.at(slot, CAPACITY)] = needed;
    this.trimPageTables(slot, needed);
  }
  static createBuffer(memoryBudget?: MemoryBudget): SharedArrayBuffer {
    if (!memoryBudget) return new SharedArrayBuffer(SHARED_ROOT_BYTES);
    const allocation = allocateStartupRoot(memoryBudget, SHARED_ROOT_BYTES);
    try {
      allocation.publish();
      return allocation.buffer;
    } catch (error) {
      allocation.cancel();
      throw error;
    }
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
  private requireBacking(slot: number, first: number, end: number): void {
    for (let logical = first; logical < end; logical++)
      this.segmentBuffer(this.pages[this.pageAt(slot, logical)]! - 1);
  }
  /** The page views of logical pages [first, end), resolved once and then used for the copy, so
   * resolving them before the first byte moves costs a read almost nothing. Throws
   * MissingSegmentError, with nothing copied, for a page this agent cannot reach. `views` is the
   * state's scratch array unless a read is already using it: a guest iovec getter can reenter
   * another read during the copy. */
  private sourcePages(slot: number, first: number, end: number, views: Uint8Array[]): void {
    const pages = this.pages;
    for (let index = 0; index < end - first; index++)
      views[index] = this.segmentFor(pages[this.pageAt(slot, first + index)]! - 1);
  }
  /** A write over reader-pinned pages copies each one to the lowest free page. Only the owner
   * can build the segment such a page may need, so any other agent checks here, before it
   * prepares anything, that its directory already holds every copy target. */
  private requireCopyBacking(slot: number, first: number, end: number): void {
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
  private hasPinnedPage(slot: number, first: number, end: number): boolean {
    if (!this.pageReaders) return false;
    for (let logical = first; logical < end; logical++)
      if (this.pageReaders[this.pages[this.pageAt(slot, logical)]! - 1]) return true;
    return false;
  }
  private segmentFor(page: number): Uint8Array {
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
  private findSlot(handle: FileHandle, create = false): number {
    if (!Number.isInteger(handle) || handle < 0 || handle >= 0x7ffffffe) return 0;
    const start = handle % (MAX_FILES - 1);
    let available = 0;
    for (let probe = 0; probe < MAX_FILES - 1; probe++) {
      const slot = ((start + probe) % (MAX_FILES - 1)) + 1;
      const key = Atomics.load(this.slots, this.at(slot, HANDLE));
      if (key === handle + 1) return slot;
      if (key <= 0 && !available) available = slot;
      // A matching tombstone ends this handle's probe chain, even after table saturation.
      if (key === 0 || key === -handle - 1) return create ? available : 0;
    }
    return create ? available : 0;
  }
  private slot(handle: FileHandle): number {
    const slot = this.findSlot(handle);
    if (!slot) throw new FilesystemError(8);
    return slot;
  }
  private at(slot: number, field: number): number {
    return slot * SLOT_WORDS + field;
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
  fileSlot(handle: FileHandle): number {
    const slot = this.findSlot(handle);
    return slot !== 0 && Atomics.load(this.slots, this.at(slot, 0)) === 1 ? slot : 0;
  }
  hasFile(handle: FileHandle): boolean {
    const slot = this.findSlot(handle);
    return slot !== 0 && Atomics.load(this.slots, this.at(slot, 0)) === 1;
  }
  isUnlinked(handle: FileHandle): boolean {
    const slot = this.findSlot(handle);
    return slot !== 0 && Atomics.load(this.slots, this.at(slot, UNLINKED)) !== 0;
  }
  /** Spin for a held lock. Only a contended caller checks revocation here; every acquirer
   * checks it once after its locks are held, so a revoked guest never proceeds under a lock. */
  private contend(
    cells: Int32Array,
    index: number,
    revoked: (() => boolean) | undefined,
    owner: number,
  ): void {
    for (;;) {
      if (revoked?.()) throw new FilesystemError(11);
      this.publication?.assertLive();
      this.onContention?.();
      if (Atomics.compareExchange(cells, index, 0, owner) === 0) return;
    }
  }
  private assertLockAccess(access: "data" | "activation" | "release"): void {
    if (access === "release") return;
    if (access === "activation") this.publication?.assertLive();
    else this.publication?.assertAccess();
  }
  private lock(
    index: number,
    revoked?: () => boolean,
    owner = this.lockOwner,
    access: "data" | "release" = "data",
  ): void {
    const global =
      (this.dirtyAdmission.enabled || !!this.publication || this.identities.active) &&
      this.globalOwner === undefined;
    if (global) this.globalLock(revoked, owner, false, access);
    else this.assertLockAccess(access);
    this.section?.enter();
    let held = false;
    try {
      if (Atomics.compareExchange(this.slots, index, 0, owner) !== 0)
        this.contend(this.slots, index, revoked, owner);
      held = true;
      if (revoked?.()) throw new FilesystemError(11);
      // Every owner operation on a file first applies the staged writes its clients committed,
      // so no owner path can serve, persist or reclaim that file's older bytes.
      if (this.staged.size) this.settleStaged((index - FILE_LOCK) / SLOT_WORDS);
      if (global) this.fileOwnsGlobal.add(index);
    } catch (error) {
      if (held) Atomics.compareExchange(this.slots, index, owner, 0);
      this.section?.exit();
      if (global) this.globalUnlock(owner);
      throw error;
    }
  }
  private unlock(index: number, owner = this.lockOwner): void {
    Atomics.compareExchange(this.slots, index, owner, 0);
    this.section?.exit();
    if (!this.fileOwnsGlobal.delete(index)) return;
    this.globalUnlock(owner);
  }
  private globalLock(
    revoked?: () => boolean,
    owner = this.lockOwner,
    nonblocking = false,
    access: "data" | "activation" | "release" = "data",
    revocation: "global" | "file" = "global",
  ): void {
    if (this.globalOwner === owner) {
      this.assertLockAccess(access);
      this.globalDepth++;
      return;
    }
    if (this.serviceMutation && owner === SERVICE_OWNER) {
      this.assertLockAccess(access);
      return;
    }
    this.section?.enter();
    let held = false;
    try {
      held = Atomics.compareExchange(this.cells, GLOBAL_LOCK, 0, owner) === 0;
      if (!held && nonblocking) throw new FilesystemError(6);
      if (!held) this.contend(this.cells, GLOBAL_LOCK, revoked, owner);
      held = true;
      if (revocation === "global" && revoked?.()) throw new FilesystemError(11);
      this.assertLockAccess(access);
      this.globalOwner = owner;
    } catch (error) {
      if (held) Atomics.compareExchange(this.cells, GLOBAL_LOCK, owner, 0);
      this.section?.exit();
      throw error;
    }
  }
  private globalUnlock(owner = this.lockOwner): void {
    if (this.globalDepth > 0) {
      this.globalDepth--;
      return;
    }
    if (this.serviceMutation) return;
    this.globalOwner = undefined;
    Atomics.compareExchange(this.cells, GLOBAL_LOCK, owner, 0);
    this.section?.exit();
  }
  activateResidentAuthority(): void {
    this.globalLock(undefined, this.lockOwner, false, "activation");
    try {
      this.publication!.activateResident();
    } finally {
      this.globalUnlock();
    }
  }
  beginServiceMutation(epoch: Int32Array, residentGrant = 0): void {
    this.globalLock();
    try {
      this.publication?.assertCurrent(residentGrant);
    } catch (error) {
      this.globalUnlock();
      throw error;
    }
    this.serviceMutation = true;
    Atomics.add(epoch, 0, 1);
  }
  endServiceMutation(epoch: Int32Array): void {
    Atomics.add(epoch, 0, 1);
    this.serviceMutation = false;
    this.globalUnlock();
  }
  get ownsServiceMutation(): boolean {
    return this.serviceMutation;
  }
  mutate<T>(
    epoch: Int32Array | undefined,
    revoked: (() => boolean) | undefined,
    fn: () => T,
    owner = this.lockOwner,
  ): T {
    this.globalLock(revoked, owner);
    if (epoch) Atomics.add(epoch, 0, 1);
    const previous = this.currentOwner;
    this.currentOwner = owner;
    try {
      this.publication?.assertCurrent();
      return fn();
    } finally {
      this.currentOwner = previous;
      if (epoch) Atomics.add(epoch, 0, 1);
      this.globalUnlock(owner);
    }
  }
  private time(slot: number, field: number): FileTime {
    return Atomics.load(this.times, (slot * SLOT_WORDS + field) / 2);
  }
  private setTime(slot: number, field: number, time: FileTime): void {
    Atomics.store(this.times, (slot * SLOT_WORDS + field) / 2, time);
  }
  /** Content changes set mtime and ctime together. */
  private setModified(slot: number, time: FileTime): void {
    this.setTime(slot, MTIME, time);
    this.setTime(slot, CTIME, time);
  }
  private storeTimes(slot: number, times: Pick<FileStat, "atime" | "mtime" | "ctime">): void {
    this.setTime(slot, ATIME, times.atime);
    this.setTime(slot, MTIME, times.mtime);
    this.setTime(slot, CTIME, times.ctime);
  }
  private sameTimes(slot: number, times: Pick<FileStat, "atime" | "mtime" | "ctime">): boolean {
    return (
      this.time(slot, ATIME) === times.atime &&
      this.time(slot, MTIME) === times.mtime &&
      this.time(slot, CTIME) === times.ctime
    );
  }
  /** Revision reads and increments are covered by the file lock, including the carry. */
  private getRevision(slot: number): number {
    const base = slot * SLOT_WORDS;
    return (
      (this.slots[base + REVISION_STATE]! >>> 1) * 0x100000000 +
      (this.slots[base + REVISION]! >>> 0)
    );
  }
  get changeSequence(): number {
    return Atomics.load(this.cells, CHANGE_SEQUENCE);
  }
  private changed(slot: number): void {
    const base = slot * SLOT_WORDS,
      low = this.slots[base + REVISION]!;
    this.slots[base + REVISION] = low + 1;
    if (low === -1) this.slots[base + REVISION_STATE] = this.slots[base + REVISION_STATE]! + 2;
    Atomics.add(this.cells, CHANGE_SEQUENCE, 1);
  }
  private residentBytes(): number {
    return Atomics.load(this.cells, USED_PAGES) * DATA_PAGE_BYTES;
  }
  private checkDirty(slot: number, size: number, resident = this.residentBytes()): void {
    this.dirtyAdmission.checkFile(
      resident,
      this.slots[this.at(slot, DIRTY_SIZE)]!,
      size,
      this.slots[this.at(slot, DIRTY_MARK)] !== 1,
    );
  }
  private dirty(slot: number, size = this.slots[this.at(slot, FILE_SIZE)]!): void {
    if (!this.dirtyAdmission.enabled) return;
    const previous = this.slots[this.at(slot, DIRTY_SIZE)]!;
    this.dirtyAdmission.file(
      this.residentBytes(),
      previous,
      size,
      this.slots[this.at(slot, DIRTY_MARK)] !== 1,
    );
    this.slots[this.at(slot, DIRTY_SIZE)] = Math.max(previous, size);
    this.slots[this.at(slot, DIRTY_MARK)] = 1;
  }
  checkDirtyGrowth(handle: FileHandle, size: number): void {
    this.checkDirty(this.slot(handle), size);
  }
  prepareDirtyMutation(files: ReadonlyMap<FileHandle, number>, namespace: number): void {
    let bytes = 0,
      metadata = 0;
    for (const [handle, size] of files) {
      const slot = this.slot(handle);
      this.checkDirty(slot, size);
      bytes += Math.max(0, size - this.slots[this.at(slot, DIRTY_SIZE)]!) * 2;
      if (this.slots[this.at(slot, DIRTY_MARK)] !== 1) metadata += DIRTY_NODE_UNITS;
    }
    this.dirtyAdmission.mutation(this.residentBytes(), namespace, bytes, metadata);
    for (const [handle, size] of files) {
      const slot = this.slot(handle);
      this.slots[this.at(slot, DIRTY_SIZE)] = Math.max(
        size,
        this.slots[this.at(slot, DIRTY_SIZE)]!,
      );
      this.slots[this.at(slot, DIRTY_MARK)] = 1;
    }
  }
  reconcileDirty(
    handles: Iterable<FileHandle>,
    namespace: number,
    dirtyNamespace: number,
    isDirty: (handle: FileHandle, kind: number, revision: number, dirtyMark: number) => boolean,
  ): void {
    if (!this.dirtyAdmission.enabled) return;
    let dirtyBytes = 0;
    let dirtyMetadata = 0;
    for (const handle of handles) {
      const slot = this.findSlot(handle);
      if (!slot) continue;
      if (this.staged.size && this.staged.has(slot)) this.settleUnderLock(slot);
      const base = slot * SLOT_WORDS;
      const kind = this.slots[base]!;
      if (!kind || this.slots[base + HANDLE] !== handle + 1) continue;
      const revision = this.getRevision(slot);
      const dirtyMark = this.slots[base + DIRTY_MARK]!;
      if (!isDirty(handle, kind, revision, dirtyMark)) {
        this.slots[base + DIRTY_SIZE] = 0;
        this.slots[base + DIRTY_MARK] = 0;
        continue;
      }
      if (kind === 1) {
        const resident = (this.slots[base + REVISION_STATE]! & RESIDENT) !== 0;
        const size = resident ? this.slots[base + FILE_SIZE]! : 0;
        this.slots[base + DIRTY_SIZE] = size;
        this.slots[base + DIRTY_MARK] = 1;
        dirtyBytes += size * 2;
      } else {
        this.slots[base + DIRTY_SIZE] = 0;
        this.slots[base + DIRTY_MARK] = 1;
      }
      dirtyMetadata += DIRTY_NODE_UNITS;
    }
    this.dirtyAdmission.reconcile(namespace, dirtyNamespace, dirtyBytes, dirtyMetadata);
  }
  private checkFile(slot: number, handle: FileHandle): void {
    if (this.slots[this.at(slot, HANDLE)] !== handle + 1) throw new FilesystemError(8);
    if (this.slots[this.at(slot, 0)] !== 1) throw new FilesystemError(31);
  }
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
  private allocate(slot: number, needed: number): void {
    const current = Atomics.load(this.slots, this.at(slot, CAPACITY));
    if (needed <= current) return;
    if (needed > MAX_FILE_PAGES) throw new RangeError("shared filesystem file is too large");
    const target = this.dirtyAdmission.enabled
      ? needed
      : Math.max(needed, Math.min(MAX_FILE_PAGES, Math.max(1, current * 2)));
    this.dirtyAdmission.resident(this.residentBytes() + (target - current) * DATA_PAGE_BYTES);
    const allocated: number[] = [];
    const rollback = () => {
      for (const physical of allocated) {
        this.segmentFor(physical).fill(0);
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
      for (const physical of allocated) this.segmentFor(physical).fill(0);
      this.reservePageTables(slot, current, current + allocated.length);
      for (let i = 0; i < allocated.length; i++)
        Atomics.store(this.pages, this.pageAt(slot, current + i), allocated[i]! + 1);
      Atomics.store(this.slots, this.at(slot, CAPACITY), current + allocated.length);
      Atomics.add(this.cells, USED_PAGES, allocated.length);
      this.trimPageTables(slot, current + allocated.length);
    } catch (error) {
      rollback();
      if (error instanceof RangeError)
        throw new FilesystemError(51, "shared filesystem segment allocation failed");
      throw error;
    }
  }
  private refreshRegistered(slot: number, stat: FileStat): boolean {
    if (!this.slots[this.at(slot, 0)] || this.slots[this.at(slot, INO)] !== stat.ino) return false;
    Atomics.store(this.slots, this.at(slot, NLINK), stat.nlink);
    if (this.slots[this.at(slot, MODE)] !== (stat.mode ?? -1)) {
      this.slots[this.at(slot, MODE)] = stat.mode ?? -1;
      this.changed(slot);
    }
    if (stat.kind === "directory" && !this.sameTimes(slot, stat)) {
      this.storeTimes(slot, stat);
      this.changed(slot);
    }
    return true;
  }
  register(
    handle: FileHandle,
    stat: FileStat,
    data?: Uint8Array,
    resident = true,
    identity?: FileIdentity,
  ): void {
    this.globalLock();
    try {
      const slot = this.findSlot(handle, true);
      if (!slot) throw new FilesystemError(51, "shared filesystem identity table exhausted");
      this.lock(this.at(slot, FILE_LOCK));
      let pinned = false;
      try {
        if (this.refreshRegistered(slot, stat)) return;
        this.dirtyAdmission.pin(1, this.residentBytes());
        pinned = true;
        const loaded = resident || stat.size === 0;
        if (stat.kind === "file" && loaded) {
          this.allocate(slot, Math.ceil(Math.max(data?.length ?? 0, stat.size) / DATA_PAGE_BYTES));
          if (data?.length) this.copyInto(slot, data, 0);
        }
        const previousKind = Atomics.exchange(
          this.slots,
          this.at(slot, 0),
          stat.kind === "file" ? 1 : stat.kind === "symlink" ? 3 : stat.kind === "socket" ? 4 : 2,
        );
        if (!previousKind) Atomics.add(this.cells, REGISTERED_SLOTS, 1);
        Atomics.store(this.slots, this.at(slot, FILE_SIZE), stat.size);
        Atomics.store(this.slots, this.at(slot, INO), stat.ino);
        Atomics.store(this.slots, this.at(slot, NLINK), stat.nlink);
        this.storeTimes(slot, stat);
        Atomics.store(this.slots, this.at(slot, MODE), stat.mode ?? -1);
        const floor =
          (this.cells[FREED_REVISION_HIGH]! >>> 0) * 0x100000000 +
          (this.cells[FREED_REVISION_LOW]! >>> 0);
        const revision = Math.max(this.getRevision(slot), floor) + 1;
        this.slots[this.at(slot, REVISION)] = revision >>> 0;
        this.slots[this.at(slot, REVISION_STATE)] =
          Math.floor(revision / 0x100000000) * 2 + (loaded ? RESIDENT : 0);
        if (identity) this.installIdentity(slot, identity);
        this.publishHandle(slot, handle);
      } catch (error) {
        if (pinned) this.dirtyAdmission.pin(-1, this.residentBytes());
        throw error;
      } finally {
        this.unlock(this.at(slot, FILE_LOCK));
      }
    } finally {
      this.globalUnlock();
    }
  }
  /** Waits for the global lock like stat() does: another owner's critical section is short, and
   * the owner's contention sweep reclaims a dead holder's lock. A non-blocking probe here failed
   * blocking descriptor reads with EAGAIN. revoked ends the wait for a cancelled request. */
  identity(handle: FileHandle, revoked?: () => boolean): FileIdentity | undefined {
    this.globalLock(revoked, this.lockOwner);
    try {
      const slot = this.findSlot(handle);
      if (!slot) return undefined;
      const id = readIdentityWords(this.slots, this.at(slot, FILE_ID));
      if (id === 0n) return undefined;
      return {
        id: id as FileId,
        version: readIdentityWords(this.slots, this.at(slot, FILE_VERSION)) as FileVersion,
      };
    } finally {
      this.globalUnlock();
    }
  }
  updateIdentity(handle: FileHandle, identity: FileIdentity): void {
    const slot = this.findSlot(handle);
    if (slot) this.installIdentity(slot, identity);
  }
  private installIdentity(slot: number, identity: FileIdentity): void {
    writeIdentityWords(this.slots, this.at(slot, FILE_ID), identity.id);
    writeIdentityWords(this.slots, this.at(slot, FILE_VERSION), identity.version);
  }
  private prepareIdentityVersion(
    slot: number,
    changed: boolean,
  ): PlannedIdentityRevision | undefined {
    if (!changed || this.identityGroup || !this.identities.active) return undefined;
    const id = readIdentityWords(this.slots, this.at(slot, FILE_ID));
    if (id === 0n) throw new FilesystemError(29, "missing shared file identity");
    const allocation = this.identities.stage();
    return { allocation, identity: { id: id as FileId, version: allocation.versions(1)[0]! } };
  }
  private commitIdentityVersion(slot: number, revision: PlannedIdentityRevision | undefined): void {
    if (!revision) return;
    this.identities.copyFrom(revision.allocation);
    this.installIdentity(slot, revision.identity);
    this.watch.change(revision.identity.id, this.slots[this.at(slot, MODE)]!);
  }
  private publicationFile(slot: number, revision: PlannedIdentityRevision | undefined) {
    const id = readIdentityWords(this.slots, this.at(slot, FILE_ID));
    if (id === 0n) throw new FilesystemError(29, "missing shared file identity");
    return {
      birthHistory: this.publication!.buffers.history,
      ino: this.slots[this.at(slot, INO)]!,
      id: id as FileId,
      version:
        revision?.identity.version ??
        (readIdentityWords(this.slots, this.at(slot, FILE_VERSION)) as FileVersion),
    };
  }
  /** Install persisted bytes without changing the file's metadata or dirty revision. */
  hydrate(handle: FileHandle, data: Uint8Array): void {
    this.globalLock();
    try {
      const slot = this.slot(handle);
      this.lock(this.at(slot, FILE_LOCK));
      try {
        this.checkFile(slot, handle);
        if (this.slots[this.at(slot, REVISION_STATE)]! & RESIDENT) return;
        if (data.length !== this.slots[this.at(slot, FILE_SIZE)])
          throw new RangeError("persisted file size does not match shared metadata");
        this.allocate(slot, Math.ceil(data.length / DATA_PAGE_BYTES));
        this.copyInto(slot, data, 0);
        this.slots[this.at(slot, REVISION_STATE)]! |= RESIDENT;
      } finally {
        this.unlock(this.at(slot, FILE_LOCK));
      }
    } finally {
      this.globalUnlock();
    }
  }
  isResident(handle: FileHandle): boolean {
    const slot = this.findSlot(handle);
    if (!slot) return false;
    this.lock(this.at(slot, FILE_LOCK));
    try {
      return (
        this.slots[this.at(slot, HANDLE)] === handle + 1 &&
        this.slots[this.at(slot, 0)] === 1 &&
        (this.slots[this.at(slot, REVISION_STATE)]! & RESIDENT) !== 0
      );
    } finally {
      this.unlock(this.at(slot, FILE_LOCK));
    }
  }
  /** Publishes a registered slot's handle, then adds the slot to this state's index. */
  private publishHandle(slot: number, handle: FileHandle): void {
    Atomics.store(this.slots, this.at(slot, HANDLE), handle + 1);
    if (!this.registeredIndex || this.registeredIndex.has(slot)) return;
    this.registeredIndex.add(slot);
    this.registeredOrder = undefined;
  }
  /** Bounded by the resident identity table, not the size of the persisted namespace. In slot
   * order. Another agent's registration, or one racing this read, makes the indexed count differ
   * from the header's, and then the whole table is walked and the index rebuilt. */
  registeredHandles(): FileHandle[] {
    const expected = Atomics.load(this.cells, REGISTERED_SLOTS);
    const indexed = this.indexedHandles();
    if (indexed?.length === expected) return indexed;
    const handles: FileHandle[] = [];
    const index = new Set<number>();
    for (let slot = 1; slot < MAX_FILES; slot++) {
      const handle = Atomics.load(this.slots, this.at(slot, HANDLE)) - 1;
      if (handle < 0) continue;
      handles.push(handle);
      index.add(slot);
    }
    this.registeredIndex = index;
    this.registeredOrder = undefined;
    return handles;
  }
  private indexedHandles(): FileHandle[] | undefined {
    const index = this.registeredIndex;
    if (!index) return undefined;
    const order = (this.registeredOrder ??= Array.from(index).sort((a, b) => a - b));
    const handles: FileHandle[] = [];
    for (const slot of order) {
      const handle = Atomics.load(this.slots, this.at(slot, HANDLE)) - 1;
      if (handle >= 0) handles.push(handle);
      else {
        index.delete(slot);
        this.registeredOrder = undefined;
      }
    }
    return handles;
  }
  revision(
    handle: FileHandle,
    nonblocking = false,
    revoked?: () => boolean,
    owner = this.lockOwner,
  ): number | undefined {
    return this.current(nonblocking, revoked, owner, () =>
      this.revisionLocked(handle, nonblocking, revoked, owner),
    );
  }
  private revisionLocked(
    handle: FileHandle,
    nonblocking: boolean,
    revoked: (() => boolean) | undefined,
    owner: number,
  ): number | undefined {
    const slot = this.findSlot(handle);
    if (!slot) return undefined;
    const lock = this.at(slot, FILE_LOCK);
    this.section?.enter();
    try {
      if (Atomics.compareExchange(this.slots, lock, 0, owner) !== 0) {
        if (nonblocking) throw new FilesystemError(6);
        this.contend(this.slots, lock, revoked, owner);
      }
    } catch (error) {
      this.section?.exit();
      throw error;
    }
    try {
      if (revoked?.()) throw new FilesystemError(11);
      return this.slots[this.at(slot, HANDLE)] === handle + 1 && this.slots[this.at(slot, 0)]
        ? this.getRevision(slot)
        : undefined;
    } finally {
      this.unlock(this.at(slot, FILE_LOCK), owner);
    }
  }
  /** One file lock covers the bytes, stat and revision; the returned bytes are an owned copy. */
  snapshot(handle: FileHandle): SharedFileSnapshot | undefined {
    const slot = this.findSlot(handle);
    if (!slot) return undefined;
    this.lock(this.at(slot, FILE_LOCK));
    try {
      const base = slot * SLOT_WORDS;
      if (
        this.slots[base + HANDLE] !== handle + 1 ||
        this.slots[base] !== 1 ||
        !(this.slots[base + REVISION_STATE]! & RESIDENT)
      )
        return undefined;
      const stat: FileStat = {
        kind: "file",
        ino: this.slots[base + INO]!,
        nlink: this.slots[base + NLINK]! >>> 0,
        size: this.slots[base + FILE_SIZE]!,
        atime: this.time(slot, ATIME),
        mtime: this.time(slot, MTIME),
        ctime: this.time(slot, CTIME),
        ...this.modeField(slot),
      };
      const data = new Uint8Array(stat.size);
      for (let position = 0; position < data.length; position += DATA_PAGE_BYTES) {
        const count = Math.min(DATA_PAGE_BYTES, data.length - position);
        const page = this.segmentFor(
          this.pages[this.pageAt(slot, position / DATA_PAGE_BYTES)]! - 1,
        );
        data.set(count === DATA_PAGE_BYTES ? page : page.subarray(0, count), position);
      }
      return { stat, data, revision: this.getRevision(slot) };
    } finally {
      this.unlock(this.at(slot, FILE_LOCK));
    }
  }
  /** Eviction may discard a linked file only after its exact revision has been persisted.
   * Service-owned references include transient client cache entries, not just open descriptors. */
  evict(handle: FileHandle, revision: number): boolean {
    this.globalLock();
    try {
      const slot = this.findSlot(handle);
      if (!slot) return false;
      this.lock(this.at(slot, FILE_LOCK));
      try {
        if (
          this.slots[this.at(slot, HANDLE)] !== handle + 1 ||
          !this.slots[this.at(slot, 0)] ||
          this.slots[this.at(slot, REFS)] !== 0 ||
          this.getRevision(slot) !== revision
        )
          return false;
        this.freeLocked(slot);
        return true;
      } finally {
        this.unlock(this.at(slot, FILE_LOCK));
      }
    } finally {
      this.globalUnlock();
    }
  }
  /** Drop a persisted payload without revoking open or transient cached identities. */
  unload(handle: FileHandle, revision: number): boolean {
    this.globalLock();
    try {
      const slot = this.findSlot(handle);
      if (!slot) return false;
      this.lock(this.at(slot, FILE_LOCK));
      try {
        if (
          this.slots[this.at(slot, HANDLE)] !== handle + 1 ||
          this.slots[this.at(slot, 0)] !== 1 ||
          this.getRevision(slot) !== revision
        )
          return false;
        this.freePagesLocked(slot);
        if (this.slots[this.at(slot, FILE_SIZE)])
          this.slots[this.at(slot, REVISION_STATE)]! &= ~RESIDENT;
        return true;
      } finally {
        this.unlock(this.at(slot, FILE_LOCK));
      }
    } finally {
      this.globalUnlock();
    }
  }
  info(
    handle: FileHandle,
    revoked?: () => boolean,
    owner = this.lockOwner,
  ): SharedFileInfo | undefined {
    return this.current(false, revoked, owner, () => this.infoLocked(handle, revoked, owner));
  }
  private infoLocked(
    handle: FileHandle,
    revoked?: () => boolean,
    owner = this.lockOwner,
  ): SharedFileInfo | undefined {
    const slot = this.findSlot(handle);
    if (!slot) return undefined;
    this.lock(this.at(slot, FILE_LOCK), revoked, owner);
    try {
      if (
        Atomics.load(this.slots, this.at(slot, HANDLE)) !== handle + 1 ||
        Atomics.load(this.slots, this.at(slot, 0)) !== 1
      )
        return undefined;
      return {
        kind: "file",
        ino: Atomics.load(this.slots, this.at(slot, INO)),
        nlink: Atomics.load(this.slots, this.at(slot, NLINK)) >>> 0,
        size: Atomics.load(this.slots, this.at(slot, FILE_SIZE)),
        atime: this.time(slot, ATIME),
        mtime: this.time(slot, MTIME),
        ctime: this.time(slot, CTIME),
        ...this.modeField(slot),
        capacity: Atomics.load(this.slots, this.at(slot, CAPACITY)) * DATA_PAGE_BYTES,
      };
    } finally {
      this.unlock(this.at(slot, FILE_LOCK), owner);
    }
  }
  stat(handle: FileHandle, revoked?: () => boolean, owner = this.lockOwner): FileStat | undefined {
    return this.current(false, revoked, owner, () => this.statLocked(handle, revoked, owner));
  }
  private statLocked(
    handle: FileHandle,
    revoked?: () => boolean,
    owner = this.lockOwner,
  ): FileStat | undefined {
    const slot = this.findSlot(handle);
    if (!slot) return undefined;
    this.lock(this.at(slot, FILE_LOCK), revoked, owner);
    try {
      const kind = Atomics.load(this.slots, this.at(slot, 0));
      if (!kind || Atomics.load(this.slots, this.at(slot, HANDLE)) !== handle + 1) return undefined;
      return {
        kind: kind === 1 ? "file" : kind === 3 ? "symlink" : kind === 4 ? "socket" : "directory",
        ino: Atomics.load(this.slots, this.at(slot, INO)),
        nlink: Atomics.load(this.slots, this.at(slot, NLINK)) >>> 0,
        size: kind !== 2 ? Atomics.load(this.slots, this.at(slot, FILE_SIZE)) : 0,
        atime: this.time(slot, ATIME),
        mtime: this.time(slot, MTIME),
        ctime: this.time(slot, CTIME),
        ...this.modeField(slot),
      };
    } finally {
      this.unlock(this.at(slot, FILE_LOCK), owner);
    }
  }
  /** A name change of the inode. The tree records the same ctime for persistence, so the
   * revision, and with it the persisted payload, stays unchanged. */
  setNlink(handle: FileHandle, nlink: number, ctime: FileTime): void {
    const slot = this.findSlot(handle);
    if (!slot) return;
    this.lock(this.at(slot, FILE_LOCK));
    try {
      if (this.slots[this.at(slot, HANDLE)] !== handle + 1) return;
      Atomics.store(this.slots, this.at(slot, NLINK), nlink);
      this.setTime(slot, CTIME, ctime);
    } finally {
      this.unlock(this.at(slot, FILE_LOCK));
    }
  }
  private modeField(slot: number): Pick<FileStat, "mode"> {
    const mode = Atomics.load(this.slots, this.at(slot, MODE));
    return mode < 0 ? {} : { mode };
  }
  private checkAccess(slot: number, access: number): void {
    const mode = this.slots[this.at(slot, MODE)]!;
    if (mode >= 0 && ((mode >>> 6) & access) !== access) throw new FilesystemError(2);
  }
  setMode(
    handle: FileHandle,
    mode: number,
    ctime = fileTimeNow(),
    expectedVersion?: bigint,
  ): number {
    const slot = this.slot(handle);
    this.lock(this.at(slot, FILE_LOCK));
    try {
      if (this.slots[this.at(slot, HANDLE)] !== handle + 1) throw new FilesystemError(8);
      if (
        expectedVersion !== undefined &&
        readIdentityWords(this.slots, this.at(slot, FILE_VERSION)) !== expectedVersion
      )
        return 6;
      const changed = this.slots[this.at(slot, MODE)] !== mode;
      const version = this.prepareIdentityVersion(slot, changed);
      if (!changed) return 0;
      this.dirty(slot);
      this.slots[this.at(slot, MODE)] = mode;
      this.setTime(slot, CTIME, ctime);
      this.changed(slot);
      this.commitIdentityVersion(slot, version);
      return 0;
    } finally {
      this.unlock(this.at(slot, FILE_LOCK));
    }
  }
  private copyInto(slot: number, source: Uint8Array, offset: number): void {
    let at = offset;
    for (let sourceAt = 0; sourceAt < source.length;) {
      const logical = Math.floor(at / DATA_PAGE_BYTES);
      const page = Atomics.load(this.pages, this.pageAt(slot, logical)) - 1;
      const inPage = at % DATA_PAGE_BYTES;
      const count = Math.min(source.length - sourceAt, DATA_PAGE_BYTES - inPage);
      this.segmentFor(page).set(source.subarray(sourceAt, sourceAt + count), inPage);
      at += count;
      sourceAt += count;
    }
  }
  read(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    revoked?: () => boolean,
    owner = this.lockOwner,
  ): number {
    const slot = this.slot(handle);
    this.lock(this.at(slot, FILE_LOCK), revoked, owner);
    try {
      this.checkFile(slot, handle);
      this.checkAccess(slot, 4);
      if (!(this.slots[this.at(slot, REVISION_STATE)]! & RESIDENT))
        throw new MissingDataError("shared filesystem file has not been loaded");
      const size = Atomics.load(this.slots, this.at(slot, FILE_SIZE));
      let total = 0;
      for (const chunk of chunks) {
        let at = 0;
        while (at < chunk.length && offset + total < size) {
          const position = offset + total;
          const page =
            Atomics.load(this.pages, this.pageAt(slot, Math.floor(position / DATA_PAGE_BYTES))) - 1;
          const inPage = position % DATA_PAGE_BYTES;
          const count = Math.min(chunk.length - at, size - position, DATA_PAGE_BYTES - inPage);
          chunk.set(this.segmentFor(page).subarray(inPage, inPage + count), at);
          at += count;
          total += count;
        }
        if (at < chunk.length) break;
      }
      return total;
    } finally {
      this.unlock(this.at(slot, FILE_LOCK), owner);
    }
  }
  /** Read mode, size, and file identity under one file lock for canonical executable admission. */
  executableMetadata(
    handle: FileHandle,
    revoked?: () => boolean,
    owner = this.lockOwner,
  ):
    | {
        readonly mode: number;
        readonly size: number;
        readonly id: FileId;
        readonly version: FileVersion;
      }
    | undefined {
    const slot = this.findSlot(handle);
    if (!slot) return undefined;
    this.lock(this.at(slot, FILE_LOCK), revoked, owner);
    try {
      const base = slot * SLOT_WORDS;
      if (this.slots[base + HANDLE] !== handle + 1 || this.slots[base] !== 1) return undefined;
      const id = readIdentityWords(this.slots, base + FILE_ID);
      if (id === 0n) return undefined;
      const mode = Atomics.load(this.slots, base + MODE);
      return {
        mode: mode < 0 ? 0o600 : mode,
        size: Atomics.load(this.slots, base + FILE_SIZE),
        id: id as FileId,
        version: readIdentityWords(this.slots, base + FILE_VERSION) as FileVersion,
      };
    } finally {
      this.unlock(this.at(slot, FILE_LOCK), owner);
    }
  }
  /** Copy a byte range only while handle, execute mode, and exact file revision still match. */
  readExecutableRange(
    handle: FileHandle,
    expectedId: FileId,
    expectedVersion: FileVersion,
    offset: number,
    length: number,
    revoked?: () => boolean,
    owner = this.lockOwner,
  ): Uint8Array<ArrayBuffer> | undefined {
    const slot = this.findSlot(handle);
    if (!slot) return undefined;
    this.lock(this.at(slot, FILE_LOCK), revoked, owner);
    try {
      return this.copyExecutableRangeLocked(
        slot,
        handle,
        expectedId,
        expectedVersion,
        offset,
        length,
      );
    } finally {
      this.unlock(this.at(slot, FILE_LOCK), owner);
    }
  }
  private copyExecutableRangeLocked(
    slot: number,
    handle: FileHandle,
    expectedId: FileId,
    expectedVersion: FileVersion,
    offset: number,
    length: number,
  ): Uint8Array<ArrayBuffer> | undefined {
    const base = slot * SLOT_WORDS;
    if (this.slots[base + HANDLE] !== handle + 1 || this.slots[base] !== 1) return undefined;
    if (!(this.slots[base + REVISION_STATE]! & RESIDENT))
      throw new MissingDataError("shared filesystem file has not been loaded");
    const mode = Atomics.load(this.slots, base + MODE);
    if (mode >= 0 && (mode & 0o100) === 0) return undefined;
    const id = readIdentityWords(this.slots, base + FILE_ID);
    const version = readIdentityWords(this.slots, base + FILE_VERSION);
    if (id !== expectedId || version !== expectedVersion) return undefined;
    const size = Atomics.load(this.slots, base + FILE_SIZE);
    if (offset < 0 || length < 0 || offset > size || length > size - offset) return undefined;
    const out = new Uint8Array(length);
    let copied = 0;
    while (copied < length) {
      const position = offset + copied;
      const page =
        Atomics.load(this.pages, this.pageAt(slot, Math.floor(position / DATA_PAGE_BYTES))) - 1;
      const inPage = position % DATA_PAGE_BYTES;
      const count = Math.min(length - copied, DATA_PAGE_BYTES - inPage);
      out.set(this.segmentFor(page).subarray(inPage, inPage + count), copied);
      copied += count;
    }
    return out;
  }
  /* Direct client paths. A live file's size, timestamp and page entries below its size change only
   * under its file lock; capacity and the page entries above it change only under the global lock.
   * Each direct path holds the lock covering every field it touches, so it uses plain Int32 reads
   * and writes (aligned, never torn) ordered by the lock's acquiring and releasing atomics. Lock
   * words, the epoch and revocation stay atomic. */
  /** Client read of an open file from its cached slot: one file lock, one revocation check after
   * locking, then a coherent copy straight into the guest iovecs. Every size change holds the
   * same lock, so the copy is the file's content at one instant. */
  current<T>(
    nonblocking: boolean,
    revoked: (() => boolean) | undefined,
    owner: number,
    read: () => T,
  ): T {
    if (!this.publication) return read();
    if ((this.serviceMutation && owner === SERVICE_OWNER) || this.currentOwner === owner) {
      this.publication?.assertLive();
      this.publication?.assertAccess();
      return read();
    }
    this.globalLock(revoked, owner, nonblocking);
    try {
      this.publication?.assertCurrent();
      return read();
    } finally {
      this.globalUnlock(owner);
    }
  }

  directRead(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    revoked: () => boolean,
    owner: number,
    nonblocking = false,
  ): number {
    return this.current(nonblocking, revoked, owner, () =>
      this.directReadLocked(slot, handle, chunks, offset, revoked, owner, nonblocking),
    );
  }
  private directReadLocked(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    revoked: () => boolean,
    owner: number,
    nonblocking = false,
  ): number {
    const slots = this.slots,
      base = slot * SLOT_WORDS,
      lock = base + FILE_LOCK;
    this.section?.enter();
    try {
      if (Atomics.compareExchange(slots, lock, 0, owner) !== 0) {
        if (nonblocking) throw new FilesystemError(6);
        this.contend(slots, lock, revoked, owner);
      }
    } catch (error) {
      this.section?.exit();
      throw error;
    }
    try {
      if (revoked()) throw new FilesystemError(11);
      if (slots[base + HANDLE] !== handle + 1) throw new FilesystemError(8);
      this.checkAccess(slot, 4);
      if (!(slots[base + REVISION_STATE]! & RESIDENT))
        throw new MissingDataError("shared filesystem file has not been loaded");
      let requested = 0;
      for (let i = 0; i < chunks.length; i++) requested += chunks[i]!.length;
      // Resolve every source page before the first destination byte changes: a range can start
      // in a segment this agent holds and end in one it lacks. Bytes at or past the end of the
      // file need no backing, so an empty read and a read at EOF never ask for a segment.
      const size = Math.min(slots[base + FILE_SIZE]!, offset + requested);
      if (size <= offset) return 0;
      const first = Math.floor(offset / DATA_PAGE_BYTES);
      const scratch = !this.readViewsBusy;
      const views = scratch ? this.readViews : [];
      this.sourcePages(slot, first, Math.ceil(size / DATA_PAGE_BYTES), views);
      if (scratch) this.readViewsBusy = true;
      try {
        return this.copyPages(views, first, chunks, offset, size);
      } finally {
        if (scratch) this.readViewsBusy = false;
      }
    } finally {
      Atomics.compareExchange(slots, lock, owner, 0);
      this.section?.exit();
    }
  }
  /** Copies file bytes [offset, size) from resolved page views into the iovecs. */
  private copyPages(
    views: readonly Uint8Array[],
    first: number,
    chunks: readonly Uint8Array[],
    offset: number,
    size: number,
  ): number {
    let position = offset;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!,
        length = chunk.length;
      let at = 0;
      while (at < length && position < size) {
        const inPage = position % DATA_PAGE_BYTES;
        const count = Math.min(length - at, size - position, DATA_PAGE_BYTES - inPage);
        const page = views[(position - inPage) / DATA_PAGE_BYTES - first]!;
        copyBytes.call(
          chunk,
          count === DATA_PAGE_BYTES ? page : page.subarray(inPage, inPage + count),
          at,
        );
        at += count;
        position += count;
      }
      if (at < length) break;
    }
    return position - offset;
  }
  private readyGlobal(revoked: () => boolean, owner: number): boolean {
    try {
      this.globalLock(revoked, owner, true);
      return true;
    } catch (error) {
      if (error instanceof FilesystemError && error.errno === 6) return false;
      throw error;
    }
  }
  /** Probe without spinning or changing file data. True means ready, false means lock contention,
   * and undefined requests hydration. The same locks gate a successful retry. */
  directReadiness(
    slot: number,
    handle: FileHandle,
    writing: boolean,
    revoked: () => boolean,
    owner: number,
  ): boolean | undefined {
    this.section?.enter();
    const lock = slot * SLOT_WORDS + FILE_LOCK;
    let global = false,
      file = false;
    try {
      if (revoked()) throw new FilesystemError(11);
      if (writing || this.publication) {
        global = this.readyGlobal(revoked, owner);
        if (!global) return false;
      }
      file = Atomics.compareExchange(this.slots, lock, 0, owner) === 0;
      if (!file) return false;
      if (this.slots[slot * SLOT_WORDS + HANDLE] !== handle + 1) throw new FilesystemError(8);
      return this.slots[slot * SLOT_WORDS + REVISION_STATE]! & RESIDENT ? true : undefined;
    } finally {
      if (file) Atomics.compareExchange(this.slots, lock, owner, 0);
      if (global) this.globalUnlock(owner);
      this.section?.exit();
    }
  }
  private copyChunks(slot: number, chunks: readonly Uint8Array[], offset: number): void {
    const pages = this.pages;
    let position = offset;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!,
        length = chunk.length;
      for (let at = 0; at < length;) {
        const inPage = position % DATA_PAGE_BYTES;
        const count = Math.min(length - at, DATA_PAGE_BYTES - inPage);
        const page = this.segmentFor(
          pages[this.pageAt(slot, (position - inPage) / DATA_PAGE_BYTES)]! - 1,
        );
        // A fixed-length source view never changes length; build sub-views without species lookup.
        page.set(
          count === length ? chunk : new Uint8Array(chunk.buffer, chunk.byteOffset + at, count),
          inPage,
        );
        at += count;
        position += count;
      }
    }
  }
  /** Client in-capacity write at offset, or append at EOF, under one global mutation (odd epoch)
   * and one file lock, with one revocation check once both are held. Returns the end offset, or
   * the negated size the service must grow to after both locks exit. Sources must be fixed-length
   * views; callers reject negative offsets. */
  private direct(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    append: boolean,
    offset: number,
    total: number,
    epoch: Int32Array,
    revoked: () => boolean,
    owner: number,
    nonblocking = false,
    admission?: PublicationAdmission,
  ): number {
    const slots = this.slots,
      base = slot * SLOT_WORDS,
      lock = base + FILE_LOCK;
    this.globalLock(revoked, owner, nonblocking, "data", "file");
    Atomics.add(epoch, 0, 1);
    try {
      if (Atomics.compareExchange(slots, lock, 0, owner) !== 0) {
        if (nonblocking) throw new FilesystemError(6);
        this.contend(slots, lock, revoked, owner);
      }
      try {
        if (revoked()) throw new FilesystemError(11);
        if (slots[base + HANDLE] !== handle + 1) throw new FilesystemError(8);
        this.checkAccess(slot, 2);
        const size = slots[base + FILE_SIZE]!;
        const at = append ? size : offset;
        this.publication?.assertCurrent();
        if (this.publication && !admission)
          throw new FilesystemError(28, "publication admission required");
        if (!total) {
          if (this.publication && admission) {
            this.publication.verifyAdmission(
              admission,
              append ? { kind: "append", handle } : { kind: "write", handle, offset },
              new Uint8Array(),
            );
            this.publication.commit(
              this.publication.prepare(
                admission,
                append ? { kind: "append", written: 0, offset: at } : { kind: "number", value: 0 },
                [],
              ),
            );
          }
          return at;
        }
        const end = at + total;
        if (
          !(slots[base + REVISION_STATE]! & RESIDENT) ||
          end > slots[base + CAPACITY]! * DATA_PAGE_BYTES
        )
          return -Math.max(1, end);
        // Resolve every target page, and every page a reader-pinned target would be copied to,
        // before dirty admission, identity or publication preparation and the first byte. A
        // miss then means nothing happened, and the caller takes the write to the owner.
        const first = Math.floor(at / DATA_PAGE_BYTES),
          last = Math.ceil(end / DATA_PAGE_BYTES);
        this.requireBacking(slot, first, last);
        this.requireCopyBacking(slot, first, last);
        this.checkDirty(slot, Math.max(size, end));
        const mtime = Date.now();
        const identity = this.prepareIdentityVersion(slot, true);
        const prepared = this.prepareDirectPublication(
          slot,
          chunks,
          append,
          at,
          end,
          size,
          mtime,
          identity,
          admission,
        );
        this.prepareVersionPages(slot, at, end, Math.max(size, end));
        this.dirty(slot, Math.max(size, end));
        this.commitDirectBytes(
          slot,
          prepared ? [prepared.bytes] : chunks,
          at,
          end,
          size,
          mtime,
          prepared?.publication,
          identity,
        );
        return end;
      } finally {
        Atomics.compareExchange(slots, lock, owner, 0);
      }
    } finally {
      Atomics.add(epoch, 0, 1);
      this.globalUnlock(owner);
    }
  }
  private commitDirectBytes(
    slot: number,
    chunks: readonly Uint8Array[],
    at: number,
    end: number,
    size: number,
    mtime: number,
    publication?: PreparedPublication,
    identity?: PlannedIdentityRevision,
  ): void {
    const base = slot * SLOT_WORDS;
    try {
      this.copyChunks(slot, chunks, at);
      if (end > size) this.slots[base + FILE_SIZE] = end;
      this.setModified(slot, msFileTime(mtime));
      this.changed(slot);
      this.commitIdentityVersion(slot, identity);
      if (publication) this.publication!.commit(publication);
    } catch (error) {
      // Once a byte may have changed, failure is unknown, never a no-effect retry.
      this.publication?.stop();
      throw error;
    }
  }
  private prepareDirectPublication(
    slot: number,
    chunks: readonly Uint8Array[],
    append: boolean,
    at: number,
    end: number,
    oldSize: number,
    mtime: number,
    identity: PlannedIdentityRevision | undefined,
    admission?: PublicationAdmission,
  ): { publication: PreparedPublication; bytes: Uint8Array } | undefined {
    const domain = this.publication;
    if (!domain) return;
    if (!admission) throw new FilesystemError(28, "publication admission required");
    if (end - at > domain.limits.inputBytes)
      throw new FilesystemError(6, "publication input bound exceeded");
    const bytes = new Uint8Array(end - at);
    let offset = 0;
    for (const chunk of chunks) {
      typedArraySet(bytes, chunk, offset);
      offset += chunk.length;
    }
    domain.verifyAdmission(
      admission,
      append
        ? { kind: "append", handle: this.slots[slot * SLOT_WORDS + HANDLE]! - 1 }
        : { kind: "write", handle: this.slots[slot * SLOT_WORDS + HANDLE]! - 1, offset: at },
      bytes,
    );
    const file = this.publicationFile(slot, identity);
    const publication = domain.prepare(
      admission,
      append
        ? { kind: "append", written: bytes.length, offset: end }
        : { kind: "number", value: bytes.length },
      [
        {
          kind: "bytes",
          file,
          offset: at,
          bytes,
          size: Math.max(oldSize, end),
          version: domain.nextContentVersion(file.ino),
        },
        { kind: "metadata", file, mode: this.slots[slot * SLOT_WORDS + MODE]!, mtime },
      ],
    );
    return { publication, bytes };
  }
  directWrite(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    total: number,
    epoch: Int32Array,
    revoked: () => boolean,
    owner: number,
    nonblocking = false,
    admission?: PublicationAdmission,
  ): number | undefined {
    return this.direct(
      slot,
      handle,
      chunks,
      false,
      offset,
      total,
      epoch,
      revoked,
      owner,
      nonblocking,
      admission,
    ) < 0
      ? undefined
      : total;
  }
  directAppend(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    total: number,
    epoch: Int32Array,
    revoked: () => boolean,
    owner: number,
    nonblocking = false,
    admission?: PublicationAdmission,
  ): { written: number; offset: number } | number {
    const end = this.direct(
      slot,
      handle,
      chunks,
      true,
      0,
      total,
      epoch,
      revoked,
      owner,
      nonblocking,
      admission,
    );
    return end < 0 ? -end : { written: total, offset: end };
  }
  /** Client commit of a write the owner has staged, for target pages in a segment this agent
   * lacks. It runs under the same nonblocking locks, odd epoch and data section as a direct
   * write and touches only attached metadata: the commit point hands the stage to the owner by
   * exchanging its state from Complete to Committed, then clears the file's resident bit. That
   * bit already sends every direct read, write and readiness probe to the owner, and the owner
   * copies the staged bytes into the file's existing pages before it serves anything. So the
   * write is visible from the call that returns its count, needs no free page, and does not
   * depend on what the file held when it was staged.
   *
   * Returns the end offset, or undefined when nothing was committed and the stage has to be
   * prepared again: the owner withdrew it, the file is not resident (another agent's commit is
   * waiting for the owner, or the file is not loaded), the end no longer fits the capacity, or
   * a target page became reader-pinned. Lock contention throws errno 6 and keeps the stage. */
  commitStagedWrite(
    slot: number,
    handle: FileHandle,
    cells: Int32Array,
    bytes: Uint8Array,
    append: boolean,
    offset: number,
    epoch: Int32Array,
    revoked: () => boolean,
    owner: number,
    admission?: PublicationAdmission,
  ): number | undefined {
    const slots = this.slots,
      base = slot * SLOT_WORDS,
      lock = base + FILE_LOCK;
    this.globalLock(revoked, owner, true, "data", "file");
    Atomics.add(epoch, 0, 1);
    try {
      if (Atomics.compareExchange(slots, lock, 0, owner) !== 0) throw new FilesystemError(6);
      try {
        if (revoked()) throw new FilesystemError(11);
        if (slots[base + HANDLE] !== handle + 1) throw new FilesystemError(8);
        this.checkAccess(slot, 2);
        this.publication?.assertCurrent();
        if (this.publication && !admission)
          throw new FilesystemError(28, "publication admission required");
        if (Atomics.load(cells, STAGE_STATE) !== State.Complete) return undefined;
        const size = slots[base + FILE_SIZE]!;
        const at = append ? size : offset;
        const end = at + bytes.length;
        if (
          !(slots[base + REVISION_STATE]! & RESIDENT) ||
          end > slots[base + CAPACITY]! * DATA_PAGE_BYTES
        )
          return undefined;
        const first = Math.floor(at / DATA_PAGE_BYTES),
          last = Math.ceil(end / DATA_PAGE_BYTES);
        // The owner applies in place, so a pinned page has to be relocated by a new stage.
        if (this.hasPinnedPage(slot, first, last)) return undefined;
        this.checkDirty(slot, Math.max(size, end));
        const mtime = Date.now();
        const identity = this.prepareIdentityVersion(slot, true);
        const prepared = this.prepareDirectPublication(
          slot,
          [bytes],
          append,
          at,
          end,
          size,
          mtime,
          identity,
          admission,
        );
        this.dirty(slot, Math.max(size, end));
        // Commit point. The owner's withdrawal is the opposing exchange from the same value,
        // so exactly one of them wins and a lost race here has changed no file state.
        Atomics.store(cells, STAGE_POSITION, at);
        if (
          Atomics.compareExchange(cells, STAGE_STATE, State.Complete, State.Committed) !==
          State.Complete
        )
          return undefined;
        try {
          // The revision moves before the gate closes. If this agent dies between the two, the
          // owner finds a committed stage on a resident file and finishes the write itself; at
          // every later point the revision has already moved. Applied bytes are never left
          // under an old revision.
          this.changed(slot);
          slots[base + REVISION_STATE] = slots[base + REVISION_STATE]! & ~RESIDENT;
          if (end > size) slots[base + FILE_SIZE] = end;
          this.setModified(slot, msFileTime(mtime));
          this.commitIdentityVersion(slot, identity);
          if (prepared) this.publication!.commit(prepared.publication);
        } catch (error) {
          // The write is committed; a failure after that point is unknown, never a retry.
          this.publication?.stop();
          throw error;
        }
        return end;
      } finally {
        Atomics.compareExchange(slots, lock, owner, 0);
      }
    } finally {
      Atomics.add(epoch, 0, 1);
      this.globalUnlock(owner);
    }
  }
  /** Owner only. Records a write for a client that cannot reach the target pages itself, and
   * leaves the file so that client can commit without the owner: capacity covers the end and,
   * with page retention on, no target page is reader-pinned. The file's bytes, size, timestamp
   * and revision do not change, and the staged bytes take no filesystem page: they stay in this
   * private record until that client commits and the owner applies them. */
  stageWrite(
    handle: FileHandle,
    offset: number,
    append: boolean,
    bytes: Uint8Array,
    cells: Int32Array,
  ): StagedWrite {
    if (this.lockOwner !== SERVICE_OWNER)
      throw new FilesystemError(58, "only the filesystem owner stages writes");
    if (!Number.isSafeInteger(offset) || offset < 0 || !bytes.length) throw new FilesystemError(28);
    this.globalLock();
    try {
      const slot = this.slot(handle);
      this.checkFile(slot, handle);
      this.checkAccess(slot, 2);
      const at = append ? this.slots[this.at(slot, FILE_SIZE)]! : offset;
      const end = at + bytes.length;
      this.growLocked(handle, end);
      this.prepareVersionWrite(handle, at, bytes.length, end).commit();
      const stage: StagedWrite = { slot, handle, cells, bytes };
      const stages = this.staged.get(slot);
      if (stages) stages.push(stage);
      else this.staged.set(slot, [stage]);
      return stage;
    } finally {
      this.globalUnlock();
    }
  }
  /** Owner only. Ends one staged write, exactly once: applies it when its client committed it,
   * and otherwise withdraws it so that no later commit can succeed. The record remembers that it
   * settled, so a repeated or late call does nothing: it cannot replay bytes over newer content,
   * lift the gate of a newer stage on the same file, or read a request block that was reused. */
  settleStagedWrite(stage: StagedWrite): void {
    if (!stage.bytes) return;
    const lock = this.at(stage.slot, FILE_LOCK);
    // Taking the file lock applies every committed stage of this file, this one included.
    this.lock(lock, undefined, this.lockOwner, "release");
    try {
      if (!stage.bytes) return;
      this.forgetStaged(stage);
      Atomics.compareExchange(stage.cells, STAGE_STATE, State.Complete, State.Cancelled);
      // No commit can be in flight under this file lock, except from an agent that was reaped
      // while it was still running. Its exchange is then the one that won.
      if (Atomics.load(stage.cells, STAGE_STATE) === State.Committed) this.applyStaged(stage);
      else stage.bytes = undefined;
    } finally {
      this.unlock(lock);
    }
  }
  private forgetStaged(stage: StagedWrite): void {
    const stages = this.staged.get(stage.slot);
    const index = stages ? stages.indexOf(stage) : -1;
    if (index < 0) return;
    stages!.splice(index, 1);
    if (!stages!.length) this.staged.delete(stage.slot);
  }
  /** For owner paths that read or reshape a file's pages without taking its file lock. Taking
   * the lock is what applies the file's committed stages. */
  private settleUnderLock(slot: number): void {
    if (!this.staged.size) return;
    this.lock(this.at(slot, FILE_LOCK), undefined, this.lockOwner, "release");
    this.unlock(this.at(slot, FILE_LOCK));
  }
  /** Owner only, with this slot's file lock held. Commit needs that lock too, so each stage
   * here is either wholly committed or not committed at all. */
  private settleStaged(slot: number): void {
    const stages = this.staged.get(slot);
    if (!stages) return;
    const committed = stages.filter(
      (stage) => Atomics.load(stage.cells, STAGE_STATE) === State.Committed,
    );
    for (const stage of committed) {
      this.forgetStaged(stage);
      this.applyStaged(stage);
    }
  }
  /** Copies a committed stage into the file's own pages and makes the file resident again. The
   * committing client already published the size, timestamp and revision. One that died right
   * after its commit point changed none of them, so the owner finishes that write here. */
  private applyStaged(stage: StagedWrite): void {
    const bytes = stage.bytes;
    stage.bytes = undefined;
    if (!bytes) return;
    const slots = this.slots,
      base = stage.slot * SLOT_WORDS;
    // A handle never names another file, and a freed slot holds no pages to write into.
    if (slots[base + HANDLE] !== stage.handle + 1 || slots[base] !== 1) return;
    const at = Atomics.load(stage.cells, STAGE_POSITION);
    const end = at + bytes.length;
    if (!slots[base + CAPACITY]) return;
    if (at >= 0 && end <= slots[base + CAPACITY]! * DATA_PAGE_BYTES) {
      this.copyInto(stage.slot, bytes, at);
      if (slots[base + FILE_SIZE]! < end) slots[base + FILE_SIZE] = end;
      if (slots[base + REVISION_STATE]! & RESIDENT) this.changed(stage.slot);
    }
    slots[base + REVISION_STATE] = slots[base + REVISION_STATE]! | RESIDENT;
    Atomics.add(this.cells, CHANGE_SEQUENCE, 1);
  }
  /** Caller owns the global mutation lock. Undefined asks for service growth after unlock. */
  tryWrite(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    total: number,
    revoked?: () => boolean,
    owner = this.lockOwner,
  ): number | undefined {
    const slot = this.slot(handle);
    if (Atomics.load(this.slots, this.at(slot, 0)) !== 1) throw new FilesystemError(31);
    if (!total) return 0;
    this.lock(this.at(slot, FILE_LOCK), revoked, owner);
    try {
      if (revoked?.()) throw new FilesystemError(11);
      this.checkFile(slot, handle);
      this.checkAccess(slot, 2);
      const end = offset + total;
      if (
        !(this.slots[this.at(slot, REVISION_STATE)]! & RESIDENT) ||
        end > Atomics.load(this.slots, this.at(slot, CAPACITY)) * DATA_PAGE_BYTES
      )
        return undefined;
      const identity = this.prepareIdentityVersion(slot, true);
      this.prepareVersionPages(
        slot,
        offset,
        end,
        Math.max(this.slots[this.at(slot, FILE_SIZE)]!, end),
      );
      this.dirty(slot, Math.max(this.slots[this.at(slot, FILE_SIZE)]!, end));
      let at = offset;
      for (const chunk of chunks) {
        this.copyInto(slot, chunk, at);
        at += chunk.length;
      }
      if (end > Atomics.load(this.slots, this.at(slot, FILE_SIZE)))
        Atomics.store(this.slots, this.at(slot, FILE_SIZE), end);
      this.setModified(slot, fileTimeNow());
      this.changed(slot);
      this.commitIdentityVersion(slot, identity);
      return total;
    } finally {
      this.unlock(this.at(slot, FILE_LOCK), owner);
    }
  }
  write(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    revoked?: () => boolean,
    owner = this.lockOwner,
  ): number {
    chunks = fixedWriteSources(chunks);
    const total = chunks.reduce((size, chunk) => size + chunk.length, 0);
    const written = this.tryWrite(handle, chunks, offset, total, revoked, owner);
    if (written === undefined) throw new RangeError("file needs growth");
    return written;
  }
  /** Caller owns the global mutation lock. A number asks for service growth after unlock. */
  tryAppend(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    total: number,
    revoked?: () => boolean,
    owner = this.lockOwner,
  ): { written: number; offset: number } | number {
    const slot = this.slot(handle);
    if (Atomics.load(this.slots, this.at(slot, 0)) !== 1) throw new FilesystemError(31);
    this.lock(this.at(slot, FILE_LOCK), revoked, owner);
    try {
      this.checkFile(slot, handle);
      this.checkAccess(slot, 2);
      const offset = Atomics.load(this.slots, this.at(slot, FILE_SIZE));
      if (!total) return { written: 0, offset };
      if (
        !(this.slots[this.at(slot, REVISION_STATE)]! & RESIDENT) ||
        offset + total > Atomics.load(this.slots, this.at(slot, CAPACITY)) * DATA_PAGE_BYTES
      )
        return offset + total;
      const identity = this.prepareIdentityVersion(slot, true);
      this.prepareVersionPages(slot, offset, offset + total, offset + total);
      this.dirty(slot, offset + total);
      let at = offset;
      for (const chunk of chunks) {
        this.copyInto(slot, chunk, at);
        at += chunk.length;
      }
      Atomics.store(this.slots, this.at(slot, FILE_SIZE), at);
      this.setModified(slot, fileTimeNow());
      this.changed(slot);
      this.commitIdentityVersion(slot, identity);
      return { written: total, offset: at };
    } finally {
      this.unlock(this.at(slot, FILE_LOCK), owner);
    }
  }
  append(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    revoked?: () => boolean,
    owner = this.lockOwner,
  ): { written: number; offset: number } {
    chunks = fixedWriteSources(chunks);
    const total = chunks.reduce((size, chunk) => size + chunk.length, 0);
    const result = this.tryAppend(handle, chunks, total, revoked, owner);
    if (typeof result === "number") throw new RangeError("file needs growth");
    return result;
  }
  growLocked(handle: FileHandle, size: number): void {
    const slot = this.slot(handle);
    // A client waiting on a file whose staged write is committed asks for growth to become
    // ready, so that write is applied here.
    this.settleUnderLock(slot);
    const needed = Math.ceil(size / DATA_PAGE_BYTES);
    const capacity = this.slots[this.at(slot, CAPACITY)]!;
    this.checkDirty(
      slot,
      size,
      this.residentBytes() + Math.max(0, needed - capacity) * DATA_PAGE_BYTES,
    );
    this.allocate(slot, needed);
  }
  grow(handle: FileHandle, size: number): void {
    this.globalLock();
    try {
      this.growLocked(handle, size);
    } finally {
      this.globalUnlock();
    }
  }
  resize(
    handle: FileHandle,
    size: number,
    truncate: boolean,
    revoked?: () => boolean,
    owner = this.lockOwner,
    admission?: PublicationAdmission,
  ): number {
    const slot = this.slot(handle);
    this.lock(this.at(slot, FILE_LOCK), revoked, owner);
    try {
      this.checkFile(slot, handle);
      this.checkAccess(slot, 2);
      const old = Atomics.load(this.slots, this.at(slot, FILE_SIZE));
      const resident = (this.slots[this.at(slot, REVISION_STATE)]! & RESIDENT) !== 0;
      const capacity = Atomics.load(this.slots, this.at(slot, CAPACITY));
      // A file that is not resident but still maps pages can be waiting for the owner to apply
      // a committed staged write. Only the owner may replace it, after that apply.
      if (!resident && (!(truncate && size === 0) || (capacity && owner !== SERVICE_OWNER)))
        throw new MissingDataError("shared filesystem file has not been loaded");
      if (size > capacity * DATA_PAGE_BYTES) throw new RangeError("file needs growth");
      // Truncation zeroes the removed range and copies a reader-pinned boundary page. Resolve
      // both before dirty admission, identity or publication preparation.
      if (resident && truncate && size < old) {
        const first = Math.floor(size / DATA_PAGE_BYTES);
        this.requireBacking(slot, first, Math.ceil(old / DATA_PAGE_BYTES));
        this.requireCopyBacking(
          slot,
          first,
          Math.ceil(truncateBoundaryEnd(size, old) / DATA_PAGE_BYTES),
        );
      }
      const next = truncate ? size : Math.max(old, size);
      const time = truncate ? fileTimeNow() : this.time(slot, MTIME);
      const identity = this.prepareIdentityVersion(
        slot,
        next !== old || time !== this.time(slot, MTIME),
      );
      if (truncate || next !== old) this.checkDirty(slot, next);
      const publication = admission
        ? this.prepareResize(slot, handle, size, truncate, next, time, identity, admission)
        : undefined;
      if (resident && truncate && size < old)
        this.prepareVersionPages(slot, size, truncateBoundaryEnd(size, old), next);
      if (truncate || next !== old) this.dirty(slot, next);
      if (resident && truncate && size < old) this.zeroTruncatedPages(slot, size, old);
      Atomics.store(this.slots, this.at(slot, FILE_SIZE), next);
      this.slots[this.at(slot, REVISION_STATE)]! |= RESIDENT;
      if (truncate) this.setModified(slot, time);
      if (truncate || next !== old) this.changed(slot);
      this.commitIdentityVersion(slot, identity);
      if (publication) this.publication!.commit(publication);
      return 0;
    } finally {
      this.unlock(this.at(slot, FILE_LOCK), owner);
    }
  }
  private zeroTruncatedPages(slot: number, size: number, old: number): void {
    let position = size;
    while (position < old) {
      const page =
        Atomics.load(this.pages, this.pageAt(slot, Math.floor(position / DATA_PAGE_BYTES))) - 1;
      const count = Math.min(old - position, DATA_PAGE_BYTES - (position % DATA_PAGE_BYTES));
      // Whole pinned pages leave the live mapping in reclaimLocked, unchanged for readers.
      if (position % DATA_PAGE_BYTES || !this.pageReaders?.[page])
        this.segmentFor(page).fill(
          0,
          position % DATA_PAGE_BYTES,
          (position % DATA_PAGE_BYTES) + count,
        );
      position += count;
    }
  }
  private prepareResize(
    slot: number,
    handle: FileHandle,
    size: number,
    truncate: boolean,
    next: number,
    time: FileTime,
    identity: PlannedIdentityRevision | undefined,
    admission: PublicationAdmission,
  ): PreparedPublication {
    const domain = this.publication!;
    domain.verifyAdmission(admission, { kind: "resize", handle, size, truncate }, new Uint8Array());
    const file = this.publicationFile(slot, identity);
    const changes: import("./publication.js").PublicationEffect[] = [];
    if (next !== this.slots[this.at(slot, FILE_SIZE)])
      changes.push({
        kind: "resize",
        file,
        size: next,
        version: domain.nextContentVersion(file.ino),
      });
    this.pushMtimeEffect(changes, slot, file, time);
    return domain.prepare(admission, { kind: "number", value: 0 }, changes);
  }
  /** The workspace sees whole-millisecond mtimes; a change below that, or of atime alone,
   * is not a workspace effect. */
  private pushMtimeEffect(
    changes: import("./publication.js").PublicationEffect[],
    slot: number,
    file: import("./publication.js").PublicationFile,
    time: FileTime | null,
  ): void {
    if (time === null) return;
    const mtime = fileTimeMs(time);
    if (mtime !== fileTimeMs(this.time(slot, MTIME)))
      changes.push({ kind: "metadata", file, mode: this.slots[this.at(slot, MODE)]!, mtime });
  }
  private prepareTimes(
    slot: number,
    handle: FileHandle,
    atime: FileTime | null,
    mtime: FileTime | null,
    identity: PlannedIdentityRevision | undefined,
    admission: PublicationAdmission,
  ): PreparedPublication {
    const domain = this.publication!;
    domain.verifyAdmission(admission, { kind: "setTimes", handle, atime, mtime }, new Uint8Array());
    const file = this.publicationFile(slot, identity);
    const changes: import("./publication.js").PublicationEffect[] = [];
    this.pushMtimeEffect(changes, slot, file, mtime);
    return domain.prepare(admission, { kind: "number", value: 0 }, changes);
  }
  /** Service-only: caller holds the global allocator/mutation lock. */
  reclaimLocked(handle: FileHandle): void {
    const slot = this.slot(handle);
    this.lock(this.at(slot, FILE_LOCK));
    try {
      const needed = Math.ceil(
        Atomics.load(this.slots, this.at(slot, FILE_SIZE)) / DATA_PAGE_BYTES,
      );
      const capacity = Atomics.load(this.slots, this.at(slot, CAPACITY));
      for (let logical = needed; logical < capacity; logical++) {
        const physical = Atomics.load(this.pages, this.pageAt(slot, logical)) - 1;
        this.detachVersionPage(physical);
        Atomics.store(this.pages, this.pageAt(slot, logical), 0);
      }
      Atomics.store(this.slots, this.at(slot, CAPACITY), needed);

      this.trimPageTables(slot, needed);
    } finally {
      this.unlock(this.at(slot, FILE_LOCK));
    }
  }
  /** Null leaves a time alone; ctime is the caller's single clock reading for this change. */
  setTimes(
    handle: FileHandle,
    atime: FileTime | null,
    mtime: FileTime | null,
    ctime: FileTime,
    revoked?: () => boolean,
    owner = this.lockOwner,
    admission?: PublicationAdmission,
  ): number {
    const slot = this.slot(handle);
    this.lock(this.at(slot, FILE_LOCK), revoked, owner);
    try {
      if (this.slots[this.at(slot, HANDLE)] !== handle + 1) throw new FilesystemError(8);
      // The owner may set times on a read-only file, as on Linux; see MemFS.setTimes.
      this.checkDirty(slot, this.slots[this.at(slot, FILE_SIZE)]!);
      const next = {
        atime: atime ?? this.time(slot, ATIME),
        mtime: mtime ?? this.time(slot, MTIME),
        ctime,
      };
      // Setting the times a file already has is no new version, though ctime still moves.
      const identity = this.prepareIdentityVersion(
        slot,
        next.atime !== this.time(slot, ATIME) || next.mtime !== this.time(slot, MTIME),
      );
      const publication = admission
        ? this.prepareTimes(slot, handle, atime, mtime, identity, admission)
        : undefined;
      this.dirty(slot);
      this.storeTimes(slot, next);
      this.changed(slot);
      this.commitIdentityVersion(slot, identity);
      if (publication) this.publication!.commit(publication);
      return 0;
    } finally {
      this.unlock(this.at(slot, FILE_LOCK), owner);
    }
  }
  retain(handle: FileHandle): void {
    this.section?.enter();
    try {
      const slot = this.slot(handle);
      this.lock(this.at(slot, FILE_LOCK));
      try {
        if (this.slots[this.at(slot, HANDLE)] !== handle + 1) throw new FilesystemError(8);
        Atomics.add(this.slots, this.at(slot, REFS), 1);
      } finally {
        this.unlock(this.at(slot, FILE_LOCK));
      }
    } finally {
      this.section?.exit();
    }
  }
  release(handle: FileHandle): void {
    this.section?.enter();
    try {
      const slot = this.slot(handle);
      let free = false;
      this.lock(this.at(slot, FILE_LOCK), undefined, this.lockOwner, "release");
      try {
        if (this.slots[this.at(slot, HANDLE)] !== handle + 1) throw new FilesystemError(8);
        const refs = Atomics.sub(this.slots, this.at(slot, REFS), 1) - 1;
        free = refs === 0 && this.slots[this.at(slot, UNLINKED)] !== 0;
      } finally {
        this.unlock(this.at(slot, FILE_LOCK));
      }
      if (free) this.free(handle, "release");
    } finally {
      this.section?.exit();
    }
  }
  /** Moves on every unlink() of this table, the only place a slot becomes unlinked. It lives in
   * the table's header, so every state attached to the same backing reads one count.
   * Capability trimming compares it to skip rescans while nothing was unlinked. */
  unlinkGeneration(): number {
    return Atomics.load(this.cells, UNLINK_GENERATION);
  }
  posixLockCount(): number {
    return atomicsLoad(this.cells, POSIX_LOCK_COUNT);
  }
  /** A table that replaces another starts past its count, so the generation never repeats. */
  continueUnlinks(previous: SharedFilesystemState): void {
    const floor = previous.unlinkGeneration() + 1;
    for (;;) {
      const current = Atomics.load(this.cells, UNLINK_GENERATION);
      if (current >= floor) return;
      if (Atomics.compareExchange(this.cells, UNLINK_GENERATION, current, floor) === current)
        return;
    }
  }
  unlink(handle: FileHandle): void {
    Atomics.add(this.cells, UNLINK_GENERATION, 1);
    this.section?.enter();
    try {
      const slot = this.findSlot(handle);
      if (!slot) return;
      // Namespace mutation owns the global lock. A revocation callback may mark a pinned
      // file while its writer still holds the file lock, so only actual reclamation takes it.
      Atomics.store(this.slots, this.at(slot, UNLINKED), 1);
      if (Atomics.load(this.slots, this.at(slot, REFS)) === 0) this.free(handle);
    } finally {
      this.section?.exit();
    }
  }
  /** Service namespace mutation owns the global lock, as for unlink. Relinking does not
   * change the persisted payload or its revision; it cancels last-close reclamation. */
  relink(handle: FileHandle): void {
    this.section?.enter();
    try {
      const slot = this.findSlot(handle);
      if (slot) Atomics.store(this.slots, this.at(slot, UNLINKED), 0);
    } finally {
      this.section?.exit();
    }
  }
  /** Both global and file locks are held. */
  private freePagesLocked(slot: number): void {
    const count = Atomics.load(this.slots, this.at(slot, CAPACITY));
    for (let logical = 0; logical < count; logical++) {
      const physical = Atomics.load(this.pages, this.pageAt(slot, logical)) - 1;
      if (physical >= 0) this.detachVersionPage(physical);
      Atomics.store(this.pages, this.pageAt(slot, logical), 0);
    }

    this.trimPageTables(slot, 0);
    Atomics.store(this.slots, this.at(slot, CAPACITY), 0);
  }
  /** Both global and file locks are held. Keep the lock and generation until after publication. */
  private freeLocked(slot: number): void {
    if (this.slots[this.at(slot, UNLINKED)])
      this.publication?.forgetContent(this.slots[this.at(slot, INO)]!);
    this.freePagesLocked(slot);
    const dirtySize = this.slots[this.at(slot, DIRTY_SIZE)]!;
    const dirtyMark = this.slots[this.at(slot, DIRTY_MARK)]!;
    this.dirtyAdmission.pin(-1, this.residentBytes());
    this.slots[this.at(slot, DIRTY_SIZE)] = 0;
    this.slots[this.at(slot, DIRTY_MARK)] = 0;
    if (dirtySize || dirtyMark) {
      this.dirtyAdmission.releaseSlot(dirtySize * 2, dirtyMark ? DIRTY_NODE_UNITS : 0);
      Atomics.add(this.cells, CHANGE_SEQUENCE, 1);
    }
    const revision = this.getRevision(slot);
    const floor =
      (this.cells[FREED_REVISION_HIGH]! >>> 0) * 0x100000000 +
      (this.cells[FREED_REVISION_LOW]! >>> 0);
    if (revision > floor) {
      this.cells[FREED_REVISION_LOW] = revision >>> 0;
      this.cells[FREED_REVISION_HIGH] = Math.floor(revision / 0x100000000);
    }
    if (Atomics.load(this.slots, this.at(slot, 0))) Atomics.sub(this.cells, REGISTERED_SLOTS, 1);
    for (let field = 0; field < HANDLE; field++)
      if (field !== FILE_LOCK) Atomics.store(this.slots, this.at(slot, field), 0);
    this.slots[this.at(slot, REVISION_STATE)]! &= ~RESIDENT;
    // Preserve the removed handle as a lookup terminator without moving any live slot.
    const key = this.at(slot, HANDLE);
    Atomics.store(this.slots, key, -this.slots[key]!);
  }
  private free(handle: FileHandle, access: "data" | "release" = "data"): void {
    this.globalLock(undefined, this.lockOwner, false, access);
    try {
      const slot = this.findSlot(handle);
      if (!slot) return;
      this.lock(this.at(slot, FILE_LOCK), undefined, this.lockOwner, access);
      try {
        if (
          this.slots[this.at(slot, HANDLE)] !== handle + 1 ||
          !this.slots[this.at(slot, UNLINKED)] ||
          this.slots[this.at(slot, REFS)]
        )
          return;
        this.freeLocked(slot);
      } finally {
        this.unlock(this.at(slot, FILE_LOCK));
      }
    } finally {
      this.globalUnlock();
    }
  }
  ownerActive(owner: number): boolean {
    if (Atomics.load(this.cells, GLOBAL_LOCK) === owner) return true;
    for (let slot = 1; slot < MAX_FILES; slot++)
      if (Atomics.load(this.slots, this.at(slot, FILE_LOCK)) === owner) return true;
    return false;
  }
  revokeOwner(owner: number, epoch?: Int32Array): void {
    if (!owner || owner === SERVICE_OWNER) return;
    this.publication?.revokeOwner(owner);
    // Keep the global lock held while repairing its epoch: another writer must not enter
    // between releasing the dead owner and publishing the matching even epoch.
    const ownsGlobal =
      Atomics.compareExchange(this.cells, GLOBAL_LOCK, owner, SERVICE_OWNER) === owner;
    for (let slot = 1; slot < MAX_FILES; slot++)
      Atomics.compareExchange(this.slots, this.at(slot, FILE_LOCK), owner, 0);
    if (ownsGlobal) {
      if (epoch && Atomics.load(epoch, 0) & 1) Atomics.add(epoch, 0, 1);
      Atomics.compareExchange(this.cells, GLOBAL_LOCK, SERVICE_OWNER, 0);
    }
  }
  resources(): {
    bytes: number;
    poolBytes: number;
    metadataBytes: number;
    usedBytes: number;
    freeBytes: number;
    maxBytes: number;
    files: number;
  } {
    const files = Atomics.load(this.cells, REGISTERED_SLOTS);
    const usedBytes = Atomics.load(this.cells, USED_PAGES) * DATA_PAGE_BYTES;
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
}
/** This connection's revocation word or any ancestor's. An indexed scan: Array#some with a
 * callback costs several times more in WebKit, and every direct I/O call checks it. */
export function sharedRevoked(connection: {
  revocations: SharedArrayBuffer[];
  ownerStates: SharedArrayBuffer;
  publication?: PublicationConnection;
}): () => boolean {
  const words = [new Int32ArrayConstructor(connection.ownerStates, 0, 1)].concat(
    connection.revocations.map((buffer) => new Int32ArrayConstructor(buffer)),
  );
  if (connection.publication)
    words.push(new Int32ArrayConstructor(connection.publication.buffers.control, 0, 1));
  return () => {
    for (let i = 0; i < words.length; i++) if (atomicsLoad(words[i]!, 0) !== 0) return true;
    return false;
  };
}
