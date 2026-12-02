import type { ArchiveMetadata } from "../archive/format.js";
import { clampDirPageLimit } from "../bytes.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { TmpfsDriver } from "../tmpfs.js";
import {
  BLOCK_SIZE,
  MAX_FILE_SIZE,
  type AppliedMutation,
  type CallerContext,
  type CommitReceipt,
  type ContentRoot,
  type DirectoryCursor,
  type DirectoryEntry,
  type DirectoryPage,
  type EntryVersion,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type LookupResult,
  type NodeKind,
  type ParentLink,
  type PreparedMutation,
  type ReadlinkResult,
  type VolumeId,
} from "../types.js";
import { DiskfsAllocator, type AllocatorSnapshot } from "./allocator.js";
import { CowBTree, MAX_TREE_HEIGHT, type BTreeStorage } from "./btree.js";
import {
  EXTENT_GROUP_DATA,
  EXTENT_GROUP_METADATA,
  decodeDirEntry,
  decodeFileBlock,
  decodeInode,
  encodeDirEntry,
  encodeInode,
  encodeOrphan,
  verifyDataBlock,
  type DiskInode,
  type ExtentLocalityGroup,
  type ExtentStateRecord,
  type FreeIntervalRecord,
  type ReceiptRecord,
} from "./codec.js";
import {
  compactSparseExtents,
  type CompactionOptions,
  type CompactionResult,
  type DiskfsCompactionHost,
} from "./compaction.js";
import { crc32 } from "./crc32.js";
import type { ExtentDisk, ExtentWriteBatchItem } from "./disk.js";
import {
  BLOCKS_PER_EXTENT,
  CorruptDiskError,
  EXTENT_SIZE,
  FORMAT_MAJOR_V1,
  LifecycleState,
  NULL_PHYSICAL_REF,
  SUPERBLOCK_HEADER_LENGTH,
  SUPPORTED_COMPAT_FEATURES,
  SUPPORTED_INCOMPAT_FEATURES,
  SUPPORTED_RO_COMPAT_FEATURES,
  bytesToUuid,
  encodeSuperblockSlot,
  isAllZeroBytes,
  selectSuperblock,
  unpackPbn,
  type PhysicalRef,
  type SuperblockEnvelope,
} from "./format.js";
import {
  resumeReclaimingExtents,
  runBoundedTracingGc,
  type DiskfsGcHost,
  type GcMetrics,
  type GcOptions,
} from "./gc.js";
import {
  KeyTag,
  decodeDirEntryName,
  decodeReverseLinkKey,
  encodeDirEntryKey,
  encodeDirEntryPrefix,
  encodeFileBlockKey,
  encodeFileBlockPrefix,
  encodeReverseLinkKey,
  encodeReverseLinkPrefix,
  encodeU64Key,
} from "./keys.js";
import { applyDiskfsMutation, type DiskfsMutationHost } from "./mutations.js";
import {
  applyDiskfsPublishSealedTree,
  applyDiskfsReplaceContent,
  applyDiskfsReplaceSymlinkWithReceipt,
  applyDiskfsUnpublishSealedTree,
  restoreDiskfsArchiveMetadata,
  type DiskfsPublicOpResult,
  type DiskfsPublishTreeOptions,
  type DiskfsReplaceContentOptions,
  type DiskfsReplaceSymlinkOptions,
  type DiskfsUnpublishTreeOptions,
} from "./public-ops.js";
import {
  cloneRoots,
  createEmptyRoots,
  decodeRootRecord,
  encodeRootRecord,
  type DiskfsRoots,
  type RootRecord,
} from "./root-record.js";
import {
  appendToFileStage,
  applyStageCommitMutations,
  checkIdempotentStageReceipt,
  cleanupFileStage,
  createFileStage,
  reconcileOpReceipt,
  sweepRecoveryTrees,
  type DiskfsStageHost,
  type FileStageHandle,
  type StageCommitOptions,
} from "./stages.js";

export type { FileStageHandle } from "./stages.js";

const BLOCK_SIZE_BIG = BigInt(BLOCK_SIZE);
const DEFAULT_MAX_BLOCKS = BigInt(256 * BLOCKS_PER_EXTENT); // 2 GiB cap in Storage 1A
const DEFAULT_NODE_CACHE_LIMIT = 256;
const DEFAULT_DATA_CACHE_LIMIT = 128;
const SMALL_VOLUME_TREE_DEPTH = 8n;
const SMALL_VOLUME_BLOCK_THRESHOLD = 4096n;

let nextDiskfsDevId = 0x2000n;

export interface DiskfsOpenOptions {
  readonly volumeId?: VolumeId;
  readonly expectedUuid?: Uint8Array;
  readonly devId?: bigint;
  readonly readOnly?: boolean;
  readonly formatIfEmpty?: boolean;
  readonly maxBlocks?: bigint;
  readonly nodeCacheLimit?: number;
  readonly dataCacheLimit?: number;
  readonly rootMode?: number;
  readonly uid?: number;
  readonly gid?: number;
}

interface CommittedSnapshot {
  readonly activeSlot: 0 | 1;
  readonly commitSequence: bigint;
  readonly nextIno: bigint;
  readonly nextIncarnation: bigint;
  readonly mutationSeq: bigint;
  readonly ownerEpoch: bigint;
  readonly allocator: AllocatorSnapshot;
  readonly roots: DiskfsRoots;
  readonly openOrphanCount: number;
  readonly persistedStageCount: number;
}

interface PinnedDiskRevision {
  readonly inode: InodeId;
  readonly size: bigint;
  readonly contentVersion: string;
  readonly inlineData: Uint8Array | undefined;
  readonly fileBlocksRoot: PhysicalRef;
  /** Snapshot of uncommitted pending blocks referenced by this revision if captured before sync. */
  readonly pinnedPending: ReadonlyMap<bigint, Uint8Array>;
  readonly btree: CowBTree;
  readonly minAllocatedBlocks: bigint;
  readonly minHighWaterMark: bigint;
}

function nowNs(): bigint {
  return BigInt(Date.now()) * 1_000_000n;
}

function assertValidFileRange(offset: bigint, length: bigint): bigint {
  if (offset < 0n || length < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative file offset");
  const end = offset + length;
  if (end > MAX_FILE_SIZE) throw new VfsErrnoError(Errno.EFBIG, "File offset exceeds maximum size");
  return end;
}

function randomUuidBytes(): Uint8Array {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return bytes;
}

function compareWriteItems(a: ExtentWriteBatchItem, b: ExtentWriteBatchItem): number {
  if (a.address.extent !== b.address.extent) return a.address.extent - b.address.extent;
  return a.address.block - b.address.block;
}

/**
 * Persistent CoW B+tree diskfs driver (Storage 1A — Spec Sections 6, 7, 15).
 * Provides append-only crash-atomic allocation over 8 MiB OPFS extents or 4 KiB IDB blocks,
 * O(1) cold 4 KiB block paging, streamed FileStage, orphan recovery, and operation receipts.
 */
export class DiskfsDriver implements FilesystemDriver {
  readonly kind = "diskfs" as const;
  readonly volumeId: VolumeId;
  readonly devId: bigint;
  readonly rootInode: InodeId = 1n;
  readonly readOnlyDriver: boolean;
  readonly uuid: Uint8Array;

  private readonly disk: ExtentDisk;
  private readonly maxBlocks: bigint;
  private readonly btree: CowBTree;
  private readonly allocator = new DiskfsAllocator();
  private readonly dataCache = new Map<bigint, Uint8Array>();
  private readonly dataCacheLimit: number;
  private readonly pendingBlocks = new Map<bigint, Uint8Array>();
  /** Every PBN allocated in the current uncommitted epoch (protects flushed-to-disk RevisionReader pins on rollback). */
  private readonly epochAllocatedPbns = new Set<bigint>();
  /** Extents physically created on disk (never removed on rollback). */
  private readonly provisionedExtents = new Set<number>();
  private readonly openRefs = new Map<InodeId, number>();
  private readonly revisions = new Map<bigint, PinnedDiskRevision>();
  private readonly activeStages = new Map<bigint, FileStageHandle>();
  private excludedAllocationExtents: ReadonlySet<number> | undefined;
  private reclamationDisabledLatched = false;

  private activeSlot: 0 | 1;
  private commitSequence: bigint;
  private nextIno: bigint;
  private nextIncarnation: bigint;
  private mutationSeq: bigint;
  private ownerEpoch: bigint;
  private roots: DiskfsRoots;
  private openOrphanCount = 0;
  private persistedStageCount = 0;
  private inRecovery = false;
  private inCommit = false;
  private nextRevisionToken = 1n;
  private dirty = false;
  private publicationFaulted = false;
  private released = false;
  private committed!: CommittedSnapshot;
  private commitChain: Promise<void> = Promise.resolve();

  private constructor(
    disk: ExtentDisk,
    uuid: Uint8Array,
    activeSlot: 0 | 1,
    commitSequence: bigint,
    rootRecord: RootRecord,
    readOnly: boolean,
    options: DiskfsOpenOptions,
  ) {
    this.disk = disk;
    this.uuid = new Uint8Array(uuid);
    this.volumeId = options.volumeId ?? bytesToUuid(uuid);
    this.devId = options.devId ?? nextDiskfsDevId++;
    this.readOnlyDriver = readOnly;
    this.maxBlocks = options.maxBlocks ?? DEFAULT_MAX_BLOCKS;
    this.dataCacheLimit = options.dataCacheLimit ?? DEFAULT_DATA_CACHE_LIMIT;

    this.activeSlot = activeSlot;
    this.commitSequence = commitSequence;
    this.nextIno = rootRecord.nextIno;
    this.nextIncarnation = rootRecord.nextIncarnation;
    this.mutationSeq = rootRecord.mutationSeq;
    this.ownerEpoch = rootRecord.ownerEpoch;
    this.roots = cloneRoots(rootRecord.roots);

    const storage: BTreeStorage = {
      readNode: (ref) => this.readRawBlock(ref.pbn),
      readNodeDirect: (ref) => this.readRawBlockDirectFromDisk(ref.pbn),
      allocateAndWriteNode: (bytes, incarnation) => this.allocateBlock(bytes, incarnation),
      nextIncarnation: () => this.allocIncarnation(),
    };
    this.btree = new CowBTree(storage, {
      maxCachedPages: options.nodeCacheLimit ?? DEFAULT_NODE_CACHE_LIMIT,
    });
    this.committed = this.captureSnapshot();
  }

  /** Open an existing diskfs volume or format a fresh one when `formatIfEmpty: true`. */
  static async open(disk: ExtentDisk, options: DiskfsOpenOptions = {}): Promise<DiskfsDriver> {
    const slot0 = new Uint8Array(BLOCK_SIZE);
    const slot1 = new Uint8Array(BLOCK_SIZE);
    await disk.readMeta(0, slot0);
    await disk.readMeta(1, slot1);

    // Spec §6.1: only treat genuinely all-zero slots as empty; corrupt non-empty disks MUST fail CORRUPT_DISK.
    if (isAllZeroBytes(slot0) && isAllZeroBytes(slot1)) {
      if (!options.formatIfEmpty) {
        throw new CorruptDiskError("CORRUPT_DISK", "No valid superblock found");
      }
      if (disk.readOnly || options.readOnly) {
        throw new VfsErrnoError(Errno.EROFS, "Cannot format a read-only disk");
      }
      return DiskfsDriver.formatFresh(disk, options);
    }

    const selection = selectSuperblock(slot0, slot1, options.expectedUuid);
    const { envelope, activeSlot: slot, forcedReadOnly } = selection;
    if (envelope.lifecycle !== LifecycleState.ACTIVE) {
      throw new CorruptDiskError("DELETED_WORKSPACE", "Volume is deleting or deleted");
    }
    const effectiveReadOnly = Boolean(disk.readOnly || options.readOnly || forcedReadOnly);

    // Spec §6.1: never silently roll back when the newest valid envelope points to a missing/corrupt root.
    const rootPage = new Uint8Array(BLOCK_SIZE);
    try {
      await disk.read(unpackPbn(envelope.rootRef.pbn), rootPage);
    } catch (err) {
      if (err instanceof CorruptDiskError) throw err;
      throw new CorruptDiskError("CORRUPT_DISK", `Missing root record block: ${String(err)}`);
    }
    const rootRecord = decodeRootRecord(rootPage, envelope.rootRef);
    if (rootRecord.highWaterMark !== envelope.highWaterMark) {
      throw new CorruptDiskError(
        "CORRUPT_DISK",
        "Superblock highWaterMark does not match root record",
      );
    }

    const driver = new DiskfsDriver(
      disk,
      envelope.uuid,
      slot,
      envelope.commitSequence,
      rootRecord,
      effectiveReadOnly,
      options,
    );
    await driver.initAllocatorFromRoots(rootRecord);

    if (!effectiveReadOnly) {
      await driver.runCrashRecovery();
    }
    return driver;
  }

  private static async formatFresh(
    disk: ExtentDisk,
    options: DiskfsOpenOptions,
  ): Promise<DiskfsDriver> {
    let uuid: Uint8Array;
    if (options.expectedUuid) {
      if (options.expectedUuid.byteLength !== 16 || isAllZeroBytes(options.expectedUuid)) {
        throw new VfsErrnoError(Errno.EINVAL, "expectedUuid must be 16 non-zero bytes");
      }
      uuid = new Uint8Array(options.expectedUuid);
    } else {
      uuid = randomUuidBytes();
    }
    const initialRecord: RootRecord = {
      version: FORMAT_MAJOR_V1,
      incarnation: 1n,
      nextIno: 2n,
      nextIncarnation: 2n,
      mutationSeq: 0n,
      ownerEpoch: 1n,
      allocatedBlocks: 0n,
      highWaterMark: 0n,
      roots: createEmptyRoots(),
    };
    const driver = new DiskfsDriver(disk, uuid, 1, 0n, initialRecord, false, options);
    const now = nowNs();
    const rootInode: DiskInode = {
      ino: 1n,
      generation: 1n,
      kind: "directory",
      mode: (options.rootMode ?? 0o755) & 0o7777,
      uid: options.uid ?? 0,
      gid: options.gid ?? 0,
      nlink: 2n,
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
    driver.roots.inodes = await driver.btree.put(
      driver.roots.inodes,
      encodeU64Key(KeyTag.INODE, 1n),
      encodeInode(rootInode),
    );
    driver.dirty = true;
    await driver.commitInternal();
    return driver;
  }

  get currentCommitSequence(): bigint {
    return this.commitSequence;
  }

  get currentOwnerEpoch(): bigint {
    return this.ownerEpoch;
  }

  get currentAllocatedBlocks(): bigint {
    return this.allocator.currentAllocatedBlocks;
  }

  get freeBlockCount(): bigint {
    return this.allocator.freeBlockCount;
  }

  get reservedMetadataBlockCount(): number {
    return this.allocator.reservedMetadataCount;
  }

  listExtentStates(): readonly ExtentStateRecord[] {
    return this.allocator.listExtents();
  }

  /** Run one bounded tracing GC cycle (§7.4), reclaiming unreachable blocks, tails, and empty extents. */
  async collectGarbage(options: GcOptions = {}): Promise<GcMetrics> {
    this.assertWritable();
    return this.runSerializedCommit(() => {
      this.assertWritable();
      return runBoundedTracingGc(this.gcHost(), options);
    });
  }

  /** Relocate live blocks out of sparse extents into locality-grouped extents and reclaim empty extents (§7.4). */
  async compact(options: CompactionOptions = {}): Promise<CompactionResult> {
    this.assertWritable();
    return this.runSerializedCommit(() => {
      this.assertWritable();
      return compactSparseExtents(this.compactionHost(), options);
    });
  }

  /** Perform a lightweight no-reuse commit rotating the older superblock slot (§7.4). */
  async rotateFallbackSlot(): Promise<void> {
    this.assertWritable();
    await this.runSerializedCommit(async () => {
      this.assertWritable();
      this.dirty = true;
      await this.commitInternal();
    });
  }

  async lookup(
    _context: CallerContext,
    directory: InodeId,
    name: Uint8Array,
  ): Promise<LookupResult | undefined> {
    const dir = await this.requireDirectory(directory);
    const raw = await this.btree.get(this.roots.dirEntries, encodeDirEntryKey(dir.ino, name));
    if (!raw) return undefined;
    const entry = decodeDirEntry(raw);
    const target = await this.requireInode(entry.targetIno);
    return {
      inode: this.toRecord(target),
      entryVersion: this.formatEntryVersion(dir.ino, entry.entryVersion),
    };
  }

  async getattr(_context: CallerContext, inode: InodeId): Promise<InodeRecord> {
    return this.toRecord(await this.requireInode(inode));
  }

  async readlink(_context: CallerContext, inode: InodeId): Promise<ReadlinkResult> {
    const node = await this.requireInode(inode);
    if (node.kind !== "symlink" || !node.inlineData) {
      throw new VfsErrnoError(Errno.EINVAL, "Not a symlink");
    }
    return { target: new Uint8Array(node.inlineData), magicLink: false };
  }

  async readPages(
    revision: ContentRoot,
    startPage: bigint,
    pageCount: number,
  ): Promise<readonly Uint8Array[]> {
    const pinned = this.revisions.get(revision.revisionToken);
    if (!pinned || pinned.inode !== revision.inode) {
      throw new VfsErrnoError(Errno.ESTALE, "Revision lease is not active");
    }
    const out: Uint8Array[] = [];
    for (let i = 0; i < pageCount; i++) {
      const pageIdx = startPage + BigInt(i);
      out.push(await this.readRevisionPage(pinned, pageIdx));
    }
    return out;
  }

  /** Cold 4 KiB block paging: reads ONLY the blocks touched by [offset, offset + into.length). */
  async readRange(
    _context: CallerContext,
    inode: InodeId,
    offset: bigint,
    into: Uint8Array,
  ): Promise<number> {
    const node = await this.requireInode(inode);
    if (node.kind === "directory") throw new VfsErrnoError(Errno.EISDIR, "Is a directory");
    if (offset < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative read offset");
    if (into.byteLength === 0 || offset >= node.size) return 0;
    const available = node.size - offset;
    const toRead = available < BigInt(into.byteLength) ? Number(available) : into.byteLength;
    assertValidFileRange(offset, BigInt(toRead));
    if (node.inlineData !== undefined) {
      const start = Number(offset);
      into.set(node.inlineData.subarray(start, start + toRead), 0);
      return toRead;
    }
    await this.readPagedRange(node.ino, this.roots.fileBlocks, offset, into, toRead, undefined);
    return toRead;
  }

  async readDirectory(
    _context: CallerContext,
    inode: InodeId,
    cursor: DirectoryCursor,
    limit: number,
  ): Promise<DirectoryPage> {
    await this.requireDirectory(inode);
    const maxItems = clampDirPageLimit(limit);
    const prefix = encodeDirEntryPrefix(inode);
    const afterKey = cursor.afterName ? encodeDirEntryKey(inode, cursor.afterName) : undefined;
    const rawEntries = await this.btree.scanPrefix(
      this.roots.dirEntries,
      prefix,
      afterKey,
      maxItems + 1,
    );
    const done = rawEntries.length <= maxItems;
    const pageItems = done ? rawEntries : rawEntries.slice(0, maxItems);
    const entries: DirectoryEntry[] = pageItems.map((item) => {
      const decoded = decodeDirEntry(item.value);
      return {
        name: decodeDirEntryName(item.key),
        ino: decoded.targetIno,
        kind: decoded.kind,
      };
    });
    const last = entries[entries.length - 1];
    return {
      entries,
      nextCursor: !done && last ? { afterName: new Uint8Array(last.name) } : undefined,
      done,
    };
  }

  async apply(_context: CallerContext, tx: PreparedMutation): Promise<AppliedMutation> {
    this.assertWritable();
    return this.runSerializedCommit(() => {
      this.assertWritable();
      return this.withOpRollback(() => applyDiskfsMutation(this.mutationHost(), tx));
    });
  }

  private mutationHost(): DiskfsMutationHost {
    return {
      btree: this.btree,
      roots: this.roots,
      allocIno: () => this.nextIno++,
      allocIncarnation: () => this.allocIncarnation(),
      allocEntrySeq: () => this.allocIncarnation(),
      nextMutationSeq: () => ++this.mutationSeq,
      currentMutationSeq: () => this.mutationSeq,
      markDirty: () => {
        this.dirty = true;
      },
      requireInode: (ino) => this.requireInode(ino),
      requireDirectory: (ino) => this.requireDirectory(ino),
      putInode: (node) => this.putInode(node),
      attachEntry: (parent, name, child) => this.attachEntry(parent, name, child),
      detachEntry: (parent, name, targetIno) => this.detachEntry(parent, name, targetIno),
      allocateDataBlock: (bytes) => this.allocateDataBlock(bytes),
      readDataBlock: (ref) => this.readDataBlock(ref),
      getDirectoryParent: (ino) => this.getDirectoryParent(ino),
      assertFullEntryVersion: (parentIno, existingRaw, expected) =>
        this.assertFullEntryVersion(parentIno, existingRaw, expected),
      formatContentVersion: (seq) => this.formatContentVersion(seq),
      formatMetadataVersion: (seq) => this.formatMetadataVersion(seq),
      formatEntryVersion: (parent, seq) => this.formatEntryVersion(parent, seq),
      toRecord: (node) => this.toRecord(node),
    };
  }

  /** Coalesced single commit coordinator: flushes pending dirty epoch and publishes root. */
  async sync(throughMutation: bigint): Promise<CommitReceipt> {
    if (this.released) throw new VfsErrnoError(Errno.EIO, "Filesystem is closed");
    if (this.publicationFaulted) {
      throw new VfsErrnoError(Errno.EIO, "Publication faulted; reopen required for recovery");
    }
    if (this.readOnlyDriver) {
      return {
        kind: "durable",
        volume: this.volumeId,
        commit: this.commitSequence,
        throughMutation: this.mutationSeq,
      };
    }
    return this.runSerializedCommit(async () => {
      if (this.released) throw new VfsErrnoError(Errno.EIO, "Filesystem is closed");
      if (this.publicationFaulted) {
        throw new VfsErrnoError(Errno.EIO, "Publication faulted; reopen required for recovery");
      }
      if (this.dirty || throughMutation > this.committed.mutationSeq) {
        if (this.dirty) await this.commitInternal();
      }
      return {
        kind: "durable",
        volume: this.volumeId,
        commit: this.commitSequence,
        throughMutation: this.committed.mutationSeq,
      };
    });
  }

  async captureRevision(_context: CallerContext, inode: InodeId): Promise<ContentRoot> {
    return this.runSerializedCommit(async () => {
      const node = await this.requireInode(inode);
      if (node.kind !== "file") throw new VfsErrnoError(Errno.EISDIR, "Not a regular file");
      const token = this.nextRevisionToken++;
      const contentVersion = this.formatContentVersion(node.contentVersion);
      const metadataVersion = this.formatMetadataVersion(node.metadataVersion);
      const pinnedPending = new Map<bigint, Uint8Array>();
      for (const [pbn, bytes] of this.pendingBlocks) {
        pinnedPending.set(pbn, bytes);
      }
      const pinnedBtree = new CowBTree(
        {
          readNode: (ref) => this.readRawBlock(ref.pbn, pinnedPending),
          allocateAndWriteNode: async () => {
            throw new VfsErrnoError(Errno.EROFS, "Pinned revision tree is read-only");
          },
          nextIncarnation: () => 0n,
        },
        { maxCachedPages: 32 },
      );
      this.revisions.set(token, {
        inode: node.ino,
        size: node.size,
        contentVersion,
        inlineData: node.inlineData ? new Uint8Array(node.inlineData) : undefined,
        fileBlocksRoot: this.roots.fileBlocks,
        pinnedPending,
        btree: pinnedBtree,
        minAllocatedBlocks: this.allocator.currentAllocatedBlocks,
        minHighWaterMark: this.allocator.currentHighWaterMark,
      });
      return {
        inode: node.ino,
        contentVersion,
        metadataVersion,
        size: node.size,
        revisionToken: token,
      };
    });
  }

  releaseRevision(revision: ContentRoot): void {
    const pinned = this.revisions.get(revision.revisionToken);
    if (!pinned) return;
    this.revisions.delete(revision.revisionToken);
    if (
      !this.readOnlyDriver &&
      !this.released &&
      !this.publicationFaulted &&
      (this.openRefs.get(pinned.inode) ?? 0) === 0 &&
      !this.hasActiveRevision(pinned.inode)
    ) {
      void this.runSerializedCommit(async () => {
        if (
          this.released ||
          this.publicationFaulted ||
          (this.openRefs.get(pinned.inode) ?? 0) > 0 ||
          this.hasActiveRevision(pinned.inode)
        ) {
          return;
        }
        await this.withOpRollback(() => this.reclaimOpenOrphanIfDead(pinned.inode));
      }).catch(() => undefined);
    }
  }

  private hasActiveRevision(inode: InodeId): boolean {
    for (const pinned of this.revisions.values()) {
      if (pinned.inode === inode) return true;
    }
    return false;
  }

  retainOpen(inode: InodeId): void {
    this.openRefs.set(inode, (this.openRefs.get(inode) ?? 0) + 1);
  }

  releaseOpen(inode: InodeId): void {
    const next = (this.openRefs.get(inode) ?? 0) - 1;
    if (next > 0) {
      this.openRefs.set(inode, next);
      return;
    }
    this.openRefs.delete(inode);
    if (
      !this.readOnlyDriver &&
      !this.released &&
      !this.publicationFaulted &&
      !this.hasActiveRevision(inode)
    ) {
      void this.runSerializedCommit(async () => {
        if (
          this.released ||
          this.publicationFaulted ||
          (this.openRefs.get(inode) ?? 0) > 0 ||
          this.hasActiveRevision(inode)
        ) {
          return;
        }
        await this.withOpRollback(() => this.reclaimOpenOrphanIfDead(inode));
      }).catch(() => undefined);
    }
  }

  async getDirectoryParent(inode: InodeId): Promise<ParentLink | undefined> {
    if (inode === this.rootInode) return undefined;
    const entries = await this.btree.scanPrefix(
      this.roots.reverseLinks,
      encodeReverseLinkPrefix(inode),
      undefined,
      1,
    );
    const first = entries[0];
    if (!first) return undefined;
    const decoded = decodeReverseLinkKey(first.key);
    return { parent: decoded.parentIno, name: decoded.name };
  }

  async getParentLinks(
    inode: InodeId,
    limit = 512,
  ): Promise<{ readonly links: readonly ParentLink[]; readonly truncated: boolean }> {
    const cap = Math.max(1, limit);
    const raw = await this.btree.scanPrefix(
      this.roots.reverseLinks,
      encodeReverseLinkPrefix(inode),
      undefined,
      cap + 1,
    );
    const truncated = raw.length > cap;
    const slice = truncated ? raw.slice(0, cap) : raw;
    const links = slice.map((entry) => {
      const decoded = decodeReverseLinkKey(entry.key);
      return { parent: decoded.parentIno, name: decoded.name };
    });
    return { links, truncated };
  }

  private stageHost(): DiskfsStageHost {
    return {
      volumeId: this.volumeId,
      btree: this.btree,
      roots: this.roots,
      committedReceiptsRoot: this.committed.roots.receipts,
      activeStages: this.activeStages,
      ownerEpoch: this.ownerEpoch,
      commitSequence: this.commitSequence,
      mutationSeq: this.mutationSeq,
      readOnlyDriver: this.readOnlyDriver,
      released: this.released,
      allocIno: () => this.nextIno++,
      allocIncarnation: () => this.allocIncarnation(),
      nextMutationSeq: () => ++this.mutationSeq,
      markDirty: () => {
        this.dirty = true;
      },
      onStageCreated: () => {
        this.persistedStageCount++;
      },
      onStageRemoved: () => {
        if (this.persistedStageCount > 0) this.persistedStageCount--;
      },
      requireInode: (ino) => this.requireInode(ino),
      requireDirectory: (ino) => this.requireDirectory(ino),
      putInode: (node) => this.putInode(node),
      attachEntry: (parent, name, child) => this.attachEntry(parent, name, child),
      detachEntry: (parent, name, targetIno) => this.detachEntry(parent, name, targetIno),
      deleteInodeAndBlocks: (ino) => this.deleteInodeAndBlocks(ino),
      allocateDataBlock: (bytes) => this.allocateDataBlock(bytes),
      flushPendingBlocksToDiskOnly: () => this.flushPendingBlocksToDiskOnly(),
      assertFullEntryVersion: (parentIno, existingRaw, expected) =>
        this.assertFullEntryVersion(parentIno, existingRaw, expected),
      formatEntryVersion: (parent, seq) => this.formatEntryVersion(parent, seq),
      toRecord: (node) => this.toRecord(node),
    };
  }

  /** Begin a streamed FileStage whose 4 KiB blocks stream to disk under bounded RAM. */
  async openFileStage(
    options: { readonly mode?: number; readonly uid?: number; readonly gid?: number } = {},
  ): Promise<FileStageHandle> {
    this.assertWritable();
    return this.runSerializedCommit(() => {
      this.assertWritable();
      return this.withOpRollback(() => createFileStage(this.stageHost(), options));
    });
  }

  /** Stream bytes into an active FileStage, flushing completed 4 KiB blocks directly to disk. */
  async appendFileStage(stage: FileStageHandle, chunk: Uint8Array): Promise<void> {
    this.assertWritable();
    await this.runSerializedCommit(() => {
      this.assertWritable();
      return this.withOpRollback(async () => {
        const savedSize = stage.size;
        const savedTailUsed = stage.tailUsed;
        const savedTail = stage.tail.slice(0, savedTailUsed);
        const savedDirtyBlocks = stage.dirtyBlocksSinceFlush;
        const savedContentHash = stage.contentHash.clone();
        try {
          await appendToFileStage(this.stageHost(), stage, chunk);
        } catch (err) {
          stage.size = savedSize;
          stage.tailUsed = savedTailUsed;
          stage.tail.set(savedTail, 0);
          stage.dirtyBlocksSinceFlush = savedDirtyBlocks;
          stage.contentHash = savedContentHash;
          throw err;
        }
      });
    });
  }

  /** Current monotonic mutation sequence on this volume (never fabricated from wall clock). */
  currentMutationSeq(): bigint {
    return this.mutationSeq;
  }

  /** Atomically publish a streamed FileStage into `(parentIno, name)` with optional opId receipt. */
  async commitFileStage(
    stage: FileStageHandle,
    parentIno: InodeId,
    name: Uint8Array,
    options: StageCommitOptions & { readonly durable?: boolean } = {},
  ): Promise<{
    readonly targetIno: InodeId;
    readonly inode?: InodeRecord;
    readonly entryVersion: EntryVersion;
    readonly mutationSeq: bigint;
    readonly receipt: CommitReceipt;
  }> {
    this.assertWritable();
    return this.runSerializedCommit(async () => {
      this.assertWritable();
      if (stage.closed || !this.activeStages.has(stage.stageId)) {
        throw new VfsErrnoError(Errno.EBADF, "FileStage is closed");
      }
      const idempotent = await checkIdempotentStageReceipt(
        this.stageHost(),
        stage,
        parentIno,
        name,
        options,
      );
      if (idempotent) {
        await this.withOpRollback(() => cleanupFileStage(this.stageHost(), stage));
        const current = await this.tryGetInodeRecord(idempotent.targetIno);
        const matchesVersion =
          current !== undefined &&
          current.fileIdentity === idempotent.entryVersion.file &&
          current.contentVersion === idempotent.entryVersion.content &&
          current.metadataVersion === idempotent.entryVersion.metadata;
        return matchesVersion
          ? {
              targetIno: idempotent.targetIno,
              inode: current,
              entryVersion: idempotent.entryVersion,
              mutationSeq: idempotent.receipt.throughMutation,
              receipt: idempotent.receipt,
            }
          : {
              targetIno: idempotent.targetIno,
              entryVersion: idempotent.entryVersion,
              mutationSeq: idempotent.receipt.throughMutation,
              receipt: idempotent.receipt,
            };
      }
      const committedStage = await this.withOpRollback(() =>
        applyStageCommitMutations(this.stageHost(), stage, parentIno, name, options),
      );
      this.dirty = true;
      const receipt = await this.finishPublicDiskfsCommit(options.durable !== false);
      // Only clear stage state AFTER mutation (and optional durable barrier) succeeds
      stage.tailUsed = 0;
      stage.closed = true;
      this.activeStages.delete(stage.stageId);
      return {
        targetIno: committedStage.inode.ino,
        inode: committedStage.inode,
        entryVersion: committedStage.entryVersion,
        mutationSeq: this.mutationSeq,
        receipt,
      };
    });
  }

  /** Internal owner-authorized archive metadata/seal restoration (§16.2). */
  async restoreArchiveMetadata(ino: InodeId, meta: ArchiveMetadata): Promise<void> {
    this.assertWritable();
    await this.runSerializedCommit(() => {
      this.assertWritable();
      return this.withOpRollback(() => restoreDiskfsArchiveMetadata(this.stageHost(), ino, meta));
    });
  }

  /** Atomically replace an existing file's content from a finished FileStage via CoW B+tree re-keying. */
  replaceContentFromStage(
    stage: FileStageHandle,
    parentIno: InodeId,
    name: Uint8Array,
    options: DiskfsReplaceContentOptions,
  ): Promise<DiskfsPublicOpResult & { readonly receipt: CommitReceipt }> {
    return this.runDiskfsPublicOp(
      options.durable !== false,
      () => {
        if (stage.closed || !this.activeStages.has(stage.stageId)) {
          throw new VfsErrnoError(Errno.EBADF, "FileStage is closed");
        }
        return applyDiskfsReplaceContent(this.stageHost(), stage, parentIno, name, options);
      },
      () => {
        stage.tailUsed = 0;
        stage.closed = true;
        this.activeStages.delete(stage.stageId);
      },
    );
  }

  /** Atomically replace a symlink entry and persist a durable opId receipt. */
  replaceSymlinkWithReceipt(
    parentIno: InodeId,
    name: Uint8Array,
    targetBytes: Uint8Array,
    options: DiskfsReplaceSymlinkOptions,
  ): Promise<DiskfsPublicOpResult & { readonly receipt: CommitReceipt }> {
    return this.runDiskfsPublicOp(options.durable !== false, () =>
      applyDiskfsReplaceSymlinkWithReceipt(this.stageHost(), parentIno, name, targetBytes, options),
    );
  }

  /** Atomically publish a sealed directory tree into `(parentIno, name)` with durable opId receipt. */
  publishSealedTree(
    parentIno: InodeId,
    name: Uint8Array,
    source: TmpfsDriver,
    options: DiskfsPublishTreeOptions,
  ): Promise<DiskfsPublicOpResult & { readonly receipt: CommitReceipt }> {
    return this.runDiskfsPublicOp(options.durable !== false, () =>
      applyDiskfsPublishSealedTree(this.stageHost(), parentIno, name, source, options),
    );
  }

  /** Atomically retire a published `treeSealed` directory with durable `detached-tree` receipt. */
  unpublishSealedTree(
    parentIno: InodeId,
    name: Uint8Array,
    options: DiskfsUnpublishTreeOptions,
  ): Promise<{
    readonly mutationSeq: bigint;
    readonly targetIno: InodeId;
    readonly removed: EntryVersion;
    readonly receipt: CommitReceipt;
  }> {
    return this.runDiskfsPublicOp(true, () =>
      applyDiskfsUnpublishSealedTree(this.stageHost(), parentIno, name, options),
    );
  }

  private runDiskfsPublicOp<T extends object>(
    durable: boolean,
    fn: () => Promise<T>,
    onCommitted?: () => void,
  ): Promise<T & { readonly receipt: CommitReceipt }> {
    this.assertWritable();
    return this.runSerializedCommit(async () => {
      this.assertWritable();
      const res = await this.withOpRollback(fn);
      const receipt = await this.finishPublicDiskfsCommit(durable);
      onCommitted?.();
      return { ...res, receipt };
    });
  }

  private async finishPublicDiskfsCommit(durable: boolean): Promise<CommitReceipt> {
    if (durable) await this.commitInternal();
    return {
      kind: "durable",
      volume: this.volumeId,
      commit: this.commitSequence,
      throughMutation: durable ? this.committed.mutationSeq : this.mutationSeq,
    };
  }

  /** Abort an uncommitted FileStage and release its stage record. */
  async abortFileStage(stage: FileStageHandle): Promise<void> {
    if (stage.closed) return;
    this.assertWritable();
    await this.runSerializedCommit(() => {
      if (stage.closed) return Promise.resolve();
      this.assertWritable();
      return this.withOpRollback(() => cleanupFileStage(this.stageHost(), stage));
    });
  }

  /** Reconcile a durable operation receipt by volume-bound opId + argument fingerprint. */
  async reconcile(
    opId: string,
    expectedFingerprint: Uint8Array,
  ): Promise<ReceiptRecord | undefined> {
    return reconcileOpReceipt(this.btree, this.committed.roots.receipts, opId, expectedFingerprint);
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    await this.commitChain.catch(() => undefined);
    this.activeStages.clear();
    this.revisions.clear();
    this.dataCache.clear();
    this.pendingBlocks.clear();
    this.btree.clearCache();
    await this.disk.close();
  }

  private syncDiskFault(): void {
    if (this.disk.faulted) this.publicationFaulted = true;
  }

  private assertWritable(): void {
    this.syncDiskFault();
    if (this.released) throw new VfsErrnoError(Errno.EIO, "Filesystem is closed");
    if (this.publicationFaulted) {
      throw new VfsErrnoError(Errno.EIO, "Publication faulted; reopen required for recovery");
    }
    if (this.readOnlyDriver) throw new VfsErrnoError(Errno.EROFS, "Read-only filesystem");
  }

  private allocIncarnation(): bigint {
    const inc = this.nextIncarnation;
    this.nextIncarnation++;
    return inc;
  }

  private async initAllocatorFromRoots(rootRecord: RootRecord): Promise<void> {
    await this.allocator.loadFromTrees(
      this.btree,
      rootRecord.roots.extents,
      rootRecord.roots.freeIntervals,
      rootRecord.roots.reservedIntervals,
      rootRecord.allocatedBlocks,
      rootRecord.highWaterMark,
    );
    for (const ext of this.allocator.listExtents()) {
      this.provisionedExtents.add(ext.extentId);
    }
    this.committed = this.captureSnapshot();
  }

  private gcHost(): DiskfsGcHost {
    return {
      disk: this.disk,
      btree: this.btree,
      allocator: this.allocator,
      activeSlot: this.activeSlot,
      workingRoots: this.roots,
      pendingBlocks: this.pendingBlocks,
      pinnedRevisions: this.revisions.values(),
      readRawBlock: (pbn) => this.readRawBlock(pbn),
      readRawBlockDirect: (pbn) => this.readRawBlockDirectFromDisk(pbn),
      markDirty: () => {
        this.dirty = true;
      },
      isReclamationDisabled: () => this.reclamationDisabledLatched,
      setReclamationDisabled: (disabled) => {
        this.reclamationDisabledLatched = disabled;
      },
      commitDurable: (opts) => this.commitInternal(opts),
      rotateFallbackSlot: async () => {
        this.dirty = true;
        await this.commitInternal();
      },
      onExtentReclaimed: (extentId) => {
        this.provisionedExtents.delete(extentId);
      },
    };
  }

  private compactionHost(): DiskfsCompactionHost {
    return {
      ...this.gcHost(),
      roots: this.roots,
      withOpRollback: (fn) => this.withOpRollback(fn),
      setExcludedAllocationExtents: (extents) => {
        this.excludedAllocationExtents = extents;
      },
      allocateDataBlock: (bytes) => this.allocateDataBlock(bytes),
    };
  }

  /**
   * Worst-case single-tree CoW path depth derived from the volume's immutable maxBlocks ceiling
   * and MAX_TREE_HEIGHT (constant for the volume lifetime — never shifts mid-operation!).
   */
  private treeOpDepth(): bigint {
    return this.maxBlocks > SMALL_VOLUME_BLOCK_THRESHOLD
      ? BigInt(MAX_TREE_HEIGHT)
      : SMALL_VOLUME_TREE_DEPTH;
  }

  /** Blocks reserved for commitInternal() (RootRecord + allocator tree metadata updates). */
  private commitMetadataReserveBlocks(): bigint {
    if (this.inRecovery || this.inCommit) return 0n;
    const base = this.allocator.freeBlockCount > 0n ? 4n : 2n;
    return base;
  }

  /**
   * Recovery headroom derived from worst-case CoW cleanup tree operations:
   * - Base: 3 * treeOpDepth (RootRecord + extents tree updates + recovery commit slack)
   * - Per pending stage/orphan: 4 * treeOpDepth (fileBlocks prefix delete left+right <= 2*H + inodes <= H + stages/orphans <= H)
   * Plus commitMetadataReserveBlocks() during ordinary mutations so sync() is never starved!
   */
  private effectiveBlockLimit(): bigint {
    if (this.inRecovery) return this.maxBlocks;
    const depth = this.treeOpDepth();
    const items = BigInt(this.persistedStageCount + this.openOrphanCount);
    const recoveryReserve = 3n * depth + items * 4n * depth;
    const totalReserve = recoveryReserve + this.commitMetadataReserveBlocks();
    return this.maxBlocks > totalReserve ? this.maxBlocks - totalReserve : 0n;
  }

  private collectPinnedPendingPbns(): Set<bigint> {
    const out = new Set<bigint>();
    for (const rev of this.revisions.values()) {
      for (const pbn of rev.pinnedPending.keys()) out.add(pbn);
    }
    // If any RevisionReader pin is active, also protect every block allocated in this uncommitted
    // epoch (including blocks flushed to disk by flushPendingBlocksToDiskOnly) so rollback never
    // returns a pinned on-disk block to freeIntervals or reservedBlocks!
    if (this.revisions.size > 0) {
      for (const pbn of this.epochAllocatedPbns) out.add(pbn);
    }
    return out;
  }

  private minPinnedAllocation(): {
    readonly allocatedBlocks: bigint;
    readonly highWaterMark: bigint;
  } {
    let allocatedBlocks = 0n;
    let highWaterMark = 0n;
    for (const rev of this.revisions.values()) {
      if (rev.minAllocatedBlocks > allocatedBlocks) allocatedBlocks = rev.minAllocatedBlocks;
      if (rev.minHighWaterMark > highWaterMark) highWaterMark = rev.minHighWaterMark;
    }
    return { allocatedBlocks, highWaterMark };
  }

  private captureSnapshot(): CommittedSnapshot {
    return {
      activeSlot: this.activeSlot,
      commitSequence: this.commitSequence,
      nextIno: this.nextIno,
      nextIncarnation: this.nextIncarnation,
      mutationSeq: this.mutationSeq,
      ownerEpoch: this.ownerEpoch,
      allocator: this.allocator.captureSnapshot(),
      roots: cloneRoots(this.roots),
      openOrphanCount: this.openOrphanCount,
      persistedStageCount: this.persistedStageCount,
    };
  }

  private rollbackToCommitted(): void {
    this.syncDiskFault();
    const snap = this.committed;
    this.activeSlot = snap.activeSlot;
    this.commitSequence = snap.commitSequence;
    this.nextIno = snap.nextIno;
    this.nextIncarnation = snap.nextIncarnation;
    this.mutationSeq = snap.mutationSeq;
    this.ownerEpoch = snap.ownerEpoch;
    const pinnedFloor = this.minPinnedAllocation();
    const hasPins = this.revisions.size > 0;
    this.allocator.restoreSnapshot(snap.allocator, {
      preserveHighWater: this.publicationFaulted || hasPins,
      minAllocatedBlocks: pinnedFloor.allocatedBlocks,
      minHighWaterMark: pinnedFloor.highWaterMark,
      pinnedPbns: this.collectPinnedPendingPbns(),
    });
    if (!hasPins) this.epochAllocatedPbns.clear();
    this.roots = cloneRoots(snap.roots);
    this.openOrphanCount = snap.openOrphanCount;
    this.persistedStageCount = snap.persistedStageCount;
    // Invalidate live stages whose uncommitted creation/appends just rolled back!
    for (const [id, st] of Array.from(this.activeStages)) {
      if (!st.dirtySinceCommit) continue;
      st.closed = true;
      this.activeStages.delete(id);
    }
    this.pendingBlocks.clear();
    this.btree.clearCache();
    this.dirty = false;
  }

  private async runCrashRecovery(): Promise<void> {
    this.inRecovery = true;
    try {
      this.ownerEpoch++;
      const res = await sweepRecoveryTrees(this.btree, this.roots, this.ownerEpoch, (ino) =>
        this.deleteInodeAndBlocks(ino),
      );
      this.openOrphanCount = res.remainingOrphans;
      this.persistedStageCount = res.remainingStages;
      if (res.cleaned) {
        this.dirty = true;
        await this.commitInternal();
      } else {
        this.committed = this.captureSnapshot();
      }
      await resumeReclaimingExtents(this.gcHost());
    } finally {
      this.inRecovery = false;
    }
  }

  private async withOpRollback<T>(fn: () => Promise<T>): Promise<T> {
    const savedRoots = cloneRoots(this.roots);
    const savedNextIno = this.nextIno;
    const savedNextInc = this.nextIncarnation;
    const savedMutSeq = this.mutationSeq;
    const savedAllocator = this.allocator.captureSnapshot();
    const savedDirty = this.dirty;
    const savedOrphanCount = this.openOrphanCount;
    const savedStageCount = this.persistedStageCount;
    const savedPendingKeys = new Set(this.pendingBlocks.keys());
    try {
      return await fn();
    } catch (err) {
      this.syncDiskFault();
      this.roots = savedRoots;
      this.nextIno = savedNextIno;
      this.nextIncarnation = savedNextInc;
      this.mutationSeq = savedMutSeq;
      const pinnedFloor = this.minPinnedAllocation();
      this.allocator.restoreSnapshot(savedAllocator, {
        preserveHighWater: this.publicationFaulted || this.revisions.size > 0,
        minAllocatedBlocks: pinnedFloor.allocatedBlocks,
        minHighWaterMark: pinnedFloor.highWaterMark,
        pinnedPbns: this.collectPinnedPendingPbns(),
      });
      this.dirty = savedDirty;
      this.openOrphanCount = savedOrphanCount;
      this.persistedStageCount = savedStageCount;
      for (const pbn of Array.from(this.pendingBlocks.keys())) {
        if (!savedPendingKeys.has(pbn)) this.pendingBlocks.delete(pbn);
      }
      throw err;
    }
  }

  private async runSerializedCommit<T>(fn: () => Promise<T>): Promise<T> {
    const res = this.commitChain.then(fn, fn);
    this.commitChain = res.then(
      () => undefined,
      () => undefined,
    );
    return res;
  }

  private async ensureExtentProvisioned(
    extentId: number,
    group: ExtentLocalityGroup,
  ): Promise<void> {
    if (!this.provisionedExtents.has(extentId)) {
      await this.disk.provisionExtent(extentId);
      this.provisionedExtents.add(extentId);
    }
    this.allocator.registerExtent(extentId, group);
  }

  private async reservePbn(group: ExtentLocalityGroup): Promise<bigint> {
    return this.allocator.allocatePbn(
      { group, excludeExtents: this.excludedAllocationExtents },
      this.effectiveBlockLimit(),
      this.maxBlocks,
      (extId, extGroup) => this.ensureExtentProvisioned(extId, extGroup),
    );
  }

  private async allocateBlock(bytes: Uint8Array, incarnation: bigint): Promise<PhysicalRef> {
    if (bytes.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Allocated block must be 4 KiB");
    }
    const pbn = await this.reservePbn(EXTENT_GROUP_METADATA);
    this.epochAllocatedPbns.add(pbn);
    const copy = new Uint8Array(bytes);
    this.pendingBlocks.set(pbn, copy);
    const checksum = crc32(copy, 0, BLOCK_SIZE - 4);
    return { pbn, incarnation, crc: checksum };
  }

  private async allocateDataBlock(bytes: Uint8Array): Promise<PhysicalRef> {
    if (bytes.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Data block must be 4 KiB");
    }
    const pbn = await this.reservePbn(EXTENT_GROUP_DATA);
    this.epochAllocatedPbns.add(pbn);
    const copy = new Uint8Array(bytes);
    this.pendingBlocks.set(pbn, copy);
    const dataCrc = crc32(copy, 0, BLOCK_SIZE);
    return { pbn, incarnation: this.allocIncarnation(), crc: dataCrc };
  }

  private async flushPendingBlocksToDiskOnly(): Promise<void> {
    if (this.pendingBlocks.size === 0) return;
    const items = this.sortedPendingItems();
    await this.writeItems(items);
    for (const [pbn, bytes] of this.pendingBlocks) {
      this.cacheDataBlock(pbn, bytes);
    }
    this.pendingBlocks.clear();
  }

  private sortedPendingItems(): ExtentWriteBatchItem[] {
    const items: ExtentWriteBatchItem[] = [];
    for (const [pbn, bytes] of this.pendingBlocks) {
      items.push({ address: unpackPbn(pbn), bytes });
    }
    items.sort(compareWriteItems);
    return items;
  }

  private async writeItems(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    if (items.length === 0) return;
    try {
      if (this.disk.writeBatch) {
        await this.disk.writeBatch(items);
        return;
      }
      for (const item of items) {
        await this.disk.write(item.address, item.bytes);
      }
    } catch (err) {
      this.syncDiskFault();
      throw err;
    }
  }

  /** Check whether an extent ID is recorded in the committed extents B+tree. */
  async hasRecordedExtent(extentId: number): Promise<boolean> {
    const raw = await this.btree.get(
      this.committed.roots.extents,
      encodeU64Key(KeyTag.EXTENT, BigInt(extentId)),
    );
    return raw !== undefined;
  }

  private async commitInternal(options?: {
    readonly pendingGcFree?: readonly FreeIntervalRecord[];
  }): Promise<void> {
    this.inCommit = true;
    try {
      const rootInc = this.allocIncarnation();
      const serialized = await this.allocator.prepareAndSerializeCommit({
        btree: this.btree,
        existingExtentsRoot: this.roots.extents,
        existingFreeRoot: this.roots.freeIntervals,
        excludeExtents: this.excludedAllocationExtents,
        maxBlocks: this.maxBlocks,
        pendingGcFree: options?.pendingGcFree,
        ensureExtentProvisioned: (extId, extGroup) => this.ensureExtentProvisioned(extId, extGroup),
      });
      this.roots.extents = serialized.extents;
      this.roots.freeIntervals = serialized.freeIntervals;
      this.roots.reservedIntervals = serialized.reservedIntervals;
      const rootPbn = serialized.rootPbn;
      this.epochAllocatedPbns.add(rootPbn);

      const rootRecord: RootRecord = {
        version: FORMAT_MAJOR_V1,
        incarnation: rootInc,
        nextIno: this.nextIno,
        nextIncarnation: this.nextIncarnation,
        mutationSeq: this.mutationSeq,
        ownerEpoch: this.ownerEpoch,
        allocatedBlocks: this.allocator.currentAllocatedBlocks,
        highWaterMark: this.allocator.currentHighWaterMark,
        roots: cloneRoots(this.roots),
      };
      const rootPage = encodeRootRecord(rootRecord);
      const rootCopy = new Uint8Array(rootPage);
      this.pendingBlocks.set(rootPbn, rootCopy);
      const rootRef: PhysicalRef = {
        pbn: rootPbn,
        incarnation: rootInc,
        crc: crc32(rootCopy, 0, BLOCK_SIZE - 4),
      };

      const nextSeq = this.commitSequence + 1n;
      const targetSlot: 0 | 1 = this.activeSlot === 0 ? 1 : 0;
      const env: SuperblockEnvelope = {
        majorVersion: FORMAT_MAJOR_V1,
        headerLength: SUPERBLOCK_HEADER_LENGTH,
        uuid: this.uuid,
        commitSequence: nextSeq,
        rootRef,
        blockSize: BLOCK_SIZE,
        extentSize: EXTENT_SIZE,
        compatFeatures: SUPPORTED_COMPAT_FEATURES,
        highWaterMark: this.allocator.currentHighWaterMark,
        roCompatFeatures: SUPPORTED_RO_COMPAT_FEATURES,
        incompatFeatures: SUPPORTED_INCOMPAT_FEATURES,
        lifecycle: LifecycleState.ACTIVE,
      };
      const slotBytes = encodeSuperblockSlot(env);
      const pendingItems = this.sortedPendingItems();

      let enteredBarrier = false;
      try {
        if (this.disk.backend === "indexeddb" && pendingItems.length <= 256) {
          enteredBarrier = true;
          await this.disk.publishRoot(this.commitSequence, targetSlot, slotBytes, pendingItems);
        } else {
          await this.writeItems(pendingItems);
          enteredBarrier = true;
          await this.disk.publishRoot(this.commitSequence, targetSlot, slotBytes);
        }
      } catch (barrierErr) {
        this.syncDiskFault();
        if (enteredBarrier) this.publicationFaulted = true;
        throw barrierErr;
      }

      for (const [pbn, bytes] of this.pendingBlocks) {
        this.cacheDataBlock(pbn, bytes);
      }
      this.pendingBlocks.clear();
      this.epochAllocatedPbns.clear();
      if (options?.pendingGcFree && options.pendingGcFree.length > 0) {
        this.allocator.applyCommittedGcFree(options.pendingGcFree);
      }
      this.activeSlot = targetSlot;
      this.commitSequence = nextSeq;
      this.dirty = false;
      for (const st of this.activeStages.values()) st.dirtySinceCommit = false;
      this.committed = this.captureSnapshot();
    } catch (err) {
      this.rollbackToCommitted();
      throw err;
    } finally {
      this.inCommit = false;
    }
  }

  private async readRawBlockDirectFromDisk(pbn: bigint): Promise<Uint8Array> {
    const buf = new Uint8Array(BLOCK_SIZE);
    try {
      await this.disk.read(unpackPbn(pbn), buf);
    } catch (err) {
      this.syncDiskFault();
      throw err;
    }
    return buf;
  }

  private async readRawBlock(
    pbn: bigint,
    pinnedPending?: ReadonlyMap<bigint, Uint8Array>,
  ): Promise<Uint8Array> {
    const pinned = pinnedPending?.get(pbn);
    if (pinned) return pinned;
    const pending = this.pendingBlocks.get(pbn);
    if (pending) return pending;
    const cached = this.dataCache.get(pbn);
    if (cached) {
      this.dataCache.delete(pbn);
      this.dataCache.set(pbn, cached);
      return cached;
    }
    const buf = new Uint8Array(BLOCK_SIZE);
    try {
      await this.disk.read(unpackPbn(pbn), buf);
    } catch (err) {
      this.syncDiskFault();
      throw err;
    }
    this.cacheDataBlock(pbn, buf);
    return buf;
  }

  private cacheDataBlock(pbn: bigint, bytes: Uint8Array): void {
    if (this.dataCache.has(pbn)) this.dataCache.delete(pbn);
    else if (this.dataCache.size >= this.dataCacheLimit) {
      const oldest = this.dataCache.keys().next().value;
      if (oldest !== undefined) this.dataCache.delete(oldest);
    }
    this.dataCache.set(pbn, bytes);
  }

  private async readDataBlock(
    ref: PhysicalRef,
    pinnedPending?: ReadonlyMap<bigint, Uint8Array>,
  ): Promise<Uint8Array> {
    const raw = await this.readRawBlock(ref.pbn, pinnedPending);
    verifyDataBlock(raw, ref);
    return raw;
  }

  private async readRevisionPage(pinned: PinnedDiskRevision, pageIdx: bigint): Promise<Uint8Array> {
    if (pinned.inlineData !== undefined) {
      if (pageIdx !== 0n) return new Uint8Array(BLOCK_SIZE);
      const out = new Uint8Array(BLOCK_SIZE);
      out.set(pinned.inlineData, 0);
      return out;
    }
    const rawRef = await pinned.btree.get(
      pinned.fileBlocksRoot,
      encodeFileBlockKey(pinned.inode, pageIdx),
    );
    if (!rawRef) return new Uint8Array(BLOCK_SIZE);
    return new Uint8Array(
      await this.readDataBlock(decodeFileBlock(rawRef).ref, pinned.pinnedPending),
    );
  }

  private async readPagedRange(
    ino: InodeId,
    fileBlocksRoot: PhysicalRef,
    offset: bigint,
    into: Uint8Array,
    length: number,
    pinnedPending: ReadonlyMap<bigint, Uint8Array> | undefined,
  ): Promise<void> {
    let written = 0;
    let pos = offset;
    while (written < length) {
      const pageIdx = pos / BLOCK_SIZE_BIG;
      const pageOff = Number(pos % BLOCK_SIZE_BIG);
      const chunk = Math.min(length - written, BLOCK_SIZE - pageOff);
      const rawRef = await this.btree.get(fileBlocksRoot, encodeFileBlockKey(ino, pageIdx));
      if (rawRef) {
        const block = await this.readDataBlock(decodeFileBlock(rawRef).ref, pinnedPending);
        into.set(block.subarray(pageOff, pageOff + chunk), written);
      } else {
        into.fill(0, written, written + chunk);
      }
      written += chunk;
      pos += BigInt(chunk);
    }
  }

  private async putInode(node: DiskInode): Promise<void> {
    this.roots.inodes = await this.btree.put(
      this.roots.inodes,
      encodeU64Key(KeyTag.INODE, node.ino),
      encodeInode(node),
    );
  }

  private async tryGetInodeRecord(ino: InodeId): Promise<InodeRecord | undefined> {
    const raw = await this.btree.get(this.roots.inodes, encodeU64Key(KeyTag.INODE, ino));
    if (!raw) return undefined;
    return this.toRecord(decodeInode(raw));
  }

  private async requireInode(ino: InodeId): Promise<DiskInode> {
    const raw = await this.btree.get(this.roots.inodes, encodeU64Key(KeyTag.INODE, ino));
    if (!raw) throw new VfsErrnoError(Errno.ENOENT, "Inode does not exist");
    return decodeInode(raw);
  }

  private async requireDirectory(ino: InodeId): Promise<DiskInode> {
    const node = await this.requireInode(ino);
    if (node.kind !== "directory") throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
    return node;
  }

  private async assertFullEntryVersion(
    parentIno: InodeId,
    existingRaw: Uint8Array | undefined,
    expected: EntryVersion,
  ): Promise<void> {
    if (!existingRaw) throw new VfsErrnoError(Errno.ESTALE, "Expected entry missing");
    const entry = decodeDirEntry(existingRaw);
    const node = await this.requireInode(entry.targetIno);
    const rec = this.toRecord(node);
    const curEntryVer = this.formatEntryVersion(parentIno, entry.entryVersion);
    if (
      rec.fileIdentity !== expected.file ||
      curEntryVer !== expected.entry ||
      rec.contentVersion !== expected.content ||
      rec.metadataVersion !== expected.metadata
    ) {
      throw new VfsErrnoError(Errno.ESTALE, "Entry version mismatch");
    }
  }

  private async attachEntry(
    parent: DiskInode,
    name: Uint8Array,
    child: DiskInode,
  ): Promise<bigint> {
    const seq = this.allocIncarnation();
    const now = nowNs();
    this.roots.dirEntries = await this.btree.put(
      this.roots.dirEntries,
      encodeDirEntryKey(parent.ino, name),
      encodeDirEntry({ targetIno: child.ino, entryVersion: seq, kind: child.kind }),
    );
    this.roots.reverseLinks = await this.btree.put(
      this.roots.reverseLinks,
      encodeReverseLinkKey(child.ino, parent.ino, name),
      new Uint8Array(0),
    );
    parent.dirRevision++;
    parent.metadataVersion++;
    parent.mtimeNs = now;
    parent.ctimeNs = now;
    if (child.kind === "directory") parent.nlink++;
    await this.putInode(parent);
    return seq;
  }

  private async detachEntry(
    parent: DiskInode,
    name: Uint8Array,
    targetIno: InodeId,
  ): Promise<DiskInode> {
    const now = nowNs();
    const child = await this.requireInode(targetIno);
    this.roots.dirEntries = await this.btree.delete(
      this.roots.dirEntries,
      encodeDirEntryKey(parent.ino, name),
    );
    this.roots.reverseLinks = await this.btree.delete(
      this.roots.reverseLinks,
      encodeReverseLinkKey(child.ino, parent.ino, name),
    );
    parent.dirRevision++;
    parent.metadataVersion++;
    parent.mtimeNs = now;
    parent.ctimeNs = now;
    if (child.kind === "directory") {
      parent.nlink = parent.nlink > 0n ? parent.nlink - 1n : 0n;
      child.nlink = 0n;
    } else {
      child.nlink = child.nlink > 0n ? child.nlink - 1n : 0n;
    }
    child.ctimeNs = now;
    child.metadataVersion++;
    await this.putInode(parent);
    await this.putInode(child);

    if (child.nlink === 0n && child.ino !== this.rootInode) {
      if ((this.openRefs.get(child.ino) ?? 0) > 0 || this.hasActiveRevision(child.ino)) {
        const orphanKey = encodeU64Key(KeyTag.ORPHAN, child.ino);
        const alreadyOrphan = await this.btree.get(this.roots.openOrphans, orphanKey);
        this.roots.openOrphans = await this.btree.put(
          this.roots.openOrphans,
          orphanKey,
          encodeOrphan({ ownerEpoch: this.ownerEpoch }),
        );
        if (!alreadyOrphan) this.openOrphanCount++;
      } else {
        await this.deleteInodeAndBlocks(child.ino);
      }
    }
    return child;
  }

  private async reclaimOpenOrphanIfDead(ino: InodeId): Promise<void> {
    const key = encodeU64Key(KeyTag.ORPHAN, ino);
    const orphan = await this.btree.get(this.roots.openOrphans, key);
    if (!orphan) return;
    await this.deleteInodeAndBlocks(ino);
    this.roots.openOrphans = await this.btree.delete(this.roots.openOrphans, key);
    if (this.openOrphanCount > 0) this.openOrphanCount--;
    this.dirty = true;
  }

  private async deleteInodeAndBlocks(ino: InodeId): Promise<void> {
    this.roots.fileBlocks = await this.btree.deletePrefix(
      this.roots.fileBlocks,
      encodeFileBlockPrefix(ino),
    );
    this.roots.inodes = await this.btree.delete(this.roots.inodes, encodeU64Key(KeyTag.INODE, ino));
  }

  private formatContentVersion(seq: bigint): string {
    return `${this.volumeId}:c:${seq.toString(16)}`;
  }

  private formatMetadataVersion(seq: bigint): string {
    return `${this.volumeId}:m:${seq.toString(16)}`;
  }

  private formatEntryVersion(parent: InodeId, seq: bigint): string {
    return `${this.volumeId}:e:${parent.toString(16)}:${seq.toString(16)}`;
  }

  private toRecord(node: DiskInode): InodeRecord {
    return {
      ino: node.ino,
      dev: this.devId,
      kind: node.kind as NodeKind,
      mode: node.mode,
      uid: node.uid,
      gid: node.gid,
      nlink: node.nlink,
      size: node.size,
      blocks: node.blocks,
      atimeNs: node.atimeNs,
      mtimeNs: node.mtimeNs,
      ctimeNs: node.ctimeNs,
      fileIdentity: `${this.volumeId}:${node.ino.toString(16)}:${node.generation.toString(16)}`,
      contentVersion: this.formatContentVersion(node.contentVersion),
      metadataVersion: this.formatMetadataVersion(node.metadataVersion),
      dirRevision: node.dirRevision,
      inodeSealed: node.inodeSealed,
      treeSealed: node.treeSealed,
    };
  }
}

export { NULL_PHYSICAL_REF };
