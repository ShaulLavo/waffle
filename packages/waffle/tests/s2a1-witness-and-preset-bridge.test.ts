import { expect, test } from "bun:test";
import { AttachmentJoins } from "../browser/process-broker/spawn-attachments.js";
import { SpawnReceipts } from "../browser/process-broker/spawn-receipts.js";
import { DescriptorTable } from "../core/descriptors.js";
import { controlLoad, packedControl } from "../proc/control.js";
import {
  activateDirectoryTerminalCredit,
  armDirectoryStampUnit,
  createDirectoryLifetime,
  directorySlots,
  directoryState,
  findDirectoryJob,
  publishReservedDirectoryRow,
  releaseDirectoryStampUnit,
  reserveDirectoryForkRow,
  reserveDirectoryProcess,
  reserveDirectoryTerminalCredit,
  stampDirectoryAdmission,
} from "../proc/directory.js";
import { KERNEL_FIFO_HOLDER_PID, ProcessIdentityAllocator } from "../proc/identity.js";
import { captureProcessObserver, createPresetDirectoryObservation } from "../proc/observation.js";
import { claimOutcome, readOutcome, startStatus } from "../proc/outcome.js";
import { allocateOwnerRequestArea, OwnerLaneView } from "../proc/owner/lane.js";
import { OwnerPipeDirectory } from "../proc/owner/pipe-directory.js";
import {
  serveSpawn,
  type OwnerImage,
  type OwnerLaunchPayload,
  type OwnerPresetOutcomePayload,
} from "../proc/owner/spawn.js";
import { PipeController, type PipeReservation } from "../proc/pipes.js";
import { PipePublicationRegistry } from "../proc/pipe/registry.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { START_DIAGNOSTIC_WORDS } from "../proc/start-diagnostic.js";
import { ProcessSupervisor } from "../proc/supervisor.js";
import { ProcessTable } from "../proc/table.js";
import { TtyController } from "../proc/tty/controller.js";
import { createLogicalStopStore } from "../proc/owner/stop.js";
import { allocateTtyTable } from "../proc/tty/table.js";
import { ProcessErrno, ProcessError, type ProcessContext } from "../proc/types.js";
import { WorkerProcessBroker } from "../proc/worker-broker.js";
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessState,
} from "../proc/worker-client.js";
import { guestRequest } from "./owner-page-helpers.js";

const PROCESS_WORDS = 92 + START_DIAGNOSTIC_WORDS;
const STAMP_WITNESS = 86 + START_DIAGNOSTIC_WORDS;

const minimalWasm = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));

function rowWords(directory: SharedArrayBuffer, slot: number): BigInt64Array {
  return new BigInt64Array(directory, 32 + slot * PROCESS_WORDS * 8, PROCESS_WORDS);
}

function admissionActive(directory: SharedArrayBuffer): bigint {
  return Atomics.load(new BigInt64Array(directory, 16, 1), 0) & 0xffffn;
}

function makeOwnerImage(capacity = 4, pidStart?: number, jobStart?: number) {
  const root = createWorkerProcessTransport({ capacity });
  const identities = new ProcessIdentityAllocator(root.identity);
  if (pidStart !== undefined) identities.observePid(pidStart);
  if (jobStart !== undefined) identities.observeJob(jobStart);
  const pipes = new PipePublicationRegistry();
  pipes.registerProcess(root.pid);
  const pipeDirectory = new OwnerPipeDirectory();
  const ttyTable = allocateTtyTable();
  const ttys = new TtyController(ttyTable, {
    signalGroup() {},
    signalSessionLeader() {},
    hasLiveGroupInSession: () => false,
    isSigttouIgnoredOrBlocked: () => false,
    allocateTransferId: () => 1,
    resolveCaller: () => undefined,
  });
  // `retired` reads through `retirement`, so a test can observe each check a spawn makes.
  const retirement = { retired: false, read: (): boolean => retirement.retired };
  const image: OwnerImage = {
    key: 1,
    holder: 1,
    root: {
      key: 1,
      directory: root.directory,
      identity: root.identity,
      identities,
      pipes,
      pipeRegistry: pipes.handle(),
      pipeDirectory,
      vfsAllocator: new SharedArrayBuffer(8),
      ttyTable,
      ttys,
      jobControl: createLogicalStopStore(),
      spawnStartReceipts: new Map(),
    },
    handle: { directory: root.directory, slot: root.slot, pid: root.pid },
    generation: 1,
    contextKey: 1,
    caller: { contextKey: 1, uid: 0, gid: 0, umask: 0o022 },
    lane: new OwnerLaneView(allocateOwnerRequestArea()),
    get retired() {
      return retirement.read();
    },
    set retired(value: boolean) {
      retirement.retired = value;
    },
  };
  return { root, identities, pipes, pipeDirectory, image, retirement };
}

test("Gate 4: ordinary spawn PID/job exhaustion refunds active exactly, and full-directory preserves EINVAL/BADF ahead of AGAIN", async () => {
  const baseReq = {
    executable: "child",
    argv: [],
    env: {},
    cwd: "/",
    job: 0,
    fds: [],
    bindings: [],
    resources: [],
    cells: [],
  };

  // 1. PID namespace exhaustion at the last issued pid (the one after it is the kernel FIFO
  // holder's) refunds active exactly and publishes no row.
  const pidEx = makeOwnerImage(4, KERNEL_FIFO_HOLDER_PID - 1);
  const activeBeforePid = admissionActive(pidEx.root.directory);
  const slotsBeforePid = directorySlots(pidEx.root.directory).length;
  const pidResult = await serveSpawn(
    pidEx.image,
    baseReq,
    {
      launch() {
        throw new Error("should not launch");
      },
      report(error) {
        throw error;
      },
    },
    { id: 1 },
  );
  expect(pidResult).toBeLessThan(0);
  expect(admissionActive(pidEx.root.directory)).toBe(activeBeforePid);
  expect(directorySlots(pidEx.root.directory).length).toBe(slotsBeforePid);

  // 2. Job namespace exhaustion at 0x7fffffff refunds active exactly and publishes no row.
  const jobEx = makeOwnerImage(4, undefined, 0x7fffffff);
  const activeBeforeJob = admissionActive(jobEx.root.directory);
  const jobResult = await serveSpawn(
    jobEx.image,
    baseReq,
    {
      launch() {
        throw new Error("should not launch");
      },
      report(error) {
        throw error;
      },
    },
    { id: 1 },
  );
  expect(jobResult).toBeLessThan(0);
  expect(admissionActive(jobEx.root.directory)).toBe(activeBeforeJob);
  expect(directorySlots(jobEx.root.directory).length).toBe(1);

  // 3. Full process directory (capacity = 1, root occupies slot 0):
  //    - Pipe slot out of range -> EINVAL ahead of AGAIN
  //    - VFS descriptor out of wire range -> BADF ahead of AGAIN
  //    - Valid request -> AGAIN
  const full = makeOwnerImage(1);
  const invalidPipeReq = {
    ...baseReq,
    resources: [{ kind: "pipe", pipeId: "missing", mode: "read", slot: -1, incarnation: 1 }],
    bindings: [{ fd: 3, reference: 0, rightsBase: 0n, rightsInheriting: 0n }],
  };
  const pipeRes = await serveSpawn(
    full.image,
    invalidPipeReq,
    {
      launch() {
        throw new Error("should not launch");
      },
      report(error) {
        throw error;
      },
    },
    { id: 1 },
  );
  expect(pipeRes).toBe(-ProcessErrno.INVAL);
  expect(admissionActive(full.root.directory)).toBe(0n);

  const invalidVfsReq = {
    ...baseReq,
    resources: [{ kind: "vfs", resource: "file", kernelFd: 5 }],
    bindings: [{ fd: 3, reference: 0, rightsBase: 0n, rightsInheriting: 0n }],
  };
  const vfsRes = await serveSpawn(
    full.image,
    invalidVfsReq,
    {
      launch() {
        throw new Error("should not launch");
      },
      report(error) {
        throw error;
      },
    },
    { id: 2 },
  );
  expect(vfsRes).toBe(-ProcessErrno.BADF);
  expect(admissionActive(full.root.directory)).toBe(0n);

  const fullRes = await serveSpawn(
    full.image,
    baseReq,
    {
      launch() {
        throw new Error("should not launch");
      },
      report(error) {
        throw error;
      },
    },
    { id: 3 },
  );
  expect(fullRes).toBe(-ProcessErrno.AGAIN);
  expect(admissionActive(full.root.directory)).toBe(0n);
});

test("Gate 4: pre-arming rollback releases kernel context before releaseUnarmedDirectoryActive, and post-arming rollback settles STAMP_WITNESS before freeing phase-2 row", async () => {
  const { root, image, retirement } = makeOwnerImage(4);
  const events: string[] = [];

  // 1. Pre-arming rollback: fail at "cloned" barrier after spawnFds; assert active is STILL 1 inside exitProcess!
  const resPre = await serveSpawn(
    image,
    {
      executable: "child",
      argv: [],
      env: {},
      cwd: "/",
      job: 0,
      fds: [],
      resources: [{ kind: "vfs", resource: "file", kernelFd: 3 }],
      bindings: [{ fd: 3, reference: 0, rightsBase: 0n, rightsInheriting: 0n }],
      cells: [],
    },
    {
      kernel: {
        async spawnFds() {
          events.push(`spawnFds:active=${admissionActive(root.directory)}`);
          return [10];
        },
        async exitProcess() {
          events.push(`exitProcess:active=${admissionActive(root.directory)}`);
        },
      } as never,
      barrier: (step) => {
        if (step === "cloned") throw new ProcessError(ProcessErrno.SRCH, "killed at cloned");
      },
      launch() {
        throw new Error("should not launch");
      },
      report(error) {
        throw error;
      },
    },
    { id: 1 },
  );
  expect(resPre).toBe(-ProcessErrno.SRCH);
  expect(events).toEqual(["spawnFds:active=1", "exitProcess:active=1"]);
  expect(admissionActive(root.directory)).toBe(0n);

  // 2. Post-arming rollback: refuse AFTER STAMP_WITNESS is armed on the phase-2 row (before
  // publication) -> kernel cleanup finishes before STAMP_WITNESS settles and the row frees.
  const postEvents: string[] = [];
  let armedSlot = -1;
  let armedPid = 0;
  retirement.read = () => {
    if (retirement.retired) return true;
    for (let slot = 1; slot < 4; slot++) {
      const raw = rowWords(root.directory, slot);
      const token = Atomics.load(raw, 0);
      const pid = Number(token >> 32n);
      if (
        pid !== 0 &&
        (token & 0xffffffffn) === 2n &&
        Atomics.load(raw, STAMP_WITNESS) === packedControl(pid, 1)
      ) {
        armedSlot = slot;
        armedPid = pid;
        postEvents.push(`armed:phase=2:witness=1:active=${admissionActive(root.directory)}`);
        retirement.retired = true;
        return true;
      }
    }
    return false;
  };
  const exitEntered = Promise.withResolvers<void>();
  const exitGate = Promise.withResolvers<void>();
  let postSettled = false;
  const postPromise = serveSpawn(
    image,
    {
      executable: "child",
      argv: [],
      env: {},
      cwd: "/",
      job: 0,
      fds: [],
      resources: [{ kind: "vfs", resource: "file", kernelFd: 3 }],
      bindings: [{ fd: 3, reference: 0, rightsBase: 0n, rightsInheriting: 0n }],
      cells: [],
    },
    {
      kernel: {
        async spawnFds() {
          postEvents.push(`spawnFds:active=${admissionActive(root.directory)}`);
          return [11];
        },
        async exitProcess() {
          const raw = rowWords(root.directory, armedSlot);
          const phaseStart = Number(Atomics.load(raw, 0) & 0xffffffffn);
          const witnessStart =
            Atomics.load(raw, STAMP_WITNESS) === packedControl(armedPid, 1) ? 1 : 0;
          postEvents.push(
            `exitProcess:start:phase=${phaseStart}:witness=${witnessStart}:active=${admissionActive(root.directory)}`,
          );
          exitEntered.resolve();
          await exitGate.promise;
          const phaseEnd = Number(Atomics.load(raw, 0) & 0xffffffffn);
          const witnessEnd =
            Atomics.load(raw, STAMP_WITNESS) === packedControl(armedPid, 1) ? 1 : 0;
          postEvents.push(
            `exitProcess:end:phase=${phaseEnd}:witness=${witnessEnd}:active=${admissionActive(root.directory)}`,
          );
        },
      } as never,
      launch() {
        throw new Error("should not launch");
      },
      report(error) {
        throw error;
      },
    },
    { id: 2 },
  ).then((code) => {
    postSettled = true;
    return code;
  });

  await exitEntered.promise;
  for (let i = 0; i < 6; i++) await Promise.resolve();
  expect(postSettled).toBe(false);
  expect(armedSlot).toBeGreaterThan(0);
  expect(armedPid).toBeGreaterThan(0);
  const armedRaw = rowWords(root.directory, armedSlot);
  expect(Atomics.load(armedRaw, 0)).toBe(packedControl(armedPid, 2));
  expect(Atomics.load(armedRaw, STAMP_WITNESS)).toBe(packedControl(armedPid, 1));
  expect(admissionActive(root.directory)).toBe(1n);

  exitGate.resolve();
  const postRes = await postPromise;
  expect(postRes).toBe(-ProcessErrno.SRCH);
  expect(postEvents).toEqual([
    "spawnFds:active=1",
    "armed:phase=2:witness=1:active=1",
    "exitProcess:start:phase=2:witness=1:active=1",
    "exitProcess:end:phase=2:witness=1:active=1",
  ]);
  expect(Atomics.load(armedRaw, STAMP_WITNESS)).toBe(packedControl(armedPid, 0));
  expect(Atomics.load(armedRaw, 0)).toBe(0n);
  expect(admissionActive(root.directory)).toBe(0n);
  expect(directorySlots(root.directory)).toHaveLength(1);
});

test("Gate 4: directory-preset observation allocates 0 B SAB, refuses cross-Worker transfer, and AttachmentJoins.advanceDisposed is non-fallible on violated/released joins", () => {
  const root = createWorkerProcessTransport({ capacity: 4 });
  const preset = createPresetDirectoryObservation(root);
  expect(preset.kind).toBe("directory-preset");
  expect("lifetime" in preset).toBe(false);
  expect(() => captureProcessObserver(preset as never)).toThrow(TypeError);
  expect(() => structuredClone(preset)).toThrow();

  // Violated and released AttachmentJoins both accept advanceDisposed non-fallibly.
  const reports: unknown[] = [];
  const joins = new AttachmentJoins({
    attachPipe: () => "accepted",
    rootLive: () => true,
    forward: () => {},
    announced: () => 0,
    attached: () => 0,
    published: () => 0,
    settlePorts: () => {},
    report: (error) => void reports.push(error),
  });
  const ch = new MessageChannel();
  joins.open(10, 1, ch.port1);
  // Trigger violation via malformed message, then verify advanceDisposed does not throw or add waiters.
  ch.port2.postMessage({ type: "attach", id: -1, attachment: {} });
  expect(() => joins.advanceDisposed(10, 1)).not.toThrow();
  joins.releaseAll(new Error("disposed"));
  expect(() => joins.advanceDisposed(10, 2)).not.toThrow();
  expect(() => joins.advanceDisposed(999, 1)).not.toThrow();
  ch.port2.close();
});

function createPresetBrokerFixture(
  capacity: number,
  launchOrError: string | ((context: ProcessContext) => { terminate(): void }),
) {
  const identities = new ProcessIdentityAllocator();
  const root = createWorkerProcessTransport({ identity: identities.buffer, capacity });
  const rootState = workerProcessState(root);
  const registry = new ExecutableRegistry();
  const table = new ProcessTable(identities);
  const supervisor = new ProcessSupervisor({
    table,
    registry,
    launch(context) {
      if (typeof launchOrError === "string") throw new Error(launchOrError);
      return launchOrError(context);
    },
  });
  supervisor.createRoot({
    pid: root.pid,
    job: rootState.job,
    observation: root,
    ...rootState.signals,
  });
  const broker = new WorkerProcessBroker({
    supervisor: async () => supervisor,
    codec: {
      export: () => {
        throw new Error("unused");
      },
      import: () => {
        throw new Error("unused");
      },
      discard() {},
    },
  });
  broker.adoptRoot(root);
  return { identities, root, rootState, registry, table, supervisor, broker };
}

function createTestReceipts(
  broker: WorkerProcessBroker,
  options: {
    readonly open: () => boolean;
    readonly attachSpawned?: () => Promise<{
      identity: object;
      kernelFds: never[];
      publish(): void;
      rollback(): Promise<void>;
    }>;
  },
) {
  return new SpawnReceipts({
    filesystem: {
      ...(options.attachSpawned ? { attachSpawned: options.attachSpawned } : {}),
      exitSpawned: async () => {},
    } as never,
    template: () => ({}) as never,
    open: options.open,
    allocateLifetime: (directory, pid) => createDirectoryLifetime(directory, pid),
    admitPresetOutcome: (handle, outcome, stamp, untrack, isOpen) =>
      broker.admitPresetOutcome(handle, outcome, stamp, untrack, isOpen),
    admit: (transport, request, receipt) => broker.admitSpawned(transport, request, receipt),
    executableName: (_parent, executable) => executable,
    remembers: () => true,
    registered: (pid) => broker.hasBinding(pid),
    join: async () => undefined,
    bindPipe: () => {
      throw new Error("unused");
    },
    releasePipe() {},
    releaseTtyTransfer() {},
    rollback: async () => {},
    handedOut: () => false,
    report: (error) => {
      throw error;
    },
  });
}

test("Gate 4: preset-outcome 6-step bridge pauses wait/wait_job while startStatus === 0, then enables immediate wait, wait_job, orphan collection, and slot reuse", async () => {
  const { identities, root, supervisor, broker } = createPresetBrokerFixture(
    4,
    "preset-outcome must never invoke a Worker launcher",
  );
  const client = new WorkerProcessClient({
    transport: root,
    descriptors: new DescriptorTable(),
    codec: {
      export: () => {
        throw new Error("unused");
      },
      import: () => {
        throw new Error("unused");
      },
      discard() {},
    },
    postMessage() {},
  });

  let open = true;
  const receipts = createTestReceipts(broker, { open: () => open });

  // 1. Publish preset-outcome child in root's job; hold receipt delivery first.
  reserveDirectoryTerminalCredit(root.directory);
  const pid1 = identities.pid();
  const row1 = reserveDirectoryForkRow(root.directory, pid1);
  activateDirectoryTerminalCredit(root.directory);
  const pub1 = publishReservedDirectoryRow(
    root,
    row1.slot,
    pid1,
    { kind: "preset-outcome", outcome: { kind: "exited", code: 19 } },
    { armWitness: true },
  );
  // While receipt is paused: startStatus === 0 (STARTED = 1), wait returns -EAGAIN, active === 1.
  expect(startStatus(directoryState(pub1).signals.outcome)).toBe(0);
  expect(client.wait(root.pid, pid1)).toBeNull();
  expect(admissionActive(root.directory)).toBe(1n);

  // Deliver preset-outcome receipt!
  const presetPayload1: OwnerPresetOutcomePayload = {
    kind: "preset-outcome",
    sourceImage: 1,
    root: 1,
    id: 1,
    handle: { directory: root.directory, slot: pub1.slot, pid: pid1 },
    outcome: { kind: "exited", code: 19, status: 19 },
    stamp: pub1.stamp,
  };
  receipts.receive(presetPayload1);
  await receipts.admitted(pid1);

  expect(admissionActive(root.directory)).toBe(0n);
  expect(receipts.size).toBe(0);
  // Immediate guest wait collects pid1 and frees its slot for reuse.
  expect(client.wait(root.pid, pid1)).toMatchObject({ kind: "exited", code: 19 });
  expect(Atomics.load(rowWords(root.directory, pub1.slot), 0)).toBe(0n);

  // 2. Same slot is immediately reused for a second preset-outcome child, and broker-closed receipt drops stamp without confirming.
  reserveDirectoryTerminalCredit(root.directory);
  const pid2 = identities.pid();
  const row2 = reserveDirectoryForkRow(root.directory, pid2);
  expect(row2.slot).toBe(pub1.slot);
  activateDirectoryTerminalCredit(root.directory);
  const pub2 = publishReservedDirectoryRow(
    root,
    row2.slot,
    pid2,
    { kind: "preset-outcome", outcome: { kind: "exited", code: 5 } },
    { armWitness: true },
  );
  open = false;
  receipts.receive({
    kind: "preset-outcome",
    sourceImage: 1,
    root: 1,
    id: 2,
    handle: { directory: root.directory, slot: pub2.slot, pid: pid2 },
    outcome: { kind: "exited", code: 5, status: 5 },
    stamp: pub2.stamp,
  });
  await receipts.fence(false);
  expect(admissionActive(root.directory)).toBe(0n);
  expect(controlLoad(directoryState(pub2).confirmed)).toBe(0);

  broker.dispose();
  supervisor.dispose();
});

test("Gate 4: buffer-free no-lifetime fallback adopts new/existing shared jobs, preserves preselected fatal signal, discards plain tokens, and routes kernel loss to fault without confirming", async () => {
  const { identities, root, rootState, table, supervisor, broker } = createPresetBrokerFixture(
    6,
    "no-lifetime fallback must never launch a Worker",
  );

  const discarded: unknown[] = [];
  const releasedPipes: PipeReservation[] = [];
  const exitedVfs: { pid: number; key?: bigint }[] = [];
  const kernelLosses: unknown[] = [];
  let failExit = false;

  const pipe = new PipeController({ relay: "manual" });
  const receipts = new SpawnReceipts({
    filesystem: {
      exitSpawned: async (pid: number, key?: bigint) => {
        if (failExit) throw new Error("kernel lane lost");
        exitedVfs.push({ pid, key });
      },
    } as never,
    template: () => ({}) as never,
    open: () => true,
    allocateLifetime: () => {
      throw new RangeError("shared memory budget exhausted");
    },
    discard: (token) => void discarded.push(token),
    admitPresetOutcome: (handle, outcome, stamp, untrack, isOpen) =>
      broker.admitPresetOutcome(handle, outcome, stamp, untrack, isOpen),
    kernelLost: (error) => void kernelLosses.push(error),
    admit: () => {
      throw new Error("no-lifetime fallback must not invoke worker admission");
    },
    executableName: (_parent, executable) => executable,
    remembers: () => true,
    registered: (pid) => broker.hasBinding(pid),
    join: async (payload) =>
      payload.attachment
        ? { entries: [null, { kind: "plain", token: { id: "plain-attached" } }] }
        : undefined,
    bindPipe: () => {
      throw new Error("unused");
    },
    releasePipe: (reservation) => void releasedPipes.push(reservation),
    releaseTtyTransfer() {},
    rollback: async () => {},
    handedOut: () => false,
    report: (error) => {
      throw error;
    },
  });

  // 1. New job + plain + plain-attached + raw pipe reservation -> adopted in ProcessTable, ENOMEM start-failed, resources discarded.
  const child1Pid = identities.pid();
  const child1Job = identities.job();
  const child1 = reserveDirectoryProcess(root, child1Pid, root.pid, child1Job, root.pid);
  stampDirectoryAdmission(root.directory);
  const stamp1 = armDirectoryStampUnit(root.directory, child1.slot, child1Pid);
  const pipeRes1: PipeReservation = {
    pipeId: "p1",
    pid: child1Pid,
    mode: "read",
    slot: 0,
    incarnation: 1,
  };
  const plainToken = { id: "plain-inline" };
  receipts.receive({
    kind: "spawn",
    root: 1,
    sourceImage: 1,
    id: 1,
    attachment: true,
    transport: {
      kind: "directory",
      directory: root.directory,
      slot: child1.slot,
      pid: child1Pid,
      generation: 1,
      identity: root.identity,
      bindings: [],
      resources: [
        { kind: "plain", token: plainToken },
        { kind: "plain-attached" },
        { kind: "pipe", reservation: pipeRes1 },
      ],
      cwd: "/",
    },
    request: guestRequest,
    contextKey: 501,
    cloned: true,
    parentContextKey: 1,
    parentCaller: { contextKey: 1, uid: 0, gid: 0, umask: 0o022 },
    stamp: stamp1,
    retiresChildContextKey: 77n,
  } as OwnerLaunchPayload);
  await receipts.admitted(child1Pid);

  expect(table.job(child1Job)).toBeDefined();
  expect(table.get(child1Pid)?.result).toMatchObject({ kind: "start-failed" });
  expect(discarded).toEqual([plainToken, { id: "plain-attached" }]);
  expect(releasedPipes).toEqual([pipeRes1]);
  expect(exitedVfs).toEqual([{ pid: 501, key: 77n }]);
  expect(admissionActive(root.directory)).toBe(0n);

  // 2. Existing job paired with preselected fatal SIGTERM: no-lifetime fallback preserves SIGTERM (first-wins)!
  const child2Pid = identities.pid();
  const child2 = reserveDirectoryProcess(
    root,
    child2Pid,
    root.pid,
    rootState.job,
    root.pid,
    rootState.jobSlot,
  );
  claimOutcome(directoryState(child2).signals.outcome, { kind: "signaled", code: 15 });
  stampDirectoryAdmission(root.directory);
  const stamp2 = armDirectoryStampUnit(root.directory, child2.slot, child2Pid);
  receipts.receive({
    kind: "spawn",
    root: 1,
    sourceImage: 1,
    id: 2,
    attachment: false,
    transport: {
      kind: "directory",
      directory: root.directory,
      slot: child2.slot,
      pid: child2Pid,
      generation: 1,
      identity: root.identity,
      bindings: [],
      resources: [],
      cwd: "/",
    },
    request: guestRequest,
    contextKey: 502,
    cloned: false,
    parentContextKey: 1,
    parentCaller: { contextKey: 1, uid: 0, gid: 0, umask: 0o022 },
    stamp: stamp2,
  } as OwnerLaunchPayload);
  await receipts.admitted(child2Pid);
  expect(table.get(child2Pid)?.result).toMatchObject({ kind: "signaled", code: 15 });
  expect(readOutcome(directoryState(child2).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: 15,
  });

  // 3. Kernel loss during exitSpawned routes to kernelLost without confirming!
  failExit = true;
  const child3Pid = identities.pid();
  const child3 = reserveDirectoryProcess(
    root,
    child3Pid,
    root.pid,
    rootState.job,
    root.pid,
    rootState.jobSlot,
  );
  stampDirectoryAdmission(root.directory);
  const stamp3 = armDirectoryStampUnit(root.directory, child3.slot, child3Pid);
  receipts.receive({
    kind: "spawn",
    root: 1,
    sourceImage: 1,
    id: 3,
    attachment: false,
    transport: {
      kind: "directory",
      directory: root.directory,
      slot: child3.slot,
      pid: child3Pid,
      generation: 1,
      identity: root.identity,
      bindings: [],
      resources: [],
      cwd: "/",
    },
    request: guestRequest,
    contextKey: 503,
    cloned: false,
    parentContextKey: 1,
    parentCaller: { contextKey: 1, uid: 0, gid: 0, umask: 0o022 },
    stamp: stamp3,
  } as OwnerLaunchPayload);
  await receipts.admitted(child3Pid);
  expect(kernelLosses).toHaveLength(1);
  expect(receipts.knows(child3Pid)).toBe(true);
  expect(controlLoad(directoryState(child3).confirmed)).toBe(0);
  expect(controlLoad(directoryState(child3).jobConfirmed)).toBe(0);
  await expect(receipts.fence(true)).rejects.toThrow("kernel lane lost");
  expect(receipts.knows(child3Pid)).toBe(true);
  failExit = false;
  await receipts.fence(true);
  expect(receipts.knows(child3Pid)).toBe(false);
  expect(controlLoad(directoryState(child3).confirmed)).toBe(0);
  expect(controlLoad(directoryState(child3).jobConfirmed)).toBe(0);
  expect(admissionActive(root.directory)).toBe(0n);

  pipe.dispose();
  broker.dispose();
  supervisor.dispose();
});

function stageNoLifetimeSpawn(
  root: ReturnType<typeof createWorkerProcessTransport>,
  identities: ProcessIdentityAllocator,
  options: {
    readonly job: number;
    readonly jobSlot?: number;
    readonly id: number;
    readonly contextKey: number;
    readonly resources: unknown[];
    readonly preselectSignal?: number;
  },
) {
  const pid = identities.pid();
  const child = reserveDirectoryProcess(
    root,
    pid,
    root.pid,
    options.job,
    root.pid,
    options.jobSlot,
  );
  if (options.preselectSignal !== undefined) {
    claimOutcome(directoryState(child).signals.outcome, {
      kind: "signaled",
      code: options.preselectSignal,
    });
  }
  stampDirectoryAdmission(root.directory);
  const stamp = armDirectoryStampUnit(root.directory, child.slot, pid);
  const raw = rowWords(root.directory, child.slot);
  const transport = {
    kind: "directory" as const,
    directory: root.directory,
    slot: child.slot,
    pid,
    generation: 1,
    identity: root.identity,
    bindings: [],
    resources: options.resources,
    cwd: "/",
  };
  const payload = {
    kind: "spawn" as const,
    root: 1,
    sourceImage: 1,
    id: options.id,
    attachment: false,
    transport,
    request: { ...guestRequest, job: options.job },
    contextKey: options.contextKey,
    cloned: false,
    parentContextKey: 1,
    parentCaller: { contextKey: 1, uid: 0, gid: 0, umask: 0o022 },
    stamp,
  } as OwnerLaunchPayload;
  return { pid, child, raw, transport, payload };
}

function createNoLifetimeReceipts(
  broker: WorkerProcessBroker,
  options: {
    readonly open?: () => boolean;
    readonly exitSpawned?: () => Promise<void>;
    readonly discard: (token: unknown) => void;
    readonly releasePipe: (reservation: PipeReservation) => void;
    readonly releaseTtyTransfer?: (root: number, transferId: number) => void;
    readonly collectProcess?: (pid: number, directory: string) => void;
    readonly report: (error: unknown) => void;
  },
) {
  return new SpawnReceipts({
    filesystem: { exitSpawned: options.exitSpawned ?? (async () => {}) } as never,
    template: () => ({}) as never,
    open: options.open ?? (() => true),
    allocateLifetime: () => {
      throw new RangeError("shared memory budget exhausted");
    },
    discard: options.discard,
    ...(options.collectProcess ? { collectProcess: options.collectProcess } : {}),
    admitPresetOutcome: (handle, outcome, stamp, untrack, isOpen) =>
      broker.admitPresetOutcome(handle, outcome, stamp, untrack, isOpen),
    admit: () => {
      throw new Error("no-lifetime fallback must not invoke worker admission");
    },
    executableName: (_parent, executable) => executable,
    remembers: () => true,
    registered: (pid) => broker.hasBinding(pid),
    join: async () => undefined,
    bindPipe: () => {
      throw new Error("unused");
    },
    releasePipe: options.releasePipe,
    releaseTtyTransfer: options.releaseTtyTransfer ?? (() => {}),
    rollback: async () => {},
    handedOut: () => false,
    report: options.report,
  });
}

test("Gate 4: no-lifetime fallback retry routes through preset reap bridge when open and abandons cleanly when admission closed", async () => {
  const { identities, root, rootState, supervisor, broker } = createPresetBrokerFixture(
    8,
    "no-lifetime fallback must never launch a Worker",
  );
  const reports: unknown[] = [];
  const releasedTtys: number[] = [];
  const collectedPids: number[] = [];
  const discardError = new Error("codec discard failed in no-lifetime fallback");
  const pipeError = new Error("pipe release failed in no-lifetime fallback");
  const ttyError = new Error("tty transfer release failed in no-lifetime fallback");
  const collectError = new Error("process collection failed in no-lifetime fallback");
  let open = true;
  let failDiscard = true;
  let failPipe = true;
  let failTty = true;
  let failCollect = false;

  const receipts = createNoLifetimeReceipts(broker, {
    open: () => open,
    discard: (token) => {
      if (failDiscard && (token as { bad?: boolean }).bad) throw discardError;
    },
    releasePipe: () => {
      if (failPipe) throw pipeError;
    },
    releaseTtyTransfer: (_root, transferId) => {
      if (failTty) throw ttyError;
      releasedTtys.push(transferId);
    },
    collectProcess: (pid) => {
      if (failCollect) throw collectError;
      collectedPids.push(pid);
    },
    report: (error) => void reports.push(error),
  });

  // 1. Lifetime ticket denied AND codec discard fails: error reported & retained, words 78/71/72 NOT set, start-failed preserved.
  const badToken = { bad: true };
  const s1 = stageNoLifetimeSpawn(root, identities, {
    job: rootState.job,
    jobSlot: rootState.jobSlot,
    id: 1,
    contextKey: 601,
    resources: [{ kind: "plain" as const, token: badToken }],
  });
  receipts.receive(s1.payload);
  await receipts.admitted(s1.pid);

  expect(reports).toContain(discardError);
  expect(s1.transport.resources).toEqual([badToken]);
  expect(receipts.knows(s1.pid)).toBe(true);
  expect(readOutcome(directoryState(s1.child).signals.outcome)).toMatchObject({
    kind: "start-failed",
  });
  expect(Atomics.load(s1.raw, 78)).toBe(packedControl(s1.pid, 0));
  expect(Atomics.load(s1.raw, 71)).toBe(packedControl(s1.pid, 0));
  expect(Atomics.load(s1.raw, 72)).toBe(packedControl(s1.pid, 0));
  expect(Atomics.load(s1.raw, STAMP_WITNESS)).toBe(packedControl(s1.pid, 1));
  expect(admissionActive(root.directory)).toBe(1n);

  // Fence retries discard; while discard still fails, fence rejects and words 78/71/72 remain 0.
  await expect(receipts.fence(false)).rejects.toThrow(
    "codec discard failed in no-lifetime fallback",
  );
  expect(Atomics.load(s1.raw, 78)).toBe(packedControl(s1.pid, 0));
  expect(Atomics.load(s1.raw, 71)).toBe(packedControl(s1.pid, 0));
  expect(Atomics.load(s1.raw, 72)).toBe(packedControl(s1.pid, 0));
  expect(broker.hasBinding(s1.pid)).toBe(false);
  expect(supervisor.get(s1.pid)).toBeUndefined();

  // Once discard succeeds while admission is open, retry routes through admitPresetOutcome():
  // directory confirmed, page record + reap binding installed, and host wait reaps once then ECHILD.
  failDiscard = false;
  await receipts.fence(false);
  expect(Atomics.load(s1.raw, 78)).toBe(packedControl(s1.pid, 1));
  expect(Atomics.load(s1.raw, STAMP_WITNESS)).toBe(packedControl(s1.pid, 0));
  expect(Atomics.load(s1.raw, 71)).toBe(packedControl(s1.pid, 1));
  expect(Atomics.load(s1.raw, 72)).toBe(packedControl(s1.pid, 1));
  expect(receipts.knows(s1.pid)).toBe(false);
  expect(admissionActive(root.directory)).toBe(0n);
  expect(broker.hasBinding(s1.pid)).toBe(true);
  expect(supervisor.get(s1.pid)?.result).toMatchObject({ kind: "start-failed" });
  expect(supervisor.wait(root.pid, s1.pid)).toMatchObject({ kind: "start-failed" });
  expect(broker.hasBinding(s1.pid)).toBe(false);
  expect(() => supervisor.wait(root.pid, s1.pid)).toThrow();

  // 2. New-job spawn + preselected SIGTERM + pipe/TTY/collect failures -> retry releases all,
  // adopts shared job, installs page record & reap binding, and satisfies both wait() and waitJob().
  failCollect = true;
  const child2Job = identities.job();
  const pipeRes2: PipeReservation = {
    pipeId: "p2",
    pid: 0,
    mode: "read",
    slot: 0,
    incarnation: 1,
  };
  const s2 = stageNoLifetimeSpawn(root, identities, {
    job: child2Job,
    id: 2,
    contextKey: 602,
    resources: [
      { kind: "pipe", reservation: pipeRes2 },
      { kind: "tty", slot: 0, generation: 1, endpointId: 1, role: "slave", transferId: 77 },
    ],
    preselectSignal: 15,
  });
  receipts.receive(s2.payload);
  await receipts.admitted(s2.pid);

  expect(reports).toContain(pipeError);
  expect(reports).toContain(ttyError);
  expect(reports).toContain(collectError);
  expect(releasedTtys).toEqual([]);
  expect(collectedPids).toEqual([s1.pid]);
  expect(readOutcome(directoryState(s2.child).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: 15,
  });
  expect(Atomics.load(s2.raw, 78)).toBe(packedControl(s2.pid, 0));
  expect(Atomics.load(s2.raw, 71)).toBe(packedControl(s2.pid, 0));
  expect(Atomics.load(s2.raw, 72)).toBe(packedControl(s2.pid, 0));

  failPipe = false;
  // TTY transfer and process collection failures alone still block confirmation until cleared.
  await expect(receipts.fence(false)).rejects.toThrow("No-lifetime fallback cleanup failed");
  expect(Atomics.load(s2.raw, 78)).toBe(packedControl(s2.pid, 0));
  expect(broker.hasBinding(s2.pid)).toBe(false);

  failTty = false;
  failCollect = false;
  await receipts.fence(false);
  expect(releasedTtys).toEqual([77]);
  expect(collectedPids).toEqual([s1.pid, s2.pid]);
  expect(Atomics.load(s2.raw, 78)).toBe(packedControl(s2.pid, 1));
  expect(Atomics.load(s2.raw, 71)).toBe(packedControl(s2.pid, 1));
  expect(Atomics.load(s2.raw, 72)).toBe(packedControl(s2.pid, 1));
  expect(admissionActive(root.directory)).toBe(0n);
  expect(broker.hasBinding(s2.pid)).toBe(true);
  expect(supervisor.get(s2.pid)?.result).toMatchObject({ kind: "signaled", code: 15 });
  expect(supervisor.job(child2Job)).toBeDefined();
  expect(supervisor.wait(root.pid, s2.pid)).toMatchObject({ kind: "signaled", code: 15 });
  expect(broker.hasBinding(s2.pid)).toBe(false);
  expect(supervisor.waitJob(root.pid, child2Job)).toMatchObject({ kind: "signaled", code: 15 });

  // 3. Teardown path (admission closed + broker disposed before fence(false)): retry cleans
  // resources and settles STAMP_WITNESS, but NEVER publishes a directory-only confirmation.
  failDiscard = true;
  const s3 = stageNoLifetimeSpawn(root, identities, {
    job: rootState.job,
    jobSlot: rootState.jobSlot,
    id: 3,
    contextKey: 603,
    resources: [{ kind: "plain" as const, token: { bad: true } }],
  });
  receipts.receive(s3.payload);
  await receipts.admitted(s3.pid);
  expect(receipts.knows(s3.pid)).toBe(true);

  open = false;
  broker.dispose();
  supervisor.dispose();
  failDiscard = false;
  await receipts.fence(false);
  expect(s3.transport.resources).toEqual([]);
  expect(receipts.knows(s3.pid)).toBe(false);
  expect(Atomics.load(s3.raw, STAMP_WITNESS)).toBe(packedControl(s3.pid, 0));
  expect(admissionActive(root.directory)).toBe(0n);
  expect(Atomics.load(s3.raw, 78)).toBe(packedControl(s3.pid, 0));
  expect(Atomics.load(s3.raw, 71)).toBe(packedControl(s3.pid, 0));
  expect(Atomics.load(s3.raw, 72)).toBe(packedControl(s3.pid, 0));
});

test("Gate 4: no-lifetime fallback keeps failed resources reachable for fence(true) during exitFallback() and honors concurrent fence(true) during fence(false) retry", async () => {
  const { identities, root, rootState, supervisor, broker } = createPresetBrokerFixture(
    6,
    "no-lifetime fallback must never launch a Worker",
  );
  const reports: unknown[] = [];
  const discarded: unknown[] = [];
  const releasedPipes: PipeReservation[] = [];
  const releasedTtys: number[] = [];
  const collectedPids: number[] = [];
  let failDiscard = true;
  let failPipe = true;
  let failTty = true;
  let exitBehavior: () => Promise<void> = async () => {};

  const receipts = createNoLifetimeReceipts(broker, {
    exitSpawned: () => exitBehavior(),
    discard: (token) => {
      if (failDiscard) throw new Error("transient discard failure");
      discarded.push(token);
    },
    releasePipe: (reservation) => {
      if (failPipe) throw new Error("transient pipe release failure");
      releasedPipes.push(reservation);
    },
    releaseTtyTransfer: (_root, transferId) => {
      if (failTty) throw new Error("transient tty release failure");
      releasedTtys.push(transferId);
    },
    collectProcess: (pid) => void collectedPids.push(pid),
    report: (error) => void reports.push(error),
  });

  // (a) Abandonment (fence(true)) arrives while initial exitFallback() is held after discard and
  // pipe release failed: entry MUST stay retained so fence(true)'s post-settlement drain retries
  // both resources without confirming words 78/71/72.
  const exit1Entered = Promise.withResolvers<void>();
  const exit1Gate = Promise.withResolvers<void>();
  exitBehavior = async () => {
    exit1Entered.resolve();
    await exit1Gate.promise;
  };
  const tokenA = { name: "token-a" };
  const pipeA: PipeReservation = {
    pipeId: "pipe-a",
    pid: 0,
    mode: "write",
    slot: 0,
    incarnation: 1,
  };
  const sA = stageNoLifetimeSpawn(root, identities, {
    job: rootState.job,
    jobSlot: rootState.jobSlot,
    id: 1,
    contextKey: 610,
    resources: [
      { kind: "plain" as const, token: tokenA },
      { kind: "pipe" as const, reservation: pipeA },
      {
        kind: "tty" as const,
        slot: 0,
        generation: 1,
        endpointId: 1,
        role: "slave",
        transferId: 88,
      },
    ],
  });
  receipts.receive(sA.payload);
  await exit1Entered.promise;

  // Claim abandonment while exitFallback() is held; allow cleanup to succeed on the drain retry.
  const abandoning = receipts.fence(true);
  failDiscard = false;
  failPipe = false;
  failTty = false;
  exit1Gate.resolve();
  await abandoning;

  expect(discarded).toContain(tokenA);
  expect(releasedPipes).toContain(pipeA);
  expect(releasedTtys).toEqual([88]);
  expect(collectedPids).toEqual([sA.pid]);
  expect(sA.transport.resources).toEqual([]);
  expect(receipts.knows(sA.pid)).toBe(false);
  expect(broker.hasBinding(sA.pid)).toBe(false);
  expect(supervisor.get(sA.pid)).toBeUndefined();
  expect(Atomics.load(sA.raw, STAMP_WITNESS)).toBe(packedControl(sA.pid, 0));
  expect(admissionActive(root.directory)).toBe(0n);
  expect(Atomics.load(sA.raw, 78)).toBe(packedControl(sA.pid, 0));
  expect(Atomics.load(sA.raw, 71)).toBe(packedControl(sA.pid, 0));
  expect(Atomics.load(sA.raw, 72)).toBe(packedControl(sA.pid, 0));

  // (b) Overlapping fence(false) + fence(true) during retryFailedFallback(): fence(false) awaits
  // exitFallback() while fence(true) claims entry.abandoned; resuming fence(false) MUST suppress
  // publication completely (words 78/71/72 untouched, no page record/binding).
  failDiscard = true;
  exitBehavior = async () => {
    throw new Error("initial exitFallback failed");
  };
  const tokenB = { name: "token-b" };
  const sB = stageNoLifetimeSpawn(root, identities, {
    job: rootState.job,
    jobSlot: rootState.jobSlot,
    id: 2,
    contextKey: 611,
    resources: [{ kind: "plain" as const, token: tokenB }],
  });
  receipts.receive(sB.payload);
  await receipts.admitted(sB.pid);
  expect(receipts.knows(sB.pid)).toBe(true);

  failDiscard = false;
  let retryExitCalls = 0;
  const retryExitEntered = Promise.withResolvers<void>();
  const retryExitGate = Promise.withResolvers<void>();
  exitBehavior = async () => {
    retryExitCalls += 1;
    retryExitEntered.resolve();
    await retryExitGate.promise;
  };
  const retryFence = receipts.fence(false);
  await retryExitEntered.promise;
  const overlapAbandon = receipts.fence(true);
  retryExitGate.resolve();
  await Promise.all([retryFence, overlapAbandon]);

  expect(retryExitCalls).toBe(1);
  expect(discarded).toContain(tokenB);
  expect(receipts.knows(sB.pid)).toBe(false);
  expect(broker.hasBinding(sB.pid)).toBe(false);
  expect(supervisor.get(sB.pid)).toBeUndefined();
  expect(Atomics.load(sB.raw, STAMP_WITNESS)).toBe(packedControl(sB.pid, 0));
  expect(admissionActive(root.directory)).toBe(0n);
  expect(Atomics.load(sB.raw, 78)).toBe(packedControl(sB.pid, 0));
  expect(Atomics.load(sB.raw, 71)).toBe(packedControl(sB.pid, 0));
  expect(Atomics.load(sB.raw, 72)).toBe(packedControl(sB.pid, 0));

  broker.dispose();
  supervisor.dispose();
});

function expectReleasedUnconfirmed(
  receipts: SpawnReceipts,
  broker: WorkerProcessBroker,
  supervisor: ProcessSupervisor,
  root: ReturnType<typeof createWorkerProcessTransport>,
  staged: ReturnType<typeof stageNoLifetimeSpawn>,
): void {
  expect(receipts.knows(staged.pid)).toBe(false);
  expect(receipts.size).toBe(0);
  expect(broker.hasBinding(staged.pid)).toBe(false);
  expect(supervisor.get(staged.pid)).toBeUndefined();
  expect(Atomics.load(staged.raw, STAMP_WITNESS)).toBe(packedControl(staged.pid, 0));
  expect(admissionActive(root.directory)).toBe(0n);
  expect(Atomics.load(staged.raw, 78)).toBe(packedControl(staged.pid, 0));
  expect(Atomics.load(staged.raw, 71)).toBe(packedControl(staged.pid, 0));
  expect(Atomics.load(staged.raw, 72)).toBe(packedControl(staged.pid, 0));
}

test("Gate 4 (P2): closed-at-receive dropSpawn retains failed cleanup for fence retry and never confirms words 78/71/72", async () => {
  const { identities, root, rootState, supervisor, broker } = createPresetBrokerFixture(
    6,
    "closed-at-receive dropSpawn must never launch a Worker",
  );
  const reports: unknown[] = [];
  const releasedPipes: PipeReservation[] = [];
  const releasedTtys: number[] = [];
  const collectedPids: number[] = [];
  const exitedPids: number[] = [];
  const pipeError = new Error("dropSpawn pipe release failed");
  const ttyError = new Error("dropSpawn tty release failed");
  const collectError = new Error("dropSpawn process collection failed");
  const exitError = new Error("dropSpawn exitSpawned failed");
  let failPipe = true;
  let failTty = true;
  let failCollect = true;
  let failExit = true;

  const receipts = createNoLifetimeReceipts(broker, {
    open: () => false,
    exitSpawned: async () => {
      if (failExit) throw exitError;
      exitedPids.push(620);
    },
    discard() {},
    releasePipe: (reservation) => {
      if (failPipe) throw pipeError;
      releasedPipes.push(reservation);
    },
    releaseTtyTransfer: (_root, transferId) => {
      if (failTty) throw ttyError;
      releasedTtys.push(transferId);
    },
    collectProcess: (pid) => {
      if (failCollect) throw collectError;
      collectedPids.push(pid);
    },
    report: (error) => void reports.push(error),
  });

  const pipeRes: PipeReservation = {
    pipeId: "drop-pipe",
    pid: 0,
    mode: "read",
    slot: 0,
    incarnation: 1,
  };
  const staged = stageNoLifetimeSpawn(root, identities, {
    job: rootState.job,
    jobSlot: rootState.jobSlot,
    id: 1,
    contextKey: 620,
    resources: [
      { kind: "pipe" as const, reservation: pipeRes },
      {
        kind: "tty" as const,
        slot: 0,
        generation: 1,
        endpointId: 1,
        role: "slave",
        transferId: 91,
      },
    ],
  });
  receipts.receive(staged.payload);
  await receipts.admitted(staged.pid);

  expect(reports).toContain(pipeError);
  expect(reports).toContain(ttyError);
  expect(reports).toContain(collectError);
  expect(reports).toContain(exitError);
  expect(receipts.knows(staged.pid)).toBe(true);
  expect(receipts.size).toBe(1);
  expect(Atomics.load(staged.raw, STAMP_WITNESS)).toBe(packedControl(staged.pid, 1));
  expect(admissionActive(root.directory)).toBe(1n);

  // While cleanup keeps failing, fence() retries, surfaces the failures, and keeps the receipt tracked.
  failPipe = false;
  failTty = false;
  let fenceError: unknown;
  try {
    await receipts.fence(false);
  } catch (error) {
    fenceError = error;
  }
  expect(fenceError).toBeInstanceOf(AggregateError);
  expect((fenceError as AggregateError).errors).toContain(collectError);
  expect((fenceError as AggregateError).errors).toContain(exitError);
  expect(releasedPipes).toEqual([pipeRes]);
  expect(releasedTtys).toEqual([91]);
  expect(receipts.knows(staged.pid)).toBe(true);
  expect(Atomics.load(staged.raw, 78)).toBe(packedControl(staged.pid, 0));
  expect(Atomics.load(staged.raw, 71)).toBe(packedControl(staged.pid, 0));
  expect(Atomics.load(staged.raw, 72)).toBe(packedControl(staged.pid, 0));

  // Once collection and exitSpawned succeed, fence() releases cleanly without confirming.
  failCollect = false;
  failExit = false;
  await receipts.fence(false);
  expect(collectedPids).toEqual([staged.pid]);
  expect(exitedPids).toEqual([620]);
  expectReleasedUnconfirmed(receipts, broker, supervisor, root, staged);

  broker.dispose();
  supervisor.dispose();
});

test("Gate 4 (P2): abandonment fence(true) retains and surfaces still-failing cleanup until a later retry succeeds", async () => {
  const { identities, root, rootState, supervisor, broker } = createPresetBrokerFixture(
    6,
    "abandoned no-lifetime fallback must never launch a Worker",
  );
  const reports: unknown[] = [];
  const releasedTtys: number[] = [];
  const collectedPids: number[] = [];
  const ttyError = new Error("abandonment tty transfer release still failing");
  const collectError = new Error("abandonment process collection still failing");
  let failTty = true;
  let failCollect = true;

  const receipts = createNoLifetimeReceipts(broker, {
    discard() {},
    releasePipe() {},
    releaseTtyTransfer: (_root, transferId) => {
      if (failTty) throw ttyError;
      releasedTtys.push(transferId);
    },
    collectProcess: (pid) => {
      if (failCollect) throw collectError;
      collectedPids.push(pid);
    },
    report: (error) => void reports.push(error),
  });

  const staged = stageNoLifetimeSpawn(root, identities, {
    job: rootState.job,
    jobSlot: rootState.jobSlot,
    id: 1,
    contextKey: 621,
    resources: [
      {
        kind: "tty" as const,
        slot: 0,
        generation: 1,
        endpointId: 2,
        role: "slave",
        transferId: 92,
      },
    ],
  });
  receipts.receive(staged.payload);
  await receipts.admitted(staged.pid);
  expect(receipts.knows(staged.pid)).toBe(true);

  // Abandonment retry while TTY release & collection still fail MUST reject and keep receipt tracked.
  let abandonError: unknown;
  try {
    await receipts.fence(true);
  } catch (error) {
    abandonError = error;
  }
  expect(abandonError).toBeInstanceOf(AggregateError);
  expect((abandonError as AggregateError).errors).toContain(ttyError);
  expect((abandonError as AggregateError).errors).toContain(collectError);
  expect(receipts.knows(staged.pid)).toBe(true);
  expect(receipts.size).toBe(1);
  expect(Atomics.load(staged.raw, STAMP_WITNESS)).toBe(packedControl(staged.pid, 1));
  expect(Atomics.load(staged.raw, 78)).toBe(packedControl(staged.pid, 0));
  expect(Atomics.load(staged.raw, 71)).toBe(packedControl(staged.pid, 0));
  expect(Atomics.load(staged.raw, 72)).toBe(packedControl(staged.pid, 0));

  // Clearing TTY release while collection still fails keeps rejecting with the remaining single error.
  failTty = false;
  await expect(receipts.fence(true)).rejects.toBe(collectError);
  expect(releasedTtys).toEqual([92]);
  expect(receipts.knows(staged.pid)).toBe(true);

  // Clearing collection allows the next abandonment retry to release cleanly without confirming.
  failCollect = false;
  await receipts.fence(true);
  expect(collectedPids).toEqual([staged.pid]);
  expectReleasedUnconfirmed(receipts, broker, supervisor, root, staged);

  broker.dispose();
  supervisor.dispose();
});

test("Gate 4 (P2): failed exitSpawned alone retains receipt across abandonment and array rejection reasons never bypass cleanup gate", async () => {
  const { identities, root, rootState, supervisor, broker } = createPresetBrokerFixture(
    6,
    "abandoned no-lifetime fallback must never launch a Worker",
  );
  const exitEntered = Promise.withResolvers<void>();
  const exitGate = Promise.withResolvers<void>();
  const exitError = new Error("held exitSpawned rejected during abandonment");
  const kernelLosses: unknown[] = [];
  let failReason: unknown = exitError;
  let shouldFail = true;
  let exitCalls = 0;

  const receipts = new SpawnReceipts({
    filesystem: {
      exitSpawned: async () => {
        exitCalls++;
        if (exitCalls === 1) {
          exitEntered.resolve();
          await exitGate.promise;
        }
        if (shouldFail) throw failReason;
      },
    } as never,
    template: () => ({}) as never,
    open: () => true,
    allocateLifetime: () => {
      throw new RangeError("shared memory budget exhausted");
    },
    discard() {},
    admitPresetOutcome: (handle, outcome, stamp, untrack, isOpen) =>
      broker.admitPresetOutcome(handle, outcome, stamp, untrack, isOpen),
    kernelLost: (error) => void kernelLosses.push(error),
    admit: () => {
      throw new Error("no-lifetime fallback must not invoke worker admission");
    },
    executableName: (_parent, executable) => executable,
    remembers: () => true,
    registered: (pid) => broker.hasBinding(pid),
    join: async () => undefined,
    bindPipe: () => {
      throw new Error("unused");
    },
    releasePipe() {},
    releaseTtyTransfer() {},
    rollback: async () => {},
    handedOut: () => false,
    report() {},
  });

  // 1. Resource cleanup succeeds, exitSpawned is held while fence(true) waits, then rejects.
  const staged = stageNoLifetimeSpawn(root, identities, {
    job: rootState.job,
    jobSlot: rootState.jobSlot,
    id: 1,
    contextKey: 630,
    resources: [],
  });
  receipts.receive(staged.payload);
  await exitEntered.promise;
  const firstDrain = receipts.fence(true);
  exitGate.resolve();
  await expect(firstDrain).rejects.toBe(exitError);
  expect(kernelLosses).toContain(exitError);
  expect(receipts.knows(staged.pid)).toBe(true);
  expect(Atomics.load(staged.raw, 78)).toBe(packedControl(staged.pid, 0));
  expect(Atomics.load(staged.raw, 71)).toBe(packedControl(staged.pid, 0));
  expect(Atomics.load(staged.raw, 72)).toBe(packedControl(staged.pid, 0));

  // 2. An array-valued rejection reason ([]) must still fail retryFailedFallback() instead of spreading empty.
  const emptyArrayReason: unknown[] = [];
  failReason = emptyArrayReason;
  await expect(receipts.fence(true)).rejects.toBe(emptyArrayReason);
  expect(receipts.knows(staged.pid)).toBe(true);

  // 3. Recovery releases cleanly without confirming.
  shouldFail = false;
  await receipts.fence(true);
  expectReleasedUnconfirmed(receipts, broker, supervisor, root, staged);

  // 4. Closed-at-receive dropSpawn() also fails the gate on an empty-array rejection reason.
  const closedReports: unknown[] = [];
  let dropFails = true;
  const closedReceipts = new SpawnReceipts({
    filesystem: {
      exitSpawned: async () => {
        if (dropFails) throw emptyArrayReason;
      },
    } as never,
    template: () => ({}) as never,
    open: () => false,
    allocateLifetime: () => {
      throw new RangeError("unused");
    },
    admitPresetOutcome: (handle, outcome, stamp, untrack, isOpen) =>
      broker.admitPresetOutcome(handle, outcome, stamp, untrack, isOpen),
    admit: () => {
      throw new Error("closed receipt must not admit");
    },
    executableName: (_parent, executable) => executable,
    remembers: () => true,
    registered: () => false,
    join: async () => undefined,
    bindPipe: () => {
      throw new Error("unused");
    },
    releasePipe() {},
    releaseTtyTransfer() {},
    rollback: async () => {},
    handedOut: () => false,
    report: (error) => void closedReports.push(error),
  });
  const dropped = stageNoLifetimeSpawn(root, identities, {
    job: rootState.job,
    jobSlot: rootState.jobSlot,
    id: 2,
    contextKey: 631,
    resources: [],
  });
  closedReceipts.receive(dropped.payload);
  await closedReceipts.admitted(dropped.pid);
  expect(closedReceipts.knows(dropped.pid)).toBe(true);
  await expect(closedReceipts.fence(true)).rejects.toBe(emptyArrayReason);
  expect(closedReceipts.knows(dropped.pid)).toBe(true);
  dropFails = false;
  await closedReceipts.fence(true);
  expectReleasedUnconfirmed(closedReceipts, broker, supervisor, root, dropped);

  broker.dispose();
  supervisor.dispose();
});

for (const scenario of [
  "binding-failure",
  "preselected-signal",
  "held-resolve-failure",
  "held-resolve-signal",
  "live-launch",
] as const) {
  test(`Gate 4: no-Worker single-turn barrier (${scenario})`, async () => {
    const identities = new ProcessIdentityAllocator();
    const root = createWorkerProcessTransport({ identity: identities.buffer, capacity: 4 });
    const rootState = workerProcessState(root);
    const registry = new ExecutableRegistry();
    const resolveGate = Promise.withResolvers<void>();
    const resolveEntered = Promise.withResolvers<void>();

    registry.register("ok", { adapter: "fixture", module: minimalWasm });
    registry.register("held-fail", {
      adapter: "fixture",
      async module() {
        resolveEntered.resolve();
        await resolveGate.promise;
        throw new Error("module load failed");
      },
    });
    registry.register("held-signal", {
      adapter: "fixture",
      async module() {
        resolveEntered.resolve();
        await resolveGate.promise;
        return minimalWasm;
      },
    });

    const retireGate = Promise.withResolvers<void>();
    const retireEntered = Promise.withResolvers<void>();
    const launched: ProcessContext[] = [];
    const table = new ProcessTable(identities);
    const supervisor = new ProcessSupervisor({
      table,
      registry,
      retire:
        scenario === "live-launch"
          ? undefined
          : async () => {
              retireEntered.resolve();
              await retireGate.promise;
            },
      launch(context) {
        launched.push(context);
        return { terminate() {} };
      },
    });
    supervisor.createRoot({
      pid: root.pid,
      job: rootState.job,
      observation: root,
      ...rootState.signals,
    });

    const broker = new WorkerProcessBroker({
      supervisor: async () => supervisor,
      codec: {
        export: () => {
          throw new Error("unused");
        },
        import: () => {
          if (scenario === "binding-failure") throw new Error("descriptor import failed");
          throw new Error("unused");
        },
        discard() {},
      },
    });
    broker.adoptRoot(root);

    const childPid = identities.pid();
    const childJob = identities.job();
    const child = reserveDirectoryProcess(root, childPid, root.pid, childJob, root.pid);
    stampDirectoryAdmission(root.directory);
    const stamp = armDirectoryStampUnit(root.directory, child.slot, childPid);
    const raw = rowWords(root.directory, child.slot);

    if (scenario === "preselected-signal") {
      claimOutcome(directoryState(child).signals.outcome, { kind: "signaled", code: 9 });
    }

    const transport = {
      ...child,
      generation: 1,
      identity: root.identity,
      bindings:
        scenario === "binding-failure"
          ? [{ fd: 3, reference: 0, rightsBase: 0n, rightsInheriting: 0n }]
          : [],
      resources: scenario === "binding-failure" ? [{ token: "bad" }] : [],
      cwd: "/",
    };

    let stampSettled = false;
    let untracked = false;
    let observedAtStampRelease:
      | {
          readonly word78: bigint;
          readonly witness: bigint;
          readonly w71: bigint;
          readonly w72: bigint;
        }
      | undefined;
    const executableByScenario: Record<typeof scenario, string> = {
      "binding-failure": "ok",
      "preselected-signal": "ok",
      "held-resolve-failure": "held-fail",
      "held-resolve-signal": "held-signal",
      "live-launch": "ok",
    };
    const executable = executableByScenario[scenario];

    const admitted = broker
      .admitSpawned(
        transport,
        { executable, argv: [], env: {}, cwd: "/", job: childJob, fds: [] },
        {
          attached: Promise.resolve(),
          open: () => true,
          rollback: async () => {},
          registered() {},
          settleStamp: () => {
            observedAtStampRelease = {
              word78: Atomics.load(raw, 78),
              witness: Atomics.load(raw, STAMP_WITNESS),
              w71: Atomics.load(raw, 71),
              w72: Atomics.load(raw, 72),
            };
            stampSettled = true;
            releaseDirectoryStampUnit(stamp);
          },
          untrack: () => {
            untracked = true;
          },
        },
      )
      .catch(() => {});

    if (scenario === "live-launch") {
      await admitted;
      // Wait for live launch to fire synchronously inside launchExecutable.
      const deadline = performance.now() + 2000;
      while (launched.length === 0 && performance.now() < deadline) await Bun.sleep(1);
      expect(launched).toHaveLength(1);
      // Live launch settles STAMP_WITNESS immediately at launchExecutable (NOT held to exit!),
      // leaves only the no-Worker disposal join, and keeps the receipt tracked until live
      // exit confirmation (or closed-root cleanup).
      expect(stampSettled).toBe(true);
      expect(untracked).toBe(false);
      expect(Atomics.load(raw, STAMP_WITNESS)).toBe(packedControl(childPid, 0));
      expect(admissionActive(root.directory)).toBe(0n);
      expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 0));

      // Live exit confirmation untracks the receipt after confirming words 71/72.
      supervisor.exit(childPid, 0);
      const exitDeadline = performance.now() + 2000;
      while (
        Atomics.load(raw, 71) === packedControl(childPid, 0) &&
        performance.now() < exitDeadline
      )
        await Bun.sleep(1);
      expect(Atomics.load(raw, 71)).toBe(packedControl(childPid, 1));
      expect(Atomics.load(raw, 72)).toBe(packedControl(childPid, 1));
      expect(untracked).toBe(true);

      broker.dispose();
      supervisor.dispose();
      return;
    }

    if (scenario === "held-resolve-failure") {
      await resolveEntered.promise;
      // Before resolve fails, witness is armed and word 78 === 0.
      expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 0));
      expect(Atomics.load(raw, STAMP_WITNESS)).toBe(packedControl(childPid, 1));
      resolveGate.resolve();
    } else if (scenario === "held-resolve-signal") {
      await resolveEntered.promise;
      supervisor.kill(childPid, 9);
      resolveGate.resolve();
    }

    // Hold right BEFORE the selected finalizer runs (inside retire fence):
    await retireEntered.promise;
    expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 0));
    expect(Atomics.load(raw, STAMP_WITNESS)).toBe(packedControl(childPid, 1));
    expect(Atomics.load(raw, 71)).toBe(packedControl(childPid, 0));
    expect(Atomics.load(raw, 72)).toBe(packedControl(childPid, 0));

    // Release fence -> single synchronous 3-step turn runs!
    retireGate.resolve();
    await admitted;
    const deadline = performance.now() + 2000;
    while (Atomics.load(raw, 71) === packedControl(childPid, 0) && performance.now() < deadline)
      await Bun.sleep(1);

    // After 3-step turn: word 78 === 1, STAMP_WITNESS === 0, confirmed === 1, jobConfirmed === 1, active === 0,
    // AND at the exact moment settleStamp ran (step 2), word 78 was already 1 while words 71/72 were still 0!
    // AND single-member shared job retirement word === 1 WITHOUT consuming the process via wait!
    expect(observedAtStampRelease).toEqual({
      word78: packedControl(childPid, 1),
      witness: packedControl(childPid, 1),
      w71: packedControl(childPid, 0),
      w72: packedControl(childPid, 0),
    });
    expect(Atomics.load(raw, 78)).toBe(packedControl(childPid, 1));
    expect(Atomics.load(raw, STAMP_WITNESS)).toBe(packedControl(childPid, 0));
    expect(Atomics.load(raw, 71)).toBe(packedControl(childPid, 1));
    expect(Atomics.load(raw, 72)).toBe(packedControl(childPid, 1));
    expect(admissionActive(root.directory)).toBe(0n);
    expect(stampSettled).toBe(true);
    expect(untracked).toBe(true);
    expect(launched).toHaveLength(0);
    expect(controlLoad(findDirectoryJob(root.directory, childJob)!.retirement)).toBe(1);

    broker.dispose();
    supervisor.dispose();
  });
}

test("Gate 4: live launch keeps its SpawnReceipts entry tracked until closed-root cleanup (fence(true))", async () => {
  const launched: ProcessContext[] = [];
  const { identities, root, registry, supervisor, broker } = createPresetBrokerFixture(
    4,
    (context) => {
      launched.push(context);
      return { terminate() {} };
    },
  );
  registry.register("live-app", { adapter: "fixture", module: minimalWasm });

  const receipts = createTestReceipts(broker, {
    open: () => true,
    attachSpawned: async () => ({
      identity: {},
      kernelFds: [],
      publish() {},
      rollback: async () => {},
    }),
  });

  const childPid = identities.pid();
  const childJob = identities.job();
  const child = reserveDirectoryProcess(root, childPid, root.pid, childJob, root.pid);
  stampDirectoryAdmission(root.directory);
  const stamp = armDirectoryStampUnit(root.directory, child.slot, childPid);
  receipts.receive({
    kind: "spawn",
    root: 1,
    sourceImage: 1,
    id: 1,
    attachment: false,
    transport: {
      kind: "directory",
      directory: root.directory,
      slot: child.slot,
      pid: childPid,
      generation: 1,
      identity: root.identity,
      bindings: [],
      resources: [],
      cwd: "/",
    },
    request: { ...guestRequest, executable: "live-app", job: childJob },
    contextKey: 701,
    cloned: false,
    parentContextKey: 1,
    parentCaller: { contextKey: 1, uid: 0, gid: 0, umask: 0o022 },
    stamp,
  } as OwnerLaunchPayload);

  await receipts.admitted(childPid);
  const deadline = performance.now() + 2000;
  while (launched.length === 0 && performance.now() < deadline) await Bun.sleep(1);
  expect(launched).toHaveLength(1);
  expect(admissionActive(root.directory)).toBe(0n);
  expect(receipts.knows(childPid)).toBe(true);
  expect(receipts.size).toBe(1);

  await receipts.fence(true);
  expect(receipts.knows(childPid)).toBe(false);
  expect(receipts.size).toBe(0);

  broker.dispose();
  supervisor.dispose();
});
