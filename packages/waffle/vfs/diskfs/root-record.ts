import { BLOCK_SIZE } from "../types.js";
import { crc32 } from "./crc32.js";
import {
  CorruptDiskError,
  NULL_PBN,
  NULL_PHYSICAL_REF,
  unpackPbn,
  type PhysicalRef,
} from "./format.js";

const ROOT_RECORD_MAGIC = 0x54524657; // "WFRT" little-endian
const ROOT_RECORD_VERSION = 1;
const ROOT_CRC_OFFSET = BLOCK_SIZE - 4;

export interface DiskfsRoots {
  inodes: PhysicalRef;
  openOrphans: PhysicalRef;
  dirEntries: PhysicalRef;
  fileBlocks: PhysicalRef;
  reverseLinks: PhysicalRef;
  receipts: PhysicalRef;
  stages: PhysicalRef;
  retiringTrees: PhysicalRef;
  extents: PhysicalRef;
  freeIntervals: PhysicalRef;
  reservedIntervals: PhysicalRef;
}

export interface RootRecord {
  readonly version: number;
  readonly incarnation: bigint;
  readonly nextIno: bigint;
  readonly nextIncarnation: bigint;
  readonly mutationSeq: bigint;
  readonly ownerEpoch: bigint;
  readonly allocatedBlocks: bigint;
  readonly highWaterMark: bigint;
  readonly roots: DiskfsRoots;
}

export function createEmptyRoots(): DiskfsRoots {
  return {
    inodes: NULL_PHYSICAL_REF,
    openOrphans: NULL_PHYSICAL_REF,
    dirEntries: NULL_PHYSICAL_REF,
    fileBlocks: NULL_PHYSICAL_REF,
    reverseLinks: NULL_PHYSICAL_REF,
    receipts: NULL_PHYSICAL_REF,
    stages: NULL_PHYSICAL_REF,
    retiringTrees: NULL_PHYSICAL_REF,
    extents: NULL_PHYSICAL_REF,
    freeIntervals: NULL_PHYSICAL_REF,
    reservedIntervals: NULL_PHYSICAL_REF,
  };
}

export function cloneRoots(roots: DiskfsRoots): DiskfsRoots {
  return { ...roots };
}

function writeRef(view: DataView, offset: number, ref: PhysicalRef): number {
  view.setBigUint64(offset, ref.pbn, true);
  view.setBigUint64(offset + 8, ref.incarnation, true);
  view.setUint32(offset + 16, ref.crc >>> 0, true);
  return offset + 20;
}

function readRef(
  view: DataView,
  offset: number,
): { readonly ref: PhysicalRef; readonly next: number } {
  const pbn = view.getBigUint64(offset, true);
  const incarnation = view.getBigUint64(offset + 8, true);
  const crc = view.getUint32(offset + 16, true);
  return { ref: { pbn, incarnation, crc }, next: offset + 20 };
}

/** Encode a 4 KiB CRC-checked root record page containing all B+tree roots and counters. */
export function encodeRootRecord(record: RootRecord): Uint8Array {
  const page = new Uint8Array(BLOCK_SIZE);
  const view = new DataView(page.buffer);
  view.setUint32(0, ROOT_RECORD_MAGIC, true);
  view.setUint32(4, record.version, true);
  view.setBigUint64(8, record.incarnation, true);
  view.setBigUint64(16, record.nextIno, true);
  view.setBigUint64(24, record.nextIncarnation, true);
  view.setBigUint64(32, record.mutationSeq, true);
  view.setBigUint64(40, record.ownerEpoch, true);
  view.setBigUint64(48, record.allocatedBlocks, true);
  view.setBigUint64(56, record.highWaterMark, true);

  let pos = 64;
  pos = writeRef(view, pos, record.roots.inodes);
  pos = writeRef(view, pos, record.roots.openOrphans);
  pos = writeRef(view, pos, record.roots.dirEntries);
  pos = writeRef(view, pos, record.roots.fileBlocks);
  pos = writeRef(view, pos, record.roots.reverseLinks);
  pos = writeRef(view, pos, record.roots.receipts);
  pos = writeRef(view, pos, record.roots.stages);
  pos = writeRef(view, pos, record.roots.retiringTrees);
  pos = writeRef(view, pos, record.roots.extents);
  pos = writeRef(view, pos, record.roots.freeIntervals);
  writeRef(view, pos, record.roots.reservedIntervals);

  const checksum = crc32(page, 0, ROOT_CRC_OFFSET);
  view.setUint32(ROOT_CRC_OFFSET, checksum, true);
  return page;
}

/**
 * Verify the parts of a root record every format keeps: its 4 KiB length, its checksum against
 * the page and the superblock's reference, and a positive incarnation matching the reference.
 * Runs before format support is decided, so a damaged root never reads as a newer format.
 */
export function verifyRootEnvelope(page: Uint8Array, expected: PhysicalRef): void {
  if (page.byteLength !== BLOCK_SIZE) {
    throw new CorruptDiskError("CORRUPT_DISK", "Root record page is not 4 KiB");
  }
  const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
  const storedCrc = view.getUint32(ROOT_CRC_OFFSET, true);
  const actualCrc = crc32(page, 0, ROOT_CRC_OFFSET);
  if (storedCrc !== actualCrc || actualCrc !== expected.crc >>> 0) {
    throw new CorruptDiskError("CORRUPT_DISK", "Root record CRC mismatch");
  }
  // Root allocations start at a positive incarnation.
  const incarnation = view.getBigUint64(8, true);
  if (incarnation === 0n || expected.incarnation === 0n) {
    throw new CorruptDiskError("CORRUPT_DISK", "Root record incarnation is zero");
  }
  if (incarnation !== expected.incarnation) {
    throw new CorruptDiskError("CORRUPT_DISK", "Root record incarnation mismatch");
  }
}

/** Whether a root record page still names itself a version 1 root ("WFRT", version 1). */
export function declaresVersion1Root(page: Uint8Array): boolean {
  const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
  return (
    view.getUint32(0, true) === ROOT_RECORD_MAGIC && view.getUint32(4, true) === ROOT_RECORD_VERSION
  );
}

/**
 * Decode and verify a 4 KiB version 1 root record against the superblock's PhysicalRef. Only a
 * supported superblock leads here, so any other root record version is damage.
 */
export function decodeRootRecord(page: Uint8Array, expected: PhysicalRef): RootRecord {
  verifyRootEnvelope(page, expected);
  const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
  if (view.getUint32(0, true) !== ROOT_RECORD_MAGIC) {
    throw new CorruptDiskError("CORRUPT_DISK", "Invalid root record magic");
  }
  const version = view.getUint32(4, true);
  if (version !== ROOT_RECORD_VERSION) {
    throw new CorruptDiskError(
      "CORRUPT_DISK",
      `Root record version ${version} under a version ${ROOT_RECORD_VERSION} superblock`,
    );
  }
  const incarnation = expected.incarnation;

  let pos = 64;
  const inodes = readRef(view, pos);
  pos = inodes.next;
  const openOrphans = readRef(view, pos);
  pos = openOrphans.next;
  const dirEntries = readRef(view, pos);
  pos = dirEntries.next;
  const fileBlocks = readRef(view, pos);
  pos = fileBlocks.next;
  const reverseLinks = readRef(view, pos);
  pos = reverseLinks.next;
  const receipts = readRef(view, pos);
  pos = receipts.next;
  const stages = readRef(view, pos);
  pos = stages.next;
  const retiringTrees = readRef(view, pos);
  pos = retiringTrees.next;
  const extents = readRef(view, pos);
  pos = extents.next;
  const freeIntervals = readRef(view, pos);
  pos = freeIntervals.next;
  const reservedIntervals = readRef(view, pos);

  const nextIno = view.getBigUint64(16, true);
  const nextIncarnation = view.getBigUint64(24, true);
  const mutationSeq = view.getBigUint64(32, true);
  const ownerEpoch = view.getBigUint64(40, true);
  const allocatedBlocks = view.getBigUint64(48, true);
  const highWaterMark = view.getBigUint64(56, true);
  if (nextIno < 2n || nextIncarnation <= incarnation || ownerEpoch < 1n) {
    throw new CorruptDiskError("CORRUPT_DISK", "Root record counters are out of bounds");
  }
  if (
    allocatedBlocks === 0n ||
    highWaterMark === 0n ||
    allocatedBlocks > highWaterMark ||
    highWaterMark > 1n << 43n ||
    expected.pbn >= highWaterMark
  ) {
    throw new CorruptDiskError("CORRUPT_DISK", "Root record allocation bounds are invalid");
  }
  const roots: DiskfsRoots = {
    inodes: inodes.ref,
    openOrphans: openOrphans.ref,
    dirEntries: dirEntries.ref,
    fileBlocks: fileBlocks.ref,
    reverseLinks: reverseLinks.ref,
    receipts: receipts.ref,
    stages: stages.ref,
    retiringTrees: retiringTrees.ref,
    extents: extents.ref,
    freeIntervals: freeIntervals.ref,
    reservedIntervals: reservedIntervals.ref,
  };
  for (const ref of Object.values(roots)) {
    if (ref.pbn === NULL_PBN) continue;
    unpackPbn(ref.pbn);
    if (ref.pbn >= highWaterMark) {
      throw new CorruptDiskError("CORRUPT_DISK", "Root record tree ref exceeds highWaterMark");
    }
  }

  return {
    version,
    incarnation,
    nextIno,
    nextIncarnation,
    mutationSeq,
    ownerEpoch,
    allocatedBlocks,
    highWaterMark,
    roots,
  };
}
