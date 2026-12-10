import { validGraphicsOpen } from "../display/open.js";
import {
  OpenControl,
  OpenStatus,
  RECORD_RING_HEADER_BYTES,
  type GraphicsOpen,
} from "../display/protocol.js";
import {
  ServiceMessageType,
  type GpuServiceRequest,
  type GpuServiceReply,
} from "../display/service-protocol.js";
import { ServiceRun, type ServiceAccess } from "../display/service-readers.js";
import { ConnectionAccess, accessed } from "./access.js";
import { GpuConnection, GpuScheduler } from "./scheduler.js";
import { RecordRing } from "./ring.js";
import { gpuPayloadLayout, gpuRecordLayout } from "../display/generated/graphics-layout.js";
import { GPU_CONNECTION_LIMIT, GPU_ERRNO, GPU_TERMINAL, ServiceCredit } from "./protocol.js";
import { ENOTSUP } from "../../core/control/errno.js";
import { GpuSurfaces, type SurfaceConnection } from "./surfaces.js";
import type { SurfaceTarget } from "./replay.js";

interface ConnectionOwner {
  readonly grant: number;
  readonly access: ConnectionAccess;
  reason: number | undefined;
  phase: "live" | "sealed" | "settling" | "retired" | "retained";
  readonly id: number;
  readonly control: Int32Array;
  readonly open: GraphicsOpen;
  readonly connection: GpuConnection;
  readonly surfaces: SurfaceConnection;
  readonly surfaceIds: ReadonlySet<number>;
  waiting: boolean;
}
interface GrantOwner {
  readonly access: ConnectionAccess;
  readonly opening: Set<GraphicsOpen>;
  phase: "live" | "sealed" | "settling" | "ready-to-ack" | "retired" | "retained";
}
export interface GpuServiceOptions {
  readonly access: ServiceAccess;
  readonly root?: object;
  readonly suppressTransfer?: boolean;
}
/** Dedicated responsive realm. Never imported by a guest worker. */
export class GpuService {
  readonly #surfaceDisposals = new Map<number, readonly ConnectionOwner[]>();
  readonly #grants = new Map<number, GrantOwner>();
  readonly #connections = new Map<string, ConnectionOwner>();
  readonly #scheduler = new GpuScheduler();
  readonly #credit = new ServiceCredit();
  readonly #surfaces: GpuSurfaces;
  readonly #tasks = new MessageChannel();
  readonly #root: object | undefined;
  #slices = 0;
  #scheduled = false;
  #live = true;
  #disposing = false;
  #disposal: Promise<void> | undefined;
  #disposed: (() => void) | undefined;
  #rejectDispose: ((error: unknown) => void) | undefined;
  readonly #failures: unknown[] = [];
  constructor(
    readonly send: (message: GpuServiceReply) => void,
    private readonly options: GpuServiceOptions,
  ) {
    this.#surfaces = new GpuSurfaces(
      options.suppressTransfer,
      () => this.#acceptingSurfaces(),
      () => this.#surfaceIdle(),
    );
    this.#root = accessed(
      options.access,
      undefined as object | undefined,
      () => options.root ?? nativeRoot(),
    );
    this.#tasks.port1.onmessage = () => this.#turn();
  }
  receive(message: GpuServiceRequest): void {
    this.options.access.run(() => {
      this.#receive(message);
      return undefined;
    });
  }
  #receive(message: GpuServiceRequest): void {
    if (!this.#live || this.#disposing) return;
    switch (message.type) {
      case ServiceMessageType.open:
        this.#admitOpen(message);
        return;
      case ServiceMessageType.close:
        this.#close(message.grant, message.id, GPU_TERMINAL.closed);
        return;
      case ServiceMessageType.revoke:
        this.#revoke(message.grant);
        return;
      case ServiceMessageType.tick:
        this.#surfaces.tick();
        this.#schedule();
        return;
      case ServiceMessageType.surfaceRegister:
        this.#surfaces.register(message.id);
        return;
      case ServiceMessageType.surfaceDispose:
        this.#disposeSurface(message.id);
        return;
      default: {
        const exhaustive: never = message;
        throw new Error(String(exhaustive));
      }
    }
  }
  #grant(id: number): GrantOwner {
    let grant = this.#grants.get(id);
    if (!grant) {
      grant = {
        phase: "live",
        access: new ConnectionAccess(this.options.access, () => this.#schedule()),
        opening: new Set(),
      };
      this.#grants.set(id, grant);
    }
    return grant;
  }
  #admitOpen(message: Extract<GpuServiceRequest, { type: typeof ServiceMessageType.open }>): void {
    const grant = this.#grant(message.grant);
    if (grant.phase !== "live") {
      try {
        this.#surfaces.attach(message.surfaces.filter((surface) => surface.canvas !== undefined));
      } catch {
        // Ownership failures never authorize access to the retired command envelope.
      }
      return;
    }
    grant.opening.add(message.open);
    grant.access.run(() => {
      this.#open(message, grant);
      if (grant.access.live) grant.opening.delete(message.open);
      return undefined;
    });
  }
  #open(
    message: Extract<GpuServiceRequest, { type: typeof ServiceMessageType.open }>,
    grant: GrantOwner,
  ): void {
    const open = message.open;
    const valid = validGraphicsOpen(
      open,
      open.commands.byteLength - RECORD_RING_HEADER_BYTES,
      open.replies.byteLength - RECORD_RING_HEADER_BYTES,
    );
    if (!valid) grant.opening.delete(open);
    let attached = true;
    try {
      this.#surfaces.attach(message.surfaces);
    } catch {
      attached = false;
    }
    if (!grant.access.live || !this.#acceptingSurfaces()) return;
    if (!valid) return;
    if (!attached) {
      failOpen(open, GPU_ERRNO.terminal, GPU_TERMINAL.service);
      return;
    }
    const control = new Int32Array(open.control);
    if (Atomics.load(control, OpenControl.status) !== OpenStatus.pending) {
      failOpen(open, GPU_ERRNO.terminal, GPU_TERMINAL.revoked);
      return;
    }
    if (!this.#root) {
      failOpen(open, -ENOTSUP, GPU_TERMINAL.service);
      return;
    }
    if (
      this.#connections.size >= GPU_CONNECTION_LIMIT ||
      this.#connections.has(key(message.grant, open.id))
    ) {
      failOpen(open, GPU_ERRNO.resource, GPU_TERMINAL.resource);
      return;
    }
    let connection: GpuConnection | undefined;
    const access = new ConnectionAccess(grant.access, () => this.#schedule(), this.options.access);
    const retire = (reason: number) => this.#close(message.grant, open.id, reason);
    try {
      const commands = new RecordRing(open.commands, gpuRecordLayout.commandHeaderBytes),
        replies = new RecordRing(open.replies, gpuRecordLayout.completionHeaderBytes);
      const target: { root: object; surfaces?: SurfaceTarget } = { root: this.#root };
      connection = new GpuConnection(commands, replies, target, this.#credit, {
        arena: new Uint8Array(open.arena),
        access,
        settlementAccess: access.cleanup,
        requestRetirement: retire,
      });
      const surfaces = (target.surfaces = this.#surfaces.connection(
        message.surfaces.map((surface) => surface.id),
        connection.completions,
      ));
      const owner: ConnectionOwner = {
        grant: message.grant,
        access,
        phase: "live",
        reason: undefined,
        id: open.id,
        control,
        open,
        connection,
        surfaces,
        surfaceIds: new Set(message.surfaces.map((surface) => surface.id)),
        waiting: false,
      };
      this.#connections.set(key(message.grant, open.id), owner);
      grant.opening.delete(open);
      this.#scheduler.add(connection);
      if (!grant.access.live) return;
      if (
        Atomics.compareExchange(
          control,
          OpenControl.status,
          OpenStatus.pending,
          OpenStatus.open,
        ) !== OpenStatus.pending
      ) {
        this.#seal(owner, GPU_TERMINAL.revoked);
        return;
      }
      Atomics.notify(control, OpenControl.status);
      this.#schedule();
    } catch {
      access.seal();
      access.settle(() => {
        connection?.completions.finishRetirement(GPU_TERMINAL.service);
        return undefined;
      });
      failOpen(open, GPU_ERRNO.terminal, GPU_TERMINAL.service);
    }
  }
  #acceptingSurfaces(): boolean {
    return (
      this.#live && !this.#disposing && this.options.access.run(() => undefined) === ServiceRun.ran
    );
  }
  #surfaceIdle(): void {
    if (this.#disposing && this.options.access.run(() => undefined) === ServiceRun.closed) {
      this.#finishDispose();
      return;
    }
    this.#schedule();
  }
  #schedule(): void {
    if (this.#scheduled || !this.#live) return;
    this.#scheduled = true;
    this.#tasks.port2.postMessage(null);
  }
  #turn(): void {
    this.#scheduled = false;
    this.options.access.run(() => {
      this.#admittedTurn();
      return undefined;
    });
  }
  #admittedTurn(): void {
    if (!this.#live) return;
    this.#slices++;
    this.#retireQueued();
    if (!this.#live) return;
    const progress = this.#scheduler.turn();
    for (const owner of Array.from(this.#connections.values())) {
      if (owner.phase !== "live") continue;
      const state = owner.connection.state;
      if (state.kind === "terminal") {
        this.#seal(owner, state.reason);
        continue;
      }
      this.#arm(owner);
    }
    if (progress) this.#schedule();
  }
  #arm(owner: ConnectionOwner): void {
    if (owner.waiting || owner.phase !== "live") return;
    const ring = owner.connection.commands;
    const seen = ring.sequence();
    const wait = ring.waitAsync(seen, 10);
    if (!wait.async) {
      this.#schedule();
      return;
    }
    owner.waiting = true;
    void wait.value.then(() => {
      owner.access.run(() => {
        owner.waiting = false;
        if (this.#connections.get(key(owner.grant, owner.id)) === owner) this.#schedule();
        return undefined;
      });
    });
  }
  #close(grant: number, id: number, reason: number): void {
    const owner = this.#connections.get(key(grant, id));
    if (owner) this.#seal(owner, reason);
  }
  #seal(owner: ConnectionOwner, reason: number): void {
    if (owner.phase !== "live") return;
    owner.reason = reason;
    owner.phase = "sealed";
    owner.access.seal();
    this.#scheduler.remove(owner.connection);
    this.#schedule();
  }
  #revoke(id: number): void {
    const grant = this.#grant(id);
    if (grant.phase !== "live") return;
    grant.phase = "sealed";
    grant.access.seal();
    for (const owner of this.#connections.values())
      if (owner.grant === id) this.#seal(owner, GPU_TERMINAL.revoked);
    this.#schedule();
  }
  #disposeSurface(id: number): void {
    if (!this.#surfaces.invalidate(id) || this.#surfaceDisposals.has(id)) return;
    const owners = Array.from(this.#connections.values()).filter((owner) =>
      owner.surfaceIds.has(id),
    );
    this.#surfaceDisposals.set(id, owners);
    for (const owner of owners) this.#revoke(owner.grant);
    this.#schedule();
  }
  #disposeQueuedSurfaces(): void {
    for (const [id, owners] of this.#surfaceDisposals) this.#disposeQueuedSurface(id, owners);
  }
  #disposeQueuedSurface(id: number, owners: readonly ConnectionOwner[]): void {
    if (owners.some((owner) => this.#grant(owner.grant).access.active)) return;
    try {
      if (this.#surfaces.dispose(id)) this.#surfaceDisposals.delete(id);
    } catch {
      this.#surfaceDisposals.delete(id);
      for (const owner of owners) this.#retainGrant(owner.grant);
    }
  }
  #retainGrant(id: number): void {
    this.#grant(id).phase = "retained";
    this.send({ type: ServiceMessageType.retirementFailed, grant: id });
  }
  #retireQueued(): void {
    // Capture the ack set before cleanup. Cleanup can reenter receive(), but cannot ack inline.
    const acknowledgements = Array.from(this.#grants).filter(
      ([, grant]) => grant.phase === "ready-to-ack",
    );
    const retiring = Array.from(this.#connections.values()).filter(
      (owner) => owner.phase === "sealed",
    );
    for (const owner of retiring) {
      if (owner.access.active || this.#grant(owner.grant).access.active) continue;
      this.#retire(owner);
    }
    this.#disposeQueuedSurfaces();
    for (const [id, grant] of this.#grants) this.#readyGrant(id, grant);
    for (const [id, grant] of acknowledgements) {
      if (grant.phase !== "ready-to-ack" || grant.access.active || grant.opening.size) continue;
      grant.phase = "retired";
      this.send({ type: ServiceMessageType.retired, grant: id });
    }
    if (
      this.#disposing &&
      !this.#surfaceDisposals.size &&
      (!this.#connections.size ||
        Array.from(this.#connections.values()).every((owner) => owner.phase === "retained"))
    )
      this.#finishDispose();
  }
  #readyGrant(id: number, grant: GrantOwner): void {
    if (grant.phase !== "sealed" || grant.access.active) return;
    for (const open of grant.opening) failOpen(open, GPU_ERRNO.terminal, GPU_TERMINAL.revoked);
    grant.opening.clear();
    const owned = Array.from(this.#connections.values()).filter((owner) => owner.grant === id);
    if (owned.some((owner) => owner.phase === "retained")) {
      grant.phase = "retained";
      return;
    }
    if (owned.length) return;
    grant.phase = "ready-to-ack";
    this.#schedule();
  }
  #retire(owner: ConnectionOwner): void {
    owner.phase = "settling";
    const reason = owner.reason ?? GPU_TERMINAL.closed;
    try {
      this.#cleanupConnection(owner, reason);
      const selected =
        new RecordRing(owner.open.commands, gpuRecordLayout.commandHeaderBytes).terminal()
          ?.reason ?? reason;
      Atomics.store(owner.control, OpenControl.reason, selected);
      const previous = Atomics.load(owner.control, OpenControl.status);
      if (previous >= 0)
        Atomics.compareExchange(
          owner.control,
          OpenControl.status,
          previous,
          selected === GPU_TERMINAL.resource ? GPU_ERRNO.resource : GPU_ERRNO.terminal,
        );
      Atomics.notify(owner.control, OpenControl.status);
      owner.phase = "retired";
      this.#connections.delete(key(owner.grant, owner.id));
      this.send({ type: ServiceMessageType.closed, grant: owner.grant, id: owner.id });
    } catch (error) {
      owner.phase = "retained";
      this.#failures.push(error);
      this.send({ type: ServiceMessageType.retirementFailed, grant: owner.grant });
    }
  }
  #cleanupConnection(owner: ConnectionOwner, reason: number): void {
    // Detach callbacks before cleanup, but keep surface handles valid for replay release.
    owner.surfaces.stopPublishing();
    const failures: unknown[] = [];
    try {
      owner.access.settle(() => {
        owner.connection.completions.finishRetirement(reason);
        return undefined;
      });
    } catch (error) {
      failures.push(error);
    }
    try {
      owner.surfaces.dispose();
    } catch (error) {
      failures.push(error);
    }
    if (failures.length) throw new AggregateError(failures, "GPU connection cleanup failed");
  }
  snapshot() {
    return {
      connections: this.#connections.size,
      devicesLive: Array.from(this.#connections.values()).reduce(
        (sum, owner) => sum + owner.connection.replay.devicesLive,
        0,
      ),
      slices: this.#slices,
      cleanupFailures: this.#failures.length + this.#surfaces.failures.length,
      heapBytes: this.#credit.used,
      ...this.#surfaces.snapshot(),
    };
  }
  dispose(): Promise<void> {
    if (this.#disposal) return this.#disposal;
    this.#disposal = new Promise<void>((resolve, reject) => {
      this.#disposed = resolve;
      this.#rejectDispose = reject;
    });
    void this.#disposal.catch(() => {});
    this.#disposing = true;
    this.#surfaces.invalidateAll();
    const admitted = this.options.access.run(() => {
      for (const id of this.#grants.keys()) this.#revoke(id);
      for (const owner of this.#connections.values()) this.#seal(owner, GPU_TERMINAL.service);
      this.#schedule();
      return undefined;
    });
    if (admitted === ServiceRun.closed) {
      // No transport access is allowed here, including effectful completion getters.
      for (const owner of this.#connections.values()) this.#abandonOwner(owner);
      this.#finishDispose();
    }
    return this.#disposal;
  }
  #abandonOwner(owner: ConnectionOwner): void {
    if (owner.phase === "retained") return;
    owner.access.seal();
    try {
      owner.connection.completions.abandon();
      this.#connections.delete(key(owner.grant, owner.id));
    } catch (error) {
      owner.phase = "retained";
      this.#failures.push(error);
    }
  }
  #finishDispose(): void {
    if (this.#surfaces.active) return;
    this.#surfaces.disposeAll();
    if (this.#surfaces.active) return;
    this.#live = false;
    this.#tasks.port1.close();
    this.#tasks.port2.close();
    const failures = this.#failures.concat(this.#surfaces.failures);
    if (failures.length)
      this.#rejectDispose?.(new AggregateError(failures, "GPU service cleanup retained"));
    else this.#disposed?.();
  }
}
function key(grant: number, id: number): string {
  return `${grant}:${id}`;
}
function failOpen(open: GraphicsOpen, errno: number, reason: number): void {
  const selected = new RecordRing(open.commands, gpuRecordLayout.commandHeaderBytes).terminate(
    reason,
  ).reason;
  new RecordRing(open.replies, gpuRecordLayout.completionHeaderBytes).terminate(selected);
  Atomics.store(new Int32Array(open.arena, gpuPayloadLayout.terminalOffset, 1), 0, selected);
  const control = new Int32Array(open.control);
  Atomics.store(control, OpenControl.reason, selected);
  let openErrno = errno;
  if (selected !== reason)
    openErrno = selected === GPU_TERMINAL.resource ? GPU_ERRNO.resource : GPU_ERRNO.terminal;
  Atomics.compareExchange(control, OpenControl.status, OpenStatus.pending, openErrno);
  Atomics.notify(control, OpenControl.status);
}

function nativeRoot(): object | undefined {
  const gpu = globalThis.navigator?.gpu;
  if (!gpu) return undefined;
  return {
    get wgslLanguageFeatures() {
      return gpu.wgslLanguageFeatures;
    },
    requestAdapter(options?: GPURequestAdapterOptions) {
      return gpu.requestAdapter(options);
    },
  };
}
