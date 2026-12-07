import { preview1Executor, resolvePreview1Executor } from "./worker/preview1.js";
export { preview1Executor } from "./worker/preview1.js";

import {
  captureProcessObserver,
  validateObservationOutcome,
  validateObservationDirectory,
  type ProcessObservationTransfer,
  checkProcessObservation,
  acquireObservedProcess,
  isProcessExecutionTerminated,
  observedProcessExit,
  type ProcessObserver,
} from "../proc/observation.js";
import type { GraphicsConnection } from "./display/protocol.js";
import {
  allocateHostProgramMemory,
  allocateSharedControl,
  createSharedControlAllocator,
  installSharedControlAllocator,
  type SharedControlGrant,
} from "../memory/control.js";
import {
  adoptStdio,
  bindingTargets,
  captureNetworkPort,
  disposeKernelSockets,
  installProcessImports,
  prepareKernelSockets,
  processBindingOptions,
  socketImporter,
  socketWait,
  workerSignalProbe,
  type ExecDescriptorHandoff,
} from "./worker/process-bindings.js";
import type { Preview1NetworkConnection } from "./preview1-network-types.js";
import type { SocketLaneConnection } from "./net/socket-lane-layout.js";
import { assertTerminalWaitAllowed } from "../proc/terminal-turn.js";
import { bindImportedMemory, createWorkerMemorySampler, startStep } from "./worker/memory.js";
import { NotificationWaitScope } from "./notification-wait.js";
import type { NotificationConnection } from "./notification-relay.js";
import type { ProcessOwnerChannel } from "./process-broker/process-owner.js";
import {
  createProcessIdentity,
  type RuntimeHostIdentity,
  type RuntimeProcessIdentity,
} from "./process-context.js";
import {
  EIO as WASI_EIO,
  ENOENT as WASI_ENOENT,
  ENOTCAPABLE as WASI_ENOTCAPABLE,
} from "../core/control/errno.js";
import { ExecutionUnwind } from "../core/unwind.js";
import { ProcessReplaced } from "../proc/exec.js";
import { directoryState, isCollectedProcess } from "../proc/directory.js";
import { type ControlCells, controlLoad, controlWait } from "../proc/control.js";
import {
  reviveOutcome,
  type OutcomeTransfer,
  type OutcomeWord,
  claimOutcome,
  outcomeWord,
  processOutcome,
  readOutcome,
  markStarted,
  waitStatus,
} from "../proc/outcome.js";
// Process bootstrap shared by preview1 commands and injected guest executors.
import { checkedSignal, ProcessError, type ProcessExit } from "../proc/types.js";
import { defaultSignalTerminates, signalPending } from "../proc/signals.js";
import {
  VfsRuntimeClient as FilesystemClient,
  fsErrno,
  isVfsIdentityRevoked as isRevoked,
  revokeVfsIdentity as revokeFilesystem,
  type VfsConnection as FilesystemConnection,
} from "../vfs/runtime-bridge.js";
import { Wasi, WasiExit, type Stream } from "../core/index.js";
import type { TerminalOutputWriter } from "./terminal-output.js";
import {
  closeDiscardedStdio,
  disposeProcessDescriptors,
  hostOutputWriter,
  initialStdio,
  ownedStreams,
  type PosixTeardownMode,
} from "./worker/stdio.js";
import { drainDiagnostic } from "./diagnostic.js";
import type { ProcessABI } from "../proc/abi.js";

import { ExecutableFormatError, startFailure, type StartFailure } from "../proc/start-failure.js";
import { describeStartError } from "../proc/start-diagnostic.ts";

import { fatalInterrupt } from "../interrupt/check.js";
import type {
  WorkerProcessClient,
  WorkerProcessMessage,
  WorkerProcessTransport,
  workerProcessState,
} from "../proc/worker-client.js";
import type { PipeEndpointHandle } from "../proc/pipes.js";
import {
  Int32ArrayConstructor,
  SharedArrayBufferConstructor,
  typedArrayLength,
  atomicsWait,
  reflectApply,
  SetConstructor,
  DataViewConstructor,
  Uint8ArrayConstructor,
  dataViewGetUint32,
  dataViewSetUint32,
  typedArraySet,
  typedArraySubarray,
  wasmMemoryBuffer,
  isInstance,
} from "../proc/intrinsics.ts";
import type { GuestOperationBinding, ObservedPreview1Bootstrap } from "./operations/protocol.js";
import { claimBootstrap } from "../core/control/bootstrap-claim.ts";

import type { LifetimeArm } from "../core/lifetime.js";
import {
  awaitWorkerLifetime,
  startWorkerLifetime,
  type WorkerLifetimeReply,
} from "../core/worker-exit-lock.js";
import type { MemoryGroupMemberRequest } from "../group/protocol.js";
import type { GroupMember } from "../group/member.js";

export interface RuntimeWorkerRequest {
  readonly controlGrant: SharedControlGrant;
  /** Broker-owned latest actual memory sample, never a limit or a real-time guarantee. */
  memoryObservation?: SharedArrayBuffer;
  notifications?: NotificationConnection;
  network?: Preview1NetworkConnection;
  /** Kernel POSIX socket lane (68 KiB SAB + MessagePort); present only when sockets are used. */
  socketLane?: SocketLaneConnection;
  graphics?: GraphicsConnection;
  /** Supplied by the owning page or broker, never read from guest env. */
  hostIdentity?: RuntimeHostIdentity | null;
  module: WebAssembly.Module;
  args: string[];
  env: Record<string, string>;
  filesystem: FilesystemConnection;
  runtimeProcess?: WorkerProcessTransport;
  /** This image's process-owner port, lane and fault word; spawns go through it. */
  processOwner?: ProcessOwnerChannel;
  /** Broker-owned diagnostic lifetime. Close synchronously at entry, not on startup failure. */
  startupStderr?: PipeEndpointHandle;
  /** Authoritative terminal word available before loading process adapters. */
  outcome?: OutcomeTransfer;
  observation?: ProcessObservationTransfer;
  /** Broker-owned bounded buffer for host terminal output. Without it, output is posted. */
  terminalOutput?: SharedArrayBuffer;
  /** Broker-owned memory group membership. Its PIE image links into the shared group memory. */
  memoryGroup?: MemoryGroupMemberRequest;
  /** Broker-owned exit-proof arm; held until this Worker thread exits. */
  lifetime?: LifetimeArm;
  /** Admitted code with fatal-only instrumentation, not an admission bypass. */
  interruptible?: boolean;
  trace?: boolean;
}

export type SleepMode = "atomics" | "busy-wait";
export type RuntimeWorkerMessage =
  | WorkerProcessMessage
  | WorkerLifetimeReply
  | { type: "replaced"; cleanupErrors?: string[] }
  | { type: "shared-control-allocation"; buffer: SharedArrayBuffer }
  | { type: "phase"; name: string; duration: number }
  | { type: "stdout" | "stderr"; data: Uint8Array }
  /** The page drained terminalOutput and waits for this before reading it again. */
  | { type: "terminal-output" }
  | { type: "exit"; code: number; signal?: number; sleep?: SleepMode; cleanupErrors?: string[] }
  | {
      type: "error";
      code: number;
      errno?: StartFailure;
      message: string;
      diagnostic: string;
      sleep?: SleepMode;
      cleanupErrors?: string[];
    }
  /** Owned-resource release failed: diagnostic only, never a quiescence acknowledgement. */
  | {
      type: "cleanup-error";
      code: number;
      signal?: number;
      message: string;
      cleanupErrors: string[];
      sleep?: SleepMode;
    }
  | { type: "observation-error"; message: string; cleanupErrors: string[] }
  | { type: "default-signal"; signal: number };

export interface RuntimeWorkerHost {
  readonly crossOriginIsolated: boolean;
  postMessage(message: RuntimeWorkerMessage, transfer?: Transferable[]): void;
  addEventListener?(
    type: "error" | "unhandledrejection",
    listener: (event: WorkerTerminalEvent) => void,
  ): void;
  removeEventListener?(
    type: "error" | "unhandledrejection",
    listener: (event: WorkerTerminalEvent) => void,
  ): void;
}
interface WorkerTerminalEvent {
  error?: unknown;
  reason?: unknown;
  preventDefault(): void;
}
export type WorkerResult =
  | { code: number; signal?: number }
  | { error: unknown }
  | { replaced: true };
function workerFinishResult(result: WorkerResult, started: boolean, generation = 1) {
  const errorCode = started && generation === 1 ? 1 : 126;
  const ownCode = "code" in result ? result.code : errorCode;
  const replacementFailure = generation > 1 && "error" in result;
  const ownSignal = "signal" in result ? result.signal : undefined;
  const startupFailure = "error" in result && !started;
  const exit: Pick<ProcessExit, "kind" | "code"> =
    ownSignal === undefined
      ? { kind: "exited", code: ownCode }
      : { kind: "signaled", code: ownSignal };
  const ownResult = startupFailure && !replacementFailure ? startFailure(result.error) : exit;
  const startupDiagnostic = startupFailure ? describeStartError(result.error) : undefined;
  return { ownCode, ownSignal, startupFailure, ownResult, startupDiagnostic, replacementFailure };
}
function workerCompletionMessage(
  result: WorkerResult,
  completed: ProcessExit,
  state: {
    legacy: boolean;
    settled: boolean;
    runtime: boolean;
    startupFailure: boolean;
    replacementFailure: boolean;
    startupDiagnostic?: string;
    sleep: SleepMode;
    cleanupErrors: string[];
  },
): RuntimeWorkerMessage {
  const code = waitStatus(completed);
  const signal = completed.kind === "signaled" ? completed.code : undefined;
  const diagnostics = state.cleanupErrors.length ? { cleanupErrors: state.cleanupErrors } : {};
  if (
    "error" in result &&
    (state.replacementFailure ||
      (!state.legacy && !state.settled && completed.kind !== "signaled") ||
      (state.runtime && state.startupFailure && completed.kind === "start-failed"))
  ) {
    return {
      type: "error",
      code,
      errno: completed.kind === "start-failed" ? completed.error : undefined,
      message: describeStartError(result.error, false),
      diagnostic: state.startupDiagnostic ?? describeStartError(result.error),
      sleep: state.sleep,
      ...diagnostics,
    };
  }
  return { type: "exit", code, signal, sleep: state.sleep, ...diagnostics };
}
export type RuntimeWorkerState = ReturnType<typeof workerProcessState>;
function logicalProcessIdentity(state: RuntimeWorkerState | null) {
  return state?.processIdentity ?? null;
}
function wasiProcessPid(
  state: RuntimeWorkerState | null,
  identity: RuntimeProcessIdentity | null,
): number | undefined {
  return logicalProcessIdentity(state)?.pid ?? identity?.pid;
}

export interface WorkerSetupContext<R extends RuntimeWorkerRequest = RuntimeWorkerRequest> {
  request: R;
  readonly notifications?: NotificationWaitScope;
  readonly signal: AbortSignal;
  fs: FilesystemClient;
  isolated: boolean;
  outcome: OutcomeWord | null;
  interrupt?: ControlCells;
  runtimeState: RuntimeWorkerState | null;
  identity: RuntimeProcessIdentity | null;
  readonly processIdentity: import("../proc/types.js").LogicalProcessIdentity | null;
  checkActive(): void;
  defaultSignal(signal: number): void;
  post(type: "stdout" | "stderr", data: Uint8Array): boolean;
  finish(result: WorkerResult): void;
}
export interface WorkerBindingsContext<
  R extends RuntimeWorkerRequest = RuntimeWorkerRequest,
> extends WorkerSetupContext<R> {
  wasi: Wasi;
}
export interface WorkerExecutionContext<
  R extends RuntimeWorkerRequest = RuntimeWorkerRequest,
> extends WorkerBindingsContext<R> {
  instance: WebAssembly.Instance;
  process?: ProcessABI;
}

/** Guest policy stays with the executor, without making its engine bindings, transports or
 * module cache part of the bootstrap. Optional hooks run only in the spawned worker. */
export interface WorkerExecutor<R extends RuntimeWorkerRequest = RuntimeWorkerRequest> {
  readonly kind?: "wasm";
  hostCallFd?: number;
  env?(request: R): Record<string, string>;
  outcome?: SharedArrayBuffer | OutcomeWord;
  requestedSignal?: SharedArrayBuffer;
  interrupt?: SharedArrayBuffer;
  /** Nonconsuming handled/fatal readiness. Required for executor-owned signal transports
   * (interrupt, requestedSignal or signal) when request.runtimeProcess is absent. */
  interruptPending?(): boolean;
  stdio?: Partial<Record<0 | 1 | 2, Stream>>;
  setup?(context: WorkerSetupContext<R>): void;
  /** Extra import namespaces. The runtime_proc namespace remains owned by Waffle. */
  namespaces?(context: WorkerSetupContext<R>): WebAssembly.Imports;
  /** Runs after default stdio/preopen creation, before inherited descriptor binding. */
  beforeBindings?(context: WorkerBindingsContext<R>): void;
  /** Mutate or replace the linked import object, after bindings and before instantiation. */
  imports?(
    imports: WebAssembly.Imports,
    context: WorkerBindingsContext<R>,
  ): WebAssembly.Imports | void;
  /** Compose one process-local instance group using the complete imports-hook result, including
   * auxiliary namespaces. Late work must call checkActive before publication. */
  instantiate?(
    imports: WebAssembly.Imports,
    context: WorkerBindingsContext<R> & { bindMemory(memory: WebAssembly.Memory): void },
  ): WebAssembly.Instance | Promise<WebAssembly.Instance>;
  initialize?(context: WorkerExecutionContext<R>): void;
  /** Structured-cloneable child metadata; filesystem and pipeRegistry are reserved. */
  spawnData?(): Record<string, unknown>;
  /** Resolve inherited terminal provenance; undefined keeps default EOF input or host output. */
  resolveTerminal?(target: 0 | 1 | 2): Stream | undefined;
  signal?(signal: number, mode: number): number;
  signalError?(signal: number): never;
  terminalSignal?(error: unknown): number | undefined;
  beforeFinish?(): void;
  diagnostic?(message: string): void;
  /** Runs after descriptors/filesystem have been released, before the exit acknowledgement. */
  complete?(code: number, signal?: number): ProcessExit;
  instantiated?(context: WorkerExecutionContext<R>): void | Promise<void>;
  run(context: WorkerExecutionContext<R>, exited: number | null): number | Promise<number>;
}

/** A Waffle-authored program that runs in the process worker in place of request.module: the
 * same admission, pid, descriptors, filesystem identity, signals and exit path, with no guest
 * instance. Its I/O goes through preview1 fd_write on a private two-page memory. */
export interface HostProgramContext<
  R extends RuntimeWorkerRequest = RuntimeWorkerRequest,
> extends WorkerBindingsContext<R> {
  /** The process's working directory at admission. */
  readonly cwd: string;
  /** Writes every byte with preview1 fd semantics, blocking on pipe backpressure. Returns
   * bytes.length or a negative WASI errno; EPIPE is the caller's to turn into SIGPIPE. */
  write(fd: number, bytes: Uint8Array): number;
  /** Resolves a path against cwd and the root preopen, following symlinks, and retains the
   * node. The caller releases handle through fs.release. Returns a negative WASI errno. */
  open(path: string): HostOpenFile | number;
}
export interface HostOpenFile {
  readonly handle: number;
  readonly kind: "file" | "directory";
  readonly size: number;
}
type GuestOnlyHooks = Exclude<keyof WorkerExecutor, "kind" | "setup" | "run">;
export type HostProgramExecutor<R extends RuntimeWorkerRequest = RuntimeWorkerRequest> = {
  readonly kind: "host";
  setup?(context: WorkerSetupContext<R>): void;
  run(context: HostProgramContext<R>): number | Promise<number>;
} & { readonly [K in GuestOnlyHooks]?: never };

export class RuntimeWorkerSignal extends ExecutionUnwind {
  constructor(readonly signal: number) {
    super(`Process stopped by signal ${signal}`);
  }
}

// Keep the native clock before an executor can install guest-side globals.
const perfNow = performance.now.bind(performance);
// The default Worker host is guest-visible. Capture its native hooks at module load;
// explicit embedding hosts supply trusted callbacks, captured once at bootstrap entry.
const defaultPostMessage = globalThis.postMessage;
const defaultAddEventListener = globalThis.addEventListener;
const defaultRemoveEventListener = globalThis.removeEventListener;

/** `Name: message` plus the first stack frames. */
export function describeWorkerError(err: unknown): string {
  try {
    return workerErrorText(err);
  } catch {
    return describeStartError(err);
  }
}
function stripErrorHeader(stack: string, err: Error, head: string): string {
  if (stack === head || (err.message === "" && stack === err.name)) return "";
  if (stack.startsWith(`${head}\n`)) return stack.slice(head.length + 1);
  if (stack.startsWith(`${head}\r\n`)) return stack.slice(head.length + 2);
  if (err.message === "" && stack.startsWith(`${err.name}\n`))
    return stack.slice(err.name.length + 1);
  if (err.message === "" && stack.startsWith(`${err.name}\r\n`))
    return stack.slice(err.name.length + 2);
  return stack;
}
function workerErrorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const head = `${err.name}: ${err.message}`;
  const body = stripErrorHeader(err.stack ?? "", err, head);
  const frames = body
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 15);
  return frames.length ? `${head}\n${frames.map((frame) => `    ${frame}`).join("\n")}` : head;
}

function writeRuntimeDiagnostic(
  error: unknown,
  _wasi: Wasi | null,
  _fs: FilesystemClient,
  write: (data: Uint8Array) => number,
): void | Promise<void> {
  const bytes = new TextEncoder().encode(`${describeWorkerError(error)}\n`);
  return drainDiagnostic(bytes, write);
}

function createSleepCell(host: RuntimeWorkerHost): Int32Array | null {
  if (!host.crossOriginIsolated || typeof SharedArrayBufferConstructor !== "function") return null;
  return new Int32ArrayConstructor(allocateSharedControl(4));
}

function captureWorkerHost(host: RuntimeWorkerHost) {
  const postMethod = host === globalThis ? defaultPostMessage : host.postMessage;
  const addListener = host === globalThis ? defaultAddEventListener : host.addEventListener;
  const removeListener =
    host === globalThis ? defaultRemoveEventListener : host.removeEventListener;
  const postToHost = (message: RuntimeWorkerMessage, transfer?: Transferable[]) => {
    reflectApply(postMethod, host, transfer ? [message, transfer] : [message]);
  };
  return { postToHost, addListener, removeListener };
}

function residentPreopens(_filesystem: FilesystemConnection): Record<string, string> {
  return { "/": "/" };
}

function startupControl(connection: NotificationConnection | undefined, fs: FilesystemClient) {
  const cancellation = new AbortController();
  const notifications = connection ? new NotificationWaitScope(connection, fs) : undefined;
  let cancelStartup!: () => void;
  const startupCancelled = new Promise<void>((resolve) => {
    cancelStartup = resolve;
  });
  void notifications?.closed.then(() => {
    cancellation.abort();
    cancelStartup();
  });
  return { cancellation, notifications, startupCancelled, cancelStartup };
}

/**
 * The modules a runtime process needs, all requested at once: awaiting them one by one costs a
 * fetch round trip each. Each group is still awaited where it is first used, so a failure keeps
 * its original place in startup, and never surfaces as an unhandled rejection in the meantime.
 */
function loadProcessModules(runtimeProcess: unknown) {
  if (!runtimeProcess) return null;
  const client = import("../proc/worker-client.js");
  const host = Promise.all([
    import("../proc/filesystem-codec.js"),
    import("../proc/worker-pipes.js"),
    import("../proc/abi.js"),
    import("./runtime-terminals.js"),
  ]);
  client.catch(() => {});
  host.catch(() => {});
  return { client, host };
}

function initialProcessOutcome<R extends RuntimeWorkerRequest>(
  request: R,
  executor: WorkerExecutor<R> | HostProgramExecutor<R>,
  acquire: <T>(read: () => T) => T,
): OutcomeWord | SharedArrayBuffer | undefined {
  if (request.runtimeProcess)
    return acquire(() => directoryState(request.runtimeProcess!)).signals.outcome;
  if (request.outcome !== undefined) return reviveOutcome(request.outcome);
  if (executor.outcome !== undefined) return executor.outcome;
  if (request.observation?.kind === "standalone") return reviveOutcome(request.observation.source);
  const observation = request.observation;
  if (observation?.kind === "directory")
    return acquire(() => directoryState(observation)).signals.outcome;
  return undefined;
}

function requestProcessObserver<R extends RuntimeWorkerRequest>(
  request: R,
  executor: WorkerExecutor<R> | HostProgramExecutor<R>,
): ProcessObserver | undefined {
  const observation = request.observation ?? request.runtimeProcess;
  if (!observation) return;
  if (request.runtimeProcess) validateObservationDirectory(observation, request.runtimeProcess);
  if (request.outcome !== undefined)
    validateObservationOutcome(observation, reviveOutcome(request.outcome));
  if (executor.outcome !== undefined)
    validateObservationOutcome(observation, outcomeWord(executor.outcome));
  return captureProcessObserver(observation);
}

/** Instantiate one process using explicit capabilities; never creates a page runtime. */
export function bootstrap<R extends RuntimeWorkerRequest>(
  req: R,
  executor: WorkerExecutor<R> | HostProgramExecutor<R>,
  host: RuntimeWorkerHost = globalThis as unknown as RuntimeWorkerHost,
): Promise<void> {
  return bootstrapWorker(req, executor, host);
}

export async function bootstrapPreview1(request: RuntimeWorkerRequest): Promise<void> {
  return bootstrap(request, await preview1BootstrapExecutor(request));
}

async function preview1BootstrapExecutor(request: RuntimeWorkerRequest): Promise<WorkerExecutor> {
  try {
    return await resolvePreview1Executor(request);
  } catch (error) {
    return {
      ...preview1Executor,
      setup() {
        throw error;
      },
    };
  }
}

/** Internal entry point for the broker envelope. Executor requests never contain the binding. */
export async function bootstrapObservedPreview1(
  envelope: ObservedPreview1Bootstrap,
): Promise<void> {
  return bootstrapWorker(
    envelope[0],
    await preview1BootstrapExecutor(envelope[0]),
    globalThis as unknown as RuntimeWorkerHost,
    envelope[1],
  );
}

async function bootstrapWorker<R extends RuntimeWorkerRequest>(
  req: R,
  executor: WorkerExecutor<R> | HostProgramExecutor<R>,
  host: RuntimeWorkerHost,
  operations?: GuestOperationBinding,
): Promise<void> {
  // A Worker the broker already retired is being terminated: it must not report or enter.
  if (!claimBootstrap(req.runtimeProcess)) return;
  const hooks = captureWorkerHost(host);
  if (!req.controlGrant) throw new TypeError("Worker bootstrap requires a shared control grant");
  const allocateShared = createSharedControlAllocator(req.controlGrant, (buffer) =>
    hooks.postToHost({ type: "shared-control-allocation", buffer }),
  );
  const restoreAllocator = installSharedControlAllocator(allocateShared);
  try {
    await bootstrapAllocated(req, executor, host, hooks, allocateShared, operations);
  } finally {
    restoreAllocator();
  }
}
async function bootstrapAllocated<R extends RuntimeWorkerRequest>(
  req: R,
  executor: WorkerExecutor<R> | HostProgramExecutor<R>,
  host: RuntimeWorkerHost,
  { postToHost, addListener, removeListener }: ReturnType<typeof captureWorkerHost>,
  allocateShared: (length: number) => SharedArrayBuffer,
  operations?: GuestOperationBinding,
): Promise<void> {
  postToHost({ type: "phase", name: "worker-start", duration: 0 });
  const lifetimeReady = startWorkerLifetime(req.lifetime, postToHost);
  let started = false;
  const recording = operations
    ? await captureOperations(operations, req.filesystem, () => started)
    : undefined;
  const fs = new FilesystemClient(req.filesystem);
  const { cancellation, notifications, startupCancelled, cancelStartup } = startupControl(
    req.notifications,
    fs,
  );
  let runtimeProcess: WorkerProcessClient | null = null;
  let isThreadMember = false;
  let hasSpawnedThread = false;
  let execHandoff: ExecDescriptorHandoff | undefined;
  let process: ProcessABI | undefined;
  let processSignalExit: typeof import("../proc/abi.js").ProcessSignalExit | undefined;
  let discardedStdio: Stream[] = [];
  const sleepCell = createSleepCell(host);
  const isolated = sleepCell !== null;
  const sleepMode: SleepMode = sleepCell ? "atomics" : "busy-wait";
  // A delayed physical Worker can start after its process incarnation was collected.
  // Acquire shared authority inside the cleanup boundary, not after opening fs but before try.
  let outcome: OutcomeWord | null = null;
  let observer: ProcessObserver | undefined;
  let terminated = false;
  let lastObservationFailure: unknown;
  let diagnosticWrite = false;
  let requestedSignal: ControlCells | undefined = executor.requestedSignal
    ? new Int32ArrayConstructor(executor.requestedSignal)
    : undefined;
  const revoked = () => isRevoked(req.filesystem);
  let localOutcome: ProcessExit | null = null;
  const detachCollectedProcess = (error: unknown): void => {
    if (!isCollectedProcess(error)) throw error;
    if (observer) {
      const selected = checkProcessObservation(observer);
      if (!selected) throw error;
      localOutcome = selected;
    }
    // Shared authority can disappear during asynchronous adapter loading, too. Only local
    // cleanup/reporting remains valid; never send an exit for the slot's new incarnation.
    outcome = null;
    runtimeProcess = null;
    requestedSignal = undefined;
  };
  const observedOutcome = (): ProcessExit | null => {
    if (!observer) return localOutcome ?? (outcome ? readOutcome(outcome) : null);
    try {
      const selected = checkProcessObservation(observer);
      if (selected) localOutcome = selected;
      return selected;
    } catch (error) {
      lastObservationFailure = error;
      throw error;
    }
  };
  const claim = (result: Pick<ProcessExit, "kind" | "code">, diagnostic?: string): ProcessExit => {
    const selected = observedOutcome();
    if (selected) return selected;
    try {
      if (outcome) return (localOutcome = claimOutcome(outcome, result, undefined, diagnostic));
    } catch (error) {
      detachCollectedProcess(error);
    }
    return (localOutcome ??= processOutcome(result));
  };
  const defaultSignal = (signal: number): void => {
    checkedSignal(signal);
    const settled = observedOutcome();
    const killed = !settled && requestedSignal && controlLoad(requestedSignal, 0) === 9;
    if (!settled && !killed && !defaultSignalTerminates(signal)) return;
    const winner = settled ?? claim({ kind: "signaled", code: killed ? 9 : signal });
    if (winner.kind !== "signaled") throw new WasiExit(waitStatus(winner));
    localOutcome = winner;
    if (runtimeProcess && !runtimeProcess.completeSelectedOutcome(winner)) {
      outcome = null;
      runtimeProcess = null;
      requestedSignal = undefined;
    }
    revokeFilesystem(fs.connection);
    // Logical death is not an acknowledgement that filesystem references were released.
    if (!outcome && winner.kind === "signaled")
      postToHost({ type: "default-signal", signal: winner.code });
    if (executor.signalError) return executor.signalError(winner.code);
    throw new RuntimeWorkerSignal(winner.code);
  };
  const outcomeSettled = (): boolean => {
    try {
      return !!(outcome ? readOutcome(outcome) : localOutcome);
    } catch {
      return true;
    }
  };
  // A kill claims the outcome before completion revokes the filesystem. Sample revocation
  // first, as the broker does: a guest descheduled between the two reads then still sees the
  // claimed outcome and unwinds as that signal or exit, never as an anonymous WasiExit(1).
  const checkActive = () => {
    const retired = revoked() || cancellation.signal.aborted;
    const winner = observedOutcome();
    if (winner?.kind === "signaled") defaultSignal(winner.code);
    if (winner) throw new WasiExit(waitStatus(winner));
    if (retired) throw new WasiExit(1);
  };
  // Only the synchronous host-authored diagnostic write may use still-owned I/O after its
  // terminal claim. Guest calls remain guarded, and revocation still retires that authority.
  const checkIoActive = () => {
    if (!diagnosticWrite) {
      checkActive();
      return;
    }
    if (revoked()) throw new WasiExit(1);
  };
  // Ownership begins before setup/namespaces can fail or finish the process.
  const ownedStdio = executor.stdio ? { ...executor.stdio } : undefined;
  let wasi: Wasi | null = null;
  let hostOutput: TerminalOutputWriter | undefined;
  let memorySampler: ReturnType<typeof createWorkerMemorySampler> | undefined;
  let groupMember: GroupAttachment = noGroup;
  let releaseStartupStderr: (() => void) | undefined;
  let done = false;
  let socketNetwork:
    | ReturnType<(typeof import("./preview1-socket.js"))["attachPreview1Sockets"]>
    | undefined;
  let kernelSockets:
    | ReturnType<(typeof import("./worker/socket-abi.js"))["attachKernelSockets"]>
    | undefined;
  const releaseNetworkPort = captureNetworkPort(req.network);
  const releaseSocketLanePort = captureNetworkPort(req.socketLane);
  const releaseGraphicsPort = captureNetworkPort(req.graphics);
  // Import/capture before executor hooks or guest entry can poison builtins.
  let boundMemory: WebAssembly.Memory | undefined;
  let graphics: ReturnType<(typeof import("./gpu/guest.js"))["createGraphicsGuest"]> | undefined;
  let writeDiagnostic: ((data: Uint8Array) => number) | undefined;
  let pendingFinish: Promise<void> | undefined;
  const finish = (result: WorkerResult): void => {
    if (done) return;
    done = true;
    cancellation.abort();
    cancelStartup();
    pendingFinish = finishOwned(result);
  };
  const finishingOutcome = (): ProcessExit | null => {
    if (observer) {
      const observed = observer.read();
      terminated ||= observed.kind === "terminated";
      if (observed.kind === "selected") localOutcome = observed.result;
    }
    if (!terminated && outcome && !localOutcome) return readOutcome(outcome);
    return localOutcome;
  };
  const selectCompletion = (result: WorkerResult, replacing: boolean) => {
    let settled = localOutcome;
    let observationFailure =
      observer && isProcessExecutionTerminated(lastObservationFailure, observer)
        ? undefined
        : lastObservationFailure;
    try {
      settled = finishingOutcome();
    } catch (error) {
      observationFailure = lastObservationFailure ?? ("error" in result ? result.error : error);
    }
    const { ownCode, ownSignal, startupFailure, ownResult, startupDiagnostic, replacementFailure } =
      workerFinishResult(result, started, req.runtimeProcess?.generation);
    // Claim the runtime outcome before draining so a signal delivered during backpressure
    // cannot replace the original execution failure.
    // A parent may act on this exit at once: deliver every byte the guest wrote first.
    if (!terminated && !settled) hostOutput?.flush(() => revoked() || outcomeSettled());
    const runtimeDiagnostic =
      !replacementFailure &&
      !observationFailure &&
      !terminated &&
      !executor.complete &&
      started &&
      "error" in result &&
      !settled;
    let winner: ProcessExit | null = null;
    if (!replacing && !terminated && !observationFailure) {
      winner =
        replacementFailure || runtimeDiagnostic || !executor.complete || startupFailure
          ? claim(ownResult, startupDiagnostic)
          : settled;
    }
    return {
      settled,
      observationFailure,
      runtimeDiagnostic,
      winner,
      ownCode,
      ownSignal,
      ownResult,
      startupFailure,
      startupDiagnostic,
      replacementFailure,
    };
  };
  const releaseWorkerResources = (
    replacing: boolean,
    settled: ProcessExit | null,
    attempt: (cleanup: () => void) => boolean,
  ) => {
    const descriptorsReleased = attempt(() => {
      if (!wasi) {
        const streams = ownedStreams(ownedStdio);
        closeDiscardedStdio(streams, new SetConstructor());
        return;
      }
      const handoff = replacing ? execHandoff : undefined;
      if (handoff) {
        disposeProcessDescriptors(wasi, discardedStdio, { kind: "exec", keptFds: handoff.keptFds });
        return;
      }
      const posixMode: PosixTeardownMode =
        isThreadMember || hasSpawnedThread ? { kind: "thread-member" } : { kind: "process-exit" };
      disposeProcessDescriptors(wasi, discardedStdio, posixMode);
    });
    attempt(() => socketNetwork?.dispose());
    attempt(() => disposeKernelSockets(kernelSockets, releaseSocketLanePort));
    // Only a terminal authenticated before finish may authorize signaled graphics cleanup.
    attempt(() =>
      graphics ? graphics.dispose(settled?.kind === "signaled") : releaseGraphicsPort(),
    );
    attempt(releaseNetworkPort);
    const filesystemReleased = attempt(() => fs.dispose());
    return { descriptorsReleased, filesystemReleased };
  };
  const publishCompletion = (
    result: WorkerResult,
    replacing: boolean,
    decision: ReturnType<typeof selectCompletion>,
    released: boolean,
    cleanupErrors: string[],
    attempt: (cleanup: () => void) => boolean,
  ): void => {
    const {
      settled,
      observationFailure,
      ownCode,
      ownSignal,
      ownResult,
      startupFailure,
      startupDiagnostic,
      replacementFailure,
    } = decision;
    let { winner } = decision;
    if (observationFailure) {
      postToHost({
        type: "observation-error",
        message: describeWorkerError(observationFailure),
        cleanupErrors,
      });
      return;
    }
    if (observer?.read().kind === "terminated") terminated = true;
    if (terminated) {
      if (cleanupErrors.length) throw new Error(cleanupErrors.join("\n"));
      return;
    }
    if (!released) {
      // A failed local release cannot certify quiescence. Leave completion unpublished so
      // the page must fence this process before termination or releasing inherited refs.
      if (!replacing) winner ??= claim(ownResult);
      postToHost({
        type: "cleanup-error",
        code: winner ? waitStatus(winner) : 126,
        signal: winner?.kind === "signaled" ? winner.code : undefined,
        message: cleanupErrors.join("\n"),
        cleanupErrors,
        sleep: sleepMode,
      });
      return;
    }
    if (replacing) {
      postToHost({ type: "replaced", ...(cleanupErrors.length ? { cleanupErrors } : {}) });
      return;
    }
    if (executor.complete)
      attempt(() => {
        winner = executor.complete!(ownCode, ownSignal);
      });
    const completed = winner ?? claim(ownResult);
    if (!executor.complete) attempt(() => runtimeProcess?.completeSelectedOutcome(completed));
    postToHost(
      workerCompletionMessage(result, completed, {
        legacy: !!executor.complete,
        settled: !!settled,
        runtime: !!req.runtimeProcess,
        startupFailure,
        replacementFailure,
        startupDiagnostic,
        sleep: sleepMode,
        cleanupErrors,
      }),
    );
  };
  const finishOwned = async (result: WorkerResult): Promise<void> => {
    const replacing = "replaced" in result;
    const decision = selectCompletion(result, replacing);
    const { settled, winner, runtimeDiagnostic, replacementFailure, startupFailure } = decision;
    const cleanupErrors: string[] = [];
    const collect = (error: unknown): void => {
      if (error instanceof AggregateError && error.errors.length)
        for (const cause of error.errors) collect(cause);
      else cleanupErrors.push(describeWorkerError(error));
    };
    const attempt = (cleanup: () => void): boolean => {
      try {
        cleanup();
        return true;
      } catch (error) {
        if (error instanceof ExecutionUnwind) throw error;
        collect(error);
        return false;
      }
    };
    attempt(() => notifications?.dispose());
    // The page reclaims group memory only after this agent physically stops.
    attempt(() => groupMember.dispose());
    if (runtimeDiagnostic && "error" in result) {
      try {
        const pending = writeRuntimeDiagnostic(result.error, wasi, fs, (data) =>
          writeDiagnostic!(data),
        );
        if (pending) await pending;
      } catch (error) {
        collect(error);
      }
    }
    if (winner?.kind !== "start-failed") attempt(() => releaseStartupStderr?.());
    attempt(() => executor.beforeFinish?.());
    attempt(() => memorySampler?.sample());
    // Legacy transports must buffer diagnostics before publishing logical completion.
    if (
      !terminated &&
      !replacementFailure &&
      executor.complete &&
      "error" in result &&
      (startupFailure ? !req.runtimeProcess && winner?.kind === "start-failed" : !settled)
    ) {
      attempt(() => executor.diagnostic?.(`${describeWorkerError(result.error)}\n`));
    }
    const released = releaseWorkerResources(replacing, settled, attempt);
    const { descriptorsReleased, filesystemReleased } = released;
    publishCompletion(
      result,
      replacing,
      decision,
      descriptorsReleased && filesystemReleased,
      cleanupErrors,
      attempt,
    );
  };
  const terminalResult = (error: unknown): { code: number; signal?: number } | null => {
    if (error instanceof WasiExit) return { code: error.code };
    const signal =
      error instanceof RuntimeWorkerSignal ||
      (processSignalExit && error instanceof processSignalExit)
        ? error.signal
        : executor.terminalSignal?.(error);
    return signal === undefined ? null : { code: 128 + signal, signal };
  };
  const finishError = (error: unknown): void => {
    if (error instanceof ProcessReplaced) {
      finish({ replaced: true });
    } else if (observer && isProcessExecutionTerminated(error, observer)) {
      terminated = true;
      finish({ code: 0 });
    } else if (observer && observedProcessExit(error, observer)) {
      const result = observedProcessExit(error, observer)!;
      localOutcome = result;
      finish({
        code: waitStatus(result),
        signal: result.kind === "signaled" ? result.code : undefined,
      });
    } else finish(terminalResult(error) ?? { error });
  };
  const onError = (event: WorkerTerminalEvent) => {
    if (observer && isProcessExecutionTerminated(event.error, observer)) {
      terminated = true;
      event.preventDefault();
      finish({ code: 0 });
      return;
    }
    const result = terminalResult(event.error);
    if (result) {
      event.preventDefault();
      finish(result);
    }
  };
  const onRejection = (event: WorkerTerminalEvent) => {
    if (observer && isProcessExecutionTerminated(event.reason, observer)) {
      terminated = true;
      event.preventDefault();
      finish({ code: 0 });
      return;
    }
    const result = terminalResult(event.reason);
    if (result) {
      event.preventDefault();
      finish(result);
    }
  };
  const acquire = <T>(read: () => T): T =>
    observer ? acquireObservedProcess(observer, read) : read();
  const initializeObservation = (): void => {
    // A valid process must publish even its first adapter-import failure to shared state.
    // Keep this synchronous, while still routing a stale incarnation through finish().
    const observation = req.observation ?? req.runtimeProcess;
    try {
      observer = requestProcessObserver(req, executor);
    } catch (error) {
      lastObservationFailure = error;
      throw error;
    }
    checkActive();
    const sharedOutcome = initialProcessOutcome(req, executor, acquire);
    outcome = sharedOutcome || isolated ? outcomeWord(sharedOutcome) : null;
    if (observation && outcome) validateObservationOutcome(observation, outcome);
    if (req.memoryObservation) memorySampler = createWorkerMemorySampler(req.memoryObservation);
  };
  const adoptRuntimeState = (runtime: typeof import("../proc/worker-client.js") | null) => {
    const runtimeState = req.runtimeProcess
      ? acquire(() => runtime!.workerProcessState(req.runtimeProcess!))
      : null;
    if (
      !runtimeState &&
      (executor.interrupt || executor.requestedSignal || executor.signal) &&
      typeof executor.interruptPending !== "function"
    ) {
      throw new TypeError(
        "WorkerExecutor.interruptPending is required for executor-owned signal transports",
      );
    }
    const interrupt =
      runtimeState?.signals.interrupt ??
      (executor.interrupt ? new Int32ArrayConstructor(executor.interrupt) : undefined);
    if (runtimeState) {
      isThreadMember = runtimeState.processKind === "thread";
      outcome = runtimeState.signals.outcome;
      requestedSignal = runtimeState.signals.requestedSignal;
    }
    return { runtimeState, interrupt };
  };
  const executorStartupOptions = (context: WorkerSetupContext<R>) => {
    executor.setup?.(context);
    if (done) return;
    const env = executor.env?.(req) ?? req.env;
    if (done) return;
    const namespaces = executor.namespaces?.(context);
    if (done) return;
    return { env, namespaces };
  };
  const prepareGuestImports = (
    executor: WorkerExecutor<R>,
    bindingsContext: WorkerBindingsContext<R>,
    bindMemory: (memory: WebAssembly.Memory) => void,
  ): WebAssembly.Imports | undefined => {
    // A group member's PIE image imports the shared memory, its own table, bases and stack.
    const imports = wasi!.imports(req.module, groupMember.bindings(req.module));
    // Linking binds WASI views for a real Wasm start section, which runs inside instantiation.
    // Snapshot before a hook can mutate in place; memory replacement cannot preserve those views.
    const memories = executor.imports
      ? WebAssembly.Module.imports(req.module)
          .filter((entry) => entry.kind === "memory")
          .map((entry) => ({ ...entry, memory: imports[entry.module]?.[entry.name] }))
      : undefined;
    // A custom executor may add imports for modules other than req.module. Observe the
    // bootstrap-owned functions before policy hooks, then preserve their complete result.
    const prepared = executor.instantiate
      ? (memorySampler?.imports(req.module, imports) ?? imports)
      : imports;
    const linked = executor.imports?.(prepared, bindingsContext) ?? prepared;
    if (done) return undefined;
    if (memories?.some((entry) => linked[entry.module]?.[entry.name] !== entry.memory)) {
      throw new TypeError("executor imports hook cannot replace imported memory");
    }
    bindImportedMemory(req.module, linked, bindMemory);
    const instanceImports = executor.instantiate
      ? linked
      : (memorySampler?.imports(req.module, linked) ?? linked);
    startStep(memorySampler, "instantiating");
    return instanceImports;
  };
  const bindGuestInstance = (
    instance: WebAssembly.Instance,
    context: WorkerSetupContext<R>,
    bindMemory: (memory: WebAssembly.Memory) => void,
    instantiating: number,
  ): WorkerExecutionContext<R> => {
    checkActive();
    bindMemory(entryMemory(instance, groupMember.memory));
    if (typeof instance.exports._start !== "function")
      throw new ExecutableFormatError("guest has no _start entry point");
    postToHost({ type: "phase", name: "instantiate", duration: perfNow() - instantiating });
    return { ...context, wasi: wasi!, instance, process };
  };
  const launchGuest = (
    executor: WorkerExecutor<R>,
    executionContext: WorkerExecutionContext<R>,
    instance: WebAssembly.Instance,
    enter: () => void,
  ) => {
    checkActive();
    executor.initialize?.(executionContext);
    if (done) return;
    checkActive();
    const exited = wasi!.launch(instance, enter);
    if (addListener) reflectApply(addListener, host, ["error", onError]);
    if (addListener) reflectApply(addListener, host, ["unhandledrejection", onRejection]);
    return { completion: executor.run(executionContext, exited) };
  };
  try {
    initializeObservation();
    graphics = await prepareGraphics(req.graphics, () => boundMemory, checkActive);
    const processModules = loadProcessModules(req.runtimeProcess);
    if (req.startupStderr) {
      const { attachPipeEndpoint } = await import("../proc/pipes.js");
      const endpoint = attachPipeEndpoint(req.startupStderr);
      releaseStartupStderr = () => endpoint.close();
    }
    const runtime = processModules ? await processModules.client : null;
    startStep(memorySampler, "runtime-loaded");
    const { runtimeState, interrupt } = adoptRuntimeState(runtime);
    hostOutput = hostOutputWriter(req.terminalOutput, {
      checkActive: checkIoActive,
      interrupted: () =>
        runtimeState
          ? signalPending(runtimeState.signals)
          : (executor.interruptPending?.() ?? false),
      doorbell: () => postToHost({ type: "terminal-output" }),
    });
    const initial = initialStdio(runtimeState, ownedStdio, checkIoActive, hostOutput);
    const stdio = initial.stdio;
    discardedStdio = initial.discarded;
    // Default terminal descriptions must post directly: routing their callbacks back through
    // the live fd would recurse, or send an inherited terminal into a redirected file.
    const output = (type: "stdout" | "stderr", data: Uint8Array, immediate = false): number => {
      checkIoActive();
      const target = type === "stderr" ? 2 : 1;
      if (hostOutput)
        return immediate ? hostOutput.tryWrite(target, [data]) : hostOutput.write(target, [data]);
      postToHost({ type, data }, [data.buffer as ArrayBuffer]);
      return typedArrayLength(data);
    };
    const write = (type: "stdout" | "stderr", data: Uint8Array, immediate = false): number => {
      if (immediate) checkIoActive();
      else checkActive();
      const fd = type === "stderr" ? 2 : 1;
      if (!wasi) {
        const stream = stdio?.[fd];
        if (stream) return immediate ? (stream.tryWrite?.([data]) ?? -58) : stream.write([data]);
        return output(type, data, immediate);
      }
      const descriptor = wasi.descriptors.get(fd);
      if (!descriptor || (descriptor.rightsBase & (1n << 6n)) === 0n) return -8;
      const resource = descriptor.resource;
      if (resource.kind === "directory") return -31;
      // Like preview1, an empty write neither appends nor moves the shared file cursor.
      if (!data.length) return 0;
      if (resource.kind !== "file")
        return immediate ? (resource.tryWrite?.([data]) ?? -58) : resource.write([data]);
      return writeWorkerFile(fs, resource, data, immediate);
    };
    writeDiagnostic = (data) => {
      diagnosticWrite = true;
      try {
        return write("stderr", data, true);
      } finally {
        diagnosticWrite = false;
      }
    };
    const post = (type: "stdout" | "stderr", data: Uint8Array) => write(type, data) === data.length;
    const identity = createProcessIdentity(runtimeState, req.hostIdentity);
    const context: WorkerSetupContext<R> = {
      identity,
      processIdentity: logicalProcessIdentity(runtimeState),
      request: req,
      notifications,
      signal: cancellation.signal,
      fs,
      isolated,
      outcome,
      interrupt,
      runtimeState,
      checkActive,
      defaultSignal,
      post,
      finish,
    };
    await awaitWorkerLifetime(lifetimeReady, startupCancelled);
    const settings = executorStartupOptions(context);
    if (!settings) return;
    const { env, namespaces } = settings;
    groupMember = await attachGroupMember(req, checkActive, cancellation.signal, runtime);
    startStep(memorySampler, "group-joined");
    // Launch descriptors, snapshotted after bindings and before the guest can open its own.
    let inherited: readonly number[] = [];
    const processImports: Record<string, (...args: number[]) => number | void> = {
      fd_reopen: (
        fd: number,
        oflags: number,
        fdflags: number,
        base: number | bigint,
        out: number,
      ) => {
        checkActive();
        return wasi!.fdReopen(fd, oflags, fdflags, BigInt(base), out);
      },
      fd_kind: (fd) => {
        checkActive();
        return wasi!.descriptors.kind(fd! >>> 0);
      },
      inherited_fd: (index) => {
        checkActive();
        return inherited[index! >>> 0] ?? -44; // WASI ENOENT ends the list
      },
      signal: (signal, mode) => executor.signal?.(signal!, mode!) ?? -52,
      // The mask calls need the kernel's signal cells; without a runtime process they report
      // ENOSYS like `signal`, and a runtime process replaces them below.
      signal_mask: () => -52,
      signal_pending: () => -52,
      // Guest-owned runtime_proc.interrupted remains the cooperative handled-signal probe.
      // Instrumented source checkpoints use the private fatal import below so a pre-existing
      // interrupted import is never rebound to immutable supervisor-outcome semantics.
      interrupted: () => executor.signal?.(0, 0) ?? 0,
      __waffle_fatal: () => {
        if (!observer) return fatalInterrupt(outcome);
        return observedOutcome()?.kind === "signaled" ? localOutcome!.code : 0;
      },
      default_signal: (signal) => {
        try {
          defaultSignal(signal!);
          return 0;
        } catch (error) {
          if (error instanceof ProcessError) return -error.errno;
          throw error;
        }
      },
    };
    const hostCallFd = executor.hostCallFd;
    const reservedFds = bindingTargets(req.runtimeProcess, req.network, hostCallFd);
    const netImports: Record<string, (...args: number[]) => number> = {};
    wasi = new Wasi({
      pid: wasiProcessPid(runtimeState, identity),
      hostCallFd,
      args: req.args,
      env,
      fs,
      preopens: residentPreopens(req.filesystem),
      reservedFds,
      stdio,
      stdout: (data) => {
        output("stdout", data);
      },
      stderr: (data) => {
        output("stderr", data);
      },
      diagnostic: (data) => {
        post("stderr", data);
      },
      sleep: (ms) => {
        checkActive();
        if (ms > 0) {
          assertTerminalWaitAllowed();
          if (sleepCell) atomicsWait(sleepCell, 0, 0, ms);
          else {
            const end = perfNow() + ms;
            while (perfNow() < end) {
              /* worker-local spin */
            }
          }
        }
        checkActive();
      },
      checkActive,
      interrupt,
      interruptPending: workerSignalProbe(runtimeState, executor),
      wait: (word, expected, ms) => {
        checkActive();
        assertTerminalWaitAllowed();
        controlWait(word, 0, expected, ms);
        checkActive();
      },
      namespaces: {
        ...namespaces,
        ...groupMember.namespaces,
        ...graphics?.imports,
        runtime_net: netImports,
        runtime_proc: processImports,
      },
      trace: req.trace ? (line) => console.debug(`[wasi] ${line}`) : undefined,
    });
    kernelSockets = await prepareKernelSockets({
      socketLane: req.socketLane,
      netImports,
      host: fs,
      descriptors: wasi.descriptors,
      hostCallFd,
      getMemory: () => boundMemory,
      checkActive,
      interruptPending: workerSignalProbe(runtimeState, executor),
      isThreadMember,
      runtimeState,
      defaultSignal,
    });
    const bindMemory = (memory: WebAssembly.Memory) => {
      checkActive();
      if (boundMemory && boundMemory !== memory)
        throw new ExecutableFormatError("executor cannot replace bound process memory");
      wasi!.bindMemory(memory);
      boundMemory = memory;
      memorySampler?.bind(memory);
    };
    const bindingsContext: WorkerBindingsContext<R> = { ...context, wasi };
    if (req.runtimeProcess) {
      const [
        { createFilesystemDescriptorCodec },
        { WorkerPipeHost },
        { ProcessABI, ProcessSignalExit },
        { createRuntimeTerminalCodec },
      ] = await processModules!.host;
      startStep(memorySampler, "modules-loaded");
      processSignalExit = ProcessSignalExit;
      const clientOptions = processBindingOptions(
        {
          fs,
          transport: req.runtimeProcess,
          wasi,
          executor,
          discardedStdio,
          hostOutput,
          output,
          cancellation,
          allocateShared,
          postMessage: (message) => postToHost(message),
          checkActive,
          checkIoActive,
          onExecCommit: (handoff) => {
            execHandoff = handoff;
          },
          onThreadSpawn: () => {
            hasSpawnedThread = true;
          },
          ttyTransport: () => runtimeProcess!.ttyTransport(),
          importSocket: socketImporter(kernelSockets),
          ...(req.processOwner ? { processOwner: req.processOwner } : {}),
        },
        {
          WorkerPipeHost,
          createFilesystemDescriptorCodec,
          createRuntimeTerminalCodec,
          workerProcessPipeRegistry: runtime!.workerProcessPipeRegistry,
          workerProcessTtyTable: runtime!.workerProcessTtyTable,
          ownerAttachmentPort: runtime!.ownerAttachmentPort,
        },
      );
      const descriptors = clientOptions.descriptors;
      runtimeProcess = acquire(() => new runtime!.WorkerProcessClient(clientOptions));
      // Record original default-terminal destinations before the hook moves/closes any fd.
      executor.beforeBindings?.(bindingsContext);
      if (done) return;
      adoptStdio(wasi.descriptors, discardedStdio);
      startStep(memorySampler, "installing-bindings");
      runtimeProcess.installBindings();
      startStep(memorySampler, "bindings-installed");
      const { observedPoll, wait } = processPollWait(recording, {
        entered: () => started,
        memory: () => boundMemory,
        descriptors,
        checkActive,
      });
      process = new ProcessABI({
        memory: () => {
          checkActive();
          if (!boundMemory) throw new ExecutableFormatError("process memory is not bound");
          return boundMemory;
        },
        descriptors: wasi.descriptors,
        fs,
        pid: runtimeProcess.pid,
        processIdentity: runtimeProcess.processIdentity,
        service: runtimeProcess,
        signals: runtimeProcess.signals,
        wake: runtimeProcess.wake,
        futexReady: groupMember.watchReady,
        threadMember: isThreadMember,
        createPipe: () => runtimeProcess!.createPipe(),
        wait,
      });
      installProcessImports(processImports, process.imports, checkActive, observedPoll);
    } else {
      executor.beforeBindings?.(bindingsContext);
      if (done) return;
    }
    if (req.network?.sockets.length) {
      const { attachPreview1Sockets } = await import("./preview1-socket.js");
      checkActive();
      socketNetwork = attachPreview1Sockets(req.network, checkActive, socketWait(checkActive));
      socketNetwork.install(wasi.descriptors, checkIoActive);
    }
    const enter = () => {
      checkActive();
      let committed = true;
      if (runtimeProcess) committed = runtimeProcess.started();
      else if (outcome) committed = markStarted(outcome);
      if (!committed) checkActive();
      releaseStartupStderr?.();
      started = true;
    };
    if (executor.kind === "host") {
      // No realm error listeners: finish() reaps the identity, which only run() may allow
      // after it has stopped its helpers. Errors outside run() stay worker failures.
      finish({ code: await executor.run(hostProgramContext(bindingsContext, bindMemory, enter)) });
      return;
    }
    if (wasi.needsFilesystemExtension(req.module)) {
      const { installLibcProfile } = await import("../core/wasi/libc-profile.js");
      checkActive();
      installLibcProfile(wasi);
    }
    inherited = wasi.descriptors.inheritable();
    const instantiating = perfNow();
    const instanceImports = prepareGuestImports(executor, bindingsContext, bindMemory);
    if (instanceImports === undefined) return;
    const instance = executor.instantiate
      ? await Promise.race([
          executor.instantiate(instanceImports, { ...bindingsContext, bindMemory }),
          startupCancelled.then(() => {
            checkActive();
            throw new Error("startup cancelled");
          }),
        ])
      : new WebAssembly.Instance(req.module, instanceImports);
    if (done) return;
    const executionContext = bindGuestInstance(instance, context, bindMemory, instantiating);
    await Promise.race([executor.instantiated?.(executionContext), startupCancelled]);
    if (done) return;
    const launched = launchGuest(executor, executionContext, instance, enter);
    if (!launched) return;
    const { completion } = launched;
    // Synchronous commands claim their result before guest-scheduled microtasks can run.
    finish({ code: typeof completion === "number" ? completion : await completion });
  } catch (error) {
    finishError(error);
  } finally {
    try {
      await pendingFinish;
    } finally {
      if (removeListener) reflectApply(removeListener, host, ["error", onError]);
      if (removeListener) reflectApply(removeListener, host, ["unhandledrejection", onRejection]);
    }
  }
}

async function captureOperations(
  binding: GuestOperationBinding,
  _filesystem: FilesystemConnection,
  _entered: () => boolean,
) {
  try {
    const { createOperationWriters, observePipePoll } = await import("./operations/guest.js");
    const { pipe } = createOperationWriters(binding);
    return { observePipePoll, writer: pipe };
  } catch {
    return undefined;
  }
}

type PipeObserver = typeof import("./operations/guest.js").observePipePoll;
function processPollWait(
  recording: Awaited<ReturnType<typeof captureOperations>>,
  options: Omit<Parameters<PipeObserver>[0], "writer" | "stopped">,
) {
  const observedPoll = recording && setupPipeObservation(recording, options);
  const { checkActive } = options;
  return {
    observedPoll,
    wait:
      observedPoll?.wait ??
      ((ms: number, word: Int32Array, expected: number) => {
        checkActive();
        assertTerminalWaitAllowed();
        controlWait(word, 0, expected, ms);
        checkActive();
      }),
  };
}

function setupPipeObservation(
  recording: NonNullable<Awaited<ReturnType<typeof captureOperations>>>,
  options: Omit<Parameters<PipeObserver>[0], "writer" | "stopped">,
): ReturnType<PipeObserver> | undefined {
  const { observePipePoll, writer } = recording;
  try {
    return observePipePoll({
      ...options,
      writer,
      stopped: (error) => isInstance(error, WasiExit) || isInstance(error, RuntimeWorkerSignal),
    });
  } catch {
    return;
  }
}

// Iovec and nwritten in the first page, payload in the second.
const HOST_PAYLOAD = 65536;

/** Binds the private memory and commits process entry; the caller runs the program next. */
function hostProgramContext<R extends RuntimeWorkerRequest>(
  context: WorkerBindingsContext<R>,
  bindMemory: (memory: WebAssembly.Memory) => void,
  enter: () => void,
): HostProgramContext<R> {
  const { wasi, fs, checkActive } = context;
  const cwd = context.request.runtimeProcess?.cwd ?? "/";
  const memory = allocateHostProgramMemory(context.request.controlGrant);
  bindMemory(memory);
  enter();
  const buffer = wasmMemoryBuffer(memory);
  const view = new DataViewConstructor(buffer);
  const payload = new Uint8ArrayConstructor(buffer, HOST_PAYLOAD, HOST_PAYLOAD);
  const write = (fd: number, bytes: Uint8Array): number => {
    const length = typedArrayLength(bytes);
    for (let offset = 0; offset < length;) {
      checkActive();
      const count = Math.min(HOST_PAYLOAD, length - offset);
      typedArraySet(payload, typedArraySubarray(bytes, offset, offset + count));
      dataViewSetUint32(view, 0, HOST_PAYLOAD, true);
      dataViewSetUint32(view, 4, count, true);
      const errno = wasi.fdWrite(fd, 0, 1, 8);
      if (errno !== 0) return -errno;
      const written = dataViewGetUint32(view, 8, true);
      if (written === 0) return -WASI_EIO;
      offset += written;
    }
    return length;
  };
  const open = (path: string): HostOpenFile | number => {
    checkActive();
    const root = wasi.descriptors.rootPreopen();
    if (root?.resource.kind !== "directory") return -WASI_ENOTCAPABLE;
    const absolute = path.startsWith("/") ? path : `${cwd}/${path}`;
    const relative = absolute.replace(/^\/+/, "") || ".";
    const resolved = fs.resolve(root.resource.handle, relative, true);
    if (typeof resolved === "number") return -resolved;
    if (resolved.node === undefined) return -WASI_ENOENT;
    const handle = resolved.node;
    fs.retain(handle);
    try {
      const stat = fs.stat(handle);
      if (stat.kind === "file" || stat.kind === "directory")
        return { handle, kind: stat.kind, size: stat.size };
    } catch (error) {
      fs.release(handle);
      throw error;
    }
    fs.release(handle);
    return -WASI_ENOTCAPABLE;
  };
  return { ...context, cwd, write, open };
}

type GroupAttachment = Pick<GroupMember, "namespaces" | "dispose"> & {
  readonly memory?: WebAssembly.Memory;
  readonly watchReady?: GroupMember["watchReady"];
  bindings(module: WebAssembly.Module): ReturnType<GroupMember["bindings"]> | undefined;
};
const noGroup: GroupAttachment = {
  namespaces: {},
  bindings: () => undefined,
  dispose() {},
};

/** Members load the group module only when the broker admitted them to a group. */
async function attachGroupMember(
  req: RuntimeWorkerRequest,
  checkActive: () => void,
  signal: AbortSignal,
  runtime: typeof import("../proc/worker-client.js") | null,
): Promise<GroupAttachment> {
  if (!req.memoryGroup) return noGroup;
  // Only the link loader admits group images: it rejects raw memory.grow and memory exports,
  // so every byte of group backing is charged by the owner (W3).
  if (!("linkPlan" in req))
    throw new ExecutableFormatError("memory group members load through waffle/link plans");
  const { createGroupMember, holdMemberLifetime } = await import("../group/member.js");
  // Before any guest code: the owner reuses this member's pages only once these prove its exit.
  // A cancelled startup unwinds as the outcome it claimed, like any other startup step.
  try {
    await holdMemberLifetime(req.memoryGroup, signal);
  } catch (error) {
    checkActive();
    throw error;
  }
  const transport = req.runtimeProcess;
  return createGroupMember(req.memoryGroup, {
    checkActive,
    wake: transport && runtime ? () => runtime.wakeWorkerProcess(transport) : undefined,
  });
}

function writeWorkerFile(
  fs: FilesystemClient,
  resource: { readonly handle: number; readonly append: boolean },
  data: Uint8Array,
  immediate: boolean,
): number {
  let isAppend = resource.append;
  try {
    const liveFlags = fs.getFileFlags(resource.handle);
    if (liveFlags !== undefined) isAppend = (liveFlags & 1) !== 0;
  } catch (error) {
    return -fsErrno(error);
  }
  if (!isAppend)
    return immediate ? fs.tryWrite(resource.handle, [data]) : fs.write(resource.handle, [data]);
  const result = immediate
    ? fs.tryAppend(resource.handle, [data])
    : fs.append(resource.handle, [data]);
  return typeof result === "number" ? result : result.written;
}

/** A group member's PIE image imports its memory instead of exporting one. */
function entryMemory(
  instance: WebAssembly.Instance,
  imported: WebAssembly.Memory | undefined,
): WebAssembly.Memory {
  const memory = instance.exports.memory;
  if (memory instanceof WebAssembly.Memory) return memory;
  if (imported) return imported;
  throw new ExecutableFormatError("guest has no memory");
}

/** Plain preview1 commands have no engine, native slots or module-cache policy. */

async function prepareGraphics(
  connection: GraphicsConnection | undefined,
  memory: () => WebAssembly.Memory | undefined,
  live: () => void,
) {
  if (!connection) return undefined;
  const { createGraphicsGuest } = await import("./gpu/guest.js");
  live();
  return createGraphicsGuest(
    connection,
    () => {
      const value = memory();
      if (!value) throw new ExecutableFormatError("Graphics memory is not bound");
      return value;
    },
    live,
  );
}
