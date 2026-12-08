import type { ArchiveMetadata } from "../archive/format.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { TmpfsDriver } from "../tmpfs.js";
import {
  BLOCK_SIZE,
  type AppliedMutation,
  type CallerContext,
  type CommitReceipt,
  type ContentRoot,
  type DirectoryCursor,
  type DirectoryPage,
  type EntryVersion,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type LookupResult,
  type ParentLink,
  type PreparedMutation,
  type ReadlinkResult,
  type VolumeId,
} from "../types.js";
import { DiskfsAllocator, type AllocatorSnapshot } from "./allocator.js";
import { CowBTree, type BTreeStorage } from "./btree.js";
import {
  EXTENT_GROUP_DATA,
  EXTENT_GROUP_METADATA,
  decodeDirEntry,
  digestToHex,
  diskInodeToRecord,
  encodeInode,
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
import { diskfsEffectiveBlockLimit } from "./block-budget.js";
import {
  encodeDiskfsCommitRoot,
  openEpoch,
  publishDiskfsCommitRootBarrier,
  writeDiskfsCommitData,
  type CommitBarrier,
  type DiskfsCommitRoot,
  type Epoch,
} from "./commit-root.js";
import { crc32 } from "./crc32.js";
import type { ExtentDisk, ExtentWriteBatchItem } from "./disk.js";
import { BLOCKS_PER_EXTENT, bytesToUuid, type PhysicalRef } from "./format.js";
import {
  resumeReclaimingExtents,
  runBoundedTracingGc,
  type DiskfsGcHost,
  type GcMetrics,
  type GcOptions,
} from "./gc.js";
import { ReadEpochs, type GcPacerOptions } from "./gc-pacer.js";
import { DiskfsGcSchedule, type DiskfsGcScheduleHost } from "./gc-schedule.js";
import { KeyTag, encodeDirEntryKey, encodeU64Key } from "./keys.js";
import { DiskInodeCache } from "./inode-cache.js";
import { DiskReadView } from "./read-view.js";
import { applyDiskfsMutation, type DiskfsMutationHost } from "./mutations.js";
import {
  applyDiskfsPublishSealedTree,
  applyDiskfsReplaceContent,
  applyDiskfsReplaceSymlinkWithReceipt,
  applyDiskfsUnpublishSealedTree,
  bootstrapDiskfsVolume,
  compareWriteItems,
  finalizeDiskfsPublicCommit,
  reclaimDetachedSubtreeIfDir,
  restoreDiskfsArchiveMetadata,
  validateAndClaimDiskfsVolume,
  type DiskfsPublicCommitMeta,
  type DiskfsPublicOpResult,
  type DiskfsPublishTreeOptions,
  type DiskfsReplaceContentOptions,
  type DiskfsReplaceSymlinkOptions,
  type DiskfsUnpublishTreeOptions,
} from "./public-ops.js";
import {
  assertDiskFullEntryVersion,
  cacheDiskDataBlock,
  createDiskDirEntryOps,
  deleteDiskInodeAndBlocks,
  mergeNestedUndoLog,
  reclaimDiskOpenOrphanIfDead,
  revertPendingBlockUndo,
  readDiskDataBlock,
  readDiskDirectoryPage,
  readDiskFileRange,
  readDiskParentLinks,
  readDiskRawBlock,
  readDiskRawBlockDirect,
  sortedPendingWriteItems,
  warmDiskMetadataTrees,
  writeDiskItems,
  type DiskDirEntryHost,
  type DiskReadHelperHost,
} from "./read-helpers.js";
import {
  collectPinnedPendingPbns,
  hasActiveDiskRevision,
  minPinnedAllocation,
  pinDiskRevision,
  readPinnedRevisionPages,
  type PinnedDiskRevision,
  RevisionReadHolds,
} from "./revision-pins.js";
import { cloneRoots, type DiskfsRoots, type RootRecord } from "./root-record.js";
import {
  appendToFileStageAtomically,
  cleanupFileStage,
  commitDiskFileStage,
  createFileStage,
  reconcileOpReceipt,
  sweepRecoveryTrees,
  type DiskfsStageCommitHost,
  type DiskfsStageCommitResult,
  type DiskfsStageHost,
  type FileStageHandle,
  type StageCommitOptions,
} from "./stages.js";

export type { FileStageHandle } from "./stages.js";

const DEFAULT_MAX_BLOCKS = BigInt(256 * BLOCKS_PER_EXTENT); // 2 GiB cap in Storage 1A
const DEFAULT_NODE_CACHE_LIMIT = 2048;
const DEFAULT_DATA_CACHE_LIMIT = 4096;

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
  /** Automatic GC pacing (`gc-pacer.ts`); `false` leaves collection to explicit `collectGarbage()`. */
  readonly autoGc?: false | GcPacerOptions;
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

type SyncStep =
  | { readonly kind: "done"; readonly receipt: CommitReceipt }
  | { readonly kind: "join"; readonly epoch: Epoch }
  | { readonly kind: "wait"; readonly barrier: CommitBarrier; readonly target: Epoch };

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
  private readonly versionPrefix: string;
  private readonly maxBlocks: bigint;
  private readonly rollbackListeners = new Set<() => void>();
  private highWaterContentVersion = 0n;
  private highWaterMetadataVersion = 0n;
  private readonly btree: CowBTree;
  private readonly allocator = new DiskfsAllocator();
  private readonly dataCache = new Map<bigint, Uint8Array>();
  private readonly inodeCache = new DiskInodeCache();
  private readonly dataCacheLimit: number;
  private readonly pendingBlocks = new Map<bigint, Uint8Array>();
  /**
   * Pending blocks of the epoch whose barrier is in flight. They stay readable in `pendingBlocks`
   * until the barrier lands, and are never rewritten or spilled meanwhile.
   */
  private readonly frozenPbns = new Set<bigint>();
  /** Every block the in-flight epoch allocated, including ones a stage spill already wrote. */
  private frozenAllocatedPbns = new Set<bigint>();
  /** At most one root barrier is in flight; roots publish strictly in sequence. */
  private barrier: CommitBarrier | undefined;
  /** A barrier failed after mutations ran on top of its prefix; the next chain turn rolls back. */
  private faultRollbackPending = false;
  private working = openEpoch();
  /** Counts rollbacks, so a sync can tell that work admitted before it was discarded. */
  private rollbacks = 0;
  /** Set when release starts: new operations are refused so the final flush covers every ack. */
  private closing = false;
  /** Every PBN allocated in the current uncommitted epoch (protects flushed-to-disk RevisionReader pins on rollback). */
  private epochAllocatedPbns = new Set<bigint>();
  /** Extents physically created on disk (never removed on rollback). */
  private readonly provisionedExtents = new Set<number>();
  private readonly openRefs = new Map<InodeId, number>();
  /** Former parents of removed directories that are still open, for `..` (Linux keeps d_parent). */
  private readonly removedDirParents = new Map<InodeId, InodeId>();
  private readonly revisions = new Map<bigint, PinnedDiskRevision>();
  private readonly activeStages = new Map<bigint, FileStageHandle>();
  private opUndoNewPbns: bigint[] | undefined;
  private opUndoPrevBlocks: Map<bigint, Uint8Array> | undefined;
  private excludedAllocationExtents: ReadonlySet<number> | undefined;
  private reclamationDisabledLatched = false;
  private readonly gcSchedule: DiskfsGcSchedule | undefined;
  /** Reads holding working roots across awaits; a collection waits for those in flight. */
  private readonly reads = new ReadEpochs();
  private readonly revisionReads = new RevisionReadHolds((token) => this.dropRevision(token));

  private activeSlot: 0 | 1;
  private commitSequence: bigint;
  private nextIno: bigint;
  private nextIncarnation: bigint;
  private mutationSeq: bigint;
  private ownerEpoch: bigint;
  /** Working roots: ops change them as they go. */
  private roots: DiskfsRoots;
  private readonly view: DiskReadView;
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
  private releasing: Promise<void> | undefined;
  private readonly retirement = Promise.withResolvers<void>();
  /** The durable state `release()` closed on; absent until it committed. */
  private closedOn: CommitReceipt | undefined;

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
    const uuidHex = bytesToUuid(uuid);
    this.volumeId = options.volumeId ?? uuidHex;
    this.versionPrefix = `${this.volumeId}:${uuidHex}`;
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
    this.raiseVersionFloors(this.ownerEpoch);
    this.roots = cloneRoots(rootRecord.roots);

    const storage: BTreeStorage = {
      readNode: (ref) => this.readRawBlock(ref.pbn),
      readNodeDirect: (ref) => this.readRawBlockDirectFromDisk(ref.pbn),
      allocateAndWriteNode: (bytes, incarnation, precomputedCrc) =>
        this.allocateBlock(bytes, incarnation, precomputedCrc),
      canUpdateNodeInPlace: (pbn) => this.canUpdatePendingNodeInPlace(pbn),
      updateNodeInPlace: (pbn, bytes, incarnation, crc) =>
        this.updatePendingNodeInPlace(pbn, bytes, incarnation, crc),
      nextIncarnation: () => this.allocIncarnation(),
    };
    this.btree = new CowBTree(storage, {
      maxCachedPages: options.nodeCacheLimit ?? DEFAULT_NODE_CACHE_LIMIT,
    });
    this.view = new DiskReadView(this.btree, this.reads, this.inodeCache, () => this.roots);
    this.committed = this.captureSnapshot();
    if (!readOnly && options.autoGc !== false) {
      this.gcSchedule = new DiskfsGcSchedule(this.gcScheduleHost(), options.autoGc);
    }
  }

  /** Open an existing diskfs volume or format a fresh one when `formatIfEmpty: true`. */
  static async open(disk: ExtentDisk, options: DiskfsOpenOptions = {}): Promise<DiskfsDriver> {
    // Validate before fencing, so a refused volume is left as it was. Then reload under the fence:
    // an earlier owner that ignored the workspace lock may have committed in between.
    await validateAndClaimDiskfsVolume(disk, options);
    const boot = await bootstrapDiskfsVolume(disk, options);
    if (boot.fresh) {
      const driver = new DiskfsDriver(disk, boot.uuid, 1, 0n, boot.rootRecord, false, options);
      driver.roots.inodes = await driver.btree.put(
        driver.roots.inodes,
        encodeU64Key(KeyTag.INODE, 1n),
        encodeInode(boot.rootInode),
      );
      driver.dirty = true;
      await driver.commitInternal();
      driver.gcSchedule?.start();
      return driver;
    }
    const driver = new DiskfsDriver(
      disk,
      boot.uuid,
      boot.activeSlot,
      boot.commitSequence,
      boot.rootRecord,
      boot.effectiveReadOnly,
      options,
    );
    await driver.initAllocatorFromRoots(boot.rootRecord);
    if (!boot.effectiveReadOnly) {
      await driver.runCrashRecovery();
    }
    await warmDiskMetadataTrees(driver.readHelperHost(), driver.roots);
    driver.gcSchedule?.start();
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
    this.assertAdmissible();
    return this.runSerializedCommit(async () => {
      await this.settleBarrier();
      return runBoundedTracingGc(this.gcHost(), options);
    });
  }

  /** Writes or stage appends a failed commit would roll back (rollback closes dirty stages). */
  private hasUncommittedWork(): boolean {
    if (this.dirty) return true;
    for (const stage of this.activeStages.values()) if (stage.dirtySinceCommit) return true;
    return false;
  }

  private gcScheduleHost(): DiskfsGcScheduleHost {
    return {
      maxBlocks: this.maxBlocks,
      usedBlocks: () => this.allocator.liveAllocatedBlocks,
      listExtents: () => this.allocator.listExtents(),
      hasUncommittedWork: () => this.hasUncommittedWork(),
      isHealthy: () => {
        this.syncDiskFault();
        return !this.released && !this.publicationFaulted;
      },
      isClosing: () => this.closing,
      barrierInFlight: () => this.barrier !== undefined,
      collect: async (reclaimEmptyExtents) => {
        await this.settleBarrier();
        // Rotating first frees even the last version of a file a full volume must replace.
        this.dirty = true;
        await this.commitInternal();
        await runBoundedTracingGc(this.gcHost(), { reclaimEmptyExtents });
      },
      wake: () => void this.runSerializedCommit(() => Promise.resolve()),
    };
  }

  /** Relocate live blocks out of sparse extents into locality-grouped extents and reclaim empty extents (§7.4). */
  async compact(options: CompactionOptions = {}): Promise<CompactionResult> {
    this.assertAdmissible();
    return this.runSerializedCommit(async () => {
      await this.settleBarrier();
      return compactSparseExtents(this.compactionHost(), options);
    });
  }

  /** Perform a lightweight no-reuse commit rotating the older superblock slot (§7.4). */
  async rotateFallbackSlot(): Promise<void> {
    this.assertAdmissible();
    await this.runSerializedCommit(async () => {
      this.assertWritable();
      this.dirty = true;
      await this.commitInternal();
    });
  }

  lookup(
    _context: CallerContext,
    directory: InodeId,
    name: Uint8Array,
  ): Promise<LookupResult | undefined> {
    return this.reads.run(async () => {
      // One snapshot for the entry and its inode: a rename between the two may free the old target.
      const { dirEntries, inodes } = this.view.roots;
      const dir = await this.view.directory(directory, inodes);
      const raw = await this.btree.getRaw(dirEntries, encodeDirEntryKey(dir.ino, name));
      if (!raw) return undefined;
      const entry = decodeDirEntry(raw);
      const target = await this.view.inode(entry.targetIno, inodes);
      return {
        inode: this.toRecord(target),
        entryVersion: this.formatEntryVersion(dir.ino, entry.entryVersion),
      };
    });
  }

  getattr(_context: CallerContext, inode: InodeId): Promise<InodeRecord> {
    return this.reads.run(async () => this.toRecord(await this.view.inode(inode)));
  }

  readlink(_context: CallerContext, inode: InodeId): Promise<ReadlinkResult> {
    return this.reads.run(async () => {
      const node = await this.view.inode(inode);
      if (node.kind !== "symlink" || !node.inlineData) {
        throw new VfsErrnoError(Errno.EINVAL, "Not a symlink");
      }
      return { target: new Uint8Array(node.inlineData), magicLink: false };
    });
  }

  readPages(
    revision: ContentRoot,
    startPage: bigint,
    pageCount: number,
  ): Promise<readonly Uint8Array[]> {
    return this.revisionReads.run(revision.revisionToken, () =>
      readPinnedRevisionPages(this.revisions, revision, startPage, pageCount, (ref, pinned) =>
        this.readDataBlock(ref, pinned),
      ),
    );
  }

  /** Cold 4 KiB block paging: reads ONLY the blocks touched by [offset, offset + into.length). */
  readRange(
    _context: CallerContext,
    inode: InodeId,
    offset: bigint,
    into: Uint8Array,
  ): Promise<number> {
    return this.reads.run(async () => {
      const { inodes, fileBlocks } = this.view.roots;
      const node = await this.view.inode(inode, inodes);
      return readDiskFileRange(this.readHelperHost(), node, fileBlocks, offset, into);
    });
  }

  readDirectory(
    _context: CallerContext,
    inode: InodeId,
    cursor: DirectoryCursor,
    limit: number,
  ): Promise<DirectoryPage> {
    return this.reads.run(async () => {
      const { inodes, dirEntries } = this.view.roots;
      await this.view.directory(inode, inodes);
      return readDiskDirectoryPage(this.btree, dirEntries, inode, cursor, limit);
    });
  }

  async apply(_context: CallerContext, tx: PreparedMutation): Promise<AppliedMutation> {
    this.assertAdmissible();
    return this.runSerializedCommit(async () => {
      try {
        return await this.applyMutation(tx);
      } catch (error) {
        if (!(await this.gcSchedule?.collectBeforeRetry(error))) throw error;
      }
      return this.applyMutation(tx);
    });
  }

  private applyMutation(tx: PreparedMutation): Promise<AppliedMutation> {
    const apply = () => {
      this.assertWritable();
      return this.withOpRollback(() => applyDiskfsMutation(this.mutationHost(), tx));
    };
    const prior = tx.kind === "write" ? tx.afterWrite : undefined;
    if (prior && prior !== this.working.outcome && prior !== this.barrier?.epoch.outcome) {
      return prior.then(apply);
    }
    return apply();
  }

  private mutationHost(): DiskfsMutationHost {
    return {
      btree: this.btree,
      roots: this.roots,
      allocIno: () => this.nextIno++,
      allocIncarnation: () => this.allocIncarnation(),
      allocEntrySeq: () => this.allocIncarnation(),
      nextContentVersion: (current) => this.nextContentVersion(current),
      nextMetadataVersion: (current) => this.nextMetadataVersion(current),
      nextMutationSeq: () => ++this.mutationSeq,
      currentMutationSeq: () => this.mutationSeq,
      writeWatermark: this.working.outcome,
      markDirty: () => {
        this.dirty = true;
      },
      requireInode: (ino) => this.requireInode(ino),
      requireDirectory: (ino) => this.requireDirectory(ino),
      putInode: (node) => this.putInode(node),
      ...this.dirEntryOps(),
      allocateDataBlock: (bytes, owned) => this.allocateDataBlock(bytes, owned),
      readDataBlock: (ref) => this.readDataBlock(ref),
      getDirectoryParent: (ino) => this.parentLinkOf(ino),
      assertFullEntryVersion: (parentIno, existingRaw, expected) =>
        this.assertFullEntryVersion(parentIno, existingRaw, expected),
      formatContentVersion: (seq) => this.formatContentVersion(seq),
      formatMetadataVersion: (seq) => this.formatMetadataVersion(seq),
      formatEntryVersion: (parent, seq) => this.formatEntryVersion(parent, seq),
      toRecord: (node) => this.toRecord(node),
    };
  }

  /**
   * Single commit coordinator. Freezes the dirty epoch on the commit chain, then waits for its
   * root barrier off the chain, so mutations keep running while storage flushes. A concrete write
   * waits for its own epoch. A whole-volume sync picks its target when it reaches the chain.
   */
  async sync(
    _throughMutation: bigint,
    writeWatermark?: Promise<CommitReceipt>,
  ): Promise<CommitReceipt> {
    if (writeWatermark && writeWatermark !== this.working.outcome) {
      return this.awaitEpoch(writeWatermark);
    }
    if (!writeWatermark) this.assertSyncable();
    if (this.readOnlyDriver) return this.durableReceipt();
    const rollbacksAtCall = this.rollbacks;
    let target: Epoch | undefined = writeWatermark && this.working;
    for (;;) {
      const pending = target;
      const turn = this.runSerializedCommit(() => this.syncStep(rollbacksAtCall, pending));
      const step = await this.unlessRetired(turn, pending);
      if (step.kind === "done") return step.receipt;
      if (step.kind === "join") return this.awaitEpoch(step.epoch.outcome);
      target = step.target;
      // Wake when the barrier ahead settles, or as soon as another turn freezes the target.
      await Promise.race([step.barrier.epoch.outcome.catch(() => undefined), step.target.retired]);
    }
  }

  /**
   * A target that another turn freezes settles the sync on its own outcome, without waiting for
   * the sync's queued turn (which may sit behind later publications). That turn then finds the
   * target frozen and returns at once.
   */
  private unlessRetired(turn: Promise<SyncStep>, target: Epoch | undefined): Promise<SyncStep> {
    if (!target) return turn;
    const join: SyncStep = { kind: "join", epoch: target };
    return Promise.race([turn, target.retired.then(() => join)]);
  }

  /**
   * One chain turn of `sync()`. The first turn picks the target after every operation admitted
   * before the call ran: the dirty working epoch, else the epoch in flight. If a rollback ran in
   * between, work admitted before the call may be gone, so the sync fails. A target that froze
   * meanwhile settles on its own outcome, whatever later publications did; a working one
   * freezes after the barrier in flight (only one is in flight, so roots stay in order).
   */
  private async syncStep(rollbacksAtCall: number, pending: Epoch | undefined): Promise<SyncStep> {
    if (pending && pending !== this.working) return { kind: "join", epoch: pending };
    this.rollbackIfFaulted();
    if (!pending && this.rollbacks !== rollbacksAtCall) {
      throw new VfsErrnoError(Errno.EIO, "Commit failed; the writes this sync covers rolled back");
    }
    this.assertSyncable();
    const target = pending ?? this.syncTarget();
    if (!target) return { kind: "done", receipt: this.durableReceipt() };
    if (target !== this.working) return { kind: "join", epoch: target };
    if (this.barrier) return { kind: "wait", barrier: this.barrier, target };
    return { kind: "join", epoch: (await this.freezeCommit()).epoch };
  }

  private syncTarget(): Epoch | undefined {
    if (this.dirty) return this.working;
    return this.barrier?.epoch;
  }

  private assertSyncable(): void {
    if (this.released) throw new VfsErrnoError(Errno.EIO, "Filesystem is closed");
    if (this.publicationFaulted) {
      throw new VfsErrnoError(Errno.EIO, "Publication faulted; reopen required for recovery");
    }
  }

  private durableReceipt(): CommitReceipt {
    return {
      kind: "durable",
      volume: this.volumeId,
      commit: this.commitSequence,
      throughMutation: this.committed.mutationSeq,
    };
  }

  /**
   * Off the chain. A failed barrier still needs its rollback, which runs on the chain before the
   * caller sees the error; an epoch a pre-barrier failure discarded has already rolled back.
   */
  private async awaitEpoch(outcome: Promise<CommitReceipt>): Promise<CommitReceipt> {
    try {
      return await outcome;
    } catch (err) {
      if (this.faultRollbackPending) {
        await this.runSerializedCommit(async () => this.rollbackIfFaulted());
      }
      throw err;
    }
  }

  async captureRevision(_context: CallerContext, inode: InodeId): Promise<ContentRoot> {
    return this.runSerializedCommit(async () => {
      const node = await this.requireInode(inode);
      if (node.kind !== "file") throw new VfsErrnoError(Errno.EISDIR, "Not a regular file");
      const token = this.nextRevisionToken++;
      const fileIdentity = this.formatFileIdentity(node);
      const contentVersion = this.formatContentVersion(node.contentVersion);
      const metadataVersion = this.formatMetadataVersion(node.metadataVersion);
      this.revisions.set(
        token,
        pinDiskRevision({
          node,
          contentVersion,
          fileBlocksRoot: this.roots.fileBlocks,
          pendingBlocks: this.pendingBlocks,
          liveTree: this.btree,
          minAllocatedBlocks: this.allocator.currentAllocatedBlocks,
          minHighWaterMark: this.allocator.currentHighWaterMark,
          readRawBlock: (pbn, pinnedPending) => this.readRawBlock(pbn, pinnedPending),
        }),
      );
      const verifiedDigest = node.verifiedDigest ? digestToHex(node.verifiedDigest) : undefined;
      return {
        inode: node.ino,
        fileIdentity,
        contentVersion,
        metadataVersion,
        size: node.size,
        revisionToken: token,
        ...(verifiedDigest ? { verifiedDigest } : {}),
      };
    });
  }

  releaseRevision(revision: ContentRoot): void {
    const token = revision.revisionToken;
    if (this.revisions.has(token)) this.revisionReads.release(token);
  }

  private dropRevision(token: bigint): void {
    const pinned = this.revisions.get(token);
    if (!pinned) return;
    this.revisions.delete(token);
    this.scheduleOrphanReclaim(pinned.inode);
  }

  private hasActiveRevision(inode: InodeId): boolean {
    return hasActiveDiskRevision(this.revisions, inode);
  }

  retainOpen(inode: InodeId): void {
    this.openRefs.set(inode, (this.openRefs.get(inode) ?? 0) + 1);
  }

  tryRetainOpen(inode: InodeId): boolean {
    if (this.view.isClaimed(inode)) return false;
    this.retainOpen(inode);
    return true;
  }

  releaseOpen(inode: InodeId): void {
    const next = (this.openRefs.get(inode) ?? 0) - 1;
    if (next > 0) {
      this.openRefs.set(inode, next);
      return;
    }
    this.openRefs.delete(inode);
    this.removedDirParents.delete(inode);
    this.scheduleOrphanReclaim(inode);
  }

  /** True when an open orphan for `inode` may be reclaimed: no pins, opens, or volume faults. */
  private canReclaimOrphan(inode: InodeId): boolean {
    return (
      this.openOrphanCount > 0 &&
      !this.readOnlyDriver &&
      !this.released &&
      !this.publicationFaulted &&
      (this.openRefs.get(inode) ?? 0) === 0 &&
      !this.hasActiveRevision(inode)
    );
  }

  /** Reclaim an unlinked inode after its last open handle or revision lease goes away. */
  private scheduleOrphanReclaim(inode: InodeId): void {
    // Release refuses new work; a reclaim admitted earlier still runs before its final sync.
    if (this.closing || !this.canReclaimOrphan(inode)) return;
    void this.runSerializedCommit(async () => {
      if (!this.canReclaimOrphan(inode)) return;
      await this.withOpRollback(() => this.reclaimOpenOrphanIfDead(inode));
    }).catch(() => undefined);
  }

  getDirectoryParent(inode: InodeId): Promise<ParentLink | undefined> {
    return this.reads.run(() => this.parentLinkOf(inode, this.view.roots.reverseLinks));
  }

  /** Ops call this directly: a read entered inside an op would wait on the op's own read hold. */
  private async parentLinkOf(
    inode: InodeId,
    reverseLinks = this.roots.reverseLinks,
  ): Promise<ParentLink | undefined> {
    if (inode === this.rootInode) return undefined;
    const { links } = await readDiskParentLinks(this.btree, reverseLinks, inode, 1);
    return links[0];
  }

  getRemovedDirectoryParent(inode: InodeId): InodeId | undefined {
    return this.removedDirParents.get(inode);
  }

  getParentLinks(
    inode: InodeId,
    limit = 512,
  ): Promise<{ readonly links: readonly ParentLink[]; readonly truncated: boolean }> {
    const max = Math.max(1, limit);
    return this.reads.run(() =>
      readDiskParentLinks(this.btree, this.view.roots.reverseLinks, inode, max),
    );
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
      nextContentVersion: (current) => this.nextContentVersion(current),
      nextMetadataVersion: (current) => this.nextMetadataVersion(current),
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
      onOrphanRemoved: () => {
        if (this.openOrphanCount > 0) this.openOrphanCount--;
      },
      requireInode: (ino) => this.requireInode(ino),
      requireDirectory: (ino) => this.requireDirectory(ino),
      putInode: (node) => this.putInode(node),
      ...this.dirEntryOps(),
      beginReclaiming: (ino) =>
        !this.openRefs.has(ino) && !this.hasActiveRevision(ino) && this.view.claim(ino),
      endReclaiming: (ino) => this.view.releaseClaim(ino),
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
    this.assertAdmissible();
    return this.runSerializedCommit(() => {
      this.assertWritable();
      return this.withOpRollback(() => createFileStage(this.stageHost(), options));
    });
  }

  /** Stream bytes into an active FileStage, flushing completed 4 KiB blocks directly to disk. */
  async appendFileStage(stage: FileStageHandle, chunk: Uint8Array): Promise<void> {
    this.assertAdmissible();
    await this.runSerializedCommit(() => {
      this.assertWritable();
      return this.withOpRollback(() => appendToFileStageAtomically(this.stageHost(), stage, chunk));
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
  ): Promise<DiskfsStageCommitResult> {
    this.assertAdmissible();
    return this.runSerializedCommit(async () => {
      await this.settleBarrier();
      return commitDiskFileStage(this.stageCommitHost(), stage, parentIno, name, options);
    });
  }

  private stageCommitHost(): DiskfsStageCommitHost {
    return {
      stages: this.stageHost(),
      withOpRollback: (fn) => this.withOpRollback(fn),
      tryGetInodeRecord: async (ino) => {
        const node = await this.inodeCache.loadWorking(this.btree, this.roots.inodes, ino);
        return node && this.toRecord(node);
      },
      finishCommit: (durable) => this.finishPublicDiskfsCommit(durable),
      mutationSeq: () => this.mutationSeq,
    };
  }

  /** Internal owner-authorized archive metadata/seal restoration (§16.2). */
  async restoreArchiveMetadata(ino: InodeId, meta: ArchiveMetadata): Promise<void> {
    this.assertAdmissible();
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
  ): Promise<DiskfsPublicOpResult & DiskfsPublicCommitMeta> {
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
  ): Promise<DiskfsPublicOpResult & DiskfsPublicCommitMeta> {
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
  ): Promise<DiskfsPublicOpResult & DiskfsPublicCommitMeta> {
    return this.runDiskfsPublicOp(options.durable !== false, () =>
      applyDiskfsPublishSealedTree(this.stageHost(), parentIno, name, source, options),
    );
  }

  /** Atomically retire a published `treeSealed` directory with durable `detached-tree` receipt. */
  unpublishSealedTree(
    parentIno: InodeId,
    name: Uint8Array,
    options: DiskfsUnpublishTreeOptions,
  ): Promise<
    {
      readonly mutationSeq: bigint;
      readonly targetIno: InodeId;
      readonly removed: EntryVersion;
    } & DiskfsPublicCommitMeta
  > {
    return this.runDiskfsPublicOp(true, () =>
      applyDiskfsUnpublishSealedTree(this.stageHost(), parentIno, name, options),
    );
  }

  private runDiskfsPublicOp<T extends { readonly mutationSeq: bigint }>(
    durable: boolean,
    fn: () => Promise<T>,
    onCommitted?: () => void,
  ): Promise<T & DiskfsPublicCommitMeta> {
    this.assertAdmissible();
    return this.runSerializedCommit(async () => {
      await this.settleBarrier();
      const res = await this.withOpRollback(fn);
      const meta = await finalizeDiskfsPublicCommit(
        this.volumeId,
        this.commitSequence,
        durable,
        res,
        (d) => this.finishPublicDiskfsCommit(d),
      );
      onCommitted?.();
      return { ...res, ...meta };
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
    this.assertAdmissible();
    await this.runSerializedCommit(() => {
      if (stage.closed) return Promise.resolve();
      this.assertWritable();
      return this.withOpRollback(() => cleanupFileStage(this.stageHost(), stage));
    });
  }

  /** Reconcile a durable operation receipt by volume-bound opId + argument fingerprint. */
  reconcile(opId: string, expectedFingerprint: Uint8Array): Promise<ReceiptRecord | undefined> {
    return this.reads.run(async () => {
      const receipts = this.committed.roots.receipts;
      return reconcileOpReceipt(this.btree, receipts, opId, expectedFingerprint);
    });
  }

  get isReleased(): boolean {
    return this.released;
  }

  /**
   * The last commit of a released volume: what a successor finds. Undefined while the volume is
   * open, when its final commit failed, or when a root publication faulted: the disk may have
   * observed a root this driver never acknowledged.
   */
  get releaseReceipt(): CommitReceipt | undefined {
    return this.closedOn;
  }

  /** Resolves once `release()` has closed the disk, whichever reference released it last. */
  whenReleased(): Promise<void> {
    return this.retirement.promise;
  }

  /**
   * Retire the volume. Mutations still dirty are committed first, so an acknowledged visible
   * write survives its last unmount; a failed final commit still closes the disk, then rejects.
   * Every caller joins the one retirement.
   */
  release(): Promise<void> {
    this.releasing ??= this.retire();
    return this.releasing;
  }

  private async retire(): Promise<void> {
    this.closing = true;
    this.gcSchedule?.stop();
    const flushed = await this.flushBeforeRelease().then(
      () => {
        if (this.publicationFaulted) return;
        this.closedOn = {
          kind: "durable",
          volume: this.volumeId,
          commit: this.commitSequence,
          throughMutation: this.committed.mutationSeq,
        };
      },
      (error: unknown) => ({ error }),
    );
    this.released = true;
    await this.commitChain.catch(() => undefined);
    this.activeStages.clear();
    this.revisions.clear();
    this.revisionReads.clear();
    this.dataCache.clear();
    this.inodeCache.clear();
    this.pendingBlocks.clear();
    this.btree.clearCache();
    try {
      await this.disk.close();
    } finally {
      this.retirement.resolve();
    }
    if (flushed) throw flushed.error;
  }

  private async flushBeforeRelease(): Promise<void> {
    this.syncDiskFault();
    if (this.readOnlyDriver || this.publicationFaulted) return;
    // Operations admitted before `closing`, and a collection already running, are queued ahead
    // of this sync's chain turn. A whole-volume sync: the release covers whatever survived, not
    // one mutation, even on a clean volume.
    await this.sync(0n);
  }

  private syncDiskFault(): void {
    if (this.disk.faulted) this.publicationFaulted = true;
  }

  /** Entry check for a new operation: also refuses operations once release has begun. */
  private assertAdmissible(): void {
    if (this.closing) throw new VfsErrnoError(Errno.EIO, "Filesystem is closing");
    this.assertWritable();
  }

  /**
   * Resolves once the barrier in flight settles, whatever its outcome. Callers hold the chain, so
   * no other barrier can start meanwhile.
   */
  private async whenBarrierSettled(): Promise<void> {
    if (this.barrier) await this.barrier.epoch.outcome.catch(() => undefined);
  }

  /**
   * On the chain, before a turn that needs the durable root settled: GC and compaction trace
   * from the superblock slots, and operation receipts name the commit that will contain them.
   */
  private async settleBarrier(): Promise<void> {
    await this.whenBarrierSettled();
    this.rollbackIfFaulted();
    this.assertWritable();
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
      activeSlot: () => this.activeSlot,
      workingRoots: this.roots,
      pendingBlocks: this.pendingBlocks,
      pinnedRevisions: { [Symbol.iterator]: () => this.revisions.values() },
      drainReads: () => this.reads.drain(),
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

  private effectiveBlockLimit(): bigint {
    return diskfsEffectiveBlockLimit({
      maxBlocks: this.maxBlocks,
      inRecovery: this.inRecovery,
      inCommit: this.inCommit,
      freeBlockCount: this.allocator.freeBlockCount,
      recoveryItems: this.persistedStageCount + this.openOrphanCount,
    });
  }

  /** Restore allocator state without returning blocks still referenced by revision leases. */
  private restoreAllocator(snapshot: AllocatorSnapshot): void {
    const pinnedFloor = minPinnedAllocation(this.revisions);
    this.allocator.restoreSnapshot(snapshot, {
      preserveHighWater: this.publicationFaulted || this.revisions.size > 0,
      minAllocatedBlocks: pinnedFloor.allocatedBlocks,
      minHighWaterMark: pinnedFloor.highWaterMark,
      pinnedPbns: collectPinnedPendingPbns(this.revisions, [
        this.frozenAllocatedPbns,
        this.epochAllocatedPbns,
      ]),
    });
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
    this.discardWorkingEpoch();
    this.activeSlot = snap.activeSlot;
    this.commitSequence = snap.commitSequence;
    this.nextIno = snap.nextIno;
    this.nextIncarnation = snap.nextIncarnation;
    this.mutationSeq = snap.mutationSeq;
    this.ownerEpoch = snap.ownerEpoch;
    this.restoreAllocator(snap.allocator);
    if (this.revisions.size === 0) this.epochAllocatedPbns.clear();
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
    this.frozenPbns.clear();
    this.inodeCache.clear();
    this.btree.clearCache();
    this.dirty = false;
    for (const listener of this.rollbackListeners) {
      try {
        listener();
      } catch {
        // Keep delivering rollback fences to all observers.
      }
    }
  }

  onRollback(listener: () => void): () => void {
    this.rollbackListeners.add(listener);
    return () => {
      this.rollbackListeners.delete(listener);
    };
  }

  private raiseVersionFloors(epoch: bigint): void {
    const floor = epoch << 32n;
    if (this.highWaterContentVersion < floor) this.highWaterContentVersion = floor;
    if (this.highWaterMetadataVersion < floor) this.highWaterMetadataVersion = floor;
  }

  private nextContentVersion(current = 0n): bigint {
    const base = current > this.highWaterContentVersion ? current : this.highWaterContentVersion;
    const next = base + 1n;
    this.highWaterContentVersion = next;
    return next;
  }

  private nextMetadataVersion(current = 0n): bigint {
    const base = current > this.highWaterMetadataVersion ? current : this.highWaterMetadataVersion;
    const next = base + 1n;
    this.highWaterMetadataVersion = next;
    return next;
  }

  /**
   * Every epoch that has not landed is discarded: syncs that need it fail, and a failed frozen
   * epoch's allocations return to rollback ownership.
   */
  private discardWorkingEpoch(): void {
    this.rollbacks++;
    this.working.reject(
      new VfsErrnoError(Errno.EIO, "Commit failed; the writes this sync covers rolled back"),
    );
    this.working.retire();
    this.working = openEpoch();
    for (const pbn of this.frozenAllocatedPbns) this.epochAllocatedPbns.add(pbn);
    this.frozenAllocatedPbns = new Set();
  }

  /**
   * After a failed barrier: return to the last durable state, as a failed in-chain commit always
   * did. Stages written into the failed prefix can never commit on this faulted volume.
   */
  private rollbackIfFaulted(): void {
    if (!this.faultRollbackPending) return;
    this.faultRollbackPending = false;
    this.rollbackToCommitted();
    for (const stage of this.activeStages.values()) stage.closed = true;
    this.activeStages.clear();
  }

  private async runCrashRecovery(): Promise<void> {
    this.inRecovery = true;
    try {
      this.ownerEpoch++;
      this.raiseVersionFloors(this.ownerEpoch);
      const res = await sweepRecoveryTrees(this.btree, this.roots, this.ownerEpoch, async (ino) => {
        await reclaimDetachedSubtreeIfDir(this.stageHost(), ino);
      });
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
    const prevUndoNew = this.opUndoNewPbns;
    const prevUndoReplaced = this.opUndoPrevBlocks;
    const undoNew: bigint[] = [];
    const undoReplaced = new Map<bigint, Uint8Array>();
    this.opUndoNewPbns = undoNew;
    this.opUndoPrevBlocks = undoReplaced;
    const outermost = !prevUndoReplaced;
    if (outermost) this.view.beginOp();
    let published = false;
    try {
      const result = await fn();
      mergeNestedUndoLog(prevUndoNew, prevUndoReplaced, undoNew, undoReplaced);
      published = outermost;
      return result;
    } catch (err) {
      this.syncDiskFault();
      this.roots = savedRoots;
      this.nextIno = savedNextIno;
      this.nextIncarnation = savedNextInc;
      this.mutationSeq = savedMutSeq;
      this.restoreAllocator(savedAllocator);
      this.dirty = savedDirty;
      this.openOrphanCount = savedOrphanCount;
      this.persistedStageCount = savedStageCount;
      revertPendingBlockUndo(this.pendingBlocks, this.btree, undoNew, undoReplaced);
      // The outermost op's overlay goes with `endOp`; reads never saw it.
      if (!outermost) this.inodeCache.forgetOpWrites();
      throw err;
    } finally {
      this.opUndoNewPbns = prevUndoNew;
      this.opUndoPrevBlocks = prevUndoReplaced;
      if (outermost) this.view.endOp(published);
    }
  }

  private async runSerializedCommit<T>(fn: () => Promise<T>): Promise<T> {
    const res = this.commitChain.then(fn, fn);
    const settle = () => this.gcSchedule?.collectIfDue();
    this.commitChain = res.then(settle, settle);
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

  /** Only an op rewrites a page in place: one allocated this epoch that no read can reach. */
  private canUpdatePendingNodeInPlace(pbn: bigint): boolean {
    return (
      !this.inCommit &&
      this.opUndoPrevBlocks !== undefined &&
      this.revisions.size === 0 &&
      this.view.canRewrite(pbn) &&
      this.pendingBlocks.has(pbn) &&
      !this.frozenPbns.has(pbn)
    );
  }

  private setPendingBlock(pbn: bigint, bytes: Uint8Array): void {
    const prev = this.pendingBlocks.get(pbn);
    if (prev === undefined) {
      this.opUndoNewPbns?.push(pbn);
    } else if (this.opUndoPrevBlocks && !this.opUndoPrevBlocks.has(pbn)) {
      this.opUndoPrevBlocks.set(pbn, prev);
    }
    this.pendingBlocks.set(pbn, bytes);
  }

  private updatePendingNodeInPlace(
    pbn: bigint,
    bytes: Uint8Array,
    incarnation: bigint,
    crc: number,
  ): PhysicalRef {
    this.view.rewriting(pbn);
    this.setPendingBlock(pbn, bytes);
    return { pbn, incarnation, crc };
  }

  private async allocateBlock(
    bytes: Uint8Array,
    incarnation: bigint,
    precomputedCrc?: number,
  ): Promise<PhysicalRef> {
    if (bytes.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Allocated block must be 4 KiB");
    }
    const pbn = await this.reservePbn(EXTENT_GROUP_METADATA);
    this.epochAllocatedPbns.add(pbn);
    this.view.noteOpPage(pbn);
    const stored = precomputedCrc !== undefined ? bytes : new Uint8Array(bytes);
    this.setPendingBlock(pbn, stored);
    const checksum = precomputedCrc ?? crc32(stored, 0, BLOCK_SIZE - 4);
    return { pbn, incarnation, crc: checksum };
  }

  private async allocateDataBlock(bytes: Uint8Array, owned = false): Promise<PhysicalRef> {
    if (bytes.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Data block must be 4 KiB");
    }
    const pbn = await this.reservePbn(EXTENT_GROUP_DATA);
    this.epochAllocatedPbns.add(pbn);
    const stored = owned ? bytes : new Uint8Array(bytes);
    this.setPendingBlock(pbn, stored);
    const dataCrc = crc32(stored, 0, BLOCK_SIZE);
    return { pbn, incarnation: this.allocIncarnation(), crc: dataCrc };
  }

  /** Stage spill: writes this epoch's blocks early. Frozen blocks belong to the in-flight barrier. */
  private async flushPendingBlocksToDiskOnly(): Promise<void> {
    const pbns = this.unfrozenPendingPbns();
    if (pbns.length === 0) return;
    await this.writeItems(this.sortedPendingItems(pbns));
    for (const pbn of pbns) {
      const bytes = this.pendingBlocks.get(pbn);
      if (bytes) this.cacheDataBlock(pbn, bytes);
      this.pendingBlocks.delete(pbn);
    }
  }

  private unfrozenPendingPbns(): bigint[] {
    if (this.frozenPbns.size === 0) return Array.from(this.pendingBlocks.keys());
    return Array.from(this.pendingBlocks.keys()).filter((pbn) => !this.frozenPbns.has(pbn));
  }

  private sortedPendingItems(pbns: readonly bigint[]): ExtentWriteBatchItem[] {
    return sortedPendingWriteItems(this.pendingBlocks, compareWriteItems, pbns);
  }

  private sortedAllPendingItems(): ExtentWriteBatchItem[] {
    return sortedPendingWriteItems(this.pendingBlocks, compareWriteItems);
  }

  private writeItems(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    return writeDiskItems(this.disk, items, () => this.syncDiskFault());
  }

  /** Check whether an extent ID is recorded in the committed extents B+tree. */
  hasRecordedExtent(extentId: number): Promise<boolean> {
    return this.reads.run(async () => {
      const key = encodeU64Key(KeyTag.EXTENT, BigInt(extentId));
      return (await this.btree.get(this.committed.roots.extents, key)) !== undefined;
    });
  }

  /**
   * Fully awaited commit for callers that must not let mutations interleave with publication (GC,
   * compaction, slot rotation, recovery, durable publication APIs). Runs on the commit chain.
   */
  private async commitInternal(options?: {
    readonly pendingGcFree?: readonly FreeIntervalRecord[];
  }): Promise<void> {
    await this.whenBarrierSettled();
    this.rollbackIfFaulted();
    if (this.publicationFaulted) {
      throw new VfsErrnoError(Errno.EIO, "Publication faulted; reopen required for recovery");
    }
    const barrier = await this.freezeCommit(options);
    try {
      await barrier.epoch.outcome;
    } catch (err) {
      this.rollbackIfFaulted();
      throw err;
    }
  }

  /**
   * On the commit chain: serialize allocator trees and the root, write the blocks the barrier does
   * not carry, and freeze the epoch. A failure here rolls back to the last durable root and leaves
   * the volume writable. The returned barrier runs off the chain.
   */
  private async freezeCommit(options?: {
    readonly pendingGcFree?: readonly FreeIntervalRecord[];
  }): Promise<CommitBarrier> {
    this.inCommit = true;
    let root: DiskfsCommitRoot;
    let carried: readonly ExtentWriteBatchItem[];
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
      root = encodeDiskfsCommitRoot({
        uuid: this.uuid,
        rootPbn,
        rootIncarnation: rootInc,
        activeSlot: this.activeSlot,
        commitSequence: this.commitSequence,
        nextIno: this.nextIno,
        nextIncarnation: this.nextIncarnation,
        mutationSeq: this.mutationSeq,
        ownerEpoch: this.ownerEpoch,
        allocatedBlocks: this.allocator.currentAllocatedBlocks,
        highWaterMark: this.allocator.currentHighWaterMark,
        roots: this.roots,
      });
      this.pendingBlocks.set(rootPbn, root.rootPage);
      carried = await writeDiskfsCommitData(this.disk, this.sortedAllPendingItems(), (items) =>
        this.writeItems(items),
      );
    } catch (err) {
      this.rollbackToCommitted();
      throw err;
    } finally {
      this.inCommit = false;
    }
    for (const pbn of this.pendingBlocks.keys()) this.frozenPbns.add(pbn);
    // Blocks a stage spill already wrote this epoch stop being rollback-owned only when it lands.
    this.frozenAllocatedPbns = this.epochAllocatedPbns;
    this.epochAllocatedPbns = new Set();
    // A GC commit holds the chain through its barrier and snapshots once its frees apply.
    const snapshot: CommittedSnapshot | undefined = options?.pendingGcFree?.length
      ? undefined
      : {
          ...this.captureSnapshot(),
          activeSlot: root.targetSlot,
          commitSequence: root.nextSequence,
        };
    this.dirty = false;
    for (const st of this.activeStages.values()) st.dirtySinceCommit = false;
    const barrier: CommitBarrier = {
      epoch: this.working,
      receipt: {
        kind: "durable",
        volume: this.volumeId,
        commit: root.nextSequence,
        throughMutation: this.mutationSeq,
      },
    };
    this.working = openEpoch();
    this.barrier = barrier;
    barrier.epoch.retire();
    void this.landBarrier(root, carried, barrier, snapshot, options);
    return barrier;
  }

  /** Off the chain: cross the root barrier, then make the frozen prefix the durable state. */
  private async landBarrier(
    root: DiskfsCommitRoot,
    carried: readonly ExtentWriteBatchItem[],
    barrier: CommitBarrier,
    snapshot: CommittedSnapshot | undefined,
    options: { readonly pendingGcFree?: readonly FreeIntervalRecord[] } | undefined,
  ): Promise<void> {
    try {
      await publishDiskfsCommitRootBarrier(this.disk, this.commitSequence, root, carried);
    } catch (err) {
      this.publicationFaulted = true;
      this.faultRollbackPending = true;
      this.barrier = undefined;
      barrier.epoch.reject(err);
      return;
    }
    for (const pbn of this.frozenPbns) {
      const bytes = this.pendingBlocks.get(pbn);
      if (bytes) this.cacheDataBlock(pbn, bytes);
      this.pendingBlocks.delete(pbn);
    }
    this.frozenPbns.clear();
    this.frozenAllocatedPbns = new Set();
    this.activeSlot = root.targetSlot;
    this.commitSequence = root.nextSequence;
    if (snapshot) {
      this.committed = snapshot;
    } else {
      // A GC commit holds the chain through its barrier, so its frees apply with nothing between.
      this.allocator.applyCommittedGcFree(options?.pendingGcFree ?? []);
      this.committed = this.captureSnapshot();
    }
    this.barrier = undefined;
    barrier.epoch.resolve(barrier.receipt);
    this.gcSchedule?.noteLandedCommit();
  }

  private readRawBlock(
    pbn: bigint,
    pinnedPending?: ReadonlyMap<bigint, Uint8Array>,
  ): Promise<Uint8Array> {
    return readDiskRawBlock(this.readHelperHost(), pbn, pinnedPending);
  }

  private readHelperHost(): DiskReadHelperHost {
    return {
      disk: this.disk,
      btree: this.btree,
      pendingBlocks: this.pendingBlocks,
      dataCache: this.dataCache,
      dataCacheLimit: this.dataCacheLimit,
      syncDiskFault: () => this.syncDiskFault(),
    };
  }

  private readRawBlockDirectFromDisk(pbn: bigint): Promise<Uint8Array> {
    return readDiskRawBlockDirect(this.disk, pbn, () => this.syncDiskFault());
  }

  private cacheDataBlock(pbn: bigint, bytes: Uint8Array): void {
    cacheDiskDataBlock(this.readHelperHost(), pbn, bytes);
  }

  private readDataBlock(
    ref: PhysicalRef,
    pinnedPending?: ReadonlyMap<bigint, Uint8Array>,
  ): Promise<Uint8Array> {
    return readDiskDataBlock(this.readHelperHost(), ref, pinnedPending);
  }

  private async putInode(node: DiskInode): Promise<void> {
    this.gcSchedule?.noteDroppedBlocks(this.inodeCache.peek(node.ino), node.blocks);
    this.roots.inodes = await this.btree.put(
      this.roots.inodes,
      encodeU64Key(KeyTag.INODE, node.ino),
      encodeInode(node),
    );
    this.inodeCache.remember(node);
  }

  /** The op's own copy of an inode, from the working tree. */
  private async requireInode(ino: InodeId): Promise<DiskInode> {
    const node = await this.inodeCache.loadWorking(this.btree, this.roots.inodes, ino);
    if (!node) throw new VfsErrnoError(Errno.ENOENT, "Inode does not exist");
    return { ...node };
  }

  private async requireDirectory(ino: InodeId): Promise<DiskInode> {
    const node = await this.requireInode(ino);
    if (node.kind !== "directory") throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
    return node;
  }

  private assertFullEntryVersion(
    parentIno: InodeId,
    existingRaw: Uint8Array | undefined,
    expected: EntryVersion,
  ): Promise<void> {
    return assertDiskFullEntryVersion(
      parentIno,
      existingRaw,
      expected,
      (ino) => this.requireInode(ino),
      (node) => this.toRecord(node),
      (parent, seq) => this.formatEntryVersion(parent, seq),
    );
  }

  private dirEntryHost(): DiskDirEntryHost {
    return {
      btree: this.btree,
      roots: this.roots,
      rootInode: this.rootInode,
      ownerEpoch: this.ownerEpoch,
      openRefs: this.openRefs,
      allocIncarnation: () => this.allocIncarnation(),
      nextMetadataVersion: (prev) => this.nextMetadataVersion(prev),
      putInode: (node) => this.putInode(node),
      requireInode: (ino) => this.requireInode(ino),
      hasActiveRevision: (ino) => this.hasActiveRevision(ino),
      stageHost: () => this.stageHost(),
      recordOpenOrphan: (ino) => {
        this.openOrphanCount++;
        this.scheduleOrphanReclaim(ino);
      },
      noteUnlinked: (child, parent) => {
        if (child.kind === "directory" && this.openRefs.has(child.ino)) {
          this.removedDirParents.set(child.ino, parent);
        }
      },
    };
  }

  /** Directory entry edits shared by mutations and stage commits, each on the current roots. */
  private dirEntryOps() {
    return createDiskDirEntryOps(() => this.dirEntryHost());
  }

  private async reclaimOpenOrphanIfDead(ino: InodeId): Promise<void> {
    if (!(await reclaimDiskOpenOrphanIfDead(this.btree, this.roots, () => this.stageHost(), ino)))
      return;
    if (this.openOrphanCount > 0) this.openOrphanCount--;
    this.dirty = true;
  }

  private async deleteInodeAndBlocks(ino: InodeId): Promise<void> {
    this.gcSchedule?.noteDroppedBlocks(this.inodeCache.peek(ino), 0n);
    await deleteDiskInodeAndBlocks(this.btree, this.roots, ino);
    this.inodeCache.delete(ino);
  }

  private formatFileIdentity(node: DiskInode): string {
    return `${this.versionPrefix}:${node.ino.toString(16)}:${node.generation.toString(16)}`;
  }

  private formatContentVersion(seq: bigint): string {
    return `${this.versionPrefix}:c:${seq.toString(16)}`;
  }

  private formatMetadataVersion(seq: bigint): string {
    return `${this.versionPrefix}:m:${seq.toString(16)}`;
  }

  private formatEntryVersion(parent: InodeId, seq: bigint): string {
    return `${this.versionPrefix}:e:${parent.toString(16)}:${seq.toString(16)}`;
  }

  private toRecord(node: DiskInode): InodeRecord {
    return diskInodeToRecord(this.versionPrefix, this.devId, node) as InodeRecord;
  }
}
