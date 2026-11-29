export { FilesystemClient, FilesystemCompletion } from "./client.js";
export { FilesystemService } from "./service.js";
export { MemoryBackend, type FilesystemBackend } from "./backend.js";
export {
  createFilesystemConnection,
  createFilesystemIdentity,
  createProcessFilesystemIdentity,
  connectFilesystemIdentity,
  revokeFilesystemService,
  revokeFilesystem,
  reapFilesystem,
  waitForFilesystemQuiescence,
  type FilesystemIdentity,
  type FilesystemConnection,
  FilesystemError,
} from "./protocol.js";

export {
  MissingSegmentError,
  MissingDataError,
  SharedFilesystemState,
  sharedRevoked,
} from "./shared.js";

export { PersistentBackend } from "./persistent.js";
export {
  IndexedDBStorage,
  IndexedDBStorageBusyError,
  IndexedDBStorageMissingError,
} from "./indexeddb.js";
export { OpfsStorage } from "./opfs.js";
export type { StorageBackend, PersistenceBatch } from "./storage.js";

export { VfsError } from "./vfs.js";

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
