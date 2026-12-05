import { OpenDescription } from "../core/descriptors.js";
import { requireBootstrapClaim } from "../core/control/bootstrap-claim.ts";
import { isInstance } from "./intrinsics.ts";
import {
  PipeController,
  PipeEndpoint,
  PipePublicationRegistry,
  SharedPipe,
  attachPipeController,
  attachPipeEndpoint,
  attachPipePublicationRegistry,
  pipeSharedHandle,
  type PipeEndpointHandle,
  type PipeOptions,
  type PipePublicationRegistryHandle,
  type PipeReservation,
  type PipeSharedHandle,
} from "./pipes.js";
import {
  PtyEndpoint,
  allocatePtyGeometry,
  attachPtyEndpoint,
  type PtyEndpointHandle,
} from "./pty.js";
import {
  workerProcessState,
  type WorkerDescriptorCodec,
  type WorkerProcessTransport,
} from "./worker-client.js";

export interface WorkerPipeDescriptorToken {
  kind: "pipe";
  endpoint: PipeEndpointHandle;
}
export interface WorkerPtyDescriptorToken extends PtyEndpointHandle {
  kind: "pty";
}
export function isWorkerPipeDescriptorToken(token: unknown): token is WorkerPipeDescriptorToken {
  return typeof token === "object" && token !== null && "kind" in token && token.kind === "pipe";
}
export function isWorkerPtyDescriptorToken(token: unknown): token is WorkerPtyDescriptorToken {
  return typeof token === "object" && token !== null && "kind" in token && token.kind === "pty";
}
export interface WorkerPipeCodecOptions extends Pick<PipeOptions, "allocateShared"> {
  /** Filesystem and terminal resources remain owned by their own transfer adapters. */
  fallback?: WorkerDescriptorCodec;
  /** Controller imports register the shared pipe with their one responsive relay owner. */
  onPipe?(handle: PipeEndpointHandle): void;
}

/** An endpoint token transfers its retained lifetime, rather than cloning a new reference on
 * import. The page's proxy and the guest therefore close the same lifetime idempotently.
 */
export function createWorkerPipeCodec(options: WorkerPipeCodecOptions = {}): WorkerDescriptorCodec {
  return {
    export(descriptor, pid): unknown {
      // Exec keeps its pid, so forProcess describes the source's own endpoint without a new
      // reference; the page retains the successor's reference before the exec commits.
      if (isInstance(descriptor.resource, PtyEndpoint)) {
        const endpoint = descriptor.resource.forProcess(pid);
        return { kind: "pty", ...endpoint.handle() } satisfies WorkerPtyDescriptorToken;
      }
      if (!isInstance(descriptor.resource, PipeEndpoint)) {
        if (options.fallback) return options.fallback.export(descriptor, pid);
        throw new TypeError(`unsupported worker descriptor: ${descriptor.resource.kind}`);
      }
      const endpoint = descriptor.resource.forProcess(pid);
      return { kind: "pipe", endpoint: endpoint.handle() } satisfies WorkerPipeDescriptorToken;
    },
    import(token, pid): OpenDescription {
      if (isWorkerPtyDescriptorToken(token)) {
        if (token.read.pid !== pid || token.write.pid !== pid)
          throw new TypeError("pty descriptor belongs to another process");
        // A retired image's token reaches neither the relay owner nor the pipe.
        requireBootstrapClaim(token);
        requireBootstrapClaim(token.read);
        requireBootstrapClaim(token.write);
        options.onPipe?.(token.read);
        options.onPipe?.(token.write);
        const endpoint = attachPtyEndpoint(token, options);
        return new OpenDescription(endpoint, () => endpoint.close());
      }
      if (!isWorkerPipeDescriptorToken(token)) {
        if (options.fallback) return options.fallback.import(token, pid);
        throw new TypeError("unsupported worker descriptor token");
      }
      if (token.endpoint.pid !== pid)
        throw new TypeError("pipe descriptor belongs to another process");
      requireBootstrapClaim(token.endpoint);
      options.onPipe?.(token.endpoint);
      const endpoint = attachPipeEndpoint(token.endpoint, options);
      return new OpenDescription(endpoint, () => endpoint.close());
    },
    discard(token): void {
      if (isWorkerPtyDescriptorToken(token)) {
        try {
          attachPipeEndpoint(token.read, options).close();
        } finally {
          attachPipeEndpoint(token.write, options).close();
        }
        return;
      }
      if (isWorkerPipeDescriptorToken(token)) attachPipeEndpoint(token.endpoint, options).close();
      else if (options.fallback) options.fallback.discard(token);
      else throw new TypeError("unsupported worker descriptor token");
    },
  };
}

/**
 * Exec admission, on the page: retain an independent successor reference to the source's pipe
 * or PTY end that `token` describes, so the source can dispose its table before the successor
 * starts. Returns the successor's token, or `undefined` for a non-pipe token.
 */
export function retainSuccessorToken(
  token: unknown,
  pid: number,
  options: Pick<PipeOptions, "allocateShared">,
): WorkerPipeDescriptorToken | WorkerPtyDescriptorToken | undefined {
  if (isWorkerPtyDescriptorToken(token)) {
    if (token.read.pid !== pid || token.write.pid !== pid)
      throw new TypeError("pty descriptor belongs to another process");
    if (token.role !== "master" && token.role !== "slave")
      throw new TypeError("invalid pty endpoint role");
    // Attaching borrows the source's references; only retainSuccessor takes new ones.
    const read = attachPipeEndpoint(token.read, options);
    const write = attachPipeEndpoint(token.write, options);
    const source = new PtyEndpoint(token.role, read, write, token.geometry);
    return { kind: "pty", ...source.retainSuccessor().handle() };
  }
  if (!isWorkerPipeDescriptorToken(token)) return undefined;
  if (token.endpoint.pid !== pid) throw new TypeError("pipe descriptor belongs to another process");
  const endpoint = attachPipeEndpoint(token.endpoint, options).retainSuccessor();
  return { kind: "pipe", endpoint: endpoint.handle() };
}

interface WorkerPipeHostBaseOptions {
  transport: WorkerProcessTransport;
  /**
   * Publishes a new pipe to the page's canonical attach point before its endpoints reach guest
   * code: a guest image posts it on its attachment port, a page host attaches it directly.
   */
  notice?(handle: PipeEndpointHandle): void;
  /** Pipe notices no longer travel on the Worker channel; see `notice`. */
  postMessage?: never;
  fallback?: WorkerDescriptorCodec;
  pipe?: Pick<PipeOptions, "capacity" | "maxWriters" | "maxReaders">;
}

type WorkerPipeRegistry = PipePublicationRegistry | PipePublicationRegistryHandle;
export type WorkerPipeHostOptions = WorkerPipeHostBaseOptions &
  (
    | { registry?: WorkerPipeRegistry; allocateShared?: never }
    | { registry: WorkerPipeRegistry; allocateShared: NonNullable<PipeOptions["allocateShared"]> }
  );

/** Guest-worker factory and codec composition, separate from the pipe-free ownership stub.
 * A manual controller has no background relay loop and can be garbage-collected after export.
 * Do not dispose it on creator exit: independent descendants may still hold its endpoints.
 */
export class WorkerPipeHost {
  readonly registry: PipePublicationRegistry;
  private readonly pid: number;
  constructor(private readonly options: WorkerPipeHostOptions) {
    if (options.allocateShared && !options.registry)
      throw new TypeError("tracked pipe allocation requires a supplied registry");
    const state = workerProcessState(options.transport);
    this.pid = state.pid;
    if (isInstance(options.registry, PipePublicationRegistry)) this.registry = options.registry;
    else if (options.registry) this.registry = attachPipePublicationRegistry(options.registry);
    else this.registry = new PipePublicationRegistry({ wake: state.wake });
    if (!options.registry) this.registry.registerProcess(this.pid);
    else if (this.registry.isRevoked(this.pid)) throw new Error("pipe process is revoked");
  }
  codec(
    fallback: WorkerDescriptorCodec | undefined = this.options.fallback,
  ): WorkerDescriptorCodec {
    return createWorkerPipeCodec({ fallback, allocateShared: this.options.allocateShared });
  }
  createPipe(): readonly [PipeEndpoint, PipeEndpoint] {
    const controller = new PipeController({
      ...this.options.pipe,
      registry: this.registry,
      allocateShared: this.options.allocateShared,
      bootstrapClaim: this.options.transport.bootstrapClaim,
      relay: "manual",
    });
    let reader: PipeEndpoint | undefined, writer: PipeEndpoint | undefined;
    try {
      reader = controller.retain(this.pid, "read");
      writer = controller.retain(this.pid, "write");
      // Publish before returning endpoints to guest code. No guest-created MessageChannel or
      // page reply lies on this synchronous path; the page alone starts the relay loop.
      this.options.notice?.(reader.handle());
      return [reader, writer];
    } catch (error) {
      reader?.close();
      writer?.close();
      controller.dispose();
      throw error;
    }
  }
  createPty(cols: number, rows: number): readonly [PtyEndpoint, PtyEndpoint] {
    const geometry = allocatePtyGeometry(cols, rows, this.options.allocateShared);
    const input = this.createPipe();
    const slaveIn = input[0];
    const masterOut = input[1];
    let masterIn: PipeEndpoint | undefined;
    let slaveOut: PipeEndpoint | undefined;
    try {
      const output = this.createPipe();
      masterIn = output[0];
      slaveOut = output[1];
      return [
        new PtyEndpoint("master", masterIn, masterOut, geometry),
        new PtyEndpoint("slave", slaveIn, slaveOut, geometry),
      ];
    } catch (error) {
      slaveIn.close();
      masterOut.close();
      masterIn?.close();
      slaveOut?.close();
      throw error;
    }
  }
  /** Host capability, not a guest ABI: call only after process/job authority and default action
   * selection. It freezes even cursors on descendant-created pipes the page has not seen yet.
   */
  revokeProcess(pid: number): void {
    this.registry.revoke(pid);
  }
}

export interface WorkerPipeBrokerOptions extends Pick<
  PipeOptions,
  "allocateShared" | "relayYield"
> {
  /** Production owns an automatic relay; manual mode supports an embedding's shared pump. */
  relay?: "auto" | "manual";
  /**
   * Mirrors the canonical attach point to the process owner's per-root pipe directory: a
   * register when `attach` creates a controller, a retire when `retire` removes one.
   */
  forward?: {
    register(root: number, pipe: PipeSharedHandle): void;
    retire(root: number, id: string): void;
  };
}
interface AttachedPipe {
  readonly controller: PipeController;
  readonly shared: SharedPipe;
  /** The authenticated root the first attach named, if any. */
  readonly root?: number;
}
/** One controller per pipe, identified across structured-cloned SAB wrappers by its stable id. */
export class WorkerPipeBroker {
  private readonly controllers = new Map<string, AttachedPipe>();
  private disposed = false;
  constructor(private readonly options: WorkerPipeBrokerOptions = {}) {}
  get size(): number {
    return this.controllers.size;
  }
  /**
   * The canonical attach point. `root` is the root the caller authenticated: the image that
   * posted the notice, the process a descriptor is imported into, or the image launched with
   * this stderr. A pipe already closed is registered and retired in the same call.
   */
  attach(handle: PipeEndpointHandle, root?: number): PipeController {
    if (this.disposed) throw new Error("worker pipe broker is disposed");
    // A cached controller must not stand in for a retired image's handle to the same pipe.
    requireBootstrapClaim(handle);
    const existing = this.controllers.get(handle.id);
    if (existing) return existing.controller;
    // Register before starting: an already-closed delayed announcement can synchronously
    // report closure as its automatic relay starts, without leaving a stale map entry.
    let controller: PipeController | undefined = undefined;
    controller = attachPipeController(handle, {
      relay: "manual",
      allocateShared: this.options.allocateShared,
      relayYield: this.options.relayYield,
      onClosed: () => {
        if (controller) this.retire(handle.id, controller);
      },
    });
    const shared = pipeSharedHandle(handle);
    this.controllers.set(handle.id, {
      controller,
      shared: new SharedPipe(shared, this.options),
      ...(root === undefined ? {} : { root }),
    });
    if (root !== undefined) this.options.forward?.register(root, shared);
    if (controller.closed) this.retire(handle.id, controller);
    else if (this.options.relay !== "manual") controller.startRelay();
    return controller;
  }
  /**
   * Receipt: the child's endpoint for a reservation the owner took, with a fresh lifetime
   * cell charged here. The reservation holds a reference, so its pipe is still attached.
   */
  bind(reservation: PipeReservation, fdflags: SharedArrayBuffer): PipeEndpointHandle {
    const shared = this.pipe(reservation).shared;
    const lifetime = (this.options.allocateShared ?? allocateLifetime)(4);
    return shared.bind(reservation, lifetime, fdflags).handle();
  }
  /** Receipt refusal or teardown: drop a reservation no endpoint owns. */
  release(reservation: PipeReservation): void {
    this.pipe(reservation).shared.release(reservation);
  }
  private pipe(reservation: PipeReservation): AttachedPipe {
    const attached = this.controllers.get(reservation.pipeId);
    if (!attached) throw new Error("reserved pipe is not attached");
    return attached;
  }
  /** Exec admission: the successor's own reference to a source pipe or PTY end. */
  retainSuccessor(token: unknown, pid: number) {
    return retainSuccessorToken(token, pid, this.options);
  }
  /** `root`: the root of the process the codec imports descriptors into. */
  codec(fallback?: WorkerDescriptorCodec, root?: number): WorkerDescriptorCodec {
    return createWorkerPipeCodec({
      fallback,
      allocateShared: this.options.allocateShared,
      onPipe: (handle) => {
        this.attach(handle, root);
      },
    });
  }
  pump(): void {
    for (const [id, { controller }] of this.controllers) {
      controller.pumpRelay();
      this.retire(id, controller);
    }
  }
  recoverReservations(owner: number): void {
    if (owner === 0) return;
    for (const { controller } of this.controllers.values()) controller.recoverReservations(owner);
  }
  private retire(id: string, controller: PipeController): void {
    // EOF is not terminal: readers may still drain committed bytes, and inherited child
    // endpoints outlive their creator. Only the shared all-references-closed state retires.
    const attached = this.controllers.get(id);
    if (!controller.closed || attached?.controller !== controller) return;
    this.controllers.delete(id);
    controller.dispose();
    if (attached.root !== undefined) this.options.forward?.retire(attached.root, id);
  }
  /** Embeddings stop their task's consumers first. Disposing a shared pipe while a background
   * descendant still uses it would revoke that independent process's endpoints as well.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const { controller } of this.controllers.values()) controller.dispose();
    this.controllers.clear();
  }
}

function allocateLifetime(length: number): SharedArrayBuffer {
  return new SharedArrayBuffer(length);
}
