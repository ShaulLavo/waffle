import { bytesEqual } from "../bytes.js";
import { Errno, VfsErrnoError } from "../errno.js";
import { BLOCK_SIZE } from "../types.js";
import { crc32 } from "./crc32.js";

const SUPERBLOCK_MAGIC = new Uint8Array([0x57, 0x41, 0x46, 0x46, 0x4c, 0x45, 0x46, 0x53]); // "WAFFLEFS"
export const FORMAT_MAJOR_V1 = 1;
export const SUPERBLOCK_HEADER_LENGTH = 96;
export const EXTENT_SIZE = 8 * 1024 * 1024; // 8 MiB
export const BLOCKS_PER_EXTENT = EXTENT_SIZE / BLOCK_SIZE; // 2048
export const NULL_PBN = 0xffff_ffff_ffff_ffffn;
const MAX_EXTENT_ID = 0xffff_ffff;
const MAX_COMMIT_SEQUENCE = 0xffff_ffff_ffff_fffen;
/** One past the last version 1 PBN: 43 address bits. */
const MAX_HIGH_WATER_MARK = 1n << 43n;

export const LifecycleState = {
  ACTIVE: 1,
  DELETING: 2,
  DELETED: 3,
} as const;

type LifecycleCode = (typeof LifecycleState)[keyof typeof LifecycleState];

/** Supported feature bitmasks for v1 (all zero initially). */
export const SUPPORTED_COMPAT_FEATURES = 0;
export const SUPPORTED_RO_COMPAT_FEATURES = 0;
export const SUPPORTED_INCOMPAT_FEATURES = 0;

export interface BlockAddress {
  readonly extent: number; // checked u32
  readonly block: number; // 0..2047
}

/**
 * Bytes a caller may read but not write or alias. The B-tree lends its cached entry bytes without
 * copying, and revision pins share those cached nodes, so a write would corrupt both. There is no
 * `buffer`, no mutator and no callback that would hand out the underlying array. Use `readView`
 * to decode and `copyBytes` for an owned copy.
 *
 * Scope: this stops accidental writes by our own code at compile time. It does not try to stop a
 * deliberate escape (`instanceof`/`ArrayBuffer.isView` narrowing, assignment to a writable index
 * signature, or a hand-built look-alike object); TypeScript cannot express that ownership and the
 * only producers are the B-tree's own cached Uint8Arrays.
 */
export interface ReadonlyBytes {
  readonly byteLength: number;
  readonly [index: number]: number;
}

/** The DataView getters decoders need. The view's buffer and setters stay out of reach. */
export interface ReadonlyByteView {
  getUint16(offset: number, littleEndian?: boolean): number;
  getUint32(offset: number, littleEndian?: boolean): number;
  getBigUint64(offset: number, littleEndian?: boolean): bigint;
}

/** Read lent bytes without copying them. Lent bytes are always a Uint8Array underneath. */
export function readView(bytes: ReadonlyBytes): ReadonlyByteView {
  const array = bytes as Uint8Array;
  return new DataView(array.buffer, array.byteOffset, array.byteLength);
}

/**
 * An owned copy of lent bytes, optionally a `[start, end)` range. The Uint8Array constructor always copies, even when the lent array
 * is a Node `Buffer`, whose `slice()` would return a view into the cache instead.
 */
export function copyBytes(bytes: ReadonlyBytes, start?: number, end?: number): Uint8Array {
  return new Uint8Array((bytes as Uint8Array).subarray(start, end));
}

export interface PhysicalRef {
  readonly pbn: bigint;
  readonly incarnation: bigint;
  readonly crc: number;
}

export const NULL_PHYSICAL_REF: PhysicalRef = Object.freeze({
  pbn: NULL_PBN,
  incarnation: 0n,
  crc: 0,
});

export interface SuperblockEnvelope {
  readonly majorVersion: number;
  readonly headerLength: number;
  readonly uuid: Uint8Array; // 16 bytes
  readonly commitSequence: bigint;
  readonly rootRef: PhysicalRef;
  readonly blockSize: number;
  readonly extentSize: number;
  readonly compatFeatures: number;
  readonly highWaterMark: bigint;
  readonly roCompatFeatures: number;
  readonly incompatFeatures: number;
  readonly lifecycle: LifecycleCode;
}

export class CorruptDiskError extends VfsErrnoError {
  readonly code: "CORRUPT_DISK" | "UNSUPPORTED_FORMAT" | "DELETED_WORKSPACE";

  constructor(code: "CORRUPT_DISK" | "UNSUPPORTED_FORMAT" | "DELETED_WORKSPACE", message: string) {
    super(Errno.EIO, message);
    this.code = code;
  }
}

/** Pack (extent, block) into u64 PBN with upper 21 bits strictly zero (Spec Section 6.1). */
export function packPbn(address: BlockAddress): bigint {
  if (!Number.isInteger(address.extent) || address.extent < 0 || address.extent > MAX_EXTENT_ID) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid extent id: ${address.extent}`);
  }
  if (!Number.isInteger(address.block) || address.block < 0 || address.block >= BLOCKS_PER_EXTENT) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid block index: ${address.block}`);
  }
  return (BigInt(address.extent) << 11n) | BigInt(address.block);
}

/** Decode and validate a u64 PBN (rejects NULL_PBN and nonzero upper 21 bits). */
export function unpackPbn(pbn: bigint): BlockAddress {
  if (pbn === NULL_PBN) throw new CorruptDiskError("CORRUPT_DISK", "Cannot unpack NULL_PBN");
  if (pbn < 0n || pbn >> 43n !== 0n) {
    throw new CorruptDiskError("CORRUPT_DISK", `PBN upper 21 bits nonzero: ${pbn.toString(16)}`);
  }
  return {
    extent: Number(pbn >> 11n),
    block: Number(pbn & 0x7ffn),
  };
}

export function isAllZeroBytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function crc32SuperblockSlot(slot: Uint8Array): number {
  // Spec §6.1: whole-slot 4,096-byte CRC-32 with the 4-byte checksum field at [4092..4095] zeroed.
  const copy = new Uint8Array(slot);
  copy[BLOCK_SIZE - 4] = 0;
  copy[BLOCK_SIZE - 3] = 0;
  copy[BLOCK_SIZE - 2] = 0;
  copy[BLOCK_SIZE - 1] = 0;
  return crc32(copy, 0, BLOCK_SIZE);
}

/** Encode a 4 KiB superblock slot with exact Section 6.1 offsets and 4,096-byte zeroed-CRC checksum. */
export function encodeSuperblockSlot(env: SuperblockEnvelope): Uint8Array {
  if (env.uuid.byteLength !== 16 || isAllZeroBytes(env.uuid)) {
    throw new VfsErrnoError(Errno.EINVAL, "UUID must be 16 non-zero bytes");
  }
  if (env.commitSequence > MAX_COMMIT_SEQUENCE) {
    throw new VfsErrnoError(Errno.ERANGE, "Commit sequence overflow");
  }
  if (env.lifecycle === LifecycleState.ACTIVE && env.rootRef.pbn === NULL_PBN) {
    throw new VfsErrnoError(Errno.EINVAL, "ACTIVE superblock requires a valid root reference");
  }
  if (
    env.lifecycle !== LifecycleState.ACTIVE &&
    (env.rootRef.pbn !== 0n || env.rootRef.incarnation !== 0n || env.rootRef.crc !== 0)
  ) {
    throw new VfsErrnoError(Errno.EINVAL, "Non-ACTIVE superblock must have zero root fields");
  }

  const slot = new Uint8Array(BLOCK_SIZE);
  const view = new DataView(slot.buffer, slot.byteOffset, slot.byteLength);
  slot.set(SUPERBLOCK_MAGIC, 0);
  view.setUint32(8, env.majorVersion, true);
  view.setUint32(12, env.headerLength, true);
  slot.set(env.uuid, 16);
  view.setBigUint64(32, env.commitSequence, true);
  view.setBigUint64(40, env.rootRef.pbn, true);
  view.setBigUint64(48, env.rootRef.incarnation, true);
  view.setUint32(56, env.rootRef.crc >>> 0, true);
  view.setUint32(60, env.blockSize, true);
  view.setUint32(64, env.extentSize, true);
  view.setUint32(68, env.compatFeatures >>> 0, true);
  view.setBigUint64(72, env.highWaterMark, true);
  view.setUint32(80, env.roCompatFeatures >>> 0, true);
  view.setUint32(84, env.incompatFeatures >>> 0, true);
  view.setUint32(88, env.lifecycle, true);
  view.setUint32(92, 0, true);
  const checksum = crc32(slot, 0, BLOCK_SIZE);
  view.setUint32(BLOCK_SIZE - 4, checksum, true);
  return slot;
}

/**
 * Decode and CRC-verify a 4 KiB superblock slot BEFORE semantic version/feature/lifecycle checks
 * so selectSuperblock never silently bypasses a newer CRC-valid slot (Spec Section 6.1).
 */
/** A decoded slot with the reserved space the envelope fields leave out. */
export interface DecodedSuperblock extends SuperblockEnvelope {
  /** The reserved u32 at offset 92; zero in every version. */
  readonly reservedWord: number;
  /** Whether every byte from the end of the header to the CRC is zero. */
  readonly paddingZero: boolean;
}

function isZeroRange(bytes: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

export function decodeSuperblockSlot(slot: Uint8Array): DecodedSuperblock | undefined {
  if (slot.byteLength !== BLOCK_SIZE) return undefined;
  for (let i = 0; i < SUPERBLOCK_MAGIC.byteLength; i++) {
    if (slot[i] !== SUPERBLOCK_MAGIC[i]) return undefined;
  }
  const view = new DataView(slot.buffer, slot.byteOffset, slot.byteLength);
  const storedCrc = view.getUint32(BLOCK_SIZE - 4, true);
  const actualCrc = crc32SuperblockSlot(slot);
  if (storedCrc !== actualCrc) return undefined;
  const headerLength = view.getUint32(12, true);
  if (headerLength < SUPERBLOCK_HEADER_LENGTH || headerLength > BLOCK_SIZE - 4) return undefined;
  return {
    majorVersion: view.getUint32(8, true),
    headerLength,
    uuid: slot.slice(16, 32),
    commitSequence: view.getBigUint64(32, true),
    rootRef: {
      pbn: view.getBigUint64(40, true),
      incarnation: view.getBigUint64(48, true),
      crc: view.getUint32(56, true),
    },
    blockSize: view.getUint32(60, true),
    extentSize: view.getUint32(64, true),
    compatFeatures: view.getUint32(68, true),
    highWaterMark: view.getBigUint64(72, true),
    roCompatFeatures: view.getUint32(80, true),
    incompatFeatures: view.getUint32(84, true),
    lifecycle: view.getUint32(88, true) as LifecycleCode,
    reservedWord: view.getUint32(92, true),
    paddingZero: isZeroRange(slot, headerLength, BLOCK_SIZE - 4),
  };
}

export interface SelectedSuperblock {
  readonly activeSlot: 0 | 1;
  readonly envelope: SuperblockEnvelope;
  readonly fallbackEnvelope: SuperblockEnvelope | undefined;
  readonly forcedReadOnly: boolean;
}

function chooseNewerSlot(
  s0: DecodedSuperblock | undefined,
  s1: DecodedSuperblock | undefined,
): {
  readonly activeSlot: 0 | 1;
  readonly chosen: DecodedSuperblock;
  readonly fallback: DecodedSuperblock | undefined;
} {
  if (!s0 && !s1) {
    throw new CorruptDiskError("CORRUPT_DISK", "Both superblock slots are invalid or torn");
  }
  if (s0 && !s1) return { activeSlot: 0, chosen: s0, fallback: undefined };
  if (!s0 && s1) return { activeSlot: 1, chosen: s1, fallback: undefined };
  const a = s0!;
  const b = s1!;
  // A slot naming another volume must not decide this volume's format, whichever is newer.
  if (!bytesEqual(a.uuid, b.uuid)) {
    throw new CorruptDiskError("CORRUPT_DISK", "Superblock slots name different volumes");
  }
  if (a.commitSequence === b.commitSequence) {
    if (!envelopesEqual(a, b)) {
      throw new CorruptDiskError("CORRUPT_DISK", "Conflicting equal-sequence superblock slots");
    }
    return { activeSlot: 0, chosen: a, fallback: b };
  }
  if (a.commitSequence > b.commitSequence) return { activeSlot: 0, chosen: a, fallback: b };
  return { activeSlot: 1, chosen: b, fallback: a };
}

/**
 * Select the authoritative superblock slot according to Spec Section 6.1:
 * - Pick highest recognizable CRC-valid sequence FIRST (never bypass newer unsupported commit!).
 * - Equal-sequence identical init copies are allowed; conflicting equal-sequence slots are corruption.
 * - Validate UUID, major version, geometry, feature masks, lifecycle, and root fields before mounting.
 */
export function selectSuperblock(
  slot0Bytes: Uint8Array,
  slot1Bytes: Uint8Array,
  expectedUuid?: Uint8Array,
): SelectedSuperblock {
  const { activeSlot, chosen, fallback } = chooseNewerSlot(
    decodeSuperblockSlot(slot0Bytes),
    decodeSuperblockSlot(slot1Bytes),
  );
  validateSelectedEnvelope(chosen, expectedUuid);
  const unknownRoCompat = (chosen.roCompatFeatures & ~SUPPORTED_RO_COMPAT_FEATURES) !== 0;
  return {
    activeSlot,
    envelope: chosen,
    fallbackEnvelope: fallback,
    forcedReadOnly: unknownRoCompat,
  };
}

/**
 * Classify a CRC-valid superblock. The whole fixed envelope, and for version 1 the whole version 1
 * layout, is checked first and fails CORRUPT_DISK. Only a fully well-formed slot whose sole
 * difference is a newer major version or an unknown incompatible feature is UNSUPPORTED_FORMAT,
 * which callers may discard.
 */
function validateSelectedEnvelope(env: DecodedSuperblock, expectedUuid?: Uint8Array): void {
  validateStableEnvelope(env, expectedUuid);
  if (env.majorVersion === FORMAT_MAJOR_V1) validateV1Layout(env);
  if (env.majorVersion !== FORMAT_MAJOR_V1) {
    throw new CorruptDiskError(
      "UNSUPPORTED_FORMAT",
      `Unsupported diskfs major version: ${env.majorVersion}`,
    );
  }
  if ((env.incompatFeatures & ~SUPPORTED_INCOMPAT_FEATURES) !== 0) {
    throw new CorruptDiskError(
      "UNSUPPORTED_FORMAT",
      `Unsupported incompatible feature mask: 0x${env.incompatFeatures.toString(16)}`,
    );
  }
}

function isKnownLifecycle(lifecycle: number): boolean {
  return (
    lifecycle === LifecycleState.ACTIVE ||
    lifecycle === LifecycleState.DELETING ||
    lifecycle === LifecycleState.DELETED
  );
}

function isPowerOfTwo(value: number): boolean {
  return value > 0 && (value & (value - 1)) === 0;
}

/** The fixed envelope every diskfs version keeps (Spec 6.1); a violation is damage. */
function validateStableEnvelope(env: DecodedSuperblock, expectedUuid?: Uint8Array): void {
  if (isAllZeroBytes(env.uuid)) {
    throw new CorruptDiskError("CORRUPT_DISK", "Superblock UUID cannot be all-zero");
  }
  if (expectedUuid && !bytesEqual(env.uuid, expectedUuid)) {
    throw new CorruptDiskError("CORRUPT_DISK", "Superblock UUID does not match workspace");
  }
  if (env.majorVersion === 0) {
    throw new CorruptDiskError("CORRUPT_DISK", "Superblock major version 0 is reserved");
  }
  if (env.reservedWord !== 0 || !env.paddingZero) {
    throw new CorruptDiskError("CORRUPT_DISK", "Superblock reserved space is not zero");
  }
  if (env.commitSequence > MAX_COMMIT_SEQUENCE) {
    throw new CorruptDiskError("CORRUPT_DISK", "Superblock commit sequence is out of range");
  }
  if (
    !isPowerOfTwo(env.blockSize) ||
    !isPowerOfTwo(env.extentSize) ||
    env.extentSize < env.blockSize
  ) {
    throw new CorruptDiskError(
      "CORRUPT_DISK",
      `Malformed superblock geometry: block=${env.blockSize}, extent=${env.extentSize}`,
    );
  }
  if (!isKnownLifecycle(env.lifecycle)) {
    throw new CorruptDiskError(
      "CORRUPT_DISK",
      `Unassigned superblock lifecycle state: ${String(env.lifecycle)}`,
    );
  }
  validateRootBounds(env);
}

function validateRootBounds(env: SuperblockEnvelope): void {
  if (env.lifecycle === LifecycleState.ACTIVE) {
    if (env.rootRef.pbn === NULL_PBN) {
      throw new CorruptDiskError("CORRUPT_DISK", "ACTIVE superblock has null root reference");
    }
    if (env.rootRef.incarnation === 0n) {
      throw new CorruptDiskError("CORRUPT_DISK", "ACTIVE superblock root incarnation is zero");
    }
    if (env.rootRef.pbn >= env.highWaterMark) {
      throw new CorruptDiskError("CORRUPT_DISK", "ACTIVE superblock rootRef exceeds highWaterMark");
    }
    return;
  }
  if (env.rootRef.pbn !== 0n || env.rootRef.incarnation !== 0n || env.rootRef.crc !== 0) {
    throw new CorruptDiskError(
      "CORRUPT_DISK",
      "Non-ACTIVE superblock must have zero root reference fields",
    );
  }
}

/** The version 1 layout, whatever features the slot names: fixed header, geometry and PBNs. */
function validateV1Layout(env: SuperblockEnvelope): void {
  if (env.headerLength !== SUPERBLOCK_HEADER_LENGTH) {
    throw new CorruptDiskError(
      "CORRUPT_DISK",
      `Version 1 superblock header length is ${env.headerLength}, not ${SUPERBLOCK_HEADER_LENGTH}`,
    );
  }
  if (env.blockSize !== BLOCK_SIZE || env.extentSize !== EXTENT_SIZE) {
    throw new CorruptDiskError(
      "CORRUPT_DISK",
      `Version 1 superblock has foreign geometry: block=${env.blockSize}, extent=${env.extentSize}`,
    );
  }
  if (env.lifecycle === LifecycleState.ACTIVE) unpackPbn(env.rootRef.pbn);
  if (env.highWaterMark > MAX_HIGH_WATER_MARK) {
    throw new CorruptDiskError("CORRUPT_DISK", "Superblock highWaterMark exceeds the PBN space");
  }
}

function envelopesEqual(a: SuperblockEnvelope, b: SuperblockEnvelope): boolean {
  return (
    a.majorVersion === b.majorVersion &&
    a.headerLength === b.headerLength &&
    bytesEqual(a.uuid, b.uuid) &&
    a.commitSequence === b.commitSequence &&
    a.rootRef.pbn === b.rootRef.pbn &&
    a.rootRef.incarnation === b.rootRef.incarnation &&
    a.rootRef.crc === b.rootRef.crc &&
    a.blockSize === b.blockSize &&
    a.extentSize === b.extentSize &&
    a.compatFeatures === b.compatFeatures &&
    a.highWaterMark === b.highWaterMark &&
    a.roCompatFeatures === b.roCompatFeatures &&
    a.incompatFeatures === b.incompatFeatures &&
    a.lifecycle === b.lifecycle
  );
}

export function bytesToUuid(bytes: Uint8Array): string {
  if (bytes.byteLength !== 16) throw new VfsErrnoError(Errno.EINVAL, "UUID must be 16 bytes");
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
