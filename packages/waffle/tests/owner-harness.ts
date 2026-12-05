import type { ProcessFilesystem, StagedSuccessor } from "../browser/process-broker/contracts.js";
import { SpawnReceipts } from "../browser/process-broker/spawn-receipts.js";
import { findDirectoryJob, reserveDirectorySpawn, wakeDirectory } from "../proc/directory.js";
import { allocateOwnerLane } from "../proc/owner/lane.js";
import {
  ProcessOwnerService,
  type OwnerControlMessage,
  type OwnerPageMessage,
} from "../proc/owner/service.js";
import type { OwnerLaunchPayload, OwnerSpawnStep } from "../proc/owner/spawn.js";
import { PipePublicationRegistry } from "../proc/pipe/registry.js";
import type { PipePublicationRegistryHandle } from "../proc/pipes.js";
import type { WorkerProcessBroker } from "../proc/worker-broker.js";
import type { WorkerProcessOwner, WorkerProcessTransport } from "../proc/worker-client.js";
import type { VfsIdentity } from "../vfs/runtime-bridge.js";
import type { CallerContext } from "../vfs/types.js";
import { initializeCommandExec } from "../proc/command-transfer.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { checkedJobLifetime, ProcessError, type ProcessKind } from "../proc/types.js";
import { watchOwner, type OwnerWatch } from "./owner-watch.js";

/** A fake VFS kernel behind the owner's kernel port. */
interface OwnerHarnessKernel {
  spawnFds(parentPid: number, childPid: number, fds: readonly number[]): Promise<number[]>;
  exitProcess(pid: number): Promise<void>;
}

export interface OwnerHarnessOptions {
  readonly broker: WorkerProcessBroker;
  readonly root: WorkerProcessTransport;
  readonly kernel?: OwnerHarnessKernel;
  readonly barrier?: (step: OwnerSpawnStep) => Promise<void> | void;
  /** Page attach of a spawned child's filesystem; the default attaches at once. */
  readonly attachSpawned?: ProcessFilesystem["attachSpawned"];
  readonly exitSpawned?: (pid: number) => Promise<void>;
  readonly discard?: (token: unknown) => void;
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
}

const caller: CallerContext = { pid: 1, uid: 0, gid: 0, umask: 0o022 };
/** A hang cap on the owner thread's start, not a timing assertion: it takes milliseconds. */
const OWNER_START_CAP_MS = 60_000;

/**
 * The production process owner and page receipt, run in-process for proc-level tests. The
 * owner serves each image on its own MessagePort, so a guest client in the same thread must
 * spawn with `spawnAsync`; the page side admits through the real `WorkerProcessBroker`.
 */
export function createOwnerHarness(options: OwnerHarnessOptions) {
  const { broker, root } = options;
  const errors: unknown[] = [];
  const payloads = new Map<number, OwnerLaunchPayload>();
  const admissions = new Map<number, Promise<void>>();
  const ports: MessagePort[] = [];
  const fault = new SharedArrayBuffer(4);
  let open = true;
  let holding = false;
  const held: OwnerLaunchPayload[] = [];
  let nextKey = 2;
  let nextVfsPid = 1000;
  const pipeRegistry = ensurePipeRegistry(root);
  const vfsAllocator = new SharedArrayBuffer(8);
  Atomics.store(new Int32Array(vfsAllocator), 1, nextVfsPid);
  const filesystem = {
    attachSpawned:
      options.attachSpawned ??
      (async (_template: VfsIdentity, child: { pid: number }): Promise<StagedSuccessor> => ({
        identity: { pid: child.pid, caller } as VfsIdentity,
        kernelFds: [],
        publish() {},
        rollback: async () => {},
      })),
    exitSpawned: options.exitSpawned ?? (async () => {}),
  } as unknown as ProcessFilesystem;
  const receipts = new SpawnReceipts({
    filesystem,
    template: () => ({ pid: 1, caller }) as VfsIdentity,
    open: () => open,
    admit: (transport, request, receipt) => broker.admitSpawned(transport, request, receipt),
    executableName: (_parent, executable) => executable,
    remembers: () => false,
    registered: () => false,
    discard: (token) => options.discard?.(token),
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
      if (message.type === "image-retired") retired.push(message.key);
      if (message.type === "root-retired") retiredRoots.push(message.key);
      if (message.type !== "launch") return;
      payloads.set(message.payload.transport.pid, message.payload);
      if (holding) held.push(message.payload);
      else receive(message.payload);
    },
  };
  function receive(payload: OwnerLaunchPayload) {
    const pid = payload.transport.pid;
    receipts.receive(payload);
    admissions.set(pid, receipts.admitted(pid));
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
    : inProcessOwner(new ProcessOwnerService(page, options.barrier));
  const service = owner.service;
  const send = owner.send;
  if (options.kernel) {
    const port = kernelPort(options.kernel, ports);
    send({ type: "kernel", port }, [port]);
  }
  send({
    type: "root",
    key: 1,
    directory: root.directory,
    identity: root.identity,
    pipeRegistry,
    vfsAllocator,
  });

  /** Register `transport` as a guest image; the result goes into its client's options. */
  function openChannel(transport: WorkerProcessTransport): WorkerProcessOwner {
    const lane = allocateOwnerLane((length) => new SharedArrayBuffer(length));
    const { port1, port2 } = new MessageChannel();
    ports.push(port1, port2);
    const key = nextKey++;
    send(
      {
        type: "image",
        key,
        root: 1,
        directory: transport.directory,
        slot: transport.slot,
        pid: transport.pid,
        generation: transport.generation,
        vfsPid: nextVfsPid++,
        caller,
        ...(transport.cgroup === undefined ? {} : { cgroup: transport.cgroup }),
        ...(transport.commandTransfer ? { commandTransfer: transport.commandTransfer } : {}),
        lane,
        port: port2,
      },
      [port2],
    );
    owner.watch?.lane(lane, transport.directory, `image ${key} (pid ${transport.pid})`);
    const processOwner = { port: port1, lane, fault };
    keys.set(processOwner, key);
    return processOwner;
  }

  return {
    service,
    receipts,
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
    /** Whether the owner reported `owner`'s image dropped. */
    dropped(owner: WorkerProcessOwner): boolean {
      return retired.includes(keys.get(owner)!);
    },
    /** The child's launch transport, as the page admitted it. */
    transport(pid: number): WorkerProcessTransport {
      const payload = payloads.get(pid);
      if (!payload) throw new Error(`no launch payload for ${pid}`);
      return payload.transport;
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
      const index = held.findIndex((payload) => payload.transport.pid === pid);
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
    async ready(): Promise<(transport: WorkerProcessTransport) => WorkerProcessOwner> {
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
      owner.terminate();
      for (const port of ports) port.close();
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
    terminate() {},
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
  const handle = new PipePublicationRegistry().handle();
  root.data = { ...data, pipeRegistry: handle };
  return handle;
}

function kernelPort(kernel: OwnerHarnessKernel, ports: MessagePort[]): MessagePort {
  const { port1, port2 } = new MessageChannel();
  ports.push(port1, port2);
  port1.onmessage = (event: MessageEvent) => {
    const message = event.data as {
      id: number;
      type: string;
      parentPid: number;
      childPid: number;
      fds: number[];
      pid: number;
    };
    const call =
      message.type === "spawnFds"
        ? kernel.spawnFds(message.parentPid, message.childPid, message.fds)
        : kernel.exitProcess(message.pid);
    call.then(
      (result) => port1.postMessage({ id: message.id, ok: true, result }),
      (error: { errno?: number; message?: string }) =>
        port1.postMessage({
          id: message.id,
          ok: false,
          errno: error?.errno,
          message: String(error?.message ?? error),
        }),
    );
  };
  return port2;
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
    generation: 1,
    identity: parent.identity,
    bindings: [],
    resources: [],
    cwd: "/",
    umask: 0o022,
    ...(parent.commandTransfer ? { commandTransfer: parent.commandTransfer } : {}),
  };
  initializeCommandExec(transport);
  return transport;
}
