import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { GroupAdmission } from "../browser/process-broker/group-admission.js";
import { HeldLifetimes } from "../browser/process-broker/held-lifetimes.js";
import { MemoryGroups } from "../group/state.js";
import { bytes, SharedMemoryLedger } from "../memory/reservations.js";
import { issuePlatform } from "../memory/platform.js";
import {
  activateDirectoryTerminalCredit,
  armDirectoryStampUnit,
  beginDirectoryAdmission,
  commitDirectoryAdmission,
  createDirectory,
  DIRECTORY_MAX_ACTIVE,
  DIRECTORY_MAX_INTENT,
  DIRECTORY_MAX_RESERVED,
  directoryAdmissionVersion,
  idleDirectoryAdmission,
  isDirectoryAdmissionExhausted,
  releaseDirectoryStampUnit,
  releaseDirectoryTerminalCredit,
  releaseUnarmedDirectoryActive,
  reserveDirectoryProcess,
  reserveDirectoryTerminalCredit,
  stampDirectoryAdmission,
} from "../proc/directory.js";
import { ProcessErrno, ProcessError } from "../proc/types.js";
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const procDir = fileURLToPath(new URL("../proc", import.meta.url));
const memoryDir = fileURLToPath(new URL("../memory", import.meta.url));

const BOUNDED_PLATFORM = issuePlatform({
  kind: "bounded",
  budgetBytes: bytes(16 * 1024 * 1024),
  source: "application",
  counts: {
    fixedBuffer: true,
    privateMemory: true,
    sharedMemory: true,
  },
});

function packAdmission(intent: bigint, reserved: bigint, active: bigint): bigint {
  return (intent << 32n) | (reserved << 16n) | active;
}

function admissionWordView(directory: SharedArrayBuffer): BigInt64Array {
  return new BigInt64Array(directory, 16, 1);
}

function caughtErrno(fn: () => unknown): number {
  try {
    fn();
  } catch (error) {
    if (error instanceof ProcessError) return error.errno;
    throw error;
  }
  throw new Error("expected ProcessError");
}

test("Gate 1: pre-import SharedArrayBuffer interceptor + positive control proves zero owner SABs across spawn, rollback, and fork publication", () => {
  const script = `
    const RealSAB = globalThis.SharedArrayBuffer;
    let blocking = false;
    let attempts = 0;
    const InterceptedSAB = new Proxy(RealSAB, {
      construct(target, args, newTarget) {
        if (blocking) {
          attempts++;
          throw new Error("forbidden owner SharedArrayBuffer allocation");
        }
        return Reflect.construct(target, args, newTarget);
      },
    });
    globalThis.SharedArrayBuffer = InterceptedSAB;

    const { allocateSharedControl } = await import(${JSON.stringify(`${memoryDir}/control.ts`)});
    const {
      createDirectory,
      releaseDirectoryStampUnit,
      reserveDirectoryForkRow,
      releaseReservedDirectoryRow,
      publishReservedDirectoryRow,
      reserveDirectoryTerminalCredit,
      activateDirectoryTerminalCredit,
    } = await import(${JSON.stringify(`${procDir}/directory.ts`)});
    const { ProcessIdentityAllocator } = await import(${JSON.stringify(`${procDir}/identity.ts`)});
    const { allocateOwnerRequestArea, OwnerLaneView } = await import(${JSON.stringify(`${procDir}/owner/lane.ts`)});
    const { OwnerPipeDirectory } = await import(${JSON.stringify(`${procDir}/owner/pipe-directory.ts`)});
    const { PipePublicationRegistry } = await import(${JSON.stringify(`${procDir}/pipe/registry.ts`)});
    const { serveSpawn } = await import(${JSON.stringify(`${procDir}/owner/spawn.ts`)});
    const { createWorkerProcessTransport } = await import(${JSON.stringify(`${procDir}/worker-client.ts`)});
    const { initializeSpawnSignals } = await import(${JSON.stringify(`${procDir}/signals.ts`)});
    const { TtyController } = await import(${JSON.stringify(`${procDir}/tty/controller.ts`)});
    const { allocateTtyTable } = await import(${JSON.stringify(`${procDir}/tty/table.ts`)});
    const { createLogicalStopStore } = await import(${JSON.stringify(`${procDir}/owner/stop.ts`)});

    // Positive control: raw new SharedArrayBuffer(4) and allocateSharedControl(4) MUST fail when blocking is active.
    blocking = true;
    let rawBlocked = false;
    try { new SharedArrayBuffer(4); } catch { rawBlocked = true; }
    let controlBlocked = false;
    try { allocateSharedControl(4); } catch { controlBlocked = true; }
    if (!rawBlocked || !controlBlocked || attempts !== 2) {
      throw new Error("positive control failed: " + JSON.stringify({ rawBlocked, controlBlocked, attempts }));
    }
    blocking = false;
    attempts = 0;

    // Pre-allocate directory, identity, pipe registry, and owner lane on the page side.
    const root = createWorkerProcessTransport({ capacity: 8 });
    const identities = new ProcessIdentityAllocator(root.identity);
    const pipes = new PipePublicationRegistry();
    const pipeDirectory = new OwnerPipeDirectory();
    const vfsAllocator = new RealSAB(8);
    const ttyTable = allocateTtyTable();
    const ttys = new TtyController(ttyTable, {
      signalGroup() {},
      signalSessionLeader() {},
      hasLiveGroupInSession: () => false,
      isSigttouIgnoredOrBlocked: () => false,
      allocateTransferId: () => 1,
      resolveCaller: () => undefined,
    });
    const area = allocateOwnerRequestArea();
    const image = {
      key: 1,
      root: {
        key: 1,
        directory: root.directory,
        identity: root.identity,
        identities,
        pipes,
        pipeRegistry: pipes.handle(),
        pipeDirectory,
        vfsAllocator,
        ttyTable,
        ttys,
        jobControl: createLogicalStopStore(),
      },
      handle: { directory: root.directory, slot: root.slot, pid: root.pid },
      generation: 1,
      contextKey: 1,
      caller: { contextKey: 1, uid: 0, gid: 0, umask: 0o022 },
      lane: new OwnerLaneView(area),
      retired: false,
    };

    const launched = [];
    const req = {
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

    // Enable interceptor: every owner turn below MUST allocate 0 SABs.
    blocking = true;

    // 1. Ordinary spawn success
    const childPid = await serveSpawn(image, req, {
      launch(payload) { launched.push(payload); },
      report(error) { throw error; },
    }, { id: 1 });
    if (childPid <= 0 || launched.length !== 1) throw new Error("spawn failed: " + childPid);
    if ("lifetime" in launched[0].transport) throw new Error("owner transport must not carry lifetime SAB");
    releaseDirectoryStampUnit(launched[0].stamp);

    // 2. Ordinary spawn pre-arming refusal (unknown job)
    const refused = await serveSpawn(image, { ...req, job: 9999 }, {
      launch() { throw new Error("should not launch"); },
      report(error) { throw error; },
    }, { id: 2 });
    if (refused >= 0) throw new Error("expected refusal");

    // 3. Fork row reserve + cancel rollback + preset-outcome publish + exec publish
    const forkPid1 = identities.pid();
    const r1 = reserveDirectoryForkRow(root.directory, forkPid1);
    releaseReservedDirectoryRow(root.directory, r1.slot, forkPid1);

    reserveDirectoryTerminalCredit(root.directory);
    const forkPid2 = identities.pid();
    const r2 = reserveDirectoryForkRow(root.directory, forkPid2);
    activateDirectoryTerminalCredit(root.directory);
    const pubPreset = publishReservedDirectoryRow(
      image.handle,
      r2.slot,
      forkPid2,
      { kind: "preset-outcome", outcome: { kind: "exited", code: 42 } },
      { armWitness: true },
    );
    releaseDirectoryStampUnit(pubPreset.stamp);

    reserveDirectoryTerminalCredit(root.directory);
    const forkPid3 = identities.pid();
    const r3 = reserveDirectoryForkRow(root.directory, forkPid3);
    activateDirectoryTerminalCredit(root.directory);
    const pubExec = publishReservedDirectoryRow(
      image.handle,
      r3.slot,
      forkPid3,
      {
        kind: "exec",
        initializeSignals: (signalCells) => {
          initializeSpawnSignals(signalCells, 0n);
          return { fatal: 0, stop: 0 };
        },
      },
      { armWitness: true },
    );
    releaseDirectoryStampUnit(pubExec.stamp);

    if (attempts !== 0) throw new Error("owner allocated " + attempts + " SharedArrayBuffers");
    console.log(JSON.stringify({ ok: true, attempts, childPid, refused }));
  `;
  const proc = Bun.spawnSync(["bun", "-e", script], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `subprocess failed (${proc.exitCode}):\nSTDOUT:\n${proc.stdout.toString()}\nSTDERR:\n${proc.stderr.toString()}`,
    );
  }
  const parsed = JSON.parse(proc.stdout.toString().trim()) as {
    ok: boolean;
    attempts: number;
  };
  expect(parsed.ok).toBe(true);
  expect(parsed.attempts).toBe(0);
});

test("Gate 1: Safari RuntimeReservations charge proofs for 16-byte lifetime SABs and held external aliases", () => {
  const callbacks: ((id: number) => void)[] = [];
  const registered = new Map<object, number>();
  const ledger = new SharedMemoryLedger(BOUNDED_PLATFORM, undefined, (receive) => {
    callbacks.push(receive);
    return {
      register(target: object, id: number) {
        registered.set(target, id);
      },
    };
  });
  const reservations = ledger.openRuntime(BOUNDED_PLATFORM);
  const directory = createDirectory(4);

  // Private runtime: lifetime SAB charges 16 B, holds while worker is mapped, refunds on unmap + drop.
  const privateLifetimes = new HeldLifetimes(reservations, () => true);
  const before = reservations.snapshot().reservedBytes;
  const privateBuf = privateLifetimes.allocate(directory, 2);
  expect(reservations.snapshot().reservedBytes - before).toBe(16);
  privateLifetimes.workerMapped(privateBuf);
  privateLifetimes.transportChanged(2, undefined);
  expect(reservations.snapshot().reservedBytes - before).toBe(16);
  privateLifetimes.workerStopped(privateBuf, true);
  expect(reservations.snapshot().reservedBytes - before).toBe(0);

  // Held external alias: releasing external alias before worker exit NEVER waives worker proof,
  // and worker exit while external alias is still alive keeps charge until alias receipt.
  const bufA = privateLifetimes.allocate(directory, 3);
  expect(reservations.snapshot().reservedBytes - before).toBe(16);
  privateLifetimes.expose(bufA);
  privateLifetimes.workerMapped(bufA);
  privateLifetimes.transportChanged(3, undefined);
  // Simulate external alias GC receipt while worker is still mapped: charge MUST remain held!
  const idA = registered.get(bufA)!;
  for (const cb of callbacks) cb(idA);
  expect(reservations.snapshot().reservedBytes - before).toBe(16);
  // Once worker exit is proven, undefer immediately releases because external alias already collected.
  privateLifetimes.workerStopped(bufA, true);
  expect(reservations.snapshot().reservedBytes - before).toBe(0);

  // Converse: worker exits first while external alias is still held -> charge stays until receipt.
  const bufB = privateLifetimes.allocate(directory, 4);
  expect(reservations.snapshot().reservedBytes - before).toBe(16);
  privateLifetimes.expose(bufB);
  privateLifetimes.workerMapped(bufB);
  privateLifetimes.transportChanged(4, undefined);
  privateLifetimes.workerStopped(bufB, true);
  expect(reservations.snapshot().reservedBytes - before).toBe(16);
  const idB = registered.get(bufB)!;
  for (const cb of callbacks) cb(idB);
  expect(reservations.snapshot().reservedBytes - before).toBe(0);

  // Unproven worker exit puts lifetime SAB in debt even after alias collection.
  const bufC = privateLifetimes.allocate(directory, 5);
  expect(reservations.snapshot().reservedBytes - before).toBe(16);
  privateLifetimes.workerMapped(bufC);
  privateLifetimes.transportChanged(5, undefined);
  privateLifetimes.workerStopped(bufC, false);
  const idC = registered.get(bufC)!;
  for (const cb of callbacks) cb(idC);
  expect(reservations.snapshot().debtBytes).toBeGreaterThanOrEqual(16);

  reservations.dispose();
});

test("Gate 3: ADMISSION_WORD boundary math (MAX_INTENT, MAX_ACTIVE, MAX_RESERVED) and Sol R3 F1 guards", () => {
  const directory = createDirectory(4);
  const word = admissionWordView(directory);

  // Max valid packed word has bit 63 === 0.
  const maxPacked = packAdmission(DIRECTORY_MAX_INTENT, 0n, DIRECTORY_MAX_ACTIVE);
  expect(maxPacked).toBe(0x7fffffff0000ffffn);
  expect(maxPacked > 0n).toBe(true);

  // Intent exhaustion via stampDirectoryAdmission and beginDirectoryAdmission.
  Atomics.store(word, 0, packAdmission(DIRECTORY_MAX_INTENT, 0n, 0n));
  expect(isDirectoryAdmissionExhausted(directoryAdmissionVersion(directory))).toBe(true);
  expect(caughtErrno(() => stampDirectoryAdmission(directory))).toBe(ProcessErrno.NOTSUP);
  expect(caughtErrno(() => beginDirectoryAdmission(directory))).toBe(ProcessErrno.NOTSUP);
  expect(caughtErrno(() => reserveDirectoryTerminalCredit(directory))).toBe(ProcessErrno.NOTSUP);
  // Replacement commit sees terminal exhaustion.
  const exhaustedVersion = directoryAdmissionVersion(directory);
  expect(caughtErrno(() => commitDirectoryAdmission(directory, exhaustedVersion))).toBe(
    ProcessErrno.NOTSUP,
  );

  // Intent + reserved headroom boundary: reserved > 0n is transient block, NOT permanent exhaustion.
  Atomics.store(word, 0, packAdmission(DIRECTORY_MAX_INTENT - 1n, 1n, 0n));
  const transientVersion = directoryAdmissionVersion(directory);
  expect(isDirectoryAdmissionExhausted(transientVersion)).toBe(false);
  expect(caughtErrno(() => stampDirectoryAdmission(directory))).toBe(ProcessErrno.NOTSUP);
  expect(caughtErrno(() => commitDirectoryAdmission(directory, transientVersion))).toBe(
    ProcessErrno.NOTSUP,
  );
  // Releasing terminal credit restores headroom.
  releaseDirectoryTerminalCredit(directory);
  const restoredVersion = directoryAdmissionVersion(directory);
  commitDirectoryAdmission(directory, restoredVersion);
  expect(Atomics.load(word, 0)).toBe(packAdmission(DIRECTORY_MAX_INTENT, 0n, 0n));

  // Active limit exhaustion: active + reserved >= MAX_ACTIVE.
  Atomics.store(word, 0, packAdmission(10n, 1n, DIRECTORY_MAX_ACTIVE - 1n));
  expect(idleDirectoryAdmission(directory)).toBeUndefined();
  expect(caughtErrno(() => stampDirectoryAdmission(directory))).toBe(ProcessErrno.NOTSUP);
  expect(caughtErrno(() => beginDirectoryAdmission(directory))).toBe(ProcessErrno.NOTSUP);
  expect(caughtErrno(() => reserveDirectoryTerminalCredit(directory))).toBe(ProcessErrno.NOTSUP);
  // Activating the reserved credit consumes reserved (1 -> 0), bumps intent (+1) and active (+1) without overflow.
  activateDirectoryTerminalCredit(directory);
  expect(Atomics.load(word, 0)).toBe(packAdmission(11n, 0n, DIRECTORY_MAX_ACTIVE));
  releaseUnarmedDirectoryActive(directory);
  expect(Atomics.load(word, 0)).toBe(packAdmission(11n, 0n, DIRECTORY_MAX_ACTIVE - 1n));

  // Reserved limit check.
  Atomics.store(word, 0, packAdmission(0n, DIRECTORY_MAX_RESERVED, 0n));
  expect(caughtErrno(() => reserveDirectoryTerminalCredit(directory))).toBe(ProcessErrno.NOTSUP);

  // reserveDirectoryProcess refuses when intent is exhausted without mutating row/active.
  const root = createWorkerProcessTransport({ capacity: 4 });
  Atomics.store(admissionWordView(root.directory), 0, packAdmission(DIRECTORY_MAX_INTENT, 0n, 0n));
  expect(caughtErrno(() => reserveDirectoryProcess(root, 2, root.pid, 2, root.pid))).toBe(
    ProcessErrno.NOTSUP,
  );
});

test("Gate 3: GroupAdmission defers on transient reserved hold, wakes on releaseDirectoryTerminalCredit, and seals real MemoryGroups on exhausted intent after active drain", async () => {
  const root = createWorkerProcessTransport({ capacity: 4 });
  const directory = root.directory;
  const word = admissionWordView(directory);

  // 1. Transient reserved hold: GroupAdmission defers and wakes when releaseDirectoryTerminalCredit runs.
  Atomics.store(word, 0, packAdmission(DIRECTORY_MAX_INTENT - 1n, 1n, 0n));
  const woke = Promise.withResolvers<void>();
  const admission = new GroupAdmission(
    () => true,
    () => woke.resolve(),
    (error) => {
      throw error;
    },
  );
  expect(admission.commit(directory)).toBe(false);
  releaseDirectoryTerminalCredit(directory);
  await woke.promise;
  expect(admission.commit(directory)).toBe(true);
  admission.close();

  // 2. Real MemoryGroups terminal teardown with exhausted intent + active unit that drains first.
  const groups = new MemoryGroups();
  const groupAdmission = new GroupAdmission(
    () => true,
    () => groups.settleStopping(),
    (error) => {
      throw error;
    },
  );
  // Seed exhausted intent with 1 active row-backed witness on root slot.
  Atomics.store(word, 0, packAdmission(DIRECTORY_MAX_INTENT, 0n, 1n));
  const stamp = armDirectoryStampUnit(directory, root.slot, root.pid);

  const lease = groups.admit(root.pid, `${workerProcessState(root).rootPid}`, "new", null, () =>
    groupAdmission.commit(directory),
  );
  lease.launch();
  lease.stopped();
  // Active unit still held -> group cannot seal yet.
  expect(groups.unended()).toBe(1);
  // Releasing the row-backed witness decrements active -> 0 and wakes GroupAdmission's watch.
  expect(releaseDirectoryStampUnit(stamp)).toBe(true);
  // Idempotent second release returns false and does not double-decrement.
  expect(releaseDirectoryStampUnit(stamp)).toBe(false);
  // Wait for atomicsWaitAsync wake callback to drive groups.settleStopping().
  const deadline = performance.now() + 5000;
  while (groups.unended() > 0 && performance.now() < deadline) await Bun.sleep(1);
  expect(groups.unended()).toBe(0);
  expect(groups.budget.committed).toBe(0);
  groupAdmission.close();
});
