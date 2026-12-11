import { Wasi, type Stream } from "../../core/index.js"
import type { TtyDeviceOpener } from "../../core/wasi/constants.js"
import type { ProcessABI } from "../../proc/abi.js"
import type { VfsRuntimeClient as FilesystemClient } from "../../vfs/runtime-bridge.js"
import {
  arrayAppend,
  closePort,
  isInstance,
  listenAbort,
  objectEntries,
  reflectApply,
  SetConstructor,
  setAdd,
  unlistenAbort,
} from "../../proc/intrinsics.ts"
import type { PipeEndpointHandle } from "../../proc/pipes.js"
import { controlWait, type ControlCells } from "../../proc/control.js"
import { selectOutcome } from "../../proc/outcome.js"
import { isCollectedProcess } from "../../proc/directory.js"
import { ExecutableFormatError } from "../../proc/start-failure.js"
import { isSignalImportName } from "../../proc/abi/signal-handlers.js"
import type { SignalDispatcher } from "../../proc/abi/signal-dispatcher.js"
import {
  claimedSignalPending,
  requestSignal,
  SignalAction,
  SignalClaim,
  type SignalView,
} from "../../proc/signals.js"
import { ProcessError, ProcessExitKind, Signal } from "../../proc/types.js"
import type {
  ImageOwnerOptions,
  WorkerProcessClient,
  WorkerProcessClientOptions,
  WorkerProcessMessage,
  WorkerProcessOwner,
  WorkerProcessTransport,
  ownerAttachmentPort,
  workerProcessPipeRegistry,
  workerProcessTtyTable,
} from "../../proc/worker-client.js"
import type { TtyEndpointTransport } from "../../proc/tty/endpoint.js"
import type { WorkerPipeHost } from "../../proc/worker-pipes.js"
import type { createFilesystemDescriptorCodec } from "../../proc/filesystem-codec.js"
import type { Preview1NetworkConnection } from "../preview1-network-types.js"
import type { SocketLaneConnection } from "../net/socket-lane-layout.js"
import type { createRuntimeTerminalCodec } from "../runtime-terminals.js"
import type { GuestOperationBinding } from "../operations/protocol.js"
import type { observePipePoll } from "../operations/guest.js"
import type { OperationWriter } from "../operations/writer.js"
import { deliveredTerminalOutput, type TerminalOutputWriter } from "../terminal-output.js"
import type {
  HostProgramExecutor,
  RuntimeWorkerHost,
  RuntimeWorkerRequest,
  RuntimeWorkerState,
  WorkerExecutor,
} from "../worker.js"
import type { RuntimeProcessIdentity } from "../process-context.js"
import type { WorkerForkController } from "./fork-controller.js"
import { parkWorkerSleep, type GroupAttachment } from "./job-stop.js"
import { initialPreopens } from "./stdio.js"
import { objectFreeze } from "../../proc/intrinsics/core.js"

/** The two output streams a guest process writes to the host. */
export const OutputStream = objectFreeze({
  STDOUT: "stdout",
  STDERR: "stderr",
} as const)
export type OutputStream = (typeof OutputStream)[keyof typeof OutputStream]

export interface ExecDescriptorHandoff {
  readonly keptFds: ReadonlySet<number>
}

interface ProcessBindingOptions {
  fs: FilesystemClient
  transport: WorkerProcessTransport
  wasi: Wasi
  executor: Pick<WorkerExecutor, "spawnData">
  hostOutput: TerminalOutputWriter | undefined
  output(type: OutputStream, data: Uint8Array): number
  cancellation: AbortController
  allocateShared(length: number): SharedArrayBuffer
  postMessage(message: WorkerProcessMessage): void
  checkActive(): void
  checkIoActive(): void
  interrupted?(): boolean
  park?: Int32Array
  parkIfStopped?(): void
  onExecCommit(handoff: ExecDescriptorHandoff): void
  onThreadSpawn(): void
  processOwner?: WorkerProcessOwner
  /** The image's signal claim, which its owner terminal transport takes. */
  signalClaim: SignalClaim
  signalView?: SignalView
  ttyTransport?(): TtyEndpointTransport
  importSocket?: (kernelFd: number, handle: number) => Stream
}

interface ProcessBindingModules {
  WorkerPipeHost: typeof WorkerPipeHost
  createFilesystemDescriptorCodec: typeof createFilesystemDescriptorCodec
  createRuntimeTerminalCodec: typeof createRuntimeTerminalCodec
  workerProcessPipeRegistry: typeof workerProcessPipeRegistry
  workerProcessTtyTable: typeof workerProcessTtyTable
  ownerAttachmentPort: typeof ownerAttachmentPort
}

export function processBindingOptions(
  options: ProcessBindingOptions,
  modules: ProcessBindingModules,
): WorkerProcessClientOptions {
  const { fs, transport, wasi, executor, checkActive, checkIoActive, cancellation, postMessage } =
    options
  const {
    WorkerPipeHost,
    createFilesystemDescriptorCodec,
    createRuntimeTerminalCodec,
    workerProcessPipeRegistry,
  } = modules
  // Pipe notices go on the image's attachment port, which outlives its Worker channel.
  const attachments = options.processOwner
    ? modules.ownerAttachmentPort(options.processOwner)
    : undefined
  // So are synthetic files' offset cells, which the kernel relays to the process's other lanes.
  if (attachments) fs.publishCursors(attachments.cursors)
  const descriptors = wasi.descriptors
  // A spawned or exec'd image adopts a kernel-backed endpoint its parent exported by slot.
  const fsCodecOptions = {
    ...(options.importSocket ? { importSocket: options.importSocket } : {}),
    importEndpoint: (kernelFd: number) => descriptors.adoptEndpoint(kernelFd),
  }
  const pipes = new WorkerPipeHost({
    allocateShared: options.allocateShared,
    transport,
    checkActive,
    ...(options.interrupted ? { interrupted: options.interrupted } : {}),
    ...(attachments ? { notice: (handle) => attachments.postPipe(handle) } : {}),
    fallback: createFilesystemDescriptorCodec(fs, fsCodecOptions),
    registry: workerProcessPipeRegistry(transport),
  })

  // Exec describes its descriptors and holds nothing new: the page mints the successor's
  // identity and lane, clones its kernel fds and retains its pipe ends before the commit.
  const prepareExec: NonNullable<WorkerProcessClientOptions["prepareExec"]> = (keptFds) => {
    checkActive()
    const data = executor.spawnData?.()
    checkActive()
    const keptSet = new SetConstructor<number>()
    for (let i = 0; i < keptFds.length; i++) setAdd(keptSet, keptFds[i]!)
    return {
      commit: () => options.onExecCommit({ keptFds: keptSet }),
      data: {
        ...data,
        pipeRegistry: pipes.registry.handle(),
        ttyTable: { buffer: modules.workerProcessTtyTable(transport) },
      },
      codec: createRuntimeTerminalCodec({
        fallback: pipes.codec(createFilesystemDescriptorCodec(fs, fsCodecOptions)),
      }),
    }
  }

  // Spawn describes its descriptors like exec: the process owner retains the child's pipe
  // ends, SPAWN_FDS clones its kernel fds and the page attaches its filesystem.
  const describeSpawn: NonNullable<WorkerProcessClientOptions["describeSpawn"]> = (processKind) => {
    checkActive()
    const data = executor.spawnData?.()
    checkActive()
    return {
      ...(data === undefined ? {} : { data }),
      codec: createRuntimeTerminalCodec({
        fallback: pipes.codec(createFilesystemDescriptorCodec(fs, fsCodecOptions)),
      }),
      ...(processKind === "thread" ? { spawned: () => options.onThreadSpawn() } : {}),
    }
  }

  const owner: ImageOwnerOptions = options.processOwner
    ? { processOwner: options.processOwner, signalClaim: options.signalClaim }
    : {}
  return {
    transport,
    descriptors,
    // Terminal provenance takes priority even when its resolved stream is a PipeEndpoint.
    codec: createRuntimeTerminalCodec({
      fallback: pipes.codec(undefined, options.ttyTransport),
      descriptors,
      output:
        options.hostOutput ??
        deliveredTerminalOutput((target, data) =>
          options.output(target === 2 ? OutputStream.STDERR : OutputStream.STDOUT, data),
        ),
      checkActive: checkIoActive,
    }),
    postMessage,
    allocateShared: options.allocateShared,
    createPipe: () => {
      checkActive()
      return pipes.createPipe()
    },
    revokeProcess: (pid) => pipes.revokeProcess(pid),
    registerRevocation: (hook) => {
      listenAbort(cancellation.signal, hook)
      return () => unlistenAbort(cancellation.signal, hook)
    },
    prepareExec,
    describeSpawn,
    ...(options.park ? { park: options.park } : {}),
    ...(options.parkIfStopped ? { parkIfStopped: options.parkIfStopped } : {}),
    ...owner,
    ...(options.signalView ? { signalView: options.signalView } : {}),
  }
}

function transferStdio(stream: Stream | undefined, discarded: Stream[]): Stream | undefined {
  if (stream === undefined) return
  for (let index = discarded.length - 1; index >= 0; index--) {
    if (discarded[index] !== stream) continue
    discarded[index] = discarded[discarded.length - 1]!
    discarded.length--
  }
  return stream
}

export function adoptStdio(descriptors: Wasi["descriptors"], discarded: Stream[]): void {
  for (let index = discarded.length - 1; index >= 0; index--) {
    const stream = discarded[index]!
    if (descriptors.hasResource(stream)) transferStdio(stream, discarded)
  }
}

/**
 * Child descriptor numbers the process's bindings reserve before preopens are placed. The kernel
 * reserves the executor's `hostCallFd` for the process's lifetime, so no binding may target it.
 */
export function bindingTargets(
  transport: { readonly bindings: readonly { readonly fd: number }[] } | undefined,
  network?: { readonly sockets: readonly { readonly fd: number }[] },
  hostCallFd?: number,
): number[] {
  const fds: number[] = []
  if (transport)
    for (let index = 0; index < transport.bindings.length; index++)
      arrayAppend(fds, notHostCallFd(transport.bindings[index]!.fd, hostCallFd, "descriptor"))
  if (!network) return fds
  for (let index = 0; index < network.sockets.length; index++)
    arrayAppend(fds, notHostCallFd(network.sockets[index]!.fd, hostCallFd, "socket descriptor"))
  return fds
}

function notHostCallFd(fd: number, hostCallFd: number | undefined, what: string): number {
  if (fd === hostCallFd)
    throw new ExecutableFormatError(`${what} collides with executor.hostCallFd`)
  return fd
}

export function createWorkerTtyDeviceOpener(
  runtimeProcess: WorkerProcessClient,
  checkActive: () => void,
): TtyDeviceOpener {
  return (device, flags) => {
    checkActive()
    try {
      return runtimeProcess.ttyOpenDevice(runtimeProcess.pid, device, flags)
    } catch (error) {
      if (isInstance(error, ProcessError)) return error.errno
      throw error
    }
  }
}

export function installProcessImports(
  target: Record<string, (...args: number[]) => number | void>,
  imports: ProcessABI["imports"],
  checkActive: () => void,
  observedPoll: ReturnType<typeof observePipePoll> | undefined,
): void {
  const entries = objectEntries(imports)
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!
    const name = entry[0]
    if (isSignalImportName(name)) continue
    const call = name === "poll" && observedPoll ? observedPoll.wrap(entry[1]) : entry[1]
    target[name] = (...args) => {
      checkActive()
      const result = call(...args)
      checkActive()
      return result
    }
  }
}
export interface RaiseSigpipeOptions {
  readonly isThreadMember: boolean
  /** An image that takes no catchable signal discards its `SIGPIPE`; its write still fails. */
  readonly signalClaim: SignalClaim
  readonly isDiagnosticWrite?: () => boolean
  readonly signalView: SignalView | undefined
  readonly defaultSignal: (signal: number) => void
  readonly checkFatal: () => void
  readonly signalDispatcher?: SignalDispatcher
}

/**
 * Canonical `SIGPIPE` publisher shared by `Wasi.fd_write`/`sock_send`, `ProcessABI.write`, and
 * `KernelSocketClient.send`. Discards on non-main threads and host diagnostic writes, latches
 * Phase 1 fork child landing without host handler dispatch, unwinds on default fatal action, and
 * dispatches synchronously when handled and unblocked.
 */
export function createRaiseSigpipe(options: RaiseSigpipeOptions): () => void {
  return () => {
    if (options.isThreadMember || options.isDiagnosticWrite?.()) return
    if (options.signalClaim === SignalClaim.PROCESS_WIDE) return
    const view = options.signalView
    if (!view) {
      options.defaultSignal(Signal.SIGPIPE)
      return
    }
    const localChild = view.onTerminalSignal !== undefined
    const result = requestSignal(view.signals, Signal.SIGPIPE, localChild)
    if (localChild && result.action === SignalAction.DEFAULT) {
      view.onTerminalSignal!(Signal.SIGPIPE)
      return
    }
    if (result.action === SignalAction.DEFAULT || result.action === SignalAction.SETTLED) {
      options.checkFatal()
      return
    }
    if (result.action === SignalAction.HANDLED) {
      options.signalDispatcher?.dispatchPendingSignals()
    }
  }
}

export async function prepareKernelSockets(options: {
  readonly socketLane: SocketLaneConnection | undefined
  readonly netImports: Record<string, (...args: number[]) => number>
  readonly host: FilesystemClient
  readonly descriptors: Wasi["descriptors"]
  readonly getMemory: () => WebAssembly.Memory | undefined
  readonly checkActive: () => void
  readonly checkFatal?: () => void
  readonly isJobStopped?: () => boolean
  readonly parkIfJobStopped?: () => void
  readonly park?: Int32Array
  readonly guardImport?: () => void
  readonly interruptPending: (() => boolean) | undefined
  readonly raiseSigpipe: () => void
  readonly signalDispatcher?: SignalDispatcher
}) {
  if (!options.socketLane) return undefined
  const { bootstrapWorkerKernelSockets } = await import("./socket-abi.js")
  options.checkActive()
  return bootstrapWorkerKernelSockets({
    connection: options.socketLane,
    host: options.host,
    descriptors: options.descriptors,
    netImports: options.netImports,
    memory: () => {
      options.checkActive()
      const mem = options.getMemory()
      if (!mem) throw new ExecutableFormatError("process memory is not bound")
      return mem
    },
    checkActive: options.checkActive,
    ...(options.checkFatal ? { checkFatal: options.checkFatal } : {}),
    ...(options.isJobStopped ? { isJobStopped: options.isJobStopped } : {}),
    ...(options.parkIfJobStopped ? { parkIfJobStopped: options.parkIfJobStopped } : {}),
    ...(options.park ? { park: options.park } : {}),
    ...(options.guardImport ? { guardImport: options.guardImport } : {}),
    ...(options.signalDispatcher ? { signalDispatcher: options.signalDispatcher } : {}),
    interruptPending: options.interruptPending ?? (() => false),
    raiseSigpipe: options.raiseSigpipe,
  })
}

/**
 * The image's interrupt probe: the pending work its claim observes (`claimedSignalPending`), or
 * the executor's own probe for an executor-owned signal transport.
 */
export function workerSignalProbe(
  signalView: SignalView | undefined,
  executor: { interruptPending?(): boolean },
  claim: SignalClaim,
): (() => boolean) | undefined {
  if (signalView) return () => claimedSignalPending(claim, signalView.signals)
  if (executor.interruptPending) return () => executor.interruptPending!()
  return undefined
}

export function socketImporter(
  kernelSockets: { importSocket(_k: number, h: number): Stream } | undefined,
): ((kernelFd: number, handle: number) => Stream) | undefined {
  return kernelSockets?.importSocket
}

export function disposeKernelSockets(
  kernelSockets: { dispose(): void } | undefined,
  releasePort: () => void,
): void {
  if (kernelSockets) kernelSockets.dispose()
  else releasePort()
}

export function captureNetworkPort(
  connection: { readonly port: MessagePort } | undefined,
): () => void {
  if (!connection) return () => {}
  const port = connection.port
  let closed = false
  return () => {
    if (closed) return
    closed = true
    closePort(port)
  }
}

export async function attachStartupStderr(handle: PipeEndpointHandle): Promise<() => void> {
  const { attachPipeEndpoint } = await import("../../proc/pipes.js")
  const endpoint = attachPipeEndpoint(handle)
  return () => endpoint.close()
}

export async function attachWorkerSockets(
  network: Preview1NetworkConnection | undefined,
  wasi: Wasi,
  checkActive: () => void,
  checkIoActive: () => void,
) {
  if (!network?.sockets.length) return undefined
  const { attachPreview1Sockets } = await import("../preview1-socket.js")
  checkActive()
  const attached = attachPreview1Sockets(network, checkActive, (word, expected) => {
    checkActive()
    controlWait(word, 0, expected, 10)
    checkActive()
  })
  attached.install(wasi.descriptors, checkIoActive)
  return attached
}

export async function installWorkerLibcProfile(
  wasi: Wasi,
  module: WebAssembly.Module,
  checkActive: () => void,
): Promise<void> {
  if (!wasi.needsFilesystemExtension(module)) return
  const { installLibcProfile } = await import("../../core/wasi/libc-profile.js")
  checkActive()
  installLibcProfile(wasi)
}

export interface CapturedOperations {
  readonly observePipePoll: typeof observePipePoll
  readonly writer: OperationWriter
}

export async function captureOperations(
  binding: GuestOperationBinding,
): Promise<CapturedOperations | undefined> {
  try {
    const { createOperationWriters, observePipePoll } = await import("../operations/guest.js")
    const { pipe } = createOperationWriters(binding)
    return { observePipePoll, writer: pipe }
  } catch {
    return undefined
  }
}

type PipeObserver = typeof observePipePoll

export function processPollWait(
  recording: CapturedOperations | undefined,
  options: Omit<Parameters<PipeObserver>[0], "writer">,
) {
  let observedPoll: ReturnType<PipeObserver> | undefined
  if (recording) {
    try {
      observedPoll = recording.observePipePoll({ ...options, writer: recording.writer })
    } catch {
      observedPoll = undefined
    }
  }
  const { checkActive } = options
  return {
    observedPoll,
    wait:
      observedPoll?.wait ??
      ((ms: number, word: Int32Array, expected: number) => {
        checkActive()
        controlWait(word, 0, expected, ms)
        checkActive()
      }),
  }
}

export function detachTerminalListeners(
  removeListener: RuntimeWorkerHost["removeEventListener"],
  host: RuntimeWorkerHost,
  onError: (event: { error?: unknown; reason?: unknown; preventDefault(): void }) => void,
  onRejection: (event: { error?: unknown; reason?: unknown; preventDefault(): void }) => void,
): void {
  if (!removeListener) return
  reflectApply(removeListener, host, ["error", onError])
  reflectApply(removeListener, host, ["unhandledrejection", onRejection])
}

/**
 * `proc_exit` selects its exit code before descriptors, locks and watches go; the outcome is
 * published once the Worker finishes and drains its output. A collected row has nothing to order.
 */
export function selectRowExit(state: RuntimeWorkerState): (code: number) => void {
  return (code) => {
    try {
      selectOutcome(state.signals.outcome, { kind: ProcessExitKind.EXITED, code })
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
    }
  }
}

export function createWorkerWasi<R extends RuntimeWorkerRequest>(options: {
  readonly req: R
  readonly env: Record<string, string>
  readonly fs: FilesystemClient
  readonly stdio: Partial<Record<0 | 1 | 2, Stream | null>> | undefined
  readonly output: (type: OutputStream, data: Uint8Array) => number
  readonly post: (type: OutputStream, data: Uint8Array) => boolean
  readonly sleepCell: Int32Array | null
  readonly perfNow: () => number
  readonly checkActive: () => void
  readonly checkFatal: () => void
  readonly isJobStopped: () => boolean
  readonly parkWhileJobStopped: () => void
  readonly threadPark: Int32Array | undefined
  readonly runtimeState: RuntimeWorkerState | null
  readonly identity: RuntimeProcessIdentity | null
  readonly hostCallFd: number | undefined
  readonly reservedFds: number[]
  readonly interrupt: ControlCells | undefined
  readonly signalView: SignalView | undefined
  readonly signalClaim: SignalClaim
  readonly executor: WorkerExecutor<R> | HostProgramExecutor<R>
  readonly forkController: WorkerForkController | undefined
  readonly namespaces: WebAssembly.Imports | undefined
  readonly groupMember: GroupAttachment
  readonly graphics: { readonly imports: WebAssembly.Imports } | undefined
  readonly netImports: Record<string, (...args: number[]) => number>
  readonly processImports: Record<string, (...args: number[]) => number | void>
  readonly signalDispatcher?: SignalDispatcher
  readonly raiseSigpipe?: () => void
}): Wasi {
  const { req, checkActive } = options
  return new Wasi({
    pid: options.runtimeState?.processIdentity.pid ?? options.identity?.pid,
    hostCallFd: options.hostCallFd,
    args: req.args,
    env: options.env,
    fs: options.fs,
    preopens: initialPreopens(req.runtimeProcess, req.threadEntry !== undefined),
    reservedFds: options.reservedFds,
    stdio: options.stdio,
    stdout: (data) => {
      options.output(OutputStream.STDOUT, data)
    },
    stderr: (data) => {
      options.output(OutputStream.STDERR, data)
    },
    diagnostic: (data) => {
      options.post(OutputStream.STDERR, data)
    },
    sleep: (ms) => parkWorkerSleep(ms, options.sleepCell, options.perfNow, checkActive),
    ...(options.runtimeState ? { exiting: selectRowExit(options.runtimeState) } : {}),
    threaded: req.sharedMemory !== undefined,
    checkActive,
    checkFatal: options.checkFatal,
    isJobStopped: options.isJobStopped,
    parkIfJobStopped: options.parkWhileJobStopped,
    ...(options.threadPark ? { park: options.threadPark } : {}),
    ...(options.runtimeState?.wake ? { directoryWake: options.runtimeState.wake } : {}),
    guardImport: () => options.forkController?.assertNotLanding(),
    interrupt: options.interrupt,
    interruptPending: workerSignalProbe(options.signalView, options.executor, options.signalClaim),
    ...(options.signalDispatcher ? { signalDispatcher: options.signalDispatcher } : {}),
    ...(options.raiseSigpipe ? { raiseSigpipe: options.raiseSigpipe } : {}),
    wait: (word, expected, ms) => {
      checkActive()
      controlWait(word, 0, expected, ms)
      checkActive()
    },
    namespaces: {
      ...options.namespaces,
      ...options.groupMember.namespaces,
      ...options.graphics?.imports,
      runtime_net: options.netImports,
      runtime_proc: options.processImports,
    },
    trace: req.trace ? (line) => console.debug(`[wasi] ${line}`) : undefined,
  })
}
