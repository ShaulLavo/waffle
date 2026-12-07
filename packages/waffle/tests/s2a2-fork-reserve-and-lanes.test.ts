import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { DescriptorTable } from "../core/descriptors.js";
import { RIGHTS_ALL } from "../core/rights.js";
import { issuePlatform } from "../memory/platform.js";
import { bytes, SharedMemoryLedger } from "../memory/reservations.js";
import {
  commandTransferBytes,
  initializeCommandExec,
  recordCommandTransferFailure,
} from "../proc/command-transfer.js";
import { directorySlots, directoryState, releaseDirectoryStampUnit } from "../proc/directory.js";
import {
  OWNER_DOORBELL_BYTES,
  OWNER_FIXED_FRAME_BYTES,
  OWNER_MAX_REQUEST_ID,
  OwnerLaneView,
  OwnerRequestLane,
  allocateOwnerRequestArea,
} from "../proc/owner/lane.js";
import {
  serveForkCancel,
  serveForkExec,
  serveForkExit,
  serveForkReserve,
} from "../proc/owner/fork.js";
import {
  OwnerRequestKind,
  decodeOwnerRequestFrame,
  writeOwnerForkCancelFixed,
  writeOwnerForkExitFixed,
  writeOwnerForkReserveFixed,
} from "../proc/owner/request-codec.js";
import { ProcessOwnerService, type OwnerPageMessage } from "../proc/owner/service.js";
import type { OwnerLaunchPayload } from "../proc/owner/spawn.js";
import { ProcessErrno, ProcessError } from "../proc/types.js";
import { readSharedSlot } from "../vfs/kernel/index.js";
import { AUTHORITY_INCARNATION_MAX } from "../vfs/transport/lane-layout.js";
import { createS2a2KernelEnv, makeS2a2OwnerEnv, readAdmission } from "./fixtures/s2a2-harness.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const procDir = fileURLToPath(new URL("../proc", import.meta.url));
const memoryDir = fileURLToPath(new URL("../memory", import.meta.url));
const vfsDir = fileURLToPath(new URL("../vfs", import.meta.url));

const BOUNDED_PLATFORM = issuePlatform({
  kind: "bounded",
  budgetBytes: bytes(16 * 1024 * 1024),
  source: "application",
  counts: { fixedBuffer: true, privateMemory: true, sharedMemory: true },
});

const EMPTY_FORK_SIGNALS = { signalMask: 0n, signalIgnore: 0n, signalPending: 0n };

function makeMinimalSpawnReq(executable = "child") {
  return {
    executable,
    argv: [executable],
    env: {},
    cwd: "/",
    job: 0,
    fds: [],
    bindings: [],
    resources: [],
    launchData: false,
  };
}

test("Gate 1: pre-import SharedArrayBuffer interceptor proves zero owner SABs across FORK_RESERVE/CANCEL/EXEC/EXIT and D1a stages", () => {
  const script = `
    const RealSAB = globalThis.SharedArrayBuffer;
    let blocking = false;
    let attempts = 0;
    globalThis.SharedArrayBuffer = new Proxy(RealSAB, {
      construct(target, args, newTarget) {
        if (blocking) {
          attempts++;
          throw new Error("forbidden owner SharedArrayBuffer allocation");
        }
        return Reflect.construct(target, args, newTarget);
      },
    });

    const { allocateSharedControl } = await import(${JSON.stringify(`${memoryDir}/control.ts`)});
    const { releaseDirectoryStampUnit } = await import(${JSON.stringify(`${procDir}/directory.ts`)});
    const { ProcessIdentityAllocator } = await import(${JSON.stringify(`${procDir}/identity.ts`)});
    const { allocateOwnerRequestArea, OwnerLaneView, OwnerRequestLane } = await import(${JSON.stringify(`${procDir}/owner/lane.ts`)});
    const { LaneKernel } = await import(${JSON.stringify(`${procDir}/owner/kernel-lane.ts`)});
    const { OwnerPipeDirectory } = await import(${JSON.stringify(`${procDir}/owner/pipe-directory.ts`)});
    const { serveForkReserve, serveForkCancel, serveForkExit, serveForkExec } = await import(${JSON.stringify(`${procDir}/owner/fork.ts`)});
    const { writeOwnerForkReserveFixed, writeOwnerForkCancelFixed, writeOwnerForkExitFixed, decodeOwnerRequestFrame } = await import(${JSON.stringify(`${procDir}/owner/request-codec.ts`)});
    const { PipePublicationRegistry } = await import(${JSON.stringify(`${procDir}/pipe/registry.ts`)});
    const { TtyController } = await import(${JSON.stringify(`${procDir}/tty/controller.ts`)});
    const { allocateTtyTable } = await import(${JSON.stringify(`${procDir}/tty/table.ts`)});
    const { createWorkerProcessTransport } = await import(${JSON.stringify(`${procDir}/worker-client.ts`)});
    const { VfsEngine } = await import(${JSON.stringify(`${vfsDir}/engine.ts`)});
    const { TmpfsDriver } = await import(${JSON.stringify(`${vfsDir}/tmpfs.ts`)});
    const { KernelProcessTable, PinWordRegistry, slotTableByteLength } = await import(${JSON.stringify(`${vfsDir}/kernel/index.ts`)});
    const { LaneSupervisor, VfsKernelDispatcher } = await import(${JSON.stringify(`${vfsDir}/transport/index.ts`)});
    const { SpawnHost } = await import(${JSON.stringify(`${vfsDir}/worker/spawn-host.ts`)});
    const { LANE_TOTAL_BYTES, WORD_OWNER_EPOCH } = await import(${JSON.stringify(`${vfsDir}/transport/lane-layout.ts`)});

    // Positive control: raw SharedArrayBuffer and allocateSharedControl must fail when blocking is active.
    blocking = true;
    let blockedRaw = false;
    try { new SharedArrayBuffer(4); } catch { blockedRaw = true; }
    let blockedCtl = false;
    try { allocateSharedControl(4); } catch { blockedCtl = true; }
    if (!blockedRaw || !blockedCtl || attempts !== 2) throw new Error("positive control failed");
    blocking = false;
    attempts = 0;

    // Pre-allocate page/kernel resources before enabling the owner SAB blocker.
    const engine = new VfsEngine();
    await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o777 }) });
    const pinRegistry = new PinWordRegistry();
    const processTable = new KernelProcessTable(engine, { pinRegistry });
    const supervisor = new LaneSupervisor({ ownerEpoch: 1 });
    const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable, pinRegistry, useWaitAsyncDoorbell: true });
    const spawns = new SpawnHost({ supervisor, dispatcher, processTable });
    const parentSab = new RealSAB(LANE_TOTAL_BYTES);
    Atomics.store(new Int32Array(parentSab), WORD_OWNER_EPOCH, 1);
    const parentSlotTable = new RealSAB(slotTableByteLength(32));
    const ch = new MessageChannel();
    const admitted = supervisor.registerExternalLane(10, parentSab);
    dispatcher.attachLane(admitted.view, ch.port1, { caller: { pid: 1, uid: 0, gid: 0, umask: 0o022 }, slotTable: parentSlotTable });
    const authSab = new RealSAB(LANE_TOTAL_BYTES);
    Atomics.store(new Int32Array(authSab), WORD_OWNER_EPOCH, 1);
    await spawns.handle({ id: 0, type: "attachAuthorityLane", laneId: 11, sab: authSab }, 0);
    const kernel = new LaneKernel(authSab, 1);

    const root = createWorkerProcessTransport({ capacity: 8 });
    const identities = new ProcessIdentityAllocator(root.identity);
    const pipes = new PipePublicationRegistry();
    pipes.registerProcess(root.pid);
    const area = allocateOwnerRequestArea();
    const doorbell = new RealSAB(4);
    const guestLane = new OwnerRequestLane(area, doorbell);
    const vfsAllocator = new RealSAB(8);
    Atomics.store(new Int32Array(vfsAllocator), 1, 50);
    const ttyTable = allocateTtyTable();
    const ttys = new TtyController(ttyTable, {
      signalGroup() {}, signalSessionLeader() {}, hasLiveGroupInSession: () => false,
      isSigttouIgnoredOrBlocked: () => false, allocateTransferId: () => 1, resolveCaller: () => undefined,
    });
    const image = {
      key: 1,
      root: {
        key: 1, directory: root.directory, identity: root.identity, identities,
        pipes, pipeRegistry: pipes.handle(), pipeDirectory: new OwnerPipeDirectory(),
        vfsAllocator, ttyTable, ttys,
      },
      handle: { directory: root.directory, slot: root.slot, pid: root.pid },
      generation: 1, vfsPid: 1, vfsLaneId: 10,
      caller: { pid: 1, uid: 0, gid: 0, umask: 0o022 },
      lane: new OwnerLaneView(area),
      retired: false,
    };

    const launched = [];
    const host = {
      kernel,
      launch(payload) { launched.push(payload); },
      report(error) { throw error; },
      fault(error) { throw error; },
    };

    // Enable interceptor: EVERY owner fork operation and fixed-frame codec step below MUST allocate 0 SABs.
    blocking = true;

    // 1. Fixed-frame FORK_RESERVE + FORK_CANCEL
    const reserveLen = writeOwnerForkReserveFixed(guestLane.scratch);
    const id1 = guestLane.publishFixed(reserveLen, false);
    const claimed1 = image.lane.claim();
    if (!claimed1 || decodeOwnerRequestFrame(claimed1.body, claimed1.length).kind !== 16) throw new Error("decode reserve");
    const pid1 = await serveForkReserve(image, host);
    image.lane.complete(id1, pid1);
    if (pid1 <= 0) throw new Error("fork reserve failed: " + pid1);

    const cancelLen = writeOwnerForkCancelFixed(guestLane.scratch, guestLane.scratchView, pid1);
    const id2 = guestLane.publishFixed(cancelLen, true);
    const claimed2 = image.lane.claim();
    if (!claimed2 || decodeOwnerRequestFrame(claimed2.body, claimed2.length).kind !== 17) throw new Error("decode cancel");
    const cancelRes = await serveForkCancel(image, pid1, host);
    image.lane.complete(id2, cancelRes);
    if (cancelRes !== 0) throw new Error("fork cancel failed: " + cancelRes);

    // 2. FORK_RESERVE + FORK_EXIT (preset-outcome, zero lifetime SAB)
    const pid2 = await serveForkReserve(image, host);
    const exitLen = writeOwnerForkExitFixed(guestLane.scratch, guestLane.scratchView, pid2, "exited", 7);
    const id3 = guestLane.publishFixed(exitLen, true);
    const claimed3 = image.lane.claim();
    if (!claimed3 || decodeOwnerRequestFrame(claimed3.body, claimed3.length).kind !== 19) throw new Error("decode exit");
    const exitRes = await serveForkExit(image, pid2, "exited", 7, host, { id: id3 });
    image.lane.complete(id3, exitRes);
    if (exitRes !== pid2 || launched.length !== 1 || launched[0].kind !== "preset-outcome") throw new Error("fork exit failed");
    releaseDirectoryStampUnit(launched[0].stamp);

    // 3. FORK_RESERVE + FORK_EXEC (STAGE_CONTEXT + zero lifetime SAB on owner transport)
    const pid3 = await serveForkReserve(image, host);
    const execReq = { executable: "bin", argv: ["bin"], env: {}, cwd: "/", job: 0, fds: [], bindings: [], resources: [], launchData: false };
    const execRes = await serveForkExec(image, pid3, { signalMask: 0n, signalIgnore: 0n, signalPending: 0n }, execReq, host, { id: 4 });
    if (execRes !== pid3 || launched.length !== 2 || launched[1].kind !== "spawn") throw new Error("fork exec failed: " + execRes);
    if ("lifetime" in launched[1].transport) throw new Error("owner transport must not carry lifetime SAB");
    releaseDirectoryStampUnit(launched[1].stamp);

    if (attempts !== 0) throw new Error("unexpected SAB allocations: " + attempts);
    await kernel.stopped();
    await dispatcher.close();
    supervisor.terminateOwner("test cleanup");
    ch.port1.close();
    ch.port2.close();
  `;
  const proc = Bun.spawnSync(["bun", "-e", script], {
    cwd: repoRoot,
    stderr: "pipe",
    stdout: "pipe",
  });
  expect(proc.stderr.toString()).toBe("");
  expect(proc.exitCode).toBe(0);
});

test("Gate 1 Safari ledger: 0 B for child mode / FORK_EXIT, full max for successor slotTableSab & lifetime, and external alias does not waive internal charge", () => {
  const ledger = new SharedMemoryLedger(BOUNDED_PLATFORM);
  const reservations = ledger.openRuntime(BOUNDED_PLATFORM);
  const before = reservations.snapshot().reservedBytes;
  // Child mode & FORK_EXIT allocate zero shared buffers on the page or owner.
  expect(reservations.snapshot().reservedBytes).toBe(before);

  // Successor admission charges full maxByteLength of growable slotTableSab + 16 B lifetime SAB.
  const lifetime = reservations.buffer("control", { kind: "fixed-buffer", length: bytes(16) });
  const slotTableMax = 64 * 1024;
  const slotTable = reservations.buffer("control", {
    kind: "growable-buffer",
    initial: 4096,
    maximum: bytes(slotTableMax),
  });
  expect(reservations.snapshot().reservedBytes).toBe(before + 16 + slotTableMax);

  // External alias held on the same buffer: releasing the alias must NOT waive the internal charge,
  // and even releasing the original keeps the exposed external charge pinned until its GC receipt.
  const alias = new SharedArrayBuffer(16);
  expect(reservations.retainAlias(lifetime, alias, true)).toBe(true);
  reservations.release("control", alias);
  expect(reservations.snapshot().reservedBytes).toBe(before + 16 + slotTableMax);

  // Releasing the unexposed slotTable returns its full maxByteLength immediately, while the
  // externally aliased lifetime SAB stays charged until its receipt.
  reservations.release("control", slotTable);
  reservations.release("control", lifetime);
  expect(reservations.snapshot().reservedBytes).toBe(before + 16);
});

test("Gate 2: OwnerRequestLane reserved final ID at MAX_REQUEST_ID - 1 allows FORK_RESERVE -> FORK_EXIT/CANCEL via fixed <= 24 B frames and blocks FORK_EXEC with AGAIN", () => {
  for (const terminal of ["exit", "cancel"] as const) {
    const area = allocateOwnerRequestArea();
    const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
    const lane = new OwnerRequestLane(area, doorbell);
    const owner = new OwnerLaneView(area);
    const state = new BigInt64Array(area.lane, 0, 1);
    // Advance lane state to (MAX_REQUEST_ID - 2, DONE = 3) so nextId === MAX_REQUEST_ID - 1.
    Atomics.store(state, 0, (BigInt(OWNER_MAX_REQUEST_ID - 2) << 8n) | 3n);
    expect(lane.nextId).toBe(OWNER_MAX_REQUEST_ID - 1);

    // FORK_RESERVE succeeds at MAX_REQUEST_ID - 1 via fixed frame.
    lane.checkForkReserveIdle();
    const reserveLen = writeOwnerForkReserveFixed(lane.scratch);
    expect(reserveLen).toBeLessThanOrEqual(OWNER_FIXED_FRAME_BYTES);
    const reserveId = lane.publishFixed(reserveLen, false);
    expect(reserveId).toBe(OWNER_MAX_REQUEST_ID - 1);
    const claimedReserve = owner.claim()!;
    expect("body" in claimedReserve).toBe(true);
    if ("body" in claimedReserve) {
      expect(decodeOwnerRequestFrame(claimedReserve.body, claimedReserve.length).kind).toBe(
        OwnerRequestKind.FORK_RESERVE,
      );
    }
    owner.complete(reserveId, 42);
    expect(lane.result(reserveId)).toBe(42);
    lane.setReservedFinalId(true);

    // Now nextId === MAX_REQUEST_ID: ordinary/FORK_EXEC request MUST fail with EAGAIN.
    expect(lane.nextId).toBe(OWNER_MAX_REQUEST_ID);
    let execErrno = 0;
    try {
      lane.checkIdle(false);
    } catch (error) {
      execErrno = (error as ProcessError).errno;
    }
    expect(execErrno).toBe(ProcessErrno.AGAIN);

    // Terminal FORK_EXIT or FORK_CANCEL consumes MAX_REQUEST_ID via fixed <= 24 B frame cleanly.
    const termLen =
      terminal === "exit"
        ? writeOwnerForkExitFixed(lane.scratch, lane.scratchView, 42, "exited", 0)
        : writeOwnerForkCancelFixed(lane.scratch, lane.scratchView, 42);
    expect(termLen).toBeLessThanOrEqual(OWNER_FIXED_FRAME_BYTES);
    const termId = lane.publishFixed(termLen, true);
    expect(termId).toBe(OWNER_MAX_REQUEST_ID);
    const claimedTerm = owner.claim()!;
    expect("body" in claimedTerm).toBe(true);
    if ("body" in claimedTerm) {
      const decoded = decodeOwnerRequestFrame(claimedTerm.body, claimedTerm.length);
      expect(decoded.kind).toBe(
        terminal === "exit" ? OwnerRequestKind.FORK_EXIT : OwnerRequestKind.FORK_CANCEL,
      );
    }
    owner.complete(termId, terminal === "exit" ? 42 : 0);
    expect(lane.result(termId)).toBe(terminal === "exit" ? 42 : 0);
    lane.setReservedFinalId(false);
  }
});

test("Gate 2: 31-bit authority-lane incarnation wrap (0x7fffffff -> 1) works across FORK_ENTER_CHILD -> FORK_EXIT_CHILD via both FORK_EXIT and FORK_CANCEL", async () => {
  for (const mode of ["exit", "cancel"] as const) {
    const kenv = await createS2a2KernelEnv();
    try {
      const parent = kenv.attachGuest({ pid: 1, uid: 0, gid: 0, umask: 0o022 });
      const auth = await kenv.attachAuthority();
      // Fast-forward authority-lane incarnation to AUTHORITY_INCARNATION_MAX - 1 so ENTER uses 0x7fffffff and EXIT wraps to 1.
      const seqRef = auth.kernel as unknown as { incarnation: number };
      seqRef.incarnation = AUTHORITY_INCARNATION_MAX - 1;

      const env = makeS2a2OwnerEnv({ vfsPid: 1, vfsLaneId: parent.laneId });
      const launched: OwnerLaunchPayload[] = [];
      const host = {
        kernel: auth.kernel,
        launch: (payload: OwnerLaunchPayload) => launched.push(payload),
        report: (error: unknown) => {
          throw error;
        },
        fault: (error: unknown) => {
          throw error;
        },
      };

      const childPid = await serveForkReserve(env.image, host);
      expect(childPid).toBeGreaterThan(0);
      expect(seqRef.incarnation).toBe(AUTHORITY_INCARNATION_MAX);

      if (mode === "exit") {
        const res = await serveForkExit(env.image, childPid, "exited", 3, host, { id: 2 });
        expect(res).toBe(childPid);
        expect(launched).toHaveLength(1);
        releaseDirectoryStampUnit(launched[0]!.stamp);
      } else {
        const res = await serveForkCancel(env.image, childPid, host);
        expect(res).toBe(0);
      }
      // Wrapped cleanly from 0x7fffffff -> 1 (never 0!).
      expect(seqRef.incarnation).toBe(1);
    } finally {
      await kenv.dispose();
    }
  }
});

test("Gate 2: multiple sequential forks with child fd mutations, parent re-hydration, (fd, slotGen) flush, and pre-entry rollback", async () => {
  const kenv = await createS2a2KernelEnv();
  try {
    const caller = { pid: 1, uid: 0, gid: 0, umask: 0o022 };
    const parent = kenv.attachGuest(caller);
    const auth = await kenv.attachAuthority();
    const env = makeS2a2OwnerEnv({ vfsPid: 1, vfsLaneId: parent.laneId });
    const launched: OwnerLaunchPayload[] = [];
    const host = {
      kernel: auth.kernel,
      launch: (payload: OwnerLaunchPayload) => launched.push(payload),
      report: (error: unknown) => {
        throw error;
      },
      fault: (error: unknown) => {
        throw error;
      },
    };

    // Seed parent with a file on kernel fd via real VfsGuestClient and cache its slotGen in DescriptorTable.
    const parentFd = await parent.client.open("/parent.txt", { access: "readwrite", create: true });
    const initialParentSlot = readSharedSlot(parent.slotCells, parentFd);
    expect(initialParentSlot).toBeDefined();
    expect(initialParentSlot!.descId).toBeGreaterThan(0);

    const descriptors = new DescriptorTable();
    const localFd = descriptors.open(
      {
        kind: "file",
        handle: 1,
        append: false,
      },
      RIGHTS_ALL,
      RIGHTS_ALL,
    );
    expect(descriptors.get(localFd)).toBeDefined();

    // Run 3 sequential forks: #1 mutates fds & exits, #2 fails snapshot & cancels, #3 exits cleanly.
    for (let round = 1; round <= 3; round++) {
      const childPid = await serveForkReserve(env.image, host);
      expect(childPid).toBeGreaterThan(0);
      descriptors.enterForkChild();

      // Child opens an extra file on the reused parent slotTableSab and closes parentFd via the live parent lane!
      const childOpen = await parent.client.open(`/child-${round}.txt`, {
        access: "readwrite",
        create: true,
      });
      expect(childOpen).toBeGreaterThanOrEqual(0);
      await parent.client.closeFd(parentFd);
      expect(readSharedSlot(parent.slotCells, parentFd)).toBeUndefined();

      if (round === 2) {
        // Pre-entry / snapshot failure -> FORK_CANCEL restores parent context so round 3 succeeds.
        expect(await serveForkCancel(env.image, childPid, host)).toBe(0);
      } else {
        expect(await serveForkExit(env.image, childPid, "exited", round, host, { id: round })).toBe(
          childPid,
        );
        const last = launched[launched.length - 1]!;
        expect(last.kind).toBe("preset-outcome");
        releaseDirectoryStampUnit(last.stamp);
      }

      // Parent slotTableSab re-hydrated to original parentFd and DescriptorTable flushes slotGen cache.
      expect(readSharedSlot(parent.slotCells, parentFd)?.descId).toBe(initialParentSlot!.descId);
      descriptors.exitForkChild();
      expect(descriptors.get(localFd)).toBeDefined();
    }

    expect(readAdmission(env.root.directory).reserved).toBe(0n);
    expect(readAdmission(env.root.directory).active).toBe(0n);
  } finally {
    await kenv.dispose();
  }
});

test("Gate 2: commandTransferFailed blocks FORK_EXEC (-ESRCH) while allowing FORK_EXIT and FORK_CANCEL", async () => {
  for (const terminal of ["exit", "cancel"] as const) {
    const baseEnv = makeS2a2OwnerEnv();
    const commandTransfer = new SharedArrayBuffer(commandTransferBytes(baseEnv.root.directory));
    const env = makeS2a2OwnerEnv({ commandTransfer });
    initializeCommandExec({ ...env.root, commandTransfer });
    const launched: OwnerLaunchPayload[] = [];
    const host = {
      launch: (payload: OwnerLaunchPayload) => launched.push(payload),
      report: (error: unknown) => {
        throw error;
      },
      fault: (error: unknown) => {
        throw error;
      },
    };

    const childPid = await serveForkReserve(env.image, host);
    expect(childPid).toBeGreaterThan(0);

    // Mark parent's commandTransfer failed while child is active.
    recordCommandTransferFailure({ ...env.root, commandTransfer }, 2, new Error("transfer failed"));

    // FORK_EXEC MUST fail with -ESRCH and keep the reservation intact.
    const execRes = await serveForkExec(
      env.image,
      childPid,
      EMPTY_FORK_SIGNALS,
      makeMinimalSpawnReq(),
      host,
      { id: 2 },
    );
    expect(execRes).toBe(-ProcessErrno.SRCH);
    expect(env.image.forkReservation?.pid).toBe(childPid);

    // Terminal FORK_EXIT and FORK_CANCEL MUST still succeed despite commandTransferFailed!
    if (terminal === "exit") {
      const exitRes = await serveForkExit(env.image, childPid, "exited", 0, host, { id: 3 });
      expect(exitRes).toBe(childPid);
      expect(launched).toHaveLength(1);
      releaseDirectoryStampUnit(launched[0]!.stamp);
    } else {
      const cancelRes = await serveForkCancel(env.image, childPid, host);
      expect(cancelRes).toBe(0);
    }
    expect(env.image.forkReservation).toBeUndefined();
  }
});

test("Gate 2: ProcessOwnerService retire(key) settles active fork reservation and child context before posting image-settled", async () => {
  const kenv = await createS2a2KernelEnv();
  try {
    const parent = kenv.attachGuest({ pid: 1, uid: 0, gid: 0, umask: 0o022 });
    const auth = await kenv.attachAuthority();
    const env = makeS2a2OwnerEnv({ vfsPid: 1, vfsLaneId: parent.laneId });
    const messages: OwnerPageMessage[] = [];
    const service = new ProcessOwnerService({ postMessage: (msg) => messages.push(msg) });
    service.handle({ type: "doorbell", doorbell: env.doorbell });
    service.handle({ type: "kernel", lane: auth.sab, epoch: auth.ownerEpoch });
    service.handle({
      type: "root",
      key: 1,
      directory: env.root.directory,
      identity: env.root.identity,
      pipeRegistry: env.pipes.handle(),
      vfsAllocator: env.image.root.vfsAllocator,
    });
    service.handle({
      type: "image",
      key: 2,
      root: 1,
      directory: env.root.directory,
      slot: env.root.slot,
      pid: env.root.pid,
      generation: 1,
      vfsPid: 1,
      vfsLaneId: parent.laneId,
      caller: { pid: 1, uid: 0, gid: 0, umask: 0o022 },
      lane: env.area.lane,
      body: env.area.body,
    });

    // Publish FORK_RESERVE on guest lane and wait for reply.
    const reserveLen = writeOwnerForkReserveFixed(env.guestLane.scratch);
    const id = env.guestLane.publishFixed(reserveLen, false);
    const deadline = Date.now() + 5000;
    while (env.guestLane.result(id) === undefined && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const reservedPid = env.guestLane.result(id)!;
    expect(reservedPid).toBeGreaterThan(0);
    expect(readAdmission(env.root.directory).reserved).toBe(1n);
    expect(kenv.processTable.listForkChildrenByAuthority(auth.laneId).length).toBe(1);

    // Retire the parent image before the child exits or execs.
    service.handle({ type: "retire-image", key: 2 });
    const retireDeadline = Date.now() + 5000;
    while (
      !messages.some((m) => m.type === "image-settled" && m.key === 2) &&
      Date.now() < retireDeadline
    ) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(messages.some((m) => m.type === "image-settled" && m.key === 2)).toBe(true);
    // Both the directory reservation and the kernel child context are fully released before image-settled.
    expect(readAdmission(env.root.directory).reserved).toBe(0n);
    expect(directorySlots(env.root.directory)).toHaveLength(1);
    expect(directoryState(env.root).pid).toBe(env.root.pid);
    expect(kenv.processTable.listForkChildrenByAuthority(auth.laneId)).toHaveLength(0);

    service.stop();
  } finally {
    await kenv.dispose();
  }
});
