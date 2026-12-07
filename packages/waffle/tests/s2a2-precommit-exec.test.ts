import { expect, test } from "bun:test";
import {
  ForkPrecommitCache,
  validateForkExecModule,
} from "../browser/process-broker/fork-precommit.js";
import { ProcessOwnerHost } from "../browser/process-broker/process-owner.js";
import { SpawnReceipts } from "../browser/process-broker/spawn-receipts.js";
import { bytes } from "../memory/reservations.js";
import { createDirectoryLifetime } from "../proc/directory.js";
import { EXEC_COMPLETION_BYTES, readExecCompletion } from "../proc/exec.js";
import {
  OWNER_DOORBELL_BYTES,
  OwnerRequestLane,
  allocateOwnerRequestArea,
} from "../proc/owner/lane.js";
import { serveForkExec, serveForkExit, serveForkReserve } from "../proc/owner/fork.js";
import {
  writeOwnerForkCancelFixed,
  writeOwnerForkReserveFixed,
} from "../proc/owner/request-codec.js";
import type {
  OwnerLaunchPayload,
  OwnerPresetOutcomePayload,
  OwnerSpawnLaunchPayload,
} from "../proc/owner/spawn.js";
import { PipePublicationRegistry } from "../proc/pipe/registry.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ExecutableFormatError } from "../proc/start-failure.js";
import { ProcessErrno } from "../proc/types.js";
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js";
import { ROOT_CALLER, type ExecutableCwdContext } from "../vfs/types.js";
import {
  buildWasmFixture,
  createS2a2BrokerAndSupervisor,
  createS2a2KernelEnv,
  makeS2a2OwnerEnv,
} from "./fixtures/s2a2-harness.js";
import { testReservations } from "./fixtures/shared-memory-platform.js";
import { inProcessOwner } from "./owner-page-helpers.js";

const ENOEXEC = 45;
const EACCES = 2;
const ENOENT = 44;
const ESRCH = ProcessErrno.SRCH;

function makeResolveMessage(
  transport: ReturnType<typeof createWorkerProcessTransport>,
  executable: string,
  requestId = 1,
  reservationPid = 50,
) {
  return {
    type: "runtime-proc" as const,
    operation: "fork-exec-resolve" as const,
    transport,
    requestId,
    reservationPid,
    executable,
    cwd: "/",
    argv: [executable],
    completion: new SharedArrayBuffer(EXEC_COMPLETION_BYTES),
  };
}

test("Gate 7 (Sol R3 F3): static Wasm format checks reject missing/non-function _start, missing/wrong-kind memory, and compile failure with ENOEXEC and zero cache entry", async () => {
  const validMod = buildWasmFixture("valid");
  const noStartMod = buildWasmFixture("no-start");
  const nonFuncStartMod = buildWasmFixture("nonfunc-start");
  const noMemMod = buildWasmFixture("no-memory");
  const wrongMemMod = buildWasmFixture("wrong-memory");

  // Direct validator checks
  expect(() => validateForkExecModule(validMod, "valid")).not.toThrow();
  expect(() => validateForkExecModule(noStartMod, "no-start")).toThrow(ExecutableFormatError);
  expect(() => validateForkExecModule(nonFuncStartMod, "nonfunc-start")).toThrow(
    ExecutableFormatError,
  );
  expect(() => validateForkExecModule(noMemMod, "no-memory")).toThrow(ExecutableFormatError);
  expect(() => validateForkExecModule(wrongMemMod, "wrong-memory")).toThrow(ExecutableFormatError);

  const registry = new ExecutableRegistry();
  registry.register("valid", { adapter: "preview1", module: validMod });
  registry.register("no-start", { adapter: "preview1", module: noStartMod });
  registry.register("nonfunc-start", { adapter: "preview1", module: nonFuncStartMod });
  registry.register("no-memory", { adapter: "preview1", module: noMemMod });
  registry.register("wrong-memory", { adapter: "preview1", module: wrongMemMod });
  registry.register("bad-wasm", {
    adapter: "preview1",
    module: () => WebAssembly.compile(new Uint8Array([0, 1, 2, 3])),
  });

  const cache = new ForkPrecommitCache();
  const sender = createWorkerProcessTransport({ capacity: 4 });

  for (const name of ["no-start", "nonfunc-start", "no-memory", "wrong-memory", "bad-wasm"]) {
    const msg = makeResolveMessage(sender, name, 1, 50);
    await cache.handleResolve(msg, sender, 1, {
      registry,
      executableName: name,
      active: () => true,
    });
    const done = readExecCompletion(msg.completion);
    expect(done).not.toBeNull();
    expect(done!.result).toBe(-ENOEXEC);
    expect(cache.consume(1, 1, 50)).toBeUndefined();
  }

  // Missing executable returns -ENOENT.
  const missingMsg = makeResolveMessage(sender, "does-not-exist", 2, 50);
  await cache.handleResolve(missingMsg, sender, 1, {
    registry,
    executableName: "does-not-exist",
    active: () => true,
  });
  expect(readExecCompletion(missingMsg.completion)?.result).toBe(-ENOENT);

  // Valid target resolves, caches single-use target, and second consume returns undefined.
  const validMsg = makeResolveMessage(sender, "valid", 3, 50);
  await cache.handleResolve(validMsg, sender, 1, {
    registry,
    executableName: "valid",
    active: () => true,
  });
  expect(readExecCompletion(validMsg.completion)?.result).toBe(0);
  const consumed = cache.consume(1, 3, 50);
  expect(consumed?.kind).toBe("module");
  if (consumed?.kind === "module") expect(consumed.module).toBe(validMod);
  expect(cache.consume(1, 3, 50)).toBeUndefined();
});

test("Gate 7 (Sol R3 F3): hosted targets return EACCES in command scopes and ENOEXEC in non-command scopes without ever running the hosted loader", async () => {
  let loaderCalls = 0;
  const registry = new ExecutableRegistry();
  registry.register("hosted-cmd", {
    command: {
      load: () => {
        loaderCalls++;
        throw new Error("hosted loader MUST NOT run for fork-exec");
      },
    },
  });

  const cache = new ForkPrecommitCache();
  const sender = createWorkerProcessTransport({ capacity: 4 });

  // 1. Command scope ("guest") denies hosted-cmd: EACCES before loader runs.
  const msgScope = makeResolveMessage(sender, "hosted-cmd", 1, 60);
  await cache.handleResolve(msgScope, sender, 1, {
    registry,
    executableName: "hosted-cmd",
    commandPrograms: "guest",
    active: () => true,
  });
  expect(readExecCompletion(msgScope.completion)?.result).toBe(-EACCES);
  expect(loaderCalls).toBe(0);

  // 2. Non-command scope (ordinary admission allows hosted-cmd): ENOEXEC before loader runs!
  const msgOrdinary = makeResolveMessage(sender, "hosted-cmd", 2, 60);
  await cache.handleResolve(msgOrdinary, sender, 1, {
    registry,
    executableName: "hosted-cmd",
    active: () => true,
  });
  expect(readExecCompletion(msgOrdinary.completion)?.result).toBe(-ENOEXEC);
  expect(loaderCalls).toBe(0);
});

test("Gate 7: stopped-image waiter settles immediately with -ESRCH while shared loader stays live for sibling image, and late settlement is discarded", async () => {
  const validMod = buildWasmFixture("valid");
  const deferred = Promise.withResolvers<WebAssembly.Module>();
  let loadCount = 0;
  const registry = new ExecutableRegistry();
  registry.register("slow-bin", {
    adapter: "preview1",
    module: () => {
      loadCount++;
      return deferred.promise;
    },
  });

  const cache = new ForkPrecommitCache();
  const senderA = createWorkerProcessTransport({ capacity: 4, pid: 10 });
  const senderB = createWorkerProcessTransport({ capacity: 4, pid: 11 });
  const msgA = makeResolveMessage(senderA, "slow-bin", 1, 70);
  const msgB = makeResolveMessage(senderB, "slow-bin", 1, 71);

  let activeA = true;
  const pA = cache.handleResolve(msgA, senderA, 100, {
    registry,
    executableName: "slow-bin",
    active: () => activeA,
  });
  const pB = cache.handleResolve(msgB, senderB, 200, {
    registry,
    executableName: "slow-bin",
    active: () => true,
  });
  // Wait until the shared loader has been invoked and parked on deferred.promise.
  for (let i = 0; i < 20 && loadCount === 0; i++) await Promise.resolve();
  expect(loadCount).toBe(1);

  // Stop Image A while the shared loader is still pending: A wakes AND handleResolve settles
  // IMMEDIATELY with -ESRCH while the sibling and shared loader are STILL held!
  activeA = false;
  cache.retirePending(100, senderA.pid);
  expect(readExecCompletion(msgA.completion)?.result).toBe(-ESRCH);
  expect(readExecCompletion(msgB.completion)).toBeNull();
  let pASettledWhileHeld = false;
  await pA.then(() => {
    pASettledWhileHeld = true;
  });
  expect(pASettledWhileHeld).toBe(true);
  // Shared loader and sibling waiter B are still pending after pA settled!
  expect(readExecCompletion(msgB.completion)).toBeNull();

  // Now resolve the shared loader: Image B succeeds, and Image A's late settlement is absent!
  deferred.resolve(validMod);
  await pB;

  expect(readExecCompletion(msgA.completion)?.result).toBe(-ESRCH);
  expect(cache.consume(100, 1, 70)).toBeUndefined();
  expect(readExecCompletion(msgB.completion)?.result).toBe(0);
  const consumedB = cache.consume(200, 1, 71);
  expect(consumedB?.kind).toBe("module");
  expect(loadCount).toBe(1);
});

test("Gate 7 (P1 #1): prepared targets survive newer precommits, parent revocation, and delayed older presets; missing target fails closed", async () => {
  const modA = buildWasmFixture("valid");
  const modB = buildWasmFixture("valid");
  let resolveCalls = 0;
  const registry = new ExecutableRegistry();
  registry.register("bin-a", { adapter: "preview1", module: modA });
  registry.register("bin-b", { adapter: "preview1", module: modB });
  const cache = new ForkPrecommitCache();
  const sender = createWorkerProcessTransport({ capacity: 4 });

  const prime = async (name: string, requestId: number, reservationPid: number) => {
    const msg = makeResolveMessage(sender, name, requestId, reservationPid);
    await cache.handleResolve(msg, sender, 1, {
      registry,
      executableName: name,
      active: () => true,
    });
    expect(readExecCompletion(msg.completion)?.result).toBe(0);
  };

  // 1. Exact refusal evicts only matching (sourceImage, requestId, *).
  await prime("bin-a", 5, 80);
  await prime("bin-b", 6, 81);
  cache.evictOnRequest(1, 5);
  expect(cache.consume(1, 5, 80)).toBeUndefined();
  // Unrelated reservation 81 at requestId 6 stays intact!
  expect(cache.consume(1, 6, 81)?.module).toBe(modB);

  // 2. Hold A's launch notice while parent lands & precommits B OR parent revokes/starts retirement:
  //    A's prepared target stays intact until A's launch notice consumes it!
  await prime("bin-a", 10, 90);
  await prime("bin-b", 11, 91);
  // Parent revocation / retirement start cancels only pending lookups, NOT committed targets.
  cache.retirePending(1, sender.pid);
  expect(cache.consume(1, 10, 90)?.module).toBe(modA);
  expect(cache.consume(1, 11, 91)?.module).toBe(modB);

  // 3. Same reservationPid with higher requestId evicts older requestId < current for THAT pid only.
  await prime("bin-a", 12, 92);
  await prime("bin-b", 13, 92);
  expect(cache.consume(1, 12, 92)).toBeUndefined();
  expect(cache.consume(1, 13, 92)?.module).toBe(modB);

  // 4. Delayed older FORK_EXIT preset notice for pid 93 MUST NOT evict newer prepared target for pid 94!
  const env = makeS2a2OwnerEnv({ capacity: 8 });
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
  const pidA = await serveForkReserve(env.image, host);
  const exitRes = await serveForkExit(env.image, pidA, "exited", 0, host, { id: 20 });
  expect(exitRes).toBe(pidA);
  const presetA = launched[0] as OwnerPresetOutcomePayload;

  const pidB = await serveForkReserve(env.image, host);
  await prime("bin-b", 21, pidB);
  const execRes = await serveForkExec(
    env.image,
    pidB,
    { signalMask: 0n, signalIgnore: 0n, signalPending: 0n },
    {
      executable: "bin-b",
      argv: ["bin-b"],
      env: {},
      cwd: "/",
      job: 0,
      fds: [],
      bindings: [],
      resources: [],
      launchData: false,
    },
    host,
    { id: 21 },
  );
  expect(execRes).toBe(pidB);
  const spawnB = launched[1] as OwnerSpawnLaunchPayload;
  expect(spawnB.forkExec).toBe(true);

  const spyRegistry = new ExecutableRegistry();
  spyRegistry.register("bin-b", {
    adapter: "preview1",
    module: () => {
      resolveCalls++;
      return modA;
    },
  });
  const launchedModules: WebAssembly.Module[] = [];
  const { supervisor, broker } = createS2a2BrokerAndSupervisor(env.root, spyRegistry, (context) => {
    launchedModules.push(context.module);
    context.started();
    context.exit(0);
    return { terminate: () => {} };
  });
  const receipts = new SpawnReceipts({
    filesystem: {
      attachSpawned: async () => ({
        identity: { pid: 100 } as never,
        kernelFds: [],
        publish: () => {},
        rollback: async () => {},
      }),
      exitSpawned: async () => {},
    } as never,
    template: () => ({ pid: 1 }) as never,
    open: () => true,
    allocateLifetime: (d, p) => createDirectoryLifetime(d, p),
    admitPresetOutcome: (handle, outcome, stamp, untrack, open) =>
      broker.admitPresetOutcome(handle, outcome, stamp, untrack, open),
    admit: (transport, request, receipt) => broker.admitSpawned(transport, request, receipt),
    executableName: (_p, e) => e,
    remembers: () => false,
    registered: (p) => broker.hasBinding(p),
    join: () => Promise.resolve(undefined),
    bindPipe: () => {
      throw new Error("unused");
    },
    releasePipe: () => {},
    releaseTtyTransfer: () => {},
    consumePreparedExecutable: (sourceImage, id, pid) => cache.consume(sourceImage, id, pid),
    evictPreparedReservation: (sourceImage, pid) => cache.evictReservation(sourceImage, pid),
    rollback: () => Promise.resolve(),
    handedOut: () => false,
    report: (error) => {
      throw error;
    },
  });

  // Deliver older delayed preset A first: MUST NOT evict B's prepared target!
  receipts.receive(presetA);
  await receipts.admitted(pidA);
  // Now deliver B's fork-exec launch receipt: consumes B's prepared modB with ZERO registry lookup!
  receipts.receive(spawnB);
  await receipts.admitted(pidB);
  await supervisor.start(pidB);
  expect(resolveCalls).toBe(0);
  expect(launchedModules).toEqual([modB]);

  // 5. Fail-closed: a committed forkExec receipt missing its prepared target NEVER falls back to registry.resolve!
  const pidC = await serveForkReserve(env.image, host);
  const execC = await serveForkExec(
    env.image,
    pidC,
    { signalMask: 0n, signalIgnore: 0n, signalPending: 0n },
    {
      executable: "bin-b",
      argv: ["bin-b"],
      env: {},
      cwd: "/",
      job: 0,
      fds: [],
      bindings: [],
      resources: [],
      launchData: false,
    },
    host,
    { id: 22 },
  );
  expect(execC).toBe(pidC);
  const spawnC = launched[2] as OwnerSpawnLaunchPayload;
  expect(spawnC.forkExec).toBe(true);
  receipts.receive(spawnC);
  await receipts.admitted(pidC);
  await supervisor.start(pidC);
  expect(resolveCalls).toBe(0);
  expect(launchedModules).toEqual([modB]);
  expect(supervisor.wait(env.root.pid, pidC)?.kind).toBe("start-failed");

  // 6. image-settled evicts any remaining prepared targets for that image.
  await prime("bin-a", 30, 99);
  cache.evictImage(1);
  expect(cache.consume(1, 30, 99)).toBeUndefined();

  broker.dispose();
  supervisor.dispose();
});

test("Gate 7 (P2 #6): abandoned precommit target is evicted end-to-end on FORK_CANCEL via fork-disposed outside AttachmentJoins", async () => {
  const validMod = buildWasmFixture("valid");
  const registry = new ExecutableRegistry();
  registry.register("bin", { adapter: "preview1", module: validMod });
  const cache = new ForkPrecommitCache();
  const reservations = testReservations();
  const owner = inProcessOwner();
  const disposedEvents: Array<{ key: number; pid: number }> = [];
  const refusedEvents: Array<{ key: number; id: number }> = [];
  const host = new ProcessOwnerHost({
    worker: owner.source,
    allocate: (length) =>
      reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
    allocateGrowable: (initial, maximum) =>
      reservations.buffer("control", {
        kind: "growable-buffer",
        initial,
        maximum: bytes(maximum),
      }),
    release: (buffer) => reservations.release("control", buffer),
    launch: () => {},
    attachPipe: () => "accepted",
    rootLive: () => true,
    onRefused: (key, id) => {
      refusedEvents.push({ key, id });
      cache.evictOnRequest(key, id);
    },
    onForkDisposed: (key, pid) => {
      disposedEvents.push({ key, pid });
      cache.evictReservation(key, pid);
    },
    onImageSettled: (key) => cache.evictImage(key),
    report: (error) => {
      throw error;
    },
    fault: (error) => {
      throw error;
    },
  });
  try {
    const root = createWorkerProcessTransport({ capacity: 8 });
    const pipes = new PipePublicationRegistry();
    pipes.registerProcess(root.pid);
    root.data = { pipeRegistry: pipes.handle() };
    const vfsAllocator = new SharedArrayBuffer(8);
    const fsId = {
      pid: 1,
      laneId: 1,
      allocator: vfsAllocator,
      caller: { pid: 1, uid: 0, gid: 0, umask: 0o022 },
    } as never;
    const rootKey = host.registerRoot(root, fsId);
    const area = allocateOwnerRequestArea();
    const { key: imageKey, channel } = host.registerImage(rootKey, root, fsId, "embedder", area);
    const lane = new OwnerRequestLane(area, channel.doorbell);
    const awaitLane = async (id: number) => {
      const deadline = performance.now() + 5_000;
      let res: number | undefined;
      while ((res = lane.result(id)) === undefined) {
        if (performance.now() > deadline) throw new Error("owner lane timed out");
        await new Promise((r) => setTimeout(r, 1));
      }
      return res;
    };

    const reserveId = lane.publishFixed(writeOwnerForkReserveFixed(lane.scratch), false);
    const reservedPid = await awaitLane(reserveId);
    expect(reservedPid).toBeGreaterThan(0);

    // Precommit succeeds, then publication is abandoned (no FORK_EXEC published) and child cancels.
    const abandonedReqId = lane.nextId;
    const msg = makeResolveMessage(root, "bin", abandonedReqId, reservedPid);
    await cache.handleResolve(msg, root, imageKey, {
      registry,
      executableName: "bin",
      active: () => true,
    });
    expect(readExecCompletion(msg.completion)?.result).toBe(0);

    const cancelId = lane.publishFixed(
      writeOwnerForkCancelFixed(lane.scratch, lane.scratchView, reservedPid),
      true,
    );
    expect(await awaitLane(cancelId)).toBe(0);

    // Wait for fork-disposed message delivery on page.
    const deadline = performance.now() + 5_000;
    while (disposedEvents.length === 0 && performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1));
    }
    expect(disposedEvents).toEqual([{ key: imageKey, pid: reservedPid }]);
    expect(refusedEvents).toEqual([]);
    expect(cache.consume(imageKey, abandonedReqId, reservedPid)).toBeUndefined();
    expect(workerProcessState(root).pid).toBe(root.pid);
  } finally {
    host.dispose();
  }
});

test("Gate 7 (P1 #2): precommit resolves relative executables against authenticated active child cwd across rename/replace and unlinked cwd", async () => {
  const kenv = await createS2a2KernelEnv();
  try {
    const parent = kenv.attachGuest({ pid: 1, uid: 0, gid: 0, umask: 0o022 });
    const auth = await kenv.attachAuthority();
    const env = makeS2a2OwnerEnv({ vfsPid: 1, vfsLaneId: parent.laneId });
    const host = {
      kernel: auth.kernel,
      launch: () => {},
      report: (error: unknown) => {
        throw error;
      },
      fault: (error: unknown) => {
        throw error;
      },
    };

    // Build a kernel-backed ExecutableRegistry using processTable.withCwdRefForContext.
    const lookup = async (path: string, cwdContext?: ExecutableCwdContext) => {
      const resolved = cwdContext
        ? await kenv.processTable.withCwdRefForContext(cwdContext, (cwd) =>
            kenv.engine.resolveExecutablePath(path, ROOT_CALLER, {
              cwd,
              allowRelative: true,
              followFinal: true,
            }),
          )
        : await kenv.engine.resolveExecutablePath(path, ROOT_CALLER);
      return resolved;
    };
    const registry = new ExecutableRegistry(lookup);
    const modOrig = buildWasmFixture("valid");
    const modReplaced = buildWasmFixture("valid");
    const modRoot = buildWasmFixture("valid");
    const modAbs = buildWasmFixture("valid");

    // Seed /dir/tool, /root-tool, /abs/tool, and /ephemeral.
    await parent.client.mkdir("/dir", 0o755);
    await parent.client.mkdir("/abs", 0o755);
    await parent.client.mkdir("/ephemeral", 0o755);
    for (const file of ["/dir/tool", "/root-tool", "/abs/tool"]) {
      const fd = await parent.client.open(file, { access: "write", create: true, mode: 0o755 });
      await parent.client.closeFd(fd);
    }

    // 1. Renamed/replaced directory: child chdirs into /dir, then /dir -> /moved and a new /dir/tool is created.
    const childPid1 = await serveForkReserve(env.image, host);
    expect(childPid1).toBeGreaterThan(0);
    await parent.client.chdir("/dir");
    await parent.client.rename("/dir", "/moved");
    await parent.client.mkdir("/dir", 0o755);
    const replacedFd = await parent.client.open("/dir/tool", {
      access: "write",
      create: true,
      mode: 0o755,
    });
    await parent.client.closeFd(replacedFd);

    registry.register("/moved/tool", { adapter: "preview1", module: modOrig });
    registry.register("/dir/tool", { adapter: "preview1", module: modReplaced });
    registry.register("/root-tool", { adapter: "preview1", module: modRoot });
    registry.register("/abs/tool", { adapter: "preview1", module: modAbs });

    const cache = new ForkPrecommitCache();
    const sender = createWorkerProcessTransport({ capacity: 4 });
    // Even though guest message text claims stale cwd "/dir", authenticated child cwdContext resolves /moved/tool!
    const msgRenamed = {
      ...makeResolveMessage(sender, "./tool", 1, childPid1),
      cwd: "/dir",
    };
    await cache.handleResolve(msgRenamed, sender, 1, {
      registry,
      executableName: "./tool",
      cwdContext: { forkParentPid: 1, childTaskPid: childPid1 },
      active: () => true,
    });
    expect(readExecCompletion(msgRenamed.completion)?.result).toBe(0);
    expect(cache.consume(1, 1, childPid1)?.module).toBe(modOrig);

    // 2. Unlinked cwd: child chdirs into /ephemeral, then /ephemeral is unlinked.
    //    Guest text sends "/" (libc fallback), yet relative lookup MUST fail ENOENT (no "/" fallback!),
    //    while absolute lookup "/abs/tool" MUST still succeed!
    await parent.client.chdir("/ephemeral");
    await parent.client.rmdir("/ephemeral");

    const msgRelUnlinked = {
      ...makeResolveMessage(sender, "./root-tool", 2, childPid1),
      cwd: "/",
    };
    await cache.handleResolve(msgRelUnlinked, sender, 1, {
      registry,
      executableName: "./root-tool",
      cwdContext: { forkParentPid: 1, childTaskPid: childPid1 },
      active: () => true,
    });
    expect(readExecCompletion(msgRelUnlinked.completion)?.result).toBe(-ENOENT);
    expect(cache.consume(1, 2, childPid1)).toBeUndefined();

    const msgAbsUnlinked = {
      ...makeResolveMessage(sender, "/abs/tool", 3, childPid1),
      cwd: "/",
    };
    await cache.handleResolve(msgAbsUnlinked, sender, 1, {
      registry,
      executableName: "/abs/tool",
      cwdContext: { forkParentPid: 1, childTaskPid: childPid1 },
      active: () => true,
    });
    expect(readExecCompletion(msgAbsUnlinked.completion)?.result).toBe(0);
    expect(cache.consume(1, 3, childPid1)?.module).toBe(modAbs);

    // Clean up kernel child context.
    await auth.kernel.forkExitChild(
      parent.laneId,
      env.image.activeChildContext!.childContextKey,
      "exit",
    );
    expect(OWNER_DOORBELL_BYTES).toBe(4);
  } finally {
    await kenv.dispose();
  }
});

test("S2a-2 R2-P2 #1: retiring a waiter blocked in registered script prepare() settles immediately while sibling finishes", async () => {
  const registry = new ExecutableRegistry();
  const interpMod = buildWasmFixture("valid");
  registry.register("/bin/interp", { adapter: "preview1", module: interpMod });
  const gate = Promise.withResolvers<void>();
  let prepareCalls = 0;
  registry.register("/bin/script", {
    adapter: "preview1",
    script: {
      interpreter: "/bin/interp",
      prepare: () => {
        prepareCalls++;
        return gate.promise;
      },
    },
  });

  const cache = new ForkPrecommitCache();
  const senderA = createWorkerProcessTransport({ capacity: 4, pid: 10 });
  const senderB = createWorkerProcessTransport({ capacity: 4, pid: 11 });
  const msgA = makeResolveMessage(senderA, "/bin/script", 1, 100);
  const msgB = makeResolveMessage(senderB, "/bin/script", 1, 101);
  let activeA = true;
  let aSettled = false;

  const pA = cache
    .handleResolve(msgA, senderA, 1, {
      registry,
      executableName: "/bin/script",
      active: () => activeA,
    })
    .then(() => {
      aSettled = true;
    });
  const pB = cache.handleResolve(msgB, senderB, 2, {
    registry,
    executableName: "/bin/script",
    active: () => true,
  });

  for (let i = 0; i < 20 && prepareCalls < 2; i++) await Promise.resolve();
  expect(prepareCalls).toBe(2);
  expect(aSettled).toBe(false);

  // Retire image A while shared script prepare() is still held: A's handler settles immediately.
  activeA = false;
  cache.retirePending(1, senderA.pid);
  await pA;
  expect(aSettled).toBe(true);
  expect(readExecCompletion(msgA.completion)?.result).toBe(-ESRCH);

  // Release shared prepare(): sibling B resolves cleanly without being cancelled.
  gate.resolve();
  await pB;
  expect(readExecCompletion(msgB.completion)?.result).toBe(0);
  expect(cache.consume(2, 1, 101)?.module).toBe(interpMod);
});

test("S2a-2 R2-P2 #2: failed shared module load after sole waiter aborts is evicted so the next resolve retries", async () => {
  const registry = new ExecutableRegistry();
  const goodMod = buildWasmFixture("valid");
  const firstAttempt = Promise.withResolvers<WebAssembly.Module>();
  let loadCalls = 0;
  registry.register("/bin/flaky", {
    adapter: "preview1",
    module: () => {
      loadCalls++;
      if (loadCalls === 1) return firstAttempt.promise;
      return Promise.resolve(goodMod);
    },
  });

  const cache = new ForkPrecommitCache();
  const senderA = createWorkerProcessTransport({ capacity: 4, pid: 20 });
  const msgA = makeResolveMessage(senderA, "/bin/flaky", 1, 200);
  let activeA = true;
  const pA = cache.handleResolve(msgA, senderA, 1, {
    registry,
    executableName: "/bin/flaky",
    active: () => activeA,
  });

  for (let i = 0; i < 20 && loadCalls === 0; i++) await Promise.resolve();
  expect(loadCalls).toBe(1);

  // Sole waiter aborts before the shared loader fails.
  activeA = false;
  cache.retirePending(1, senderA.pid);
  await pA;
  expect(readExecCompletion(msgA.completion)?.result).toBe(-ESRCH);

  // Now reject the abandoned first load and flush microtasks.
  firstAttempt.reject(new Error("transient network error"));
  await Promise.resolve();
  await Promise.resolve();

  // The very next live resolve must retry the loader and succeed (no stale cached failure).
  const resolved = await registry.resolve("/bin/flaky", "/");
  expect(loadCalls).toBe(2);
  expect(resolved.kind).toBe("module");
  if (resolved.kind === "module") expect(resolved.module).toBe(goodMod);
});
