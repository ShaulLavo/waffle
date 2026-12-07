import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import { AttachmentJoins } from "../browser/process-broker/spawn-attachments.js";
import { SharedFilesystem } from "../browser/shared-fs.js";
import {
  attachTerminal,
  claimTerminalAuthority,
  createTerminalSession,
  type TerminalPolicy,
  type TerminalResult,
} from "../browser/runtime-terminals.js";
import { H, registerTerminalSignalDelivery } from "../browser/terminal/state.js";
import type { RuntimeWorkerRequest } from "../browser/worker.js";
import { DescriptorTable } from "../core/descriptors.js";
import { declareModuleMemory } from "../memory/declarations.js";
import { bytes } from "../memory/reservations.js";
import { runCommand } from "../proc/command-runner.js";
import type { HostCommand, SignalSend } from "../proc/command.js";
import { controlLoad, controlStore } from "../proc/control.js";
import { readExecCompletion } from "../proc/exec.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { claimOutcome, outcomeWord, readOutcome } from "../proc/outcome.js";
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerLaneView,
  OwnerRequestLane,
} from "../proc/owner/lane.js";
import {
  OwnerAttachmentPort,
  type AttachmentPortMessage,
  type SpawnAttachment,
} from "../proc/owner/attachment.js";
import {
  encodeOwnerKillJob,
  encodeOwnerKillPid,
  encodeOwnerRequest,
} from "../proc/owner/request-codec.js";
import {
  ProcessOwnerService,
  type OwnerControlMessage,
  type OwnerPageMessage,
} from "../proc/owner/service.js";
import type { OwnerSpawnStep } from "../proc/owner/spawn.js";
import { PipePublicationRegistry } from "../proc/pipes.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessSupervisor } from "../proc/supervisor.js";
import {
  SIGNAL_BLOCKED,
  SIGNAL_PENDING,
  SignalDisposition,
  SignalMaskHow,
  changeSignalMask,
  createSignalState,
  setSignalDisposition,
  signalPending,
  takeSignal,
  type SignalTransport,
} from "../proc/signals.js";
import { ProcessTable } from "../proc/table.js";
import {
  ProcessErrno,
  ProcessError,
  Signal,
  type ExecRequest,
  type ProcessContext,
} from "../proc/types.js";
import { WorkerProcessBroker } from "../proc/worker-broker.js";
import {
  WorkerProcessClient,
  createWorkerProcessTransport,
  ownerAttachmentPort,
  workerProcessState,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import { WorkerPipeHost } from "../proc/worker-pipes.js";
import { ROOT_CALLER } from "../vfs/types.js";
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js";
import { testReservations } from "./fixtures/shared-memory-platform.js";
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js";
import { createOwnerCommits, createOwnerHarness, reserveOwnerChild } from "./owner-harness.js";

useGlobalWorkerRestore(afterEach);
setDefaultTimeout(30_000);

const moduleBytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 4, 1, 1, 1, 1]);
const module = new WebAssembly.Module(moduleBytes);
declareModuleMemory(module, moduleBytes);

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

const signalBits = (...signals: number[]) =>
  signals.reduce((bits, signal) => bits | (1n << BigInt(signal - 1)), 0n);

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function until(check: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`hang cap: ${label}`);
    await Bun.sleep(1);
  }
}

interface OwnerProxyHooks {
  readonly onControl?: (
    message: OwnerControlMessage,
    forward: (message: OwnerControlMessage) => void,
  ) => void;
  readonly onPage?: (
    message: OwnerPageMessage,
    forward: (message: OwnerPageMessage) => void,
  ) => void;
  readonly barrier?: (step: OwnerSpawnStep) => Promise<void> | void;
}

/**
 * In-process `ProcessOwnerService` behind a `Worker`-shaped adapter so tests can intercept
 * control messages, pause `exec-commit` or `signal-pid`, and inject owner faults cleanly.
 */
class ControllableOwnerWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  readonly service: ProcessOwnerService;
  private closed = false;
  private readonly hooks: OwnerProxyHooks;

  constructor(hooks: OwnerProxyHooks = {}) {
    this.hooks = hooks;
    const page = {
      postMessage: (message: OwnerPageMessage) => {
        if (this.closed) return;
        const deliver = (out: OwnerPageMessage) => {
          if (this.closed) return;
          queueMicrotask(() => {
            if (!this.closed) this.onmessage?.({ data: out } as MessageEvent);
          });
        };
        if (this.hooks.onPage) this.hooks.onPage(message, deliver);
        else deliver(message);
      },
      reportError: (error: unknown) => {
        queueMicrotask(() => {
          if (!this.closed) this.crash(String(error));
        });
      },
    };
    this.service = new ProcessOwnerService(page, hooks.barrier);
  }

  postMessage(message: OwnerControlMessage): void {
    if (this.closed) return;
    const forward = (inbound: OwnerControlMessage) => {
      if (!this.closed) this.service.handle(inbound);
    };
    if (this.hooks.onControl) this.hooks.onControl(message, forward);
    else forward(message);
  }

  crash(message = "injected process owner fault"): void {
    if (this.closed) return;
    this.closed = true;
    this.service.stop();
    this.onerror?.({ message, preventDefault() {} } as ErrorEvent);
  }

  terminate(): void {
    this.closed = true;
    this.service.stop();
  }
}

class FakeGuestWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  request!: RuntimeWorkerRequest;
  terminated = false;
  private readonly registry: FakeGuestWorker[];

  constructor(registry: FakeGuestWorker[]) {
    this.registry = registry;
    registry.push(this);
  }

  postMessage(value: RuntimeWorkerRequest): void {
    this.request = value;
  }

  terminate(): void {
    this.terminated = true;
    const index = this.registry.indexOf(this);
    if (index >= 0) this.registry.splice(index, 1);
  }
}

interface BrokerFixtureOptions {
  readonly command?: HostCommand;
  readonly hooks?: OwnerProxyHooks;
  readonly rootWake?: () => void;
}

async function createBrokerFixture(options: BrokerFixtureOptions = {}) {
  const workers: FakeGuestWorker[] = [];
  const ownerWorker = new ControllableOwnerWorker(options.hooks);
  class BoundFakeWorker extends FakeGuestWorker {
    constructor() {
      super(workers);
    }
  }
  const restoreWorker = swapGlobalWorker(BoundFakeWorker);
  cleanup.push(restoreWorker);

  const reservations = testReservations();
  const Kernel = kernelWorkerClass();
  const fakeKernel = new Kernel();
  const fs = new SharedFilesystem(
    { storage: "memory", worker: () => fakeKernel as unknown as Worker },
    undefined,
    reservations,
    false,
  );
  await fs.ready();

  const identities = new ProcessIdentityAllocator();
  const table = new ProcessTable(identities);
  const registry = new ExecutableRegistry();
  const diagnostics: unknown[] = [];

  const broker = new BrowserProcessBroker({
    identities,
    table,
    registry,
    reservations,
    onError: (error) => diagnostics.push(error),
    processOwnerWorker: () => ownerWorker as unknown as Worker,
    filesystem: fs,
    launch: (context) => launchImage(context),
    launchCommand: (context, capabilities) => runCommand(context, capabilities),
  });

  function launchImage(context: ProcessContext) {
    return broker.launchWorker(context, {
      worker: "http://localhost/owner-exec-signals-fixture.ts",
      request: { module: context.module, args: context.request.argv, env: context.request.env },
    });
  }

  const delegatedPkg = Object.freeze({ name: "test-signal-pkg", programs: [] });

  registry.register("source", {
    adapter: "fixture",
    module,
    interruptible: true,
    execution: { kind: "guest", launch: (context) => launchImage(context) },
  });
  registry.register("successor", {
    adapter: "fixture",
    module,
    interruptible: true,
    execution: { kind: "guest", launch: (context) => launchImage(context) },
  });
  registry.register("cmd", {
    command: {
      signals: "delegated",
      owner: delegatedPkg,
      load: async () => options.command ?? (async () => 0),
    },
  });

  cleanup.push(async () => {
    try {
      await broker.dispose().catch(() => {});
      await fs.dispose();
    } finally {
      ownerWorker.terminate();
    }
  });

  const root = createWorkerProcessTransport({ identity: identities.buffer, capacity: 64 });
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
  const pipes = new WorkerPipeHost({
    transport: root,
    registry: pipeRegistry,
    notice: (handle) => ownerAttachmentPort(broker.processOwner(root.pid)).postPipe(handle),
  });
  root.data = { filesystem: fs.createIdentity(), pipeRegistry: pipes.registry.handle() };
  await broker.adoptRuntimeRoot(root, {
    memory: [],
    signalDelegation: { packages: [delegatedPkg] },
    ...(options.rootWake ? { wake: options.rootWake } : {}),
  });
  const notices: WorkerProcessMessage[] = [];
  const rootClient = new WorkerProcessClient({
    transport: root,
    descriptors: new DescriptorTable(),
    codec: pipes.codec(),
    processOwner: broker.processOwner(root.pid),
    postMessage: (message) => notices.push(message),
    registerRevocation: () => () => {},
  });

  const supervisor = await broker.ready();

  async function spawnGuest(executable = "source", job = -1) {
    const pid = await rootClient.spawnAsync(root.pid, {
      executable,
      argv: [executable],
      env: {},
      cwd: "/",
      job,
      fds: [],
    });
    await broker.admitted(pid);
    await supervisor.start(pid);
    supervisor.started(pid);
    await until(
      () => workers.some((worker) => worker.request?.runtimeProcess?.pid === pid),
      `launch ${pid}`,
    );
    const worker = workers.find((candidate) => candidate.request?.runtimeProcess?.pid === pid)!;
    return { pid, worker, transport: worker.request.runtimeProcess! };
  }

  async function spawnCommand(executable = "cmd", job = -1) {
    const pid = await rootClient.spawnAsync(root.pid, {
      executable,
      argv: [executable],
      env: {},
      cwd: "/",
      job,
      fds: [],
    });
    await broker.admitted(pid);
    await supervisor.start(pid);
    return pid;
  }

  function startExec(
    target: { readonly pid: number; readonly transport: WorkerProcessTransport },
    executable = "successor",
  ) {
    const execNotices: WorkerProcessMessage[] = [];
    const descriptors = new DescriptorTable();
    cleanup.push(() => descriptors.dispose());
    const client = new WorkerProcessClient({
      transport: target.transport,
      descriptors,
      codec: pipes.codec(),
      postMessage: (message) => execNotices.push(message),
      registerRevocation: () => () => {},
      prepareExec: () => ({ data: {} }),
    });
    const request: ExecRequest = {
      executable,
      argv: [executable],
      env: {},
      cwd: "/",
      fds: [],
    };
    const completion = client.exec(target.pid, request);
    const promise = (async () => {
      for (const message of execNotices.splice(0)) await broker.runtimeMessage(message, target.pid);
      await until(() => readExecCompletion(completion) !== null, `exec completion ${target.pid}`);
    })();
    return { completion, promise };
  }

  return {
    broker,
    fs,
    supervisor,
    identities,
    ownerWorker,
    workers,
    root,
    rootClient,
    diagnostics,
    spawnGuest,
    spawnCommand,
    startExec,
  };
}

function tinyPolicy(): TerminalPolicy {
  return {
    inputReadiness: () => ({ readable: false, nbytes: 0 }),
    tryRead: () => -6,
    transition: () => ({ kind: "ok", value: undefined }),
    tryWrite: (_target, chunks) => chunks.reduce((sum, bytes) => sum + bytes.length, 0),
    outputReadiness: () => ({ writable: true }),
  };
}

function must<T>(result: TerminalResult<T>): T {
  if (result.kind === "error") throw new Error(result.code);
  return result.value;
}

function createControlledAttachmentPort() {
  let held = false;
  const pending: AttachmentPortMessage[] = [];
  const pagePort = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    close() {
      pending.length = 0;
      this.onmessage = null;
    },
  };
  const deliver = (message: AttachmentPortMessage) => {
    pagePort.onmessage?.({ data: structuredClone(message) } as MessageEvent);
  };
  const guestPort = {
    postMessage(message: AttachmentPortMessage) {
      if (held) {
        pending.push(message);
        return;
      }
      deliver(message);
    },
  };
  return {
    pagePort: pagePort as unknown as MessagePort,
    guestPort,
    hold() {
      held = true;
    },
    flush() {
      held = false;
      for (const message of pending.splice(0)) deliver(message);
    },
  };
}

const WASI_EIO = 29;

function createPlainSignals(): SignalTransport {
  return {
    signalState: createSignalState(),
    interrupt: new Int32Array(new SharedArrayBuffer(4)),
    requestedSignal: new Int32Array(new SharedArrayBuffer(4)),
    outcome: outcomeWord(),
  };
}

function watchAdmissionReopen(buffer: ArrayBufferLike, startGen: number) {
  let reopened = false;
  const originalCompareExchange = Atomics.compareExchange;
  const originalStore = Atomics.store;
  const restore = () => {
    Atomics.compareExchange = originalCompareExchange;
    Atomics.store = originalStore;
  };
  cleanup.push(restore);
  Atomics.compareExchange = ((
    array: Int32Array,
    index: number,
    expected: number,
    value: number,
  ) => {
    if (array.buffer === buffer && value === startGen) reopened = true;
    return originalCompareExchange(array, index, expected, value);
  }) as typeof Atomics.compareExchange;
  Atomics.store = ((array: Int32Array, index: number, value: number) => {
    if (array.buffer === buffer && value === startGen) reopened = true;
    return originalStore(array, index, value);
  }) as typeof Atomics.store;
  return {
    reopened: () => reopened,
    restore,
  };
}

async function verifyMixedFrameOrder(order: "attachment-first" | "launch-first"): Promise<void> {
  const root = createWorkerProcessTransport({ capacity: 16 });
  const child = reserveOwnerChild(root, { job: -1 });
  const pipeRegistry = new PipePublicationRegistry();
  pipeRegistry.registerProcess(root.pid);
  pipeRegistry.registerProcess(child.pid);
  const vfsAllocator = new SharedArrayBuffer(8);
  Atomics.store(new Int32Array(vfsAllocator), 1, 1000);

  const area = allocateOwnerRequestArea();
  const laneView = new OwnerLaneView(area);
  const port = createControlledAttachmentPort();
  const joinErrors: unknown[] = [];
  const joins = new AttachmentJoins({
    attachPipe: () => "accepted",
    rootLive: () => true,
    forward: () => {},
    announced: () => laneView.announced(),
    attached: () => laneView.attached(),
    published: () => laneView.published(),
    settlePorts: () => {},
    report: (error) => joinErrors.push(error),
  });
  joins.open(7, root.pid, port.pagePort);
  cleanup.push(() => joins.releaseAll(new Error("test cleanup")));

  const pageMessages: OwnerPageMessage[] = [];
  const launchReceipts = new Map<number, Promise<SpawnAttachment | undefined>>();
  const handlePageMessage = (message: OwnerPageMessage) => {
    pageMessages.push(message);
    if (message.type === "launch" && message.payload.kind === "spawn") {
      const { sourceImage, id, attachment } = message.payload;
      launchReceipts.set(id, joins.payload(sourceImage, id, attachment));
      return;
    }
    if (message.type === "refused") joins.refused(message.key, message.id);
  };
  const service = new ProcessOwnerService({ postMessage: handlePageMessage });
  cleanup.push(() => service.stop());

  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
  service.handle({ type: "doorbell", doorbell });
  service.handle({
    type: "root",
    key: 1,
    directory: root.directory,
    identity: root.identity,
    pipeRegistry: pipeRegistry.handle(),
    vfsAllocator,
  });
  service.handle({
    type: "image",
    key: 7,
    root: 1,
    directory: root.directory,
    slot: root.slot,
    pid: root.pid,
    generation: root.generation,
    vfsPid: 1001,
    caller: ROOT_CALLER,
    lane: area.lane,
    body: area.body,
  });

  const lane = new OwnerRequestLane(area, doorbell);
  const attachmentPort = new OwnerAttachmentPort(port.guestPort, () => lane.announce());
  const sendFrame = async (body: Uint8Array, attachment?: SpawnAttachment) => {
    const holdAttachment = order === "launch-first" && attachment !== undefined;
    if (holdAttachment) port.hold();
    const id = lane.publish(
      body,
      attachment ? (requestId) => attachmentPort.postAttach(requestId, attachment) : undefined,
    );
    await until(() => lane.result(id) !== undefined, `${order}: owner completed request ${id}`);
    const receipt = launchReceipts.get(id);
    if (holdAttachment) {
      expect(receipt).toBeDefined();
      port.flush();
    }
    return { id, result: lane.result(id)!, receipt };
  };

  // 1. SPAWN with real launchData + plain-attached resource joined through AttachmentJoins.
  const firstAttachment: SpawnAttachment = {
    entries: [{ kind: "plain", token: { label: `res-1-${order}` } }],
    data: { tag: `spawn-1-${order}` },
  };
  const spawnOne = await sendFrame(
    encodeOwnerRequest({
      executable: "alpha",
      argv: ["alpha"],
      env: {},
      cwd: "/",
      job: -1,
      fds: [],
      bindings: [],
      resources: [{ kind: "plain-attached" }],
      launchData: true,
    }),
    firstAttachment,
  );
  expect(spawnOne.id).toBe(1);
  expect(spawnOne.result).toBeGreaterThan(0);
  expect(await spawnOne.receipt).toEqual(firstAttachment);

  // 2. Interleaved KILL_PID and KILL_JOB requests (both success and ESRCH) leave a gap in ids.
  expect((await sendFrame(encodeOwnerKillPid(child.pid, Signal.SIGUSR1))).result).toBe(0);
  expect((await sendFrame(encodeOwnerKillPid(99999, Signal.SIGTERM))).result).toBe(
    -ProcessErrno.SRCH,
  );
  expect(
    (await sendFrame(encodeOwnerKillJob(workerProcessState(child).job, Signal.SIGUSR2))).result,
  ).toBe(0);
  expect((await sendFrame(encodeOwnerKillJob(88888, Signal.SIGTERM))).result).toBe(
    -ProcessErrno.SRCH,
  );

  // 3. Second SPAWN after the signal gap uses its real lane-assigned id (6) and joins cleanly.
  const secondAttachment: SpawnAttachment = {
    entries: [{ kind: "plain", token: { label: `res-2-${order}` } }],
    data: { tag: `spawn-2-${order}` },
  };
  const spawnTwo = await sendFrame(
    encodeOwnerRequest({
      executable: "beta",
      argv: ["beta"],
      env: {},
      cwd: "/",
      job: -1,
      fds: [],
      bindings: [],
      resources: [{ kind: "plain-attached" }],
      launchData: true,
    }),
    secondAttachment,
  );
  expect(spawnTwo.id).toBe(6);
  expect(spawnTwo.result).toBeGreaterThan(0);
  expect(await spawnTwo.receipt).toEqual(secondAttachment);
  expect(pageMessages.filter((msg) => msg.type === "refused")).toHaveLength(0);

  // 4. Malformed frame emits `{ type: "refused", key, id }`, and a trailing SPAWN still joins.
  const malformed = await sendFrame(new Uint8Array([1]));
  expect(malformed.id).toBe(7);
  expect(malformed.result).toBe(-ProcessErrno.INVAL);
  const refusals = pageMessages.filter(
    (msg): msg is Extract<OwnerPageMessage, { type: "refused" }> => msg.type === "refused",
  );
  expect(refusals).toEqual([{ type: "refused", key: 7, id: malformed.id }]);

  const thirdAttachment: SpawnAttachment = {
    entries: [{ kind: "plain", token: { label: `res-3-${order}` } }],
    data: { tag: `spawn-3-${order}` },
  };
  const spawnThree = await sendFrame(
    encodeOwnerRequest({
      executable: "gamma",
      argv: ["gamma"],
      env: {},
      cwd: "/",
      job: -1,
      fds: [],
      bindings: [],
      resources: [{ kind: "plain-attached" }],
      launchData: true,
    }),
    thirdAttachment,
  );
  expect(spawnThree.id).toBe(8);
  expect(spawnThree.result).toBeGreaterThan(0);
  expect(await spawnThree.receipt).toEqual(thirdAttachment);
  expect(joinErrors).toEqual([]);
}

test("mixed SPAWN, KILL_PID, and KILL_JOB requests join real attachments across both arrival orders without bogus refusals", async () => {
  for (const order of ["attachment-first", "launch-first"] as const)
    await verifyMixedFrameOrder(order);
});

test("owner exec-commit claims pending handled SIGTERM and lowest signal SIGINT, while resetting SIGCHLD cleanly", async () => {
  const f = await createBrokerFixture();

  // Case A: handled unblocked pending SIGTERM claims fatal SIGTERM during owner exec-commit.
  const first = await f.spawnGuest("source");
  const firstSignals = workerProcessState(first.transport).signals;
  setSignalDisposition(firstSignals.signalState, Signal.SIGTERM, SignalDisposition.HANDLE);
  await f.broker.kill(first.pid, Signal.SIGTERM);
  const execA = f.startExec(first);
  await execA.promise;
  expect(readOutcome(firstSignals.outcome)).toMatchObject({
    kind: "signaled",
    code: Signal.SIGTERM,
  });
  expect(readExecCompletion(execA.completion)?.result).toBeLessThan(0);

  // Case B: both SIGINT (2) and SIGTERM (15) handled and pending -> lowest signal SIGINT (2) claims.
  const second = await f.spawnGuest("source");
  const secondSignals = workerProcessState(second.transport).signals;
  setSignalDisposition(secondSignals.signalState, Signal.SIGINT, SignalDisposition.HANDLE);
  setSignalDisposition(secondSignals.signalState, Signal.SIGTERM, SignalDisposition.HANDLE);
  await f.broker.kill(second.pid, Signal.SIGTERM);
  await f.broker.kill(second.pid, Signal.SIGINT);
  const execB = f.startExec(second);
  await execB.promise;
  expect(readOutcome(secondSignals.outcome)).toMatchObject({
    kind: "signaled",
    code: Signal.SIGINT,
  });

  // Case C: handled unblocked pending SIGCHLD (17) resets to DEFAULT without fatal claim; exec commits.
  const third = await f.spawnGuest("source");
  const thirdSignals = workerProcessState(third.transport).signals;
  setSignalDisposition(thirdSignals.signalState, 17, SignalDisposition.HANDLE);
  await f.broker.kill(third.pid, 17);
  const execC = f.startExec(third);
  await execC.promise;
  expect(readOutcome(thirdSignals.outcome)).toBeNull();
  expect(readExecCompletion(execC.completion)?.result).toBe(0);
  expect(controlLoad(thirdSignals.signalState, 17)).toBe(SignalDisposition.DEFAULT);
});

test("owner exec-commit preserves blocked pending signals across reset and claims/discards them on unblock", async () => {
  const f = await createBrokerFixture();
  const proc = await f.spawnGuest("source");
  const signals = workerProcessState(proc.transport).signals;

  // Mask SIGUSR1 (10, handled), SIGINT (2, default), and SIGCHLD (17, handled).
  setSignalDisposition(signals.signalState, 10, SignalDisposition.HANDLE, signals.interrupt);
  setSignalDisposition(signals.signalState, 17, SignalDisposition.HANDLE, signals.interrupt);
  changeSignalMask(
    signals.signalState,
    SignalMaskHow.BLOCK,
    signalBits(2, 10, 17),
    signals.interrupt,
  );

  await f.broker.kill(proc.pid, 10);
  await f.broker.kill(proc.pid, 2);
  await f.broker.kill(proc.pid, 17);

  const exec = f.startExec(proc);
  await exec.promise;
  expect(readExecCompletion(exec.completion)?.result).toBe(0);
  expect(readOutcome(signals.outcome)).toBeNull();

  // All three reset to DEFAULT while preserving SIGNAL_PENDING | SIGNAL_BLOCKED.
  const expectedCell = SignalDisposition.DEFAULT | SIGNAL_PENDING | SIGNAL_BLOCKED;
  expect(controlLoad(signals.signalState, 10)).toBe(expectedCell);
  expect(controlLoad(signals.signalState, 2)).toBe(expectedCell);
  expect(controlLoad(signals.signalState, 17)).toBe(expectedCell);

  // Unblocking SIGCHLD discards it; unblocking SIGUSR1 and SIGINT claims fatal for each.
  expect(changeSignalMask(signals.signalState, SignalMaskHow.UNBLOCK, signalBits(17)).fatal).toBe(
    0,
  );
  expect(controlLoad(signals.signalState, 17)).toBe(SignalDisposition.DEFAULT);
  expect(changeSignalMask(signals.signalState, SignalMaskHow.UNBLOCK, signalBits(10)).fatal).toBe(
    10,
  );
  expect(changeSignalMask(signals.signalState, SignalMaskHow.UNBLOCK, signalBits(2)).fatal).toBe(2);
});

test("owner exec-commit orders catchable signals cleanly before and after the reset turn", async () => {
  const commitArrived = deferred<void>();
  let releaseCommit: (() => void) | undefined;
  let holdExecCommit = true;

  const f = await createBrokerFixture({
    hooks: {
      onControl(message, forward) {
        if (message.type === "exec-commit" && holdExecCommit) {
          holdExecCommit = false;
          releaseCommit = () => forward(message);
          commitArrived.resolve();
          return;
        }
        forward(message);
      },
    },
  });

  // 1. Signal delivered BEFORE the owner's exec-commit turn: handled SIGTERM becomes fatal at commit.
  const beforeProc = await f.spawnGuest("source");
  const beforeSignals = workerProcessState(beforeProc.transport).signals;
  setSignalDisposition(beforeSignals.signalState, Signal.SIGTERM, SignalDisposition.HANDLE);
  const execBefore = f.startExec(beforeProc);
  await commitArrived.promise;
  await f.broker.kill(beforeProc.pid, Signal.SIGTERM);
  // Handled before commit: not fatal yet.
  expect(readOutcome(beforeSignals.outcome)).toBeNull();
  releaseCommit!();
  await execBefore.promise;
  expect(readOutcome(beforeSignals.outcome)).toMatchObject({
    kind: "signaled",
    code: Signal.SIGTERM,
  });

  // 2. Signal delivered AFTER the owner's exec-commit turn: disposition is DEFAULT, so SIGTERM is fatal.
  const afterProc = await f.spawnGuest("source");
  const afterSignals = workerProcessState(afterProc.transport).signals;
  setSignalDisposition(afterSignals.signalState, Signal.SIGTERM, SignalDisposition.HANDLE);
  const execAfter = f.startExec(afterProc);
  await execAfter.promise;
  expect(readExecCompletion(execAfter.completion)?.result).toBe(0);
  expect(readOutcome(afterSignals.outcome)).toBeNull();
  await f.broker.kill(afterProc.pid, Signal.SIGTERM);
  expect(readOutcome(afterSignals.outcome)).toMatchObject({
    kind: "signaled",
    code: Signal.SIGTERM,
  });

  // 3. Direct SIGKILL arriving while exec-commit is held wins the outcome before the reset runs.
  const killCommitArrived = deferred<void>();
  let releaseKillCommit: (() => void) | undefined;
  const fKill = await createBrokerFixture({
    hooks: {
      onControl(message, forward) {
        if (message.type === "exec-commit" && !releaseKillCommit) {
          releaseKillCommit = () => forward(message);
          killCommitArrived.resolve();
          return;
        }
        forward(message);
      },
    },
  });
  const raceProc = await fKill.spawnGuest("source");
  const raceSignals = workerProcessState(raceProc.transport).signals;
  setSignalDisposition(raceSignals.signalState, Signal.SIGTERM, SignalDisposition.HANDLE);
  await fKill.broker.kill(raceProc.pid, Signal.SIGTERM);
  const execRace = fKill.startExec(raceProc);
  await killCommitArrived.promise;
  await fKill.broker.kill(raceProc.pid, Signal.SIGKILL);
  releaseKillCommit!();
  await execRace.promise;
  expect(readOutcome(raceSignals.outcome)).toMatchObject({
    kind: "signaled",
    code: Signal.SIGKILL,
  });
});

test("lost acknowledgement on owner exec-commit keeps imageAdmission fenced closed before and after reset", async () => {
  // Case 1: owner faults before running exec-commit.
  const commitIntercepted = deferred<void>();
  const f1 = await createBrokerFixture({
    hooks: {
      onControl(message, forward) {
        if (message.type === "exec-commit") {
          commitIntercepted.resolve();
          return;
        }
        forward(message);
      },
    },
  });

  const proc1 = await f1.spawnGuest("source");
  const state1 = workerProcessState(proc1.transport);
  const startGen1 = proc1.transport.generation;
  const exit1 = f1.supervisor.waitForExit(f1.root.pid, proc1.pid);
  const exec1 = f1.startExec(proc1);
  await commitIntercepted.promise;

  expect(controlLoad(state1.imageAdmission)).toBe(-startGen1);
  const watch1 = watchAdmissionReopen(state1.imageAdmission.buffer, startGen1);

  f1.ownerWorker.crash("owner died before exec-commit");
  await until(() => readExecCompletion(exec1.completion) !== null, "pre-reset exec completion");
  const outcome1 = await exit1;
  watch1.restore();

  expect(watch1.reopened()).toBe(false);
  if (state1.imageAdmission.valid()) expect(controlLoad(state1.imageAdmission)).toBe(-startGen1);
  expect(readExecCompletion(exec1.completion)?.result).toBeLessThan(0);
  expect(outcome1).toMatchObject({ kind: "signaled", code: Signal.SIGKILL });

  // Case 2: owner executes the exec-commit reset and claims fatal SIGTERM, but exec-committed is
  // withheld and the owner faults while the page still awaits the acknowledgement.
  const replyWithheld = deferred<void>();
  const f2 = await createBrokerFixture({
    hooks: {
      onPage(message, forward) {
        if (message.type === "exec-committed") {
          replyWithheld.resolve();
          return;
        }
        forward(message);
      },
    },
  });

  const proc2 = await f2.spawnGuest("source");
  const state2 = workerProcessState(proc2.transport);
  const startGen2 = proc2.transport.generation;
  setSignalDisposition(state2.signals.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
  setSignalDisposition(state2.signals.signalState, Signal.SIGTERM, SignalDisposition.HANDLE);
  await f2.broker.kill(proc2.pid, Signal.SIGTERM);
  expect(readOutcome(state2.signals.outcome)).toBeNull();

  const exit2 = f2.supervisor.waitForExit(f2.root.pid, proc2.pid);
  const exec2 = f2.startExec(proc2);
  await replyWithheld.promise;

  // Owner already reset the signal cells and claimed the fatal outcome, while the fence stayed closed.
  expect(controlLoad(state2.signals.signalState, Signal.SIGUSR1)).toBe(SignalDisposition.DEFAULT);
  expect(readOutcome(state2.signals.outcome)).toMatchObject({
    kind: "signaled",
    code: Signal.SIGTERM,
  });
  expect(controlLoad(state2.imageAdmission)).toBe(-startGen2);
  const watch2 = watchAdmissionReopen(state2.imageAdmission.buffer, startGen2);

  f2.ownerWorker.crash("owner died after exec-commit reset");
  await until(() => readExecCompletion(exec2.completion) !== null, "post-reset exec completion");
  const outcome2 = await exit2;
  watch2.restore();
  if (state2.imageAdmission.valid()) expect(controlLoad(state2.imageAdmission)).toBe(-startGen2);
  await f2.broker.dispose();

  expect(watch2.reopened()).toBe(false);
  expect(readExecCompletion(exec2.completion)?.result).toBeLessThan(0);
  expect(outcome2).toMatchObject({ kind: "signaled", code: Signal.SIGTERM });
});

function createSimpleBroker(root: WorkerProcessTransport) {
  const state = workerProcessState(root);
  const registry = new ExecutableRegistry();
  registry.register("source", { module, adapter: "preview1" });
  registry.register("child", { module, adapter: "preview1" });
  const supervisor = new ProcessSupervisor({
    registry,
    launch: () => ({ terminate() {} }),
  });
  supervisor.createRoot({
    pid: state.pid,
    job: state.job,
    observation: root,
    ...state.signals,
  });
  const codec = {
    export() {
      throw new Error("unexpected export");
    },
    import() {
      throw new Error("unexpected import");
    },
    discard() {},
  };
  const broker = new WorkerProcessBroker({
    supervisor: () => Promise.resolve(supervisor),
    codec,
  });
  broker.adoptRoot(root);
  cleanup.push(() => {
    broker.dispose();
    supervisor.dispose();
  });
  return { broker, codec };
}

async function setupJobKillSource(barrier?: (step: OwnerSpawnStep) => Promise<void> | void) {
  const root = createWorkerProcessTransport({ capacity: 16 });
  const { broker, codec } = createSimpleBroker(root);
  const owner = createOwnerHarness({ broker, root, ...(barrier ? { barrier } : {}) });
  cleanup.push(() => owner.dispose());

  const descriptors = new DescriptorTable();
  const rootClient = new WorkerProcessClient({
    transport: root,
    descriptors,
    codec,
    processOwner: owner.channel(root),
    postMessage() {},
  });
  const sourcePid = await rootClient.spawnAsync(root.pid, {
    executable: "source",
    argv: ["source"],
    env: {},
    cwd: "/",
    job: -1,
    fds: [],
  });
  await owner.admitted(sourcePid);
  const sourceTransport = await owner.launched(sourcePid);
  const job = workerProcessState(sourceTransport).job;
  const sourceClient = new WorkerProcessClient({
    transport: sourceTransport,
    descriptors,
    codec,
    processOwner: owner.channel(sourceTransport),
    postMessage() {},
  });
  return { owner, rootClient, sourceClient, sourceTransport, job };
}

test("job-wide SIGKILL via process owner refuses an in-flight spawn into that job before Turn C", async () => {
  const atPrepared = deferred<void>();
  const releasePrepared = deferred<void>();
  let armBarrier = false;
  let paused = false;

  const { owner, rootClient, sourceClient, sourceTransport, job } = await setupJobKillSource(
    async (step) => {
      if (armBarrier && step === "prepared" && !paused) {
        paused = true;
        atPrepared.resolve();
        await releasePrepared.promise;
      }
    },
  );

  // Source S starts spawning child C into S's existing job J; pause between Turn P and Turn C.
  armBarrier = true;
  const pendingChild = sourceClient
    .spawnAsync(sourceTransport.pid, {
      executable: "child",
      argv: ["child"],
      env: {},
      cwd: "/",
      job,
      fds: [],
    })
    .then(
      (pid) => ({ ok: true as const, pid }),
      (error) => ({ ok: false as const, error }),
    );
  await atPrepared.promise;

  // Root sends job-wide SIGKILL through the process owner while S's spawn is paused.
  await rootClient.killJobAsync(job, Signal.SIGKILL);
  expect(readOutcome(workerProcessState(sourceTransport).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: Signal.SIGKILL,
  });

  // Resume Turn C: owner rechecks source S and refuses the spawn; no child escapes.
  releasePrepared.resolve();
  const spawnResult = await pendingChild;
  expect(spawnResult.ok).toBe(false);
  if (!spawnResult.ok) expect(spawnResult.error).toBeInstanceOf(ProcessError);
  expect(owner.payloads.size).toBe(1);
});

test("job-wide SIGKILL right after Turn C kills a published child before page launch", async () => {
  const { owner, rootClient, sourceClient, sourceTransport, job } = await setupJobKillSource();

  // Hold launch payloads so Turn C commits the child row before the page admits/launches it.
  owner.hold();
  const childPid = await sourceClient.spawnAsync(sourceTransport.pid, {
    executable: "child",
    argv: ["child"],
    env: {},
    cwd: "/",
    job,
    fds: [],
  });
  const childTransport = owner.transport(childPid);

  // Job-wide SIGKILL through the process owner selects and kills both source and unpublished child.
  await rootClient.killJobAsync(job, Signal.SIGKILL);
  expect(readOutcome(workerProcessState(sourceTransport).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: Signal.SIGKILL,
  });
  expect(readOutcome(workerProcessState(childTransport).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: Signal.SIGKILL,
  });
});

test("guest self-delivery checks exact image slot, successive signals deliver cleanly, and fatal ack waits for host revocation", async () => {
  const root = createWorkerProcessTransport({ capacity: 16 });
  const child = reserveOwnerChild(root, { job: -1 });
  const pipeRegistry = new PipePublicationRegistry();
  pipeRegistry.registerProcess(root.pid);
  pipeRegistry.registerProcess(child.pid);
  const vfsAllocator = new SharedArrayBuffer(8);
  Atomics.store(new Int32Array(vfsAllocator), 1, 1000);

  const ackGate = deferred<void>();
  let noticeAckId: number | undefined;
  let revokedBeforeReturn = false;

  const service = new ProcessOwnerService({
    postMessage(message) {
      if (message.type === "signal-notice" && message.ack !== undefined) {
        noticeAckId = message.ack;
        void ackGate.promise.then(() => {
          revokedBeforeReturn = true;
          service.handle({ type: "signal-ack", id: message.ack!, ok: true });
        });
      }
    },
  });
  cleanup.push(() => service.stop());

  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
  service.handle({ type: "doorbell", doorbell });
  service.handle({
    type: "root",
    key: 1,
    directory: root.directory,
    identity: root.identity,
    pipeRegistry: pipeRegistry.handle(),
    vfsAllocator,
    acknowledgeSignals: true,
  });

  const area = allocateOwnerRequestArea();
  const fault = new SharedArrayBuffer(4);
  const attachments = new MessageChannel();
  cleanup.push(() => {
    attachments.port1.close();
    attachments.port2.close();
  });
  service.handle({
    type: "image",
    key: 2,
    root: 1,
    directory: root.directory,
    slot: root.slot,
    pid: root.pid,
    generation: root.generation,
    vfsPid: 1001,
    caller: ROOT_CALLER,
    lane: area.lane,
    body: area.body,
  });

  const descriptors = new DescriptorTable();
  const codec = {
    export() {
      throw new Error("unexpected export");
    },
    import() {
      throw new Error("unexpected import");
    },
    discard() {},
  };
  const owner = {
    lane: area.lane,
    body: area.body,
    doorbell,
    fault,
    attachments: attachments.port2,
  };
  const rootClient = new WorkerProcessClient({
    transport: root,
    descriptors,
    codec,
    processOwner: owner,
    postMessage() {},
  });

  // Same-image self-delivery works directly even without owner round-trip.
  setSignalDisposition(
    workerProcessState(root).signals.signalState,
    Signal.SIGUSR1,
    SignalDisposition.HANDLE,
  );
  rootClient.kill(root.pid, Signal.SIGUSR1);
  expect(takeSignal(workerProcessState(root).signals.signalState)).toBe(Signal.SIGUSR1);

  // A typed-thread member has its own slot, so killing it from the leader goes through the owner
  // (never misclassified as same-image self-delivery), and two successive signals deliver cleanly.
  const threadChild = reserveOwnerChild(root, { job: 0, processKind: "thread" });
  pipeRegistry.registerProcess(threadChild.pid);
  const threadSignals = workerProcessState(threadChild).signals;
  setSignalDisposition(threadSignals.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
  await rootClient.killAsync(threadChild.pid, Signal.SIGUSR1);
  expect(takeSignal(threadSignals.signalState)).toBe(Signal.SIGUSR1);
  expect(readOutcome(threadSignals.outcome)).toBeNull();

  // Cross-image handled SIGTERM followed by direct SIGKILL (two successive signals).
  const childSignals = workerProcessState(child).signals;
  setSignalDisposition(childSignals.signalState, Signal.SIGTERM, SignalDisposition.HANDLE);
  await rootClient.killAsync(child.pid, Signal.SIGTERM);
  expect(takeSignal(childSignals.signalState)).toBe(Signal.SIGTERM);
  expect(readOutcome(childSignals.outcome)).toBeNull();

  // Fatal catchable signal (default SIGINT) waits for host signal-ack before completing the lane.
  let killReturned = false;
  const fatalPromise = rootClient.killAsync(child.pid, Signal.SIGINT).then(() => {
    killReturned = true;
  });
  await until(() => noticeAckId !== undefined, "signal-notice with ack");
  await Bun.sleep(5);
  expect(killReturned).toBe(false);
  expect(revokedBeforeReturn).toBe(false);

  ackGate.resolve();
  await fatalPromise;
  expect(revokedBeforeReturn).toBe(true);
  expect(readOutcome(childSignals.outcome)).toMatchObject({
    kind: "signaled",
    code: Signal.SIGINT,
  });
});

test("DelegatedSignals.send unwinds on owner fault before teardown joins and reports missing on target exit race", async () => {
  const signalIntercepted = deferred<void>();
  let releaseSignal: (() => void) | undefined;
  let holdNextSignalPid = false;
  let commandSignalResult: SignalSend | undefined;
  let commandTargetPid = 0;

  const command: HostCommand = async (context) => {
    commandSignalResult = await context.signals!.send(commandTargetPid, Signal.SIGTERM);
    return 0;
  };

  const f = await createBrokerFixture({
    command,
    hooks: {
      onControl(message, forward) {
        if (message.type === "signal-pid" && holdNextSignalPid) {
          holdNextSignalPid = false;
          releaseSignal = () => forward(message);
          signalIntercepted.resolve();
          return;
        }
        forward(message);
      },
    },
  });

  // Case 1: target exits/collects between page check and owner signal-pid turn -> returns "missing".
  const raceTarget = await f.spawnGuest("source");
  commandTargetPid = raceTarget.pid;
  holdNextSignalPid = true;
  const pkillOne = await f.spawnCommand("cmd");
  await signalIntercepted.promise;
  // Kill raceTarget before letting the owner run signal-pid so the target is already settled.
  await f.broker.kill(raceTarget.pid, Signal.SIGKILL);
  releaseSignal!();
  await until(() => commandSignalResult !== undefined, "race pkill finished");
  expect(commandSignalResult).toBe("missing");
  expect(pkillOne).toBeGreaterThan(0);

  // Case 2: owner faults while host command awaits DelegatedSignals.send -> rejects before teardown joins.
  const faultSignalIntercepted = deferred<void>();
  let faultCommandResult: SignalSend | undefined;
  const f2 = await createBrokerFixture({
    command: async (context) => {
      faultCommandResult = await context.signals!.send(target2Pid, Signal.SIGTERM);
      return 0;
    },
    hooks: {
      onControl(message, forward) {
        if (message.type === "signal-pid") {
          faultSignalIntercepted.resolve();
          return;
        }
        forward(message);
      },
    },
  });
  const target2 = await f2.spawnGuest("source");
  const target2Pid = target2.pid;
  await f2.spawnCommand("cmd");
  await faultSignalIntercepted.promise;

  // Fault owner and dispose broker: dispose MUST NOT deadlock waiting for the command handle.
  f2.ownerWorker.crash("owner fault during delegated signal");
  await f2.broker.dispose();
  expect(faultCommandResult).toBe("revoked");
});

test("all four terminal SIGWINCH producers route through the process owner with the terminal gate unlocked", async () => {
  const root = createWorkerProcessTransport({ capacity: 32 });
  const owner = createOwnerCommits(root);
  const deliveries: {
    readonly gate: bigint;
    readonly pids: readonly number[];
    readonly signal: number;
  }[] = [];

  const display = createTerminalSession({ controller: root, geometry: { columns: 80, rows: 24 } });
  const gateWords = new BigInt64Array(
    (display.identity as unknown as { readonly buffer: SharedArrayBuffer }).buffer,
  );
  const unregister = registerTerminalSignalDelivery(root, (targets, signal) => {
    const gate = Atomics.load(gateWords, H.gate >>> 1);
    deliveries.push({ gate, pids: targets.map((t) => t.pid), signal });
    owner.signalTargets(targets, signal);
  });
  cleanup.push(() => {
    unregister();
    owner.dispose();
  });

  const policy = tinyPolicy();
  const attachment = attachTerminal({
    context: display.inherit(),
    process: root,
    checkActive: () => {},
    policy,
  });
  const authority = must(
    claimTerminalAuthority({
      identity: display.identity,
      process: root,
      checkActive: () => {},
      policy,
    }),
  );
  cleanup.push(() => {
    attachment.dispose();
    display.close("disposed");
  });

  // Set SIGWINCH (28) to HANDLE on root and child so we observe every queued delivery via takeSignal.
  const rootSignals = workerProcessState(root).signals;
  setSignalDisposition(rootSignals.signalState, Signal.SIGWINCH, SignalDisposition.HANDLE);
  const groupA = must(authority.createGroup({ initialMode: "raw" }));
  const rootMember = must(authority.admitExisting({ group: groupA, pid: root.pid }));
  must(authority.acquire({ group: groupA, expected: null }));

  // Producer 1: display.resize
  deliveries.length = 0;
  must(display.resize({ columns: 100, rows: 30 }));
  expect(deliveries).toEqual([{ gate: 0n, pids: [root.pid], signal: Signal.SIGWINCH }]);
  expect(takeSignal(rootSignals.signalState)).toBe(Signal.SIGWINCH);

  // Producer 2: authority.bindMember into the currently selected foreground group
  const child = reserveOwnerChild(root, { job: 0 });
  const childSignals = workerProcessState(child).signals;
  setSignalDisposition(childSignals.signalState, Signal.SIGWINCH, SignalDisposition.HANDLE);
  const plan = must(authority.planMember({ group: groupA, parent: rootMember.member }));
  deliveries.length = 0;
  const leaseAfterBind = must(
    authority.bindMember({ planned: plan.member, pid: child.pid }),
  ).lease!;
  expect(deliveries).toHaveLength(1);
  expect(deliveries[0]!.gate).toBe(0n);
  expect(deliveries[0]!.signal).toBe(Signal.SIGWINCH);
  expect(deliveries[0]!.pids).toContain(child.pid);
  expect(takeSignal(childSignals.signalState)).toBe(Signal.SIGWINCH);
  expect(takeSignal(rootSignals.signalState)).toBe(Signal.SIGWINCH);

  // Producer 3: foreground selection change (authority.transfer to groupB)
  const peer = reserveOwnerChild(root, { job: 0 });
  const peerSignals = workerProcessState(peer).signals;
  setSignalDisposition(peerSignals.signalState, Signal.SIGWINCH, SignalDisposition.HANDLE);
  const groupB = must(authority.createGroup({ initialMode: "cooked" }));
  must(authority.admitExisting({ group: groupB, pid: peer.pid }));
  deliveries.length = 0;
  const leaseB = must(authority.transfer({ from: leaseAfterBind, to: groupB }));
  expect(deliveries).toEqual([{ gate: 0n, pids: [peer.pid], signal: Signal.SIGWINCH }]);
  expect(takeSignal(peerSignals.signalState)).toBe(Signal.SIGWINCH);

  // Producer 4: deferred authority.control rollback sends nothing; commit delivers with gate unlocked.
  deliveries.length = 0;
  const rolledBack = await authority.control(() => {
    must(authority.transfer({ from: leaseB, to: groupA }));
    return { kind: "error", code: "CANCELED" };
  });
  expect(rolledBack.receipt.phase).toBe("rolled-back");
  expect(deliveries).toEqual([]);
  expect(takeSignal(rootSignals.signalState)).toBe(0);

  deliveries.length = 0;
  const committed = await authority.control(() => {
    must(authority.transfer({ from: leaseB, to: groupA }));
    return { kind: "ok", value: undefined };
  });
  expect(committed.receipt.phase).toBe("committed");
  expect(deliveries).toHaveLength(1);
  expect(deliveries[0]!.gate).toBe(0n);
  expect(deliveries[0]!.signal).toBe(Signal.SIGWINCH);
  expect(deliveries[0]!.pids.toSorted()).toEqual([root.pid, child.pid].toSorted());
  expect(takeSignal(rootSignals.signalState)).toBe(Signal.SIGWINCH);
  expect(takeSignal(childSignals.signalState)).toBe(Signal.SIGWINCH);
});

test("cloned terminal identity delivers SIGWINCH through the process owner on acquire and resize", async () => {
  const f = await createBrokerFixture();
  const child = await f.spawnGuest("source");
  const childSignals = workerProcessState(child.transport).signals;
  setSignalDisposition(childSignals.signalState, Signal.SIGWINCH, SignalDisposition.HANDLE);

  const display = createTerminalSession({
    controller: f.root,
    geometry: { columns: 80, rows: 24 },
  });
  const clonedIdentity = structuredClone(display.identity);
  const originalDir = (display.identity as unknown as { readonly directory: SharedArrayBuffer })
    .directory;
  const clonedDir = (clonedIdentity as unknown as { readonly directory: SharedArrayBuffer })
    .directory;
  expect(clonedDir).not.toBe(originalDir);

  const policy = tinyPolicy();
  const authority = must(
    claimTerminalAuthority({
      identity: clonedIdentity,
      process: f.root,
      checkActive: () => {},
      policy,
    }),
  );
  cleanup.push(() => display.close("disposed"));

  const group = must(authority.createGroup({ initialMode: "raw" }));
  must(authority.admitExisting({ group, pid: child.pid }));
  must(authority.acquire({ group, expected: null }));

  await until(
    () => takeSignal(childSignals.signalState) === Signal.SIGWINCH,
    "cloned identity acquire SIGWINCH",
  );

  // Resize through a display constructed from a cloned controller transport also delivers SIGWINCH.
  must(display.resize({ columns: 100, rows: 32 }));
  await until(
    () => takeSignal(childSignals.signalState) === Signal.SIGWINCH,
    "resize SIGWINCH after cloned acquire",
  );

  const clonedRoot = structuredClone(f.root);
  expect(clonedRoot.directory).not.toBe(f.root.directory);
  const clonedDisplay = createTerminalSession({
    controller: clonedRoot,
    geometry: { columns: 80, rows: 24 },
  });
  cleanup.push(() => clonedDisplay.close("disposed"));
  const clonedAuthority = must(
    claimTerminalAuthority({
      identity: structuredClone(clonedDisplay.identity),
      process: clonedRoot,
      checkActive: () => {},
      policy,
    }),
  );
  const group2 = must(clonedAuthority.createGroup({ initialMode: "cooked" }));
  must(clonedAuthority.admitExisting({ group: group2, pid: child.pid }));
  must(clonedAuthority.acquire({ group: group2, expected: null }));
  await until(
    () => takeSignal(childSignals.signalState) === Signal.SIGWINCH,
    "cloned display controller acquire SIGWINCH",
  );
  must(clonedDisplay.resize({ columns: 120, rows: 40 }));
  await until(
    () => takeSignal(childSignals.signalState) === Signal.SIGWINCH,
    "cloned display controller resize SIGWINCH",
  );
});

test("mixed job signal delivery reaches owner-managed, plain, and reserved targets before callbacks", async () => {
  let holdSignalResult = false;
  let heldResult: (() => void) | undefined;
  const f = await createBrokerFixture({
    hooks: {
      onPage(message, forward) {
        if (holdSignalResult && message.type === "signal-result") {
          heldResult = () => forward(message);
          return;
        }
        forward(message);
      },
    },
  });
  const managed = await f.spawnGuest("source", -1);
  const managedState = workerProcessState(managed.transport);
  const job = managedState.job;

  // Add a plain (non-directory) supervisor root and an unattached explicit reservation to `job`.
  const plainPid = f.identities.pid();
  const plainSignals = createPlainSignals();
  f.supervisor.createRoot({ pid: plainPid, job, ...plainSignals });

  const reservedPid = f.identities.pid();
  const reservedSignals = createPlainSignals();
  const explicitReserved = { pid: reservedPid, signals: reservedSignals };

  setSignalDisposition(managedState.signals.signalState, Signal.SIGWINCH, SignalDisposition.HANDLE);
  setSignalDisposition(plainSignals.signalState, Signal.SIGWINCH, SignalDisposition.HANDLE);
  setSignalDisposition(reservedSignals.signalState, Signal.SIGWINCH, SignalDisposition.HANDLE);

  // 1. supervisor.killJob must deliver to BOTH the owner-managed guest and the plain record.
  f.supervisor.killJob(job, Signal.SIGWINCH);
  await until(
    () => signalPending(managedState.signals) && signalPending(plainSignals),
    "supervisor.killJob mixed handled SIGWINCH",
  );
  expect(takeSignal(managedState.signals.signalState)).toBe(Signal.SIGWINCH);
  expect(takeSignal(plainSignals.signalState)).toBe(Signal.SIGWINCH);

  // 2. broker.killJob must deliver to the managed guest, plain record, and explicit reservation.
  await f.broker.killJob(job, Signal.SIGWINCH, [explicitReserved]);
  expect(takeSignal(managedState.signals.signalState)).toBe(Signal.SIGWINCH);
  expect(takeSignal(plainSignals.signalState)).toBe(Signal.SIGWINCH);
  expect(takeSignal(reservedSignals.signalState)).toBe(Signal.SIGWINCH);

  // 3. Fatal job signal holds pump observation while owner reply is in flight, then publishes
  //    outcomes for ALL targets before any synchronous revocation or exit callback runs.
  const allTargetsPublished = () =>
    readOutcome(managedState.signals.outcome)?.kind === "signaled" &&
    readOutcome(plainSignals.outcome)?.kind === "signaled" &&
    readOutcome(reservedSignals.outcome)?.kind === "signaled";
  let revocationCalls = 0;
  let observedAllAtRevocation = false;
  f.supervisor.registerRevocation(managed.pid, () => {
    revocationCalls++;
    observedAllAtRevocation = allTargetsPublished();
  });
  let observedAllPublishedAtFirstCallback = false;
  let exitCallbacks = 0;
  const off = f.supervisor.onChildExit(() => {
    if (exitCallbacks++ > 0) return;
    observedAllPublishedAtFirstCallback = allTargetsPublished();
  });
  cleanup.push(off);

  holdSignalResult = true;
  const killPromise = f.broker.killJob(job, Signal.SIGTERM, [explicitReserved]);
  await until(() => heldResult !== undefined, "held fatal job signal-result");
  // Disjoint plain and explicit-reservation targets are already published before the owner writes
  // the managed outcome, and pumping while held still defers broker observation.
  expect(readOutcome(managedState.signals.outcome)).toMatchObject({
    kind: "signaled",
    code: Signal.SIGTERM,
  });
  expect(readOutcome(plainSignals.outcome)).toMatchObject({
    kind: "signaled",
    code: Signal.SIGTERM,
  });
  expect(readOutcome(reservedSignals.outcome)).toMatchObject({
    kind: "signaled",
    code: Signal.SIGTERM,
  });
  (Reflect.get(f.broker, "transport") as WorkerProcessBroker).pump();
  expect(revocationCalls).toBe(0);
  expect(exitCallbacks).toBe(0);

  // Even if the managed worker's normal SIGTERM exit message beats signal-result and runs its
  // synchronous page revocation hook immediately, every mixed-job target already has SIGTERM.
  managed.worker.onmessage?.({
    data: { type: "exit", code: 143, signal: Signal.SIGTERM },
  } as MessageEvent);
  expect(revocationCalls).toBe(1);
  expect(observedAllAtRevocation).toBe(true);

  holdSignalResult = false;
  heldResult!();
  await killPromise;
  expect(revocationCalls).toBe(1);
  expect(observedAllAtRevocation).toBe(true);
  expect(exitCallbacks).toBeGreaterThan(0);
  expect(observedAllPublishedAtFirstCallback).toBe(true);
  expect(readOutcome(managedState.signals.outcome)).toMatchObject({
    kind: "signaled",
    code: Signal.SIGTERM,
  });
  expect(readOutcome(plainSignals.outcome)).toMatchObject({
    kind: "signaled",
    code: Signal.SIGTERM,
  });
  expect(readOutcome(reservedSignals.outcome)).toMatchObject({
    kind: "signaled",
    code: Signal.SIGTERM,
  });
});

test("failed direct mixed-job publication releases the broker observation hold", async () => {
  const f = await createBrokerFixture();
  const managed = await f.spawnGuest("source", -1);
  const managedState = workerProcessState(managed.transport);
  const job = managedState.job;

  const plainPid = f.identities.pid();
  const plainSignals = createPlainSignals();
  f.supervisor.createRoot({ pid: plainPid, job, ...plainSignals });
  // Write an invalid SignalDisposition (3) so direct publication throws before owner dispatch.
  controlStore(plainSignals.signalState, Signal.SIGWINCH, 3);

  await expect(f.broker.killJob(job, Signal.SIGWINCH)).rejects.toThrow();

  // The observation hold must be released so a later pump observes an independently published exit.
  let revocationRan = false;
  f.supervisor.registerRevocation(managed.pid, () => {
    revocationRan = true;
  });
  claimOutcome(managedState.signals.outcome, { kind: "signaled", code: Signal.SIGINT });
  (Reflect.get(f.broker, "transport") as WorkerProcessBroker).pump();
  expect(revocationRan).toBe(true);
  await until(
    () => f.supervisor.get(managed.pid)?.result !== null,
    "managed exit observed after failed direct mixed-job publication",
  );
  expect(f.supervisor.get(managed.pid)?.result).toMatchObject({
    kind: "signaled",
    code: Signal.SIGINT,
  });
});

test("failed owner result and notice posts fault the owner and wake pending page and guest waiters", async () => {
  // 1. Direct ProcessOwnerService: failed exec-committed post does not emit a fake operation error
  //    reply, and when the fault post also throws, reportError receives the transport failure.
  const directRoot = createWorkerProcessTransport({ capacity: 16 });
  const directPipes = new PipePublicationRegistry();
  directPipes.registerProcess(directRoot.pid);
  const directVfs = new SharedArrayBuffer(8);
  const directPosted: OwnerPageMessage[] = [];
  const directReported: unknown[] = [];
  const directService = new ProcessOwnerService({
    postMessage(message) {
      directPosted.push(message);
      if (message.type === "exec-committed" || message.type === "fault")
        throw new Error(`transport failed on ${message.type}`);
    },
    reportError(error) {
      directReported.push(error);
    },
  });
  cleanup.push(() => directService.stop());
  directService.handle({
    type: "root",
    key: 1,
    directory: directRoot.directory,
    identity: directRoot.identity,
    pipeRegistry: directPipes.handle(),
    vfsAllocator: directVfs,
  });
  const directState = workerProcessState(directRoot);
  controlStore(directState.imageAdmission, 0, -directRoot.generation);
  directService.handle({
    type: "exec-commit",
    id: 1,
    root: 1,
    slot: directRoot.slot,
    pid: directRoot.pid,
    generation: directRoot.generation,
  });
  expect(directPosted.map((m) => m.type)).toEqual(["exec-committed", "fault"]);
  expect(directReported).toHaveLength(1);

  // 2. Failed signal-result + fault post against a pending page waiter (`broker.kill`).
  const f1 = await createBrokerFixture({
    hooks: {
      onPage(message, forward) {
        if (message.type === "signal-result" || message.type === "fault")
          throw new Error(`post failed: ${message.type}`);
        forward(message);
      },
    },
  });
  const proc1 = await f1.spawnGuest("source");
  await expect(f1.broker.kill(proc1.pid, Signal.SIGTERM)).rejects.toThrow(/post failed/i);
  await f1.broker.dispose();

  // 3. Failed signal-notice + fault post against a pending guest waiter (`rootClient.killAsync`).
  const f2 = await createBrokerFixture({
    hooks: {
      onPage(message, forward) {
        if (message.type === "signal-notice" || message.type === "fault")
          throw new Error(`post failed: ${message.type}`);
        forward(message);
      },
    },
  });
  const proc2 = await f2.spawnGuest("source");
  await expect(f2.rootClient.killAsync(proc2.pid, Signal.SIGINT)).rejects.toMatchObject({
    errno: WASI_EIO,
  });
  await f2.broker.dispose();
});

test("fatal guest signal isolates throwing wake callbacks and rejects ack on failed required revocation", async () => {
  // 1. A throwing optional controller.wake() callback must not skip required revocations or
  //    supervisor retirement, and must be reported while still completing the fatal guest kill.
  let wakeCalls = 0;
  const f1 = await createBrokerFixture({
    rootWake() {
      wakeCalls++;
      throw new Error("embedder wake failure");
    },
  });
  const child1 = await f1.spawnGuest("source");
  let revocationRan = false;
  f1.supervisor.registerRevocation(child1.pid, () => {
    revocationRan = true;
  });

  await f1.rootClient.killAsync(child1.pid, Signal.SIGINT);
  expect(wakeCalls).toBeGreaterThan(0);
  expect(revocationRan).toBe(true);
  expect(f1.supervisor.get(child1.pid)?.result).toMatchObject({
    kind: "signaled",
    code: Signal.SIGINT,
  });
  expect(
    f1.diagnostics.some(
      (error) => error instanceof Error && error.message.includes("embedder wake failure"),
    ),
  ).toBe(true);

  // 2. A throwing required host revocation must NOT send a success ack to the guest.
  const ackMessages: Extract<OwnerControlMessage, { type: "signal-ack" }>[] = [];
  const f2 = await createBrokerFixture({
    hooks: {
      onControl(message, forward) {
        if (message.type === "signal-ack") ackMessages.push(message);
        forward(message);
      },
    },
  });
  const child2 = await f2.spawnGuest("source");
  const originalRevoke = f2.broker.revokeRuntimeProcess.bind(f2.broker);
  let failOnce = true;
  f2.broker.revokeRuntimeProcess = (pid: number, directoryId?: string) => {
    if (pid === child2.pid && failOnce) {
      failOnce = false;
      throw new Error("required revocation failure");
    }
    return originalRevoke(pid, directoryId);
  };

  await expect(f2.rootClient.killAsync(child2.pid, Signal.SIGINT)).rejects.toMatchObject({
    errno: WASI_EIO,
  });
  expect(ackMessages).toHaveLength(1);
  expect(ackMessages[0]!.ok).toBe(false);
  expect(ackMessages[0]!.errno).toBe(WASI_EIO);
  expect(
    f2.diagnostics.some(
      (error) => error instanceof Error && error.message.includes("required revocation failure"),
    ),
  ).toBe(true);

  // 3. A synchronous throw inside the launched image's registered filesystem.revoke must still
  //    run remaining revocations on the target and return a failed signal-ack (never ok: true).
  const ackMessages3: Extract<OwnerControlMessage, { type: "signal-ack" }>[] = [];
  const f3 = await createBrokerFixture({
    hooks: {
      onControl(message, forward) {
        if (message.type === "signal-ack") ackMessages3.push(message);
        forward(message);
      },
    },
  });
  const child3 = await f3.spawnGuest("source");
  let peerRevocationRan = false;
  f3.supervisor.registerRevocation(child3.pid, () => {
    peerRevocationRan = true;
  });
  const originalFsRevoke3 = f3.fs.revoke.bind(f3.fs);
  let failFsRevoke3 = true;
  f3.fs.revoke = (identity) => {
    if (failFsRevoke3) {
      failFsRevoke3 = false;
      throw new Error("image filesystem revoke failed");
    }
    return originalFsRevoke3(identity);
  };

  await expect(f3.rootClient.killAsync(child3.pid, Signal.SIGINT)).rejects.toMatchObject({
    errno: WASI_EIO,
  });
  expect(peerRevocationRan).toBe(true);
  expect(ackMessages3).toHaveLength(1);
  expect(ackMessages3[0]!.ok).toBe(false);
  expect(ackMessages3[0]!.errno).toBe(WASI_EIO);
  expect(
    f3.diagnostics.some(
      (error) => error instanceof Error && error.message.includes("image filesystem revoke failed"),
    ),
  ).toBe(true);

  // 4. Even if the normal pump observes the fatal outcome and hits the throwing image revocation
  //    before signal-notice arrives, signal-ack still reports the revocation failure.
  const ackMessages4: Extract<OwnerControlMessage, { type: "signal-ack" }>[] = [];
  let heldNotice: (() => void) | undefined;
  const f4 = await createBrokerFixture({
    hooks: {
      onControl(message, forward) {
        if (message.type === "signal-ack") ackMessages4.push(message);
        forward(message);
      },
      onPage(message, forward) {
        if (message.type === "signal-notice" && heldNotice === undefined) {
          heldNotice = () => forward(message);
          return;
        }
        forward(message);
      },
    },
  });
  const child4 = await f4.spawnGuest("source");
  const originalFsRevoke4 = f4.fs.revoke.bind(f4.fs);
  let failFsRevoke4 = true;
  f4.fs.revoke = (identity) => {
    if (failFsRevoke4) {
      failFsRevoke4 = false;
      throw new Error("pumped image filesystem revoke failed");
    }
    return originalFsRevoke4(identity);
  };

  const pendingKill4 = f4.rootClient.killAsync(child4.pid, Signal.SIGINT);
  await until(() => heldNotice !== undefined, "held fatal signal-notice");
  (Reflect.get(f4.broker, "transport") as WorkerProcessBroker).pump();
  heldNotice!();
  await expect(pendingKill4).rejects.toMatchObject({ errno: WASI_EIO });
  expect(ackMessages4).toHaveLength(1);
  expect(ackMessages4[0]!.ok).toBe(false);
  expect(ackMessages4[0]!.errno).toBe(WASI_EIO);
  expect(
    f4.diagnostics.some(
      (error) =>
        error instanceof Error && error.message.includes("pumped image filesystem revoke failed"),
    ),
  ).toBe(true);

  // 5. A required image revocation throwing `undefined` is preserved distinctly from absence,
  //    even after the periodic pump ran first, and still produces a failed signal-ack.
  const ackMessages5: Extract<OwnerControlMessage, { type: "signal-ack" }>[] = [];
  let heldNotice5: (() => void) | undefined;
  const f5 = await createBrokerFixture({
    hooks: {
      onControl(message, forward) {
        if (message.type === "signal-ack") ackMessages5.push(message);
        forward(message);
      },
      onPage(message, forward) {
        if (message.type === "signal-notice" && heldNotice5 === undefined) {
          heldNotice5 = () => forward(message);
          return;
        }
        forward(message);
      },
    },
  });
  const child5 = await f5.spawnGuest("source");
  const originalFsRevoke5 = f5.fs.revoke.bind(f5.fs);
  let failFsRevoke5 = true;
  f5.fs.revoke = (identity) => {
    if (failFsRevoke5) {
      failFsRevoke5 = false;
      const value: unknown = undefined;
      throw value;
    }
    return originalFsRevoke5(identity);
  };

  const pendingKill5 = f5.rootClient.killAsync(child5.pid, Signal.SIGINT);
  await until(() => heldNotice5 !== undefined, "held fatal signal-notice for undefined throw");
  (Reflect.get(f5.broker, "transport") as WorkerProcessBroker).pump();
  heldNotice5!();
  await expect(pendingKill5).rejects.toMatchObject({ errno: WASI_EIO });
  expect(ackMessages5).toHaveLength(1);
  expect(ackMessages5[0]!.ok).toBe(false);
  expect(ackMessages5[0]!.errno).toBe(WASI_EIO);

  // 6. An unrelated onChildExit observer throwing after successful required revocations must NOT
  //    fail the fatal signal-ack (whether observed via pump or directly during signal-notice).
  const ackMessages6: Extract<OwnerControlMessage, { type: "signal-ack" }>[] = [];
  let heldNotice6: (() => void) | undefined;
  const f6 = await createBrokerFixture({
    hooks: {
      onControl(message, forward) {
        if (message.type === "signal-ack") ackMessages6.push(message);
        forward(message);
      },
      onPage(message, forward) {
        if (message.type === "signal-notice" && heldNotice6 === undefined) {
          heldNotice6 = () => forward(message);
          return;
        }
        forward(message);
      },
    },
  });
  const child6a = await f6.spawnGuest("source");
  const child6b = await f6.spawnGuest("source");
  const off6 = f6.supervisor.onChildExit((event) => {
    if (event.pid === child6a.pid || event.pid === child6b.pid)
      throw new Error(`observer failed for ${event.pid}`);
  });
  cleanup.push(off6);

  // 6a: pumped before signal-notice
  const pendingKill6a = f6.rootClient.killAsync(child6a.pid, Signal.SIGINT);
  await until(() => heldNotice6 !== undefined, "held fatal signal-notice for observer throw");
  (Reflect.get(f6.broker, "transport") as WorkerProcessBroker).pump();
  heldNotice6!();
  await pendingKill6a;

  // 6b: direct signal-notice without prior pump
  await f6.rootClient.killAsync(child6b.pid, Signal.SIGINT);

  expect(ackMessages6).toHaveLength(2);
  expect(ackMessages6[0]!.ok).toBe(true);
  expect(ackMessages6[1]!.ok).toBe(true);
  expect(
    f6.diagnostics.some(
      (error) =>
        error instanceof Error && error.message.includes(`observer failed for ${child6a.pid}`),
    ),
  ).toBe(true);
  expect(
    f6.diagnostics.some(
      (error) =>
        error instanceof Error && error.message.includes(`observer failed for ${child6b.pid}`),
    ),
  ).toBe(true);

  // 7. Reaping the target after pump before the held fatal signal-notice arrives still retains
  //    the tagged synchronous revocation failure until acknowledgement.
  const ackMessages7: Extract<OwnerControlMessage, { type: "signal-ack" }>[] = [];
  let heldNotice7: (() => void) | undefined;
  const f7 = await createBrokerFixture({
    hooks: {
      onControl(message, forward) {
        if (message.type === "signal-ack") ackMessages7.push(message);
        forward(message);
      },
      onPage(message, forward) {
        if (message.type === "signal-notice" && heldNotice7 === undefined) {
          heldNotice7 = () => forward(message);
          return;
        }
        forward(message);
      },
    },
  });
  const child7 = await f7.spawnGuest("source");
  f7.supervisor.registerRevocation(child7.pid, () => {
    throw new Error("reaped revocation failure");
  });

  const pendingKill7 = f7.rootClient.killAsync(child7.pid, Signal.SIGINT);
  await until(() => heldNotice7 !== undefined, "held fatal signal-notice before reap");
  (Reflect.get(f7.broker, "transport") as WorkerProcessBroker).pump();
  await until(
    () => f7.supervisor.get(child7.pid)?.result?.kind === "signaled",
    "child7 signaled result before reap",
  );
  const reaped7 = f7.supervisor.reap(f7.root.pid, child7.pid);
  expect(reaped7).toMatchObject({ kind: "signaled", code: Signal.SIGINT });
  expect(f7.supervisor.get(child7.pid)).toBeUndefined();

  heldNotice7!();
  await expect(pendingKill7).rejects.toMatchObject({ errno: WASI_EIO });
  expect(ackMessages7).toHaveLength(1);
  expect(ackMessages7[0]!.ok).toBe(false);
  expect(ackMessages7[0]!.errno).toBe(WASI_EIO);
  expect(
    f7.diagnostics.some(
      (error) => error instanceof Error && error.message.includes("reaped revocation failure"),
    ),
  ).toBe(true);
});
