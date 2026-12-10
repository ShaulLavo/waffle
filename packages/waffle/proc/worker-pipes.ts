import { OpenDescription } from "../core/descriptors.js";
import { requireBootstrapClaim, type BootstrapClaimed } from "../core/control/bootstrap-claim.ts";
import {
  Int32ArrayConstructor,
  isInstance,
  isSharedArrayBuffer,
  sharedArrayBufferByteLength,
  typedArrayBuffer,
  typedArrayByteOffset,
} from "./intrinsics.ts";
import { PipeDirection } from "../core/slot-kind.js";
import { allocatePipeBuffer } from "./pipe/control.js";
import {
  PipeController,
  PipeEndpoint,
  PipePublicationRegistry,
  attachPipeController,
  attachPipeEndpoint,
  attachPipePublicationRegistry,
  type PipeEndpointHandle,
  type PipeOptions,
  type PipePublicationRegistryHandle,
  type PipeReservation,
  type PipeSharedHandle,
} from "./pipes.js";
import { pipeSharedHandle } from "./pipe/shared-pipe.js";
import { TtyEndpoint, type TtyEndpointTransport } from "./tty/endpoint.js";
import { TtyRole } from "./tty/table.js";
import {
  workerProcessState,
  type WorkerDescriptorCodec,
  type WorkerProcessTransport,
} from "./worker-client.js";
import { NodeKinds } from "../core/node-kinds.js";
import { ResourceKind } from "./owner/resource-kind.js";

export interface WorkerPipeDescriptorToken {
  kind: typeof ResourceKind.PIPE;
  endpoint: PipeEndpointHandle;
}
export interface WorkerTtyDescriptorToken extends BootstrapClaimed {
  kind: typeof ResourceKind.TTY;
  slot: number;
  generation: number;
  endpointId: number;
  role: TtyRole;
  viaCtty?: boolean;
  fdflags: SharedArrayBuffer;
  transferId?: number;
}
export function isWorkerPipeDescriptorToken(token: unknown): token is WorkerPipeDescriptorToken {
  return (
    typeof token === "object" && token !== null && "kind" in token && token.kind === NodeKinds.PIPE
  );
}
export function isWorkerTtyDescriptorToken(token: unknown): token is WorkerTtyDescriptorToken {
  return (
    typeof token === "object" &&
    token !== null &&
    "kind" in token &&
    token.kind === ResourceKind.TTY
  );
}
export interface WorkerPipeCodecOptions extends Pick<
  PipeOptions,
  "allocateShared" | "checkActive" | "interrupted" | "sharedDirectoryWake"
> {
  /** Filesystem and terminal resources remain owned by their own transfer adapters. */
  fallback?: WorkerDescriptorCodec;
  /** Controller imports register the shared pipe with their one responsive relay owner. */
  onPipe?(handle: PipeEndpointHandle): void;
  /** Guest-side TTY transport used to wrap inherited TTY tokens into local `TtyEndpoint` proxies. */
  ttyTransport?: TtyEndpointTransport | (() => TtyEndpointTransport);
  /** Page-side rollback hook releasing an unadopted TTY transfer hold on discard. */
  onReleaseTtyTransfer?(transferId: number): void;
  /** Directory wake word notified on job stop; imported pipes match this per endpoint. */
  directoryWake?: Int32Array;
}

function sameWakeWord(left: Int32Array | undefined, right: Int32Array | undefined): boolean {
  if (
    !left ||
    !right ||
    !isInstance(left, Int32ArrayConstructor) ||
    !isInstance(right, Int32ArrayConstructor)
  )
    return false;
  return (
    typedArrayBuffer(left) === typedArrayBuffer(right) &&
    typedArrayByteOffset(left) === typedArrayByteOffset(right)
  );
}

/** An endpoint token transfers its retained lifetime, rather than cloning a new reference on
 * import. The page's proxy and the guest therefore close the same lifetime idempotently.
 */
export function createWorkerPipeCodec(options: WorkerPipeCodecOptions = {}): WorkerDescriptorCodec {
  return {
    export(descriptor, pid): unknown {
      if (isInstance(descriptor.resource, TtyEndpoint)) {
        const tty = descriptor.resource;
        return {
          kind: ResourceKind.TTY,
          slot: tty.slot,
          generation: tty.generation,
          endpointId: tty.endpointId,
          role: tty.role,
          ...(tty.viaCtty ? { viaCtty: true } : {}),
          fdflags: tty.fdflagsBuffer,
        } satisfies WorkerTtyDescriptorToken;
      }
      if (!isInstance(descriptor.resource, PipeEndpoint)) {
        if (options.fallback) return options.fallback.export(descriptor, pid);
        throw new TypeError(`unsupported worker descriptor: ${descriptor.resource.kind}`);
      }
      const endpoint = descriptor.resource.forProcess(pid);
      return {
        kind: NodeKinds.PIPE,
        endpoint: endpoint.handle(),
      } satisfies WorkerPipeDescriptorToken;
    },
    import(token, pid): OpenDescription {
      if (isWorkerTtyDescriptorToken(token)) {
        requireBootstrapClaim(token);
        if (
          (token.role !== TtyRole.MASTER && token.role !== TtyRole.SLAVE) ||
          !isSharedArrayBuffer(token.fdflags) ||
          sharedArrayBufferByteLength(token.fdflags) !== 4
        ) {
          throw new TypeError("invalid tty descriptor token");
        }
        if (!options.ttyTransport) {
          let closed = false;
          const release = () => {
            if (closed) return;
            closed = true;
            if (token.transferId !== undefined) options.onReleaseTtyTransfer?.(token.transferId);
          };
          return new OpenDescription(
            {
              kind: NodeKinds.TERMINAL,
              read: () => 0,
              write: () => 0,
              readiness: () => ({ readable: false, writable: false, hangup: false }),
              close: release,
            },
            release,
          );
        }
        const transport =
          typeof options.ttyTransport === "function"
            ? options.ttyTransport()
            : options.ttyTransport;
        const endpoint = new TtyEndpoint(
          token.slot,
          token.generation,
          token.endpointId,
          token.role,
          transport,
          token.fdflags,
          0,
          token.viaCtty === true,
        );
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
      const sharedDirectoryWake =
        options.directoryWake !== undefined
          ? sameWakeWord(token.endpoint.wake, options.directoryWake)
          : options.sharedDirectoryWake === true;
      const endpoint = attachPipeEndpoint(token.endpoint, {
        allocateShared: options.allocateShared,
        checkActive: options.checkActive,
        interrupted: options.interrupted,
        sharedDirectoryWake,
      });
      return new OpenDescription(endpoint, () => endpoint.close());
    },
    discard(token): void {
      if (isWorkerTtyDescriptorToken(token)) {
        if (token.transferId !== undefined) options.onReleaseTtyTransfer?.(token.transferId);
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
 * end that `token` describes, so the source can dispose its table before the successor starts.
 * Returns the successor's token, or `undefined` for a non-pipe token.
 */
export function retainSuccessorToken(
  token: unknown,
  pid: number,
  options: Pick<PipeOptions, "allocateShared">,
): WorkerPipeDescriptorToken | undefined {
  if (!isWorkerPipeDescriptorToken(token)) return undefined;
  if (token.endpoint.pid !== pid) throw new TypeError("pipe descriptor belongs to another process");
  const endpoint = attachPipeEndpoint(token.endpoint, options).retainSuccessor();
  return { kind: NodeKinds.PIPE, endpoint: endpoint.handle() };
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
  checkActive?(): void;
  interrupted?(): boolean;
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
  private readonly directoryWake: Int32Array;
  private readonly sharedDirectoryWake: boolean;
  constructor(private readonly options: WorkerPipeHostOptions) {
    if (options.allocateShared && !options.registry)
      throw new TypeError("tracked pipe allocation requires a supplied registry");
    const state = workerProcessState(options.transport);
    this.pid = state.pid;
    this.directoryWake = state.wake;
    if (isInstance(options.registry, PipePublicationRegistry)) this.registry = options.registry;
    else if (options.registry) this.registry = attachPipePublicationRegistry(options.registry);
    else this.registry = new PipePublicationRegistry({ wake: state.wake });
    this.sharedDirectoryWake = sameWakeWord(this.registry.wake, state.wake);
    if (!options.registry) this.registry.registerProcess(this.pid);
    else if (this.registry.isRevoked(this.pid)) throw new Error("pipe process is revoked");
  }
  codec(
    fallback: WorkerDescriptorCodec | undefined = this.options.fallback,
    ttyTransport?: TtyEndpointTransport | (() => TtyEndpointTransport),
  ): WorkerDescriptorCodec {
    return createWorkerPipeCodec({
      fallback,
      allocateShared: this.options.allocateShared,
      checkActive: this.options.checkActive,
      interrupted: this.options.interrupted,
      directoryWake: this.directoryWake,
      ...(ttyTransport ? { ttyTransport } : {}),
    });
  }
  createPipe(): readonly [PipeEndpoint, PipeEndpoint] {
    const controller = new PipeController({
      ...this.options.pipe,
      registry: this.registry,
      allocateShared: this.options.allocateShared,
      checkActive: this.options.checkActive,
      interrupted: this.options.interrupted,
      sharedDirectoryWake: this.sharedDirectoryWake,
      bootstrapClaim: this.options.transport.bootstrapClaim,
      relay: "manual",
    });
    let reader: PipeEndpoint | undefined, writer: PipeEndpoint | undefined;
    try {
      reader = controller.retain(this.pid, PipeDirection.READ);
      writer = controller.retain(this.pid, PipeDirection.WRITE);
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
  /** Releases an unadopted TTY transfer hold when a token is discarded or a page proxy closes. */
  onReleaseTtyTransfer?(transferId: number): void;
}
interface AttachedPipe {
  readonly controller: PipeController;
  /** The authenticated root the first attach named, if any. */
  readonly root?: number;
  /** Made for the fs kernel's FIFO holder: no process owner's pipe directory mirrors it. */
  readonly kernel?: true;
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
    this.controllers.set(handle.id, {
      controller,
      ...(root === undefined ? {} : { root }),
    });
    if (root !== undefined) this.options.forward?.register(root, pipeSharedHandle(handle));
    if (controller.closed) this.retire(handle.id, controller);
    else if (this.options.relay !== "manual") controller.startRelay();
    return controller;
  }
  /**
   * Receipt: the child's endpoint for a reservation the owner took, with a fresh lifetime
   * cell charged here. The reservation holds a reference, so its pipe is still attached.
   */
  bind(reservation: PipeReservation, fdflags: SharedArrayBuffer): PipeEndpointHandle {
    const controller = this.pipe(reservation).controller;
    const lifetime = (this.options.allocateShared ?? allocatePipeBuffer)(4);
    return controller.bind(reservation, lifetime, fdflags).handle();
  }
  /**
   * A new pipe for the fs kernel's FIFO holder, charged to root `root` and enrolled in `registry`,
   * the root's pipe registry. No process holds an end: the kernel reserves every end under the
   * holder pid, and no process owner reserves on it. Writers may come back after the last one
   * closed, so its relay restarts a held reader's delivery.
   */
  createKernelPipe(root: number, registry: PipePublicationRegistry): PipeSharedHandle {
    if (this.disposed) throw new Error("worker pipe broker is disposed");
    let controller: PipeController | undefined = undefined;
    controller = new PipeController({
      registry,
      reopenable: true,
      relay: "manual",
      allocateShared: this.options.allocateShared,
      relayYield: this.options.relayYield,
      onClosed: () => {
        if (controller) this.retire(id, controller);
      },
    });
    const id = controller.sharedHandle().id;
    this.controllers.set(id, { controller, root, kernel: true });
    if (this.options.relay !== "manual") controller.startRelay();
    return controller.sharedHandle();
  }
  /**
   * The kernel let go of kernel pipe `id`. A pipe no end was ever admitted to never retires idle,
   * so it is disposed here; one that closed has retired already.
   */
  releaseKernelPipe(id: string): void {
    const attached = this.controllers.get(id);
    if (!attached?.kernel) return;
    attached.controller.dispose();
    this.retire(id, attached.controller);
  }
  /** The root pipe `id` was attached for, if any. */
  rootOf(id: string): number | undefined {
    return this.controllers.get(id)?.root;
  }
  /** Pipe `id`'s shared state while this broker serves it. */
  sharedHandle(id: string): PipeSharedHandle | undefined {
    const attached = this.controllers.get(id);
    if (!attached || attached.controller.closed) return undefined;
    return attached.controller.sharedHandle();
  }
  /** Receipt refusal or teardown: drop a reservation no endpoint owns. */
  release(reservation: PipeReservation): void {
    this.pipe(reservation).controller.release(reservation);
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
      onReleaseTtyTransfer: this.options.onReleaseTtyTransfer,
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
    if (attached.root !== undefined && !attached.kernel)
      this.options.forward?.retire(attached.root, id);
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
