import { expect, test } from "bun:test";
import { GroupAdmission } from "../browser/process-broker/group-admission.js";
import { SpawnReceipts } from "../browser/process-broker/spawn-receipts.js";
import { DescriptorTable } from "../core/descriptors.js";
import { controlStore } from "../proc/control.js";
import {
  DIRECTORY_MAX_ACTIVE,
  DIRECTORY_MAX_INTENT,
  beginDirectoryAdmission,
  collectDirectoryProcess,
  createDirectoryLifetime,
  directoryState,
  findDirectoryJob,
  releaseDirectoryStampUnit,
  reserveDirectoryProcess,
} from "../proc/directory.js";
import { readOutcome, startStatus } from "../proc/outcome.js";
import { serveForkExec, serveForkExit, serveForkReserve } from "../proc/owner/fork.js";
import {
  serveSpawn,
  type OwnerLaunchPayload,
  type OwnerPresetOutcomePayload,
  type OwnerSpawnLaunchPayload,
} from "../proc/owner/spawn.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessSupervisor } from "../proc/supervisor.js";
import { ProcessTable } from "../proc/table.js";
import { ProcessErrno, ProcessError } from "../proc/types.js";
import { WorkerProcessBroker } from "../proc/worker-broker.js";
import {
  admissionWordView,
  createS2a2KernelEnv,
  makeS2a2OwnerEnv,
  packAdmission,
  readAdmission,
} from "./fixtures/s2a2-harness.js";

const EMPTY_FORK_SIGNALS = { signalMask: 0n, signalIgnore: 0n, signalPending: 0n };

function makeSpawnReq(executable = "child") {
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

test("Gate 3 (Sol R3 F1): BOTH intent-limit and active-limit exhaustion allow reserved FORK_EXIT, single waitpid reap, and clean GroupAdmission seal", async () => {
  for (const mode of ["intent-limit", "active-limit"] as const) {
    const env = makeS2a2OwnerEnv({ capacity: 8 });
    const dir = env.root.directory;
    const view = admissionWordView(dir);

    // Push directory right up to the saturation ceiling (leaving room for FORK_RESERVE + one FORK_EXEC attempt).
    const initialIntent = mode === "intent-limit" ? DIRECTORY_MAX_INTENT - 2n : 0n;
    const initialActive = mode === "active-limit" ? DIRECTORY_MAX_ACTIVE - 2n : 0n;
    Atomics.store(view, 0, packAdmission(initialIntent, 0n, initialActive));

    const launched: OwnerLaunchPayload[] = [];
    let failAtPrepared = true;
    const host = {
      launch: (payload: OwnerLaunchPayload) => launched.push(payload),
      report: (error: unknown) => {
        throw error;
      },
      fault: (error: unknown) => {
        throw error;
      },
      barrier: async (step: string) => {
        if (step === "prepared" && failAtPrepared) {
          throw new ProcessError(ProcessErrno.AGAIN, "simulated prepared barrier failure");
        }
      },
    };

    // 1. FORK_RESERVE reserves its terminal credit (reserved = 1n).
    const childPid = await serveForkReserve(env.image, host);
    expect(childPid).toBeGreaterThan(0);
    expect(readAdmission(dir).reserved).toBe(1n);

    // 2. Failed FORK_EXEC at "prepared" barrier consumes the last unreserved slot then refunds active,
    //    leaving intent saturated in intent-limit mode while keeping reserved === 1n.
    const execFail = await serveForkExec(
      env.image,
      childPid,
      EMPTY_FORK_SIGNALS,
      makeSpawnReq("missing"),
      host,
      { id: 2 },
    );
    expect(execFail).toBe(-ProcessErrno.AGAIN);
    expect(readAdmission(dir).reserved).toBe(1n);
    failAtPrepared = false;

    // 3. Saturate remaining unreserved headroom so unrelated spawn fails NOTSUP.
    if (mode === "intent-limit") {
      // intent (MAX_INTENT - 1) + reserved (1) === MAX_INTENT -> saturated!
      expect(readAdmission(dir).intent + readAdmission(dir).reserved).toBe(DIRECTORY_MAX_INTENT);
    } else {
      // Saturate active to MAX_ACTIVE - 1 so reserved (1) + active (MAX_ACTIVE - 1) === MAX_ACTIVE.
      Atomics.store(view, 0, packAdmission(0n, 1n, DIRECTORY_MAX_ACTIVE - 1n));
    }

    const unrelated = await serveSpawn(env.image, makeSpawnReq("other"), host, { id: 3 });
    expect(unrelated).toBe(-ProcessErrno.NOTSUP);

    // Idle GroupAdmission.commit MUST defer (return false) while reserved > 0n,
    // and replacement-exec (beginDirectoryAdmission) fails with terminal NOTSUP when saturated!
    const groupAdmission = new GroupAdmission(
      () => true,
      () => {},
      (error) => {
        throw error;
      },
    );
    expect(() => beginDirectoryAdmission(dir)).toThrow(ProcessError);
    expect(groupAdmission.commit(dir)).toBe(false);

    // 4. Child _exit (FORK_EXIT) MUST still succeed using its reserved terminal credit!
    const exitRes = await serveForkExit(env.image, childPid, "exited", 19, host, { id: 4 });
    expect(exitRes).toBe(childPid);
    expect(launched).toHaveLength(1);
    const preset = launched[0] as OwnerPresetOutcomePayload;
    expect(preset.kind).toBe("preset-outcome");
    expect(readAdmission(dir).reserved).toBe(0n);

    // Pause before page receipt: startStatus is 0 (STARTED = 1), wait not confirmed yet.
    const childState = directoryState(preset.handle);
    expect(startStatus(childState.signals.outcome)).toBe(0);

    // 5. Wire real WorkerProcessBroker + SpawnReceipts to settle preset-outcome.
    const table = new ProcessTable();
    const registry = new ExecutableRegistry();
    const supervisor = new ProcessSupervisor({
      table,
      registry,
      launch: () => {
        throw new Error("preset-outcome must never launch a Worker");
      },
    });
    const broker = new WorkerProcessBroker({
      supervisor: async () => supervisor,
      codec: {
        export: () => {
          throw new Error("unused");
        },
        import: () => {
          throw new Error("unused");
        },
        discard: () => {},
      },
    });
    broker.adoptRoot(env.root);
    supervisor.createRoot({
      pid: env.root.pid,
      job: directoryState(env.root).job,
      cwd: "/",
      outcome: directoryState(env.root).signals.outcome,
      interrupt: directoryState(env.root).signals.interrupt,
      requestedSignal: directoryState(env.root).signals.requestedSignal,
      signalState: directoryState(env.root).signals.signalState,
      observation: env.root,
    });
    const receipts = new SpawnReceipts({
      filesystem: {} as never,
      template: () => undefined,
      open: () => true,
      allocateLifetime: (d, p) => createDirectoryLifetime(d, p),
      admitPresetOutcome: (handle, outcome, stamp, untrack, open) =>
        broker.admitPresetOutcome(handle, outcome, stamp, untrack, open),
      admit: () => Promise.resolve(),
      executableName: (_p, e) => e,
      remembers: () => false,
      registered: (p) => broker.hasBinding(p),
      join: () => Promise.resolve(undefined),
      bindPipe: () => {
        throw new Error("unused");
      },
      releasePipe: () => {},
      releaseTtyTransfer: () => {},
      rollback: () => Promise.resolve(),
      handedOut: () => false,
      report: (error) => {
        throw error;
      },
    });
    receipts.receive(preset);
    await receipts.admitted(childPid);

    // Single waitpid reap succeeds; second collect throws ECHILD / collected.
    const reaped = collectDirectoryProcess(preset.handle);
    expect(reaped).toEqual({ kind: "exited", code: 19, status: 19 });
    expect(() => collectDirectoryProcess(preset.handle)).toThrow();

    // 6. Drain simulated external active units (in active-limit mode) and verify GroupAdmission seals cleanly!
    if (mode === "active-limit") {
      Atomics.store(view, 0, packAdmission(0n, 0n, 0n));
    }
    expect(groupAdmission.commit(dir)).toBe(true);
    if (mode === "intent-limit") {
      expect(() => beginDirectoryAdmission(dir)).toThrow(ProcessError);
    }
    groupAdmission.close();

    broker.dispose();
    supervisor.dispose();
  }
});

test("Gate 5: canonical exact-table staging preserves non-CLOEXEC fd 4, and failure after STAGE_CONTEXT leaves live child cwd and CLOEXEC fds intact", async () => {
  const kenv = await createS2a2KernelEnv();
  try {
    const caller = { pid: 1, uid: 0, gid: 0, umask: 0o022 };
    const parent = kenv.attachGuest(caller);
    const auth = await kenv.attachAuthority();
    const env = makeS2a2OwnerEnv({ vfsPid: 1, vfsLaneId: parent.laneId });
    await parent.client.mkdir("/sub");
    const pre0 = await parent.client.open("/cloexec.txt", { access: "readwrite", create: true });
    await parent.client.closeFd(pre0);
    const pre1 = await parent.client.open("/keep.txt", { access: "readwrite", create: true });
    await parent.client.closeFd(pre1);

    let failAtCloned = true;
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
      barrier: async (step: string) => {
        if (step === "cloned" && failAtCloned) {
          throw new ProcessError(ProcessErrno.AGAIN, "fail after STAGE_CONTEXT");
        }
      },
    };

    // Pre-open fds 0, 1, 2 on parent so child opens fd 3 (CLOEXEC) and fd 4 (kept).
    for (let i = 0; i < 3; i++) {
      await parent.client.open(`/stdio-${i}.txt`, { access: "readwrite", create: true });
    }
    const childPid = await serveForkReserve(env.image, host);
    expect(childPid).toBeGreaterThan(0);
    const childCtx = env.image.activeChildContext!;

    // In child context (via live parent lane): chdir /sub, open fd 3 with CLOEXEC, open fd 4 without CLOEXEC.
    await parent.client.chdir("/sub");
    const fdCloexec = await parent.client.open("/cloexec.txt", { access: "read", cloexec: true });
    const fdKeep = await parent.client.open("/keep.txt", { access: "readwrite" });
    expect(fdCloexec).toBe(3);
    expect(fdKeep).toBe(4);

    // 1. FORK_EXEC fails at "cloned" barrier (after STAGE_CONTEXT): child context MUST stay completely intact!
    const failedExec = await serveForkExec(
      env.image,
      childPid,
      EMPTY_FORK_SIGNALS,
      makeSpawnReq("retry-me"),
      host,
      { id: 2 },
    );
    expect(failedExec).toBe(-ProcessErrno.AGAIN);
    expect(env.image.forkReservation?.pid).toBe(childPid);
    expect(env.image.activeChildContext?.childContextKey).toBe(childCtx.childContextKey);
    // Child cwd is STILL "/sub" and CLOEXEC fd 3 is STILL open in the live child context!
    expect(new TextDecoder().decode(await parent.client.getcwd())).toBe("/sub");
    const liveChildCtx = kenv.processTable.getByContextKey(childCtx.childContextKey)!;
    expect(liveChildCtx.fds.get(fdCloexec)).toBeDefined();
    expect(liveChildCtx.fds.get(fdKeep)).toBeDefined();

    // 2. Retry FORK_EXEC succeeds: staged successor drops CLOEXEC fd 3, places implicit preopen at 3, and keeps fd 4 at 4!
    failAtCloned = false;
    const okExec = await serveForkExec(
      env.image,
      childPid,
      EMPTY_FORK_SIGNALS,
      {
        ...makeSpawnReq("succeed"),
        bindings: [
          { fd: 3, reference: 0, rightsBase: 0xffffffffn, rightsInheriting: 0n },
          { fd: 4, reference: 1, rightsBase: 0xffffffffn, rightsInheriting: 0n },
        ],
        resources: [
          { kind: "vfs", resource: "file", kernelFd: 3 },
          { kind: "vfs", resource: "file", kernelFd: 4 },
        ],
        stagePreopens: [{ path: "/", guestPath: "/" }],
      },
      host,
      { id: 3 },
    );
    expect(okExec).toBe(childPid);
    expect(launched).toHaveLength(1);
    const spawnPayload = launched[0] as OwnerSpawnLaunchPayload;
    expect(spawnPayload.kind).toBe("spawn");
    expect(spawnPayload.retiresChildContextKey).toBe(childCtx.childContextKey);
    const preopenBinding = spawnPayload.transport.bindings.find((b) => b.preopen === "/");
    expect(preopenBinding?.fd).toBe(3);
    const keptBinding = spawnPayload.transport.bindings.find((b) => b.fd === 4);
    expect(keptBinding).toBeDefined();
    expect(keptBinding?.preopen).toBeUndefined();
    releaseDirectoryStampUnit(spawnPayload.stamp);

    // Active child context retired cleanly before DONE.
    expect(env.image.activeChildContext).toBeUndefined();
    expect(kenv.processTable.listForkChildrenByAuthority(auth.laneId)).toHaveLength(0);
  } finally {
    await kenv.dispose();
  }
});

async function setupReservedForkInKernel() {
  const kenv = await createS2a2KernelEnv();
  const caller = { pid: 1, uid: 0, gid: 0, umask: 0o022 };
  const parent = kenv.attachGuest(caller);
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
  const childPid = await serveForkReserve(env.image, host);
  expect(childPid).toBeGreaterThan(0);
  return { kenv, parent, auth, env, childPid };
}

test("Gate 5: owner-loss fenceSpawnLane sweeps active fork child contexts while keeping parent slotTableSab until exitProcess", async () => {
  const { kenv, auth } = await setupReservedForkInKernel();
  try {
    expect(kenv.processTable.listForkChildrenByAuthority(auth.laneId)).toHaveLength(1);

    // Owner dies -> page fences authority lane BEFORE parent process exits.
    await kenv.spawns.handle({ id: 0, type: "fenceSpawnLane", laneId: auth.laneId }, 0);
    // At fence ack, ALL active fork child contexts for that authority lane are gone!
    expect(kenv.processTable.listForkChildrenByAuthority(auth.laneId)).toHaveLength(0);
    // Parent process record still exists until exitProcess(parentVfsPid) runs!
    expect(kenv.processTable.getProcess(1)).toBeDefined();
    await kenv.processTable.exitProcess(1);
    expect(kenv.processTable.getProcess(1)).toBeUndefined();
  } finally {
    await kenv.dispose();
  }
});

test("Gate 5: closing parent job (lifetime === 3) delivers SIGKILL to parent before -ESRCH on FORK_EXIT and blocks FORK_EXEC cleanly", async () => {
  for (const op of ["exit", "exec"] as const) {
    const env = makeS2a2OwnerEnv({ capacity: 8 });
    const dir = env.root.directory;
    // Create a child process in a caller-fatal job owned by root so we can set job lifetime === 3!
    const childRow = reserveDirectoryProcess(
      env.root,
      env.identities.pid(),
      env.root.pid,
      env.identities.job(),
      env.root.pid,
      undefined,
      true,
      "caller-fatal",
    );
    const childImage = {
      ...env.image,
      handle: { directory: dir, slot: childRow.slot, pid: childRow.pid },
    };
    const host = {
      launch: () => {
        throw new Error("closing job must not publish launch payload");
      },
      report: (error: unknown) => {
        throw error;
      },
      fault: (error: unknown) => {
        throw error;
      },
    };

    const forkPid = await serveForkReserve(childImage, host);
    expect(forkPid).toBeGreaterThan(0);

    // Mark parent's job lifetime = 3 (closing).
    const job = findDirectoryJob(dir, directoryState(childRow).job)!;
    controlStore(job.lifetime, 0, 3);

    if (op === "exit") {
      const res = await serveForkExit(childImage, forkPid, "exited", 0, host, { id: 2 });
      expect(res).toBe(-ProcessErrno.SRCH);
      // Parent was synchronously killed with SIGKILL before -ESRCH returned!
      expect(readOutcome(directoryState(childRow).signals.outcome)).toEqual({
        kind: "signaled",
        code: 9,
        status: 137,
      });
      expect(readAdmission(dir).active).toBe(0n);
      expect(readAdmission(dir).reserved).toBe(0n);
    } else {
      const res = await serveForkExec(
        childImage,
        forkPid,
        EMPTY_FORK_SIGNALS,
        makeSpawnReq("blocked"),
        host,
        { id: 2 },
      );
      expect(res).toBeLessThan(0);
      expect(readAdmission(dir).active).toBe(0n);
    }
  }
});

test("Gate 5: attachSpawned with retiresChildContextKey retires active child context immediately", async () => {
  const { kenv, parent, auth, env } = await setupReservedForkInKernel();
  try {
    const childCtx = env.image.activeChildContext!;
    expect(kenv.processTable.listForkChildrenByAuthority(auth.laneId)).toHaveLength(1);

    // Simulating exitProcess / attachSpawnedLane retiring child context before FORK_EXIT_CHILD!
    await kenv.spawns.handle(
      {
        type: "exitProcess",
        pid: 9999,
        retiresChildContextKey: childCtx.childContextKey,
      },
      0,
    );
    expect(kenv.processTable.listForkChildrenByAuthority(auth.laneId)).toHaveLength(0);
    // Second call (from owner's FORK_EXIT_CHILD) succeeds idempotently.
    await auth.kernel.forkExitChild(parent.laneId, childCtx.childContextKey, "exec-commit");
    expect(kenv.processTable.listForkChildrenByAuthority(auth.laneId)).toHaveLength(0);

    const dt = new DescriptorTable();
    expect(dt.inForkChild).toBe(false);
  } finally {
    await kenv.dispose();
  }
});

test("FORK_EXEC exactDescriptors unifies onto S1c exact-table staging, cwdContext, and deferred-tty viaCtty", async () => {
  const kenv = await createS2a2KernelEnv();
  try {
    const caller = { pid: 1, uid: 0, gid: 0, umask: 0o022 };
    const parent = kenv.attachGuest(caller);
    const auth = await kenv.attachAuthority();
    await parent.client.mkdir("/sub", 0o755);
    const createdCloexec = await parent.client.open("/cloexec.txt", {
      access: "readwrite",
      create: true,
    });
    await parent.client.closeFd(createdCloexec);
    const createdKeep = await parent.client.open("/keep.txt", {
      access: "readwrite",
      create: true,
    });
    await parent.client.closeFd(createdKeep);
    for (let i = 0; i < 3; i++) {
      await parent.client.open(`/stdio-${i}.txt`, { access: "readwrite", create: true });
    }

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

    const ttyCaller = {
      imageKey: env.image.key,
      pid: env.image.handle.pid,
      logicalPid: env.image.handle.pid,
      pgid: env.image.handle.pid,
      sid: env.image.handle.pid,
      uid: 0,
      gid: 0,
      groups: [],
    };
    const master = env.image.root.ttys.openPtmx(ttyCaller, 0);
    const unlockPayload = new Uint8Array(4);
    env.image.root.ttys.ioctl(ttyCaller, master.endpointId, 0x40045431, 0, unlockPayload);
    const slave = env.image.root.ttys.openPeerByMaster(ttyCaller, master.endpointId, 0);

    const childPid = await serveForkReserve(env.image, host);
    expect(childPid).toBeGreaterThan(0);
    const childCtx = env.image.activeChildContext!;

    await parent.client.chdir("/sub");
    const fdCloexec = await parent.client.open("/cloexec.txt", { access: "read", cloexec: true });
    const fdKeep = await parent.client.open("/keep.txt", { access: "readwrite" });
    const fdRoot = await parent.client.open("/", { access: "read", directory: true });
    expect(fdCloexec).toBe(3);
    expect(fdKeep).toBe(4);
    expect(fdRoot).toBe(5);

    const okExec = await serveForkExec(
      env.image,
      childPid,
      EMPTY_FORK_SIGNALS,
      {
        ...makeSpawnReq("exact-fork-exec"),
        exactDescriptors: true,
        bindings: [
          { fd: 3, reference: 0, rightsBase: 0x3_3fff_ffffn, rightsInheriting: 0n, cloexec: true },
          { fd: 4, reference: 1, rightsBase: 0x3_3fff_ffffn, rightsInheriting: 0n },
          {
            fd: 5,
            reference: 2,
            rightsBase: 0x3_3fff_ffffn,
            rightsInheriting: 0x3_3fff_ffffn,
            preopen: "/",
          },
          { fd: 6, reference: 3, rightsBase: 0x3_3fff_ffffn, rightsInheriting: 0n },
        ],
        resources: [
          { kind: "vfs", resource: "file", kernelFd: fdCloexec },
          { kind: "vfs", resource: "file", kernelFd: fdKeep },
          { kind: "vfs", resource: "directory", kernelFd: fdRoot },
          {
            kind: "tty",
            role: "slave",
            slot: slave.slot,
            generation: slave.generation,
            endpointId: slave.endpointId,
            viaCtty: true,
          },
        ],
      },
      host,
      { id: 2 },
    );

    expect(okExec).toBe(childPid);
    expect(launched).toHaveLength(1);
    const payload = launched[0] as OwnerSpawnLaunchPayload;
    expect(payload.kind).toBe("spawn");
    expect(payload.retiresChildContextKey).toBe(childCtx.childContextKey);
    expect(payload.cwdStaged).toBe(true);
    expect(payload.transport.exactDescriptors).toBe(true);
    expect(payload.transport.cwd).toBe("/sub");
    expect(payload.request.cwd).toBe("/sub");
    expect(payload.request.cwdContext).toEqual({ pid: payload.vfsPid });
    expect(payload.request.unresolvedCwd).toBeUndefined();
    expect(payload.transport.bindings.map((b) => b.fd)).toEqual([3, 4, 6]);
    expect(payload.transport.bindings.find((b) => b.fd === 3)?.preopen).toBe("/");
    const ttyBinding = payload.transport.bindings.find((b) => b.fd === 6)!;
    const ttyResource = payload.transport.resources[ttyBinding.reference] as {
      readonly kind: string;
      readonly viaCtty?: boolean;
      readonly transferId?: number;
    };
    expect(ttyResource.kind).toBe("tty");
    expect(ttyResource.viaCtty).toBe(true);
    if (ttyResource.transferId !== undefined) {
      env.image.root.ttys.releaseTransfer(ttyResource.transferId);
    }
    releaseDirectoryStampUnit(payload.stamp);
    expect(env.image.activeChildContext).toBeUndefined();
    expect(kenv.processTable.listForkChildrenByAuthority(auth.laneId)).toHaveLength(0);
  } finally {
    await kenv.dispose();
  }
});
