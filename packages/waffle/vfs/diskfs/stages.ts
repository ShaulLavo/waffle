import { bytesEqual, validateEntryName } from "../bytes.js";
import { Errno, VfsErrnoError } from "../errno.js";
import { assertUnsealedDirectory } from "../permissions.js";
import {
  BLOCK_SIZE,
  MAX_FILE_SIZE,
  type CommitReceipt,
  type EntryVersion,
  type InodeId,
  type InodeRecord,
  type VolumeId,
} from "../types.js";
import type { CowBTree } from "./btree.js";
import {
  INLINE_DATA_MAX_BYTES,
  decodeDirEntry,
  decodeReceipt,
  encodeFileBlock,
  encodeReceipt,
  encodeStage,
  type DiskInode,
  type ReceiptRecord,
} from "./codec.js";
import type { PhysicalRef } from "./format.js";
import {
  KeyTag,
  encodeBytesKey,
  encodeDirEntryKey,
  encodeFileBlockKey,
  encodeU64Key,
} from "./keys.js";
import type { DiskfsRoots } from "./root-record.js";

const BLOCK_SIZE_BIG = BigInt(BLOCK_SIZE);
const STAGE_FLUSH_THRESHOLD_BLOCKS = 64;
const utf8Encoder = new TextEncoder();

export interface FileStageHandle {
  readonly stageId: bigint;
  readonly inode: InodeId;
  size: bigint;
  readonly tail: Uint8Array;
  tailUsed: number;
  closed: boolean;
  dirtyBlocksSinceFlush: number;
}

export interface DiskfsStageHost {
  readonly volumeId: VolumeId;
  readonly btree: CowBTree;
  readonly roots: DiskfsRoots;
  readonly activeStages: Map<bigint, FileStageHandle>;
  readonly ownerEpoch: bigint;
  readonly commitSequence: bigint;
  readonly mutationSeq: bigint;
  readonly readOnlyDriver: boolean;
  readonly released: boolean;
  allocIno(): bigint;
  allocIncarnation(): bigint;
  nextMutationSeq(): bigint;
  markDirty(): void;
  requireInode(ino: InodeId): Promise<DiskInode>;
  requireDirectory(ino: InodeId): Promise<DiskInode>;
  putInode(node: DiskInode): Promise<void>;
  attachEntry(parent: DiskInode, name: Uint8Array, child: DiskInode): Promise<bigint>;
  detachEntry(parent: DiskInode, name: Uint8Array, targetIno: InodeId): Promise<DiskInode>;
  deleteInodeAndBlocks(ino: InodeId): Promise<void>;
  allocateDataBlock(bytes: Uint8Array): Promise<PhysicalRef>;
  flushPendingBlocksToDiskOnly(): Promise<void>;
  assertFullEntryVersion(
    parentIno: InodeId,
    existingRaw: Uint8Array | undefined,
    expected: EntryVersion,
  ): Promise<void>;
  toRecord(node: DiskInode): InodeRecord;
}

function nowNs(): bigint {
  return BigInt(Date.now()) * 1_000_000n;
}

export function encodeOpIdKey(opId: string): Uint8Array {
  return encodeBytesKey(KeyTag.RECEIPT, utf8Encoder.encode(opId));
}

export async function createFileStage(
  host: DiskfsStageHost,
  options: { readonly mode?: number; readonly uid?: number; readonly gid?: number },
): Promise<FileStageHandle> {
  const ino = host.allocIno();
  const stageId = host.allocIncarnation();
  const now = nowNs();
  const node: DiskInode = {
    ino,
    generation: host.allocIncarnation(),
    kind: "file",
    mode: (options.mode ?? 0o644) & 0o7777,
    uid: options.uid ?? 0,
    gid: options.gid ?? 0,
    nlink: 0n,
    size: 0n,
    blocks: 0n,
    atimeNs: now,
    mtimeNs: now,
    ctimeNs: now,
    contentVersion: 1n,
    metadataVersion: 1n,
    dirRevision: 1n,
    inodeSealed: false,
    treeSealed: false,
  };
  await host.putInode(node);
  host.roots.stages = await host.btree.put(
    host.roots.stages,
    encodeU64Key(KeyTag.STAGE, stageId),
    encodeStage({ stageId, ino, ownerEpoch: host.ownerEpoch, size: 0n }),
  );
  host.markDirty();
  const handle: FileStageHandle = {
    stageId,
    inode: ino,
    size: 0n,
    tail: new Uint8Array(BLOCK_SIZE),
    tailUsed: 0,
    closed: false,
    dirtyBlocksSinceFlush: 0,
  };
  host.activeStages.set(stageId, handle);
  return handle;
}

export async function appendToFileStage(
  host: DiskfsStageHost,
  stage: FileStageHandle,
  chunk: Uint8Array,
): Promise<void> {
  if (stage.closed || !host.activeStages.has(stage.stageId)) {
    throw new VfsErrnoError(Errno.EBADF, "FileStage is closed");
  }
  const end = stage.size + BigInt(chunk.byteLength);
  if (end > MAX_FILE_SIZE) throw new VfsErrnoError(Errno.EFBIG, "File offset exceeds maximum size");
  let srcOff = 0;
  while (srcOff < chunk.byteLength) {
    const space = BLOCK_SIZE - stage.tailUsed;
    const take = Math.min(space, chunk.byteLength - srcOff);
    stage.tail.set(chunk.subarray(srcOff, srcOff + take), stage.tailUsed);
    stage.tailUsed += take;
    srcOff += take;
    stage.size += BigInt(take);
    if (stage.tailUsed === BLOCK_SIZE) {
      const pageIdx = (stage.size - BLOCK_SIZE_BIG) / BLOCK_SIZE_BIG;
      await writeStageDataBlock(host, stage, pageIdx, new Uint8Array(stage.tail));
      stage.tailUsed = 0;
      stage.dirtyBlocksSinceFlush++;
      if (stage.dirtyBlocksSinceFlush >= STAGE_FLUSH_THRESHOLD_BLOCKS) {
        await host.flushPendingBlocksToDiskOnly();
        stage.dirtyBlocksSinceFlush = 0;
      }
    }
  }
}

export async function checkIdempotentStageReceipt(
  host: DiskfsStageHost,
  stage: FileStageHandle,
  opId: string | undefined,
  fingerprint: Uint8Array | undefined,
): Promise<{ readonly inode: InodeRecord; readonly receipt: CommitReceipt } | undefined> {
  if (opId === undefined) return undefined;
  const existingRaw = await host.btree.get(host.roots.receipts, encodeOpIdKey(opId));
  if (!existingRaw) return undefined;
  const rec = decodeReceipt(existingRaw);
  const fp = fingerprint ?? new Uint8Array(0);
  if (!bytesEqual(rec.fingerprint, fp)) {
    throw new VfsErrnoError(Errno.EINVAL, "RECEIPT_CONFLICT: opId fingerprint mismatch");
  }
  const existingNode = await host.requireInode(rec.targetIno);
  await cleanupFileStage(host, stage);
  return {
    inode: host.toRecord(existingNode),
    receipt: {
      kind: "durable",
      volume: host.volumeId,
      commit: rec.commitSequence,
      throughMutation: rec.mutationSeq,
    },
  };
}

export async function applyStageCommitMutations(
  host: DiskfsStageHost,
  stage: FileStageHandle,
  parentIno: InodeId,
  name: Uint8Array,
  options: {
    readonly exclusive?: boolean;
    readonly expectEntry?: EntryVersion;
    readonly opId?: string;
    readonly fingerprint?: Uint8Array;
  },
): Promise<DiskInode> {
  validateEntryName(name);
  const parent = await host.requireDirectory(parentIno);
  assertUnsealedDirectory(host.toRecord(parent));
  const existingRaw = await host.btree.get(
    host.roots.dirEntries,
    encodeDirEntryKey(parentIno, name),
  );
  if (options.exclusive && existingRaw) {
    throw new VfsErrnoError(Errno.EEXIST, "Destination already exists");
  }
  if (options.expectEntry) {
    await host.assertFullEntryVersion(parentIno, existingRaw, options.expectEntry);
  }
  if (existingRaw && decodeDirEntry(existingRaw).kind === "directory") {
    throw new VfsErrnoError(Errno.EISDIR, "Cannot replace directory with staged file");
  }

  const node = await host.requireInode(stage.inode);
  if (stage.tailUsed > 0) {
    if (stage.size <= BigInt(INLINE_DATA_MAX_BYTES)) {
      node.inlineData = stage.tail.slice(0, stage.tailUsed);
    } else {
      const pageIdx = (stage.size - BigInt(stage.tailUsed)) / BLOCK_SIZE_BIG;
      const block = new Uint8Array(BLOCK_SIZE);
      block.set(stage.tail.subarray(0, stage.tailUsed), 0);
      await writeStageDataBlock(host, stage, pageIdx, block);
      node.blocks += BigInt(BLOCK_SIZE / 512);
    }
    stage.tailUsed = 0;
  } else if (stage.size === 0n) {
    node.inlineData = new Uint8Array(0);
  }

  node.size = stage.size;
  node.nlink = 1n;
  const now = nowNs();
  node.mtimeNs = now;
  node.ctimeNs = now;
  node.contentVersion++;
  node.metadataVersion++;

  if (existingRaw) {
    await host.detachEntry(parent, name, decodeDirEntry(existingRaw).targetIno);
  }
  await host.putInode(node);
  await host.attachEntry(parent, name, node);
  host.roots.stages = await host.btree.delete(
    host.roots.stages,
    encodeU64Key(KeyTag.STAGE, stage.stageId),
  );
  const mutSeq = host.nextMutationSeq();

  if (options.opId !== undefined) {
    await recordStageReceipt(
      host,
      options.opId,
      options.fingerprint ?? new Uint8Array(0),
      node.ino,
      mutSeq,
    );
  }
  return node;
}

export async function cleanupFileStage(
  host: DiskfsStageHost,
  stage: FileStageHandle,
): Promise<void> {
  if (stage.closed) return;
  stage.closed = true;
  host.activeStages.delete(stage.stageId);
  if (host.readOnlyDriver || host.released) return;
  await host.deleteInodeAndBlocks(stage.inode);
  host.roots.stages = await host.btree.delete(
    host.roots.stages,
    encodeU64Key(KeyTag.STAGE, stage.stageId),
  );
  host.markDirty();
}

export async function reconcileOpReceipt(
  btree: CowBTree,
  receiptsRoot: PhysicalRef,
  opId: string,
  expectedFingerprint: Uint8Array,
): Promise<ReceiptRecord | undefined> {
  const raw = await btree.get(receiptsRoot, encodeOpIdKey(opId));
  if (!raw) return undefined;
  const rec = decodeReceipt(raw);
  if (!bytesEqual(rec.fingerprint, expectedFingerprint)) {
    throw new VfsErrnoError(Errno.EINVAL, "RECEIPT_CONFLICT: opId fingerprint mismatch");
  }
  return rec;
}

async function writeStageDataBlock(
  host: DiskfsStageHost,
  stage: FileStageHandle,
  pageIdx: bigint,
  block: Uint8Array,
): Promise<void> {
  const ref = await host.allocateDataBlock(block);
  host.roots.fileBlocks = await host.btree.put(
    host.roots.fileBlocks,
    encodeFileBlockKey(stage.inode, pageIdx),
    encodeFileBlock({ ref }),
  );
  const node = await host.requireInode(stage.inode);
  node.blocks += BigInt(BLOCK_SIZE / 512);
  await host.putInode(node);
  host.markDirty();
}

async function recordStageReceipt(
  host: DiskfsStageHost,
  opId: string,
  fingerprint: Uint8Array,
  targetIno: InodeId,
  mutationSeq: bigint,
): Promise<void> {
  const key = encodeOpIdKey(opId);
  const existing = await host.btree.get(host.roots.receipts, key);
  if (existing) {
    const rec = decodeReceipt(existing);
    if (!bytesEqual(rec.fingerprint, fingerprint)) {
      throw new VfsErrnoError(Errno.EINVAL, "RECEIPT_CONFLICT: opId fingerprint mismatch");
    }
    return;
  }
  host.roots.receipts = await host.btree.put(
    host.roots.receipts,
    key,
    encodeReceipt({
      commitSequence: host.commitSequence + 1n,
      mutationSeq,
      targetIno,
      fingerprint,
    }),
  );
}
