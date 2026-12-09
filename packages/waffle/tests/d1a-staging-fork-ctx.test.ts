import { describe, expect, test } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import {
  RIGHTS_ALL,
  RIGHTS_SET_MODE,
  RIGHT_FD_READ,
  RIGHT_FD_SEEK,
  RIGHT_FD_WRITE,
} from "../core/rights.js";
import { Wasi } from "../core/wasi.js";
import { createFilesystemDescriptorCodec } from "../proc/filesystem-codec.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { joinSpawnResources, type CommittedResource } from "../proc/owner/attachment.js";
import {
  OWNER_DOORBELL_BYTES,
  OwnerRequestLane,
  allocateOwnerRequestArea,
} from "../proc/owner/lane.js";
import { LaneKernel, nextAuthorityIncarnation } from "../proc/owner/kernel-lane.js";
import {
  encodeOwnerForkExec,
  encodeOwnerRequest,
  writeOwnerForkReserveFixed,
} from "../proc/owner/request-codec.js";
import { ProcessOwnerService, type OwnerPageMessage } from "../proc/owner/service.js";
import type { OwnerSpawnLaunchPayload, OwnerSpawnRequest } from "../proc/owner/spawn.js";
import { PipePublicationRegistry } from "../proc/pipe/registry.js";
import { ProcessErrno, ProcessError } from "../proc/types.js";
import {
  createWorkerProcessTransport,
  installWorkerBindings,
  workerProcessState,
} from "../proc/worker-client.js";
import { VfsEngine } from "../vfs/engine.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import {
  CanonicalOfd,
  FD_FLAG_CLOEXEC,
  FD_RIGHT_READ,
  FD_RIGHT_STAT,
  KernelProcessTable,
  PinWordRegistry,
  STATUS_FLAG_APPEND,
  SlotKind,
  readSharedSlot,
  slotTableByteLength,
} from "../vfs/kernel/index.js";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import {
  AUTHORITY_INCARNATION_MAX,
  AuthorityOpcode,
  DoorbellState,
  FcntlFdCmd,
  LANE_CONTROL_BYTES,
  LANE_TOTAL_BYTES,
  LaneState,
  MAX_SPAWN_FDS,
  WORD_ARG0_HI,
  WORD_ARG0_LO,
  WORD_ARG1_LO,
  WORD_DOORBELL_STATE,
  WORD_ERRNO,
  WORD_FLAGS,
  WORD_FRAME_LEN,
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
import { guestModule } from "./fixtures/publication-wasm.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

function makeLaneSab(ownerEpoch: number): SharedArrayBuffer {
  const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES);
  Atomics.store(new Int32Array(sab), WORD_OWNER_EPOCH, ownerEpoch);
  return sab;
}

async function sendRawAuthorityFrame(
  sab: SharedArrayBuffer,
  incarnation: number,
  setup: (ctrl: Int32Array) => void,
): Promise<number> {
  const ctrl = new Int32Array(sab);
  const waitSeq = Atomics.load(ctrl, WORD_WAIT_SEQ);
  setup(ctrl);
  Atomics.store(ctrl, WORD_REQUEST_INCARNATION, incarnation);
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
  expect(Atomics.load(ctrl, WORD_REPLY_INCARNATION)).toBe(incarnation);
  return Atomics.load(ctrl, WORD_ERRNO);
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

const WASI_EBADF = 8;
const WASI_ENOTCAPABLE = 76;
const WASI_O_CREAT = 1;

const admittedGuestMod = guestModule("wasi_snapshot_preview1", [
  { name: "fd_read", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_write", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_seek", parameters: ["i32", "i64", "i32", "i32"] },
  { name: "fd_filestat_get", parameters: ["i32", "i32"] },
  {
    name: "path_open",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32"],
  },
]);

async function createAdmittedGuestHarness() {
  const sharedFs = new SharedFilesystem({ storage: "memory" });
  await sharedFs.ready();
  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
  const launches: OwnerSpawnLaunchPayload[] = [];
  const owner = new ProcessOwnerService({
    postMessage(message) {
      if (message.type === "launch" && message.payload.kind === "spawn")
        launches.push(message.payload);
    },
  });
  const parentConn = sharedFs.fork();
  const parentClient = new VfsRuntimeClient(parentConn);
  const spawnLane = sharedFs.openSpawnLane(() => {});
  owner.handle({ type: "doorbell", doorbell });
  owner.handle({ type: "kernel", lane: spawnLane.sab, epoch: spawnLane.ownerEpoch });

  const identities = new ProcessIdentityAllocator();
  const root = createWorkerProcessTransport({ identity: identities.buffer, capacity: 8 });
  const pipeRegistry = new PipePublicationRegistry({ processCapacity: 8 });
  pipeRegistry.registerProcess(root.pid);
  owner.handle({
    type: "root",
    key: 1,
    directory: root.directory,
    identity: identities.buffer,
    pipeRegistry: pipeRegistry.handle(),
    vfsAllocator: parentConn.allocator,
  });

  const area = allocateOwnerRequestArea();
  const imageLane = new OwnerRequestLane(area, doorbell);
  owner.handle({
    type: "image",
    key: 10,
    root: 1,
    directory: root.directory,
    slot: workerProcessState(root).slot,
    pid: root.pid,
    generation: root.generation,
    vfsPid: parentConn.pid,
    caller: parentConn.caller,
    lane: area.lane,
    body: area.body,
  });

  const childClients: VfsRuntimeClient[] = [];

  const spawnAndAdmit = async (req: OwnerSpawnRequest, vfsEntryCount: number) => {
    const id = imageLane.publish(encodeOwnerRequest(req), () => {});
    const deadline = performance.now() + 5_000;
    let reply: number | undefined;
    while ((reply = imageLane.result(id)) === undefined) {
      if (performance.now() > deadline) throw new Error("owner reply timed out");
      await new Promise((r) => setTimeout(r, 1));
    }
    expect(reply).toBeGreaterThan(0);
    const launch = launches[launches.length - 1]!;
    const joinedResources = joinSpawnResources(
      launch.transport.resources as CommittedResource[],
      vfsEntryCount > 0
        ? { entries: Array.from({ length: vfsEntryCount }, () => ({ kind: "vfs" as const })) }
        : undefined,
      () => ({}) as never,
    );
    const staged = await sharedFs.attachSpawned(parentConn, {
      pid: launch.vfsPid,
      cloned: true,
      parentPid: parentConn.pid,
      parentCaller: parentConn.caller,
    });
    staged.publish();
    const childClient = new VfsRuntimeClient(sharedFs.connect(staged.identity));
    childClients.push(childClient);
    const memory = new WebAssembly.Memory({ initial: 4 });
    const wasi = new Wasi({
      args: [],
      env: {},
      fs: childClient,
      preopens: {},
      namespaces: { env: { memory } },
      stdout() {},
      stderr() {},
      sleep() {},
    });
    installWorkerBindings(
      { ...launch.transport, resources: joinedResources } as never,
      wasi.descriptors,
      createFilesystemDescriptorCodec(childClient),
    );
    const instance = new WebAssembly.Instance(admittedGuestMod, wasi.imports(admittedGuestMod));
    wasi.start(instance);
    const exports = instance.exports as {
      fd_read(fd: number, iovs: number, len: number, nread: number): number;
      fd_write(fd: number, iovs: number, len: number, nwritten: number): number;
      fd_seek(fd: number, offset: bigint, whence: number, out: number): number;
      fd_filestat_get(fd: number, buf: number): number;
      path_open(
        fd: number,
        dirflags: number,
        pathPtr: number,
        pathLen: number,
        oflags: number,
        rightsBase: bigint,
        rightsInheriting: bigint,
        fdflags: number,
        outFd: number,
      ): number;
    };
    const view = new DataView(memory.buffer);
    const mem = new Uint8Array(memory.buffer);

    return {
      launch,
      wasi,
      exports,
      readFd(fd: number, max = 64): { errno: number; text: string } {
        view.setUint32(0, 256, true);
        view.setUint32(4, max, true);
        const errno = exports.fd_read(fd, 0, 1, 16);
        const n = view.getUint32(16, true);
        return { errno, text: dec.decode(mem.subarray(256, 256 + n)) };
      },
      writeFd(fd: number, text: string): number {
        const bytes = enc.encode(text);
        mem.set(bytes, 512);
        view.setUint32(0, 512, true);
        view.setUint32(4, bytes.byteLength, true);
        return exports.fd_write(fd, 0, 1, 16);
      },
      pathOpen(
        dirFd: number,
        name: string,
        oflags: number,
        rightsBase: bigint,
        rightsInheriting = 0n,
      ): { errno: number; fd: number } {
        const bytes = enc.encode(name);
        mem.set(bytes, 1024);
        const errno = exports.path_open(
          dirFd,
          0,
          1024,
          bytes.byteLength,
          oflags,
          rightsBase,
          rightsInheriting,
          0,
          20,
        );
        return { errno, fd: view.getUint32(20, true) };
      },
    };
  };

  return {
    sharedFs,
    pClient: parentClient.client,
    spawnAndAdmit,
    async dispose() {
      owner.handle({ type: "kernel-stopped" });
      owner.stop();
      await sharedFs.fenceSpawnLane(spawnLane.laneId).catch(() => {});
      for (const client of childClients) client.dispose();
      parentClient.dispose();
      await sharedFs.dispose();
    },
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
      const sendRawExit = (inc: number, pid: number): Promise<number> =>
        sendRawAuthorityFrame(authWrap.sab, inc, (ctrl) => {
          Atomics.store(ctrl, WORD_OPCODE, AuthorityOpcode.EXIT_PROCESS);
          Atomics.store(ctrl, WORD_ARG0_LO, pid);
        });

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

  test("R2-F1: ProcessOwnerService carries stageActions and stagePreopens through request codec, stages kernel context, and binds preopenFds", async () => {
    const env = await createKernelEnv();
    const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
    const messages: OwnerPageMessage[] = [];
    const launches: OwnerSpawnLaunchPayload[] = [];
    const owner = new ProcessOwnerService({
      postMessage(message) {
        messages.push(message);
        if (message.type === "launch" && message.payload.kind === "spawn")
          launches.push(message.payload);
      },
    });
    try {
      const parentCaller: CallerContext = { pid: 150, uid: 0, gid: 0, umask: 0o022 };
      const parent = env.attachGuest(parentCaller);
      await parent.client.mkdir("/sub", 0o755);
      await parent.client.mkdir("/pre-ro", 0o755);
      const seedFd = await parent.client.open("/sub/hello.txt", {
        access: "readwrite",
        create: true,
        truncate: true,
      });
      await parent.client.write(seedFd, enc.encode("from-owner-stage"));
      await parent.client.closeFd(seedFd);
      const keepParentFd = await parent.client.open("/keep-me.txt", {
        access: "readwrite",
        create: true,
      });
      const dropFd = await parent.client.open("/drop-me.txt", {
        access: "readwrite",
        create: true,
      });
      expect([keepParentFd, dropFd]).toEqual([0, 1]);

      // Attach a dedicated authority lane directly into ProcessOwnerService.
      const authLaneId = 700;
      const authSab = makeLaneSab(env.supervisor.ownerEpoch);
      await env.spawns.handle(
        { id: 0, type: "attachAuthorityLane", laneId: authLaneId, sab: authSab },
        0,
      );
      owner.handle({ type: "doorbell", doorbell });
      owner.handle({ type: "kernel", lane: authSab, epoch: env.supervisor.ownerEpoch });

      const identities = new ProcessIdentityAllocator();
      const root = createWorkerProcessTransport({ identity: identities.buffer, capacity: 8 });
      const pipeRegistry = new PipePublicationRegistry({ processCapacity: 8 });
      pipeRegistry.registerProcess(root.pid);
      const vfsAllocator = new SharedArrayBuffer(8);
      Atomics.store(new Int32Array(vfsAllocator), 1, 500);
      owner.handle({
        type: "root",
        key: 1,
        directory: root.directory,
        identity: identities.buffer,
        pipeRegistry: pipeRegistry.handle(),
        vfsAllocator,
      });

      const area = allocateOwnerRequestArea();
      const imageLane = new OwnerRequestLane(area, doorbell);
      owner.handle({
        type: "image",
        key: 10,
        root: 1,
        directory: root.directory,
        slot: workerProcessState(root).slot,
        pid: root.pid,
        generation: root.generation,
        vfsPid: parentCaller.pid,
        vfsLaneId: parent.laneId,
        caller: parentCaller,
        lane: area.lane,
        body: area.body,
      });

      const publishAndAwait = async (req: OwnerSpawnRequest): Promise<number> => {
        const id = imageLane.publish(encodeOwnerRequest(req), () => {});
        const deadline = performance.now() + 5_000;
        let reply: number | undefined;
        while ((reply = imageLane.result(id)) === undefined) {
          if (performance.now() > deadline) throw new Error("owner reply timed out");
          await new Promise((r) => setTimeout(r, 1));
        }
        return reply;
      };

      // 1. Ordinary spawn carrying stageActions + stagePreopens over the binary request codec.
      const childPid = await publishAndAwait({
        executable: "app",
        argv: ["app"],
        env: {},
        cwd: "/",
        job: -1,
        fds: [],
        bindings: [],
        resources: [],
        launchData: false,
        stageActions: [
          { kind: "chdir", path: "/sub" },
          { kind: "close", fd: dropFd },
          {
            kind: "open",
            targetFd: 0,
            path: "hello.txt",
            options: { access: "read" },
            cloexec: false,
            nonBlock: false,
          },
          { kind: "dup2", oldFd: 0, newFd: 2 },
        ],
        stagePreopens: [
          { path: "/sub", minFd: 4 },
          { path: "/pre-ro", minFd: 6, rights: 0n },
        ],
      });
      expect(childPid).toBeGreaterThan(0);
      expect(launches.length).toBe(1);
      const launch1 = launches[0]!;
      expect(launch1.cloned).toBe(true);
      expect(launch1.transport.bindings.map((b) => b.fd)).toEqual([0, 2, 4, 6]);
      expect(launch1.transport.bindings[0]!.rightsBase & RIGHT_FD_READ).toBe(RIGHT_FD_READ);
      expect(launch1.transport.bindings[0]!.rightsBase & RIGHT_FD_WRITE).toBe(0n);
      expect(launch1.transport.bindings[1]!.rightsBase & RIGHT_FD_READ).toBe(RIGHT_FD_READ);
      expect(launch1.transport.bindings[2]).toMatchObject({
        fd: 4,
        rightsBase: RIGHTS_ALL | RIGHTS_SET_MODE,
        rightsInheriting: RIGHTS_ALL | RIGHTS_SET_MODE,
        preopen: "/sub",
      });
      expect(launch1.transport.bindings[3]).toMatchObject({
        fd: 6,
        rightsBase: 0n,
        rightsInheriting: 0n,
        preopen: "/pre-ro",
      });
      const joined1 = joinSpawnResources(
        launch1.transport.resources as CommittedResource[],
        undefined,
        () => ({}) as never,
      );
      expect(joined1).toEqual([
        { kind: "filesystem", resource: "file", kernelFd: 0 },
        { kind: "filesystem", resource: "file", kernelFd: 2 },
        { kind: "filesystem", resource: "directory", kernelFd: 4 },
        { kind: "filesystem", resource: "directory", kernelFd: 6 },
      ]);
      // Verify the actual staged kernel child executed every action & installed preopens!
      const staged1 = env.processTable.requireProcess(launch1.vfsPid);
      expect(staged1.fds.get(0)).toBeDefined();
      expect(staged1.fds.get(2)?.ofd).toBe(staged1.fds.get(0)?.ofd);
      expect(staged1.fds.get(dropFd)).toBeUndefined();
      expect(staged1.fds.get(4)).toBeDefined();
      expect(staged1.fds.get(6)?.rights).toBe(0n);
      expect(dec.decode(await env.processTable.getcwd(launch1.vfsPid))).toBe("/sub");
      await env.processTable.exitProcess(launch1.vfsPid);

      // 2. FORK_RESERVE -> FORK_EXEC carrying stageActions + stagePreopens executes in sameTask mode & retires forkChild.
      const reserveLen = writeOwnerForkReserveFixed(imageLane.scratch);
      const reserveId = imageLane.publishFixed(reserveLen, false);
      const reserveDeadline = performance.now() + 5_000;
      let reservedPid: number | undefined;
      while ((reservedPid = imageLane.result(reserveId)) === undefined) {
        if (performance.now() > reserveDeadline) throw new Error("fork reserve reply timed out");
        await new Promise((r) => setTimeout(r, 1));
      }
      expect(reservedPid).toBeGreaterThan(0);
      const activeKeys = env.processTable.listForkChildrenByAuthority(authLaneId);
      expect(activeKeys).toHaveLength(1);
      const forkChildKey = activeKeys[0]!;
      const forkExecId = imageLane.publish(
        encodeOwnerForkExec(
          reservedPid,
          { signalMask: 0n, signalIgnore: 0n, signalPending: 0n },
          {
            executable: "exec-app",
            argv: ["exec-app"],
            env: {},
            cwd: "/",
            job: -1,
            fds: [],
            bindings: [],
            resources: [],
            launchData: false,
            stageActions: [{ kind: "chdir", path: "/sub" }],
            stagePreopens: [{ path: "/sub", minFd: 5 }],
          },
        ),
        () => {},
      );
      const execDeadline = performance.now() + 5_000;
      let forkExecPid: number | undefined;
      while ((forkExecPid = imageLane.result(forkExecId)) === undefined) {
        if (performance.now() > execDeadline) throw new Error("fork exec reply timed out");
        await new Promise((r) => setTimeout(r, 1));
      }
      expect(forkExecPid).toBe(reservedPid);
      expect(launches.length).toBe(2);
      const launch2 = launches[1]!;
      expect(launch2.forkExec).toBe(true);
      expect(launch2.retiresChildContextKey).toBe(forkChildKey);
      expect(launch2.transport.bindings.map((b) => b.fd)).toEqual([5]);
      expect(launch2.transport.bindings[0]).toMatchObject({
        fd: 5,
        rightsBase: RIGHTS_ALL | RIGHTS_SET_MODE,
        rightsInheriting: RIGHTS_ALL | RIGHTS_SET_MODE,
        preopen: "/sub",
      });
      const staged2 = env.processTable.requireProcess(launch2.vfsPid);
      expect(staged2.taskPid).toBe(reservedPid);
      expect(dec.decode(await env.processTable.getcwd(launch2.vfsPid))).toBe("/sub");
      await env.processTable.exitProcess(launch2.vfsPid);
      expect(env.processTable.getByContextKey(forkChildKey)).toBeUndefined();

      // 3. Oversized stagePreopens fails E2BIG cleanly before reaching the kernel.
      const tooMany = Array.from({ length: MAX_SPAWN_FDS + 1 }, () => ({ path: "/" }));
      const errReply = await publishAndAwait({
        executable: "app",
        argv: ["app"],
        env: {},
        cwd: "/",
        job: -1,
        fds: [],
        bindings: [],
        resources: [],
        launchData: false,
        stagePreopens: tooMany,
      });
      expect(errReply).toBe(-ProcessErrno.TOOBIG);
    } finally {
      owner.handle({ type: "kernel-stopped" });
      owner.stop();
      await env.dispose();
    }
  });

  test("R2-F2: refused committed successor releases dead task's non-CLOEXEC POSIX locks while uncommitted rollback preserves live task's locks", async () => {
    const env = await createKernelEnv();
    try {
      const parentCaller: CallerContext = { pid: 160, uid: 0, gid: 0, umask: 0o022 };
      const parent = env.attachGuest(parentCaller);
      const observer = env.attachGuest({ pid: 161, uid: 0, gid: 0, umask: 0o022 });
      const auth = await env.attachAuthority();

      // Part A: Fork child acquires a non-CLOEXEC lock + CLOEXEC lock on taskPid=320.
      const childKey = await auth.kernel.forkEnterChild(parent.laneId, 260, 320);
      const keepFd = await parent.client.open("/refused-commit-keep.txt", {
        access: "readwrite",
        create: true,
      });
      const cloFd = await parent.client.open("/refused-commit-clo.txt", {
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

      const obsKeep = await observer.client.open("/refused-commit-keep.txt", {
        access: "readwrite",
      });
      const obsClo = await observer.client.open("/refused-commit-clo.txt", { access: "readwrite" });

      // Stage sameTask successor 261 sharing taskPid=320.
      await auth.kernel.stageContext({
        parentContextKey: childKey,
        childPid: 261,
        sameTask: true,
        dropCloexec: true,
      });

      // Trigger attachSpawnedLane failure AFTER retiring forkChild in exec-commit mode by passing a
      // colliding laneId (parent.laneId is already attached -> EEXIST).
      const collideCh = new MessageChannel();
      let attachErr: unknown;
      try {
        await env.spawns.handle(
          {
            id: 0,
            type: "attachSpawnedLane",
            laneId: parent.laneId,
            pid: 261,
            sab: makeLaneSab(env.supervisor.ownerEpoch),
            doorbellPort: collideCh.port1,
            mode: "adopt",
            parentPid: 160,
            parentCaller,
            retiresChildContextKey: childKey,
          },
          0,
        );
      } catch (err) {
        attachErr = err;
      } finally {
        collideCh.port2.close();
      }
      expect(attachErr).toBeInstanceOf(VfsErrnoError);
      expect((attachErr as VfsErrnoError).errno).toBe(Errno.EEXIST);
      // Fork child is already retired (CLOEXEC lock released; non-CLOEXEC lock still held by staged 261).
      expect(env.processTable.getByContextKey(childKey)).toBeUndefined();
      expect(
        await observer.client.fcntlGetLock(obsClo, {
          style: "posix",
          type: "exclusive",
          start: 0n,
          length: 16n,
        }),
      ).toBeUndefined();
      expect(
        (
          await observer.client.fcntlGetLock(obsKeep, {
            style: "posix",
            type: "exclusive",
            start: 0n,
            length: 16n,
          })
        )?.pid,
      ).toBe(320);

      // Rollback exits the refused successor 261 (last live context for taskPid=320):
      // dead task's non-CLOEXEC POSIX lock MUST now be released!
      await env.spawns.handle(
        { type: "exitProcess", pid: 261, retiresChildContextKey: childKey },
        0,
      );
      expect(env.processTable.getProcess(261)).toBeUndefined();
      expect(
        await observer.client.fcntlGetLock(obsKeep, {
          style: "posix",
          type: "exclusive",
          start: 0n,
          length: 16n,
        }),
      ).toBeUndefined();
      await observer.client.fcntlLock(obsKeep, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 16n,
      });

      // Part B: Contrast — abandoning an uncommitted staged snapshot via exitProcess while its
      // live predecessor STILL holds taskPid=160 must NOT release the live task's locks!
      const liveFd = await parent.client.open("/live-parent-lock.txt", {
        access: "readwrite",
        create: true,
      });
      await parent.client.fcntlLock(liveFd, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 16n,
      });
      const obsLive = await observer.client.open("/live-parent-lock.txt", { access: "readwrite" });
      await auth.kernel.stageContext({
        parentPid: 160,
        childPid: 262,
        sameTask: true,
        dropCloexec: true,
      });
      await env.spawns.handle({ type: "exitProcess", pid: 262 }, 0);
      expect(
        (
          await observer.client.fcntlGetLock(obsLive, {
            style: "posix",
            type: "exclusive",
            start: 0n,
            length: 16n,
          })
        )?.pid,
      ).toBe(160);
    } finally {
      await env.dispose();
    }
  });

  test("R2-F3: staged close, closefrom, and replacing dup2 preserve locks on rollback and release them on publishProcess commit", async () => {
    const env = await createKernelEnv();
    try {
      const parent = env.attachGuest({ pid: 170, uid: 0, gid: 0, umask: 0o022 });
      const observer = env.attachGuest({ pid: 171, uid: 0, gid: 0, umask: 0o022 });
      const auth = await env.attachAuthority();

      const fdKeep = await parent.client.open("/act-keep.txt", {
        access: "readwrite",
        create: true,
      });
      const fdOther = await parent.client.open("/act-other.txt", {
        access: "readwrite",
        create: true,
      });
      const fdClose = await parent.client.open("/act-close.txt", {
        access: "readwrite",
        create: true,
      });
      const fdDupTarget = await parent.client.open("/act-dup2.txt", {
        access: "readwrite",
        create: true,
      });
      const fdCloseFrom = await parent.client.open("/act-closefrom.txt", {
        access: "readwrite",
        create: true,
      });
      expect([fdKeep, fdOther, fdClose, fdDupTarget, fdCloseFrom]).toEqual([0, 1, 2, 3, 4]);

      const lockSpec = { style: "posix", type: "exclusive", start: 0n, length: 16n } as const;
      await parent.client.fcntlLock(fdKeep, lockSpec);
      await parent.client.fcntlLock(fdClose, lockSpec);
      await parent.client.fcntlLock(fdDupTarget, lockSpec);
      await parent.client.fcntlLock(fdCloseFrom, lockSpec);

      const obsKeep = await observer.client.open("/act-keep.txt", { access: "readwrite" });
      const obsClose = await observer.client.open("/act-close.txt", { access: "readwrite" });
      const obsDup = await observer.client.open("/act-dup2.txt", { access: "readwrite" });
      const obsFrom = await observer.client.open("/act-closefrom.txt", { access: "readwrite" });

      const actions = [
        { kind: "close", fd: fdClose },
        { kind: "dup2", oldFd: fdOther, newFd: fdDupTarget },
        { kind: "closefrom", lowFd: fdCloseFrom },
      ] as const;

      // 1. Rollback path: stage sameTask successor, verify all 4 locks remain before and after retireContext.
      const aborted = await auth.kernel.stageContext({
        parentPid: 170,
        childPid: 270,
        sameTask: true,
        dropCloexec: true,
        actions,
      });
      for (const fd of [obsKeep, obsClose, obsDup, obsFrom]) {
        expect((await observer.client.fcntlGetLock(fd, lockSpec))?.pid).toBe(170);
      }
      await auth.kernel.retireContext({ contextKey: aborted.childContextKey });
      for (const fd of [obsKeep, obsClose, obsDup, obsFrom]) {
        expect((await observer.client.fcntlGetLock(fd, lockSpec))?.pid).toBe(170);
      }

      // 2. Commit path: stage sameTask successor 271, retire predecessor 170, then publishProcess(271).
      await auth.kernel.stageContext({
        parentPid: 170,
        childPid: 271,
        sameTask: true,
        dropCloexec: true,
        actions,
      });
      await env.processTable.retireContext(170);
      // Before publishProcess, deferred action closes have not committed yet.
      for (const fd of [obsKeep, obsClose, obsDup, obsFrom]) {
        expect((await observer.client.fcntlGetLock(fd, lockSpec))?.pid).toBe(170);
      }

      // Commit via publishProcess: close, replacing dup2, and closefrom locks release; untouched keep survives!
      await env.spawns.handle({ id: 0, type: "publishProcess", pid: 271 }, 0);
      expect((await observer.client.fcntlGetLock(obsKeep, lockSpec))?.pid).toBe(170);
      expect(await observer.client.fcntlGetLock(obsClose, lockSpec)).toBeUndefined();
      expect(await observer.client.fcntlGetLock(obsDup, lockSpec)).toBeUndefined();
      expect(await observer.client.fcntlGetLock(obsFrom, lockSpec)).toBeUndefined();

      // Observer can immediately acquire exclusive locks on all three action-closed files.
      await observer.client.fcntlLock(obsClose, lockSpec);
      await observer.client.fcntlLock(obsDup, lockSpec);
      await observer.client.fcntlLock(obsFrom, lockSpec);
    } finally {
      await env.dispose();
    }
  });

  test("R2-F4: STAGE_CONTEXT authority codec preserves explicit rights: 0n vs omitted rights for open and preopens", async () => {
    const env = await createKernelEnv();
    try {
      const parentCaller: CallerContext = { pid: 180, uid: 0, gid: 0, umask: 0o022 };
      const parent = env.attachGuest(parentCaller);
      await parent.client.mkdir("/zero-dir", 0o755);
      await parent.client.mkdir("/def-dir", 0o755);
      const f = await parent.client.open("/sample.txt", {
        access: "readwrite",
        create: true,
        truncate: true,
      });
      await parent.client.write(f, enc.encode("secret"));
      await parent.client.closeFd(f);

      const auth = await env.attachAuthority();
      const staged = await auth.kernel.stageContext({
        parentPid: 180,
        childPid: 280,
        dropCloexec: true,
        actions: [
          {
            kind: "open",
            targetFd: 0,
            path: "/sample.txt",
            options: { access: "read" },
            cloexec: false,
            nonBlock: false,
            rights: 0n,
          },
          {
            kind: "open",
            targetFd: 1,
            path: "/sample.txt",
            options: { access: "read" },
            cloexec: false,
            nonBlock: false,
          },
        ],
        preopens: [
          { path: "/zero-dir", minFd: 3, rights: 0n },
          { path: "/def-dir", minFd: 4 },
        ],
      });
      expect(staged.preopenFds).toEqual([3, 4]);

      const childProc = env.processTable.requireProcess(280);
      expect(childProc.fds.get(0)?.rights).toBe(0n);
      expect((childProc.fds.get(1)!.rights & FD_RIGHT_READ) !== 0n).toBe(true);
      expect(childProc.fds.get(3)?.rights).toBe(0n);
      expect((childProc.fds.get(4)!.rights & (FD_RIGHT_READ | FD_RIGHT_STAT)) !== 0n).toBe(true);

      // Attach a real guest lane to child 280 and verify EACCES vs success on rights-free vs default fds!
      const childSab = makeLaneSab(env.supervisor.ownerEpoch);
      const childSlots = new SharedArrayBuffer(slotTableByteLength(64));
      const ch = new MessageChannel();
      await env.spawns.handle(
        {
          id: 0,
          type: "attachSpawnedLane",
          laneId: 980,
          pid: 280,
          sab: childSab,
          doorbellPort: ch.port1,
          mode: "adopt",
          parentPid: 180,
          parentCaller,
          slotTable: childSlots,
        },
        0,
      );
      await env.spawns.handle({ id: 0, type: "publishProcess", pid: 280 }, 0);
      const childClient = new VfsGuestClient({
        laneId: 980,
        sab: childSab,
        doorbellPort: ch.port2,
        ownerEpoch: env.supervisor.ownerEpoch,
        caller: { ...parentCaller, pid: 280 },
        slotTable: childSlots,
      });
      try {
        const buf = new Uint8Array(16);
        let readErr: unknown;
        try {
          await childClient.read(0, buf, 0n);
        } catch (err) {
          readErr = err;
        }
        expect(readErr).toBeInstanceOf(VfsErrnoError);
        expect((readErr as VfsErrnoError).errno).toBe(Errno.EACCES);

        const n = await childClient.read(1, buf, 0n);
        expect(dec.decode(buf.subarray(0, n))).toBe("secret");

        let statErr: unknown;
        try {
          await childClient.fstat(3);
        } catch (err) {
          statErr = err;
        }
        expect(statErr).toBeInstanceOf(VfsErrnoError);
        expect((statErr as VfsErrnoError).errno).toBe(Errno.EACCES);
        expect((await childClient.fstat(4)).kind).toBe("directory");
      } finally {
        childClient.close();
        ch.port2.close();
      }

      // Raw malformed hasRights=2 byte in STAGE_CONTEXT payload is refused with EINVAL.
      const authBad = await env.attachAuthority();
      const payload = new Uint8Array(authBad.sab, LANE_CONTROL_BYTES, 64);
      const pv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      // 0 actions, 1 preopen: minFd=3, hasRights=2 (invalid!)
      pv.setUint16(0, 0, true);
      pv.setUint16(2, 1, true);
      pv.setInt32(4, 3, true);
      payload[8] = 2;
      const badErrno = await sendRawAuthorityFrame(authBad.sab, 1, (ctrl) => {
        Atomics.store(ctrl, WORD_OPCODE, AuthorityOpcode.STAGE_CONTEXT);
        Atomics.store(ctrl, WORD_FLAGS, 0);
        Atomics.store(ctrl, WORD_ARG0_LO, 180);
        Atomics.store(ctrl, WORD_ARG0_HI, 0);
        Atomics.store(ctrl, WORD_ARG1_LO, 281);
        Atomics.store(ctrl, WORD_FRAME_LEN, 9);
      });
      expect(badErrno).toBe(Errno.EINVAL);
    } finally {
      await env.dispose();
    }
  });

  test("R3: admitted WASI guest uses staged open/dup2/replace/close/closefrom bindings and enforces full, partial nonzero, and zero preopen rights", async () => {
    const h = await createAdmittedGuestHarness();
    try {
      await h.pClient.mkdir("/sub", 0o755);
      await h.pClient.mkdir("/pre-full", 0o755);
      await h.pClient.mkdir("/pre-ro", 0o755);
      await h.pClient.mkdir("/pre-zero", 0o755);
      await h.sharedFs.writeFile("/sub/hello.txt", enc.encode("from-owner-stage"));
      await h.sharedFs.writeFile("/orig.txt", enc.encode("original-body"));
      await h.sharedFs.writeFile("/replace.txt", enc.encode("replaced-body"));
      await h.sharedFs.writeFile("/drop.txt", enc.encode("dropped"));
      await h.sharedFs.writeFile("/cloexec-at-4.txt", enc.encode("clo"));
      await h.sharedFs.writeFile("/closefrom-hi.txt", enc.encode("closed-by-from"));
      await h.sharedFs.writeFile("/pre-full/data.txt", enc.encode("full-data"));
      await h.sharedFs.writeFile("/pre-ro/secret.txt", enc.encode("ro-secret"));
      await h.sharedFs.writeFile("/pre-zero/x.txt", enc.encode("zero-data"));

      const p0 = h.pClient.openSync("/orig.txt", { access: "readwrite" });
      const p1 = h.pClient.openSync("/orig.txt", { access: "readwrite" });
      const p2 = h.pClient.openSync("/drop.txt", { access: "readwrite" });
      const p3 = h.pClient.openSync("/drop.txt", { access: "readwrite" });
      const p4 = h.pClient.openSync("/cloexec-at-4.txt", { access: "read", cloexec: true });
      const p5 = h.pClient.openSync("/closefrom-hi.txt", { access: "read" });
      const p7 = h.pClient.dup2Sync(p5, 7);
      await h.pClient.closeFd(p5);
      expect([p0, p1, p2, p3, p4, p7]).toEqual([0, 1, 2, 3, 4, 7]);

      const guest = await h.spawnAndAdmit(
        {
          executable: "admitted-app",
          argv: ["admitted-app"],
          env: {},
          cwd: "/",
          job: -1,
          fds: [],
          bindings: [
            { fd: 1, reference: 0, rightsBase: RIGHTS_ALL, rightsInheriting: 0n },
            { fd: 3, reference: 1, rightsBase: RIGHTS_ALL, rightsInheriting: 0n },
            { fd: 4, reference: 2, rightsBase: RIGHTS_ALL, rightsInheriting: 0n },
            { fd: 7, reference: 3, rightsBase: RIGHTS_ALL, rightsInheriting: 0n },
          ],
          resources: [
            { kind: "vfs", resource: "file", kernelFd: 1 },
            { kind: "vfs", resource: "file", kernelFd: 3 },
            { kind: "vfs", resource: "file", kernelFd: 4 },
            { kind: "vfs", resource: "file", kernelFd: 7 },
          ],
          launchData: false,
          stageActions: [
            { kind: "chdir", path: "/sub" },
            {
              kind: "open",
              targetFd: 0,
              path: "hello.txt",
              options: { access: "read" },
              cloexec: false,
              nonBlock: false,
            },
            {
              kind: "open",
              targetFd: 1,
              path: "/replace.txt",
              options: { access: "readwrite" },
              cloexec: false,
              nonBlock: false,
            },
            { kind: "dup2", oldFd: 0, newFd: 2 },
            { kind: "close", fd: 3 },
            { kind: "closefrom", lowFd: 7 },
          ],
          stagePreopens: [
            { path: "/pre-full", minFd: 4 },
            { path: "/pre-ro", minFd: 5, rights: FD_RIGHT_READ | FD_RIGHT_STAT },
            { path: "/pre-zero", minFd: 6, rights: 0n },
          ],
        },
        4,
      );

      const bindingFds = guest.launch.transport.bindings.map((b) => b.fd);
      expect(bindingFds).toEqual([0, 1, 2, 4, 5, 6]);
      expect(new Set(bindingFds).size).toBe(bindingFds.length);

      const roBinding = guest.launch.transport.bindings.find((b) => b.fd === 5)!;
      expect(roBinding.rightsBase & RIGHT_FD_READ).toBe(RIGHT_FD_READ);
      expect(roBinding.rightsBase & RIGHT_FD_WRITE).toBe(0n);
      expect(roBinding.rightsInheriting & RIGHT_FD_READ).toBe(RIGHT_FD_READ);
      expect(roBinding.rightsInheriting & RIGHT_FD_WRITE).toBe(0n);
      expect(roBinding.rightsInheriting & RIGHT_FD_SEEK).toBe(0n);

      expect(guest.readFd(0)).toEqual({ errno: 0, text: "from-owner-stage" });
      expect(guest.writeFd(0, "x")).toBe(WASI_ENOTCAPABLE);
      expect(guest.exports.fd_seek(2, 0n, 0, 24)).toBe(0);
      expect(guest.readFd(2)).toEqual({ errno: 0, text: "from-owner-stage" });

      expect(guest.readFd(1)).toEqual({ errno: 0, text: "replaced-body" });
      expect(guest.writeFd(1, "!")).toBe(0);

      expect(guest.readFd(3).errno).toBe(WASI_EBADF);
      expect(guest.readFd(7).errno).toBe(WASI_EBADF);

      const fullOpen = guest.pathOpen(
        4,
        "created.txt",
        WASI_O_CREAT,
        RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_FD_SEEK,
      );
      expect(fullOpen.errno).toBe(0);
      expect(guest.writeFd(fullOpen.fd, "ok")).toBe(0);

      const roRead = guest.pathOpen(5, "secret.txt", 0, RIGHT_FD_READ);
      expect(roRead.errno).toBe(0);
      expect(guest.readFd(roRead.fd)).toEqual({ errno: 0, text: "ro-secret" });
      expect(guest.pathOpen(5, "secret.txt", 0, RIGHT_FD_WRITE).errno).toBe(WASI_ENOTCAPABLE);
      expect(guest.pathOpen(5, "nope.txt", WASI_O_CREAT, RIGHT_FD_READ).errno).toBe(
        WASI_ENOTCAPABLE,
      );
      expect(guest.pathOpen(5, "secret.txt", 0, RIGHT_FD_READ | RIGHT_FD_SEEK).errno).toBe(
        WASI_ENOTCAPABLE,
      );

      expect(guest.pathOpen(6, "x.txt", 0, RIGHT_FD_READ).errno).toBe(WASI_ENOTCAPABLE);
      expect(guest.exports.fd_filestat_get(6, 256)).toBe(WASI_ENOTCAPABLE);
    } finally {
      await h.dispose();
    }
  });

  test("R4: admitted WASI guest preserves remapped VFS fds, hides unselected parent fds, and keeps attenuated WASI inheriting rights across dup2", async () => {
    const h = await createAdmittedGuestHarness();
    try {
      await h.pClient.mkdir("/sub", 0o755);
      await h.pClient.mkdir("/restricted-dir", 0o755);
      await h.sharedFs.writeFile("/remapped.txt", enc.encode("remapped-body"));
      await h.sharedFs.writeFile("/unselected.txt", enc.encode("secret-parent-only"));
      await h.sharedFs.writeFile("/restricted-dir/item.txt", enc.encode("restricted-item"));

      const fdUnselected0 = h.pClient.openSync("/unselected.txt", { access: "read" });
      const fdRemapped = h.pClient.openSync("/remapped.txt", { access: "read" });
      const fdRestrictedDir = h.pClient.openSync("/restricted-dir", {
        access: "read",
        directory: true,
      });
      const fdUnselected5 = h.pClient.dup2Sync(fdUnselected0, 5);
      expect([fdUnselected0, fdRemapped, fdRestrictedDir, fdUnselected5]).toEqual([0, 1, 2, 5]);

      const guest = await h.spawnAndAdmit(
        {
          executable: "remapped-app",
          argv: ["remapped-app"],
          env: {},
          cwd: "/",
          job: -1,
          fds: [
            { child: 9, parent: 1 },
            { child: 2, parent: 2 },
          ],
          bindings: [
            { fd: 9, reference: 0, rightsBase: RIGHTS_ALL, rightsInheriting: 0n },
            {
              fd: 2,
              reference: 1,
              rightsBase: RIGHTS_ALL | RIGHTS_SET_MODE,
              rightsInheriting: 0n,
            },
          ],
          resources: [
            { kind: "vfs", resource: "file", kernelFd: 1 },
            { kind: "vfs", resource: "directory", kernelFd: 2 },
          ],
          launchData: false,
          stageActions: [
            { kind: "chdir", path: "/sub" },
            { kind: "dup2", oldFd: 2, newFd: 8 },
          ],
        },
        2,
      );

      expect(guest.launch.transport.bindings.map((b) => b.fd)).toEqual([2, 8, 9]);
      const dupBinding = guest.launch.transport.bindings.find((b) => b.fd === 8)!;
      expect(dupBinding.rightsInheriting).toBe(0n);

      expect(guest.readFd(9)).toEqual({ errno: 0, text: "remapped-body" });
      expect(guest.readFd(5).errno).toBe(WASI_EBADF);
      expect(guest.readFd(0)).toEqual({ errno: 0, text: "" });
      expect(guest.wasi.descriptors.get(5)).toBeUndefined();
      expect(guest.wasi.descriptors.get(1)?.resource.kind).not.toBe("file");

      expect(guest.exports.fd_filestat_get(2, 256)).toBe(0);
      expect(guest.exports.fd_filestat_get(8, 256)).toBe(0);
      expect(guest.pathOpen(2, "item.txt", 0, RIGHT_FD_READ).errno).toBe(WASI_ENOTCAPABLE);
      expect(guest.pathOpen(8, "item.txt", 0, RIGHT_FD_READ).errno).toBe(WASI_ENOTCAPABLE);
    } finally {
      await h.dispose();
    }
  });

  test("R5: admitted WASI guest preserves rights after remapped binding removal, blocks CLOEXEC slot resurrection, and avoids preopen overwrite of remapped fds", async () => {
    const h = await createAdmittedGuestHarness();
    try {
      await h.pClient.mkdir("/dir-a", 0o755);
      await h.pClient.mkdir("/dir-b", 0o755);
      await h.pClient.mkdir("/pre-reuse", 0o755);
      await h.pClient.mkdir("/pre-collide", 0o755);
      await h.sharedFs.writeFile("/clo.txt", enc.encode("cloexec-only"));
      await h.sharedFs.writeFile("/other.txt", enc.encode("other-body"));
      await h.sharedFs.writeFile("/live-remapped.txt", enc.encode("live-remapped"));
      await h.sharedFs.writeFile("/dir-a/a.txt", enc.encode("secret-a"));
      await h.sharedFs.writeFile("/dir-b/b.txt", enc.encode("secret-b"));
      await h.sharedFs.writeFile("/pre-reuse/reused.txt", enc.encode("from-reused-preopen"));
      await h.sharedFs.writeFile("/pre-collide/collided.txt", enc.encode("from-collided-preopen"));

      // Parent kernel fds:
      // 0: placeholder file
      // 1: /clo.txt (FD_CLOEXEC -> dropped before preopen /pre-reuse takes kernel fd 1!)
      // 2: /dir-a (restricted dir mapped ONLY to guest fd 9)
      // 3: /dir-b (restricted dir mapped ONLY to guest fd 7)
      // 4: /live-remapped.txt (non-CLOEXEC mapped to guest fd 9 in spawn B, leaving kernel fd 9 free)
      const k0 = h.pClient.openSync("/other.txt", { access: "read" });
      const k1 = h.pClient.openSync("/clo.txt", { access: "read", cloexec: true });
      const k2 = h.pClient.openSync("/dir-a", { access: "read", directory: true });
      const k3 = h.pClient.openSync("/dir-b", { access: "read", directory: true });
      const k4 = h.pClient.openSync("/live-remapped.txt", { access: "read" });
      expect([k0, k1, k2, k3, k4]).toEqual([0, 1, 2, 3, 4]);

      // Spawn A (R4-F1): closefrom(6) removes remapped guest fd 9 (-> kernel fd 2), open(7) replaces
      // remapped guest fd 7 (-> kernel fd 3), then dup2(2, 8) and dup2(3, 12) duplicate the still-live
      // kernel directories. Neither duplicate may widen rightsInheriting beyond 0n!
      const guestA = await h.spawnAndAdmit(
        {
          executable: "r5-rights-app",
          argv: ["r5-rights-app"],
          env: {},
          cwd: "/",
          job: -1,
          fds: [
            { child: 9, parent: 2 },
            { child: 7, parent: 3 },
          ],
          bindings: [
            {
              fd: 9,
              reference: 0,
              rightsBase: RIGHTS_ALL | RIGHTS_SET_MODE,
              rightsInheriting: 0n,
            },
            {
              fd: 7,
              reference: 1,
              rightsBase: RIGHTS_ALL | RIGHTS_SET_MODE,
              rightsInheriting: 0n,
            },
          ],
          resources: [
            { kind: "vfs", resource: "directory", kernelFd: 2 },
            { kind: "vfs", resource: "directory", kernelFd: 3 },
          ],
          launchData: false,
          stageActions: [
            { kind: "closefrom", lowFd: 6 },
            {
              kind: "open",
              targetFd: 7,
              path: "/other.txt",
              options: { access: "read" },
              cloexec: false,
              nonBlock: false,
            },
            { kind: "dup2", oldFd: 2, newFd: 8 },
            { kind: "dup2", oldFd: 3, newFd: 12 },
          ],
        },
        2,
      );
      expect(guestA.launch.transport.bindings.map((b) => b.fd)).toEqual([7, 8, 12]);
      expect(guestA.readFd(7)).toEqual({ errno: 0, text: "other-body" });
      expect(guestA.readFd(9).errno).toBe(WASI_EBADF);
      expect(guestA.exports.fd_filestat_get(8, 256)).toBe(0);
      expect(guestA.exports.fd_filestat_get(12, 256)).toBe(0);
      expect(guestA.pathOpen(8, "a.txt", 0, RIGHT_FD_READ).errno).toBe(WASI_ENOTCAPABLE);
      expect(guestA.pathOpen(12, "b.txt", 0, RIGHT_FD_READ).errno).toBe(WASI_ENOTCAPABLE);

      // Spawn B (R4-F2 + R4-F3):
      // - Guest fd 11 maps to CLOEXEC kernel fd 1; /pre-reuse (minFd: 1) reuses freed kernel fd 1.
      //   Guest fd 11 MUST be dropped (EBADF), NEVER resurrected as /pre-reuse!
      // - Guest fd 9 maps to live non-CLOEXEC kernel fd 4 (leaving kernel fd 9 free);
      //   /pre-collide (minFd: 9) allocates kernel fd 9, so it MUST NOT overwrite guest fd 9 and
      //   instead binds at guest fd 10!
      const guestB = await h.spawnAndAdmit(
        {
          executable: "r5-preopen-app",
          argv: ["r5-preopen-app"],
          env: {},
          cwd: "/",
          job: -1,
          fds: [
            { child: 11, parent: 1 },
            { child: 9, parent: 4 },
          ],
          bindings: [
            { fd: 11, reference: 0, rightsBase: RIGHTS_ALL, rightsInheriting: 0n },
            { fd: 9, reference: 1, rightsBase: RIGHTS_ALL, rightsInheriting: 0n },
          ],
          resources: [
            { kind: "vfs", resource: "file", kernelFd: 1 },
            { kind: "vfs", resource: "file", kernelFd: 4 },
          ],
          launchData: false,
          stagePreopens: [
            { path: "/pre-reuse", minFd: 1 },
            { path: "/pre-collide", minFd: 9 },
          ],
        },
        2,
      );
      expect(guestB.launch.transport.bindings.map((b) => b.fd)).toEqual([1, 9, 10]);
      expect(guestB.wasi.descriptors.get(11)).toBeUndefined();
      expect(guestB.readFd(11).errno).toBe(WASI_EBADF);
      expect(guestB.readFd(9)).toEqual({ errno: 0, text: "live-remapped" });

      const reused = guestB.pathOpen(1, "reused.txt", 0, RIGHT_FD_READ);
      expect(reused.errno).toBe(0);
      expect(guestB.readFd(reused.fd)).toEqual({ errno: 0, text: "from-reused-preopen" });

      const collided = guestB.pathOpen(10, "collided.txt", 0, RIGHT_FD_READ);
      expect(collided.errno).toBe(0);
      expect(guestB.readFd(collided.fd)).toEqual({ errno: 0, text: "from-collided-preopen" });

      // Spawn C (R5-F1): staged CLOEXEC open at fd 7 + preopen with minFd 7 -> CLOEXEC file drops,
      // preopen takes kernel fd 7 and binds ONLY at guest fd 7 (no duplicate binding at fd 8!).
      const guestC = await h.spawnAndAdmit(
        {
          executable: "r6-cloexec-action-app",
          argv: ["r6-cloexec-action-app"],
          env: {},
          cwd: "/",
          job: -1,
          fds: [],
          bindings: [],
          resources: [],
          launchData: false,
          stageActions: [
            {
              kind: "open",
              targetFd: 7,
              path: "/other.txt",
              options: { access: "read" },
              cloexec: true,
              nonBlock: false,
            },
          ],
          stagePreopens: [{ path: "/pre-reuse", minFd: 7 }],
        },
        0,
      );
      expect(guestC.launch.transport.bindings.map((b) => b.fd)).toEqual([7]);
      expect(guestC.launch.transport.bindings[0]?.preopen).toBe("/pre-reuse");
      expect(guestC.wasi.descriptors.get(8)).toBeUndefined();
      const fromActionSlot = guestC.pathOpen(7, "reused.txt", 0, RIGHT_FD_READ);
      expect(fromActionSlot.errno).toBe(0);
      expect(guestC.readFd(fromActionSlot.fd)).toEqual({ errno: 0, text: "from-reused-preopen" });
    } finally {
      await h.dispose();
    }
  });
});
