import {
  PipeEndpoint,
  pipeSharedHandle,
  SharedPipe,
  type PipeEndpointHandle,
  type PipeReservation,
} from "../proc/pipes.js";
import type { BrowserProcessBroker } from "../browser/process-broker.js";
import { RollbackError } from "../browser/rollback-error.js";
import type {
  ProcessFilesystem,
  SpawnedFilesystem,
  StagedSuccessor,
} from "../browser/process-broker/contracts.js";
import {
  ProcessOwnerService,
  type OwnerControlMessage,
  type OwnerPageMessage,
} from "../proc/owner/service.js";
import type { KernelLaneStep } from "../proc/owner/kernel-lane.js";
import type {
  OwnerLaunchPayload,
  OwnerSpawnLaunchPayload,
  OwnerSpawnStep,
} from "../proc/owner/spawn.js";
import { ProcessError, type SpawnRequest } from "../proc/types.js";
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerRequestLane,
} from "../proc/owner/lane.js";
import { encodeOwnerRequest } from "../proc/owner/request-codec.js";
import type { SpawnAttachment } from "../proc/owner/attachment.js";
import { atomicsWaitAsyncFor, createGrowableSharedArrayBuffer } from "../proc/intrinsics/host.js";
import {
  ownerAttachmentPort,
  type OwnerSpawnPlan,
  workerProcessState,
  type WorkerDescriptorCodec,
  type WorkerProcessClient,
  type WorkerProcessOwner,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import type { OwnerRoots } from "../browser/process-broker/owner-roots.js";
import {
  ProcessOwnerHost,
  type ProcessOwnerHostOptions,
} from "../browser/process-broker/process-owner.js";
import { createSpawnedVfsIdentity, type VfsIdentity } from "../vfs/runtime-bridge.js";
import type { CallerContext } from "../vfs/types.js";
import { connectTestIdentity } from "./fixtures/vfs-test-identity.js";

/** The smallest valid module: an empty image the owner can stage without running anything. */
export const emptyModule = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
/** A no-fd guest spawn of `/guest`. */
export const guestRequest: SpawnRequest = {
  executable: "/guest",
  argv: ["guest"],
  cwd: "/",
  env: {},
  job: -1,
  fds: [],
};
/** A descriptor codec for spawns that must never cross a descriptor. */
export const noDescriptors: WorkerDescriptorCodec = {
  export() {
    throw Error("unexpected descriptor export");
  },
  import() {
    throw Error("unexpected descriptor import");
  },
  discard() {},
};

/**
 * A spawnable test filesystem that connects each identity over a fresh channel and keeps both
 * ports in `ports` so the caller can close them.
 */
export function portedFilesystem(ports: MessagePort[]) {
  return spawnableFilesystem({
    connect(identity: VfsIdentity) {
      const pair = connectTestIdentity(identity);
      ports.push(pair.client.port, pair.server.port);
      return pair.client;
    },
    revoke() {},
    reap() {},
    async quiesce() {},
  });
}

/** A root's record on a filesystem whose fake kernel keeps no records: nothing to set up. */
export async function noRootRecord(): ReturnType<ProcessFilesystem["initProcessCwd"]> {
  return { commit: async () => {}, rollback: async () => {} };
}

/** What a fixture hands `spawnableFilesystem`; a fixture without a kernel needs no root record. */
type FixtureFilesystem = Omit<ProcessFilesystem, "serveKernelEndpoints" | "initProcessCwd"> &
  Partial<Pick<ProcessFilesystem, "initProcessCwd">>;

export interface SpawnableHooks {
  /** Runs at page receipt before the child's identity is minted; a throw refuses the attach. */
  attach?(child: SpawnedFilesystem): void | Promise<void>;
  /** Every spawned context key the page exited without attaching, or rolled back. */
  readonly exited?: number[];
  /** Runs as an attached child's rollback finishes; a throw is the rollback's failure. */
  rollback?(child: SpawnedFilesystem): void | Promise<void>;
  /** Runs as a refused attach exits its pid; a throw is that exit's failure. */
  exit?(child: SpawnedFilesystem): void | Promise<void>;
}

/**
 * A test filesystem with the page-receipt half of owner spawn: `attachSpawned` mints the
 * child's identity from the root template, and `exitSpawned` records the pid.
 */
export function spawnableFilesystem<T extends FixtureFilesystem>(
  filesystem: T,
  hooks: SpawnableHooks = {},
): T & ProcessFilesystem {
  const exited = hooks.exited;
  const origConnect = filesystem.connect.bind(filesystem);
  const origReap = filesystem.reap.bind(filesystem);
  const origQuiesce = filesystem.quiesce.bind(filesystem);
  const stagedParks = new Map<number, { readonly sab: SharedArrayBuffer; release(): void }>();
  const releasePark = (laneId: number) => {
    const hold = stagedParks.get(laneId);
    if (!hold) return;
    stagedParks.delete(laneId);
    hold.release();
  };
  return Object.assign(filesystem, {
    // A fake page serves no pipes, so the kernel holds no lane's rings.
    serveKernelEndpoints: () => Promise.resolve(),
    initProcessCwd: filesystem.initProcessCwd?.bind(filesystem) ?? noRootRecord,
    connect(identity: VfsIdentity, park?: { readonly sab: SharedArrayBuffer; release(): void }) {
      const staged = stagedParks.get(identity.laneId);
      const effective = park ?? staged;
      if (park && staged && park !== staged) releasePark(identity.laneId);
      return origConnect(identity, effective as never);
    },
    reap(identity: VfsIdentity) {
      releasePark(identity.laneId);
      return origReap(identity);
    },
    // As the shared filesystem's quiesce, the lane's kernel release unpins its park.
    async quiesce(identity: VfsIdentity) {
      await origQuiesce(identity);
      releasePark(identity.laneId);
    },
    async attachSpawned(
      template: VfsIdentity,
      child: SpawnedFilesystem,
      park?: { readonly sab: SharedArrayBuffer; release(): void },
    ): Promise<StagedSuccessor> {
      try {
        await hooks.attach?.(child);
      } catch (error) {
        park?.release();
        exited?.push(child.contextKey);
        // The real filesystem's contract: a failed exit keeps the refusal and the cleanup apart.
        try {
          await hooks.exit?.(child);
        } catch (cleanup) {
          throw new RollbackError(error, cleanup);
        }
        throw error;
      }
      const identity = createSpawnedVfsIdentity(template, child.contextKey, child.parentCaller);
      if (park) stagedParks.set(identity.laneId, park);
      return {
        identity,
        kernelFds: [],
        publish() {},
        rollback: async () => {
          releasePark(identity.laneId);
          exited?.push(child.contextKey);
          await hooks.rollback?.(child);
        },
      };
    },
    async exitSpawned(pid: number) {
      exited?.push(pid);
    },
  });
}

const defaults: SpawnRequest = {
  executable: "fixture",
  argv: [],
  env: {},
  cwd: "/",
  job: -1,
  fds: [],
};

/** A page root's spawn through the process owner, awaited until the page settled the child. */
export async function spawnFromRoot(
  broker: BrowserProcessBroker,
  client: WorkerProcessClient,
  request: Partial<SpawnRequest> = {},
): Promise<number> {
  const pid = await client.spawnAsync(client.pid, { ...defaults, ...request });
  await broker.admitted(pid);
  return pid;
}

/**
 * A command root's host spawn, as `runCommand` makes it: `client` publishes on the command
 * image's own lane. `shape` rewrites the described plan before it is published.
 */
export function commandSpawn(
  broker: BrowserProcessBroker,
  root: WorkerProcessTransport,
  client: WorkerProcessClient,
  request: SpawnRequest,
  shape?: (plan: OwnerSpawnPlan) => OwnerSpawnPlan,
): Promise<number> {
  return broker.commandSpawn(root, (owner) => {
    client.options.processOwner = owner;
    if (!shape) return client.spawnAsync(client.pid, request);
    return publishPlan(client, shape(client.ownerRequest(client.pid, request)));
  });
}

const testLanes = new WeakMap<SharedArrayBuffer, OwnerRequestLane>();

/**
 * Publish raw request bytes on `channel`'s lane, as an untrusted producer could: `attachment`
 * goes on the image's attachment port first. One test lane per channel: never mix it with a
 * client's own spawns on the same image.
 */
export function publishRaw(
  channel: WorkerProcessOwner,
  bytes: Uint8Array,
  attachment?: SpawnAttachment,
): { readonly lane: OwnerRequestLane; readonly id: number } {
  let lane = testLanes.get(channel.lane);
  if (!lane) {
    lane = new OwnerRequestLane({ lane: channel.lane, body: channel.body }, channel.doorbell);
    testLanes.set(channel.lane, lane);
  }
  const port = ownerAttachmentPort(channel);
  const id = lane.publish(
    bytes,
    attachment ? (next) => port.postAttach(next, attachment) : undefined,
  );
  return { lane, id };
}

/** Publish an already described (possibly forged) plan for `client` and wait for its result. */
async function publishPlan(client: WorkerProcessClient, plan: OwnerSpawnPlan): Promise<number> {
  const { lane, id } = publishRaw(
    client.options.processOwner!,
    encodeOwnerRequest(plan.request),
    plan.attachment,
  );
  for (;;) {
    const sequence = Atomics.load(client.wake, 0);
    const result = lane.result(id);
    if (result !== undefined) {
      if (result < 0) throw new ProcessError(-result, "spawn refused");
      return result;
    }
    const wait = atomicsWaitAsyncFor(client.wake, 0, sequence, 60_000);
    if (wait.async && (await wait.value) === "timed-out") throw new Error("owner spawn hung");
  }
}

/** Give an adopted page root's client its process-owner channel. */
export function attachOwner(broker: BrowserProcessBroker, client: WorkerProcessClient): void {
  client.options.processOwner ??= broker.processOwner(client.pid);
}

/** The fixture's launched images have retired when only its adopted root lane remains. */
export function onlyAdoptedRootLane(broker: BrowserProcessBroker, pid: number): boolean {
  const rootLane = broker.processOwner(pid).lane;
  const owner = Reflect.get(Reflect.get(broker, "owners") as object, "host") as object;
  const lanes = Reflect.get(owner, "guestLanes") as Map<number, unknown>;
  const backing = Reflect.get(owner, "ownerBackings") as Map<
    number,
    { registration?: OwnerControlMessage }
  >;
  const images = Array.from(backing.values(), (hold) => hold.registration).filter(
    (registration) => registration?.type === "image",
  );
  return lanes.size === 0 && images.length === 1 && images[0]?.lane === rootLane;
}

/**
 * The shipped process-owner Worker, built with `WorkerCtor`. Tests that swap `globalThis.Worker`
 * to observe guest workers pass the original so the owner stays out of their counts. Bundled
 * browser pages pass the `url` their runner serves the owner bundle at.
 */
export function ownerWorker(
  WorkerCtor: typeof Worker = globalThis.Worker,
  url?: string | URL,
): () => Worker {
  return () =>
    new WorkerCtor(url ?? new URL("../browser/process-owner-worker.ts", import.meta.url), {
      type: "module",
      name: "waffle-process-owner",
    });
}

export interface InProcessOwnerOptions {
  readonly barrier?: (step: OwnerSpawnStep) => Promise<void> | void;
  readonly kernelBarrier?: (step: KernelLaneStep) => Promise<void> | void;
  readonly beforePost?: (message: OwnerPageMessage) => void;
}

/**
 * The production `ProcessOwnerService` behind a Worker-shaped object on the page's own thread.
 * Messages cross in later tasks as they would between realms. `hold` keeps launch payloads
 * between the owner and the page until `deliver`.
 */
export class InProcessOwnerWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  terminated = false;
  /** The fault word guest channels registered with `guestChannel` share. */
  readonly fault = new SharedArrayBuffer(4);
  readonly service: ProcessOwnerService;
  /** Every launch payload the owner posted, by child pid. */
  readonly payloads = new Map<number, OwnerSpawnLaunchPayload>();
  /** Launch payloads, and the messages ordered after them, held back while `holding`. */
  private readonly held: OwnerPageMessage[] = [];
  private holding = false;
  /** The doorbell the page sent; a test without a page gets its own on first use. */
  private ownDoorbell?: SharedArrayBuffer;
  private onclose?: (event: Pick<Event, "isTrusted">) => void;

  private readonly beforePost?: (message: OwnerPageMessage) => void;

  constructor(options: InProcessOwnerOptions = {}) {
    this.beforePost = options.beforePost;
    this.service = new ProcessOwnerService(
      {
        postMessage: (message) => this.toPage(message),
        reportError: (error) => {
          queueMicrotask(() => {
            if (!this.terminated) this.fail(String(error));
          });
        },
      },
      options.barrier,
      options.kernelBarrier,
    );
  }

  postMessage(message: OwnerControlMessage): void {
    setTimeout(() => this.handle(message));
  }

  /** Hand `message` to the service now, as the owner Worker's message handler does. */
  handle(message: OwnerControlMessage): void {
    if (this.terminated) return;
    if (message.type === "doorbell") this.ownDoorbell ??= message.doorbell;
    this.service.handle(message);
  }

  /** The owner's doorbell, announced to the service if the page has not sent one yet. */
  get doorbell(): SharedArrayBuffer {
    if (this.ownDoorbell) return this.ownDoorbell;
    this.handle({ type: "doorbell", doorbell: new SharedArrayBuffer(OWNER_DOORBELL_BYTES) });
    return this.ownDoorbell!;
  }

  terminate(): void {
    if (this.terminated) return;
    this.terminated = true;
    this.service.stop();
    this.onclose?.({ isTrusted: true });
  }

  addEventListener(type: string, listener: (event: Pick<Event, "isTrusted">) => void): void {
    if (type === "close") this.onclose = listener;
  }

  removeEventListener(): void {}

  hold(): void {
    this.holding = true;
  }

  /** Whether a held message of `type` waits for `deliver`. */
  holds(type: OwnerPageMessage["type"]): boolean {
    return this.held.some((message) => message.type === type);
  }

  /** Resolves once the page has received every held payload. */
  deliver(): Promise<void> {
    this.holding = false;
    for (const message of this.held.splice(0)) this.toPage(message);
    return new Promise((resolve) => setTimeout(resolve));
  }

  /** An `error` event, as an uncaught exception inside the owner Worker raises. */
  fail(message = "process owner crashed"): void {
    this.onerror?.({ message, preventDefault() {} } as ErrorEvent);
  }

  /**
   * The owner's channel is FIFO: an image's later disposition or settlement never overtakes
   * a launch payload from that image still held in flight.
   */
  private ordersAfterHeld(message: OwnerPageMessage): boolean {
    if (message.type !== "refused" && message.type !== "image-settled") return false;
    return this.held.some(
      (held) => held.type === "launch" && held.payload.sourceImage === message.key,
    );
  }

  private toPage(message: OwnerPageMessage): void {
    this.beforePost?.(message);
    if (message.type === "launch" && message.payload.kind === "spawn") {
      this.payloads.set(message.payload.transport.pid, message.payload);
    }
    if (this.holding && (message.type === "launch" || this.ordersAfterHeld(message))) {
      this.held.push(message);
      return;
    }
    setTimeout(() => {
      if (!this.terminated) this.onmessage?.({ data: message } as MessageEvent);
    });
  }
}

/**
 * A `processOwnerWorker` source that records each in-process owner it starts. `hold` and
 * `deliver` apply to the running owner, or to the next one the broker starts.
 */
export function inProcessOwner(options: InProcessOwnerOptions = {}) {
  const workers: InProcessOwnerWorker[] = [];
  let holding = false;
  return {
    workers,
    source: (): Worker => {
      const worker = new InProcessOwnerWorker(options);
      if (holding) worker.hold();
      workers.push(worker);
      return worker as unknown as Worker;
    },
    hold() {
      holding = true;
      workers.at(-1)?.hold();
    },
    holds(type: OwnerPageMessage["type"]): boolean {
      return workers.at(-1)?.holds(type) ?? false;
    },
    deliver(): Promise<void> {
      holding = false;
      return workers.at(-1)?.deliver() ?? Promise.resolve();
    },
  };
}

let nextGuestImage = 1_000_000;

/**
 * Register `transport` as a guest image on an in-process owner, as `launchOwnedWorker` does for
 * a real guest Worker, for tests whose guest launch never starts a Worker. `root` is the owner's
 * key for the adopted root, which is 1 for a broker's first root.
 */
export function guestChannel(
  owner: InProcessOwnerWorker,
  transport: WorkerProcessTransport,
  filesystem: { readonly contextKey: number; readonly caller: CallerContext },
  broker: BrowserProcessBroker,
): WorkerProcessOwner {
  const area = allocateOwnerRequestArea();
  const doorbell = owner.doorbell;
  const attachments = new MessageChannel();
  // The page's join serves the image's attachment port, as `registerImage` opens it.
  const owners: OwnerRoots = Reflect.get(broker, "owners");
  const rootPid = workerProcessState(transport).rootPid;
  const root = owners.rootKey(rootPid);
  if (root === undefined) throw new Error(`root ${rootPid} is not served by the owner`);
  const key = nextGuestImage++;
  owners.host.joins.open(key, rootPid, attachments.port1);
  owner.handle({
    type: "image",
    key,
    root,
    directory: transport.directory,
    slot: transport.slot,
    pid: transport.pid,
    generation: transport.generation,
    contextKey: filesystem.contextKey,
    caller: filesystem.caller,
    ...(transport.cgroup === undefined ? {} : { cgroup: transport.cgroup }),
    ...(transport.commandTransfer ? { commandTransfer: transport.commandTransfer } : {}),
    lane: area.lane,
    body: area.body,
  });
  return {
    lane: area.lane,
    body: area.body,
    doorbell,
    fault: owner.fault,
    attachments: attachments.port2,
  };
}

/**
 * Whether the child's pipe end at `index` in an owner payload no longer holds its ring. The
 * owner commits raw reservations; the page binds each to a fresh lifetime at receipt, so the
 * ring hold, not a lifetime cell, is what survives from commit to the child's close.
 */
export function payloadPipeReleased(
  payload: OwnerLaunchPayload,
  pipe: PipeEndpoint | PipeEndpointHandle,
  index = 0,
): () => boolean {
  if (payload.kind !== "spawn") throw new Error("preset-outcome payload carries no pipe resources");
  const { reservation } = payload.transport.resources[index] as { reservation: PipeReservation };
  const handle = pipe instanceof PipeEndpoint ? pipe.handle() : pipe;
  const shared = new SharedPipe(pipeSharedHandle(handle));
  return () =>
    !shared.holds(reservation.pid, reservation.mode, reservation.slot, reservation.incarnation);
}

/**
 * Register a pipe a test created on the page with the owner, as a guest's pipe host does: its
 * notice goes on the root image's attachment port before any spawn names it.
 */
export function announcePipe(
  broker: { processOwner(pid: number): WorkerProcessOwner },
  rootPid: number,
  endpoint: PipeEndpoint,
): void {
  ownerAttachmentPort(broker.processOwner(rootPid)).postPipe(endpoint.handle());
}

/** The pipe-notice options of a process owner host whose test serves no pipe notices. */
export const pipeFreeOwnerHost = {
  attachPipe: () => "rejected" as const,
  rootLive: () => false,
  report(error: unknown): void {
    throw error;
  },
};

/**
 * A process owner host over `worker` that serves no pipe notices, allocates plain shared memory,
 * and launches and faults nothing unless `overrides` says otherwise.
 */
export function ownerHostOver(
  worker: InProcessOwnerWorker,
  overrides: Partial<ProcessOwnerHostOptions> = {},
): ProcessOwnerHost {
  return new ProcessOwnerHost({
    ...pipeFreeOwnerHost,
    worker: () => worker as unknown as Worker,
    allocate: (length) => new SharedArrayBuffer(length),
    allocateGrowable: createGrowableSharedArrayBuffer,
    launch() {},
    fault() {},
    ...overrides,
  });
}
