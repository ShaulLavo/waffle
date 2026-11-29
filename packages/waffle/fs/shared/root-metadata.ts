import type { FileHandle, FileStat, FileTime } from "../../core/index.js";
import { validateMachineId } from "../../core/devices.js";
import { Int32ArrayConstructor, atomicsLoad } from "../../proc/intrinsics/core.js";
import type { PublicationConnection } from "../publication-internal.js";
import { MACHINE_ID_OFFSET, MAX_FILES, SLOT_WORDS } from "../storage-geometry.js";
import { FILE_SIZE, HANDLE, MODE, RESIDENT, REVISION_STATE, slotWord } from "./layout.js";

// Allocator-protected floor for reincarnated handles, even when a collision moves their slot.
// Header words 5 and 6 belong to connection owner allocation and attachment probing.
const FREED_REVISION_LOW = 7;
const FREED_REVISION_HIGH = 8;
// Slots with a nonzero kind word, maintained under the global lock, so a resource check does
// not scan the whole identity table. Other header words: 9 and 10 are DirtyAdmission's
// signals, 16 to 24 the identity allocator, and 32 onward the dirty-admission ledger.
export const REGISTERED_SLOTS = 11;
const REVISION = 10;
export const DIRTY_SIZE = 21;
export const DIRTY_MARK = 22;
export const FILE_LOCK = 8;

export const NLINK = 23;
// File times are unsigned 64-bit nanoseconds in two words each, starting on an even word.
export const MTIME = 2;
export const ATIME = 24;
export const CTIME = 26;
export const INO = 4;

const HEX_DIGITS = "0123456789abcdef";

function encodeSlotKind(kind: FileStat["kind"]): number {
  if (kind === "file") return 1;
  if (kind === "symlink") return 3;
  if (kind === "socket") return 4;
  return 2;
}

function decodeSlotKind(kind: number): FileStat["kind"] {
  if (kind === 1) return "file";
  if (kind === 3) return "symlink";
  if (kind === 4) return "socket";
  return "directory";
}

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

export function findSlot(slots: Int32Array, handle: FileHandle, create = false): number {
  if (!Number.isInteger(handle) || handle < 0 || handle >= 0x7ffffffe) return 0;
  const start = handle % (MAX_FILES - 1);
  let available = 0;
  for (let probe = 0; probe < MAX_FILES - 1; probe++) {
    const slot = ((start + probe) % (MAX_FILES - 1)) + 1;
    const key = Atomics.load(slots, slotWord(slot, HANDLE));
    if (key === handle + 1) return slot;
    if (key <= 0 && !available) available = slot;
    // A matching tombstone ends this handle's probe chain, even after table saturation.
    if (key === 0 || key === -handle - 1) return create ? available : 0;
  }
  return create ? available : 0;
}

export function readSlotTime(times: BigUint64Array, slot: number, field: number): FileTime {
  return Atomics.load(times, (slot * SLOT_WORDS + field) / 2);
}

function modeField(slots: Int32Array, slot: number): Pick<FileStat, "mode"> {
  const mode = slots[slotWord(slot, MODE)]!;
  return mode < 0 ? {} : { mode };
}

export function readSlotStat(
  slots: Int32Array,
  times: BigUint64Array,
  slot: number,
  kind: number,
): FileStat {
  return {
    kind: decodeSlotKind(kind),
    ino: Atomics.load(slots, slotWord(slot, INO)),
    nlink: Atomics.load(slots, slotWord(slot, NLINK)) >>> 0,
    size: kind !== 2 ? Atomics.load(slots, slotWord(slot, FILE_SIZE)) : 0,
    atime: readSlotTime(times, slot, ATIME),
    mtime: readSlotTime(times, slot, MTIME),
    ctime: readSlotTime(times, slot, CTIME),
    ...modeField(slots, slot),
  };
}

export function readSnapshotStat(slots: Int32Array, times: BigUint64Array, slot: number): FileStat {
  const base = slot * SLOT_WORDS;
  return {
    kind: "file",
    ino: slots[base + INO]!,
    nlink: slots[base + NLINK]! >>> 0,
    size: slots[base + FILE_SIZE]!,
    atime: readSlotTime(times, slot, ATIME),
    mtime: readSlotTime(times, slot, MTIME),
    ctime: readSlotTime(times, slot, CTIME),
    ...modeField(slots, slot),
  };
}

export function storeSlotTime(
  times: BigUint64Array,
  slot: number,
  field: number,
  time: FileTime,
): void {
  Atomics.store(times, (slot * SLOT_WORDS + field) / 2, time);
}
export function storeSlotTimes(
  timesView: BigUint64Array,
  slot: number,
  times: Pick<FileStat, "atime" | "mtime" | "ctime">,
): void {
  storeSlotTime(timesView, slot, ATIME, times.atime);
  storeSlotTime(timesView, slot, MTIME, times.mtime);
  storeSlotTime(timesView, slot, CTIME, times.ctime);
}
export function sameSlotTimes(
  timesView: BigUint64Array,
  slot: number,
  times: Pick<FileStat, "atime" | "mtime" | "ctime">,
): boolean {
  return (
    readSlotTime(timesView, slot, ATIME) === times.atime &&
    readSlotTime(timesView, slot, MTIME) === times.mtime &&
    readSlotTime(timesView, slot, CTIME) === times.ctime
  );
}

/** Revision reads and increments are covered by the file lock, including the carry. */
export function readSlotRevision(slots: Int32Array, slot: number): number {
  const base = slot * SLOT_WORDS;
  return (slots[base + REVISION_STATE]! >>> 1) * 0x100000000 + (slots[base + REVISION]! >>> 0);
}

export function advanceSlotRevision(slots: Int32Array, slot: number): void {
  const base = slot * SLOT_WORDS,
    low = slots[base + REVISION]!;
  slots[base + REVISION] = low + 1;
  if (low === -1) slots[base + REVISION_STATE] = slots[base + REVISION_STATE]! + 2;
}

export function writeRegisteredSlot(
  cells: Int32Array,
  slots: Int32Array,
  times: BigUint64Array,
  slot: number,
  stat: FileStat,
  loaded: boolean,
): void {
  const previousKind = Atomics.exchange(slots, slotWord(slot, 0), encodeSlotKind(stat.kind));
  if (!previousKind) Atomics.add(cells, REGISTERED_SLOTS, 1);
  Atomics.store(slots, slotWord(slot, FILE_SIZE), stat.size);
  Atomics.store(slots, slotWord(slot, INO), stat.ino);
  Atomics.store(slots, slotWord(slot, NLINK), stat.nlink);
  storeSlotTimes(times, slot, stat);
  Atomics.store(slots, slotWord(slot, MODE), stat.mode ?? -1);
  const floor = revisionFloor(cells);
  const revision = Math.max(readSlotRevision(slots, slot), floor) + 1;
  slots[slotWord(slot, REVISION)] = revision >>> 0;
  slots[slotWord(slot, REVISION_STATE)] =
    Math.floor(revision / 0x100000000) * 2 + (loaded ? RESIDENT : 0);
}

function revisionFloor(cells: Int32Array): number {
  return (cells[FREED_REVISION_HIGH]! >>> 0) * 0x100000000 + (cells[FREED_REVISION_LOW]! >>> 0);
}

export function clearRegisteredSlot(cells: Int32Array, slots: Int32Array, slot: number): void {
  const revision = readSlotRevision(slots, slot);
  const floor = revisionFloor(cells);
  if (revision > floor) {
    cells[FREED_REVISION_LOW] = revision >>> 0;
    cells[FREED_REVISION_HIGH] = Math.floor(revision / 0x100000000);
  }
  if (Atomics.load(slots, slotWord(slot, 0))) Atomics.sub(cells, REGISTERED_SLOTS, 1);
  for (let field = 0; field < HANDLE; field++)
    if (field !== FILE_LOCK) Atomics.store(slots, slotWord(slot, field), 0);
  slots[slotWord(slot, REVISION_STATE)]! &= ~RESIDENT;
  // Preserve the removed handle as a lookup terminator without moving any live slot.
  const key = slotWord(slot, HANDLE);
  Atomics.store(slots, key, -slots[key]!);
}

export function reconcileSlotDirty(
  slots: Int32Array,
  slot: number,
  handle: FileHandle,
  isDirty: (handle: FileHandle, kind: number, revision: number, dirtyMark: number) => boolean,
): number | undefined {
  const base = slot * SLOT_WORDS;
  const kind = slots[base]!;
  if (!kind || slots[base + HANDLE] !== handle + 1) return undefined;
  const revision = readSlotRevision(slots, slot);
  const dirtyMark = slots[base + DIRTY_MARK]!;
  if (!isDirty(handle, kind, revision, dirtyMark)) {
    slots[base + DIRTY_SIZE] = 0;
    slots[base + DIRTY_MARK] = 0;
    return undefined;
  }
  const resident = kind === 1 && (slots[base + REVISION_STATE]! & RESIDENT) !== 0;
  const size = resident ? slots[base + FILE_SIZE]! : 0;
  slots[base + DIRTY_SIZE] = size;
  slots[base + DIRTY_MARK] = 1;
  return size;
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
