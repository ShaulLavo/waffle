import { wakeDirectory } from "../../proc/directory.js";
import { MessageChannelConstructor } from "../../proc/intrinsics/host.js";
import { allocateOwnerLane, OwnerLaneView } from "../../proc/owner/lane.js";
import type { AttachmentPortMessage, SpawnAttachment } from "../../proc/owner/attachment.js";
import { sharedSpawnBacking } from "../../proc/owner/backing.js";
import type {
  OwnerControlMessage,
  OwnerImageMessage,
  OwnerPageMessage,
  PipeNoticeDisposition,
} from "../../proc/owner/service.js";
import type { OwnerLaunchPayload } from "../../proc/owner/spawn.js";
import type { PipePublicationRegistryHandle, PipeSharedHandle } from "../../proc/pipes.js";
import { ProcessErrno, ProcessError } from "../../proc/types.js";
import {
  workerProcessState,
  type OwnerSpawnPlan,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js";
import type { VfsIdentity } from "../../vfs/runtime-bridge.js";
import { createModuleWorker, type WorkerSource } from "../worker/source.js";
import type { SpawnLane } from "./contracts.js";
import type { StopDrain } from "./worker-image.js";
import { ATTACHMENT_DRAIN_MS, AttachmentJoins } from "./spawn-attachments.js";

/** What a guest image's bootstrap carries to reach the process owner. */
export interface ProcessOwnerChannel {
  readonly port: MessagePort;
  readonly lane: SharedArrayBuffer;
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
    /** Seal the lane in the kernel: resolves `true` only on affirmative proof. */
    fence(laneId: number): Promise<boolean>;
    /** The owner can no longer map the lane: its Worker stopped, or it dropped its view. */
    release(laneId: number): void;
  };
  /** The authority-lane kernel is proven stopped or refused the lane. */
  kernelStopped?(): void;
  /** Charged control memory for lanes and the fault word. */
  allocate(length: number): SharedArrayBuffer;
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
  fault(error: unknown, fence: Promise<boolean>): void;
}

const defaultOwnerWorker = (): Worker =>
  new Worker(new URL("../process-owner-worker.ts", import.meta.url), {
    type: "module",
    name: "waffle-process-owner",
  });

const nativeWorkerPost = globalThis.Worker?.prototype.postMessage;
const nativePortPost = globalThis.MessagePort?.prototype.postMessage;

interface LaunchedBacking {
  readonly aliases: readonly SharedArrayBuffer[];
  readonly inherited?: LaunchedBacking;
}

interface RegistrationBacking {
  readonly registration: OwnerControlMessage;
  readonly root?: RegistrationBacking;
  readonly inherited?: LaunchedBacking;
  requests?: Set<string>;
}

interface SpawnBacking {
  readonly buffers: readonly SharedArrayBuffer[];
}

type OwnerBacking = RegistrationBacking | SpawnBacking;

/** The authority lane's hold: the owner maps it until its stop or its `kernel-released`. */
const KERNEL_LANE = Symbol("kernel lane");

/** The originals a page-held attachment port sent: attachments by id, notices by sequence. */
interface PageSent {
  readonly attachments: Map<number, SharedArrayBuffer[]>;
  readonly pipes: Map<number, SharedArrayBuffer[]>;
  pipesPosted: number;
  released: boolean;
}

function record(sent: Map<number, SharedArrayBuffer[]>, index: number, value: unknown): void {
  const buffers = Array.from(sharedSpawnBacking(value));
  if (buffers.length) sent.set(index, buffers);
}

function imageSpawnKey(image: number, id: number): string {
  return `${image}:${id}`;
}

/** The process owner faulted; the runtime's process layer is gone. */
class ProcessOwnerFault extends Error {
  override readonly name = "ProcessOwnerFault";
}

/**
 * The page's handle on the process-owner Worker. It starts the Worker when the first guest
 * image or host spawn needs it, gives it a kernel lane, registers roots and images, sends host
 * spawns and receives launch payloads. Any observable fault (an error event, a startup
 * failure, a post failure the owner reports, or the page terminating the Worker) is terminal:
 * internal requests fail at once and the broker tears the process layer down.
 */
export class ProcessOwnerHost {
  readonly fault: SharedArrayBuffer;
  private worker?: Worker;
  /** The authority lane's id once opened; the lane is sealed in the kernel at most once. */
  private kernelLane?: number;
  private kernelFence?: Promise<boolean>;
  private kernelDone = false;
  /** Control messages sent before the Worker started, replayed in order when it starts. */
  private queued: { message: OwnerControlMessage; transfer: Transferable[] }[] = [];
  /** Structured clones share the backing, but the ledger observes the page's wrapper. */
  private readonly ownerBackings = new Map<number | string | symbol, OwnerBacking>();
  /**
   * Each registered pipe's page-side buffers, by root and pipe id, while the owner's directory
   * may still map them: until its `pipe-retired`, its root's `root-retired`, or a proven stop.
   */
  private readonly ownerPipes = new Map<number, Map<string, SharedArrayBuffer[]>>();
  /** Root retirement proof for the command-root refund gate. */
  private readonly releasing = new Map<number, (dropped: boolean) => void>();
  private readonly launchBackings = new WeakMap<WorkerProcessTransport, LaunchedBacking>();
  private nextKey = 1;
  private faulted?: unknown;
  private terminationFailure?: { readonly error: unknown };
  private stopping = false;
  private disposed = false;
  /**
   * The page's end of each image port. A guest image's end moves to its Worker, so closing it
   * here is a no-op; a page root's end stays here until its image retires.
   */
  private readonly imagePorts = new Map<number, MessagePort>();
  /** Guest-side stop proof for lanes that can be refunded directly. */
  private readonly guestLanes = new Map<
    number,
    { readonly lane: SharedArrayBuffer; guest: "running" | "unmapped" | "unproven" }
  >();
  private readonly requests = new Map<
    number,
    { resolve(result: number): void; reject(error: unknown): void }
  >();
  /** Host spawns supply their attachment here, on the page, with the original wrappers. */
  private readonly hostAttachments = new Map<number, SpawnAttachment>();
  /** Every guest image's lane, read by its attachment join. */
  private readonly lanes = new Map<number, OwnerLaneView>();
  /** What each page-held image's attachment port sent, for the ledger to alias on receipt. */
  private readonly pageSent = new Map<number, PageSent>();
  /** Every guest image's attachment join; see AttachmentJoins. */
  readonly joins: AttachmentJoins;

  constructor(private readonly options: ProcessOwnerHostOptions) {
    this.fault = options.allocate(4);
    this.joins = new AttachmentJoins({
      attachPipe: (handle, rootPid) => options.attachPipe(handle, rootPid),
      rootLive: (rootPid) => options.rootLive(rootPid),
      forward: (image, seq, disposition) => this.forwardNotice(image, seq, disposition),
      announced: (key) => this.lanes.get(key)?.announced() ?? 0,
      attached: (key) => this.lanes.get(key)?.attached() ?? 0,
      published: (key) => this.lanes.get(key)?.published() ?? 0,
      settlePorts: (key) => options.settlePorts?.(key),
      // The lane outlives image-settled: the stop drain and the join release read its counts.
      released: (key) => {
        this.lanes.delete(key);
        this.releasePageSent(key);
      },
      received: (key, id, attachment) =>
        this.alias(this.pageSent.get(key)?.attachments, id, attachment),
      receivedPipe: (key, seq, handle) => this.alias(this.pageSent.get(key)?.pipes, seq, handle),
      report: (error) => options.report(error),
    });
  }

  /** The canonical attach point created a controller: mirror it to the owner's directory. */
  pipeRegistered(root: number, pipe: PipeSharedHandle): void {
    this.postQuietly({ type: "pipe-register", root, pipe });
  }

  private holdOwnerPipe(root: number, pipe: PipeSharedHandle): void {
    const buffers = Array.from(sharedSpawnBacking(pipe));
    if (buffers.length === 0) return;
    const pipes = this.ownerPipes.get(root) ?? new Map<string, SharedArrayBuffer[]>();
    this.ownerPipes.set(root, pipes);
    pipes.set(pipe.id, buffers);
  }

  private dropOwnerPipe(root: number, id: string): void {
    const pipes = this.ownerPipes.get(root);
    pipes?.delete(id);
    if (pipes?.size === 0) this.ownerPipes.delete(root);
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
      this.ownerPipes.delete(key);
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
    launched = false,
  ): { readonly key: number; readonly channel: ProcessOwnerChannel } {
    const key = this.nextKey++;
    const lane = allocateOwnerLane(this.options.allocate);
    const { port1, port2 } = new MessageChannelConstructor();
    const attachments = new MessageChannelConstructor();
    if (launched) this.guestLanes.set(key, { lane, guest: "running" });
    this.imagePorts.set(key, port1);
    this.lanes.set(key, new OwnerLaneView(lane));
    // The page end belongs to the join, not the image: image shutdown never touches it.
    this.joins.open(key, workerProcessState(transport).rootPid, attachments.port1);
    try {
      this.post(
        { ...this.image(key, root, transport, filesystem), lane, port: port2 },
        [port2],
        this.launchBackings.get(transport),
      );
      this.start();
    } catch (error) {
      this.imagePorts.delete(key);
      port1.close();
      port2.close();
      attachments.port2.close();
      if (!launched) this.guestLanes.set(key, { lane, guest: "unmapped" });
      this.imageStopped(key, true);
      // Nothing was published: the owner never settles an image it never registered.
      this.joins.ownerSettled(key);
      this.lanes.delete(key);
      throw error;
    }
    this.trackPageImagePort(key, port1);
    if (!launched && this.joins.has(key)) this.trackPageAttachmentPort(key, attachments.port2);
    return {
      key,
      channel: { port: port1, lane, fault: this.fault, attachments: attachments.port2 },
    };
  }

  /** A page-hosted image, such as a command root, that spawns through `spawn`. */
  registerHostImage(root: number, transport: WorkerProcessTransport, filesystem: VfsIdentity) {
    const key = this.nextKey++;
    this.post(this.image(key, root, transport, filesystem));
    return key;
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
    if (entry.guest === "unmapped") this.options.release?.(entry.lane);
  }

  retireImage(key: number): void {
    // A page-held image has no Worker: its retirement is its stop. A launched one waits for
    // its real stop, reported through `imageStopped`.
    if (!this.guestLanes.has(key)) this.joins.stopSettled(key);
    this.imagePorts.get(key)?.close();
    this.imagePorts.delete(key);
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

  private closeImagePorts(): void {
    for (const port of this.imagePorts.values()) port.close();
    this.imagePorts.clear();
  }

  /** A host spawn. Resolves to the child pid; rejects with the spawn's errno or the fault. */
  spawn(image: number, plan: OwnerSpawnPlan): Promise<number> {
    if (this.faulted) return Promise.reject(this.faulted);
    if (this.disposed) return Promise.reject(new ProcessError(29, "process owner is disposed"));
    const id = this.nextKey++;
    const reply = Promise.withResolvers<number>();
    this.requests.set(id, reply);
    if (plan.attachment) this.hostAttachments.set(id, plan.attachment);
    try {
      this.post({ type: "spawn", id, image, request: plan.request });
      this.start();
    } catch (error) {
      this.requests.delete(id);
      this.hostAttachments.delete(id);
      reply.reject(error);
    }
    return reply.promise.then((result) => {
      if (result < 0) throw new ProcessError(-result, "host spawn failed");
      return result;
    });
  }

  /**
   * A host spawn's attachment, for its launch payload: supplied on the page, never posted.
   * Taken once; a payload that needs none takes nothing.
   */
  takeHostAttachment(id: number): SpawnAttachment | undefined {
    const attachment = this.hostAttachments.get(id);
    this.hostAttachments.delete(id);
    return attachment;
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
    this.closeImagePorts();
    const error = new ProcessError(29, "process owner is disposed");
    this.releaseJoins(error);
    for (const request of this.takeRequests()) request.reject(error);
    // Seal the lane even if the stop threw. A fence the kernel does not acknowledge leaves the
    // lane to the kernel Worker's stop.
    void this.fenceKernel().catch(() => {});
  }

  /** True once no authority lane was opened, or the kernel acknowledged its fence or stopped. */
  get kernelFenced(): boolean {
    return this.kernelDone || !this.options.kernel || this.kernelLane === undefined;
  }

  /**
   * Seal the authority lane in the kernel once the owner is stopping, even when its terminate
   * threw. At most once. Resolves `true` only on affirmative proof from the authority lane.
   */
  fenceKernel(): Promise<boolean> {
    const lane = this.kernelLane;
    const kernel = this.options.kernel;
    if (lane === undefined || !kernel) {
      this.kernelDone = true;
      return Promise.resolve(true);
    }
    this.kernelFence ??= kernel.fence(lane).then((fenced) => {
      if (fenced) this.kernelDone = true;
      return fenced || this.kernelDone;
    });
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
    this.ownerPipes.clear();
    for (const key of this.guestLanes.keys()) this.settleLane(key);
  }

  private image(
    key: number,
    root: number,
    transport: WorkerProcessTransport,
    filesystem: VfsIdentity,
  ): Extract<OwnerControlMessage, { type: "image" }> {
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

  private trackPageImagePort(key: number, port: MessagePort): void {
    const send = nativePortPost ?? port.postMessage;
    const forward = (message: unknown, args: readonly unknown[]) =>
      Reflect.apply(send, port, Array.of<unknown>(message).concat(args));
    // The native port's own methods are not transferred when the guest receives it.
    port.postMessage = (message: OwnerImageMessage, ...args: unknown[]) => {
      const image = this.ownerBackings.get(key);
      if (!image || !("registration" in image) || !message || !Number.isSafeInteger(message.id))
        return forward(message, args);
      const buffers = Array.from(sharedSpawnBacking(message.request));
      if (buffers.length === 0) return forward(message, args);
      const requestKey = imageSpawnKey(key, message.id);
      if (this.ownerBackings.has(requestKey))
        throw new ProcessError(ProcessErrno.AGAIN, "process owner request already sent");
      (image.requests ??= new Set()).add(requestKey);
      this.ownerBackings.set(requestKey, { buffers });
      try {
        forward({ ...message, backing: buffers }, args);
      } catch (error) {
        if (send === nativePortPost) {
          image.requests.delete(requestKey);
          this.ownerBackings.delete(requestKey);
        } else {
          this.enterFault(
            new ProcessOwnerFault(`process owner port send failed: ${String(error)}`),
          );
        }
        throw this.faulted ?? error;
      }
    };
  }

  private releasePageSent(key: number): void {
    const sent = this.pageSent.get(key);
    if (!sent) return;
    this.pageSent.delete(key);
    sent.released = true;
    sent.attachments.clear();
    sent.pipes.clear();
  }

  /** No join outlives the owner, and nothing the joins read keeps an image's lane mapped. */
  private releaseJoins(error: unknown): void {
    this.joins.releaseAll(error);
    this.hostAttachments.clear();
    for (const key of Array.from(this.pageSent.keys())) this.releasePageSent(key);
    this.lanes.clear();
  }

  /**
   * A page-held attachment port clones page-charged cells on the way to the join: record the
   * originals of each attachment and pipe notice the port actually sent, so the join can alias
   * each clone to the charge it shares. A post that throws sent nothing and records nothing.
   */
  private trackPageAttachmentPort(key: number, port: MessagePort): void {
    const send = nativePortPost ?? port.postMessage;
    const sent: PageSent = {
      attachments: new Map(),
      pipes: new Map(),
      pipesPosted: 0,
      released: false,
    };
    this.pageSent.set(key, sent);
    // Close only over `send`, `port`, and `sent` so a retained sender never pins the owner host.
    port.postMessage = (message: AttachmentPortMessage, ...args: unknown[]) => {
      Reflect.apply(send, port, Array.of<unknown>(message).concat(args));
      if (sent.released) return;
      if (message?.type === "pipe") record(sent.pipes, ++sent.pipesPosted, message.handle);
      if (message?.type === "attach" && Number.isSafeInteger(message.id))
        record(sent.attachments, message.id, message.attachment);
    };
  }

  private alias(
    sent: Map<number, SharedArrayBuffer[]> | undefined,
    index: number,
    received: unknown,
  ): void {
    const originals = sent?.get(index);
    if (!originals) return;
    sent!.delete(index);
    const aliases = Array.from(sharedSpawnBacking(received));
    for (let at = 0; at < originals.length; at++) {
      const alias = aliases[at];
      if (alias) this.options.retainAlias?.(originals[at]!, alias);
    }
  }

  private post(
    message: OwnerControlMessage,
    transfer: Transferable[] = [],
    inherited?: LaunchedBacking,
  ): void {
    if (this.faulted) throw this.faulted;
    if (this.disposed) throw new ProcessError(29, "process owner is disposed");
    if (message.type === "root") this.ownerBackings.set(message.key, { registration: message });
    if (message.type === "pipe-register") this.holdOwnerPipe(message.root, message.pipe);
    if (message.type === "image") {
      const root = this.ownerBackings.get(message.root);
      if (!root || !("registration" in root))
        throw new ProcessError(ProcessErrno.SRCH, "process owner root is retired");
      this.ownerBackings.set(message.key, {
        registration: message,
        root,
        ...(inherited ? { inherited } : {}),
      });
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
    if (message.type === "spawn") this.ownerBackings.delete(message.id);
    if (message.type === "pipe-register") this.dropOwnerPipe(message.root, message.pipe.id);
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
      this.kernelDone = true;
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
    this.kernelDone = true;
    if (!this.faulted && !this.disposed && this.worker) {
      try {
        this.send(this.worker, { type: "kernel-stopped" }, []);
      } catch (error) {
        this.enterFault(
          new ProcessOwnerFault(`process owner kernel message failed: ${String(error)}`),
        );
      }
    }
    this.options.kernelStopped?.();
  }

  private message(message: OwnerPageMessage): void {
    if (message.type === "spawn-reply") {
      this.ownerBackings.delete(message.id);
      this.hostAttachments.delete(message.id);
      const request = this.requests.get(message.id);
      this.requests.delete(message.id);
      request?.resolve(message.result);
      return;
    }
    if (message.type === "pipe-retired") {
      this.dropOwnerPipe(message.root, message.id);
      return;
    }
    if (message.type === "root-retired") {
      this.ownerBackings.delete(message.key);
      this.ownerPipes.delete(message.key);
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
    if (message.type === "image-spawn-complete") {
      const key = imageSpawnKey(message.key, message.id);
      const image = this.ownerBackings.get(message.key);
      if (image && "registration" in image) image.requests?.delete(key);
      this.ownerBackings.delete(key);
      return;
    }
    if (message.type === "image-settled") {
      this.joins.ownerSettled(message.key);
      const hold = this.ownerBackings.get(message.key);
      if (hold && "registration" in hold)
        for (const key of hold.requests ?? []) this.ownerBackings.delete(key);
      this.ownerBackings.delete(message.key);
      this.settleLane(message.key);
      return;
    }
    if (this.faulted || this.disposed) return;
    if (message.type === "launch") {
      this.retainForwardedBacking(message.payload);
      this.options.launch(message.payload);
      return;
    }
    this.enterFault(new ProcessOwnerFault(`process owner faulted: ${message.message}`));
  }

  private retainForwardedBacking(payload: OwnerLaunchPayload): void {
    const sourceImage =
      payload.sourceImage === undefined ? undefined : this.ownerBackings.get(payload.sourceImage);
    // A transferred image port has no page-side sender. Its inherited page backing follows
    // its descendants, and the image registration keeps it until all of its owner turns finish.
    const inherited =
      sourceImage && "registration" in sourceImage ? sourceImage.inherited : undefined;
    const aliases = this.retainSpawnAliases(payload.forwardedBacking);
    if (aliases.length) {
      this.launchBackings.set(payload.transport, { aliases, ...(inherited ? { inherited } : {}) });
    } else if (inherited) {
      this.launchBackings.set(payload.transport, inherited);
    }
  }

  private retainSpawnAliases(
    forwarded: OwnerLaunchPayload["forwardedBacking"],
  ): SharedArrayBuffer[] {
    if (!forwarded) return [];
    const { source, aliases } = forwarded;
    const key = source.image === undefined ? source.id : imageSpawnKey(source.image, source.id);
    const held = this.ownerBackings.get(key);
    if (!held || !("buffers" in held)) return [];
    const retained: SharedArrayBuffer[] = [];
    for (const { index, buffer } of aliases) {
      const original = held.buffers[index];
      if (original && this.options.retainAlias?.(original, buffer)) retained.push(buffer);
    }
    return retained;
  }

  private takeRequests() {
    const requests = Array.from(this.requests.values());
    this.requests.clear();
    return requests;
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
    this.closeImagePorts();
    // Step 1 of the receipt fence: no join may hold a receipt, a port or a SAB past the fault.
    this.releaseJoins(error);
    Atomics.store(new Int32Array(this.fault), 0, 1);
    // Every guest waiting on a lane rechecks the fault word now.
    for (const directory of directories) wakeDirectory(directory);
    // Fail every internal request at once, before any teardown can join one of them.
    for (const request of this.takeRequests()) request.reject(error);
    const fence = this.fenceKernel();
    void fence.catch(() => {});
    this.options.fault(error, fence);
  }
}

/** A queued message that belongs to `root`, one of its images, or one of its pipes. */
function namesRoot(message: OwnerControlMessage, root: number): boolean {
  if (message.type === "root") return message.key === root;
  if (
    message.type === "image" ||
    message.type === "pipe-register" ||
    message.type === "pipe-retire"
  )
    return message.root === root;
  return false;
}
