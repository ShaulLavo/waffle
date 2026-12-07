import { describe, expect, test } from "bun:test";
import { DescriptorTable, OpenDescription, type Stream } from "../core/descriptors.js";
import { RIGHTS_ALL, RIGHT_FD_READ, RIGHT_PATH_OPEN } from "../core/rights.js";
import { ProcessABI, type ProcessService } from "../proc/abi.js";
import { directoryState } from "../proc/directory.js";
import { prepareExactExec } from "../proc/owner/exact-bindings.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { joinSpawnResources, type CommittedResource } from "../proc/owner/attachment.js";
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
import { KernelProcessTable, PinWordRegistry, slotTableByteLength } from "../vfs/kernel/index.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import { LANE_TOTAL_BYTES, WORD_OWNER_EPOCH } from "../vfs/transport/lane-layout.js";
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

    // exec rejects fileActions, signalMask, signalDefault -> EINVAL
    for (const field of [
      { fileActions: [{ kind: "close", fd: 3 }] },
      { signalMask: "2" },
      { signalDefault: "2" },
    ]) {
      expect(
        exec(
          ...writeJson({
            executable: "/bin/tool",
            argv: ["tool"],
            env: {},
            cwd: "/",
            exactDescriptors: true,
            ...field,
          }),
        ),
      ).toBe(-ProcessErrno.INVAL);
    }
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
          { fd: 4, reference: 0, rightsBase: RIGHTS_ALL, rightsInheriting: RIGHTS_ALL },
          { fd: 6, reference: 1, rightsBase: RIGHTS_ALL, rightsInheriting: 0n, cloexec: true },
          { fd: 7, reference: 2, rightsBase: RIGHTS_ALL, rightsInheriting: 0n, cloexec: true },
        ],
        resources: [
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
      expect(payload.transport.bindings.map((b) => b.fd)).toEqual([1, 5]);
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
        bindings: [{ fd: 3, reference: 0, rightsBase: RIGHTS_ALL, rightsInheriting: 0n }],
        resources: [{ kind: "vfs", resource: "file", kernelFd: fileKfd }],
        stageActions: [
          { kind: "chdir", path: "/dir" },
          {
            kind: "open",
            targetFd: 4,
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
        bindings: [{ fd: 3, reference: 0, rightsBase: RIGHTS_ALL, rightsInheriting: 0n }],
        resources: [{ kind: "vfs", resource: "file", kernelFd: fileKfd }],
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
});
