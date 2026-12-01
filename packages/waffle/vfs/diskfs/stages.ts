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
  decodeOrphan,
  decodeReceipt,
  decodeStage,
  encodeFileBlock,
  encodeReceipt,
  encodeStage,
  type DiskInode,
  type ReceiptRecord,
} from "./codec.js";
import { crc32 } from "./crc32.js";
import type { PhysicalRef } from "./format.js";
import {
  KeyTag,
  decodeU64Key,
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
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  size: bigint;
  readonly tail: Uint8Array;
  tailUsed: number;
  closed: boolean;
  /** True when uncommitted stage creation or appends have not yet been durably committed. */
  dirtySinceCommit: boolean;
  dirtyBlocksSinceFlush: number;
  /** Chunk-boundary-independent 64-bit content digest (FNV-1a lo + FNV-1 hi). */
  digestLo: number;
  digestHi: number;
}

export interface StageCommitOptions {
  readonly exclusive?: boolean;
  readonly expectEntry?: EntryVersion;
  readonly opId?: string;
  readonly fingerprint?: Uint8Array;
}

export interface DiskfsStageHost {
  readonly volumeId: VolumeId;
  readonly btree: CowBTree;
  readonly roots: DiskfsRoots;
  readonly committedReceiptsRoot: PhysicalRef;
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
  onStageCreated(): void;
  onStageRemoved(): void;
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
  formatEntryVersion(parent: InodeId, seq: bigint): string;
  toRecord(node: DiskInode): InodeRecord;
}

function nowNs(): bigint {
  return BigInt(Date.now()) * 1_000_000n;
}

export function encodeOpIdKey(opId: string): Uint8Array {
  return encodeBytesKey(KeyTag.RECEIPT, utf8Encoder.encode(opId));
}

function updateStageDigest(stage: FileStageHandle, bytes: Uint8Array): void {
  // Strictly chunk-boundary-independent streaming accumulators (FNV-1a lo + FNV-1 hi).
  let lo = stage.digestLo >>> 0;
  let hi = stage.digestHi >>> 0;
  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i]!;
    lo = Math.imul(lo ^ b, 0x01000193) >>> 0;
    hi = (Math.imul(hi, 0x01000193) ^ b) >>> 0;
  }
  stage.digestLo = lo;
  stage.digestHi = hi;
}

/**
 * Compute an 8-byte binding digest covering destination (parentIno, name), creation metadata
 * (mode, uid, gid), preconditions (exclusive, expectEntry), and chunk-independent staged content
 * digest so replaying an opId with any changed argument or content fails with RECEIPT_CONFLICT.
 */
export function computeStageBindingDigest(
  stage: FileStageHandle,
  parentIno: InodeId,
  name: Uint8Array,
  options: StageCommitOptions,
): Uint8Array {
  const parts: string[] = [
    parentIno.toString(16),
    stage.mode.toString(8),
    String(stage.uid),
    String(stage.gid),
    options.exclusive ? "1" : "0",
    options.expectEntry
      ? `${options.expectEntry.file}|${options.expectEntry.entry}|${options.expectEntry.content}|${options.expectEntry.metadata}`
      : "",
    stage.size.toString(16),
    stage.digestLo.toString(16),
    stage.digestHi.toString(16),
  ];
  const metaBytes = utf8Encoder.encode(parts.join("\0"));
  const combined = new Uint8Array(metaBytes.byteLength + 1 + name.byteLength);
  combined.set(metaBytes, 0);
  combined[metaBytes.byteLength] = 0xff;
  combined.set(name, metaBytes.byteLength + 1);
  // Diffuse ALL fields (destination, mode/uid/gid, preconditions, size, streamed content) across BOTH 32-bit halves!
  const h1 = crc32(combined, 0, combined.byteLength) >>> 0;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < combined.byteLength; i++) {
    h2 = Math.imul(h2 ^ combined[i]!, 0x01000193) >>> 0;
  }
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setUint32(0, (h1 ^ stage.digestLo) >>> 0, true);
  view.setUint32(4, (h2 ^ stage.digestHi) >>> 0, true);
  return out;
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
  host.onStageCreated();
  host.markDirty();
  const handle: FileStageHandle = {
    stageId,
    inode: ino,
    mode: node.mode,
    uid: node.uid,
    gid: node.gid,
    size: 0n,
    tail: new Uint8Array(BLOCK_SIZE),
    tailUsed: 0,
    closed: false,
    dirtySinceCommit: true,
    dirtyBlocksSinceFlush: 0,
    digestLo: 0x811c9dc5,
    digestHi: 0x9e3779b9,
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
    const slice = chunk.subarray(srcOff, srcOff + take);
    stage.tail.set(slice, stage.tailUsed);
    updateStageDigest(stage, slice);
    stage.tailUsed += take;
    srcOff += take;
    stage.size += BigInt(take);
    if (stage.tailUsed === BLOCK_SIZE) {
      await flushFullStageBlock(host, stage);
    }
  }
  if (chunk.byteLength > 0) stage.dirtySinceCommit = true;
}

async function flushFullStageBlock(host: DiskfsStageHost, stage: FileStageHandle): Promise<void> {
  const pageIdx = (stage.size - BLOCK_SIZE_BIG) / BLOCK_SIZE_BIG;
  await writeStageDataBlock(host, stage, pageIdx, new Uint8Array(stage.tail));
  stage.tailUsed = 0;
  stage.dirtyBlocksSinceFlush++;
  if (stage.dirtyBlocksSinceFlush >= STAGE_FLUSH_THRESHOLD_BLOCKS) {
    await host.flushPendingBlocksToDiskOnly();
    stage.dirtyBlocksSinceFlush = 0;
  }
}

/**
 * Reconcile against the COMMITTED receipt root before mutating.
 * Validates both caller fingerprint AND canonical destination/precondition/content bindingDigest.
 * Returns the original stored EntryVersion and targetIno even if the file was later changed/unlinked.
 */
export async function checkIdempotentStageReceipt(
  host: DiskfsStageHost,
  stage: FileStageHandle,
  parentIno: InodeId,
  name: Uint8Array,
  options: StageCommitOptions,
): Promise<
  | {
      readonly targetIno: InodeId;
      readonly entryVersion: EntryVersion;
      readonly receipt: CommitReceipt;
    }
  | undefined
> {
  if (options.opId === undefined) return undefined;
  const existingRaw = await host.btree.get(host.committedReceiptsRoot, encodeOpIdKey(options.opId));
  if (!existingRaw) return undefined;
  const rec = decodeReceipt(existingRaw);
  const callerFp = options.fingerprint ?? new Uint8Array(0);
  const binding = computeStageBindingDigest(stage, parentIno, name, options);
  if (!bytesEqual(rec.fingerprint, callerFp) || !bytesEqual(rec.bindingDigest, binding)) {
    throw new VfsErrnoError(Errno.EINVAL, "RECEIPT_CONFLICT: opId arguments or content mismatch");
  }
  return {
    targetIno: rec.targetIno,
    entryVersion: rec.entryVersion,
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
  options: StageCommitOptions,
): Promise<{ readonly inode: InodeRecord; readonly entryVersion: EntryVersion }> {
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
  // Do NOT clear stage.tailUsed until after commitFileStage succeeds so rollback keeps tail intact!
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
  const entrySeq = await host.attachEntry(parent, name, node);
  host.roots.stages = await host.btree.delete(
    host.roots.stages,
    encodeU64Key(KeyTag.STAGE, stage.stageId),
  );
  host.onStageRemoved();
  const mutSeq = host.nextMutationSeq();
  const record = host.toRecord(node);
  const entryVersion: EntryVersion = {
    file: record.fileIdentity,
    entry: host.formatEntryVersion(parentIno, entrySeq),
    content: record.contentVersion,
    metadata: record.metadataVersion,
  };

  if (options.opId !== undefined) {
    const binding = computeStageBindingDigest(stage, parentIno, name, options);
    await recordStageReceipt(
      host,
      options.opId,
      options.fingerprint ?? new Uint8Array(0),
      binding,
      node.ino,
      mutSeq,
      entryVersion,
    );
  }
  return { inode: record, entryVersion };
}

export async function cleanupFileStage(
  host: DiskfsStageHost,
  stage: FileStageHandle,
): Promise<void> {
  if (stage.closed) return;
  if (!host.readOnlyDriver && !host.released) {
    await host.deleteInodeAndBlocks(stage.inode);
    host.roots.stages = await host.btree.delete(
      host.roots.stages,
      encodeU64Key(KeyTag.STAGE, stage.stageId),
    );
    host.onStageRemoved();
    host.markDirty();
  }
  // Only mark stage closed AFTER B+tree cleanup mutations succeed!
  stage.closed = true;
  host.activeStages.delete(stage.stageId);
}

export async function reconcileOpReceipt(
  btree: CowBTree,
  committedReceiptsRoot: PhysicalRef,
  opId: string,
  expectedFingerprint: Uint8Array,
): Promise<ReceiptRecord | undefined> {
  const raw = await btree.get(committedReceiptsRoot, encodeOpIdKey(opId));
  if (!raw) return undefined;
  const rec = decodeReceipt(raw);
  if (!bytesEqual(rec.fingerprint, expectedFingerprint)) {
    throw new VfsErrnoError(Errno.EINVAL, "RECEIPT_CONFLICT: opId fingerprint mismatch");
  }
  return rec;
}

/** Sweep previous-epoch open orphans and abandoned FileStages on read-write mount (§7.3). */
export async function sweepRecoveryTrees(
  btree: CowBTree,
  roots: DiskfsRoots,
  currentEpoch: bigint,
  deleteInodeAndBlocks: (ino: InodeId) => Promise<void>,
): Promise<{
  readonly cleaned: boolean;
  readonly remainingOrphans: number;
  readonly remainingStages: number;
}> {
  let cleaned = false;
  let remainingOrphans = 0;
  for (const entry of await collectAllTreeEntries(btree, roots.openOrphans)) {
    if (decodeOrphan(entry.value).ownerEpoch >= currentEpoch) {
      remainingOrphans++;
      continue;
    }
    await deleteInodeAndBlocks(decodeU64Key(entry.key));
    roots.openOrphans = await btree.delete(roots.openOrphans, entry.key);
    cleaned = true;
  }
  let remainingStages = 0;
  for (const entry of await collectAllTreeEntries(btree, roots.stages)) {
    const rec = decodeStage(entry.value);
    if (rec.ownerEpoch >= currentEpoch) {
      remainingStages++;
      continue;
    }
    await deleteInodeAndBlocks(rec.ino);
    roots.stages = await btree.delete(roots.stages, entry.key);
    cleaned = true;
  }
  return { cleaned, remainingOrphans, remainingStages };
}

async function collectAllTreeEntries(btree: CowBTree, root: PhysicalRef) {
  const out: { readonly key: Uint8Array; readonly value: Uint8Array }[] = [];
  let afterKey: Uint8Array | undefined;
  while (true) {
    const entries = await btree.scanPrefix(root, new Uint8Array(0), afterKey, 128);
    out.push(...entries);
    if (entries.length < 128) break;
    afterKey = entries[entries.length - 1]!.key;
  }
  return out;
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
  bindingDigest: Uint8Array,
  targetIno: InodeId,
  mutationSeq: bigint,
  entryVersion: EntryVersion,
): Promise<void> {
  const key = encodeOpIdKey(opId);
  const existing = await host.btree.get(host.roots.receipts, key);
  if (existing) {
    const rec = decodeReceipt(existing);
    if (
      !bytesEqual(rec.fingerprint, fingerprint) ||
      !bytesEqual(rec.bindingDigest, bindingDigest)
    ) {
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
      bindingDigest,
      entryVersion,
    }),
  );
}
