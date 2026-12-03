export {
  createBrowserWorkspacesApi,
  workspaces,
  type BrowserWorkspacesOptions,
} from "./vfs/public/browser-workspaces.js";
export { MAX_WORKSPACE_METADATA_BYTES } from "./vfs/public/workspace-metadata.js";
export {
  createWorkspacesApi,
  type WorkspaceCatalogStore,
  type WorkspacesBackendDeps,
} from "./vfs/public/workspaces.js";
export type {
  ArchiveLimits,
  JsonValue,
  OperationId,
  OperationReceipt,
  WorkspaceId,
  WorkspaceInfo,
  WorkspaceListing,
  WorkspaceMetadata,
  WorkspaceReadOptions,
  WorkspaceReleaseHandler,
  WorkspaceReleaseOptions,
  WorkspaceReleaseRequest,
  WorkspaceRemovalResult,
  WorkspaceSession,
  WorkspacesApi,
} from "./vfs/public/types.js";
export { UnsupportedFormatError, VfsError } from "./vfs/runtime-bridge.js";
export type { ResolvedEntry } from "./browser/shared-fs.js";
