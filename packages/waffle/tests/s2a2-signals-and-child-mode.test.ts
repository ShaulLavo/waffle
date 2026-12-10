import { expect, test } from "bun:test";
import { forkImportSignatures } from "../../../tools/program-fork-wasm.ts";
import { createWorkerMemorySampler } from "../browser/worker/memory.js";
import { WorkerForkController, createWorkerSignalView } from "../browser/worker/fork-controller.js";
import { createStandaloneProcImports } from "../browser/worker/standalone-proc-imports.js";
import { SignalDispatcher } from "../proc/abi/signal-dispatcher.js";
import { attachTerminalOutput, createTerminalOutput } from "../browser/terminal-output.js";
import { DescriptorTable, type Stream } from "../core/descriptors.js";
import { EINTR, EIO } from "../core/control/errno.js";
import { Wasi } from "../core/index.js";
import { ENOLCK, ENOSYS } from "../core/wasi/constants.js";
import { RIGHTS_ALL } from "../core/rights.js";
import { rewriteInterrupts } from "../interrupt/rewriter.js";
import { ProcessABI, ProcessSignalExit } from "../proc/abi.js";
import {
  directoryState,
  releaseDirectoryStampUnit,
  reserveDirectoryProcess,
} from "../proc/directory.js";
import { claimOutcome, readOutcome } from "../proc/outcome.js";
import { serveForkExec, serveForkReserve } from "../proc/owner/fork.js";
import { OWNER_DOORBELL_BYTES, allocateOwnerRequestArea } from "../proc/owner/lane.js";
import {
  encodeOwnerForkExec,
  encodeOwnerSetpgid,
  writeOwnerForkCancelFixed,
  writeOwnerForkReserveFixed,
} from "../proc/owner/request-codec.js";
import type { OwnerLaunchPayload, OwnerSpawnLaunchPayload } from "../proc/owner/spawn.js";
import {
  LOCAL_SIGNAL_TRANSPORT_BYTES,
  SignalDisposition,
  SignalMaskHow,
  changeSignalMask,
  copyForkChildSignals,
  createLocalSignalTransport,
  initializeForkExecSignals,
  requestSignal,
  setSignalDisposition,
  signalDisposition,
  signalPending,
  snapshotForkExecSignals,
  SignalClaim,
} from "../proc/signals.js";
import { bindWorkerTtyTransport } from "../proc/tty/client.js";
import {
  decodeTtyEndpointReply,
  encodeOwnerTtyIoctl,
  encodeOwnerTtyOpenPeer,
  encodeOwnerTtyOpenSlave,
  encodeOwnerTtyOpenpt,
  encodeOwnerTtyRead,
  encodeOwnerTtyWrite,
} from "../proc/tty/endpoint.js";
import {
  TERMIOS_BYTES,
  TermiosLFlag,
  decodeTermios,
  encodeTermios,
  TtyIoctl,
  allocateTtyTable,
} from "../proc/tty/table.js";
import { ProcessErrno, ProcessError, Signal } from "../proc/types.js";
import {
  WorkerProcessClient,
  createWorkerProcessTransport,
  workerProcessState,
} from "../proc/worker-client.js";
import { guestImports } from "../thread/guest-imports.js";
import {
  buildImportProbeModule,
  buildWasmFixture,
  makeS2a2OwnerEnv,
  mountS2a2OwnerService,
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
    retain: (handle: number) => handle,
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
  const init1 = initializeForkExecSignals(target1.signalState, snap1);
  expect(init1).toEqual({ fatal: 0, stop: 0 });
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
  const writer = attachTerminalOutput(outReader.connection, {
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
    execAccessSync: () => 0,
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
  expect(imp.waitid!(1, siblingPid, 4, 0)).toBe(-ECHILD);
  expect(imp.wait_job!(1, 0)).toBe(-ECHILD);
  expect(imp.start_status!(siblingPid)).toBe(-ECHILD);
  expect(imp.probe_process!(siblingPid)).toBe(-ECHILD);
  expect(imp.job_of!(siblingPid)).toBe(-ECHILD);
  expect(imp.spawn_error!(siblingPid, 0, 64)).toBe(-ECHILD);
  // spawn_error(0) reads child slot
  const errLen = imp.spawn_error!(0, 0, 64);
  expect(errLen).toBe("child-exec-err".length);
  // EPERM rows (including non-self target with invalid signal -> EPERM takes precedence over EINVAL)
  expect(imp.kill!(parentPid, Signal.SIGTERM)).toBe(-EPERM);
  expect(imp.kill!(siblingPid, Signal.SIGTERM)).toBe(-EPERM);
  expect(imp.kill!(-1, 999)).toBe(-EPERM);
  expect(imp.kill!(-childPid, 999)).toBe(-EPERM);
  expect(imp.kill!(parentPid, 999)).toBe(-EPERM);
  expect(imp.kill!(siblingPid, 999)).toBe(-EPERM);
  expect(imp.kill_job!(1, Signal.SIGTERM)).toBe(-EPERM);
  expect(imp.kill_job!(1, 999)).toBe(-EPERM);
  expect(imp.kill_group!(parentPid, Signal.SIGTERM)).toBe(-EPERM);
  expect(imp.kill_group!(parentPid, 999)).toBe(-EPERM);
  expect(imp.getpgid!(siblingPid)).toBe(-EPERM);
  expect(imp.getsid!(siblingPid)).toBe(-EPERM);
  // Child self-kill: probe 0 -> 0, invalid signal -> EINVAL
  expect(imp.kill!(childPid, 0)).toBe(0);
  expect(imp.kill!(childPid, 999)).toBe(-ProcessErrno.INVAL);
  // ENOSYS rows
  expect(imp.spawn!(0, 0)).toBe(-WASI_ENOSYS);
  expect(imp.exec_access!(0, 0, 0, 0)).toBe(-WASI_ENOSYS);
  expect(imp.setpgid!(0, 0)).toBe(-WASI_ENOSYS);
  expect(imp.setsid!()).toBe(-WASI_ENOSYS);

  // Poll kinds 2/4/6 -> -ECHILD; kinds 3/7 -> -ENOSYS; retired kind 5 -> -EINVAL
  const view = new DataView(memory.buffer);
  for (const [kind, expected] of [
    [2, -ECHILD],
    [4, -ECHILD],
    [6, -ECHILD],
    [3, -WASI_ENOSYS],
    [5, -ProcessErrno.INVAL],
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

  // Restore parent view and confirm parent's spawnDiagnostic, descriptors, and kill signal validation survived!
  abi.exitChildMode();
  descriptors.exitForkChild();
  signalView.signals = parentSignals;
  signalView.spawnDiagnostic = "parent-diag-kept";
  expect(descriptors.get(parentFd)).toBeDefined();
  expect(signalView.spawnDiagnostic).toBe("parent-diag-kept");
  expect(imp.kill!(siblingPid, 999)).toBe(-ProcessErrno.INVAL);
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

function wasmSection(id: number, body: readonly number[]): number[] {
  return [id, body.length].concat(body);
}

function wasmStr(value: string): number[] {
  const bytes = Array.from(new TextEncoder().encode(value));
  return [bytes.length].concat(bytes);
}

/** Build a minimal Wasm module with Wasm EH try_table/throw landing and a post-exit loop. */
function buildForkLandingWasmBytes(): Uint8Array {
  // Types: 0: () -> i32, 1: (i32) -> i32, 2: () -> ()
  const types = wasmSection(1, [3, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 0, 0]);
  // Imports: 0: runtime_proc.fork_begin (type 0), 1: fork_exit (type 1), 2: fork_restore (type 0)
  const imp0 = wasmStr("runtime_proc").concat(wasmStr("fork_begin"), [0, 0]);
  const imp1 = wasmStr("runtime_proc").concat(wasmStr("fork_exit"), [0, 1]);
  const imp2 = wasmStr("runtime_proc").concat(wasmStr("fork_restore"), [0, 0]);
  const imports = wasmSection(2, [3].concat(imp0, imp1, imp2));
  // Defined functions:
  // 3: _start (type 2), 4: land (type 0), 5: loop_after_exit (type 0),
  // 6: throw_helper (type 2), 7: restore_helper (type 0), 8: land_multi (type 0)
  const funcs = wasmSection(3, [6, 2, 0, 0, 2, 0, 0]);
  const memory = wasmSection(5, [1, 0, 1]);
  // Tag section (13): 1 tag, attribute 0, type 2 (() -> ())
  const tags = wasmSection(13, [1, 0, 2]);
  const expMem = wasmStr("memory").concat([2, 0]);
  const expStart = wasmStr("_start").concat([0, 3]);
  const expLand = wasmStr("land").concat([0, 4]);
  const expLoop = wasmStr("loop_after_exit").concat([0, 5]);
  const expLandMulti = wasmStr("land_multi").concat([0, 8]);
  const exportsSec = wasmSection(7, [5].concat(expMem, expStart, expLand, expLoop, expLandMulti));

  const startBody = [0, 0x0b];
  // block void (try_table void (catch 0 0) call 0; drop; i32.const 0; call 1; drop; throw 0; end; i32.const -1; return) end; call 2; end
  const landBody = [
    0,
    0x02,
    0x40, // block void ($caught)
    0x1f,
    0x40,
    1,
    0x00,
    0,
    0, // try_table void (1 catch: tag 0 -> label 0)
    0x10,
    0, // call fork_begin
    0x1a, // drop
    0x41,
    0, // i32.const 0
    0x10,
    1, // call fork_exit
    0x1a, // drop
    0x08,
    0, // throw tag 0
    0x0b, // end try_table
    0x41,
    0x7f, // i32.const -1
    0x0f, // return
    0x0b, // end block
    0x10,
    2, // call fork_restore
    0x0b, // end func
  ];
  // call 0; drop; i32.const 0; call 1; drop; loop void; br 0; end; i32.const 0; end
  const loopBody = [
    0,
    0x10,
    0,
    0x1a,
    0x41,
    0,
    0x10,
    1,
    0x1a,
    0x03,
    0x40, // loop void
    0x0c,
    0, // br 0
    0x0b, // end loop
    0x41,
    0,
    0x0b,
  ];
  // Helper 6: throws tag 0 (mirrors __waffle_fork_longjmp -> longjmp -> __wasm_longjmp).
  const throwHelperBody = [0, 0x08, 0, 0x0b];
  // Helper 7: calls fork_restore (mirrors __waffle_fork(1)).
  const restoreHelperBody = [0, 0x10, 2, 0x0b];
  // Multi-function landing 8: fork_begin -> fork_exit -> call throw_helper -> catch -> call restore_helper.
  const landMultiBody = [
    0,
    0x02,
    0x40, // block void ($caught)
    0x1f,
    0x40,
    1,
    0x00,
    0,
    0, // try_table void (1 catch: tag 0 -> label 0)
    0x10,
    0, // call fork_begin
    0x1a, // drop
    0x41,
    0, // i32.const 0
    0x10,
    1, // call fork_exit
    0x1a, // drop
    0x10,
    6, // call throw_helper (hits __waffle_fatal prologue under interval: 1)
    0x0b, // end try_table
    0x41,
    0x7f, // i32.const -1
    0x0f, // return
    0x0b, // end block
    0x10,
    7, // call restore_helper (hits __waffle_fatal prologue under interval: 1)
    0x0b, // end func
  ];
  const code = wasmSection(
    10,
    [6, startBody.length].concat(
      startBody,
      [landBody.length],
      landBody,
      [loopBody.length],
      loopBody,
      [throwHelperBody.length],
      throwHelperBody,
      [restoreHelperBody.length],
      restoreHelperBody,
      [landMultiBody.length],
      landMultiBody,
    ),
  );
  return new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(types, imports, funcs, memory, tags, exportsSec, code),
  );
}

test("Gate 6 (P2 #7): pendingLanding guards resolved runtime_proc.__waffle_fatal while real instrumented EH landing completes without trapping", () => {
  const rewrittenBytes = rewriteInterrupts(buildForkLandingWasmBytes(), { interval: 1 });
  const module = new WebAssembly.Module(rewrittenBytes);
  const parentSignals = createLocalSignalTransport();
  const signalView = createWorkerSignalView(parentSignals)!;
  const memRef: { current?: WebAssembly.Memory } = {};
  const wasi = new Wasi({
    fs: createDummyFs(),
    args: ["landing"],
    env: {},
    preopens: {},
    stdout: () => {},
    stderr: () => {},
    sleep: () => {},
    guardImport: () => controller.assertNotLanding(),
    namespaces: {
      runtime_proc: {},
    },
  });
  const abi = new ProcessABI({
    memory: () => memRef.current!,
    descriptors: wasi.descriptors,
    fs: createDummyFs(),
    pid: 10,
    processIdentity: { pid: 10, parentPid: 1 },
    service: { pid: 10, job: 1, cwd: () => "/", defaultSignal: () => {} } as never,
    signals: parentSignals,
    signalView,
  });
  let nextPid = 200;
  let killOnExit = false;
  let physicalFatal = 0;
  const mockClient = {
    pid: 10,
    processIdentity: { pid: 10, parentPid: 1 },
    hasLiveSibling: () => false,
    forkReserve: () => nextPid++,
    forkCancel: () => {},
    forkExit: (pid: number) => {
      if (killOnExit) physicalFatal = 9;
      return pid;
    },
    forkExec: (pid: number) => pid,
  } as unknown as WorkerProcessClient;

  const controller = new WorkerForkController({
    module,
    hasProcessOwner: true,
    hasMemoryGroup: false,
    hasLinkPlan: false,
    hasGraphics: false,
    hasCustomInstantiate: false,
    hasExecutorNamespaces: false,
    isThreadMember: () => false,
    hasSpawnedThread: () => false,
    memory: () => memRef.current,
    wasi: () => wasi,
    rebindMemory: (m) => wasi.bindMemory(m),
    process: () => abi,
    runtimeProcess: () => mockClient,
    forkExec: (pid) => pid,
    signalView: () => signalView,
    checkActive: () => {},
    setSnapshotBytes: () => {},
  });

  const procImports = createStandaloneProcImports({
    forkController: controller,
    wasi: () => wasi,
    inherited: () => [],
    dispatcher: new SignalDispatcher({ signalView: () => signalView, checkFatal: () => {} }),
    fatal: () => physicalFatal,
    defaultSignal: () => {},
    checkActive: () => {},
    checkFatal: () => {},
    parkIfStopped: () => {},
  }).imports;
  const wasiWithProc = new Wasi({
    fs: createDummyFs(),
    args: ["landing"],
    env: {},
    preopens: {},
    stdout: () => {},
    stderr: () => {},
    sleep: () => {},
    guardImport: () => controller.assertNotLanding(),
    namespaces: { runtime_proc: procImports },
  });
  const resolved = wasiWithProc.imports(module);
  const instance = new WebAssembly.Instance(module, resolved);
  memRef.current = instance.exports.memory as WebAssembly.Memory;
  wasiWithProc.bindMemory(memRef.current);

  // 1. Actual interrupt-rewritten (interval: 1) EH throw -> catch -> fork_restore completes cleanly,
  // including multi-function C-style landings that cross instrumented helper prologues!
  const land = instance.exports.land as () => number;
  expect(land()).toBe(200);
  expect(controller.inChildMode).toBe(false);
  expect(controller.hasPendingLanding).toBe(false);

  const landMulti = instance.exports.land_multi as () => number;
  expect(landMulti()).toBe(201);
  expect(controller.inChildMode).toBe(false);
  expect(controller.hasPendingLanding).toBe(false);

  // Physical fatal kill arriving during the landing grace ticks still traps via `unreachable` immediately.
  killOnExit = true;
  expect(() => landMulti()).toThrow(/unreachable/i);
  killOnExit = false;
  physicalFatal = 0;
  expect(controller.hasPendingLanding).toBe(true);
  expect(controller.forkRestore()).toBe(202);

  // 2. Resolved runtime_proc.__waffle_fatal traps during pendingLanding once grace expires (loop + direct)!
  const loopAfterExit = instance.exports.loop_after_exit as () => number;
  expect(() => loopAfterExit()).toThrow(/pending fork landing/);
  const resolvedFatal = (resolved.runtime_proc as Record<string, (...args: number[]) => number>)
    .__waffle_fatal!;
  expect(() => resolvedFatal()).toThrow(/pending fork landing/);
  // fork_restore still succeeds and clears pendingLanding!
  expect(controller.forkRestore()).toBe(203);
  expect(resolvedFatal()).toBe(0);
});

test("Gate 6 (P2 #8): runtime_proc.poll checks physical fatal mid-scan on direct ABI path, and WASI poll_oneoff & terminal-output hit second-check races", () => {
  // 1. Direct ProcessABI.imports.poll mid-scan physical fatal (both ready stream AND non-ready + local pending signal).
  for (const streamReady of [true, false]) {
    const parentSignals = createLocalSignalTransport();
    const childSignals = createLocalSignalTransport();
    setSignalDisposition(childSignals.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
    const signalView = createWorkerSignalView(parentSignals)!;
    signalView.signals = childSignals;
    const memory = new WebAssembly.Memory({ initial: 1 });
    const descriptors = new DescriptorTable();
    const racingStream: Stream = {
      kind: "pipe",
      read: () => 0,
      write: () => 0,
      readiness: () => {
        if (!streamReady) requestSignal(childSignals, Signal.SIGUSR1);
        claimOutcome(parentSignals.outcome, { kind: "signaled", code: Signal.SIGKILL });
        return { readable: streamReady, writable: false, hangup: false };
      },
    };
    const fd = descriptors.open(racingStream, RIGHTS_ALL, RIGHTS_ALL);
    const abi = new ProcessABI({
      memory: () => memory,
      descriptors,
      fs: createDummyFs(),
      pid: 10,
      processIdentity: { pid: 10, parentPid: 1 },
      service: { pid: 10, job: 1, cwd: () => "/", defaultSignal: () => {} } as never,
      signals: parentSignals,
      signalView,
    });
    const view = new DataView(memory.buffer);
    // Subscription: kind=0 (fd read), id=fd, userdata=1n
    view.setUint32(0, 0, true);
    view.setUint32(4, fd, true);
    view.setBigUint64(8, 1n, true);
    expect(() => abi.imports.poll!(0, 1, 100, 64)).toThrow(ProcessSignalExit);
  }

  // 2. Force WASI poll_oneoff SECOND checkActive() race (after fd scan, before isInterruptPending -> EINTR).
  const memory = new WebAssembly.Memory({ initial: 1 });
  let pollCheckCalls = 0;
  let pollFatal = false;
  let readinessCalls = 0;
  let interruptPendingCalls = 0;
  const wasi = new Wasi({
    fs: createDummyFs(),
    args: ["poll-race"],
    env: {},
    preopens: {},
    stdout: () => {},
    stderr: () => {},
    sleep: () => {},
    checkActive: () => {
      pollCheckCalls++;
      if (pollFatal) throw new ProcessSignalExit(Signal.SIGKILL);
    },
    interruptPending: () => {
      interruptPendingCalls++;
      // Return false before scan (first check), true after scan (second check race!).
      return readinessCalls > 0;
    },
  });
  wasi.bindMemory(memory);
  const nonReadyStream: Stream = {
    kind: "pipe",
    read: () => 0,
    write: () => 0,
    readiness: () => {
      readinessCalls++;
      // Flip fatal mid-scan so the SECOND checkActive() in poll_oneoff (line 413) wins ahead of EINTR!
      pollFatal = true;
      return { readable: false, writable: false, hangup: false };
    },
  };
  const pollFd = wasi.descriptors.open(nonReadyStream, RIGHTS_ALL, RIGHTS_ALL);
  const view = new DataView(memory.buffer);
  // WASI fd_read subscription (48 bytes): userdata=1n, tag=1 (fd_read), fd=pollFd at offset 16.
  view.setBigUint64(0, 1n, true);
  view.setUint8(8, 1);
  view.setUint32(16, pollFd, true);
  const pollProbeMod = buildImportProbeModule([["wasi_snapshot_preview1", "poll_oneoff"]]);
  const pollOneoff = (
    wasi.imports(pollProbeMod).wasi_snapshot_preview1 as Record<string, (...a: number[]) => number>
  ).poll_oneoff!;
  expect(() => pollOneoff(0, 64, 1, 128)).toThrow(ProcessSignalExit);
  expect(readinessCalls).toBe(1);
  expect(pollCheckCalls).toBeGreaterThanOrEqual(2);
  expect(interruptPendingCalls).toBe(1);

  // 3. Force terminal-output SECOND checkActive() race (after tryWrite returns -AGAIN, before interrupted()).
  const outReader = createTerminalOutput(256);
  let termCheckCalls = 0;
  let termInterruptedCalls = 0;
  const writer = attachTerminalOutput(outReader.connection, {
    checkActive: () => {
      termCheckCalls++;
      // Fail on the 2nd checkActive (line 416 in write loop), NOT the 1st (line 384 in tryWrite).
      if (termCheckCalls === 2) throw new ProcessSignalExit(Signal.SIGKILL);
    },
    interrupted: () => {
      termInterruptedCalls++;
      return true;
    },
    doorbell: () => {},
  });
  // Zero initial credit makes tryWrite return -AGAIN on call #1, reaching the 2nd checkActive at line 416!
  expect(() => writer.write(1, [new Uint8Array(64)])).toThrow(ProcessSignalExit);
  expect(termCheckCalls).toBe(2);
  expect(termInterruptedCalls).toBe(0);
});

test("Gate 6 (P1 #3): parked child TTY wait ignores parent handler, interrupts on child handler with EINTR, and cancels immediately on physical parent death", () => {
  const driveWorkerScript = `
    self.onmessage = ({ data }) => {
      const state = new BigInt64Array(data.lane, 0, 1);
      const words = new Int32Array(data.lane);
      const body = new Uint8Array(data.body);
      const wake = new Int32Array(data.wake, data.wakeOffset, 1);
      const outcome = new BigInt64Array(data.outcome, data.outcomeOffset, 1);
      const PENDING = 1n, CLAIMED = 2n, DONE = 3n, PARKED = 5n;
      const deadline = Date.now() + 5000;
      let id = 0n;
      while (Date.now() < deadline) {
        const w = Atomics.load(state, 0);
        if ((w & 0xffn) === PENDING) {
          id = w >> 8n;
          if (Atomics.compareExchange(state, 0, w, (id << 8n) | CLAIMED) === w) break;
        }
      }
      Atomics.compareExchange(state, 0, (id << 8n) | CLAIMED, (id << 8n) | PARKED);
      Atomics.add(wake, 0, 1);
      Atomics.notify(wake, 0);
      if (data.mode === "parent-handler") {
        // Wake guest repeatedly while parked; parent handled signal MUST NOT cancel child wait.
        const end = Date.now() + 25;
        while (Date.now() < end) {
          Atomics.add(wake, 0, 1);
          Atomics.notify(wake, 0);
        }
        const parked = (id << 8n) | PARKED;
        if (Atomics.compareExchange(state, 0, parked, (id << 8n) | CLAIMED) === parked) {
          body.set([111, 107, 33, 10], 0);
          Atomics.store(words, 5, 4);
          Atomics.store(words, 2, 4);
          Atomics.compareExchange(state, 0, (id << 8n) | CLAIMED, (id << 8n) | DONE);
          Atomics.add(wake, 0, 1);
          Atomics.notify(wake, 0);
        }
      } else if (data.mode === "parent-death") {
        // Write physical SIGKILL outcome (tag=2 signaled, code=9 << 3) and wake guest!
        Atomics.store(outcome, 0, (9n << 3n) | 2n);
        Atomics.add(wake, 0, 1);
        Atomics.notify(wake, 0);
      }
    };
  `;
  const workerUrl = URL.createObjectURL(
    new Blob([driveWorkerScript], { type: "application/javascript" }),
  );
  try {
    const setupClient = () => {
      const transport = createWorkerProcessTransport({ capacity: 4 });
      const ttyTable = allocateTtyTable();
      transport.data = { ttyTable: { buffer: ttyTable } };
      const area = allocateOwnerRequestArea();
      const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
      const fault = new SharedArrayBuffer(4);
      const state = workerProcessState(transport);
      const signalView = createWorkerSignalView(state.signals)!;
      const childSignals = createLocalSignalTransport();
      setSignalDisposition(state.signals.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
      copyForkChildSignals(state.signals.signalState, childSignals.signalState);
      signalView.signals = childSignals;
      const client = new WorkerProcessClient({
        signalClaim: SignalClaim.MAIN,
        transport,
        descriptors: new DescriptorTable(),
        codec: {
          export: () => {
            throw new Error("unused");
          },
          import: () => {
            throw new Error("unused");
          },
          discard: () => {},
        },
        postMessage: () => {},
        signalView,
        processOwner: {
          lane: area.lane,
          body: area.body,
          doorbell,
          fault,
          attachments: { postMessage() {} },
        },
      });
      return { transport, area, state, childSignals, client };
    };

    // Case 1: pending parent handler MUST NOT interrupt parked child TTY read.
    const c1 = setupClient();
    requestSignal(c1.state.signals, Signal.SIGUSR1);
    const w1 = new Worker(workerUrl);
    try {
      w1.postMessage({
        mode: "parent-handler",
        lane: c1.area.lane,
        body: c1.area.body,
        wake: c1.state.wake.buffer,
        wakeOffset: c1.state.wake.byteOffset,
        outcome: c1.state.signals.outcome.buffer,
        outcomeOffset: c1.state.signals.outcome.byteOffset,
      });
      const reply = c1.client.ttyTransport().read(1, 16, false);
      expect(reply.result).toBe(4);
      expect(new TextDecoder().decode(reply.payload)).toBe("ok!\n");
    } finally {
      w1.terminate();
    }

    // Case 2: local child handler MUST interrupt parked child TTY read with EINTR.
    const c2 = setupClient();
    requestSignal(c2.childSignals, Signal.SIGUSR1);
    let err2: unknown;
    try {
      c2.client.ttyTransport().read(1, 16, false);
    } catch (error) {
      err2 = error;
    }
    expect(err2).toBeInstanceOf(ProcessError);
    expect((err2 as ProcessError).errno).toBe(EINTR);

    // Case 3: physical parent death cancels parked child TTY read immediately!
    const c3 = setupClient();
    const w3 = new Worker(workerUrl);
    try {
      w3.postMessage({
        mode: "parent-death",
        lane: c3.area.lane,
        body: c3.area.body,
        wake: c3.state.wake.buffer,
        wakeOffset: c3.state.wake.byteOffset,
        outcome: c3.state.signals.outcome.buffer,
        outcomeOffset: c3.state.signals.outcome.byteOffset,
      });
      expect(() => c3.client.ttyTransport().read(1, 16, false)).toThrow();
    } finally {
      w3.terminate();
    }
  } finally {
    URL.revokeObjectURL(workerUrl);
  }
});

test("Gate 6 (P1 #4): child mode blocks TIOCSCTTY, TIOCNOTTY, TIOCSPGRP, and implicit ctty acquisition for both session-leader and non-leader parents", async () => {
  for (const role of ["leader", "non-leader"] as const) {
    const env = makeS2a2OwnerEnv({ capacity: 8 });
    // For non-leader case, spawn a child row inside root's session (sid === root.pid, logicalPid !== sid).
    const targetRow =
      role === "leader"
        ? env.root
        : reserveDirectoryProcess(
            env.root,
            env.identities.pid(),
            env.root.pid,
            directoryState(env.root).job,
            env.root.pid,
          );
    const { service, messages } = mountS2a2OwnerService(env, {
      target: targetRow,
      includeTtyTable: true,
    });

    const awaitGuest = async (id: number) => {
      const deadline = Date.now() + 5000;
      while (env.guestLane.result(id) === undefined && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 2));
      }
      return env.guestLane.result(id)!;
    };
    const sendFrame = async (body: Uint8Array) => {
      const id = env.guestLane.publish(body);
      const res = await awaitGuest(id);
      return { res, payload: env.guestLane.reply(id) };
    };

    const rootsMap = Reflect.get(service, "roots") as Map<
      number,
      {
        readonly ttys: {
          controllingSlotOf(pid: number): number | undefined;
          onSpawnProcess(parentPid: number, childPid: number, newSession: boolean): void;
          openPtmx: (
            caller: unknown,
            flags: number,
          ) => { slot: number; generation: number; endpointId: number };
          openPeerByMaster: (
            caller: unknown,
            masterId: number,
            flags: number,
          ) => { slot: number; generation: number; endpointId: number };
        };
      }
    >;
    const ttys = rootsMap.get(1)!.ttys;

    const emptyPayload = new Uint8Array(0);
    // 1. Parent opens PTY1 (master + slave) and establishes ctty on PTY1.
    const m1 = await sendFrame(encodeOwnerTtyOpenpt(0));
    expect(m1.res).toBe(0);
    const master1 = decodeTtyEndpointReply(m1.payload);
    expect(
      (
        await sendFrame(
          encodeOwnerTtyIoctl(master1.endpointId, TtyIoctl.TIOCSPTLCK, 0, emptyPayload),
        )
      ).res,
    ).toBe(0);
    const s1 = await sendFrame(encodeOwnerTtyOpenPeer(master1.endpointId, 0));
    expect(s1.res).toBe(0);
    const slave1 = decodeTtyEndpointReply(s1.payload);

    // For non-leader parent, attach PTY1 as the session's controlling terminal via leader then inherit.
    if (role === "non-leader") {
      // Attach PTY1 to root's session directly and propagate ctty inheritance to targetRow.
      const slots = Reflect.get(ttys, "slots") as Array<
        { sid: number; foregroundPgid: number } | undefined
      >;
      const pair1 = slots[slave1.slot]!;
      pair1.sid = env.root.pid;
      pair1.foregroundPgid = env.root.pid;
      const processCtty = Reflect.get(ttys, "processCtty") as Map<number, number>;
      processCtty.set(env.root.pid, slave1.slot);
      ttys.onSpawnProcess(env.root.pid, targetRow.pid, false);
    }
    expect(ttys.controllingSlotOf(targetRow.pid)).toBe(slave1.slot);

    // Parent also opens unlocked PTY2 master (no ctty) for implicit-acquisition / TIOCSCTTY testing.
    const m2 = await sendFrame(encodeOwnerTtyOpenpt(0));
    expect(m2.res).toBe(0);
    const master2 = decodeTtyEndpointReply(m2.payload);
    expect(
      (
        await sendFrame(
          encodeOwnerTtyIoctl(master2.endpointId, TtyIoctl.TIOCSPTLCK, 0, emptyPayload),
        )
      ).res,
    ).toBe(0);

    // 2. Enter fork child mode via FORK_RESERVE.
    const reserveId = env.guestLane.publishFixed(
      writeOwnerForkReserveFixed(env.guestLane.scratch),
      false,
    );
    const childPid = await awaitGuest(reserveId);
    expect(childPid).toBeGreaterThan(0);

    // 3. Session-mutating ioctls (TIOCNOTTY, TIOCSPGRP, TIOCSCTTY) MUST fail with -EPERM in child mode!
    expect(
      (await sendFrame(encodeOwnerTtyIoctl(slave1.endpointId, TtyIoctl.TIOCNOTTY, 0, emptyPayload)))
        .res,
    ).toBe(-EPERM);
    expect(
      (
        await sendFrame(
          encodeOwnerTtyIoctl(slave1.endpointId, TtyIoctl.TIOCSPGRP, targetRow.pid, emptyPayload),
        )
      ).res,
    ).toBe(-EPERM);

    // Child opens PTY2 slave WITHOUT O_NOCTTY (via openSlave AND TIOCGPTPEER): succeeds for shared I/O,
    // NEVER acquires controlling terminal!
    const s2 = await sendFrame(encodeOwnerTtyOpenSlave(master2.slot, master2.generation, 0));
    expect(s2.res).toBe(0);
    const slave2 = decodeTtyEndpointReply(s2.payload);
    expect(
      (await sendFrame(encodeOwnerTtyIoctl(slave2.endpointId, TtyIoctl.TIOCSCTTY, 0, emptyPayload)))
        .res,
    ).toBe(-EPERM);
    expect(
      (
        await sendFrame(
          encodeOwnerTtyIoctl(master2.endpointId, TtyIoctl.TIOCGPTPEER, 0, emptyPayload),
        )
      ).res,
    ).toBe(0);

    // Shared terminal I/O still works in child mode!
    const enc = new TextEncoder();
    expect(
      (await sendFrame(encodeOwnerTtyWrite(master2.endpointId, enc.encode("hi\n"), false))).res,
    ).toBe(3);
    const read2 = await sendFrame(encodeOwnerTtyRead(slave2.endpointId, 16, true));
    expect(read2.res).toBe(3);

    // Confirm parent's ctty & PTY1 session foreground group are completely untouched and no SIGHUP sent!
    expect(ttys.controllingSlotOf(targetRow.pid)).toBe(slave1.slot);
    expect(messages.some((m) => m.type === "signal-notice")).toBe(false);

    // Also test implicit ctty acquisition when leader parent has NO ctty yet: child slave open without NOCTTY
    // MUST NOT attach PTY2 as parent's ctty!
    if (role === "leader") {
      const slots = Reflect.get(ttys, "slots") as Array<
        { sid: number; foregroundPgid: number } | undefined
      >;
      expect(slots[slave2.slot]!.sid).toBe(0);
      // Temporarily detach parent's ctty before testing child open without ctty.
      const cancelId1 = env.guestLane.publishFixed(
        writeOwnerForkCancelFixed(env.guestLane.scratch, env.guestLane.scratchView, childPid),
        true,
      );
      expect(await awaitGuest(cancelId1)).toBe(0);
      expect(
        (
          await sendFrame(
            encodeOwnerTtyIoctl(slave1.endpointId, TtyIoctl.TIOCNOTTY, 0, emptyPayload),
          )
        ).res,
      ).toBe(0);
      expect(ttys.controllingSlotOf(targetRow.pid)).toBeUndefined();

      const reserveId2 = env.guestLane.publishFixed(
        writeOwnerForkReserveFixed(env.guestLane.scratch),
        false,
      );
      const childPid2 = await awaitGuest(reserveId2);
      expect(childPid2).toBeGreaterThan(0);
      // Open slave peer without O_NOCTTY: child mode must still not acquire ctty.
      const openNoCtty = await sendFrame(encodeOwnerTtyOpenPeer(master2.endpointId, 0));
      expect(openNoCtty.res).toBe(0);
      expect(ttys.controllingSlotOf(targetRow.pid)).toBeUndefined();
      expect(slots[master2.slot]!.sid).toBe(0);
      const cancelId2 = env.guestLane.publishFixed(
        writeOwnerForkCancelFixed(env.guestLane.scratch, env.guestLane.scratchView, childPid2),
        true,
      );
      expect(await awaitGuest(cancelId2)).toBe(0);
    } else {
      const cancelId = env.guestLane.publishFixed(
        writeOwnerForkCancelFixed(env.guestLane.scratch, env.guestLane.scratchView, childPid),
        true,
      );
      expect(await awaitGuest(cancelId)).toBe(0);
    }

    service.stop();
  }
});

test("Gate 4 (#1114 integration): fork child cannot hijack pendingHostAttach and FORK_EXEC inherits hostPrograms", async () => {
  const env = makeS2a2OwnerEnv();
  const { service, messages } = mountS2a2OwnerService(env, { includeTtyTable: true });
  const roots = Reflect.get(service, "roots") as Map<
    number,
    { ttys: import("../proc/tty/controller.js").TtyController }
  >;
  const ttys = roots.get(1)!.ttys;
  const hostMaster = ttys.openHostMaster(80, 24);
  const reservedAttach = ttys.reserveHostSessionAttach(hostMaster.endpointId);
  expect(ttys.isHostSessionAttachReady(reservedAttach.slot, reservedAttach.generation)).toBe(true);

  const awaitGuest = async (id: number): Promise<number> => {
    const deadline = Date.now() + 5000;
    while (env.guestLane.result(id) === undefined && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2));
    }
    return env.guestLane.result(id)!;
  };
  const sendFrame = async (bytes: Uint8Array, withAttachment = false) => {
    const id = env.guestLane.publish(bytes, withAttachment ? () => {} : undefined);
    const res = await awaitGuest(id);
    return { res, payload: env.guestLane.reply(id) };
  };

  // Enter fork child mode on a session-leader parent with no ctty.
  const reserveId = env.guestLane.publishFixed(
    writeOwnerForkReserveFixed(env.guestLane.scratch),
    false,
  );
  const childPid = await awaitGuest(reserveId);
  expect(childPid).toBeGreaterThan(0);

  // Opening the host terminal's slave without O_NOCTTY succeeds for shared I/O but must NOT
  // clear pendingHostAttach or attach ctty; TIOCSCTTY must fail with -EPERM.
  const slaveOpen = await sendFrame(
    encodeOwnerTtyOpenSlave(hostMaster.slot, hostMaster.generation, 0),
  );
  expect(slaveOpen.res).toBe(0);
  const slave = decodeTtyEndpointReply(slaveOpen.payload);
  expect(ttys.controllingSlotOf(env.root.pid)).toBeUndefined();
  expect(ttys.isHostSessionAttachReady(reservedAttach.slot, reservedAttach.generation)).toBe(true);
  expect(
    (
      await sendFrame(
        encodeOwnerTtyIoctl(slave.endpointId, TtyIoctl.TIOCSCTTY, 0, new Uint8Array(0)),
      )
    ).res,
  ).toBe(-EPERM);
  expect(ttys.isHostSessionAttachReady(reservedAttach.slot, reservedAttach.generation)).toBe(true);

  // FORK_EXEC carrying hostTerminalMaster, hostTerminalSlave, or guest-specified hostPrograms
  // must fail with -EPERM and keep both child mode and pendingHostAttach intact.
  const baseBody = {
    executable: "child",
    argv: ["child"],
    env: {},
    cwd: "/",
    job: 0,
    fds: [],
    bindings: [],
    resources: [],
    launchData: false,
  };
  const emptySignals = { signalMask: 0n, signalIgnore: 0n, signalPending: 0n };
  expect(
    (
      await sendFrame(
        encodeOwnerForkExec(childPid, emptySignals, {
          ...baseBody,
          hostTerminalMaster: hostMaster.endpointId,
        }),
      )
    ).res,
  ).toBe(-EPERM);
  expect(
    (
      await sendFrame(
        encodeOwnerForkExec(childPid, emptySignals, {
          ...baseBody,
          fds: [{ parent: 0, child: 0 }],
          bindings: [{ fd: 0, reference: 0, rightsBase: 2n, rightsInheriting: 0n }],
          resources: [
            {
              kind: "tty",
              role: "slave",
              hostTerminalSlave: true,
              slot: hostMaster.slot,
              generation: hostMaster.generation,
              endpointId: hostMaster.endpointId,
            },
          ],
        }),
        true,
      )
    ).res,
  ).toBe(-EPERM);
  expect(
    (
      await sendFrame(
        encodeOwnerForkExec(childPid, emptySignals, {
          ...baseBody,
          hostPrograms: "guest",
        }),
      )
    ).res,
  ).toBe(-EPERM);
  expect(ttys.isHostSessionAttachReady(reservedAttach.slot, reservedAttach.generation)).toBe(true);

  // Host session attachment still succeeds for the legitimate host command session.
  expect(
    ttys.attachSessionControllingTty(reservedAttach.slot, reservedAttach.generation, 999),
  ).toBe(true);

  // Cancel the reservation and test hostPrograms inheritance across FORK_EXEC directly.
  const cancelId = env.guestLane.publishFixed(
    writeOwnerForkCancelFixed(env.guestLane.scratch, env.guestLane.scratchView, childPid),
    true,
  );
  expect(await awaitGuest(cancelId)).toBe(0);
  service.stop();

  const inheritEnv = makeS2a2OwnerEnv();
  const inheritedImage = { ...inheritEnv.image, hostPrograms: "byte-backed" as const };
  const launches: OwnerLaunchPayload[] = [];
  const forkHost = {
    launch: (payload: OwnerLaunchPayload) => launches.push(payload),
    report: () => {},
    fault: (error: unknown): never => {
      throw error;
    },
  };
  const reservedPid = await serveForkReserve(inheritedImage, forkHost);
  expect(reservedPid).toBeGreaterThan(0);
  const committed = await serveForkExec(
    inheritedImage,
    reservedPid,
    emptySignals,
    baseBody,
    forkHost,
    { id: 1 },
  );
  expect(committed).toBe(reservedPid);
  const launch = launches.find((p): p is OwnerSpawnLaunchPayload => p.kind === "spawn");
  expect(launch?.transport.hostPrograms).toBe("byte-backed");
  expect(launch?.request.hostPrograms).toBe("byte-backed");
  if (launch) releaseDirectoryStampUnit(launch.stamp);
  expect(messages.some((m) => m.type === "fault")).toBe(false);
});

test("S2a-2 R2-P2 #3: background child TTY writes and termios mutations honor child SIGTTOU state in both directions", async () => {
  const env = makeS2a2OwnerEnv();
  const { service, messages } = mountS2a2OwnerService(env, { includeTtyTable: true });
  const roots = Reflect.get(service, "roots") as Map<
    number,
    { ttys: import("../proc/tty/controller.js").TtyController }
  >;
  const awaitGuest = async (id: number): Promise<number> => {
    const deadline = Date.now() + 5000;
    while (env.guestLane.result(id) === undefined && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2));
    }
    return env.guestLane.result(id)!;
  };
  const sendFrame = async (bytes: Uint8Array) => {
    const id = env.guestLane.publish(bytes);
    const res = await awaitGuest(id);
    return { res, payload: env.guestLane.reply(id) };
  };
  try {
    const emptyPayload = new Uint8Array(0);
    const enc = new TextEncoder();
    const ttys = roots.get(1)!.ttys;
    const masterOpen = await sendFrame(encodeOwnerTtyOpenpt(0));
    expect(masterOpen.res).toBe(0);
    const master = decodeTtyEndpointReply(masterOpen.payload);
    expect(
      (
        await sendFrame(
          encodeOwnerTtyIoctl(master.endpointId, TtyIoctl.TIOCSPTLCK, 0, emptyPayload),
        )
      ).res,
    ).toBe(0);
    const slaveOpen = await sendFrame(encodeOwnerTtyOpenPeer(master.endpointId, 0));
    expect(slaveOpen.res).toBe(0);
    const slave = decodeTtyEndpointReply(slaveOpen.payload);
    expect(ttys.controllingSlotOf(env.root.pid)).toBe(master.slot);

    // Enable TOSTOP on the controlling terminal and switch foreground group to another live group
    // in the same session so the parent/child process is in the background.
    const gotTermios = await sendFrame(
      encodeOwnerTtyIoctl(slave.endpointId, TtyIoctl.TCGETS, 0, emptyPayload),
    );
    expect(gotTermios.res).toBe(0);
    const termios = decodeTermios(gotTermios.payload);
    const withTostop = new Uint8Array(TERMIOS_BYTES);
    encodeTermios({ ...termios, lflag: termios.lflag | TermiosLFlag.TOSTOP }, withTostop);
    expect(
      (await sendFrame(encodeOwnerTtyIoctl(slave.endpointId, TtyIoctl.TCSETS, 0, withTostop))).res,
    ).toBe(0);

    const fgPid = env.identities.pid();
    const fgRow = reserveDirectoryProcess(
      env.root,
      fgPid,
      env.root.pid,
      directoryState(env.root).job,
      env.root.pid,
    );
    expect(fgRow).toBeDefined();
    expect((await sendFrame(encodeOwnerSetpgid(fgPid, fgPid))).res).toBe(0);
    expect(
      (
        await sendFrame(
          encodeOwnerTtyIoctl(slave.endpointId, TtyIoctl.TIOCSPGRP, fgPid, emptyPayload),
        )
      ).res,
    ).toBe(0);

    const parentSignals = directoryState(env.image.handle).signals;
    const childSignals = createLocalSignalTransport();
    const signalView = createWorkerSignalView(parentSignals)!;
    const captureTransport = createWorkerProcessTransport({ capacity: 4 });
    captureTransport.data = { ttyTable: { buffer: env.image.root.ttyTable } };
    const captureState = workerProcessState(captureTransport);
    const captureFault = new SharedArrayBuffer(4);
    let capturedFrame: Uint8Array = new Uint8Array(0);
    let nextCaptureId = 1;
    const captureLane = {
      checkIdle() {},
      publish(body: Uint8Array) {
        capturedFrame = body.slice();
        return nextCaptureId++;
      },
      result() {
        return 0;
      },
      reply() {
        return new Uint8Array(0);
      },
      cancel() {
        return false;
      },
      cancelParked() {
        return false;
      },
    };
    const ttyClient = bindWorkerTtyTransport(
      captureTransport,
      {
        channel: {
          lane: env.area.lane,
          body: env.area.body,
          doorbell: env.doorbell,
          fault: captureFault,
          attachments: { postMessage() {} },
        },
        signalClaim: SignalClaim.MAIN,
      },
      () => captureLane,
      captureState.imageAdmission,
      captureState.wake,
      () => signalView.signals,
      () => {},
    );
    const encodeClientWrite = (bytes: Uint8Array): Uint8Array => {
      ttyClient.write(slave.endpointId, bytes, false);
      return capturedFrame;
    };
    const encodeClientIoctl = (request: number, payload: Uint8Array): Uint8Array => {
      ttyClient.ioctl(slave.endpointId, request, 0, payload);
      return capturedFrame;
    };

    // Non-fork parent ignores the wire flag: with parent SIGTTOU default/unblocked, wire=true still fails EIO.
    expect(
      (await sendFrame(encodeOwnerTtyWrite(slave.endpointId, enc.encode("x"), false, true))).res,
    ).toBe(-EIO);

    // Enter fork child mode and switch the client's SignalView to childSignals.
    const reserveId = env.guestLane.publishFixed(
      writeOwnerForkReserveFixed(env.guestLane.scratch),
      false,
    );
    const childPid = await awaitGuest(reserveId);
    expect(childPid).toBeGreaterThan(0);
    copyForkChildSignals(parentSignals.signalState, childSignals.signalState);
    signalView.signals = childSignals;

    // Direction A: parent blocks SIGTTOU, but child leaves SIGTTOU unblocked/default.
    // Client reads childSignals (suppressed=false), so child background TOSTOP write and slave TCSETS fail -EIO!
    changeSignalMask(
      parentSignals.signalState,
      SignalMaskHow.BLOCK,
      1n << BigInt(Signal.SIGTTOU - 1),
    );
    expect((await sendFrame(encodeClientWrite(enc.encode("a")))).res).toBe(-EIO);
    expect((await sendFrame(encodeClientIoctl(TtyIoctl.TCSETS, withTostop))).res).toBe(-EIO);

    // Direction B: parent unblocks SIGTTOU (default), but child blocks SIGTTOU.
    // Client reads childSignals (suppressed=true), so child background TOSTOP write, TCSETS,
    // AND a genuinely PARKED TCSETSW drain all SUCCEED!
    changeSignalMask(
      parentSignals.signalState,
      SignalMaskHow.UNBLOCK,
      1n << BigInt(Signal.SIGTTOU - 1),
    );
    changeSignalMask(
      childSignals.signalState,
      SignalMaskHow.BLOCK,
      1n << BigInt(Signal.SIGTTOU - 1),
    );
    expect((await sendFrame(encodeClientWrite(enc.encode("ok")))).res).toBe(2);
    expect((await sendFrame(encodeClientIoctl(TtyIoctl.TCSETS, withTostop))).res).toBe(0);

    // Parked TCSETSW drain: wait until lane phase explicitly reaches PARKED (5) before draining master,
    // proving the parked retry (tryAdvanceDrain -> resolveWaiterCaller) honors child SIGTTOU state!
    const drainFrame = encodeClientIoctl(TtyIoctl.TCSETSW, withTostop);
    const drainId = env.guestLane.publish(drainFrame);
    const laneState = new BigInt64Array(env.area.lane, 0, 1);
    const parkedWord = (BigInt(drainId) << 8n) | 5n;
    const parkDeadline = Date.now() + 5000;
    while (Atomics.load(laneState, 0) !== parkedWord && Date.now() < parkDeadline) {
      await new Promise((r) => setTimeout(r, 2));
    }
    expect(Atomics.load(laneState, 0)).toBe(parkedWord);
    expect(env.guestLane.result(drainId)).toBeUndefined();
    const drained = ttys.read(
      {
        imageKey: 2,
        holder: 2,
        pid: env.root.pid,
        logicalPid: env.root.pid,
        pgid: env.root.pid,
        sid: env.root.pid,
        uid: 0,
        gid: 0,
      },
      master.endpointId,
      16,
      true,
    );
    expect(drained.kind).toBe("done");
    expect(await awaitGuest(drainId)).toBe(0);

    const cancelId = env.guestLane.publishFixed(
      writeOwnerForkCancelFixed(env.guestLane.scratch, env.guestLane.scratchView, childPid),
      true,
    );
    expect(await awaitGuest(cancelId)).toBe(0);
    expect(messages.some((m) => m.type === "fault")).toBe(false);
  } finally {
    service.stop();
  }
});

test("S2a-2 R2-P2 #4: wait_job checks physical cancellation before consuming a job or returning EAGAIN", () => {
  for (const flags of [0, 1]) {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const outView = new Int32Array(memory.buffer, 64, 2);
    outView[0] = 0x11111111;
    outView[1] = 0x22222222;
    const physical = createLocalSignalTransport();
    const childLocal = createLocalSignalTransport();
    const view = createWorkerSignalView(physical)!;
    view.signals = childLocal;

    let waitJobCalls = 0;
    const abi = new ProcessABI({
      memory: () => memory,
      descriptors: new DescriptorTable(),
      fs: createDummyFs(),
      pid: 10,
      processIdentity: { pid: 10, parentPid: 1 },
      signals: physical,
      signalView: view,
      service: {
        jobEmpty() {
          // Physical fatal signal lands during the readiness callback!
          claimOutcome(physical.outcome, { kind: "signaled", code: Signal.SIGKILL });
          // Return ready for blocking (flags=0) to prove tryWaitJob refuses collection,
          // and not-ready for nonblocking (flags=1) to prove -EAGAIN is not returned.
          return flags === 0;
        },
        waitJob() {
          waitJobCalls++;
          return { kind: "exited", code: 0 };
        },
      } as never,
    });
    const waitJobImport = abi.imports.wait_job as (
      job: number,
      flags: number,
      ptr: number,
    ) => number;
    let caught: unknown;
    try {
      waitJobImport(1, flags, 64);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProcessSignalExit);
    expect((caught as ProcessSignalExit).signal).toBe(Signal.SIGKILL);
    expect(waitJobCalls).toBe(0);
    expect(outView[0]).toBe(0x11111111);
    expect(outView[1]).toBe(0x22222222);
  }

  // Also test fatal outcome selected during the second memory() lookup (span revalidation inside tryWaitJob):
  // waitJob() must NOT consume the job and output memory must stay untouched!
  const memory = new WebAssembly.Memory({ initial: 1 });
  const outView = new Int32Array(memory.buffer, 64, 2);
  outView[0] = 0x33333333;
  outView[1] = 0x44444444;
  const physical = createLocalSignalTransport();
  const childLocal = createLocalSignalTransport();
  const view = createWorkerSignalView(physical)!;
  view.signals = childLocal;

  let memoryLookups = 0;
  let waitJobCalls = 0;
  const abi = new ProcessABI({
    memory: () => {
      memoryLookups++;
      if (memoryLookups === 2) {
        claimOutcome(physical.outcome, { kind: "signaled", code: Signal.SIGKILL });
      }
      return memory;
    },
    descriptors: new DescriptorTable(),
    fs: createDummyFs(),
    pid: 10,
    processIdentity: { pid: 10, parentPid: 1 },
    signals: physical,
    signalView: view,
    service: {
      jobEmpty() {
        return true;
      },
      waitJob() {
        waitJobCalls++;
        return { kind: "exited", code: 0 };
      },
    } as never,
  });
  const waitJobImport = abi.imports.wait_job as (job: number, flags: number, ptr: number) => number;
  let caught: unknown;
  try {
    waitJobImport(1, 0, 64);
  } catch (error) {
    caught = error;
  }
  expect(memoryLookups).toBe(2);
  expect(caught).toBeInstanceOf(ProcessSignalExit);
  expect((caught as ProcessSignalExit).signal).toBe(Signal.SIGKILL);
  expect(waitJobCalls).toBe(0);
  expect(outView[0]).toBe(0x33333333);
  expect(outView[1]).toBe(0x44444444);
});

test("Layer 3 forkImportSignatures matches interrupt rewriter runtime_proc ABI contract", () => {
  const textBytes = (value: string) => {
    const encoded = Array.from(new TextEncoder().encode(value));
    return [encoded.length].concat(encoded);
  };
  const section = (id: number, payload: readonly number[]) => [id, payload.length].concat(payload);
  const singleForkImportModule = (
    name: string,
    params: readonly number[],
    results: readonly number[],
  ) => {
    const typeSec = section(1, [1, 0x60, params.length].concat(params, [results.length], results));
    const importSec = section(2, [1].concat(textBytes("runtime_proc"), textBytes(name), [0, 0]));
    return new Uint8Array(
      [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00].concat(typeSec, importSec),
    );
  };
  for (const [name, sig] of forkImportSignatures) {
    const valid = singleForkImportModule(name, sig.params, sig.results);
    expect(WebAssembly.validate(valid)).toBe(true);
    expect(() => rewriteInterrupts(valid)).not.toThrow();
    const wrongParams = sig.params.length === 0 ? [0x7f] : [];
    const invalid = singleForkImportModule(name, wrongParams, sig.results);
    expect(WebAssembly.validate(invalid)).toBe(true);
    expect(() => rewriteInterrupts(invalid)).toThrow(/invalid runtime_proc/);
  }
});
