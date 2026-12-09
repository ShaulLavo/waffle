import { BLOCK_SIZE, type CommitReceipt, StorageBackend } from "../types.js";
import { crc32 } from "./crc32.js";
import type { ExtentDisk, ExtentWriteBatchItem } from "./disk.js";
import {
  EXTENT_SIZE,
  FORMAT_MAJOR_V1,
  LifecycleState,
  SUPERBLOCK_HEADER_LENGTH,
  SUPPORTED_COMPAT_FEATURES,
  SUPPORTED_INCOMPAT_FEATURES,
  SUPPORTED_RO_COMPAT_FEATURES,
  encodeSuperblockSlot,
} from "./format.js";
import { cloneRoots, encodeRootRecord, type DiskfsRoots } from "./root-record.js";

/** IndexedDB carries at most this many pending blocks inside the root publication transaction. */
const INDEXEDDB_ATOMIC_PUBLISH_LIMIT = 256;

export interface DiskfsCommitRootInput {
  readonly uuid: Uint8Array;
  readonly rootPbn: bigint;
  readonly rootIncarnation: bigint;
  readonly activeSlot: 0 | 1;
  readonly commitSequence: bigint;
  readonly nextIno: bigint;
  readonly nextIncarnation: bigint;
  readonly mutationSeq: bigint;
  readonly ownerEpoch: bigint;
  readonly allocatedBlocks: bigint;
  readonly highWaterMark: bigint;
  readonly roots: DiskfsRoots;
}

export interface DiskfsCommitRoot {
  /** Encoded RootRecord page destined for `rootPbn`. */
  readonly rootPage: Uint8Array;
  /** Encoded superblock slot naming the new RootRecord. */
  readonly slotBytes: Uint8Array;
  readonly targetSlot: 0 | 1;
  readonly nextSequence: bigint;
}

/** Encode the next RootRecord and the superblock slot that publishes it into the inactive slot. */
export function encodeDiskfsCommitRoot(input: DiskfsCommitRootInput): DiskfsCommitRoot {
  const rootPage = new Uint8Array(
    encodeRootRecord({
      version: FORMAT_MAJOR_V1,
      incarnation: input.rootIncarnation,
      nextIno: input.nextIno,
      nextIncarnation: input.nextIncarnation,
      mutationSeq: input.mutationSeq,
      ownerEpoch: input.ownerEpoch,
      allocatedBlocks: input.allocatedBlocks,
      highWaterMark: input.highWaterMark,
      roots: cloneRoots(input.roots),
    }),
  );
  const nextSequence = input.commitSequence + 1n;
  const slotBytes = encodeSuperblockSlot({
    majorVersion: FORMAT_MAJOR_V1,
    headerLength: SUPERBLOCK_HEADER_LENGTH,
    uuid: input.uuid,
    commitSequence: nextSequence,
    rootRef: {
      pbn: input.rootPbn,
      incarnation: input.rootIncarnation,
      crc: crc32(rootPage, 0, BLOCK_SIZE - 4),
    },
    blockSize: BLOCK_SIZE,
    extentSize: EXTENT_SIZE,
    compatFeatures: SUPPORTED_COMPAT_FEATURES,
    highWaterMark: input.highWaterMark,
    roCompatFeatures: SUPPORTED_RO_COMPAT_FEATURES,
    incompatFeatures: SUPPORTED_INCOMPAT_FEATURES,
    lifecycle: LifecycleState.ACTIVE,
  });
  return {
    rootPage,
    slotBytes,
    targetSlot: input.activeSlot === 0 ? 1 : 0,
    nextSequence,
  };
}

/**
 * The half of a root publication that runs before the barrier: writes the epoch's blocks unless
 * the barrier carries them. Small IndexedDB epochs publish blocks and root in one transaction, so
 * they are returned for the barrier; every other epoch is written here and returns nothing. A
 * failure here leaves the previous root intact.
 */
export async function writeDiskfsCommitData(
  disk: ExtentDisk,
  pendingItems: readonly ExtentWriteBatchItem[],
  writeItems: (items: readonly ExtentWriteBatchItem[]) => Promise<void>,
): Promise<readonly ExtentWriteBatchItem[]> {
  if (
    disk.backend === StorageBackend.INDEXEDDB &&
    pendingItems.length <= INDEXEDDB_ATOMIC_PUBLISH_LIMIT
  ) {
    return pendingItems;
  }
  await writeItems(pendingItems);
  return [];
}

/**
 * The root barrier. Once called, the disk may observe the new root, so any failure must fault the
 * volume until it is reopened and recovered.
 */
export function publishDiskfsCommitRootBarrier(
  disk: ExtentDisk,
  commitSequence: bigint,
  root: DiskfsCommitRoot,
  carried: readonly ExtentWriteBatchItem[],
): Promise<void> {
  if (carried.length > 0) {
    return disk.publishRoot(commitSequence, root.targetSlot, root.slotBytes, carried);
  }
  return disk.publishRoot(commitSequence, root.targetSlot, root.slotBytes);
}

/**
 * One working epoch: the mutations applied between two freezes. Its outcome settles once, with the
 * receipt of the root that contains it, or with an error when it rolls back or its barrier fails.
 */
export interface Epoch {
  readonly outcome: Promise<CommitReceipt>;
  readonly resolve: (receipt: CommitReceipt) => void;
  readonly reject: (error: unknown) => void;
  /** Resolves when the epoch stops being the working epoch: frozen or discarded. */
  readonly retired: Promise<void>;
  readonly retire: () => void;
}

export function openEpoch(): Epoch {
  let resolve!: (receipt: CommitReceipt) => void;
  let reject!: (error: unknown) => void;
  let retire!: () => void;
  const outcome = new Promise<CommitReceipt>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const retired = new Promise<void>((res) => {
    retire = res;
  });
  // A rolled-back epoch nobody synced is not an unhandled failure.
  outcome.catch(() => undefined);
  return { outcome, resolve, reject, retired, retire };
}

/** A frozen epoch whose root barrier is in flight. Mutations keep running while it waits. */
export interface CommitBarrier {
  readonly epoch: Epoch;
  readonly receipt: CommitReceipt;
}
