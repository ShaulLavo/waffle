export type { ProcessAdmissionEvent, ProcessAdmissionObserver } from "./admission.js";
export type { SignalTransport, SignalRequestResult } from "./signals.js";
export {
  SignalDisposition,
  SIGNAL_PENDING,
  createSignalState,
  signalDisposition,
  setSignalDisposition,
  takeSignal,
} from "./signals.js";
export { ProcessIdentityAllocator } from "./identity.js";
export {
  outcomeWord,
  readOutcome,
  claimOutcome,
  markStarted,
  startStatus,
  serializeOutcome,
  reviveOutcome,
} from "./outcome.js";
export type { OutcomeTransfer, OutcomeCellTransfer, OutcomeWordTransfer } from "./outcome.js";
export { ExecutableFormatError, startFailure } from "./start-failure.js";
export type { StartFailure } from "./start-failure.js";
export { waitStatus } from "./outcome.js";
export { ExecutableRegistry, ExecutableNotFound, ExecutableNotRunnable } from "./registry.js";
export type {
  Executable,
  ResolvedExecutable,
  ExecutableLeaseHandle,
  VfsExecutableProvider,
} from "./registry.js";
export { ProcessTable } from "./table.js";
export type { ProcessRecord, ProcessJob } from "./table.js";
export { ProcessSupervisor } from "./supervisor.js";
export type { SupervisorOptions, RootProcessOptions } from "./supervisor.js";
export { Signal, ProcessError, ProcessErrno } from "./types.js";
export type {
  ProcessSignal,
  ProcessKind,
  LogicalProcessIdentity,
  AdmittedSpawnReservation,
  ProcessExit,
  ProcessContext,
  ProcessHandle,
  SpawnRequest,
  ExecRequest,
  JobLifetime,
  SpawnReservation,
  SharedJobIdentity,
  DescriptorBinding,
  ChildExitEvent,
} from "./types.js";
export {
  WorkerProcessClient,
  createWorkerProcessTransport,
  workerProcessState,
  workerProcessPipeRegistry,
  workerProcessTtyTable,
  ownerAttachmentPort,
  workerProcessDirectoryId,
  wakeWorkerProcess,
  confirmWorkerProcessJob,
  workerProcessSlots,
  installWorkerBindings,
} from "./worker-client.js";
export type {
  WorkerProcessTransport,
  WorkerProcessMessage,
  WorkerProcessClientOptions,
  WorkerDescriptorBinding,
  WorkerDescriptorCodec,
  WorkerProcessOwner,
  WorkerSpawnDescription,
} from "./worker-client.js";
export { WorkerProcessBroker } from "./worker-broker.js";
export type { WorkerProcessBrokerOptions } from "./worker-broker.js";
export {
  createFilesystemDescriptorCodec,
  isFilesystemKernelFdToken,
  isSocketKernelFdToken,
  type SocketKernelFdToken,
} from "./filesystem-codec.js";
export type { FilesystemKernelFdToken } from "./filesystem-codec.js";
export {
  PipeController,
  PipeEndpoint,
  PipePublicationRegistry,
  PipeErrno,
  attachPipeController,
  attachPipeEndpoint,
  attachPipePublicationRegistry,
} from "./pipes.js";
export type { PipeDirection } from "../core/slot-kind.js";
export type { PipeOptions, PipeEndpointHandle, PipePublicationRegistryHandle } from "./pipes.js";
export {
  WorkerPipeHost,
  WorkerPipeBroker,
  createWorkerPipeCodec,
  isWorkerPipeDescriptorToken,
  isWorkerTtyDescriptorToken,
} from "./worker-pipes.js";
export type {
  WorkerPipeDescriptorToken,
  WorkerTtyDescriptorToken,
  WorkerPipeCodecOptions,
  WorkerPipeHostOptions,
  WorkerPipeBrokerOptions,
} from "./worker-pipes.js";
export {
  TtyEndpoint,
  allocateTtyFdflags,
  createOwnerTtyTransport,
  decodeTtyEndpointReply,
} from "./tty/endpoint.js";
export type {
  TtyEndpointTransport,
  DecodedTtyEndpoint,
  OwnerTtyRequestReply,
  OwnerTtyRunner,
} from "./tty/endpoint.js";
export { TtyController } from "./tty/controller.js";
export type { TtyCaller } from "./tty/caller.js";
export type {
  TtyControllerHost,
  TtyEndpointDescriptor,
  TtyOpResult,
  TtyParkContext,
  TtyTransferRecord,
} from "./tty/controller.js";
export { TtyDiscipline } from "./tty/discipline.js";
export {
  MAX_PTYS,
  TERMIOS_BYTES,
  WINSIZE_BYTES,
  TTY_TABLE_BYTES,
  TTY_OPEN_FLAGS_MASK,
  TTY_MASTER_INGRESS_CAP,
  TTY_READABLE_CAP,
  TTY_OUTPUT_CAP,
  TTY_MAX_CANON_LINE,
  TTY_MAX_CANON_RECORDS,
  POSIX_VDISABLE,
  TermiosIFlag,
  TermiosOFlag,
  TermiosCFlag,
  TermiosLFlag,
  TermiosCC,
  TtyIoctl,
  TtyOpenFlag,
  TtyFlushSelector,
  TtyFlowAction,
  createDefaultTermios,
  encodeTermios,
  decodeTermios,
  encodeWinsize,
  decodeWinsize,
  allocateTtyTable,
  TtyTableWriter,
  TtyTableView,
} from "./tty/table.js";
export type { Termios, TtyWinsize, TtyRole, TtySlotSnapshot } from "./tty/table.js";
export { ProcessABI, ProcessSignalExit } from "./abi.js";
export type {
  PollSubscription,
  PollWakeRegistration,
  ProcessService,
  ProcessABIOptions,
} from "./abi.js";
