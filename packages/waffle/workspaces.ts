export {
  createBrowserWorkspacesApi,
  workspaces,
  type BrowserWorkspacesOptions,
} from "./vfs/public/browser-workspaces.js";
export { MAX_WORKSPACE_METADATA_BYTES } from "./vfs/public/workspace-metadata.js";
export {
  createWorkspacesApi,
  type AcquiredVolumeLease,
  type VolumeLeaseProvider,
  type WorkspaceCatalogListing,
  type WorkspaceCatalogStore,
  type WorkspacesBackendDeps,
  type WorkspaceTakeoverDeps,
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
export { Errno, VfsErrnoError, type ErrnoCode } from "./vfs/errno.js";
// The storage contract a `createWorkspacesApi` backend implements.
export type {
  AppliedMutation,
  CallerContext,
  ContentRoot,
  DirectoryCursor,
  DirectoryPage,
  FilesystemDriver,
  InodeRecord,
  LookupResult,
  ParentLink,
  PreparedMutation,
  ReadlinkResult,
} from "./vfs/types.js";
export type {
  RemovalLifecycleState,
  RemovalSlotStates,
  RemoveExtentContext,
  TombstoneRemovalBackend,
  TombstoneVolumeSession,
} from "./vfs/ownership/removal.js";
export type {
  CoordinationChannel,
  CoordinationMessage,
  Refusal,
  WireCommitReceipt,
} from "./vfs/ownership/takeover.js";
export type { ArchiveMetadata } from "./vfs/archive/format.js";
export type { ResolvedEntry } from "./browser/shared-fs.js";
