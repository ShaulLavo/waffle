import { wakeDirectory } from "../../proc/directory.js";
import { MessageChannelConstructor } from "../../proc/intrinsics/host.js";
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OWNER_LANE_BYTES,
  OwnerLaneView,
  type OwnerRequestArea,
} from "../../proc/owner/lane.js";
import type { SpawnAttachment } from "../../proc/owner/attachment.js";
import { sharedSpawnBacking } from "../../proc/owner/backing.js";
import type {
  OwnerControlMessage,
  OwnerPageMessage,
  PipeNoticeDisposition,
} from "../../proc/owner/service.js";
import type { OwnerLaunchPayload } from "../../proc/owner/spawn.js";
import type { PipePublicationRegistryHandle, PipeSharedHandle } from "../../proc/pipes.js";
import { ProcessErrno, ProcessError } from "../../proc/types.js";
import { workerProcessState, type WorkerProcessTransport } from "../../proc/worker-client.js";
import type { VfsIdentity } from "../../vfs/runtime-bridge.js";
import { createModuleWorker, type WorkerSource } from "../worker/source.js";
import type { SpawnLane } from "./contracts.js";
import type { StopDrain } from "./worker-image.js";
import { ATTACHMENT_DRAIN_MS, AttachmentJoins } from "./spawn-attachments.js";

/** What a guest image's bootstrap carries to reach the process owner. */
export interface ProcessOwnerChannel {
  readonly lane: SharedArrayBuffer;
  /** The image's private request body region. */
  readonly body: SharedArrayBuffer;
  /** The owner's doorbell sequence, shared by every image. */
  readonly doorbell: SharedArrayBuffer;
  /** Nonzero once the process owner has faulted: every request fails with EIO. */
  readonly fault: SharedArrayBuffer;
  /** The image's end of its attachment port: launch attachments and pipe notices. */
  readonly attachments: MessagePort;
}

export interface ProcessOwnerHostOptions {
  readonly worker?: WorkerSource;
  /** The owner's authority lane on the filesystem kernel; absent when the runtime has none. */
  readonly kernel?: {
    /** `stopped` runs once the kernel Worker is stopped, or when admission is refused. */
    open(stopped: () => void): SpawnLane;
    /** Seal the lane in the kernel: a live owner's later requests go unserved. */
    fence(laneId: number): Promise<void>;
    /** The owner can no longer map the lane: its Worker stopped, or it dropped its view. */
    release(laneId: number): void;
  };
  /** Charged control memory for lanes and the fault word. */
  allocate(length: number): SharedArrayBuffer;
  /** A charged growable region, charged at its maximum: an image's request body. */
  allocateGrowable(initial: number, maximum: number): SharedArrayBuffer;
  /** Returns a guest image lane's charge once neither the guest nor the owner can map it. */
  release?(buffer: SharedArrayBuffer): void;
  retainAlias?(original: SharedArrayBuffer, alias: SharedArrayBuffer): boolean;
  reportStopFailure?(error: unknown): void;
  launch(payload: OwnerLaunchPayload): void;
  /** The canonical attach of a guest's pipe notice under the root it was admitted with. */
  attachPipe(handle: unknown, rootPid: number): PipeNoticeDisposition;
  /** False once the page released the root `rootPid`. */
  rootLive(rootPid: number): boolean;
  /** The image's `settlePorts` step, before its attachment port's page end closes. */
  settlePorts?(key: number): void;
  report(error: unknown): void;
  /** Runs once, after every internal request promise has already been rejected. */
  fault(error: unknown, fence: Promise<void>): void;
}

const defaultOwnerWorker = (): Worker =>
  new Worker(new URL("../process-owner-worker.ts", import.meta.url), {
    type: "module",
    name: "waffle-process-owner",
  });

const nativeWorkerPost = globalThis.Worker?.prototype.postMessage;
const nativePortPost = globalThis.MessagePort?.prototype.postMessage;

interface RegistrationBacking {
  readonly registration: OwnerControlMessage;
  readonly root?: RegistrationBacking;
}

interface LaneBacking {
  readonly buffers: readonly SharedArrayBuffer[];
}

type OwnerBacking = RegistrationBacking | LaneBacking;

/** The authority lane's hold: the owner maps it until its stop or its `kernel-released`. */
const KERNEL_LANE = Symbol("kernel lane");

function imageSpawnKey(image: number, id: number): string {
  return `${image}:${id}`;
}

/**
 * Who maps an image's request area on the page side. A guest Worker reports its physical stop;
 * an embedder's root channel is handed out and never reports one; a command root's area is the
 * page's own, returned once the owner settles the image.
 */
export type ImageHolder = "guest" | "embedder" | "command";

/** The process owner faulted; the runtime's process layer is gone. */
class ProcessOwnerFault extends Error {
  override readonly name = "ProcessOwnerFault";
}

/**
 * The page's handle on the process-owner Worker. It starts the Worker when the first image is
 * registered, gives it a kernel lane, registers roots and images with their request areas,
 * and receives launch payloads. No spawn crosses a message: every image, page-hosted or not,
 * publishes on its own lane and rings the doorbell. Any observable fault (an error event, a startup
 * failure, a post failure the owner reports, or the page terminating the Worker) is terminal:
 * internal requests fail at once and the broker tears the process layer down.
 */
export class ProcessOwnerHost {
  readonly fault: SharedArrayBuffer;
  readonly doorbell: SharedArrayBuffer;
  private worker?: Worker;
  /** The authority lane's id once opened; the lane is sealed in the kernel at most once. */
  private kernelLane?: number;
  private kernelFence?: Promise<void>;
  /** Control messages sent before the Worker started, replayed in order when it starts. */
  private queued: { message: OwnerControlMessage; transfer: Transferable[] }[] = [];
  /** Structured clones share the backing, but the ledger observes the page's wrapper. */
  private readonly ownerBackings = new Map<number | string | symbol, OwnerBacking>();
  /** Root retirement proof for the command-root refund gate. */
  private readonly releasing = new Map<number, (dropped: boolean) => void>();
  private nextKey = 1;
  private faulted?: unknown;
  private terminationFailure?: { readonly error: unknown };
  private stopping = false;
  private disposed = false;
  /** Guest-side stop proof for lanes that can be refunded directly. */
  private readonly guestLanes = new Map<
    number,
    { readonly area: OwnerRequestArea; guest: "running" | "unmapped" | "unproven" }
  >();
  /** Command-root areas, returned once the owner settles their image or stops. */
  private readonly commandAreas = new Map<number, OwnerRequestArea>();
  /** Command images that take host spawns: registered and not yet retired. */
  private readonly liveCommands = new Set<number>();
  /** Pending page host spawns by image key; rejected synchronously when they can never finish. */
  private readonly hostWaiters = new Map<number, Set<(error: unknown) => void>>();
  /** Every guest image's lane, read by its attachment join. */
  private readonly lanes = new Map<number, OwnerLaneView>();
  /** Attachments a page-held port sent, by `image:id`, for the ledger to alias. */
  private readonly sentAttachments = new Map<string, SharedArrayBuffer[]>();
  /** Page-held images' pipe notices in send order: the join attaches these originals. */
  private readonly sentPipes = new Map<number, unknown[]>();
  /** The producer ends of page-held images' attachment ports, closed with their image. */
  private readonly pageAttachmentPorts = new Map<number, MessagePort>();
  /** Every guest image's attachment join; see AttachmentJoins. */
  readonly joins: AttachmentJoins;

  constructor(private readonly options: ProcessOwnerHostOptions) {
    this.fault = options.allocate(4);
    this.doorbell = options.allocate(OWNER_DOORBELL_BYTES);
    this.joins = new AttachmentJoins({
      attachPipe: (handle, rootPid) => options.attachPipe(handle, rootPid),
      rootLive: (rootPid) => options.rootLive(rootPid),
      forward: (image, seq, disposition) => this.forwardNotice(image, seq, disposition),
      announced: (key) => this.lanes.get(key)?.announced() ?? 0,
      attached: (key) => this.lanes.get(key)?.attached() ?? 0,
      published: (key) => this.lanes.get(key)?.published() ?? 0,
      settlePorts: (key) => options.settlePorts?.(key),
      received: (key, id, attachment) => this.aliasAttachment(key, id, attachment),
      pipeReceived: (key, handle) => this.originalPipe(key, handle),
      report: (error) => options.report(error),
    });
  }

  /**
   * An image's request area: its lane and body region, charged in the step that admits the
   * image, before anything is handed over that would need rolling back. Throws, holding nothing,
   * when the ledger denies either part.
   */
  allocateArea(): OwnerRequestArea {
    const lane = this.options.allocate(OWNER_LANE_BYTES);
    try {
      return allocateOwnerRequestArea({
        lane: () => lane,
        body: (initial, maximum) => this.options.allocateGrowable(initial, maximum),
      });
    } catch (error) {
      this.options.release?.(lane);
      throw error;
    }
  }

  /** Return an area's charge once neither the owner nor any image can map it. */
  releaseArea(area: OwnerRequestArea): void {
    this.options.release?.(area.lane);
    this.options.release?.(area.body);
  }

  /** The canonical attach point created a controller: mirror it to the owner's directory. */
  pipeRegistered(root: number, pipe: PipeSharedHandle): void {
    this.postQuietly({ type: "pipe-register", root, pipe });
  }

  pipeRetired(root: number, id: string): void {
    this.postQuietly({ type: "pipe-retire", root, id });
  }

  private forwardNotice(image: number, seq: number, disposition: PipeNoticeDisposition): void {
    this.postQuietly({ type: "pipe-notice", image, seq, disposition });
  }

  /** A forward to an owner that is gone has no reader: its fault teardown owns the rest. */
  private postQuietly(message: OwnerControlMessage): void {
    if (this.faulted || this.disposed) return;
    try {
      this.post(message);
    } catch (error) {
      if (!this.faulted && !this.disposed) this.options.report(error);
    }
  }

  get failed(): unknown {
    return this.faulted;
  }

  registerRoot(transport: WorkerProcessTransport, filesystem: VfsIdentity): number {
    const registry = (transport.data as { pipeRegistry?: PipePublicationRegistryHandle })
      .pipeRegistry;
    if (!registry) throw new TypeError("process root has no pipe registry");
    const key = this.nextKey++;
    this.post({
      type: "root",
      key,
      directory: transport.directory,
      identity: transport.identity,
      pipeRegistry: registry,
      vfsAllocator: filesystem.allocator,
    });
    return key;
  }

  /** Resolves true when no owner image or turn still holds this root's backing. */
  releaseRoot(key: number): Promise<boolean> {
    if (this.faulted || this.disposed) return Promise.resolve(false);
    if (!this.worker) {
      this.queued = this.queued.filter(({ message, transfer }) => {
        if (!namesRoot(message, key)) return true;
        this.dropUnsent(message, transfer);
        return false;
      });
      return Promise.resolve(true);
    }
    const dropped = Promise.withResolvers<boolean>();
    this.releasing.set(key, dropped.resolve);
    try {
      this.post({ type: "release-root", key });
    } catch (error) {
      this.settleRelease(key, false);
      throw error;
    }
    return dropped.promise;
  }

  /**
   * A guest image: the returned channel goes into its bootstrap. A runtime-launched guest
   * reports its physical stop through `imageStopped`, which with the owner's drop releases its
   * lane; an embedder's root image never does, so its lane waits for its receipt.
   */
  registerImage(
    root: number,
    transport: WorkerProcessTransport,
    filesystem: VfsIdentity,
    holder: ImageHolder = "embedder",
    area: OwnerRequestArea = this.allocateArea(),
  ): { readonly key: number; readonly channel: ProcessOwnerChannel } {
    const key = this.nextKey++;
    const attachments = new MessageChannelConstructor();
    if (holder === "guest") this.guestLanes.set(key, { area, guest: "running" });
    if (holder === "command") this.commandAreas.set(key, area);
    this.lanes.set(key, new OwnerLaneView(area));
    // The page end belongs to the join, not the image: image shutdown never touches it.
    this.joins.open(key, workerProcessState(transport).rootPid, attachments.port1);
    try {
      this.post({
        ...this.image(key, root, transport, filesystem),
        lane: area.lane,
        body: area.body,
      });
      // A command image starts the owner with its first host spawn.
      if (holder !== "command") this.start();
    } catch (error) {
      attachments.port2.close();
      this.commandAreas.delete(key);
      if (holder !== "guest") this.guestLanes.set(key, { area, guest: "unmapped" });
      this.imageStopped(key, true);
      // Nothing was published: the owner never settles an image it never registered.
      this.joins.ownerSettled(key);
      throw error;
    }
    if (holder !== "guest") this.trackPageAttachmentPort(key, attachments.port2);
    if (holder === "command") this.liveCommands.add(key);
    return {
      key,
      channel: {
        lane: area.lane,
        body: area.body,
        doorbell: this.doorbell,
        fault: this.fault,
        attachments: attachments.port2,
      },
    };
  }

  /**
   * The drain before image `key`'s Worker is terminated. A fenced image, one whose outcome is
   * published or whose admission closed, can no longer have a request admitted, so what it
   * counted is waited for within `ATTACHMENT_DRAIN_MS`; an unfenced one gets no extra time.
   */
  imageDrain(key: number, fenced: () => boolean): StopDrain {
    return {
      drain: () => this.joins.drain(key, fenced() ? ATTACHMENT_DRAIN_MS : 0),
      terminated: () => this.joins.terminated(key),
    };
  }

  /**
   * Record the guest stop independently of the owner's drop. An unproven guest exit keeps
   * the charge until collection even after the owner has dropped the lane.
   */
  imageStopped(key: number, unmapped: boolean): void {
    this.joins.stopSettled(key);
    const entry = this.guestLanes.get(key);
    if (!entry) return;
    entry.guest = unmapped ? "unmapped" : "unproven";
    this.settleLane(key);
  }

  private settleLane(key: number): void {
    const entry = this.guestLanes.get(key);
    if (!entry || this.ownerBackings.has(key) || entry.guest === "running") return;
    this.guestLanes.delete(key);
    if (entry.guest === "unmapped") this.releaseArea(entry.area);
  }

  retireImage(key: number): void {
    // A page-held image has no Worker: its retirement is its stop. A launched one waits for
    // its real stop, reported through `imageStopped`.
    if (!this.guestLanes.has(key)) this.joins.stopSettled(key);
    this.liveCommands.delete(key);
    this.closePageAttachmentPorts(key);
    this.rejectHostWaiters(new ProcessError(ProcessErrno.SRCH, "command image has retired"), key);
    if (!this.faulted && !this.disposed) this.post({ type: "retire-image", key });
  }

  private settleRelease(key: number, dropped: boolean): void {
    this.releasing.get(key)?.(dropped);
    this.releasing.delete(key);
  }

  private rejectReleases(): void {
    for (const resolve of this.releasing.values()) resolve(false);
    this.releasing.clear();
  }

  /**
   * A page host spawn on image `key`'s lane. It rejects synchronously, before anything can join
   * it, on an owner fault, disposal, or the image's retirement; the caller keeps its source
   * descriptors open until it settles.
   */
  hostSpawn(key: number, spawn: () => Promise<number>): Promise<number> {
    if (this.faulted) return Promise.reject(this.faulted);
    if (this.disposed) return Promise.reject(new ProcessError(29, "process owner is disposed"));
    // The owner no longer scans a retired image's lane: a publication there would never end.
    if (!this.liveCommands.has(key))
      return Promise.reject(new ProcessError(ProcessErrno.SRCH, "command image has retired"));
    try {
      this.start();
    } catch (error) {
      return Promise.reject(error);
    }
    const stopped = Promise.withResolvers<number>();
    const waiters = this.hostWaiters.get(key) ?? new Set<(error: unknown) => void>();
    this.hostWaiters.set(key, waiters);
    waiters.add(stopped.reject);
    const settled = () => {
      waiters.delete(stopped.reject);
      if (!waiters.size && this.hostWaiters.get(key) === waiters) this.hostWaiters.delete(key);
    };
    let running: Promise<number>;
    try {
      running = spawn();
    } catch (error) {
      running = Promise.reject(error);
    }
    const result = Promise.race([running, stopped.promise]);
    void result.then(settled, settled);
    return result;
  }

  private closePageAttachmentPorts(key?: number): void {
    const keys = key === undefined ? Array.from(this.pageAttachmentPorts.keys()) : [key];
    for (const each of keys) {
      this.pageAttachmentPorts.get(each)?.close();
      this.pageAttachmentPorts.delete(each);
      this.sentPipes.delete(each);
    }
  }

  private rejectHostWaiters(error: unknown, key?: number): void {
    const keys = key === undefined ? Array.from(this.hostWaiters.keys()) : [key];
    for (const each of keys) {
      const waiters = Array.from(this.hostWaiters.get(each) ?? []);
      this.hostWaiters.delete(each);
      for (const reject of waiters) reject(error);
    }
  }

  /** The page's own termination of the owner is a fault like any other. */
  terminate(reason: unknown = new ProcessOwnerFault("process owner was terminated")): void {
    this.enterFault(reason);
  }

  /** Runtime disposal: stop the Worker without reporting a fault. */
  dispose(): void {
    if (this.disposed) return this.retryStop();
    this.disposed = true;
    this.dropQueued();
    this.tryStopWorker();
    this.rejectReleases();
    const error = new ProcessError(29, "process owner is disposed");
    this.releaseJoins(error);
    this.rejectHostWaiters(error);
    this.closePageAttachmentPorts();
    // Seal the lane even if the stop threw. A fence the kernel does not acknowledge leaves the
    // lane to the kernel Worker's stop.
    void this.fenceAuthorityLane().catch(() => {});
  }

  /**
   * Seal the authority lane in the kernel once the owner is stopping, even when its terminate
   * threw. At most once. The lane retires once the owner is also proven to have let go of it.
   */
  private fenceAuthorityLane(): Promise<void> {
    const lane = this.kernelLane;
    const kernel = this.options.kernel;
    this.kernelFence ??= lane === undefined || !kernel ? Promise.resolve() : kernel.fence(lane);
    return this.kernelFence;
  }

  /** The owner no longer maps the authority lane: drop its hold and tell the filesystem. */
  private releaseKernelLane(): void {
    if (!this.ownerBackings.delete(KERNEL_LANE)) return;
    if (this.kernelLane !== undefined) this.options.kernel?.release(this.kernelLane);
  }

  get stopFailure() {
    return this.terminationFailure;
  }

  retryStop(): void {
    if (this.terminationFailure) this.tryStopWorker();
  }

  private tryStopWorker(): void {
    if (this.stopping) return;
    this.stopping = true;
    try {
      this.worker?.terminate();
    } catch (error) {
      this.terminationFailure = { error };
      this.options.reportStopFailure?.(error);
      return;
    } finally {
      this.stopping = false;
    }
    this.worker = undefined;
    this.terminationFailure = undefined;
    // Main's owner-stop proof until #972 replaces it with an acknowledgement or a real exit.
    this.releaseKernelLane();
    this.ownerBackings.clear();
    for (const key of this.guestLanes.keys()) this.settleLane(key);
    for (const key of this.commandAreas.keys()) this.releaseCommandArea(key);
  }

  private image(
    key: number,
    root: number,
    transport: WorkerProcessTransport,
    filesystem: VfsIdentity,
  ): Omit<Extract<OwnerControlMessage, { type: "image" }>, "lane" | "body"> {
    return {
      type: "image",
      key,
      root,
      directory: transport.directory,
      slot: transport.slot,
      pid: transport.pid,
      generation: transport.generation,
      vfsPid: filesystem.pid,
      caller: filesystem.caller,
      ...(transport.cgroup === undefined ? {} : { cgroup: transport.cgroup }),
      ...(transport.commandTransfer ? { commandTransfer: transport.commandTransfer } : {}),
    };
  }

  /** No join outlives the owner, and nothing the joins read keeps an image's lane mapped. */
  private releaseJoins(error: unknown): void {
    this.joins.releaseAll(error);
    this.sentAttachments.clear();
    this.sentPipes.clear();
    this.lanes.clear();
  }

  /**
   * A page-held attachment port clones page-charged cells on the way to the join: record
   * the originals so the join can alias each clone to the charge it shares.
   */
  private trackPageAttachmentPort(key: number, port: MessagePort): void {
    this.pageAttachmentPorts.set(key, port);
    const send = nativePortPost ?? port.postMessage;
    port.postMessage = (message: unknown, ...args: unknown[]) => {
      const attach = message as {
        type?: unknown;
        id?: unknown;
        attachment?: unknown;
        handle?: unknown;
      } | null;
      if (attach?.type === "pipe")
        this.sentPipes.set(key, (this.sentPipes.get(key) ?? []).concat(attach.handle));
      if (attach?.type === "attach" && Number.isSafeInteger(attach.id)) {
        const buffers = Array.from(sharedSpawnBacking(attach.attachment));
        if (buffers.length)
          this.sentAttachments.set(imageSpawnKey(key, attach.id as number), buffers);
      }
      return Reflect.apply(send, port, Array.of<unknown>(message).concat(args));
    };
  }

  /**
   * A page-held image's pipe notice arrives as a clone: attach the page's original, whose
   * buffers carry the page's charges, in place of the clone of the same pipe.
   */
  private originalPipe(key: number, handle: unknown): unknown {
    const sent = this.sentPipes.get(key);
    const original = sent?.shift() as { readonly id?: unknown } | undefined;
    if (sent?.length === 0) this.sentPipes.delete(key);
    if (original?.id === undefined || original.id !== (handle as { id?: unknown } | null)?.id)
      return handle;
    return original;
  }

  private aliasAttachment(key: number, id: number, attachment: SpawnAttachment): void {
    const sentKey = imageSpawnKey(key, id);
    const originals = this.sentAttachments.get(sentKey);
    if (!originals) return;
    this.sentAttachments.delete(sentKey);
    const aliases = Array.from(sharedSpawnBacking(attachment));
    for (let index = 0; index < originals.length; index++) {
      const alias = aliases[index];
      if (alias) this.options.retainAlias?.(originals[index]!, alias);
    }
  }

  private post(message: OwnerControlMessage, transfer: Transferable[] = []): void {
    if (this.faulted) throw this.faulted;
    if (this.disposed) throw new ProcessError(29, "process owner is disposed");
    if (message.type === "root") this.ownerBackings.set(message.key, { registration: message });
    if (message.type === "image") {
      const root = this.ownerBackings.get(message.root);
      if (!root || !("registration" in root))
        throw new ProcessError(ProcessErrno.SRCH, "process owner root is retired");
      this.ownerBackings.set(message.key, { registration: message, root });
    }
    if (this.worker) this.send(this.worker, message, transfer);
    else this.queued.push({ message, transfer });
  }

  private send(worker: Worker, message: OwnerControlMessage, transfer: Transferable[]): void {
    let send: Worker["postMessage"] | undefined;
    try {
      send = worker.postMessage;
      Reflect.apply(send, worker, [message, transfer]);
    } catch (error) {
      if (!send || send === nativeWorkerPost) this.dropUnsent(message, transfer);
      else this.enterFault(new ProcessOwnerFault(`process owner send failed: ${String(error)}`));
      throw this.faulted ?? error;
    }
  }

  private dropUnsent(message: OwnerControlMessage, transfer: readonly Transferable[]): void {
    if (message.type === "root" || message.type === "image") this.ownerBackings.delete(message.key);
    // An owner that never received its lane never mapped it.
    if (message.type === "kernel") this.releaseKernelLane();
    for (const item of transfer) if (item instanceof MessagePort) item.close();
  }

  private dropQueued(): void {
    for (const { message, transfer } of this.queued) this.dropUnsent(message, transfer);
    this.queued = [];
  }

  private start(): void {
    if (this.worker || this.faulted || this.disposed) return;
    let worker: Worker;
    try {
      worker = createModuleWorker(this.options.worker ?? defaultOwnerWorker);
    } catch (error) {
      this.failStartup(error);
    }
    this.worker = worker;
    worker.onmessage = (event: MessageEvent) => this.message(event.data as OwnerPageMessage);
    worker.onerror = (event: ErrorEvent) => {
      event.preventDefault?.();
      this.enterFault(new ProcessOwnerFault(`process owner failed: ${event.message}`));
    };
    const queued = this.queued;
    this.queued = [];
    let attempted = 0;
    try {
      // The doorbell precedes every image: the owner scans each image as it registers.
      this.send(worker, { type: "doorbell", doorbell: this.doorbell }, []);
      if (this.options.kernel) this.openKernel(worker, this.options.kernel);
      for (const { message, transfer } of queued) {
        attempted++;
        this.send(worker, message, transfer);
      }
    } catch (error) {
      for (const { message, transfer } of queued.slice(attempted))
        this.dropUnsent(message, transfer);
      this.failStartup(error);
    }
  }

  private failStartup(error: unknown): never {
    this.enterFault(new ProcessOwnerFault(`process owner failed to start: ${String(error)}`));
    throw this.faulted;
  }

  /**
   * The lane goes to the owner before the kernel admits it: a request the owner publishes
   * meanwhile is served once the lane attaches, and a loss wakes it either way. Its hold keeps
   * the page's wrapper, and so its charge, until the owner is proven to have let go.
   */
  private openKernel(worker: Worker, kernel: NonNullable<ProcessOwnerHostOptions["kernel"]>): void {
    // A kernel already stopped reports so inside `open`: the proof follows the lane message.
    const opening = { done: false, stopped: false };
    const lane = kernel.open(() => {
      if (opening.done) this.kernelStopped();
      else opening.stopped = true;
    });
    this.kernelLane = lane.laneId;
    this.ownerBackings.set(KERNEL_LANE, { buffers: [lane.sab] });
    opening.done = true;
    this.send(worker, { type: "kernel", lane: lane.sab, epoch: lane.ownerEpoch }, []);
    if (opening.stopped) this.kernelStopped();
    // A stop proof that could not be sent faulted the owner: register nothing more.
    if (this.faulted) throw this.faulted;
  }

  /**
   * No record the lane cloned can still be live: the owner may settle the exits it holds. It
   * waits on this, so a send that fails is an owner fault.
   */
  private kernelStopped(): void {
    if (this.faulted || this.disposed || !this.worker) return;
    try {
      this.send(this.worker, { type: "kernel-stopped" }, []);
    } catch (error) {
      this.enterFault(
        new ProcessOwnerFault(`process owner kernel message failed: ${String(error)}`),
      );
    }
  }

  private message(message: OwnerPageMessage): void {
    if (message.type === "root-retired") {
      this.ownerBackings.delete(message.key);
      this.settleRelease(message.key, true);
      return;
    }
    if (message.type === "kernel-released") {
      // After the kernel's stop the owner dropped its view: it can no longer map the lane. A
      // valid release holds even when it races a failed stop.
      this.releaseKernelLane();
      return;
    }
    if (message.type === "refused") {
      this.joins.refused(message.key, message.id);
      return;
    }
    if (message.type === "image-settled") {
      this.lanes.delete(message.key);
      this.joins.ownerSettled(message.key);
      this.ownerBackings.delete(message.key);
      this.settleLane(message.key);
      this.releaseCommandArea(message.key);
      return;
    }
    if (this.faulted || this.disposed) return;
    if (message.type === "launch") {
      this.options.launch(message.payload);
      return;
    }
    this.enterFault(new ProcessOwnerFault(`process owner faulted: ${message.message}`));
  }

  /** A command image's area, once the owner no longer maps it. */
  private releaseCommandArea(key: number): void {
    const area = this.commandAreas.get(key);
    if (!area || this.ownerBackings.has(key)) return;
    this.commandAreas.delete(key);
    this.releaseArea(area);
  }

  private enterFault(error: unknown): void {
    if (this.faulted || this.disposed) return;
    this.faulted = error;
    const directories = new Set<SharedArrayBuffer>();
    for (const held of this.ownerBackings.values()) {
      if (!("registration" in held)) continue;
      const { registration } = held;
      if (registration.type === "root" || registration.type === "image")
        directories.add(registration.directory);
    }
    this.dropQueued();
    this.tryStopWorker();
    this.rejectReleases();
    // Step 1 of the receipt fence: no join may hold a receipt, a port or a SAB past the fault.
    this.releaseJoins(error);
    Atomics.store(new Int32Array(this.fault), 0, 1);
    // Every guest waiting on a lane rechecks the fault word now.
    for (const directory of directories) wakeDirectory(directory);
    // Fail every host spawn at once, before any teardown can join one of them.
    this.rejectHostWaiters(error);
    this.closePageAttachmentPorts();
    this.options.fault(error, this.fenceAuthorityLane());
  }
}

/** A queued message that hands the owner `root` or one of its images. */
function namesRoot(message: OwnerControlMessage, root: number): boolean {
  if (message.type === "root") return message.key === root;
  return message.type === "image" && message.root === root;
}
