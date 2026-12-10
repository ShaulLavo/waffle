import type { DescriptorControl } from "../../core/filesystem.js";
import { detachKernelDescriptors } from "./kernel-less-filesystem.js";
import {
  bootstrap,
  preview1Executor,
  type RuntimeWorkerMessage,
  type RuntimeWorkerRequest,
  type WorkerExecutor,
} from "../../browser/worker.js";
import { createJobStopController } from "../../browser/worker/job-stop.js";
import { createGroupMember } from "../../group/member.js";
import type { MemoryGroupMemberRequest } from "../../group/protocol.js";
import {
  linkedWorkerHooks,
  type LinkedWorkerRequest,
  type SharedLinkPlan,
} from "../../link/index.js";
import { controlLoad, controlStore } from "../../proc/control.js";
import {
  WorkerProcessClient,
  workerProcessState,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js";
import { WorkerPipeHost, type WorkerPipeDescriptorToken } from "../../proc/worker-pipes.js";
import { createTestVfsPair } from "../vfs-test-fs.js";

export type SignalStopWorkerRequest =
  | {
      readonly mode: "group-rpc-and-futex";
      readonly request: MemoryGroupMemberRequest;
      readonly jobStop: SharedArrayBuffer;
      readonly jobStopAck: SharedArrayBuffer;
      readonly directoryWake: SharedArrayBuffer;
      readonly doorbell: SharedArrayBuffer;
      readonly step: "grow-rpc" | "futex-race" | "futex-oneshot";
      readonly addr?: number;
      readonly stopWord?: number;
    }
  | {
      readonly mode: "bootstrap-entry";
      readonly request: Omit<RuntimeWorkerRequest, "filesystem" | "controlGrant"> & {
        readonly linkPlan?: SharedLinkPlan;
      };
      readonly sharedMemory?: WebAssembly.Memory;
      readonly importedStartCell?: SharedArrayBuffer;
      readonly hostMarkerCell?: SharedArrayBuffer;
      readonly ttySlave?: { readonly slot: number; readonly generation: number };
      readonly watchJobCleanup?: boolean;
    }
  | {
      readonly mode: "imported-private-pipe-read";
      readonly transport: WorkerProcessTransport;
      readonly token: WorkerPipeDescriptorToken;
      readonly checksCell: SharedArrayBuffer;
    };

interface SharedCpuLaunchRequest extends RuntimeWorkerRequest {
  readonly sharedMemory?: WebAssembly.Memory;
}

function runGroupRpcAndFutex(
  req: Extract<SignalStopWorkerRequest, { mode: "group-rpc-and-futex" }>,
): void {
  const jobStopCell = new Int32Array(req.jobStop);
  const jobStopAckCell = new Int32Array(req.jobStopAck);
  const dirWake = new Int32Array(req.directoryWake);
  let fatalChecks = 0;
  let activeChecks = 0;
  let racedOnce = false;

  const jobStop = createJobStopController(
    req.doorbell,
    () => true,
    () => {
      fatalChecks++;
    },
  );
  jobStop.bind(jobStopCell, jobStopAckCell, dirWake);

  const member = createGroupMember(req.request, {
    checkFatal() {
      fatalChecks++;
    },
    checkActive() {
      activeChecks++;
      jobStop.parkWhileStopped();
      if (req.step === "grow-rpc" && activeChecks === 1) {
        controlStore(jobStopCell, 0, req.stopWord ?? 19 | (11 << 7));
      }
    },
    onWaitEnter() {
      if (req.step === "futex-race" && !racedOnce) {
        racedOnce = true;
        controlStore(jobStopCell, 0, req.stopWord ?? 19 | (1 << 7));
      }
      const entered = jobStop.onFutexWaitEnter();
      if (entered && req.step === "futex-oneshot") {
        postMessage({ event: "futex-entered", ack: controlLoad(jobStopAckCell, 0) });
      }
      return entered;
    },
    onWaitExit() {
      jobStop.onFutexWaitExit();
    },
  });

  try {
    if (req.step === "grow-rpc") {
      const prev = member.imports.group_grow!(1);
      postMessage({
        event: "done",
        result: prev,
        fatalChecks,
        activeChecks,
        ackAfter: controlLoad(jobStopAckCell, 0),
      });
      return;
    }
    const addr = req.addr ?? 64;
    const status = member.imports.futex_wait32!(addr, 0, -1n);
    postMessage({
      event: "done",
      result: status,
      fatalChecks,
      activeChecks,
      ackAfter: controlLoad(jobStopAckCell, 0),
    });
  } catch (error) {
    postMessage({ event: "error", message: String(error) });
  } finally {
    member.dispose();
  }
}

function stubTestFs(
  fs: {
    descriptorControl?: DescriptorControl;
    preopen: unknown;
    retain: unknown;
    release: unknown;
    resolve?: unknown;
    stat?: unknown;
    access?: unknown;
  },
  ttySlave?: { readonly slot: number; readonly generation: number },
): void {
  detachKernelDescriptors(fs);
  fs.preopen = () => 1;
  fs.retain = (handle: number) => handle;
  fs.release = () => {};
  if (!ttySlave) return;
  fs.resolve = () => ({
    parent: 1,
    name: "pts",
    node: 2,
    trailingSlash: false,
    terminalDot: false,
  });
  fs.stat = (handle: number) =>
    handle === 2
      ? {
          kind: "character-device",
          size: 0,
          mtime: 0n,
          atime: 0n,
          ctime: 0n,
          ino: 2n,
          nlink: 1,
          mode: 0o666,
          ttyDevice: { kind: "slave", slot: ttySlave.slot, generation: ttySlave.generation },
        }
      : {
          kind: "directory",
          size: 0,
          mtime: 0n,
          atime: 0n,
          ctime: 0n,
          ino: 1n,
          nlink: 2,
          mode: 0o755,
        };
  fs.access = () => ({ errno: 0 });
}

function runImportedPrivatePipeRead(
  req: Extract<SignalStopWorkerRequest, { mode: "imported-private-pipe-read" }>,
): void {
  const checks = new Int32Array(req.checksCell);
  const state = workerProcessState(req.transport);
  const host = new WorkerPipeHost({
    transport: req.transport,
    checkActive: () => {
      Atomics.add(checks, 0, 1);
    },
  });
  const imported = host.codec().import(req.token, state.pid);
  imported.retain();
  try {
    const stream = imported.resource;
    if (stream.kind !== "pipe") throw new Error("expected pipe stream");
    const out = new Uint8Array(16);
    const n = stream.read([out]);
    postMessage({
      event: "done",
      text: new TextDecoder().decode(out.subarray(0, n)),
      checks: Atomics.load(checks, 0),
    });
  } catch (error) {
    postMessage({ event: "error", message: String(error) });
  } finally {
    imported.drop();
  }
}

function buildDirectEnvNamespace(
  sharedMem: WebAssembly.Memory | undefined,
  startCell: Int32Array | undefined,
  markerCell: Int32Array | undefined,
): Record<string, WebAssembly.ImportValue> {
  const envNamespace: Record<string, WebAssembly.ImportValue> = {};
  if (sharedMem) envNamespace.memory = sharedMem;
  if (startCell) {
    envNamespace.init = () => {
      Atomics.add(startCell, 0, 1);
    };
  }
  if (markerCell) {
    envNamespace.mark = (value: number) => {
      Atomics.store(markerCell, 0, value);
    };
  }
  return envNamespace;
}

async function runDirectBootstrap(
  req: Extract<SignalStopWorkerRequest, { mode: "bootstrap-entry" }>,
  connection: ReturnType<typeof createTestVfsPair>,
  host: { crossOriginIsolated: boolean; postMessage(message: RuntimeWorkerMessage): void },
  startCell: Int32Array | undefined,
  markerCell: Int32Array | undefined,
): Promise<void> {
  const envNamespace = buildDirectEnvNamespace(req.sharedMemory, startCell, markerCell);
  const ttySlave = req.ttySlave;
  const directExecutor: WorkerExecutor<RuntimeWorkerRequest> = {
    ...preview1Executor,
    setup({ fs }) {
      stubTestFs(fs, ttySlave);
    },
    ...(Object.keys(envNamespace).length > 0 ? { namespaces: () => ({ env: envNamespace }) } : {}),
  };
  const directRequest: RuntimeWorkerRequest = {
    ...req.request,
    filesystem: connection.client,
    controlGrant: { kind: "unbounded" },
  };
  await bootstrap(directRequest, directExecutor, host);
}

async function runLinkedBootstrap(
  req: Extract<SignalStopWorkerRequest, { mode: "bootstrap-entry" }>,
  linkPlan: SharedLinkPlan,
  connection: ReturnType<typeof createTestVfsPair>,
  host: { crossOriginIsolated: boolean; postMessage(message: RuntimeWorkerMessage): void },
  markerCell: Int32Array | undefined,
): Promise<void> {
  const hooks = linkedWorkerHooks();
  const mark = (value: number) => {
    if (markerCell) Atomics.store(markerCell, 0, value);
  };
  const linkedExecutor: WorkerExecutor<LinkedWorkerRequest> = {
    ...hooks,
    setup({ fs }) {
      stubTestFs(fs);
    },
    namespaces: () => ({ env: { check() {}, mark }, test: { check() {} } }),
    run: (_ctx, exit) => exit ?? 0,
  };
  const linkedRequest: LinkedWorkerRequest = {
    ...req.request,
    linkPlan,
    filesystem: connection.client,
    controlGrant: { kind: "unbounded" },
  };
  await bootstrap(linkedRequest, linkedExecutor, host);
}

async function runBootstrapEntry(
  req: Extract<SignalStopWorkerRequest, { mode: "bootstrap-entry" }>,
): Promise<void> {
  const connection = createTestVfsPair();
  const messages: RuntimeWorkerMessage[] = [];
  const startCell = req.importedStartCell ? new Int32Array(req.importedStartCell) : undefined;
  const markerCell = req.hostMarkerCell ? new Int32Array(req.hostMarkerCell) : undefined;
  const host = {
    crossOriginIsolated: true,
    postMessage(message: RuntimeWorkerMessage) {
      messages.push(message);
    },
  };
  const origJobCleanupReady = WorkerProcessClient.prototype.jobCleanupReady;
  if (req.watchJobCleanup && markerCell) {
    WorkerProcessClient.prototype.jobCleanupReady = function (callerPid, job) {
      const ready = origJobCleanupReady.call(this, callerPid, job);
      if (!ready) Atomics.add(markerCell, 0, 1);
      return ready;
    };
  }

  try {
    if (req.request.linkPlan) {
      await runLinkedBootstrap(req, req.request.linkPlan, connection, host, markerCell);
    } else {
      await runDirectBootstrap(req, connection, host, startCell, markerCell);
    }
    postMessage({ event: "done", messages });
  } finally {
    WorkerProcessClient.prototype.jobCleanupReady = origJobCleanupReady;
    connection.client.port.close();
    connection.server.port.close();
  }
}

async function runLaunchedWorker(req: SharedCpuLaunchRequest): Promise<void> {
  const sharedMem = req.sharedMemory;
  const executor: WorkerExecutor<SharedCpuLaunchRequest> = sharedMem
    ? {
        ...preview1Executor,
        namespaces() {
          return { env: { memory: sharedMem } };
        },
      }
    : preview1Executor;
  await bootstrap(req, executor);
}

onmessage = ({ data }: MessageEvent<SignalStopWorkerRequest | SharedCpuLaunchRequest>) => {
  if (data && typeof data === "object" && "mode" in data) {
    if (data.mode === "group-rpc-and-futex") {
      runGroupRpcAndFutex(data);
      return;
    }
    if (data.mode === "imported-private-pipe-read") {
      runImportedPrivatePipeRead(data);
      return;
    }
    runBootstrapEntry(data).catch((error: unknown) => {
      postMessage({ event: "error", message: String(error) });
    });
    return;
  }
  void runLaunchedWorker(data);
};
