import { MAX_TREE_HEIGHT } from "./btree.js";

const SMALL_VOLUME_TREE_DEPTH = 8n;
const SMALL_VOLUME_BLOCK_THRESHOLD = 4096n;

export interface DiskfsBlockBudgetInput {
  readonly maxBlocks: bigint;
  readonly inRecovery: boolean;
  readonly inCommit: boolean;
  readonly freeBlockCount: bigint;
  /** Persisted FileStages plus open orphans that crash recovery may need to clean up. */
  readonly recoveryItems: number;
}

/**
 * Worst-case single-tree CoW path depth derived from the volume's immutable maxBlocks ceiling
 * and MAX_TREE_HEIGHT (constant for the volume lifetime — never shifts mid-operation!).
 */
function treeOpDepth(maxBlocks: bigint): bigint {
  return maxBlocks > SMALL_VOLUME_BLOCK_THRESHOLD
    ? BigInt(MAX_TREE_HEIGHT)
    : SMALL_VOLUME_TREE_DEPTH;
}

/** Blocks reserved for commitInternal() (RootRecord + allocator tree metadata updates). */
function commitMetadataReserveBlocks(input: DiskfsBlockBudgetInput): bigint {
  if (input.inRecovery || input.inCommit) return 0n;
  return input.freeBlockCount > 0n ? 4n : 2n;
}

/**
 * Allocation ceiling for ordinary mutations. Recovery headroom is derived from worst-case CoW
 * cleanup tree operations:
 * - Base: 3 * treeOpDepth (RootRecord + extents tree updates + recovery commit slack)
 * - Per pending stage/orphan: 4 * treeOpDepth (fileBlocks prefix delete left+right <= 2*H + inodes <= H + stages/orphans <= H)
 * Plus commitMetadataReserveBlocks() during ordinary mutations so sync() is never starved!
 */
export function diskfsEffectiveBlockLimit(input: DiskfsBlockBudgetInput): bigint {
  if (input.inRecovery) return input.maxBlocks;
  const depth = treeOpDepth(input.maxBlocks);
  const recoveryReserve = 3n * depth + BigInt(input.recoveryItems) * 4n * depth;
  const totalReserve = recoveryReserve + commitMetadataReserveBlocks(input);
  return input.maxBlocks > totalReserve ? input.maxBlocks - totalReserve : 0n;
}
