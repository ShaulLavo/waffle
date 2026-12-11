import type { GraphicsConnection } from "../display/protocol.js"
import type { SharedControlGrant } from "../../memory/control.js"
import type { NotificationConnection } from "../notification-relay.js"
import type { NotificationWaitScope } from "../notification-wait.js"
import type { TerminalOutputConnection } from "../terminal-output.js"
import type { Preview1NetworkConnection } from "../preview1-network-types.js"
import type { SocketLaneConnection } from "../net/socket-lane-layout.js"
import type { ProcessOwnerChannel } from "../process-broker/process-owner.js"
import type { RuntimeHostIdentity, RuntimeProcessIdentity } from "../process-context.js"
import { ExecutionUnwind } from "../../core/unwind.js"
import type { Wasi, Stream } from "../../core/index.js"
import type { LifetimeArm } from "../../core/lifetime.js"
import type { WorkerLifetimeReply } from "../../core/worker-exit-lock.js"
import type { MemoryGroupMemberRequest } from "../../group/protocol.js"
import type { ProcessABI } from "../../proc/abi.js"
import type { ControlCells } from "../../proc/control.js"
import type { ProcessObservationTransfer } from "../../proc/observation.js"
import type { OutcomeTransfer, OutcomeWord } from "../../proc/outcome.js"
import type { PipeEndpointHandle } from "../../proc/pipes.js"
import type { StartFailure } from "../../proc/start-failure.js"
import type { ProcessExit } from "../../proc/types.js"
import type {
  WorkerProcessMessage,
  WorkerProcessTransport,
  workerProcessState,
} from "../../proc/worker-client.js"
import type {
  VfsRuntimeClient as FilesystemClient,
  VfsConnection as FilesystemConnection,
} from "../../vfs/runtime-bridge.js"
import type { HostProgramContext } from "./host-program.js"
import type { WorkerMessageType } from "./message-types.js"
import type { OutputStream } from "./process-bindings.js"

// The runtime Worker's request, its messages to the page, and the executor contract a guest
// policy implements. browser/worker.ts re-exports them with the bootstrap that runs them.

export interface RuntimeWorkerRequest {
  readonly controlGrant: SharedControlGrant
  /** Broker-owned latest actual memory sample, never a limit or a real-time guarantee. */
  memoryObservation?: SharedArrayBuffer
  notifications?: NotificationConnection
  network?: Preview1NetworkConnection
  /** Kernel POSIX socket lane (68 KiB SAB + MessagePort); present only when sockets are used. */
  socketLane?: SocketLaneConnection
  /** Per-thread 4-byte park word woken by signals, sockets, VFS, TTY, and owner loss. */
  parkLane?: SharedArrayBuffer
  graphics?: GraphicsConnection
  /** Supplied by the owning page or broker, never read from guest env. */
  hostIdentity?: RuntimeHostIdentity | null
  module: WebAssembly.Module
  args: string[]
  env: Record<string, string>
  filesystem: FilesystemConnection
  runtimeProcess?: WorkerProcessTransport
  /** This image's process-owner port, lane and fault word; spawns go through it. */
  processOwner?: ProcessOwnerChannel
  /** Broker-owned diagnostic lifetime. Close synchronously at entry, not on startup failure. */
  startupStderr?: PipeEndpointHandle
  /** Authoritative terminal word available before loading process adapters. */
  outcome?: OutcomeTransfer
  observation?: ProcessObservationTransfer
  /** Broker-owned bounded buffer for host terminal output. Without it, output is posted. */
  terminalOutput?: TerminalOutputConnection
  /** Broker-owned memory group membership. Its PIE image links into the shared group memory. */
  memoryGroup?: MemoryGroupMemberRequest
  /**
   * A threaded process's shared memory, this image's alias of the process backing. The module
   * imports it as `env.memory`; every image of the process maps the same one.
   */
  sharedMemory?: WebAssembly.Memory
  /**
   * Present for a secondary thread image: it enters `wasi_thread_start(tid, startArg)` instead of
   * `_start`, once the owner answered its spawn.
   */
  threadEntry?: ThreadEntry
  /** Broker-owned exit-proof arm; held until this Worker thread exits. */
  lifetime?: LifetimeArm
  /** Admitted code with fatal-only instrumentation, not an admission bypass. */
  interruptible?: boolean
  trace?: boolean
}

export type SleepMode = "atomics" | "busy-wait"
export type RuntimeWorkerMessage =
  | WorkerProcessMessage
  | WorkerLifetimeReply
  | { type: typeof WorkerMessageType.REPLACED; cleanupErrors?: string[] }
  | { type: typeof WorkerMessageType.SHARED_CONTROL_ALLOCATION; buffer: SharedArrayBuffer }
  | { type: typeof WorkerMessageType.PHASE; name: string; duration: number }
  | { type: OutputStream; data: Uint8Array }
  /** The page drained terminalOutput and waits for this before reading it again. */
  | { type: typeof WorkerMessageType.TERMINAL_OUTPUT }
  | {
      type: typeof WorkerMessageType.EXIT
      code: number
      signal?: number
      sleep?: SleepMode
      cleanupErrors?: string[]
    }
  | {
      type: typeof WorkerMessageType.ERROR
      code: number
      errno?: StartFailure
      message: string
      diagnostic: string
      sleep?: SleepMode
      cleanupErrors?: string[]
    }
  /** Owned-resource release failed: diagnostic only, never a quiescence acknowledgement. */
  | {
      type: typeof WorkerMessageType.CLEANUP_ERROR
      code: number
      signal?: number
      message: string
      cleanupErrors: string[]
      sleep?: SleepMode
    }
  | { type: typeof WorkerMessageType.OBSERVATION_ERROR; message: string; cleanupErrors: string[] }
  | { type: typeof WorkerMessageType.DEFAULT_SIGNAL; signal: number }
  /** A secondary thread image ran its start section and waits for the owner to let it enter. */
  | { type: typeof WorkerMessageType.THREAD_STARTED }
  /** A secondary thread returned from `wasi_thread_start` and released its own resources. */
  | {
      type: typeof WorkerMessageType.THREAD_RETURNED
      /** The image failed before its start permit was granted; the process goes on. */
      error?: string
      cleanupErrors?: string[]
    }

export interface RuntimeWorkerHost {
  readonly crossOriginIsolated: boolean
  postMessage(message: RuntimeWorkerMessage, transfer?: Transferable[]): void
  addEventListener?(
    type: "error" | "unhandledrejection",
    listener: (event: WorkerTerminalEvent) => void,
  ): void
  removeEventListener?(
    type: "error" | "unhandledrejection",
    listener: (event: WorkerTerminalEvent) => void,
  ): void
}
export interface WorkerTerminalEvent {
  error?: unknown
  reason?: unknown
  preventDefault(): void
}
/** A secondary thread image's entry: its thread id and the guest's start argument, unread. */
export interface ThreadEntry {
  readonly tid: number
  readonly startArg: number
}

export type WorkerResult =
  | { code: number; signal?: number }
  | { error: unknown }
  | { replaced: true }
  /** A secondary thread returned from `wasi_thread_start`: only its image ends. */
  | { threadReturned: true }
export type RuntimeWorkerState = ReturnType<typeof workerProcessState>

export interface WorkerSetupContext<R extends RuntimeWorkerRequest = RuntimeWorkerRequest> {
  request: R
  readonly notifications?: NotificationWaitScope
  readonly signal: AbortSignal
  fs: FilesystemClient
  isolated: boolean
  outcome: OutcomeWord | null
  interrupt?: ControlCells
  runtimeState: RuntimeWorkerState | null
  identity: RuntimeProcessIdentity | null
  readonly processIdentity: import("../../proc/types.js").LogicalProcessIdentity | null
  checkActive(): void
  defaultSignal(signal: number): void
  post(type: OutputStream, data: Uint8Array): boolean
  finish(result: WorkerResult): void
}
export interface WorkerBindingsContext<
  R extends RuntimeWorkerRequest = RuntimeWorkerRequest,
> extends WorkerSetupContext<R> {
  wasi: Wasi
}
export interface WorkerExecutionContext<
  R extends RuntimeWorkerRequest = RuntimeWorkerRequest,
> extends WorkerBindingsContext<R> {
  instance: WebAssembly.Instance
  process?: ProcessABI
}

/** Guest policy stays with the executor, without making its engine bindings, transports or
 * module cache part of the bootstrap. Optional hooks run only in the spawned worker. */
export interface WorkerExecutor<R extends RuntimeWorkerRequest = RuntimeWorkerRequest> {
  readonly kind?: "wasm"
  hostCallFd?: number
  env?(request: R): Record<string, string>
  outcome?: SharedArrayBuffer | OutcomeWord
  requestedSignal?: SharedArrayBuffer
  interrupt?: SharedArrayBuffer
  /** Nonconsuming handled/fatal readiness. Required for executor-owned signal transports
   * (interrupt, requestedSignal or signal) when request.runtimeProcess is absent. */
  interruptPending?(): boolean
  stdio?: Partial<Record<0 | 1 | 2, Stream>>
  setup?(context: WorkerSetupContext<R>): void
  /** Extra import namespaces. The runtime_proc namespace remains owned by Waffle. */
  namespaces?(context: WorkerSetupContext<R>): WebAssembly.Imports
  /** Runs after default stdio/preopen creation, before inherited descriptor binding. */
  beforeBindings?(context: WorkerBindingsContext<R>): void
  /** Mutate or replace the linked import object, after bindings and before instantiation. */
  imports?(
    imports: WebAssembly.Imports,
    context: WorkerBindingsContext<R>,
  ): WebAssembly.Imports | void
  /** Compose one process-local instance group using the complete imports-hook result, including
   * auxiliary namespaces. Late work must call checkActive before publication. */
  instantiate?(
    imports: WebAssembly.Imports,
    context: WorkerBindingsContext<R> & {
      bindMemory(memory: WebAssembly.Memory): void
      enterGuest?: () => void
    },
  ): WebAssembly.Instance | Promise<WebAssembly.Instance>
  initialize?(context: WorkerExecutionContext<R>): void
  /** Structured-cloneable child metadata; filesystem and pipeRegistry are reserved. */
  spawnData?(): Record<string, unknown>
  signal?(signal: number, mode: number): number
  signalError?(signal: number): never
  terminalSignal?(error: unknown): number | undefined
  beforeFinish?(): void
  diagnostic?(message: string): void
  /** Runs after descriptors/filesystem have been released, before the exit acknowledgement. */
  complete?(code: number, signal?: number): ProcessExit
  instantiated?(context: WorkerExecutionContext<R>): void | Promise<void>
  run(context: WorkerExecutionContext<R>, exited: number | null): number | Promise<number>
}

type GuestOnlyHooks = Exclude<keyof WorkerExecutor, "kind" | "setup" | "run">
export type HostProgramExecutor<R extends RuntimeWorkerRequest = RuntimeWorkerRequest> = {
  readonly kind: "host"
  setup?(context: WorkerSetupContext<R>): void
  run(context: HostProgramContext<R>): number | Promise<number>
} & { readonly [K in GuestOnlyHooks]?: never }

export class RuntimeWorkerSignal extends ExecutionUnwind {
  constructor(readonly signal: number) {
    super(`Process stopped by signal ${signal}`)
  }
}
