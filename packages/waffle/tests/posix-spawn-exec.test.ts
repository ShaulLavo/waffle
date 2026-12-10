import { describe, expect, test } from "bun:test";
import {
  createEngineExecutableRegistry,
  createMockVfsExecutableRegistry,
} from "./fixtures/vfs-executable-registry.js";
import {
  matrixExpected,
  matrixLine,
  matrixRows,
  MatrixSet,
} from "./fixtures/staged-open-matrix.js";
import { ExecStaging } from "../browser/process-broker/exec-staging.js";
import { createRuntimeTerminalCodec } from "../browser/runtime-terminals.js";
import { EACCES, EEXIST, EIO, ENOTCAPABLE } from "../core/control/errno.js";
import { wasiErrnoName } from "../core/control/errno-names.js";
import { DescriptorTable, OpenDescription, type Stream } from "../core/descriptors.js";
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js";
import { RUNTIME_FD_BASE } from "../core/fd-numbering.js";
import { decodePathBytes } from "../core/path-bytes.js";
import { normalize } from "../core/path.js";
import {
  RIGHTS_ALL,
  RIGHTS_SET_MODE,
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_FILESTAT_SET_MODE,
  RIGHT_FD_READ,
  RIGHT_FD_READDIR,
  RIGHT_FD_WRITE,
  RIGHT_PATH_CREATE_FILE,
  RIGHT_PATH_FILESTAT_GET,
  RIGHT_PATH_OPEN,
  RIGHT_POLL_FD_READWRITE,
  RIGHT_SOCK_SHUTDOWN,
} from "../core/rights.js";
import { Wasi } from "../core/wasi.js";
import { ProcessABI, type ProcessService } from "../proc/abi.js";
import { createDirectoryLifetime, directoryState } from "../proc/directory.js";
import { installWorkerBindings } from "../proc/filesystem-codec.js";
import { exportExactSpawnBindings, prepareExactExec } from "../proc/owner/exact-bindings.js";
import { finalizeExactStage, planExactStage } from "../proc/owner/exact-stage.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import {
  joinSpawnResources,
  splitSpawnResources,
  type CommittedResource,
} from "../proc/owner/attachment.js";
import {
  OWNER_DOORBELL_BYTES,
  OwnerRequestLane,
  allocateOwnerRequestArea,
} from "../proc/owner/lane.js";
import {
  decodeOwnerRequest,
  encodeOwnerRequest,
  encodeOwnerTtyClose,
  encodeOwnerTtyIoctl,
  encodeOwnerTtyOpenPeer,
  encodeOwnerTtyOpenpt,
} from "../proc/owner/request-codec.js";
import { ProcessOwnerService, type OwnerPageMessage } from "../proc/owner/service.js";
import type {
  OwnerSpawnLaunchPayload,
  OwnerSpawnRequest,
  OwnerSpawnStep,
} from "../proc/owner/spawn.js";
import {
  TtyEndpoint,
  decodeTtyEndpointReply,
  type TtyEndpointTransport,
} from "../proc/tty/endpoint.js";
import { allocateTtyTable, TtyIoctl, TtyTableView } from "../proc/tty/table.js";
import { PipePublicationRegistry } from "../proc/pipe/registry.js";
import { PipeController, pipeSharedHandle } from "../proc/pipes.js";
import { ExecutableNotRunnable, ExecutableRegistry } from "../proc/registry.js";
import { ProcessSupervisor } from "../proc/supervisor.js";
import { ProcessTable } from "../proc/table.js";
import {
  SignalDisposition,
  SignalMaskHow,
  changeSignalMask,
  setSignalDisposition,
  signalDisposition,
  signalMask,
} from "../proc/signals.js";
import { ProcessErrno, ProcessError, Signal, type SpawnRequest } from "../proc/types.js";
import {
  WorkerProcessClient,
  createWorkerProcessTransport,
  workerProcessState,
  type WorkerDescriptorCodec,
  type WorkerProcessMessage,
} from "../proc/worker-client.js";
import { createWorkerPipeCodec } from "../proc/worker-pipes.js";
import { encodeBytePath } from "../vfs/bytes.js";
import { DevfsDriver } from "../vfs/devfs.js";
import { VfsEngine } from "../vfs/engine.js";
import { DEFAULT_EXEC_CALLER } from "../vfs/engine-host-ops.js";
import {
  CanonicalOfd,
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_SET_FLAGS,
  FD_RIGHT_SOCK_SHUTDOWN,
  FD_RIGHT_STAT,
  FD_RIGHT_WRITE,
  KernelProcessTable,
  MAX_OPEN_FDS_PER_PROCESS,
  PinWordRegistry,
  SlotKind,
  slotTableByteLength,
} from "../vfs/kernel/index.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import {
  LANE_TOTAL_BYTES,
  MAX_SPAWN_FDS,
  VfsOpcode,
  WORD_OWNER_EPOCH,
} from "../vfs/transport/lane-layout.js";
import { LaneSupervisor, VfsGuestClient, VfsKernelDispatcher } from "../vfs/transport/index.js";
import { encodeSlotDescription } from "../vfs/transport/slot-description.js";
import { ROOT_CALLER, type CallerContext, type OpenOptions } from "../vfs/types.js";
import { SpawnHost } from "../vfs/worker/spawn-host.js";
import { VfsWasiFileSystem } from "../vfs/wasi/adapter.js";
import { FilesystemError } from "../core/filesystem.js";
import { WASI_GRANT_ALL, wasiBaseWithin } from "../vfs/kernel/grant.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

function makeLaneSab(ownerEpoch: number): SharedArrayBuffer {
  const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES);
  Atomics.store(new Int32Array(sab), WORD_OWNER_EPOCH, ownerEpoch);
  return sab;
}

function makeDummyStream(name: string): Stream {
  return {
    kind: "terminal",
    write: () => 0,
    read: () => 0,
    readiness: () => ({ readable: true, writable: true, hangup: false }),
    label: name,
  } as Stream;
}

function makeSocketDescriptor() {
  const socket: Stream = {
    kind: "socket",
    read: () => 0,
    write: () => 0,
    readiness: () => ({ readable: false, writable: false, hangup: false }),
    close: () => {},
  };
  return {
    resource: socket,
    description: new OpenDescription(socket),
    rightsBase: RIGHTS_ALL,
    rightsInheriting: 0n,
  };
}

function makeAbiHarness() {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const descriptors = new DescriptorTable();
  let lastSpawn: SpawnRequest | undefined;
  let lastExec: unknown;
  const service = {
    pid: 1,
    cwd: () => "/",
    jobOf: () => 1,
    spawn: (_pid: number, request: SpawnRequest) => {
      lastSpawn = request;
      return 42;
    },
    exec: (_pid: number, request: unknown) => {
      lastExec = request;
      throw new ProcessError(44, "not executed in unit test");
    },
    wait: () => null,
    waitJob: () => null,
    kill: () => {},
    killJob: () => {},
    probeProcess: () => true,
    startStatus: () => 0,
    childExited: () => false,
    jobEmpty: () => false,
    signal: () => 0,
    signalMask: () => 0n,
    signalPending: () => 0n,
    registerRevocation: () => () => {},
  } as unknown as ProcessService;
  const wake = new Int32Array(new SharedArrayBuffer(4));
  const abi = new ProcessABI({
    pid: 1,
    processIdentity: { pid: 1, parentPid: 0 },
    memory,
    descriptors,
    fs: {} as never,
    service,
    signals: workerProcessState(createWorkerProcessTransport()).signals,
    wake,
  });
  const writeJson = (value: unknown): [number, number] => {
    const bytes = enc.encode(JSON.stringify(value));
    new Uint8Array(memory.buffer, 1024, bytes.length).set(bytes);
    return [1024, bytes.length];
  };
  return {
    abi,
    descriptors,
    writeJson,
    lastSpawn: () => lastSpawn,
    lastExec: () => lastExec,
  };
}

async function createExactOwnerHarness(options?: {
  readonly machineId?: string;
  readonly caller?: CallerContext;
  readonly barrier?: (step: OwnerSpawnStep) => Promise<void> | void;
}) {
  const pinRegistry = new PinWordRegistry();
  const engine = new VfsEngine();
  const processTable = new KernelProcessTable(engine, { pinRegistry });
  const supervisor = new LaneSupervisor({ ownerEpoch: 1 });
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
    useWaitAsyncDoorbell: true,
    pinRegistry,
    processTable,
  });
  await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o777 }) });
  const spawns = new SpawnHost({ dispatcher, processTable, supervisor });
  const ports: MessagePort[] = [];

  const parentCaller: CallerContext = options?.caller ?? {
    contextKey: 100,
    uid: 0,
    gid: 0,
    umask: 0o022,
  };
  const parentSab = makeLaneSab(supervisor.ownerEpoch);
  const parentSlots = new SharedArrayBuffer(slotTableByteLength(64));
  const parentAdmitted = supervisor.registerExternalLane(10, parentSab);
  const parentCh = new MessageChannel();
  ports.push(parentCh.port1, parentCh.port2);
  dispatcher.attachLane(parentAdmitted.view, parentCh.port1, {
    caller: parentCaller,
    slotTable: parentSlots,
  });
  const parentVfs = new VfsGuestClient({
    laneId: 10,
    sab: parentSab,
    doorbellPort: parentCh.port2,
    ownerEpoch: supervisor.ownerEpoch,
    caller: parentCaller,
    slotTable: parentSlots,
  });

  const authSab = makeLaneSab(supervisor.ownerEpoch);
  await spawns.handle({ id: 0, type: "attachAuthorityLane", laneId: 1, sab: authSab }, 0);

  const identities = new ProcessIdentityAllocator();
  const rootTransport = createWorkerProcessTransport({
    pid: 10,
    job: 20,
    identity: identities.buffer,
    cwd: "/",
  });
  const pipeRegistry = new PipePublicationRegistry({ processCapacity: 64 });
  pipeRegistry.registerProcess(rootTransport.pid);
  const vfsAllocator = new SharedArrayBuffer(16);
  Atomics.store(new Int32Array(vfsAllocator), 1, 200);
  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
  const ttyTable = allocateTtyTable();
  const ttyTableView = new TtyTableView(ttyTable);
  const payloads: OwnerSpawnLaunchPayload[] = [];
  const errors: unknown[] = [];
  const owner = new ProcessOwnerService(
    {
      postMessage: (message: OwnerPageMessage) => {
        if (message.type === "launch" && message.payload.kind === "spawn")
          payloads.push(message.payload);
        if (message.type === "fault") errors.push(message.message);
      },
    },
    options?.barrier,
  );
  owner.handle({ type: "doorbell", doorbell });
  owner.handle({ type: "kernel", lane: authSab, epoch: supervisor.ownerEpoch });
  owner.handle({
    type: "root",
    key: 1,
    directory: rootTransport.directory,
    identity: identities.buffer,
    pipeRegistry: pipeRegistry.handle(),
    ttyTable,
    vfsAllocator,
    ...(options?.machineId === undefined ? {} : { machineId: options.machineId }),
  });
  const area = allocateOwnerRequestArea();
  owner.handle({
    type: "image",
    key: 1,
    root: 1,
    directory: rootTransport.directory,
    slot: workerProcessState(rootTransport).slot,
    pid: rootTransport.pid,
    generation: rootTransport.generation,
    contextKey: 100,
    caller: parentCaller,
    lane: area.lane,
    body: area.body,
  });
  const requestLane = new OwnerRequestLane(area, doorbell);

  const registerPipe = (
    _pipe: PipeController,
    sampleHandle: ReturnType<PipeController["retain"]>,
  ) => {
    owner.handle({ type: "pipe-register", root: 1, pipe: pipeSharedHandle(sampleHandle.handle()) });
  };

  const submitRaw = async (
    frame: Uint8Array,
  ): Promise<{ readonly result: number; readonly reply: Uint8Array }> => {
    const id = requestLane.publish(frame, () => {});
    const deadline = performance.now() + 5_000;
    let result: number | undefined;
    while ((result = requestLane.result(id)) === undefined) {
      if (performance.now() > deadline) throw new Error("timed out waiting for owner result");
      await new Promise((r) => setTimeout(r, 1));
    }
    return { result, reply: requestLane.reply(id) };
  };

  const submitSpawn = async (request: OwnerSpawnRequest): Promise<number> => {
    const { result } = await submitRaw(encodeOwnerRequest(request));
    return result;
  };

  const dispose = async () => {
    owner.stop();
    parentVfs.close();
    await dispatcher.close();
    for (const port of ports) port.close();
  };

  return {
    engine,
    parentVfs,
    processTable,
    dispatcher,
    supervisor,
    spawns,
    ports,
    rootTransport,
    pipeRegistry,
    ttyTable,
    ttyTableView,
    owner,
    payloads,
    errors,
    registerPipe,
    submitRaw,
    submitSpawn,
    dispose,
  };
}

describe("S1c POSIX spawn & exec ABI validation and codec", () => {
  test("validates exactDescriptors, fileActions, signalMask, signalDefault, and exec exclusions", () => {
    const { abi, writeJson, lastSpawn } = makeAbiHarness();
    const spawn = abi.imports.spawn!;
    const exec = abi.imports.exec!;

    // exactDescriptors with omitted fds, fileActions, signalMask and signalDefault succeeds
    const validReq = {
      executable: "/bin/tool",
      argv: ["tool"],
      env: { FOO: "bar" },
      cwd: "/",
      job: 0,
      exactDescriptors: true,
      fileActions: [
        {
          kind: "open",
          fd: 5,
          path: "/tmp/out",
          oflags: 0x10000000 | 0x1000 | 0x20000000,
          mode: 0o644,
        },
        { kind: "dup2", oldFd: 5, newFd: 1 },
        { kind: "close", fd: 5 },
        { kind: "chdir", path: "/tmp" },
        { kind: "fchdir", fd: 3 },
        { kind: "closefrom", lowFd: 10 },
      ],
      signalMask: "18446744073709551615",
      signalDefault: "2",
    };
    expect(spawn(...writeJson(validReq))).toBe(42);
    const parsed = lastSpawn()!;
    expect(parsed.exactDescriptors).toBe(true);
    expect(parsed.fds).toEqual([]);
    expect(parsed.signalMask).toBe(0xffff_ffff_ffff_ffffn);
    expect(parsed.signalDefault).toBe(2n);
    expect(parsed.fileActions?.length).toBe(6);
    expect(parsed.fileActions?.[0]).toEqual({
      kind: "open",
      targetFd: 5,
      path: "/tmp/out",
      options: { access: "write", create: true, mode: 0o644 },
      cloexec: true,
      nonBlock: false,
    });

    // exactDescriptors + non-empty fds -> EINVAL
    expect(
      spawn(
        ...writeJson({
          executable: "/bin/tool",
          argv: ["tool"],
          env: {},
          cwd: "/",
          job: 0,
          exactDescriptors: true,
          fds: [{ child: 0, parent: 0 }],
        }),
      ),
    ).toBe(-ProcessErrno.INVAL);

    // fileActions without exactDescriptors -> EINVAL
    expect(
      spawn(
        ...writeJson({
          executable: "/bin/tool",
          argv: ["tool"],
          env: {},
          cwd: "/",
          job: 0,
          fds: [],
          fileActions: [{ kind: "close", fd: 3 }],
        }),
      ),
    ).toBe(-ProcessErrno.INVAL);

    // O_DSYNC / O_RSYNC -> ENOTSUP
    expect(
      spawn(
        ...writeJson({
          executable: "/bin/tool",
          argv: ["tool"],
          env: {},
          cwd: "/",
          job: 0,
          exactDescriptors: true,
          fileActions: [{ kind: "open", fd: 3, path: "/x", oflags: 0x0002 }],
        }),
      ),
    ).toBe(-ProcessErrno.NOTSUP);

    // Invalid signalMask formats -> EINVAL
    for (const bad of ["-1", "01", "18446744073709551616", 2, ""]) {
      expect(
        spawn(
          ...writeJson({
            executable: "/bin/tool",
            argv: ["tool"],
            env: {},
            cwd: "/",
            job: 0,
            exactDescriptors: true,
            signalMask: bad,
          }),
        ),
      ).toBe(-ProcessErrno.INVAL);
    }

    // exec rejects fileActions, signalMask, signalDefault, searchPath -> EINVAL
    for (const field of [
      { fileActions: [{ kind: "close", fd: 3 }] },
      { signalMask: "2" },
      { signalDefault: "2" },
      { searchPath: "/bin" },
    ]) {
      expect(
        exec(
          ...writeJson({
            executable: "tool",
            argv: ["tool"],
            env: {},
            cwd: "/",
            exactDescriptors: true,
            ...field,
          }),
        ),
      ).toBe(-ProcessErrno.INVAL);
    }

    // searchPath is accepted for bare executable names and rejected for slash-containing names
    expect(
      spawn(
        ...writeJson({
          executable: "tool",
          argv: ["tool"],
          env: {},
          cwd: "/",
          job: 0,
          exactDescriptors: true,
          searchPath: ":relbin:/bin",
        }),
      ),
    ).toBe(42);
    expect(lastSpawn()!.searchPath).toBe(":relbin:/bin");
    expect(
      spawn(
        ...writeJson({
          executable: "./tool",
          argv: ["./tool"],
          env: {},
          cwd: "/",
          job: 0,
          exactDescriptors: true,
          searchPath: "/bin",
        }),
      ),
    ).toBe(-ProcessErrno.INVAL);

    // Empty pathnames in open/chdir fileActions pass JSON parsing so execution fails with ENOENT
    expect(
      spawn(
        ...writeJson({
          executable: "/bin/tool",
          argv: ["tool"],
          env: {},
          cwd: "/",
          job: 0,
          exactDescriptors: true,
          fileActions: [
            { kind: "open", fd: 5, path: "", oflags: 0x04000000 },
            { kind: "chdir", path: "" },
          ],
        }),
      ),
    ).toBe(42);
    expect(lastSpawn()!.fileActions?.[0]).toMatchObject({ kind: "open", path: "" });
    expect(lastSpawn()!.fileActions?.[1]).toEqual({ kind: "chdir", path: "" });
  });

  test("owner request binary codec round-trips exactDescriptors, signalMask, signalDefault, and cloexec", () => {
    const request: OwnerSpawnRequest = {
      executable: "/bin/child",
      argv: ["child"],
      env: { A: "1" },
      cwd: "/",
      job: 0,
      fds: [],
      bindings: [
        {
          fd: 3,
          reference: 0,
          rightsBase: RIGHT_FD_READ,
          rightsInheriting: 0n,
          preopen: "/",
          cloexec: true,
        },
        {
          fd: 4,
          reference: 0,
          rightsBase: RIGHTS_ALL,
          rightsInheriting: RIGHTS_ALL,
        },
      ],
      resources: [{ kind: "vfs", resource: "directory", kernelFd: 0 }],
      launchData: false,
      exactDescriptors: true,
      signalMask: 0xdead_beef_cafe_baben,
      signalDefault: 0x15n,
    };
    const decoded = decodeOwnerRequest(encodeOwnerRequest(request));
    expect(decoded.exactDescriptors).toBe(true);
    expect(decoded.signalMask).toBe(0xdead_beef_cafe_baben);
    expect(decoded.signalDefault).toBe(0x15n);
    expect(decoded.bindings[0]?.cloexec).toBe(true);
    expect(decoded.bindings[0]?.preopen).toBe("/");
    expect(decoded.bindings[1]?.cloexec).toBeUndefined();
  });
});

describe("S1c exact-table staging, preopen compaction, signals, and rollback", () => {
  test("compacts reduced-rights implicit preopen into hole >= 3 while keeping ordinary alias in place", async () => {
    const h = await createExactOwnerHarness();
    try {
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });
      const cloKfd = await h.parentVfs.open("/clo.txt", { access: "readwrite", create: true });
      const aliasKfd = await h.parentVfs.open("/alias.txt", { access: "readwrite", create: true });
      const reducedBase = RIGHT_FD_READ | RIGHT_PATH_OPEN;
      const reducedInherit = RIGHT_FD_READ;

      const childPid = await h.submitSpawn({
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: [
          { fd: 3, reference: 0, rightsBase: RIGHTS_ALL, rightsInheriting: 0n, cloexec: true },
          { fd: 4, reference: 1, rightsBase: RIGHTS_ALL, rightsInheriting: 0n },
          {
            fd: 5,
            reference: 2,
            rightsBase: reducedBase,
            rightsInheriting: reducedInherit,
            preopen: "/",
          },
        ],
        resources: [
          { kind: "vfs", resource: "file", kernelFd: cloKfd },
          { kind: "vfs", resource: "file", kernelFd: aliasKfd },
          { kind: "vfs", resource: "directory", kernelFd: rootKfd },
        ],
        launchData: false,
      });

      expect(childPid).toBeGreaterThan(0);
      const payload = h.payloads.at(-1)!;
      expect(payload.transport.exactDescriptors).toBe(true);
      // No stdio (0, 1, 2) synthesized; fd 3 was CLOEXEC so implicit preopen at 5 compacts to 3;
      // ordinary alias at fd 4 stays at 4!
      expect(payload.transport.bindings.map((b) => b.fd)).toEqual([3, 4]);
      const preopenBinding = payload.transport.bindings[0]!;
      expect(preopenBinding.preopen).toBe("/");
      expect(preopenBinding.rightsBase).toBe(reducedBase);
      expect(preopenBinding.rightsInheriting).toBe(reducedInherit);
      expect(payload.transport.bindings[1]!.preopen).toBeUndefined();
      // Resource slot 0 (cloKfd) became dropped; surviving bindings still point to valid resources
      const joined = joinSpawnResources(
        payload.transport.resources as CommittedResource[],
        {
          entries: [{ kind: "vfs" }, { kind: "vfs" }, { kind: "vfs" }],
        },
        () => {
          throw new Error("no pipes");
        },
        payload.transport.bindings,
      );
      expect(joined.length).toBe(2);
      expect(payload.transport.bindings[0]!.reference).toBe(1);
      expect(payload.transport.bindings[1]!.reference).toBe(0);
    } finally {
      await h.dispose();
    }
  });

  test("refuses a file action that leaves a named preopen behind an empty slot >= 3 with EINVAL", async () => {
    const h = await createExactOwnerHarness();
    try {
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });
      const res = await h.submitSpawn({
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: [
          {
            fd: 3,
            reference: 0,
            rightsBase: RIGHTS_ALL,
            rightsInheriting: RIGHTS_ALL,
            preopen: "/",
          },
        ],
        resources: [{ kind: "vfs", resource: "directory", kernelFd: rootKfd }],
        stageActions: [
          { kind: "dup2", oldFd: 3, newFd: 5 },
          { kind: "close", fd: 3 },
        ],
        launchData: false,
      });

      expect(res).toBe(-ProcessErrno.INVAL);
      expect(h.payloads.length).toBe(0);
    } finally {
      await h.dispose();
    }
  });

  test("dup2(cloexecPipe, 1) clears cloexec, dropped cloexec pipe releases reservation, and fchdir/open/closefrom map guest fds cleanly", async () => {
    const h = await createExactOwnerHarness();
    try {
      await h.parentVfs.mkdir("/sub", 0o755);
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });
      const subKfd = await h.parentVfs.open("/sub", { access: "read", directory: true });

      // Pipe A: cloexec in parent at fd 6, rescued by dup2(6, 1)
      const pipeA = new PipeController({
        capacity: 4096,
        registry: h.pipeRegistry,
        relay: "manual",
      });
      const readAEnd = pipeA.retain(h.rootTransport.pid, "read");
      const writeAEnd = pipeA.retain(h.rootTransport.pid, "write");
      const writeAHandle = writeAEnd.handle();
      h.registerPipe(pipeA, writeAEnd);

      // Pipe B: cloexec in parent at fd 7, NOT rescued -> dropped, peer must see EOF!
      const pipeB = new PipeController({
        capacity: 4096,
        registry: h.pipeRegistry,
        relay: "manual",
      });
      const readBEnd = pipeB.retain(h.rootTransport.pid, "read");
      const writeBEnd = pipeB.retain(h.rootTransport.pid, "write");
      const writeBHandle = writeBEnd.handle();
      h.registerPipe(pipeB, writeBEnd);

      const childPid = await h.submitSpawn({
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: [
          {
            fd: 3,
            reference: 0,
            rightsBase: RIGHTS_ALL,
            rightsInheriting: RIGHTS_ALL,
            preopen: "/",
          },
          { fd: 4, reference: 1, rightsBase: RIGHTS_ALL, rightsInheriting: RIGHTS_ALL },
          { fd: 6, reference: 2, rightsBase: RIGHTS_ALL, rightsInheriting: 0n, cloexec: true },
          { fd: 7, reference: 3, rightsBase: RIGHTS_ALL, rightsInheriting: 0n, cloexec: true },
        ],
        resources: [
          { kind: "vfs", resource: "directory", kernelFd: rootKfd },
          { kind: "vfs", resource: "directory", kernelFd: subKfd },
          {
            kind: "pipe",
            pipeId: writeAHandle.id,
            mode: "write",
            slot: writeAHandle.slot,
            incarnation: writeAHandle.incarnation,
          },
          {
            kind: "pipe",
            pipeId: writeBHandle.id,
            mode: "write",
            slot: writeBHandle.slot,
            incarnation: writeBHandle.incarnation,
          },
        ],
        stageActions: [
          { kind: "dup2", oldFd: 6, newFd: 1 },
          { kind: "fchdir", fd: 4 },
          {
            kind: "open",
            targetFd: 5,
            path: "note.txt",
            options: { access: "readwrite", create: true, mode: 0o644 },
            cloexec: false,
            nonBlock: false,
          },
          { kind: "close", fd: 4 },
        ],
        launchData: false,
      });

      expect(childPid).toBeGreaterThan(0);
      const payload = h.payloads.at(-1)!;
      expect(payload.cwdStaged).toBe(true);
      expect(payload.request.cwd).toBe("/sub");
      expect(payload.transport.cwd).toBe("/sub");
      expect(payload.transport.bindings.map((b) => b.fd)).toEqual([1, 3, 5]);
      // Close parent's write end of pipeB; since child's dropped reservation was already released,
      // readBEnd must immediately observe EOF (hangup: true)!
      writeBEnd.close();
      expect(readBEnd.readiness().hangup).toBe(true);

      // Verify /sub/note.txt was created relative to fchdir(4)
      const checkFd = await h.parentVfs.open("/sub/note.txt", { access: "read" });
      await h.parentVfs.closeFd(checkFd);

      // Parent's own cwd is still "/"
      expect(dec.decode(await h.parentVfs.getcwd())).toBe("/");

      readBEnd.close();
      readAEnd.close();
      writeAEnd.close();
    } finally {
      await h.dispose();
    }
  });

  test("preserves POSIX action error precedence and leaves parent untouched on rollback", async () => {
    const h = await createExactOwnerHarness();
    try {
      await h.parentVfs.mkdir("/dir", 0o755);
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });
      const fileKfd = await h.parentVfs.open("/locked.txt", { access: "readwrite", create: true });
      await h.parentVfs.fcntlLock(fileKfd, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 8n,
      });

      const submitWithActions = (stageActions: OwnerSpawnRequest["stageActions"]) =>
        h.submitSpawn({
          executable: "/bin/child",
          argv: ["child"],
          env: {},
          cwd: "/",
          job: 20,
          fds: [],
          exactDescriptors: true,
          bindings: [
            {
              fd: 3,
              reference: 0,
              rightsBase: RIGHTS_ALL,
              rightsInheriting: RIGHTS_ALL,
              preopen: "/",
            },
            { fd: 4, reference: 1, rightsBase: RIGHTS_ALL, rightsInheriting: 0n },
          ],
          resources: [
            { kind: "vfs", resource: "directory", kernelFd: rootKfd },
            { kind: "vfs", resource: "file", kernelFd: fileKfd },
          ],
          stageActions,
          launchData: false,
        });

      // Earlier failing open("/nope") must beat late close(99) -> ENOENT (44)
      const err1 = await submitWithActions([
        { kind: "chdir", path: "/dir" },
        {
          kind: "open",
          targetFd: 5,
          path: "/nope",
          options: { access: "read" },
          cloexec: false,
          nonBlock: false,
        },
        { kind: "close", fd: 99 },
      ]);
      expect(err1).toBe(-44); // ENOENT

      // Valid chdir followed by failing close(99) -> EBADF (8), parent cwd still "/"
      const err2 = await submitWithActions([
        { kind: "chdir", path: "/dir" },
        { kind: "close", fd: 99 },
      ]);
      expect(err2).toBe(-ProcessErrno.BADF);
      expect(dec.decode(await h.parentVfs.getcwd())).toBe("/");
      expect(h.payloads.length).toBe(0);
    } finally {
      await h.dispose();
    }
  });

  test("applies SIG_IGN inheritance, SETSIGDEF, and SETSIGMASK on exact spawn", async () => {
    const h = await createExactOwnerHarness();
    try {
      const parentSignals = directoryState(h.rootTransport).signals.signalState;
      setSignalDisposition(parentSignals, Signal.SIGINT, SignalDisposition.IGNORE);
      setSignalDisposition(parentSignals, Signal.SIGUSR1, SignalDisposition.IGNORE);
      setSignalDisposition(parentSignals, Signal.SIGTERM, SignalDisposition.HANDLE);
      changeSignalMask(parentSignals, SignalMaskHow.SETMASK, 1n << BigInt(Signal.SIGUSR2 - 1));

      const childPid = await h.submitSpawn({
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: [],
        resources: [],
        signalMask: (1n << BigInt(Signal.SIGHUP - 1)) | (1n << BigInt(Signal.SIGKILL - 1)),
        signalDefault: (1n << BigInt(Signal.SIGUSR1 - 1)) | (1n << BigInt(Signal.SIGKILL - 1)),
        launchData: false,
      });
      expect(childPid).toBeGreaterThan(0);
      const childSignals = workerProcessState(h.payloads.at(-1)!.transport).signals.signalState;
      // SETSIGMASK replaced parent mask; SIGKILL stayed unblocked
      expect(signalMask(childSignals)).toBe(1n << BigInt(Signal.SIGHUP - 1));
      // SIGINT inherited SIG_IGN; SIGUSR1 reset by SETSIGDEF; SIGTERM reset from HANDLE
      expect(signalDisposition(childSignals, Signal.SIGINT)).toBe(SignalDisposition.IGNORE);
      expect(signalDisposition(childSignals, Signal.SIGUSR1)).toBe(SignalDisposition.DEFAULT);
      expect(signalDisposition(childSignals, Signal.SIGTERM)).toBe(SignalDisposition.DEFAULT);
      expect(signalDisposition(childSignals, Signal.SIGKILL)).toBe(SignalDisposition.DEFAULT);
    } finally {
      await h.dispose();
    }
  });

  test("dup2(fd, fd) clears FD_CLOEXEC and closefrom drops all descriptors >= lowFd", async () => {
    const h = await createExactOwnerHarness();
    try {
      const kfd1 = await h.parentVfs.open("/selfdup.txt", { access: "readwrite", create: true });
      const kfd2 = await h.parentVfs.open("/high1.txt", { access: "readwrite", create: true });
      const kfd3 = await h.parentVfs.open("/high2.txt", { access: "readwrite", create: true });

      const childPid = await h.submitSpawn({
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: [
          { fd: 4, reference: 0, rightsBase: RIGHTS_ALL, rightsInheriting: 0n, cloexec: true },
          { fd: 7, reference: 1, rightsBase: RIGHTS_ALL, rightsInheriting: 0n },
          { fd: 9, reference: 2, rightsBase: RIGHTS_ALL, rightsInheriting: 0n },
        ],
        resources: [
          { kind: "vfs", resource: "file", kernelFd: kfd1 },
          { kind: "vfs", resource: "file", kernelFd: kfd2 },
          { kind: "vfs", resource: "file", kernelFd: kfd3 },
        ],
        stageActions: [
          { kind: "dup2", oldFd: 4, newFd: 4 },
          { kind: "closefrom", lowFd: 7 },
        ],
        launchData: false,
      });
      expect(childPid).toBeGreaterThan(0);
      const payload = h.payloads.at(-1)!;
      // fd 4 survived because dup2(4, 4) cleared FD_CLOEXEC; fds 7 and 9 dropped by closefrom(7)
      expect(payload.transport.bindings.map((b) => b.fd)).toEqual([4]);
      expect(payload.transport.bindings[0]!.rightsBase).toBe(RIGHTS_ALL);
    } finally {
      await h.dispose();
    }
  });
});

describe("S1c exact-table exec descriptor compaction", () => {
  test("drops FD_CLOEXEC, compacts implicit preopens keeping reduced rights, and rejects surviving sockets", () => {
    const table = new DescriptorTable();
    const s0 = makeDummyStream("stdin");
    const s3 = makeDummyStream("cloexec");
    const s4 = makeDummyStream("ordinary");
    const s5 = makeDummyStream("preopen");
    table.inherit(0, {
      resource: s0,
      description: new OpenDescription(s0),
      rightsBase: RIGHTS_ALL,
      rightsInheriting: 0n,
    });
    table.inherit(3, {
      resource: s3,
      description: new OpenDescription(s3),
      rightsBase: RIGHTS_ALL,
      rightsInheriting: 0n,
    });
    table.setCloexec(3, true);
    table.inherit(4, {
      resource: s4,
      description: new OpenDescription(s4),
      rightsBase: RIGHTS_ALL,
      rightsInheriting: 0n,
    });
    const reduced = RIGHT_FD_READ | RIGHT_PATH_OPEN;
    table.restore(5, {
      resource: s5,
      description: new OpenDescription(s5),
      rightsBase: reduced,
      rightsInheriting: RIGHT_FD_READ,
      preopen: "/",
    });

    const plan = prepareExactExec(table);
    expect(plan.keptFds).toEqual([0, 4, 5]);
    expect(plan.entries.map((entry) => entry.fd)).toEqual([0, 3, 4]);
    expect(plan.entries[1]!.descriptor.preopen).toBe("/");
    expect(plan.entries[1]!.descriptor.rightsBase).toBe(reduced);
    expect(plan.entries[1]!.descriptor.rightsInheriting).toBe(RIGHT_FD_READ);
    expect(plan.entries[2]!.descriptor.preopen).toBeUndefined();

    // WorkerProcessClient.exec posts exactDescriptors: true and compacted bindings
    const posted: WorkerProcessMessage[] = [];
    const transport = createWorkerProcessTransport({ pid: 10, job: 20, cwd: "/work" });
    const codec: WorkerDescriptorCodec = {
      export: (d) => ({ kind: "plain", token: (d.resource as { label?: string }).label ?? "x" }),
      import: () => {
        throw new Error("unused");
      },
      discard: () => {},
    };
    let receivedKeptFds: readonly number[] = [];
    const client = new WorkerProcessClient({
      transport,
      descriptors: table,
      codec,
      postMessage: (msg) => posted.push(msg),
      registerRevocation: () => () => {},
      prepareExec: (keptFds) => {
        receivedKeptFds = keptFds;
        return {};
      },
    });
    client.exec(10, {
      executable: "/bin/next",
      argv: ["next"],
      env: {},
      cwd: "/work",
      fds: [],
      exactDescriptors: true,
    });
    expect(receivedKeptFds).toEqual([0, 4, 5]);
    const execMsg = posted[0] as Extract<WorkerProcessMessage, { operation: "exec" }>;
    expect(execMsg.transport.exactDescriptors).toBe(true);
    expect(execMsg.request.exactDescriptors).toBe(true);
    expect(execMsg.transport.bindings.map((b) => b.fd)).toEqual([0, 3, 4]);
    expect(execMsg.transport.bindings[1]!.preopen).toBe("/");
    expect(execMsg.transport.bindings[1]!.rightsBase).toBe(reduced);

    // Surviving socket is refused with ENOTSUP
    table.inherit(6, makeSocketDescriptor());
    expect(() => prepareExactExec(table)).toThrow(/socket inheritance is unsupported/);
  });

  test("explicit-fd exec after exact spawn clears exactDescriptors and applies explicit cwd; exact exec preserves live cwdRef", async () => {
    const table = new DescriptorTable();
    const s0 = makeDummyStream("stdin");
    table.inherit(0, {
      resource: s0,
      description: new OpenDescription(s0),
      rightsBase: RIGHTS_ALL,
      rightsInheriting: 0n,
    });
    const posted: WorkerProcessMessage[] = [];
    const exactTransport = {
      ...createWorkerProcessTransport({ pid: 10, job: 20, cwd: "/parent" }),
      exactDescriptors: true,
    };
    const codec: WorkerDescriptorCodec = {
      export: (d) => ({ kind: "plain", token: (d.resource as { label?: string }).label ?? "x" }),
      import: () => {
        throw new Error("unused");
      },
      discard: () => {},
    };
    const client = new WorkerProcessClient({
      transport: exactTransport,
      descriptors: table,
      codec,
      postMessage: (msg) => posted.push(msg),
      registerRevocation: () => () => {},
      prepareExec: () => ({}),
    });

    // 1. Explicit-fd exec after exact spawn clears exactDescriptors and respects explicit cwd.
    client.exec(10, {
      executable: "/bin/next",
      argv: ["next"],
      env: {},
      cwd: "/explicit-target",
      fds: [{ child: 0, parent: 0 }],
    });
    const explicitMsg = posted[0] as Extract<WorkerProcessMessage, { operation: "exec" }>;
    expect(explicitMsg.transport.exactDescriptors).toBe(false);
    expect(explicitMsg.transport.cwd).toBe("/explicit-target");

    // 2. Exact exec keeps exactDescriptors: true.
    client.exec(10, {
      executable: "/bin/next",
      argv: ["next"],
      env: {},
      cwd: "/ignored-for-exact",
      fds: [],
      exactDescriptors: true,
    });
    const exactMsg = posted[1] as Extract<WorkerProcessMessage, { operation: "exec" }>;
    expect(exactMsg.transport.exactDescriptors).toBe(true);

    // Verify ExecStaging passes explicit cwd when exactDescriptors is false, and undefined when true.
    const seenCwds: (string | undefined)[] = [];
    const staging = new ExecStaging(
      {
        stageSuccessor: async (_id: unknown, _kept: unknown, cwd: string | undefined) => {
          seenCwds.push(cwd);
          return {
            identity: { contextKey: 99, laneId: 1 } as never,
            kernelFds: [],
            publish: () => {},
            rollback: async () => {},
          };
        },
      } as never,
      { retainSuccessor: () => undefined } as never,
      { discard: () => ({ discard: () => {} }) as never },
    );
    const sourceWithFs = { ...exactTransport, data: { filesystem: { contextKey: 10, laneId: 1 } } };
    await staging.stage(explicitMsg.transport, sourceWithFs, [], () => true);
    await staging.stage(exactMsg.transport, sourceWithFs, [], () => true);
    expect(seenCwds).toEqual(["/explicit-target", undefined]);
  });
});

describe("S1c Round 1 review coverage (root authority, stagedCwd, bootstrap fds, eligibility, PTY)", () => {
  test("P1 #1: exact file actions enforce live root preopen, action-order close, real root identity, and attenuated WASI rights + dirfd cap", async () => {
    const h = await createExactOwnerHarness();
    try {
      await h.parentVfs.mkdir("/sub", 0o755);
      const seedFd = await h.parentVfs.open("/sub/existing.txt", {
        access: "readwrite",
        create: true,
      });
      await h.parentVfs.writev(seedFd, [enc.encode("hello")]);
      await h.parentVfs.closeFd(seedFd);
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });
      const subKfd = await h.parentVfs.open("/sub", { access: "read", directory: true });

      // 1. Absent root preopen -> open, chdir, and fchdir fail with ENOTCAPABLE (76).
      for (const action of [
        {
          kind: "open" as const,
          targetFd: 5,
          path: "/sub/existing.txt",
          options: { access: "read" as const },
          cloexec: false,
          nonBlock: false,
        },
        { kind: "chdir" as const, path: "/sub" },
        { kind: "fchdir" as const, fd: 4 },
      ]) {
        const res = await h.submitSpawn({
          executable: "/bin/child",
          argv: ["child"],
          env: {},
          cwd: "/",
          job: 20,
          fds: [],
          exactDescriptors: true,
          bindings: [{ fd: 4, reference: 0, rightsBase: RIGHTS_ALL, rightsInheriting: RIGHTS_ALL }],
          resources: [{ kind: "vfs", resource: "directory", kernelFd: subKfd }],
          stageActions: [action],
          launchData: false,
        });
        expect(res).toBe(-ENOTCAPABLE);
      }

      // 2. Root closed by earlier close(3) or closefrom(0) revokes later open/chdir.
      for (const closeAction of [
        { kind: "close" as const, fd: 3 },
        { kind: "closefrom" as const, lowFd: 0 },
      ]) {
        const res = await h.submitSpawn({
          executable: "/bin/child",
          argv: ["child"],
          env: {},
          cwd: "/",
          job: 20,
          fds: [],
          exactDescriptors: true,
          bindings: [
            {
              fd: 3,
              reference: 0,
              rightsBase: RIGHTS_ALL,
              rightsInheriting: RIGHTS_ALL,
              preopen: "/",
            },
          ],
          resources: [{ kind: "vfs", resource: "directory", kernelFd: rootKfd }],
          stageActions: [
            closeAction,
            {
              kind: "open",
              targetFd: 5,
              path: "/sub/existing.txt",
              options: { access: "read" },
              cloexec: false,
              nonBlock: false,
            },
          ],
          launchData: false,
        });
        expect(res).toBe(-ENOTCAPABLE);
      }

      // 3. Non-root directory claiming preopen "/" is rejected by kernel root identity check (EACCES).
      const spoofed = await h.submitSpawn({
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: [
          {
            fd: 3,
            reference: 0,
            rightsBase: RIGHTS_ALL,
            rightsInheriting: RIGHTS_ALL,
            preopen: "/",
          },
        ],
        resources: [{ kind: "vfs", resource: "directory", kernelFd: subKfd }],
        stageActions: [{ kind: "chdir", path: "/sub" }],
        launchData: false,
      });
      expect(spoofed).toBe(-EACCES);

      // 4. Attenuated read-only root rejects write, create, and truncate actions.
      const roRights = RIGHT_PATH_OPEN | RIGHT_PATH_FILESTAT_GET | RIGHT_FD_READ | RIGHT_FD_READDIR;
      for (const deniedOptions of [
        { access: "write" as const },
        { access: "readwrite" as const },
        { access: "read" as const, create: true },
        { access: "read" as const, truncate: true },
      ]) {
        const denied = await h.submitSpawn({
          executable: "/bin/child",
          argv: ["child"],
          env: {},
          cwd: "/",
          job: 20,
          fds: [],
          exactDescriptors: true,
          bindings: [
            {
              fd: 3,
              reference: 0,
              rightsBase: roRights,
              rightsInheriting: roRights,
              preopen: "/",
            },
          ],
          resources: [{ kind: "vfs", resource: "directory", kernelFd: rootKfd }],
          stageActions: [
            {
              kind: "open",
              targetFd: 5,
              path: "/sub/existing.txt",
              options: deniedOptions,
              cloexec: false,
              nonBlock: false,
            },
          ],
          launchData: false,
        });
        expect(denied).toBe(-ENOTCAPABLE);
      }

      // 5. Action-opened directory under attenuated read-only root has rightsBase and
      //    rightsInheriting capped by root's rightsInheriting (cannot create/write as dirfd!).
      const childPid = await h.submitSpawn({
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: [
          {
            fd: 3,
            reference: 0,
            rightsBase: roRights,
            rightsInheriting: roRights,
            preopen: "/",
          },
        ],
        resources: [{ kind: "vfs", resource: "directory", kernelFd: rootKfd }],
        stageActions: [
          {
            kind: "open",
            targetFd: 5,
            path: "/sub",
            options: { access: "read", directory: true },
            cloexec: false,
            nonBlock: false,
          },
        ],
        launchData: false,
      });
      expect(childPid).toBeGreaterThan(0);
      const payload = h.payloads.at(-1)!;
      const dirBinding = payload.transport.bindings.find((b) => b.fd === 5)!;
      expect(dirBinding).toBeDefined();
      expect(dirBinding.rightsBase & ~roRights).toBe(0n);
      expect(dirBinding.rightsInheriting & ~roRights).toBe(0n);
      expect((dirBinding.rightsBase & RIGHT_PATH_CREATE_FILE) === 0n).toBe(true);
      expect((dirBinding.rightsInheriting & RIGHT_FD_WRITE) === 0n).toBe(true);
    } finally {
      await h.dispose();
    }
  });

  test("P1 #2: ExecutableRegistry.resolve with searchPath resolves relative/empty PATH at stagedCwd and preserves EACCES over ENOENT", async () => {
    const modParent = new WebAssembly.Module(Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]));
    const modChild = new WebAssembly.Module(Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]));
    const files = new Map<string, { kind: "file"; executable: boolean }>([
      ["/parent/same", { kind: "file", executable: true }],
      ["/child/same", { kind: "file", executable: true }],
      ["/parent/relbin/tool", { kind: "file", executable: true }],
      ["/child/relbin/tool", { kind: "file", executable: true }],
      ["/child/noexec/blocked", { kind: "file", executable: false }],
    ]);
    const reg = createMockVfsExecutableRegistry({
      lookup: async (path) => {
        const normalized = path.replace(/\/+/g, "/");
        return files.get(normalized);
      },
    });
    const registry = reg.registry;
    reg.register("/parent/same", { module: modParent, adapter: "parent" });
    reg.register("/child/same", { module: modChild, adapter: "child" });
    reg.register("/parent/relbin/tool", { module: modParent, adapter: "parent-rel" });
    reg.register("/child/relbin/tool", { module: modChild, adapter: "child-rel" });

    // Empty PATH entry resolves against child's cwd, beating parent's identically named executable.
    const emptyRes = await registry.resolve("same", "/child", () => {}, ["same"], undefined, "");
    expect(emptyRes.kind === "module" && emptyRes.adapter).toBe("child");

    // Relative PATH entry resolves against child's cwd.
    const relRes = await registry.resolve(
      "tool",
      "/child",
      () => {},
      ["tool"],
      undefined,
      "missing:relbin",
    );
    expect(relRes.kind === "module" && relRes.adapter).toBe("child-rel");

    // EACCES beats trailing ENOENT.
    let err: unknown;
    try {
      await registry.resolve(
        "blocked",
        "/child",
        () => {},
        ["blocked"],
        undefined,
        "noexec:also-missing",
      );
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(ExecutableNotRunnable);
    expect((err as ExecutableNotRunnable).code).toBe("EACCES");
  });

  test("P1 #4: worker bootstrap over VfsWasiAdapter never opens a second root kernel fd across successive exact spawns or no-root children", async () => {
    const h = await createExactOwnerHarness();
    try {
      await h.parentVfs.mkdir("/sub", 0o755);
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });

      const attachAndBootstrap = async (
        payload: OwnerSpawnLaunchPayload,
        laneId: number,
        expectRooted: boolean,
      ) => {
        const sab = makeLaneSab(h.supervisor.ownerEpoch);
        const slotSab = new SharedArrayBuffer(slotTableByteLength(64));
        const ch = new MessageChannel();
        h.ports.push(ch.port1, ch.port2);
        await h.spawns.handle(
          {
            id: 0,
            type: "attachSpawnedLane",
            laneId,
            sab,
            doorbellPort: ch.port1,
            context: payload.contextKey,
            mode: payload.cloned ? "adopt" : "create",
            sourceContext: payload.parentContextKey,
            parentCaller: payload.parentCaller,
            generation: 1,
            slotTable: slotSab,
          },
          0,
        );
        const beforeFds = h.processTable.getProcess(payload.contextKey)!.fds.listEntries();
        const worker = new Worker(
          new URL("./fixtures/exact-bootstrap-worker.ts", import.meta.url).href,
          { type: "module" },
        );
        const bootstrapped = Promise.withResolvers<{ rooted: boolean }>();
        const disposed = Promise.withResolvers<void>();
        worker.onmessage = (ev: MessageEvent) => {
          const msg = ev.data as { type: string; rooted?: boolean };
          if (msg.type === "bootstrapped") {
            bootstrapped.resolve({ rooted: msg.rooted === true });
          } else if (msg.type === "disposed") {
            disposed.resolve();
          }
        };
        worker.onerror = (ev) => {
          bootstrapped.reject(new Error(ev.message || "exact-bootstrap-worker failed"));
        };
        try {
          worker.postMessage(
            {
              type: "bootstrap",
              laneId,
              sab,
              slotSab,
              ownerEpoch: h.supervisor.ownerEpoch,
              caller: { ...payload.parentCaller, contextKey: payload.contextKey },
              transport: {
                ...payload.transport,
                lifetime: createDirectoryLifetime(
                  payload.transport.directory,
                  payload.transport.pid,
                ),
              },
            },
            [ch.port2],
          );
          const { rooted } = await bootstrapped.promise;
          expect(rooted).toBe(expectRooted);
          const kernelFds = h.processTable.getProcess(payload.contextKey)!.fds.listEntries();
          expect(kernelFds.length).toBe(beforeFds.length);
          expect(kernelFds.length).toBe(payload.transport.bindings.length);
          worker.postMessage({ type: "dispose" });
          await disposed.promise;
          return { kernelFds };
        } finally {
          worker.terminate();
        }
      };

      // Successive exact spawns (3 generations): kernel fd count stays exactly 1 (never leaks a second root!).
      for (let gen = 0; gen < 3; gen++) {
        const pid = await h.submitSpawn({
          executable: "/bin/child",
          argv: ["child"],
          env: {},
          cwd: "/",
          job: 20,
          fds: [],
          exactDescriptors: true,
          bindings: [
            {
              fd: 3,
              reference: 0,
              rightsBase: RIGHTS_ALL,
              rightsInheriting: RIGHTS_ALL,
              preopen: "/",
            },
          ],
          resources: [{ kind: "vfs", resource: "directory", kernelFd: rootKfd }],
          launchData: false,
        });
        expect(pid).toBeGreaterThan(0);
        const boot = await attachAndBootstrap(h.payloads.at(-1)!, 20 + gen, true);
        expect(boot.kernelFds.length).toBe(1);
      }

      // Child with NO root preopen (only /sub): zero root kernel fds opened, wasiRooted is false.
      await h.parentVfs.closeFd(rootKfd);
      const subKfd = await h.parentVfs.open("/sub", { access: "read", directory: true });
      const noRootPid = await h.submitSpawn({
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: [
          {
            fd: 3,
            reference: 0,
            rightsBase: RIGHTS_ALL,
            rightsInheriting: RIGHTS_ALL,
            preopen: "/sub",
          },
        ],
        resources: [{ kind: "vfs", resource: "directory", kernelFd: subKfd }],
        launchData: false,
      });
      expect(noRootPid).toBeGreaterThan(0);
      const noRootBoot = await attachAndBootstrap(h.payloads.at(-1)!, 30, false);
      expect(noRootBoot.kernelFds.length).toBe(1);
    } finally {
      await h.dispose();
    }
  });

  test("P2 #1: no-action exact spawn preserves retained cwdRef by reference even when cwd is unlinked/unreopenable", async () => {
    const h = await createExactOwnerHarness();
    try {
      await h.parentVfs.mkdir("/ephemeral", 0o755);
      await h.parentVfs.chdir("/ephemeral");
      // Unlink /ephemeral so reopening by pathname would fail with ENOENT.
      await h.parentVfs.rmdir("/ephemeral");
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });

      const childPid = await h.submitSpawn({
        executable: "/bin/abs-tool",
        argv: ["/bin/abs-tool"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: [
          {
            fd: 3,
            reference: 0,
            rightsBase: RIGHTS_ALL,
            rightsInheriting: RIGHTS_ALL,
            preopen: "/",
          },
        ],
        resources: [{ kind: "vfs", resource: "directory", kernelFd: rootKfd }],
        launchData: false,
      });
      expect(childPid).toBeGreaterThan(0);
      const payload = h.payloads.at(-1)!;
      expect(payload.cwdStaged).toBe(true);
      const parentProc = h.processTable.getProcess(100)!;
      const childProc = h.processTable.getProcess(payload.contextKey)!;
      expect(childProc.cwdRef).toEqual(parentProc.cwdRef);
      // Attach without cwd reset succeeds even though cwd cannot be reopened by name.
      const sab = makeLaneSab(h.supervisor.ownerEpoch);
      const ch = new MessageChannel();
      h.ports.push(ch.port1, ch.port2);
      await h.spawns.handle(
        {
          id: 0,
          type: "attachSpawnedLane",
          laneId: 40,
          sab,
          doorbellPort: ch.port1,
          context: payload.contextKey,
          mode: "adopt",
          sourceContext: payload.parentContextKey,
          parentCaller: payload.parentCaller,
          generation: 1,
        },
        0,
      );
      expect(h.processTable.getProcess(payload.contextKey)!.cwdRef).toEqual(parentProc.cwdRef);
    } finally {
      await h.dispose();
    }
  });

  test("P2 #2: defers socket/non-VFS transfer eligibility until after ordered actions, lifts MAX_SPAWN_FDS on STAGE_CONTEXT, and replaces full-table targets in place", async () => {
    const table = new DescriptorTable();
    const s0 = makeDummyStream("keep");
    const sDropped = makeDummyStream("drop-me");
    table.inherit(0, {
      resource: s0,
      description: new OpenDescription(s0),
      rightsBase: RIGHTS_ALL,
      rightsInheriting: 0n,
    });
    table.inherit(4, {
      resource: sDropped,
      description: new OpenDescription(sDropped),
      rightsBase: RIGHTS_ALL,
      rightsInheriting: 0n,
    });
    table.inherit(6, makeSocketDescriptor());
    table.inherit(7, makeSocketDescriptor());
    table.setCloexec(7, true);

    const exportedLabels: string[] = [];
    const codec: WorkerDescriptorCodec = {
      export: (d) => {
        const label = (d.resource as { label?: string }).label ?? d.resource.kind;
        exportedLabels.push(label);
        return { kind: "plain", token: label };
      },
      import: () => {
        throw new Error("unused");
      },
      discard: () => {},
    };

    // 1. Closing cloexec socket (7), closing ordinary socket (6), and closing dropped non-VFS (4)
    //    all succeed; codec.export is NOT called for dropped non-VFS (4) or sockets!
    const closeActions = [
      { kind: "close" as const, fd: 7 },
      { kind: "close" as const, fd: 6 },
      { kind: "close" as const, fd: 4 },
    ];
    const exported = exportExactSpawnBindings(table, closeActions, codec, 10);
    expect(exportedLabels).toEqual(["keep"]);
    const committed = splitSpawnResources(exported.resources, undefined)
      .resources as CommittedResource[];
    const planOk = planExactStage(exported.bindings, committed, closeActions);
    expect(Array.from(planOk.slots.keys())).toEqual([0]);

    // 2. dup2(0, 6) overwrites ordinary socket 6, and cloexec socket 7 drops -> succeeds!
    const dupActions = [{ kind: "dup2" as const, oldFd: 0, newFd: 6 }];
    const exportedDup = exportExactSpawnBindings(table, dupActions, codec, 10);
    const committedDup = splitSpawnResources(exportedDup.resources, undefined)
      .resources as CommittedResource[];
    const planDup = planExactStage(exportedDup.bindings, committedDup, dupActions);
    expect(Array.from(planDup.slots.keys())).toEqual([0, 4, 6]);

    // 3. fchdir on a socket returns ENOTDIR.
    expect(() =>
      planExactStage(exportedDup.bindings, committedDup, [{ kind: "fchdir", fd: 6 }]),
    ).toThrow(/not a directory/);

    // 4. Surviving ordinary socket fails with ENOTSUP only after actions run.
    let survivedErr: unknown;
    try {
      planExactStage(exportedDup.bindings, committedDup, []);
    } catch (caught) {
      survivedErr = caught;
    }
    expect(survivedErr).toBeInstanceOf(ProcessError);
    expect((survivedErr as ProcessError).errno).toBe(ProcessErrno.NOTSUP);

    // 5. At full MAX_OPEN_FDS_PER_PROCESS (4096) VFS slots, open and dup2 replace occupied target
    //    slots in place with zero spare kernel slots!
    const fullBindings = [];
    const fullResources: CommittedResource[] = [];
    for (let i = 0; i < MAX_OPEN_FDS_PER_PROCESS; i++) {
      fullBindings.push({
        fd: i,
        reference: i,
        rightsBase: RIGHTS_ALL,
        rightsInheriting: RIGHTS_ALL,
        ...(i === 0 ? { preopen: "/" } : {}),
      });
      fullResources.push({
        kind: "vfs",
        resource: i === 0 ? "directory" : "file",
        kernelFd: i,
      });
    }
    const fullPlan = planExactStage(fullBindings, fullResources, [
      {
        kind: "open",
        targetFd: 1,
        path: "/replaced.txt",
        options: { access: "read" },
        cloexec: false,
        nonBlock: false,
      },
      { kind: "dup2", oldFd: 2, newFd: 3 },
    ]);
    expect(fullPlan.slots.size).toBe(MAX_OPEN_FDS_PER_PROCESS);
    expect(fullPlan.kernelActions[0]).toMatchObject({ kind: "open", targetFd: 1 });
    expect(fullPlan.kernelActions[1]).toMatchObject({ kind: "dup2", oldFd: 2, newFd: 3 });

    // 6. Exact spawn with > MAX_SPAWN_FDS (1025) VFS descriptors succeeds via STAGE_CONTEXT (no E2BIG).
    const h = await createExactOwnerHarness();
    try {
      const kfd = await h.parentVfs.open("/many.txt", { access: "readwrite", create: true });
      const manyCount = MAX_SPAWN_FDS + 1;
      const manyBindings = [];
      const manyResources: OwnerSpawnRequest["resources"] = [];
      for (let i = 0; i < manyCount; i++) {
        manyBindings.push({
          fd: i,
          reference: i,
          rightsBase: RIGHTS_ALL,
          rightsInheriting: 0n,
          cloexec: i > 0,
        });
        manyResources.push({ kind: "vfs", resource: "file", kernelFd: kfd });
      }
      const pid = await h.submitSpawn({
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: manyBindings,
        resources: manyResources,
        launchData: false,
      });
      expect(pid).toBeGreaterThan(0);
      expect(h.payloads.at(-1)!.transport.bindings.map((b) => b.fd)).toEqual([0]);
    } finally {
      await h.dispose();
    }
  });

  test("Additional notes: TTY transfer hold drop releases unused transfers, surviving TTY transfers stay held, and finalizeExactStage rejects missing kernel VFS entries", async () => {
    const h = await createExactOwnerHarness();
    try {
      const openPtyPair = async () => {
        const masterRes = await h.submitRaw(encodeOwnerTtyOpenpt(0));
        expect(masterRes.result).toBe(0);
        const master = decodeTtyEndpointReply(masterRes.reply);
        const unlockRes = await h.submitRaw(
          encodeOwnerTtyIoctl(master.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0)),
        );
        expect(unlockRes.result).toBe(0);
        const slaveRes = await h.submitRaw(encodeOwnerTtyOpenPeer(master.endpointId, 0));
        expect(slaveRes.result).toBe(0);
        const slave = decodeTtyEndpointReply(slaveRes.reply);
        return { master, slave };
      };

      // 1. Dropped (cloexec) TTY descriptor releases its child transfer hold at exact commit.
      const dropped = await openPtyPair();
      const droppedPid = await h.submitSpawn({
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: [
          { fd: 5, reference: 0, rightsBase: RIGHTS_ALL, rightsInheriting: 0n, cloexec: true },
        ],
        resources: [
          {
            kind: "tty",
            role: "slave",
            slot: dropped.slave.slot,
            generation: dropped.slave.generation,
            endpointId: dropped.slave.endpointId,
          },
        ],
        launchData: false,
      });
      expect(droppedPid).toBeGreaterThan(0);
      const droppedPayload = h.payloads.find((p) => p.transport.pid === droppedPid)!;
      expect(droppedPayload.transport.resources).toEqual([{ kind: "dropped" }]);
      expect(droppedPayload.transport.bindings).toEqual([]);
      // Closing the parent's slave immediately hangs up master because no child transfer leaked.
      expect((await h.submitRaw(encodeOwnerTtyClose(dropped.slave.endpointId))).result).toBe(0);
      expect(
        h.ttyTableView.readiness(dropped.master.slot, dropped.master.generation, "master").hangup,
      ).toBe(true);
      expect((await h.submitRaw(encodeOwnerTtyClose(dropped.master.endpointId))).result).toBe(0);

      // 2. Surviving TTY descriptor preserves its transfer hold until adopted or released.
      const kept = await openPtyPair();
      const keptPid = await h.submitSpawn({
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: [{ fd: 5, reference: 0, rightsBase: RIGHTS_ALL, rightsInheriting: 0n }],
        resources: [
          {
            kind: "tty",
            role: "slave",
            slot: kept.slave.slot,
            generation: kept.slave.generation,
            endpointId: kept.slave.endpointId,
          },
        ],
        launchData: false,
      });
      expect(keptPid).toBeGreaterThan(0);
      const keptPayload = h.payloads.find((p) => p.transport.pid === keptPid)!;
      const committedTty = keptPayload.transport.resources[0] as Extract<
        CommittedResource,
        { kind: "tty" }
      >;
      expect(committedTty.kind).toBe("tty");
      expect(committedTty.endpointId).toBe(kept.slave.endpointId);
      expect(committedTty.transferId).toBeGreaterThan(0);
      // Closing parent's slave keeps master open while child transfer hold is active.
      expect((await h.submitRaw(encodeOwnerTtyClose(kept.slave.endpointId))).result).toBe(0);
      expect(
        h.ttyTableView.readiness(kept.master.slot, kept.master.generation, "master").hangup,
      ).toBe(false);
      // Releasing the child's transfer hold immediately hangs up master.
      h.owner.handle({
        type: "tty-release-transfer",
        root: 1,
        transferId: committedTty.transferId,
      });
      expect(
        h.ttyTableView.readiness(kept.master.slot, kept.master.generation, "master").hangup,
      ).toBe(true);
      expect((await h.submitRaw(encodeOwnerTtyClose(kept.master.endpointId))).result).toBe(0);
    } finally {
      await h.dispose();
    }

    // finalizeExactStage rejects a missing kernel VFS entry with EIO instead of silently skipping it.
    const plan = planExactStage(
      [{ fd: 3, reference: 0, rightsBase: RIGHTS_ALL, rightsInheriting: 0n }],
      [{ kind: "vfs", resource: "file", kernelFd: 7 }],
      [],
    );
    let reconcileErr: unknown;
    try {
      finalizeExactStage(plan, [{ kind: "vfs", resource: "file", kernelFd: 7 }], {
        childContextKey: 1n,
        preopenFds: [],
        vfsEntries: [],
      });
    } catch (caught) {
      reconcileErr = caught;
    }
    expect(reconcileErr).toBeInstanceOf(ProcessError);
    expect((reconcileErr as ProcessError).errno).toBe(EIO);
  });
});

function exactRootSpawnRequest(
  rootKfd: number,
  overrides: Partial<OwnerSpawnRequest> = {},
): OwnerSpawnRequest {
  return {
    executable: "/bin/child",
    argv: ["child"],
    env: {},
    cwd: "/",
    job: 20,
    fds: [],
    exactDescriptors: true,
    bindings: [
      {
        fd: 3,
        reference: 0,
        rightsBase: RIGHTS_ALL,
        rightsInheriting: RIGHTS_ALL,
        preopen: "/",
      },
    ],
    resources: [{ kind: "vfs", resource: "directory", kernelFd: rootKfd }],
    launchData: false,
    ...overrides,
  };
}

describe("S1c Round 2 review coverage (exact cwd, long reply rollback, preopen cwd, strict fd set, virtual addopen)", () => {
  test("R2-P1 #1a: descriptorless exact spawn stages and publishes parent's live kernel cwd", async () => {
    const h = await createExactOwnerHarness();
    try {
      await h.parentVfs.mkdir("/real", 0o755);
      await h.parentVfs.chdir("/real");

      const childPid = await h.submitSpawn({
        executable: "./same",
        argv: ["./same"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: [],
        resources: [],
        launchData: false,
      });
      expect(childPid).toBeGreaterThan(0);
      const payload = h.payloads.at(-1)!;
      expect(payload.cloned).toBe(true);
      expect(payload.cwdStaged).toBe(true);
      expect(payload.request.cwd).toBe("/real");
      expect(payload.request.unresolvedCwd).toBeUndefined();
      expect(payload.transport.cwd).toBe("/real");

      const childProc = h.processTable.getProcess(payload.contextKey)!;
      expect(childProc.fds.listEntries()).toHaveLength(0);
      expect(await h.processTable.reconstructCwd(payload.contextKey)).toBe("/real");

      // Registry lookup using published request picks /real/same over /same.
      const modRoot = new WebAssembly.Module(Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]));
      const modReal = new WebAssembly.Module(Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]));
      const files = new Map([
        ["/same", { kind: "file" as const, executable: true }],
        ["/real/same", { kind: "file" as const, executable: true }],
      ]);
      const reg = createMockVfsExecutableRegistry({
        lookup: async (path) => files.get(normalize(path)),
      });
      const registry = reg.registry;
      reg.register("/same", { module: modRoot, adapter: "root" });
      reg.register("/real/same", { module: modReal, adapter: "real" });
      const resolved = await registry.resolve(
        payload.request.executable,
        payload.request.unresolvedCwd ? null : payload.request.cwd,
      );
      expect(resolved.kind === "module" && resolved.adapter).toBe("real");
    } finally {
      await h.dispose();
    }
  });

  test("R2-P1 #1b: unlinked cwd exact spawn marks unresolvedCwd, rejects relative/shebang lookups, skips relative PATH entries, and allows absolute executables", async () => {
    const h = await createExactOwnerHarness();
    try {
      await h.parentVfs.mkdir("/ephemeral", 0o755);
      await h.parentVfs.chdir("/ephemeral");
      await h.parentVfs.rmdir("/ephemeral");
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });

      const childPid = await h.submitSpawn(
        exactRootSpawnRequest(rootKfd, { executable: "./same", argv: ["./same"] }),
      );
      expect(childPid).toBeGreaterThan(0);
      const payload = h.payloads.at(-1)!;
      expect(payload.cwdStaged).toBe(true);
      expect(payload.request.unresolvedCwd).toBe(true);

      const mod = new WebAssembly.Module(Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]));
      const files = new Map([
        ["/same", { kind: "file" as const, executable: true }],
        ["/interp", { kind: "file" as const, executable: true }],
        ["/bin/tool", { kind: "file" as const, executable: true }],
        ["/bin/rel-script", { kind: "file" as const, executable: true }],
      ]);
      const scripts = new Map<string, Uint8Array>([
        ["/bin/rel-script", enc.encode("#!./interp\n")],
      ]);
      const reg = createMockVfsExecutableRegistry({
        lookup: async (path) => files.get(normalize(path)),
        read: async (path) => scripts.get(normalize(path)),
      });
      const registry = reg.registry;
      reg.register("/same", { module: mod, adapter: "root-same" });
      reg.register("/interp", { module: mod, adapter: "root-interp" });
      reg.register("/bin/tool", { module: mod, adapter: "abs-tool" });

      const lookupCwd = payload.request.unresolvedCwd ? null : payload.request.cwd;
      await expect(registry.resolve("./same", lookupCwd)).rejects.toThrow(/not found/i);
      await expect(
        registry.resolve("same", lookupCwd, () => {}, ["same"], undefined, "."),
      ).rejects.toThrow(/not found/i);
      await expect(
        registry.resolve("same", lookupCwd, () => {}, ["same"], undefined, ""),
      ).rejects.toThrow(/not found/i);
      await expect(registry.resolve("/bin/rel-script", lookupCwd)).rejects.toThrow(/not found/i);

      const fromPath = await registry.resolve(
        "tool",
        lookupCwd,
        () => {},
        ["tool"],
        undefined,
        ".:/bin",
      );
      expect(fromPath.kind === "module" && fromPath.adapter).toBe("abs-tool");

      const directAbs = await registry.resolve("/bin/tool", lookupCwd);
      expect(directAbs.kind === "module" && directAbs.adapter).toBe("abs-tool");
    } finally {
      await h.dispose();
    }
  });

  test("R2-P1 #1c: exact exec reconstructs live kernel cwd (after chdir and when unlinked) instead of using request.cwd", async () => {
    const h = await createExactOwnerHarness();
    try {
      await h.parentVfs.mkdir("/real", 0o755);
      await h.parentVfs.chdir("/real");

      // 1. Live kernel cwd is /real while request.cwd claims "/".
      const sab1 = makeLaneSab(h.supervisor.ownerEpoch);
      const ch1 = new MessageChannel();
      h.ports.push(ch1.port1, ch1.port2);
      const res1 = (await h.spawns.handle(
        {
          id: 0,
          type: "attachSpawnedLane",
          laneId: 51,
          sab: sab1,
          doorbellPort: ch1.port1,
          context: 301,
          mode: "create",
          sourceContext: 100,
          parentCaller: { contextKey: 100, uid: 0, gid: 0, umask: 0o022 },
          generation: 1,
        },
        0,
      )) as { readonly stagedCwd: string | null } | undefined;
      expect(res1).toEqual({ stagedCwd: "/real" });

      // ExecStaging propagates stagedCwd into transport.cwd and StagedExecResult.
      const staging = new ExecStaging(
        {
          stageSuccessor: async (_id: unknown, _kept: unknown, cwd: string | undefined) => {
            expect(cwd).toBeUndefined();
            return {
              identity: { contextKey: 301, laneId: 51 } as never,
              kernelFds: [],
              stagedCwd: res1?.stagedCwd,
              publish: () => {},
              rollback: async () => {},
            };
          },
        } as never,
        { retainSuccessor: () => undefined } as never,
        { discard: () => ({ discard: () => {} }) as never },
      );
      const source = {
        ...createWorkerProcessTransport({ pid: 10, job: 20, cwd: "/" }),
        data: { filesystem: { contextKey: 100, laneId: 10 } },
      };
      const target1 = {
        ...createWorkerProcessTransport({ pid: 10, job: 20, cwd: "/" }),
        exactDescriptors: true,
      };
      const staged1 = await staging.stage(target1, source, [], () => true);
      expect(staged1.stagedCwd).toBe("/real");
      expect(target1.cwd).toBe("/real");

      // 2. Unlinked cwd -> SpawnHost.attach returns stagedCwd: null; ExecStaging reports null.
      await h.parentVfs.mkdir("/real/gone", 0o755);
      await h.parentVfs.chdir("/real/gone");
      await h.parentVfs.rmdir("/real/gone");
      const sab2 = makeLaneSab(h.supervisor.ownerEpoch);
      const ch2 = new MessageChannel();
      h.ports.push(ch2.port1, ch2.port2);
      const res2 = (await h.spawns.handle(
        {
          id: 0,
          type: "attachSpawnedLane",
          laneId: 52,
          sab: sab2,
          doorbellPort: ch2.port1,
          context: 302,
          mode: "create",
          sourceContext: 100,
          parentCaller: { contextKey: 100, uid: 0, gid: 0, umask: 0o022 },
          generation: 1,
        },
        0,
      )) as { readonly stagedCwd: string | null } | undefined;
      expect(res2).toEqual({ stagedCwd: null });
      const stagingNull = new ExecStaging(
        {
          stageSuccessor: async () => ({
            identity: { contextKey: 302, laneId: 52 } as never,
            kernelFds: [],
            stagedCwd: res2?.stagedCwd,
            publish: () => {},
            rollback: async () => {},
          }),
        } as never,
        { retainSuccessor: () => undefined } as never,
        { discard: () => ({ discard: () => {} }) as never },
      );
      const target2 = {
        ...createWorkerProcessTransport({ pid: 10, job: 20, cwd: "/" }),
        exactDescriptors: true,
      };
      const staged2 = await stagingNull.stage(target2, source, [], () => true);
      expect(staged2.stagedCwd).toBeNull();
    } finally {
      await h.dispose();
    }
  });

  test("R2-P1 #2: >65,535-byte cwd reply overflow returns ENAMETOOLONG and releases staged process, cwd, descriptors, and pending port", async () => {
    const h = await createExactOwnerHarness();
    try {
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });
      const fileKfd = await h.parentVfs.open("/keep.txt", { access: "readwrite", create: true });
      const segment = "d".repeat(240);
      for (let step = 0; step < 273; step++) {
        await h.parentVfs.mkdir(segment, 0o755);
        await h.parentVfs.chdir(segment);
      }
      const deepCwd = await h.processTable.reconstructCwd(100);
      expect(deepCwd).not.toBeNull();
      expect(deepCwd!.length).toBeGreaterThan(65_535);

      const nextChildContextKey = 200;
      const payloadsBefore = h.payloads.length;
      const res = await h.submitSpawn({
        executable: "/bin/abs-tool",
        argv: ["/bin/abs-tool"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: [
          {
            fd: 3,
            reference: 0,
            rightsBase: RIGHTS_ALL,
            rightsInheriting: RIGHTS_ALL,
            preopen: "/",
          },
          {
            fd: 4,
            reference: 1,
            rightsBase: RIGHTS_ALL,
            rightsInheriting: 0n,
          },
        ],
        resources: [
          { kind: "vfs", resource: "directory", kernelFd: rootKfd },
          { kind: "vfs", resource: "file", kernelFd: fileKfd },
        ],
        launchData: false,
      });
      // WASI ENAMETOOLONG === 37.
      expect(res).toBe(-37);
      expect(h.payloads.length).toBe(payloadsBefore);
      // Staged child record must be completely retired (not alive, no pending port, descriptors & cwd dropped).
      expect(h.processTable.getProcess(nextChildContextKey)).toBeUndefined();
      const parentProc = h.processTable.getProcess(100)!;
      expect(parentProc.fds.get(rootKfd)!.ofd.refCount).toBe(1);
      expect(parentProc.fds.get(fileKfd)!.ofd.refCount).toBe(1);
    } finally {
      await h.dispose();
    }
  });

  test("R2-P2 #4: non-exact preopen-only staging preserves explicit cwd instead of parent kernel cwd", async () => {
    const h = await createExactOwnerHarness();
    try {
      await h.parentVfs.mkdir("/explicit", 0o755);
      // Parent kernel cwd is "/" while spawn requests explicit cwd "/explicit" with only stagePreopens.
      const childPid = await h.submitSpawn({
        executable: "./prog",
        argv: ["./prog"],
        env: {},
        cwd: "/explicit",
        job: 20,
        fds: [],
        bindings: [],
        resources: [],
        stagePreopens: [{ path: "/" }],
        launchData: false,
      });
      expect(childPid).toBeGreaterThan(0);
      const payload = h.payloads.at(-1)!;
      expect(payload.cwdStaged).toBeUndefined();
      expect(payload.request.cwd).toBe("/explicit");
      expect(payload.request.unresolvedCwd).toBeUndefined();
      expect(payload.transport.cwd).toBe("/explicit");

      // Attach with payload.transport.cwd updates child kernel cwd to /explicit.
      const sab = makeLaneSab(h.supervisor.ownerEpoch);
      const ch = new MessageChannel();
      h.ports.push(ch.port1, ch.port2);
      await h.spawns.handle(
        {
          id: 0,
          type: "attachSpawnedLane",
          laneId: 60,
          sab,
          doorbellPort: ch.port1,
          context: payload.contextKey,
          mode: "adopt",
          sourceContext: payload.parentContextKey,
          parentCaller: payload.parentCaller,
          generation: 1,
          cwd: payload.transport.cwd,
        },
        0,
      );
      expect(await h.processTable.reconstructCwd(payload.contextKey)).toBe("/explicit");
    } finally {
      await h.dispose();
    }
  });

  test("R2-P2 #5: exact staging clones only intended kernel fds and finalizeExactStage rejects extra kernel fds", async () => {
    const h = await createExactOwnerHarness();
    try {
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });
      const extraKfd = await h.parentVfs.open("/kernel-only.txt", {
        access: "readwrite",
        create: true,
      });
      expect(extraKfd).not.toBe(rootKfd);

      const childPid = await h.submitSpawn(exactRootSpawnRequest(rootKfd));
      expect(childPid).toBeGreaterThan(0);
      const payload = h.payloads.at(-1)!;
      expect(payload.transport.bindings.map((b) => b.fd)).toEqual([3]);
      // Child kernel FD table must hold strictly [rootKfd] (extraKfd was NOT leaked).
      const childKernelFds = h.processTable
        .getProcess(payload.contextKey)!
        .fds.listEntries()
        .map((e) => e.fd);
      expect(childKernelFds).toEqual([rootKfd]);
      expect(h.processTable.getProcess(100)!.fds.get(extraKfd)!.ofd.refCount).toBe(1);
    } finally {
      await h.dispose();
    }

    // finalizeExactStage rejects an unexpected extra kernel fd with EIO.
    const plan = planExactStage(
      [{ fd: 3, reference: 0, rightsBase: RIGHTS_ALL, rightsInheriting: 0n }],
      [{ kind: "vfs", resource: "file", kernelFd: 7 }],
      [],
    );
    let extraErr: unknown;
    try {
      finalizeExactStage(plan, [{ kind: "vfs", resource: "file", kernelFd: 7 }], {
        childContextKey: 1n,
        preopenFds: [],
        vfsEntries: [
          { fd: 7, resource: "file", rights: 0xffn },
          { fd: 8, resource: "file", rights: 0xffn },
        ],
      });
    } catch (caught) {
      extraErr = caught;
    }
    expect(extraErr).toBeInstanceOf(ProcessError);
    expect((extraErr as ProcessError).errno).toBe(EIO);
  });

  test("R2-P2 #6: ordered addopen sees the ordinary guest open namespace (/dev/null, /etc/machine-id, /dev/stdout, /dev/fd/N) on an empty root", async () => {
    const machineId = "0123456789abcdef0123456789abcdef";
    const h = await createExactOwnerHarness({ machineId });
    try {
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });

      // 1. /dev/null on an empty root + dup2(1, 2) + /etc/machine-id on empty root.
      const pid1 = await h.submitSpawn({
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: [
          {
            fd: 3,
            reference: 0,
            rightsBase: RIGHTS_ALL,
            rightsInheriting: RIGHTS_ALL,
            preopen: "/",
          },
        ],
        resources: [{ kind: "vfs", resource: "directory", kernelFd: rootKfd }],
        stageActions: [
          {
            kind: "open",
            targetFd: 1,
            path: "/dev/null",
            options: { access: "write" },
            cloexec: false,
            nonBlock: false,
          },
          { kind: "dup2", oldFd: 1, newFd: 2 },
          {
            kind: "open",
            targetFd: 5,
            path: "/etc/machine-id",
            options: { access: "read" },
            cloexec: false,
            nonBlock: false,
          },
        ],
        launchData: false,
      });
      expect(pid1).toBeGreaterThan(0);
      const p1 = h.payloads.at(-1)!;
      expect(p1.transport.bindings.map((b) => b.fd)).toEqual([1, 2, 3, 5]);
      // Child kernel fd table has strictly [rootKfd] (no dummy kernel fds for virtual devices).
      expect(
        h.processTable
          .getProcess(p1.contextKey)!
          .fds.listEntries()
          .map((e) => e.fd),
      ).toEqual([rootKfd]);
      const res1 = p1.transport.resources as CommittedResource[];
      const b1 = p1.transport.bindings.find((b) => b.fd === 1)!;
      const b2 = p1.transport.bindings.find((b) => b.fd === 2)!;
      const b5 = p1.transport.bindings.find((b) => b.fd === 5)!;
      expect(b1.reference).toBe(b2.reference);
      expect(res1[b1.reference]).toEqual({ kind: "null-device-staged", fdflags: 0 });
      expect(res1[b2.reference]).toEqual({ kind: "null-device-staged", fdflags: 0 });
      expect(res1[b5.reference]).toEqual({
        kind: "synthetic-file-staged",
        file: "machine-id",
        text: `${machineId}\n`,
        fdflags: 0,
      });

      // 2. Virtual error semantics: /dev/null with O_DIRECTORY -> ENOTDIR, O_CREAT|O_EXCL -> EEXIST,
      //    fchdir on /dev/null -> ENOTDIR, /etc/machine-id with write -> EACCES.
      for (const [actions, expectedErrno] of [
        [
          [
            {
              kind: "open" as const,
              targetFd: 1,
              path: "/dev/null",
              options: { access: "read" as const, directory: true },
              cloexec: false,
              nonBlock: false,
            },
          ],
          54, // ENOTDIR
        ],
        [
          [
            {
              kind: "open" as const,
              targetFd: 1,
              path: "/dev/null",
              options: { access: "write" as const, create: true, exclusive: true },
              cloexec: false,
              nonBlock: false,
            },
          ],
          20, // EEXIST
        ],
        [
          [
            {
              kind: "open" as const,
              targetFd: 1,
              path: "/dev/null",
              options: { access: "write" as const },
              cloexec: false,
              nonBlock: false,
            },
            { kind: "fchdir" as const, fd: 1 },
          ],
          54, // ENOTDIR
        ],
        [
          [
            {
              kind: "open" as const,
              targetFd: 5,
              path: "/etc/machine-id",
              options: { access: "write" as const },
              cloexec: false,
              nonBlock: false,
            },
          ],
          2, // EACCES
        ],
      ] as const) {
        const errRes = await h.submitSpawn({
          executable: "/bin/child",
          argv: ["child"],
          env: {},
          cwd: "/",
          job: 20,
          fds: [],
          exactDescriptors: true,
          bindings: [
            {
              fd: 3,
              reference: 0,
              rightsBase: RIGHTS_ALL,
              rightsInheriting: RIGHTS_ALL,
              preopen: "/",
            },
          ],
          resources: [{ kind: "vfs", resource: "directory", kernelFd: rootKfd }],
          stageActions: actions,
          launchData: false,
        });
        expect(errRes).toBe(-expectedErrno);
      }

      // 3. /dev/stdout reopens a non-VFS pipe descriptor (surviving after close(1));
      //    closing fd 1 before opening /dev/stdout returns ENOENT.
      const pipe = new PipeController({
        capacity: 4096,
        registry: h.pipeRegistry,
        relay: "manual",
      });
      const pipeRead = pipe.retain(h.rootTransport.pid, "read");
      const pipeWrite = pipe.retain(h.rootTransport.pid, "write");
      h.registerPipe(pipe, pipeWrite);
      const wh = pipeWrite.handle();

      const stdoutPipeSpawn = (stageActions: OwnerSpawnRequest["stageActions"]) =>
        exactRootSpawnRequest(rootKfd, {
          bindings: [
            { fd: 1, reference: 0, rightsBase: RIGHTS_ALL, rightsInheriting: 0n },
            {
              fd: 3,
              reference: 1,
              rightsBase: RIGHTS_ALL,
              rightsInheriting: RIGHTS_ALL,
              preopen: "/",
            },
          ],
          resources: [
            {
              kind: "pipe",
              pipeId: wh.id,
              mode: "write",
              slot: wh.slot,
              incarnation: wh.incarnation,
            },
            { kind: "vfs", resource: "directory", kernelFd: rootKfd },
          ],
          stageActions,
        });

      const pid2 = await h.submitSpawn(
        stdoutPipeSpawn([
          {
            kind: "open",
            targetFd: 6,
            path: "/dev/stdout",
            options: { access: "write" },
            cloexec: false,
            nonBlock: false,
          },
          { kind: "close", fd: 1 },
        ]),
      );
      expect(pid2).toBeGreaterThan(0);
      const p2 = h.payloads.at(-1)!;
      expect(p2.transport.bindings.map((b) => b.fd)).toEqual([3, 6]);
      const b6 = p2.transport.bindings.find((b) => b.fd === 6)!;
      expect((p2.transport.resources as CommittedResource[])[b6.reference]!.kind).toBe("pipe");

      // Closing fd 1 first makes /dev/stdout return ENOENT (44).
      const missingStdout = await h.submitSpawn(
        stdoutPipeSpawn([
          { kind: "close", fd: 1 },
          {
            kind: "open",
            targetFd: 6,
            path: "/dev/stdout",
            options: { access: "write" },
            cloexec: false,
            nonBlock: false,
          },
        ]),
      );
      expect(missingStdout).toBe(-44);

      // As `echo x > /dev/stdout` on Linux: O_CREAT | O_TRUNC on a pipe's name opens the pipe, and
      // O_EXCL finds the name. A name for a virtual descriptor (`/dev/null`) answers the same.
      const stdoutOpen = (options: OpenOptions) =>
        stdoutPipeSpawn([
          {
            kind: "open",
            targetFd: 6,
            path: "/dev/stdout",
            options,
            cloexec: false,
            nonBlock: false,
          },
        ]);
      const createdStdout = await h.submitSpawn(
        stdoutOpen({ access: "write", create: true, truncate: true }),
      );
      expect(createdStdout).toBeGreaterThan(0);
      const created = h.payloads.at(-1)!;
      const createdBinding = created.transport.bindings.find((b) => b.fd === 6)!;
      const createdResources = created.transport.resources as CommittedResource[];
      expect(createdResources[createdBinding.reference]!.kind).toBe("pipe");
      expect(
        await h.submitSpawn(stdoutOpen({ access: "write", create: true, exclusive: true })),
      ).toBe(-EEXIST);
      const nullAlias = (options: OpenOptions) =>
        stdoutPipeSpawn([
          {
            kind: "open",
            targetFd: 7,
            path: "/dev/null",
            options: { access: "write" },
            cloexec: false,
            nonBlock: false,
          },
          {
            kind: "open",
            targetFd: 8,
            path: "/dev/fd/7",
            options,
            cloexec: false,
            nonBlock: false,
          },
        ]);
      expect(
        await h.submitSpawn(nullAlias({ access: "write", create: true, truncate: true })),
      ).toBeGreaterThan(0);
      expect(
        await h.submitSpawn(nullAlias({ access: "write", create: true, exclusive: true })),
      ).toBe(-EEXIST);
      pipeWrite.close();
      pipeRead.close();

      // 4. /dev/fd/N/subfile traverses through a staged VFS directory descriptor.
      await h.parentVfs.mkdir("/dir", 0o755);
      const seed = await h.parentVfs.open("/dir/sub.txt", { access: "readwrite", create: true });
      await h.parentVfs.writev(seed, [enc.encode("via-devfd")]);
      await h.parentVfs.closeFd(seed);
      const dirKfd = await h.parentVfs.open("/dir", { access: "read", directory: true });

      const pid3 = await h.submitSpawn({
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: [
          {
            fd: 3,
            reference: 0,
            rightsBase: RIGHTS_ALL,
            rightsInheriting: RIGHTS_ALL,
            preopen: "/",
          },
          {
            fd: 5,
            reference: 1,
            rightsBase: RIGHTS_ALL,
            rightsInheriting: RIGHTS_ALL,
          },
        ],
        resources: [
          { kind: "vfs", resource: "directory", kernelFd: rootKfd },
          { kind: "vfs", resource: "directory", kernelFd: dirKfd },
        ],
        stageActions: [
          {
            kind: "open",
            targetFd: 7,
            path: "/dev/fd/5/sub.txt",
            options: { access: "read" },
            cloexec: false,
            nonBlock: false,
          },
        ],
        launchData: false,
      });
      expect(pid3).toBeGreaterThan(0);
      const p3 = h.payloads.at(-1)!;
      expect(p3.transport.bindings.map((b) => b.fd)).toEqual([3, 5, 7]);
      const b7 = p3.transport.bindings.find((b) => b.fd === 7)!;
      expect((p3.transport.resources as CommittedResource[])[b7.reference]).toMatchObject({
        kind: "vfs-staged",
        resource: "file",
      });

      // 5. Symlink to /dev/null resolves to the virtual null device, and a physical /etc/machine-id
      //    overrides the virtual /etc/machine-id.
      await h.parentVfs.symlink("/dev/null", "/link-null");
      await h.parentVfs.mkdir("/etc", 0o755);
      const realMid = await h.parentVfs.open("/etc/machine-id", {
        access: "readwrite",
        create: true,
      });
      await h.parentVfs.writev(realMid, [enc.encode("physical-override\n")]);
      await h.parentVfs.closeFd(realMid);
      const pid4 = await h.submitSpawn({
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: [
          {
            fd: 3,
            reference: 0,
            rightsBase: RIGHTS_ALL,
            rightsInheriting: RIGHTS_ALL,
            preopen: "/",
          },
        ],
        resources: [{ kind: "vfs", resource: "directory", kernelFd: rootKfd }],
        stageActions: [
          {
            kind: "open",
            targetFd: 1,
            path: "/link-null",
            options: { access: "write" },
            cloexec: false,
            nonBlock: false,
          },
          {
            kind: "open",
            targetFd: 5,
            path: "/etc/machine-id",
            options: { access: "read" },
            cloexec: false,
            nonBlock: false,
          },
        ],
        launchData: false,
      });
      expect(pid4).toBeGreaterThan(0);
      const p4 = h.payloads.at(-1)!;
      const res4 = p4.transport.resources as CommittedResource[];
      const b4Null = p4.transport.bindings.find((b) => b.fd === 1)!;
      const b4Mid = p4.transport.bindings.find((b) => b.fd === 5)!;
      expect(res4[b4Null.reference]).toEqual({ kind: "null-device-staged", fdflags: 0 });
      expect(res4[b4Mid.reference]).toMatchObject({
        kind: "vfs-staged",
        resource: "file",
      });
    } finally {
      await h.dispose();
    }
  });

  test("N2-4: staged opens serve the synthetic /etc files on a root without a machine ID, and /dev/fd/N opens an inherited one again", async () => {
    const hosts = "127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n";
    const resolvConf = "nameserver 127.0.0.1\noptions timeout:5 attempts:2\n";
    const h = await createExactOwnerHarness({});
    try {
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });
      const spawn = (stageActions: OwnerSpawnRequest["stageActions"]) =>
        h.submitSpawn({
          executable: "/bin/child",
          argv: ["child"],
          env: {},
          cwd: "/",
          job: 20,
          fds: [],
          exactDescriptors: true,
          bindings: [
            {
              fd: 3,
              reference: 0,
              rightsBase: RIGHTS_ALL,
              rightsInheriting: RIGHTS_ALL,
              preopen: "/",
            },
            { fd: 4, reference: 1, rightsBase: RIGHT_FD_READ, rightsInheriting: 0n },
          ],
          resources: [
            { kind: "vfs", resource: "directory", kernelFd: rootKfd },
            { kind: "synthetic-file", file: "hosts", fdflags: 0 },
          ],
          stageActions,
          launchData: false,
        });
      const open = (
        targetFd: number,
        path: string,
        access: "read" | "write" = "read",
        truncate = false,
      ) => ({
        kind: "open" as const,
        targetFd,
        path,
        options: { access, ...(truncate ? { truncate } : {}) },
        cloexec: false,
        nonBlock: false,
      });

      const pid = await spawn([open(5, "/etc/resolv.conf"), open(6, "/dev/fd/4")]);
      expect(pid).toBeGreaterThan(0);
      const payload = h.payloads.at(-1)!;
      expect(payload.transport.bindings.map((b) => b.fd)).toEqual([3, 4, 5, 6]);
      const resources = payload.transport.resources as CommittedResource[];
      const at = (fd: number) =>
        resources[payload.transport.bindings.find((b) => b.fd === fd)!.reference];
      expect(at(4)).toEqual({ kind: "synthetic-file", file: "hosts", text: hosts, fdflags: 0 });
      expect(at(5)).toEqual({
        kind: "synthetic-file-staged",
        file: "resolv.conf",
        text: resolvConf,
        fdflags: 0,
      });
      // A new open description of the same file, not the inherited one.
      expect(at(6)).toEqual({
        kind: "synthetic-file-staged",
        file: "hosts",
        text: hosts,
        fdflags: 0,
      });
      expect(payload.transport.bindings.find((b) => b.fd === 5)!.rightsBase & RIGHT_FD_WRITE).toBe(
        0n,
      );

      // dup2 of a reopened inherited file shares its description; a second reopen does not.
      expect(
        await spawn([
          open(6, "/dev/fd/4"),
          { kind: "dup2", oldFd: 6, newFd: 7 },
          open(8, "/dev/fd/4"),
        ]),
      ).toBeGreaterThan(0);
      const shared = h.payloads.at(-1)!;
      const refOf = (fd: number) => shared.transport.bindings.find((b) => b.fd === fd)!.reference;
      expect(refOf(7)).toBe(refOf(6));
      expect(refOf(8)).not.toBe(refOf(6));
      expect(refOf(6)).not.toBe(refOf(4));
      expect(shared.transport.resources[refOf(8)]).toEqual({
        kind: "synthetic-file-staged",
        file: "hosts",
        text: hosts,
        fdflags: 0,
      });

      expect(await spawn([open(5, "/etc/resolv.conf", "write")])).toBe(-EACCES);
      expect(await spawn([open(6, "/dev/fd/4", "write")])).toBe(-EACCES);
      expect(await spawn([open(6, "/dev/fd/4", "read", true)])).toBe(-EACCES);
      // A reopened inherited file stays read-only through its own alias.
      expect(await spawn([open(6, "/dev/fd/4"), open(7, "/dev/fd/6", "read", true)])).toBe(-EACCES);
      // Without a machine ID the root serves no /etc/machine-id, and nothing else in /etc.
      expect(await spawn([open(5, "/etc/machine-id")])).toBe(-44);
      expect(await spawn([open(5, "/etc/passwd")])).toBe(-44);
      // An inherited synthetic file must name an entry this root serves.
      const inherit = (file: "hosts" | "machine-id") =>
        h.submitSpawn({
          executable: "/bin/child",
          argv: ["child"],
          env: {},
          cwd: "/",
          job: 20,
          fds: [],
          exactDescriptors: true,
          bindings: [{ fd: 4, reference: 0, rightsBase: RIGHT_FD_READ, rightsInheriting: 0n }],
          resources: [{ kind: "synthetic-file", file, fdflags: 0 }],
          launchData: false,
        });
      expect(await inherit("hosts")).toBeGreaterThan(0);
      expect(h.payloads.at(-1)!.transport.resources[0]).toEqual({
        kind: "synthetic-file",
        file: "hosts",
        text: hosts,
        fdflags: 0,
      });
      expect(await inherit("machine-id")).toBe(-28);
    } finally {
      await h.dispose();
    }
  });

  test("a staged O_RDONLY | O_TRUNC open empties the file once the caller may write it", async () => {
    // As Linux's build_open_flags, O_TRUNC asks for write permission and do_open truncates
    // whatever the access mode; path_open does the same.
    const user: CallerContext = { contextKey: 100, uid: 1000, gid: 1000, umask: 0o022 };
    const h = await createExactOwnerHarness({ caller: user });
    try {
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });
      const fileKfd = await h.parentVfs.open("/file", { access: "readwrite", create: true });
      const hello = new TextEncoder().encode("hello");
      const refill = () => h.parentVfs.writev(fileKfd, [hello], 0n);
      const size = async (path: string) => (await h.parentVfs.stat(path)).size;
      const spawnOpen = (path: string) =>
        h.submitSpawn(
          exactRootSpawnRequest(rootKfd, {
            bindings: [
              {
                fd: 3,
                reference: 0,
                rightsBase: RIGHTS_ALL,
                rightsInheriting: RIGHTS_ALL,
                preopen: "/",
              },
              { fd: 4, reference: 1, rightsBase: RIGHTS_ALL, rightsInheriting: 0n },
            ],
            resources: [
              { kind: "vfs", resource: "directory", kernelFd: rootKfd },
              { kind: "vfs", resource: "file", kernelFd: fileKfd },
            ],
            stageActions: [
              {
                kind: "open",
                targetFd: 5,
                path,
                options: { access: "read", truncate: true },
                cloexec: false,
                nonBlock: false,
              },
            ],
          }),
        );
      for (const path of ["/file", "/dev/fd/4", "/proc/self/fd/4"]) {
        await refill();
        expect(await size("/file")).toBe(5n);
        expect([path, (await spawnOpen(path)) > 0]).toEqual([path, true]);
        expect([path, await size("/file")]).toEqual([path, 0n]);
      }
      // Without write permission the open fails and the file keeps its bytes.
      await refill();
      await h.parentVfs.chmod("/file", 0o444);
      expect(await spawnOpen("/file")).toBe(-EACCES);
      expect(await spawnOpen("/dev/fd/4")).toBe(-EACCES);
      expect(await size("/file")).toBe(5n);
    } finally {
      await h.dispose();
    }
  });

  test("staged opens of final links and descriptor names answer as Linux's open does", async () => {
    // A spawn open action is a plain open() in the child on Linux, so it answers as path_open
    // does; wasi-fifo-paths.test.ts holds path_open to the same native lines.
    const h = await createExactOwnerHarness({});
    try {
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });
      await h.parentVfs.mkdir("/dir", 0o755);
      const fileKfd = await h.parentVfs.open("/file", { access: "readwrite", create: true });
      await h.parentVfs.writev(fileKfd, [new TextEncoder().encode("hello")]);
      await h.parentVfs.symlink("dir", "/dirlink");
      await h.parentVfs.symlink("file", "/filelink");
      await h.parentVfs.symlink("missing", "/dangling");
      const options: Record<MatrixSet, OpenOptions> = {
        [MatrixSet.RDONLY]: { access: "read" },
        [MatrixSet.DIRECTORY]: { access: "read", directory: true },
        [MatrixSet.WRONLY]: { access: "write" },
        [MatrixSet.WR_CREAT]: { access: "write", create: true },
        [MatrixSet.WR_CREAT_EXCL]: { access: "write", create: true, exclusive: true },
        [MatrixSet.WR_TRUNC]: { access: "write", truncate: true },
        [MatrixSet.RDONLY_TRUNC]: { access: "read", truncate: true },
        [MatrixSet.CREAT_DIRECTORY]: { access: "read", create: true, directory: true },
      };
      // An O_CREAT through `dangling` makes `/missing`; each row starts without it.
      const removeMissing = async () => {
        const made = await h.parentVfs.stat("/missing", false).then(
          () => true,
          () => false,
        );
        if (made) await h.parentVfs.unlink("/missing");
      };
      const spawnOpen = (path: string, options: OpenOptions) =>
        h.submitSpawn(
          exactRootSpawnRequest(rootKfd, {
            bindings: [
              {
                fd: 3,
                reference: 0,
                rightsBase: RIGHTS_ALL,
                rightsInheriting: RIGHTS_ALL,
                preopen: "/",
              },
              { fd: 4, reference: 1, rightsBase: RIGHTS_ALL, rightsInheriting: 0n },
            ],
            resources: [
              { kind: "vfs", resource: "directory", kernelFd: rootKfd },
              { kind: "vfs", resource: "file", kernelFd: fileKfd },
            ],
            stageActions: [
              { kind: "open", targetFd: 5, path, options, cloexec: false, nonBlock: false },
            ],
          }),
        );
      const lines: string[] = [];
      for (const row of matrixRows()) {
        const result = await spawnOpen(row.path, { ...options[row.set], noFollow: !row.follow });
        const outcome = result > 0 ? "ok" : (wasiErrnoName(-result) ?? String(result));
        lines.push(matrixLine(row, outcome));
        await removeMissing();
      }
      expect(lines).toEqual(matrixExpected());
    } finally {
      await h.dispose();
    }
  });
});

function createKernelBackedRegistry(engine: VfsEngine, processTable: KernelProcessTable) {
  return createEngineExecutableRegistry(engine, processTable, DEFAULT_EXEC_CALLER);
}

async function writeExecutableFile(
  engine: VfsEngine,
  path: string | Uint8Array,
  content: string,
): Promise<void> {
  const file = await engine.openPath(
    encodeBytePath(path),
    { access: "readwrite", create: true, truncate: true, mode: 0o755 },
    ROOT_CALLER,
  );
  try {
    await file.write(enc.encode(content));
  } finally {
    await file.close();
  }
}

const fdstatImportBody = [0x02, 0x16].concat(
  Array.from(enc.encode("wasi_snapshot_preview1")),
  [0x0d],
  Array.from(enc.encode("fd_fdstat_get")),
  [0x00, 0x00, 0x16],
  Array.from(enc.encode("wasi_snapshot_preview1")),
  [0x13],
  Array.from(enc.encode("fd_fdstat_set_flags")),
  [0x00, 0x00],
);
const fdstatProbeModule = new WebAssembly.Module(
  new Uint8Array(
    [
      0x00,
      0x61,
      0x73,
      0x6d,
      0x01,
      0x00,
      0x00,
      0x00,
      0x01,
      0x07,
      0x01,
      0x60,
      0x02,
      0x7f,
      0x7f,
      0x01,
      0x7f,
      0x02,
      fdstatImportBody.length,
    ].concat(fdstatImportBody),
  ),
);

function wasiFdstatOps(wasi: Wasi): {
  readonly fd_fdstat_get: (fd: number, ptr: number) => number;
  readonly fd_fdstat_set_flags: (fd: number, flags: number) => number;
} {
  return wasi.imports(fdstatProbeModule).wasi_snapshot_preview1 as {
    readonly fd_fdstat_get: (fd: number, ptr: number) => number;
    readonly fd_fdstat_set_flags: (fd: number, flags: number) => number;
  };
}

function createEmptyChildWasi(): {
  readonly wasi: Wasi;
  readonly memory: WebAssembly.Memory;
  readonly descriptors: DescriptorTable;
} {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const wasi = new Wasi({
    fs: {} as never,
    args: [],
    env: {},
    preopens: {},
    stdio: [null, null, null],
    stdout: () => {},
    stderr: () => {},
    sleep: () => {},
  });
  wasi.bindMemory(memory);
  return { wasi, memory, descriptors: wasi.descriptors };
}

function readWasiFdstat(
  wasi: Wasi,
  memory: WebAssembly.Memory,
  fd: number,
): {
  readonly errno: number;
  readonly fdflags: number;
  readonly base: bigint;
  readonly inherit: bigint;
} {
  const ptr = 256;
  const errno = wasiFdstatOps(wasi).fd_fdstat_get(fd, ptr);
  const view = new DataView(memory.buffer);
  return {
    errno,
    fdflags: view.getUint16(ptr + 2, true),
    base: view.getBigUint64(ptr + 8, true),
    inherit: view.getBigUint64(ptr + 16, true),
  };
}

describe("S1c Round 3 review coverage (retained-cwd admission, alias rights, raw-byte/explicit cwd, null OFD sharing, symlinked /etc)", () => {
  test("R3-P1 #1a: relative spawn, relative PATH, relative shebang, and exact exec resolve against retained kernel cwd across post-stage directory rename", async () => {
    let onCloned: (() => Promise<void>) | undefined;
    const h = await createExactOwnerHarness({
      barrier: async (step) => {
        if (step === "cloned" && onCloned) await onCloned();
      },
    });
    try {
      const modOrig = new WebAssembly.Module(Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]));
      const modRepl = new WebAssembly.Module(Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]));
      await h.parentVfs.mkdir("/bin", 0o755);
      await writeExecutableFile(h.engine, "/bin/prog-orig", "orig");
      await writeExecutableFile(h.engine, "/bin/prog-repl", "repl");
      await writeExecutableFile(h.engine, "/bin/rel-script", "#!./interp\n");

      await h.parentVfs.mkdir("/dir", 0o755);
      await h.parentVfs.mkdir("/dir/sub", 0o755);
      await writeExecutableFile(h.engine, "/dir/prog", "#!/bin/prog-orig\n");
      await h.parentVfs.symlink("/bin/prog-orig", "/dir/sub/tool");
      await h.parentVfs.symlink("/bin/prog-orig", "/dir/interp");
      await h.parentVfs.chdir("/dir");

      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });
      const reg = createKernelBackedRegistry(h.engine, h.processTable);
      const registry = reg.registry;
      await reg.register("/bin/prog-orig", { module: modOrig, adapter: "orig" });
      await reg.register("/bin/prog-repl", { module: modRepl, adapter: "repl" });

      // Stage exact spawn while cwd is /dir; at post-stage "cloned" barrier rename /dir -> /dir-moved
      // and populate a replacement /dir pointing at /bin/prog-repl.
      let renamed = false;
      onCloned = async () => {
        if (renamed) return;
        renamed = true;
        await h.parentVfs.rename("/dir", "/dir-moved");
        await h.parentVfs.mkdir("/dir", 0o755);
        await h.parentVfs.mkdir("/dir/sub", 0o755);
        await writeExecutableFile(h.engine, "/dir/prog", "#!/bin/prog-repl\n");
        await h.parentVfs.symlink("/bin/prog-repl", "/dir/sub/tool");
        await h.parentVfs.symlink("/bin/prog-repl", "/dir/interp");
      };

      const childPid = await h.submitSpawn(
        exactRootSpawnRequest(rootKfd, { executable: "./prog", argv: ["./prog"] }),
      );
      expect(childPid).toBeGreaterThan(0);
      expect(renamed).toBe(true);
      const payload = h.payloads.at(-1)!;
      // The snapshot string still says "/dir", while cwdContext pins the child's retained /dir-moved inode.
      expect(payload.request.cwd).toBe("/dir");
      expect(payload.request.cwdContext).toEqual({ context: payload.contextKey });

      // 1. Direct relative executable resolves from /dir-moved ("orig"), NEVER replacement /dir ("repl").
      const direct = await registry.resolve(
        "./prog",
        payload.request.cwd,
        () => {},
        ["./prog"],
        undefined,
        undefined,
        payload.request.cwdContext,
      );
      expect(direct.kind === "module" && direct.adapter).toBe("orig");

      // 2. Relative PATH entry resolves from /dir-moved ("orig").
      const viaPath = await registry.resolve(
        "tool",
        payload.request.cwd,
        () => {},
        ["tool"],
        undefined,
        "sub",
        payload.request.cwdContext,
      );
      expect(viaPath.kind === "module" && viaPath.adapter).toBe("orig");

      // 3. Relative #! interpreter resolves from /dir-moved ("orig").
      const viaShebang = await registry.resolve(
        "/bin/rel-script",
        payload.request.cwd,
        () => {},
        ["/bin/rel-script"],
        undefined,
        undefined,
        payload.request.cwdContext,
      );
      expect(viaShebang.kind === "module" && viaShebang.adapter).toBe("orig");

      // 4. Exact exec retains directory identity across rename between staging and admission.
      await h.parentVfs.mkdir("/exec-dir", 0o755);
      await writeExecutableFile(h.engine, "/exec-dir/prog", "#!/bin/prog-orig\n");
      await h.parentVfs.chdir("/exec-dir");
      const sab = makeLaneSab(h.supervisor.ownerEpoch);
      const ch = new MessageChannel();
      h.ports.push(ch.port1, ch.port2);
      const attached = (await h.spawns.handle(
        {
          id: 0,
          type: "attachSpawnedLane",
          laneId: 71,
          sab,
          doorbellPort: ch.port1,
          context: 311,
          mode: "create",
          sourceContext: 100,
          parentCaller: { contextKey: 100, uid: 0, gid: 0, umask: 0o022 },
          generation: 1,
        },
        0,
      )) as { readonly stagedCwd: string | null } | undefined;
      expect(attached).toEqual({ stagedCwd: "/exec-dir" });
      const execStaging = new ExecStaging(
        {
          stageSuccessor: async () => ({
            identity: { contextKey: 311, laneId: 71 } as never,
            kernelFds: [],
            stagedCwd: attached?.stagedCwd,
            publish: () => {},
            rollback: async () => {},
          }),
        } as never,
        { retainSuccessor: () => undefined } as never,
        { discard: () => ({ discard: () => {} }) as never },
      );
      const source = {
        ...createWorkerProcessTransport({ pid: 10, job: 20, cwd: "/" }),
        data: { filesystem: { contextKey: 100, laneId: 10 } },
      };
      const target = {
        ...createWorkerProcessTransport({ pid: 10, job: 20, cwd: "/" }),
        exactDescriptors: true,
      };
      const stagedExec = await execStaging.stage(target, source, [], () => true);
      expect(stagedExec.cwdContext).toEqual({ context: 311 });

      // Rename /exec-dir -> /exec-dir-moved and create replacement /exec-dir after exec staging.
      await h.parentVfs.rename("/exec-dir", "/exec-dir-moved");
      await h.parentVfs.mkdir("/exec-dir", 0o755);
      await writeExecutableFile(h.engine, "/exec-dir/prog", "#!/bin/prog-repl\n");

      const execResolved = await registry.resolve(
        "./prog",
        stagedExec.stagedCwd ?? "/",
        () => {},
        ["./prog"],
        undefined,
        undefined,
        stagedExec.cwdContext,
      );
      expect(execResolved.kind === "module" && execResolved.adapter).toBe("orig");

      // 5. Guest JSON cannot spoof host-only cwdContext.
      const abiHarness = makeAbiHarness();
      const spawnImport = abiHarness.abi.imports.spawn as (ptr: number, len: number) => number;
      expect(
        spawnImport(
          ...abiHarness.writeJson({
            executable: "./prog",
            argv: ["./prog"],
            env: {},
            cwd: "/",
            job: 0,
            fds: [],
            cwdContext: { context: 1 },
          }),
        ),
      ).toBe(-ProcessErrno.INVAL);
    } finally {
      await h.dispose();
    }
  });

  test("R3-P1 #1b: short relative executable and relative symlink succeed inside a stable cwd longer than VFS PATH_MAX (4096)", async () => {
    const h = await createExactOwnerHarness();
    try {
      const mod = new WebAssembly.Module(Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]));
      await h.parentVfs.mkdir("/bin", 0o755);
      await writeExecutableFile(h.engine, "/bin/long-target", "ok");

      const seg = "p".repeat(200);
      for (let i = 0; i < 23; i++) {
        await h.parentVfs.mkdir(seg, 0o755);
        await h.parentVfs.chdir(seg);
      }
      const deepCwd = await h.processTable.reconstructCwd(100);
      expect(deepCwd).not.toBeNull();
      expect(deepCwd!.length).toBeGreaterThan(4096);
      expect(deepCwd!.length).toBeLessThan(65_535);

      const progFd = await h.parentVfs.open("prog", {
        access: "readwrite",
        create: true,
        mode: 0o755,
      });
      await h.parentVfs.writev(progFd, [enc.encode("#!/bin/long-target\n")]);
      await h.parentVfs.closeFd(progFd);
      await h.parentVfs.symlink("./prog", "link-prog");

      // Proves pathname concatenation exceeds PATH_MAX and fails.
      await expect(h.engine.probeExecutable(`${deepCwd}/prog`)).rejects.toMatchObject({
        errno: 36, // ENAMETOOLONG
      });

      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });
      const childPid = await h.submitSpawn(
        exactRootSpawnRequest(rootKfd, { executable: "./prog", argv: ["./prog"] }),
      );
      expect(childPid).toBeGreaterThan(0);
      const payload = h.payloads.at(-1)!;
      const reg = createKernelBackedRegistry(h.engine, h.processTable);
      const registry = reg.registry;
      await reg.register("/bin/long-target", { module: mod, adapter: "long-ok" });

      const direct = await registry.resolve(
        "./prog",
        payload.request.cwd,
        () => {},
        ["./prog"],
        undefined,
        undefined,
        payload.request.cwdContext,
      );
      expect(direct.kind === "module" && direct.adapter).toBe("long-ok");

      const viaSymlink = await registry.resolve(
        "./link-prog",
        payload.request.cwd,
        () => {},
        ["./link-prog"],
        undefined,
        undefined,
        payload.request.cwdContext,
      );
      expect(viaSymlink.kind === "module" && viaSymlink.adapter).toBe("long-ok");

      const viaPath = await registry.resolve(
        "prog",
        payload.request.cwd,
        () => {},
        ["prog"],
        undefined,
        ".",
        payload.request.cwdContext,
      );
      expect(viaPath.kind === "module" && viaPath.adapter).toBe("long-ok");
    } finally {
      await h.dispose();
    }
  });

  test("R3-P1 #2: staged descriptor-alias opens preserve exact WASI rights caps in fd_fdstat_get and refuse unauthorized reopen of write-only /dev/null and pipes", async () => {
    const h = await createExactOwnerHarness();
    try {
      await h.parentVfs.mkdir("/attenuated", 0o755);
      const fSeed = await h.parentVfs.open("/attenuated/data.txt", {
        access: "readwrite",
        create: true,
        mode: 0o644,
      });
      await h.parentVfs.writev(fSeed, [enc.encode("abc")]);
      await h.parentVfs.closeFd(fSeed);

      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });
      const dirKfd = await h.parentVfs.open("/attenuated", { access: "read", directory: true });
      const fileKfd = await h.parentVfs.open("/attenuated/data.txt", { access: "read" });

      const dirAttenuatedBase = RIGHT_PATH_OPEN | RIGHT_FD_READDIR | RIGHT_FD_FILESTAT_GET;
      const dirAttenuatedInherit = RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET;
      const fileAttenuatedBase = RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET;

      const pipe = new PipeController({
        capacity: 4096,
        registry: h.pipeRegistry,
        relay: "manual",
      });
      const pipeRead = pipe.retain(h.rootTransport.pid, "read");
      const pipeWrite = pipe.retain(h.rootTransport.pid, "write");
      h.registerPipe(pipe, pipeWrite);
      const wh = pipeWrite.handle();
      const pipeAttenuatedBase = RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_GET;

      // 1. Reopen attenuated directory via /dev/fd/4 and /proc/self/fd/4, attenuated regular file
      //    via /dev/fd/6, and attenuated pipe via /dev/stdout.
      const childPid = await h.submitSpawn({
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: [
          { fd: 1, reference: 3, rightsBase: pipeAttenuatedBase, rightsInheriting: 0n },
          {
            fd: 3,
            reference: 0,
            rightsBase: RIGHTS_ALL | RIGHTS_SET_MODE,
            rightsInheriting: RIGHTS_ALL | RIGHTS_SET_MODE,
            preopen: "/",
          },
          {
            fd: 4,
            reference: 1,
            rightsBase: dirAttenuatedBase,
            rightsInheriting: dirAttenuatedInherit,
          },
          {
            fd: 6,
            reference: 2,
            rightsBase: fileAttenuatedBase,
            rightsInheriting: 0n,
          },
        ],
        resources: [
          { kind: "vfs", resource: "directory", kernelFd: rootKfd },
          { kind: "vfs", resource: "directory", kernelFd: dirKfd },
          { kind: "vfs", resource: "file", kernelFd: fileKfd },
          {
            kind: "pipe",
            pipeId: wh.id,
            mode: "write",
            slot: wh.slot,
            incarnation: wh.incarnation,
          },
        ],
        stageActions: [
          {
            kind: "open",
            targetFd: 5,
            path: "/dev/fd/4",
            options: { access: "read" },
            cloexec: false,
            nonBlock: false,
          },
          {
            kind: "open",
            targetFd: 7,
            path: "/proc/self/fd/4",
            options: { access: "read" },
            cloexec: false,
            nonBlock: false,
          },
          {
            kind: "open",
            targetFd: 8,
            path: "/dev/fd/6",
            options: { access: "read" },
            cloexec: false,
            nonBlock: false,
          },
          {
            kind: "open",
            targetFd: 9,
            path: "/dev/stdout",
            options: { access: "write" },
            cloexec: false,
            nonBlock: false,
          },
        ],
        launchData: false,
      });
      expect(childPid).toBeGreaterThan(0);
      const payload = h.payloads.at(-1)!;
      const byFd = new Map(payload.transport.bindings.map((b) => [b.fd, b]));
      expect(byFd.get(5)!.rightsBase).toBe(dirAttenuatedBase);
      expect(byFd.get(5)!.rightsInheriting).toBe(dirAttenuatedInherit);
      expect(byFd.get(7)!.rightsBase).toBe(dirAttenuatedBase);
      expect(byFd.get(7)!.rightsInheriting).toBe(dirAttenuatedInherit);
      expect((byFd.get(8)!.rightsBase & RIGHT_FD_READ) !== 0n).toBe(true);
      expect((byFd.get(8)!.rightsBase & RIGHT_FD_FILESTAT_SET_MODE) === 0n).toBe(true);
      expect(byFd.get(9)!.rightsBase).toBe(pipeAttenuatedBase);
      expect(byFd.get(9)!.rightsInheriting).toBe(0n);

      // Install child bindings into a real Wasi DescriptorTable and verify live fd_fdstat_get.
      const { wasi, memory, descriptors } = createEmptyChildWasi();
      const stubFallback: WorkerDescriptorCodec = {
        export: () => {
          throw new Error("unused");
        },
        import: (token) => {
          const obj = token as { kind?: string; resource?: string; kernelFd?: number };
          if (obj.kind === "filesystem") {
            return new OpenDescription(
              obj.resource === "directory"
                ? { kind: "directory", handle: obj.kernelFd! }
                : { kind: "file", handle: obj.kernelFd!, append: false, fdflags: 0 },
            );
          }
          return new OpenDescription(makeDummyStream("pipe"));
        },
        discard: () => {},
      };
      const joined = joinSpawnResources(
        payload.transport.resources as CommittedResource[],
        {
          entries: [
            { kind: "vfs" },
            { kind: "vfs" },
            { kind: "vfs" },
            { kind: "pipe", fdflags: new SharedArrayBuffer(4) },
          ],
        },
        (reservation) =>
          ({
            id: wh.id,
            mode: reservation.mode,
            slot: wh.slot,
            incarnation: wh.incarnation,
            fdflags: new SharedArrayBuffer(4),
            ring: new SharedArrayBuffer(64),
          }) as never,
        payload.transport.bindings,
      );
      installWorkerBindings(
        {
          ...payload.transport,
          lifetime: createDirectoryLifetime(payload.transport.directory, payload.transport.pid),
          resources: joined,
        },
        descriptors,
        createRuntimeTerminalCodec({ fallback: stubFallback }),
      );

      const stat5 = readWasiFdstat(wasi, memory, 5);
      expect(stat5.errno).toBe(0);
      expect(stat5.base).toBe(dirAttenuatedBase);
      expect(stat5.inherit).toBe(dirAttenuatedInherit);

      const stat7 = readWasiFdstat(wasi, memory, 7);
      expect(stat7.errno).toBe(0);
      expect(stat7.base).toBe(dirAttenuatedBase);
      expect(stat7.inherit).toBe(dirAttenuatedInherit);

      const stat8 = readWasiFdstat(wasi, memory, 8);
      expect(stat8.errno).toBe(0);
      expect((stat8.base & RIGHT_FD_FILESTAT_SET_MODE) === 0n).toBe(true);

      const stat9 = readWasiFdstat(wasi, memory, 9);
      expect(stat9.errno).toBe(0);
      expect(stat9.base).toBe(pipeAttenuatedBase);
      expect((stat9.base & RIGHT_FD_FDSTAT_SET_FLAGS) === 0n).toBe(true);

      // 2. Reopening an earlier write-only virtual /dev/null for O_RDONLY or O_RDWR returns -EACCES.
      for (const access of ["read", "readwrite"] as const) {
        const denied = await h.submitSpawn(
          exactRootSpawnRequest(rootKfd, {
            stageActions: [
              {
                kind: "open",
                targetFd: 1,
                path: "/dev/null",
                options: { access: "write" },
                cloexec: false,
                nonBlock: false,
              },
              {
                kind: "open",
                targetFd: 2,
                path: "/dev/fd/1",
                options: { access },
                cloexec: false,
                nonBlock: false,
              },
            ],
          }),
        );
        expect(denied).toBe(-EACCES);
      }

      // 3. Reopening the write-only virtual /dev/null with O_WRONLY succeeds and shares its OFD.
      const okNullAlias = await h.submitSpawn(
        exactRootSpawnRequest(rootKfd, {
          stageActions: [
            {
              kind: "open",
              targetFd: 1,
              path: "/dev/null",
              options: { access: "write" },
              cloexec: false,
              nonBlock: false,
            },
            {
              kind: "open",
              targetFd: 2,
              path: "/dev/fd/1",
              options: { access: "write" },
              cloexec: false,
              nonBlock: false,
            },
          ],
        }),
      );
      expect(okNullAlias).toBeGreaterThan(0);
      const pNull = h.payloads.at(-1)!;
      const nb1 = pNull.transport.bindings.find((b) => b.fd === 1)!;
      const nb2 = pNull.transport.bindings.find((b) => b.fd === 2)!;
      expect(nb1.reference).toBe(nb2.reference);
      expect((nb2.rightsBase & RIGHT_FD_READ) === 0n).toBe(true);
      expect((nb2.rightsBase & RIGHT_FD_WRITE) !== 0n).toBe(true);

      // 4. Reopening the write-only pipe with O_RDONLY returns -EACCES.
      const pipeDenied = await h.submitSpawn({
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: [
          { fd: 1, reference: 1, rightsBase: pipeAttenuatedBase, rightsInheriting: 0n },
          {
            fd: 3,
            reference: 0,
            rightsBase: RIGHTS_ALL,
            rightsInheriting: RIGHTS_ALL,
            preopen: "/",
          },
        ],
        resources: [
          { kind: "vfs", resource: "directory", kernelFd: rootKfd },
          {
            kind: "pipe",
            pipeId: wh.id,
            mode: "write",
            slot: wh.slot,
            incarnation: wh.incarnation,
          },
        ],
        stageActions: [
          {
            kind: "open",
            targetFd: 6,
            path: "/dev/stdout",
            options: { access: "read" },
            cloexec: false,
            nonBlock: false,
          },
        ],
        launchData: false,
      });
      expect(pipeDenied).toBe(-EACCES);

      pipeWrite.close();
      pipeRead.close();
    } finally {
      await h.dispose();
    }
  });

  test("R3-P2 #3: explicit-cwd non-exact spawn succeeds from >65 KiB parent cwd, and raw-byte non-UTF-8 cwd launches absolute and relative executables in exact spawn and exact exec", async () => {
    const h = await createExactOwnerHarness();
    try {
      const mod = new WebAssembly.Module(Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]));
      await h.parentVfs.mkdir("/bin", 0o755);
      await h.parentVfs.mkdir("/explicit", 0o755);
      await writeExecutableFile(h.engine, "/bin/abs-prog", "abs");

      // Part A: Raw-byte (non-UTF-8) cwd for both exact spawn and exact exec.
      const rawDirPath = decodePathBytes(new Uint8Array([0x2f, 0xff, 0xfe]));
      await h.parentVfs.mkdir(rawDirPath, 0o755);
      const rawProgPath = decodePathBytes(
        new Uint8Array([0x2f, 0xff, 0xfe, 0x2f, 0x72, 0x75, 0x6e]), // /\xff\xfe/run
      );
      await writeExecutableFile(h.engine, rawProgPath, "#!/bin/abs-prog\n");
      await h.processTable.chdir(100, rawDirPath);

      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });
      const spawnRaw = await h.submitSpawn(
        exactRootSpawnRequest(rootKfd, {
          executable: "/bin/abs-prog",
          argv: ["/bin/abs-prog"],
        }),
      );
      expect(spawnRaw).toBeGreaterThan(0);
      const rawPayload = h.payloads.at(-1)!;
      expect(rawPayload.cwdStaged).toBe(true);
      expect(rawPayload.request.cwd).toBe("/");
      expect(rawPayload.request.unresolvedCwd).toBe(true);
      expect(rawPayload.request.cwdContext).toEqual({ context: rawPayload.contextKey });

      const reg = createKernelBackedRegistry(h.engine, h.processTable);
      const registry = reg.registry;
      await reg.register("/bin/abs-prog", { module: mod, adapter: "abs-ok" });

      const resolvedAbs = await registry.resolve(
        "/bin/abs-prog",
        null,
        () => {},
        ["/bin/abs-prog"],
        undefined,
        undefined,
        rawPayload.request.cwdContext,
      );
      expect(resolvedAbs.kind === "module" && resolvedAbs.adapter).toBe("abs-ok");

      const resolvedRel = await registry.resolve(
        "./run",
        null,
        () => {},
        ["./run"],
        undefined,
        undefined,
        rawPayload.request.cwdContext,
      );
      expect(resolvedRel.kind === "module" && resolvedRel.adapter).toBe("abs-ok");

      // Exact exec from the raw-byte cwd must not throw TypeError and admits both absolute & relative.
      const sab = makeLaneSab(h.supervisor.ownerEpoch);
      const ch = new MessageChannel();
      h.ports.push(ch.port1, ch.port2);
      const attachedRaw = (await h.spawns.handle(
        {
          id: 0,
          type: "attachSpawnedLane",
          laneId: 75,
          sab,
          doorbellPort: ch.port1,
          context: 315,
          mode: "create",
          sourceContext: 100,
          parentCaller: { contextKey: 100, uid: 0, gid: 0, umask: 0o022 },
          generation: 1,
        },
        0,
      )) as { readonly stagedCwd: string | null } | undefined;
      expect(attachedRaw).toEqual({ stagedCwd: null });
      const execResolvedRel = await registry.resolve(
        "./run",
        null,
        () => {},
        ["./run"],
        undefined,
        undefined,
        { context: 315 },
      );
      expect(execResolvedRel.kind === "module" && execResolvedRel.adapter).toBe("abs-ok");

      // Part B: Non-exact preopen-only spawn with short explicit cwd from >65,535-byte parent cwd.
      await h.parentVfs.chdir("/");
      const segment = "q".repeat(240);
      for (let step = 0; step < 273; step++) {
        await h.parentVfs.mkdir(segment, 0o755);
        await h.parentVfs.chdir(segment);
      }
      const deepCwd = await h.processTable.reconstructCwd(100);
      expect(deepCwd!.length).toBeGreaterThan(65_535);

      const nonExactPid = await h.submitSpawn({
        executable: "/bin/abs-prog",
        argv: ["/bin/abs-prog"],
        env: {},
        cwd: "/explicit",
        job: 20,
        fds: [],
        bindings: [],
        resources: [],
        stagePreopens: [{ path: "/" }],
        launchData: false,
      });
      expect(nonExactPid).toBeGreaterThan(0);
      const nonExactPayload = h.payloads.at(-1)!;
      expect(nonExactPayload.cwdStaged).toBeUndefined();
      expect(nonExactPayload.request.cwd).toBe("/explicit");
      expect(nonExactPayload.request.unresolvedCwd).toBeUndefined();
      expect(nonExactPayload.transport.cwd).toBe("/explicit");
    } finally {
      await h.dispose();
    }
  });

  test("R3-P2 #4: dup2 of staged /dev/null shares one OpenDescription and live O_NONBLOCK flags while separate opens stay independent", async () => {
    const h = await createExactOwnerHarness();
    try {
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });
      const childPid = await h.submitSpawn(
        exactRootSpawnRequest(rootKfd, {
          stageActions: [
            {
              kind: "open",
              targetFd: 1,
              path: "/dev/null",
              options: { access: "write" },
              cloexec: false,
              nonBlock: false,
            },
            { kind: "dup2", oldFd: 1, newFd: 2 },
            {
              kind: "open",
              targetFd: 4,
              path: "/dev/null",
              options: { access: "write" },
              cloexec: false,
              nonBlock: false,
            },
          ],
        }),
      );
      expect(childPid).toBeGreaterThan(0);
      const payload = h.payloads.at(-1)!;
      const b1 = payload.transport.bindings.find((b) => b.fd === 1)!;
      const b2 = payload.transport.bindings.find((b) => b.fd === 2)!;
      const b4 = payload.transport.bindings.find((b) => b.fd === 4)!;
      expect(b1.reference).toBe(b2.reference);
      expect(b4.reference).not.toBe(b1.reference);

      const { wasi, memory, descriptors } = createEmptyChildWasi();
      const joined = joinSpawnResources(
        payload.transport.resources as CommittedResource[],
        { entries: [{ kind: "vfs" }] },
        () => {
          throw new Error("no pipes");
        },
        payload.transport.bindings,
      );
      installWorkerBindings(
        {
          ...payload.transport,
          lifetime: createDirectoryLifetime(payload.transport.directory, payload.transport.pid),
          resources: joined,
        },
        descriptors,
        createRuntimeTerminalCodec({
          fallback: {
            export: () => {
              throw new Error("unused");
            },
            import: (token) => {
              const obj = token as { kernelFd: number };
              return new OpenDescription({ kind: "directory", handle: obj.kernelFd });
            },
            discard: () => {},
          },
        }),
      );

      expect(descriptors.get(1)!.description).toBe(descriptors.get(2)!.description);
      expect(descriptors.get(4)!.description).not.toBe(descriptors.get(1)!.description);

      // Setting O_NONBLOCK on fd 1 is immediately observed through fd 2, not fd 4.
      const p1 = wasiFdstatOps(wasi);
      expect(p1.fd_fdstat_set_flags(1, FDFLAG_NONBLOCK)).toBe(0);
      expect(readWasiFdstat(wasi, memory, 1).fdflags).toBe(FDFLAG_NONBLOCK);
      expect(readWasiFdstat(wasi, memory, 2).fdflags).toBe(FDFLAG_NONBLOCK);
      expect(readWasiFdstat(wasi, memory, 4).fdflags).toBe(0);

      // Clearing O_NONBLOCK on fd 2 is immediately observed through fd 1.
      expect(p1.fd_fdstat_set_flags(2, 0)).toBe(0);
      expect(readWasiFdstat(wasi, memory, 1).fdflags).toBe(0);
      expect(readWasiFdstat(wasi, memory, 2).fdflags).toBe(0);
    } finally {
      await h.dispose();
    }
  });

  test("R3-P2 #5: staged virtual /etc/machine-id resolves when /etc is a symlink and enforces target search permissions and physical override", async () => {
    const machineId = "fedcba9876543210fedcba9876543210";
    const h = await createExactOwnerHarness({
      machineId,
      caller: { contextKey: 100, uid: 1000, gid: 1000, umask: 0o022 },
    });
    try {
      await h.parentVfs.mkdir("/real-etc", 0o755);
      await h.parentVfs.symlink("/real-etc", "/etc");
      await h.parentVfs.symlink("/etc/machine-id", "/id-link");
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });

      const spawnOpen = (path: string) =>
        h.submitSpawn(
          exactRootSpawnRequest(rootKfd, {
            stageActions: [
              {
                kind: "open",
                targetFd: 5,
                path,
                options: { access: "read" },
                cloexec: false,
                nonBlock: false,
              },
            ],
          }),
        );

      // 1. Direct /etc/machine-id and symlink /id-link -> /etc/machine-id both open virtual machine-id.
      for (const path of ["/etc/machine-id", "/id-link"]) {
        const pid = await spawnOpen(path);
        expect(pid).toBeGreaterThan(0);
        const p = h.payloads.at(-1)!;
        const b5 = p.transport.bindings.find((b) => b.fd === 5)!;
        expect((p.transport.resources as CommittedResource[])[b5.reference]).toEqual({
          kind: "synthetic-file-staged",
          file: "machine-id",
          text: `${machineId}\n`,
          fdflags: 0,
        });
      }

      // 2. Trailing dot/slash rejected as ENOTDIR (54).
      expect(await spawnOpen("/etc/machine-id/.")).toBe(-54);
      expect(await spawnOpen("/etc/machine-id/")).toBe(-54);

      // 3. Unsearchable /real-etc (0o000) returns EACCES (2).
      await h.engine.chmodPath("/real-etc", 0o000);
      expect(await spawnOpen("/etc/machine-id")).toBe(-EACCES);
      expect(await spawnOpen("/id-link")).toBe(-EACCES);

      // 4. Physical /real-etc/machine-id overrides virtual fallback once searchable again.
      await h.engine.chmodPath("/real-etc", 0o755);
      const realMid = await h.parentVfs.open("/real-etc/machine-id", {
        access: "readwrite",
        create: true,
      });
      await h.parentVfs.writev(realMid, [enc.encode("physical-symlink-override\n")]);
      await h.parentVfs.closeFd(realMid);
      const overridePid = await spawnOpen("/etc/machine-id");
      expect(overridePid).toBeGreaterThan(0);
      const pOverride = h.payloads.at(-1)!;
      const bOverride = pOverride.transport.bindings.find((b) => b.fd === 5)!;
      expect(
        (pOverride.transport.resources as CommittedResource[])[bOverride.reference],
      ).toMatchObject({ kind: "vfs-staged", resource: "file" });
    } finally {
      await h.dispose();
    }
  });
});

describe("S1c Round 4 & Round 5 review coverage (ordered alias export, deferred pipe reservation, attenuated socket reopen)", () => {
  const installRootPreopen = (table: DescriptorTable, rootKfd: number) => {
    table.addAt(3, new OpenDescription({ kind: "directory", handle: rootKfd }), {
      rightsBase: RIGHTS_ALL,
      rightsInheriting: RIGHTS_ALL,
      preopen: "/",
    });
  };
  const makeGuestClient = (
    rootTransport: Awaited<ReturnType<typeof createExactOwnerHarness>>["rootTransport"],
    descriptors: DescriptorTable,
  ) => {
    const codec = createWorkerPipeCodec({
      fallback: {
        export: (d) => {
          if (d.resource.kind === "directory") {
            return { kind: "filesystem", resource: "directory", kernelFd: d.resource.handle };
          }
          throw new Error(`unexpected descriptor kind ${d.resource.kind}`);
        },
        import: (token) => {
          const obj = token as { kind?: string; kernelFd?: number };
          if (obj.kind === "filesystem") {
            return new OpenDescription({ kind: "directory", handle: obj.kernelFd ?? 0 });
          }
          return new OpenDescription(makeDummyStream(obj.kind ?? "other"));
        },
        discard: () => {},
      },
    });
    const client = new WorkerProcessClient({
      transport: rootTransport,
      descriptors,
      codec,
      postMessage: () => {},
      registerRevocation: () => () => {},
    });
    return { client, codec };
  };

  test("R4-P1: guest-to-owner ordered alias open preserves inherited and FD_CLOEXEC pipes and TTYs while releasing unused TTYs and rejecting reopened legacy sockets", async () => {
    const h = await createExactOwnerHarness();
    const makeTtyTransport = (): TtyEndpointTransport => ({
      table: h.ttyTableView,
      read: () => ({ result: 0, payload: new Uint8Array(0) }),
      write: () => 0,
      ioctl: () => ({ result: 0, payload: new Uint8Array(0) }),
      close: () => {},
      wrapEndpoint: (info, _flags, fdflags) =>
        new TtyEndpoint(
          info.slot,
          info.generation,
          info.endpointId,
          info.role,
          makeTtyTransport(),
          fdflags,
        ),
    });
    const openPty = async () => {
      const mRes = await h.submitRaw(encodeOwnerTtyOpenpt(0));
      expect(mRes.result).toBe(0);
      const master = decodeTtyEndpointReply(mRes.reply);
      const unlock = await h.submitRaw(
        encodeOwnerTtyIoctl(master.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0)),
      );
      expect(unlock.result).toBe(0);
      const sRes = await h.submitRaw(encodeOwnerTtyOpenPeer(master.endpointId, 0));
      expect(sRes.result).toBe(0);
      return { master, slave: decodeTtyEndpointReply(sRes.reply) };
    };
    const exportAliasOpen = (
      client: WorkerProcessClient,
      sourceFd: number,
      path: string,
      closeAfterOpen: boolean,
    ) => {
      const actions: NonNullable<SpawnRequest["fileActions"]>[number][] = [
        {
          kind: "open",
          targetFd: 9,
          path,
          options: { access: "write" },
          cloexec: false,
          nonBlock: false,
        },
      ];
      if (closeAfterOpen) actions.push({ kind: "close", fd: sourceFd });
      return client.ownerRequest(h.rootTransport.pid, {
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        fileActions: actions,
      });
    };
    const runPipeAliasScenario = async (
      rootKfd: number,
      cloexecSource: boolean,
      sourceFd: number,
      path: string,
      closeAfterOpen: boolean,
      message: string,
    ) => {
      const pipe = new PipeController({
        capacity: 1024,
        registry: h.pipeRegistry,
      });
      const readEnd = pipe.retain(h.rootTransport.pid, "read");
      const writeEnd = pipe.retain(h.rootTransport.pid, "write");
      h.registerPipe(pipe, writeEnd);

      const parentTable = new DescriptorTable();
      installRootPreopen(parentTable, rootKfd);
      parentTable.inherit(sourceFd, {
        resource: writeEnd,
        description: new OpenDescription(writeEnd),
        rightsBase: RIGHTS_ALL,
        rightsInheriting: 0n,
      });
      if (cloexecSource) parentTable.setCloexec(sourceFd, true);
      const { client, codec } = makeGuestClient(h.rootTransport, parentTable);
      const plan = exportAliasOpen(client, sourceFd, path, closeAfterOpen);
      const childPid = await h.submitSpawn(plan.request);
      expect(childPid).toBeGreaterThan(0);

      const payload = h.payloads.at(-1)!;
      const childBindings = payload.transport.bindings.map((b) => ({ ...b }));
      expect(childBindings.some((b) => b.fd === sourceFd)).toBe(false);
      expect(childBindings.some((b) => b.fd === 9)).toBe(true);

      const joined = joinSpawnResources(
        payload.transport.resources as CommittedResource[],
        plan.attachment,
        (res, fdflags) => pipe.bind(res, new SharedArrayBuffer(4), fdflags).handle(),
        childBindings,
      );
      const childDescriptors = new DescriptorTable();
      installWorkerBindings(
        {
          ...payload.transport,
          lifetime: createDirectoryLifetime(payload.transport.directory, payload.transport.pid),
          bindings: childBindings,
          resources: joined,
        },
        childDescriptors,
        codec,
      );

      const childFd9 = childDescriptors.get(9)!;
      expect(childFd9.resource.kind).toBe("pipe");
      if (childFd9.resource.kind !== "pipe") throw new Error("expected pipe on fd 9");
      const written = childFd9.resource.write([enc.encode(message)]);
      expect(written).toBe(message.length);

      const buf = new Uint8Array(64);
      const got = readEnd.read([buf]);
      expect(dec.decode(buf.subarray(0, got))).toBe(message);

      // Closing parent's write end keeps the pipe open while child holds fd 9, then EOF on child exit.
      writeEnd.close();
      expect(readEnd.readiness().hangup).toBe(false);
      childDescriptors.dispose();
      expect(readEnd.readiness().hangup).toBe(true);
      expect(readEnd.read([buf])).toBe(0);
      readEnd.close();
    };
    const runTtyAliasScenario = async (
      rootKfd: number,
      cloexecSource: boolean,
      sourceFd: number,
      openPath: string,
      closeAfterOpen: boolean,
      expectKept: boolean,
    ) => {
      const pty = await openPty();
      const slaveEndpoint = new TtyEndpoint(
        pty.slave.slot,
        pty.slave.generation,
        pty.slave.endpointId,
        "slave",
        makeTtyTransport(),
      );
      const parentTable = new DescriptorTable();
      installRootPreopen(parentTable, rootKfd);
      parentTable.inherit(sourceFd, {
        resource: slaveEndpoint,
        description: new OpenDescription(slaveEndpoint),
        rightsBase: RIGHTS_ALL,
        rightsInheriting: 0n,
      });
      if (cloexecSource) parentTable.setCloexec(sourceFd, true);
      const { client } = makeGuestClient(h.rootTransport, parentTable);
      const plan = exportAliasOpen(client, sourceFd, openPath, closeAfterOpen);
      const childPid = await h.submitSpawn(plan.request);
      expect(childPid).toBeGreaterThan(0);

      const payload = h.payloads.at(-1)!;
      expect(payload.transport.bindings.some((b) => b.fd === sourceFd)).toBe(false);
      const b9 = payload.transport.bindings.find((b) => b.fd === 9)!;
      expect(b9).toBeDefined();
      const committed = payload.transport.resources as CommittedResource[];
      expect((await h.submitRaw(encodeOwnerTtyClose(pty.slave.endpointId))).result).toBe(0);

      if (expectKept) {
        const ttyRes = committed[b9.reference] as Extract<CommittedResource, { kind: "tty" }>;
        expect(ttyRes.kind).toBe("tty");
        expect(ttyRes.endpointId).toBe(pty.slave.endpointId);
        expect(ttyRes.transferId).toBeGreaterThan(0);
        expect(
          h.ttyTableView.readiness(pty.master.slot, pty.master.generation, "master").hangup,
        ).toBe(false);
        h.owner.handle({ type: "tty-release-transfer", root: 1, transferId: ttyRes.transferId });
      } else {
        expect(committed[b9.reference]).toMatchObject({ kind: "null-device-staged" });
        expect(committed.some((r) => r.kind === "tty")).toBe(false);
      }
      expect(
        h.ttyTableView.readiness(pty.master.slot, pty.master.generation, "master").hangup,
      ).toBe(true);
      expect((await h.submitRaw(encodeOwnerTtyClose(pty.master.endpointId))).result).toBe(0);
    };

    try {
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });

      // (a) Inherited write pipe on fd 1 + addopen(9, "/dev/stdout", O_WRONLY) + addclose(1).
      await runPipeAliasScenario(rootKfd, false, 1, "/dev/stdout", true, "pipe-stdout-alias");
      // (b) FD_CLOEXEC write pipe on fd 4 + addopen(9, "/dev/fd/4", O_WRONLY).
      await runPipeAliasScenario(rootKfd, true, 4, "/dev/fd/4", false, "pipe-cloexec-alias");

      // (c) Inherited TTY closed after alias open, FD_CLOEXEC TTY reopened, and unused TTY dropped on /dev/null open.
      await runTtyAliasScenario(rootKfd, false, 1, "/dev/stdout", true, true);
      await runTtyAliasScenario(rootKfd, true, 4, "/dev/fd/4", false, true);
      await runTtyAliasScenario(rootKfd, false, 1, "/dev/null", true, false);
      await runTtyAliasScenario(rootKfd, true, 4, "/dev/null", false, false);

      // (d) Genuine non-kernel socket dropped/cloexec still succeeds when unrelated open runs,
      //     and still refuses ENOTSUP when reopened into a surviving fd.
      const sockTable = new DescriptorTable();
      installRootPreopen(sockTable, rootKfd);
      sockTable.inherit(6, makeSocketDescriptor());
      sockTable.setCloexec(6, true);
      const { client: sockClient } = makeGuestClient(h.rootTransport, sockTable);

      const nullWithCloexecSocket = sockClient.ownerRequest(h.rootTransport.pid, {
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        fileActions: [
          {
            kind: "open",
            targetFd: 9,
            path: "/dev/null",
            options: { access: "write" },
            cloexec: false,
            nonBlock: false,
          },
        ],
      });
      expect(await h.submitSpawn(nullWithCloexecSocket.request)).toBeGreaterThan(0);

      const reopenLegacySocket = sockClient.ownerRequest(h.rootTransport.pid, {
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        fileActions: [
          {
            kind: "open",
            targetFd: 9,
            path: "/dev/fd/6",
            options: { access: "read" },
            cloexec: false,
            nonBlock: false,
          },
        ],
      });
      expect(await h.submitSpawn(reopenLegacySocket.request)).toBe(-ProcessErrno.NOTSUP);
    } finally {
      await h.dispose();
    }
  });

  test("R4-P2: staged socket alias reopen intersects source WASI mask with attenuated live kernel rights before access check and propagates narrowed cap", async () => {
    const h = await createExactOwnerHarness();
    try {
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });
      const fullKernelSocketRights =
        FD_RIGHT_READ |
        FD_RIGHT_WRITE |
        FD_RIGHT_STAT |
        FD_RIGHT_SET_FLAGS |
        FD_RIGHT_POLL |
        FD_RIGHT_SOCK_SHUTDOWN;
      const sockOfd = new CanonicalOfd(
        { kind: "socket-end", endpointId: 990, datagram: false },
        { label: "sock" },
      );
      const sockKfd = h.processTable.requireProcess(100).fds.install(sockOfd, {
        cloexec: false,
        rights: fullKernelSocketRights,
      });
      const beforeInc = h.processTable.requireProcess(100).fds.require(sockKfd).slotIncarnation;
      expect(beforeInc).toBeGreaterThan(0);

      const fullSocketRights =
        RIGHT_FD_READ |
        RIGHT_FD_WRITE |
        RIGHT_FD_FILESTAT_GET |
        RIGHT_FD_FDSTAT_SET_FLAGS |
        RIGHT_POLL_FD_READWRITE |
        RIGHT_SOCK_SHUTDOWN;
      const sockStream: Stream = {
        kind: "socket",
        kernelHandle: sockKfd,
        read: () => 0,
        write: () => 0,
        readiness: () => ({ readable: false, writable: false, hangup: false }),
      };
      const parentTable = new DescriptorTable();
      parentTable.attachKernelControl({
        inspectHandle: (handle) => ({
          handle,
          kernelFd: handle,
          snapshot: undefined,
        }),
        retainHandle: () => {},
        releaseHandle: () => {},
        dupHandle: () => -8,
        // The codec exports the real kernel fds, so placement only renumbers the guest binding.
        placeHandle: (handle, target) => ({ handle, kernelFd: target, snapshot: undefined }),
        slotOccupied: () => false,
        listSlots: () => [],
        adoptSlot: () => -8,
        closeSlot: () => false,
        parkHandle: () => 0,
        reserveFd: () => 0,
        slotGeneration: () => undefined,
        readSlot: () => undefined,
        getCloexec: () => false,
        setCloexec: () => 0,
        flagStep: () => undefined,
        withGrantRights: (_checks, run) => run(),
        describeGrant: () => -8,
        narrowGrant: () => -8,
        installEndpoint: () => -8,
        installPipe: () => -8,
        releaseHandles: () => {},
        canBlock: () => true,
      });
      parentTable.addAt(3, new OpenDescription({ kind: "directory", handle: rootKfd }), {
        rightsBase: RIGHTS_ALL,
        rightsInheriting: RIGHTS_ALL,
        preopen: "/",
      });
      parentTable.addAt(5, new OpenDescription(sockStream), {
        rightsBase: fullSocketRights,
        rightsInheriting: 0n,
      });
      const codec: WorkerDescriptorCodec = {
        export: (d) => {
          if (d.resource.kind === "directory") {
            return { kind: "filesystem", resource: "directory", kernelFd: d.resource.handle };
          }
          return { kind: "socket", kernelFd: sockKfd, slotIncarnation: beforeInc };
        },
        import: () => {
          throw new Error("unused");
        },
        discard: () => {},
      };
      const client = new WorkerProcessClient({
        transport: h.rootTransport,
        descriptors: parentTable,
        codec,
        postMessage: () => {},
        registerRevocation: () => () => {},
      });
      const exportWithActions = (fileActions: NonNullable<SpawnRequest["fileActions"]>) =>
        client.ownerRequest(h.rootTransport.pid, {
          executable: "/bin/child",
          argv: ["child"],
          env: {},
          cwd: "/",
          job: 20,
          fds: [],
          exactDescriptors: true,
          fileActions,
        });

      // Export all requests BEFORE in-place kernel attenuation so guest snapshots still carry write right.
      const planWrite = exportWithActions([
        {
          kind: "open",
          targetFd: 9,
          path: "/dev/fd/5",
          options: { access: "write" },
          cloexec: false,
          nonBlock: false,
        },
      ]);
      const planReadWrite = exportWithActions([
        {
          kind: "open",
          targetFd: 9,
          path: "/dev/fd/5",
          options: { access: "readwrite" },
          cloexec: false,
          nonBlock: false,
        },
      ]);
      const planReadThenWrite = exportWithActions([
        {
          kind: "open",
          targetFd: 9,
          path: "/dev/fd/5",
          options: { access: "read" },
          cloexec: false,
          nonBlock: false,
        },
        {
          kind: "open",
          targetFd: 10,
          path: "/dev/fd/9",
          options: { access: "write" },
          cloexec: false,
          nonBlock: false,
        },
      ]);
      const planReadChain = exportWithActions([
        {
          kind: "open",
          targetFd: 9,
          path: "/dev/fd/5",
          options: { access: "read" },
          cloexec: false,
          nonBlock: false,
        },
        {
          kind: "open",
          targetFd: 10,
          path: "/dev/fd/9",
          options: { access: "read" },
          cloexec: false,
          nonBlock: false,
        },
      ]);

      // Narrow the socket in place through the kernel (drops write and set-flags; keeps slotIncarnation).
      const keepKernelMask = FD_RIGHT_READ | FD_RIGHT_STAT | FD_RIGHT_POLL;
      h.processTable
        .requireProcess(100)
        .fds.narrowGrant(sockKfd, wasiBaseWithin(keepKernelMask, true), WASI_GRANT_ALL, {
          kernelRights: true,
        });
      expect(h.processTable.requireProcess(100).fds.require(sockKfd).slotIncarnation).toBe(
        beforeInc,
      );

      // Write and readwrite alias reopens must fail with -EACCES rather than succeeding without RIGHT_FD_WRITE.
      expect(await h.submitSpawn(planWrite.request)).toBe(-EACCES);
      expect(await h.submitSpawn(planReadWrite.request)).toBe(-EACCES);
      // Subsequent staged write reopen through the narrowed fd 9 alias must also fail with -EACCES.
      expect(await h.submitSpawn(planReadThenWrite.request)).toBe(-EACCES);

      // Read-only reopen and chained read-only reopen succeed with the narrowed effective WASI cap.
      const okPid = await h.submitSpawn(planReadChain.request);
      expect(okPid).toBeGreaterThan(0);
      const payload = h.payloads.at(-1)!;
      const expectedCap = RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET | RIGHT_POLL_FD_READWRITE;
      for (const fd of [5, 9, 10]) {
        const binding = payload.transport.bindings.find((b) => b.fd === fd)!;
        expect(binding).toBeDefined();
        expect(binding.rightsBase).toBe(expectedCap);
        expect((binding.rightsBase & RIGHT_FD_WRITE) === 0n).toBe(true);
        expect((binding.rightsBase & RIGHT_SOCK_SHUTDOWN) === 0n).toBe(true);
        expect((binding.rightsBase & RIGHT_FD_FDSTAT_SET_FLAGS) === 0n).toBe(true);
        expect(binding.rightsInheriting).toBe(0n);
      }

      await h.parentVfs.closeFd(sockKfd);
    } finally {
      await h.dispose();
    }
  });

  test("R5-P1: one-slot pipe dropped by close or FD_CLOEXEC succeeds across unrelated open, and surviving reopen fails with rollback", async () => {
    const h = await createExactOwnerHarness();
    const runOneSlotCase = async (
      rootKfd: number,
      writeEnd: ReturnType<PipeController["retain"]>,
      cloexec: boolean,
      path: string,
      closePipeFd: boolean,
      extraWriteEnd?: ReturnType<PipeController["retain"]>,
    ) => {
      const parentTable = new DescriptorTable();
      installRootPreopen(parentTable, rootKfd);
      if (extraWriteEnd) {
        parentTable.inherit(4, {
          resource: extraWriteEnd,
          description: new OpenDescription(extraWriteEnd),
          rightsBase: RIGHTS_ALL,
          rightsInheriting: 0n,
        });
      }
      parentTable.inherit(5, {
        resource: writeEnd,
        description: new OpenDescription(writeEnd),
        rightsBase: RIGHTS_ALL,
        rightsInheriting: 0n,
      });
      if (cloexec) parentTable.setCloexec(5, true);
      const { client } = makeGuestClient(h.rootTransport, parentTable);
      const actions: NonNullable<SpawnRequest["fileActions"]>[number][] = [
        {
          kind: "open",
          targetFd: 9,
          path,
          options: { access: "write" },
          cloexec: false,
          nonBlock: false,
        },
      ];
      if (closePipeFd) actions.push({ kind: "close", fd: 5 });
      const plan = client.ownerRequest(h.rootTransport.pid, {
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        fileActions: actions,
      });
      return h.submitSpawn(plan.request);
    };

    try {
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });
      const oneSlotPipe = new PipeController({
        capacity: 1024,
        maxWriters: 1,
        registry: h.pipeRegistry,
      });
      const readEnd = oneSlotPipe.retain(h.rootTransport.pid, "read");
      const writeEnd = oneSlotPipe.retain(h.rootTransport.pid, "write");
      h.registerPipe(oneSlotPipe, writeEnd);

      // (a) 1-slot writer pipe closed after unrelated open succeeds with zero ENFILE.
      const closedPid = await runOneSlotCase(rootKfd, writeEnd, false, "/dev/null", true);
      expect(closedPid).toBeGreaterThan(0);
      const closedPayload = h.payloads.at(-1)!;
      expect(closedPayload.transport.bindings.some((b) => b.fd === 5)).toBe(false);
      const closedFd9 = closedPayload.transport.bindings.find((b) => b.fd === 9)!;
      expect(closedFd9).toBeDefined();
      const closedResources = closedPayload.transport.resources as CommittedResource[];
      expect(closedResources[closedFd9.reference]).toMatchObject({ kind: "null-device-staged" });
      expect(closedResources.some((r) => r.kind === "pipe")).toBe(false);

      // (b) 1-slot writer pipe marked FD_CLOEXEC with unrelated open succeeds with zero ENFILE.
      const cloexecPid = await runOneSlotCase(rootKfd, writeEnd, true, "/dev/null", false);
      expect(cloexecPid).toBeGreaterThan(0);
      const cloexecPayload = h.payloads.at(-1)!;
      expect(cloexecPayload.transport.bindings.some((b) => b.fd === 5)).toBe(false);
      const cloexecFd9 = cloexecPayload.transport.bindings.find((b) => b.fd === 9)!;
      expect(cloexecFd9).toBeDefined();
      const cloexecResources = cloexecPayload.transport.resources as CommittedResource[];
      expect(cloexecResources[cloexecFd9.reference]).toMatchObject({ kind: "null-device-staged" });
      expect(cloexecResources.some((r) => r.kind === "pipe")).toBe(false);

      // (c) 1-slot writer pipe reopened via /dev/fd/5 + close(5) survives and fails at commit
      //     (PipeErrno.NFILE -> spawnError ProcessErrno.AGAIN), rolling back the staged kernel
      //     context, pipe registry enrollment, and an earlier surviving pipe reservation on fd 4.
      const companionPipe = new PipeController({
        capacity: 1024,
        maxWriters: 2,
        registry: h.pipeRegistry,
      });
      const companionRead = companionPipe.retain(h.rootTransport.pid, "read");
      const companionWrite = companionPipe.retain(h.rootTransport.pid, "write");
      h.registerPipe(companionPipe, companionWrite);

      const payloadsBefore = h.payloads.length;
      const rootRefsBefore = h.processTable.getProcess(100)!.fds.get(rootKfd)!.ofd.refCount;
      const registeredBefore = h.pipeRegistry.processCount;

      const failedResult = await runOneSlotCase(
        rootKfd,
        writeEnd,
        false,
        "/dev/fd/5",
        true,
        companionWrite,
      );
      expect(failedResult).toBe(-ProcessErrno.AGAIN);
      expect(h.payloads.length).toBe(payloadsBefore);
      expect(h.errors).toEqual([]);
      expect(h.processTable.getProcess(cloexecPayload.contextKey + 1)).toBeUndefined();
      expect(h.processTable.getProcess(100)!.fds.get(rootKfd)!.ofd.refCount).toBe(rootRefsBefore);
      expect(h.pipeRegistry.processCount).toBe(registeredBefore);

      // Earlier companion pipe reservation rolled back cleanly: closing parent write hangs up reader.
      companionWrite.close();
      expect(companionRead.readiness().hangup).toBe(true);
      companionRead.close();

      writeEnd.close();
      expect(readEnd.readiness().hangup).toBe(true);
      readEnd.close();
    } finally {
      await h.dispose();
    }
  });

  test("non-owner ProcessSupervisor rejects exactDescriptors without fileActions with ENOTSUP", () => {
    const identities = new ProcessIdentityAllocator();
    const table = new ProcessTable(identities);
    const registry = new ExecutableRegistry();
    const supervisor = new ProcessSupervisor({
      table,
      registry,
      launch: () => ({ terminate() {} }),
    });
    const descriptors = new DescriptorTable();
    const s0 = makeDummyStream("in");
    descriptors.inherit(0, {
      resource: s0,
      description: new OpenDescription(s0),
      rightsBase: RIGHTS_ALL,
      rightsInheriting: 0n,
    });
    const rootPid = supervisor.createRoot({
      descriptors,
      cwd: "/",
    });
    let caught: unknown;
    try {
      supervisor.spawn(rootPid, {
        executable: "/bin/true",
        argv: ["/bin/true"],
        env: {},
        cwd: "/",
        job: -1,
        fds: [],
        exactDescriptors: true,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProcessError);
    expect((caught as ProcessError).errno).toBe(ProcessErrno.NOTSUP);
    descriptors.dispose();
  });

  test("VfsWasiFileSystem.isRootDirectory handles attenuated root handles lacking FD_RIGHT_STAT without throwing EACCES", () => {
    let fstatCalls = 0;
    // The runtime opens its root in the descriptor band; answer that open with a real description.
    const rootReply = () => {
      const payload = new Uint8Array(64);
      const length = encodeSlotDescription(
        {
          fd: RUNTIME_FD_BASE,
          generation: 0,
          descId: 1,
          slotIncarnation: 1,
          kind: SlotKind.VFS,
          endpointId: 0,
          datagram: false,
          cloexec: true,
          access: 0,
          grant: { base: WASI_GRANT_ALL, inheriting: WASI_GRANT_ALL },
          relay: false,
          directoryWake: false,
          viaCtty: false,
          directory: true,
          append: false,
        },
        payload,
      );
      return { errno: 0, res: BigInt(RUNTIME_FD_BASE), payload: payload.subarray(0, length) };
    };
    const fakeClient = {
      view: { sab: makeLaneSab(1) },
      currentNamespaceEpoch: 0n,
      openSync() {
        return 3;
      },
      readSlot() {
        return undefined;
      },
      invokeSync(op: number) {
        if (op === VfsOpcode.OPENAT) return rootReply();
        expect(op).toBe(VfsOpcode.FSTAT);
        fstatCalls++;
        return { errno: 13, payload: new Uint8Array(0) };
      },
      closeFdSync() {},
    };
    const adapter = new VfsWasiFileSystem(fakeClient as never);
    const rootPreopen = adapter.preopen("/");
    const adoptedRoot = adapter.adoptKernelFd(4, "directory");
    // Exact cached "/" preopen matches without calling FSTAT.
    expect(adapter.isRootDirectory(rootPreopen)).toBe(true);
    expect(fstatCalls).toBe(0);
    // Confirm the fixture actually produces a FilesystemError(EACCES) through stat().
    let statError: unknown;
    try {
      adapter.stat(adoptedRoot);
    } catch (error) {
      statError = error;
    }
    expect(statError).toBeInstanceOf(FilesystemError);
    expect((statError as FilesystemError).errno).toBe(EACCES);
    expect(fstatCalls).toBe(1);
    // Adopted directory whose rights lack FD_RIGHT_STAT returns false conservatively instead of throwing EACCES.
    expect(adapter.isRootDirectory(adoptedRoot)).toBe(false);
    expect(fstatCalls).toBe(2);
  });

  test("staged posix_spawn file_actions reject direct devfs TTY opens with ENOTSUP while allowing byte devices", async () => {
    const h = await createExactOwnerHarness();
    try {
      await h.parentVfs.mkdir("/dev", 0o755);
      await h.engine.mount({ at: "/dev", driver: new DevfsDriver({ ttyTable: h.ttyTable }) });
      const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true });
      const masterRes = await h.submitRaw(encodeOwnerTtyOpenpt(0));
      expect(masterRes.result).toBe(0);
      const master = decodeTtyEndpointReply(masterRes.reply);
      const unlockRes = await h.submitRaw(
        encodeOwnerTtyIoctl(master.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0)),
      );
      expect(unlockRes.result).toBe(0);
      const ptsPath = `/dev/pts/${master.slot}`;
      await h.parentVfs.symlink("/dev/tty", "/tty-link");
      await h.parentVfs.symlink(ptsPath, "/pts-link");

      const rootBindings: OwnerSpawnRequest["bindings"] = [
        {
          fd: 3,
          reference: 0,
          rightsBase: RIGHTS_ALL,
          rightsInheriting: RIGHTS_ALL,
          preopen: "/",
        },
      ];
      const rootResources: OwnerSpawnRequest["resources"] = [
        { kind: "vfs", resource: "directory", kernelFd: rootKfd },
      ];

      const rejectedCases: ReadonlyArray<NonNullable<OwnerSpawnRequest["stageActions"]>> = [
        [
          {
            kind: "open",
            targetFd: 4,
            path: "/dev/tty",
            options: { access: "readwrite" },
            cloexec: false,
            nonBlock: false,
          },
        ],
        [
          {
            kind: "open",
            targetFd: 4,
            path: "/dev/ptmx",
            options: { access: "readwrite" },
            cloexec: false,
            nonBlock: false,
          },
        ],
        [
          {
            kind: "open",
            targetFd: 4,
            path: ptsPath,
            options: { access: "readwrite" },
            cloexec: false,
            nonBlock: false,
          },
        ],
        [
          {
            kind: "open",
            targetFd: 4,
            path: "/tty-link",
            options: { access: "readwrite" },
            cloexec: false,
            nonBlock: false,
          },
        ],
        [
          {
            kind: "open",
            targetFd: 4,
            path: "/pts-link",
            options: { access: "readwrite" },
            cloexec: false,
            nonBlock: false,
          },
        ],
        [
          { kind: "chdir", path: "/dev" },
          {
            kind: "open",
            targetFd: 4,
            path: "tty",
            options: { access: "readwrite" },
            cloexec: false,
            nonBlock: false,
          },
        ],
        [
          { kind: "chdir", path: "/dev" },
          {
            kind: "open",
            targetFd: 4,
            path: `pts/${master.slot}`,
            options: { access: "readwrite" },
            cloexec: false,
            nonBlock: false,
          },
        ],
      ];

      for (const stageActions of rejectedCases) {
        const res = await h.submitSpawn({
          executable: "/bin/child",
          argv: ["child"],
          env: {},
          cwd: "/",
          job: 20,
          fds: [],
          exactDescriptors: true,
          bindings: rootBindings,
          resources: rootResources,
          stageActions,
          launchData: false,
        });
        expect(res).toBe(-ProcessErrno.NOTSUP);
      }
      expect(h.payloads.length).toBe(0);
      expect(h.errors).toEqual([]);

      // Byte character devices (/dev/null, /dev/zero, /dev/urandom) remain supported.
      const okPid = await h.submitSpawn({
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 20,
        fds: [],
        exactDescriptors: true,
        bindings: rootBindings,
        resources: rootResources,
        stageActions: [
          {
            kind: "open",
            targetFd: 4,
            path: "/dev/null",
            options: { access: "readwrite" },
            cloexec: false,
            nonBlock: false,
          },
          {
            kind: "open",
            targetFd: 5,
            path: "/dev/zero",
            options: { access: "read" },
            cloexec: false,
            nonBlock: false,
          },
          {
            kind: "open",
            targetFd: 6,
            path: "/dev/urandom",
            options: { access: "read" },
            cloexec: false,
            nonBlock: false,
          },
        ],
        launchData: false,
      });
      expect(okPid).toBeGreaterThan(0);
      expect(h.payloads.at(-1)!.transport.bindings.map((b) => b.fd)).toEqual([3, 4, 5, 6]);
      expect(h.errors).toEqual([]);
      await h.parentVfs.closeFd(rootKfd);
      expect((await h.submitRaw(encodeOwnerTtyClose(master.endpointId))).result).toBe(0);
    } finally {
      await h.dispose();
    }
  });
});
