export {
  deleteUnreadableWorkspace,
  deleteWorkspace,
  exportWorkspaceRecovery,
  listWorkspaceNames,
  openIdleWorkspace,
  storedWorkspaces,
  type DeleteUnreadableOptions,
  type DeleteUnreadableResult,
  type DeleteWorkspaceOptions,
  type DeleteWorkspaceResult,
  type IdleDeleteResult,
  type IdleWorkspace,
  type IdleWorkspacePage,
  type IdleWorkspaceReadOptions,
  type IdleWorkspaceWalk,
  type IdleWorkspaceWalkOptions,
  type OpenIdleWorkspaceOptions,
  type OpenIdleWorkspaceResult,
  type QueuedWorkspaceDeletion,
  type StoredWorkspaceEntry,
  type StoredWorkspaceSelection,
  type WorkspaceRecoveryOptions,
  type WorkspaceRecoveryRecord,
  type WorkspaceRecoveryResult,
  type WritableIdleWorkspace,
} from "./fs/storage/idle-workspace.js";
export { VfsError } from "./fs/vfs.js";
export { WORKSPACE_LIMITS } from "./fs/workspace/workspace-types.js";
export type { ResolvedEntry } from "./browser/shared-fs.js";
export {
  WORKSPACE_EXPORT_LIMITS,
  WorkspaceExportError,
  exportWorkspaceArchive,
  type ExportRefusal,
  type WorkspaceExportOptions,
} from "./fs/workspace/workspace-export.js";
export { WorkspaceArchiveError } from "./fs/workspace/workspace-archive.js";
export {
  WorkspaceReadContractError,
  openWorkspaceRead,
  type WorkspaceReadStep,
  type WorkspaceReadStream,
} from "./fs/workspace/workspace-stream.js";
