import {
  bootstrap,
  preview1Executor,
  type RuntimeWorkerMessage,
  type RuntimeWorkerRequest,
} from "../../browser/worker.js";
import { createWorkerSignalView } from "../../browser/worker/fork-controller.js";
import { createJobStopController } from "../../browser/worker/job-stop.js";
import { createGroupMember } from "../../group/member.js";
import type { MemoryGroupMemberRequest } from "../../group/protocol.js";
import { linkedWorkerHooks, type SharedLinkPlan } from "../../link/index.js";
import { controlLoad, controlStore } from "../../proc/control.js";
import { directoryState, type DirectoryHandle } from "../../proc/directory.js";
import { OwnerRequestLane } from "../../proc/owner/lane.js";
import { writeOwnerForkReserveFixed } from "../../proc/owner/request-codec.js";
import { copyForkChildSignals, createLocalSignalTransport } from "../../proc/signals.js";
import { bindWorkerTtyTransport } from "../../proc/tty/client.js";
import { ProcessError } from "../../proc/types.js";
import { createWorkerProcessTransport, workerProcessState } from "../../proc/worker-client.js";
import { createTestVfsPair } from "../vfs-test-fs.js";

export type SignalStopWorkerRequest =
  | {
      readonly mode: "tty-parked-read";
      readonly handle: DirectoryHandle;
      readonly lane: SharedArrayBuffer;
      readonly body: SharedArrayBuffer;
      readonly doorbell: SharedArrayBuffer;
      readonly ttyTable: SharedArrayBuffer;
      readonly wake: SharedArrayBuffer;
      readonly slaveId: number;
      readonly forkChild: boolean;
      readonly secondRead?: boolean;
    }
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
    };

type LaunchWorkerRequest = RuntimeWorkerRequest & {
  readonly sharedMemory?: WebAssembly.Memory;
  readonly linkPlan?: SharedLinkPlan;
};

function runTtyParkedRead(
  req: Extract<SignalStopWorkerRequest, { mode: "tty-parked-read" }>,
): void {
  const row = directoryState(req.handle);
  const parentSignals = row.signals;
  const signalView = createWorkerSignalView(parentSignals)!;
  const lane = new OwnerRequestLane({ lane: req.lane, body: req.body }, req.doorbell);
  const wake = new Int32Array(req.wake, 4, 1);
  const jobStop = createJobStopController(
    req.doorbell,
    () => true,
    () => {},
  );
  jobStop.bind(parentSignals.jobStop, parentSignals.jobStopAck, wake);

  if (req.forkChild) {
    const childSignals = createLocalSignalTransport();
    const reserveId = lane.publishFixed(writeOwnerForkReserveFixed(lane.scratch), false);
    while (lane.result(reserveId) === undefined) Atomics.wait(wake, 0, Atomics.load(wake, 0), 5);
    copyForkChildSignals(parentSignals.signalState, childSignals.signalState);
    signalView.signals = childSignals;
  }

  const clientTransport = createWorkerProcessTransport({ capacity: 4 });
  clientTransport.data = { ttyTable: { buffer: req.ttyTable } };
  const clientState = workerProcessState(clientTransport);
  controlStore(clientState.imageAdmission, 0, clientTransport.generation);
  const ttyClient = bindWorkerTtyTransport(
    clientTransport,
    {
      lane: req.lane,
      body: req.body,
      doorbell: req.doorbell,
      fault: new SharedArrayBuffer(4),
      attachments: { postMessage() {} },
    },
    () => lane,
    clientState.imageAdmission,
    wake,
    () => signalView.signals,
    () => {},
    undefined,
    () => jobStop.parkWhileStopped(),
    parentSignals,
  );

  try {
    const reply = ttyClient.read(req.slaveId, 16, false);
    postMessage({ ok: true, text: new TextDecoder().decode(reply.payload) });
  } catch (error) {
    const errno = error instanceof ProcessError ? error.errno : -1;
    let secondText: string | undefined;
    if (req.secondRead) {
      secondText = new TextDecoder().decode(ttyClient.read(req.slaveId, 16, false).payload);
    }
    postMessage({
      ok: false,
      errno,
      secondText,
      ...(errno === -1 ? { error: String(error) } : {}),
    });
  }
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
  const sharedMem = req.sharedMemory;
  const hooks = req.request.linkPlan ? linkedWorkerHooks() : undefined;
  const baseExecutor = hooks
    ? {
        ...hooks,
        setup({ fs }: { fs: { preopen: () => number; retain: () => void; release: () => void } }) {
          fs.preopen = () => 1;
          fs.retain = () => {};
          fs.release = () => {};
        },
        namespaces() {
          return {
            env: {
              check() {},
              mark(value: number) {
                if (markerCell) Atomics.store(markerCell, 0, value);
              },
            },
            test: { check() {} },
          };
        },
        run: (_ctx: unknown, exit: number | undefined) => exit ?? 0,
      }
    : {
        ...preview1Executor,
        setup({ fs }: { fs: { preopen: () => number; retain: () => void; release: () => void } }) {
          fs.preopen = () => 1;
          fs.retain = () => {};
          fs.release = () => {};
        },
        namespaces() {
          return {
            env: {
              ...(sharedMem ? { memory: sharedMem } : {}),
              ...(startCell
                ? {
                    init() {
                      Atomics.add(startCell, 0, 1);
                    },
                  }
                : {}),
              ...(markerCell
                ? {
                    mark(value: number) {
                      Atomics.store(markerCell, 0, value);
                    },
                  }
                : {}),
            },
          };
        },
      };
  try {
    await bootstrap(
      {
        ...req.request,
        filesystem: connection.client,
        controlGrant: { kind: "unbounded" },
      } as RuntimeWorkerRequest,
      baseExecutor as never,
      host,
    );
    postMessage({ event: "done", messages });
  } finally {
    connection.client.port.close();
    connection.server.port.close();
  }
}

async function runLaunchedWorker(req: LaunchWorkerRequest): Promise<void> {
  const sharedMem = req.sharedMemory;
  const executor = sharedMem
    ? {
        ...preview1Executor,
        namespaces() {
          return { env: { memory: sharedMem } };
        },
      }
    : preview1Executor;
  await bootstrap(req, executor as never);
}

onmessage = ({ data }: MessageEvent<SignalStopWorkerRequest | LaunchWorkerRequest>) => {
  if (data && typeof data === "object" && "mode" in data) {
    if (data.mode === "tty-parked-read") {
      runTtyParkedRead(data);
      return;
    }
    if (data.mode === "group-rpc-and-futex") {
      runGroupRpcAndFutex(data);
      return;
    }
    runBootstrapEntry(data).catch((error: unknown) => {
      postMessage({ event: "error", message: String(error) });
    });
    return;
  }
  void runLaunchedWorker(data);
};
