import { bytes } from "../../memory/reservations.js";
import type { PipeNoticeDisposition } from "../../proc/owner/service.js";
import type {
  PipeEndpointHandle,
  PipePublicationRegistry,
  PipeReservation,
  PipeSharedHandle,
} from "../../proc/pipes.js";
import { ProcessErrno, ProcessError, type SpawnRequest } from "../../proc/types.js";
import type { SpawnReceipt } from "../../proc/worker-broker.js";
import {
  ownerAttachmentPort,
  workerProcessState,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js";
import type { OwnerRequestArea } from "../../proc/owner/lane.js";
import type { VfsIdentity as FilesystemIdentity } from "../../vfs/runtime-bridge.js";
import type { BrowserProcessBrokerOptions } from "./contracts.js";
import { filesystemIdentity } from "./descriptor-transport.js";
import { ProcessOwnerHost, type ProcessOwnerChannel } from "./process-owner.js";
import { SpawnReceipts } from "./spawn-receipts.js";
import type { OwnerLaunchPayload } from "../../proc/owner/spawn.js";
import type { SpawnAttachment } from "../../proc/owner/attachment.js";

/** A page-hosted image's owner channel: its request area, the doorbell and the fault word. */
export type HostOwnerChannel = ProcessOwnerChannel;
/** A command root's host spawn, published on its image's owner channel. */
export type HostSpawn = (owner: HostOwnerChannel) => Promise<number>;

/** What the page broker lends the process owner's page half. */
export interface OwnerRootsHost {
  readonly options: BrowserProcessBrokerOptions;
  suspended(): boolean;
  /** True once the page registered `pid`. */
  registered(pid: number): boolean;
  executableName(parentPid: number, executable: string): string;
  /** The page's canonical pipe attach point, under the root `rootPid`. */
  attachPipe(handle: PipeEndpointHandle, rootPid: number): { readonly closed: boolean };
  /** The child's endpoint for an owner reservation; `release` drops an unbound one. */
  bindPipe(reservation: PipeReservation, fdflags: SharedArrayBuffer): PipeEndpointHandle;
  releasePipe(reservation: PipeReservation): void;
  /** The page's pipe registry of the served root `rootPid`. */
  pipeRegistry(rootPid: number): PipePublicationRegistry | undefined;
  /** Whether the page knows `pid` under `rootPid`: as a root, or by its published row. */
  knownPid(rootPid: number, pid: number): boolean;
  /** The image's `settlePorts` step, by owner image key. */
  settlePorts(key: number): void;
  admit(
    transport: WorkerProcessTransport,
    request: SpawnRequest,
    receipt: SpawnReceipt,
  ): Promise<void>;
  report(error: unknown): void;
  /** Tear the process layer down completely, as runtime disposal does. */
  dispose(): Promise<void>;
}

/**
 * The page half of the process owner: the owner Worker's host, the receipt of its launch
 * payloads, and the adopted roots and root images it serves.
 */
export class OwnerRoots {
  readonly host: ProcessOwnerHost;
  readonly receipts: SpawnReceipts;
  /** Adopted roots the process owner serves, by root pid. */
  private readonly roots = new Map<
    number,
    { readonly key: number; readonly template: FilesystemIdentity }
  >();
  private readonly templates = new Map<number, FilesystemIdentity>();
  /** Runtime-root and command-root images, registered once per root. */
  /**
   * Request areas charged when a root was admitted, by root pid, until its image is registered
   * on them or the root is released.
   */
  private readonly areas = new Map<number, OwnerRequestArea>();
  private readonly images = new Map<
    number,
    { readonly key: number; readonly channel: ProcessOwnerChannel }
  >();
  private failure?: unknown;
  private disposal?: Promise<void>;
  /** Settles with the fault once the process layer it tore down has stopped. */
  private readonly faultTeardown = Promise.withResolvers<unknown>();

  constructor(private readonly broker: OwnerRootsHost) {
    const { options } = broker;
    this.receipts = new SpawnReceipts({
      filesystem: options.filesystem,
      template: (root) => this.templates.get(root),
      open: () => !broker.suspended() && this.failure === undefined,
      admit: (transport, request, receipt) => broker.admit(transport, request, receipt),
      executableName: (parentPid, executable) => broker.executableName(parentPid, executable),
      remembers: (parentPid) => this.roots.has(parentPid),
      registered: (pid) => broker.registered(pid),
      join: (payload) => this.join(payload),
      bindPipe: (reservation, fdflags) => broker.bindPipe(reservation, fdflags),
      releasePipe: (reservation) => broker.releasePipe(reservation),
      report: (error) => broker.report(error),
    });
    const filesystem = options.filesystem;
    this.host = new ProcessOwnerHost({
      ...(options.processOwnerWorker ? { worker: options.processOwnerWorker } : {}),
      // A filesystem with an authority lane serves all three; a missing one fails loudly.
      ...(filesystem.openSpawnLane
        ? {
            kernel: {
              open: (stopped: () => void) => filesystem.openSpawnLane!(stopped),
              fence: (laneId: number) => filesystem.fenceSpawnLane!(laneId),
              release: (laneId: number) => filesystem.releaseSpawnLane!(laneId),
            },
          }
        : {}),
      allocate: (length) =>
        options.reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
      allocateGrowable: (initial, maximum) =>
        options.reservations.buffer("control", {
          kind: "growable-buffer",
          initial,
          maximum: bytes(maximum),
        }),
      release: (buffer) => options.reservations.release("control", buffer),
      retainAlias: (original, alias) =>
        options.reservations.retainAlias(original, alias, !options.processesPrivate?.()),
      reportStopFailure: (error) => queueMicrotask(() => broker.report(error)),
      launch: (payload) => this.receipts.receive(payload),
      attachPipe: (handle, rootPid) => this.attachPipe(handle, rootPid),
      rootLive: (rootPid) => this.roots.has(rootPid),
      settlePorts: (key) => broker.settlePorts(key),
      report: (error) => broker.report(error),
      fault: (error, fence) => this.enterFault(error, fence),
    });
  }

  /** The owner's key for the adopted root `rootPid`, if the owner serves it. */
  rootKey(rootPid: number): number | undefined {
    return this.roots.get(rootPid)?.key;
  }

  /** A canonical attach under a root the owner serves reaches that root's directory. */
  pipeRegistered(rootPid: number, pipe: PipeSharedHandle): void {
    const root = this.rootKey(rootPid);
    if (root !== undefined) this.host.pipeRegistered(root, pipe);
  }

  pipeRetired(rootPid: number, id: string): void {
    const root = this.rootKey(rootPid);
    if (root !== undefined) this.host.pipeRetired(root, id);
  }

  private attachPipe(handle: unknown, rootPid: number): PipeNoticeDisposition {
    return this.broker.attachPipe(handle as PipeEndpointHandle, rootPid).closed
      ? "closed"
      : "accepted";
  }

  /**
   * A launch payload's attachment, from its image's join. Rejects when the page refuses the
   * payload as a start failure.
   */
  private join(payload: OwnerLaunchPayload): Promise<SpawnAttachment | undefined> {
    return this.host.joins.payload(payload.sourceImage, payload.id, payload.attachment);
  }

  dispose(teardown: () => Promise<void>): Promise<void> {
    if (this.disposal) return this.disposal;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.disposal = promise;
    const fail = (error: unknown) => {
      if (this.host.stopFailure) this.disposal = undefined;
      reject(error);
    };
    const earlierFailure = this.host.stopFailure;
    const pending = teardown();
    // Suspension may already have retried an owner that faulted before disposal.
    if (!earlierFailure || earlierFailure === this.host.stopFailure) this.host.retryStop();
    void pending.then(() => {
      this.releaseAll();
      const failure = this.host.stopFailure;
      if (failure) fail(new AggregateError([failure.error], "Process broker cleanup failed"));
      else resolve();
    }, fail);
    return promise;
  }

  /**
   * Admission's first step for a runtime or command root: charge its image's request area
   * before `install` installs the root. A denied charge throws with nothing installed, and a
   * failed install returns the area.
   */
  reserveArea(pid: number, install: () => void): void {
    if (this.areas.has(pid)) throw new ProcessError(ProcessErrno.INVAL, "root is already admitted");
    this.areas.set(pid, this.host.allocateArea());
    try {
      install();
    } catch (error) {
      this.dropArea(pid);
      throw error;
    }
  }

  /** Return an area no image was registered on. */
  dropArea(pid: number): void {
    const area = this.areas.get(pid);
    this.areas.delete(pid);
    if (area) this.host.releaseArea(area);
  }

  private takeArea(pid: number): OwnerRequestArea {
    const area = this.areas.get(pid);
    if (!area) throw new ProcessError(ProcessErrno.SRCH, "process is not an adopted runtime root");
    this.areas.delete(pid);
    return area;
  }

  registerRoot(transport: WorkerProcessTransport): void {
    const template = filesystemIdentity(transport);
    const key = this.host.registerRoot(transport, template);
    this.roots.set(transport.pid, { key, template });
    this.templates.set(key, template);
  }

  /**
   * A command root's own image, on the area its admission charged; the page spawns for it on
   * that lane with `commandSpawn`. It cannot fail on allocation.
   */
  registerCommandImage(transport: WorkerProcessTransport): void {
    const root = this.roots.get(transport.pid)!;
    const area = this.takeArea(transport.pid);
    this.images.set(
      transport.pid,
      this.host.registerImage(root.key, transport, root.template, "command", area),
    );
  }

  /** The owner channel of an adopted root's image, registered on first use. */
  channel(pid: number, transport: WorkerProcessTransport | undefined): ProcessOwnerChannel {
    const existing = this.images.get(pid);
    if (existing?.channel) return existing.channel;
    const root = this.roots.get(pid);
    if (!root || !transport || existing)
      throw new ProcessError(ProcessErrno.SRCH, "process is not an adopted runtime root");
    const image = this.host.registerImage(
      root.key,
      transport,
      root.template,
      "embedder",
      this.takeArea(pid),
    );
    this.images.set(pid, image);
    return image.channel;
  }

  /** A command root's own image channel; its pipe notices go on its attachment port. */
  /**
   * A command root's pipe notices. They go on its image's attachment port, as a guest's do,
   * since a lane publication can overtake any control message.
   */
  commandPipeNotice(pid: number): (handle: PipeEndpointHandle) => void {
    const image = this.images.get(pid);
    if (!image) throw new ProcessError(ProcessErrno.SRCH, "command root is not admitted");
    const attachments = ownerAttachmentPort(image.channel);
    return (handle) => attachments.postPipe(handle);
  }

  /**
   * A command root's host spawn: `spawn` publishes on the command image's own request area,
   * as a guest does, and waits on its directory. Rejected at once on an owner fault, disposal
   * or the image's retirement.
   */
  commandSpawn(pid: number, spawn: HostSpawn): Promise<number> {
    const image = this.images.get(pid);
    if (!image)
      return Promise.reject(new ProcessError(ProcessErrno.SRCH, "command root is not admitted"));
    return this.host.hostSpawn(image.key, () => spawn(image.channel));
  }

  /** A launched guest image of an adopted root's tree, or undefined once the owner faulted. */
  image(transport: WorkerProcessTransport, filesystem: FilesystemIdentity) {
    const root = this.roots.get(workerProcessState(transport).rootPid);
    if (!root || this.failure !== undefined) return undefined;
    return this.host.registerImage(root.key, transport, filesystem, "guest");
  }

  /** Resolves `true` once the process owner proved it dropped the root; see `releaseRoot`. */
  release(pid: number): Promise<boolean> {
    this.dropArea(pid);
    const root = this.roots.get(pid);
    if (!root) return Promise.resolve(false);
    const image = this.images.get(pid);
    this.images.delete(pid);
    this.roots.delete(pid);
    this.templates.delete(root.key);
    this.receipts.forgetRoot(root.key);
    try {
      if (image) this.host.retireImage(image.key);
      return this.host.releaseRoot(root.key);
    } catch (error) {
      // Suspension closes registration traffic. The host retains the Worker's backing.
      if (this.host.failed === undefined && !this.broker.suspended()) this.broker.report(error);
      return Promise.resolve(false);
    }
  }

  private releaseAll(): void {
    for (const pid of this.roots.keys()) void this.release(pid);
  }

  /**
   * The owner's fault, latched the moment the page receives it, before teardown starts. The
   * owner host wakes every root directory in the same turn, so a command waiting on its
   * directory sees it without subscribing to anything.
   */
  fault(): { readonly error: unknown } | undefined {
    return this.failure === undefined ? undefined : { error: this.failure };
  }

  /** Settles once the latched fault has torn the process layer down. Await only after `fault()`. */
  faultSettled(): Promise<unknown> {
    return this.faultTeardown.promise;
  }

  /**
   * §4.7: the owner stop was attempted, the fault word set and the requests rejected. Close
   * admission, fence its kernel lane, settle every receipt, then tear the process layer down
   * as runtime disposal does, so every running process retires and releases its filesystem
   * identity, report the fault, and forget every root the dead owner served.
   */
  /**
   * Turn P enrolls a child in its root's pipe registry and reserves its ring ends; only turn C
   * publishes its directory row. A fault between them leaves a pid no row, root or receipt
   * names, which the suspension walk never visits: revoke it, releasing its ring holds, and
   * collect its enrollment.
   */
  private sweepEnrollments(): void {
    for (const rootPid of this.roots.keys()) {
      const registry = this.broker.pipeRegistry(rootPid);
      if (!registry) continue;
      for (const pid of registry.enrolledPids()) this.sweepEnrollment(registry, rootPid, pid);
    }
  }

  private sweepEnrollment(registry: PipePublicationRegistry, rootPid: number, pid: number): void {
    if (this.receipts.knows(pid) || this.broker.knownPid(rootPid, pid)) return;
    try {
      registry.revoke(pid);
      registry.collectProcess(pid);
    } catch (error) {
      this.broker.report(error);
    }
  }

  private enterFault(error: unknown, fence: Promise<void>): void {
    this.failure = error;
    void (async () => {
      try {
        await fence;
      } catch (fenceError) {
        this.broker.report(fenceError);
      }
      // A stopped owner enrolls nothing more; one whose stop failed may still be running.
      if (!this.host.stopFailure) this.sweepEnrollments();
      await this.receipts.fence();
      const teardown = this.broker.dispose();
      this.broker.report(error);
      await teardown.catch((failure: unknown) => this.broker.report(failure));
    })()
      .catch((teardown: unknown) => this.broker.report(teardown))
      .finally(() => {
        this.releaseAll();
        this.faultTeardown.resolve(error);
      });
  }
}
