export {
  FilesystemClient,
  FilesystemCompletion,
  type FilesystemClientOptions,
  resolveWriteFileMode,
  type WriteFileOptions,
  type WriteFileMode,
} from "./client.js";
export { FilesystemService, installFilesystemWorker } from "./service.js";
export { FilesystemTransportError, FILESYSTEM_REQUEST_LIMITS } from "./request-memory.js";
export { MemoryBackend, type FilesystemBackend } from "./backend.js";
export {
  createFilesystemConnection,
  createFilesystemIdentity,
  createProcessFilesystemIdentity,
  releaseFilesystemReservation,
  reserveIdentityCapability,
  connectFilesystemIdentity,
  revokeFilesystemService,
  revokeFilesystem,
  reapFilesystem,
  waitForFilesystemQuiescence,
  type FilesystemIdentity,
  type FilesystemReservation,
  type FilesystemConnection,
  FilesystemError,
} from "./protocol.js";

export {
  DEFAULT_SHARED_MAX_BYTES,
  SHARED_SEGMENT_BYTES,
  MissingSegmentError,
  MissingDataError,
  SharedFilesystemState,
  sharedRevoked,
  type SharedFileInfo,
} from "./shared.js";

export { PersistentBackend } from "./storage/persistent.js";
export {
  IndexedDBStorage,
  IndexedDBStorageBusyError,
  IndexedDBStorageMissingError,
  type IndexedDBStorageOptions,
} from "./storage/indexeddb.js";
export { OpfsStorage, type OpfsStorageOptions } from "./storage/opfs.js";
export type {
  StorageBackend,
  PersistedIndex,
  PersistedNode,
  PersistenceBatch,
} from "./storage/storage.js";

export { getVfsDescriptor, VfsError } from "./storage/vfs.js";
export type {
  VfsMode,
  VfsDescriptor,
  VfsSelection,
  VfsWhenBusy,
  VfsErrorCode,
} from "./storage/vfs.js";

export * from "./workspace/workspace.js";

export {
  createWorkspaceSearch,
  WORKSPACE_SEARCH_LIMITS,
  type SearchQuery,
  type SearchHit,
  type IndexStamp,
  type SearchTerminal,
  type SearchPage,
  type IndexValidation,
  type SearchCursor,
  type WorkspaceSearch,
  type SearchLimits,
} from "./workspace/workspace-search.js";

export {
  exportWorkspaceArchive,
  WorkspaceExportError,
  WORKSPACE_EXPORT_LIMITS,
  type WorkspaceExportOptions,
  type ExportRefusal,
} from "./workspace/workspace-export.js";
export { WorkspaceArchiveError } from "./workspace/workspace-archive.js";

export {
  FilesystemWatch,
  type WatchOptions,
  type WatchEvent,
  type WatchBatch,
} from "./watch/watch.js";
export {
  LOCK_SH,
  LOCK_EX,
  LOCK_NB,
  LOCK_UN,
  F_GETLK,
  F_SETLK,
  F_SETLKW,
  F_OFD_GETLK,
  F_OFD_SETLK,
  F_OFD_SETLKW,
  F_RDLCK,
  F_WRLCK,
  F_UNLCK,
} from "../core/filesystem.js";
export { LockTable, LockContentionError, type LockCommit } from "./locks.js";

export {
  openWorkspaceRead,
  WorkspaceReadContractError,
  type WorkspaceReadStream,
  type WorkspaceReadStep,
} from "./workspace/workspace-stream.js";
