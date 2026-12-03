import type {
  ProcessFilesystem,
  StagedSuccessor,
} from "../browser/process-broker/contracts.js";
import { SpawnReceipts } from "../browser/process-broker/spawn-receipts.js";
import { wakeDirectory } from "../proc/directory.js";
import { allocateOwnerLane } from "../proc/owner/lane.js";
import {
  ProcessOwnerService,
  type OwnerPageMessage,
} from "../proc/owner/service.js";
import type {
  OwnerLaunchPayload,
  OwnerSpawnStep,
} from "../proc/owner/spawn.js";
import { PipePublicationRegistry } from "../proc/pipe/registry.js";
import type { PipePublicationRegistryHandle } from "../proc/pipes.js";
import type { WorkerProcessBroker } from "../proc/worker-broker.js";
import type {
  WorkerProcessOwner,
  WorkerProcessTransport,
} from "../proc/worker-client.js";
import type { VfsIdentity } from "../vfs/runtime-bridge.js";
import type { CallerContext } from "../vfs/types.js";

/** A fake VFS kernel behind the owner's kernel port. */
export interface OwnerHarnessKernel {
  spawnFds(
    parentPid: number,
    childPid: number,
    fds: readonly number[],
  ): Promise<number[]>;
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
}

const caller: CallerContext = { pid: 1, uid: 0, gid: 0, umask: 0o022 };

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
      (async (
        _template: VfsIdentity,
        child: { pid: number },
      ): Promise<StagedSuccessor> => ({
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
    admit: (transport, request, receipt) =>
      broker.admitSpawned(transport, request, receipt),
    executableName: (_parent, executable) => executable,
    settled: () => false,
    discard: (token) => options.discard?.(token),
    report: (error) => errors.push(error),
  });
  const page = {
    postMessage(message: OwnerPageMessage) {
      if (message.type === "fault") errors.push(new Error(message.message));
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
  const service = new ProcessOwnerService(page, options.barrier);
  if (options.kernel)
    service.handle({ type: "kernel", port: kernelPort(options.kernel, ports) });
  service.handle({
    type: "root",
    key: 1,
    directory: root.directory,
    identity: root.identity,
    pipeRegistry,
    vfsAllocator,
  });

  /** Register `transport` as a guest image; the result goes into its client's options. */
  function channel(transport: WorkerProcessTransport): WorkerProcessOwner {
    const lane = allocateOwnerLane((length) => new SharedArrayBuffer(length));
    const { port1, port2 } = new MessageChannel();
    ports.push(port1, port2);
    service.handle({
      type: "image",
      key: nextKey++,
      root: 1,
      directory: transport.directory,
      slot: transport.slot,
      pid: transport.pid,
      generation: transport.generation,
      vfsPid: nextVfsPid++,
      caller,
      ...(transport.cgroup === undefined ? {} : { cgroup: transport.cgroup }),
      ...(transport.commandTransfer
        ? { commandTransfer: transport.commandTransfer }
        : {}),
      lane,
      port: port2,
    });
    return { port: port1, lane, fault };
  }

  return {
    service,
    receipts,
    payloads,
    errors,
    fault,
    channel,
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
    /** Keep launch payloads in flight between the owner and the page until `deliver`. */
    hold() {
      holding = true;
    },
    /** Hand every held payload to the page receipt, in commit order. */
    deliver() {
      holding = false;
      for (const payload of held.splice(0)) receive(payload);
    },
    /** Close page admission, as a process-owner fault or suspension does. */
    close() {
      open = false;
    },
    /** The owner faulted: waiting guests see EIO. */
    faultOwner() {
      Atomics.store(new Int32Array(fault), 0, 1);
      wakeDirectory(root.directory);
    },
    dispose() {
      open = false;
      for (const port of ports) port.close();
    },
  };
}

export type OwnerHarness = ReturnType<typeof createOwnerHarness>;

function ensurePipeRegistry(
  root: WorkerProcessTransport,
): PipePublicationRegistryHandle {
  const data = (root.data ?? {}) as {
    pipeRegistry?: PipePublicationRegistryHandle;
  };
  if (data.pipeRegistry) return data.pipeRegistry;
  const handle = new PipePublicationRegistry().handle();
  root.data = { ...data, pipeRegistry: handle };
  return handle;
}

function kernelPort(
  kernel: OwnerHarnessKernel,
  ports: MessagePort[],
): MessagePort {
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
