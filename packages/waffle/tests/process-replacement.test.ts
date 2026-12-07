import { afterEach, expect, test, spyOn } from "bun:test";
import {
  onAbandonedTest,
  realGlobalWorker,
  swapGlobalWorker,
  useGlobalWorkerRestore,
} from "./helpers/test-worker.js";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import { MemoryGroups } from "../group/state.js";
import {
  GroupOp,
  PAGE_BYTES,
  WAIT_CLOSED,
  WAIT_ADDR,
  WAIT_WIDTH,
  WAIT_EPOCH,
} from "../group/protocol.js";
import { groupLinkProgram } from "./fixtures/group-link-program.js";
import type { LinkedWorkerRequest } from "../link/index.js";
import type { RuntimeWorkerRequest } from "../browser/worker.js";
import { DescriptorTable } from "../core/descriptors.js";
import {
  connectTestVfsPair as connectFilesystemIdentity,
  createTestVfsIdentity as createFilesystemIdentity,
  TestVfs,
} from "./vfs-test-fs.js";
import {
  reapVfsIdentity,
  revokeVfsIdentity as revokeFilesystem,
  waitForVfsQuiescence,
  type VfsIdentity,
} from "../vfs/runtime-bridge.js";
import { FilesystemSection } from "../core/filesystem-section.js";
import { claimBootstrap } from "../core/control/bootstrap-claim.ts";
import { enterTerminalSection, leaveTerminalSection } from "../proc/terminal-lifetime.js";
import { controlLoad } from "../proc/control.js";
import {
  beginDirectoryAdmission,
  collectDirectoryProcess,
  confirmDirectoryProcess,
  createDirectoryLifetime,
  directoryLogicalMembers,
  directoryState,
  releaseUnarmedDirectoryActive,
  reserveDirectorySpawn,
  returnDirectoryProcess,
  stampDirectoryAdmission,
} from "../proc/directory.js";
import type { SupervisorOptions } from "../proc/supervisor.js";
import { readExecCompletion } from "../proc/exec.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import {
  captureProcessObserver,
  type ProcessObservationSource,
  type ProcessObservationTransfer,
} from "../proc/observation.js";

function observeRecord(observation: ProcessObservationSource) {
  if (observation.kind === "directory-preset") throw new Error("unexpected preset observation");
  return captureProcessObserver(observation as ProcessObservationTransfer);
}
import {
  claimOutcome,
  readOutcome,
  readOutcomeLocalSignal,
  type OutcomeWord,
} from "../proc/outcome.js";
import { ExecutableRegistry } from "../proc/registry.js";
import {
  changeSignalMask,
  isLocalSignalScopeFor,
  setSignalDisposition,
  SignalDisposition,
  SignalMaskHow,
  signalDisposition,
  requestSignal,
  terminateSignal,
} from "../proc/signals.js";
import { ProcessTable } from "../proc/table.js";
import {
  ProcessError,
  ProcessErrno,
  Signal,
  type ExecRequest,
  type ProcessContext,
  type SpawnRequest,
} from "../proc/types.js";
import {
  createWorkerProcessTransport,
  ownerAttachmentPort,
  WorkerProcessClient,
  workerProcessState,
  workerProcessDirectoryId,
  type WorkerProcessMessage,
  type WorkerProcessOwner,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import { WorkerPipeHost, type WorkerPipeBroker } from "../proc/worker-pipes.js";
import { bytes, SharedMemoryLedger } from "../memory/reservations.js";
import {
  PipePublicationRegistry,
  type PipeEndpoint,
  type PipeEndpointHandle,
} from "../proc/pipes.js";
import { collectGarbage } from "./collect-garbage.js";
import { OwnerRequestLane } from "../proc/owner/lane.js";
import { createSharedControlAllocator } from "../memory/control.js";
import { testReservations, testSharedMemory } from "./fixtures/shared-memory-platform.js";
import { attachOwner, ownerWorker, spawnableFilesystem } from "./owner-page-helpers.js";
import type { OwnerPageMessage } from "../proc/owner/service.js";
import type { OwnerLaunchPayload, OwnerSpawnLaunchPayload } from "../proc/owner/spawn.js";
import { ProcessABI, ProcessSignalExit, type OwnerSpawnTicket } from "../proc/abi.js";
import type { ProcessOwnerHost } from "../browser/process-broker/process-owner.js";

const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
const request = (overrides: Partial<ExecRequest> = {}): ExecRequest => ({
  executable: "fixture",
  argv: ["next"],
  env: { NEW: "value" },
  cwd: "/next",
  fds: [],
  ...overrides,
});
function deferred() {
  return Promise.withResolvers<void>();
}
useGlobalWorkerRestore(afterEach);

async function until(check: () => boolean): Promise<void> {
  const deadline = performance.now() + 2000;
  while (!check()) {
    if (performance.now() > deadline) throw new Error("replacement test deadline");
    await Bun.sleep(1);
  }
}
/**
 * The group's terminal seal (settleStopping). A stop closes the stopped member's own wait record
 * at once, so its cell no longer tells whether the seal ran. Test-only reflection.
 */
function sealed(
  f: { groups(): MemoryGroups },
  group: Parameters<MemoryGroups["owner"]>[0],
): boolean {
  return Reflect.get(f.groups().owner(group)!, "admission") === "sealed";
}

interface StagedFixture {
  readonly identity: ReturnType<typeof createFilesystemIdentity>;
  readonly kept: readonly number[];
  published: number;
  rolledBack: number;
}

async function fixture(
  options: {
    stop?: () => void | Promise<void>;
    /** Whether Worker `index` claims its bootstrap when it is posted; every Worker by default. */
    claims?: (index: number) => boolean;
    /** User spawn metadata an exec caller adds beside the runtime's own entries. */
    execData?: () => Record<string, unknown>;
    revoke?: (identity: Parameters<typeof revokeFilesystem>[0]) => void;
    quiesce?: (identity: Parameters<typeof revokeFilesystem>[0]) => void | Promise<void>;
    /** Runs while the page stages an exec successor; a throw refuses the staging. */
    stageSuccessor?: (successor: StagedFixture) => void | Promise<void>;
    construct?: () => void;
    launch?: (
      context: ProcessContext,
    ) =>
      | void
      | import("../proc/types.js").ProcessHandle
      | Promise<import("../proc/types.js").ProcessHandle>;
    hostOnly?: boolean;
    /** Guest pipe notices never leave the guest, as if still in flight on its port. */
    dropNotices?: boolean;
    /**
     * Whether a fake guest answers its physical stop's SIGKILL by reporting exit, as a polling
     * guest does; true by default. False leaves the broker to its bounded unwind wait.
     */
    unwinds?: boolean;
    shared?: boolean;
    typed?: boolean;
    processKind?: "process" | "thread";
    cgroup?: string;
    acquired?: (context: ProcessContext) => Promise<void>;
    wrap?: (
      handle: import("../proc/types.js").ProcessHandle,
    ) => import("../proc/types.js").ProcessHandle;
    /** The runtime's reservations, from a ledger the test inspects. */
    reservations?: ReturnType<typeof testReservations>;
    /** The root's own pipes are charged to its control grant, as a runtime root's are. */
    chargeRootPipes?: boolean;
  } = {},
) {
  const workers: FakeWorker[] = [];
  const ports: MessagePort[] = [];
  const descriptors: DescriptorTable[] = [];
  const contexts: ProcessContext[] = [];
  const diagnostics: unknown[] = [];
  const reaped: number[] = [];
  const successors: StagedFixture[] = [];
  const owners: Worker[] = [];
  class FakeWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    request!: RuntimeWorkerRequest;
    /** The outcome word the guest captured when it claimed its bootstrap, as a real guest does. */
    outcome?: OutcomeWord;
    stops = 0;
    constructor() {
      options.construct?.();
      workers.push(this);
    }
    postMessage(value: RuntimeWorkerRequest) {
      this.request = value;
      if (!(options.claims?.(workers.indexOf(this)) ?? true)) return;
      claimBootstrap(value.runtimeProcess);
      if (value.runtimeProcess)
        this.outcome = workerProcessState(value.runtimeProcess).signals.outcome;
    }
    terminate() {
      this.stops++;
      return options.stop?.();
    }
    emit(data: unknown) {
      this.onmessage?.({ data } as MessageEvent);
    }
    error() {
      this.onerror?.({ message: "retiring worker failed", preventDefault() {} } as ErrorEvent);
    }
  }
  const restoreWorker = swapGlobalWorker(FakeWorker);
  const stopHeld = () => {
    for (const owner of owners) owner.terminate();
    for (const port of ports) port.close();
    restoreWorker();
  };
  const disarm = onAbandonedTest(stopHeld);
  const release = () => {
    stopHeld();
    disarm();
  };
  const identities = new ProcessIdentityAllocator();
  const table = new ProcessTable(identities);
  const registry = new ExecutableRegistry();
  const shared = options.shared ? await groupLinkProgram() : undefined;
  registry.register("fixture", {
    adapter: "fixture",
    module: shared?.module ?? module,
    interruptible: true,
  });
  registry.register("host", {
    adapter: "host",
    module,
    execution: Object.freeze({
      kind: "host",
      launch: (context: ProcessContext) => {
        contexts.push(context);
        return options.launch?.(context) ?? { terminate() {} };
      },
    }),
  });
  const reservations = options.reservations ?? testReservations();
  const broker = new BrowserProcessBroker({
    identities,
    table,
    registry,
    reservations,
    onError: (error) => diagnostics.push(error),
    // The real owner Worker, so guest clients on this thread keep the blocking `spawn`.
    processOwnerWorker: () => {
      const owner = ownerWorker(realGlobalWorker)();
      owners.push(owner);
      return holdableOwner(owner, launches);
    },
    filesystem: spawnableFilesystem({
      connect(identity) {
        const pair = connectFilesystemIdentity(identity);
        ports.push(pair.client.port, pair.server.port);
        return pair.client;
      },
      revoke: (identity) => {
        options.revoke?.(identity);
        revokeFilesystem(identity);
      },
      reap: (identity) => {
        reaped.push(identity.owner);
        reapVfsIdentity(identity);
      },
      async quiesce(identity) {
        await options.quiesce?.(identity);
      },
      async stageSuccessor(_source, keptFds) {
        const successor: StagedFixture = {
          identity: createFilesystemIdentity(),
          kept: keptFds.slice(),
          published: 0,
          rolledBack: 0,
        };
        successors.push(successor);
        const rollback = async () => {
          successor.rolledBack++;
          revokeFilesystem(successor.identity);
        };
        try {
          await options.stageSuccessor?.(successor);
        } catch (error) {
          await rollback();
          throw error;
        }
        return {
          identity: successor.identity,
          kernelFds: Array.from(keptFds, (_fd, index) => 100 + index),
          publish: () => {
            successor.published++;
          },
          rollback,
        };
      },
    }),
    launch(context) {
      if (context.execution?.kind === "host") return context.execution.launch(context);
      contexts.push(context);
      const custom = options.launch?.(context);
      if (custom) return custom;
      if (options.hostOnly) return { terminate() {} };
      const handle = broker.launchWorker(context, {
        worker: "http://localhost/exec-fixture.ts",
        memoryGroup: shared ? "new" : undefined,
        request: {
          module: context.module,
          args: context.request.argv,
          env: context.request.env,
          ...(shared ? { linkPlan: shared.linkPlan } : {}),
        },
      });
      const accepted = options.wrap?.(handle) ?? handle;
      return options.acquired ? options.acquired(context).then(() => accepted) : accepted;
    },
  });
  if (options.unwinds ?? true) unwindOnStop(broker, workers);
  const root = createWorkerProcessTransport({ identity: identities.buffer, capacity: 32 });
  const notices: WorkerProcessMessage[] = [];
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
  // Every guest pipe host here posts its notices on its image's attachment port.
  const pipeNotice = (owner: WorkerProcessOwner | undefined) => (handle: PipeEndpointHandle) => {
    if (!owner) throw new Error("a guest pipe host needs its image's owner channel");
    if (options.dropNotices) return;
    ownerAttachmentPort(owner).postPipe(handle);
  };
  const rootHost = new WorkerPipeHost({
    transport: root,
    registry: pipeRegistry,
    notice: (handle) => pipeNotice(broker.processOwner(root.pid))(handle),
  });
  root.data = { filesystem: createFilesystemIdentity(), pipeRegistry: rootHost.registry.handle() };
  const spawned: number[] = [];
  const launches: HeldLaunches = { holding: false, held: [], posted: [] };
  /** A guest image's owner channel, as its Worker bootstrap carries it. */
  function ownerChannel(transport: WorkerProcessTransport): WorkerProcessOwner | undefined {
    const worker = workers.findLast(
      (candidate) => candidate.request.runtimeProcess?.pid === transport.pid,
    );
    return worker?.request.processOwner;
  }
  function client(transport: WorkerProcessTransport, processOwner = ownerChannel(transport)) {
    const fds = new DescriptorTable();
    descriptors.push(fds);
    const charged = options.chargeRootPipes && transport === root;
    const rootAllocator = () =>
      createSharedControlAllocator(broker.rootControlGrant(root.pid), (buffer) =>
        broker.rootControlAllocated(root.pid, buffer),
      );
    const host = new WorkerPipeHost({
      transport,
      registry: rootHost.registry,
      ...(charged ? { allocateShared: (length: number) => rootAllocator()(length) } : {}),
      // A page-held client gets its owner channel once attached.
      notice: (handle) => pipeNotice(processOwner ?? service.options.processOwner)(handle),
    });
    const service = new WorkerProcessClient({
      transport,
      descriptors: fds,
      codec: host.codec(),
      postMessage: (message) => notices.push(message),
      registerRevocation: () => () => {},
      ...(processOwner ? { processOwner } : {}),
      prepareExec() {
        // The page stages the successor's filesystem; the guest adds only its own entries.
        return {
          data: { ...options.execData?.(), pipeRegistry: host.registry.handle() },
          codec: host.codec(),
        };
      },
    });
    service.installBindings();
    // Every spawn is settled on the page before `flush` returns.
    const spawn = service.spawn.bind(service);
    service.spawn = (parentPid, spec) => {
      const child = spawn(parentPid, spec);
      spawned.push(child);
      return child;
    };
    return { service, fds, host };
  }
  async function flush(sender: number) {
    for (const message of notices.splice(0)) await broker.runtimeMessage(message, sender);
    // A held launch may still be in flight; `deliverLaunch` settles it instead.
    const settling = spawned.splice(0);
    if (launches.holding) return;
    for (const child of settling) await broker.admitted(child);
  }
  /** Keep the owner's launch payloads away from the page until `deliverLaunch`. */
  function holdLaunches() {
    launches.holding = true;
  }
  /** Hand `pid`'s held launch payload to the page, after `edit` changed it. */
  async function deliverLaunch(pid: number, edit?: (payload: OwnerSpawnLaunchPayload) => void) {
    await until(() => launches.held.some((event) => launchPid(event) === pid));
    const index = launches.held.findIndex((event) => launchPid(event) === pid);
    const [event] = launches.held.splice(index, 1);
    const payload = (event!.data as { payload: OwnerLaunchPayload }).payload;
    if (payload.kind === "spawn") edit?.(payload);
    launches.page?.(event!);
    await broker.admitted(pid);
  }
  const parent = client(root);
  await broker.adoptRuntimeRoot(root, { memory: [] });
  attachOwner(broker, parent.service);
  const supervisor = await broker.ready();
  const pid = parent.service.spawn(root.pid, {
    ...request({ cwd: "/" }),
    job: -1,
    processKind: options.processKind,
    ...(options.cgroup === undefined ? {} : { cgroup: options.cgroup }),
    ...(options.typed ? { worker: { type: "fixture" } } : {}),
  });
  await flush(root.pid);
  await supervisor.start(pid);
  supervisor.started(pid);
  let caller = client(broker.transportFor(pid)!);
  async function stage(spec = request()) {
    const completion = caller.service.exec(pid, spec);
    await flush(pid);
    await until(() => readExecCompletion(completion) !== null);
    return readExecCompletion(completion)!;
  }
  async function replace(spec = request()) {
    const previousCount = workers.length;
    const retiring = workers.find(
      (worker) => worker.request.runtimeProcess?.pid === pid && worker.stops === 0,
    )!;
    expect((await stage(spec)).result).toBe(0);
    caller.fds.dispose();
    retiring.emit({ type: "replaced" });
    await until(() => workers.length === previousCount + 1);
    await supervisor.start(pid);
    // The successor's own transport claims its bootstrap, as its guest would; a successor
    // modelled as never claiming is driven through the broker's transport instead.
    const index = workers.length - 1;
    caller = client(
      (options.claims?.(index) ?? true)
        ? workers[index]!.request.runtimeProcess!
        : broker.transportFor(pid)!,
    );
  }
  async function close() {
    try {
      for (const fds of descriptors) fds.dispose();
      await broker.dispose();
    } finally {
      release();
    }
  }
  return {
    broker,
    reservations,
    supervisor,
    table,
    registry,
    pid,
    root,
    parent,
    contexts,
    workers,
    diagnostics,
    notices,
    groups() {
      const membership: object = Reflect.get(broker, "membership");
      const groups: unknown = Reflect.get(membership, "groups");
      if (!(groups instanceof MemoryGroups)) throw new Error("expected admitted memory groups");
      return groups;
    },
    reaped,
    successors,
    client,
    get caller() {
      return caller;
    },
    stage,
    replace,
    flush,
    close,
    holdLaunches,
    deliverLaunch,
    /** Every page-to-owner message, in posting order. */
    posted: launches.posted,
  };
}

/**
 * After a physical stop, the stopped image's fake guest reports its exit from another task, as a
 * guest polling its outcome would: the SIGKILL the stop published, or the outcome already
 * selected before it. A stop that published no outcome leaves the guest running into the
 * broker's bounded wait. Test-only reflection.
 */
function unwindOnStop(
  broker: BrowserProcessBroker,
  workers: readonly {
    request?: RuntimeWorkerRequest;
    outcome?: OutcomeWord;
    stops: number;
    emit(data: unknown): void;
  }[],
): void {
  const signals: { signalStop(pid: number): void } = Reflect.get(broker, "signals");
  const signalStop = signals.signalStop.bind(signals);
  signals.signalStop = (pid) => {
    signalStop(pid);
    const guest = workers.findLast(
      (worker) => worker.request?.runtimeProcess?.pid === pid && worker.stops === 0,
    );
    if (!guest?.outcome) return;
    const outcome = publishedOutcome(guest.outcome);
    if (!outcome) return;
    const signal = outcome.kind === "signaled" ? outcome.code : undefined;
    // The report arrives from the guest's own task, never on the broker's stack.
    setTimeout(() => {
      if (guest.stops === 0) guest.emit({ type: "exit", code: outcome.status, signal });
    });
  };
}

/**
 * The outcome a started guest sees in the word it captured when it claimed its bootstrap. A guest
 * that never claimed it never started and holds no word: looking the word up instead would claim
 * the bootstrap the broker may be retiring. Null once the incarnation was collected.
 */
function publishedOutcome(word: OutcomeWord) {
  try {
    return readOutcome(word);
  } catch (error) {
    if (error instanceof ProcessError) return null;
    throw error;
  }
}

interface HeldLaunches {
  holding: boolean;
  readonly held: MessageEvent[];
  readonly posted: unknown[];
  page?: (event: MessageEvent) => void;
}

function launchPid(event: MessageEvent): number {
  const payload = (event.data as { payload: OwnerLaunchPayload }).payload;
  return payload.kind === "spawn" ? payload.transport.pid : payload.handle.pid;
}

/** The real owner Worker, whose launch payloads the test can keep in flight. */
function holdableOwner(worker: Worker, launches: HeldLaunches): Worker {
  worker.onmessage = (event: MessageEvent) => {
    const message = event.data as OwnerPageMessage;
    if (launches.holding && message.type === "launch") launches.held.push(event);
    else launches.page?.(event);
  };
  return {
    postMessage: (message: unknown, transfer: Transferable[]) => {
      launches.posted.push(message);
      worker.postMessage(message, transfer);
    },
    terminate: () => worker.terminate(),
    set onmessage(handler: ((event: MessageEvent) => void) | null) {
      launches.page = handler ?? undefined;
    },
    set onerror(handler: ((event: ErrorEvent) => void) | null) {
      worker.onerror = handler;
    },
    addEventListener() {},
    removeEventListener() {},
  } as unknown as Worker;
}

test("an unresolved real adapter defers the stopped group's seal and settles it on acquisition rejection", async () => {
  const pending = Promise.withResolvers<import("../proc/types.js").ProcessHandle>();
  const entered = deferred(),
    stopped = deferred();
  const failure = new Error("earlier acquisition rejected");
  const f = await fixture({
    shared: true,
    stop: () => stopped.promise,
    launch: (context) => {
      if (context.pid !== 2) {
        entered.resolve();
        return pending.promise;
      }
    },
  });
  let starting: Promise<void> | undefined;
  const cells = new Int32Array(f.workers[0]!.request.memoryGroup!.reply);
  const sibling = f.parent.service.spawn(f.root.pid, { ...request({ cwd: "/" }), job: -1 });
  try {
    await f.flush(f.root.pid);
    starting = f.supervisor.start(sibling).catch(() => {});
    await entered.promise;
    const group = f.broker.memoryGroupOf(f.pid)!;
    f.supervisor.kill(f.pid, 9);
    await until(() => f.workers[0]!.stops === 1);
    // The stop closes the stopped member's own wait record (no wake); the group stays open.
    expect(Atomics.load(cells, WAIT_CLOSED)).toBe(1);
    expect(sealed(f, group)).toBe(false);
    const reserved = f.groups().admit(90, workerProcessDirectoryId(f.root), group);
    reserved.abort();
    expect(sealed(f, group)).toBe(false);
    pending.reject(failure);
    await starting;
    // The retry comes from acquisition settlement, not another lease transition or a pump.
    expect(sealed(f, group)).toBe(true);
    expect(() => f.groups().owner(group)!.reserve(91)).toThrow("admission is closed");
  } finally {
    pending.resolve({ terminate() {} });
    stopped.resolve();
    await starting;
    await f.close().catch((error) => {
      expect(error).toBeInstanceOf(AggregateError);
    });
  }
});

test("a pending adapter can still join before the terminal seal, and live siblings receive no stop wake", async () => {
  const pending = Promise.withResolvers<import("../proc/types.js").ProcessHandle>();
  const entered = Promise.withResolvers<ProcessContext>(),
    stopped = deferred();
  const f = await fixture({
    shared: true,
    stop: () => stopped.promise,
    launch: (context) => {
      if (context.pid !== 2) {
        entered.resolve(context);
        return pending.promise;
      }
    },
  });
  const group = f.broker.memoryGroupOf(f.pid)!;
  const cells = new Int32Array(f.workers[0]!.request.memoryGroup!.reply);
  let starting: Promise<void> | undefined;
  try {
    const sibling = f.parent.service.spawn(f.root.pid, { ...request({ cwd: "/" }), job: -1 });
    await f.flush(f.root.pid);
    starting = f.supervisor.start(sibling);
    const context = await entered.promise;
    f.supervisor.kill(f.pid, 9);
    await until(() => f.workers[0]!.stops === 1);
    const handle = f.broker.launchWorker<LinkedWorkerRequest>(context, {
      worker: "http://localhost/later-group.ts",
      memoryGroup: group,
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        linkPlan: Reflect.get(f.workers[0]!.request, "linkPlan"),
      },
    });
    pending.resolve(handle);
    await starting;
    // Only the stopped member's own record is closed; the live sibling's stays open.
    expect(Atomics.load(cells, WAIT_CLOSED)).toBe(1);
    expect(sealed(f, group)).toBe(false);
    const next = new Int32Array(f.workers[1]!.request.memoryGroup!.reply);
    expect(Atomics.load(next, WAIT_CLOSED)).toBe(0);
    f.supervisor.kill(sibling, 9);
    // A member that never reported its start is terminated at revocation, before its stop
    // requests the seal; wait for the seal itself.
    await until(() => f.workers[1]!.stops === 1 && sealed(f, group));
    expect(f.workers[1]!.stops).toBe(1);
    expect(Atomics.load(next, WAIT_CLOSED)).toBe(1);
    const unrelated = f.groups().admit(92, workerProcessDirectoryId(f.root), "new");
    const extra = f.groups().admit(93, workerProcessDirectoryId(f.root), unrelated.group);
    extra.abort();
    unrelated.abort();
  } finally {
    pending.resolve({ terminate() {} });
    stopped.resolve();
    await starting;
    await f.close();
  }
});

for (const mode of ["loader-rejection", "cancel-before-adapter"] as const) {
  test(`${mode} settles an exact earlier acquisition without waiting for its row to be consumed`, async () => {
    const loading = Promise.withResolvers<WebAssembly.Module>();
    const entered = deferred(),
      stopping = deferred(),
      quiescent = deferred();
    const f = await fixture({ shared: true, stop: () => stopping.promise });
    f.registry.register("earlier", {
      adapter: "fixture",
      module: () => {
        entered.resolve();
        return loading.promise;
      },
    });
    const sibling = f.parent.service.spawn(f.root.pid, {
      ...request({ executable: "earlier", cwd: "/" }),
      job: -1,
    });
    const group = f.broker.memoryGroupOf(f.pid)!;
    let starting: Promise<void> | undefined;
    try {
      await f.flush(f.root.pid);
      f.supervisor.onProcessQuiescent((event) => {
        if (event.pid === sibling) quiescent.resolve();
      });
      starting = f.supervisor.start(sibling);
      await entered.promise;
      f.supervisor.kill(f.pid, 9);
      await until(() => f.workers[0]!.stops === 1);
      expect(sealed(f, group)).toBe(false);
      if (mode === "loader-rejection") loading.reject(new Error("registry load rejected"));
      else f.supervisor.kill(sibling, 9);
      await quiescent.promise;
      expect(sealed(f, group)).toBe(true);
      expect(f.table.get(sibling)).toBeDefined();
      expect(f.contexts).toHaveLength(1);
    } finally {
      loading.resolve(module);
      stopping.resolve();
      await starting;
      await f.close();
    }
  });
}

for (const mode of ["throw", "reject"] as const) {
  test(`owned child native ${mode} closes before await and preserves backing, holds and capacity debt`, async () => {
    const failure = new Error("native stop failure");
    const f = await fixture({
      shared: true,
      stop: () => {
        if (mode === "throw") throw failure;
        return Promise.reject(failure);
      },
    });
    const request = f.workers[0]!.request.memoryGroup!;
    const cells = new Int32Array(request.reply);
    const words = new Int32Array(request.memory.buffer);
    Atomics.store(cells, WAIT_ADDR, 64);
    Atomics.store(cells, WAIT_WIDTH, 4);
    Atomics.store(cells, WAIT_EPOCH, 1);
    const waiting = Atomics.waitAsync(words, 16, 0);
    const group = f.broker.memoryGroupOf(f.pid)!;
    const owner = f.groups().owner(group)!;
    const lease = f.groups().admit(90, workerProcessDirectoryId(f.root), group);
    lease.abort();
    try {
      f.supervisor.kill(f.pid, 9);
      expect(await waiting.value).toBe("ok");
      await until(() => f.broker.memoryGroups()[0]?.retained === 1);
      expect(Atomics.load(cells, WAIT_CLOSED)).toBe(1);
      expect(owner.snapshot().committedBytes).toBeGreaterThan(0);
      expect(() => owner.reserve(91)).toThrow("admission is closed");
      await expect(f.broker.dispose()).rejects.toBeInstanceOf(AggregateError);
    } finally {
      await f.close().catch(() => {});
    }
  });
}

test("an owned child fence failure retains an unattempted blocker without a cancellation wake", async () => {
  const failure = new Error("filesystem fence failed");
  const f = await fixture({
    shared: true,
    quiesce: () => {
      throw failure;
    },
  });
  const request = f.workers[0]!.request.memoryGroup!;
  const cells = new Int32Array(request.reply);
  const group = f.broker.memoryGroupOf(f.pid)!;
  const sibling = f.groups().admit(90, workerProcessDirectoryId(f.root), group);
  const launched = sibling.launch();
  try {
    const images: object = Reflect.get(f.broker, "images");
    const children: unknown = Reflect.get(images, "children");
    if (!(children instanceof Map)) throw new Error("missing child ownership map");
    const stop: unknown = Reflect.get(images, "stopPhysical");
    if (typeof stop !== "function") throw new Error("missing physical stop path");
    await expect(Reflect.apply(stop, images, [children.get(f.pid)])).rejects.toBeDefined();
    expect(f.broker.memoryGroups()[0]?.retained).toBe(1);
    sibling.stopRequested();
    expect(Atomics.load(cells, WAIT_CLOSED)).toBe(0);
    expect(f.workers[0]!.stops).toBe(0);
    expect(Atomics.load(new Int32Array(launched.request.reply), WAIT_CLOSED)).toBe(0);
  } finally {
    launched.request.port.close();
    sibling.stopped();
    await f.close().catch(() => {});
  }
});

test("two execs keep PID, parent, cgroup, waiters, observation and terminal lifetime until final exit", async () => {
  const f = await fixture({ cgroup: "tree" });
  try {
    const original = f.table.require(f.pid);
    const observer = observeRecord(original.observation);
    let waited = false;
    const waiting = f.supervisor.waitForExit(f.root.pid, f.pid).then((result) => {
      waited = true;
      return result;
    });
    await f.replace();
    await f.replace(request({ argv: ["third"], cwd: "/third" }));
    expect(f.table.require(f.pid)).toBe(original);
    expect(original.image.generation).toBe(3);
    expect(original.parentPid).toBe(f.root.pid);
    expect(original.processIdentity).toEqual({ pid: f.pid, parentPid: f.root.pid });
    expect(f.contexts.map((context) => context.processIdentity)).toEqual([
      original.processIdentity,
      original.processIdentity,
      original.processIdentity,
    ]);
    expect(f.contexts.map((context) => context.cgroup)).toEqual(["tree", "tree", "tree"]);
    expect(f.workers.map((worker) => worker.request.runtimeProcess!.cgroup)).toEqual([
      "tree",
      "tree",
      "tree",
    ]);
    expect(f.caller.service.cwd(f.pid)).toBe("/third");
    expect(f.contexts[2]!.request.argv).toEqual(["third"]);
    expect(f.contexts[2]!.request.env).toEqual({ NEW: "value" });
    expect(observer.read()).toEqual({ kind: "pending" });
    expect(
      controlLoad(workerProcessState(f.workers[2]!.request.runtimeProcess!).terminalStopped),
    ).toBe(0);
    expect(waited).toBe(false);
    expect(f.workers.map((worker) => worker.stops)).toEqual([1, 1, 0]);
    f.contexts[0]!.exit(77);
    f.contexts[0]!.fail(new Error("late old failure"));
    expect(readOutcome(original.outcome)).toBeNull();
    f.workers[2]!.emit({ type: "exit", code: 7 });
    expect(await waiting).toMatchObject({ kind: "exited", code: 7 });
    await original.stopping?.complete;
    expect(observer.read()).toEqual({ kind: "terminated" });
    expect(f.workers.map((worker) => worker.stops)).toEqual([1, 1, 1]);
    expect(f.diagnostics).toEqual([]);
  } finally {
    await f.close();
  }
});

for (const completion of ["revocation", "controller-stop", "physical-stop"] as const)
  test(`${completion} completion cannot finish a retiring image`, async () => {
    const lateStarted: boolean[] = [];
    const f = await fixture({
      stop: completion === "physical-stop" ? completeOldImage : undefined,
    });
    const oldContext = f.contexts[0]!;
    function completeOldImage() {
      lateStarted.push(oldContext.started());
      oldContext.exit(33);
    }
    const record = f.table.require(f.pid);
    const observer = observeRecord(record.observation);
    let waited = false;
    const waiting = f.supervisor.waitForExit(f.root.pid, f.pid).then((result) => {
      waited = true;
      return result;
    });
    try {
      if (completion === "revocation") oldContext.registerRevocation?.(completeOldImage);
      if (completion === "controller-stop")
        f.broker.registerController(f.pid, { stop: completeOldImage });
      expect((await f.stage()).result).toBe(0);
      f.workers[0]!.emit({ type: "replaced" });
      await until(() => record.result !== null || f.workers.length === 2);
      expect(record.result).toBeNull();
      expect(f.workers).toHaveLength(2);
      expect(lateStarted).toEqual([false]);
      expect(waited).toBe(false);
      expect(observer.read()).toEqual({ kind: "pending" });
      expect(
        controlLoad(workerProcessState(f.workers[1]!.request.runtimeProcess!).terminalStopped),
      ).toBe(0);
      f.workers[1]!.emit({ type: "exit", code: 7 });
      expect(await waiting).toMatchObject({ kind: "exited", code: 7 });
      await record.stopping?.complete;
      expect(observer.read()).toEqual({ kind: "terminated" });
      expect(f.workers.map((worker) => worker.stops)).toEqual([1, 1]);
    } finally {
      await f.close();
    }
  });

test("lookup failure discards staged aliases and keeps caller pipes usable", async () => {
  const f = await fixture();
  try {
    const [reader, writer] = f.caller.host.createPipe();
    const fd = f.caller.fds.open(writer, 0n, 0n);
    const alias = f.caller.fds.dup(fd);
    await f.flush(f.pid);
    const failed = await f.stage(
      request({
        executable: "missing",
        fds: [
          { parent: fd, child: 1 },
          { parent: alias, child: 2 },
        ],
      }),
    );
    expect(failed.result).toBe(-44);
    expect(failed.diagnostic).toContain("missing");
    expect(f.table.require(f.pid).image.generation).toBe(1);
    expect(writer.tryWrite([new TextEncoder().encode("live")])).toBe(4);
    const bytes = new Uint8Array(4);
    expect(reader.tryRead([bytes])).toBe(4);
    expect(new TextDecoder().decode(bytes)).toBe("live");
    expect(readOutcome(f.table.require(f.pid).outcome)).toBeNull();
    reader.close();
  } finally {
    await f.close();
  }
});

test("exec preserves aliases, pipe flags and EOF continuity while closing omitted pipes", async () => {
  const f = await fixture();
  try {
    const [reader, writer] = f.caller.host.createPipe();
    const [omittedReader, omittedWriter] = f.caller.host.createPipe();
    const fd = f.caller.fds.open(writer, 0n, 0n);
    const alias = f.caller.fds.dup(fd);
    f.caller.fds.open(omittedWriter, 0n, 0n);
    writer.fdflags = 4;
    await f.flush(f.pid);
    writer.tryWrite([new Uint8Array([1])]);
    await f.replace(
      request({
        fds: [
          { parent: fd, child: 7 },
          { parent: alias, child: 11 },
        ],
      }),
    );
    expect(f.caller.fds.get(7)!.description).toBe(f.caller.fds.get(11)!.description);
    const inherited = f.caller.fds.get(7)!.resource;
    expect(inherited.kind).toBe("pipe");
    if (inherited.kind !== "pipe") throw new Error("inherited pipe missing");
    expect(inherited.fdflags).toBe(4);
    expect(reader.tryRead([new Uint8Array(1)])).toBe(1);
    expect(reader.tryRead([new Uint8Array(1)])).toBe(-ProcessErrno.AGAIN);
    expect(omittedReader.tryRead([new Uint8Array(1)])).toBe(0);
    f.caller.fds.close(7);
    expect(reader.tryRead([new Uint8Array(1)])).toBe(-ProcessErrno.AGAIN);
    f.caller.fds.close(11);
    expect(reader.tryRead([new Uint8Array(1)])).toBe(0);
    reader.close();
    omittedReader.close();
  } finally {
    await f.close();
  }
});

test("an exec successor names an inherited pipe its predecessor's notice never delivered", async () => {
  // The successor is a new image with its own lane: the predecessor's notices never count for
  // it. Its pipes reach the owner's directory through the page's exec import instead, on the
  // same page-to-owner port and before the successor image is registered.
  const f = await fixture({ dropNotices: true });
  try {
    const [reader, writer] = f.caller.host.createPipe();
    const fd = f.caller.fds.open(writer, 0n, 0n);
    await f.flush(f.pid);
    await f.replace(request({ fds: [{ parent: fd, child: 7 }] }));
    const id = writer.handle().id;
    const posted = f.posted as { type?: string; key?: number; pipe?: { id?: string } }[];
    const registered = posted.findIndex((m) => m.type === "pipe-register" && m.pipe?.id === id);
    const successor = posted.findLastIndex((m) => m.type === "image");
    expect(registered).toBeGreaterThanOrEqual(0);
    expect(registered).toBeLessThan(successor);
    const child = f.caller.service.spawn(f.pid, {
      ...request({ fds: [{ parent: 7, child: 1 }] }),
      job: -1,
    });
    expect(child).toBeGreaterThan(0);
    await f.flush(f.pid);
    f.caller.fds.close(7);
    writer.close();
    reader.close();
  } finally {
    await f.close();
  }
});

for (const failure of ["refused", "killed", "lookup"] as const)
  test(`a ${failure} successor staging rolls back only its own holds before the commit`, async () => {
    const waiting = deferred();
    const staging = deferred();
    const f = await fixture({
      async stageSuccessor() {
        staging.resolve();
        if (failure === "refused") throw new ProcessError(ProcessErrno.NOMEM, "no lane");
        if (failure === "killed") await waiting.promise;
      },
    });
    const record = f.table.require(f.pid);
    try {
      const retained = spyOn(Reflect.get(f.broker, "pipes") as WorkerPipeBroker, "retainSuccessor");
      const [reader, writer] = f.caller.host.createPipe();
      const fd = f.caller.fds.open(writer, 0n, 0n);
      await f.flush(f.pid);
      const completion = f.caller.service.exec(
        f.pid,
        request({
          executable: failure === "lookup" ? "missing" : "fixture",
          fds: [{ parent: fd, child: 1 }],
        }),
      );
      // The page's admission of the exec waits on the staging, so the flush settles after it.
      const flushing = f.flush(f.pid);
      await staging.promise;
      if (failure === "killed") {
        f.supervisor.kill(f.pid, 9);
        waiting.resolve();
      }
      await flushing;
      await until(() => readExecCompletion(completion) !== null);
      // ENOENT (44) for the unregistered target.
      const errno = { refused: ProcessErrno.NOMEM, killed: ProcessErrno.SRCH, lookup: 44 };
      expect(readExecCompletion(completion)!.result).toBe(-errno[failure]);
      // Exactly the staged successor was released, and it never became visible.
      expect(f.successors.map((s) => [s.rolledBack, s.published])).toEqual([[1, 0]]);
      expect(f.workers).toHaveLength(1);
      if (failure !== "killed") {
        expect(record.result).toBeNull();
        expect(controlLoad(workerProcessState(f.broker.transportFor(f.pid)!).imageAdmission)).toBe(
          1,
        );
      }
      // Pipe ends are retained only after the staging succeeds, and a later failure closes the
      // retained reference: either way the source's close stays the last one.
      expect(retained).toHaveBeenCalledTimes(failure === "lookup" ? 1 : 0);
      if (failure !== "killed") {
        expect(writer.tryWrite([new Uint8Array([5])])).toBe(1);
        expect(reader.tryRead([new Uint8Array(1)])).toBe(1);
        f.caller.fds.close(fd);
        expect(reader.tryRead([new Uint8Array(1)])).toBe(0);
      }
      reader.close();
    } finally {
      waiting.resolve();
      await f.close();
    }
  });

test("replacement waits for captured physical stop before launching", async () => {
  const stopping = deferred();
  const f = await fixture({ stop: () => stopping.promise });
  try {
    expect((await f.stage()).result).toBe(0);
    f.workers[0]!.emit({ type: "replaced" });
    await until(() => f.workers[0]!.stops === 1);
    expect(f.workers.length).toBe(1);
    stopping.resolve();
    await until(() => f.workers.length === 2);
    expect(f.workers[0]!.stops).toBe(1);
  } finally {
    stopping.resolve();
    await f.close();
  }
});

for (const cancellation of ["kill", "dispose"] as const)
  test(`${cancellation} joins one pending image stop and prevents successor launch`, async () => {
    const stopping = deferred();
    const f = await fixture({ stop: () => stopping.promise });
    let disposal: Promise<void> | undefined;
    try {
      expect((await f.stage()).result).toBe(0);
      f.workers[0]!.emit({ type: "replaced" });
      await until(() => f.workers[0]!.stops === 1);
      const record = f.table.require(f.pid);
      if (cancellation === "kill") f.supervisor.kill(f.pid, 9);
      else disposal = f.broker.dispose();
      stopping.resolve();
      await until(() => record.result !== null);
      await record.stopping?.complete;
      await disposal;
      expect(record.result).toMatchObject({ kind: "signaled", code: 9 });
      expect(f.workers.length).toBe(1);
      expect(f.workers[0]!.stops).toBe(1);
      expect(observeRecord(record.observation).read()).toEqual({ kind: "terminated" });
    } finally {
      stopping.resolve();
      await disposal;
      await f.close();
    }
  });

// The process entered under generation 1, so entry alone does not prove the successor Worker
// handled its own bootstrap; only its claim does.
test("a killed exec successor that never claimed its bootstrap is terminated before its filesystem is released", async () => {
  const stopsAtRevoke: number[] = [];
  let successor: { request: RuntimeWorkerRequest; stops: number } | undefined;
  const f = await fixture({
    claims: (index) => index === 0,
    revoke(identity) {
      if (successor?.request.filesystem.sab === identity.sab) stopsAtRevoke.push(successor.stops);
    },
  });
  try {
    await f.replace();
    successor = f.workers[1]!;
    const record = f.table.require(f.pid);
    const reaped = f.reaped.length;
    f.supervisor.kill(f.pid, 9);
    await until(() => record.result !== null);
    await record.stopping?.complete;
    expect(stopsAtRevoke.length).toBeGreaterThan(0);
    expect(stopsAtRevoke.every((stops) => stops === 1)).toBe(true);
    // Its filesystem identity is reaped: a terminated Worker never finishes its sections.
    expect(f.reaped.length).toBe(reaped + 1);
    expect(f.workers.map((worker) => worker.stops)).toEqual([1, 1]);
  } finally {
    await f.close();
  }
});

for (const outcome of ["pending", "rejected"] as const)
  test(`an early-retired successor's ${outcome} termination is joined by its physical stop`, async () => {
    const stopping = deferred();
    const failure = new Error("native stop failure");
    let calls = 0;
    const f = await fixture({
      claims: (index) => index === 0,
      stop: () => (calls++ === 0 ? undefined : stopping.promise),
    });
    try {
      await f.replace();
      const record = f.table.require(f.pid);
      let complete = false;
      f.supervisor.kill(f.pid, 9);
      await until(() => record.result !== null && f.workers[1]!.stops === 1);
      const settled = record.stopping!.complete.then(
        () => (complete = true),
        () => (complete = true),
      );
      await Bun.sleep(20);
      expect(complete).toBe(false);
      if (outcome === "pending") {
        stopping.resolve();
        await settled;
        expect(f.workers[1]!.stops).toBe(1);
        return;
      }
      stopping.reject(failure);
      await settled;
      await expect(f.broker.dispose()).rejects.toBeInstanceOf(AggregateError);
    } finally {
      stopping.resolve();
      await f.close().catch(() => {});
    }
  });

// A real Worker can run its program body before the page receives its worker-start report.
// The claim, not a report, decides: this successor claimed and is inside a filesystem section.
test("a killed exec successor that claimed its bootstrap but has not reported keeps the fenced stop", async () => {
  let joining = false;
  let successor: { request: RuntimeWorkerRequest } | undefined;
  const f = await fixture({
    unwinds: false,
    quiesce(identity) {
      if (identity.sections === successor?.request.filesystem.sections) joining = true;
      return waitForVfsQuiescence(identity);
    },
  });
  try {
    await f.replace();
    successor = f.workers[1]!;
    const section = new FilesystemSection(successor.request.filesystem);
    section.enter();
    const record = f.table.require(f.pid);
    const reaped = f.reaped.length;
    f.supervisor.kill(f.pid, 9);
    await until(() => joining);
    await Bun.sleep(20);
    // The fence joins the running guest's section before terminate(); nothing is reaped.
    expect(f.workers[1]!.stops).toBe(0);
    section.exit();
    await until(() => record.result !== null);
    await record.stopping?.complete;
    expect(f.workers[1]!.stops).toBe(1);
    expect(f.reaped.length).toBe(reaped);
  } finally {
    await f.close();
  }
});

// A custom worker commits entry through WorkerProcessClient.started() rather than bootstrap().
// Building that client from the bootstrap's transport claims the image, so the broker keeps the
// fenced stop and joins the terminal section the guest holds.
test("a custom-worker exec successor that started through its client keeps the fenced stop for a terminal section", async () => {
  const f = await fixture({ claims: (index) => index === 0 });
  try {
    await f.replace();
    const successor = f.workers[1]!;
    const transport = successor.request.runtimeProcess!;
    const guest = f.client(transport);
    expect(guest.service.started()).toBe(true);
    successor.emit({ type: "phase", name: "worker-start", duration: 0 });
    const state = workerProcessState(transport);
    expect(enterTerminalSection(state)).toBe(true);
    let held = true;
    try {
      const record = f.table.require(f.pid);
      f.supervisor.kill(f.pid, 9);
      await Bun.sleep(20);
      expect(successor.stops).toBe(0);
      expect(record.result).toBeNull();
      held = false;
      leaveTerminalSection(state, transport.directory);
      await until(() => record.result !== null);
      await record.stopping?.complete;
      expect(successor.stops).toBe(1);
    } finally {
      if (held) leaveTerminalSection(state, transport.directory);
    }
  } finally {
    await f.close();
  }
});

// The filesystem identity nested in the bootstrap's transport counts sections on the same word
// as its connection, so a section entered through it claims the image like any other reader.
test("a never-reported successor in a section of its transport's nested filesystem identity keeps the fenced stop", async () => {
  let joining = false;
  let successor: { request: RuntimeWorkerRequest; stops: number } | undefined;
  const f = await fixture({
    claims: (index) => index === 0,
    unwinds: false,
    quiesce(identity) {
      if (identity.sections === successor?.request.filesystem.sections) joining = true;
      return waitForVfsQuiescence(identity);
    },
  });
  try {
    await f.replace();
    successor = f.workers[1]!;
    const nested = (successor.request.runtimeProcess!.data as { filesystem: VfsIdentity })
      .filesystem;
    expect(nested.sections).toBe(successor.request.filesystem.sections);
    const section = new FilesystemSection(nested);
    section.enter();
    let held = true;
    try {
      const record = f.table.require(f.pid);
      const reaped = f.reaped.length;
      f.supervisor.kill(f.pid, 9);
      await until(() => joining || successor!.stops > 0);
      await Bun.sleep(20);
      expect(successor.stops).toBe(0);
      held = false;
      section.exit();
      await until(() => record.result !== null);
      await record.stopping?.complete;
      expect(successor.stops).toBe(1);
      expect(f.reaped.length).toBe(reaped);
    } finally {
      if (held) section.exit();
    }
  } finally {
    await f.close();
  }
});

// Each object the bootstrap carries that holds shared memory directly is an identity, handle
// or token over shared counters, so the broker publishes every one with the image's claim.
test("every identity, handle and token a successor's bootstrap carries holds its image's claim", async () => {
  const f = await fixture();
  try {
    const [reader, writer] = f.caller.host.createPipe();
    const fd = f.caller.fds.open(writer, 0n, 0n);
    await f.flush(f.pid);
    await f.replace(request({ fds: [{ parent: fd, child: 7 }] }));
    const bootstrap = f.workers[1]!.request;
    const claim = bootstrap.runtimeProcess!.bootstrapClaim!;
    expect(claim).toBeInstanceOf(SharedArrayBuffer);
    const unclaimed: string[] = [];
    // User metadata in `data` is not a capability, and the outcome's cells are read only
    // through the stamped outcome itself.
    const opaque = (path: string) =>
      path.startsWith("outcome.") ||
      (/^runtimeProcess\.data\.[^.]+/.test(path) &&
        !/^runtimeProcess\.data\.(filesystem|pipeRegistry|ttyTable)(\.|$)/.test(path));
    const visit = (value: unknown, path: string): void => {
      if (opaque(path)) return;
      if (Array.isArray(value)) {
        for (const [index, item] of value.entries()) visit(item, `${path}[${index}]`);
        return;
      }
      if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype)
        return;
      const entries = Object.entries(value);
      const shared = entries.some(([, field]) => field instanceof SharedArrayBuffer);
      if (shared && (value as { bootstrapClaim?: unknown }).bootstrapClaim !== claim)
        unclaimed.push(path);
      for (const [key, field] of entries) visit(field, `${path}.${key}`);
    };
    for (const key of ["filesystem", "runtimeProcess", "outcome", "startupStderr"] as const)
      visit(bootstrap[key], key);
    expect(unclaimed).toEqual([]);
    const data = bootstrap.runtimeProcess!.data as {
      filesystem: VfsIdentity;
      pipeRegistry: { bootstrapClaim?: SharedArrayBuffer };
      ttyTable: { bootstrapClaim?: SharedArrayBuffer };
    };
    expect(data.filesystem.bootstrapClaim).toBe(claim);
    expect(data.pipeRegistry.bootstrapClaim).toBe(claim);
    expect(data.ttyTable.bootstrapClaim).toBe(claim);
    const token = bootstrap.runtimeProcess!.resources.find(
      (resource) => (resource as { kind?: string }).kind === "pipe",
    ) as { endpoint: { bootstrapClaim?: SharedArrayBuffer } };
    expect(token.endpoint.bootstrapClaim).toBe(claim);
    f.caller.fds.close(7);
    reader.close();
  } finally {
    await f.close();
  }
});

// The broker claims only its own capability records. User spawn metadata beside them reaches
// the successor as it was given: cycles, shared references and its own fields intact.
test("an exec successor's user spawn metadata is published unchanged beside its claimed records", async () => {
  const shared = { label: "shared" };
  const cyclic: Record<string, unknown> = { shared };
  cyclic.self = cyclic;
  const index = new Map([["entry", shared]]);
  const userClaim = new SharedArrayBuffer(4);
  const metadata = { cyclic, again: shared, index, bootstrapClaim: userClaim };
  const f = await fixture({ execData: () => metadata });
  try {
    await f.replace();
    const bootstrap = f.workers[1]!.request;
    const data = bootstrap.runtimeProcess!.data as typeof metadata & {
      filesystem: VfsIdentity;
      pipeRegistry: { bootstrapClaim?: SharedArrayBuffer };
    };
    expect(data.cyclic).toBe(cyclic);
    expect(data.cyclic.self).toBe(cyclic);
    expect(data.again).toBe(shared);
    expect(data.index).toBe(index);
    expect(data.index.get("entry")).toBe(shared);
    expect(data.bootstrapClaim).toBe(userClaim);
    expect(Object.keys(shared)).toEqual(["label"]);
    const claim = bootstrap.runtimeProcess!.bootstrapClaim!;
    expect(claim).not.toBe(userClaim);
    expect(data.filesystem.bootstrapClaim).toBe(claim);
    expect(data.pipeRegistry.bootstrapClaim).toBe(claim);
    // The real publication structured-clones the request; the cycle and sharing survive it.
    const cloned = structuredClone(data);
    expect(cloned.cyclic.self).toBe(cloned.cyclic);
    expect(cloned.cyclic.shared).toBe(cloned.again);
  } finally {
    await f.close();
  }
});

// The reap path never joins sections, so the fence completes even for an abandoned one, and
// the dispose that revokes every process afterwards does not undo the reap.
test("a retired successor's filesystem identity is reaped without joining its sections", async () => {
  const f = await fixture({
    claims: (index) => index === 0,
    quiesce: (identity) => waitForVfsQuiescence(identity),
  });
  try {
    await f.replace();
    const identity = f.workers[1]!.request.filesystem;
    // The bootstrap's own identity would claim the image, so model the abandoned section, as
    // a crashed Worker leaves it, through a claim-free view of the same section count.
    new FilesystemSection({ ...identity, bootstrapClaim: undefined }).enter();
    const record = f.table.require(f.pid);
    const reaped = f.reaped.length;
    f.supervisor.kill(f.pid, 9);
    await until(() => record.result !== null);
    await record.stopping?.complete;
    expect(f.workers[1]!.stops).toBe(1);
    expect(f.reaped.length).toBe(reaped + 1);
    expect(Atomics.load(new Int32Array(identity.sections), 0)).toBe(1);
    expect(Atomics.load(new Int32Array(identity.revocations.at(-1)!), 0)).toBe(2);
  } finally {
    await f.close();
  }
});

for (const failure of ["worker-error", "cleanup-error"] as const)
  test(`${failure} before replaced selects 126 and settles native return`, async () => {
    const f = await fixture();
    try {
      expect((await f.stage()).result).toBe(0);
      const record = f.table.require(f.pid);
      if (failure === "worker-error") f.workers[0]!.error();
      else
        f.workers[0]!.emit({
          type: "cleanup-error",
          message: "cleanup failed",
          cleanupErrors: ["cleanup failed"],
          code: 1,
        });
      await until(() => record.result !== null);
      await record.stopping?.complete;
      expect(record.result).toMatchObject({ kind: "exited", code: 126 });
      expect(f.workers.length).toBe(1);
      expect(f.workers[0]!.stops).toBe(1);
      expect(observeRecord(record.observation).read()).toEqual({ kind: "terminated" });
    } finally {
      await f.close();
    }
  });

const execMaskCases = [
  { name: "a handled SIGUSR1", signal: 10, handled: true, end: { kind: "signaled", code: 10 } },
  { name: "a default SIGINT", signal: 2, handled: false, end: { kind: "signaled", code: 2 } },
  { name: "a handled SIGCHLD", signal: 17, handled: true, end: { kind: "exited", code: 0 } },
] as const;

for (const { name, signal, handled, end } of execMaskCases)
  test(`the successor sees ${name} blocked and pending across exec, and unblocking applies the default`, async () => {
    const f = await fixture();
    const descriptors = new DescriptorTable();
    try {
      const record = f.table.require(f.pid);
      const bit = 1n << BigInt(signal - 1);
      if (handled)
        setSignalDisposition(
          record.signalState,
          signal,
          SignalDisposition.HANDLE,
          record.interrupt,
        );
      changeSignalMask(record.signalState, SignalMaskHow.BLOCK, bit, record.interrupt);
      f.supervisor.kill(f.pid, signal);
      await f.replace();
      expect(record.result).toBeNull();
      // The successor image reads its state through its own runtime_proc imports.
      const memory = new WebAssembly.Memory({ initial: 1 });
      const words = new BigUint64Array(memory.buffer);
      const abi = new ProcessABI({
        processIdentity: record.processIdentity,
        memory,
        descriptors,
        fs: new TestVfs(),
        pid: f.pid,
        signals: workerProcessState(f.broker.transportFor(f.pid)!).signals,
        service: f.caller.service,
      });
      expect(abi.imports.signal!(signal, 5)).toBe(SignalDisposition.DEFAULT);
      expect(abi.imports.signal_pending!(8)).toBe(0);
      expect(words[1]).toBe(bit);
      expect(abi.imports.signal_mask!(SignalMaskHow.BLOCK, 0, 16)).toBe(0);
      expect(words[2]).toBe(bit);
      words[3] = bit;
      if (end.kind === "signaled") {
        expect(() => abi.imports.signal_mask!(SignalMaskHow.UNBLOCK, 24, 0)).toThrow(
          ProcessSignalExit,
        );
        await f.flush(f.pid);
      } else {
        // SIGCHLD's default ignores it: unblocking discards the delivery.
        expect(abi.imports.signal_mask!(SignalMaskHow.UNBLOCK, 24, 0)).toBe(0);
        expect(abi.imports.signal_pending!(8)).toBe(0);
        expect(words[1]).toBe(0n);
        expect(record.result).toBeNull();
        f.workers.at(-1)!.emit({ type: "exit", code: 0 });
      }
      await until(() => record.result !== null);
      expect(record.result).toMatchObject(end);
    } finally {
      descriptors.dispose();
      await f.close();
    }
  });

test("exec resets handlers, preserves ignore and applies a pending terminating signal at commit", async () => {
  const f = await fixture();
  try {
    const record = f.table.require(f.pid);
    setSignalDisposition(record.signalState, 10, SignalDisposition.HANDLE, record.interrupt);
    setSignalDisposition(record.signalState, 12, SignalDisposition.IGNORE, record.interrupt);
    await f.replace();
    expect(signalDisposition(record.signalState, 10)).toBe(SignalDisposition.DEFAULT);
    expect(signalDisposition(record.signalState, 12)).toBe(SignalDisposition.IGNORE);
    setSignalDisposition(record.signalState, 15, SignalDisposition.HANDLE, record.interrupt);
    f.supervisor.kill(f.pid, 15);
    const source = workerProcessState(f.broker.transportFor(f.pid)!);
    await f.stage();
    await until(() => record.result !== null);
    expect(record.result).toMatchObject({ kind: "signaled", code: 15 });
    expect(f.workers.length).toBe(2);
    // The signal lands after the commit: the source's admission stays closed and the second
    // successor is rolled back unpublished.
    expect(controlLoad(source.imageAdmission)).toBe(-2);
    expect(f.successors.map((s) => [s.rolledBack, s.published])).toEqual([
      [0, 1],
      [1, 0],
    ]);
  } finally {
    await f.close();
  }
});

for (const cancellation of ["kill", "dispose"] as const)
  test(`${cancellation} during terminal handoff cannot rearm and releases the successor-free native slot`, async () => {
    const f = await fixture();
    let disposal: Promise<void> | undefined;
    const record = f.table.require(f.pid);
    const transport = f.workers[0]!.request.runtimeProcess!;
    const state = workerProcessState(transport);
    const owners = Reflect.get(f.broker, "observationOwners") as Map<number, object>;
    const owner = owners.get(f.pid)!;
    let held = enterTerminalSection(state);
    expect(held).toBe(true);
    try {
      expect((await f.stage()).result).toBe(0);
      f.workers[0]!.emit({ type: "replaced" });
      await until(() => f.workers[0]!.stops === 1 && controlLoad(state.terminalAdmission) === -2);
      expect(observeRecord(record.observation).read()).toEqual({ kind: "pending" });
      expect(Reflect.get(owner, "consumers")).toBe(1);
      if (cancellation === "kill") f.supervisor.kill(f.pid, 9);
      else disposal = f.broker.dispose();
      expect(enterTerminalSection(state)).toBe(false);
      leaveTerminalSection(state, transport.directory);
      held = false;
      await until(() => record.result !== null);
      await disposal;
      await record.stopping?.complete;
      expect(record.result).toMatchObject({ kind: "signaled", code: 9 });
      expect(f.workers.length).toBe(1);
      expect(f.workers[0]!.stops).toBe(1);
      expect(Reflect.get(owner, "consumers")).toBe(0);
      expect(observeRecord(record.observation).read()).toEqual({ kind: "terminated" });
      let admitted = false;
      try {
        admitted = enterTerminalSection(state);
      } catch (error) {
        expect(error).toBeInstanceOf(ProcessError);
      }
      expect(admitted).toBe(false);
    } finally {
      if (held) leaveTerminalSection(state, transport.directory);
      await disposal;
      await f.close();
    }
  });

for (const failure of ["admission", "construction"] as const)
  test(`${failure} failure before successor registration finalizes the continuous native slot`, async () => {
    let rejectConstruction = false;
    const f = await fixture({
      construct() {
        if (rejectConstruction) throw new Error("successor construction refused");
      },
    });
    const record = f.table.require(f.pid);
    const owner = (Reflect.get(f.broker, "observationOwners") as Map<number, object>).get(f.pid)!;
    let admission: ReturnType<typeof spyOn> | undefined;
    try {
      expect((await f.stage()).result).toBe(0);
      rejectConstruction = failure === "construction";
      if (failure === "admission")
        admission = spyOn(f.reservations, "admit").mockImplementationOnce(() => {
          throw new RangeError("successor admission refused");
        });
      f.workers[0]!.emit({ type: "replaced" });
      await until(() => record.result !== null);
      await record.stopping?.complete;
      expect(record.result).toMatchObject({ kind: "exited", code: 126 });
      expect(f.workers.length).toBe(1);
      expect(f.workers[0]!.stops).toBe(1);
      expect(Reflect.get(owner, "consumers")).toBe(0);
      expect(observeRecord(record.observation).read()).toEqual({ kind: "terminated" });
      expect(
        f.diagnostics.some((error) => String(error).includes(`successor ${failure} refused`)),
      ).toBe(true);
    } finally {
      admission?.mockRestore();
      await f.close();
    }
  });

test("a child and caller-fatal job remain owned and waitable after replacement", async () => {
  const f = await fixture();
  try {
    const child = f.caller.service.spawn(f.pid, { ...request({ cwd: "/" }), job: -1 });
    const fatalChild = f.caller.service.spawn(f.pid, {
      ...request({ cwd: "/" }),
      job: -1,
      jobLifetime: "caller-fatal",
    });
    await f.flush(f.pid);
    await f.supervisor.start(child);
    await f.supervisor.start(fatalChild);
    const childRecord = f.table.require(child);
    const fatalRecord = f.table.require(fatalChild);
    const waiting = f.supervisor.waitForExit(f.pid, child);
    await f.replace();
    expect(childRecord.parentPid).toBe(f.pid);
    expect(f.table.job(fatalRecord.job)?.ownerPid).toBe(f.pid);
    const childWorker = f.workers.find((worker) => worker.request.runtimeProcess?.pid === child)!;
    childWorker.emit({ type: "exit", code: 23 });
    expect(await waiting).toMatchObject({ kind: "exited", code: 23 });
    expect(f.caller.service.wait(f.pid, child)).toMatchObject({ kind: "exited", code: 23 });
    f.supervisor.kill(f.pid, 9);
    await until(() => fatalRecord.result !== null);
    expect(fatalRecord.result).toMatchObject({ kind: "signaled", code: 9 });
  } finally {
    await f.close();
  }
});

for (const phase of ["in-flight", "resolving"] as const)
  test(`fatal cancellation while exec is ${phase} discards staged state once without launch`, async () => {
    const f = await fixture();
    const loading = Promise.withResolvers<WebAssembly.Module>();
    let resolving = false;
    f.registry.register("slow", {
      adapter: "fixture",
      module: () => {
        resolving = true;
        return loading.promise;
      },
    });
    const record = f.table.require(f.pid);
    try {
      const completion = f.caller.service.exec(
        f.pid,
        request({ executable: phase === "resolving" ? "slow" : "fixture" }),
      );
      if (phase === "resolving") {
        await f.flush(f.pid);
        await until(() => resolving);
      }
      f.supervisor.kill(f.pid, 9);
      if (phase === "in-flight") await f.flush(f.pid);
      await until(() => readExecCompletion(completion) !== null && record.result !== null);
      await record.stopping?.complete;
      expect(readExecCompletion(completion)!.result).toBe(-ProcessErrno.SRCH);
      expect(record.result).toMatchObject({ kind: "signaled", code: 9 });
      // Cancelled before the page took the request, nothing was staged; cancelled while the
      // target resolved, the staged successor rolls back once and is never published.
      expect(f.successors.map((s) => [s.rolledBack, s.published])).toEqual(
        phase === "in-flight" ? [] : [[1, 0]],
      );
      loading.resolve(module);
      await Promise.resolve();
      expect(f.workers).toHaveLength(1);
      expect(f.workers[0]!.stops).toBe(1);
    } finally {
      loading.resolve(module);
      await f.close();
    }
  });

test("an export failure before post leaves the source's descriptors untouched", async () => {
  const f = await fixture();
  try {
    const [reader, writer] = f.caller.host.createPipe();
    const fd = f.caller.fds.open(writer, 0n, 0n);
    const unsupported = f.caller.fds.open({ kind: "file", handle: 123, append: false }, 0n, 0n);
    await f.flush(f.pid);
    let posted = 0;
    f.caller.service.options.postMessage = () => {
      posted++;
    };
    expect(() =>
      f.caller.service.exec(
        f.pid,
        request({
          fds: [
            { parent: fd, child: 1 },
            { parent: unsupported, child: 2 },
          ],
        }),
      ),
    ).toThrow();
    expect(posted).toBe(0);
    expect(f.successors).toEqual([]);
    expect(writer.tryWrite([new Uint8Array([7])])).toBe(1);
    expect(reader.tryRead([new Uint8Array(1)])).toBe(1);
    expect(readOutcome(f.table.require(f.pid).outcome)).toBeNull();
    reader.close();
  } finally {
    await f.close();
  }
});

test("fatal cancellation at successor launch prevents admission and construction", async () => {
  let cancel: (() => void) | undefined;
  const f = await fixture({
    launch(context) {
      if (context.generation === 2) cancel?.();
    },
  });
  const record = f.table.require(f.pid);
  try {
    cancel = () => f.supervisor.kill(f.pid, 9);
    expect((await f.stage()).result).toBe(0);
    f.workers[0]!.emit({ type: "replaced" });
    await until(() => record.result !== null);
    await record.stopping?.complete;
    expect(record.result).toMatchObject({ kind: "signaled", code: 9 });
    expect(f.workers).toHaveLength(1);
    expect(f.workers[0]!.stops).toBe(1);
    expect(observeRecord(record.observation).read()).toEqual({ kind: "terminated" });
  } finally {
    await f.close();
  }
});

test("generation 2 terminal sections are joined by the next handoff and final quiesce", async () => {
  const f = await fixture();
  let state: ReturnType<typeof workerProcessState> | undefined;
  let held = false;
  let transport: WorkerProcessTransport | undefined;
  try {
    await f.replace();
    transport = f.workers[1]!.request.runtimeProcess!;
    state = workerProcessState(transport);
    held = enterTerminalSection(state);
    expect(held).toBe(true);
    expect((await f.stage()).result).toBe(0);
    f.workers[1]!.emit({ type: "replaced" });
    await until(() => controlLoad(state!.terminalAdmission) === -2);
    expect(f.workers).toHaveLength(2);
    expect(f.workers[1]!.stops).toBe(1);
    leaveTerminalSection(state, transport.directory);
    held = false;
    await until(() => f.workers.length === 3);
    // The successor handled its own bootstrap before it enters a section.
    transport = f.workers[2]!.request.runtimeProcess!;
    state = workerProcessState(transport);
    held = enterTerminalSection(state);
    const record = f.table.require(f.pid);
    f.supervisor.kill(f.pid, 9);
    expect(f.workers[2]!.stops).toBe(0);
    leaveTerminalSection(state, transport.directory);
    held = false;
    await until(() => record.result !== null);
    await record.stopping?.complete;
    expect(f.workers[2]!.stops).toBe(1);
  } finally {
    if (held && state && transport) leaveTerminalSection(state, transport.directory);
    await f.close();
  }
});

test("a pre-existing physical receipt cannot certify an unproved successor launcher", async () => {
  const failure = new Error("unknown successor consumer");
  const f = await fixture({
    launch(context) {
      if (context.generation === 2) throw failure;
    },
  });
  const record = f.table.require(f.pid);
  const owner = (Reflect.get(f.broker, "observationOwners") as Map<number, object>).get(f.pid)!;
  try {
    expect((await f.stage()).result).toBe(0);
    f.workers[0]!.emit({ type: "replaced" });
    await until(() => record.result !== null);
    await expect(record.stopping!.complete).rejects.toBe(failure);
    expect(record.result).toMatchObject({ kind: "exited", code: 126 });
    expect(Reflect.get(owner, "consumers")).toBe(1);
    expect(observeRecord(record.observation).read().kind).toBe("selected");
    await expect(f.broker.dispose()).rejects.toBeInstanceOf(AggregateError);
  } finally {
    await f.close().catch(() => {});
  }
});

test("root and non-Worker callers receive ENOTSUP without changing their process", async () => {
  const f = await fixture({ hostOnly: true });
  try {
    expect((await f.stage()).result).toBe(-ProcessErrno.NOTSUP);
    const completion = f.parent.service.exec(f.root.pid, request());
    await f.flush(f.root.pid);
    expect(readExecCompletion(completion)!.result).toBe(-ProcessErrno.NOTSUP);
    expect(readOutcome(f.table.require(f.pid).outcome)).toBeNull();
    expect(readOutcome(f.table.require(f.root.pid).outcome)).toBeNull();
    expect(f.workers).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("a failed captured image stop remains charged and is never retried by final cancellation", async () => {
  const failure = new Error("physical stop refused");
  const f = await fixture({ stop: () => Promise.reject(failure) });
  const record = f.table.require(f.pid);
  const owner = (Reflect.get(f.broker, "observationOwners") as Map<number, object>).get(f.pid)!;
  const charged = f.reservations.snapshot().reservedBytes;
  try {
    expect((await f.stage()).result).toBe(0);
    f.workers[0]!.emit({ type: "replaced" });
    await until(() => record.result !== null);
    await expect(record.stopping!.complete).rejects.toBeInstanceOf(AggregateError);
    f.supervisor.kill(f.pid, 9);
    expect(record.result).toMatchObject({ kind: "exited", code: 126 });
    expect(f.workers).toHaveLength(1);
    expect(f.workers[0]!.stops).toBe(1);
    expect(Reflect.get(owner, "consumers")).toBe(1);
    expect(f.reservations.snapshot().reservedBytes).toBeGreaterThanOrEqual(charged);
    await expect(f.broker.dispose()).rejects.toBeInstanceOf(AggregateError);
    expect(f.workers[0]!.stops).toBe(1);
  } finally {
    await f.close().catch(() => {});
  }
});

test("an unclassified shared target is rejected after full module resolution", async () => {
  const f = await fixture();
  const images: object = Reflect.get(f.broker, "images");
  const child = (Reflect.get(images, "children") as Map<number, object>).get(f.pid)!;
  let loaded = false;
  f.registry.register("unresolved", {
    adapter: "fixture",
    module: () => {
      loaded = true;
      return module;
    },
  });
  try {
    Reflect.set(child, "group", {});
    expect((await f.stage(request({ executable: "unresolved" }))).result).toBe(
      -ProcessErrno.NOTSUP,
    );
    expect(loaded).toBe(true);
    expect(f.table.require(f.pid).image.generation).toBe(1);
  } finally {
    Reflect.deleteProperty(child, "group");
    await f.close();
  }
});

test("a fatal shared outcome during image stop settles without a signal notification or pump", async () => {
  const stopping = deferred();
  const f = await fixture({ stop: () => stopping.promise });
  const record = f.table.require(f.pid);
  try {
    expect((await f.stage()).result).toBe(0);
    const timer = Reflect.get(f.broker, "timer") as ReturnType<typeof setTimeout> | null;
    if (timer) clearTimeout(timer);
    Reflect.set(f.broker, "timer", null);
    f.workers[0]!.emit({ type: "replaced" });
    await until(() => f.workers[0]!.stops === 1);
    requestSignal(record, 9);
    stopping.resolve();
    await until(() => record.result !== null);
    await record.stopping?.complete;
    expect(record.result).toMatchObject({ kind: "signaled", code: 9 });
    expect(f.workers).toHaveLength(1);
    expect(f.workers[0]!.stops).toBe(1);
    expect(observeRecord(record.observation).read()).toEqual({ kind: "terminated" });
  } finally {
    stopping.resolve();
    await f.close();
  }
});

test("shared source closes joins only after target resolution and retains its native-stop charge", async () => {
  const stopping = deferred();
  const loading = Promise.withResolvers<WebAssembly.Module>();
  const f = await fixture({ shared: true, stop: () => stopping.promise });
  const target = await f.registry.resolve("host");
  if (target.kind !== "module") throw new Error("expected module target");
  f.registry.register("host", { ...target, module: () => loading.promise });
  try {
    const attempt = f.stage(request({ executable: "host" }));
    await until(() => f.table.require(f.pid).replacement?.state.phase === "resolving");
    const group = f.broker.memoryGroupOf(f.pid)!;
    const earlier = f.groups().admit(90, workerProcessDirectoryId(f.root), group);
    const counters = f.broker.memoryGroups();
    loading.resolve(module);
    expect((await attempt).result).toBe(-ProcessErrno.NOTSUP);
    expect(f.broker.memoryGroups()).toEqual(counters);
    earlier.abort();
    expect((await f.stage(request({ executable: "host" }))).result).toBe(0);
    expect(() => f.groups().admit(91, workerProcessDirectoryId(f.root), group)).toThrow(
      ProcessError,
    );
    expect(() =>
      f.broker.admitRootMemoryGroup(
        f.root.pid,
        {
          module: f.workers[0]!.request.module,
          linkPlan: Reflect.get(f.workers[0]!.request, "linkPlan"),
        },
        group,
      ),
    ).toThrow(ProcessError);
    f.workers[0]!.emit({ type: "replaced" });
    await until(() => f.workers[0]!.stops === 1);
    expect(f.broker.memoryGroupOf(f.pid)).toBe(group);
    expect(f.contexts).toHaveLength(1);
    stopping.resolve();
    await until(() => f.contexts.length === 2);
    expect(f.broker.memoryGroups()).toEqual([]);
    expect(f.contexts[1]!.generation).toBe(2);
  } finally {
    stopping.resolve();
    loading.resolve(module);
    await f.close();
  }
});

for (const phase of ["reserved", "retained", "launched"] as const)
  test(`shared source preserves ${phase} members and group publications on refusal`, async () => {
    const f = await fixture({ shared: true });
    const groups = f.groups();
    const group = f.broker.memoryGroupOf(f.pid)!;
    const publisher = groups.admit(89, workerProcessDirectoryId(f.root), group);
    publisher.launch().request.port.close();
    const owner = groups.owner(group)!;
    const data = owner.request(publisher, GroupOp.CREATE, PAGE_BYTES, PAGE_BYTES)[1]!;
    const cell = owner.request(publisher, GroupOp.CREATE, 16, 16)[1]!;
    const pin = owner.request(publisher, GroupOp.PIN, data)[1]!;
    expect(owner.request(publisher, GroupOp.ROUTE_GROUP, pin)).toEqual([0]);
    expect(owner.request(publisher, GroupOp.PUBLISH, 1, data, cell, 1)[0]).toBe(0);
    publisher.stopped();
    const member = groups.admit(90, workerProcessDirectoryId(f.root), group);
    if (phase !== "reserved") member.launch().request.port.close();
    if (phase === "retained") member.failed();
    try {
      const before = f.broker.memoryGroups();
      expect(before[0]).toMatchObject({ pins: 1, published: 1 });
      expect((await f.stage(request({ executable: "host" }))).result).toBe(-ProcessErrno.NOTSUP);
      expect(f.broker.memoryGroups()).toEqual(before);
      expect(f.table.require(f.pid).image.generation).toBe(1);
    } finally {
      member.stopped();
      await f.close();
    }
  });

for (const phase of ["queued", "reserved", "pending-adapter"] as const)
  test(`an earlier same-directory ${phase} sibling intent cannot be silently declared unrelated`, async () => {
    const late = Promise.withResolvers<import("../proc/types.js").ProcessHandle>();
    const loading = Promise.withResolvers<WebAssembly.Module>();
    const f = await fixture({
      shared: true,
      launch: (context) => {
        if (phase === "pending-adapter" && context.pid !== 2) return late.promise;
      },
    });
    let starting: Promise<void> | undefined;
    try {
      if (phase === "reserved")
        f.registry.register("unresolved-sibling", {
          adapter: "fixture",
          module: () => loading.promise,
        });
      const sibling = f.parent.service.spawn(f.root.pid, {
        ...request({
          cwd: "/",
          executable: phase === "reserved" ? "unresolved-sibling" : "fixture",
        }),
        job: -1,
      });
      const notices = f.notices.splice(0);
      if (phase !== "queued")
        for (const notice of notices) await f.broker.runtimeMessage(notice, f.root.pid);
      if (phase === "pending-adapter") {
        starting = f.supervisor.start(sibling);
        await until(() => f.contexts.length === 2);
      }
      expect((await f.stage(request({ executable: "host" }))).result).toBe(-ProcessErrno.NOTSUP);
      expect(f.table.require(f.pid).image.generation).toBe(1);
      if (phase === "queued")
        for (const notice of notices) await f.broker.runtimeMessage(notice, f.root.pid);
      expect(f.broker.transportFor(sibling)).toBeDefined();
    } finally {
      loading.resolve(module);
      late.resolve({ terminate() {} });
      await starting;
      await f.close();
    }
  });

test("an independently grouped live child survives shared-source exec and legacy PID-only kill", async () => {
  const f = await fixture({ shared: true });
  try {
    const child = f.caller.service.spawn(f.pid, { ...request({ cwd: "/" }), job: -1 });
    await f.flush(f.pid);
    await f.supervisor.start(child);
    const group = f.broker.memoryGroupOf(child);
    expect(group).toBeDefined();
    expect(group).not.toBe(f.broker.memoryGroupOf(f.pid));
    const before = f.table.require(child);
    expect((await f.stage(request({ executable: "host" }))).result).toBe(0);
    f.workers[0]!.emit({ type: "replaced" });
    await until(() => f.contexts.length === 3);
    expect(f.table.require(child)).toBe(before);
    expect(f.broker.memoryGroupOf(child)).toBe(group);
    f.supervisor.kill(f.pid, 9);
    await f.table.require(f.pid).stopping?.complete;
    expect(before.result).toBeNull();
    expect(f.broker.memoryGroupOf(child)).toBe(group);
    expect(f.workers[1]!.stops).toBe(0);
  } finally {
    await f.close();
  }
});

for (const phase of ["lookup", "source-stop", "target-acquisition"] as const)
  test(`shared exec preserves the fatal winner during ${phase} and joins late handles`, async () => {
    const loading = Promise.withResolvers<WebAssembly.Module>();
    const stopping = deferred();
    const acquired = Promise.withResolvers<import("../proc/types.js").ProcessHandle>();
    let lateStops = 0;
    const f = await fixture({
      shared: true,
      stop: phase === "source-stop" ? () => stopping.promise : undefined,
      launch: (context) => {
        if (context.generation === 2 && phase === "target-acquisition") return acquired.promise;
      },
    });
    const record = f.table.require(f.pid);
    try {
      if (phase === "lookup") {
        const target = await f.registry.resolve("host");
        if (target.kind !== "module") throw new Error("expected module target");
        f.registry.register("slow-host", { ...target, module: () => loading.promise });
        const completion = f.caller.service.exec(f.pid, request({ executable: "slow-host" }));
        await f.flush(f.pid);
        await until(() => record.replacement?.state.phase === "resolving");
        f.supervisor.kill(f.pid, 9);
        loading.resolve(module);
        await until(() => readExecCompletion(completion) !== null);
        expect(readExecCompletion(completion)!.result).toBe(-ProcessErrno.SRCH);
      } else {
        expect((await f.stage(request({ executable: "host" }))).result).toBe(0);
        f.workers[0]!.emit({ type: "replaced" });
        await until(() =>
          phase === "source-stop" ? f.workers[0]!.stops === 1 : f.contexts.length === 2,
        );
        f.supervisor.kill(f.pid, 9);
        expect(observeRecord(record.observation).read().kind).not.toBe("terminated");
        acquired.resolve({
          terminate() {
            lateStops++;
          },
        });
        stopping.resolve();
      }
      await until(() => record.result !== null);
      await record.stopping?.complete;
      expect(record.result).toMatchObject({ kind: "signaled", code: 9 });
      expect(f.broker.memoryGroups()).toEqual([]);
      expect(f.contexts).toHaveLength(phase === "target-acquisition" ? 2 : 1);
      expect(lateStops).toBe(phase === "target-acquisition" ? 1 : 0);
    } finally {
      acquired.resolve({
        terminate() {
          lateStops++;
        },
      });
      loading.resolve(module);
      stopping.resolve();
      await f.close();
    }
  });

test("typed shared callers remain unsupported and rejected targets preserve signal dispositions", async () => {
  const f = await fixture({ shared: true, typed: true });
  const record = f.table.require(f.pid);
  try {
    setSignalDisposition(record.signalState, 10, SignalDisposition.HANDLE, record.interrupt);
    setSignalDisposition(record.signalState, 12, SignalDisposition.IGNORE, record.interrupt);
    const before = f.broker.memoryGroups();
    expect((await f.stage(request({ executable: "host" }))).result).toBe(-ProcessErrno.NOTSUP);
    expect(signalDisposition(record.signalState, 10)).toBe(SignalDisposition.HANDLE);
    expect(signalDisposition(record.signalState, 12)).toBe(SignalDisposition.IGNORE);
    expect(f.broker.memoryGroups()).toEqual(before);
    expect(record.image.generation).toBe(1);
  } finally {
    await f.close();
  }
});

test("an opaque sibling acquisition stays visible after it constructs an independent Worker", async () => {
  const acquired = deferred();
  const f = await fixture({
    shared: true,
    acquired: (context) =>
      context.request.argv[0] === "opaque" ? acquired.promise : Promise.resolve(),
  });
  try {
    const pid = f.parent.service.spawn(f.root.pid, {
      ...request({ argv: ["opaque"], cwd: "/" }),
      job: -1,
    });
    await f.flush(f.root.pid);
    await until(() => f.workers.length === 2);
    const groups = f.broker.memoryGroups();
    expect((await f.stage(request({ executable: "host" }))).result).toBe(-ProcessErrno.NOTSUP);
    expect(f.broker.memoryGroups()).toEqual(groups);
    acquired.resolve();
    await f.supervisor.start(pid);
    expect((await f.stage(request({ executable: "host" }))).result).toBe(0);
  } finally {
    acquired.resolve();
    await f.close();
  }
});

/**
 * A page-side spawn for `f.pid` through the owner's host-image path, the way a command root
 * spawns: production registers host images only for command roots.
 */
async function hostSpawn(
  f: Awaited<ReturnType<typeof fixture>>,
  client: WorkerProcessClient,
  request: SpawnRequest,
): Promise<number> {
  const owners: { readonly host: ProcessOwnerHost } = Reflect.get(f.broker, "owners");
  const owner = owners.host;
  const roots: Map<number, { key: number; template: VfsIdentity }> = Reflect.get(owners, "roots");
  const root = roots.get(f.root.pid)!;
  const transport = f.broker.transportFor(f.pid)!;
  const image = owner.registerImage(root.key, transport, root.template, "command");
  try {
    const child = await owner.hostSpawn(image.key, () => {
      client.options.processOwner = image.channel;
      return client.spawnAsync(f.pid, request);
    });
    await f.broker.admitted(child);
    return child;
  } finally {
    owner.retireImage(image.key);
  }
}

test("the classified host successor can spawn ordinary phase children in fresh groups", async () => {
  const f = await fixture({ shared: true });
  try {
    expect((await f.stage(request({ executable: "host" }))).result).toBe(0);
    f.workers[0]!.emit({ type: "replaced" });
    await until(() => f.contexts.length === 2);
    // A host successor has no guest image; the page spawns for it through the owner.
    const host = f.client(f.broker.transportFor(f.pid)!, undefined);
    const child = await hostSpawn(f, host.service, { ...request({ cwd: "/" }), job: -1 });
    await f.supervisor.start(child);
    expect(f.broker.memoryGroupOf(f.pid)).toBeUndefined();
    expect(f.broker.memoryGroupOf(child)).toBeDefined();
    expect(f.table.require(child).parentPid).toBe(f.pid);
    expect(f.workers).toHaveLength(2);
    expect(f.workers[1]!.stops).toBe(0);
  } finally {
    await f.close();
  }
});

test("a direct broker joins its exact accepted wrapper once through fatal pre-ack disposal", async () => {
  const entered = deferred();
  const released = deferred();
  let stops = 0;
  const f = await fixture({
    shared: true,
    wrap: (handle) => ({
      async terminate() {
        stops++;
        await handle.terminate();
        entered.resolve();
        await released.promise;
      },
    }),
  });
  let disposing: Promise<void> | undefined;
  const record = f.table.require(f.pid);
  try {
    expect((await f.stage(request({ executable: "host" }))).result).toBe(0);
    f.supervisor.kill(f.pid, 9);
    await entered.promise;
    expect(f.workers[0]!.stops).toBe(1);
    expect(f.broker.memoryGroups()[0]?.members).toBe(1);
    disposing = f.broker.dispose();
    expect(observeRecord(record.observation).read().kind).not.toBe("terminated");
    released.resolve();
    await disposing;
    await record.stopping?.complete;
    expect(stops).toBe(1);
    expect(f.broker.memoryGroups()).toEqual([]);
    expect(observeRecord(record.observation).read()).toEqual({ kind: "terminated" });
  } finally {
    released.resolve();
    await disposing;
    await f.close();
  }
});

test("a thread-kind caller cannot exec even without opaque worker metadata", async () => {
  const f = await fixture({ processKind: "thread" });
  try {
    expect(f.table.require(f.pid).processIdentity).toEqual({ pid: f.root.pid, parentPid: 0 });
    expect(() => f.caller.service.exec(f.pid, request())).toThrow(
      expect.objectContaining({ errno: ProcessErrno.NOTSUP }),
    );
    expect(f.table.require(f.pid).image.phase).toBe("current");
    expect(f.caller.service.cwd(f.pid)).toBe("/");
  } finally {
    await f.close();
  }
});

test("an undelivered logical thread blocks exec until owned no-consumer rollback", async () => {
  const f = await fixture();
  try {
    f.holdLaunches();
    const tid = f.caller.service.spawn(f.pid, {
      ...request({ cwd: "/" }),
      job: -1,
      processKind: "thread",
    });
    expect(f.table.get(tid)).toBeUndefined();
    const completion = f.caller.service.exec(f.pid, request());
    await f.flush(f.pid);
    await until(() => readExecCompletion(completion) !== null);
    expect(readExecCompletion(completion)!.result).toBe(-ProcessErrno.NOTSUP);
    // The page refuses the delivered payload and rolls the committed thread row back.
    await f.deliverLaunch(tid, (payload) => {
      (payload.request as { processKind: string }).processKind = "process";
    });
    expect(f.table.get(tid)).toBeUndefined();
    expect((await f.stage()).result).toBe(0);
  } finally {
    await f.close();
  }
});

test("collected logical siblings block exec through adapter stop and release unconsumed results", async () => {
  const stopping = deferred();
  const f = await fixture({ stop: () => stopping.promise });
  try {
    const tid = f.caller.service.spawn(f.pid, {
      ...request({ cwd: "/" }),
      job: -1,
      processKind: "thread",
    });
    await f.flush(f.pid);
    await f.supervisor.start(tid);
    const threadJob = f.supervisor.jobOf(tid);
    expect((await f.stage()).result).toBe(-ProcessErrno.NOTSUP);
    const worker = f.workers.find((w) => w.request.runtimeProcess?.pid === tid)!;
    worker.emit({ type: "exit", code: 0 });
    await until(() => f.supervisor.childExited(f.pid, tid));
    expect((await f.stage()).result).toBe(-ProcessErrno.NOTSUP);
    expect(f.supervisor.wait(f.pid, tid)?.code).toBe(0);
    expect(f.table.get(tid)).toBeUndefined();
    expect((await f.stage()).result).toBe(-ProcessErrno.NOTSUP);
    stopping.resolve();
    await until(() => f.supervisor.jobRetired(threadJob));
    const completed = f.caller.service.spawn(f.pid, {
      ...request({ cwd: "/" }),
      job: -1,
      processKind: "thread",
    });
    await f.flush(f.pid);
    await f.supervisor.start(completed);
    const completedJob = f.supervisor.jobOf(completed);
    f.workers
      .find((w) => w.request.runtimeProcess?.pid === completed)!
      .emit({ type: "exit", code: 0 });
    await until(() => f.supervisor.jobRetired(completedJob));
    expect(f.table.get(completed)!.result?.code).toBe(0);
    expect((await f.stage()).result).toBe(0);
  } finally {
    stopping.resolve();
    await f.close();
  }
});

test("pending thread acquisition and cancellation retain exec blockers until native cleanup", async () => {
  const acquiring = Promise.withResolvers<import("../proc/types.js").ProcessHandle>();
  const stopped = deferred();
  const f = await fixture();
  let starting: Promise<void> | undefined;
  try {
    f.registry.register("thread-pending", {
      module,
      adapter: "thread-pending",
      execution: { kind: "host", launch: () => acquiring.promise },
    });
    const tid = f.caller.service.spawn(f.pid, {
      ...request({ executable: "thread-pending", cwd: "/" }),
      job: -1,
      processKind: "thread",
    });
    await f.flush(f.pid);
    starting = f.supervisor.start(tid);
    const threadJob = f.supervisor.jobOf(tid);
    await until(() => f.table.require(tid).image.nativeAcquisition.kind === "invoked");
    expect((await f.stage()).result).toBe(-ProcessErrno.NOTSUP);
    f.supervisor.kill(tid, 9);
    expect((await f.stage()).result).toBe(-ProcessErrno.NOTSUP);
    acquiring.resolve({ terminate: () => stopped.promise });
    await starting;
    expect((await f.stage()).result).toBe(-ProcessErrno.NOTSUP);
    stopped.resolve();
    await until(() => f.supervisor.jobRetired(threadJob));
    expect((await f.stage()).result).toBe(0);
  } finally {
    acquiring.resolve({ terminate() {} });
    stopped.resolve();
    await starting;
    await f.close();
  }
});

test("postcommit old-image threads are rejected and successor admission reopens", async () => {
  const f = await fixture();
  try {
    const old = f.caller.service;
    expect((await f.stage()).result).toBe(0);
    // The signal reset commits the exec and drops the precommit rollback with it.
    expect(f.table.require(f.pid).replacement!.admission).toBeUndefined();
    expect(controlLoad(workerProcessState(f.broker.transportFor(f.pid)!).imageAdmission)).toBe(-1);
    expectStaleImage(() => old.requestSpawn(f.pid, threadRequest()));
    expect(() =>
      f.supervisor.reserveSpawn(f.pid, { ...request(), job: -1, processKind: "thread" }),
    ).toThrow(expect.objectContaining({ errno: ProcessErrno.SRCH }));
    f.workers[0]!.emit({ type: "replaced" });
    await until(() => f.workers.length === 2);
    const successor = f.client(f.workers[1]!.request.runtimeProcess!);
    expect(
      controlLoad(workerProcessState(f.workers[1]!.request.runtimeProcess!).imageAdmission),
    ).toBe(2);
    expectStaleImage(() => old.requestSpawn(f.pid, threadRequest()));
    const tid = successor.service.spawn(f.pid, threadRequest());
    await f.flush(f.pid);
    expect(f.table.require(tid).processIdentity).toEqual({ pid: f.pid, parentPid: f.root.pid });
  } finally {
    await f.close();
  }
});

/** The page refuses `pid`'s held thread payload, so the owner-committed row rolls back. */
async function rollbackThreadNotice(f: Awaited<ReturnType<typeof fixture>>, pid: number) {
  await f.deliverLaunch(pid, (payload) => {
    expect(workerProcessState(payload.transport).processIdentity).toEqual({
      pid: f.pid,
      parentPid: f.root.pid,
    });
    (payload.request as { processKind: string }).processKind = "process";
  });
  expect(f.table.get(pid)).toBeUndefined();
}

for (const generation of [1, 2]) {
  test(`exec commit closes admission before its final sibling scan in generation ${generation}`, async () => {
    const f = await fixture();
    try {
      if (generation === 2) await f.replace();
      const options: SupervisorOptions = Reflect.get(f.supervisor, "options");
      const commit = options.commitReplacement!;
      const admission = workerProcessState(f.broker.transportFor(f.pid)!).imageAdmission;
      let sibling = 0;
      f.holdLaunches();
      options.commitReplacement = (...args) => {
        options.commitReplacement = commit;
        expect(controlLoad(admission)).toBe(generation);
        // The owner commits the thread row before the exec's final sibling scan.
        sibling = f.caller.service.spawn(f.pid, {
          ...request({ cwd: "/" }),
          job: -1,
          processKind: "thread",
        });
        const closed = commit(...args);
        expect(controlLoad(admission)).toBe(-generation);
        return closed;
      };
      expect((await f.stage()).result).toBe(-ProcessErrno.NOTSUP);
      expect(sibling).toBeGreaterThan(f.pid);
      expect(f.table.require(f.pid).image.phase).toBe("current");
      expect(controlLoad(admission)).toBe(generation);
      expect(f.caller.service.cwd(f.pid)).toBe(generation === 1 ? "/" : "/next");
      const admittedAfterRollback = f.caller.service.spawn(f.pid, {
        ...request({ cwd: "/" }),
        job: -1,
        processKind: "thread",
      });
      await rollbackThreadNotice(f, sibling);
      await rollbackThreadNotice(f, admittedAfterRollback);
      expect((await f.stage()).result).toBe(0);
      expect(controlLoad(admission)).toBe(-generation);
    } finally {
      await f.close();
    }
  });
}

test("post-fence exec rollback in generation 1 reopens admission so parent setpgid still succeeds", async () => {
  const f = await fixture();
  try {
    const options: SupervisorOptions = Reflect.get(f.supervisor, "options");
    const commit = options.commitReplacement!;
    const childState = workerProcessState(f.broker.transportFor(f.pid)!);
    let sibling = 0;
    f.holdLaunches();
    options.commitReplacement = (...args) => {
      options.commitReplacement = commit;
      expect(controlLoad(childState.imageAdmission)).toBe(1);
      sibling = f.caller.service.spawn(f.pid, {
        ...request({ cwd: "/" }),
        job: -1,
        processKind: "thread",
      });
      const closed = commit(...args);
      expect(controlLoad(childState.imageAdmission)).toBe(-1);
      return closed;
    };
    expect((await f.stage()).result).toBe(-ProcessErrno.NOTSUP);
    expect(controlLoad(childState.imageAdmission)).toBe(1);
    expect(controlLoad(childState.execCommitted)).toBe(0);
    await rollbackThreadNotice(f, sibling);
    expect(await f.parent.service.setpgidAsync(f.root.pid, f.pid, f.pid)).toBe(0);
    expect(f.parent.service.getpgid(f.root.pid, f.pid)).toBe(f.pid);
    await f.replace();
    expect(controlLoad(childState.execCommitted)).toBe(1);
    expect(await f.parent.service.setpgidAsync(f.root.pid, f.pid, f.root.pid)).toBe(
      -ProcessErrno.ACCES,
    );
  } finally {
    await f.close();
  }
});

test("leader fatal default on supervisor signals a reserved thread with a held launch and prevents launch", async () => {
  const f = await fixture();
  try {
    const leaderState = workerProcessState(f.broker.transportFor(f.pid)!);
    expect(await f.parent.service.setpgidAsync(f.root.pid, f.pid, f.pid)).toBe(0);
    f.holdLaunches();
    const tid = f.caller.service.spawn(f.pid, {
      ...request({ cwd: "/" }),
      job: -1,
      processKind: "thread",
    });
    expect(f.table.get(tid)).toBeUndefined();
    const workersBefore = f.workers.length;
    setSignalDisposition(leaderState.signals.signalState, Signal.SIGTERM, SignalDisposition.HANDLE);
    expect(await f.parent.service.killGroupAsync(f.root.pid, f.pid, Signal.SIGTERM)).toBe(0);
    expect(readOutcome(leaderState.signals.outcome)).toBeNull();
    const threadExits: { readonly pid: number; readonly result: unknown }[] = [];
    const offExit = f.supervisor.onChildExit((event) => {
      if (event.pid === tid) threadExits.push(event);
    });
    try {
      f.supervisor.defaultSignal(f.pid, Signal.SIGTERM);
      const threadRow = directoryLogicalMembers(f.root.directory, f.pid).find(
        (member) => member.pid === tid,
      );
      expect(threadRow).toBeDefined();
      expect(readOutcome(threadRow!.signals.outcome)).toMatchObject({
        kind: "signaled",
        code: Signal.SIGTERM,
      });
      await f.deliverLaunch(tid);
      await until(() => threadExits.length > 0);
      expect(f.workers.length).toBe(workersBefore);
      expect(threadExits).toMatchObject([
        { pid: tid, result: { kind: "signaled", code: Signal.SIGTERM } },
      ]);
    } finally {
      offExit();
    }
  } finally {
    await f.close();
  }
});

test("typed thread published after leader fatal scan is signaled at admission even after leader row collection and slot reuse, while ordinary child still launches", async () => {
  const f = await fixture();
  try {
    const leaderTransport = f.broker.transportFor(f.pid)!;
    const leaderState = workerProcessState(leaderTransport);
    expect(await f.parent.service.setpgidAsync(f.root.pid, f.pid, f.pid)).toBe(0);
    setSignalDisposition(leaderState.signals.signalState, Signal.SIGTERM, SignalDisposition.HANDLE);
    expect(await f.parent.service.killGroupAsync(f.root.pid, f.pid, Signal.SIGTERM)).toBe(0);

    // Hold an owner admission unit (matching Turn P) across leader death, collection, and slot reuse.
    stampDirectoryAdmission(f.root.directory);
    let stampReleased = false;
    const releaseStamp = () => {
      if (stampReleased) return;
      stampReleased = true;
      releaseUnarmedDirectoryActive(f.root.directory);
    };
    try {
      // Leader claims SIGTERM, records fatalLogicalSignals, completes its sibling scan, and retires.
      const leaderJob = f.supervisor.jobOf(f.pid);
      f.supervisor.defaultSignal(f.pid, Signal.SIGTERM);
      await until(() => f.table.get(f.pid)?.result?.kind === "signaled");
      await until(() => f.supervisor.jobRetired(leaderJob));
      const workersBefore = f.workers.length;
      const brokerProcesses: {
        admitSpawned(
          transport: WorkerProcessTransport,
          spec: SpawnRequest,
          receipt: { attached: Promise<void>; registered(): void; open(): boolean },
        ): Promise<void>;
        pump(): void;
      } = Reflect.get(f.broker, "transport");
      const makeTransport = (
        reserved: ReturnType<typeof reserveDirectorySpawn>,
      ): WorkerProcessTransport => ({
        ...reserved,
        lifetime: createDirectoryLifetime(reserved.directory, reserved.pid),
        generation: 1,
        identity: f.root.identity,
        bindings: [],
        resources: [],
        cwd: "/",
        data: leaderTransport.data,
      });

      // Pre-publication race: publish thread AFTER leader's fatal scan (row outcome still null).
      const tid = 9001;
      const threadJob = 9101;
      const reservedThread = reserveDirectorySpawn(
        leaderTransport,
        tid,
        threadJob,
        f.pid,
        undefined,
        false,
        "independent",
        "thread",
        { pgid: f.pid, sid: f.root.pid },
      );
      expect(readOutcome(directoryState(reservedThread).signals.outcome)).toBeNull();

      // Ordinary child published after parent fatal signal (must still adopt and launch).
      const childPid = 9002;
      const childJob = 9102;
      const reservedChild = reserveDirectorySpawn(
        leaderTransport,
        childPid,
        childJob,
        f.pid,
        undefined,
        false,
        "independent",
        "process",
        { pgid: f.pid, sid: f.root.pid },
      );
      expect(readOutcome(directoryState(reservedChild).signals.outcome)).toBeNull();

      // Confirm, collect, return, and reuse leader's directory slot BEFORE tid's launch arrives.
      confirmDirectoryProcess(leaderTransport);
      collectDirectoryProcess(leaderTransport);
      returnDirectoryProcess(leaderTransport);
      const reusedSlot = reserveDirectorySpawn(
        f.root,
        9003,
        9103,
        f.root.pid,
        undefined,
        false,
        "independent",
        "process",
        { pgid: f.root.pid, sid: f.root.pid },
      );
      expect(reusedSlot.slot).toBe(leaderTransport.slot);

      const threadExits: { readonly pid: number; readonly result: unknown }[] = [];
      const offExit = f.supervisor.onChildExit((event) => {
        if (event.pid === tid) threadExits.push(event);
      });
      try {
        await brokerProcesses.admitSpawned(
          makeTransport(reservedThread),
          { ...request({ cwd: "/" }), job: -1, processKind: "thread", fds: [] },
          {
            attached: Promise.resolve(),
            registered: releaseStamp,
            open: () => true,
          },
        );
        await until(() => threadExits.length > 0);
        expect(f.workers.length).toBe(workersBefore);
        // Preserves exact SIGTERM (143), never degrades to SIGKILL (137) after slot reuse.
        expect(threadExits).toMatchObject([
          { pid: tid, result: { kind: "signaled", code: Signal.SIGTERM, status: 143 } },
        ]);
        // Leader was already collected and removed from table; releasing stamp + pump prunes fatal entry.
        brokerProcesses.pump();
        const retirement: { fatalLogicalSignal(pid: number): number | undefined } = Reflect.get(
          f.supervisor,
          "retirement",
        );
        expect(retirement.fatalLogicalSignal(f.pid)).toBeUndefined();
      } finally {
        offExit();
      }

      // Control: ordinary child still adopts and constructs a Worker.
      await brokerProcesses.admitSpawned(
        makeTransport(reservedChild),
        { ...request({ cwd: "/" }), job: -1, processKind: "process", fds: [] },
        {
          attached: Promise.resolve(),
          registered() {},
          open: () => true,
        },
      );
      await until(() => f.workers.length === workersBefore + 1);
      expect(f.workers.length).toBe(workersBefore + 1);
    } finally {
      releaseStamp();
    }
  } finally {
    await f.close();
  }
});

test("guest-side fatal exit racing a typed thread launch notice is reconciled before launch", async () => {
  const f = await fixture();
  try {
    const leaderState = workerProcessState(f.broker.transportFor(f.pid)!);
    f.holdLaunches();
    const tid = f.caller.service.spawn(f.pid, {
      ...request({ cwd: "/" }),
      job: -1,
      processKind: "thread",
    });
    const workersBefore = f.workers.length;
    const threadRow = directoryLogicalMembers(f.root.directory, f.pid).find(
      (member) => member.pid === tid,
    );
    expect(threadRow).toBeDefined();
    expect(readOutcome(threadRow!.signals.outcome)).toBeNull();

    // Simulate a guest worker claiming SIGTERM whose sibling scan missed a racing thread row.
    claimOutcome(leaderState.signals.outcome, { kind: "signaled", code: Signal.SIGTERM });
    const threadExits: { readonly pid: number; readonly result: unknown }[] = [];
    const offExit = f.supervisor.onChildExit((event) => {
      if (event.pid === tid) threadExits.push(event);
    });
    try {
      await f.deliverLaunch(tid);
      await until(() => threadExits.length > 0);
      expect(f.workers.length).toBe(workersBefore);
      expect(threadExits).toMatchObject([
        { pid: tid, result: { kind: "signaled", code: Signal.SIGTERM } },
      ]);
    } finally {
      offExit();
    }
  } finally {
    await f.close();
  }
});

test("row-local thread kill followed by normal leader exit does not poison an in-flight thread spawn from that parent", async () => {
  const f = await fixture();
  try {
    const thread1 = f.caller.service.spawn(f.pid, {
      ...request({ cwd: "/" }),
      job: -1,
      processKind: "thread",
    });
    await f.flush(f.pid);
    await until(() => f.workers.length === 2);
    const thread1Client = f.client(f.workers[1]!.request.runtimeProcess!);

    // Thread1 spawns thread2 while leader is live; launch notice stays in flight.
    f.holdLaunches();
    const thread2 = thread1Client.service.spawn(thread1, {
      ...request({ cwd: "/" }),
      job: -1,
      processKind: "thread",
    });
    const workersBefore = f.workers.length;

    // Kill thread1 row-locally while leader is live (must NOT mark logical process fatal).
    f.supervisor.kill(thread1, Signal.SIGKILL);
    await until(() => f.table.get(thread1)?.result?.kind === "signaled");
    expect(readOutcome(f.table.require(f.pid).outcome)).toBeNull();

    // Leader then exits normally before thread2's launch notice arrives.
    f.workers[0]!.emit({ type: "exit", code: 0 });
    await until(() => f.table.get(f.pid)?.result?.kind === "exited");

    // Thread2 must NOT inherit thread1's old row-local SIGKILL; it launches normally.
    await f.deliverLaunch(thread2);
    await until(() => f.workers.length === workersBefore + 1);
    expect(readOutcome(f.table.require(thread2).outcome)).toBeNull();
    expect(f.workers.length).toBe(workersBefore + 1);
  } finally {
    await f.close();
  }
});

test("delayed host reconciliation of a guest thread-local exit after normal leader exit spares surviving and in-flight siblings", async () => {
  const f = await fixture();
  try {
    const { thread1, thread2, thread1Client } = await spawnSiblingThreads(f);

    // Thread1 starts spawning thread3; launch notice stays in flight.
    f.holdLaunches();
    const thread3 = thread1Client.service.spawn(thread1, {
      ...request({ cwd: "/" }),
      job: -1,
      processKind: "thread",
    });
    const workersBefore = f.workers.length;

    // Guest-side exit on thread1 while leader is genuinely live records row-local scope.
    const thread1Exits: { readonly pid: number; readonly result: unknown }[] = [];
    const exitOrder: number[] = [];
    const offExit = f.supervisor.onChildExit((event) => {
      if (event.pid === f.pid || event.pid === thread1) exitOrder.push(event.pid);
      if (event.pid === thread1) thread1Exits.push(event);
    });
    try {
      expect(thread1Client.service.exit({ kind: "signaled", code: Signal.SIGKILL })).toMatchObject({
        kind: "signaled",
        code: Signal.SIGKILL,
      });
      expect(thread1Exits).toEqual([]);
      expect(readOutcome(f.table.require(f.pid).outcome)).toBeNull();
      expect(readOutcome(f.table.require(thread2).outcome)).toBeNull();

      // Leader exits normally BEFORE the page reconciles thread1's delayed outcome.
      f.workers[0]!.emit({ type: "exit", code: 0 });
      await until(() => f.table.get(f.pid)?.result?.kind === "exited");

      // Delivering thread3 runs broker.pump(), reconciling thread1's delayed SIGKILL after leader exit.
      await f.deliverLaunch(thread3);
      await until(() => f.workers.length === workersBefore + 1);
      await until(() => thread1Exits.length > 0);
      expect(exitOrder).toEqual([f.pid, thread1]);
      expect(thread1Exits).toMatchObject([
        { pid: thread1, result: { kind: "signaled", code: Signal.SIGKILL } },
      ]);
      expect(readOutcome(f.table.require(thread2).outcome)).toBeNull();
      expect(readOutcome(f.table.require(thread3).outcome)).toBeNull();
      const retirement: { fatalLogicalSignal(pid: number): number | undefined } = Reflect.get(
        f.supervisor,
        "retirement",
      );
      expect(retirement.fatalLogicalSignal(f.pid)).toBeUndefined();
    } finally {
      offExit();
    }
  } finally {
    await f.close();
  }
});

async function spawnSiblingThreads(f: Awaited<ReturnType<typeof fixture>>) {
  const thread1 = f.caller.service.spawn(f.pid, {
    ...request({ cwd: "/" }),
    job: -1,
    processKind: "thread",
  });
  const thread2 = f.caller.service.spawn(f.pid, {
    ...request({ cwd: "/" }),
    job: -1,
    processKind: "thread",
  });
  await f.flush(f.pid);
  await until(() => f.workers.length === 3);
  return { thread1, thread2, thread1Client: f.client(f.workers[1]!.request.runtimeProcess!) };
}

test("atomic outcome-word signal scope survives pause immediately after claim before normal leader exit", async () => {
  const f = await fixture();
  try {
    const { thread1, thread2, thread1Client } = await spawnSiblingThreads(f);
    const thread1Record = f.table.require(thread1);
    const thread2Record = f.table.require(thread2);
    expect(isLocalSignalScopeFor(thread1Client.service, thread1)).toBe(true);
    expect(isLocalSignalScopeFor(f.supervisor, thread1)).toBe(true);

    // Claim SIGKILL atomically with row-local scope and pause immediately after the CAS,
    // without running completeSelectedOutcome or any second shared-memory write.
    const delivery = requestSignal(
      thread1Record,
      Signal.SIGKILL,
      isLocalSignalScopeFor(thread1Client.service, thread1),
    );
    expect(delivery.action).toBe("default");
    expect(readOutcomeLocalSignal(thread1Record.outcome)).toBe(true);
    expect(observeRecord(thread1Record.observation).read()).toEqual({
      kind: "selected",
      result: { kind: "signaled", code: Signal.SIGKILL, status: 137 },
    });

    // Leader exits normally before the page reconciles thread1's already-visible outcome.
    f.workers[0]!.emit({ type: "exit", code: 0 });
    await until(() => f.table.get(f.pid)?.result?.kind === "exited");
    expect(isLocalSignalScopeFor(f.supervisor, thread1)).toBe(false);

    // Page reconciles thread1's already-visible outcome: thread2 must survive.
    f.supervisor.defaultSignal(thread1, Signal.SIGKILL);
    await until(() => thread1Record.result?.kind === "signaled");
    expect(readOutcome(thread2Record.outcome)).toBeNull();
    expect(thread2Record.result).toBeNull();
    const retirement: { fatalLogicalSignal(pid: number): number | undefined } = Reflect.get(
      f.supervisor,
      "retirement",
    );
    expect(retirement.fatalLogicalSignal(f.pid)).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("competing row-local thread death and process-wide leader SIGTERM preserve SIGTERM for surviving siblings", async () => {
  const f = await fixture();
  try {
    const { thread1, thread2 } = await spawnSiblingThreads(f);
    const thread1Record = f.table.require(thread1);
    const thread2Record = f.table.require(thread2);

    // Thread1 claims a row-local SIGKILL while leader is live, then leader claims SIGTERM.
    claimOutcome(
      thread1Record.outcome,
      { kind: "signaled", code: Signal.SIGKILL },
      undefined,
      undefined,
      true,
    );
    claimOutcome(f.table.require(f.pid).outcome, { kind: "signaled", code: Signal.SIGTERM });

    // Reconciling thread1 first must neither kill thread2 nor record SIGKILL as logical-wide
    // (terminateLogicalSiblings runs synchronously inside defaultSignal -> finish -> complete).
    f.supervisor.defaultSignal(thread1, Signal.SIGKILL);
    expect(readOutcome(thread2Record.outcome)).toBeNull();
    const retirement: { fatalLogicalSignal(pid: number): number | undefined } = Reflect.get(
      f.supervisor,
      "retirement",
    );
    expect(retirement.fatalLogicalSignal(f.pid)).toBeUndefined();

    // Reconciling leader next terminates thread2 with SIGTERM (143), not SIGKILL (137).
    f.supervisor.defaultSignal(f.pid, Signal.SIGTERM);
    await until(
      () => thread1Record.result?.kind === "signaled" && thread2Record.result?.kind === "signaled",
    );
    expect(thread2Record.result).toEqual({ kind: "signaled", code: Signal.SIGTERM, status: 143 });
    expect(retirement.fatalLogicalSignal(f.pid)).toBe(Signal.SIGTERM);
  } finally {
    await f.close();
  }
});

test("process-wide termination winning a thread outcome over a racing local claim stays process-wide", async () => {
  const f = await fixture();
  try {
    const { thread1, thread2 } = await spawnSiblingThreads(f);
    const thread1Record = f.table.require(thread1);
    const thread2Record = f.table.require(thread2);

    f.workers[0]!.emit({ type: "exit", code: 0 });
    await until(() => f.table.get(f.pid)?.result?.kind === "exited");

    // Process-wide SIGTERM wins thread1's outcome before a racing row-local SIGKILL CAS runs.
    expect(terminateSignal(thread1Record, Signal.SIGTERM)).toBe(true);
    const loser = claimOutcome(
      thread1Record.outcome,
      { kind: "signaled", code: Signal.SIGKILL },
      undefined,
      undefined,
      true,
    );
    expect(loser).toEqual({ kind: "signaled", code: Signal.SIGTERM, status: 143 });
    expect(readOutcomeLocalSignal(thread1Record.outcome)).toBe(false);

    f.supervisor.defaultSignal(thread1, Signal.SIGTERM);
    await until(() => thread2Record.result?.kind === "signaled");
    expect(thread2Record.result).toEqual({ kind: "signaled", code: Signal.SIGTERM, status: 143 });
  } finally {
    await f.close();
  }
});

test("plain singleton exec ignores an unrelated pending directory admission", async () => {
  const f = await fixture();
  const release = beginDirectoryAdmission(f.root.directory);
  try {
    expect((await f.stage()).result).toBe(0);
    expect(f.table.require(f.pid).image.phase).toBe("retiring");
  } finally {
    release();
    await f.close();
  }
});

test("shared caller exec preserves its directory-wide admission guard and rollback", async () => {
  const f = await fixture({ shared: true });
  const admission = workerProcessState(f.broker.transportFor(f.pid)!).imageAdmission;
  const release = beginDirectoryAdmission(f.root.directory);
  try {
    expect((await f.stage(request({ executable: "host" }))).result).toBe(-ProcessErrno.NOTSUP);
    expect(controlLoad(admission)).toBe(1);
    expect(f.table.require(f.pid).image.phase).toBe("current");
    expect(f.caller.service.cwd(f.pid)).toBe("/");
    release();
    expect((await f.stage(request({ executable: "host" }))).result).toBe(0);
  } finally {
    release();
    await f.close();
  }
});

/**
 * An old-image request after the exec commit is refused before it publishes: the owner retired
 * that image's port and would drop it without a reply.
 */
function expectStaleImage(spawn: () => OwnerSpawnTicket) {
  expect(spawn).toThrow(expect.objectContaining({ errno: ProcessErrno.SRCH }));
}

const threadRequest = () => ({ ...request({ cwd: "/" }), job: -1, processKind: "thread" as const });

/** A thread spawn right after the exec commit closed the image's admission. */
function spawnAfterExecCommit(f: Awaited<ReturnType<typeof fixture>>, refused: number[]) {
  const options: SupervisorOptions = Reflect.get(f.supervisor, "options");
  const commit = options.commitReplacement!;
  const admission = workerProcessState(f.broker.transportFor(f.pid)!).imageAdmission;
  options.commitReplacement = (...args) => {
    options.commitReplacement = commit;
    expect(controlLoad(admission)).toBe(1);
    const closed = commit(...args);
    expect(controlLoad(admission)).toBe(-1);
    // The commit retired the image's owner port, so the thread request publishes nothing.
    expectStaleImage(() => f.caller.service.requestSpawn(f.pid, threadRequest()));
    refused.push(f.pid);
    expect(f.notices).toHaveLength(0);
    return closed;
  };
}

test("exec closes thread admission before publication and admits only the successor generation", async () => {
  const f = await fixture();
  try {
    const refused: number[] = [];
    spawnAfterExecCommit(f, refused);
    const admission = workerProcessState(f.broker.transportFor(f.pid)!).imageAdmission;
    expect((await f.stage()).result).toBe(0);
    expect(controlLoad(admission)).toBe(-1);
    const old = f.caller.service;
    f.workers[0]!.emit({ type: "replaced" });
    await until(() => f.workers.length === 2);
    const transport = f.workers[1]!.request.runtimeProcess!;
    expect(transport.generation).toBe(2);
    expect(controlLoad(admission)).toBe(2);
    expectStaleImage(() => old.requestSpawn(f.pid, threadRequest()));
    const successor = f.client(transport);
    const tid = successor.service.spawn(f.pid, threadRequest());
    await f.flush(f.pid);
    expect(f.table.require(tid).processIdentity).toEqual({ pid: f.pid, parentPid: f.root.pid });
    expect(refused).toEqual([f.pid]);
  } finally {
    await f.close();
  }
});

// docs/host-abi.md, "Stop polling": a guest polling signal(0, 4) must see a stop before its
// worker is terminated, because terminate() alone never stops a busy Wasm thread on iOS.
test("SIGKILL is selected before terminate(), except for an exec-replaced image", async () => {
  const handles: import("../proc/types.js").ProcessHandle[] = [];
  const atTerminate: unknown[] = [];
  let outcome = (): unknown => undefined;
  const f = await fixture({
    stop: () => {
      atTerminate.push(outcome());
    },
    wrap: (handle) => {
      handles.push(handle);
      return handle;
    },
  });
  outcome = () => readOutcome(f.table.require(f.pid).outcome);
  try {
    const replaced = f.replace();
    // The old image left guest code through its exec call; the process lives on. Checked at
    // the old worker's terminate(), before the replacement could stall on a wrong outcome.
    await until(() => atTerminate.length > 0);
    expect(atTerminate).toEqual([null]);
    await replaced;
    expect(outcome()).toBeNull();
    // A direct physical stop of the live replacement, with no outcome selected yet.
    const stopping = handles.at(-1)!.terminate();
    await until(() => outcome() !== null);
    f.workers.at(-1)!.emit({ type: "exit", code: 137, signal: 9 });
    await stopping;
    expect(atTerminate[1]).toMatchObject({ kind: "signaled", code: 9 });
  } finally {
    await f.close();
  }
});

// docs/host-abi.md, "Stop polling": terminate() landing while a guest still calls host imports
// in a loop can crash a WebKit page, so a started guest gets a bounded time to unwind first.
async function stopTimed(options: { shared?: boolean; stop?: () => void; unwinds?: boolean } = {}) {
  const handles: import("../proc/types.js").ProcessHandle[] = [];
  const f = await fixture({
    unwinds: false,
    ...options,
    wrap: (handle) => {
      handles.push(handle);
      return handle;
    },
  });
  const worker = f.workers.at(-1)!;
  const stop = () => Promise.resolve(handles.at(-1)!.terminate());
  return { f, worker, stop };
}

test("a physical stop selects SIGKILL, then terminates only after the guest reported exit", async () => {
  const { f, worker, stop } = await stopTimed();
  try {
    const stopping = stop();
    await until(() => readOutcome(f.table.require(f.pid).outcome) !== null);
    await Bun.sleep(20);
    // The guest is still unwinding: no terminate() yet.
    expect(worker.stops).toBe(0);
    worker.emit({ type: "exit", code: 137, signal: 9 });
    await stopping;
    expect(worker.stops).toBe(1);
  } finally {
    await f.close();
  }
});

test("a started guest that never reports exit is still terminated after the bounded wait", async () => {
  const { f, worker, stop } = await stopTimed();
  const timers = unwindTimers({ hold: true });
  try {
    const stopping = stop();
    await until(() => timers.held() === 1);
    await Bun.sleep(0);
    // The broker is waiting for the guest: no terminate() before the wait runs out.
    expect(worker.stops).toBe(0);
    timers.expire();
    await stopping;
    expect(worker.stops).toBe(1);
    // Control for the parked test below: a real wait schedules one unwind timer.
    expect(timers.count()).toBe(1);
  } finally {
    timers.restore();
    await f.close();
  }
});

test("a group member parked in its futex wait is terminated without the wait", async () => {
  const closedAtTerminate: number[] = [];
  let cells: Int32Array | undefined;
  const { f, worker, stop } = await stopTimed({
    shared: true,
    stop: () => {
      if (cells) closedAtTerminate.push(Atomics.load(cells, WAIT_CLOSED));
    },
  });
  try {
    // A published wait record (odd epoch): SIGKILL does not wake it, so the stop goes straight
    // to terminate(). The record must already be closed then, so a timed or sibling wake before
    // terminate() takes effect throws instead of resuming guest code.
    cells = new Int32Array(worker.request.memoryGroup!.reply);
    Atomics.store(cells, WAIT_EPOCH, 1);
    const timers = unwindTimers();
    try {
      const stopping = stop();
      await until(() => worker.stops === 1);
      await stopping;
      // The wait was skipped, not just run out: no unwind timer was ever scheduled.
      expect(timers.count()).toBe(0);
    } finally {
      timers.restore();
    }
    expect(closedAtTerminate).toEqual([1]);
  } finally {
    await f.close();
  }
});

test("a group member that is not parked has its wait record closed by the stop", async () => {
  const closedAtTerminate: number[] = [];
  let cells: Int32Array | undefined;
  const { f, worker, stop } = await stopTimed({
    shared: true,
    stop: () => {
      if (cells) closedAtTerminate.push(Atomics.load(cells, WAIT_CLOSED));
    },
  });
  try {
    // Even epoch: not parked. The record is closed anyway, so a member that reaches its futex
    // wait after the stop signal throws instead of parking, and the stop waits for its report.
    cells = new Int32Array(worker.request.memoryGroup!.reply);
    const stopping = stop();
    await until(() => Atomics.load(cells!, WAIT_CLOSED) === 1);
    expect(worker.stops).toBe(0);
    worker.emit({ type: "exit", code: 137, signal: 9 });
    await stopping;
    expect(closedAtTerminate).toEqual([1]);
  } finally {
    await f.close();
  }
});

// A physical stop revokes the filesystem in its quiesce fence. A guest that saw the revocation
// before any outcome would exit 1, so SIGKILL is selected before the fence runs.
test("a physical stop whose SIGKILL publication throws still terminates the worker", async () => {
  const { f, worker, stop } = await stopTimed();
  const failure = new Error("injected signal publication failure");
  const signals: { publishStopSignal(pid: number): void } = Reflect.get(f.broker, "signals");
  const publish = spyOn(signals, "publishStopSignal");
  publish.mockImplementation(() => {
    throw failure;
  });
  try {
    const stopping = stop();
    await until(() => publish.mock.calls.length > 0);
    // No SIGKILL was selected, so the stop waits for the guest's report; give it one.
    worker.emit({ type: "exit", code: 0 });
    await stopping;
    expect(worker.stops).toBe(1);
    expect(f.diagnostics).toContain(failure);
  } finally {
    publish.mockRestore();
    await f.close();
  }
});

// The fixture's fake guest stands in for one polling its outcome: it may report exit only for a
// SIGKILL the stop actually published, or a lost publication would pass unnoticed.
for (const publication of ["published", "disabled"] as const)
  test(`the fake guest reports exit only for a published SIGKILL (${publication})`, async () => {
    const { f, worker, stop } = await stopTimed({ unwinds: true });
    const signals: { publishStopSignal(pid: number): void } = Reflect.get(f.broker, "signals");
    const publish = spyOn(signals, "publishStopSignal");
    if (publication === "disabled") publish.mockImplementation(() => {});
    const timers = unwindTimers({ hold: true });
    try {
      const stopping = stop();
      await until(() => timers.held() === 1);
      if (publication === "published") {
        // The guest's report ends the wait; the held unwind timer never has to run out.
        await until(() => worker.stops === 1);
        await stopping;
        expect(worker.stops).toBe(1);
        expect(readOutcome(f.table.require(f.pid).outcome)).toMatchObject({
          kind: "signaled",
          code: 9,
        });
        return;
      }
      await Bun.sleep(20);
      expect(readOutcome(f.table.require(f.pid).outcome)).toBeNull();
      expect(worker.stops).toBe(0);
      timers.expire();
      await stopping;
      expect(worker.stops).toBe(1);
    } finally {
      timers.restore();
      publish.mockRestore();
      await f.close();
    }
  });

// A direct stop of a successor that never claimed its bootstrap retires the image without joining
// its filesystem sections. The fake guest must not claim the bootstrap on the broker's stack
// while it checks for an outcome to report.
test("a direct stop of an unstarted successor retires it without joining its sections", async () => {
  let joined = false;
  let successor: { request: RuntimeWorkerRequest } | undefined;
  const handles: import("../proc/types.js").ProcessHandle[] = [];
  const f = await fixture({
    claims: (index) => index === 0,
    quiesce(identity) {
      if (identity.sections === successor?.request.filesystem.sections) joined = true;
    },
    wrap: (handle) => {
      handles.push(handle);
      return handle;
    },
  });
  try {
    await f.replace();
    successor = f.workers.at(-1)!;
    await handles.at(-1)!.terminate();
    expect(f.workers.at(-1)!.stops).toBe(1);
    expect(joined).toBe(false);
  } finally {
    await f.close();
  }
});

// Bun abandons a timed-out test without running its `finally`. The first test below leaves its
// fixture and timer spy in place the same way; the second must still start from the real globals.
const realSetTimeout = globalThis.setTimeout;
test("an abandoned fixture and timer spy stay installed until the test ends", async () => {
  await fixture();
  unwindTimers();
  expect(globalThis.Worker).not.toBe(realGlobalWorker);
  expect(globalThis.setTimeout).not.toBe(realSetTimeout);
});

test("the next test after an abandoned fixture gets the real Worker, setTimeout and owner", async () => {
  expect(globalThis.Worker).toBe(realGlobalWorker);
  expect(globalThis.setTimeout).toBe(realSetTimeout);
  // Its first spawn blocks on a real owner Worker; a fake one would never answer.
  const f = await fixture();
  try {
    expect(f.table.get(f.pid)).toBeDefined();
  } finally {
    await f.close();
  }
});

test("a physical stop selects SIGKILL before its quiesce fence revokes the process", async () => {
  const atQuiesce: unknown[] = [];
  let outcome = (): unknown => undefined;
  const handles: import("../proc/types.js").ProcessHandle[] = [];
  const f = await fixture({
    quiesce: () => {
      atQuiesce.push(outcome());
    },
    wrap: (handle) => {
      handles.push(handle);
      return handle;
    },
  });
  outcome = () => readOutcome(f.table.require(f.pid).outcome);
  try {
    const stopping = handles.at(-1)!.terminate();
    await until(() => atQuiesce.length > 0);
    expect(atQuiesce[0]).toMatchObject({ kind: "signaled", code: 9 });
    f.workers.at(-1)!.emit({ type: "exit", code: 137, signal: 9 });
    await stopping;
  } finally {
    await f.close();
  }
});

/**
 * Counts the broker's unwind waits: setTimeout calls with STOP_UNWIND_MS (1000). With `hold`, an
 * unwind timer is kept until `expire()` instead of being scheduled, so a test decides when the
 * wait runs out. `restore()` expires any timer still held, so a stop the test gave up on still
 * ends and closing its fixture does not wait on it. The spy is restored even if the test is
 * abandoned.
 */
function unwindTimers(options: { hold?: boolean } = {}) {
  const schedule = globalThis.setTimeout;
  const held: (() => void)[] = [];
  const spy = spyOn(globalThis, "setTimeout");
  if (options.hold)
    spy.mockImplementation(((callback: () => void, delay?: number) => {
      if (delay !== 1000) return schedule(callback, delay);
      held.push(callback);
      return schedule(() => {}, 0);
    }) as typeof setTimeout);
  const expire = () => {
    for (const callback of held.splice(0)) callback();
  };
  const cleanup = () => {
    spy.mockRestore();
    expire();
  };
  const disarm = onAbandonedTest(cleanup);
  const restore = () => {
    cleanup();
    disarm();
  };
  return {
    count: () => spy.mock.calls.filter((call) => call[1] === 1000).length,
    held: () => held.length,
    expire,
    restore,
  };
}

/** The guest image's attachment join, through the production broker's owner host. */
function guestJoin(f: Awaited<ReturnType<typeof fixture>>) {
  const owners: { readonly host: ProcessOwnerHost } = Reflect.get(f.broker, "owners");
  const images: object = Reflect.get(f.broker, "images");
  const children: unknown = Reflect.get(images, "children");
  if (!(children instanceof Map)) throw new Error("missing child ownership map");
  const key: unknown = Reflect.get(children.get(f.pid) as object, "ownerImage");
  if (typeof key !== "number") throw new Error("the guest image has no owner registration");
  const joins = owners.host.joins;
  const join = () =>
    (Reflect.get(joins, "joins") as Map<number, { drain?: unknown; portThrough: number }>).get(key);
  const worker = f.workers.at(-1)!;
  return { joins, key, join, worker, channel: worker.request.processOwner! };
}

// The production stop: the kill retires the image, whose image-settled reaches the page before
// the physical stop; ProcessImages then drains the fenced image's port before terminate().
test("a stopped image's counted attachment that arrives during its drain is dispatched before terminate()", async () => {
  const atTerminate: number[] = [];
  let probe = (): number => -1;
  const f = await fixture({ stop: () => void atTerminate.push(probe()) });
  try {
    const { join, worker, channel } = guestJoin(f);
    probe = () => join()?.portThrough ?? -1;
    const lane = new OwnerRequestLane({ lane: channel.lane, body: channel.body }, channel.doorbell);
    const id = lane.nextId;
    // Counted now; on the port only once the stop drains, as a slow delivery would be.
    lane.markAttached(id);
    const posting = setInterval(() => {
      if (!join()?.drain) return;
      clearInterval(posting);
      channel.attachments.postMessage({ type: "attach", id, attachment: { entries: [] } });
    }, 0);
    f.supervisor.kill(f.pid, 9);
    worker.emit({ type: "exit", code: 137, signal: 9 });
    await until(() => worker.stops === 1);
    clearInterval(posting);
    expect(atTerminate).toEqual([id]);
  } finally {
    await f.close();
  }
});

test("a stopped image's counted attachment that never arrives is refused at once after terminate()", async () => {
  const f = await fixture();
  try {
    const { joins, key, worker, channel } = guestJoin(f);
    const lane = new OwnerRequestLane({ lane: channel.lane, body: channel.body }, channel.doorbell);
    const id = lane.nextId;
    // Counted, then lost: an engine dropped it when the Worker was terminated.
    lane.markAttached(id);
    lane.announce();
    const payload = joins.payload(key, id, true).then(
      () => "delivered",
      (error: unknown) => error,
    );
    f.supervisor.kill(f.pid, 9);
    worker.emit({ type: "exit", code: 137, signal: 9 });
    // Within the test's hang cap, far below the 60 s loss backstop.
    expect(await payload).toMatchObject({ errno: ProcessErrno.SRCH });
    await until(() => !joins.has(key));
    expect(f.diagnostics.filter((error) => String(error).includes("attachment port lost"))).toEqual(
      [],
    );
  } finally {
    await f.close();
  }
});

/** Whether the owner host's page side still holds pipe `id` for the owner's directory. */
function ownerHoldsPipe(f: Awaited<ReturnType<typeof fixture>>, id: string): boolean {
  const owners: { readonly host: ProcessOwnerHost } = Reflect.get(f.broker, "owners");
  const holds: Map<number, Map<string, unknown>> = Reflect.get(owners.host, "ownerPipes");
  return Array.from(holds.values()).some((pipes) => pipes.has(id));
}

/** A charged root pipe whose both ends a guest child inherits; the parent drops its own. */
async function childOwnedPipe(
  f: Awaited<ReturnType<typeof fixture>>,
  values: WeakMap<object, { readonly id: number }>,
) {
  const [reader, writer] = f.parent.host.createPipe();
  const original = writer.handle().buffer;
  const charge = values.get(original)?.id;
  const read = f.parent.fds.open(reader, 0n, 0n);
  const write = f.parent.fds.open(writer, 0n, 0n);
  // Asynchronous: the owner waits on this page to dispatch the pipe's notice.
  const pid = await f.parent.service.spawnAsync(f.root.pid, {
    ...request({ cwd: "/" }),
    job: -1,
    fds: [
      { parent: read, child: 0 },
      { parent: write, child: 1 },
    ],
  });
  await f.broker.admitted(pid);
  f.parent.fds.close(read);
  f.parent.fds.close(write);
  const worker = f.workers.find((candidate) => candidate.request.runtimeProcess?.pid === pid)!;
  const transport = worker.request.runtimeProcess!;
  const ends = transport.resources as { endpoint: PipeEndpointHandle }[];
  return { id: writer.handle().id, charge, original: new WeakRef(original), ends, transport };
}

test("a page-held image's pipe stays charged while its child maps it after the parent drops it", async () => {
  const ledger = new SharedMemoryLedger(testSharedMemory);
  const values: WeakMap<object, { readonly id: number }> = Reflect.get(ledger, "values");
  const holders: Map<number, unknown> = Reflect.get(ledger, "holders");
  const f = await fixture({
    reservations: ledger.openRuntime(testSharedMemory),
    chargeRootPipes: true,
  });
  try {
    const pipe = await childOwnedPipe(f, values);
    expect(pipe.charge).toBeNumber();
    // The child's ring came through the attachment port as a clone of the page's original.
    for (const { endpoint } of pipe.ends) {
      expect(endpoint.buffer).not.toBe(pipe.original.deref());
      expect(values.get(endpoint.buffer)?.id).toBe(pipe.charge!);
    }
    // The owner's directory maps the pipe too: the page holds it for the owner.
    expect(ownerHoldsPipe(f, pipe.id)).toBe(true);
    expect(await collectGarbage(() => pipe.original.deref() === undefined)).toBe(true);
    expect(holders.has(pipe.charge!)).toBe(true);
    // The child, importing its descriptors as its guest would, still writes and reads.
    const child = f.client(pipe.transport);
    const reader = child.fds.get(0)!.resource as PipeEndpoint;
    const writer = child.fds.get(1)!.resource as PipeEndpoint;
    expect(writer.tryWrite([new TextEncoder().encode("live")])).toBe(4);
    const bytes = new Uint8Array(4);
    const admission: { pump(): void } = Reflect.get(f.broker, "transport");
    let read = 0;
    await until(() => {
      admission.pump();
      read = reader.tryRead([bytes]);
      return read !== -ProcessErrno.AGAIN;
    });
    expect(read).toBe(4);
    expect(new TextDecoder().decode(bytes)).toBe("live");
    // Once the child closes it, the pipe retires and the owner's hold ends.
    child.fds.close(0);
    child.fds.close(1);
    await until(() => !ownerHoldsPipe(f, pipe.id));
  } finally {
    await f.close();
  }
});
