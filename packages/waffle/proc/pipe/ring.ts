import {
  BigInt64ArrayConstructor,
  Int32ArrayConstructor,
  Uint8ArrayConstructor,
  Uint32ArrayConstructor,
  atomicsAdd,
  atomicsAnd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsOr,
  atomicsStore,
  objectFreeze,
  pipePause,
  sharedArrayBufferByteLength,
  typedArrayCopy,
  typedArrayLength,
} from "../intrinsics.ts"
import type { PipeEndpointHandle, PipeOptions } from "../pipes.js"
import { PipeDirection } from "../../core/slot-kind.js"
import { NO_DEMAND, PipeErrno, RingRefs } from "./control.js"
import {
  ALLOCATED,
  HIGH,
  LOW,
  RECORD_MASK,
  STOP,
  high,
  low,
  pack,
  recordCounter,
  splitWord,
  stopped,
} from "./cursor-word.js"
import { CELL_INDEX, CELL_TAG_SHIFT, CellWord, type PipePublicationRegistry } from "./registry.js"

// Pipe control words (0-23), write sequence (24), source selection (32), relay handoff
// generation (40, see PipeState.handoff) and the layout word (44).
export const HEADER = 48
/** Bump with any change to the pipe header or ring layout. Version 1 was the unversioned
 * 40-byte header, which had no layout word. */
const PIPE_LAYOUT_VERSION = 4
const LAYOUT_MAGIC = 0x5750_0000 // "WP"
const LAYOUT_AT = 44
export const RING_HEADER = 48
export const SECTION_MASK = 0xff
export const INCARNATION_SHIFT = 8
export const LAST_INCARNATION = 0x7fffff
/** The ring header word holding a home slot's incarnation, above its section bits. */
export const RING_EPOCH_AT = 36
export const RECLAIMING = -0x80000000
const HOST_RESERVATION = -1
const ABANDONED_RESERVATION = -1n
// Ring storage is paged, as in Linux's pipe_buffer ring: a ring keeps its full virtual
// capacity, but holds physical pages only for unread data. See docs/architecture.md.
const PAGE_LIMIT = 4096
/** A page-table entry is one 64-bit word, also read as two int32 halves (`LOW`, `HIGH`).
 * The index math is in `enum`s so bundlers inline it into reads and writes. */
const PAGE_ENTRY_BYTES = 8
enum PageEntry {
  Words = 2,
}
/** A write record: its 64-bit ticket, then its 32-bit end position. */
const RECORD_BYTES = 16
/** One record, in elements of the ticket (int64) and end (uint32) views. */
enum RecordStride {
  Tickets = 2,
  Words = 4,
}
/** Word indexes within a record, in the end view. */
enum RecordWord {
  End = 2,
}
const RECORD_PAGE_LIMIT = 64
/** Private pages per writer slot and kind: a stuck or greedy writer never starves another. */
const RESERVED_PAGES = 2
/** Bytes of one page map's reserved-page hints. A ring has two maps: payload and records. */
const HINT_BYTES = RESERVED_PAGES * Int32ArrayConstructor.BYTES_PER_ELEMENT
const PAGE_MAPS = 2
/** Shared pages writers leave free, so relay deliveries always make progress. */
const DELIVERY_RESERVE = 2
const PAGE_IDS = 0xfffe
function records(capacity: number): number {
  return Math.min(capacity, 1024)
}
function log2(power: number): number {
  return 31 - Math.clz32(power)
}
function align8(value: number): number {
  return (value + 7) & ~7
}

let scratch = new Uint8ArrayConstructor(256)
function scratchFor(count: number): Uint8Array {
  if (typedArrayLength(scratch) < count)
    scratch = new Uint8ArrayConstructor(Math.max(count, typedArrayLength(scratch) * 2))
  return scratch
}

export interface PoolLayout {
  /** Int32 offset of the used-page count, followed by the allocation bitmap. */
  control: number
  /** Pages any ring may borrow. Ids at and above this are writer-reserved pages. */
  shared: number
  ids: number
  base: number
}
export interface PipeLayout {
  pageBytes: number
  pages: number
  recordPage: number
  recordPages: number
  ringBytes: number
  bytePool: PoolLayout
  recordPool: PoolLayout
  bytes: number
}
/** Deterministic layout from the handle's capacity and slot counts. */
export function pipeLayout(capacity: number, maxWriters: number, maxReaders: number): PipeLayout {
  const pageBytes = Math.min(PAGE_LIMIT, capacity),
    pages = capacity / pageBytes
  const recordPage = Math.min(RECORD_PAGE_LIMIT, records(capacity)),
    recordPages = records(capacity) / recordPage
  // Header, then 64-bit page entries (8-aligned, since the header is), then reserved-page hints.
  const ringBytes = align8(
    RING_HEADER + PAGE_ENTRY_BYTES * (pages + recordPages) + PAGE_MAPS * HINT_BYTES,
  )
  let at = HEADER + (maxWriters + maxReaders) * ringBytes
  const pool = (shared: number): PoolLayout => {
    const control = at
    at += Int32ArrayConstructor.BYTES_PER_ELEMENT * (1 + Math.ceil(shared / 32))
    return { control, shared, ids: shared + RESERVED_PAGES * maxWriters, base: 0 }
  }
  const bytePool = pool(pages + DELIVERY_RESERVE),
    recordPool = pool(recordPages + DELIVERY_RESERVE)
  if (bytePool.ids > PAGE_IDS || recordPool.ids > PAGE_IDS)
    throw new RangeError("pipe page directory limit exceeded")
  recordPool.base = align8(at)
  bytePool.base = recordPool.base + recordPool.ids * recordPage * RECORD_BYTES
  const bytes = bytePool.base + bytePool.ids * pageBytes
  return { pageBytes, pages, recordPage, recordPages, ringBytes, bytePool, recordPool, bytes }
}
/** Mark a new pipe buffer with this runtime's layout. */
export function stampPipeLayout(buffer: SharedArrayBuffer): void {
  atomicsStore(
    new Int32ArrayConstructor(buffer, LAYOUT_AT, 1),
    0,
    LAYOUT_MAGIC | PIPE_LAYOUT_VERSION,
  )
}
/** Refuse a pipe buffer another runtime build laid out: a host and a prebundled worker that
 * pin different Waffle versions would otherwise read each other's words as the wrong fields. */
export function checkPipeLayout(
  buffer: SharedArrayBuffer,
  capacity: number,
  maxWriters: number,
  maxReaders: number,
): void {
  const expected = pipeLayout(capacity, maxWriters, maxReaders).bytes
  const size = sharedArrayBufferByteLength(buffer)
  const word = size >= HEADER ? atomicsLoad(new Int32ArrayConstructor(buffer, LAYOUT_AT, 1), 0) : 0
  if (word === (LAYOUT_MAGIC | PIPE_LAYOUT_VERSION) && size >= expected) return
  const found =
    (word & 0xffff_0000) === LAYOUT_MAGIC ? `layout version ${word & 0xffff}` : "no layout version"
  throw new TypeError(
    `pipe buffer has ${found} and ${size} bytes, but this @waffle-os/runtime expects pipe ` +
      `layout version ${PIPE_LAYOUT_VERSION} and ${expected} bytes. Use the same ` +
      "@waffle-os/runtime version for the host and every bundled worker.",
  )
}
/** Bytes one pipe reserves for these limits. */
export function pipeReservationBytes(
  options: Pick<PipeOptions, "capacity" | "maxWriters" | "maxReaders"> = {},
): number {
  return pipeLayout(options.capacity ?? 65536, options.maxWriters ?? 16, options.maxReaders ?? 16)
    .bytes
}
/** Test-only: the byte offset of an endpoint's ring header in its pipe buffer. */
export function pipeRingOffset(
  handle: Pick<PipeEndpointHandle, "capacity" | "maxWriters" | "maxReaders" | "mode" | "slot">,
): number {
  const layout = pipeLayout(handle.capacity, handle.maxWriters, handle.maxReaders)
  return (
    HEADER +
    (handle.slot + (handle.mode === PipeDirection.READ ? handle.maxWriters : 0)) * layout.ringBytes
  )
}

/** Test-only: the buffer layout, for audits that decode page tables directly. */
export function pipeLayoutOf(
  handle: Pick<PipeEndpointHandle, "capacity" | "maxWriters" | "maxReaders">,
): PipeLayout {
  return pipeLayout(handle.capacity, handle.maxWriters, handle.maxReaders)
}
/** Test-only: shared (not writer-reserved) pages in use, for payload bytes and for records. */
export function pipeSharedPagesInUse(
  handle: Pick<PipeEndpointHandle, "buffer" | "capacity" | "maxWriters" | "maxReaders">,
): { bytes: number; records: number } {
  const layout = pipeLayout(handle.capacity, handle.maxWriters, handle.maxReaders)
  const used = (pool: PoolLayout) =>
    atomicsLoad(new Int32ArrayConstructor(handle.buffer, pool.control, 1), 0)
  return { bytes: used(layout.bytePool), records: used(layout.recordPool) }
}

/** Page allocator shared by every ring of one pipe. Bit set means the page is in use. */
class PagePool {
  readonly shared: number
  private readonly used: Int32Array
  private readonly bits: Int32Array
  private readonly lastMask: number
  constructor(
    buffer: SharedArrayBuffer,
    layout: PoolLayout,
    /** Return pages earlier laps left in any ring. True when it freed one. */
    readonly scavenge: () => boolean,
  ) {
    this.shared = layout.shared
    this.used = new Int32ArrayConstructor(buffer, layout.control, 1)
    this.bits = new Int32ArrayConstructor(
      buffer,
      layout.control + Int32ArrayConstructor.BYTES_PER_ELEMENT,
      Math.ceil(layout.shared / 32),
    )
    const tail = layout.shared % 32
    this.lastMask = tail ? (1 << tail) - 1 : -1
  }
  get available(): number {
    return this.shared - atomicsLoad(this.used, 0)
  }
  /** Claim one shared page, leaving at least `floor` free. Returns its id or -1. */
  take(floor: number): number {
    if (!this.admit(floor) && !(this.scavenge() && this.admit(floor))) return -1
    pipePause("pool.admitted")
    // The count admitted us, so some bit is clear or about to be cleared by a returning page.
    for (;;)
      for (let index = 0; index < typedArrayLength(this.bits); index++) {
        const id = this.claim(index)
        if (id >= 0) return id
      }
  }
  private admit(floor: number): boolean {
    for (;;) {
      const used = atomicsLoad(this.used, 0)
      if (this.shared - used <= floor) return false
      if (atomicsCompareExchange(this.used, 0, used, used + 1) === used) return true
    }
  }
  private claim(index: number): number {
    const mask = index === typedArrayLength(this.bits) - 1 ? this.lastMask : -1
    let word = atomicsLoad(this.bits, index)
    while ((~word & mask) !== 0) {
      const bit = ~word & mask & -(~word & mask)
      const previous = atomicsCompareExchange(this.bits, index, word, word | bit)
      if (previous === word) return index * 32 + 31 - Math.clz32(bit)
      word = previous
    }
    return -1
  }
  give(id: number): void {
    const index = id >>> 5,
      bit = 1 << (id & 31)
    let word = atomicsLoad(this.bits, index)
    for (;;) {
      const previous = atomicsCompareExchange(this.bits, index, word, word & ~bit)
      if (previous === word) break
      word = previous
    }
    atomicsAdd(this.used, 0, -1)
    pipePause("pool.given")
  }
}

/** PageMap.judge verdicts. */
const KEEP = 0,
  FREE = 1,
  RETAG = 2
/** One ring's virtual pages of one kind: payload bytes, or 16-byte write records. Each entry is
 * one 64-bit word: physical id + 1 in the low half (0 = unmapped) and the lap in the high half,
 * as wide as the cursor allows, so a reused entry never repeats a value inside the 4 GiB wrap
 * the cursors already assume. Only the ring's single producer maps an entry or retags it for
 * its next lap, before copying into it. A consumer clears an entry, by CAS on the exact entry
 * it read, only after its committed cursor passed that page's end for that lap. So a page that
 * still holds unread data, or that a paused producer may still write, is never freed; a retag
 * and a free of the same entry cannot both succeed.
 */
class PageMap {
  private readonly pageMask: number
  private readonly lapMask: number
  private readonly wrapMask: number
  constructor(
    private readonly entries: BigInt64Array,
    /** The same entries as 32-bit halves, for the hot paths' allocation-free reads. */
    private readonly words: Int32Array,
    private readonly hints: Int32Array,
    private readonly pool: PagePool,
    /** First writer-reserved physical id, or -1 for a delivery ring. */
    private readonly reserved: number,
    private readonly floor: number,
    private readonly unitShift: number,
    private readonly spanShift: number,
    counterBits: number,
  ) {
    this.pageMask = typedArrayLength(entries) - 1
    this.lapMask = 2 ** (counterBits - spanShift) - 1
    this.wrapMask = counterBits === 32 ? -1 : (1 << counterBits) - 1
  }
  private id(page: number): number {
    return atomicsLoad(this.words, page * PageEntry.Words + LOW)
  }
  private page(position: number): number {
    return (position >>> this.unitShift) & this.pageMask
  }
  private lap(position: number): number {
    return (position >>> this.spanShift) & this.lapMask
  }
  private wrap(position: number): number {
    return this.wrapMask === -1 ? position >>> 0 : position & this.wrapMask
  }
  /** The physical page holding a committed unit, or -1 when this view is stale. The producer
   * may already have retagged that page for the next lap; its earlier-lap bytes stay put. */
  find(position: number): number {
    // Two 32-bit loads can tear across a remap. The producer only reads its own stable
    // entries, and a reader that copies from a torn view loses its consuming CAS.
    const page = this.page(position),
      id = this.id(page)
    if (!id) return -1
    const lap = this.lap(position),
      tag = atomicsLoad(this.words, page * PageEntry.Words + HIGH)
    if (tag !== lap && tag !== ((lap + 1) & this.lapMask)) return -1
    return id - 1
  }
  /** Producer: map pages for [position, position + count). Returns the units now mapped. */
  ensure(position: number, count: number): number {
    const unit = 1 << this.unitShift
    let covered = 0
    while (covered < count) {
      const at = this.wrap(position + covered)
      const room = unit - (at & (unit - 1))
      if (!this.map(at, covered + room >= count)) break
      covered += room
    }
    return Math.min(covered, count)
  }
  private map(position: number, last: boolean): boolean {
    const page = this.page(position),
      lap = this.lap(position)
    for (;;) {
      const entry = atomicsLoad(this.entries, page)
      const words = splitWord(entry)
      const id = words[LOW]!,
        tag = words[HIGH]!
      pipePause("map.loaded")
      if (id && tag === lap) return true
      if (!id) return this.allocate(page, lap, last)
      // The previous lap still owns it: keep the page unless its consumer frees it first.
      if (atomicsCompareExchange(this.entries, page, entry, pack(id, lap)) === entry) return true
    }
  }
  /** The page a write ends in prefers a reserved page, so an idle writer holds no shared page. */
  private allocate(page: number, lap: number, last: boolean): boolean {
    let id = last ? this.takeReserved(page) : -1
    if (id < 0) id = this.pool.take(this.floor)
    // A failed take may have scavenged this ring's own reserved pages; look again.
    if (id < 0) id = this.takeReserved(page)
    if (id < 0) return false
    atomicsStore(this.entries, page, pack(id + 1, lap))
    return true
  }
  private takeReserved(page: number): number {
    if (this.reserved < 0) return -1
    for (let slot = 0; slot < RESERVED_PAGES; slot++) {
      if (this.reservedBusy(slot)) continue
      atomicsStore(this.hints, slot, page + 1)
      return this.reserved + slot
    }
    return -1
  }
  private reservedBusy(slot: number): boolean {
    const hint = atomicsLoad(this.hints, slot)
    return hint !== 0 && this.id(hint - 1) === this.reserved + slot + 1
  }
  /** Restore the invariant that every page outside the unread window [consumed, published) is
   * free, whatever path left one mapped: a failed write, a reader stopped between its CAS and
   * release(), or a slot reused before anyone looked. Returns whether it freed a page.
   *
   * Each virtual page is judged by its next occurrence at or after the page holding the
   * consumer's cursor. An entry tagged for an earlier lap holds only consumed data and goes in
   * every mode: a producer retagging it races this CAS on the same entry. Entries for the
   * current lap (or the next, when the producer has wrapped into the page being read) stay
   * unless `fenced` says no producer can be writing; then only pages touching unread data stay.
   *
   * Unfenced, each entry is judged against a cursor read after the entry, so the cursor is never
   * older than the mapping it judges. If the entry changes before the CAS, the CAS fails; if it
   * doesn't, the consumer has only moved further past it. Fenced, nothing new is mapped, and a
   * cursor read once up front can only be behind, which keeps more. */
  sweep(consumedAt: () => number, published: number, fenced: boolean): boolean {
    let consumed = consumedAt()
    let freed = false
    for (let page = 0; page < typedArrayLength(this.entries); page++) {
      const entry = atomicsLoad(this.entries, page)
      const words = splitWord(entry)
      const id = words[LOW]!,
        tag = words[HIGH]!
      if (!id) continue
      if (!fenced) consumed = consumedAt()
      pipePause("sweep.entry")
      const verdict = this.judge(page, tag, consumed, published, fenced)
      if (verdict === KEEP) continue
      const released =
        verdict === RETAG
          ? this.tagBack(page, entry, id, tag, consumedAt, published)
          : this.clear(page, entry)
      freed = released || freed
    }
    return freed
  }
  /** Tag an aborted write's page back to its own lap. A reader that passed the page before
   * this CAS saw the later tag and skipped it in release(), so judge it again against a cursor
   * read after the CAS and free it if the reader is already past. Returns whether it freed. */
  private tagBack(
    page: number,
    entry: bigint,
    id: number,
    tag: number,
    consumedAt: () => number,
    published: number,
  ): boolean {
    const lap = (tag - 1) & this.lapMask
    const retagged = pack(id, lap)
    pipePause("sweep.retag")
    if (atomicsCompareExchange(this.entries, page, entry, retagged) !== entry) return false
    if (this.judge(page, lap, consumedAt(), published, true) !== FREE) return false
    return this.clear(page, retagged)
  }
  private judge(
    page: number,
    tag: number,
    consumed: number,
    published: number,
    fenced: boolean,
  ): number {
    const base = this.wrap(consumed - (consumed & ((1 << this.unitShift) - 1)))
    const offset = ((page - this.page(base)) & this.pageMask) << this.unitShift
    const age = (tag - this.lap(this.wrap(base + offset))) & this.lapMask
    // Age 0 is the current lap, small ages are later laps, and the upper half is behind.
    if (age > this.lapMask >>> 1) return FREE
    if (!fenced) return KEEP
    const window = consumed === published ? 0 : this.wrap(published - base)
    if (offset >= window) return FREE
    // A write that never published retagged this page for its next lap. Tag it back, so the
    // reader's release() frees it once the earlier lap's bytes are read.
    if (age === 1 && offset + 2 ** this.spanShift >= window) return RETAG
    return KEEP
  }
  /** Consumer: after committing [from, from + count), free each page whose end it passed. */
  release(from: number, count: number): void {
    const unit = 1 << this.unitShift
    const end = from + count
    for (let start = from - (from & (unit - 1)); start + unit <= end; start += unit) {
      const position = this.wrap(start)
      const page = this.page(position),
        entry = atomicsLoad(this.entries, page)
      const words = splitWord(entry)
      const id = words[LOW]!,
        tag = words[HIGH]!
      pipePause("release.page")
      if (id && tag === this.lap(position)) this.clear(page, entry)
    }
  }
  /** The ring's producer, on an empty ring: free the partly used page at its position.
   * Returns whether it freed one. */
  releaseIdle(position: number, sharedOnly: boolean): boolean {
    if (!(position & ((1 << this.unitShift) - 1))) return false
    const page = this.page(position),
      entry = atomicsLoad(this.entries, page)
    const words = splitWord(entry)
    const id = words[LOW]!,
      tag = words[HIGH]!
    if (!id || tag !== this.lap(position)) return false
    if (sharedOnly && id - 1 >= this.pool.shared) return false
    return this.clear(page, entry)
  }
  /** Whether the producer could place one more unit at this position now. An exhausted pool
   * first takes back pages earlier laps left behind, as a write would. */
  canMap(position: number): boolean {
    if (this.id(this.page(position))) return true
    if (this.pool.available > this.floor) return true
    if (this.reserved >= 0 && (!this.reservedBusy(0) || !this.reservedBusy(1))) return true
    if (!this.pool.scavenge()) return false
    if (this.pool.available > this.floor) return true
    return this.reserved >= 0 && (!this.reservedBusy(0) || !this.reservedBusy(1))
  }
  private clear(page: number, entry: bigint): boolean {
    if (atomicsCompareExchange(this.entries, page, entry, NO_ENTRY) !== entry) return false
    const id = low(entry) - 1
    if (id < this.pool.shared) this.pool.give(id)
    return true
  }
}

interface PipeSpace {
  buffer: SharedArrayBuffer
  capacity: number
  layout: PipeLayout
  bytePool: PagePool
  recordPool: PagePool
  payload: Uint8Array
  tickets: BigInt64Array
  ends: Uint32Array
}
export function pipeSpace(
  buffer: SharedArrayBuffer,
  capacity: number,
  maxWriters: number,
  maxReaders: number,
  scavenge: () => boolean,
): PipeSpace {
  const layout = pipeLayout(capacity, maxWriters, maxReaders)
  const { bytePool, recordPool, pageBytes, recordPage } = layout
  const recordSlots = recordPool.ids * recordPage
  return {
    buffer,
    capacity,
    layout,
    bytePool: new PagePool(buffer, bytePool, scavenge),
    recordPool: new PagePool(buffer, recordPool, scavenge),
    payload: new Uint8ArrayConstructor(buffer, bytePool.base, bytePool.ids * pageBytes),
    tickets: new BigInt64ArrayConstructor(
      buffer,
      recordPool.base,
      recordSlots * RecordStride.Tickets,
    ),
    ends: new Uint32ArrayConstructor(buffer, recordPool.base, recordSlots * RecordStride.Words),
  }
}
export function length(chunks: readonly Uint8Array[]): number {
  let total = 0
  for (let index = 0; index < chunks.length; index++) total += typedArrayLength(chunks[index]!)
  return total
}
function distance(written: bigint, read: bigint): number {
  return (low(written) - low(read)) >>> 0
}

/** Ring mapping word after its pipe retired: the ring's local cursors hold the frozen copy. */
const RETIRED = -1
/** Relay owns the local consumed cursor. A delayed direct-reader bind must lose. */
const RELAY_LOCAL = -2
/** Ring mapping word before any pipe cell is mapped for the cursor. */
const UNMAPPED = 0
/** Page-table entry and process-reservation words while nothing occupies them. */
const NO_ENTRY = 0n
const NO_RESERVATION = 0n
/** Index of the consumed cursor in the mapping words. */
const CONSUMED_CURSOR = 1
export interface PipeRecord {
  ticket: bigint
  end: number
  index: number
  remaining: number
}

/** Single producer and one leased consumer. In relay mode only the supervisor consumes source
 * rings; workers consume their own delivery ring. No guest owns a lock another guest needs.
 */
/** Which endpoint of a ring a process binds: its publisher or its consumer. */
export const RingBindKind = objectFreeze({ PUBLISHED: "published", CONSUMED: "consumed" } as const)
export type RingBindKind = (typeof RingBindKind)[keyof typeof RingBindKind]

export class Ring {
  readonly refs: Int32Array
  readonly pid: Int32Array
  readonly demand: Int32Array
  private readonly localPublished: BigInt64Array
  private readonly localConsumed: BigInt64Array
  private readonly mapping: Int32Array
  // Cached raw views of the mapped registry cells, keyed by mapping word (reference + 1).
  private publicationMapped = 0
  private publicationCell?: BigInt64Array
  private consumptionMapped = 0
  private consumptionCell?: BigInt64Array
  /** The registry's cell words, for validating loads without a call into the registry. */
  private readonly cellWords?: Int32Array
  readonly epoch: Int32Array
  private readonly reservation: BigInt64Array
  readonly capacity: number
  private readonly recordCapacity: number
  private readonly bytes: PageMap
  private readonly records: PageMap
  /** Writer rings keep reserved pages; delivery rings borrow shared pages only. */
  private readonly writer: boolean
  constructor(
    private readonly space: PipeSpace,
    offset: number,
    /** Writer slot whose reserved pages this ring owns, or -1 for a delivery ring. */
    writerSlot: number,
    /** Wake waiting endpoints; called whenever this ring returns a page outside a read. */
    private readonly wake: () => void,
    private readonly registry?: PipePublicationRegistry,
  ) {
    const buffer = space.buffer,
      layout = space.layout
    this.pid = new Int32ArrayConstructor(buffer, offset, 1)
    this.refs = new Int32ArrayConstructor(buffer, offset + 4, 1)
    this.localPublished = new BigInt64ArrayConstructor(buffer, offset + 8, 1)
    this.localConsumed = new BigInt64ArrayConstructor(buffer, offset + 16, 1)
    this.mapping = new Int32ArrayConstructor(buffer, offset + 24, 2)
    this.demand = new Int32ArrayConstructor(buffer, offset + 32, 1)
    this.epoch = new Int32ArrayConstructor(buffer, offset + RING_EPOCH_AT, 1)
    this.reservation = new BigInt64ArrayConstructor(buffer, offset + 40, 1)
    this.cellWords = registry?.cellWords
    this.capacity = space.capacity
    this.recordCapacity = records(space.capacity)
    this.writer = writerSlot >= 0
    let at = offset + RING_HEADER
    const table = (count: number): { entries: BigInt64Array; words: Int32Array } => {
      const entries = new BigInt64ArrayConstructor(buffer, at, count),
        words = new Int32ArrayConstructor(buffer, at, count * PageEntry.Words)
      at += count * PAGE_ENTRY_BYTES
      return { entries, words }
    }
    const hints = (): Int32Array => {
      const view = new Int32ArrayConstructor(buffer, at, RESERVED_PAGES)
      at += HINT_BYTES
      return view
    }
    const byteTable = table(layout.pages),
      recordTable = table(layout.recordPages)
    const byteHints = hints(),
      recordHints = hints()
    const floor = this.writer ? DELIVERY_RESERVE : 0
    const reserved = (pool: PoolLayout) =>
      this.writer ? pool.shared + writerSlot * RESERVED_PAGES : -1
    this.bytes = new PageMap(
      byteTable.entries,
      byteTable.words,
      byteHints,
      space.bytePool,
      reserved(layout.bytePool),
      floor,
      log2(layout.pageBytes),
      log2(this.capacity),
      32,
    )
    this.records = new PageMap(
      recordTable.entries,
      recordTable.words,
      recordHints,
      space.recordPool,
      reserved(layout.recordPool),
      floor,
      log2(layout.recordPage),
      log2(this.recordCapacity),
      29,
    )
  }
  get incarnation(): number {
    return atomicsLoad(this.epoch, 0) >>> INCARNATION_SHIFT
  }
  enter(incarnation: number): boolean {
    for (;;) {
      const epoch = atomicsLoad(this.epoch, 0)
      if (epoch >>> INCARNATION_SHIFT !== incarnation) return false
      if ((epoch & SECTION_MASK) === SECTION_MASK)
        throw new RangeError("pipe slot active section limit reached")
      if (atomicsCompareExchange(this.epoch, 0, epoch, epoch + 1) === epoch) return true
    }
  }
  enterCurrent(): number {
    for (;;) {
      const incarnation = this.incarnation
      if (this.enter(incarnation)) return incarnation
    }
  }
  leave(): void {
    atomicsAdd(this.epoch, 0, -1)
  }
  advance(incarnation: number): boolean {
    if (incarnation === LAST_INCARNATION) return false
    const epoch = incarnation << INCARNATION_SHIFT
    return atomicsCompareExchange(this.epoch, 0, epoch, epoch + 256) === epoch
  }
  beginReservation(owner: number, pid: number): bigint | undefined {
    const reservation = pack(pid, owner || HOST_RESERVATION)
    const previous = atomicsCompareExchange(this.reservation, 0, NO_RESERVATION, reservation)
    if (previous === NO_RESERVATION) return reservation
    if (low(previous) === pid) throw new Error("pipe process reservation is in progress")
  }
  releaseReservation(reservation: bigint): void {
    atomicsCompareExchange(this.reservation, 0, reservation, NO_RESERVATION)
  }
  get abandoned(): boolean {
    return atomicsLoad(this.reservation, 0) === ABANDONED_RESERVATION
  }
  /** Called only after the exact reserving image's native stop has returned. */
  recoverReservation(owner: number, reader: boolean): boolean {
    const reservation = atomicsLoad(this.reservation, 0)
    if (high(reservation) !== owner) return false
    if (this.owner >= 0) {
      this.releaseReservation(reservation)
      return false
    }
    if (
      atomicsCompareExchange(this.reservation, 0, reservation, ABANDONED_RESERVATION) !==
      reservation
    )
      return false
    // Keep any committed bytes and mappings. An interrupted reopen may still hold an old pin.
    this.freezeWriter()
    if (reader) this.freezeReader()
    atomicsStore(this.refs, 0, RingRefs.FROZEN)
    atomicsStore(this.pid, 0, RECLAIMING)
    return true
  }
  reopen(pid: number, kind: RingBindKind): void {
    const at = kind === RingBindKind.PUBLISHED ? 0 : 1
    if (this.registry && atomicsLoad(this.mapping, at) === RETIRED)
      throw new Error("pipe endpoint is closed")
    const local = at ? this.localConsumed : this.localPublished
    const value = this.load(at) & ~(STOP | ALLOCATED)
    atomicsStore(local, 0, value)
    if (!this.registry) return
    const ref = this.registry.allocate(pid)
    atomicsOr(this.registry.canonical(ref), 0, value)
    // The slot's advanced incarnation fences its own operations; other parties holding the
    // old cell keep it until they drop it, so it is never reused under them.
    for (;;) {
      const old = atomicsLoad(this.mapping, at)
      if (old === RETIRED) {
        this.registry.leave(ref)
        throw new Error("pipe endpoint is closed")
      }
      if (atomicsCompareExchange(this.mapping, at, old, ref + 1) !== old) continue
      this.drop(old)
      return
    }
  }
  /** Raw cursor for a mapping word from `hold`: the registry cell, or the local cursor. */
  private cursor(at: 0 | 1, mapped: number): BigInt64Array {
    if (mapped <= 0) return at ? this.localConsumed : this.localPublished
    if (at === 0) {
      if (this.publicationMapped !== mapped) {
        this.publicationCell = this.registry!.canonical(mapped - 1)
        this.publicationMapped = mapped
      }
      return this.publicationCell!
    }
    if (this.consumptionMapped !== mapped) {
      this.consumptionCell = this.registry!.canonical(mapped - 1)
      this.consumptionMapped = mapped
    }
    return this.consumptionCell!
  }
  /** Load a cursor (0 published, 1 consumed). A registry cell may be released and reused
   * at any time nobody holds it, so its load is validated against the cell's tag after. */
  load(at: 0 | 1): bigint {
    for (;;) {
      const mapped = atomicsLoad(this.mapping, at)
      if (mapped <= 0) return atomicsLoad(at ? this.localConsumed : this.localPublished, 0)
      const value = atomicsLoad(this.cursor(at, mapped), 0)
      // The cell's epoch word still carries the reference's tag (registry.current, inlined).
      const ref = mapped - 1
      if (
        atomicsLoad(this.cellWords!, (ref & CELL_INDEX) * CellWord.Stride + CellWord.Epoch) >>>
          CELL_TAG_SHIFT ===
        ref >>> CELL_TAG_SHIFT
      )
        return value
      // The mapping moves on before its hold drops, so a released cell means a new mapping,
      // unless a corrupted mapping names a released cell: then report a stopped cursor.
      if (atomicsLoad(this.mapping, at) === mapped) return value | STOP
    }
  }
  /** Hold the mapped cell across a mutation. Returns the mapping word for cursor/drop. */
  private hold(at: 0 | 1): number {
    for (;;) {
      const mapped = atomicsLoad(this.mapping, at)
      if (mapped <= 0 || this.registry!.enter(mapped - 1)) return mapped
      if (atomicsLoad(this.mapping, at) === mapped) return RETIRED
    }
  }
  private drop(mapped: number): void {
    if (mapped > 0) this.registry!.leave(mapped - 1)
  }
  bind(pid: number, kind: RingBindKind): void {
    if (!this.registry) return
    const at = kind === RingBindKind.PUBLISHED ? 0 : 1
    if (atomicsLoad(this.mapping, at)) return
    let ref: number
    try {
      ref = this.registry.allocate(pid)
    } catch (error) {
      if (kind === RingBindKind.CONSUMED && this.registry.isRevoked(pid)) {
        this.freezeReader()
        return
      }
      throw error
    }
    const local = at ? this.localConsumed : this.localPublished
    const cell = this.registry.canonical(ref)
    // One hold for the mapping, one for the copy after publishing it: a retiring pipe may
    // drop the mapping's hold as soon as the mapping names this cell.
    this.registry.enter(ref)
    atomicsOr(cell, 0, atomicsLoad(local, 0))
    if (atomicsCompareExchange(this.mapping, at, UNMAPPED, ref + 1) === UNMAPPED)
      atomicsOr(cell, 0, atomicsLoad(local, 0))
    else this.registry.leave(ref)
    this.registry.leave(ref)
  }
  /** The pipe retired: keep each cursor's frozen value locally and release its cells. */
  retire(): void {
    if (!this.registry) return
    this.retireCursor(0)
    this.retireCursor(1)
  }
  /** Whether retirement reached this ring's consumed cursor, the last one it retires. */
  get retired(): boolean {
    return atomicsLoad(this.mapping, CONSUMED_CURSOR) === RETIRED
  }
  private retireCursor(at: 0 | 1): void {
    const local = at ? this.localConsumed : this.localPublished
    for (;;) {
      const mapped = atomicsLoad(this.mapping, at)
      if (mapped === RETIRED) return
      atomicsStore(local, 0, this.load(at) | STOP)
      if (atomicsCompareExchange(this.mapping, at, mapped, RETIRED) !== mapped) continue
      this.drop(mapped)
      return
    }
  }
  get owner(): number {
    return atomicsLoad(this.pid, 0)
  }
  get references(): number {
    return atomicsLoad(this.refs, 0)
  }
  get closed(): boolean {
    return stopped(this.load(0))
  }
  get available(): number {
    const consumed = this.load(1)
    return Math.min(this.capacity, distance(this.load(0), consumed))
  }
  get writable(): boolean {
    const consumed = this.load(1),
      published = this.load(0)
    const position = low(published),
      record = recordCounter(published)
    return (
      distance(published, consumed) < this.capacity &&
      ((record - recordCounter(consumed)) & RECORD_MASK) < this.recordCapacity &&
      this.records.canMap(record) &&
      this.bytes.canMap(position)
    )
  }
  private freeze(at: 0 | 1): void {
    atomicsOr(at ? this.localConsumed : this.localPublished, 0, STOP)
    const mapped = this.hold(at)
    atomicsOr(this.cursor(at, mapped), 0, STOP)
    this.drop(mapped)
  }
  freezeWriter(): void {
    this.freeze(0)
  }
  /**
   * Clear the published cursor's STOP by one CAS from `stoppedAt`, the exact stopped word the
   * caller found the ring empty against. The local copy behind a mapped cell follows the win.
   */
  restartWriter(stoppedAt: bigint): boolean {
    const mapped = this.hold(0)
    try {
      if (mapped === RETIRED) return false
      const cursor = this.cursor(0, mapped)
      if (atomicsCompareExchange(cursor, 0, stoppedAt, stoppedAt & ~STOP) !== stoppedAt)
        return false
      if (mapped > 0) atomicsAnd(this.localPublished, 0, ~STOP)
      return true
    } finally {
      this.drop(mapped)
    }
  }
  freezeReader(): void {
    this.freeze(1)
  }
  freezeForRelay(): void {
    // Pin the choice of cursor before the supervisor can advance it. If a bind won,
    // freeze its cell instead. Neither cursor can be replaced by a late bind.
    if (this.registry) atomicsCompareExchange(this.mapping, CONSUMED_CURSOR, UNMAPPED, RELAY_LOCAL)
    this.freezeReader()
  }
  request(count: number): boolean {
    return (
      atomicsCompareExchange(this.demand, 0, NO_DEMAND, Math.min(count, this.capacity)) ===
      NO_DEMAND
    )
  }
  head(): PipeRecord | undefined {
    const words = splitWord(this.load(1))
    const position = words[LOW]!,
      index = (words[HIGH]! >>> 2) & RECORD_MASK
    if (index === recordCounter(this.load(0))) return undefined
    const slot = this.recordSlot(index)
    if (slot < 0) return undefined
    const end = this.space.ends[slot * RecordStride.Words + RecordWord.End]!
    return {
      index,
      end,
      remaining: (end - position) >>> 0,
      ticket: atomicsLoad(this.space.tickets, slot * RecordStride.Tickets),
    }
  }
  private recordSlot(record: number): number {
    const id = this.records.find(record)
    if (id < 0) return -1
    const perPage = this.space.layout.recordPage
    return id * perPage + (record & (perPage - 1))
  }
  write(
    chunks: readonly Uint8Array[],
    valid: () => boolean,
    ticket: bigint,
    incarnation: number,
    atomic = true,
  ): number {
    if (!this.enter(incarnation)) return -PipeErrno.BADF
    // Hold the published cell from its load to the publishing CAS. A refused hold (the cell
    // is at its hold limit) still leaves the section.
    let mapped = 0
    try {
      mapped = this.hold(0)
      return this.writeEntered(chunks, valid, ticket, atomic, this.cursor(0, mapped))
    } finally {
      this.drop(mapped)
      this.leave()
    }
  }
  private writeEntered(
    chunks: readonly Uint8Array[],
    valid: () => boolean,
    ticket: bigint,
    atomic: boolean,
    publication: BigInt64Array,
  ): number {
    const published = atomicsLoad(publication, 0)
    const publishedWords = splitWord(published)
    const position = publishedWords[LOW]!,
      flags = publishedWords[HIGH]!
    if (flags & 1) return -PipeErrno.BADF
    const record = (flags >>> 2) & RECORD_MASK
    const consumedWords = splitWord(this.load(1))
    const free = this.capacity - ((position - consumedWords[LOW]!) >>> 0)
    const usedRecords = (record - (consumedWords[HIGH]! >>> 2)) & RECORD_MASK
    const requested = length(chunks)
    const whole = atomic && requested <= Math.min(4096, this.capacity)
    if (usedRecords >= this.recordCapacity || (whole && free < requested)) return -PipeErrno.AGAIN
    pipePause("write.loaded")
    let idle = false
    if (!usedRecords && free === this.capacity && this.writer) {
      idle = this.bytes.releaseIdle(position, true)
      idle = this.records.releaseIdle(record, true) || idle
    }
    const count = this.reserve(position, record, Math.min(requested, free), whole ? requested : 1)
    if (!count) {
      if (idle) this.wake()
      return -PipeErrno.AGAIN
    }
    pipePause("write.reserved")
    this.copyIn(chunks, position, count)
    const slot = this.recordSlot(record)
    atomicsStore(this.space.tickets, slot * RecordStride.Tickets, ticket)
    this.space.ends[slot * RecordStride.Words + RecordWord.End] = (position + count) >>> 0
    pipePause("write.copied")
    // Payload AND record metadata become visible in one canonical CAS. Revocation captures
    // precisely this committed prefix; unused tickets never block readers behind a zombie.
    const next = pack((position + count) >>> 0, (flags & 3) | (((record + 1) & RECORD_MASK) << 2))
    if (valid() && atomicsCompareExchange(publication, 0, published, next) === published)
      return count
    pipePause("write.failed")
    // Nothing was published, so the pages just mapped lie outside the unread window.
    if (this.sweep(true) || idle) this.wake()
    return -PipeErrno.BADF
  }
  /** Map the record slot and at least `minimum` payload bytes. Returns the bytes mapped. */
  private reserve(position: number, record: number, count: number, minimum: number): number {
    if (!count) return 0
    if (this.records.ensure(record, 1)) {
      pipePause("write.record")
      const mapped = this.bytes.ensure(position, count)
      if (mapped >= minimum) return mapped
    }
    if (this.sweep(true)) this.wake()
    return 0
  }
  /** Return every page outside this ring's unread window. `fenced` asserts that no producer
   * can write the ring now: its own producer calling, the relay on a delivery ring it is
   * recovering, or a slot reclaim that advanced the incarnation. Returns whether it freed;
   * the caller wakes waiters. */
  sweep(fenced: boolean): boolean {
    // Published first: a consumer cursor read after it never passes it.
    const published = this.load(0)
    const end = low(published),
      last = recordCounter(published)
    pipePause("sweep.cursors")
    const bytes = this.bytes.sweep(() => low(this.load(1)), end, fenced)
    const records = this.records.sweep(() => recordCounter(this.load(1)), last, fenced)
    return bytes || records
  }
  private copyIn(chunks: readonly Uint8Array[], position: number, count: number): void {
    const unit = this.space.layout.pageBytes
    let copied = 0
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index]!
      const take = Math.min(typedArrayLength(chunk), count - copied)
      for (let at = 0; at < take;) {
        const target = (position + copied + at) >>> 0,
          offset = target & (unit - 1)
        const piece = Math.min(take - at, unit - offset)
        const base = this.bytes.find(target) * unit + offset
        typedArrayCopy(this.space.payload, base, chunk, at, at + piece)
        at += piece
      }
      copied += take
      if (copied === count) break
    }
  }
  /** Copy committed bytes into private scratch; false when this view raced a reclaimed page. */
  private copyOut(copy: Uint8Array, position: number, count: number): boolean {
    const unit = this.space.layout.pageBytes
    for (let at = 0; at < count;) {
      const source = (position + at) >>> 0,
        offset = source & (unit - 1)
      const id = this.bytes.find(source)
      if (id < 0) return false
      const piece = Math.min(count - at, unit - offset),
        base = id * unit + offset
      typedArrayCopy(copy, at, this.space.payload, base, base + piece)
      at += piece
    }
    return true
  }
  read(chunks: readonly Uint8Array[], supervisor = false): number {
    // Hold the consumed cell from its load to the consuming CAS.
    const mapped = this.hold(1)
    try {
      return this.readHeld(chunks, supervisor, this.cursor(1, mapped))
    } finally {
      this.drop(mapped)
    }
  }
  private readHeld(
    chunks: readonly Uint8Array[],
    supervisor: boolean,
    consumption: BigInt64Array,
  ): number {
    const consumed = atomicsLoad(consumption, 0)
    const consumedWords = splitWord(consumed)
    const position = consumedWords[LOW]!,
      flags = consumedWords[HIGH]!
    if (!supervisor && flags & 1) return -PipeErrno.AGAIN
    const record = (flags >>> 2) & RECORD_MASK
    const publishedWords = splitWord(this.load(0))
    const written = publishedWords[LOW]!,
      writtenFlags = publishedWords[HIGH]!
    if (record === ((writtenFlags >>> 2) & RECORD_MASK))
      return writtenFlags & 1 ? 0 : -PipeErrno.AGAIN
    const slot = this.recordSlot(record)
    if (slot < 0) return -PipeErrno.AGAIN
    const remaining =
      (this.space.ends[slot * RecordStride.Words + RecordWord.End]! - position) >>> 0
    // A stale view can read a reused record; clamp so it never copies past committed bytes.
    const count = Math.min(length(chunks), remaining, (written - position) >>> 0)
    if (!count) return -PipeErrno.AGAIN
    pipePause("read.loaded")
    // Copy before the CAS: a consumer that loses the race must leave the caller's buffer alone.
    const copy = scratchFor(count)
    if (!this.copyOut(copy, position, count)) return -PipeErrno.AGAIN
    pipePause("read.copied")
    const complete = count === remaining
    const next = pack(
      (position + count) >>> 0,
      (flags & 3) | (((record + (complete ? 1 : 0)) & RECORD_MASK) << 2),
    )
    if (atomicsCompareExchange(consumption, 0, consumed, next) !== consumed) return -PipeErrno.AGAIN
    pipePause("read.committed")
    this.bytes.release(position, count)
    if (complete) this.records.release(record, 1)
    let at = 0
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index]!
      const take = Math.min(typedArrayLength(chunk), count - at)
      typedArrayCopy(chunk, 0, copy, at, at + take)
      at += take
      if (at === count) break
    }
    return count
  }
}
