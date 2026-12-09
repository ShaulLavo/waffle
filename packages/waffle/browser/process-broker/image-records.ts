import type { GraphicsGrant } from "../display/protocol.js";
import type { MemberLease } from "../../group/state.js";
import type { Headroom, Ticket } from "../../memory/reservations.js";
import type { ProcessContext, ProcessHandle } from "../../proc/types.js";
import type { PipeEndpoint } from "../../proc/pipes.js";
import type { WorkerProcessMessage, WorkerProcessTransport } from "../../proc/worker-client.js";
import type { ThreadAggregate } from "../../thread/runtime-protocol.js";
import type { VfsIdentity as FilesystemIdentity } from "../../vfs/runtime-bridge.js";
import type { NotificationBridge } from "../notification-relay.js";
import type { Preview1Network } from "../preview1-network-types.js";
import type { ProcessStartRecord } from "../process-start.js";
import type { TerminalOutputReader } from "../terminal-output.js";
import type {
  MemoryGroupLaunch,
  OwnerImageExtra,
  ProcessController,
  WorkerMemoryObservation,
} from "./contracts.js";
import type { NativeReturnFollowers, NativeStopHandle } from "./native-consumers.js";
import type { ProcessOwnerChannel } from "./process-owner.js";
import type { SocketLaneHold } from "./socket-lanes.js";
import type { ThreadAttachmentEpoch } from "./thread-attachments.js";
import type { ThreadParkHold } from "./thread-park.js";
import type { StopDrain, WorkerImage } from "./worker-image.js";

/**
 * What `ProcessImages` keeps per process image, and what its broker host provides: the image
 * record from local acquisition through its physical stop, and the host contract it calls.
 */
export interface RuntimeChild {
  readonly generation: number;
  /** The launch's executable alias, applied to this image's spawns at page receipt. */
  readonly executableName?: (name: string) => string;
  operationCapture?: number;
  readonly transport: WorkerProcessTransport;
  readonly launch: ImageLaunch;
  /** Shared with the pending launch that created this child. */
  readonly start: ProcessStartRecord;
  controllerStopping?: { pending: Promise<void>; controllerStop: boolean };
  controller?: ProcessController;
  controllerQuiet?: boolean;
  capturedControllerStop?: () => void | Promise<void>;
  controllerNativeReturn?: NativeReturnFollowers;
  controllerNativeStop?: NativeStopHandle;
  fence?: Promise<void>;
  finalFence?: Promise<void>;
  finalQuiet?: boolean;
  revokeController?: () => void;
  nativeReturned?: () => void;
  threads?: Promise<ThreadAggregate | undefined>;
  memory: BigInt64Array;
  identity: Omit<WorkerMemoryObservation, "bytes">;
  /** Token for MappedDirectories so a pending exit proof never pins this child's transports. */
  readonly directoryToken: object;
  notifications?: NotificationBridge;
  filesystem: FilesystemIdentity;
  context: ProcessContext;
  readonly workerImage?: WorkerImage;
  acknowledged: boolean;
  replacementAcknowledged?: boolean;
  failed: boolean;
  stopped: boolean;
  quiescence?: Promise<void>;
  reaped?: void | Promise<void>;
  stopping?: Promise<void>;
  /** Pending exit proof for cooperative exec replacement; never blocks `stopping`. */
  unmapping?: Promise<void>;
  /** Borrowed Worker stop excludes adapter-owned work and member/process retirement. */
  nativeStopping?: Promise<void>;
  /** Exact accepted entry handle, captured before acquisition is published. */
  adapter?: ProcessHandle;
  replacing?: boolean;
  startupStderr?: PipeEndpoint;
  network?: Preview1Network;
  socketLane?: SocketLaneHold;
  threadPark?: ThreadParkHold;
  /** The main image's park, wait, socket, filesystem and owner attachments. */
  attachments?: ThreadAttachmentEpoch;
  /** The main thread's revocation settlement, once started; `revoked` once it settled. */
  revocation?: Promise<void>;
  /** A provider's synchronous refusal of that revocation, rethrown to the registered revoker. */
  revocationRefusal?: { readonly error: unknown };
  revoked?: boolean;
  graphics?: GraphicsGrant;
  cleanup?(): void;
  wake?(): void;
  output?: TerminalOutputReader;
  group?: MemberLease;
  /** The process-owner image key of its owner lane, released after its physical stop. */
  ownerImage?: number;
  ticket?: Ticket;
}

export interface ImageLaunch {
  readonly pending?: {
    readonly start: ProcessStartRecord;
    readonly acquired: Promise<void>;
    readonly settled: Promise<void>;
    readonly acquiring: boolean;
  };
}

export interface ImageControllerBindings {
  readonly controller?: ProcessController;
  readonly controllerQuiet: boolean;
  readonly revokeController?: () => void;
  readonly capturedControllerStop?: () => void | Promise<void>;
  readonly controllerNativeStop?: NativeStopHandle;
  readonly controllerNativeReturn?: NativeReturnFollowers;
  readonly fence?: Promise<void>;
  readonly controllerStopping?: {
    readonly pending: Promise<void>;
    readonly controllerStop: boolean;
  };
}

export interface ImageHost {
  suspended(): boolean;
  /** Register this image with the process owner; undefined when its root has no owner. */
  processOwnerImage(
    transport: WorkerProcessTransport,
    filesystem: FilesystemIdentity,
    extra?: OwnerImageExtra,
  ): { readonly key: number; readonly channel: ProcessOwnerChannel } | undefined;
  /** The owner's acknowledgement of the retirement; see `OwnerAttachmentHost.retire`. */
  retireProcessOwnerImage(key: number): Promise<void> | undefined;
  /** The launched image's Worker stop settled (terminate returned); close its attachment join. */
  processOwnerImageStopSettled(key: number): void;
  /** A launched image's exit proof settled (`true`: unmapped, `false`: unproven). */
  processOwnerImageStopped(key: number, unmapped: boolean): void;
  processOwnerGroupMemberStopped(key: number): void;
  /** What its Worker's terminate waits for on the image's attachment port. */
  processOwnerImageDrain(key: number, fenced: () => boolean): StopDrain;
  launchState(context: ProcessContext): ImageLaunch;
  nativeReturn(pid: number): (() => void) | undefined;
  takeController(pid: number): ImageControllerBindings;
  forgetController(pid: number): void;
  neverConstructed(error: object, pid: number): void;
  admitGroupMember(
    pid: number,
    transport: WorkerProcessTransport,
    join: MemoryGroupLaunch,
    ticket: Headroom | null,
  ): MemberLease;
  acknowledgeReplacement(pid: number, generation: number): Promise<void> | undefined;
  checkGroupIntents(pid: number, directory: string, buffer: SharedArrayBuffer): void;
  collect(pid: number): void;
  closeObservation(pid: number): void;
  failObservation(pid: number, error: unknown): void;
  finalizeProcess(pid: number): Promise<void>;
  retireController(pid: number, controller: ProcessController | undefined): void;
  quiesceProcess(pid: number): void | Promise<void>;
  signalStop(pid: number): void;
  watch(): void;
  report(error: unknown): void;
  runtimeMessage(message: WorkerProcessMessage, pid: number): Promise<void>;
  rejectRuntimeMessage(message: WorkerProcessMessage, pid: number): void;
  revokeExecAccess(pid: number, directory: string, generation: number): void;
}
