import { wakeDirectory } from "../../proc/directory.js";
import { MessageChannelConstructor } from "../../proc/intrinsics/host.js";
import { allocateOwnerLane } from "../../proc/owner/lane.js";
import type { OwnerControlMessage, OwnerPageMessage } from "../../proc/owner/service.js";
import type { OwnerLaunchPayload, OwnerSpawnRequest } from "../../proc/owner/spawn.js";
import type { PipePublicationRegistryHandle } from "../../proc/pipes.js";
import { ProcessErrno, ProcessError } from "../../proc/types.js";
import type { WorkerProcessTransport } from "../../proc/worker-client.js";
import type { VfsIdentity } from "../../vfs/runtime-bridge.js";
import { createModuleWorker, type WorkerSource } from "../worker/source.js";

/** What a guest image's bootstrap carries to reach the process owner. */
export interface ProcessOwnerChannel {
  readonly port: MessagePort;
  readonly lane: SharedArrayBuffer;
  /** Nonzero once the process owner has faulted: every request fails with EIO. */
  readonly fault: SharedArrayBuffer;
}

export interface ProcessOwnerHostOptions {
  readonly worker?: WorkerSource;
  /**
   * Bind `port` as the owner's own kernel host port; resolves to its fence tag. `lost` runs if
   * the kernel Worker is lost later.
   */
  readonly bindKernel?: (port: MessagePort, lost: () => void) => Promise<number>;
  readonly fenceKernel?: (tag: number) => Promise<void>;
  /** Charged control memory for lanes and the fault word. */
  allocate(length: number): SharedArrayBuffer;
  /** Returns a guest image lane's charge once neither the guest nor the owner can map it. */
  release?(buffer: SharedArrayBuffer): void;
  reportStopFailure?(error: unknown): void;
  launch(payload: OwnerLaunchPayload): void;
  /** Runs once, after every internal request promise has already been rejected. */
  fault(error: unknown, fence: Promise<void>): void;
}

const defaultOwnerWorker = (): Worker =>
  new Worker(new URL("../process-owner-worker.ts", import.meta.url), {
    type: "module",
    name: "waffle-process-owner",
  });

interface OwnerBacking {
  readonly registration: OwnerControlMessage;
  readonly root?: OwnerBacking;
}

/** The process owner faulted; the runtime's process layer is gone. */
class ProcessOwnerFault extends Error {
  override readonly name = "ProcessOwnerFault";
}

/**
 * The page's handle on the process-owner Worker. It starts the Worker when the first guest
 * image or host spawn needs it, gives it a kernel port, registers roots and images, sends host
 * spawns and receives launch payloads. Any observable fault (an error event, a startup
 * failure, a post failure the owner reports, or the page terminating the Worker) is terminal:
 * internal requests fail at once and the broker tears the process layer down.
 */
export class ProcessOwnerHost {
  readonly fault: SharedArrayBuffer;
  private worker?: Worker;
  private kernelTag?: Promise<number>;
  /** Control messages sent before the Worker started, replayed in order when it starts. */
  private queued: { message: OwnerControlMessage; transfer: Transferable[] }[] = [];
  /** Structured clones share the backing, but the ledger observes the page's wrapper. */
  private readonly ownerBackings = new Map<number | symbol, OwnerBacking>();
  private nextKey = 1;
  private nextRequest = 1;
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

  constructor(private readonly options: ProcessOwnerHostOptions) {
    this.fault = options.allocate(4);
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

  releaseRoot(key: number): void {
    if (!this.faulted && !this.disposed) this.post({ type: "release-root", key });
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
    this.post({ ...this.image(key, root, transport, filesystem), lane, port: port2 }, [port2]);
    if (launched) this.guestLanes.set(key, { lane, guest: "running" });
    this.imagePorts.set(key, port1);
    try {
      this.start();
    } catch (error) {
      this.imageStopped(key, true);
      throw error;
    }
    return { key, channel: { port: port1, lane, fault: this.fault } };
  }

  /** A page-hosted image, such as a command root, that spawns through `spawn`. */
  registerHostImage(root: number, transport: WorkerProcessTransport, filesystem: VfsIdentity) {
    const key = this.nextKey++;
    this.post(this.image(key, root, transport, filesystem));
    return key;
  }

  /**
   * Record the guest stop independently of the owner's drop. An unproven guest exit keeps
   * the charge until collection even after the owner has dropped the lane.
   */
  imageStopped(key: number, unmapped: boolean): void {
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
    this.imagePorts.get(key)?.close();
    this.imagePorts.delete(key);
    if (!this.faulted && !this.disposed) this.post({ type: "retire-image", key });
  }

  private closeImagePorts(): void {
    for (const port of this.imagePorts.values()) port.close();
    this.imagePorts.clear();
  }

  /** A host spawn. Resolves to the child pid; rejects with the spawn's errno or the fault. */
  spawn(image: number, request: OwnerSpawnRequest): Promise<number> {
    if (this.faulted) return Promise.reject(this.faulted);
    if (this.disposed) return Promise.reject(new ProcessError(29, "process owner is disposed"));
    const id = this.nextRequest++;
    const reply = Promise.withResolvers<number>();
    this.requests.set(id, reply);
    try {
      this.post({ type: "spawn", id, image, request });
      this.start();
    } catch (error) {
      this.requests.delete(id);
      reply.reject(error);
    }
    return reply.promise.then((result) => {
      if (result < 0) throw new ProcessError(-result, "host spawn failed");
      return result;
    });
  }

  /** The page's own termination of the owner is a fault like any other. */
  terminate(reason: unknown = new ProcessOwnerFault("process owner was terminated")): void {
    this.enterFault(reason);
  }

  /** Runtime disposal: stop the Worker without reporting a fault. */
  dispose(): void {
    if (this.disposed) return this.retryStop();
    this.disposed = true;
    this.tryStopWorker();
    this.queued = [];
    this.closeImagePorts();
    const error = new ProcessError(29, "process owner is disposed");
    for (const request of this.takeRequests()) request.reject(error);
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
    this.ownerBackings.clear();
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

  private post(message: OwnerControlMessage, transfer: Transferable[] = []): void {
    if (this.faulted) throw this.faulted;
    if (this.disposed) throw new ProcessError(29, "process owner is disposed");
    if (message.type === "root") this.ownerBackings.set(message.key, { registration: message });
    if (message.type === "image") {
      const root = this.ownerBackings.get(message.root);
      if (!root) throw new ProcessError(ProcessErrno.SRCH, "process owner root is retired");
      this.ownerBackings.set(message.key, { registration: message, root });
    }
    if (this.worker) this.worker.postMessage(message, transfer);
    else this.queued.push({ message, transfer });
  }

  private start(): void {
    if (this.worker || this.faulted || this.disposed) return;
    let worker: Worker;
    try {
      worker = createModuleWorker(this.options.worker ?? defaultOwnerWorker);
    } catch (error) {
      this.enterFault(new ProcessOwnerFault(`process owner failed to start: ${String(error)}`));
      throw this.faulted;
    }
    this.worker = worker;
    worker.onmessage = (event: MessageEvent) => this.message(event.data as OwnerPageMessage);
    worker.onerror = (event: ErrorEvent) => {
      event.preventDefault?.();
      this.enterFault(new ProcessOwnerFault(`process owner failed: ${event.message}`));
    };
    if (this.options.bindKernel) this.bindKernel(worker, this.options.bindKernel);
    const queued = this.queued;
    this.queued = [];
    for (const { message, transfer } of queued) worker.postMessage(message, transfer);
  }

  private bindKernel(
    worker: Worker,
    bind: (port: MessagePort, lost: () => void) => Promise<number>,
  ): void {
    const { port1, port2 } = new MessageChannelConstructor();
    const tag = bind(port1, () => this.kernelLost());
    this.kernelTag = tag;
    // A startup failure is a fault too; the owner then serves nothing.
    tag.catch((error: unknown) =>
      this.enterFault(new ProcessOwnerFault(`process owner kernel port failed: ${String(error)}`)),
    );
    worker.postMessage({ type: "kernel", port: port2 } satisfies OwnerControlMessage, [port2]);
  }

  /** The kernel will answer nothing more: the owner settles what it waits on from it. */
  private kernelLost(): void {
    if (this.faulted || this.disposed || !this.worker) return;
    this.worker.postMessage({ type: "kernel-lost" } satisfies OwnerControlMessage);
  }

  private message(message: OwnerPageMessage): void {
    if (this.faulted || this.disposed) return;
    if (message.type === "launch") {
      this.options.launch(message.payload);
      return;
    }
    if (message.type === "spawn-reply") {
      const request = this.requests.get(message.id);
      this.requests.delete(message.id);
      request?.resolve(message.result);
      return;
    }
    if (message.type === "root-released" || message.type === "image-retired") {
      this.ownerBackings.delete(message.key);
      if (message.type === "image-retired") this.settleLane(message.key);
      return;
    }
    this.enterFault(new ProcessOwnerFault(`process owner faulted: ${message.message}`));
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
    for (const { registration } of this.ownerBackings.values()) {
      if (registration.type === "root" || registration.type === "image")
        directories.add(registration.directory);
    }
    this.tryStopWorker();
    this.queued = [];
    this.closeImagePorts();
    Atomics.store(new Int32Array(this.fault), 0, 1);
    // Every guest waiting on a lane rechecks the fault word now.
    for (const directory of directories) wakeDirectory(directory);
    // Fail every internal request at once, before any teardown can join one of them.
    for (const request of this.takeRequests()) request.reject(error);
    const fenceKernel = this.options.fenceKernel;
    const fence =
      this.kernelTag && fenceKernel
        ? this.kernelTag.then(
            (tag) => fenceKernel(tag),
            () => {},
          )
        : Promise.resolve();
    this.options.fault(error, fence);
  }
}
