import { afterEach, describe, expect, test } from "bun:test";
import { DescriptorTable } from "../core/descriptors.js";
import { EFAULT, EINTR, EINVAL } from "../core/control/errno.js";
import { failures } from "../proc/start-errno.js";
import { DispatchFlags, RuntimeSignalFlags } from "../core/control/signal-restart.js";
import { ProcessABI } from "../proc/abi.js";
import { SignalDispatcher } from "../proc/abi/signal-dispatcher.js";
import { RuntimeSignalMode } from "../proc/abi/signal-handlers.js";
import { waitIdDirectory } from "../proc/abi/waitid.js";
import { controlLoad, controlStore } from "../proc/control.js";
import {
  SigchldCode,
  SigchldFlags,
  packSigchldInfo,
  unpackSigchldInfo,
} from "../proc/directory/admission.js";
import {
  directoryState,
  findDirectoryProcess,
  reserveDirectorySpawn,
  returnDirectoryProcess,
} from "../proc/directory.js";
import {
  claimOutcome,
  markStarted,
  publishWaitContEvent,
  publishWaitStopEvent,
} from "../proc/outcome.js";
import { serveExecCommit, serveGuestKillPid } from "../proc/owner/signals.js";
import {
  MAX_UNRELEASED_START_RECEIPTS,
  notifyParentChildState,
  publishSigchld,
  readSpawnStartReceipt,
  releaseSpawnStartReceipt,
  reserveSpawnStartReceipt,
  serveChildConfirmed,
} from "../proc/owner/sigchld.js";
import { serveGuestSignalDisposition, serveGuestSignalMask } from "../proc/owner/stop.js";
import {
  SIGNAL_BLOCKED,
  SIGNAL_PENDING,
  SignalDisposition,
  signalDisposition,
  SignalMaskHow,
  takeSignalWithInfo,
} from "../proc/signals.js";
import { ProcessErrno, Signal, WaitIdOptions, WaitIdType } from "../proc/types.js";
import { WorkerProcessClient } from "../proc/worker-client.js";
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.ts";
import { TestVfs } from "./vfs-test-fs.js";

const RAW_SIGINFO_BYTES = 24;
const WAITID_OUT_BYTES = 20;
const SI_USER = 0;

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function spawnChildRow(
  env: ReturnType<typeof makeS2a2OwnerEnv>,
  options: { readonly observeStart?: boolean; readonly pgid?: number } = {},
) {
  const pid = env.identities.pid();
  const rootState = directoryState(env.image.handle);
  const handle = reserveDirectorySpawn(
    env.image.handle,
    pid,
    rootState.job,
    env.root.pid,
    rootState.jobSlot,
    false,
    "independent",
    "process",
  );
  const state = directoryState(handle);
  if (options.pgid !== undefined) {
    controlStore(state.membership, 0, options.pgid);
  }
  if (options.observeStart) {
    reserveSpawnStartReceipt(env.image.root, env.root.pid, pid);
  }
  return { pid, job: rootState.job, handle, state };
}

function readWaitIdStruct(memory: WebAssembly.Memory, ptr: number) {
  const view = new DataView(memory.buffer, ptr, WAITID_OUT_BYTES);
  return {
    siPid: view.getInt32(0, true),
    siCode: view.getInt32(4, true),
    siStatus: view.getInt32(8, true),
    siUid: view.getInt32(12, true),
    siSigno: view.getInt32(16, true),
  };
}

function readRawSiginfo(memory: WebAssembly.Memory, ptr: number) {
  const view = new DataView(memory.buffer, ptr, RAW_SIGINFO_BYTES);
  return {
    siCode: view.getInt32(0, true),
    siPid: view.getInt32(4, true),
    siStatus: view.getInt32(8, true),
    siValLo: view.getUint32(12, true),
    siValHi: view.getUint32(16, true),
    siOverrun: view.getInt32(20, true),
  };
}

async function startSpinWaiter(directory: SharedArrayBuffer, parentPid: number, childPid: number) {
  const control = new SharedArrayBuffer(24);
  const words = new Int32Array(control);
  const worker = new Worker(
    new URL("./fixtures/s2a-auto-reap-spin-worker.ts", import.meta.url).href,
    { type: "module" },
  );
  cleanups.push(() => worker.terminate());
  const done = new Promise<{
    iterations: number;
    sawChild: number;
    sawEchild: number;
    unexpectedErrno: number;
  }>((resolve, reject) => {
    worker.onmessage = (event) => resolve(event.data);
    worker.onerror = (event) => reject(event.error ?? new Error(event.message));
  });
  worker.postMessage({ directory, parentPid, childPid, control });
  while (Atomics.load(words, 0) === 0) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  await new Promise((resolve) => setTimeout(resolve, 2));
  return { worker, done };
}

describe("S2a: SIGCHLD, zero-window auto-reap, startup receipts, and canonical waitid", () => {
  test("zero-window auto-reap under SIG_IGN and SA_NOCLDWAIT: real concurrent spinning Worker waiter never observes child", async () => {
    for (const mode of ["SIG_IGN", "SA_NOCLDWAIT"] as const) {
      const env = makeS2a2OwnerEnv({ capacity: 16 });
      const dispMode =
        mode === "SIG_IGN"
          ? RuntimeSignalMode.IGNORE
          : RuntimeSignalMode.HANDLE | RuntimeSignalFlags.NOCLDWAIT;
      expect(serveGuestSignalDisposition(env.image, Signal.SIGCHLD, dispMode).result).toBe(0);

      for (let round = 0; round < 10; round++) {
        const child = spawnChildRow(env);
        markStarted(child.state.signals.outcome);
        const { worker, done } = await startSpinWaiter(env.root.directory, env.root.pid, child.pid);
        claimOutcome(child.state.signals.outcome, { kind: "exited", code: 7 });
        const confirmed = serveChildConfirmed(env.image.root, child.handle.slot, child.pid);
        expect(confirmed.autoReaped).toBe(true);
        expect(confirmed.confirmed).toBe(true);

        const result = await done;
        worker.terminate();
        expect(result.iterations).toBeGreaterThan(0);
        expect(result.sawChild).toBe(0);
        expect(result.sawEchild).toBe(1);
        expect(result.unexpectedErrno).toBe(0);
        expect(findDirectoryProcess(env.root, child.pid)).toBeUndefined();
      }

      // Under SIG_IGN, zero SIGCHLD is published; under HANDLE | SA_NOCLDWAIT, SIGCHLD IS published.
      const parentState = directoryState(env.image.handle);
      const cell = controlLoad(parentState.signals.signalState, Signal.SIGCHLD);
      if (mode === "SIG_IGN") {
        expect((cell & SIGNAL_PENDING) !== 0).toBe(false);
      } else {
        expect((cell & SIGNAL_PENDING) !== 0).toBe(true);
        const taken = takeSignalWithInfo(
          parentState.signals.signalState,
          parentState.signals.interrupt,
          parentState.signals.sigchldInfo,
        );
        expect(taken.signal).toBe(Signal.SIGCHLD);
        expect(unpackSigchldInfo(taken.sigchldInfoWord)).toMatchObject({
          code: SigchldCode.CLD_EXITED,
          status: 7,
        });
      }
    }
  }, 30_000);

  test("ordinary reap populates observeStart receipt strictly before confirmed=1 under concurrent spinning Worker waiter", async () => {
    const env = makeS2a2OwnerEnv({ capacity: 16 });
    for (let round = 0; round < 10; round++) {
      const started = round % 2 === 0;
      const child = spawnChildRow(env, { observeStart: true });
      if (started) markStarted(child.state.signals.outcome);
      const { worker, done } = await startSpinWaiter(env.root.directory, env.root.pid, child.pid);
      claimOutcome(
        child.state.signals.outcome,
        started ? { kind: "exited", code: 11 } : { kind: "signaled", code: Signal.SIGKILL },
      );
      returnDirectoryProcess(child.handle);
      const confirmed = serveChildConfirmed(env.image.root, child.handle.slot, child.pid);
      expect(confirmed.autoReaped).toBe(false);
      expect(confirmed.confirmed).toBe(true);

      const result = await done;
      worker.terminate();
      expect(result.iterations).toBeGreaterThan(0);
      expect(result.sawChild).toBe(1);
      expect(result.unexpectedErrno).toBe(0);
      expect(findDirectoryProcess(env.root, child.pid)).toBeUndefined();
      expect(readSpawnStartReceipt(env.image.root, env.root.pid, child.pid)).toBe(
        started ? 0 : -ProcessErrno.CANCELED,
      );
      expect(releaseSpawnStartReceipt(env.image.root, env.root.pid, child.pid)).toBe(0);
    }
    expect(env.image.root.spawnStartReceipts.size).toBe(0);
  }, 30_000);

  test("observeStart receipts survive auto-reap (0 and -ECANCELED) under 550+ burst auto-reaps, zero leak across 4,200 release-before-auto-reap spawns, and exact 4,096 backpressure cap", () => {
    const env = makeS2a2OwnerEnv({ capacity: 32 });
    expect(
      serveGuestSignalDisposition(env.image, Signal.SIGCHLD, RuntimeSignalMode.IGNORE).result,
    ).toBe(0);

    // Child A: started -> exited -> auto-reaped -> non-consuming start_status returns 0.
    const childA = spawnChildRow(env, { observeStart: true });
    markStarted(childA.state.signals.outcome);
    claimOutcome(childA.state.signals.outcome, { kind: "exited", code: 0 });
    returnDirectoryProcess(childA.handle);
    expect(serveChildConfirmed(env.image.root, childA.handle.slot, childA.pid).autoReaped).toBe(
      true,
    );
    expect(findDirectoryProcess(env.root, childA.pid)).toBeUndefined();

    // Child B: killed BEFORE started -> auto-reaped -> non-consuming start_status returns -ECANCELED.
    const childB = spawnChildRow(env, { observeStart: true });
    claimOutcome(childB.state.signals.outcome, { kind: "signaled", code: Signal.SIGKILL });
    returnDirectoryProcess(childB.handle);
    expect(serveChildConfirmed(env.image.root, childB.handle.slot, childB.pid).autoReaped).toBe(
      true,
    );
    expect(findDirectoryProcess(env.root, childB.pid)).toBeUndefined();

    // Burst pressure: 550 intervening auto-reaps (mix of non-observed and observed+released).
    for (let i = 0; i < 550; i++) {
      const burst = spawnChildRow(env, { observeStart: i % 2 === 0 });
      markStarted(burst.state.signals.outcome);
      claimOutcome(burst.state.signals.outcome, { kind: "exited", code: 0 });
      returnDirectoryProcess(burst.handle);
      expect(serveChildConfirmed(env.image.root, burst.handle.slot, burst.pid).autoReaped).toBe(
        true,
      );
      if (i % 2 === 0) {
        expect(readSpawnStartReceipt(env.image.root, env.root.pid, burst.pid)).toBe(0);
        expect(releaseSpawnStartReceipt(env.image.root, env.root.pid, burst.pid)).toBe(0);
      }
    }

    // Both A and B receipts are still intact and non-consuming after 550 intervening auto-reaps!
    expect(readSpawnStartReceipt(env.image.root, env.root.pid, childA.pid)).toBe(0);
    expect(readSpawnStartReceipt(env.image.root, env.root.pid, childA.pid)).toBe(0);
    expect(readSpawnStartReceipt(env.image.root, env.root.pid, childB.pid)).toBe(
      -ProcessErrno.CANCELED,
    );
    expect(readSpawnStartReceipt(env.image.root, env.root.pid, childB.pid)).toBe(
      -ProcessErrno.CANCELED,
    );
    expect(releaseSpawnStartReceipt(env.image.root, env.root.pid, childA.pid)).toBe(0);
    expect(releaseSpawnStartReceipt(env.image.root, env.root.pid, childB.pid)).toBe(0);
    expect(readSpawnStartReceipt(env.image.root, env.root.pid, childA.pid)).toBe(
      -ProcessErrno.CHILD,
    );
    expect(readSpawnStartReceipt(env.image.root, env.root.pid, childB.pid)).toBe(
      -ProcessErrno.CHILD,
    );

    // Release-before-auto-reap loop (>4,096 spawns): proves auto-reap NEVER recreates a released entry!
    for (let i = 0; i < MAX_UNRELEASED_START_RECEIPTS + 150; i++) {
      const child = spawnChildRow(env, { observeStart: true });
      markStarted(child.state.signals.outcome);
      // Caller observes live row and releases BEFORE auto-reap runs.
      expect(releaseSpawnStartReceipt(env.image.root, env.root.pid, child.pid)).toBe(0);
      claimOutcome(child.state.signals.outcome, { kind: "exited", code: 0 });
      returnDirectoryProcess(child.handle);
      expect(serveChildConfirmed(env.image.root, child.handle.slot, child.pid).autoReaped).toBe(
        true,
      );
    }
    expect(env.image.root.spawnStartReceipts.size).toBe(0);

    // Exact 4,096 cap with -EAGAIN backpressure (zero lossy eviction).
    for (let i = 1; i <= MAX_UNRELEASED_START_RECEIPTS; i++) {
      reserveSpawnStartReceipt(env.image.root, env.root.pid, 100_000 + i);
    }
    expect(() => reserveSpawnStartReceipt(env.image.root, env.root.pid, 200_000)).toThrow(
      expect.objectContaining({ errno: ProcessErrno.AGAIN }),
    );
    expect(releaseSpawnStartReceipt(env.image.root, env.root.pid, 100_001)).toBe(0);
    reserveSpawnStartReceipt(env.image.root, env.root.pid, 200_000);
  });

  test("start-failed is never auto-reaped and emits no SIGCHLD under SIG_IGN or SA_NOCLDWAIT", () => {
    for (const mode of [
      RuntimeSignalMode.IGNORE,
      RuntimeSignalMode.HANDLE | RuntimeSignalFlags.NOCLDWAIT,
    ]) {
      const env = makeS2a2OwnerEnv({ capacity: 8 });
      expect(serveGuestSignalDisposition(env.image, Signal.SIGCHLD, mode).result).toBe(0);
      const child = spawnChildRow(env, { observeStart: true });
      claimOutcome(child.state.signals.outcome, {
        kind: "start-failed",
        code: failures.ENOENT.code,
      });
      const confirmed = serveChildConfirmed(env.image.root, child.handle.slot, child.pid);
      expect(confirmed.confirmed).toBe(true);
      expect(confirmed.autoReaped).toBe(false);

      // Row remains live with confirmed=1, zero SIGCHLD emitted, exact startup errno retained.
      const row = findDirectoryProcess(env.root, child.pid);
      expect(row).toBeDefined();
      expect(controlLoad(row!.confirmed, 0)).toBe(1);
      const parentState = directoryState(env.image.handle);
      expect(
        (controlLoad(parentState.signals.signalState, Signal.SIGCHLD) & SIGNAL_PENDING) !== 0,
      ).toBe(false);
      expect(readSpawnStartReceipt(env.image.root, env.root.pid, child.pid)).toBe(
        failures.ENOENT.wasi,
      );

      // Cleanly reaped via waitid (maps ENOENT -> CLD_EXITED 127).
      const reaped = waitIdDirectory(
        env.root.directory,
        env.root.pid,
        WaitIdType.P_PID,
        child.pid,
        WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG,
        () => env.root.pid,
        () => {},
      );
      expect(reaped).toEqual({
        pid: child.pid,
        code: SigchldCode.CLD_EXITED,
        status: 127,
        uid: 0,
        signo: Signal.SIGCHLD,
      });
    }
  });

  test("single-writer SIGCHLD coalescing (plain kill vs child exit, two child exits), SA_NOCLDSTOP, pre-existing zombie preservation, disposition clear, and exec reset", () => {
    const env = makeS2a2OwnerEnv({ capacity: 16 });
    const parentState = directoryState(env.image.handle);
    expect(
      serveGuestSignalDisposition(env.image, Signal.SIGCHLD, RuntimeSignalMode.HANDLE).result,
    ).toBe(0);

    // 1. Plain kill(SIGCHLD) sets SI_USER, then a racing child exit coalesces without overwriting!
    const c1 = spawnChildRow(env);
    markStarted(c1.state.signals.outcome);
    const killOut = serveGuestKillPid(env.image, env.root.pid, Signal.SIGCHLD);
    expect(killOut.pids).toEqual([env.root.pid]);
    claimOutcome(c1.state.signals.outcome, { kind: "exited", code: 42 });
    serveChildConfirmed(env.image.root, c1.handle.slot, c1.pid);
    const taken1 = takeSignalWithInfo(
      parentState.signals.signalState,
      parentState.signals.interrupt,
      parentState.signals.sigchldInfo,
    );
    expect(taken1.signal).toBe(Signal.SIGCHLD);
    expect(unpackSigchldInfo(taken1.sigchldInfoWord)).toEqual({
      pid: env.root.pid,
      code: SI_USER,
      status: 0,
    });

    // 2. Two child exits before one dispatch: first child's CLD_EXITED is preserved, second coalesces.
    const c2 = spawnChildRow(env);
    const c3 = spawnChildRow(env);
    markStarted(c2.state.signals.outcome);
    markStarted(c3.state.signals.outcome);
    claimOutcome(c2.state.signals.outcome, { kind: "exited", code: 19 });
    serveChildConfirmed(env.image.root, c2.handle.slot, c2.pid);
    claimOutcome(c3.state.signals.outcome, { kind: "signaled", code: Signal.SIGTERM });
    serveChildConfirmed(env.image.root, c3.handle.slot, c3.pid);
    const taken2 = takeSignalWithInfo(
      parentState.signals.signalState,
      parentState.signals.interrupt,
      parentState.signals.sigchldInfo,
    );
    expect(taken2.signal).toBe(Signal.SIGCHLD);
    expect(unpackSigchldInfo(taken2.sigchldInfoWord)).toEqual({
      pid: c2.pid,
      code: SigchldCode.CLD_EXITED,
      status: 19,
    });

    // 3. Pre-existing zombies (c1, c2, c3) are NOT retroactively reaped when switching to SIG_IGN or SA_NOCLDWAIT!
    expect(
      serveGuestSignalDisposition(env.image, Signal.SIGCHLD, RuntimeSignalMode.IGNORE).result,
    ).toBe(0);
    expect(findDirectoryProcess(env.root, c1.pid)).toBeDefined();
    expect(findDirectoryProcess(env.root, c2.pid)).toBeDefined();
    expect(findDirectoryProcess(env.root, c3.pid)).toBeDefined();

    // 4. SA_NOCLDSTOP suppresses stop/continue SIGCHLD while waitid still observes them.
    const c4 = spawnChildRow(env);
    markStarted(c4.state.signals.outcome);
    expect(
      serveGuestSignalDisposition(
        env.image,
        Signal.SIGCHLD,
        RuntimeSignalMode.HANDLE | RuntimeSignalFlags.NOCLDSTOP,
      ).result,
    ).toBe(0);
    publishWaitStopEvent(c4.state.signals.outcome, Signal.SIGSTOP);
    notifyParentChildState(env.image.root, c4.state, SigchldCode.CLD_STOPPED, Signal.SIGSTOP);
    expect(
      (controlLoad(parentState.signals.signalState, Signal.SIGCHLD) & SIGNAL_PENDING) !== 0,
    ).toBe(false);
    // Without SA_NOCLDSTOP, CLD_CONTINUED emits SIGCHLD.
    expect(
      serveGuestSignalDisposition(env.image, Signal.SIGCHLD, RuntimeSignalMode.HANDLE).result,
    ).toBe(0);
    publishWaitContEvent(c4.state.signals.outcome);
    notifyParentChildState(env.image.root, c4.state, SigchldCode.CLD_CONTINUED, Signal.SIGCONT);
    const takenCont = takeSignalWithInfo(
      parentState.signals.signalState,
      parentState.signals.interrupt,
      parentState.signals.sigchldInfo,
    );
    expect(takenCont.signal).toBe(Signal.SIGCHLD);
    expect(unpackSigchldInfo(takenCont.sigchldInfoWord)).toEqual({
      pid: c4.pid,
      code: SigchldCode.CLD_CONTINUED,
      status: Signal.SIGCONT,
    });

    // 5. Setting disposition to SIG_DFL while SIGCHLD is pending clears SIGNAL_PENDING and zeroes sigchldInfo.
    publishSigchld(env.image.root, parentState, {
      pid: c4.pid,
      code: SigchldCode.CLD_EXITED,
      status: 5,
    });
    expect(
      (controlLoad(parentState.signals.signalState, Signal.SIGCHLD) & SIGNAL_PENDING) !== 0,
    ).toBe(true);
    expect(Atomics.load(parentState.sigchldInfo, 0)).not.toBe(0n);
    expect(
      serveGuestSignalDisposition(env.image, Signal.SIGCHLD, RuntimeSignalMode.DEFAULT).result,
    ).toBe(0);
    expect(
      (controlLoad(parentState.signals.signalState, Signal.SIGCHLD) & SIGNAL_PENDING) !== 0,
    ).toBe(false);
    expect(Atomics.load(parentState.sigchldInfo, 0)).toBe(0n);

    // 6. serveExecCommit resets SA_NOCLDSTOP/SA_NOCLDWAIT and drops spawnStartReceipts while preserving SIG_IGN.
    reserveSpawnStartReceipt(env.image.root, env.root.pid, 9999);
    expect(
      serveGuestSignalDisposition(
        env.image,
        Signal.SIGCHLD,
        RuntimeSignalMode.IGNORE | RuntimeSignalFlags.NOCLDSTOP | RuntimeSignalFlags.NOCLDWAIT,
      ).result,
    ).toBe(0);
    expect(controlLoad(parentState.sigchldFlags, 0)).toBe(
      SigchldFlags.NOCLDSTOP | SigchldFlags.NOCLDWAIT,
    );
    controlStore(parentState.imageAdmission, 0, -env.image.generation);
    const execRes = serveExecCommit(
      env.image.root,
      env.image.handle.slot,
      env.root.pid,
      env.image.generation,
    );
    expect(execRes.ok).toBe(true);
    controlStore(parentState.imageAdmission, 0, env.image.generation + 1);
    expect(controlLoad(parentState.sigchldFlags, 0)).toBe(0);
    expect(signalDisposition(parentState.signals.signalState, Signal.SIGCHLD)).toBe(
      SignalDisposition.IGNORE,
    );
    expect(readSpawnStartReceipt(env.image.root, env.root.pid, 9999)).toBe(-ProcessErrno.CHILD);

    // 7. Blocked SIG_IGN never queues SIGCHLD on child exit.
    const maskRes = serveGuestSignalMask(
      { ...env.image, generation: env.image.generation + 1 },
      SignalMaskHow.BLOCK,
      1n << BigInt(Signal.SIGCHLD - 1),
    );
    expect(maskRes.result).toBe(0);
    expect(
      (controlLoad(parentState.signals.signalState, Signal.SIGCHLD) & SIGNAL_BLOCKED) !== 0,
    ).toBe(true);
    const c5 = spawnChildRow(env);
    markStarted(c5.state.signals.outcome);
    claimOutcome(c5.state.signals.outcome, { kind: "exited", code: 3 });
    expect(serveChildConfirmed(env.image.root, c5.handle.slot, c5.pid).autoReaped).toBe(true);
    expect(
      (controlLoad(parentState.signals.signalState, Signal.SIGCHLD) & SIGNAL_PENDING) !== 0,
    ).toBe(false);
  });

  test("runtime_proc.waitid matrix: P_ALL/P_PID/P_PGID, WNOWAIT peek, WNOHANG zeroed siginfo, invalid args/EFAULT non-consuming, SA_RESTART + memory.grow() and EINTR", () => {
    const env = makeS2a2OwnerEnv({ capacity: 16 });
    const parentState = directoryState(env.image.handle);
    const descriptors = new DescriptorTable();
    cleanups.push(() => descriptors.dispose());
    const client = new WorkerProcessClient({
      transport: env.root,
      descriptors,
      codec: {
        export() {
          throw new Error("unused");
        },
        import() {
          throw new Error("unused");
        },
        discard() {},
      },
      postMessage() {},
    });

    const memory = new WebAssembly.Memory({ initial: 1, maximum: 4 });
    let waitHook: (() => void) | undefined;
    let dispatchHook: (() => number) | undefined;
    const dispatcher = new SignalDispatcher({
      signalView: () => ({
        physicalOutcome: parentState.signals.outcome,
        physicalInterrupt: parentState.signals.interrupt,
        signals: parentState.signals,
        spawnDiagnostic: "",
        localSignal: false,
      }),
      checkFatal: () => {},
      hasPendingLanding: () => false,
    });
    dispatcher.bind(() => dispatchHook?.() ?? DispatchFlags.NONE);
    const abi = new ProcessABI({
      processIdentity: parentState.processIdentity,
      memory,
      descriptors,
      fs: new TestVfs(),
      pid: env.root.pid,
      signals: parentState.signals,
      service: client,
      signalDispatcher: dispatcher,
      wait: () => {
        waitHook?.();
      },
    });

    // No children -> -ECHILD.
    expect(
      abi.imports.waitid!(WaitIdType.P_ALL, 0, WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG, 64),
    ).toBe(-ProcessErrno.CHILD);

    // Invalid idtype / id / options -> -EINVAL.
    expect(abi.imports.waitid!(99, 0, WaitIdOptions.WEXITED, 64)).toBe(-EINVAL);
    expect(abi.imports.waitid!(WaitIdType.P_PID, 0, WaitIdOptions.WEXITED, 64)).toBe(-EINVAL);
    expect(abi.imports.waitid!(WaitIdType.P_PGID, -1, WaitIdOptions.WEXITED, 64)).toBe(-EINVAL);
    expect(abi.imports.waitid!(WaitIdType.P_ALL, 0, WaitIdOptions.WNOHANG, 64)).toBe(-EINVAL);
    expect(abi.imports.waitid!(WaitIdType.P_ALL, 0, WaitIdOptions.WEXITED | 0x400, 64)).toBe(
      -EINVAL,
    );

    // Spawn two children in distinct process groups: c1 in caller's pgid, c2 in pgid 777.
    const c1 = spawnChildRow(env, { pgid: env.root.pid });
    const c2 = spawnChildRow(env, { pgid: 777 });
    markStarted(c1.state.signals.outcome);
    markStarted(c2.state.signals.outcome);

    // WNOHANG with running children -> returns 0 with all 20 bytes zeroed (never -EAGAIN!).
    new Uint8Array(memory.buffer, 64, WAITID_OUT_BYTES).fill(0xaa);
    expect(
      abi.imports.waitid!(WaitIdType.P_ALL, 0, WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG, 64),
    ).toBe(0);
    expect(readWaitIdStruct(memory, 64)).toEqual({
      siPid: 0,
      siCode: 0,
      siStatus: 0,
      siUid: 0,
      siSigno: 0,
    });

    // WNOWAIT on WSTOPPED & WCONTINUED leaves events intact for consuming waitid.
    publishWaitStopEvent(c1.state.signals.outcome, Signal.SIGTSTP);
    expect(
      abi.imports.waitid!(
        WaitIdType.P_PGID,
        0,
        WaitIdOptions.WSTOPPED | WaitIdOptions.WNOWAIT | WaitIdOptions.WNOHANG,
        64,
      ),
    ).toBe(0);
    expect(readWaitIdStruct(memory, 64)).toEqual({
      siPid: c1.pid,
      siCode: SigchldCode.CLD_STOPPED,
      siStatus: Signal.SIGTSTP,
      siUid: 0,
      siSigno: Signal.SIGCHLD,
    });
    // Consuming waitid still observes the exact same WSTOPPED event.
    expect(
      abi.imports.waitid!(WaitIdType.P_PGID, 0, WaitIdOptions.WSTOPPED | WaitIdOptions.WNOHANG, 64),
    ).toBe(0);
    expect(readWaitIdStruct(memory, 64).siCode).toBe(SigchldCode.CLD_STOPPED);
    // Second consuming WSTOPPED returns 0 with siPid=0.
    expect(
      abi.imports.waitid!(WaitIdType.P_PGID, 0, WaitIdOptions.WSTOPPED | WaitIdOptions.WNOHANG, 64),
    ).toBe(0);
    expect(readWaitIdStruct(memory, 64).siPid).toBe(0);

    // P_PGID explicit pgid 777 selects only c2; EFAULT out_ptr does NOT consume c2's zombie!
    claimOutcome(c2.state.signals.outcome, { kind: "exited", code: 33 });
    serveChildConfirmed(env.image.root, c2.handle.slot, c2.pid);
    expect(
      abi.imports.waitid!(
        WaitIdType.P_PGID,
        777,
        WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG,
        memory.buffer.byteLength - 4,
      ),
    ).toBe(-EFAULT);
    // WNOWAIT peek on c2 succeeds and does not reap.
    expect(
      abi.imports.waitid!(
        WaitIdType.P_PGID,
        777,
        WaitIdOptions.WEXITED | WaitIdOptions.WNOWAIT | WaitIdOptions.WNOHANG,
        64,
      ),
    ).toBe(0);
    expect(readWaitIdStruct(memory, 64)).toEqual({
      siPid: c2.pid,
      siCode: SigchldCode.CLD_EXITED,
      siStatus: 33,
      siUid: 0,
      siSigno: Signal.SIGCHLD,
    });
    expect(findDirectoryProcess(env.root, c2.pid)).toBeDefined();
    // Consuming waitid reaps c2.
    expect(
      abi.imports.waitid!(
        WaitIdType.P_PGID,
        777,
        WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG,
        64,
      ),
    ).toBe(0);
    expect(readWaitIdStruct(memory, 64).siPid).toBe(c2.pid);
    expect(findDirectoryProcess(env.root, c2.pid)).toBeUndefined();

    // Blocking waitid interrupted by handled signal WITHOUT SA_RESTART -> -EINTR, c1 stays live.
    expect(
      serveGuestSignalDisposition(env.image, Signal.SIGCHLD, RuntimeSignalMode.HANDLE).result,
    ).toBe(0);
    let claimedInfo: ReturnType<typeof readRawSiginfo> | undefined;
    waitHook = () => {
      waitHook = undefined;
      publishSigchld(env.image.root, parentState, {
        pid: 888,
        code: SI_USER,
        status: 0,
      });
    };
    dispatchHook = () => {
      const sig = abi.imports.claim_signal!(128);
      expect(sig).toBe(Signal.SIGCHLD);
      claimedInfo = readRawSiginfo(memory, 128);
      return DispatchFlags.RAN;
    };
    expect(abi.imports.waitid!(WaitIdType.P_PID, c1.pid, WaitIdOptions.WEXITED, 64)).toBe(-EINTR);
    expect(claimedInfo).toEqual({
      siCode: SI_USER,
      siPid: 888,
      siStatus: 0,
      siValLo: 0,
      siValHi: 0,
      siOverrun: 0,
    });

    // Blocking waitid interrupted by SA_RESTART handler that calls memory.grow() -> restarts,
    // reacquires grown memory buffer, and writes c1's exact exit siginfo!
    let grewInHandler = false;
    waitHook = () => {
      waitHook = () => {
        waitHook = undefined;
        claimOutcome(c1.state.signals.outcome, { kind: "exited", code: 55 });
        serveChildConfirmed(env.image.root, c1.handle.slot, c1.pid);
      };
      publishSigchld(env.image.root, parentState, {
        pid: env.root.pid,
        code: SI_USER,
        status: 0,
      });
    };
    dispatchHook = () => {
      const sig = abi.imports.claim_signal!(128);
      if (sig <= 0) return DispatchFlags.NONE;
      if (!grewInHandler) {
        grewInHandler = true;
        memory.grow(1);
      }
      return DispatchFlags.RAN | DispatchFlags.SA_RESTART;
    };
    expect(abi.imports.waitid!(WaitIdType.P_PID, c1.pid, WaitIdOptions.WEXITED, 64)).toBe(0);
    expect(grewInHandler).toBe(true);
    expect(readWaitIdStruct(memory, 64)).toEqual({
      siPid: c1.pid,
      siCode: SigchldCode.CLD_EXITED,
      siStatus: 55,
      siUid: 0,
      siSigno: Signal.SIGCHLD,
    });
  });

  test("packSigchldInfo / unpackSigchldInfo preserves full 32-bit pid, 4-bit code, and 16-bit status without tearing", () => {
    const cases = [
      { pid: 1, code: SI_USER, status: 0 },
      { pid: 2147483647, code: SigchldCode.CLD_EXITED, status: 255 },
      { pid: 42, code: SigchldCode.CLD_KILLED, status: Signal.SIGKILL },
      { pid: 99999, code: SigchldCode.CLD_STOPPED, status: Signal.SIGTSTP },
      { pid: 100000, code: SigchldCode.CLD_CONTINUED, status: Signal.SIGCONT },
    ];
    for (const c of cases) {
      expect(unpackSigchldInfo(packSigchldInfo(c))).toEqual(c);
    }
  });
});
