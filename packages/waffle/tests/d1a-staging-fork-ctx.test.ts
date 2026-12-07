import { describe, expect, test } from "bun:test";
import { LaneKernel, nextAuthorityIncarnation } from "../proc/owner/kernel-lane.js";
import { ProcessError } from "../proc/types.js";
import { VfsEngine } from "../vfs/engine.js";
import { Errno } from "../vfs/errno.js";
import {
  CanonicalOfd,
  FD_FLAG_CLOEXEC,
  KernelProcessTable,
  PinWordRegistry,
  STATUS_FLAG_APPEND,
  SlotKind,
  readSharedSlot,
  slotTableByteLength,
} from "../vfs/kernel/index.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import {
  AUTHORITY_INCARNATION_MAX,
  AuthorityOpcode,
  DoorbellState,
  FcntlFdCmd,
  LANE_TOTAL_BYTES,
  LaneState,
  WORD_ARG0_LO,
  WORD_DOORBELL_STATE,
  WORD_ERRNO,
  WORD_OPCODE,
  WORD_OWNER_EPOCH,
  WORD_REPLY_INCARNATION,
  WORD_REQUEST_INCARNATION,
  WORD_STATE,
  WORD_WAIT_SEQ,
} from "../vfs/transport/lane-layout.js";
import { LaneSupervisor, VfsGuestClient, VfsKernelDispatcher } from "../vfs/transport/index.js";
import type { CallerContext } from "../vfs/types.js";
import { SpawnHost } from "../vfs/worker/spawn-host.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

function makeLaneSab(ownerEpoch: number): SharedArrayBuffer {
  const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES);
  Atomics.store(new Int32Array(sab), WORD_OWNER_EPOCH, ownerEpoch);
  return sab;
}

async function createKernelEnv() {
  const engine = new VfsEngine();
  await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o777 }) });
  const pinRegistry = new PinWordRegistry();
  const processTable = new KernelProcessTable(engine, { pinRegistry });
  const supervisor = new LaneSupervisor({ ownerEpoch: 1 });
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
    processTable,
    pinRegistry,
    useWaitAsyncDoorbell: true,
  });
  const spawns = new SpawnHost({ supervisor, dispatcher, processTable });
  const clients: VfsGuestClient[] = [];
  const ports: MessagePort[] = [];
  const laneKernels: LaneKernel[] = [];
  let nextLaneId = 10;

  const attachGuest = (
    caller: CallerContext,
    slotTable?: SharedArrayBuffer,
  ): {
    readonly laneId: number;
    readonly sab: SharedArrayBuffer;
    readonly client: VfsGuestClient;
    readonly slotTable: SharedArrayBuffer;
    readonly slotCells: Int32Array;
  } => {
    const laneId = nextLaneId++;
    const sab = makeLaneSab(supervisor.ownerEpoch);
    const st = slotTable ?? new SharedArrayBuffer(slotTableByteLength(64));
    const admitted = supervisor.registerExternalLane(laneId, sab);
    const ch = new MessageChannel();
    ports.push(ch.port1, ch.port2);
    dispatcher.attachLane(admitted.view, ch.port1, { caller, slotTable: st });
    const client = new VfsGuestClient({
      laneId,
      sab,
      doorbellPort: ch.port2,
      ownerEpoch: supervisor.ownerEpoch,
      caller,
      slotTable: st,
    });
    clients.push(client);
    return { laneId, sab, client, slotTable: st, slotCells: new Int32Array(st) };
  };

  const attachAuthority = async (): Promise<{
    readonly laneId: number;
    readonly kernel: LaneKernel;
    readonly sab: SharedArrayBuffer;
  }> => {
    const laneId = nextLaneId++;
    const sab = makeLaneSab(supervisor.ownerEpoch);
    await spawns.handle({ id: 0, type: "attachAuthorityLane", laneId, sab }, 0);
    const kernel = new LaneKernel(sab, supervisor.ownerEpoch);
    laneKernels.push(kernel);
    return { laneId, kernel, sab };
  };

  const dispose = async () => {
    for (const k of laneKernels) await k.stopped();
    for (const c of clients) c.close();
    for (const p of ports) p.close();
    await dispatcher.close();
    supervisor.terminateOwner("test cleanup");
  };

  return {
    engine,
    processTable,
    supervisor,
    dispatcher,
    spawns,
    attachGuest,
    attachAuthority,
    dispose,
  };
}

describe("D1a-3: STAGE_CONTEXT file actions, Phase 1 fork child context, and authority wrap", () => {
  test("I6: STAGE_CONTEXT runs ordered posix_spawn actions, drops CLOEXEC before implicit preopens, and preserves parent", async () => {
    const env = await createKernelEnv();
    try {
      const parentCaller: CallerContext = { pid: 100, uid: 0, gid: 0, umask: 0o022 };
      const parent = env.attachGuest(parentCaller);
      await parent.client.mkdir("/workspace", 0o755);
      await parent.client.mkdir("/sub", 0o755);

      const fd0 = await parent.client.open("/keep0.txt", {
        access: "readwrite",
        create: true,
      });
      expect(fd0).toBe(0);
      await parent.client.write(fd0, enc.encode("keep0"));

      const fd1 = await parent.client.open("/keep1.txt", { access: "readwrite", create: true });
      const fd2 = await parent.client.open("/replace2.txt", { access: "readwrite", create: true });
      expect([fd1, fd2]).toEqual([1, 2]);

      const fd3 = await parent.client.open("/drop3.txt", {
        access: "readwrite",
        create: true,
        cloexec: true,
      });
      const fd4 = await parent.client.open("/keep4.txt", {
        access: "readwrite",
        create: true,
        cloexec: true,
      });
      const fd5 = await parent.client.open("/sub", { access: "read", directory: true });
      const fd6 = await parent.client.open("/close6.txt", { access: "readwrite", create: true });
      const fd7 = await parent.client.open("/close7.txt", { access: "readwrite", create: true });
      expect([fd3, fd4, fd5, fd6, fd7]).toEqual([3, 4, 5, 6, 7]);

      // Install a direct-plane TTY descriptor at fd 8 to confirm closefrom closes non-VFS slots too.
      const ttyOfd = new CanonicalOfd({ kind: "tty", endpointId: 77, role: "slave" });
      const fd8 = env.processTable.requireProcess(100).fds.install(ttyOfd);
      expect(fd8).toBe(8);

      const auth = await env.attachAuthority();
      const staged = await auth.kernel.stageContext({
        parentPid: 100,
        childPid: 200,
        taskPid: 200,
        sameTask: false,
        dropCloexec: true,
        actions: [
          { kind: "chdir", path: "/workspace" },
          {
            kind: "open",
            targetFd: 2,
            path: "created.txt",
            options: { access: "readwrite", create: true, mode: 0o644 },
            cloexec: false,
            nonBlock: false,
          },
          { kind: "dup2", oldFd: 4, newFd: 4 },
          { kind: "fchdir", fd: 5 },
          { kind: "close", fd: 5 },
          { kind: "closefrom", lowFd: 6 },
        ],
        preopens: [{ path: "/", minFd: 3 }],
      });

      expect(staged.childContextKey).toBeGreaterThan(0n);
      // Because fd 3 was FD_CLOEXEC and dropped BEFORE implicit preopens, "/" lands at exact fd 3!
      expect(staged.preopenFds).toEqual([3]);

      // Attach successor lane with its own fresh slotTableSab and verify every staged slot + cwd.
      const childSlotSab = new SharedArrayBuffer(slotTableByteLength(64));
      const childLaneSab = makeLaneSab(env.supervisor.ownerEpoch);
      const childCh = new MessageChannel();
      await env.spawns.handle(
        {
          id: 0,
          type: "attachSpawnedLane",
          laneId: 900,
          pid: 200,
          sab: childLaneSab,
          doorbellPort: childCh.port1,
          mode: "adopt",
          parentPid: 100,
          parentCaller,
          slotTable: childSlotSab,
        },
        0,
      );
      await env.spawns.handle({ id: 0, type: "publishProcess", pid: 200 }, 0);
      const childClient = new VfsGuestClient({
        laneId: 900,
        sab: childLaneSab,
        doorbellPort: childCh.port2,
        ownerEpoch: env.supervisor.ownerEpoch,
        caller: { ...parentCaller, pid: 200 },
        slotTable: childSlotSab,
      });
      try {
        expect(dec.decode(await childClient.getcwd())).toBe("/sub");

        const childCells = new Int32Array(childSlotSab);
        expect(readSharedSlot(childCells, 0)?.kind).toBe(SlotKind.VFS);
        expect(readSharedSlot(childCells, 1)?.kind).toBe(SlotKind.VFS);
        expect(readSharedSlot(childCells, 2)?.kind).toBe(SlotKind.VFS);
        expect(readSharedSlot(childCells, 3)?.kind).toBe(SlotKind.VFS);
        expect(readSharedSlot(childCells, 4)?.cloexec).toBe(false);
        expect(readSharedSlot(childCells, 5)).toBeUndefined();
        expect(readSharedSlot(childCells, 6)).toBeUndefined();
        expect(readSharedSlot(childCells, 7)).toBeUndefined();
        expect(readSharedSlot(childCells, 8)).toBeUndefined();

        // fd 2 was opened relative to /workspace by the action!
        await childClient.write(2, enc.encode("from-action"));
        const verifyBuf = new Uint8Array(16);
        const checkFd = await parent.client.open("/workspace/created.txt", { access: "read" });
        const n = await parent.client.read(checkFd, verifyBuf, 0n);
        expect(dec.decode(verifyBuf.subarray(0, n))).toBe("from-action");
        await parent.client.closeFd(checkFd);

        // Parent's own cwd, CLOEXEC fds, and fd 5..8 are completely untouched!
        expect(dec.decode(await parent.client.getcwd())).toBe("/");
        expect(await parent.client.fcntlFd(fd3, FcntlFdCmd.F_GETFD)).toBe(BigInt(FD_FLAG_CLOEXEC));
        expect(await parent.client.fcntlFd(fd4, FcntlFdCmd.F_GETFD)).toBe(BigInt(FD_FLAG_CLOEXEC));
        expect(readSharedSlot(parent.slotCells, 8)?.kind).toBe(SlotKind.TTY);
      } finally {
        childClient.close();
        childCh.port2.close();
      }
    } finally {
      await env.dispose();
    }
  });

  test("I5/I6: failed STAGE_CONTEXT and aborted sameTask staging preserve live context cwd, fds, and POSIX locks", async () => {
    const env = await createKernelEnv();
    try {
      const parent = env.attachGuest({ pid: 110, uid: 0, gid: 0, umask: 0o022 });
      const observer = env.attachGuest({ pid: 111, uid: 0, gid: 0, umask: 0o022 });
      await parent.client.mkdir("/work", 0o755);
      await parent.client.mkdir("/other", 0o755);
      await parent.client.chdir("/work");

      const keepFd = await parent.client.open("/lock-keep.txt", {
        access: "readwrite",
        create: true,
      });
      const cloFd = await parent.client.open("/lock-clo.txt", {
        access: "readwrite",
        create: true,
        cloexec: true,
      });
      await parent.client.fcntlLock(keepFd, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 16n,
      });
      await parent.client.fcntlLock(cloFd, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 16n,
      });

      const obsKeep = await observer.client.open("/lock-keep.txt", { access: "readwrite" });
      const obsClo = await observer.client.open("/lock-clo.txt", { access: "readwrite" });

      const auth = await env.attachAuthority();

      // Failing action #3 must roll back staging with ZERO impact on parent cwd or POSIX locks!
      let caught: unknown;
      try {
        await auth.kernel.stageContext({
          parentPid: 110,
          childPid: 210,
          sameTask: true,
          dropCloexec: true,
          actions: [
            { kind: "close", fd: keepFd },
            { kind: "chdir", path: "/other" },
            {
              kind: "open",
              targetFd: 9,
              path: "/missing-file.txt",
              options: { access: "read" },
              cloexec: false,
              nonBlock: false,
            },
          ],
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ProcessError);
      expect((caught as ProcessError).errno).toBe(44); // WASI ENOENT
      expect(dec.decode(await parent.client.getcwd())).toBe("/work");
      expect(
        (
          await observer.client.fcntlGetLock(obsKeep, {
            style: "posix",
            type: "exclusive",
            start: 0n,
            length: 16n,
          })
        )?.pid,
      ).toBe(110);
      expect(
        (
          await observer.client.fcntlGetLock(obsClo, {
            style: "posix",
            type: "exclusive",
            start: 0n,
            length: 16n,
          })
        )?.pid,
      ).toBe(110);

      // Successful sameTask staging aborted via retireContext must ALSO release ZERO parent locks!
      const staged = await auth.kernel.stageContext({
        parentPid: 110,
        childPid: 211,
        sameTask: true,
        dropCloexec: true,
      });
      await auth.kernel.retireContext({ contextKey: staged.childContextKey });
      expect(
        (
          await observer.client.fcntlGetLock(obsKeep, {
            style: "posix",
            type: "exclusive",
            start: 0n,
            length: 16n,
          })
        )?.pid,
      ).toBe(110);
      expect(
        (
          await observer.client.fcntlGetLock(obsClo, {
            style: "posix",
            type: "exclusive",
            start: 0n,
            length: 16n,
          })
        )?.pid,
      ).toBe(110);
    } finally {
      await env.dispose();
    }
  });

  test("I7/I13: FORK_ENTER_CHILD / FORK_EXIT_CHILD reuse parent slotTableSab in place, isolate locks/cwd, and rehydrate dirty slots", async () => {
    const env = await createKernelEnv();
    try {
      const parent = env.attachGuest({ pid: 120, uid: 0, gid: 0, umask: 0o022 });
      const peer = env.attachGuest({ pid: 121, uid: 0, gid: 0, umask: 0o022 });
      await parent.client.mkdir("/parent-dir", 0o755);
      await parent.client.mkdir("/child-dir", 0o755);
      await parent.client.chdir("/parent-dir");

      const fdA = await parent.client.open("/a.txt", { access: "readwrite", create: true });
      const fdB = await parent.client.open("/b.txt", { access: "readwrite", create: true });
      expect([fdA, fdB]).toEqual([0, 1]);

      // Parent holds POSIX lock on /a.txt under taskPid=120.
      await parent.client.fcntlLock(fdA, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 8n,
      });

      const peerA = await peer.client.open("/a.txt", { access: "readwrite" });
      const peerB = await peer.client.open("/b.txt", { access: "readwrite" });

      const auth = await env.attachAuthority();
      const childKey = await auth.kernel.forkEnterChild(parent.laneId, 220, 220);
      expect(childKey).toBeGreaterThan(0n);

      // In child mode on the SAME parentLane: cwd changes, fdB closes, fdC opens, child locks /b.txt.
      await parent.client.chdir("/child-dir");
      expect(dec.decode(await parent.client.getcwd())).toBe("/child-dir");

      // Child closing fdA must NOT release parent's taskPid=120 lock!
      await parent.client.closeFd(fdA);
      expect(readSharedSlot(parent.slotCells, fdA)).toBeUndefined();
      expect(
        (
          await peer.client.fcntlGetLock(peerA, {
            style: "posix",
            type: "exclusive",
            start: 0n,
            length: 8n,
          })
        )?.pid,
      ).toBe(120);

      // Child acquires lock on /b.txt under childTaskPid=220 and opens child-only fdC.
      await parent.client.fcntlLock(fdB, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 8n,
      });
      const fdC = await parent.client.open("/c.txt", { access: "readwrite", create: true });
      const fdD = await parent.client.open("/d.txt", { access: "readwrite", create: true });
      expect(readSharedSlot(parent.slotCells, fdC)).toBeDefined();
      expect(readSharedSlot(parent.slotCells, fdD)).toBeDefined();

      // Mutate shared OFD of parent's fdA directly while parent is detached (simulating sibling/child F_SETFL).
      const parentProc = env.processTable.requireProcess(120);
      parentProc.fds.setStatusFlags(fdA, STATUS_FLAG_APPEND);

      const genFdABeforeExit = readSharedSlot(parent.slotCells, fdA)?.generation ?? 0;

      // Exit child mode (and call a second time to verify idempotency).
      await auth.kernel.forkExitChild(parent.laneId, childKey, "exit");
      await auth.kernel.forkExitChild(parent.laneId, childKey, "exit");

      // Parent lane is restored: cwd is back to /parent-dir, slotTableSab is rehydrated with
      // fdA (including O_APPEND update!) and fdB, and child-only fdD is cleared.
      expect(dec.decode(await parent.client.getcwd())).toBe("/parent-dir");
      const restoredA = readSharedSlot(parent.slotCells, fdA)!;
      expect(restoredA).toBeDefined();
      expect(restoredA.append).toBe(true);
      expect(restoredA.generation).toBeGreaterThan(genFdABeforeExit);
      expect(readSharedSlot(parent.slotCells, fdB)).toBeDefined();
      expect(readSharedSlot(parent.slotCells, fdD)).toBeUndefined();

      // Parent's lock on /a.txt survived; child's lock on /b.txt released on FORK_EXIT!
      expect(
        (
          await peer.client.fcntlGetLock(peerA, {
            style: "posix",
            type: "exclusive",
            start: 0n,
            length: 8n,
          })
        )?.pid,
      ).toBe(120);
      expect(
        await peer.client.fcntlGetLock(peerB, {
          style: "posix",
          type: "exclusive",
          start: 0n,
          length: 8n,
        }),
      ).toBeUndefined();

      // Second sequential fork on the same parentLane reuses the exact same slotTableSab!
      const childKey2 = await auth.kernel.forkEnterChild(parent.laneId, 221, 221);
      expect(childKey2).toBeGreaterThan(childKey);
      await auth.kernel.forkExitChild(parent.laneId, childKey2, "exit");
      expect(dec.decode(await parent.client.getcwd())).toBe("/parent-dir");
    } finally {
      await env.dispose();
    }
  });

  test("I5/I7: keyed idempotent retiresChildContextKey works on both attachSpawnedLane and pre-attach refusal exitProcess", async () => {
    const env = await createKernelEnv();
    try {
      const parentCaller: CallerContext = { pid: 130, uid: 0, gid: 0, umask: 0o022 };
      const parent = env.attachGuest(parentCaller);
      const observer = env.attachGuest({ pid: 131, uid: 0, gid: 0, umask: 0o022 });
      const auth = await env.attachAuthority();

      // Branch A: FORK_EXEC commit where page attachSpawnedLane(..., retiresChildContextKey) runs first.
      const childKeyA = await auth.kernel.forkEnterChild(parent.laneId, 230, 300);
      const keepFd = await parent.client.open("/exec-keep.txt", {
        access: "readwrite",
        create: true,
      });
      const cloFd = await parent.client.open("/exec-clo.txt", {
        access: "readwrite",
        create: true,
        cloexec: true,
      });
      await parent.client.fcntlLock(keepFd, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 8n,
      });
      await parent.client.fcntlLock(cloFd, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 8n,
      });

      const stagedA = await auth.kernel.stageContext({
        parentContextKey: childKeyA,
        childPid: 231,
        sameTask: true,
        dropCloexec: true,
      });
      expect(stagedA.childContextKey).toBeGreaterThan(childKeyA);

      const succSlotSab = new SharedArrayBuffer(slotTableByteLength(64));
      const succLaneSab = makeLaneSab(env.supervisor.ownerEpoch);
      const succCh = new MessageChannel();
      await env.spawns.handle(
        {
          id: 0,
          type: "attachSpawnedLane",
          laneId: 910,
          pid: 231,
          sab: succLaneSab,
          doorbellPort: succCh.port1,
          mode: "adopt",
          parentPid: 130,
          parentCaller,
          slotTable: succSlotSab,
          retiresChildContextKey: childKeyA,
        },
        0,
      );
      await env.spawns.handle({ id: 0, type: "publishProcess", pid: 231 }, 0);
      succCh.port2.close();

      // Subsequent FORK_EXIT_CHILD from turn C is a clean idempotent no-op!
      await auth.kernel.forkExitChild(parent.laneId, childKeyA, "exec-commit");

      // Parent lane is back on parent context; child's FD_CLOEXEC lock dropped while inherited lock
      // on taskPid=300 survived on successor!
      const obsKeep = await observer.client.open("/exec-keep.txt", { access: "readwrite" });
      const obsClo = await observer.client.open("/exec-clo.txt", { access: "readwrite" });
      expect(
        (
          await observer.client.fcntlGetLock(obsKeep, {
            style: "posix",
            type: "exclusive",
            start: 0n,
            length: 8n,
          })
        )?.pid,
      ).toBe(300);
      expect(
        await observer.client.fcntlGetLock(obsClo, {
          style: "posix",
          type: "exclusive",
          start: 0n,
          length: 8n,
        }),
      ).toBeUndefined();

      // Branch B: Pre-attach refusal exitProcess(successorPid, retiresChildContextKey) restores parent & drops locks.
      const childKeyB = await auth.kernel.forkEnterChild(parent.laneId, 232, 301);
      const refFd = await parent.client.open("/refused.txt", {
        access: "readwrite",
        create: true,
      });
      await parent.client.fcntlLock(refFd, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 8n,
      });
      await auth.kernel.stageContext({
        parentContextKey: childKeyB,
        childPid: 233,
        sameTask: true,
        dropCloexec: true,
      });

      await env.spawns.handle(
        {
          type: "exitProcess",
          pid: 233,
          retiresChildContextKey: childKeyB,
        },
        0,
      );

      // Both childKeyB and successor 233 are gone, parent lane works again, and taskPid=301 lock is released!
      expect(env.processTable.getByContextKey(childKeyB)).toBeUndefined();
      expect(env.processTable.getProcess(233)).toBeUndefined();
      expect(dec.decode(await parent.client.getcwd())).toBe("/");
      const obsRef = await observer.client.open("/refused.txt", { access: "readwrite" });
      expect(
        await observer.client.fcntlGetLock(obsRef, {
          style: "posix",
          type: "exclusive",
          start: 0n,
          length: 8n,
        }),
      ).toBeUndefined();
    } finally {
      await env.dispose();
    }
  });

  test("I7: fenceSpawnLane sweeps active fork children and staged successors, multi-lane fork refuses ENOSYS, and authority seq wraps at 0x7fffffff", async () => {
    const env = await createKernelEnv();
    try {
      // 1. Pure wrap helper checks.
      expect(nextAuthorityIncarnation(0)).toBe(1);
      expect(nextAuthorityIncarnation(AUTHORITY_INCARNATION_MAX - 1)).toBe(
        AUTHORITY_INCARNATION_MAX,
      );
      expect(nextAuthorityIncarnation(AUTHORITY_INCARNATION_MAX)).toBe(1);

      // 2. Multi-threaded parent (2 active lanes for same pid) refuses FORK_ENTER_CHILD with ENOSYS (WASI 52).
      const callerMt: CallerContext = { pid: 140, uid: 0, gid: 0, umask: 0o022 };
      const sharedSt = new SharedArrayBuffer(slotTableByteLength(64));
      const laneA = env.attachGuest(callerMt, sharedSt);
      env.attachGuest(callerMt, sharedSt);
      const auth = await env.attachAuthority();
      let mtErr: unknown;
      try {
        await auth.kernel.forkEnterChild(laneA.laneId, 240, 240);
      } catch (err) {
        mtErr = err;
      }
      expect(mtErr).toBeInstanceOf(ProcessError);
      expect((mtErr as ProcessError).errno).toBe(52); // WASI ENOSYS

      // 3. Guest lane sending authority opcode is refused with EBADF.
      const badGuest = env.attachGuest({ pid: 142, uid: 0, gid: 0, umask: 0o022 });
      const guestCtrl = new Int32Array(badGuest.sab, 0, 64);
      Atomics.store(guestCtrl, WORD_OPCODE, AuthorityOpcode.FORK_ENTER_CHILD);
      Atomics.store(guestCtrl, WORD_REQUEST_INCARNATION, 1);
      Atomics.store(guestCtrl, WORD_STATE, LaneState.REQUEST_READY);
      Atomics.store(guestCtrl, WORD_DOORBELL_STATE, DoorbellState.SCHEDULED);
      Atomics.notify(guestCtrl, WORD_DOORBELL_STATE, 1);
      while (Atomics.load(guestCtrl, WORD_STATE) !== LaneState.DONE) {
        await new Promise((r) => setTimeout(r, 1));
      }
      expect(Atomics.load(guestCtrl, WORD_ERRNO)).toBe(Errno.EBADF);

      // 4. fenceSpawnLane sweeps BOTH an active fork child AND a staged successor, restoring parent lane.
      const single = env.attachGuest({ pid: 141, uid: 0, gid: 0, umask: 0o022 });
      const parentFd = await single.client.open("/before-fence.txt", {
        access: "readwrite",
        create: true,
      });
      const activeChildKey = await auth.kernel.forkEnterChild(single.laneId, 241, 241);
      const childOnlyFd = await single.client.open("/child-only.txt", {
        access: "readwrite",
        create: true,
      });
      expect(readSharedSlot(single.slotCells, childOnlyFd)).toBeDefined();
      await auth.kernel.stageContext({
        parentContextKey: activeChildKey,
        childPid: 242,
        sameTask: true,
        dropCloexec: true,
      });

      await env.spawns.handle({ id: 0, type: "fenceSpawnLane", laneId: auth.laneId }, 0);
      expect(env.processTable.getByContextKey(activeChildKey)).toBeUndefined();
      expect(env.processTable.getProcess(242)).toBeUndefined();
      expect(readSharedSlot(single.slotCells, parentFd)).toBeDefined();
      expect(readSharedSlot(single.slotCells, childOnlyFd)).toBeUndefined();
      expect(dec.decode(await single.client.getcwd())).toBe("/");

      // 5. End-to-end dispatcher wrap test at 0x7fffffff -> 1 (rejecting duplicate 0x7fffffff and 0).
      const authWrap = await env.attachAuthority();
      const ctrl = new Int32Array(authWrap.sab);
      const sendRawExit = async (inc: number, pid: number): Promise<number> => {
        const waitSeq = Atomics.load(ctrl, WORD_WAIT_SEQ);
        Atomics.store(ctrl, WORD_OPCODE, AuthorityOpcode.EXIT_PROCESS);
        Atomics.store(ctrl, WORD_ARG0_LO, pid);
        Atomics.store(ctrl, WORD_REQUEST_INCARNATION, inc);
        Atomics.store(ctrl, WORD_STATE, LaneState.REQUEST_READY);
        if (
          Atomics.compareExchange(
            ctrl,
            WORD_DOORBELL_STATE,
            DoorbellState.IDLE,
            DoorbellState.SCHEDULED,
          ) === DoorbellState.IDLE
        ) {
          Atomics.notify(ctrl, WORD_DOORBELL_STATE, 1);
        }
        while (
          Atomics.load(ctrl, WORD_WAIT_SEQ) === waitSeq ||
          Atomics.load(ctrl, WORD_STATE) !== LaneState.DONE
        ) {
          await new Promise((r) => setTimeout(r, 1));
        }
        expect(Atomics.load(ctrl, WORD_REPLY_INCARNATION)).toBe(inc);
        return Atomics.load(ctrl, WORD_ERRNO);
      };

      expect(await sendRawExit(AUTHORITY_INCARNATION_MAX, 9991)).toBe(0);
      // Duplicate at 0x7fffffff must fail EINVAL.
      expect(await sendRawExit(AUTHORITY_INCARNATION_MAX, 9992)).toBe(Errno.EINVAL);
      // Incarnation 0 must fail EINVAL.
      expect(await sendRawExit(0, 9993)).toBe(Errno.EINVAL);
      // Wrapping cleanly from 0x7fffffff -> 1 must succeed!
      expect(await sendRawExit(1, 9994)).toBe(0);
      // Subsequent monotonic 2 must succeed!
      expect(await sendRawExit(2, 9995)).toBe(0);
      // Backwards replay 1 must fail EINVAL.
      expect(await sendRawExit(1, 9996)).toBe(Errno.EINVAL);
    } finally {
      await env.dispose();
    }
  });
});
