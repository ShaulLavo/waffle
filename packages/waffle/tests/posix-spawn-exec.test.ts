import { describe, expect, test } from "bun:test";
import { ExecStaging } from "../browser/process-broker/exec-staging.js";
import { EACCES, EIO, ENOENT, ENOTCAPABLE, ENOTDIR } from "../core/control/errno.js";
import { DescriptorTable, OpenDescription, type Stream } from "../core/descriptors.js";
import {
  RIGHTS_ALL,
  RIGHT_FD_READ,
  RIGHT_FD_READDIR,
  RIGHT_FD_WRITE,
  RIGHT_PATH_CREATE_FILE,
  RIGHT_PATH_FILESTAT_GET,
  RIGHT_PATH_OPEN,
} from "../core/rights.js";
import { ProcessABI, type ProcessService } from "../proc/abi.js";
import { directoryState } from "../proc/directory.js";
import {
  exportExactSpawnBindings,
  prepareExactExec,
} from "../proc/owner/exact-bindings.js";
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
import { decodeOwnerRequest, encodeOwnerRequest } from "../proc/owner/request-codec.js";
import { ProcessOwnerService, type OwnerPageMessage } from "../proc/owner/service.js";
import type { OwnerLaunchPayload, OwnerSpawnRequest } from "../proc/owner/spawn.js";
import { PipePublicationRegistry } from "../proc/pipe/registry.js";
import { PipeController, pipeSharedHandle } from "../proc/pipes.js";
import { ExecutableNotRunnable, ExecutableRegistry } from "../proc/registry.js";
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
import { VfsEngine } from "../vfs/engine.js";
import {
  KernelProcessTable,
  MAX_OPEN_FDS_PER_PROCESS,
  PinWordRegistry,
  slotTableByteLength,
} from "../vfs/kernel/index.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import {
  LANE_TOTAL_BYTES,
  MAX_SPAWN_FDS,
  WORD_OWNER_EPOCH,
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

async function createExactOwnerHarness() {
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

  const parentCaller: CallerContext = { pid: 100, uid: 0, gid: 0, umask: 0o022 };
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
  const payloads: OwnerLaunchPayload[] = [];
  const errors: unknown[] = [];
  const owner = new ProcessOwnerService({
    postMessage: (message: OwnerPageMessage) => {
      if (message.type === "launch") payloads.push(message.payload);
      if (message.type === "fault") errors.push(message.message);
    },
  });
  owner.handle({ type: "doorbell", doorbell });
  owner.handle({ type: "kernel", lane: authSab, epoch: supervisor.ownerEpoch });
  owner.handle({
    type: "root",
    key: 1,
    directory: rootTransport.directory,
    identity: identities.buffer,
    pipeRegistry: pipeRegistry.handle(),
    vfsAllocator,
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
    vfsPid: 100,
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

  const submitSpawn = async (request: OwnerSpawnRequest): Promise<number> => {
    const id = requestLane.publish(encodeOwnerRequest(request), () => {});
    const deadline = performance.now() + 5_000;
    let result: number | undefined;
    while ((result = requestLane.result(id)) === undefined) {
      if (performance.now() > deadline) throw new Error("timed out waiting for owner spawn result");
      await new Promise((r) => setTimeout(r, 1));
    }
    return result;
  };

  const dispose = async () => {
    owner.stop();
    parentVfs.close();
    await dispatcher.close();
    for (const port of ports) port.close();
  };

  return {
    parentVfs,
    processTable,
    dispatcher,
    supervisor,
    spawns,
    ports,
    rootTransport,
    pipeRegistry,
    owner,
    payloads,
    errors,
    registerPipe,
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

      // Earlier failing open("/nope") must beat late close(99) -> ENOENT (44)
      const err1 = await h.submitSpawn({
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
        stageActions: [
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
        ],
        launchData: false,
      });
      expect(err1).toBe(-44); // ENOENT

      // Valid chdir followed by failing close(99) -> EBADF (8), parent cwd still "/"
      const err2 = await h.submitSpawn({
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
        stageActions: [
          { kind: "chdir", path: "/dir" },
          { kind: "close", fd: 99 },
        ],
        launchData: false,
      });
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
        stageSuccessor: async (_id, _kept, cwd) => {
          seenCwds.push(cwd);
          return {
            identity: { pid: 99, laneId: 1 } as never,
            kernelFds: [],
            publish: () => {},
            rollback: async () => {},
          };
        },
      } as never,
      { retainSuccessor: () => undefined } as never,
      { discard: () => ({ discard: () => {} }) as never },
    );
    const sourceWithFs = { ...exactTransport, data: { filesystem: { pid: 10, laneId: 1 } } };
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
      const roRights =
        RIGHT_PATH_OPEN | RIGHT_PATH_FILESTAT_GET | RIGHT_FD_READ | RIGHT_FD_READDIR;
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
    const modParent = new WebAssembly.Module(
      Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]),
    );
    const modChild = new WebAssembly.Module(
      Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]),
    );
    const files = new Map<string, { kind: "file"; executable: boolean }>([
      ["/parent/same", { kind: "file", executable: true }],
      ["/child/same", { kind: "file", executable: true }],
      ["/parent/relbin/tool", { kind: "file", executable: true }],
      ["/child/relbin/tool", { kind: "file", executable: true }],
      ["/child/noexec/blocked", { kind: "file", executable: false }],
    ]);
    const registry = new ExecutableRegistry(async (path) => {
      const normalized = path.replace(/\/+/g, "/");
      const hit = files.get(normalized);
      return hit ? { path: normalized, ...hit } : undefined;
    });
    registry.register("/parent/same", { module: modParent, adapter: "parent" });
    registry.register("/child/same", { module: modChild, adapter: "child" });
    registry.register("/parent/relbin/tool", { module: modParent, adapter: "parent-rel" });
    registry.register("/child/relbin/tool", { module: modChild, adapter: "child-rel" });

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
        payload: OwnerLaunchPayload,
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
            pid: payload.vfsPid,
            mode: payload.cloned ? "adopt" : "create",
            parentPid: payload.parentVfsPid,
            parentCaller: payload.parentCaller,
            generation: 1,
            slotTable: slotSab,
          },
          0,
        );
        const beforeFds = h.processTable.getProcess(payload.vfsPid)!.fds.listEntries();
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
              caller: { ...payload.parentCaller, pid: payload.vfsPid },
              transport: payload.transport,
            },
            [ch.port2],
          );
          const { rooted } = await bootstrapped.promise;
          expect(rooted).toBe(expectRooted);
          const kernelFds = h.processTable.getProcess(payload.vfsPid)!.fds.listEntries();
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
      const childProc = h.processTable.getProcess(payload.vfsPid)!;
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
          pid: payload.vfsPid,
          mode: "adopt",
          parentPid: payload.parentVfsPid,
          parentCaller: payload.parentCaller,
          generation: 1,
        },
        0,
      );
      expect(h.processTable.getProcess(payload.vfsPid)!.cwdRef).toEqual(parentProc.cwdRef);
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

  test("Additional notes: PTY double-hold drop releases both read and write reservations, and finalizeExactStage rejects missing kernel VFS entries", async () => {
    const h = await createExactOwnerHarness();
    try {
      const ptyReadPipe = new PipeController({
        capacity: 4096,
        registry: h.pipeRegistry,
        relay: "manual",
      });
      const ptyWritePipe = new PipeController({
        capacity: 4096,
        registry: h.pipeRegistry,
        relay: "manual",
      });
      const peerWrite = ptyReadPipe.retain(h.rootTransport.pid, "write");
      const ptyRead = ptyReadPipe.retain(h.rootTransport.pid, "read");
      const peerRead = ptyWritePipe.retain(h.rootTransport.pid, "read");
      const ptyWrite = ptyWritePipe.retain(h.rootTransport.pid, "write");
      h.registerPipe(ptyReadPipe, ptyRead);
      h.registerPipe(ptyWritePipe, ptyWrite);
      const readH = ptyRead.handle();
      const writeH = ptyWrite.handle();

      const pid = await h.submitSpawn({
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
            kind: "pty",
            role: "slave",
            read: {
              pipeId: readH.id,
              mode: "read",
              slot: readH.slot,
              incarnation: readH.incarnation,
            },
            write: {
              pipeId: writeH.id,
              mode: "write",
              slot: writeH.slot,
              incarnation: writeH.incarnation,
            },
          },
        ],
        launchData: false,
      });
      expect(pid).toBeGreaterThan(0);
      // Close parent's PTY ends; both child reservations were dropped, so both peers see immediate hangup!
      ptyRead.close();
      ptyWrite.close();
      expect(peerWrite.readiness().hangup).toBe(true);
      expect(peerRead.readiness().hangup).toBe(true);
      peerWrite.close();
      peerRead.close();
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
      finalizeExactStage(
        plan,
        [{ kind: "vfs", resource: "file", kernelFd: 7 }],
        [],
        { childContextKey: 1n, preopenFds: [], vfsEntries: [] },
      );
    } catch (caught) {
      reconcileErr = caught;
    }
    expect(reconcileErr).toBeInstanceOf(ProcessError);
    expect((reconcileErr as ProcessError).errno).toBe(EIO);
  });
});
