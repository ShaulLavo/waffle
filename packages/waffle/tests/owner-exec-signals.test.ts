import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { BrowserProcessBroker } from "../browser/process-broker.js";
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
import { controlLoad } from "../proc/control.js";
import { readExecCompletion } from "../proc/exec.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { readOutcome } from "../proc/outcome.js";
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerRequestLane,
} from "../proc/owner/lane.js";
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
  setSignalDisposition,
  takeSignal,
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

useGlobalWorkerRestore();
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
    supervisor,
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

test("mixed SPAWN, KILL_PID, and KILL_JOB requests share one lane without attachment skew or bogus refusals", async () => {
  const root = createWorkerProcessTransport({ capacity: 16 });
  const child = reserveOwnerChild(root, { job: -1 });
  const pipeRegistry = new PipePublicationRegistry();
  pipeRegistry.registerProcess(root.pid);
  pipeRegistry.registerProcess(child.pid);
  const vfsAllocator = new SharedArrayBuffer(8);
  Atomics.store(new Int32Array(vfsAllocator), 1, 1000);

  const pageMessages: OwnerPageMessage[] = [];
  const service = new ProcessOwnerService({
    postMessage(message) {
      pageMessages.push(message);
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
  });

  const area = allocateOwnerRequestArea();
  const attachments = new MessageChannel();
  cleanup.push(() => {
    attachments.port1.close();
    attachments.port2.close();
  });
  const postedAttachments: unknown[] = [];
  attachments.port1.onmessage = (event) => postedAttachments.push(event.data);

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
  const sendFrame = async (body: Uint8Array, attachment?: Record<string, unknown>) => {
    const id = lane.publish(
      body,
      attachment
        ? (requestId) => attachments.port2.postMessage({ id: requestId, ...attachment })
        : undefined,
    );
    await until(() => lane.result(id) !== undefined, `owner completed request ${id}`);
    return { id, result: lane.result(id)! };
  };

  // 1. SPAWN (with attachment marker)
  const spawnOne = await sendFrame(
    encodeOwnerRequest({
      executable: "alpha",
      argv: ["alpha"],
      env: {},
      cwd: "/",
      job: -1,
      fds: [],
      bindings: [],
      resources: [],
      launchData: false,
    }),
    { id: 1, kind: "spawn-1" },
  );
  expect(spawnOne.result).toBeGreaterThan(0);

  // 2. KILL_PID success (no attachment, no refused)
  const killOk = await sendFrame(encodeOwnerKillPid(child.pid, Signal.SIGUSR1));
  expect(killOk.result).toBe(0);

  // 3. KILL_PID error ESRCH (no attachment, no refused)
  const killMissing = await sendFrame(encodeOwnerKillPid(99999, Signal.SIGTERM));
  expect(killMissing.result).toBe(-ProcessErrno.SRCH);

  // 4. KILL_JOB success and error ESRCH (no attachment, no refused)
  const killJobOk = await sendFrame(
    encodeOwnerKillJob(workerProcessState(child).job, Signal.SIGUSR2),
  );
  expect(killJobOk.result).toBe(0);
  const killJobMissing = await sendFrame(encodeOwnerKillJob(88888, Signal.SIGTERM));
  expect(killJobMissing.result).toBe(-ProcessErrno.SRCH);

  // 5. Second SPAWN (with attachment marker)
  const spawnTwo = await sendFrame(
    encodeOwnerRequest({
      executable: "beta",
      argv: ["beta"],
      env: {},
      cwd: "/",
      job: -1,
      fds: [],
      bindings: [],
      resources: [],
      launchData: false,
    }),
    { id: 2, kind: "spawn-2" },
  );
  expect(spawnTwo.result).toBeGreaterThan(0);

  // Only the two SPAWN requests posted attachments; none of the KILL_* requests emitted `refused`.
  await Bun.sleep(5);
  expect(postedAttachments).toHaveLength(2);
  const refusalsBeforeMalformed = pageMessages.filter((msg) => msg.type === "refused");
  expect(refusalsBeforeMalformed).toHaveLength(0);

  // 6. Malformed frame whose kind cannot be dispatched MUST emit `{ type: "refused", key, id }`.
  const malformed = await sendFrame(new Uint8Array([1]));
  expect(malformed.result).toBe(-ProcessErrno.INVAL);
  const refusals = pageMessages.filter(
    (msg): msg is Extract<OwnerPageMessage, { type: "refused" }> => msg.type === "refused",
  );
  expect(refusals).toEqual([{ type: "refused", key: 7, id: malformed.id }]);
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

test("lost acknowledgement on owner exec-commit keeps imageAdmission fenced closed and ends the process", async () => {
  const commitIntercepted = deferred<void>();
  const f = await createBrokerFixture({
    hooks: {
      onControl(message, forward) {
        if (message.type === "exec-commit") {
          // Drop the control request (simulating owner crash mid-commit with lost acknowledgement).
          commitIntercepted.resolve();
          return;
        }
        forward(message);
      },
    },
  });

  const proc = await f.spawnGuest("source");
  const state = workerProcessState(proc.transport);
  const startGen = proc.transport.generation;
  const exit = f.supervisor.waitForExit(f.root.pid, proc.pid);
  const exec = f.startExec(proc);
  await commitIntercepted.promise;

  // Fence is closed (-generation) while exec-commit is in flight.
  expect(controlLoad(state.imageAdmission)).toBe(-startGen);

  // Track whether imageAdmission is ever reopened to +startGen after the owner crashes.
  let reopened = false;
  const originalCompareExchange = Atomics.compareExchange;
  const originalStore = Atomics.store;
  const admissionBuffer = state.imageAdmission.buffer;
  const restoreAtomics = () => {
    Atomics.compareExchange = originalCompareExchange;
    Atomics.store = originalStore;
  };
  cleanup.push(restoreAtomics);
  Atomics.compareExchange = ((
    array: Int32Array,
    index: number,
    expected: number,
    value: number,
  ) => {
    if (array.buffer === admissionBuffer && value === startGen) reopened = true;
    return originalCompareExchange(array, index, expected, value);
  }) as typeof Atomics.compareExchange;
  Atomics.store = ((array: Int32Array, index: number, value: number) => {
    if (array.buffer === admissionBuffer && value === startGen) reopened = true;
    return originalStore(array, index, value);
  }) as typeof Atomics.store;

  // Fault the owner: pending commitExec rejects synchronously before teardown joins.
  f.ownerWorker.crash("owner died during exec-commit");
  await until(() => readExecCompletion(exec.completion) !== null, "lost exec-commit completion");
  const outcome = await exit;
  restoreAtomics();

  // Image fence was NEVER reopened to +startGen and the process ended cleanly with fatal SIGKILL.
  expect(reopened).toBe(false);
  expect(readExecCompletion(exec.completion)?.result).toBeLessThan(0);
  expect(outcome).toMatchObject({ kind: "signaled", code: Signal.SIGKILL });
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
          service.handle({ type: "signal-ack", id: message.ack! });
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
  const unregister = registerTerminalSignalDelivery(root.directory, (targets, signal) => {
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
