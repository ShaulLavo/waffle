import type { GraphicsGrant } from "../display/protocol.js"
import type { MemberLease } from "../../group/state.js"
import type { Headroom, Ticket } from "../../memory/reservations.js"
import type { ProcessContext, ProcessHandle } from "../../proc/types.js"
import type { PipeEndpoint } from "../../proc/pipes.js"
import type { WorkerProcessMessage, WorkerProcessTransport } from "../../proc/worker-client.js"
import type {
  VfsConnection as FilesystemConnection,
  VfsIdentity as FilesystemIdentity,
} from "../../vfs/runtime-bridge.js"
import type { NotificationBridge } from "../notification-relay.js"
import type { Preview1Network } from "../preview1-network-types.js"
import type { ProcessStartRecord } from "../process-start.js"
import type { TerminalOutputReader } from "../terminal-output.js"
import type {
  MemoryGroupLaunch,
  ProcessController,
  WorkerLaunchOptions,
  WorkerMemoryObservation,
} from "./contracts.js"
import type { NativeReturnFollowers, NativeStopHandle } from "./native-consumers.js"
import type { OwnerImageRegistration, ProcessOwnerChannel } from "./process-owner.js"
import type { SocketLaneHold } from "./socket-lanes.js"
import type {
  AttachedThread,
  ThreadAttachmentEpoch,
  ThreadAttachmentProvider,
} from "./threads/attachments.js"
import type { ThreadParkHold } from "./threads/park.js"
import type { StopDrain, WorkerImage } from "./worker-image.js"
import type { SharedGuestAlias, SharedGuestBacking } from "../../memory/shared-guest.js"

/**
 * What `ProcessImages` keeps per process image, and what its broker host provides: the image
 * record from local acquisition through its physical stop, and the host contract it calls.
 */
export interface RuntimeChild {
  readonly generation: number
  /** The launch's executable alias, applied to this image's spawns at page receipt. */
  readonly executableName?: (name: string) => string
  operationCapture?: number
  readonly transport: WorkerProcessTransport
  readonly launch: ImageLaunch
  /** Shared with the pending launch that created this child. */
  readonly start: ProcessStartRecord
  controllerStopping?: { pending: Promise<void>; controllerStop: boolean }
  controller?: ProcessController
  controllerQuiet?: boolean
  capturedControllerStop?: () => void | Promise<void>
  controllerNativeReturn?: NativeReturnFollowers
  controllerNativeStop?: NativeStopHandle
  fence?: Promise<void>
  finalFence?: Promise<void>
  finalQuiet?: boolean
  revokeController?: () => void
  nativeReturned?: () => void
  memory: BigInt64Array
  identity: Omit<WorkerMemoryObservation, "bytes">
  /** Token for MappedDirectories so a pending exit proof never pins this child's transports. */
  readonly directoryToken: object
  notifications?: NotificationBridge
  filesystem: FilesystemIdentity
  context: ProcessContext
  readonly workerImage?: WorkerImage
  acknowledged: boolean
  replacementAcknowledged?: boolean
  failed: boolean
  stopped: boolean
  quiescence?: Promise<void>
  reaped?: void | Promise<void>
  stopping?: Promise<void>
  /** Pending exit proof for cooperative exec replacement; never blocks `stopping`. */
  unmapping?: Promise<void>
  /** Borrowed Worker stop excludes adapter-owned work and member/process retirement. */
  nativeStopping?: Promise<void>
  /** Exact accepted entry handle, captured before acquisition is published. */
  adapter?: ProcessHandle
  replacing?: boolean
  startupStderr?: PipeEndpoint
  network?: Preview1Network
  socketLane?: SocketLaneHold
  threadPark?: ThreadParkHold
  /** The main image's park, wait, socket, filesystem and owner attachments. */
  attachments?: ThreadAttachmentEpoch
  /** The main thread's revocation settlement, once started; `revoked` once it settled. */
  revocation?: Promise<void>
  /** A provider's synchronous refusal of that revocation, rethrown to the registered revoker. */
  revocationRefusal?: { readonly error: unknown }
  revoked?: boolean
  graphics?: GraphicsGrant
  cleanup?(): void
  wake?(): void
  output?: TerminalOutputReader
  group?: MemberLease
  /** The process-owner image key of its owner lane, released after its physical stop. */
  ownerImage?: number
  ticket?: Ticket
  /** A threaded process's shared memory and its secondary thread images. */
  sharedGuest?: SharedGuestImages
}

/**
 * The shared memory of a threaded process's epoch and the images that map it. The main image
 * (tid 1) is the `RuntimeChild` that holds this record; every other thread image is in `threads`.
 */
export interface SharedGuestImages {
  readonly backing: SharedGuestBacking
  /** The main image's alias. */
  readonly alias: SharedGuestAlias
  /** The memory the aliases map, once the main image's alias transferred it. */
  memory?: WebAssembly.Memory
  /** The main image's launch; every thread image's start request is built from it. */
  launch?: WorkerLaunchOptions
  readonly threads: Map<number, ThreadImageRecord>
  /**
   * The providers of a secondary thread's attachments, installed by the thread component when
   * it loads; the epoch's attachments ask it for every tid but the main image's.
   */
  threadAttachment?: (name: string, thread: AttachedThread) => ThreadAttachmentProvider
  /** The backing's retirement, once every image's stop started. */
  retiring?: Promise<void>
  /** Whether the process's outcome sealed the backing's admission. */
  sealed: boolean
  /**
   * Whether the image that ended the process reported its end, after writing its diagnostics:
   * until then the supervisor does not confirm the exit and revoke the process's filesystem.
   */
  ended: boolean
}

/** A secondary thread image of a threaded process, from its launch to its physical stop. */
export interface ThreadImageRecord {
  readonly tid: number
  /** The `thread-spawn` whose reservation the image binds. */
  readonly spawnTicket: number
  readonly ticket: Ticket
  readonly alias: SharedGuestAlias
  readonly workerImage: WorkerImage
  readonly threadPark: ThreadParkHold
  readonly memory: BigInt64Array
  readonly claim: Int32Array<SharedArrayBuffer>
  socketLane?: SocketLaneHold
  sibling?: FilesystemConnection
  ownerImage?: number
  output?: TerminalOutputReader
  posted: boolean
  /** The alias was transferred into the start request; only its stop settles it from then. */
  transferred?: boolean
  /** The image's operation diagnostics row, while it has one. */
  operationCapture?: number
  revocation?: Promise<void>
  stopping?: Promise<void>
  /** Settles true once the image reported its start section ran, false when it stops first. */
  readonly started: ReturnType<typeof Promise.withResolvers<boolean>>
  /** Settles once the image's Worker stopped, proven or not. */
  readonly stopped: ReturnType<typeof Promise.withResolvers<void>>
}

export interface ImageLaunch {
  readonly pending?: {
    readonly start: ProcessStartRecord
    readonly acquired: Promise<void>
    readonly settled: Promise<void>
    readonly acquiring: boolean
  }
}

export interface ImageControllerBindings {
  readonly controller?: ProcessController
  readonly controllerQuiet: boolean
  readonly revokeController?: () => void
  readonly capturedControllerStop?: () => void | Promise<void>
  readonly controllerNativeStop?: NativeStopHandle
  readonly controllerNativeReturn?: NativeReturnFollowers
  readonly fence?: Promise<void>
  readonly controllerStopping?: {
    readonly pending: Promise<void>
    readonly controllerStop: boolean
  }
}

export interface ImageHost {
  suspended(): boolean
  /** Register this image with the process owner; undefined when its root has no owner. */
  processOwnerImage(
    transport: WorkerProcessTransport,
    filesystem: FilesystemIdentity,
    extra?: OwnerImageRegistration,
  ): { readonly key: number; readonly channel: ProcessOwnerChannel } | undefined
  /** Thread image `key` ran its start section; see `ProcessOwnerHost.threadReady`. */
  threadReady(key: number): void
  /** No image was bound for `thread-spawn` ticket `ticket`; see `ProcessOwnerHost.threadFailed`. */
  threadFailed(ticket: number): void
  /** The owner's acknowledgement of the retirement; see `OwnerAttachmentHost.retire`. */
  retireProcessOwnerImage(key: number): Promise<void> | undefined
  /** The launched image's Worker stop settled (terminate returned); close its attachment join. */
  processOwnerImageStopSettled(key: number): void
  /** A launched image's exit proof settled (`true`: unmapped, `false`: unproven). */
  processOwnerImageStopped(key: number, unmapped: boolean): void
  processOwnerGroupMemberStopped(key: number): void
  /** What its Worker's terminate waits for on the image's attachment port. */
  processOwnerImageDrain(key: number, fenced: () => boolean): StopDrain
  launchState(context: ProcessContext): ImageLaunch
  nativeReturn(pid: number): (() => void) | undefined
  takeController(pid: number): ImageControllerBindings
  forgetController(pid: number): void
  neverConstructed(error: object, pid: number): void
  admitGroupMember(
    pid: number,
    transport: WorkerProcessTransport,
    join: MemoryGroupLaunch,
    ticket: Headroom | null,
  ): MemberLease
  acknowledgeReplacement(pid: number, generation: number): Promise<void> | undefined
  checkGroupIntents(pid: number, directory: string, buffer: SharedArrayBuffer): void
  collect(pid: number): void
  closeObservation(pid: number): void
  failObservation(pid: number, error: unknown): void
  finalizeProcess(pid: number): Promise<void>
  retireController(pid: number, controller: ProcessController | undefined): void
  quiesceProcess(pid: number): void | Promise<void>
  signalStop(pid: number): void
  watch(): void
  report(error: unknown): void
  runtimeMessage(message: WorkerProcessMessage, pid: number): Promise<void>
  rejectRuntimeMessage(message: WorkerProcessMessage, pid: number): void
  revokeExecAccess(pid: number, directory: string, generation: number): void
}
