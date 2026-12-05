import { Errno, VfsErrnoError } from "../errno.js";
import { BLOCK_SIZE } from "../types.js";
import { readVolumeHeadInOrder } from "./volume-head.js";
import {
  BLOCKS_PER_EXTENT,
  CorruptDiskError,
  decodeSuperblockSlot,
  type BlockAddress,
} from "./format.js";

export interface ExtentWriteBatchItem {
  readonly address: BlockAddress;
  readonly bytes: Uint8Array;
}

/**
 * Picks the root block from the two superblock slot images; undefined reads no root.
 * `unsupportedFormat` is the snapshot's `VolumeHead.unsupportedFormat`.
 */
export type SelectVolumeRoot = (
  slot0: Uint8Array,
  slot1: Uint8Array,
  unsupportedFormat: string | undefined,
) => BlockAddress | undefined;

/** Both superblock slots and the root block they select, as one consistent snapshot. */
export interface VolumeHead {
  readonly slot0: Uint8Array;
  readonly slot1: Uint8Array;
  /** Present exactly when the selector returned an address. */
  readonly root?: Uint8Array;
  /**
   * Why the backend's own storage format, read in the same snapshot, is newer than this build;
   * absent when it is supported. Diskfs reports it only after the superblock and root pass every
   * check a version 1 reader can make, so damage is never reported as a newer format.
   */
  readonly unsupportedFormat?: string;
}

/**
 * `claimOwnership` found the backend's own format changed since diskfs last read the volume head,
 * so the volume it would claim was never validated. Diskfs validates and claims again once.
 */
export class VolumeChangedError extends VfsErrnoError {
  constructor(message: string) {
    super(Errno.ESTALE, message);
  }
}

/**
 * Canonical physical disk adapter boundary shared by OPFS, IndexedDB, and fault-injection
 * test disks (Spec Section 6.1).
 */
export interface ExtentDisk {
  readonly backend: "opfs" | "indexeddb" | "memory";
  readonly readOnly: boolean;
  /** True when the underlying backend experienced a fatal flush/barrier fault requiring reopen. */
  readonly faulted?: boolean;
  /**
   * Fence out every earlier owner before this one writes. Diskfs calls it once the superblock and
   * root record validate, so those refusals change nothing, then reloads the volume under the
   * fence; allocator setup and crash recovery run after it, so their refusals follow the fence.
   * A backend whose open already excludes every other writer makes it a no-op. It rejects with
   * `VolumeChangedError`, storing nothing, when the backend's own format changed since the last
   * `readVolumeHead`.
   */
  claimOwnership(): Promise<void>;
  /**
   * Read both superblock slots and the root block `selectRoot` picks from them as one
   * snapshot, so a commit by an earlier owner can never land between the reads. `selectRoot`
   * runs synchronously; what it throws rejects the read. A missing root block is CORRUPT_DISK.
   */
  readVolumeHead(selectRoot: SelectVolumeRoot): Promise<VolumeHead>;
  provisionExtent(extent: number): Promise<void>;
  read(address: BlockAddress, into: Uint8Array): Promise<void>;
  readBatch?(addresses: readonly BlockAddress[]): Promise<readonly Uint8Array[]>;
  readAhead?(
    address: BlockAddress,
    maxBlocks: number,
  ): Promise<readonly { readonly block: number; readonly bytes: Uint8Array }[]>;
  write(address: BlockAddress, bytes: Uint8Array): Promise<void>;
  writeBatch?(items: readonly ExtentWriteBatchItem[]): Promise<void>;
  /** Zeros only for a slot never written; a damaged slot reads as invalid non-zero bytes. */
  readMeta(slot: 0 | 1, into: Uint8Array): Promise<void>;
  publishRoot(
    expectedSequence: bigint,
    slot: 0 | 1,
    bytes: Uint8Array,
    finalBatch?: readonly ExtentWriteBatchItem[],
  ): Promise<void>;
  truncateExtent(extent: number, blockCount: number): Promise<void>;
  reclaimExtent(extent: number): Promise<void>;
  close(): Promise<void>;
}

export interface DiskFaultConfig {
  failProvisionExtent?: number;
  failWriteCount?: number;
  shortWriteNext?: boolean;
  failDataFlush?: boolean;
  failMetaWrite?: boolean;
  tearMetaSlotNext?: boolean;
  failMetaFlush?: boolean;
  dropExtentAfterPublish?: number;
  quotaExceededBlocks?: number;
  failReclaimExtent?: number;
}

/**
 * Deterministic in-memory ExtentDisk with separate durable vs unflushed state and
 * programmable crash/fault injection for the Section 15 recovery oracle.
 */
export class FaultingMemoryDisk implements ExtentDisk {
  readonly backend = "memory" as const;
  readonly readOnly: boolean;
  private readonly durableExtents = new Map<number, Map<number, Uint8Array>>();
  private readonly pendingExtents = new Map<number, Map<number, Uint8Array>>();
  private readonly provisionedDurable = new Set<number>();
  private readonly provisionedPending = new Set<number>();
  private readonly durableMeta: [Uint8Array, Uint8Array] = [
    new Uint8Array(BLOCK_SIZE),
    new Uint8Array(BLOCK_SIZE),
  ];
  private readonly pendingMeta: [Uint8Array | null, Uint8Array | null] = [null, null];
  private writeCounter = 0;
  private closed = false;
  readonly faults: DiskFaultConfig = {};

  // Observability counters for cold-paging and I/O amplification assertions
  readCount = 0;
  writeCount = 0;
  flushCount = 0;
  publishCount = 0;

  constructor(options: { readonly readOnly?: boolean } = {}) {
    this.readOnly = Boolean(options.readOnly);
  }

  private assertWritable(): void {
    if (this.closed) throw new VfsErrnoError(Errno.EIO, "Disk is closed");
    if (this.readOnly) throw new VfsErrnoError(Errno.EROFS, "Disk is mounted read-only");
  }

  async provisionExtent(extent: number): Promise<void> {
    this.assertWritable();
    if (this.faults.failProvisionExtent === extent) {
      this.faults.failProvisionExtent = undefined;
      throw new VfsErrnoError(Errno.EIO, `Injected extent provision failure for e${extent}`);
    }
    this.provisionedPending.add(extent);
    if (!this.pendingExtents.has(extent)) {
      this.pendingExtents.set(extent, new Map());
    }
    // Spec §6.2: provisioning flushes and verifies creation before publication.
    this.provisionedDurable.add(extent);
    if (!this.durableExtents.has(extent)) {
      this.durableExtents.set(extent, new Map());
    }
  }

  async read(address: BlockAddress, into: Uint8Array): Promise<void> {
    if (this.closed) throw new VfsErrnoError(Errno.EIO, "Disk is closed");
    if (into.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Read buffer must be exactly one 4 KiB block");
    }
    if (address.block < 0 || address.block >= BLOCKS_PER_EXTENT) {
      throw new VfsErrnoError(Errno.EINVAL, "Block index out of range");
    }
    this.readCount++;
    const pending = this.pendingExtents.get(address.extent)?.get(address.block);
    if (pending) {
      into.set(pending, 0);
      return;
    }
    const durable = this.durableExtents.get(address.extent)?.get(address.block);
    if (!durable) {
      throw new CorruptDiskError(
        "CORRUPT_DISK",
        `Missing physical block e${address.extent}:${address.block}`,
      );
    }
    into.set(durable, 0);
  }

  async write(address: BlockAddress, bytes: Uint8Array): Promise<void> {
    this.assertWritable();
    if (bytes.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Write buffer must be exactly one 4 KiB block");
    }
    if (
      this.faults.quotaExceededBlocks !== undefined &&
      this.totalStoredBlocks() >= this.faults.quotaExceededBlocks
    ) {
      throw new VfsErrnoError(Errno.ENOSPC, "Injected quota exhaustion");
    }
    this.writeCounter++;
    if (this.faults.failWriteCount === this.writeCounter) {
      this.faults.failWriteCount = undefined;
      throw new VfsErrnoError(Errno.EIO, `Injected block write failure #${this.writeCounter}`);
    }
    if (this.faults.shortWriteNext) {
      this.faults.shortWriteNext = false;
      throw new VfsErrnoError(Errno.EIO, "Injected short block write");
    }
    if (
      !this.provisionedDurable.has(address.extent) &&
      !this.provisionedPending.has(address.extent)
    ) {
      throw new VfsErrnoError(Errno.ENOENT, `Extent e${address.extent} not provisioned`);
    }
    let map = this.pendingExtents.get(address.extent);
    if (!map) {
      map = new Map();
      this.pendingExtents.set(address.extent, map);
    }
    map.set(address.block, new Uint8Array(bytes));
    this.writeCount++;
  }

  async writeBatch(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    for (const item of items) {
      await this.write(item.address, item.bytes);
    }
  }

  /** Memory holds no durable state another owner could share, so there is nothing to fence. */
  async claimOwnership(): Promise<void> {}

  readVolumeHead(selectRoot: SelectVolumeRoot): Promise<VolumeHead> {
    return readVolumeHeadInOrder(this, selectRoot);
  }

  async readMeta(slot: 0 | 1, into: Uint8Array): Promise<void> {
    if (this.closed) throw new VfsErrnoError(Errno.EIO, "Disk is closed");
    if (into.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Meta buffer must be 4 KiB");
    }
    const source = this.pendingMeta[slot] ?? this.durableMeta[slot];
    into.set(source, 0);
  }

  async publishRoot(
    expectedSequence: bigint,
    slot: 0 | 1,
    bytes: Uint8Array,
    finalBatch?: readonly ExtentWriteBatchItem[],
  ): Promise<void> {
    this.assertWritable();
    if (bytes.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Superblock slot must be 4 KiB");
    }
    if (finalBatch) await this.writeBatch(finalBatch);

    // Verify expected predecessor sequence against durable slots (CAS)
    const curMax = this.currentMaxDurableSequence();
    if (curMax !== expectedSequence) {
      throw new VfsErrnoError(
        Errno.ESTALE,
        `Root CAS mismatch: expected ${expectedSequence}, durable ${curMax}`,
      );
    }

    // Step 1: Data flush barrier
    if (this.faults.failDataFlush) {
      this.faults.failDataFlush = false;
      throw new VfsErrnoError(Errno.EIO, "Injected extent data flush failure");
    }
    this.flushPendingExtents();
    this.flushCount++;

    // Step 2: Meta slot write (with optional torn-slot injection)
    if (this.faults.failMetaWrite) {
      this.faults.failMetaWrite = false;
      throw new VfsErrnoError(Errno.EIO, "Injected meta slot write failure");
    }
    const writtenSlot = new Uint8Array(bytes);
    if (this.faults.tearMetaSlotNext) {
      this.faults.tearMetaSlotNext = false;
      // Corrupt half of the slot to simulate a torn write before meta flush
      writtenSlot.fill(0xaa, 1024, 3072);
      this.durableMeta[slot] = writtenSlot;
      throw new VfsErrnoError(Errno.EIO, "Injected torn meta slot write");
    }
    this.pendingMeta[slot] = writtenSlot;

    // Step 3: Meta flush barrier
    if (this.faults.failMetaFlush) {
      this.faults.failMetaFlush = false;
      throw new VfsErrnoError(Errno.EIO, "Injected meta flush failure");
    }
    this.durableMeta[slot] = new Uint8Array(writtenSlot);
    this.pendingMeta[slot] = null;
    this.publishCount++;

    // Optional browser-qualification failure simulation: newly referenced extent disappears!
    if (this.faults.dropExtentAfterPublish !== undefined) {
      const dropId = this.faults.dropExtentAfterPublish;
      this.faults.dropExtentAfterPublish = undefined;
      this.durableExtents.delete(dropId);
      this.provisionedDurable.delete(dropId);
    }
  }

  async truncateExtent(extent: number, blockCount: number): Promise<void> {
    this.assertWritable();
    const map = this.durableExtents.get(extent);
    if (map) {
      for (const blk of Array.from(map.keys())) {
        if (blk >= blockCount) map.delete(blk);
      }
    }
    const pmap = this.pendingExtents.get(extent);
    if (pmap) {
      for (const blk of Array.from(pmap.keys())) {
        if (blk >= blockCount) pmap.delete(blk);
      }
    }
  }

  async reclaimExtent(extent: number): Promise<void> {
    this.assertWritable();
    if (this.faults.failReclaimExtent === extent) {
      this.faults.failReclaimExtent = undefined;
      throw new VfsErrnoError(Errno.EIO, `Injected reclaim failure for e${extent}`);
    }
    this.durableExtents.delete(extent);
    this.pendingExtents.delete(extent);
    this.provisionedDurable.delete(extent);
    this.provisionedPending.delete(extent);
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  /** Corrupt a durable block in place to verify CRC-32 / incarnation corruption detection. */
  corruptDurableBlock(address: BlockAddress, byteOffset = 0): void {
    const blk = this.durableExtents.get(address.extent)?.get(address.block);
    if (!blk) throw new Error(`No durable block at e${address.extent}:${address.block}`);
    blk[byteOffset] = (blk[byteOffset]! ^ 0xff) & 0xff;
  }

  /** Corrupt a durable meta slot in place. */
  corruptDurableMeta(slot: 0 | 1, byteOffset = 100): void {
    this.durableMeta[slot][byteOffset] = (this.durableMeta[slot][byteOffset]! ^ 0xff) & 0xff;
  }

  /** Replace a durable meta slot directly for feature-mask / lifecycle fault tests. */
  overwriteDurableMeta(slot: 0 | 1, bytes: Uint8Array): void {
    this.durableMeta[slot] = new Uint8Array(bytes);
  }

  /** Replace a durable block directly for root-record fault tests. */
  overwriteDurableBlock(address: BlockAddress, bytes: Uint8Array): void {
    const blocks = this.durableExtents.get(address.extent);
    if (!blocks?.has(address.block)) {
      throw new Error(`No durable block at e${address.extent}:${address.block}`);
    }
    blocks.set(address.block, new Uint8Array(bytes));
  }

  /** Drop all unflushed writes and return a fresh reopenable view over the durable disk image. */
  cloneAfterCrash(options: { readonly readOnly?: boolean } = {}): FaultingMemoryDisk {
    const next = new FaultingMemoryDisk(options);
    for (const extId of this.provisionedDurable) {
      next.provisionedDurable.add(extId);
    }
    for (const [extId, blocks] of this.durableExtents) {
      const copy = new Map<number, Uint8Array>();
      for (const [blk, bytes] of blocks) {
        copy.set(blk, new Uint8Array(bytes));
      }
      next.durableExtents.set(extId, copy);
    }
    next.durableMeta[0] = new Uint8Array(this.durableMeta[0]);
    next.durableMeta[1] = new Uint8Array(this.durableMeta[1]);
    return next;
  }

  /** List all durable extent IDs currently present on disk. */
  listDurableExtentIds(): number[] {
    return Array.from(this.provisionedDurable).sort((a, b) => a - b);
  }

  /** Count durable 4 KiB blocks stored inside one extent. */
  durableBlockCountInExtent(extent: number): number {
    return this.durableExtents.get(extent)?.size ?? 0;
  }

  /** Count total durable blocks stored across all extents. */
  totalStoredBlocks(): number {
    let total = 0;
    for (const map of this.durableExtents.values()) total += map.size;
    for (const map of this.pendingExtents.values()) total += map.size;
    return total;
  }

  private flushPendingExtents(): void {
    for (const extId of this.provisionedPending) {
      this.provisionedDurable.add(extId);
    }
    for (const [extId, blocks] of this.pendingExtents) {
      let dest = this.durableExtents.get(extId);
      if (!dest) {
        dest = new Map();
        this.durableExtents.set(extId, dest);
      }
      for (const [blk, bytes] of blocks) {
        dest.set(blk, new Uint8Array(bytes));
      }
    }
    this.pendingExtents.clear();
  }

  private currentMaxDurableSequence(): bigint {
    const s0 = decodeSuperblockSlot(this.durableMeta[0]);
    const s1 = decodeSuperblockSlot(this.durableMeta[1]);
    if (s0 && s1)
      return s0.commitSequence >= s1.commitSequence ? s0.commitSequence : s1.commitSequence;
    if (s0) return s0.commitSequence;
    if (s1) return s1.commitSequence;
    return 0n;
  }
}
