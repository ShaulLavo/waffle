import { Errno, VfsErrnoError } from "../errno.js";
import { BLOCK_SIZE, type EntryVersion, type NodeKind } from "../types.js";
import { crc32 } from "./crc32.js";
import { CorruptDiskError, type PhysicalRef } from "./format.js";

export const INLINE_DATA_MAX_BYTES = 256;

const KIND_TO_CODE: Record<NodeKind, number> = {
  file: 1,
  directory: 2,
  symlink: 3,
  fifo: 4,
  socket: 5,
  device: 6,
};

const CODE_TO_KIND: Record<number, NodeKind> = {
  1: "file",
  2: "directory",
  3: "symlink",
  4: "fifo",
  5: "socket",
  6: "device",
};

const FLAG_INLINE = 1 << 0;
const FLAG_INODE_SEALED = 1 << 1;
const FLAG_TREE_SEALED = 1 << 2;
const FLAG_VERIFIED_DIGEST = 1 << 3;
const VERIFIED_DIGEST_BYTES = 32;

const INODE_FIXED_BYTES = 112;

/**
 * Longest symlink target diskfs stores. The target lives inline in the inode record
 * (`INODE_FIXED_BYTES` plus the target), which must fit one 4 KiB B+tree node.
 */
export const DISKFS_SYMLINK_TARGET_MAX = 3840;

/** Refuse an over-long target with ENAMETOOLONG before any entry is detached or inserted. */
export function assertSymlinkTargetFits(target: Uint8Array): void {
  if (target.byteLength > DISKFS_SYMLINK_TARGET_MAX) {
    throw new VfsErrnoError(Errno.ENAMETOOLONG, "Symlink target exceeds the diskfs limit");
  }
}

export interface DiskInode {
  readonly ino: bigint;
  readonly generation: bigint;
  readonly kind: NodeKind;
  mode: number;
  uid: number;
  gid: number;
  nlink: bigint;
  size: bigint;
  blocks: bigint;
  atimeNs: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  contentVersion: bigint;
  metadataVersion: bigint;
  dirRevision: bigint;
  inodeSealed: boolean;
  treeSealed: boolean;
  /** Inline payload for small files (<= 256 B) or symlink target bytes. */
  inlineData?: Uint8Array;
  /** Optional 32-byte SHA-256 content digest persisted by streamed publication for `contentVersion`. */
  verifiedDigest?: Uint8Array;
}

export interface DirEntryRecord {
  readonly targetIno: bigint;
  readonly entryVersion: bigint;
  readonly kind: NodeKind;
}

export interface FileBlockRecord {
  readonly ref: PhysicalRef;
}

export interface OrphanRecord {
  readonly ownerEpoch: bigint;
}

export interface StageRecord {
  readonly stageId: bigint;
  readonly ino: bigint;
  readonly ownerEpoch: bigint;
  readonly size: bigint;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export interface ReceiptRecord {
  readonly commitSequence: bigint;
  readonly mutationSeq: bigint;
  readonly targetIno: bigint;
  readonly fingerprint: Uint8Array;
  /** 8-byte binding digest over destination, preconditions, and staged content. */
  readonly bindingDigest: Uint8Array;
  /** Original committed entry version returned on idempotent replay/reconcile. */
  readonly entryVersion: EntryVersion;
  /** Durable effect kind persisted for reconcile() across reopen (§12). */
  readonly effect?: "published" | "detached-tree";
}

export const EXTENT_STATE_ACTIVE = 1;
export const EXTENT_STATE_RECLAIMING = 2;

export const EXTENT_GROUP_METADATA = 0;
export const EXTENT_GROUP_DATA = 1;

export type ExtentLocalityGroup = typeof EXTENT_GROUP_METADATA | typeof EXTENT_GROUP_DATA;

export interface ExtentStateRecord {
  readonly extentId: number;
  readonly allocatedBlocks: number;
  readonly liveBlocks: number;
  readonly state: number; // 1 = active, 2 = reclaiming
  readonly localityGroup?: ExtentLocalityGroup;
}

export interface FreeIntervalRecord {
  readonly startPbn: bigint;
  readonly blockCount: bigint;
}

export function encodeInode(inode: DiskInode): Uint8Array {
  const inlineBytes = inode.inlineData;
  const inlineLen = inlineBytes ? inlineBytes.byteLength : 0;
  const digest =
    inode.verifiedDigest && inode.verifiedDigest.byteLength === VERIFIED_DIGEST_BYTES
      ? inode.verifiedDigest
      : undefined;
  const digestLen = digest ? VERIFIED_DIGEST_BYTES : 0;
  const out = new Uint8Array(INODE_FIXED_BYTES + inlineLen + digestLen);
  const view = new DataView(out.buffer);
  let flags = 0;
  if (inlineBytes !== undefined) flags |= FLAG_INLINE;
  if (inode.inodeSealed) flags |= FLAG_INODE_SEALED;
  if (inode.treeSealed) flags |= FLAG_TREE_SEALED;
  if (digest) flags |= FLAG_VERIFIED_DIGEST;

  view.setBigUint64(0, inode.ino, true);
  view.setBigUint64(8, inode.generation, true);
  out[16] = KIND_TO_CODE[inode.kind];
  out[17] = flags;
  view.setUint16(18, inlineLen, true);
  view.setUint32(20, inode.mode >>> 0, true);
  view.setUint32(24, inode.uid >>> 0, true);
  view.setUint32(28, inode.gid >>> 0, true);
  view.setBigUint64(32, inode.nlink, true);
  view.setBigUint64(40, inode.size, true);
  view.setBigUint64(48, inode.blocks, true);
  view.setBigUint64(56, inode.atimeNs, true);
  view.setBigUint64(64, inode.mtimeNs, true);
  view.setBigUint64(72, inode.ctimeNs, true);
  view.setBigUint64(80, inode.contentVersion, true);
  view.setBigUint64(88, inode.metadataVersion, true);
  view.setBigUint64(96, inode.dirRevision, true);
  view.setBigUint64(104, 0n, true);
  if (inlineBytes && inlineLen > 0) {
    out.set(inlineBytes, INODE_FIXED_BYTES);
  }
  if (digest) {
    out.set(digest, INODE_FIXED_BYTES + inlineLen);
  }
  return out;
}

export function decodeInode(bytes: Uint8Array): DiskInode {
  if (bytes.byteLength < INODE_FIXED_BYTES) {
    throw new CorruptDiskError("CORRUPT_DISK", "Truncated inode record");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const kind = CODE_TO_KIND[bytes[16]!];
  if (!kind) throw new CorruptDiskError("CORRUPT_DISK", `Unknown inode kind code ${bytes[16]}`);
  const flags = bytes[17]!;
  const inlineLen = view.getUint16(18, true);
  const hasDigest = (flags & FLAG_VERIFIED_DIGEST) !== 0;
  const digestLen = hasDigest ? VERIFIED_DIGEST_BYTES : 0;
  if (INODE_FIXED_BYTES + inlineLen + digestLen !== bytes.byteLength) {
    throw new CorruptDiskError("CORRUPT_DISK", "Inode inline payload length mismatch");
  }
  const hasInline = (flags & FLAG_INLINE) !== 0;
  const digestStart = INODE_FIXED_BYTES + inlineLen;
  return {
    ino: view.getBigUint64(0, true),
    generation: view.getBigUint64(8, true),
    kind,
    mode: view.getUint32(20, true),
    uid: view.getUint32(24, true),
    gid: view.getUint32(28, true),
    nlink: view.getBigUint64(32, true),
    size: view.getBigUint64(40, true),
    blocks: view.getBigUint64(48, true),
    atimeNs: view.getBigUint64(56, true),
    mtimeNs: view.getBigUint64(64, true),
    ctimeNs: view.getBigUint64(72, true),
    contentVersion: view.getBigUint64(80, true),
    metadataVersion: view.getBigUint64(88, true),
    dirRevision: view.getBigUint64(96, true),
    inodeSealed: (flags & FLAG_INODE_SEALED) !== 0,
    treeSealed: (flags & FLAG_TREE_SEALED) !== 0,
    ...(hasInline
      ? { inlineData: bytes.slice(INODE_FIXED_BYTES, INODE_FIXED_BYTES + inlineLen) }
      : {}),
    ...(hasDigest
      ? { verifiedDigest: bytes.slice(digestStart, digestStart + VERIFIED_DIGEST_BYTES) }
      : {}),
  };
}

export function encodeDirEntry(entry: DirEntryRecord): Uint8Array {
  const out = new Uint8Array(17);
  const view = new DataView(out.buffer);
  view.setBigUint64(0, entry.targetIno, true);
  view.setBigUint64(8, entry.entryVersion, true);
  out[16] = KIND_TO_CODE[entry.kind];
  return out;
}

export function decodeDirEntry(bytes: Uint8Array): DirEntryRecord {
  if (bytes.byteLength !== 17) {
    throw new CorruptDiskError("CORRUPT_DISK", "Invalid directory entry record length");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const kind = CODE_TO_KIND[bytes[16]!];
  if (!kind) throw new CorruptDiskError("CORRUPT_DISK", `Unknown dir entry kind ${bytes[16]}`);
  return {
    targetIno: view.getBigUint64(0, true),
    entryVersion: view.getBigUint64(8, true),
    kind,
  };
}

export function encodeFileBlock(rec: FileBlockRecord): Uint8Array {
  const out = new Uint8Array(20);
  const view = new DataView(out.buffer);
  view.setBigUint64(0, rec.ref.pbn, true);
  view.setBigUint64(8, rec.ref.incarnation, true);
  view.setUint32(16, rec.ref.crc >>> 0, true);
  return out;
}

export function decodeFileBlock(bytes: Uint8Array): FileBlockRecord {
  if (bytes.byteLength !== 20) {
    throw new CorruptDiskError("CORRUPT_DISK", "Invalid file block record length");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    ref: {
      pbn: view.getBigUint64(0, true),
      incarnation: view.getBigUint64(8, true),
      crc: view.getUint32(16, true),
    },
  };
}

export function encodeOrphan(rec: OrphanRecord): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, rec.ownerEpoch, true);
  return out;
}

export function decodeOrphan(bytes: Uint8Array): OrphanRecord {
  if (bytes.byteLength !== 8) {
    throw new CorruptDiskError("CORRUPT_DISK", "Invalid orphan record length");
  }
  return {
    ownerEpoch: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(
      0,
      true,
    ),
  };
}

export function encodeStage(rec: StageRecord): Uint8Array {
  const out = new Uint8Array(32);
  const view = new DataView(out.buffer);
  view.setBigUint64(0, rec.stageId, true);
  view.setBigUint64(8, rec.ino, true);
  view.setBigUint64(16, rec.ownerEpoch, true);
  view.setBigUint64(24, rec.size, true);
  return out;
}

export function decodeStage(bytes: Uint8Array): StageRecord {
  if (bytes.byteLength !== 32) {
    throw new CorruptDiskError("CORRUPT_DISK", "Invalid stage record length");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    stageId: view.getBigUint64(0, true),
    ino: view.getBigUint64(8, true),
    ownerEpoch: view.getBigUint64(16, true),
    size: view.getBigUint64(24, true),
  };
}

export function encodeReceipt(rec: ReceiptRecord): Uint8Array {
  const fBytes = utf8Encoder.encode(rec.entryVersion.file);
  const eBytes = utf8Encoder.encode(rec.entryVersion.entry);
  const cBytes = utf8Encoder.encode(rec.entryVersion.content);
  const mBytes = utf8Encoder.encode(rec.entryVersion.metadata);
  if (rec.bindingDigest.byteLength !== 32) {
    throw new CorruptDiskError("CORRUPT_DISK", "Receipt bindingDigest must be 32 bytes (SHA-256)");
  }
  const effectFlag = rec.effect === "detached-tree" ? 1 : 0;
  const total =
    28 +
    rec.fingerprint.byteLength +
    32 +
    8 +
    fBytes.byteLength +
    eBytes.byteLength +
    cBytes.byteLength +
    mBytes.byteLength +
    (effectFlag !== 0 ? 1 : 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setBigUint64(0, rec.commitSequence, true);
  view.setBigUint64(8, rec.mutationSeq, true);
  view.setBigUint64(16, rec.targetIno, true);
  view.setUint32(24, rec.fingerprint.byteLength, true);
  let pos = 28;
  out.set(rec.fingerprint, pos);
  pos += rec.fingerprint.byteLength;
  out.set(rec.bindingDigest, pos);
  pos += 32;
  for (const part of [fBytes, eBytes, cBytes, mBytes]) {
    view.setUint16(pos, part.byteLength, true);
    pos += 2;
    out.set(part, pos);
    pos += part.byteLength;
  }
  if (effectFlag !== 0) out[pos] = effectFlag;
  return out;
}

export function decodeReceipt(bytes: Uint8Array): ReceiptRecord {
  if (bytes.byteLength < 68) {
    throw new CorruptDiskError("CORRUPT_DISK", "Invalid receipt record length");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fpLen = view.getUint32(24, true);
  let pos = 28 + fpLen;
  if (pos + 40 > bytes.byteLength) {
    throw new CorruptDiskError("CORRUPT_DISK", "Receipt fingerprint length mismatch");
  }
  const fingerprint = bytes.slice(28, pos);
  const bindingDigest = bytes.slice(pos, pos + 32);
  pos += 32;
  const fields: string[] = [];
  for (let i = 0; i < 4; i++) {
    if (pos + 2 > bytes.byteLength) {
      throw new CorruptDiskError("CORRUPT_DISK", "Truncated receipt entry version");
    }
    const len = view.getUint16(pos, true);
    pos += 2;
    if (pos + len > bytes.byteLength) {
      throw new CorruptDiskError("CORRUPT_DISK", "Truncated receipt entry version string");
    }
    fields.push(utf8Decoder.decode(bytes.subarray(pos, pos + len)));
    pos += len;
  }
  let effect: "published" | "detached-tree" = "published";
  if (pos + 1 === bytes.byteLength) {
    const flag = bytes[pos++]!;
    if (flag !== 0 && flag !== 1) {
      throw new CorruptDiskError("CORRUPT_DISK", `Unknown receipt effect flag: ${flag}`);
    }
    effect = flag === 1 ? "detached-tree" : "published";
  }
  if (pos !== bytes.byteLength) {
    throw new CorruptDiskError("CORRUPT_DISK", "Trailing bytes in receipt record");
  }
  return {
    commitSequence: view.getBigUint64(0, true),
    mutationSeq: view.getBigUint64(8, true),
    targetIno: view.getBigUint64(16, true),
    fingerprint,
    bindingDigest,
    entryVersion: {
      file: fields[0]!,
      entry: fields[1]!,
      content: fields[2]!,
      metadata: fields[3]!,
    },
    effect,
  };
}

export function encodeExtentState(rec: ExtentStateRecord): Uint8Array {
  const out = new Uint8Array(20);
  const view = new DataView(out.buffer);
  view.setUint32(0, rec.extentId >>> 0, true);
  view.setUint32(4, rec.allocatedBlocks >>> 0, true);
  view.setUint32(8, rec.liveBlocks >>> 0, true);
  view.setUint32(12, rec.state >>> 0, true);
  view.setUint32(16, (rec.localityGroup ?? EXTENT_GROUP_METADATA) >>> 0, true);
  return out;
}

export function decodeExtentState(bytes: Uint8Array): ExtentStateRecord {
  if (bytes.byteLength !== 20) {
    throw new CorruptDiskError("CORRUPT_DISK", "Invalid extent state record length");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const group = view.getUint32(16, true);
  if (group !== EXTENT_GROUP_METADATA && group !== EXTENT_GROUP_DATA) {
    throw new CorruptDiskError("CORRUPT_DISK", "Invalid extent locality group");
  }
  return {
    extentId: view.getUint32(0, true),
    allocatedBlocks: view.getUint32(4, true),
    liveBlocks: view.getUint32(8, true),
    state: view.getUint32(12, true),
    localityGroup: group,
  };
}

export function encodeFreeIntervalCount(blockCount: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, blockCount, true);
  return out;
}

export function decodeFreeIntervalCount(bytes: Uint8Array): bigint {
  if (bytes.byteLength !== 8) {
    throw new CorruptDiskError("CORRUPT_DISK", "Invalid free interval record length");
  }
  const count = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(
    0,
    true,
  );
  if (count === 0n) {
    throw new CorruptDiskError("CORRUPT_DISK", "Zero-length free interval record");
  }
  return count;
}

/**
 * Admitted block buffers are immutable, so a buffer that already matched a reference CRC matches it
 * again. Keyed by buffer identity: speculative read-ahead neighbours have no entry until first use.
 */
const verifiedCrc = new WeakMap<Uint8Array, number>();

/** Record that this kernel computed `crc` over `bytes` itself, as the block's writer. */
export function noteDataBlockCrc(bytes: Uint8Array, crc: number): void {
  verifiedCrc.set(bytes, crc >>> 0);
}

/** Verify a raw 4 KiB data block against its parent FileBlockRecord CRC-32. */
export function verifyDataBlock(bytes: Uint8Array, ref: PhysicalRef): void {
  if (bytes.byteLength !== BLOCK_SIZE) {
    throw new CorruptDiskError("CORRUPT_DISK", "Data block is not 4 KiB");
  }
  const expected = ref.crc >>> 0;
  if (verifiedCrc.get(bytes) === expected) return;
  const actual = crc32(bytes, 0, BLOCK_SIZE);
  if (actual !== expected) {
    throw new CorruptDiskError("CORRUPT_DISK", "Data block CRC mismatch");
  }
  verifiedCrc.set(bytes, expected);
}

/** Format a 32-byte digest as lowercase hex. */
export function digestToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

/** Convert an on-disk `DiskInode` to a public VFS `InodeRecord`. */
export function diskInodeToRecord(
  volumeId: string,
  devId: bigint,
  node: DiskInode,
): {
  readonly ino: bigint;
  readonly dev: bigint;
  readonly kind: DiskInode["kind"];
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly nlink: bigint;
  readonly size: bigint;
  readonly blocks: bigint;
  readonly atimeNs: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly fileIdentity: string;
  readonly contentVersion: string;
  readonly metadataVersion: string;
  readonly dirRevision: bigint;
  readonly inodeSealed: boolean;
  readonly treeSealed: boolean;
} {
  return {
    ino: node.ino,
    dev: devId,
    kind: node.kind,
    mode: node.mode,
    uid: node.uid,
    gid: node.gid,
    nlink: node.nlink,
    size: node.size,
    blocks: node.blocks,
    atimeNs: node.atimeNs,
    mtimeNs: node.mtimeNs,
    ctimeNs: node.ctimeNs,
    fileIdentity: `${volumeId}:${node.ino.toString(16)}:${node.generation.toString(16)}`,
    contentVersion: `${volumeId}:c:${node.contentVersion.toString(16)}`,
    metadataVersion: `${volumeId}:m:${node.metadataVersion.toString(16)}`,
    dirRevision: node.dirRevision,
    inodeSealed: node.inodeSealed,
    treeSealed: node.treeSealed,
  };
}
