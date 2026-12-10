import { afterEach, describe, expect, test } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import {
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
  bytes,
  declareSharedMemoryPlatform,
  type RuntimeReservations,
} from "../memory/reservations.js";
import { encodeBytePath } from "../vfs/bytes.js";
import { VfsEngine } from "../vfs/engine.js";
import { Errno, VfsErrnoError, type ErrnoCode } from "../vfs/errno.js";
import {
  CanonicalOfd,
  FD_RIGHT_READ,
  FD_RIGHT_SET_FLAGS,
  FD_RIGHT_STAT,
  FD_RIGHT_WRITE,
  KernelProcessTable,
  PinWordRegistry,
  ProcessFdTable,
  SLOT_GEN,
  SLOT_WORDS,
  STATUS_FLAG_APPEND,
  STATUS_FLAG_NONBLOCK,
  SharedSlotTableWriter,
  SlotAccess,
  SlotKind,
  readSharedSlot,
  slotTableByteLength,
  type LastRefDrop,
} from "../vfs/kernel/index.js";
import {
  VFS_CELL_BYTES,
  VFS_IDENTITY_COUNTER_BYTES,
  VFS_LANE_BYTES,
  VFS_OWNER_STATES_BYTES,
  VFS_SLOT_TABLE_BYTES,
} from "../vfs/runtime-bridge.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import { createSlotTableCells } from "../vfs/transport/guest-client-encoding.js";
import {
  LaneSupervisor,
  VfsGuestClient,
  VfsKernelDispatcher,
  VfsOwnerLostError,
} from "../vfs/transport/index.js";
import {
  LaneState,
  WORD_ATTACH_GENERATION,
  WORD_OWNER_EPOCH,
  WORD_PIN_DESC_ID,
  WORD_STATE,
} from "../vfs/transport/lane-layout.js";
import { ROOT_CALLER, type CallerContext } from "../vfs/types.js";
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js";

/**
 * An unproven stop leaves the process's lane, slot table and its own two cells as debt, and the
 * filesystem-wide counter, owner-state table and runtime revocation word its Worker also mapped.
 */
const UNPROVEN_CONTEXT_BYTES =
  VFS_LANE_BYTES +
  VFS_SLOT_TABLE_BYTES +
  2 * VFS_CELL_BYTES +
  VFS_IDENTITY_COUNTER_BYTES +
  VFS_OWNER_STATES_BYTES +
  VFS_CELL_BYTES;

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makeSlotWriter(capacity = 32): SharedSlotTableWriter {
  return new SharedSlotTableWriter(new SharedArrayBuffer(slotTableByteLength(capacity)));
}

function expectErrnoSync(fn: () => unknown, expected: ErrnoCode): void {
  try {
    fn();
    throw new Error(`Expected VfsErrnoError(${expected}), but succeeded`);
  } catch (err) {
    expect(err).toBeInstanceOf(VfsErrnoError);
    expect((err as VfsErrnoError).errno).toBe(expected);
  }
}

async function flushMicrotasks(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

function holderCount(reservations: RuntimeReservations, label: string): number {
  return reservations.snapshot().holders.filter((h) => h.label === label).length;
}

function createTrackedLedger(budgetBytes = 64 * 1024 * 1024) {
  const receipts = new Map<object, number[]>();
  let receive!: (id: number) => void;
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budgetBytes),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  });
  const ledger = new SharedMemoryLedger(platform, undefined, (callback) => {
    receive = callback;
    return {
      register(target: object, id: number) {
        const list = receipts.get(target) ?? [];
        list.push(id);
        receipts.set(target, list);
      },
    };
  });
  const collect = (target: object) => {
    for (const id of receipts.get(target) ?? []) receive(id);
    receipts.delete(target);
  };
  return { reservations: ledger.openRuntime(platform), collect };
}

function createWithheldLedger(budgetBytes: number) {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budgetBytes),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  });
  // Withhold finalization receipts so only explicit proof-gated release can return charges.
  const ledger = new SharedMemoryLedger(platform, undefined, () => ({ register() {} }));
  return ledger.openRuntime(platform);
}

async function createFilesystemFixture(budgetBytes = 64 * 1024 * 1024) {
  const reservations = createWithheldLedger(budgetBytes);
  const Kernel = kernelWorkerClass();
  const fake = new Kernel();
  const fs = new SharedFilesystem(
    { storage: "memory", worker: () => fake as unknown as Worker },
    undefined,
    reservations,
  );
  cleanups.push(async () => {
    await fs.dispose();
    reservations.dispose();
  });
  await fs.ready();
  const processTable = Reflect.get(fake.kernel, "processTable") as KernelProcessTable;
  return { reservations, fs, fake, processTable };
}

describe("D1a-2a: slot-table ticketing, WORD_PIN_DESC_ID wiring, and attachSlotTable hydration", () => {
  test("ProcessFdTable.attachSlotTable hydrates staged VFS + direct-plane fds, propagates status flags, and enforces EEXIST/EMFILE/ESRCH without mutating state", async () => {
    const engine = new VfsEngine();
    await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o755 }), type: "tmpfs" });

    const parentWriter = makeSlotWriter(32);
    const parent = new ProcessFdTable(engine.locks, {
      lockOwnerPid: 10,
      slotTable: parentWriter,
    });

    const file = await engine.openPath(
      encodeBytePath("/shared.txt"),
      { access: "readwrite", create: true, mode: 0o644 },
      ROOT_CALLER,
    );
    const vfsOfd = new CanonicalOfd({ kind: "vfs", file });
    const pipeOfd = new CanonicalOfd({ kind: "pipe-end", endpointId: 77, direction: "write" });
    const ttyOfd = new CanonicalOfd({ kind: "tty", endpointId: 19, role: "slave" });

    const parentVfsFd = parent.install(vfsOfd, {
      cloexec: true,
      rights: FD_RIGHT_READ | FD_RIGHT_WRITE | FD_RIGHT_STAT | FD_RIGHT_SET_FLAGS,
    });
    const parentPipeFd = parent.install(pipeOfd, { rights: FD_RIGHT_WRITE });
    const parentTtyFd = parent.install(ttyOfd, { rights: FD_RIGHT_READ | FD_RIGHT_WRITE });

    // Fork into a staged child with no slot table yet (simulates spawnProcess before attach).
    const staged = parent.cloneForFork({ lockOwnerPid: 11 });
    expect(staged.slotTable).toBeUndefined();

    // Pre-populate stale garbage into the destination SAB so we prove clearAll() runs before hydration.
    const childWriter = makeSlotWriter(16);
    childWriter.writeSlot(10, {
      descId: 9999,
      kind: SlotKind.DEVICE,
      cloexec: false,
      nonBlock: false,
      append: false,
      access: SlotAccess.READ,
      endpointId: 5,
      datagram: false,
    });

    // Reject undersized capacity before mutating anything.
    const reserved = staged.reserveSlot(5);
    const tinyWriter = makeSlotWriter(3);
    expectErrnoSync(() => staged.attachSlotTable(tinyWriter), Errno.EMFILE);
    expect(staged.slotTable).toBeUndefined();
    expect(readSharedSlot(tinyWriter.cells, 0)).toBeUndefined();

    // Reject capacity smaller than a reserved slot too.
    const smallerThanReserved = makeSlotWriter(5);
    expectErrnoSync(() => staged.attachSlotTable(smallerThanReserved), Errno.EMFILE);
    expect(staged.slotTable).toBeUndefined();
    reserved.release();

    // Attach valid slot table and verify hydration of both VFS and direct-plane descriptors.
    staged.attachSlotTable(childWriter);
    expect(staged.slotTable).toBe(childWriter);
    expect(readSharedSlot(childWriter.cells, 10)).toBeUndefined();

    const childVfsSnap = readSharedSlot(childWriter.cells, parentVfsFd)!;
    expect(childVfsSnap.descId).toBe(vfsOfd.slotDescId);
    expect(childVfsSnap.kind).toBe(SlotKind.VFS);
    expect(childVfsSnap.cloexec).toBe(true);
    expect(childVfsSnap.nonBlock).toBe(false);
    expect(childVfsSnap.append).toBe(false);
    expect((childVfsSnap.access & SlotAccess.READ) !== 0).toBe(true);
    expect((childVfsSnap.access & SlotAccess.WRITE) !== 0).toBe(true);

    const childPipeSnap = readSharedSlot(childWriter.cells, parentPipeFd)!;
    expect(childPipeSnap.descId).toBe(pipeOfd.slotDescId);
    expect(childPipeSnap.kind).toBe(SlotKind.PIPE);
    expect(childPipeSnap.endpointId).toBe(77);
    expect((childPipeSnap.access & SlotAccess.WRITE) !== 0).toBe(true);
    expect((childPipeSnap.access & SlotAccess.READ) !== 0).toBe(false);

    const childTtySnap = readSharedSlot(childWriter.cells, parentTtyFd)!;
    expect(childTtySnap.descId).toBe(ttyOfd.slotDescId);
    expect(childTtySnap.kind).toBe(SlotKind.TTY);
    expect(childTtySnap.endpointId).toBe(19);

    // Subsequent setStatusFlags propagates across BOTH parent and late-attached child slot tables.
    parent.setStatusFlags(parentVfsFd, STATUS_FLAG_NONBLOCK | STATUS_FLAG_APPEND);
    const updatedParent = readSharedSlot(parentWriter.cells, parentVfsFd)!;
    const updatedChild = readSharedSlot(childWriter.cells, parentVfsFd)!;
    expect(updatedParent.nonBlock).toBe(true);
    expect(updatedParent.append).toBe(true);
    expect(updatedChild.nonBlock).toBe(true);
    expect(updatedChild.append).toBe(true);
    expect(updatedChild.generation).toBeGreaterThan(childVfsSnap.generation);

    // Re-attaching the exact same SAB (same writer, second wrapper, or real structuredClone) is idempotent.
    const sameBackingGen = readSharedSlot(childWriter.cells, parentVfsFd)!.generation;
    staged.attachSlotTable(childWriter);
    staged.attachSlotTable(new SharedSlotTableWriter(childWriter.sab));
    const clonedChildSab = structuredClone(childWriter.sab);
    expect(clonedChildSab).not.toBe(childWriter.sab);
    staged.attachSlotTable(new SharedSlotTableWriter(clonedChildSab));
    expect(readSharedSlot(childWriter.cells, parentVfsFd)!.generation).toBe(sameBackingGen);

    // Re-attaching an equal-sized different SAB (fresh or structured-cloned) fails EEXIST without
    // mutating existing table or fd 0 generation.
    const conflicting = makeSlotWriter(16);
    expectErrnoSync(() => staged.attachSlotTable(conflicting), Errno.EEXIST);
    const clonedConflicting = new SharedSlotTableWriter(structuredClone(conflicting.sab));
    expectErrnoSync(() => staged.attachSlotTable(clonedConflicting), Errno.EEXIST);
    expect(staged.slotTable).toBe(childWriter);
    expect(readSharedSlot(childWriter.cells, parentVfsFd)!.generation).toBe(sameBackingGen);
    expect(readSharedSlot(conflicting.cells, parentVfsFd)).toBeUndefined();

    // Closing or retiring drops the slot-table writer reference so dead rows never retain 64 KiB SABs (I13).
    await staged.closeAll();
    expect(staged.slotTable).toBeUndefined();
    expectErrnoSync(() => staged.attachSlotTable(makeSlotWriter(16)), Errno.ESRCH);

    const retireChild = parent.cloneForFork({
      lockOwnerPid: 12,
      slotTable: makeSlotWriter(16),
    });
    expect(retireChild.slotTable).toBeDefined();
    await retireChild.retireContext();
    expect(retireChild.slotTable).toBeUndefined();
    await parent.closeAll();
  });

  test("I1/I3: live VfsKernelDispatcher + PinWordRegistry + WORD_PIN_DESC_ID defers last-close while pinned, unblocks on detachLaneSettled (killed worker), and supports clean re-attach", async () => {
    const engine = new VfsEngine();
    await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o755 }), type: "tmpfs" });
    const pinRegistry = new PinWordRegistry();
    const drops: LastRefDrop[] = [];
    const processTable = new KernelProcessTable(engine, {
      pinRegistry,
      onLastRef: (drop) => drops.push(drop),
    });
    const supervisor = new LaneSupervisor({ ownerEpoch: 1 });
    const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable, pinRegistry });

    const caller: CallerContext = { ...ROOT_CALLER, contextKey: 42 };
    const slotTableSab = new SharedArrayBuffer(VFS_SLOT_TABLE_BYTES);
    const lane = supervisor.admitLane();
    expect(Atomics.load(lane.view.ctrl, WORD_PIN_DESC_ID)).toBe(0);

    const ch1 = new MessageChannel();
    await dispatcher.attachLaneSettled(lane.view, ch1.port1, {
      caller,
      generation: 1,
      slotTable: slotTableSab,
    });
    const client = new VfsGuestClient({
      laneId: lane.view.laneId,
      sab: lane.view.sab,
      doorbellPort: ch1.port2,
      ownerEpoch: supervisor.ownerEpoch,
      caller,
      attachGeneration: 1,
      slotTable: slotTableSab,
    });
    cleanups.push(async () => {
      client.close();
      await dispatcher.close();
      supervisor.terminateOwner("test cleanup");
    });

    const proc = processTable.requireProcess(42);
    const pipe1 = new CanonicalOfd({ kind: "pipe-end", endpointId: 101, direction: "write" });
    const fd1 = proc.fds.install(pipe1, { rights: FD_RIGHT_WRITE });

    // 1. Guest pins pipe1 via VfsGuestClient.pinSlot -> writes WORD_PIN_DESC_ID.
    const pinned1 = client.pinSlot(fd1, SlotKind.PIPE, SlotAccess.WRITE);
    expect(pinned1).toBeDefined();
    expect(pinned1!.descId).toBe(pipe1.slotDescId);
    expect(pinned1!.endpointId).toBe(101);
    expect(Atomics.load(lane.view.ctrl, WORD_PIN_DESC_ID)).toBe(pipe1.slotDescId);
    expect(pinRegistry.isPinned(pipe1.slotDescId)).toBe(true);

    // Closing the final fd defers onLastRef while pinned.
    proc.fds.close(fd1);
    expect(readSharedSlot(new Int32Array(slotTableSab), fd1)).toBeUndefined();
    const close1 = proc.fds.reclaimed();
    await flushMicrotasks();
    expect(drops).toHaveLength(0);

    // Unpinning clears WORD_PIN_DESC_ID = 0 and lets reclamation finish.
    client.unpinSlot();
    expect(Atomics.load(lane.view.ctrl, WORD_PIN_DESC_ID)).toBe(0);
    await close1;
    expect(drops).toHaveLength(1);
    expect(drops[0]).toMatchObject({ kind: "pipe-end", endpointId: 101 });

    // 2. Simulate a killed guest Worker mid-I/O: detachLaneSettled atomically clears WORD_PIN_DESC_ID and wakes drop.
    const pipe2 = new CanonicalOfd({ kind: "pipe-end", endpointId: 202, direction: "read" });
    const fd2 = proc.fds.install(pipe2, { rights: FD_RIGHT_READ });
    const pinned2 = client.pinSlot(fd2, SlotKind.PIPE, SlotAccess.READ);
    expect(pinned2?.descId).toBe(pipe2.slotDescId);
    expect(Atomics.load(lane.view.ctrl, WORD_PIN_DESC_ID)).toBe(pipe2.slotDescId);

    proc.fds.close(fd2);
    expect(readSharedSlot(new Int32Array(slotTableSab), fd2)).toBeUndefined();
    const close2 = proc.fds.reclaimed();
    await flushMicrotasks();
    expect(drops).toHaveLength(1);

    await dispatcher.detachLaneSettled(lane.view.laneId);
    expect(Atomics.load(lane.view.ctrl, WORD_PIN_DESC_ID)).toBe(0);
    expect(pinRegistry.isPinned(pipe2.slotDescId)).toBe(false);
    await close2;
    expect(drops).toHaveLength(2);
    expect(drops[1]).toMatchObject({ kind: "pipe-end", endpointId: 202 });

    // 3. Unadmitted sibling lane (both target=1/ack=0 AND omitted-generation target=0/ack=0)
    // cannot publish a pin before the kernel acknowledges attachment (I1).
    const unattachedSab = new SharedArrayBuffer(VFS_LANE_BYTES);
    const unattachedCtrl = new Int32Array(unattachedSab, 0, 64);
    Atomics.store(unattachedCtrl, WORD_OWNER_EPOCH, supervisor.ownerEpoch);
    Atomics.store(unattachedCtrl, WORD_ATTACH_GENERATION, 0);
    const unattachedCh = new MessageChannel();
    const unadmittedSibling = new VfsGuestClient({
      laneId: 999,
      sab: unattachedSab,
      doorbellPort: unattachedCh.port2,
      ownerEpoch: supervisor.ownerEpoch,
      caller,
      attachGeneration: 1,
      slotTable: slotTableSab,
    });
    const omittedGenCh = new MessageChannel();
    const omittedGenClient = new VfsGuestClient({
      laneId: 1000,
      sab: unattachedSab,
      doorbellPort: omittedGenCh.port2,
      ownerEpoch: supervisor.ownerEpoch,
      caller,
      slotTable: slotTableSab,
    });
    cleanups.push(() => {
      unadmittedSibling.close();
      omittedGenClient.close();
      unattachedCh.port1.close();
      omittedGenCh.port1.close();
    });
    const probePipe = new CanonicalOfd({ kind: "pipe-end", endpointId: 250, direction: "write" });
    const probeFd = proc.fds.install(probePipe, { rights: FD_RIGHT_WRITE });
    expect(unadmittedSibling.pinSlot(probeFd, SlotKind.PIPE, SlotAccess.WRITE)).toBeUndefined();
    expect(omittedGenClient.pinSlot(probeFd, SlotKind.PIPE, SlotAccess.WRITE)).toBeUndefined();
    expect(Atomics.load(unattachedCtrl, WORD_PIN_DESC_ID)).toBe(0);
    await proc.fds.close(probeFd);

    // 4. Re-attach the same laneId after retirement (freshly re-initialized lane SAB): old pin binding was unregistered cleanly.
    Atomics.store(lane.view.ctrl, WORD_OWNER_EPOCH, supervisor.ownerEpoch);
    Atomics.store(lane.view.ctrl, WORD_STATE, LaneState.IDLE);
    const reAdmitted = supervisor.registerExternalLane(lane.view.laneId, lane.view.sab);
    // Simulate a dirty pin word before re-attach to verify resetLaneControlForAttach clears it.
    Atomics.store(reAdmitted.view.ctrl, WORD_PIN_DESC_ID, 12345);
    const ch2 = new MessageChannel();
    await dispatcher.attachLaneSettled(reAdmitted.view, ch2.port1, {
      caller,
      generation: 2,
      slotTable: slotTableSab,
    });
    expect(Atomics.load(reAdmitted.view.ctrl, WORD_PIN_DESC_ID)).toBe(0);

    const client2 = new VfsGuestClient({
      laneId: reAdmitted.view.laneId,
      sab: reAdmitted.view.sab,
      doorbellPort: ch2.port2,
      ownerEpoch: supervisor.ownerEpoch,
      caller,
      attachGeneration: 2,
      slotTable: slotTableSab,
    });
    cleanups.push(() => client2.close());

    // 5. Logical revocation (releasePin: false) fences RPCs WITHOUT clearing or unregistering an active pin (I1).
    const pipe3 = new CanonicalOfd({ kind: "pipe-end", endpointId: 303, direction: "write" });
    const fd3 = proc.fds.install(pipe3, { rights: FD_RIGHT_WRITE });
    expect(client2.pinSlot(fd3, SlotKind.PIPE, SlotAccess.WRITE)?.descId).toBe(pipe3.slotDescId);
    expect(pinRegistry.isPinned(pipe3.slotDescId)).toBe(true);
    await dispatcher.detachLaneSettled(reAdmitted.view.laneId, { releasePin: false });
    expect(Atomics.load(reAdmitted.view.ctrl, WORD_STATE)).toBe(LaneState.OWNER_LOST);
    expect(Atomics.load(reAdmitted.view.ctrl, WORD_PIN_DESC_ID)).toBe(pipe3.slotDescId);
    expect(pinRegistry.isPinned(pipe3.slotDescId)).toBe(true);
    // New pin attempts after revocation are refused.
    expect(client2.pinSlot(fd3, SlotKind.PIPE, SlotAccess.WRITE)).toBeUndefined();
    proc.fds.close(fd3);
    expect(readSharedSlot(new Int32Array(slotTableSab), fd3)).toBeUndefined();
    const close3 = proc.fds.reclaimed();
    await flushMicrotasks();
    expect(drops).toHaveLength(3);
    // Guest finishing direct I/O clears its pin and lets reclamation finish.
    client2.unpinSlot();
    expect(Atomics.load(reAdmitted.view.ctrl, WORD_PIN_DESC_ID)).toBe(0);
    await close3;
    expect(drops).toHaveLength(4);
    expect(drops[3]).toMatchObject({ kind: "pipe-end", endpointId: 303 });

    // 6. Logical revocation followed by quiescence/stop witness (releasePin: true) clears a stuck pin.
    Atomics.store(lane.view.ctrl, WORD_OWNER_EPOCH, supervisor.ownerEpoch);
    Atomics.store(lane.view.ctrl, WORD_STATE, LaneState.IDLE);
    const reAdmitted2 = supervisor.registerExternalLane(lane.view.laneId, lane.view.sab);
    const ch3 = new MessageChannel();
    await dispatcher.attachLaneSettled(reAdmitted2.view, ch3.port1, {
      caller,
      generation: 3,
      slotTable: slotTableSab,
    });
    const client3 = new VfsGuestClient({
      laneId: reAdmitted2.view.laneId,
      sab: reAdmitted2.view.sab,
      doorbellPort: ch3.port2,
      ownerEpoch: supervisor.ownerEpoch,
      caller,
      attachGeneration: 3,
      slotTable: slotTableSab,
    });
    cleanups.push(() => client3.close());
    const pipe4 = new CanonicalOfd({ kind: "pipe-end", endpointId: 404, direction: "write" });
    const fd4 = proc.fds.install(pipe4, { rights: FD_RIGHT_WRITE });
    expect(client3.pinSlot(fd4, SlotKind.PIPE, SlotAccess.WRITE)?.descId).toBe(pipe4.slotDescId);
    await dispatcher.detachLaneSettled(reAdmitted2.view.laneId, { releasePin: false });
    proc.fds.close(fd4);
    expect(readSharedSlot(new Int32Array(slotTableSab), fd4)).toBeUndefined();
    const close4 = proc.fds.reclaimed();
    await flushMicrotasks();
    expect(drops).toHaveLength(4);
    await dispatcher.detachLaneSettled(reAdmitted2.view.laneId, { releasePin: true });
    expect(Atomics.load(reAdmitted2.view.ctrl, WORD_PIN_DESC_ID)).toBe(0);
    await close4;
    expect(drops).toHaveLength(5);
    expect(drops[4]).toMatchObject({ kind: "pipe-end", endpointId: 404 });

    // 7. A stuck odd SLOT_GEN (kernel stopped mid-update) never spins readSharedSlot or pinSlot forever.
    Atomics.store(lane.view.ctrl, WORD_OWNER_EPOCH, supervisor.ownerEpoch);
    Atomics.store(lane.view.ctrl, WORD_STATE, LaneState.IDLE);
    const reAdmitted3 = supervisor.registerExternalLane(lane.view.laneId, lane.view.sab);
    const ch4 = new MessageChannel();
    await dispatcher.attachLaneSettled(reAdmitted3.view, ch4.port1, {
      caller,
      generation: 4,
      slotTable: slotTableSab,
    });
    const client4 = new VfsGuestClient({
      laneId: reAdmitted3.view.laneId,
      sab: reAdmitted3.view.sab,
      doorbellPort: ch4.port2,
      ownerEpoch: supervisor.ownerEpoch,
      caller,
      attachGeneration: 4,
      slotTable: slotTableSab,
    });
    cleanups.push(() => client4.close());
    const pipe5 = new CanonicalOfd({ kind: "pipe-end", endpointId: 505, direction: "write" });
    const fd5 = proc.fds.install(pipe5, { rights: FD_RIGHT_WRITE });
    const slotCells = new Int32Array(slotTableSab);
    const oddGen = (Atomics.load(slotCells, fd5 * SLOT_WORDS + SLOT_GEN) + 1) | 0;
    Atomics.store(slotCells, fd5 * SLOT_WORDS + SLOT_GEN, oddGen);
    expect(readSharedSlot(slotCells, fd5)).toBeUndefined();
    expect(client4.pinSlot(fd5, SlotKind.PIPE, SlotAccess.WRITE)).toBeUndefined();
    expect(Atomics.load(reAdmitted3.view.ctrl, WORD_PIN_DESC_ID)).toBe(0);
    Atomics.store(slotCells, fd5 * SLOT_WORDS + SLOT_GEN, (oddGen + 1) | 0);
    await proc.fds.close(fd5);
  });

  test("guest-reachable slot-table pin/unpin paths resist tampered Atomics and SharedArrayBuffer builtins", async () => {
    const engine = new VfsEngine();
    await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o755 }), type: "tmpfs" });
    const pinRegistry = new PinWordRegistry();
    const processTable = new KernelProcessTable(engine, { pinRegistry });
    const supervisor = new LaneSupervisor({ ownerEpoch: 1 });
    const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable, pinRegistry });
    const caller: CallerContext = { ...ROOT_CALLER, contextKey: 55 };
    const slotTableSab = new SharedArrayBuffer(VFS_SLOT_TABLE_BYTES);
    const lane = supervisor.admitLane();
    const ch = new MessageChannel();
    await dispatcher.attachLaneSettled(lane.view, ch.port1, {
      caller,
      generation: 1,
      slotTable: slotTableSab,
    });
    const proc = processTable.requireProcess(55);
    const pipe = new CanonicalOfd({ kind: "pipe-end", endpointId: 505, direction: "write" });
    const fd = proc.fds.install(pipe, { rights: FD_RIGHT_WRITE });
    const client = new VfsGuestClient({
      laneId: lane.view.laneId,
      sab: lane.view.sab,
      doorbellPort: ch.port2,
      ownerEpoch: supervisor.ownerEpoch,
      caller,
      attachGeneration: 1,
      slotTable: slotTableSab,
    });

    const origLoad = Atomics.load;
    const origStore = Atomics.store;
    const origCas = Atomics.compareExchange;
    const origSabByteLength = Object.getOwnPropertyDescriptor(
      SharedArrayBuffer.prototype,
      "byteLength",
    )!;
    try {
      Atomics.load = (() => {
        throw new Error("tampered Atomics.load");
      }) as typeof Atomics.load;
      Atomics.store = (() => {
        throw new Error("tampered Atomics.store");
      }) as typeof Atomics.store;
      Atomics.compareExchange = (() => {
        throw new Error("tampered Atomics.compareExchange");
      }) as typeof Atomics.compareExchange;
      Object.defineProperty(SharedArrayBuffer.prototype, "byteLength", {
        configurable: true,
        get() {
          throw new Error("tampered SAB.byteLength");
        },
      });
      const cells = createSlotTableCells(slotTableSab)!;
      expect(readSharedSlot(cells, fd)?.descId).toBe(pipe.slotDescId);
      const snap = client.pinSlot(fd, SlotKind.PIPE, SlotAccess.WRITE);
      expect(snap?.descId).toBe(pipe.slotDescId);
      expect(origLoad(lane.view.ctrl, WORD_PIN_DESC_ID)).toBe(pipe.slotDescId);
      client.close();
      expect(origLoad(lane.view.ctrl, WORD_PIN_DESC_ID)).toBe(0);
    } finally {
      Atomics.load = origLoad;
      Atomics.store = origStore;
      Atomics.compareExchange = origCas;
      Object.defineProperty(SharedArrayBuffer.prototype, "byteLength", origSabByteLength);
      await dispatcher.close();
      supervisor.terminateOwner("test cleanup");
    }
  });

  test("I13: SharedFilesystem tickets filesystem-slot-table per context, shares across siblings, hydrates staged successors before attach settles, recycles on rollback, and releases strictly on witness", async () => {
    const { reservations, fs, processTable } = await createFilesystemFixture();
    await fs.writeFile("/staged.txt", "hello-slot-table");

    const baseLanes = holderCount(reservations, "filesystem-root");
    const baseSlots = holderCount(reservations, "filesystem-slot-table");
    const baseAvailable = reservations.snapshot().availableBytes!;
    expect(baseLanes).toBe(1);
    expect(baseSlots).toBe(1);
    expect(
      reservations
        .snapshot()
        .holders.filter((h) => h.label === "filesystem-slot-table")
        .every((h) => h.declaredBytes === VFS_SLOT_TABLE_BYTES),
    ).toBe(true);

    // 1. Primary private identity tickets 1 lane + 1 slot table (64 KiB).
    const parent = fs.createPrivateIdentity();
    expect(parent.slotTable.byteLength).toBe(VFS_SLOT_TABLE_BYTES);
    expect(holderCount(reservations, "filesystem-root")).toBe(baseLanes + 1);
    expect(holderCount(reservations, "filesystem-slot-table")).toBe(baseSlots + 1);
    expect(reservations.ownsBuffer("filesystem-slot-table", parent.slotTable)).toBe(true);

    const parentConn = fs.connect(parent);
    cleanups.push(() => parentConn.port.close());
    await fs.drain();

    // 2. Sibling thread reuses parent.slotTable with ZERO extra slot-table allocation or charge.
    const siblingConn = fs.connectSibling(parent);
    cleanups.push(() => siblingConn.port.close());
    expect(siblingConn.slotTable).toBe(parent.slotTable);
    expect(holderCount(reservations, "filesystem-root")).toBe(baseLanes + 2);
    expect(holderCount(reservations, "filesystem-slot-table")).toBe(baseSlots + 1);
    await fs.drain();

    // Install a VFS fd on parent and verify parent's shared slot table mirrors it.
    const parentProc = processTable.requireProcess(parent.contextKey);
    const engine = Reflect.get(processTable, "engine") as VfsEngine;
    const file = await engine.openPath(
      encodeBytePath("/staged.txt"),
      { access: "read" },
      parent.caller,
    );
    const parentFd = parentProc.fds.install(new CanonicalOfd({ kind: "vfs", file }), {
      rights: FD_RIGHT_READ | FD_RIGHT_STAT,
    });
    const parentSlot = readSharedSlot(new Int32Array(parent.slotTable), parentFd);
    expect(parentSlot).toBeDefined();
    expect(parentSlot!.kind).toBe(SlotKind.VFS);

    // 3. stageSuccessor tickets a separate slot table and hydrates staged descriptors BEFORE resolving.
    const successor = await fs.stageSuccessor(parent, [parentFd]);
    expect(successor.identity.slotTable).not.toBe(parent.slotTable);
    expect(holderCount(reservations, "filesystem-slot-table")).toBe(baseSlots + 2);
    const childSlot = readSharedSlot(new Int32Array(successor.identity.slotTable), 0);
    expect(childSlot).toBeDefined();
    expect(childSlot!.descId).toBe(parentSlot!.descId);
    expect(childSlot!.kind).toBe(SlotKind.VFS);
    expect((childSlot!.access & SlotAccess.READ) !== 0).toBe(true);

    // 4. Rolling back an unclaimed staged successor recycles its zeroed slot table into spareSlotTables.
    const rolledBackSlotSab = successor.identity.slotTable;
    await successor.rollback();
    expect(readSharedSlot(new Int32Array(rolledBackSlotSab), 0)).toBeUndefined();
    const spareSlots = Reflect.get(fs, "spareSlotTables") as SharedArrayBuffer[];
    expect(spareSlots).toContain(rolledBackSlotSab);

    // 5. attachSpawned reuses the recycled spare slot table and hydrates adopted staged fds before resolving.
    const childPid = 9001;
    await fs.host.spawnFds(parent.contextKey, childPid, [parentFd]);
    const spawned = await fs.attachSpawned(parent, {
      contextKey: childPid,
      parentContextKey: parent.contextKey,
      parentCaller: parent.caller,
      task: { taskPid: 9001, parentTaskPid: 0 },
      cloned: true,
    });
    expect(spawned.identity.slotTable).toBe(rolledBackSlotSab);
    const spawnedSlot = readSharedSlot(new Int32Array(spawned.identity.slotTable), 0);
    expect(spawnedSlot).toBeDefined();
    expect(spawnedSlot!.descId).toBe(parentSlot!.descId);

    // Claim and exit spawned child: kernel releases its slot-table writer BEFORE page refunds!
    const spawnedConn = fs.connect(spawned.identity);
    spawnedConn.port.close();
    const deadSpawnedRow = (
      Reflect.get(processTable, "processes") as Map<number, { fds: ProcessFdTable }>
    ).get(spawned.identity.contextKey)!;
    expect(deadSpawnedRow.fds.slotTable).toBeDefined();
    await fs.reapProcess(spawned.identity);
    expect(deadSpawnedRow.fds.slotTable).toBeUndefined();
    expect(reservations.ownsBuffer("filesystem-slot-table", spawned.identity.slotTable)).toBe(true);
    fs.releaseLanes(spawned.identity);
    expect(reservations.ownsBuffer("filesystem-slot-table", spawned.identity.slotTable)).toBe(
      false,
    );

    // Exit parent + sibling: both lanes and slot table return cleanly to baseline!
    fs.detachSibling(siblingConn);
    await fs.reapProcess(parent);
    fs.releaseLanes(parent);
    await fs.drain();

    expect(holderCount(reservations, "filesystem-root")).toBe(baseLanes);
    expect(holderCount(reservations, "filesystem-slot-table")).toBe(baseSlots);
    expect(reservations.snapshot().availableBytes).toBe(baseAvailable);
  });

  test("I13: budget refusal on filesystem-slot-table leaves zero leaked filesystem-root charges or allocator IDs", async () => {
    const { reservations, fs } = await createFilesystemFixture();

    // Fill available budget so a 68 KiB lane fits, but the 64 KiB slot table does NOT.
    const available = reservations.snapshot().availableBytes!;
    const room = VFS_LANE_BYTES + 1024;
    expect(room).toBeLessThan(VFS_LANE_BYTES + VFS_SLOT_TABLE_BYTES);
    const filler = reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(available - room),
    });

    const lanesBefore = holderCount(reservations, "filesystem-root");
    const slotsBefore = holderCount(reservations, "filesystem-slot-table");
    const availableBefore = reservations.snapshot().availableBytes!;
    const counter = new Int32Array(fs.rootIdentity.allocator);
    const laneIdBefore = Atomics.load(counter, 0);
    const pidBefore = Atomics.load(counter, 1);

    expect(() => fs.createPrivateIdentity()).toThrow(SharedMemoryAdmissionError);

    expect(holderCount(reservations, "filesystem-root")).toBe(lanesBefore);
    expect(holderCount(reservations, "filesystem-slot-table")).toBe(slotsBefore);
    expect(reservations.snapshot().availableBytes).toBe(availableBefore);
    expect(Atomics.load(counter, 0)).toBe(laneIdBefore);
    expect(Atomics.load(counter, 1)).toBe(pidBefore);
    expect(filler.byteLength).toBe(available - room);
  });

  test("I13: spareSlotTables caps at SPARE_LANES and refunds excess, and createIdentity exposes slotTable past disposal", async () => {
    const { reservations, fs } = await createFilesystemFixture();
    const parent = fs.createPrivateIdentity();
    const parentConn = fs.connect(parent);
    cleanups.push(() => parentConn.port.close());
    await fs.drain();

    // Stage 6 successors simultaneously, then roll all 6 back: at most 4 stay in spareSlotTables and 2 refund.
    const staged = [];
    for (let i = 0; i < 6; i++) {
      staged.push(await fs.stageSuccessor(parent, []));
    }
    const baseSlots = holderCount(reservations, "filesystem-slot-table");
    expect(baseSlots).toBe(1 + 1 + 6); // root + parent + 6 staged
    for (const s of staged) {
      await s.rollback();
    }
    const spareSlots = Reflect.get(fs, "spareSlotTables") as SharedArrayBuffer[];
    expect(spareSlots.length).toBe(4);
    expect(holderCount(reservations, "filesystem-slot-table")).toBe(1 + 1 + 4);

    // createIdentity exposes both sab and slotTable so disposal leaves them awaiting collection.
    const external = fs.createIdentity();
    expect(reservations.ownsBuffer("filesystem-slot-table", external.slotTable)).toBe(true);
    await fs.reapProcess(parent);
    fs.releaseLanes(parent);
    await fs.dispose();
    reservations.dispose();

    const remainingSlots = reservations
      .snapshot()
      .holders.filter((h) => h.label === "filesystem-slot-table");
    expect(remainingSlots).toHaveLength(1);
    expect(remainingSlots[0]!.state).toBe("awaiting-collection");
    expect(external.slotTable.byteLength).toBe(VFS_SLOT_TABLE_BYTES);
  });

  test("I13: rollback whose kernel release fails (owner lost, stop unproven) neither zeroes nor pools a mapped slot table", async () => {
    const { reservations, fs, processTable } = await createFilesystemFixture();
    await fs.writeFile("/mapped.txt", "keep");
    const parent = fs.createPrivateIdentity();
    const parentConn = fs.connect(parent);
    cleanups.push(() => parentConn.port.close());
    await fs.drain();

    const parentProc = processTable.requireProcess(parent.contextKey);
    const engine = Reflect.get(processTable, "engine") as VfsEngine;
    const file = await engine.openPath(
      encodeBytePath("/mapped.txt"),
      { access: "read" },
      parent.caller,
    );
    const parentFd = parentProc.fds.install(new CanonicalOfd({ kind: "vfs", file }), {
      rights: FD_RIGHT_READ,
    });

    const staged = await fs.stageSuccessor(parent, [parentFd]);
    const slotSab = staged.identity.slotTable;
    const beforeSnap = readSharedSlot(new Int32Array(slotSab), 0);
    expect(beforeSnap).toBeDefined();

    // Simulate owner-lost error on exitProcess while kernel stop is NOT yet proven.
    const host = fs.host as { exitProcess(pid: number): Promise<void> };
    const origExit = host.exitProcess.bind(host);
    host.exitProcess = async () => {
      throw new VfsOwnerLostError("owner lost before release proof");
    };
    try {
      await staged.rollback();
    } finally {
      host.exitProcess = origExit;
    }

    // Must NOT have zeroed or pooled the potentially still-mapped buffer, and must keep its charge!
    expect(readSharedSlot(new Int32Array(slotSab), 0)?.descId).toBe(beforeSnap!.descId);
    const spareSlots = Reflect.get(fs, "spareSlotTables") as SharedArrayBuffer[];
    expect(spareSlots).not.toContain(slotSab);
    expect(reservations.ownsBuffer("filesystem-slot-table", slotSab)).toBe(true);
  });

  test("page wrapper collection never refunds a guest-connected lane or slot table until exit proof", async () => {
    const { reservations, collect } = createTrackedLedger();
    const Kernel = kernelWorkerClass();
    const fake = new Kernel();
    const fs = new SharedFilesystem(
      { storage: "memory", worker: () => fake as unknown as Worker },
      undefined,
      reservations,
    );
    await fs.ready();

    const proven = fs.createPrivateIdentity();
    const provenConn = fs.connect(proven);
    const unproven = fs.createPrivateIdentity();
    const unprovenConn = fs.connect(unproven);
    cleanups.push(() => {
      provenConn.port.close();
      unprovenConn.port.close();
    });
    await fs.drain();

    // Kernel releases both processes and drops its strong pins, then page wrappers finalize.
    await fs.reapProcess(proven);
    await fs.reapProcess(unproven);
    collect(proven.sab);
    collect(proven.slotTable);
    collect(unproven.sab);
    collect(unproven.slotTable);
    // Neither guest has proven exit: both lanes and both slot tables stay charged.
    expect(reservations.ownsBuffer("filesystem-root", proven.sab)).toBe(true);
    expect(reservations.ownsBuffer("filesystem-slot-table", proven.slotTable)).toBe(true);
    expect(reservations.ownsBuffer("filesystem-root", unproven.sab)).toBe(true);
    expect(reservations.ownsBuffer("filesystem-slot-table", unproven.slotTable)).toBe(true);

    // Unproven stop turns its lane and slot table into permanent debt.
    fs.releaseLanes(unproven, false);
    await fs.dispose();
    reservations.dispose();
    const afterDispose = reservations.snapshot();
    expect(afterDispose.debtBytes).toBe(UNPROVEN_CONTEXT_BYTES);
    expect(afterDispose.holders.filter((h) => h.label === "filesystem-root")).toMatchObject([
      { state: "awaiting-collection" },
      { state: "debt" },
    ]);
    expect(afterDispose.holders.filter((h) => h.label === "filesystem-slot-table")).toMatchObject([
      { state: "awaiting-collection" },
      { state: "debt" },
    ]);

    // Late positive exit proof refunds the proven guest's lane and slot table; debt remains.
    fs.releaseLanes(proven, true);
    await flushMicrotasks();
    const afterProof = reservations.snapshot();
    expect(afterProof.holders.filter((h) => h.label === "filesystem-root")).toMatchObject([
      { state: "debt" },
    ]);
    expect(afterProof.holders.filter((h) => h.label === "filesystem-slot-table")).toMatchObject([
      { state: "debt" },
    ]);
    expect(afterProof.debtBytes).toBe(UNPROVEN_CONTEXT_BYTES);
  });

  test("exposed staged successors, refused attaches, and post-disposal late proofs preserve exit-proof accounting", async () => {
    // 1. Exposed staged successor keeps deferred holds across wrapper collection and clears on late post-disposal proof.
    {
      const { reservations, collect } = createTrackedLedger();
      const Kernel = kernelWorkerClass();
      const fake = new Kernel();
      const fs = new SharedFilesystem(
        { storage: "memory", worker: () => fake as unknown as Worker },
        undefined,
        reservations,
      );
      await fs.ready();
      const source = fs.createPrivateIdentity();
      const sourceConn = fs.connect(source);
      fs.exposeProcess(source.contextKey);
      const unprovenSucc = await fs.stageSuccessor(source, []);
      const provenSucc = await fs.stageSuccessor(source, []);
      const unprovenConn = fs.connect(unprovenSucc.identity);
      const provenConn = fs.connect(provenSucc.identity);
      cleanups.push(() => {
        sourceConn.port.close();
        unprovenConn.port.close();
        provenConn.port.close();
      });
      await fs.drain();
      await fs.reapProcess(source);
      await fs.reapProcess(unprovenSucc.identity);
      await fs.reapProcess(provenSucc.identity);
      collect(source.sab);
      collect(source.slotTable);
      collect(unprovenSucc.identity.sab);
      collect(unprovenSucc.identity.slotTable);
      collect(provenSucc.identity.sab);
      collect(provenSucc.identity.slotTable);
      // All 3 exposed processes remain charged before guest exit proof (root + 3 = 4 lanes/slots).
      expect(holderCount(reservations, "filesystem-root")).toBe(4);
      expect(holderCount(reservations, "filesystem-slot-table")).toBe(4);

      fs.releaseLanes(unprovenSucc.identity, false);
      await fs.dispose();
      reservations.dispose();
      // Late positive exit proof after performDispose() cleared exposedPids still clears source & provenSucc.
      fs.releaseLanes(source, true);
      fs.releaseLanes(provenSucc.identity, true);
      expect(holderCount(reservations, "filesystem-root")).toBe(1);
      expect(holderCount(reservations, "filesystem-slot-table")).toBe(1);
      expect(reservations.snapshot().debtBytes).toBe(UNPROVEN_CONTEXT_BYTES);
    }

    // 2. Embedder-kernel posted lane clears on late post-disposal positive proof without registering kernelRetirement reactions.
    {
      const { reservations, collect } = createTrackedLedger();
      const Kernel = kernelWorkerClass();
      const fake = new Kernel();
      const fs = new SharedFilesystem(
        { storage: "memory", worker: () => fake as unknown as Worker },
        undefined,
        reservations,
        true,
      );
      await fs.ready();
      const id = fs.createPrivateIdentity();
      const conn = fs.connect(id);
      cleanups.push(() => conn.port.close());
      await fs.drain();
      await fs.reapProcess(id);
      collect(id.sab);
      collect(id.slotTable);
      expect(holderCount(reservations, "filesystem-root")).toBe(2);
      expect(holderCount(reservations, "filesystem-slot-table")).toBe(2);
      await fs.dispose();
      reservations.dispose();
      // Root lane/slot are exposed on embedder kernel too; collect them to isolate guest refund.
      collect(fs.rootIdentity.sab);
      collect(fs.rootIdentity.slotTable);
      fs.releaseLanes(id, true);
      expect(holderCount(reservations, "filesystem-root")).toBe(0);
      expect(holderCount(reservations, "filesystem-slot-table")).toBe(0);
    }

    // 3. Refused primary attach drops its kernel pin without losing the guest hold or unproven debt.
    {
      const { reservations, collect } = createTrackedLedger();
      const Kernel = kernelWorkerClass();
      const fake = new Kernel();
      const fs = new SharedFilesystem(
        { storage: "memory", worker: () => fake as unknown as Worker },
        undefined,
        reservations,
      );
      await fs.ready();
      const dispatcher = Reflect.get(fake.kernel, "dispatcher") as VfsKernelDispatcher;
      const origAttach = dispatcher.attachLaneSettled.bind(dispatcher);
      const id = fs.createPrivateIdentity();
      dispatcher.attachLaneSettled = (...args) => {
        dispatcher.attachLaneSettled = origAttach;
        if (args[0].laneId === id.laneId) throw new VfsErrnoError(Errno.ESRCH, "retired");
        return origAttach(...args);
      };
      const conn = fs.connect(id);
      cleanups.push(() => conn.port.close());
      await flushMicrotasks(10);
      // Refused attach unpinned the lane, but wrapper collection must not drop its guest-mapped charge.
      collect(id.sab);
      collect(id.slotTable);
      expect(holderCount(reservations, "filesystem-root")).toBe(2);
      expect(holderCount(reservations, "filesystem-slot-table")).toBe(2);
      fs.releaseLanes(id, false);
      await fs.dispose();
      reservations.dispose();
      expect(reservations.snapshot().debtBytes).toBe(UNPROVEN_CONTEXT_BYTES);
    }
  });
});
