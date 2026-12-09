export { createRuntime } from "./runtime.js";
export { connectRuntimeView } from "./vfs/public/view.js";
export { Errno, VfsErrnoError, type ErrnoCode } from "./vfs/errno.js";
export type {
  Durability,
  DurableReceipt,
  EntryCondition,
  FileStage,
  MountManager,
  MountSpec,
  OpenFile,
  OperationId,
  OperationReceipt,
  Publication,
  PublishOptions,
  ReconcileResult,
  ReplaceContentOptions,
  RetirementReceipt,
  RevisionReader,
  RootedFilesystem,
  RuntimeView,
  RuntimeViewGrants,
  SealedTree,
  SurfaceCapability,
  SurfaceView,
  SymlinkPublishOptions,
  TerminalCapability,
  TerminalView,
  TreePublishOptions,
  TreeStage,
  WorkspaceId,
  WorkspaceReleaseHandler,
  WorkspaceReleaseOptions,
  WorkspaceReleaseRequest,
} from "./vfs/public/types.js";
export type { Refusal } from "./vfs/ownership/takeover.js";
export type {
  BytePath,
  CommitReceipt,
  ContentVersion,
  DirectoryEntry,
  EntryVersion,
  FileIdentity,
  InodeId,
  InodeStat,
  InodeVersion,
  LockRequest,
  MetadataVersion,
  MountId,
  MountInfo,
  MountType,
  NamespaceVersion,
  NodeKind,
  OpenOptions,
  // What `RootedFilesystem.stat` returns; the root `PathStat` is `runtime.filesystem.stat`'s.
  PathStat as VfsPathStat,
  RootOptions,
  SyncResult,
  UnlinkOptions,
  VolatileBarrier,
  VolumeId,
  WatchBatch,
  WatchChange,
} from "./vfs/types.js";
// `runtime.filesystem.watch` batches; `WatchBatch` is `RootedFilesystem.watch`'s.
export type {
  WatchBatch as FilesystemWatchBatch,
  WatchEvent as FilesystemWatchEvent,
} from "./core/filesystem.js";
export { probeRuntimeSupport, type RuntimeSupport, type RuntimeSupportOptions } from "./support.js";
export { RuntimeNetworkLookupError } from "./runtime.js";
export {
  DurableWriteError,
  FileSizeLimitError,
  UnsupportedFormatError,
  getVfsDescriptor,
  VfsError,
  type DurableWriteReceipt,
  type FilesystemWatchHandle,
  type FilesystemWatchOptions,
  type ReadFileOptions,
  type VfsDescriptor,
  type VfsErrorCode,
  type WriteFileOptions,
} from "./vfs/runtime-bridge.js";
export type {
  SharedFilesystemOptions,
  SharedFilesystemState,
  SharedFilesystemStatus,
  SharedFilesystemStateObserver,
  StorageKind,
  RemoveCondition,
  StatOptions,
  PathStat,
} from "./browser/shared-fs.js";
export type {
  RuntimeNetworkListener,
  RuntimeNetworkListenerHandle,
  RuntimeNetworkListenerOwner,
  RuntimeNetworkListenerRoute,
  RuntimeNetworkProcessOwner,
} from "./browser/net/listeners.js";
export type {
  Runtime,
  RuntimeTerminal,
  OpenTerminalOptions,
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
  ProcessService,
  WorkerMemoryObservation,
  ProcessStartState,
  ProcessStartStep,
  OperationDiagnostics,
  OperationImage,
  OperationPhase,
  OperationResult,
  OperationSummary,
  ProgramLoadState,
  RuntimeHostIdentity,
  RuntimeProcessIdentity,
  ProcessAdmissionEvent,
  ProcessAdmissionObserver,
  RuntimeStartupStage,
  RuntimeStartupObserver,
  MemoryGroupPolicyOptions,
  WorkerSource,
  SpawnCommandOptions,
  RunningCommand,
  CommandResult,
} from "./runtime.js";

export type {
  RuntimePrograms,
  ProgramHandle,
  ProgramState,
  ProgramMode,
  ProgramsOptions,
} from "./programs/collection.js";

export type { CommandOutputOptions } from "./proc/start-command.js";
export type { CommandLeaderExit } from "./proc/types.js";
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
} from "./memory/index.js";
export type {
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
