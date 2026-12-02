export { crc32 } from "./crc32.js";
export {
  BLOCKS_PER_EXTENT,
  CorruptDiskError,
  EXTENT_SIZE,
  FORMAT_MAJOR_V1,
  LifecycleState,
  MAX_COMMIT_SEQUENCE,
  MAX_EXTENT_ID,
  NULL_PBN,
  NULL_PHYSICAL_REF,
  SUPERBLOCK_HEADER_LENGTH,
  SUPERBLOCK_MAGIC,
  SUPPORTED_COMPAT_FEATURES,
  SUPPORTED_INCOMPAT_FEATURES,
  SUPPORTED_RO_COMPAT_FEATURES,
  decodeSuperblockSlot,
  encodeSuperblockSlot,
  packPbn,
  selectSuperblock,
  unpackPbn,
  type BlockAddress,
  type LifecycleCode,
  type PhysicalRef,
  type SelectedSuperblock,
  type SuperblockEnvelope,
} from "./format.js";
export {
  FaultingMemoryDisk,
  type DiskFaultConfig,
  type ExtentDisk,
  type ExtentWriteBatchItem,
} from "./disk.js";
export {
  CowBTree,
  decodeBTreePage,
  encodeBTreePage,
  type BTreeEntry,
  type BTreeStorage,
} from "./btree.js";
export { IndexedDbExtentDisk, type IdbDiskOpenOptions } from "./idb-disk.js";
export {
  DEFAULT_RUNTIME_OPFS_HANDLES,
  MAX_RUNTIME_OPFS_HANDLES,
  OpfsExtentDisk,
  OpfsHandleBudget,
  configureRuntimeOpfsHandleBudget,
  type OpfsExtentDiskOptions,
} from "./opfs-disk.js";
export {
  OpfsIoWorkerEngine,
  attachOpfsIoWorkerPort,
  type OpfsIoRequest,
  type OpfsIoResponse,
} from "./opfs-io-worker.js";
export {
  DiskfsAllocator,
  type AllocateBlockOptions,
  type AllocatorSnapshot,
  type GcUniverseSnapshot,
} from "./allocator.js";
export {
  EXTENT_GROUP_DATA,
  EXTENT_GROUP_METADATA,
  EXTENT_STATE_ACTIVE,
  EXTENT_STATE_RECLAIMING,
  type ExtentLocalityGroup,
  type ExtentStateRecord,
  type FreeIntervalRecord,
  type ReceiptRecord,
} from "./codec.js";
export {
  compactSparseExtents,
  type CompactionOptions,
  type CompactionResult,
} from "./compaction.js";
export {
  PagedMarkSet,
  resumeReclaimingExtents,
  runBoundedTracingGc,
  type GcMetrics,
  type GcOptions,
} from "./gc.js";
export { DiskfsDriver, type DiskfsOpenOptions, type FileStageHandle } from "./engine.js";
