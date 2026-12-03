import { BLOCK_SIZE } from "../types.js";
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
 * Write pending blocks and publish the root. Small IndexedDB epochs publish blocks and root in one
 * transaction; every other epoch writes blocks first, then crosses the root barrier. A failure
 * after the barrier is entered calls `onBarrierFault` before rethrowing, because the disk may have
 * observed the new root and the volume must be reopened for recovery.
 */
export async function publishDiskfsCommitRoot(
  disk: ExtentDisk,
  commitSequence: bigint,
  root: DiskfsCommitRoot,
  pendingItems: readonly ExtentWriteBatchItem[],
  writeItems: (items: readonly ExtentWriteBatchItem[]) => Promise<void>,
  onBarrierFault: () => void,
): Promise<void> {
  let enteredBarrier = false;
  try {
    if (disk.backend === "indexeddb" && pendingItems.length <= INDEXEDDB_ATOMIC_PUBLISH_LIMIT) {
      enteredBarrier = true;
      await disk.publishRoot(commitSequence, root.targetSlot, root.slotBytes, pendingItems);
      return;
    }
    await writeItems(pendingItems);
    enteredBarrier = true;
    await disk.publishRoot(commitSequence, root.targetSlot, root.slotBytes);
  } catch (err) {
    if (enteredBarrier) onBarrierFault();
    throw err;
  }
}
