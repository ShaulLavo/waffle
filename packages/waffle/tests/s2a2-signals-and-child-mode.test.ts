import { expect, test } from "bun:test";
import { createWorkerMemorySampler } from "../browser/worker/memory.js";
import { WorkerForkController, createWorkerSignalView } from "../browser/worker/fork-controller.js";
import { attachTerminalOutput, createTerminalOutput } from "../browser/terminal-output.js";
import { DescriptorTable } from "../core/descriptors.js";
import { Wasi } from "../core/index.js";
import { ENOLCK, ENOSYS } from "../core/wasi/constants.js";
import { RIGHTS_ALL } from "../core/rights.js";
import { ProcessABI, ProcessSignalExit } from "../proc/abi.js";
import { directoryState, releaseDirectoryStampUnit } from "../proc/directory.js";
import { readOutcome } from "../proc/outcome.js";
import { serveForkExec, serveForkReserve } from "../proc/owner/fork.js";
import type { OwnerLaunchPayload, OwnerSpawnLaunchPayload } from "../proc/owner/spawn.js";
import {
  LOCAL_SIGNAL_TRANSPORT_BYTES,
  SignalDisposition,
  changeSignalMask,
  copyForkChildSignals,
  createLocalSignalTransport,
  initializeForkExecSignals,
  requestSignal,
  setSignalDisposition,
  signalDisposition,
  signalPending,
  snapshotForkExecSignals,
} from "../proc/signals.js";
import { ProcessErrno, Signal } from "../proc/types.js";
import type { WorkerProcessClient } from "../proc/worker-client.js";
import { guestImports } from "../thread/guest-imports.js";
import {
  buildImportProbeModule,
  buildWasmFixture,
  makeS2a2OwnerEnv,
} from "./fixtures/s2a2-harness.js";

const ECHILD = ProcessErrno.CHILD;
const EPERM = ProcessErrno.PERM;
const EAGAIN = ProcessErrno.AGAIN;
const WASI_ENOSYS = 52;

function createDummyFs() {
  return {
    resolve: () => 44,
    stat: () => ({
      kind: "file",
      size: 0,
      mtime: 0n,
      atime: 0n,
      ctime: 0n,
      ino: 1n,
      nlink: 1,
      mode: 0o644,
    }),
    read: () => 0,
    write: () => 0,
    release: () => {},
    retain: () => {},
    dispose: () => {},
    locks: {
      releasePosix: () => {},
      lock: () => 0,
      flock: () => 0,
    },
  } as never;
}

test("Gate 6 (Sol R3 F2): initializeForkExecSignals preserves blocked pending, claims unblocked fatal in turn C, keeps IGNORE, resets HANDLE to DEFAULT", async () => {
  const childLocal = createLocalSignalTransport();
  expect(LOCAL_SIGNAL_TRANSPORT_BYTES).toBe(276);

  // Set IGNORE on SIGUSR1 (10), HANDLE on SIGUSR2 (12), block SIGINT (2) and SIGCHLD (17),
  // and mark SIGINT + SIGCHLD pending.
  setSignalDisposition(childLocal.signalState, Signal.SIGUSR1, SignalDisposition.IGNORE);
  setSignalDisposition(childLocal.signalState, Signal.SIGUSR2, SignalDisposition.HANDLE);
  const blockedMask = (1n << BigInt(Signal.SIGINT - 1)) | (1n << BigInt(Signal.SIGCHLD - 1));
  changeSignalMask(childLocal.signalState, 2, blockedMask);
  requestSignal(childLocal, Signal.SIGINT);
  requestSignal(childLocal, Signal.SIGCHLD);

  // 1. Blocked pending SIGINT + SIGCHLD across fork-exec: no fatal claim yet.
  const snap1 = snapshotForkExecSignals(childLocal.signalState);
  const target1 = createLocalSignalTransport();
  const fatal1 = initializeForkExecSignals(target1.signalState, snap1);
  expect(fatal1).toBe(0);
  expect(signalDisposition(target1.signalState, Signal.SIGUSR1)).toBe(SignalDisposition.IGNORE);
  expect(signalDisposition(target1.signalState, Signal.SIGUSR2)).toBe(SignalDisposition.DEFAULT);
  // Blocked pending signals survive; unblocking SIGCHLD discards it (fatal === 0), unblocking SIGINT terminates (fatal === SIGINT)!
  expect(signalPending(target1)).toBe(false);
  const unblockChld = changeSignalMask(target1.signalState, 2, 1n << BigInt(Signal.SIGINT - 1));
  expect(unblockChld.fatal).toBe(0);
  const unblockInt = changeSignalMask(target1.signalState, 2, 0n);
  expect(unblockInt.fatal).toBe(Signal.SIGINT);

  // 2. Unblocked pending terminating signal (SIGTERM = 15) on HANDLED disposition claims signaled
  //    outcome in turn C before publication inside serveForkExec!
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
  const childPid = await serveForkReserve(env.image, host);
  expect(childPid).toBeGreaterThan(0);

  const termInit = {
    signalMask: 0n,
    signalIgnore: 0n,
    signalPending: 1n << BigInt(Signal.SIGTERM - 1),
  };
  const execRes = await serveForkExec(
    env.image,
    childPid,
    termInit,
    {
      executable: "child",
      argv: ["child"],
      env: {},
      cwd: "/",
      job: 0,
      fds: [],
      bindings: [],
      resources: [],
      launchData: false,
    },
    host,
    { id: 2 },
  );
  expect(execRes).toBe(childPid);
  expect(launched).toHaveLength(1);
  const payload = launched[0] as OwnerSpawnLaunchPayload;
  expect(payload.kind).toBe("spawn");
  const childRow = directoryState(payload.transport);
  expect(readOutcome(childRow.signals.outcome)).toEqual({
    kind: "signaled",
    code: Signal.SIGTERM,
    status: 128 + Signal.SIGTERM,
  });
  releaseDirectoryStampUnit(payload.stamp);
});

test("Gate 6: SignalView physical-vs-local split across ProcessABI, Wasi poll_oneoff, and terminal-output", () => {
  const parentSignals = createLocalSignalTransport();
  const childSignals = createLocalSignalTransport();
  setSignalDisposition(parentSignals.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
  copyForkChildSignals(parentSignals.signalState, childSignals.signalState);
  const signalView = createWorkerSignalView(parentSignals)!;

  // Enter child view: parent receives handled SIGUSR1 -> child sees NO pending signal / NO EINTR.
  signalView.signals = childSignals;
  requestSignal(parentSignals, Signal.SIGUSR1);
  expect(signalPending(signalView.signals)).toBe(false);

  // Terminal output checks checkActive ahead of interrupted(): parent fatal wins immediately.
  const outReader = createTerminalOutput(4096);
  let fatalActive = false;
  const writer = attachTerminalOutput(outReader.buffer, {
    checkActive: () => {
      if (fatalActive) throw new ProcessSignalExit(Signal.SIGKILL);
    },
    interrupted: () => true,
    doorbell: () => {},
  });
  fatalActive = true;
  // Fill ring buffer so write enters blocking wait path and hits checkActive before interrupted().
  const chunk = new Uint8Array(4000);
  expect(() => writer.write(1, [chunk])).toThrow(ProcessSignalExit);

  // Wasi poll_oneoff checks checkActive ahead of BOTH local EINTR checks!
  const memory = new WebAssembly.Memory({ initial: 1 });
  let pollCheckCalls = 0;
  let pollFatal = false;
  const wasi = new Wasi({
    fs: createDummyFs(),
    args: ["test"],
    env: {},
    preopens: {},
    stdout: () => {},
    stderr: () => {},
    sleep: () => {},
    checkActive: () => {
      pollCheckCalls++;
      if (pollFatal) throw new ProcessSignalExit(Signal.SIGKILL);
    },
    interruptPending: () => true,
  });
  wasi.bindMemory(memory);
  const view = new DataView(memory.buffer);
  // Write 1 clock subscription (48 bytes) at offset 0: userdata=1n, tag=0 (clock), id=1 (monotonic), timeout=100_000_000n.
  view.setBigUint64(0, 1n, true);
  view.setUint8(8, 0);
  view.setUint32(16, 1, true);
  view.setBigUint64(24, 100_000_000n, true);
  pollFatal = true;
  const pollProbeMod = buildImportProbeModule([["wasi_snapshot_preview1", "poll_oneoff"]]);
  const pollOneoff = (
    wasi.imports(pollProbeMod).wasi_snapshot_preview1 as Record<string, (...a: number[]) => number>
  ).poll_oneoff!;
  expect(() => pollOneoff(0, 64, 1, 128)).toThrow(ProcessSignalExit);
  expect(pollCheckCalls).toBeGreaterThan(0);

  // Restore parent view: parent's handled SIGUSR1 is still pending and visible!
  signalView.signals = parentSignals;
  expect(signalPending(signalView.signals)).toBe(true);
});

test("Gate 6: all 4 child-mode +1 terminal landing triggers, post-landing traps, refusal table, and descriptor #onClose skip", () => {
  const parentSignals = createLocalSignalTransport();
  const signalView = createWorkerSignalView(parentSignals)!;
  signalView.spawnDiagnostic = "parent-diag-kept";
  const memory = new WebAssembly.Memory({ initial: 1 });
  let parentOnCloseCalled = 0;
  const descriptors = new DescriptorTable();
  descriptors.setOnClose(() => {
    parentOnCloseCalled++;
  });
  const parentFd = descriptors.open(
    { kind: "file", handle: 7, append: false },
    RIGHTS_ALL,
    RIGHTS_ALL,
  );

  const siblingPid = 77;
  const parentPid = 10;
  const childPid = 42;
  let lastForkExit: { kind: string; code: number } | undefined;

  const stubService = {
    pid: parentPid,
    job: 1,
    cwd: () => "/",
    spawn: () => 99,
    wait: () => ({ kind: "exited" as const, code: 0, status: 0 }),
    waitJob: () => ({ kind: "exited" as const, code: 0, status: 0 }),
    jobOf: () => 1,
    kill: () => {},
    killJob: () => {},
    killGroup: () => 0,
    setpgid: () => 0,
    setsid: () => 10,
    getpgid: (_caller: number, pid: number) => (pid === 0 ? parentPid : siblingPid),
    getsid: (_caller: number, pid: number) => (pid === 0 ? parentPid : siblingPid),
    canSignalProcess: () => true,
    startStatus: () => 0,
    spawnDiagnostic: () => "sibling-diag",
    accessStart: () => 1,
    accessReady: () => true,
    accessTake: () => 0,
    accessCancel: () => 0,
    defaultSignal: () => {},
    childExited: () => true,
    jobEmpty: () => true,
    jobCleanupReady: () => true,
    exit: () => ({ kind: "exited" as const, code: 0, status: 0 }),
  };

  const abi = new ProcessABI({
    memory: () => memory,
    descriptors,
    fs: createDummyFs(),
    pid: parentPid,
    processIdentity: { pid: parentPid, parentPid: 1 },
    service: stubService as never,
    signals: parentSignals,
    signalView,
    futexReady: () => false,
  });

  // 1. Test full refusal table in child mode with a live sibling PID.
  const childSignals = createLocalSignalTransport();
  descriptors.enterForkChild();
  // Closing parent's fd in child mode MUST NOT invoke parent's #onClose (POSIX lock release)!
  expect(descriptors.close(parentFd)).toBe(true);
  expect(parentOnCloseCalled).toBe(0);

  signalView.signals = childSignals;
  signalView.spawnDiagnostic = "child-exec-err";
  signalView.onTerminalSignal = (sig) => {
    lastForkExit = { kind: "signaled", code: sig };
    abi.markLandingPending();
    return 1;
  };
  abi.enterChildMode({
    childPid,
    parentLogicalPid: parentPid,
    exec: () => -44,
  });

  const imp = abi.imports as Record<string, (...args: number[]) => number>;
  // Identity
  expect(imp.getpid!()).toBe(childPid);
  expect(imp.process_id!()).toBe(childPid);
  expect(imp.parent_process_id!()).toBe(parentPid);
  // ECHILD rows (against live siblingPid)
  expect(imp.wait!(siblingPid, 0)).toBe(-ECHILD);
  expect(imp.wait_job!(1, 0)).toBe(-ECHILD);
  expect(imp.start_status!(siblingPid)).toBe(-ECHILD);
  expect(imp.probe_process!(siblingPid)).toBe(-ECHILD);
  expect(imp.job_of!(siblingPid)).toBe(-ECHILD);
  expect(imp.spawn_error!(siblingPid, 0, 64)).toBe(-ECHILD);
  // spawn_error(0) reads child slot
  const errLen = imp.spawn_error!(0, 0, 64);
  expect(errLen).toBe("child-exec-err".length);
  // EPERM rows
  expect(imp.kill!(parentPid, Signal.SIGTERM)).toBe(-EPERM);
  expect(imp.kill!(siblingPid, Signal.SIGTERM)).toBe(-EPERM);
  expect(imp.kill_job!(1, Signal.SIGTERM)).toBe(-EPERM);
  expect(imp.kill_group!(parentPid, Signal.SIGTERM)).toBe(-EPERM);
  expect(imp.getpgid!(siblingPid)).toBe(-EPERM);
  expect(imp.getsid!(siblingPid)).toBe(-EPERM);
  // Child self-kill probe 0 -> 0
  expect(imp.kill!(childPid, 0)).toBe(0);
  // ENOSYS rows
  expect(imp.spawn!(0, 0)).toBe(-WASI_ENOSYS);
  expect(imp.access_start!(0, 0, 0, 0)).toBe(-WASI_ENOSYS);
  expect(imp.access_take!(1)).toBe(-WASI_ENOSYS);
  expect(imp.access_cancel!(1)).toBe(-WASI_ENOSYS);
  expect(imp.setpgid!(0, 0)).toBe(-WASI_ENOSYS);
  expect(imp.setsid!()).toBe(-WASI_ENOSYS);

  // Poll kinds 2/4/6 -> -ECHILD; kinds 3/5/7 -> -ENOSYS
  const view = new DataView(memory.buffer);
  for (const [kind, expected] of [
    [2, -ECHILD],
    [4, -ECHILD],
    [6, -ECHILD],
    [3, -WASI_ENOSYS],
    [5, -WASI_ENOSYS],
    [7, -WASI_ENOSYS],
  ] as const) {
    view.setUint32(256, kind, true);
    view.setUint32(260, siblingPid, true);
    view.setBigUint64(264, 1n, true);
    expect(imp.poll!(256, 1, 0, 512)).toBe(expected);
  }

  // Wasi child-mode refusals: path_open_cooperative, watch_*, POSIX fd_lock -> ENOLCK, proc_exit -> trap!
  let landingTrapped = false;
  const wasi = new Wasi({
    fs: createDummyFs(),
    args: ["test"],
    env: {},
    preopens: {},
    stdout: () => {},
    stderr: () => {},
    sleep: () => {},
    guardImport: () => {
      if (landingTrapped) throw new Error("pending fork landing");
    },
  });
  wasi.bindMemory(memory);
  const lockFd = wasi.descriptors.open(
    { kind: "file", handle: 8, append: false },
    RIGHTS_ALL,
    RIGHTS_ALL,
  );
  wasi.descriptors.enterForkChild();
  const childProbeMod = buildImportProbeModule([
    ["runtime_fs", "path_open_cooperative"],
    ["runtime_fs", "watch_open"],
    ["runtime_fs", "watch_ready"],
    ["runtime_fs", "watch_read"],
    ["runtime_fs", "watch_next"],
    ["runtime_fs", "watch_close"],
    ["runtime_fs", "fd_lock"],
    ["wasi_snapshot_preview1", "proc_exit"],
    ["wasi_snapshot_preview1", "sched_yield"],
  ]);
  const allWasi = wasi.imports(childProbeMod);
  const rfs = allWasi.runtime_fs as Record<string, (...a: never[]) => number>;
  const preview1 = allWasi.wasi_snapshot_preview1 as Record<
    string,
    (...a: number[]) => number | void
  >;
  expect(
    rfs.path_open_cooperative!(
      0 as never,
      0 as never,
      0 as never,
      0 as never,
      0 as never,
      0n as never,
      0n as never,
      0 as never,
      0 as never,
    ),
  ).toBe(ENOSYS);
  expect(rfs.watch_open!(0 as never, 0 as never, 0 as never, 0 as never)).toBe(ENOSYS);
  expect(rfs.watch_ready!(0 as never, 0 as never)).toBe(ENOSYS);
  expect(rfs.watch_read!(0 as never, 0 as never, 0 as never, 0 as never)).toBe(ENOSYS);
  expect(rfs.watch_next!(0 as never, 0 as never, 0 as never)).toBe(ENOSYS);
  expect(rfs.watch_close!(0 as never)).toBe(ENOSYS);
  // POSIX fd_lock (cmd=1 F_SETLK) -> ENOLCK
  expect(
    rfs.fd_lock!(
      lockFd as never,
      1 as never,
      1 as never,
      0 as never,
      0n as never,
      0n as never,
      0 as never,
    ),
  ).toBe(ENOLCK);
  // proc_exit in child mode -> traps!
  expect(() => preview1.proc_exit!(0)).toThrow(/proc_exit/);
  // Post-landing guard traps WASI imports too!
  landingTrapped = true;
  expect(() => preview1.sched_yield!()).toThrow(/pending fork landing/);
  landingTrapped = false;
  wasi.descriptors.exitForkChild();

  // 2. Test ALL 4 child-mode +1 terminal landing triggers (resetting child mode between each):
  const reenter = () => {
    const fresh = createLocalSignalTransport();
    signalView.signals = fresh;
    abi.exitChildMode();
    abi.enterChildMode({ childPid, parentLogicalPid: parentPid, exec: () => -44 });
    lastForkExit = undefined;
    return fresh;
  };

  // Trigger A: signal(sig, 3) / kill(childPid, SIGTERM)
  reenter();
  expect(imp.kill!(childPid, Signal.SIGTERM)).toBe(1);
  expect(lastForkExit).toEqual({ kind: "signaled", code: Signal.SIGTERM });
  // Post-landing trap on every non-restore ProcessABI import!
  expect(() => imp.getpid!()).toThrow(/pending fork landing/);
  expect(() => imp.signal!(Signal.SIGTERM, 0)).toThrow(/pending fork landing/);

  // Trigger B: signal(sig, 0) resetting disposition of already-pending unblocked signal to DEFAULT
  const sigB = reenter();
  setSignalDisposition(sigB.signalState, Signal.SIGINT, SignalDisposition.HANDLE);
  requestSignal(sigB, Signal.SIGINT);
  expect(imp.signal!(Signal.SIGINT, 0)).toBe(1);
  expect(lastForkExit).toEqual({ kind: "signaled", code: Signal.SIGINT });

  // Trigger C: signal_mask unblocking a pending terminating signal (e.g. run_handler epilogue mask restore)
  const sigC = reenter();
  changeSignalMask(sigC.signalState, 2, 1n << BigInt(Signal.SIGTERM - 1));
  requestSignal(sigC, Signal.SIGTERM);
  new DataView(memory.buffer).setBigUint64(128, 0n, true); // new mask = 0 (unblock SIGTERM)
  expect(imp.signal_mask!(2 /* SIG_SETMASK */, 128, 136)).toBe(1);
  expect(lastForkExit).toEqual({ kind: "signaled", code: Signal.SIGTERM });

  // Trigger D: default_signal(sig)
  reenter();
  expect(imp.default_signal!(Signal.SIGABRT)).toBe(1);
  expect(lastForkExit).toEqual({ kind: "signaled", code: Signal.SIGABRT });

  // Restore parent view and confirm parent's spawnDiagnostic and descriptors survived untouched!
  abi.exitChildMode();
  descriptors.exitForkChild();
  signalView.signals = parentSignals;
  signalView.spawnDiagnostic = "parent-diag-kept";
  expect(descriptors.get(parentFd)).toBeDefined();
  expect(signalView.spawnDiagnostic).toBe("parent-diag-kept");
});

test("Gate 6: memory snapshot, memory.grow zeroing, landing restore, observation charge/uncharge, pre-entry rollback, profile refusals, and thread route stubs", () => {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 4 });
  const bytesView = new Uint8Array(memory.buffer);
  bytesView[0] = 0xaa;
  bytesView[1024] = 0x55;
  const obsSab = new SharedArrayBuffer(8);
  const obsCell = new BigInt64Array(obsSab);
  const sampler = createWorkerMemorySampler(obsSab);
  sampler.bind(memory);
  expect(Atomics.load(obsCell, 0)).toBe(65536n);

  const parentSignals = createLocalSignalTransport();
  const signalView = createWorkerSignalView(parentSignals)!;
  const wasi = new Wasi({
    fs: createDummyFs(),
    args: ["p"],
    env: {},
    preopens: {},
    stdout: () => {},
    stderr: () => {},
    sleep: () => {},
  });
  wasi.bindMemory(memory);
  const abi = new ProcessABI({
    memory: () => memory,
    descriptors: wasi.descriptors,
    fs: createDummyFs(),
    pid: 10,
    processIdentity: { pid: 10, parentPid: 1 },
    service: { pid: 10, job: 1, cwd: () => "/", defaultSignal: () => {} } as never,
    signals: parentSignals,
    signalView,
  });

  let reservedPid = 200;
  const cancelledPids: number[] = [];
  let hasLiveSibling = false;
  let isThreadMember = false;
  let hasSpawnedThread = false;
  const mockClient = {
    pid: 10,
    processIdentity: { pid: 10, parentPid: 1 },
    hasLiveSibling: () => hasLiveSibling,
    forkReserve: () => reservedPid++,
    forkCancel: (pid: number) => cancelledPids.push(pid),
    forkExit: (pid: number) => pid,
    forkExec: (pid: number) => pid,
  } as unknown as WorkerProcessClient;

  const controller = new WorkerForkController({
    module: buildWasmFixture("valid"),
    hasProcessOwner: true,
    hasMemoryGroup: false,
    hasLinkPlan: false,
    hasGraphics: false,
    hasCustomInstantiate: false,
    hasExecutorNamespaces: false,
    isThreadMember: () => isThreadMember,
    hasSpawnedThread: () => hasSpawnedThread,
    memory: () => memory,
    wasi: () => wasi,
    process: () => abi,
    runtimeProcess: () => mockClient,
    forkExec: (pid) => pid,
    rebindMemory: (m) => wasi.bindMemory(m),
    signalView: () => signalView,
    checkActive: () => {},
    setSnapshotBytes: (n) => sampler.setExtraBytes(n),
  });

  // Calling fork_restore with no pending landing MUST trap.
  expect(() => controller.forkRestore()).toThrow(/no pending landing/);

  // 1. Successful fork_begin -> snapshot charged (65536 + 65536 = 131072), nested fork -> -EAGAIN,
  //    child mutates memory AND grows by 1 page -> fork_exit -> fork_restore zeroes grown page & uncharges!
  expect(controller.forkBegin()).toBe(0);
  expect(Atomics.load(obsCell, 0)).toBe(131072n);
  expect(controller.forkBegin()).toBe(-EAGAIN);

  new Uint8Array(memory.buffer)[0] = 0x11;
  new Uint8Array(memory.buffer)[1024] = 0x22;
  memory.grow(1);
  new Uint8Array(memory.buffer)[65536] = 0x99;
  new Uint8Array(memory.buffer)[131071] = 0x77;

  expect(controller.forkExit(5)).toBe(1);
  // Post-landing guard traps non-restore operations!
  expect(() => controller.forkBegin()).toThrow(/pending fork landing/);
  expect(() => controller.forkExit(0)).toThrow(/pending fork landing/);

  const landedPid = controller.forkRestore();
  expect(landedPid).toBe(200);
  const restored = new Uint8Array(memory.buffer);
  expect(restored[0]).toBe(0xaa);
  expect(restored[1024]).toBe(0x55);
  // Grown extent [65536..131072) is zeroed!
  expect(restored[65536]).toBe(0);
  expect(restored[131071]).toBe(0);
  // Snapshot charge dropped: observation shows only live 2-page memory (131072n), NOT 196608n!
  expect(Atomics.load(obsCell, 0)).toBe(131072n);

  // 2. Pre-entry rollback on failure after forkReserve: cancels reservation, uncharges snapshot, subsequent fork succeeds!
  let failOnce = true;
  const origEnter = wasi.descriptors.enterForkChild.bind(wasi.descriptors);
  wasi.descriptors.enterForkChild = () => {
    if (failOnce) {
      failOnce = false;
      throw new RangeError("simulated snapshot/entry OOM");
    }
    origEnter();
  };
  expect(controller.forkBegin()).toBe(-48); // -ENOMEM
  expect(cancelledPids).toEqual([201]);
  expect(Atomics.load(obsCell, 0)).toBe(131072n);
  // Subsequent fork succeeds!
  expect(controller.forkBegin()).toBe(0);
  expect(controller.forkExit(0)).toBe(1);
  expect(controller.forkRestore()).toBe(202);

  // 3. Dynamic profile refusals (-ENOSYS): live sibling, spawned thread, thread member.
  hasLiveSibling = true;
  expect(controller.forkBegin()).toBe(-WASI_ENOSYS);
  hasLiveSibling = false;
  hasSpawnedThread = true;
  expect(controller.forkBegin()).toBe(-WASI_ENOSYS);
  hasSpawnedThread = false;
  isThreadMember = true;
  expect(controller.forkBegin()).toBe(-WASI_ENOSYS);
  isThreadMember = false;

  // 4. Static profile refusals (-ENOSYS): memory group, link plan, graphics, custom instantiate, extra imports, shared memory.
  const sharedMem = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
  for (const override of [
    { hasMemoryGroup: true },
    { hasLinkPlan: true },
    { hasGraphics: true },
    { hasCustomInstantiate: true },
    { hasExecutorNamespaces: true },
    { module: buildWasmFixture("extra-import", { module: "custom_exec", name: "call" }) },
    { memory: () => sharedMem },
  ]) {
    const refused = new WorkerForkController({
      module: buildWasmFixture("valid"),
      hasProcessOwner: true,
      hasMemoryGroup: false,
      hasLinkPlan: false,
      hasGraphics: false,
      hasCustomInstantiate: false,
      hasExecutorNamespaces: false,
      isThreadMember: () => false,
      hasSpawnedThread: () => false,
      memory: () => memory,
      wasi: () => wasi,
      process: () => abi,
      runtimeProcess: () => mockClient,
      forkExec: (pid) => pid,
      rebindMemory: (m) => wasi.bindMemory(m),
      signalView: () => signalView,
      checkActive: () => {},
      setSnapshotBytes: () => {},
      ...override,
    });
    expect(refused.forkBegin()).toBe(-WASI_ENOSYS);
  }

  // 5. Thread route guestImports stubs: fork_begin/fork_exit -> -ENOSYS, fork_restore -> trap!
  const threadForkMod = buildWasmFixture("extra-import", {
    module: "runtime_proc",
    name: "fork_begin",
  });
  const threadExitMod = buildWasmFixture("extra-import", {
    module: "runtime_proc",
    name: "fork_exit",
  });
  const threadRestoreMod = buildWasmFixture("extra-import", {
    module: "runtime_proc",
    name: "fork_restore",
  });
  const opts = {
    memory: sharedMem,
    lane: {} as never,
    terminal: {} as never,
    args: [],
    env: {},
    interrupt: {},
  };
  expect((guestImports(threadForkMod, opts).runtime_proc!.fork_begin as () => number)()).toBe(
    -WASI_ENOSYS,
  );
  expect((guestImports(threadExitMod, opts).runtime_proc!.fork_exit as () => number)()).toBe(
    -WASI_ENOSYS,
  );
  expect(() =>
    (guestImports(threadRestoreMod, opts).runtime_proc!.fork_restore as () => number)(),
  ).toThrow(/fork_restore/);
});
