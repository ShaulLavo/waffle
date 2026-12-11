import type { ProcessFilesystem, StagedSuccessor } from "../browser/process-broker/contracts.js";
import { SpawnReceipts } from "../browser/process-broker/spawn-receipts.js";
import { AttachmentJoins } from "../browser/process-broker/spawn-attachments.js";
import { joinSpawnResources, type CommittedResource } from "../proc/owner/attachment.js";
import {
  createDirectoryLifetime,
  findDirectoryJob,
  reserveDirectorySpawn,
  wakeDirectory,
} from "../proc/directory.js";
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerLaneView,
} from "../proc/owner/lane.js";
import {
  ProcessOwnerService,
  type OwnerControlMessage,
  type OwnerPageMessage,
} from "../proc/owner/service.js";
import type { OwnerSignalTarget } from "../proc/owner/signals.js";
import type {
  OwnerLaunchPayload,
  OwnerSpawnLaunchPayload,
  OwnerSpawnStep,
} from "../proc/owner/spawn.js";
import { PipePublicationRegistry } from "../proc/pipe/registry.js";
import type {
  PipeEndpointHandle,
  PipePublicationRegistryHandle,
  PipeSharedHandle,
} from "../proc/pipes.js";
import { WorkerPipeBroker } from "../proc/worker-pipes.js";
import type { WorkerProcessBroker } from "../proc/worker-broker.js";
import {
  ownerAttachmentPort,
  type WorkerProcessOwner,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import type { VfsIdentity } from "../vfs/runtime-bridge.js";
import type { CallerContext } from "../vfs/types.js";
import { initializeCommandExec } from "../proc/command-transfer.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { checkedJobLifetime, ProcessError, type ProcessKind } from "../proc/types.js";
import { fakeKernelLane, type FakeKernel } from "./fixtures/authority-lane.js";
import { watchOwner, type OwnerWatch } from "./owner-watch.js";

/** A fake VFS kernel behind the owner's authority lane. */
type OwnerHarnessKernel = FakeKernel;

export interface OwnerHarnessOptions {
  readonly broker: WorkerProcessBroker;
  readonly root: WorkerProcessTransport;
  readonly kernel?: OwnerHarnessKernel;
  readonly barrier?: (step: OwnerSpawnStep) => Promise<void> | void;
  /** Page attach of a spawned child's filesystem; the default attaches at once. */
  readonly attachSpawned?: ProcessFilesystem["attachSpawned"];
  readonly exitSpawned?: (pid: number) => Promise<void>;
  /**
   * Run the owner on its own Worker thread, so a guest client on this thread can use the
   * blocking `spawn`; `settle` then waits for every launch it already committed. Its channels
   * come only from the function `ready()` resolves to. Barrier and kernel options need the
   * in-process owner.
   */
  readonly thread?: boolean;
  /**
   * The threaded owner's hang cap for one spawn request (see `owner-watch.ts`); tests of the
   * watchdog shorten it. It never shortens the owner thread's start.
   */
  readonly hangCap?: number;
  /** Test hook for the watchdog: the threaded owner holds each commit until it is probed. */
  readonly holdUntilProbe?: boolean;
  /** Test hooks for a failed owner start: the owner service module, or the Worker itself. */
  readonly ownerModule?: URL;
  readonly ownerWorker?: URL;
  /** The in-process owner's fence backstop; tests of fence races keep it out of reach. */
  readonly fenceRecheckMs?: number;
  /**
   * The page's pipe broker, when the test owns one; route its `forward` to the harness's
   * `pipeForward`. The default broker forwards already.
   */
  readonly pipes?: WorkerPipeBroker;
  /** Optional observer for owner-emitted signal notices (e.g. pipe/host revocation checks). */
  readonly onSignalNotice?: (notice: Extract<OwnerPageMessage, { type: "signal-notice" }>) => void;
  /** Optional hook overriding the immediate ok=true `signal-ack` reply (for hold/failure tests). */
  readonly onSignalAck?: (
    notice: Extract<OwnerPageMessage, { type: "signal-notice" }>,
    ack: (ok: boolean, errno?: number) => void,
  ) => void;
  /** Require `signal-ack` reconciliation on fatal guest signals, as the page broker does. */
  readonly acknowledgeSignals?: boolean;
}

const caller: CallerContext = { contextKey: 1, uid: 0, gid: 0, umask: 0o022 };
/** A hang cap on the owner thread's start, not a timing assertion: it takes milliseconds. */
const OWNER_START_CAP_MS = 60_000;

/**
 * The production process owner and page receipt, run in-process for proc-level tests. The
 * owner serves each image on its own MessagePort, so a guest client in the same thread must
 * spawn with `publishHostSpawn`; the page side admits through the real `WorkerProcessBroker`.
 */
export function createOwnerHarness(options: OwnerHarnessOptions) {
  const { broker, root } = options;
  const errors: unknown[] = [];
  const payloads = new Map<number, OwnerSpawnLaunchPayload>();
  const admissions = new Map<number, Promise<void>>();
  const ports: MessagePort[] = [];
  const fault = new SharedArrayBuffer(4);
  let open = true;
  let holding = false;
  const held: OwnerLaunchPayload[] = [];
  /** Images the owner settled while one of their payloads was still held. */
  const deferredSettles = new Set<number>();
  let nextKey = 2;
  let nextContextKey = 1000;
  const pipeRegistry = ensurePipeRegistry(root);
  const vfsAllocator = new SharedArrayBuffer(8);
  Atomics.store(new Int32Array(vfsAllocator), 1, nextContextKey);
  const filesystem = {
    attachSpawned:
      options.attachSpawned ??
      (async (_template: VfsIdentity, child: { contextKey: number }): Promise<StagedSuccessor> => ({
        identity: { contextKey: child.contextKey, caller } as VfsIdentity,
        kernelFds: [],
        publish() {},
        rollback: async () => {},
      })),
    exitSpawned: options.exitSpawned ?? (async () => {}),
  } as unknown as ProcessFilesystem;
  /** The page's canonical attach point, mirrored to the owner's directory for root 1. */
  const pipeForward = {
    register: (_root: number, pipe: PipeSharedHandle) =>
      send({ type: "pipe-register", root: 1, pipe }),
    retire: (_root: number, id: string) => send({ type: "pipe-retire", root: 1, id }),
  };
  const pipes = options.pipes ?? new WorkerPipeBroker({ relay: "manual", forward: pipeForward });
  const lanes = new Map<number, OwnerLaneView>();
  let rootLive = true;
  const joins = new AttachmentJoins({
    attachPipe: (handle) =>
      pipes.attach(handle as PipeEndpointHandle, root.pid).closed ? "closed" : "accepted",
    rootLive: () => rootLive,
    forward: (image, seq, disposition) => send({ type: "pipe-notice", image, seq, disposition }),
    announced: (key) => lanes.get(key)?.announced() ?? 0,
    attached: (key) => lanes.get(key)?.attached() ?? 0,
    published: (key) => lanes.get(key)?.published() ?? 0,
    settlePorts: () => {},
    report: (error) => errors.push(error),
  });
  const receipts = new SpawnReceipts({
    filesystem,
    template: () => ({ contextKey: 1, caller }) as VfsIdentity,
    open: () => open,
    allocateLifetime: (directory, pid) => createDirectoryLifetime(directory, pid),
    advanceDisposed: (sourceImage, id) => joins.advanceDisposed(sourceImage, id),
    admitPresetOutcome: (handle, outcome, stamp, untrack, isOpen) =>
      broker.admitPresetOutcome(handle, outcome, stamp, untrack, isOpen),
    admit: (transport, request, receipt) => broker.admitSpawned(transport, request, receipt),
    executableName: (_parent, executable) => executable,
    remembers: () => false,
    registered: (pid) => broker.hasBinding(pid),
    join: (payload) =>
      payload.id === undefined
        ? Promise.resolve(undefined)
        : joins.payload(payload.sourceImage!, payload.id, payload.attachment),
    bindPipe: (reservation, fdflags) => pipes.bind(reservation, fdflags),
    releasePipe: (reservation) => pipes.release(reservation),
    releaseTtyTransfer: (root, transferId) =>
      send({ type: "tty-release-transfer", root, transferId }),
    rollback: (_pid, staged) => staged.rollback(),
    handedOut: () => false,
    report: (error) => errors.push(error),
  });
  /** Image keys the owner reported dropped, and each channel's key. */
  const retired: number[] = [];
  /** Root keys the owner reported dropped. */
  const retiredRoots: number[] = [];
  const keys = new Map<WorkerProcessOwner, number>();
  const page = {
    postMessage(message: OwnerPageMessage) {
      if (message.type === "fault") errors.push(new Error(message.message));
      if (message.type === "refused") joins.refused(message.key, message.id);
      if (message.type === "signal-notice") {
        options.onSignalNotice?.(message);
        if (message.ack !== undefined) {
          const ackId = message.ack;
          const reply = (ok: boolean, errno?: number) =>
            send({
              type: "signal-ack",
              id: ackId,
              ok,
              ...(errno === undefined ? {} : { errno }),
            });
          if (options.onSignalAck) options.onSignalAck(message, reply);
          else reply(true);
        }
      }
      if (message.type === "image-settled") {
        retired.push(message.key);
        // The owner's channel is FIFO: a held payload reaches the page before this settles.
        if (held.some((payload) => payload.sourceImage === message.key))
          deferredSettles.add(message.key);
        else imageSettled(message.key);
      }
      if (message.type === "root-retired") retiredRoots.push(message.key);
      if (message.type !== "launch") return;
      if (message.payload.kind === "spawn")
        payloads.set(message.payload.transport.pid, message.payload);
      if (holding) held.push(message.payload);
      else receive(message.payload);
    },
  };
  function receive(payload: OwnerLaunchPayload) {
    const pid = payloadPid(payload);
    receipts.receive(payload);
    admissions.set(pid, receipts.admitted(pid));
    const key = payload.sourceImage;
    if (key === undefined || !deferredSettles.has(key)) return;
    if (held.some((other) => other.sourceImage === key)) return;
    deferredSettles.delete(key);
    imageSettled(key);
  }
  function imageSettled(key: number) {
    joins.ownerSettled(key);
    // The harness's images have no Worker: the owner's drop is their stop.
    joins.stopSettled(key);
  }
  function faultOwner() {
    Atomics.store(new Int32Array(fault), 0, 1);
    wakeDirectory(root.directory);
  }
  const owner = options.thread
    ? threadOwner(
        page,
        watchOwner(fault, {
          deadline: options.hangCap,
          holdUntilProbe: options.holdUntilProbe,
          module: options.ownerModule,
        }),
        faultOwner,
        options.ownerWorker,
      )
    : inProcessOwner(
        new ProcessOwnerService(page, options.barrier, undefined, options.fenceRecheckMs),
      );
  const service = owner.service;
  const send = owner.send;
  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
  send({ type: "doorbell", doorbell });
  const kernelLane = options.kernel ? fakeKernelLane(options.kernel) : undefined;
  if (kernelLane) send({ type: "kernel", lane: kernelLane.sab, epoch: kernelLane.ownerEpoch });
  send({
    type: "root",
    key: 1,
    directory: root.directory,
    slot: root.slot,
    pid: root.pid,
    contextKey: 0,
    identity: root.identity,
    pipeRegistry,
    vfsAllocator,
    ...(options.acknowledgeSignals ? { acknowledgeSignals: true } : {}),
  });

  const bound = new WeakSet<WorkerProcessTransport>();

  /**
   * Register `transport` as a guest image; the result goes into its client's options. With
   * `lost`, the owner registers the image on another area, so it never receives a request
   * published on the channel's lane, which the watchdog still watches.
   */
  function openChannel(
    transport: WorkerProcessTransport,
    { lost = false }: { readonly lost?: boolean } = {},
  ): WorkerProcessOwner {
    const area = allocateOwnerRequestArea();
    const lane = area.lane;
    const registered = lost ? allocateOwnerRequestArea() : area;
    const attachments = new MessageChannel();
    ports.push(attachments.port2);
    const key = nextKey++;
    lanes.set(key, new OwnerLaneView(area));
    joins.open(key, root.pid, attachments.port1);
    send(
      {
        type: "image",
        key,
        root: 1,
        directory: transport.directory,
        slot: transport.slot,
        pid: transport.pid,
        generation: transport.generation,
        contextKey: nextContextKey++,
        caller,
        ...(transport.cgroup === undefined ? {} : { cgroup: transport.cgroup }),
        ...(transport.commandTransfer ? { commandTransfer: transport.commandTransfer } : {}),
        lane: registered.lane,
        body: registered.body,
      },
      [],
    );
    owner.watch?.lane(lane, transport.directory, `image ${key} (pid ${transport.pid})`);
    const processOwner = {
      lane,
      body: area.body,
      doorbell,
      fault,
      attachments: attachments.port2,
    };
    keys.set(processOwner, key);
    return processOwner;
  }

  let nextControlId = 1;
  return {
    /** Deliver captured terminal targets (e.g. SIGWINCH) through the process owner. */
    signalTargets(targets: readonly OwnerSignalTarget[], signal: number) {
      send({ type: "signal-targets", id: nextControlId++, root: 1, targets, signal });
    },
    service,
    receipts,
    pipes,
    pipeForward,
    joins,
    /** A guest pipe host's notice route for `channel`: its attachment port, then its count. */
    notice(channel: WorkerProcessOwner) {
      const port = ownerAttachmentPort(channel);
      return (handle: PipeEndpointHandle) => port.postPipe(handle);
    },
    /** A page-held pipe host's notice: the canonical attach, synchronously. */
    attachNotice: (handle: PipeEndpointHandle) => void pipes.attach(handle, root.pid),
    /** The root is released: later notices are rejected. */
    releaseRootNotices() {
      rootLive = false;
    },
    payloads,
    errors,
    fault,
    /**
     * Register `transport` with the in-process owner. A threaded owner's channels come from
     * `ready()`: a guest may block on that owner only once its thread started.
     */
    channel(transport: WorkerProcessTransport): WorkerProcessOwner {
      if (owner.watch) throw new Error("a threaded owner's channels come from its ready()");
      return openChannel(transport);
    },
    /** Retire `owner`'s image, as the page does when its process is revoked. */
    retire(owner: WorkerProcessOwner) {
      send({ type: "retire-image", key: keys.get(owner)! });
    },
    /** Release the root, as the page does once its tree is reaped. */
    releaseRoot() {
      send({ type: "release-root", key: 1 });
    },
    /** Whether the owner reported the root dropped. */
    rootDropped(): boolean {
      return retiredRoots.includes(1);
    },
    /** The image key `owner`'s channel was registered under. */
    key(owner: WorkerProcessOwner): number {
      return keys.get(owner)!;
    },
    /** Whether the owner reported `owner`'s image dropped. */
    dropped(owner: WorkerProcessOwner): boolean {
      return retired.includes(keys.get(owner)!);
    },
    /** The child's launch transport, as the page admitted it. */
    transport(pid: number): WorkerProcessTransport {
      const payload = payloads.get(pid);
      if (!payload || payload.kind !== "spawn") throw new Error(`no launch payload for ${pid}`);
      return Object.assign(payload.transport, {
        lifetime:
          (payload.transport as Partial<WorkerProcessTransport>).lifetime ??
          createDirectoryLifetime(payload.transport.directory, payload.transport.pid),
      }) as WorkerProcessTransport;
    },
    /**
     * The child's launch transport with its attachment joined and every reservation bound, as
     * the page's receipt binds it, for commit-only tests that start the child by hand.
     */
    async launched(pid: number): Promise<WorkerProcessTransport> {
      const payload = payloads.get(pid);
      if (!payload || payload.kind !== "spawn") throw new Error(`no launch payload for ${pid}`);
      const transport = Object.assign(payload.transport, {
        lifetime:
          (payload.transport as Partial<WorkerProcessTransport>).lifetime ??
          createDirectoryLifetime(payload.transport.directory, payload.transport.pid),
      }) as WorkerProcessTransport;
      if (bound.has(transport)) return transport;
      bound.add(transport);
      const attachment =
        payload.id === undefined
          ? undefined
          : await joins.payload(payload.sourceImage!, payload.id, payload.attachment);
      const committed = transport.resources as CommittedResource[];
      transport.resources = joinSpawnResources(
        committed,
        attachment,
        (reservation, fdflags) => pipes.bind(reservation, fdflags),
        transport.bindings,
      );
      transport.data = { ...attachment?.data, ...(transport.data as object | undefined) };
      return transport;
    },
    /** Resolves once the page registered `pid` or settled its refusal. */
    admitted(pid: number): Promise<void> {
      return admissions.get(pid) ?? receipts.admitted(pid);
    },
    /**
     * Wait for the page to settle every spawn whose `spawn` call already returned: with a
     * threaded owner, its launch payload is posted before its reply.
     */
    async settle() {
      await owner.echo();
      await Promise.allSettled(Array.from(admissions.values()));
    },
    /** Keep launch payloads in flight between the owner and the page until `deliver`. */
    hold() {
      holding = true;
    },
    /** Hand every held payload to the page receipt, in commit order. */
    deliver() {
      holding = false;
      for (const payload of held.splice(0)) receive(payload);
    },
    /** Hand only `pid`'s held payload to the page receipt; later launches stay held. */
    deliverOne(pid: number) {
      const index = held.findIndex((payload) => payloadPid(payload) === pid);
      if (index < 0) throw new Error(`no held launch payload for ${pid}`);
      receive(held.splice(index, 1)[0]!);
    },
    /** Close page admission, as a process-owner fault or suspension does. */
    close() {
      open = false;
    },
    /** The owner faulted: waiting guests see EIO. */
    faultOwner,
    /** The watchdog's record of a spawn the threaded owner never answered. */
    hang(): string | undefined {
      return owner.watch?.record();
    },
    /**
     * Resolves, once the owner thread started, to the function that registers a guest image
     * and returns its channel; rejects with the start failure. The wait is asynchronous because
     * only a thread that is not blocked receives the owner Worker's error event, and the
     * channel comes only from here, so a start nobody awaited opens nothing.
     */
    async ready(): Promise<typeof openChannel> {
      await owner.watch?.started(OWNER_START_CAP_MS);
      return openChannel;
    },
    /** The last request the watchdog judged past the cap and left alone as answered; 0 if none. */
    spared(): number {
      return owner.watch?.spared() ?? 0;
    },
    /** The error that escaped the threaded owner, which faulted it. */
    ownerError(): string | undefined {
      return owner.watch?.ownerError();
    },
    /**
     * Throws the watchdog's record and any error that escaped the threaded owner, so a test
     * whose spawn hung or whose owner failed fails with them.
     */
    dispose() {
      open = false;
      joins.releaseAll(new Error("harness disposed"));
      if (!options.pipes) pipes.dispose();
      owner.terminate();
      for (const port of ports) port.close();
      kernelLane?.close();
      const failures = [owner.watch?.record(), owner.watch?.ownerError()].filter(Boolean);
      owner.watch?.close();
      if (failures.length) throw new Error(failures.join("\n"));
    },
  };
}

export type OwnerHarness = ReturnType<typeof createOwnerHarness>;

interface OwnerEndpoint {
  /** The in-process service, when the owner runs on this thread. */
  readonly service?: ProcessOwnerService;
  /** The watchdog of a threaded owner. */
  readonly watch?: OwnerWatch;
  send(message: OwnerControlMessage, transfer?: Transferable[]): void;
  echo(): Promise<void>;
  terminate(): void;
}

function inProcessOwner(service: ProcessOwnerService): OwnerEndpoint & {
  readonly service: ProcessOwnerService;
} {
  return {
    service,
    send: (message) => service.handle(message),
    echo: () => new Promise((resolve) => setTimeout(resolve, 0)),
    terminate: () => service.stop(),
  };
}

function threadOwner(
  page: { postMessage(message: OwnerPageMessage): void },
  watch: OwnerWatch,
  fault: () => void,
  url = new URL("./fixtures/owner-harness-worker.ts", import.meta.url),
): OwnerEndpoint {
  const worker = new Worker(url, { type: "module" });
  worker.postMessage(watch.setup, [watch.setup.probe]);
  // As the page does: a failed owner thread is an owner fault.
  worker.onerror = (event: ErrorEvent) => {
    event.preventDefault();
    const failure = `owner thread failed: ${event.message}`;
    watch.ownerFailed(failure);
    page.postMessage({ type: "fault", message: failure });
    fault();
  };
  const echoes = new Map<number, () => void>();
  let nextEcho = 1;
  worker.onmessage = (event: MessageEvent) => {
    const message = event.data as OwnerPageMessage | { type: "echo"; id: number };
    if (message.type !== "echo") {
      page.postMessage(message);
      return;
    }
    echoes.get(message.id)?.();
    echoes.delete(message.id);
  };
  return {
    watch,
    send: (message, transfer = []) => worker.postMessage(message, transfer),
    echo() {
      const id = nextEcho++;
      return new Promise<void>((resolve) => {
        echoes.set(id, resolve);
        worker.postMessage({ type: "echo", id });
      });
    },
    terminate: () => worker.terminate(),
  };
}

function ensurePipeRegistry(root: WorkerProcessTransport): PipePublicationRegistryHandle {
  const data = (root.data ?? {}) as {
    pipeRegistry?: PipePublicationRegistryHandle;
  };
  if (data.pipeRegistry) return data.pipeRegistry;
  // A root is enrolled in its own registry, as the page enrolls an adopted root.
  const registry = new PipePublicationRegistry();
  registry.registerProcess(root.pid);
  const handle = registry.handle();
  root.data = { ...data, pipeRegistry: handle };
  return handle;
}

/**
 * Commit spawns in the owner and keep every launch payload in flight, for tests that need a
 * reserved directory child but no page admission. `transport(pid)` reads the child's payload;
 * `thread` serves a guest that spawns with the blocking `spawn` (see `OwnerHarnessOptions`).
 */
export function createOwnerCommits(
  root: WorkerProcessTransport,
  options: Pick<
    OwnerHarnessOptions,
    "thread" | "hangCap" | "holdUntilProbe" | "ownerModule" | "ownerWorker"
  > = {},
): OwnerHarness {
  const broker = {
    admitSpawned: () => Promise.reject(new Error("this test has no page admission")),
  } as unknown as WorkerProcessBroker;
  const owner = createOwnerHarness({ broker, root, ...options });
  owner.hold();
  return owner;
}

/**
 * The owner's commit-turn reservation alone, synchronously, for tests that must create a child
 * row inside a synchronous hook. It skips turn P, pipes and page receipt; tests of spawn
 * itself use the harness.
 */
export function reserveOwnerChild(
  parent: WorkerProcessTransport,
  options: { readonly job?: number; readonly processKind?: ProcessKind } = {},
): WorkerProcessTransport {
  const identities = new ProcessIdentityAllocator(parent.identity);
  const selector = options.job ?? -1;
  const existing = selector > 0 ? findDirectoryJob(parent.directory, selector) : undefined;
  if (selector > 0 && !existing) throw new ProcessError(71, "unknown job");
  const job = selector > 0 ? selector : identities.job();
  const reserved = reserveDirectorySpawn(
    { directory: parent.directory, slot: parent.slot, pid: parent.pid },
    identities.pid(),
    job,
    existing?.ownerPid ?? parent.pid,
    existing?.slot,
    selector === 0,
    checkedJobLifetime(selector, undefined),
    options.processKind ?? "process",
  );
  const transport: WorkerProcessTransport = {
    ...reserved,
    lifetime: createDirectoryLifetime(reserved.directory, reserved.pid),
    generation: 1,
    identity: parent.identity,
    bindings: [],
    resources: [],
    cwd: "/",
    ...(parent.commandTransfer ? { commandTransfer: parent.commandTransfer } : {}),
  };
  initializeCommandExec(transport);
  return transport;
}

function payloadPid(payload: OwnerLaunchPayload): number {
  return payload.kind === "spawn" ? payload.transport.pid : payload.handle.pid;
}
