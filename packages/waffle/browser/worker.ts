import { memoryPublisher } from "../proc/directory/memory-pages.js"
import { WasmImportModule, WasmJsKind, WasmWaitImport } from "../memory/wasm-format.js"
import { preview1Executor, resolvePreview1Executor } from "./worker/preview1.js"
import { relayedPipeWait } from "./worker/relayed-pipe-wait.js"
import { loadRelays } from "./worker/relays.js"
import {
  imageSignalClaim,
  runThreadEntry,
  threadSpawnNamespace,
  withThreadSpawn,
} from "./worker/thread-entry.js"
export { preview1Executor } from "./worker/preview1.js"

import {
  captureProcessObserver,
  validateObservationOutcome,
  validateObservationDirectory,
  checkProcessObservation,
  acquireObservedProcess,
  isProcessExecutionTerminated,
  observedProcessExit,
  type ProcessObserver,
} from "../proc/observation.js"
import type { GraphicsConnection } from "./display/protocol.js"
import {
  allocateSharedControl,
  createSharedControlAllocator,
  installSharedControlAllocator,
} from "../memory/control.js"
import {
  adoptStdio,
  attachWorkerSockets,
  bindingTargets,
  captureNetworkPort,
  captureOperations,
  createRaiseSigpipe,
  createWorkerTtyDeviceOpener,
  createWorkerWasi,
  detachTerminalListeners,
  disposeKernelSockets,
  installProcessImports,
  installWorkerLibcProfile,
  prepareKernelSockets,
  processBindingOptions,
  processPollWait,
  socketImporter,
  workerSignalProbe,
  type ExecDescriptorHandoff,
} from "./worker/process-bindings.js"
import { bindImportedMemory, createWorkerMemorySampler, startStep } from "./worker/memory.js"
import {
  WorkerForkController,
  createWorkerSignalView,
  hasNonEmptyRecord,
} from "./worker/fork-controller.js"
import {
  createFatalCheckpoint,
  createStandaloneProcImports,
} from "./worker/standalone-proc-imports.js"
import { SignalDispatcher } from "../proc/abi/signal-dispatcher.js"
import { NotificationWaitScope } from "./notification-wait.js"
import type { NotificationConnection } from "./notification-relay.js"
import { createProcessIdentity } from "./process-context.js"
import { hostProgramContext } from "./worker/host-program.js"
import { ProcessReplaced } from "../proc/exec.js"
import { directoryState, isCollectedProcess, wakeDirectory } from "../proc/directory.js"
import { isArbiterExiting } from "../proc/directory/arbiter.js"
import { awaitImageStart } from "./worker/start-permit.js"
import {
  attachGroupMember,
  createJobStopController,
  startWorkerClock,
  entryMemory,
  instantiateGuestModule,
  noGroup,
  writeWorkerFile,
  type GroupAttachment,
} from "./worker/job-stop.js"
import { fatalInterrupt } from "../interrupt/check.js"
import { type ControlCells, controlLoad, controlWait } from "../proc/control.js"
import {
  reviveOutcome,
  type OutcomeWord,
  claimOutcome,
  outcomeWord,
  processOutcome,
  readOutcome,
  markStarted,
  waitStatus,
} from "../proc/outcome.js"
// Process bootstrap shared by preview1 commands and injected guest executors.
import {
  ProcessExitKind,
  checkedSignal,
  ProcessErrno,
  ProcessError,
  type ProcessExit,
  ObservationSourceKind,
} from "../proc/types.js"
import { defaultSignalTerminates, stopsByDefault } from "../proc/signals.js"
import {
  VfsRuntimeClient as FilesystemClient,
  type RelayedEndpointsLoader,
  type RelayedSyntheticFilesLoader,
  isVfsIdentityRevoked as isRevoked,
  revokeVfsIdentity as revokeFilesystem,
} from "../vfs/runtime-bridge.js"
import { type Wasi, WasiExit, type Stream } from "../core/index.js"
import type { TerminalOutputWriter } from "./terminal-output.js"
import {
  closeDiscardedStdio,
  disposeProcessDescriptors,
  hostOutputWriter,
  initialStdio,
  ownedStreams,
  type PosixTeardownMode,
  PosixTeardownKind,
} from "./worker/stdio.js"
import type { ProcessABI, SecondaryTask } from "../proc/abi.js"

import { ExecutableFormatError } from "../proc/start-failure.js"

import type { WorkerProcessClient } from "../proc/worker-client.js"
import type { SupervisedWaitImage } from "./worker/supervised-waits.js"

function pollWasmFatal(
  observer: ProcessObserver | undefined,
  outcome: OutcomeWord | null,
  localOutcome: ProcessExit | null,
  observedOutcome: () => ProcessExit | null,
  isRetired: () => boolean,
): number {
  if (!observer) {
    const code = fatalInterrupt(outcome)
    if (code !== 0) return code
    const settled = outcome ? readOutcome(outcome) : localOutcome
    if (settled) throw new WasiExit(waitStatus(settled))
    if (isRetired()) throw new WasiExit(1)
    return 0
  }
  const settled = observedOutcome()
  if (settled?.kind === ProcessExitKind.SIGNALED) return settled.code
  if (settled) throw new WasiExit(waitStatus(settled))
  if (isRetired()) throw new WasiExit(1)
  return 0
}

async function prepareGraphics(
  connection: GraphicsConnection | undefined,
  memory: () => WebAssembly.Memory | undefined,
  live: () => void,
) {
  if (!connection) return undefined
  const { createGraphicsGuest } = await import("./gpu/guest.js")
  live()
  return createGraphicsGuest(
    connection,
    () => {
      const value = memory()
      if (!value) throw new ExecutableFormatError("Graphics memory is not bound")
      return value
    },
    live,
  )
}
import {
  closePort,
  Int32ArrayConstructor,
  SharedArrayBufferConstructor,
  typedArrayLength,
  reflectApply,
  SetConstructor,
} from "../proc/intrinsics.ts"
import type { GuestOperationBinding, ObservedPreview1Bootstrap } from "./operations/protocol.js"
import { claimBootstrap } from "../core/control/bootstrap-claim.ts"
import { parkLaneStopAck } from "../core/control/park-lane.ts"

import { awaitWorkerLifetime, startWorkerLifetime } from "../core/worker-exit-lock.js"
import { NodeKinds } from "../core/node-kinds.js"
import { OutputStream, WorkerMessageType } from "./worker/message-types.js"
import {
  describeWorkerError,
  workerCompletionMessage,
  workerFinishResult,
  writeRuntimeDiagnostic,
} from "./worker/completion.js"
import {
  RuntimeWorkerSignal,
  type HostProgramExecutor,
  type RuntimeWorkerHost,
  type RuntimeWorkerMessage,
  type RuntimeWorkerRequest,
  type RuntimeWorkerState,
  type SleepMode,
  type WorkerBindingsContext,
  type WorkerExecutionContext,
  type WorkerExecutor,
  type WorkerResult,
  type WorkerSetupContext,
  type WorkerTerminalEvent,
} from "./worker/contracts.js"
export { describeWorkerError } from "./worker/completion.js"
export {
  RuntimeWorkerSignal,
  type HostProgramExecutor,
  type RuntimeWorkerHost,
  type RuntimeWorkerMessage,
  type RuntimeWorkerRequest,
  type RuntimeWorkerState,
  type WorkerBindingsContext,
  type WorkerExecutionContext,
  type WorkerExecutor,
  type WorkerResult,
  type WorkerSetupContext,
} from "./worker/contracts.js"

/**
 * An image registered with a process owner runs no guest code before the owner grants its start
 * permit and the image's own read of its epoch confirms the grant. A refusal while the process
 * exits leaves the outcome to the exit's claimant.
 */
function startPermitted(
  req: RuntimeWorkerRequest,
  runtimeState: RuntimeWorkerState | null,
  checkFatal: () => void,
  secondaryTask: SecondaryTask | undefined,
): boolean {
  if (req.threadEntry && (!req.runtimeProcess || !req.parkLane || !req.processOwner))
    throw new Error("secondary thread requires a process and an owner start permit")
  if (!req.parkLane || !req.processOwner) return true
  const stopped = () => {
    checkFatal()
    return false
  }
  const epoch =
    runtimeState && req.runtimeProcess
      ? { row: runtimeState, generation: req.runtimeProcess.generation }
      : undefined
  if (awaitImageStart(req.parkLane, epoch, stopped)) {
    secondaryTask?.bind(req.parkLane)
    return true
  }
  checkFatal()
  if (runtimeState && isArbiterExiting(runtimeState.signals.arbiter)) return false
  throw new Error("the process owner refused this image's start")
}
function logicalProcessIdentity(state: RuntimeWorkerState | null) {
  return state?.processIdentity ?? null
}

// Keep the native clock before an executor can install guest-side globals.
const perfNow = performance.now.bind(performance)
// The default Worker host is guest-visible. Capture its native hooks at module load;
// explicit embedding hosts supply trusted callbacks, captured once at bootstrap entry.
const defaultPostMessage = globalThis.postMessage
const defaultAddEventListener = globalThis.addEventListener
const defaultRemoveEventListener = globalThis.removeEventListener

function createSleepCell(host: RuntimeWorkerHost): Int32Array | null {
  if (!host.crossOriginIsolated || typeof SharedArrayBufferConstructor !== "function") return null
  return new Int32ArrayConstructor(allocateSharedControl(Int32ArrayConstructor.BYTES_PER_ELEMENT))
}

function captureWorkerHost(host: RuntimeWorkerHost) {
  const postMethod = host === globalThis ? defaultPostMessage : host.postMessage
  const addListener = host === globalThis ? defaultAddEventListener : host.addEventListener
  const removeListener = host === globalThis ? defaultRemoveEventListener : host.removeEventListener
  const postToHost = (message: RuntimeWorkerMessage, transfer?: Transferable[]) => {
    reflectApply(postMethod, host, transfer ? [message, transfer] : [message])
  }
  return { postToHost, addListener, removeListener }
}

function startupControl(connection: NotificationConnection | undefined, fs: FilesystemClient) {
  const cancellation = new AbortController()
  const notifications = connection ? new NotificationWaitScope(connection, fs) : undefined
  let cancelStartup!: () => void
  const startupCancelled = new Promise<void>((resolve) => {
    cancelStartup = resolve
  })
  void notifications?.closed.then(() => {
    cancellation.abort()
    cancelStartup()
  })
  return { cancellation, notifications, startupCancelled, cancelStartup }
}

/**
 * The modules a runtime process needs, all requested at once: awaiting them one by one costs a
 * fetch round trip each. Each group is still awaited where it is first used, so a failure keeps
 * its original place in startup, and never surfaces as an unhandled rejection in the meantime.
 */
function loadProcessModules(req: RuntimeWorkerRequest) {
  if (!req.runtimeProcess) return null
  const client = import("../proc/worker-client.js")
  const host = Promise.all([
    req.sharedMemory ? import("../proc/tty/relayed.js") : undefined,
    import("../proc/filesystem-codec.js"),
    import("../proc/worker-pipes.js"),
    import("../proc/abi.js"),
    import("./runtime-terminals.js"),
  ])
  client.catch(() => {})
  host.catch(() => {})
  return { client, host }
}

/**
 * The supervised-wait front-end, loaded only for a module the interrupt rewriter gave
 * `__waffle_wait32/64`, and bound to the image's park lane.
 */
function loadSupervisedWaits(req: RuntimeWorkerRequest) {
  const imported = WebAssembly.Module.imports(req.module).some(
    (entry) =>
      entry.module === WasmImportModule.RuntimeProc && entry.name === WasmWaitImport.Wait32,
  )
  if (!imported) return undefined
  const parkLane = req.parkLane
  if (!parkLane) throw new ExecutableFormatError("supervised waits require the image's park lane")
  const loading = import("./worker/supervised-waits.js").then(
    ({ createFrontEndWaitImports }) =>
      (image: Omit<SupervisedWaitImage, "parkLane">) =>
        createFrontEndWaitImports({ ...image, parkLane }),
  )
  loading.catch(() => {})
  return loading
}

/** `runtime_proc` functions: i32 and i64 parameters, and an i32 result or none. */
type ProcessImportTarget = Record<string, (...args: never[]) => number | void>

/** Add the loaded supervised waits to the image's `runtime_proc` imports, before linking. */
async function installSupervisedWaits(
  loading: ReturnType<typeof loadSupervisedWaits>,
  processImports: ProcessImportTarget,
  image: Omit<SupervisedWaitImage, "parkLane">,
): Promise<void> {
  if (!loading) return
  const waits = (await loading)(image)
  processImports[WasmWaitImport.Wait32] = waits[WasmWaitImport.Wait32]
  processImports[WasmWaitImport.Wait64] = waits[WasmWaitImport.Wait64]
}

function initialProcessOutcome<R extends RuntimeWorkerRequest>(
  request: R,
  executor: WorkerExecutor<R> | HostProgramExecutor<R>,
  acquire: <T>(read: () => T) => T,
): OutcomeWord | SharedArrayBuffer | undefined {
  if (request.runtimeProcess)
    return acquire(() => directoryState(request.runtimeProcess!)).signals.outcome
  if (request.outcome !== undefined) return reviveOutcome(request.outcome)
  if (executor.outcome !== undefined) return executor.outcome
  if (request.observation?.kind === ObservationSourceKind.STANDALONE)
    return reviveOutcome(request.observation.source)
  const observation = request.observation
  if (observation?.kind === NodeKinds.DIRECTORY)
    return acquire(() => directoryState(observation)).signals.outcome
  return undefined
}

function requestProcessObserver<R extends RuntimeWorkerRequest>(
  request: R,
  executor: WorkerExecutor<R> | HostProgramExecutor<R>,
): ProcessObserver | undefined {
  const observation = request.observation ?? request.runtimeProcess
  if (!observation) return
  if (request.runtimeProcess) validateObservationDirectory(observation, request.runtimeProcess)
  if (request.outcome !== undefined)
    validateObservationOutcome(observation, reviveOutcome(request.outcome))
  if (executor.outcome !== undefined)
    validateObservationOutcome(observation, outcomeWord(executor.outcome))
  return captureProcessObserver(observation)
}

function closeOptionalPort(port: MessagePort | undefined): void {
  if (port) closePort(port)
}

/** What a bootstrap loads, replaceable where it runs in-process. */
export interface WorkerBootstrapLoads {
  /** The pipe-end relay's chunk; the production import by default. */
  readonly loadRelay?: RelayedEndpointsLoader
  /** The synthetic-file relay's chunk, which a process Worker never loads by default. */
  readonly loadSyntheticRelay?: RelayedSyntheticFilesLoader
}

/** Instantiate one process using explicit capabilities; never creates a page runtime. */
export function bootstrap<R extends RuntimeWorkerRequest>(
  req: R,
  executor: WorkerExecutor<R> | HostProgramExecutor<R>,
  host: RuntimeWorkerHost = globalThis as unknown as RuntimeWorkerHost,
  loads: WorkerBootstrapLoads = {},
): Promise<void> {
  return bootstrapWorker(req, executor, host, undefined, loads)
}

export async function bootstrapPreview1(request: RuntimeWorkerRequest): Promise<void> {
  return bootstrap(request, await preview1BootstrapExecutor(request))
}

async function preview1BootstrapExecutor(request: RuntimeWorkerRequest): Promise<WorkerExecutor> {
  try {
    return await resolvePreview1Executor(request)
  } catch (error) {
    return {
      ...preview1Executor,
      setup() {
        throw error
      },
    }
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
  )
}

async function bootstrapWorker<R extends RuntimeWorkerRequest>(
  req: R,
  executor: WorkerExecutor<R> | HostProgramExecutor<R>,
  host: RuntimeWorkerHost,
  operations?: GuestOperationBinding,
  loads: WorkerBootstrapLoads = {},
): Promise<void> {
  // A Worker the broker already retired is being terminated: it must not report or enter.
  if (!claimBootstrap(req.runtimeProcess)) return
  const hooks = captureWorkerHost(host)
  if (!req.controlGrant) throw new TypeError("Worker bootstrap requires a shared control grant")
  const allocateShared = createSharedControlAllocator(req.controlGrant, (buffer) =>
    hooks.postToHost({ type: WorkerMessageType.SHARED_CONTROL_ALLOCATION, buffer }),
  )
  const restoreAllocator = installSharedControlAllocator(allocateShared)
  try {
    await bootstrapAllocated(req, executor, host, hooks, allocateShared, operations, loads)
  } finally {
    restoreAllocator()
  }
}
async function bootstrapAllocated<R extends RuntimeWorkerRequest>(
  req: R,
  executor: WorkerExecutor<R> | HostProgramExecutor<R>,
  host: RuntimeWorkerHost,
  { postToHost, addListener, removeListener }: ReturnType<typeof captureWorkerHost>,
  allocateShared: (length: number) => SharedArrayBuffer,
  operations: GuestOperationBinding | undefined,
  loads: WorkerBootstrapLoads,
): Promise<void> {
  postToHost({ type: WorkerMessageType.PHASE, name: "worker-start", duration: 0 })
  const lifetimeReady = startWorkerLifetime(req.lifetime, postToHost)
  let started = false
  let siblingGranted = false
  const recording = operations ? await captureOperations(operations) : undefined
  const threadPark = req.parkLane ? new Int32ArrayConstructor(req.parkLane, 0, 1) : undefined
  const fs = new FilesystemClient(req.filesystem, threadPark, {
    loadRelay: loads.loadRelay,
    loadSyntheticRelay: loads.loadSyntheticRelay,
  })
  // The relays load beside the rest of bootstrap and install before the first adoption.
  const relays = loadRelays(fs, req.sharedMemory !== undefined)
  relays.catch(() => {})
  const { cancellation, notifications, startupCancelled, cancelStartup } = startupControl(
    req.notifications,
    fs,
  )
  let runtimeProcess: WorkerProcessClient | null = null
  let isThreadMember = false
  let hasSpawnedThread = false
  let execHandoff: ExecDescriptorHandoff | undefined
  let process: ProcessABI | undefined
  let forkController: WorkerForkController | undefined
  let signalDispatcher: SignalDispatcher | undefined
  let processSignalExit: typeof import("../proc/abi.js").ProcessSignalExit | undefined
  let discardedStdio: Stream[] = []
  const sleepCell = threadPark ?? createSleepCell(host)
  const isolated = sleepCell !== null
  const sleepMode: SleepMode = sleepCell ? "atomics" : "busy-wait"
  // A delayed physical Worker can start after its process incarnation was collected.
  // Acquire shared authority inside the cleanup boundary, not after opening fs but before try.
  let outcome: OutcomeWord | null = null
  let observer: ProcessObserver | undefined
  let terminated = false
  let lastObservationFailure: unknown
  let diagnosticWrite = false
  let requestedSignal: ControlCells | undefined = executor.requestedSignal
    ? new Int32ArrayConstructor(executor.requestedSignal)
    : undefined
  const revoked = () => isRevoked(req.filesystem)
  let localOutcome: ProcessExit | null = null
  const checkFatal = () => {
    const retired = revoked() || cancellation.signal.aborted
    const winner = observedOutcome()
    if (winner?.kind === ProcessExitKind.SIGNALED) defaultSignal(winner.code)
    if (winner) throw new WasiExit(waitStatus(winner))
    if (retired) throw new WasiExit(1)
  }
  const jobStop = createJobStopController(
    req.processOwner?.doorbell,
    () => started || siblingGranted,
    checkFatal,
    req.processOwner?.kick,
  )
  const isJobStopped = () => jobStop.isStopped()
  const parkWhileJobStopped = () => jobStop.parkWhileStopped()
  const detachCollectedProcess = (error: unknown): void => {
    if (!isCollectedProcess(error)) throw error
    if (observer) {
      const selected = checkProcessObservation(observer)
      if (!selected) throw error
      localOutcome = selected
    }
    // Shared authority can disappear during asynchronous adapter loading, too. Only local
    // cleanup/reporting remains valid; never send an exit for the slot's new incarnation.
    outcome = null
    runtimeProcess = null
    requestedSignal = undefined
    jobStop.clear()
  }
  const observedOutcome = (): ProcessExit | null => {
    if (!observer) return localOutcome ?? (outcome ? readOutcome(outcome) : null)
    try {
      const selected = checkProcessObservation(observer)
      if (selected) localOutcome = selected
      return selected
    } catch (error) {
      lastObservationFailure = error
      throw error
    }
  }
  const claim = (result: Pick<ProcessExit, "kind" | "code">, diagnostic?: string): ProcessExit => {
    const selected = observedOutcome()
    if (selected) return selected
    try {
      if (outcome) {
        localOutcome = claimOutcome(outcome, result, undefined, diagnostic)
        if (req.runtimeProcess) wakeDirectory(req.runtimeProcess.directory)
        return localOutcome
      }
    } catch (error) {
      detachCollectedProcess(error)
    }
    return (localOutcome ??= processOutcome(result))
  }
  const defaultSignal = (signal: number): void => {
    checkedSignal(signal)
    const settled = observedOutcome()
    const killed = !settled && requestedSignal && controlLoad(requestedSignal, 0) === 9
    if (!settled && !killed && !defaultSignalTerminates(signal)) {
      if (stopsByDefault(signal))
        throw new ProcessError(ProcessErrno.NOTSUP, "stop signals require a process owner")
      return
    }
    const winner = settled ?? claim({ kind: ProcessExitKind.SIGNALED, code: killed ? 9 : signal })
    if (winner.kind !== ProcessExitKind.SIGNALED) throw new WasiExit(waitStatus(winner))
    localOutcome = winner
    if (runtimeProcess && !runtimeProcess.completeSelectedOutcome(winner)) {
      outcome = null
      runtimeProcess = null
      requestedSignal = undefined
      jobStop.clear()
    }
    revokeFilesystem(fs.connection)
    // Logical death is not an acknowledgement that filesystem references were released.
    if (!outcome && winner.kind === ProcessExitKind.SIGNALED)
      postToHost({ type: WorkerMessageType.DEFAULT_SIGNAL, signal: winner.code })
    if (executor.signalError) return executor.signalError(winner.code)
    throw new RuntimeWorkerSignal(winner.code)
  }
  const outcomeSettled = (): boolean => {
    try {
      return (outcome ? readOutcome(outcome) : localOutcome) !== null
    } catch {
      return true
    }
  }
  const checkActive = () => {
    checkFatal()
    parkWhileJobStopped()
    checkFatal()
  }
  // Only the synchronous host-authored diagnostic write may use still-owned I/O after its
  // terminal claim. Guest calls remain guarded, and revocation still retires that authority.
  const checkIoActive = () => {
    if (!diagnosticWrite) {
      checkActive()
      return
    }
    if (revoked()) throw new WasiExit(1)
  }
  // Ownership begins before setup/namespaces can fail or finish the process.
  const ownedStdio = executor.stdio ? { ...executor.stdio } : undefined
  let wasi: Wasi | null = null
  let hostOutput: TerminalOutputWriter | undefined
  let memorySampler: ReturnType<typeof createWorkerMemorySampler> | undefined
  let groupMember: GroupAttachment = noGroup
  let stopClock: (() => void) | undefined
  let done = false
  let socketNetwork:
    | ReturnType<(typeof import("./preview1-socket.js"))["attachPreview1Sockets"]>
    | undefined
  let kernelSockets:
    | ReturnType<(typeof import("./worker/socket-abi.js"))["attachKernelSockets"]>
    | undefined
  const releaseNetworkPort = captureNetworkPort(req.network)
  const releaseSocketLanePort = captureNetworkPort(req.socketLane)
  const releaseGraphicsPort = captureNetworkPort(req.graphics)
  // Import/capture before executor hooks or guest entry can poison builtins.
  let boundMemory: WebAssembly.Memory | undefined
  let graphics: ReturnType<(typeof import("./gpu/guest.js"))["createGraphicsGuest"]> | undefined
  let writeDiagnostic: ((data: Uint8Array) => number) | undefined
  let pendingFinish: Promise<void> | undefined
  const finish = (result: WorkerResult): void => {
    if (done) return
    done = true
    stopClock?.()
    cancellation.abort()
    cancelStartup()
    pendingFinish = finishOwned(result)
  }
  const finishingOutcome = (): ProcessExit | null => {
    if (observer) {
      const observed = observer.read()
      terminated ||= observed.kind === "terminated"
      if (observed.kind === "selected") localOutcome = observed.result
    }
    if (!terminated && outcome && !localOutcome) return readOutcome(outcome)
    return localOutcome
  }
  const selectCompletion = (result: WorkerResult, replacing: boolean) => {
    let settled = localOutcome
    let observationFailure =
      observer && isProcessExecutionTerminated(lastObservationFailure, observer)
        ? undefined
        : lastObservationFailure
    try {
      settled = finishingOutcome()
    } catch (error) {
      observationFailure = lastObservationFailure ?? ("error" in result ? result.error : error)
    }
    const { ownCode, ownSignal, startupFailure, ownResult, startupDiagnostic, replacementFailure } =
      workerFinishResult(result, started, req.runtimeProcess?.generation)
    // Claim the runtime outcome before draining so a signal delivered during backpressure
    // cannot replace the original execution failure.
    // A parent may act on this exit at once: deliver every byte the guest wrote first.
    if (!terminated && !settled) hostOutput?.flush(() => revoked() || outcomeSettled())
    const runtimeDiagnostic =
      !replacementFailure &&
      !observationFailure &&
      !terminated &&
      !executor.complete &&
      started &&
      "error" in result &&
      !settled
    let winner: ProcessExit | null = null
    if (!replacing && !terminated && !observationFailure) {
      winner =
        replacementFailure || runtimeDiagnostic || !executor.complete || startupFailure
          ? claim(ownResult, startupDiagnostic)
          : settled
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
    }
  }
  const processTeardown = (): PosixTeardownMode => {
    if (req.sharedMemory) return { kind: PosixTeardownKind.THREADED_PROCESS }
    if (isThreadMember || hasSpawnedThread) return { kind: PosixTeardownKind.THREAD_MEMBER }
    return { kind: PosixTeardownKind.PROCESS_EXIT }
  }
  const releaseWorkerResources = (
    replacing: boolean,
    settled: ProcessExit | null,
    attempt: (cleanup: () => void) => boolean,
  ) => {
    jobStop.clear()
    const descriptorsReleased = attempt(() => {
      if (!wasi) {
        const streams = ownedStreams(ownedStdio)
        closeDiscardedStdio(streams, new SetConstructor())
        return
      }
      const handoff = replacing ? execHandoff : undefined
      if (handoff) {
        disposeProcessDescriptors(wasi, discardedStdio, {
          kind: PosixTeardownKind.EXEC,
          keptFds: handoff.keptFds,
        })
        return
      }
      disposeProcessDescriptors(wasi, discardedStdio, processTeardown())
    })
    attempt(() => socketNetwork?.dispose())
    attempt(() => disposeKernelSockets(kernelSockets, releaseSocketLanePort))
    // Only a terminal authenticated before finish may authorize signaled graphics cleanup.
    attempt(() =>
      graphics
        ? graphics.dispose(settled?.kind === ProcessExitKind.SIGNALED)
        : releaseGraphicsPort(),
    )
    attempt(releaseNetworkPort)
    attempt(() => closeOptionalPort(req.processOwner?.kick))
    const filesystemReleased = attempt(() => fs.dispose())
    return { descriptorsReleased, filesystemReleased }
  }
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
    } = decision
    let { winner } = decision
    if (observationFailure) {
      postToHost({
        type: WorkerMessageType.OBSERVATION_ERROR,
        message: describeWorkerError(observationFailure),
        cleanupErrors,
      })
      return
    }
    if (observer?.read().kind === "terminated") terminated = true
    if (terminated) {
      if (cleanupErrors.length) throw new Error(cleanupErrors.join("\n"))
      return
    }
    if (!released) {
      // A failed local release cannot certify quiescence. Leave completion unpublished so
      // the page must fence this process before termination or releasing inherited refs.
      if (!replacing) winner ??= claim(ownResult)
      postToHost({
        type: WorkerMessageType.CLEANUP_ERROR,
        code: winner ? waitStatus(winner) : 126,
        signal: winner?.kind === ProcessExitKind.SIGNALED ? winner.code : undefined,
        message: cleanupErrors.join("\n"),
        cleanupErrors,
        sleep: sleepMode,
      })
      return
    }
    if (replacing) {
      postToHost({
        type: WorkerMessageType.REPLACED,
        ...(cleanupErrors.length ? { cleanupErrors } : {}),
      })
      return
    }
    if (executor.complete)
      attempt(() => {
        winner = executor.complete!(ownCode, ownSignal)
      })
    const completed = winner ?? claim(ownResult)
    if (!executor.complete) attempt(() => runtimeProcess?.completeSelectedOutcome(completed))
    postToHost(
      workerCompletionMessage(result, completed, {
        legacy: executor.complete !== undefined,
        settled: settled !== null,
        runtime: req.runtimeProcess !== undefined,
        startupFailure,
        replacementFailure,
        startupDiagnostic,
        sleep: sleepMode,
        cleanupErrors,
      }),
    )
  }
  /**
   * A secondary thread image that returned, or failed before it could run guest code, ends alone: it
   * forgets the process's descriptors without closing them and releases only its own lanes.
   */
  const finishThreadImage = (result: WorkerResult): void => {
    const cleanupErrors: string[] = []
    const attempt = (cleanup: () => void): void => {
      try {
        cleanup()
      } catch (error) {
        cleanupErrors.push(describeWorkerError(error))
      }
    }
    jobStop.clear()
    attempt(() => notifications?.dispose())
    attempt(() => forkController?.dispose())
    attempt(() => wasi?.dropWatches())
    attempt(() => wasi?.descriptors.forget())
    attempt(() => disposeKernelSockets(kernelSockets, releaseSocketLanePort))
    attempt(() => closeOptionalPort(req.processOwner?.kick))
    attempt(() => fs.dispose())
    postToHost({
      type: WorkerMessageType.THREAD_RETURNED,
      ...("error" in result ? { error: describeWorkerError(result.error) } : {}),
      ...(cleanupErrors.length ? { cleanupErrors } : {}),
    })
  }
  const finishOwned = async (result: WorkerResult): Promise<void> => {
    if (req.threadEntry && ("threadReturned" in result || !started)) {
      finishThreadImage(result)
      return
    }
    const replacing = "replaced" in result
    const decision = selectCompletion(result, replacing)
    const { settled, winner, runtimeDiagnostic, replacementFailure, startupFailure } = decision
    const cleanupErrors: string[] = []
    const collect = (error: unknown): void => {
      if (error instanceof AggregateError && error.errors.length)
        for (const cause of error.errors) collect(cause)
      else cleanupErrors.push(describeWorkerError(error))
    }
    const attempt = (cleanup: () => void): boolean => {
      try {
        cleanup()
        return true
      } catch (error) {
        collect(error)
        return false
      }
    }
    attempt(() => notifications?.dispose())
    // The page reclaims group memory only after this agent physically stops.
    attempt(() => groupMember.dispose())
    if (runtimeDiagnostic && "error" in result) {
      try {
        const pending = writeRuntimeDiagnostic(result.error, wasi, fs, (data) =>
          writeDiagnostic!(data),
        )
        if (pending) await pending
      } catch (error) {
        collect(error)
      }
    }
    attempt(() => executor.beforeFinish?.())
    attempt(() => forkController?.dispose())
    attempt(() => memorySampler?.sample())
    // Legacy transports must buffer diagnostics before publishing logical completion.
    if (
      !terminated &&
      !replacementFailure &&
      executor.complete &&
      "error" in result &&
      (startupFailure
        ? !req.runtimeProcess && winner?.kind === ProcessExitKind.START_FAILED
        : !settled)
    ) {
      attempt(() => executor.diagnostic?.(`${describeWorkerError(result.error)}\n`))
    }
    const released = releaseWorkerResources(replacing, settled, attempt)
    const { descriptorsReleased, filesystemReleased } = released
    publishCompletion(
      result,
      replacing,
      decision,
      descriptorsReleased && filesystemReleased,
      cleanupErrors,
      attempt,
    )
  }
  const terminalResult = (error: unknown): { code: number; signal?: number } | null => {
    if (error instanceof WasiExit) return { code: error.code }
    const signal =
      error instanceof RuntimeWorkerSignal ||
      (processSignalExit && error instanceof processSignalExit)
        ? error.signal
        : executor.terminalSignal?.(error)
    return signal === undefined ? null : { code: 128 + signal, signal }
  }
  const finishError = (error: unknown): void => {
    if (error instanceof ProcessReplaced) {
      finish({ replaced: true })
    } else if (observer && isProcessExecutionTerminated(error, observer)) {
      terminated = true
      finish({ code: 0 })
    } else if (observer && observedProcessExit(error, observer)) {
      const result = observedProcessExit(error, observer)!
      localOutcome = result
      finish({
        code: waitStatus(result),
        signal: result.kind === ProcessExitKind.SIGNALED ? result.code : undefined,
      })
    } else finish(terminalResult(error) ?? { error })
  }
  const onError = (event: WorkerTerminalEvent) => {
    if (observer && isProcessExecutionTerminated(event.error, observer)) {
      terminated = true
      event.preventDefault()
      finish({ code: 0 })
      return
    }
    const result = terminalResult(event.error)
    if (result) {
      event.preventDefault()
      finish(result)
    }
  }
  const onRejection = (event: WorkerTerminalEvent) => {
    if (observer && isProcessExecutionTerminated(event.reason, observer)) {
      terminated = true
      event.preventDefault()
      finish({ code: 0 })
      return
    }
    const result = terminalResult(event.reason)
    if (result) {
      event.preventDefault()
      finish(result)
    }
  }
  const acquire = <T>(read: () => T): T =>
    observer ? acquireObservedProcess(observer, read) : read()
  const initializeObservation = (): void => {
    // A valid process must publish even its first adapter-import failure to shared state.
    // Keep this synchronous, while still routing a stale incarnation through finish().
    const observation = req.observation ?? req.runtimeProcess
    try {
      observer = requestProcessObserver(req, executor)
    } catch (error) {
      lastObservationFailure = error
      throw error
    }
    checkActive()
    const sharedOutcome = initialProcessOutcome(req, executor, acquire)
    outcome = sharedOutcome || isolated ? outcomeWord(sharedOutcome) : null
    if (observation && outcome) validateObservationOutcome(observation, outcome)
    if (req.memoryObservation) {
      const publish = req.runtimeProcess ? memoryPublisher(req.runtimeProcess) : undefined
      memorySampler = createWorkerMemorySampler(req.memoryObservation, publish)
    }
  }
  const adoptRuntimeState = (runtime: typeof import("../proc/worker-client.js") | null) => {
    const runtimeState = req.runtimeProcess
      ? acquire(() => runtime!.workerProcessState(req.runtimeProcess!))
      : null
    if (
      !runtimeState &&
      (executor.interrupt || executor.requestedSignal || executor.signal) &&
      typeof executor.interruptPending !== "function"
    ) {
      throw new TypeError(
        "WorkerExecutor.interruptPending is required for executor-owned signal transports",
      )
    }
    const interrupt =
      runtimeState?.signals.interrupt ??
      (executor.interrupt ? new Int32ArrayConstructor(executor.interrupt) : undefined)
    if (runtimeState) {
      isThreadMember = runtimeState.processKind === "thread"
      outcome = runtimeState.signals.outcome
      requestedSignal = runtimeState.signals.requestedSignal
      jobStop.bind(
        runtimeState.signals.jobStop,
        // An image the owner registered acknowledges in its own word, which its stop quorum reads.
        req.parkLane && req.processOwner
          ? parkLaneStopAck(req.parkLane)
          : runtimeState.signals.jobStopAck,
        runtimeState.wake,
        threadPark,
      )
    }
    return { runtimeState, interrupt }
  }
  const executorStartupOptions = (context: WorkerSetupContext<R>) => {
    if (req.threadEntry) {
      // A granted sibling owes a stop acknowledgement even while waiting for its lane.
      // Keep a lost attachment local to this image until guest code can actually run.
      if (!startPermitted(req, context.runtimeState, checkFatal, undefined))
        return finish({ threadReturned: true })
      siblingGranted = true
      if (!fs.client.settleAttachSync({ checkActive })) return finish({ threadReturned: true })
      checkActive()
    }
    executor.setup?.(context)
    if (done) return
    const env = executor.env?.(req) ?? req.env
    if (done) return
    const namespaces = executor.namespaces?.(context)
    if (done) return
    return { env, namespaces }
  }
  const prepareGuestImports = (
    executor: WorkerExecutor<R>,
    bindingsContext: WorkerBindingsContext<R>,
    bindMemory: (memory: WebAssembly.Memory) => void,
  ): WebAssembly.Imports | undefined => {
    // A group member's PIE image imports the shared memory, its own table, bases and stack.
    const imports = wasi!.imports(req.module, groupMember.bindings(req.module))
    // Linking binds WASI views for a real Wasm start section, which runs inside instantiation.
    // Snapshot before a hook can mutate in place; memory replacement cannot preserve those views.
    const memories = executor.imports
      ? WebAssembly.Module.imports(req.module)
          .filter((entry) => entry.kind === WasmJsKind.Memory)
          .map((entry) => ({ ...entry, memory: imports[entry.module]?.[entry.name] }))
      : undefined
    // A custom executor may add imports for modules other than req.module. Observe the
    // bootstrap-owned functions before policy hooks, then preserve their complete result.
    const prepared = executor.instantiate
      ? (memorySampler?.imports(req.module, imports) ?? imports)
      : imports
    const linked = executor.imports?.(prepared, bindingsContext) ?? prepared
    if (done) return undefined
    if (memories?.some((entry) => linked[entry.module]?.[entry.name] !== entry.memory)) {
      throw new TypeError("executor imports hook cannot replace imported memory")
    }
    bindImportedMemory(req.module, linked, bindMemory)
    const instanceImports = executor.instantiate
      ? linked
      : (memorySampler?.imports(req.module, linked) ?? linked)
    startStep(memorySampler, "instantiating")
    return instanceImports
  }
  const bindGuestInstance = (
    instance: WebAssembly.Instance,
    context: WorkerSetupContext<R>,
    bindMemory: (memory: WebAssembly.Memory) => void,
    instantiating: number,
  ): WorkerExecutionContext<R> => {
    checkActive()
    bindMemory(entryMemory(instance, groupMember.memory))
    if (typeof instance.exports._start !== "function")
      throw new ExecutableFormatError("guest has no _start entry point")
    signalDispatcher?.bind(instance.exports.__waffle_signal_dispatch)
    postToHost({
      type: WorkerMessageType.PHASE,
      name: "instantiate",
      duration: perfNow() - instantiating,
    })
    return { ...context, wasi: wasi!, instance, process }
  }
  const launchGuest = (
    executor: WorkerExecutor<R>,
    executionContext: WorkerExecutionContext<R>,
    instance: WebAssembly.Instance,
    enter: () => void,
  ) => {
    checkActive()
    executor.initialize?.(executionContext)
    if (done) return
    checkActive()
    const exited = wasi!.launch(instance, enter)
    if (addListener) reflectApply(addListener, host, ["error", onError])
    if (addListener) reflectApply(addListener, host, ["unhandledrejection", onRejection])
    return { completion: executor.run(executionContext, exited) }
  }
  try {
    initializeObservation()
    graphics = await prepareGraphics(req.graphics, () => boundMemory, checkActive)
    const processModules = loadProcessModules(req)
    const supervisedWaits = loadSupervisedWaits(req)
    const runtime = processModules ? await processModules.client : null
    startStep(memorySampler, "runtime-loaded")
    const { runtimeState, interrupt } = adoptRuntimeState(runtime)
    const signalClaim = imageSignalClaim(req, isThreadMember)
    const signalView = createWorkerSignalView(runtimeState?.signals)
    signalDispatcher = new SignalDispatcher({
      signalView: () => signalView,
      hasPendingLanding: () => forkController?.hasPendingLanding === true,
      checkFatal,
      parkIfJobStopped: parkWhileJobStopped,
      signalClaim,
    })
    const workerInterrupted = workerSignalProbe(signalView, executor, signalClaim)
    hostOutput = hostOutputWriter(req.terminalOutput, {
      checkActive: checkIoActive,
      interrupted: workerInterrupted ?? (() => false),
      doorbell: () => postToHost({ type: WorkerMessageType.TERMINAL_OUTPUT }),
    })
    const initial = initialStdio(
      runtimeState,
      ownedStdio,
      checkIoActive,
      hostOutput,
      req.runtimeProcess,
      req.threadEntry !== undefined,
    )
    const stdio = initial.stdio
    discardedStdio = initial.discarded
    // Default terminal descriptions must post directly: routing their callbacks back through
    // the live fd would recurse, or send an inherited terminal into a redirected file.
    const output = (type: OutputStream, data: Uint8Array, immediate = false): number => {
      checkIoActive()
      const target = type === OutputStream.STDERR ? 2 : 1
      if (hostOutput)
        return immediate ? hostOutput.tryWrite(target, [data]) : hostOutput.write(target, [data])
      postToHost({ type, data }, [data.buffer as ArrayBuffer])
      return typedArrayLength(data)
    }
    const write = (type: OutputStream, data: Uint8Array, immediate = false): number => {
      if (immediate) checkIoActive()
      else checkActive()
      const fd = type === OutputStream.STDERR ? 2 : 1
      if (!wasi) {
        const stream = stdio?.[fd]
        if (stream) return immediate ? (stream.tryWrite?.([data]) ?? -58) : stream.write([data])
        return output(type, data, immediate)
      }
      const descriptor = wasi.descriptors.get(fd)
      if (!descriptor || (descriptor.rightsBase & (1n << 6n)) === 0n) return -8
      const resource = descriptor.resource
      if (resource.kind === NodeKinds.DIRECTORY) return -31
      // Like preview1, an empty write neither appends nor moves the shared file cursor.
      if (!data.length) return 0
      if (resource.kind !== NodeKinds.FILE)
        return immediate ? (resource.tryWrite?.([data]) ?? -58) : resource.write([data])
      return writeWorkerFile(fs, resource, data, immediate)
    }
    writeDiagnostic = (data) => {
      diagnosticWrite = true
      try {
        return write(OutputStream.STDERR, data, true)
      } finally {
        diagnosticWrite = false
      }
    }
    const post = (type: OutputStream, data: Uint8Array) => write(type, data) === data.length
    const identity = createProcessIdentity(runtimeState, req.hostIdentity)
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
    }
    await awaitWorkerLifetime(lifetimeReady, startupCancelled)
    const settings = executorStartupOptions(context)
    if (!settings) return
    const { env, namespaces } = settings
    groupMember = await attachGroupMember(
      req,
      {
        checkActive,
        checkFatal,
        onWaitEnter: () => jobStop.onFutexWaitEnter(),
        onWaitExit: () => jobStop.onFutexWaitExit(),
      },
      cancellation.signal,
      runtime,
    )
    startStep(memorySampler, "group-joined")
    forkController = new WorkerForkController({
      module: req.module,
      hasProcessOwner: req.processOwner !== undefined,
      hasMemoryGroup: req.memoryGroup !== undefined,
      hasLinkPlan: "linkPlan" in req,
      hasGraphics: req.graphics !== undefined,
      hasCustomInstantiate: executor.instantiate !== undefined,
      hasExecutorNamespaces: hasNonEmptyRecord(namespaces),
      isThreadMember: () => isThreadMember,
      hasSpawnedThread: () => hasSpawnedThread,
      memory: () => boundMemory,
      wasi: () => wasi ?? undefined,
      rebindMemory: (memory) => wasi!.bindMemory(memory),
      process: () => process,
      runtimeProcess: () => runtimeProcess ?? undefined,
      forkExec: (reservationPid, signals, request, onDiagnostic) =>
        runtimeProcess!.forkExec(reservationPid, signals, request, { onDiagnostic }),
      signalView: () => signalView,
      checkActive,
      setSnapshotBytes: (bytes) => memorySampler?.setExtraBytes(bytes),
      onForkRestore: () => signalDispatcher?.resetCritical(),
    })
    // Thread CPU accounting starts at guest entry, after filesystem attachment and admission.
    const startClock = () => {
      if (req.parkLane && req.processOwner)
        stopClock = startWorkerClock(
          req.parkLane,
          req.filesystem.laneId,
          req.processOwner.doorbell,
          req.processOwner.kick,
          perfNow,
        )
    }
    const enter = () => {
      checkFatal()
      if (!started) {
        let committed = true
        if (runtimeProcess) committed = runtimeProcess.started()
        else if (outcome) committed = markStarted(outcome)
        if (!committed) checkFatal()
        started = true
        startClock()
      }
      parkWhileJobStopped()
      checkFatal()
    }
    // Launch descriptors, snapshotted after bindings and before the guest can open its own.
    let inherited: readonly number[] = []
    const checkFatalCheckpoint = () =>
      pollWasmFatal(
        observer,
        outcome,
        localOutcome,
        observedOutcome,
        () => revoked() || cancellation.signal.aborted,
      )
    const fatalCheckpoint = createFatalCheckpoint(
      enter,
      () => started,
      parkWhileJobStopped,
      checkFatalCheckpoint,
      signalDispatcher!,
    )
    const standaloneProc = createStandaloneProcImports({
      forkController,
      wasi: () => wasi ?? undefined,
      inherited: () => inherited,
      dispatcher: signalDispatcher,
      executorSignal: executor.signal ? (sig, mode) => executor.signal!(sig, mode) : undefined,
      fatal: fatalCheckpoint,
      defaultSignal,
      checkActive,
      checkFatal,
      parkIfStopped: parkWhileJobStopped,
    })
    const processImports = standaloneProc.imports
    await installSupervisedWaits(supervisedWaits, processImports, {
      memory: () => boundMemory,
      terminal: checkFatalCheckpoint,
      stop: jobStop,
    })
    const hostCallFd = executor.hostCallFd
    const reservedFds = bindingTargets(req.runtimeProcess, req.network, hostCallFd)
    const netImports: Record<string, (...args: number[]) => number> = {}
    const raiseSigpipe = createRaiseSigpipe({
      signalClaim,
      isDiagnosticWrite: () => diagnosticWrite,
      signalView,
      defaultSignal,
      checkFatal,
      signalDispatcher,
    })
    wasi = createWorkerWasi({
      signalClaim,
      req,
      env,
      fs,
      stdio,
      output,
      post,
      sleepCell,
      perfNow,
      checkActive,
      checkFatal,
      isJobStopped,
      parkWhileJobStopped,
      threadPark,
      runtimeState,
      identity,
      hostCallFd,
      reservedFds,
      interrupt,
      signalView,
      executor,
      forkController,
      namespaces: withThreadSpawn(
        namespaces,
        threadSpawnNamespace(req.module, () => runtimeProcess),
      ),
      groupMember,
      graphics,
      netImports,
      processImports,
      signalDispatcher,
      raiseSigpipe,
    })
    ;(await relays)(
      wasi.descriptors,
      relayedPipeWait(runtimeState, allocateShared, checkIoActive, workerInterrupted),
    )
    kernelSockets = await prepareKernelSockets({
      socketLane: req.socketLane,
      netImports,
      host: fs,
      descriptors: wasi.descriptors,
      getMemory: () => boundMemory,
      checkActive,
      checkFatal,
      isJobStopped,
      parkIfJobStopped: parkWhileJobStopped,
      park: threadPark,
      guardImport: () => forkController?.assertNotLanding(),
      interruptPending: workerInterrupted,
      raiseSigpipe,
      signalDispatcher,
    })
    const bindMemory = (memory: WebAssembly.Memory) => {
      checkActive()
      if (boundMemory && boundMemory !== memory)
        throw new ExecutableFormatError("executor cannot replace bound process memory")
      wasi!.bindMemory(memory)
      boundMemory = memory
      memorySampler?.bind(memory)
    }
    const bindingsContext: WorkerBindingsContext<R> = { ...context, wasi }
    let secondaryTask: SecondaryTask | undefined
    if (req.runtimeProcess) {
      const ttyTransport = () => runtimeProcess!.ttyTransport()
      const [
        ttyRelay,
        { createFilesystemDescriptorCodec },
        { WorkerPipeHost },
        { ProcessABI, ProcessSignalExit, SecondaryTask },
        { createRuntimeTerminalCodec, installRuntimeTerminals },
      ] = await processModules!.host
      if (req.sharedMemory) installRuntimeTerminals(wasi.descriptors, hostOutput, checkIoActive)
      startStep(memorySampler, "modules-loaded")
      processSignalExit = ProcessSignalExit
      const clientOptions = processBindingOptions(
        {
          fs,
          transport: req.runtimeProcess,
          wasi,
          executor,
          hostOutput,
          output,
          cancellation,
          allocateShared,
          postMessage: (message) => postToHost(message),
          checkActive,
          checkIoActive,
          interrupted: workerInterrupted,
          park: threadPark,
          parkIfStopped: parkWhileJobStopped,
          onExecCommit: (handoff) => {
            execHandoff = handoff
          },
          onThreadSpawn: () => {
            hasSpawnedThread = true
          },
          ttyTransport,
          importSocket: socketImporter(kernelSockets),
          processOwner: req.processOwner,
          signalClaim,
          signalView,
        },
        {
          WorkerPipeHost,
          createFilesystemDescriptorCodec,
          createRuntimeTerminalCodec,
          workerProcessPipeRegistry: runtime!.workerProcessPipeRegistry,
          workerProcessTtyTable: runtime!.workerProcessTtyTable,
          ownerAttachmentPort: runtime!.ownerAttachmentPort,
        },
      )
      const descriptors = clientOptions.descriptors
      runtimeProcess = acquire(() => new runtime!.WorkerProcessClient(clientOptions))
      // Main and sibling images reach each other's PTYs through their own owner request lane.
      ttyRelay?.installRelayedTerminals(descriptors, ttyTransport)
      // Record original default-terminal destinations before the hook moves/closes any fd.
      startStep(memorySampler, "installing-bindings")
      executor.beforeBindings?.(bindingsContext)
      if (done) return
      adoptStdio(wasi.descriptors, discardedStdio)
      // Only the row's main image installs its spawn bindings. A secondary shares that
      // descriptor table but gets its own public task once the owner grants its start.
      if (req.threadEntry) secondaryTask = new SecondaryTask(runtimeProcess.pid)
      else runtimeProcess.installBindings()
      startStep(memorySampler, "bindings-installed")
      const { observedPoll, wait } = processPollWait(recording, {
        entered: () => started,
        memory: () => boundMemory,
        descriptors,
        checkActive,
      })
      process = new ProcessABI({
        memory: () => {
          checkActive()
          if (!boundMemory) throw new ExecutableFormatError("process memory is not bound")
          return boundMemory
        },
        descriptors: wasi.descriptors,
        fs,
        pid: runtimeProcess.pid,
        secondaryTask,
        processIdentity: runtimeProcess.processIdentity,
        service: runtimeProcess,
        signals: runtimeProcess.signals,
        signalView,
        wake: runtimeProcess.wake,
        park: threadPark,
        futexReady: groupMember.watchReady,
        isJobStopped,
        parkIfStopped: parkWhileJobStopped,
        signalClaim,
        signalDispatcher,
        raiseSigpipe,
        checkActive,
        createPipe: () => runtimeProcess!.createPipe(),
        wait,
        waitFatal: (ms, word, expected) => {
          checkFatal()
          controlWait(word, 0, expected, ms)
          checkFatal()
        },
      })
      standaloneProc.attachSignalBackend(process.signalBackend)
      installProcessImports(processImports, process.imports, checkActive, observedPoll)
      wasi.setTtyDeviceOpener(createWorkerTtyDeviceOpener(runtimeProcess, checkActive))
    } else {
      executor.beforeBindings?.(bindingsContext)
      if (done) return
    }
    socketNetwork = await attachWorkerSockets(req.network, wasi, checkActive, checkIoActive)
    if (executor.kind === "host") {
      if (!startPermitted(req, runtimeState, checkFatal, secondaryTask)) return
      // No realm error listeners: finish() reaps the identity, which only run() may allow
      // after it has stopped its helpers. Errors outside run() stay worker failures.
      finish({ code: await executor.run(hostProgramContext(bindingsContext, bindMemory, enter)) })
      return
    }
    await installWorkerLibcProfile(wasi, req.module, checkActive)
    inherited = wasi.descriptors.inheritable()
    // Recheck the sibling's stop and epoch after attachment, before a Wasm start section.
    if (!startPermitted(req, runtimeState, checkActive, secondaryTask)) return
    // From here a thread image's failure is its process's outcome, as any image's is.
    started = req.threadEntry !== undefined
    /** Run the guest: a thread image enters `wasi_thread_start`, a main image its command. */
    const runGuest = async (
      guestWasi: Wasi,
      instance: WebAssembly.Instance,
      executionContext: ReturnType<typeof bindGuestInstance>,
    ): Promise<void> => {
      if (req.threadEntry) {
        finish(
          runThreadEntry({
            wasi: guestWasi,
            instance,
            entry: req.threadEntry,
            parkLane: req.parkLane!,
            reportStarted: () => postToHost({ type: WorkerMessageType.THREAD_STARTED }),
            checkFatal,
            entering: () => {
              startClock()
              parkWhileJobStopped()
              checkFatal()
            },
          }),
        )
        return
      }
      const launched = launchGuest(executor, executionContext, instance, enter)
      if (!launched) return
      const { completion } = launched
      // Synchronous commands claim their result before guest-scheduled microtasks can run.
      finish({ code: typeof completion === "number" ? completion : await completion })
    }
    const instantiating = perfNow()
    const instanceImports = prepareGuestImports(executor, bindingsContext, bindMemory)
    if (instanceImports === undefined) return
    const instance = await instantiateGuestModule(
      req.module,
      instanceImports,
      executor,
      bindingsContext,
      groupMember.memory,
      bindMemory,
      enter,
      startupCancelled,
      checkFatal,
    )
    if (done) return
    const executionContext = bindGuestInstance(instance, context, bindMemory, instantiating)
    await Promise.race([executor.instantiated?.(executionContext), startupCancelled])
    if (done) return
    await runGuest(wasi, instance, executionContext)
  } catch (error) {
    finishError(error)
  } finally {
    try {
      await pendingFinish
    } finally {
      detachTerminalListeners(removeListener, host, onError, onRejection)
    }
  }
}
