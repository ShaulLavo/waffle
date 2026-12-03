export {
  createBrowserWorkspacesApi,
  workspaces,
  type BrowserWorkspacesOptions,
} from "./vfs/public/browser-workspaces.js";
export {
  createWorkspacesApi,
  type WorkspaceCatalogStore,
  type WorkspacesBackendDeps,
} from "./vfs/public/workspaces.js";
export type {
  ArchiveLimits,
  OperationId,
  OperationReceipt,
  WorkspaceId,
  WorkspaceInfo,
  WorkspaceRemovalResult,
  WorkspaceSession,
  WorkspacesApi,
} from "./vfs/public/types.js";
export { UnsupportedFormatError, VfsError } from "./vfs/runtime-bridge.js";
export type { ResolvedEntry } from "./browser/shared-fs.js";
