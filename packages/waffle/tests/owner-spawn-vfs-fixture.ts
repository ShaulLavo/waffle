import { BrowserProcessBroker } from "../browser/process-broker.js";
import type { ProcessFilesystem, ProgramRequest } from "../browser/process-broker/contracts.js";
import { SharedFilesystem } from "../browser/shared-fs.js";
import type { RuntimeWorkerRequest } from "../browser/worker.js";
import { DescriptorTable, type Resource } from "../core/descriptors.js";
import { declareModuleMemory } from "../memory/declarations.js";
import { bytes } from "../memory/reservations.js";
import { runCommand } from "../proc/command-runner.js";
import type { HostCommand } from "../proc/command.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import type { OwnerSpawnStep } from "../proc/owner/spawn.js";
import { PipePublicationRegistry } from "../proc/pipes.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessTable } from "../proc/table.js";
import type { ProcessContext, SpawnRequest } from "../proc/types.js";
import {
  WorkerProcessClient,
  createWorkerProcessTransport,
  workerProcessState,
  type WorkerDescriptorCodec,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import type { VfsEngine } from "../vfs/engine.js";
import type { FsContextTable } from "../vfs/kernel/process-table.js";
import type { VfsConnection, VfsIdentity } from "../vfs/runtime-bridge.js";
import { VfsGuestClient } from "../vfs/transport/guest-client.js";
import type { LaneSupervisor } from "../vfs/transport/supervisor.js";
import type { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js";
import type { SpawnHost } from "../vfs/worker/spawn-host.js";
import { hookKernelRequests, kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js";
import { testReservations } from "./fixtures/shared-memory-platform.js";
import { swapGlobalWorker } from "./helpers/global-worker.js";
import { inProcessOwner } from "./owner-page-helpers.js";
import { SignalClaim } from "../proc/signals.js";
import { mainImageOwner } from "./fixtures/image-owner.js";
import { publishHostSpawn } from "../proc/owner/host-spawn.js";

const moduleBytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 4, 1, 1, 1, 1]);
const guestModule = new WebAssembly.Module(moduleBytes);
declareModuleMemory(guestModule, moduleBytes);
/** Every right a test descriptor needs, file and directory. */
export const ALL_RIGHTS = (1n << 29n) - 1n;

/** Outcomes, not durations: the cap only turns a hang into a failure. */
export async function until(check: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`hang cap: ${label}`);
    await Bun.sleep(1);
  }
}

/** A guest image the page launched: its fake Worker, its own lane and its own process client. */
export interface OwnerVfsImage {
  readonly pid: number;
  readonly worker: FakeImageWorker;
  readonly transport: WorkerProcessTransport;
  readonly identity: VfsIdentity;
  /** The image's own lane, as its Worker would drive it; async calls only. */
  readonly lane: VfsGuestClient;
  readonly descriptors: DescriptorTable;
  readonly client: WorkerProcessClient;
  /** What a real guest posts once a SIGKILL has unwound it. */
  unwound(): void;
}

interface FakeImageWorker {
  readonly request: RuntimeWorkerRequest;
  readonly terminated: boolean;
  emit(data: unknown): void;
}

export type InheritKind = "file" | "append" | "directory";

export interface OwnerVfsOptions {
  readonly barrier?: (step: OwnerSpawnStep) => Promise<void> | void;
  readonly command?: HostCommand;
  readonly beforeStart?: (fs: SharedFilesystem, kernel: VfsKernelWorkerHost) => Promise<void>;
  /** The program the root names as its own, as an embedder that runs a guest root does. */
  readonly rootProgram?: ProgramRequest;
}

/** Describes descriptors as a guest's codec does: kernel fds, never transfer tokens. */
function describing(): WorkerDescriptorCodec {
  return {
    export(descriptor) {
      const resource: Resource = descriptor.resource;
      if (resource.kind === "file")
        return {
          kind: "filesystem",
          resource: "file",
          kernelFd: resource.handle,
          fdflags: resource.fdflags ?? (resource.append ? 1 : 0),
        };
      if (resource.kind === "directory")
        return { kind: "filesystem", resource: "directory", kernelFd: resource.handle };
      throw new TypeError("this fixture describes filesystem descriptors only");
    },
    import() {
      throw new TypeError("this fixture imports nothing");
    },
    discard() {},
  };
}

const FILESYSTEM_METHODS = [
  "connect",
  "connectSibling",
  "detachSibling",
  "revoke",
  "reap",
  "quiesce",
  "releaseLanes",
  "exposeProcess",
  "stageSuccessor",
  "publishImage",
  "initProcessCwd",
  "setProcessDirectory",
  "attachSpawned",
  "exitSpawned",
  "openSpawnLane",
  "fenceSpawnLane",
  "releaseSpawnLane",
  "serveKernelEndpoints",
] as const;

/**
 * Owner spawn over the real page broker, a real `SharedFilesystem` and the kernel worker host
 * in this realm, with the production process owner behind an in-process Worker. Guest images
 * are fake Workers whose lanes and process clients the test drives.
 */
export async function ownerVfsFixture(options: OwnerVfsOptions = {}) {
  const cleanup: (() => unknown)[] = [];
  const images: (FakeImageWorker & { terminated: boolean })[] = [];
  class Image implements FakeImageWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    request!: RuntimeWorkerRequest;
    terminated = false;
    private readonly closeListeners = new Set<(event: Event) => void>();
    constructor() {
      images.push(this);
    }
    addEventListener(type: string, listener: (event: Event) => void) {
      if (type === "close") this.closeListeners.add(listener);
    }
    removeEventListener(type: string, listener: (event: Event) => void) {
      if (type === "close") this.closeListeners.delete(listener);
    }
    postMessage(value: RuntimeWorkerRequest) {
      this.request = value;
    }
    terminate() {
      if (this.terminated) return;
      this.terminated = true;
      for (const listener of Array.from(this.closeListeners))
        listener({ isTrusted: true } as Event);
    }
    emit(data: unknown) {
      this.onmessage?.({ data } as MessageEvent);
    }
  }
  const restoreWorker = swapGlobalWorker(Image);
  cleanup.push(() => {
    restoreWorker();
  });
  const reservations = testReservations();
  const Kernel = kernelWorkerClass();
  const host = new Kernel();
  const fs = new SharedFilesystem(
    { storage: "memory", worker: () => host as unknown as Worker },
    undefined,
    reservations,
  );
  await fs.ready();
  const owner = inProcessOwner(options.barrier ? { barrier: options.barrier } : {});
  const identities = new ProcessIdentityAllocator();
  const registry = new ExecutableRegistry();
  registry.register("guest", {
    adapter: "fixture",
    module: guestModule,
    interruptible: true,
    execution: { kind: "guest", launch: (context) => launch(context) },
  });
  registry.register("cmd", { command: { load: async () => options.command ?? (async () => 0) } });
  const diagnostics: unknown[] = [];
  const filesystem = Object.fromEntries(
    FILESYSTEM_METHODS.map((name) => [name, fs[name].bind(fs)]),
  ) as unknown as ProcessFilesystem;
  const broker: BrowserProcessBroker = new BrowserProcessBroker({
    identities,
    table: new ProcessTable(identities),
    registry,
    reservations,
    onError: (error) => diagnostics.push(error),
    processOwnerWorker: owner.source,
    filesystem,
    launch: (context) => launch(context),
    launchCommand: (context, capabilities) => runCommand(context, capabilities),
  });
  function launch(context: ProcessContext) {
    return broker.launchWorker(context, {
      worker: "http://localhost/owner-spawn-vfs-image.ts",
      request: { module: context.module, args: context.request.argv, env: context.request.env },
    });
  }
  const lanes: VfsGuestClient[] = [];
  const disposals = new Set<DescriptorTable>();
  cleanup.push(async () => {
    for (const descriptors of disposals) descriptors.dispose();
    for (const lane of lanes) lane.close();
    await broker.dispose().catch(() => {});
    await fs.dispose();
  });
  const root = createWorkerProcessTransport({ identity: identities.buffer, capacity: 64 });
  /** Each process message with the pid of the image that posted it. */
  const notices: [WorkerProcessMessage, number][] = [];
  const pipeRegistry = new PipePublicationRegistry({
    wake: workerProcessState(root).wake,
    allocate: (initial, maximum) =>
      reservations.buffer("pipe-registry", {
        kind: "growable-buffer",
        initial,
        maximum: bytes(maximum),
      }),
  });
  pipeRegistry.registerProcess(root.pid);
  root.data = { filesystem: fs.createIdentity(), pipeRegistry: pipeRegistry.handle() };
  await options.beforeStart?.(fs, host.kernel);
  await broker.adoptRuntimeRoot(root, {
    memory: [],
    ...(options.rootProgram ? { program: options.rootProgram } : {}),
  });
  const rootClient = new WorkerProcessClient({
    signalClaim: SignalClaim.MAIN,
    transport: root,
    descriptors: new DescriptorTable(),
    codec: describing(),
    postMessage: (message) => notices.push([message, root.pid]),
    registerRevocation: () => () => {},
    processOwner: broker.processOwner(root.pid),
  });
  const supervisor = await broker.ready();
  const kernel = host.kernel;
  const hooks = hookKernelRequests(kernel);
  const processTable = Reflect.get(kernel, "processTable") as FsContextTable;
  const engine = Reflect.get(kernel, "engine") as VfsEngine;
  const kernelLanes = Reflect.get(
    Reflect.get(kernel, "supervisor") as LaneSupervisor,
    "lanes",
  ) as Map<number, unknown>;

  async function flush() {
    for (const [message, sender] of notices.splice(0)) await broker.runtimeMessage(message, sender);
  }

  /** The launched image of `pid`, once the page admitted and started it. */
  async function image(pid: number): Promise<OwnerVfsImage> {
    await broker.admitted(pid);
    await supervisor.start(pid);
    await until(
      () => images.some((worker) => worker.request?.runtimeProcess?.pid === pid),
      "launch",
    );
    const worker = images.find((candidate) => candidate.request.runtimeProcess?.pid === pid)!;
    const transport = worker.request.runtimeProcess as WorkerProcessTransport;
    const identity = (transport.data as { filesystem: VfsIdentity }).filesystem;
    const connection = worker.request.filesystem as VfsConnection;
    const lane = new VfsGuestClient({
      laneId: connection.laneId,
      sab: connection.sab,
      doorbellPort: connection.port,
      ownerEpoch: connection.ownerEpoch,
      caller: connection.caller,
    });
    lanes.push(lane);
    const descriptors = new DescriptorTable();
    disposals.add(descriptors);
    const client = new WorkerProcessClient({
      transport,
      descriptors,
      codec: describing(),
      postMessage: (message) => notices.push([message, pid]),
      registerRevocation: () => () => {},
      describeSpawn: () => ({ codec: describing() }),
      ...mainImageOwner(worker.request.processOwner),
    });
    const unwound = () => worker.emit({ type: "exit", code: 137, signal: 9, sleep: "atomics" });
    return { pid, worker, transport, identity, lane, descriptors, client, unwound };
  }

  /** A guest image spawned by the root and running. */
  async function source(): Promise<OwnerVfsImage> {
    const pid = await publishHostSpawn(rootClient, root.pid, guestRequest());
    await flush();
    return image(pid);
  }

  /** Kill `parent` (a child of the root), unwind it and reap it, as the root's shell would. */
  async function retire(parent: OwnerVfsImage) {
    const exit = supervisor.waitForExit(root.pid, parent.pid);
    supervisor.kill(parent.pid, 9);
    parent.unwound();
    const result = await exit;
    await until(() => parent.worker.terminated, "image stop");
    rootClient.wait(root.pid, parent.pid);
    await flush();
    return result;
  }

  /** The kernel fd an image's own lane opened, installed in its descriptor table at `fd`. */
  async function inherit(
    parent: OwnerVfsImage,
    fd: number,
    path: string,
    kind: InheritKind = "file",
  ) {
    if (kind === "directory") {
      const handle = await parent.lane.open(path, { access: "read", directory: true });
      parent.descriptors.openAt(fd, { kind: "directory", handle }, ALL_RIGHTS, ALL_RIGHTS);
      return handle;
    }
    const append = kind === "append";
    const handle = await parent.lane.open(path, {
      access: "readwrite",
      create: true,
      append,
      mode: 0o644,
    });
    parent.descriptors.openAt(fd, { kind: "file", handle, append }, ALL_RIGHTS, ALL_RIGHTS);
    return handle;
  }

  const spawns = Reflect.get(kernel, "spawns") as SpawnHost;
  return {
    fs,
    /** Clones and exits the kernel served, by transport: the page's port or an authority lane. */
    spawnCalls: () => ({ ...spawns.calls }),
    /** Register `name` as another guest program, whose admission waits for `ready`. */
    registerGuest(name: string, ready: Promise<void>) {
      registry.register(name, {
        adapter: "fixture",
        module: async () => {
          await ready;
          return guestModule;
        },
        interruptible: true,
        execution: { kind: "guest", launch: (context) => launch(context) },
      });
    },
    /** Lanes attached to staged records, and to records the attach created. */
    spawnAttaches: () => ({ ...spawns.attaches }),
    kernel,
    engine,
    processTable,
    supervisor,
    broker,
    owner,
    root,
    rootClient,
    hooks,
    diagnostics,
    reservations,
    images,
    source,
    image,
    retire,
    inherit,
    flush,
    /** Lanes the kernel still serves. */
    kernelLanes: () => kernelLanes.size,
    /** Lanes charged to the runtime ledger by the page's filesystem. */
    charges: () =>
      reservations.snapshot().holders.filter((holder) => holder.label === "filesystem-root").length,
    alive: (contextKey: number) => processTable.getProcess(contextKey) !== undefined,
    /** Lanes the page facade still reaches, attached or staged. */
    pageLanes: () => Array.from((Reflect.get(fs, "lanes") as Map<number, unknown>).keys()),
    /** Drop the test's own references to a stopped image, so its lane can be collected. */
    forget(stopped: OwnerVfsImage) {
      stopped.lane.close();
      stopped.descriptors.dispose();
      disposals.delete(stopped.descriptors);
      lanes.splice(lanes.indexOf(stopped.lane), 1);
      images.splice(images.indexOf(stopped.worker as (typeof images)[number]), 1);
      // The in-process owner records every payload it posted; the page mutated this one.
      for (const worker of owner.workers) worker.payloads.delete(stopped.pid);
    },
    async dispose() {
      for (const step of cleanup.splice(0).reverse()) await step();
    },
  };
}

export type OwnerVfsFixture = Awaited<ReturnType<typeof ownerVfsFixture>>;

export function guestRequest(overrides: Partial<SpawnRequest> = {}): SpawnRequest {
  return Object.assign(
    { executable: "guest", argv: ["guest"], env: {}, cwd: "/", job: -1, fds: [] },
    overrides,
  );
}
