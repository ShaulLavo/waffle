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
import type { BTreeEntry, CowBTree } from "./btree.js";
import {
  INLINE_DATA_MAX_BYTES,
  decodeDirEntry,
  decodeInode,
  decodeOrphan,
  decodeReceipt,
  decodeStage,
  encodeFileBlock,
  encodeReceipt,
  encodeStage,
  type DiskInode,
  type ReceiptRecord,
} from "./codec.js";
import { Sha256Hasher } from "./crc32.js";
import type { PhysicalRef } from "./format.js";
import {
  KeyTag,
  decodeU64Key,
  encodeBytesKey,
  encodeDirEntryKey,
  encodeFileBlockKey,
  encodeU64Key,
} from "./keys.js";
import type { DiskDirEntryOps } from "./read-helpers.js";
import type { DiskfsRoots } from "./root-record.js";
import { NodeKinds } from "../../core/node-kinds.js";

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
  /** Chunk-boundary-independent streaming SHA-256 content hasher. */
  contentHash: Sha256Hasher;
}

export interface StageCommitOptions {
  readonly exclusive?: boolean;
  readonly expectEntry?: EntryVersion;
  readonly ifSize?: bigint;
  readonly ifSingleLink?: boolean;
  readonly sealed?: boolean;
  readonly opId?: string;
  readonly fingerprint?: Uint8Array;
  readonly linkChainTag?: string;
}

export interface DiskfsStageHost extends DiskDirEntryOps {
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
  nextContentVersion(current?: bigint): bigint;
  nextMetadataVersion(current?: bigint): bigint;
  nextMutationSeq(): bigint;
  markDirty(): void;
  onStageCreated(): void;
  onStageRemoved(): void;
  onOrphanRemoved(): void;
  requireInode(ino: InodeId): Promise<DiskInode>;
  requireDirectory(ino: InodeId): Promise<DiskInode>;
  putInode(node: DiskInode): Promise<void>;
  /** Claim an unpinned inode for reclamation; `tryRetainOpen` fails on it while claimed. */
  beginReclaiming(ino: InodeId): boolean;
  endReclaiming(ino: InodeId): void;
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

function hashU32(h: Sha256Hasher, v: number): void {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, true);
  h.update(b);
}

function hashU64(h: Sha256Hasher, v: bigint): void {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, true);
  h.update(b);
}

function hashLengthPrefixedBytes(h: Sha256Hasher, bytes: Uint8Array): void {
  hashU32(h, bytes.byteLength);
  h.update(bytes);
}

function hashLengthPrefixedString(h: Sha256Hasher, value: string): void {
  hashLengthPrefixedBytes(h, utf8Encoder.encode(value));
}

/**
 * Compute an unambiguous 32-byte SHA-256 binding digest over length-prefixed canonical fields:
 * destination (parentIno, name), creation metadata (mode, uid, gid), preconditions (exclusive,
 * expectEntry), staged byte length, and streaming SHA-256 content digest.
 */
export function computeStageBindingDigest(
  stage: FileStageHandle,
  parentIno: InodeId,
  name: Uint8Array,
  options: StageCommitOptions,
): Uint8Array {
  const h = new Sha256Hasher();
  hashU64(h, parentIno);
  hashLengthPrefixedBytes(h, name);
  hashU32(h, stage.mode);
  hashU32(h, stage.uid);
  hashU32(h, stage.gid);
  h.update(new Uint8Array([options.exclusive ? 1 : 0, options.expectEntry ? 1 : 0]));
  if (options.expectEntry) {
    hashLengthPrefixedString(h, options.expectEntry.file);
    hashLengthPrefixedString(h, options.expectEntry.entry);
    hashLengthPrefixedString(h, options.expectEntry.content);
    hashLengthPrefixedString(h, options.expectEntry.metadata);
  }
  if (options.linkChainTag) {
    hashLengthPrefixedString(h, options.linkChainTag);
  }
  hashU64(h, stage.size);
  h.update(stage.contentHash.digest());
  return h.digest();
}

export async function createFileStage(
  host: DiskfsStageHost,
  options: { readonly mode?: number; readonly uid?: number; readonly gid?: number },
): Promise<FileStageHandle> {
  // Reserve the new stage's recovery slot BEFORE allocating blocks so headroom is strictly enforced!
  host.onStageCreated();
  const ino = host.allocIno();
  const stageId = host.allocIncarnation();
  const now = nowNs();
  const node: DiskInode = {
    ino,
    generation: host.allocIncarnation(),
    kind: NodeKinds.FILE,
    mode: (options.mode ?? 0o644) & 0o7777,
    uid: options.uid ?? 0,
    gid: options.gid ?? 0,
    nlink: 0n,
    size: 0n,
    blocks: 0n,
    atimeNs: now,
    mtimeNs: now,
    ctimeNs: now,
    contentVersion: host.nextContentVersion(),
    metadataVersion: host.nextMetadataVersion(),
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
    mode: node.mode,
    uid: node.uid,
    gid: node.gid,
    size: 0n,
    tail: new Uint8Array(BLOCK_SIZE),
    tailUsed: 0,
    closed: false,
    dirtySinceCommit: true,
    dirtyBlocksSinceFlush: 0,
    contentHash: new Sha256Hasher(),
  };
  host.activeStages.set(stageId, handle);
  return handle;
}

async function appendToFileStage(
  host: DiskfsStageHost,
  stage: FileStageHandle,
  chunk: Uint8Array,
): Promise<void> {
  if (stage.closed || !host.activeStages.has(stage.stageId)) {
    throw new VfsErrnoError(Errno.EBADF, "FileStage is closed");
  }
  const end = stage.size + BigInt(chunk.byteLength);
  if (end > MAX_FILE_SIZE) throw new VfsErrnoError(Errno.EFBIG, "File offset exceeds maximum size");
  const pages: BTreeEntry[] = [];
  let srcOff = 0;
  while (srcOff < chunk.byteLength) {
    const space = BLOCK_SIZE - stage.tailUsed;
    const take = Math.min(space, chunk.byteLength - srcOff);
    const slice = chunk.subarray(srcOff, srcOff + take);
    stage.tail.set(slice, stage.tailUsed);
    stage.contentHash.update(slice);
    stage.tailUsed += take;
    srcOff += take;
    stage.size += BigInt(take);
    if (stage.tailUsed !== BLOCK_SIZE) continue;
    const pageIdx = (stage.size - BLOCK_SIZE_BIG) / BLOCK_SIZE_BIG;
    const ref = await host.allocateDataBlock(new Uint8Array(stage.tail));
    pages.push({ key: encodeFileBlockKey(stage.inode, pageIdx), value: encodeFileBlock({ ref }) });
    stage.tailUsed = 0;
    stage.dirtyBlocksSinceFlush++;
    if (stage.dirtyBlocksSinceFlush < STAGE_FLUSH_THRESHOLD_BLOCKS) continue;
    await putStagePages(host, stage.inode, pages);
    pages.length = 0;
    await host.flushPendingBlocksToDiskOnly();
    stage.dirtyBlocksSinceFlush = 0;
  }
  await putStagePages(host, stage.inode, pages);
  if (chunk.byteLength > 0) stage.dirtySinceCommit = true;
}

/** Append to a FileStage, restoring its in-memory tail, size, and hash if the append fails. */
export async function appendToFileStageAtomically(
  host: DiskfsStageHost,
  stage: FileStageHandle,
  chunk: Uint8Array,
): Promise<void> {
  const savedSize = stage.size;
  const savedTailUsed = stage.tailUsed;
  const savedTail = stage.tail.slice(0, savedTailUsed);
  const savedDirtyBlocks = stage.dirtyBlocksSinceFlush;
  const savedContentHash = stage.contentHash.clone();
  try {
    await appendToFileStage(host, stage, chunk);
  } catch (err) {
    stage.size = savedSize;
    stage.tailUsed = savedTailUsed;
    stage.tail.set(savedTail, 0);
    stage.dirtyBlocksSinceFlush = savedDirtyBlocks;
    stage.contentHash = savedContentHash;
    throw err;
  }
}

/** Record file-block references and inode accounting before the stage spills to disk. */
async function putStagePages(
  host: DiskfsStageHost,
  ino: InodeId,
  pages: readonly BTreeEntry[],
): Promise<void> {
  if (pages.length === 0) return;
  host.roots.fileBlocks = await host.btree.putSortedBatch(host.roots.fileBlocks, pages);
  const node = await host.requireInode(ino);
  node.blocks += BigInt(pages.length * (BLOCK_SIZE / 512));
  await host.putInode(node);
  host.markDirty();
}

/**
 * Reconcile against the COMMITTED receipt root before mutating.
 * Validates both caller fingerprint AND canonical destination/precondition/content bindingDigest.
 * Returns the original stored EntryVersion and targetIno even if the file was later changed/unlinked.
 */
async function checkIdempotentStageReceipt(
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

async function applyStageCommitMutations(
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
  if (existingRaw && decodeDirEntry(existingRaw).kind === NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.EISDIR, "Cannot replace directory with staged file");
  }
  if (options.ifSize !== undefined || options.ifSingleLink) {
    const existingNode = existingRaw
      ? await host.requireInode(decodeDirEntry(existingRaw).targetIno)
      : undefined;
    if (options.ifSize !== undefined && (!existingNode || existingNode.size !== options.ifSize)) {
      throw new VfsErrnoError(Errno.EAGAIN, "Target file size mismatch (ifSize)");
    }
    if (options.ifSingleLink && existingNode && existingNode.nlink > 1n) {
      throw new VfsErrnoError(Errno.EAGAIN, "Target has multiple hardlinks (ifSingleLink)");
    }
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
      const ref = await host.allocateDataBlock(block);
      host.roots.fileBlocks = await host.btree.put(
        host.roots.fileBlocks,
        encodeFileBlockKey(stage.inode, pageIdx),
        encodeFileBlock({ ref }),
      );
      node.blocks += BigInt(BLOCK_SIZE / 512);
    }
  } else if (stage.size === 0n) {
    node.inlineData = new Uint8Array(0);
  }

  node.size = stage.size;
  node.nlink = 1n;
  if (options.sealed) node.inodeSealed = true;
  const now = nowNs();
  node.mtimeNs = now;
  node.ctimeNs = now;
  node.contentVersion = host.nextContentVersion(node.contentVersion);
  node.metadataVersion = host.nextMetadataVersion(node.metadataVersion);
  node.verifiedDigest = stage.contentHash.digest();

  await host.putInode(node);
  const entrySeq = existingRaw
    ? (await host.replaceEntry(parent, name, decodeDirEntry(existingRaw).targetIno, node)).entrySeq
    : await host.attachEntry(parent, name, node);
  host.roots.stages = await host.btree.delete(
    host.roots.stages,
    encodeU64Key(KeyTag.STAGE, stage.stageId),
  );
  host.onStageRemoved();
  const mutSeq = host.nextMutationSeq();
  const record = host.toRecord(node);
  const bareEntry = host.formatEntryVersion(parentIno, entrySeq);
  const entryVersion: EntryVersion = {
    file: record.fileIdentity,
    entry: options.linkChainTag ? `${bareEntry}${options.linkChainTag}` : bareEntry,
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

export interface DiskfsStageCommitResult {
  readonly targetIno: InodeId;
  readonly inode?: InodeRecord;
  readonly entryVersion: EntryVersion;
  readonly mutationSeq: bigint;
  readonly receipt: CommitReceipt;
  readonly replayed: boolean;
}

/** What committing a stage needs from the volume beyond the stage host. */
export interface DiskfsStageCommitHost {
  readonly stages: DiskfsStageHost;
  withOpRollback<T>(fn: () => Promise<T>): Promise<T>;
  tryGetInodeRecord(ino: InodeId): Promise<InodeRecord | undefined>;
  finishCommit(durable: boolean): Promise<CommitReceipt>;
  mutationSeq(): bigint;
}

/** On the commit chain: publish a streamed FileStage, or replay the receipt its opId left. */
export async function commitDiskFileStage(
  host: DiskfsStageCommitHost,
  stage: FileStageHandle,
  parentIno: InodeId,
  name: Uint8Array,
  options: StageCommitOptions & { readonly durable?: boolean },
): Promise<DiskfsStageCommitResult> {
  const { stages } = host;
  if (stage.closed || !stages.activeStages.has(stage.stageId)) {
    throw new VfsErrnoError(Errno.EBADF, "FileStage is closed");
  }
  const idempotent = await checkIdempotentStageReceipt(stages, stage, parentIno, name, options);
  if (idempotent) {
    await host.withOpRollback(() => cleanupFileStage(stages, stage));
    const current = await host.tryGetInodeRecord(idempotent.targetIno);
    const matchesVersion =
      current !== undefined &&
      current.fileIdentity === idempotent.entryVersion.file &&
      current.contentVersion === idempotent.entryVersion.content &&
      current.metadataVersion === idempotent.entryVersion.metadata;
    return {
      targetIno: idempotent.targetIno,
      ...(matchesVersion ? { inode: current } : {}),
      entryVersion: idempotent.entryVersion,
      mutationSeq: idempotent.receipt.throughMutation,
      receipt: idempotent.receipt,
      replayed: true,
    };
  }
  const committedStage = await host.withOpRollback(() =>
    applyStageCommitMutations(stages, stage, parentIno, name, options),
  );
  stages.markDirty();
  const receipt = await host.finishCommit(options.durable !== false);
  // Only clear stage state AFTER mutation (and optional durable barrier) succeeds
  stage.tailUsed = 0;
  stage.closed = true;
  stages.activeStages.delete(stage.stageId);
  return {
    targetIno: committedStage.inode.ino,
    inode: committedStage.inode,
    entryVersion: committedStage.entryVersion,
    mutationSeq: host.mutationSeq(),
    receipt,
    replayed: false,
  };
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
  for (const entry of await btree.scanAll(roots.openOrphans)) {
    if (decodeOrphan(entry.value).ownerEpoch >= currentEpoch) {
      remainingOrphans++;
      continue;
    }
    const orphanIno = decodeU64Key(entry.key);
    const rawInode = await btree.get(roots.inodes, encodeU64Key(KeyTag.INODE, orphanIno));
    if (!rawInode || decodeInode(rawInode).nlink === 0n) {
      await deleteInodeAndBlocks(orphanIno);
    }
    roots.openOrphans = await btree.delete(roots.openOrphans, entry.key);
    cleaned = true;
  }
  let remainingStages = 0;
  for (const entry of await btree.scanAll(roots.stages)) {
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

export async function recordOperationReceipt(
  host: DiskfsStageHost,
  opId: string,
  fingerprint: Uint8Array,
  bindingDigest: Uint8Array,
  targetIno: InodeId,
  mutationSeq: bigint,
  entryVersion: EntryVersion,
  effect: "published" | "detached-tree" = "published",
): Promise<void> {
  const key = encodeOpIdKey(opId);
  const existing = await host.btree.get(host.roots.receipts, key);
  if (existing) {
    throw new VfsErrnoError(Errno.EINVAL, "RECEIPT_CONFLICT: opId already committed");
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
      effect,
    }),
  );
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
  return recordOperationReceipt(
    host,
    opId,
    fingerprint,
    bindingDigest,
    targetIno,
    mutationSeq,
    entryVersion,
    "published",
  );
}
