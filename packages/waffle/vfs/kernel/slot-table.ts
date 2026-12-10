import { RUNTIME_FD_BASE } from "../../core/fd-numbering.js";
/**
 * Default per-process descriptor limit and shared slot-table capacity: every guest fd is below the
 * runtime band.
 */
export const MAX_OPEN_FDS_PER_PROCESS = RUNTIME_FD_BASE;
import {
  Int32ArrayConstructor,
  arrayAppend,
  atomicsCompareExchange,
  atomicsExchange,
  atomicsLoad,
  atomicsStore,
  descriptor,
  numberIsInteger,
  reflectApply,
  typedArrayBuffer,
  typedArrayByteOffset,
  objectFreeze,
  typedArrayLength,
} from "../../proc/intrinsics/core.js";
import { SLOT_CLOSED, type SlotClosed } from "../../core/slot-closed.js";
import type { SlotKindValue } from "../../core/slot-kind.js";

const NativeRangeError = RangeError;
const NativeSharedArrayBuffer =
  typeof SharedArrayBuffer === "function" ? SharedArrayBuffer : undefined;
const sabByteLengthGetter = NativeSharedArrayBuffer
  ? descriptor(NativeSharedArrayBuffer.prototype, "byteLength")?.get
  : undefined;

/**
 * Return `value`'s byte length if it is a genuine `SharedArrayBuffer`, or `undefined` otherwise,
 * using the captured `SharedArrayBuffer.prototype.byteLength` getter (immune to global tampering).
 */
export function sharedArrayBufferByteLength(value: unknown): number | undefined {
  if (!sabByteLengthGetter || typeof value !== "object" || value === null) return undefined;
  try {
    return reflectApply(sabByteLengthGetter, value, []) as number;
  } catch {
    return undefined;
  }
}

/** Number of 32-bit words per descriptor slot in the shared slot table. */
export const SLOT_WORDS = 5;
/** Byte size of one descriptor slot (`SLOT_WORDS * 4`). */
export const SLOT_BYTES = 20;

/** Word offset of the seqlock generation counter (even = stable, odd = update in progress). */
export const SLOT_GEN = 0;
/** Word offset of the non-zero open file description ID (`0` = empty/closed). */
export const SLOT_DESC_ID = 1;
/** Word offset of packed kind, descriptor/status flags, and direct-plane access bits. */
export const SLOT_FLAGS = 2;
/** Word offset of the non-VFS endpoint identifier (`0` for VFS descriptors). */
export const SLOT_ENDPOINT = 3;
/** Word offset of the non-zero monotonic slot grant incarnation (`0` = empty/closed). */
export const SLOT_INCARNATION = 4;

/** The value of every slot word except the generation while the slot is empty or closed. */
const SLOT_WORD_EMPTY = 0;
/** A pin word holding no `slotDescId`. */
const PIN_WORD_EMPTY = 0;

const SLOT_KIND_MASK = 0xf;
const SLOT_ACCESS_MASK = 0x00ffff00;

export { SlotKind, type SlotKindValue } from "../../core/slot-kind.js";

export const SLOT_FLAG_CLOEXEC = 1 << 4;
export const SLOT_FLAG_NONBLOCK = 1 << 5;
export const SLOT_FLAG_APPEND = 1 << 6;
/** A socket slot whose endpoint is a datagram socket (`SOCK_DGRAM`). */
const SLOT_FLAG_DATAGRAM = 1 << 7;

export const STATUS_FLAG_APPEND = 0x400;
export const STATUS_FLAG_NONBLOCK = 0x800;
export const STATUS_FLAG_SYNC = 0x101000;

/** Normalized direct-plane access bits encoded in `SLOT_FLAGS` bits `8..23`. */
export const SlotAccess = objectFreeze({
  READ: 1 << 8,
  WRITE: 1 << 9,
  SEEK: 1 << 10,
  STAT: 1 << 11,
  DUP: 1 << 12,
  IOCTL: 1 << 13,
  CONNECT: 1 << 14,
  SYNC: 1 << 15,
  POLL: 1 << 16,
  LOCK: 1 << 17,
  SHUTDOWN: 1 << 18,
  SET_FLAGS: 1 << 19,
} as const);

/** Canonical kernel descriptor rights bitmask (Fuchsia/WASI-style attenuation). */
export const FD_RIGHT_READ = 1n << 0n;
export const FD_RIGHT_WRITE = 1n << 1n;
export const FD_RIGHT_SEEK = 1n << 2n;
export const FD_RIGHT_STAT = 1n << 3n;
export const FD_RIGHT_SYNC = 1n << 4n;
export const FD_RIGHT_LOCK = 1n << 5n;
export const FD_RIGHT_IOCTL = 1n << 6n;
export const FD_RIGHT_POLL = 1n << 7n;
export const FD_RIGHT_SOCK = 1n << 8n;
export const FD_RIGHT_SOCK_SHUTDOWN = 1n << 9n;
export const FD_RIGHT_SET_FLAGS = 1n << 10n;

const DEFAULT_PIN_POLL_MS = 2;
const DEFAULT_SEQLOCK_MAX_RETRIES = 1024;
/** The seqlock generation bit a slot write or clear holds set until its last store lands. */
const SLOT_GEN_PUBLISHING = 1;

/** Whether a slot at seqlock `generation` is mid-publish, so a lock-free read cannot settle it. */
export function slotGenerationPublishing(generation: number): boolean {
  return (generation & SLOT_GEN_PUBLISHING) !== 0;
}

export interface SharedSlotEntry {
  readonly descId: number;
  readonly kind: SlotKindValue;
  readonly cloexec: boolean;
  readonly nonBlock: boolean;
  readonly append: boolean;
  /** The slot's socket endpoint is a datagram socket; false for every other kind. */
  readonly datagram: boolean;
  readonly access: number;
  readonly endpointId: number;
  /** Non-zero monotonic grant incarnation for this descriptor slot. */
  readonly slotIncarnation?: number;
}

export interface SharedSlotSnapshot extends SharedSlotEntry {
  readonly generation: number;
  /** Non-zero monotonic slot grant incarnation published under the seqlock (`0` when closed). */
  readonly slotIncarnation: number;
}

/** Map canonical `FD_RIGHT_*` bitmask into `SLOT_FLAGS` direct-plane `SlotAccess` bits. */
export function rightsToSlotAccess(rights: bigint): number {
  let access: number = SlotAccess.DUP;
  if ((rights & FD_RIGHT_READ) !== 0n) access |= SlotAccess.READ;
  if ((rights & FD_RIGHT_WRITE) !== 0n) access |= SlotAccess.WRITE;
  if ((rights & FD_RIGHT_SEEK) !== 0n) access |= SlotAccess.SEEK;
  if ((rights & FD_RIGHT_STAT) !== 0n) access |= SlotAccess.STAT;
  if ((rights & FD_RIGHT_SYNC) !== 0n) access |= SlotAccess.SYNC;
  if ((rights & FD_RIGHT_LOCK) !== 0n) access |= SlotAccess.LOCK;
  if ((rights & FD_RIGHT_IOCTL) !== 0n) access |= SlotAccess.IOCTL;
  if ((rights & FD_RIGHT_POLL) !== 0n) access |= SlotAccess.POLL;
  if ((rights & FD_RIGHT_SOCK) !== 0n) access |= SlotAccess.CONNECT;
  if ((rights & FD_RIGHT_SOCK_SHUTDOWN) !== 0n) access |= SlotAccess.SHUTDOWN;
  if ((rights & FD_RIGHT_SET_FLAGS) !== 0n) access |= SlotAccess.SET_FLAGS;
  return access;
}

/** Required byte length for a shared slot table backing `maxFds` descriptor slots. */
export function slotTableByteLength(maxFds: number): number {
  if (!numberIsInteger(maxFds) || maxFds < 1) {
    throw new NativeRangeError(`Invalid slot table capacity ${maxFds}`);
  }
  return maxFds * SLOT_BYTES;
}

function packSlotFlags(entry: SharedSlotEntry): number {
  let flags = entry.kind & SLOT_KIND_MASK;
  if (entry.cloexec) flags |= SLOT_FLAG_CLOEXEC;
  if (entry.nonBlock) flags |= SLOT_FLAG_NONBLOCK;
  if (entry.append) flags |= SLOT_FLAG_APPEND;
  if (entry.datagram) flags |= SLOT_FLAG_DATAGRAM;
  flags |= entry.access & SLOT_ACCESS_MASK;
  return flags;
}

function unpackSlotSnapshot(
  generation: number,
  descId: number,
  flags: number,
  endpointId: number,
  slotIncarnation: number,
): SharedSlotSnapshot {
  const kind = (flags & SLOT_KIND_MASK) as SlotKindValue;
  return {
    generation,
    descId,
    kind,
    cloexec: (flags & SLOT_FLAG_CLOEXEC) !== 0,
    nonBlock: (flags & SLOT_FLAG_NONBLOCK) !== 0,
    append: (flags & SLOT_FLAG_APPEND) !== 0,
    datagram: (flags & SLOT_FLAG_DATAGRAM) !== 0,
    access: flags & SLOT_ACCESS_MASK,
    endpointId,
    slotIncarnation,
  };
}

/**
 * Single-writer seqlock publisher for a context's shared descriptor slot table.
 * Accepts caller-allocated shared memory so page reservations ticket backing before construction.
 */
export class SharedSlotTableWriter {
  readonly sab: SharedArrayBuffer;
  readonly cells: Int32Array;
  readonly capacity: number;

  constructor(sab: SharedArrayBuffer) {
    const byteLength = sharedArrayBufferByteLength(sab);
    if (byteLength === undefined || byteLength < SLOT_BYTES || byteLength % SLOT_BYTES !== 0) {
      throw new NativeRangeError(
        `Shared slot table backing must be a non-empty multiple of ${SLOT_BYTES} bytes`,
      );
    }
    this.sab = sab;
    this.cells = new Int32ArrayConstructor(sab);
    this.capacity = byteLength / SLOT_BYTES;
  }

  writeSlot(fd: number, entry: SharedSlotEntry): void {
    this.assertFdInBounds(fd);
    if (!numberIsInteger(entry.descId) || entry.descId <= 0) {
      throw new NativeRangeError(`Shared slot descId must be a positive 32-bit integer`);
    }
    const base = fd * SLOT_WORDS;
    const g = atomicsLoad(this.cells, base + SLOT_GEN);
    atomicsStore(this.cells, base + SLOT_GEN, (g + 1) | 0);
    atomicsStore(this.cells, base + SLOT_DESC_ID, entry.descId | 0);
    atomicsStore(this.cells, base + SLOT_FLAGS, packSlotFlags(entry));
    atomicsStore(this.cells, base + SLOT_ENDPOINT, entry.endpointId | 0);
    atomicsStore(this.cells, base + SLOT_INCARNATION, (entry.slotIncarnation ?? 0) | 0);
    atomicsStore(this.cells, base + SLOT_GEN, (g + 2) | 0);
  }

  /** The slot's current seqlock generation (even while no update is in progress). */
  generation(fd: number): number {
    this.assertFdInBounds(fd);
    return atomicsLoad(this.cells, fd * SLOT_WORDS + SLOT_GEN);
  }

  clearSlot(fd: number): void {
    this.assertFdInBounds(fd);
    const base = fd * SLOT_WORDS;
    const g = atomicsLoad(this.cells, base + SLOT_GEN);
    atomicsStore(this.cells, base + SLOT_GEN, (g + 1) | 0);
    atomicsStore(this.cells, base + SLOT_DESC_ID, SLOT_WORD_EMPTY);
    atomicsStore(this.cells, base + SLOT_FLAGS, SLOT_WORD_EMPTY);
    atomicsStore(this.cells, base + SLOT_ENDPOINT, SLOT_WORD_EMPTY);
    atomicsStore(this.cells, base + SLOT_INCARNATION, SLOT_WORD_EMPTY);
    atomicsStore(this.cells, base + SLOT_GEN, (g + 2) | 0);
  }

  clearAll(): void {
    for (let fd = 0; fd < this.capacity; fd++) {
      if (atomicsLoad(this.cells, fd * SLOT_WORDS + SLOT_DESC_ID) === SLOT_WORD_EMPTY) continue;
      this.clearSlot(fd);
    }
  }

  private assertFdInBounds(fd: number): void {
    if (!numberIsInteger(fd) || fd < 0 || fd >= this.capacity) {
      throw new NativeRangeError(`Descriptor ${fd} out of slot table bounds [0, ${this.capacity})`);
    }
  }
}

/**
 * Determine whether two `SharedSlotTableWriter` instances reference the same underlying
 * `SharedArrayBuffer` backing, including across `postMessage` structured clones.
 * Probes the highest slot's generation word on `a` (owned by the single-writer fs kernel)
 * and restores it unchanged without disturbing hot low-fd slots.
 */
export function sameSlotTableBacking(a: SharedSlotTableWriter, b: SharedSlotTableWriter): boolean {
  if (a.sab === b.sab) return true;
  if (sharedArrayBufferByteLength(a.sab) !== sharedArrayBufferByteLength(b.sab)) return false;
  const probeWord = (a.capacity - 1) * SLOT_WORDS + SLOT_GEN;
  const g = atomicsLoad(a.cells, probeWord);
  if (atomicsLoad(b.cells, probeWord) !== g) return false;
  const probe = (g + 1) | 0;
  atomicsStore(a.cells, probeWord, probe);
  const aliased = atomicsLoad(b.cells, probeWord) === probe;
  atomicsStore(a.cells, probeWord, g);
  return aliased;
}

/**
 * Lock-free seqlock snapshot reader that distinguishes an explicitly closed slot (`"closed"`)
 * from an out-of-bounds, cancelled, or retry-exhausted read (`undefined`).
 */
/**
 * Slot `fd`'s seqlock generation, or `undefined` outside the table. Every slot write and clear
 * bumps it, so an even generation equal to a cached one means the slot has not changed since.
 */
export function readSharedSlotGeneration(cells: Int32Array, fd: number): number | undefined {
  if (!numberIsInteger(fd) || fd < 0) return undefined;
  const base = fd * SLOT_WORDS;
  if (base + SLOT_WORDS > typedArrayLength(cells)) return undefined;
  return atomicsLoad(cells, base + SLOT_GEN);
}

export function readSharedSlotStatus(
  cells: Int32Array,
  fd: number,
  shouldContinue?: () => boolean,
): SharedSlotSnapshot | SlotClosed | undefined {
  if (!numberIsInteger(fd) || fd < 0) return undefined;
  const base = fd * SLOT_WORDS;
  if (base + SLOT_WORDS > typedArrayLength(cells)) return undefined;
  for (let attempt = 0; attempt < DEFAULT_SEQLOCK_MAX_RETRIES; attempt++) {
    if (attempt > 0 && shouldContinue && !shouldContinue()) return undefined;
    const g1 = atomicsLoad(cells, base + SLOT_GEN);
    if (slotGenerationPublishing(g1)) continue;
    const descId = atomicsLoad(cells, base + SLOT_DESC_ID);
    const flags = atomicsLoad(cells, base + SLOT_FLAGS);
    const endpointId = atomicsLoad(cells, base + SLOT_ENDPOINT) >>> 0;
    const slotIncarnation = atomicsLoad(cells, base + SLOT_INCARNATION) >>> 0;
    const g2 = atomicsLoad(cells, base + SLOT_GEN);
    if (g2 !== g1) continue;
    if (descId === 0) return SLOT_CLOSED;
    return unpackSlotSnapshot(g1, descId, flags, endpointId, slotIncarnation);
  }
  return undefined;
}

/**
 * Every fd whose slot holds a description, ascending. A caller confirms each with
 * `readSharedSlotStatus`, since a slot can close or open again after this pass. The pass reads only
 * the description words, without `Atomics`, which costs a spawn several times less: a slot published
 * before the caller's request synchronized with its writer is visible to a plain read, and one
 * published while the pass runs may be missed, as an open racing the caller may come after it.
 */
export function listSharedSlots(cells: Int32Array): number[] {
  const fds: number[] = [];
  const capacity = (typedArrayLength(cells) / SLOT_WORDS) | 0;
  for (let fd = 0; fd < capacity; fd++) {
    if (cells[fd * SLOT_WORDS + SLOT_DESC_ID] !== SLOT_WORD_EMPTY) arrayAppend(fds, fd);
  }
  return fds;
}

/** Lock-free seqlock snapshot reader for one slot in a context's shared slot table. */
export function readSharedSlot(
  cells: Int32Array,
  fd: number,
  shouldContinue?: () => boolean,
): SharedSlotSnapshot | undefined {
  const status = readSharedSlotStatus(cells, fd, shouldContinue);
  return status === SLOT_CLOSED ? undefined : status;
}

/**
 * Michael-2004 hazard-pointer publish-then-validate pin against a shared slot table.
 * Authorizes `requiredKind` and `requiredAccess` against the slot's current generation
 * and publishes `descId` into `pinWords[pinIndex]` before re-verifying generation stability.
 */
export function pinSharedSlot(
  cells: Int32Array,
  fd: number,
  pinWords: Int32Array,
  pinIndex: number,
  requiredKind?: SlotKindValue,
  requiredAccess = 0,
  shouldContinue?: () => boolean,
  expectedIncarnation?: number,
): SharedSlotSnapshot | undefined {
  if (!numberIsInteger(fd) || fd < 0) return undefined;
  const base = fd * SLOT_WORDS;
  if (base + SLOT_WORDS > typedArrayLength(cells)) return undefined;
  for (let attempt = 0; attempt < DEFAULT_SEQLOCK_MAX_RETRIES; attempt++) {
    if (shouldContinue && !shouldContinue()) return undefined;
    const snapshot = readSharedSlot(cells, fd, shouldContinue);
    if (!snapshot) return undefined;
    if (requiredKind !== undefined && snapshot.kind !== requiredKind) return undefined;
    if (requiredAccess !== 0 && (snapshot.access & requiredAccess) !== requiredAccess) {
      return undefined;
    }
    if (
      expectedIncarnation !== undefined &&
      expectedIncarnation !== 0 &&
      snapshot.slotIncarnation !== expectedIncarnation
    ) {
      return undefined;
    }
    atomicsStore(pinWords, pinIndex, snapshot.descId);
    const genAfter = atomicsLoad(cells, base + SLOT_GEN);
    const descAfter = atomicsLoad(cells, base + SLOT_DESC_ID);
    const endpointAfter = atomicsLoad(cells, base + SLOT_ENDPOINT) >>> 0;
    const incarnationAfter = atomicsLoad(cells, base + SLOT_INCARNATION) >>> 0;
    if (
      genAfter === snapshot.generation &&
      descAfter === snapshot.descId &&
      endpointAfter === snapshot.endpointId &&
      incarnationAfter === snapshot.slotIncarnation
    ) {
      return snapshot;
    }
    atomicsStore(pinWords, pinIndex, PIN_WORD_EMPTY);
  }
  return undefined;
}

/** Release a direct-plane hazard-pointer pin published by `pinSharedSlot`. */
export function unpinSharedSlot(pinWords: Int32Array, pinIndex: number): void {
  atomicsStore(pinWords, pinIndex, PIN_WORD_EMPTY);
}

interface LanePinBinding {
  readonly pinWords: Int32Array;
  readonly pinIndex: number;
  readonly byteOffset: number;
  readonly bufferByteLength: number;
}

interface PinWaitGroup {
  readonly resolves: Set<() => void>;
  timer: ReturnType<typeof setInterval> | undefined;
}

/**
 * Registry of live admitted lane hazard-pointer pin words scanned on last-reference close (I1).
 * Unregistering a dead or detached lane clears its pin word to `0` and wakes blocked closers.
 */
export class PinWordRegistry {
  private readonly lanes = new Map<number, LanePinBinding>();
  private readonly tables = new Map<number, Int32Array>();
  private readonly waiters = new Map<number, PinWaitGroup>();
  private nextProbeSentinel = -1;

  /**
   * Register a shared Page-private pin table (`Int32Array` of pin words) keyed by `tableId`.
   * Every non-zero word in the table keeps its `slotDescId` pinned until cleared or unregistered.
   */
  registerTable(tableId: number, pinWords: Int32Array): void {
    if (!numberIsInteger(tableId) || tableId <= 0) {
      throw new NativeRangeError(`Pin table id ${tableId} must be a positive integer`);
    }
    if (this.tables.has(tableId)) {
      throw new NativeRangeError(`Pin table ${tableId} is already registered`);
    }
    if (typedArrayLength(pinWords) < 1) {
      throw new NativeRangeError("Pin table must contain at least one word");
    }
    this.tables.set(tableId, pinWords);
  }

  /**
   * Deregister `tableId`, clear every residual word, drop the kernel's `Int32Array` reference,
   * and wake any closers blocked on pins from this table. Idempotent for unknown ids.
   */
  unregisterTable(tableId: number): void {
    const table = this.tables.get(tableId);
    if (!table) return;
    this.tables.delete(tableId);
    const len = typedArrayLength(table);
    let clearedAny = false;
    for (let i = 0; i < len; i++) {
      if (atomicsExchange(table, i, PIN_WORD_EMPTY) !== PIN_WORD_EMPTY) clearedAny = true;
    }
    if (clearedAny || this.waiters.size > 0) this.notifyReleased();
  }

  /** Deregister all registered pin tables during kernel shutdown. */
  unregisterAllTables(): void {
    for (const tableId of Array.from(this.tables.keys())) {
      this.unregisterTable(tableId);
    }
  }

  register(laneId: number, pinWords: Int32Array, pinIndex: number): () => void {
    if (!numberIsInteger(pinIndex) || pinIndex < 0 || pinIndex >= typedArrayLength(pinWords)) {
      throw new NativeRangeError(`Pin word index ${pinIndex} out of bounds`);
    }
    if (this.lanes.has(laneId)) {
      throw new NativeRangeError(`Pin word lane ${laneId} is already registered`);
    }
    const byteOffset = typedArrayByteOffset(pinWords) + pinIndex * Int32Array.BYTES_PER_ELEMENT;
    const buffer = typedArrayBuffer(pinWords);
    const bufferByteLength = sharedArrayBufferByteLength(buffer) ?? buffer.byteLength;
    this.assertUniquePinWord(pinWords, pinIndex, byteOffset, bufferByteLength);
    const binding: LanePinBinding = { pinWords, pinIndex, byteOffset, bufferByteLength };
    this.lanes.set(laneId, binding);
    let active = true;
    return () => {
      if (!active || this.lanes.get(laneId) !== binding) return;
      active = false;
      this.lanes.delete(laneId);
      const prev = atomicsExchange(pinWords, pinIndex, PIN_WORD_EMPTY);
      if (prev !== PIN_WORD_EMPTY) {
        this.notifyReleased(prev);
        return;
      }
      if (this.waiters.size > 0) this.notifyReleased();
    };
  }

  /**
   * Detect duplicate live pin-word backing even across structured-cloned `SharedArrayBuffer`
   * wrappers via a non-destructive `CAS(0 -> negative sentinel)` probe.
   */
  private assertUniquePinWord(
    pinWords: Int32Array,
    pinIndex: number,
    byteOffset: number,
    bufferByteLength: number,
  ): void {
    const incomingBuffer = typedArrayBuffer(pinWords);
    const candidates: LanePinBinding[] = [];
    for (const existing of this.lanes.values()) {
      if (existing.byteOffset !== byteOffset || existing.bufferByteLength !== bufferByteLength) {
        continue;
      }
      if (typedArrayBuffer(existing.pinWords) === incomingBuffer) {
        throw new NativeRangeError(`Pin word at byte offset ${byteOffset} is already registered`);
      }
      candidates.push(existing);
    }
    if (candidates.length === 0) return;
    const probe = this.allocateProbeSentinel();
    const initial = atomicsCompareExchange(pinWords, pinIndex, PIN_WORD_EMPTY, probe);
    if (initial !== PIN_WORD_EMPTY) {
      throw new NativeRangeError(`Pin word at byte offset ${byteOffset} is already active`);
    }
    let aliased = false;
    for (const candidate of candidates) {
      if (atomicsLoad(candidate.pinWords, candidate.pinIndex) === probe) {
        aliased = true;
        break;
      }
    }
    const restored = atomicsCompareExchange(pinWords, pinIndex, probe, PIN_WORD_EMPTY);
    if (aliased || restored !== probe) {
      throw new NativeRangeError(`Pin word at byte offset ${byteOffset} aliases a registered lane`);
    }
  }

  private allocateProbeSentinel(): number {
    const sentinel = this.nextProbeSentinel;
    this.nextProbeSentinel = sentinel <= -0x7fffffff ? -1 : sentinel - 1;
    return sentinel;
  }

  isPinned(descId: number): boolean {
    if (descId === 0) return false;
    for (const lane of this.lanes.values()) {
      if (atomicsLoad(lane.pinWords, lane.pinIndex) === descId) {
        return true;
      }
    }
    for (const table of this.tables.values()) {
      const len = typedArrayLength(table);
      for (let i = 0; i < len; i++) {
        if (atomicsLoad(table, i) === descId) return true;
      }
    }
    return false;
  }

  notifyReleased(descId?: number): void {
    if (descId !== undefined) {
      this.trySettleWaiters(descId);
      return;
    }
    for (const pendingId of Array.from(this.waiters.keys())) {
      this.trySettleWaiters(pendingId);
    }
  }

  waitUntilUnpinned(descId: number, options?: { readonly pollMs?: number }): Promise<void> {
    if (!this.isPinned(descId)) return Promise.resolve();
    const pollMs = Math.max(1, options?.pollMs ?? DEFAULT_PIN_POLL_MS);
    return new Promise<void>((resolve) => {
      const group = this.getOrCreateWaitGroup(descId, pollMs);
      group.resolves.add(resolve);
      this.trySettleWaiters(descId);
    });
  }

  private getOrCreateWaitGroup(descId: number, pollMs: number): PinWaitGroup {
    const existing = this.waiters.get(descId);
    if (existing) return existing;
    const group: PinWaitGroup = {
      resolves: new Set(),
      timer: setInterval(() => {
        this.trySettleWaiters(descId);
      }, pollMs),
    };
    this.waiters.set(descId, group);
    return group;
  }

  private trySettleWaiters(descId: number): void {
    const group = this.waiters.get(descId);
    if (!group || this.isPinned(descId)) return;
    if (group.timer !== undefined) {
      clearInterval(group.timer);
      group.timer = undefined;
    }
    this.waiters.delete(descId);
    for (const resolve of group.resolves) {
      resolve();
    }
  }
}
