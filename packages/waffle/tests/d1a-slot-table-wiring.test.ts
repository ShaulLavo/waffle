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
  FD_RIGHT_STAT,
  FD_RIGHT_WRITE,
  KernelProcessTable,
  PinWordRegistry,
  ProcessFdTable,
  STATUS_FLAG_APPEND,
  STATUS_FLAG_NONBLOCK,
  SharedSlotTableWriter,
  SlotAccess,
  SlotKind,
  readSharedSlot,
  slotTableByteLength,
  type LastRefDrop,
} from "../vfs/kernel/index.js";
import { VFS_LANE_BYTES, VFS_SLOT_TABLE_BYTES } from "../vfs/runtime-bridge.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import { LaneSupervisor, VfsGuestClient, VfsKernelDispatcher } from "../vfs/transport/index.js";
import { WORD_PIN_DESC_ID } from "../vfs/transport/lane-layout.js";
import { ROOT_CALLER, type CallerContext } from "../vfs/types.js";
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js";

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
    const parent = new ProcessFdTable(10, engine.locks, { slotTable: parentWriter });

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
      rights: FD_RIGHT_READ | FD_RIGHT_WRITE | FD_RIGHT_STAT,
    });
    const parentPipeFd = parent.install(pipeOfd, { rights: FD_RIGHT_WRITE });
    const parentTtyFd = parent.install(ttyOfd, { rights: FD_RIGHT_READ | FD_RIGHT_WRITE });

    // Fork into a staged child with no slot table yet (simulates spawnProcess before attach).
    const staged = parent.cloneForFork(11);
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

    // Re-attaching the exact same SAB (same writer or a second writer over the same SAB) is idempotent.
    const sameBackingGen = readSharedSlot(childWriter.cells, parentVfsFd)!.generation;
    staged.attachSlotTable(childWriter);
    staged.attachSlotTable(new SharedSlotTableWriter(childWriter.sab));
    expect(readSharedSlot(childWriter.cells, parentVfsFd)!.generation).toBe(sameBackingGen);

    // Re-attaching a different SAB fails EEXIST without mutating existing table or slot generation.
    const conflicting = makeSlotWriter(16);
    expectErrnoSync(() => staged.attachSlotTable(conflicting), Errno.EEXIST);
    expect(staged.slotTable).toBe(childWriter);
    expect(readSharedSlot(childWriter.cells, parentVfsFd)!.generation).toBe(sameBackingGen);
    expect(readSharedSlot(conflicting.cells, parentVfsFd)).toBeUndefined();

    // Attaching to an exited table fails ESRCH.
    await staged.closeAll();
    expectErrnoSync(() => staged.attachSlotTable(makeSlotWriter(16)), Errno.ESRCH);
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

    const caller: CallerContext = { ...ROOT_CALLER, pid: 42 };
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
    const close1 = proc.fds.close(fd1);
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

    const close2 = proc.fds.close(fd2);
    await flushMicrotasks();
    expect(drops).toHaveLength(1);

    await dispatcher.detachLaneSettled(lane.view.laneId);
    expect(Atomics.load(lane.view.ctrl, WORD_PIN_DESC_ID)).toBe(0);
    expect(pinRegistry.isPinned(pipe2.slotDescId)).toBe(false);
    await close2;
    expect(drops).toHaveLength(2);
    expect(drops[1]).toMatchObject({ kind: "pipe-end", endpointId: 202 });

    // 3. Re-attach the same laneId after retirement: old pin binding was unregistered cleanly.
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

    const pipe3 = new CanonicalOfd({ kind: "pipe-end", endpointId: 303, direction: "write" });
    const fd3 = proc.fds.install(pipe3, { rights: FD_RIGHT_WRITE });
    expect(client2.pinSlot(fd3, SlotKind.PIPE, SlotAccess.WRITE)?.descId).toBe(pipe3.slotDescId);
    expect(pinRegistry.isPinned(pipe3.slotDescId)).toBe(true);
    const close3 = proc.fds.close(fd3);
    await flushMicrotasks();
    expect(drops).toHaveLength(2);
    // Re-attaching while active retires the previous lane state and clears its pin word too.
    const ch3 = new MessageChannel();
    await dispatcher.attachLaneSettled(reAdmitted.view, ch3.port1, {
      caller,
      generation: 3,
      slotTable: slotTableSab,
    });
    cleanups.push(() => ch3.port2.close());
    expect(Atomics.load(reAdmitted.view.ctrl, WORD_PIN_DESC_ID)).toBe(0);
    await close3;
    expect(drops).toHaveLength(3);
    expect(drops[2]).toMatchObject({ kind: "pipe-end", endpointId: 303 });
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
    const parentProc = processTable.requireProcess(parent.pid);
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
    await fs.host.spawnFds(parent.pid, childPid, [parentFd]);
    const spawned = await fs.attachSpawned(parent, {
      pid: childPid,
      parentPid: parent.pid,
      parentCaller: parent.caller,
      cloned: true,
    });
    expect(spawned.identity.slotTable).toBe(rolledBackSlotSab);
    const spawnedSlot = readSharedSlot(new Int32Array(spawned.identity.slotTable), 0);
    expect(spawnedSlot).toBeDefined();
    expect(spawnedSlot!.descId).toBe(parentSlot!.descId);

    // Claim and exit spawned child: charge stays held until BOTH kernel exit AND releaseLanes witness!
    const spawnedConn = fs.connect(spawned.identity);
    spawnedConn.port.close();
    await fs.reapProcess(spawned.identity);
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
});
