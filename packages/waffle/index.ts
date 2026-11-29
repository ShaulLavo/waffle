export { createRuntime } from "./runtime.js";
export {
  storedWorkspaces,
  openIdleWorkspace,
  deleteWorkspace,
  type StoredWorkspaceSelection,
  type IdleWorkspace,
  type StoredWorkspaceEntry,
  type IdleWorkspacePage,
  type IdleWorkspaceWalk,
  type IdleWorkspaceReadOptions,
  type IdleWorkspaceWalkOptions,
} from "./fs/storage/idle-workspace.js";
export type {
  NetConnect,
  NetConnectErrorCode,
  NetOutboundStream,
  NetOutboundTarget,
} from "./browser/net/outbound.js";
export { RuntimeNetworkLookupError } from "./runtime.js";
export {
  DurableWriteError,
  type DurableWriteErrorCode,
  type DurableWriteReceipt,
} from "./fs/durable-write.js";
export type {
  FilesystemWatchEvent,
  FilesystemWatchHandle,
  FilesystemWatchOptions,
  WatchRebindOptions,
  WatchResyncReason,
} from "./fs/watch/runtime-watch.js";
export type {
  Runtime,
  RuntimeDisplay,
  DisplaySurface,
  RuntimeOptions,
  RuntimeNetwork,
  RuntimeNetworkHelper,
  RuntimeNetworkPathScope,
  RuntimeNetworkLookupErrorCode,
  RuntimeNetworkLookupOptions,
  RuntimeNetworkLookupResult,
  RuntimeFilesystem,
  RuntimeSupervisor,
  RuntimeConsumer,
  ProcessService,
  RootDescendantPreparation,
  RootPreparationCompletion,
  WorkerMemoryObservation,
  ProcessStartState,
  ProcessStartStep,
  OperationDiagnostics,
  OperationImage,
  OperationPhase,
  OperationResult,
  OperationSummary,
  ProgramDefinition,
  ProgramLoadState,
  GuestLauncher,
  RuntimeHostIdentity,
  RuntimeProcessIdentity,
  RuntimeProcessContext,
  ProcessAdmissionEvent,
  ProcessAdmissionObserver,
  RuntimeStartupStage,
  RuntimeStartupObserver,
  WorkerSource,
  SpawnCommandOptions,
  RunningCommand,
  CommandResult,
} from "./runtime.js";
export type {
  SharedFilesystemOptions,
  SharedFilesystemState,
  SharedFilesystemStatus,
  SharedFilesystemStateObserver,
  RemoveCondition,
  StatOptions,
  PathStat,
} from "./browser/shared-fs.js";

export {
  RootedFilesystemError,
  type FilesystemVersion,
  type RootedFilesystem,
  type RootedFilesystemErrorCode,
  type RootedPathStat,
  type RootedWriteOptions,
} from "./fs/rooted-api.js";
export type { RootedFileSnapshot } from "./fs/rooted.js";

export { getVfsDescriptor, VfsError } from "./fs/vfs.js";
export type { VfsMode, VfsDescriptor, VfsSelection, VfsWhenBusy, VfsErrorCode } from "./fs/vfs.js";

export type {
  WorkspaceVfs,
  ByteRange,
  FileTarget,
  VersionStat,
  ReadValue,
  ReadOutcome,
  ReadFailure,
  ReadResource,
  VersionLease,
  SnapshotOptions,
  SnapshotCursor,
  SnapshotPage,
  NamespaceEntry,
  NamespaceCut,
  Watermark,
  Generation,
  ChangeSeq,
  FileId,
  FileVersion,
  WorkspaceChange,
  ChangeBatch,
  WorkspaceChangePage,
  WorkspaceTerminal,
  WorkspacePressure,
  HistoryGap,
} from "./fs/workspace/workspace.js";

export {
  exportWorkspaceArchive,
  WorkspaceExportError,
  WORKSPACE_EXPORT_LIMITS,
  type WorkspaceExportOptions,
  type ExportRefusal,
} from "./fs/workspace/workspace-export.js";
export { WorkspaceArchiveError } from "./fs/workspace/workspace-archive.js";

export type {
  RuntimePrograms,
  ProgramHandle,
  ProgramState,
  ProgramMode,
  ProgramsOptions,
} from "./programs/collection.js";

export {
  openWorkspaceRead,
  WorkspaceReadContractError,
  type WorkspaceReadStream,
  type WorkspaceReadStep,
} from "./fs/workspace/workspace-stream.js";

export { CommandStdioError } from "./proc/command.js";
export type {
  HostCommand,
  HostCommandDefinition,
  HostCommandContext,
  CommandInput,
  CommandOutput,
  ProcessQuery,
  CommandProcessRow,
  SignalSend,
  DelegatedSignals,
} from "./proc/command.js";
export type { CommandProcessContext } from "./proc/types.js";

export type { SignalDelegation } from "./programs/index.js";

export {
  bytes,
  pages,
  declareSharedMemoryPlatform,
  SharedMemoryAdmissionError,
  declareModuleMemory,
  createSharedControlAllocator,
} from "./memory/index.js";
export type {
  SharedControlGrant,
  ReservedBytes,
  WasmPages,
  CountedKinds,
  SharedMemoryPlatform,
  SharedMemoryDeclaration,
  SharedMemorySnapshot,
  SharedMemoryRefusal,
  MemoryDeclaration,
  ProcessPlan,
  ProcessGuestPlan,
} from "./memory/index.js";
