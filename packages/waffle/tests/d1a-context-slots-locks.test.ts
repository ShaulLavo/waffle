import { describe, expect, test } from "bun:test";
import { encodeBytePath } from "../vfs/bytes.js";
import { VfsEngine } from "../vfs/engine.js";
import { Errno, VfsErrnoError, type ErrnoCode } from "../vfs/errno.js";
import {
  CanonicalOfd,
  FD_FLAG_CLOEXEC,
  FD_RIGHT_READ,
  FD_RIGHT_SET_FLAGS,
  FD_RIGHT_STAT,
  FD_RIGHT_WRITE,
  FsContextTable,
  PinWordRegistry,
  ProcessFdTable,
  SLOT_BYTES,
  SLOT_DESC_ID,
  SLOT_ENDPOINT,
  SLOT_FLAGS,
  SLOT_FLAG_APPEND,
  SLOT_FLAG_CLOEXEC,
  SLOT_FLAG_NONBLOCK,
  SLOT_GEN,
  SLOT_WORDS,
  STATUS_FLAG_APPEND,
  STATUS_FLAG_NONBLOCK,
  SharedSlotTableWriter,
  SlotAccess,
  SlotKind,
  pinSharedSlot,
  readSharedSlot,
  rightsToSlotAccess,
  slotTableByteLength,
  unpinSharedSlot,
  type LastRefDrop,
  type SharedSlotSnapshot,
} from "../vfs/kernel/index.js";
import { WASI_GRANT_ALL, wasiBaseWithin } from "../vfs/kernel/grant.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import { LaneSupervisor, VfsGuestClient, VfsKernelDispatcher } from "../vfs/transport/index.js";
import { ROOT_CALLER, type CallerContext } from "../vfs/types.js";

const dec = new TextDecoder();

function makeSlotTable(capacity = 32): SharedSlotTableWriter {
  return new SharedSlotTableWriter(new SharedArrayBuffer(slotTableByteLength(capacity)));
}

function makePinBuffer(words = 4): Int32Array {
  return new Int32Array(new SharedArrayBuffer(words * Int32Array.BYTES_PER_ELEMENT));
}

async function expectErrno(promise: Promise<unknown>, expected: ErrnoCode): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected VfsErrnoError(${expected}), but resolved`);
  } catch (err) {
    expect(err).toBeInstanceOf(VfsErrnoError);
    expect((err as VfsErrnoError).errno).toBe(expected);
  }
}

async function createKernelEnv(options?: {
  readonly pinRegistry?: PinWordRegistry;
  readonly onLastRef?: (drop: LastRefDrop) => void;
}) {
  const engine = new VfsEngine();
  await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o755 }), type: "tmpfs" });
  const processTable = new FsContextTable(engine, options);
  const supervisor = new LaneSupervisor({ ownerEpoch: 1 });
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable });
  const clients: VfsGuestClient[] = [];

  const attachClient = (caller: CallerContext): VfsGuestClient => {
    const lane = supervisor.admitLane();
    const channel = new MessageChannel();
    dispatcher.attachLane(lane.view, channel.port1, { caller });
    const client = new VfsGuestClient({
      laneId: lane.view.laneId,
      sab: lane.view.sab,
      doorbellPort: channel.port2,
      ownerEpoch: supervisor.ownerEpoch,
      caller,
    });
    clients.push(client);
    return client;
  };

  const dispose = async (): Promise<void> => {
    await dispatcher.close();
    for (const client of clients) client.close();
    supervisor.terminateOwner("d1a-1 test teardown");
  };

  /**
   * Stage `child` as `parent`'s exec successor the way a fork child's exec does
   * (`proc/owner/spawn.ts`): same task, `FD_CLOEXEC` descriptors dropped.
   */
  const stageExec = (parent: number, child: number) =>
    processTable.stageContext({
      parentContext: parent,
      childContext: child,
      sameTask: true,
      dropCloexec: true,
      port: 0,
    });

  return { engine, processTable, attachClient, stageExec, dispose };
}

describe("D1a-1: shared slot table, pin-word last-close scan, task lock owner, fchdir", () => {
  test("I1: pin-word scan defers last-close drop across shared contexts until unpin or killed-worker unregister", async () => {
    const pinRegistry = new PinWordRegistry();
    const drops: LastRefDrop[] = [];
    const onLastRef = (drop: LastRefDrop) => {
      drops.push(drop);
    };

    const slotsP = makeSlotTable(16);
    const slotsQ = makeSlotTable(16);
    const tableP = new ProcessFdTable(undefined, {
      lockOwnerPid: 10,
      slotTable: slotsP,
      pinRegistry,
      onLastRef,
    });
    const tableQ = new ProcessFdTable(undefined, {
      lockOwnerPid: 11,
      slotTable: slotsQ,
      pinRegistry,
      onLastRef,
    });

    const pinWords = makePinBuffer(4);
    const unregisterLaneP = pinRegistry.register(1, pinWords, 0);

    const pipeOfd = new CanonicalOfd({ kind: "pipe-end", endpointId: 77, direction: "write" });
    const fdP = tableP.install(pipeOfd);
    const fdQ = tableQ.install(pipeOfd, { retain: true });

    // P pins its shared slot via Michael-2004 hazard pointer before direct-plane write.
    const pinned = pinSharedSlot(slotsP.cells, fdP, pinWords, 0, SlotKind.PIPE, SlotAccess.WRITE);
    expect(pinned).toBeDefined();
    expect(pinned!.descId).toBe(pipeOfd.slotDescId);
    expect(pinned!.endpointId).toBe(77);
    expect(pinRegistry.isPinned(pipeOfd.slotDescId)).toBe(true);

    // Sibling closes P's slot, then Q closes the final reference.
    tableP.close(fdP);
    expect(readSharedSlot(slotsP.cells, fdP)).toBeUndefined();
    expect(drops).toHaveLength(0);

    let lastCloseDone = false;
    // The close commits at once; only the last-reference reclamation waits for the pin.
    tableQ.close(fdQ);
    expect(readSharedSlot(slotsQ.cells, fdQ)).toBeUndefined();
    const lastClose = tableQ.reclaimed().then(() => {
      lastCloseDone = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(lastCloseDone).toBe(false);
    expect(drops).toHaveLength(0);

    // Direct-plane unpin (without explicit IPC message) unblocks reclamation promptly.
    unpinSharedSlot(pinWords, 0);
    await lastClose;
    expect(lastCloseDone).toBe(true);
    expect(drops).toEqual([
      {
        kind: "pipe-end",
        endpointId: 77,
        descriptionId: pipeOfd.id,
        slotDescId: pipeOfd.slotDescId,
      },
    ]);

    // Simulated killed Worker: lane unregisters while pin word still holds descId -> zero leaked pins.
    const killedOfd = new CanonicalOfd({ kind: "pipe-end", endpointId: 88, direction: "read" });
    const killedFd = tableP.install(killedOfd);
    const killedPin = pinSharedSlot(
      slotsP.cells,
      killedFd,
      pinWords,
      0,
      SlotKind.PIPE,
      SlotAccess.READ,
    );
    expect(killedPin?.descId).toBe(killedOfd.slotDescId);
    expect(Atomics.load(pinWords, 0)).toBe(killedOfd.slotDescId);

    tableP.close(killedFd);
    const killedClose = tableP.reclaimed();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(drops).toHaveLength(1);

    unregisterLaneP();
    expect(Atomics.load(pinWords, 0)).toBe(0);
    expect(pinRegistry.isPinned(killedOfd.slotDescId)).toBe(false);

    await killedClose;
    expect(drops).toHaveLength(2);
    expect(drops[1]).toEqual({
      kind: "pipe-end",
      endpointId: 88,
      descriptionId: killedOfd.id,
      slotDescId: killedOfd.slotDescId,
    });

    // Duplicate live lane ID or backing pin-word address must be rejected without losing active pins.
    const dupPinWords = makePinBuffer(2);
    const liveUnreg = pinRegistry.register(42, dupPinWords, 0);
    const liveOfd = new CanonicalOfd({ kind: "pipe-end", endpointId: 99, direction: "write" });
    const liveFd = tableP.install(liveOfd);
    expect(
      pinSharedSlot(slotsP.cells, liveFd, dupPinWords, 0, SlotKind.PIPE, SlotAccess.WRITE),
    ).toBeDefined();
    expect(() => pinRegistry.register(42, dupPinWords, 1)).toThrow(RangeError);
    expect(() => pinRegistry.register(43, dupPinWords, 0)).toThrow(RangeError);
    expect(pinRegistry.isPinned(liveOfd.slotDescId)).toBe(true);
    unpinSharedSlot(dupPinWords, 0);
    liveUnreg();
    // Re-registering after unregister succeeds cleanly and a stale unregister cannot clear it.
    const nextUnreg = pinRegistry.register(42, dupPinWords, 0);
    Atomics.store(dupPinWords, 0, liveOfd.slotDescId);
    liveUnreg();
    expect(Atomics.load(dupPinWords, 0)).toBe(liveOfd.slotDescId);
    expect(pinRegistry.isPinned(liveOfd.slotDescId)).toBe(true);

    // Distinct structured-cloned SAB wrappers over the same shared bytes must also be rejected,
    // both while actively pinned (without disturbing the live pin) and while idle (0).
    const clonedSab = structuredClone(dupPinWords.buffer);
    const clonedPinWords = new Int32Array(clonedSab);
    expect(clonedPinWords.buffer).not.toBe(dupPinWords.buffer);
    expect(() => pinRegistry.register(44, clonedPinWords, 0)).toThrow(RangeError);
    expect(Atomics.load(dupPinWords, 0)).toBe(liveOfd.slotDescId);
    expect(pinRegistry.isPinned(liveOfd.slotDescId)).toBe(true);
    unpinSharedSlot(dupPinWords, 0);
    expect(() => pinRegistry.register(44, clonedPinWords, 0)).toThrow(RangeError);
    expect(Atomics.load(dupPinWords, 0)).toBe(0);
    nextUnreg();
    await tableP.close(liveFd);

    // VFS file descriptors publish SlotKind.VFS and stay out of direct-plane socket pinning.
    const engine = new VfsEngine();
    await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o755 }), type: "tmpfs" });
    const vfsFile = await engine.openPath(
      "/slot-check.txt",
      { access: "readwrite", create: true },
      ROOT_CALLER,
    );
    const vfsOfd = new CanonicalOfd({ kind: "vfs", file: vfsFile });
    const vfsFd = tableP.install(vfsOfd);
    expect(readSharedSlot(slotsP.cells, vfsFd)?.kind).toBe(SlotKind.VFS);
    expect(
      pinSharedSlot(slotsP.cells, vfsFd, dupPinWords, 0, SlotKind.SOCKET, SlotAccess.WRITE),
    ).toBeUndefined();
    expect(Atomics.load(dupPinWords, 0)).toBe(0);
    await tableP.close(vfsFd);
  });

  test("I2: slot access bits reject read-only writes and rights narrowing bumps SLOT_GEN", async () => {
    const slots = makeSlotTable(16);
    const pinWords = makePinBuffer(2);
    const table = new ProcessFdTable(undefined, { lockOwnerPid: 20, slotTable: slots });

    // Read-only grant rejects WRITE pin immediately without polluting pinWords.
    const roOfd = new CanonicalOfd({ kind: "socket-end", endpointId: 401, datagram: false });
    const roFd = table.install(roOfd, { rights: FD_RIGHT_READ | FD_RIGHT_STAT });
    expect(pinSharedSlot(slots.cells, roFd, pinWords, 0, SlotKind.SOCKET, SlotAccess.WRITE)).toBe(
      undefined,
    );
    expect(Atomics.load(pinWords, 0)).toBe(0);

    const roSnap = pinSharedSlot(slots.cells, roFd, pinWords, 0, SlotKind.SOCKET, SlotAccess.READ);
    expect(roSnap).toBeDefined();
    unpinSharedSlot(pinWords, 0);

    // Writable descriptor narrows rights -> SLOT_GEN bumps (even, strictly increasing) & rejects WRITE.
    const rwOfd = new CanonicalOfd({ kind: "socket-end", endpointId: 402, datagram: false });
    const rwFd = table.install(rwOfd, {
      rights: FD_RIGHT_READ | FD_RIGHT_WRITE | FD_RIGHT_SET_FLAGS,
    });
    const before = readSharedSlot(slots.cells, rwFd)!;
    expect(before.generation & 1).toBe(0);
    expect((before.access & SlotAccess.WRITE) !== 0).toBe(true);
    expect(rightsToSlotAccess(FD_RIGHT_READ | FD_RIGHT_WRITE) & SlotAccess.WRITE).toBe(
      SlotAccess.WRITE,
    );

    const writablePin = pinSharedSlot(
      slots.cells,
      rwFd,
      pinWords,
      0,
      SlotKind.SOCKET,
      SlotAccess.WRITE,
    );
    expect(writablePin?.generation).toBe(before.generation);
    unpinSharedSlot(pinWords, 0);

    table.narrowGrant(
      rwFd,
      wasiBaseWithin(FD_RIGHT_READ | FD_RIGHT_SET_FLAGS, true),
      WASI_GRANT_ALL,
      {
        kernelRights: true,
      },
    );
    const after = readSharedSlot(slots.cells, rwFd)!;
    expect(after.generation).toBeGreaterThan(before.generation);
    expect(after.generation & 1).toBe(0);
    expect((after.access & SlotAccess.WRITE) === 0).toBe(true);
    expect((after.access & SlotAccess.READ) !== 0).toBe(true);
    expect(pinSharedSlot(slots.cells, rwFd, pinWords, 0, SlotKind.SOCKET, SlotAccess.WRITE)).toBe(
      undefined,
    );

    // Verify packed slot words and flag updates across dup'd OFD descriptors.
    const dupFd = table.dup(rwFd, { cloexec: true });
    table.setStatusFlags(rwFd, STATUS_FLAG_NONBLOCK | STATUS_FLAG_APPEND);
    const dupSnap = readSharedSlot(slots.cells, dupFd)!;
    expect(dupSnap.cloexec).toBe(true);
    expect(dupSnap.nonBlock).toBe(true);
    const base = dupFd * SLOT_WORDS;
    expect(SLOT_BYTES).toBe(SLOT_WORDS * 4);
    expect(Atomics.load(slots.cells, base + SLOT_GEN)).toBe(dupSnap.generation);
    expect(Atomics.load(slots.cells, base + SLOT_DESC_ID)).toBe(rwOfd.slotDescId);
    expect((Atomics.load(slots.cells, base + SLOT_FLAGS) & SLOT_FLAG_CLOEXEC) !== 0).toBe(true);
    expect((Atomics.load(slots.cells, base + SLOT_FLAGS) & SLOT_FLAG_NONBLOCK) !== 0).toBe(true);
    expect((Atomics.load(slots.cells, base + SLOT_FLAGS) & SLOT_FLAG_APPEND) === 0).toBe(true);
    expect(Atomics.load(slots.cells, base + SLOT_ENDPOINT)).toBe(402);

    slots.clearAll();
    expect(readSharedSlot(slots.cells, rwFd)).toBeUndefined();
    expect(readSharedSlot(slots.cells, dupFd)).toBeUndefined();
  });

  test("I3: TTY, socket-end, and device slots resolve lock-free and emit onLastRef only on final close", async () => {
    const drops: LastRefDrop[] = [];
    const onLastRef = (drop: LastRefDrop) => {
      drops.push(drop);
    };

    const parentSlots = makeSlotTable(16);
    const childSlots = makeSlotTable(16);
    const parent = new ProcessFdTable(undefined, {
      lockOwnerPid: 30,
      slotTable: parentSlots,
      onLastRef,
    });

    const ttyMaster = new CanonicalOfd({ kind: "tty", endpointId: 12, role: "master" });
    const ttySlave = new CanonicalOfd({ kind: "tty", endpointId: 13, role: "slave" });
    const sockEnd = new CanonicalOfd({ kind: "socket-end", endpointId: 505, datagram: false });
    const devOfd = new CanonicalOfd({ kind: "device", deviceKind: 9, unit: 0 });

    const fdMaster = parent.install(ttyMaster);
    const fdSlave = parent.install(ttySlave);
    const fdSock = parent.install(sockEnd);
    const fdDev = parent.install(devOfd);
    const fdSlaveDup = parent.dup(fdSlave);

    const snapMaster: SharedSlotSnapshot = readSharedSlot(parentSlots.cells, fdMaster)!;
    const snapSlave: SharedSlotSnapshot = readSharedSlot(parentSlots.cells, fdSlave)!;
    const snapSock: SharedSlotSnapshot = readSharedSlot(parentSlots.cells, fdSock)!;
    const snapDev: SharedSlotSnapshot = readSharedSlot(parentSlots.cells, fdDev)!;

    expect(snapMaster.kind).toBe(SlotKind.TTY);
    expect(snapMaster.endpointId).toBe(12);
    expect(snapSlave.kind).toBe(SlotKind.TTY);
    expect(snapSlave.endpointId).toBe(13);
    expect(snapSock.kind).toBe(SlotKind.SOCKET);
    expect(snapSock.endpointId).toBe(505);
    expect(snapDev.kind).toBe(SlotKind.DEVICE);
    expect(snapDev.endpointId).toBe(9);

    // Clone into a fork child sharing every endpoint.
    const child = parent.cloneForFork({ lockOwnerPid: 31, slotTable: childSlots });
    expect(readSharedSlot(childSlots.cells, fdMaster)?.endpointId).toBe(12);
    expect(readSharedSlot(childSlots.cells, fdSock)?.endpointId).toBe(505);

    // Shared status flags (`O_NONBLOCK`) stay coherent across inherited slot tables in both directions.
    const childSockBefore = readSharedSlot(childSlots.cells, fdSock)!;
    expect(childSockBefore.nonBlock).toBe(false);
    parent.setStatusFlags(fdSock, STATUS_FLAG_NONBLOCK);
    const childSockAfter = readSharedSlot(childSlots.cells, fdSock)!;
    expect(childSockAfter.nonBlock).toBe(true);
    expect(childSockAfter.generation).toBeGreaterThan(childSockBefore.generation);
    child.setStatusFlags(fdSock, 0);
    expect(readSharedSlot(parentSlots.cells, fdSock)!.nonBlock).toBe(false);

    // Closing parent's descriptors must NOT fire onLastRef while child retains them.
    await parent.close(fdMaster);
    await parent.close(fdSlave);
    await parent.close(fdSlaveDup);
    await parent.close(fdSock);
    await parent.close(fdDev);
    expect(readSharedSlot(parentSlots.cells, fdMaster)).toBeUndefined();
    expect(drops).toHaveLength(0);

    // Replacing child's fdMaster via dup2 from fdSock updates slot generation & drops ttyMaster.
    const genBeforeReplace = readSharedSlot(childSlots.cells, fdMaster)!.generation;
    await child.dup2(fdSock, fdMaster);
    const replaced = readSharedSlot(childSlots.cells, fdMaster)!;
    expect(replaced.kind).toBe(SlotKind.SOCKET);
    expect(replaced.endpointId).toBe(505);
    expect(replaced.generation).toBeGreaterThan(genBeforeReplace);
    expect(drops).toEqual([
      {
        kind: "tty",
        endpointId: 12,
        descriptionId: ttyMaster.id,
        slotDescId: ttyMaster.slotDescId,
      },
    ]);

    // Closing child's remaining references emits each remaining endpoint exactly once.
    await child.closeAll();
    expect(drops.map((d) => `${d.kind}:${d.endpointId}`).sort()).toEqual([
      "device:9",
      "socket-end:505",
      "tty:12",
      "tty:13",
    ]);
  });

  test("I5 & I14: POSIX record locks use taskPid in F_GETLK, survive exec predecessor retireContext, and release on task exit", async () => {
    const env = await createKernelEnv();
    try {
      const slotsA = makeSlotTable(32);
      const slotsA2 = makeSlotTable(32);

      const callerA: CallerContext = { contextKey: 7, uid: 0, gid: 0, umask: 0o022 };
      const callerB: CallerContext = { contextKey: 9, uid: 0, gid: 0, umask: 0o022 };
      const ctxA = env.processTable.createProcess({
        context: 7,
        task: { taskPid: 100, parentTaskPid: 0 },
        caller: callerA,
        slotTable: slotsA,
      });
      const ctxB = env.processTable.createProcess({
        context: 9,
        task: { taskPid: 101, parentTaskPid: 0 },
        caller: callerB,
      });

      expect(ctxA.taskPid).toBe(100);
      expect(ctxB.taskPid).toBe(101);
      expect(env.processTable.getByContextKey(ctxA.contextKey)).toBe(ctxA);

      const clientA = env.attachClient(callerA);
      const clientB = env.attachClient(callerB);

      const fdLock = await clientA.open("/task-lock.txt", {
        access: "readwrite",
        create: true,
        exclusive: true,
        mode: 0o644,
      });
      const fdCloexec = await clientA.open("/cloexec-only.txt", {
        access: "readwrite",
        create: true,
        exclusive: true,
        cloexec: true,
        mode: 0o644,
      });
      const ttyOfd = new CanonicalOfd({ kind: "tty", endpointId: 55, role: "slave" });
      const fdTty = ctxA.fds.install(ttyOfd);
      const sockCloexecOfd = new CanonicalOfd({
        kind: "socket-end",
        endpointId: 66,
        datagram: false,
      });
      const fdSockCloexec = ctxA.fds.install(sockCloexecOfd, { cloexec: true });

      await clientA.fcntlLock(fdLock, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 64n,
      });
      await clientA.fcntlLock(fdCloexec, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 64n,
      });

      const fdB = await clientB.open("/task-lock.txt", { access: "readwrite" });
      const fdBCloexec = await clientB.open("/cloexec-only.txt", { access: "readwrite" });
      const conflictBeforeExec = await clientB.fcntlGetLock(fdB, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 64n,
      });
      expect(conflictBeforeExec).toBeDefined();
      expect(conflictBeforeExec!.pid).toBe(100);
      expect(
        (
          await clientB.fcntlGetLock(fdBCloexec, {
            style: "posix",
            type: "exclusive",
            start: 0n,
            length: 64n,
          })
        )?.pid,
      ).toBe(100);

      // Rolling back a staged exec successor must NOT release either inherited or CLOEXEC locks!
      await env.stageExec(7, 80);
      await env.processTable.retireContext(80);
      expect(
        (
          await clientB.fcntlGetLock(fdB, {
            style: "posix",
            type: "exclusive",
            start: 0n,
            length: 64n,
          })
        )?.pid,
      ).toBe(100);
      expect(
        (
          await clientB.fcntlGetLock(fdBCloexec, {
            style: "posix",
            type: "exclusive",
            start: 0n,
            length: 64n,
          })
        )?.pid,
      ).toBe(100);

      // Stage exec successor Context A2 sharing taskPid=100 with a fresh contextKey.
      await env.stageExec(7, 8);
      const ctxA2 = env.processTable.requireProcess(8);
      // The successor's lane attach hydrates its slot table from the staged descriptors.
      ctxA2.fds.attachSlotTable(slotsA2);
      expect(ctxA2.taskPid).toBe(100);
      expect(ctxA2.contextKey).not.toBe(ctxA.contextKey);
      expect(env.processTable.getByContextKey(ctxA2.contextKey)).toBe(ctxA2);
      expect(ctxA2.fds.get(fdLock)).toBeDefined();
      expect(ctxA2.fds.get(fdTty)).toBeDefined();
      expect(readSharedSlot(slotsA2.cells, fdTty)?.endpointId).toBe(55);
      expect(ctxA2.fds.get(fdCloexec)).toBeUndefined();
      expect(ctxA2.fds.get(fdSockCloexec)).toBeUndefined();

      env.processTable.publishProcess(8);

      // Retire predecessor Context A on exec commit: releases FD_CLOEXEC locks while preserving
      // inherited descriptors' taskPid=100 record locks!
      await env.processTable.retireContext(7);
      expect(env.processTable.getProcess(7)).toBeUndefined();
      expect(env.processTable.getByContextKey(ctxA.contextKey)).toBeUndefined();
      expect(readSharedSlot(slotsA.cells, fdLock)).toBeUndefined();
      expect(sockCloexecOfd.isClosed).toBe(true);
      expect(ttyOfd.isClosed).toBe(false);

      // CLOEXEC lock was released on exec commit; rival can now acquire it immediately.
      expect(
        await clientB.fcntlGetLock(fdBCloexec, {
          style: "posix",
          type: "exclusive",
          start: 0n,
          length: 64n,
        }),
      ).toBeUndefined();
      await clientB.fcntlLock(fdBCloexec, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 64n,
      });

      const conflictAfterRetire = await clientB.fcntlGetLock(fdB, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 64n,
      });
      expect(conflictAfterRetire).toBeDefined();
      expect(conflictAfterRetire!.pid).toBe(100);

      // Post-exec successor acquires a brand-new POSIX lock under taskPid=100; closing it clears it.
      const clientA2 = env.attachClient({ contextKey: 8, uid: 0, gid: 0, umask: 0o022 });
      const fdPostExec = await clientA2.open("/post-exec.txt", {
        access: "readwrite",
        create: true,
        exclusive: true,
        mode: 0o644,
      });
      await clientA2.fcntlLock(fdPostExec, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 32n,
      });
      const fdBPostExec = await clientB.open("/post-exec.txt", { access: "readwrite" });
      expect(
        (
          await clientB.fcntlGetLock(fdBPostExec, {
            style: "posix",
            type: "exclusive",
            start: 0n,
            length: 32n,
          })
        )?.pid,
      ).toBe(100);
      await clientA2.closeFd(fdPostExec);
      expect(
        await clientB.fcntlGetLock(fdBPostExec, {
          style: "posix",
          type: "exclusive",
          start: 0n,
          length: 32n,
        }),
      ).toBeUndefined();

      // True task exit of Context A2 releases taskPid=100's POSIX lock -> F_GETLK observes F_UNLCK.
      await env.processTable.exitProcess(8);
      expect(ttyOfd.isClosed).toBe(true);

      const conflictAfterExit = await clientB.fcntlGetLock(fdB, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 64n,
      });
      expect(conflictAfterExit).toBeUndefined();

      // A supplied ProcessFdTable must agree with the context's task lock owner.
      expect(() =>
        env.processTable.createProcess(
          { context: 12, task: { taskPid: 700, parentTaskPid: 0 } },
          new ProcessFdTable(env.engine.locks, { lockOwnerPid: 12 }),
        ),
      ).toThrow(VfsErrnoError);
      expect(env.processTable.getProcess(12)).toBeUndefined();

      const customFds = new ProcessFdTable(env.engine.locks, { lockOwnerPid: 713 });
      const derivedProc = env.processTable.createProcess(
        { context: 13, task: { taskPid: 713, parentTaskPid: 0 } },
        customFds,
      );
      expect(derivedProc.taskPid).toBe(713);
      const client13 = env.attachClient({ contextKey: 13, uid: 0, gid: 0, umask: 0o022 });
      const fd13 = await client13.open("/post-exec.txt", { access: "readwrite" });
      await client13.fcntlLock(fd13, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 16n,
      });
      expect(
        (
          await clientB.fcntlGetLock(fdBPostExec, {
            style: "posix",
            type: "exclusive",
            start: 0n,
            length: 16n,
          })
        )?.pid,
      ).toBe(713);
      await client13.closeFd(fd13);
      expect(
        await clientB.fcntlGetLock(fdBPostExec, {
          style: "posix",
          type: "exclusive",
          start: 0n,
          length: 16n,
        }),
      ).toBeUndefined();
    } finally {
      await env.dispose();
    }
  });

  test("retireContext fences immediately, stays joinable across listeners/repeated calls/exitAll, and blocks recreation", async () => {
    const pinRegistry = new PinWordRegistry();
    const drops: LastRefDrop[] = [];
    const env = await createKernelEnv({
      pinRegistry,
      onLastRef: (drop) => drops.push(drop),
    });
    const pinWords = makePinBuffer(2);
    const unregister = pinRegistry.register(70, pinWords, 0);
    try {
      const slots = makeSlotTable(16);
      env.processTable.createProcess({ context: 70, task: { taskPid: 700, parentTaskPid: 0 } });
      const child = env.processTable.createProcess({
        context: 71,
        task: { taskPid: 701, parentTaskPid: 700 },
        slotTable: slots,
      });
      const pipeOfd = new CanonicalOfd({ kind: "pipe-end", endpointId: 303, direction: "write" });
      const pipeFd = child.fds.install(pipeOfd);
      expect(
        pinSharedSlot(slots.cells, pipeFd, pinWords, 0, SlotKind.PIPE, SlotAccess.WRITE),
      ).toBeDefined();

      // Pre-retiring an unused context PID fences both exec staging and createProcess.
      await env.processTable.retireContext(99);
      await expect(env.stageExec(70, 99)).rejects.toThrow(VfsErrnoError);
      expect(() => env.processTable.createProcess({ context: 99 })).toThrow(VfsErrnoError);

      let listenerRetirePid: Promise<void> | undefined;
      let listenerRetireKey: Promise<void> | undefined;
      const unsub = env.processTable.onProcessExit((exitedPid) => {
        if (exitedPid !== 71) return;
        listenerRetirePid = env.processTable.retireContext(71);
        listenerRetireKey = env.processTable.retireContextByKey(child.contextKey);
      });

      let retire1Done = false;
      let retire2Done = false;
      let listenerRetirePidDone = false;
      let listenerRetireKeyDone = false;
      let exitAllDone = false;
      const retire1 = env.processTable.retireContext(71).then(() => {
        retire1Done = true;
      });
      unsub();
      const listenerPidDone = listenerRetirePid!.then(() => {
        listenerRetirePidDone = true;
      });
      const listenerKeyDone = listenerRetireKey!.then(() => {
        listenerRetireKeyDone = true;
      });
      // Immediately fenced: lookup hides it, ensureProcess and createProcess refuse recreation.
      expect(env.processTable.getProcess(71)).toBeUndefined();
      expect(env.processTable.getByContextKey(child.contextKey)).toBeUndefined();
      expect(() =>
        env.processTable.ensureProcess({ contextKey: 71, uid: 0, gid: 0, umask: 0o022 }),
      ).toThrow(VfsErrnoError);
      expect(() => env.processTable.createProcess({ context: 71 })).toThrow(VfsErrnoError);

      // Listener joins, repeated retireContext, and exitAll must ALL wait for the pin.
      const retire2 = env.processTable.retireContext(71).then(() => {
        retire2Done = true;
      });
      const exitAllPromise = env.processTable.exitAll().then(() => {
        exitAllDone = true;
      });

      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(retire1Done).toBe(false);
      expect(retire2Done).toBe(false);
      expect(listenerRetirePidDone).toBe(false);
      expect(listenerRetireKeyDone).toBe(false);
      expect(exitAllDone).toBe(false);
      expect(drops).toHaveLength(0);

      unpinSharedSlot(pinWords, 0);
      await Promise.all([retire1, retire2, listenerPidDone, listenerKeyDone, exitAllPromise]);
      expect(retire1Done).toBe(true);
      expect(retire2Done).toBe(true);
      expect(listenerRetirePidDone).toBe(true);
      expect(listenerRetireKeyDone).toBe(true);
      expect(exitAllDone).toBe(true);
      expect(drops).toHaveLength(1);
      expect(drops[0]?.endpointId).toBe(303);

      // Ordinary exitProcess followed by listener retireContext + retireContextByKey must also join the pin.
      const exitChildSlots = makeSlotTable(16);
      const exitChild = env.processTable.createProcess({
        context: 72,
        task: { taskPid: 702, parentTaskPid: 0 },
        slotTable: exitChildSlots,
      });
      const exitPipe = new CanonicalOfd({ kind: "pipe-end", endpointId: 304, direction: "write" });
      const exitPipeFd = exitChild.fds.install(exitPipe);
      expect(
        pinSharedSlot(
          exitChildSlots.cells,
          exitPipeFd,
          pinWords,
          0,
          SlotKind.PIPE,
          SlotAccess.WRITE,
        ),
      ).toBeDefined();

      let exitJoinedByPid: Promise<void> | undefined;
      let exitJoinedByKey: Promise<void> | undefined;
      const unsubExit = env.processTable.onProcessExit((exitedPid) => {
        if (exitedPid !== 72) return;
        exitJoinedByPid = env.processTable.retireContext(72);
        exitJoinedByKey = env.processTable.retireContextByKey(exitChild.contextKey);
      });

      let exitDone = false;
      let exitJoinedPidDone = false;
      let exitJoinedKeyDone = false;
      const exitFirst = env.processTable.exitProcess(72).then(() => {
        exitDone = true;
      });
      unsubExit();
      const exitPidTrack = exitJoinedByPid!.then(() => {
        exitJoinedPidDone = true;
      });
      const exitKeyTrack = exitJoinedByKey!.then(() => {
        exitJoinedKeyDone = true;
      });

      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(exitDone).toBe(false);
      expect(exitJoinedPidDone).toBe(false);
      expect(exitJoinedKeyDone).toBe(false);
      expect(drops).toHaveLength(1);

      unpinSharedSlot(pinWords, 0);
      await Promise.all([exitFirst, exitPidTrack, exitKeyTrack]);
      expect(exitDone).toBe(true);
      expect(exitJoinedPidDone).toBe(true);
      expect(exitJoinedKeyDone).toBe(true);
      expect(drops).toHaveLength(2);
      expect(drops[1]?.endpointId).toBe(304);
    } finally {
      unregister();
      await env.dispose();
    }
  });

  test("exit and retire join a closed slot's pending last-reference reclamation", async () => {
    const pinRegistry = new PinWordRegistry();
    const events: string[] = [];
    const env = await createKernelEnv({
      pinRegistry,
      onLastRef: (drop) => events.push(`drop ${drop.endpointId}`),
    });
    const pinWords = makePinBuffer(1);
    const unregister = pinRegistry.register(80, pinWords, 0);
    try {
      for (const [pid, endpointId, mode] of [
        [81, 401, "exit"],
        [82, 402, "retire"],
      ] as const) {
        const slots = makeSlotTable(16);
        const proc = env.processTable.createProcess({
          context: pid,
          task: { taskPid: pid * 10, parentTaskPid: 0 },
          slotTable: slots,
        });
        const pipe = new CanonicalOfd({ kind: "pipe-end", endpointId, direction: "write" });
        const fd = proc.fds.install(pipe);
        expect(
          pinSharedSlot(slots.cells, fd, pinWords, 0, SlotKind.PIPE, SlotAccess.WRITE),
        ).toBeDefined();
        // The close commits at once; its last-reference reclamation waits for the sibling pin.
        proc.fds.close(fd);
        const released =
          mode === "exit" ? env.processTable.exitProcess(pid) : env.processTable.retireContext(pid);
        const done = released.then(() => events.push(`${mode} ${pid}`));
        await new Promise((resolve) => setTimeout(resolve, 15));
        expect(events).toEqual([]);

        unpinSharedSlot(pinWords, 0);
        await done;
        expect(events).toEqual([`drop ${endpointId}`, `${mode} ${pid}`]);
        events.length = 0;
      }
    } finally {
      unregister();
      await env.dispose();
    }
  });

  test("fchdir, cwdRef inheritance on spawnProcess/claimSpawned, and dup2ForSpawn FD_CLOEXEC clearing", async () => {
    const env = await createKernelEnv();
    try {
      const parentSlots = makeSlotTable(32);
      const parentCaller: CallerContext = { contextKey: 50, uid: 0, gid: 0, umask: 0o022 };
      const parent = env.processTable.createProcess({
        context: 50,
        caller: parentCaller,
        slotTable: parentSlots,
      });
      const parentClient = env.attachClient(parentCaller);
      await parentClient.mkdir("/workspace", 0o755);
      await parentClient.mkdir("/workspace/nested", 0o755);

      const dirFile = await env.engine.openPath(
        encodeBytePath("/workspace/nested"),
        { access: "read", directory: true },
        ROOT_CALLER,
      );
      const regFile = await env.engine.openPath(
        encodeBytePath("/workspace/nested/note.txt"),
        { access: "readwrite", create: true, mode: 0o644 },
        ROOT_CALLER,
      );

      const dirFd = parent.fds.install(new CanonicalOfd({ kind: "vfs", file: dirFile }));
      const regFd = parent.fds.install(new CanonicalOfd({ kind: "vfs", file: regFile }), {
        cloexec: true,
      });
      const pipeFd = parent.fds.install(
        new CanonicalOfd({ kind: "pipe-end", endpointId: 91, direction: "read" }),
      );

      // fchdir validates directory kind and updates process cwdRef.
      await expectErrno(env.processTable.fchdir(50, 999), Errno.EBADF);
      await expectErrno(env.processTable.fchdir(50, regFd), Errno.ENOTDIR);
      await expectErrno(env.processTable.fchdir(50, pipeFd), Errno.ENOTDIR);

      await env.processTable.fchdir(50, dirFd);
      expect(dec.decode(await env.processTable.getcwd(50))).toBe("/workspace/nested");

      // Both spawnProcess and claimSpawned("create") inherit parent's cwdRef and propagate explicit taskPid.
      env.processTable.spawnProcess(50, 51, [regFd], 1, { taskPid: 501, parentTaskPid: 0 });
      expect(dec.decode(await env.processTable.getcwd(51))).toBe("/workspace/nested");

      const child52Caller: CallerContext = { contextKey: 52, uid: 0, gid: 0, umask: 0o022 };
      env.processTable.claimSpawned(52, "create", 50, child52Caller, {
        taskPid: 502,
        parentTaskPid: 0,
      });
      expect(dec.decode(await env.processTable.getcwd(52))).toBe("/workspace/nested");

      // Live F_GETLK on spawnProcess, claimSpawned("create"), and forkProcess reports explicit taskPid
      // (501 / 502 / 504), not VFS context PID (51 / 52 / 54), and clears on close/exit.
      const child51Client = env.attachClient({ contextKey: 51, uid: 0, gid: 0, umask: 0o022 });
      const child52Client = env.attachClient(child52Caller);
      await child51Client.fcntlLock(0, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 32n,
      });
      const child52Fd = await child52Client.open("/workspace/nested/note.txt", {
        access: "readwrite",
      });
      expect(
        (
          await child52Client.fcntlGetLock(child52Fd, {
            style: "posix",
            type: "exclusive",
            start: 0n,
            length: 32n,
          })
        )?.pid,
      ).toBe(501);
      await child51Client.closeFd(0);
      expect(
        await child52Client.fcntlGetLock(child52Fd, {
          style: "posix",
          type: "exclusive",
          start: 0n,
          length: 32n,
        }),
      ).toBeUndefined();

      // Claimed child (taskPid=502) acquires a lock -> parent observes 502, close clears it.
      await child52Client.fcntlLock(child52Fd, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 32n,
      });
      expect(
        (
          await parentClient.fcntlGetLock(regFd, {
            style: "posix",
            type: "exclusive",
            start: 0n,
            length: 32n,
          })
        )?.pid,
      ).toBe(502);
      await child52Client.closeFd(child52Fd);
      expect(
        await parentClient.fcntlGetLock(regFd, {
          style: "posix",
          type: "exclusive",
          start: 0n,
          length: 32n,
        }),
      ).toBeUndefined();

      // Forked child (pid=54, taskPid=504) acquires a lock -> parent observes 504, exit clears it.
      const forked = await env.processTable.forkProcess(50, 54, 504);
      expect(forked.taskPid).toBe(504);
      const child54Client = env.attachClient({ contextKey: 54, uid: 0, gid: 0, umask: 0o022 });
      await child54Client.fcntlLock(regFd, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 32n,
      });
      expect(
        (
          await parentClient.fcntlGetLock(regFd, {
            style: "posix",
            type: "exclusive",
            start: 0n,
            length: 32n,
          })
        )?.pid,
      ).toBe(504);
      await env.processTable.exitProcess(54);
      expect(
        await parentClient.fcntlGetLock(regFd, {
          style: "posix",
          type: "exclusive",
          start: 0n,
          length: 32n,
        }),
      ).toBeUndefined();

      // Changing parent cwd afterwards does not disturb inherited child cwdRefs.
      await env.processTable.chdir(50, "/");
      expect(dec.decode(await env.processTable.getcwd(50))).toBe("/");
      expect(dec.decode(await env.processTable.getcwd(51))).toBe("/workspace/nested");
      expect(dec.decode(await env.processTable.getcwd(52))).toBe("/workspace/nested");

      // Regular dup2(fd, fd) keeps FD_CLOEXEC; dup2ForSpawn(fd, fd) clears it and bumps SLOT_GEN.
      const beforeDup = readSharedSlot(parentSlots.cells, regFd)!;
      expect(beforeDup.cloexec).toBe(true);

      await parent.fds.dup2(regFd, regFd);
      expect(parent.fds.getFdFlags(regFd)).toBe(FD_FLAG_CLOEXEC);
      expect(readSharedSlot(parentSlots.cells, regFd)!.generation).toBe(beforeDup.generation);

      const clearedEntry = await parent.fds.dup2ForSpawn(regFd, regFd);
      expect(clearedEntry.fd).toBe(regFd);
      expect(clearedEntry.cloexec).toBe(false);
      expect(parent.fds.getFdFlags(regFd)).toBe(0);
      const afterSpawnDup = readSharedSlot(parentSlots.cells, regFd)!;
      expect(afterSpawnDup.cloexec).toBe(false);
      expect(afterSpawnDup.generation).toBeGreaterThan(beforeDup.generation);

      // dup2ForSpawn(oldFd, newFd) duplicates onto newFd with cloexec=false.
      const copiedEntry = await parent.fds.dup2ForSpawn(regFd, 10);
      expect(copiedEntry.fd).toBe(10);
      expect(copiedEntry.cloexec).toBe(false);
      expect(readSharedSlot(parentSlots.cells, 10)?.descId).toBe(clearedEntry.ofd.slotDescId);

      // Shared VFS O_APPEND / O_NONBLOCK updates propagate to inherited child slot tables.
      const vfsChildSlots = makeSlotTable(32);
      const vfsChildFds = parent.fds.cloneForFork({
        lockOwnerPid: 53,
        slotTable: vfsChildSlots,
      });
      expect(readSharedSlot(vfsChildSlots.cells, regFd)?.append).toBe(false);
      parent.fds.setStatusFlags(regFd, STATUS_FLAG_APPEND | STATUS_FLAG_NONBLOCK);
      const vfsChildSnap = readSharedSlot(vfsChildSlots.cells, regFd)!;
      expect(vfsChildSnap.append).toBe(true);
      expect(vfsChildSnap.nonBlock).toBe(true);
      await vfsChildFds.closeAll();
    } finally {
      await env.dispose();
    }
  });
});
