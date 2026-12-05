import { bytes } from "../../memory/reservations.js";
import type { OwnerRequestArea } from "../../proc/owner/lane.js";
import { ProcessErrno, ProcessError, type SpawnRequest } from "../../proc/types.js";
import type { SpawnReceipt } from "../../proc/worker-broker.js";
import { workerProcessState, type WorkerProcessTransport } from "../../proc/worker-client.js";
import type { VfsIdentity as FilesystemIdentity } from "../../vfs/runtime-bridge.js";
import type { BrowserProcessBrokerOptions } from "./contracts.js";
import { filesystemIdentity } from "./descriptor-transport.js";
import { ProcessOwnerHost, type ProcessOwnerChannel } from "./process-owner.js";
import { SpawnReceipts } from "./spawn-receipts.js";

/** A page-hosted image's owner channel: its request area, the doorbell and the fault word. */
export interface HostOwnerChannel {
  readonly lane: SharedArrayBuffer;
  readonly body: SharedArrayBuffer;
  readonly doorbell: SharedArrayBuffer;
  readonly fault: SharedArrayBuffer;
}

/** What the page broker lends the process owner's page half. */
export interface OwnerRootsHost {
  readonly options: BrowserProcessBrokerOptions;
  suspended(): boolean;
  /** True once the page registered `pid`. */
  registered(pid: number): boolean;
  executableName(parentPid: number, executable: string): string;
  discard(token: unknown): void;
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
  /**
   * Request areas allocated when a root was admitted, by root pid, until its image is
   * registered on them or the root is released.
   */
  private readonly areas = new Map<number, OwnerRequestArea>();
  /** Runtime-root and command-root images, registered once per root. */
  private readonly images = new Map<
    number,
    {
      readonly key: number;
      readonly channel?: ProcessOwnerChannel;
      readonly area?: OwnerRequestArea;
    }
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
      discard: (token) => broker.discard(token),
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
      fault: (error, fence) => this.enterFault(error, fence),
    });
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
   * before the root is installed. A denied charge throws with nothing installed.
   */
  reserveArea(pid: number): void {
    if (this.areas.has(pid)) throw new ProcessError(ProcessErrno.INVAL, "root is already admitted");
    this.areas.set(pid, this.host.allocateArea());
  }

  /** Return an area no image was registered on. */
  dropArea(pid: number): void {
    const area = this.areas.get(pid);
    this.areas.delete(pid);
    if (area) this.host.releaseArea(area);
  }

  registerRoot(transport: WorkerProcessTransport): void {
    const template = filesystemIdentity(transport);
    const key = this.host.registerRoot(transport, template);
    this.roots.set(transport.pid, { key, template });
    this.templates.set(key, template);
  }

  /** A command root's own image: the page spawns for it on its lane with `commandSpawn`. */
  registerCommandImage(transport: WorkerProcessTransport): void {
    const root = this.roots.get(transport.pid)!;
    const area = this.takeArea(transport.pid);
    this.images.set(transport.pid, this.host.registerHostImage(root.key, transport, root.template, area));
  }

  private takeArea(pid: number): OwnerRequestArea {
    const area = this.areas.get(pid);
    if (!area) throw new ProcessError(ProcessErrno.SRCH, "process is not an adopted runtime root");
    this.areas.delete(pid);
    return area;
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
      false,
      this.takeArea(pid),
    );
    this.images.set(pid, image);
    return image.channel;
  }

  /**
   * A command root's host spawn: `spawn` publishes on the command image's own request area,
   * as a guest does, and waits on its directory. Rejected at once on an owner fault, disposal
   * or the image's retirement.
   */
  commandSpawn(pid: number, spawn: (owner: HostOwnerChannel) => Promise<number>): Promise<number> {
    const image = this.images.get(pid);
    if (!image?.area)
      return Promise.reject(new ProcessError(ProcessErrno.SRCH, "command root is not admitted"));
    const { lane, body } = image.area;
    const { doorbell, fault } = this.host;
    return this.host.hostSpawn(image.key, () => spawn({ lane, body, doorbell, fault }));
  }

  /** A launched guest image of an adopted root's tree, or undefined once the owner faulted. */
  image(transport: WorkerProcessTransport, filesystem: FilesystemIdentity) {
    const root = this.roots.get(workerProcessState(transport).rootPid);
    if (!root || this.failure !== undefined) return undefined;
    return this.host.registerImage(root.key, transport, filesystem, true);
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
  private enterFault(error: unknown, fence: Promise<void>): void {
    this.failure = error;
    void (async () => {
      try {
        await fence;
      } catch (fenceError) {
        this.broker.report(fenceError);
      }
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
