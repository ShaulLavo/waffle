export {
  BrowserProcessBroker,
  type BrowserProcessBrokerOptions,
  type ProcessController,
  type RuntimeDescendant,
  type RuntimeRootOptions,
  type WorkerLaunchOptions,
} from "../browser/process-broker.js";
export {
  type RootDescendantPreparation,
  type RuntimeProcessContext,
  type RuntimeSupervisor,
  type RuntimeConsumer,
  type HostLauncher,
  type HostProcessService,
  type RootMemoryGroupMember,
  type ProcessAdmissionEvent,
  type ProcessStartState,
  type SharedFilesystemOptions,
  type RootPreparationCompletion,
  type WorkerMemoryObservation,
  type RuntimeProcessIdentity,
  type RuntimeHostIdentity,
} from "../runtime.js";
export {
  type SharedControlGrant,
  createSharedControlAllocator,
  SharedMemoryAdmissionError,
  type SharedMemorySnapshot,
} from "../memory/index.js";
export { type RootProcessOptions } from "../proc/supervisor.js";
export { createProcessIdentity } from "../browser/process-context.js";
export {
  createNotificationBridge,
  type NotificationBridge,
} from "../browser/notification-relay.js";
export {
  createPreview1Network,
  type Preview1Network,
  type Preview1NetworkOptions,
} from "../browser/preview1-network.js";
export type {
  Preview1NetworkConnection,
  Preview1SocketBinding,
} from "../browser/preview1-network-types.js";
export {
  claimOutcome,
  readOutcome,
  markStarted,
  outcomeWord,
  startStatus,
  type OutcomeWord,
} from "../proc/outcome.js";
export { waitStatus } from "../proc/wait-status.js";
export {
  checkedSignal,
  checkedProcessCwd,
  type ProcessContext,
  ProcessError,
  ProcessErrno,
  type ProcessExit,
  type ProcessHandle,
  type ProcessSignal,
  Signal,
  type SpawnRequest,
  type ChildExitEvent,
  type DescriptorBinding,
} from "../proc/types.js";
export {
  requestSignal,
  SIGNAL_PENDING,
  createSignalState,
  publishSignal,
  setSignalDisposition,
  signalDisposition,
  signalPending,
  takeSignal,
  SignalDisposition,
  type SignalTransport,
} from "../proc/signals.js";
export { type ProcessRecord, ProcessTable } from "../proc/table.js";
export { CommandStdioError, type HostCommandContext } from "../proc/command.js";
export { ExecutableFormatError, startFailure } from "../proc/index.js";
export { ProcessIdentityAllocator } from "../proc/identity.js";
export { ExecutableRegistry } from "../proc/registry.js";
export {
  captureProcessObserver,
  captureNativeReturn,
  type ProcessObserver,
  type ProcessObservation,
  type ProcessObservationTransfer,
  isProcessExecutionTerminated,
  observedProcessExit,
} from "../proc/observation.js";
export {
  prepareLinkPlan,
  adoptLinkPlan,
  instantiateLinkPlan,
  PreparedLinkPlan,
  type SharedLinkPlan,
  type LinkPlanSource,
  type LinkedGroup,
  type LinkHost,
  linkedWorkerHooks,
} from "../link/index.js";
export {
  FilesystemError,
  type WatchBatch,
  type WatchEvent,
  type WatchFileSystem,
} from "../core/filesystem.js";
export { FilesystemSection } from "../core/filesystem-section.js";
export {
  type VfsIdentity as FilesystemIdentity,
  type VfsConnection as FilesystemConnection,
  VfsRuntimeClient as FilesystemClient,
  allocateVfsIdentity,
  createIdentityAllocator,
  createProcessVfsIdentity as createProcessFilesystemIdentity,
  isVfsIdentityRevoked as isRevoked,
  revokeVfsIdentity as revokeFilesystem,
  type WriteFileMode,
  type WriteFileOptions,
} from "../vfs/runtime-bridge.js";
export { VfsWorkerHostClient } from "../vfs/worker/host-client.js";
export { VfsKernelWorkerHost, installVfsKernelWorker } from "../vfs/worker/kernel-worker.js";
export {
  type ControlCells,
  TaggedCells,
  controlLoad,
  controlStore,
  controlAdd,
  controlCas,
  controlNotify,
  controlWait,
} from "../proc/control.js";
export {
  type WorkerProcessTransport,
  type WorkerProcessMessage,
  createWorkerProcessTransport,
  workerProcessSlots,
  workerProcessState,
  workerProcessDirectoryId,
  confirmWorkerProcessJob,
  type WorkerProcessOwner,
  type WorkerSpawnDescription,
} from "../proc/worker-client.js";
export {
  attachPipeController,
  PipeController,
  PipeEndpoint,
  type PipeEndpointHandle,
  PipePublicationRegistry,
  type PipePublicationRegistryHandle,
  PipeErrno,
} from "../proc/pipes.js";
export {
  TERMINAL_SESSION_LIMITS,
  type TerminalContext,
  type TerminalControlReceipt,
  type TerminalControlTurn,
  type TerminalFailure,
  type TerminalGeometry,
  type TerminalGroup,
  type TerminalLease,
  type TerminalMember,
  type TerminalMode,
  type TerminalReason,
  type TerminalResult,
  createTerminalSession,
  createTerminalInput,
  createTerminalInputPolicy,
  claimTerminalAuthority,
  captureTerminalProcessLifetime,
  pushTerminalInput,
  terminalControls,
} from "../browser/runtime-terminals.js";
export { SharedFilesystem } from "../browser/shared-fs.js";
export { DIAGNOSTIC_STALL_TIMEOUT_MS } from "../browser/diagnostic.js";
/** Whole milliseconds, the unit of the host workspace layer. */
export function fileTimeMs(time: bigint): number {
  return Number(time / 1_000_000n);
}
export { type WasiOptions } from "../core/wasi.js";
export { WorkerPipeHost } from "../proc/worker-pipes.js";
