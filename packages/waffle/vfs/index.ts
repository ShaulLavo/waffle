export { Errno, VfsErrnoError, isVfsErrnoError, type ErrnoCode } from "./errno.js";
export {
  BLOCK_SIZE,
  DEFAULT_READ_FILE_MAX_BYTES,
  DEFAULT_TMPFS_MAX_BYTES,
  MAX_DIR_PAGE_ENTRIES,
  MAX_FILE_SIZE,
  MAX_READ_FILE_MAX_BYTES,
  NAME_MAX,
  PATH_MAX,
  ROOT_CALLER,
  SYMLOOP_MAX,
  type AppliedMutation,
  type BytePath,
  type CallerContext,
  type CapturedImageLease,
  type CommitReceipt,
  type ContentRoot,
  type DirectoryCursor,
  type DirectoryEntry,
  type DirectoryPage,
  type EntryVersion,
  type FileIdentity,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type InodeStat,
  type LockConflict,
  type LockRequest,
  type LookupResult,
  type MountFlags,
  type MountId,
  type MountInfo,
  type MountType,
  type NodeKind,
  type OpenOptions,
  type ParentLink,
  type PathStat,
  type PreparedMutation,
  type ReadlinkResult,
  type RootOptions,
  type SyncResult,
  type VolumeId,
  type WatchBatch,
  type WatchChange,
} from "./types.js";
export { bytesEqual, compareBytes, encodeBytePath, parseBytePath } from "./bytes.js";
export { S_ISGID, S_ISUID, S_ISVTX } from "./permissions.js";
export { VfsLockManager, type LockManagerOptions } from "./locks.js";
export { TmpfsBudget, TmpfsDriver, type TmpfsDriverOptions } from "./tmpfs.js";
export { ProcfsDriver, type ProcfsHooks, type ProcfsProcessSnapshot } from "./procfs.js";
export {
  DevfsDriver,
  type DevfsHooks,
  type DevfsPtsDescriptor,
  type DevfsPtyHandle,
} from "./devfs.js";
export { VfsWatchManager } from "./watch.js";
export { type VfsOpenFile, type VfsRevisionReader } from "./ofd.js";
export { type VfsRootedFilesystem } from "./rooted.js";
export { VfsEngine, type MountDriverOptions, type VfsEngineOptions } from "./engine.js";
export {
  WpkgGenerationManager,
  computeStoreObjectId,
  prepareOfflineReadyReceipt,
  verifyOfflineReady,
  type ActivatedGeneration,
  type ClosureVerificationResult,
  type GenerationGcResult,
  type GenerationManifest,
  type GenerationManifestFile,
  type OfflineAssetDescriptor,
  type OfflineAssetStore,
  type OfflineReadyReceipt,
  type OfflineVerificationResult,
  type PackageFileSpec,
  type PackageGenerationSpec,
  type PackageSymlinkSpec,
  type PrepareOfflineReceiptOptions,
  type PreparedGeneration,
  type WpkgGenerationManagerOptions,
} from "./packages/index.js";
