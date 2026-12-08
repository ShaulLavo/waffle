import { afterEach, describe, expect, test } from "bun:test";
import { EFAULT, EINTR, EINVAL, ENOSYS } from "../core/control/errno.js";
import {
  DispatchFlags,
  MAX_SIGNAL_NESTING,
  RestartClass,
  RestartError,
  runInterruptibleImport,
} from "../core/control/signal-restart.js";
import { DescriptorTable } from "../core/descriptors.js";
import { ProcessABI } from "../proc/abi.js";
import { SignalDispatcher } from "../proc/abi/signal-dispatcher.js";
import { RuntimeSignalMode } from "../proc/abi/signal-handlers.js";
import { controlLoad, type ControlCells } from "../proc/control.js";
import { outcomeWord } from "../proc/outcome.js";
import {
  createSignalState,
  requestSignal,
  setSignalDisposition,
  SignalDisposition,
  signalMask,
  SignalMaskHow,
  signalPending,
  type SignalTransport,
  type SignalView,
} from "../proc/signals.js";
import { Signal } from "../proc/types.js";
import { createRuntime } from "../runtime.js";
import { defineProgramPackage, installPrograms } from "../programs/index.js";
import { compileWat } from "./fixtures/stop-runtime.js";
import { TestVfs } from "./vfs-test-fs.js";

const CHLD_FLAG_NOCLDSTOP = 0x100;
const CHLD_FLAG_NOCLDWAIT = 0x200;
const SIGMASK_NO_DISPATCH = 0x100;
const SIGSET_BYTES = 8;
const RAW_SIGINFO_BYTES = 24;
const WAIT_JOB_CLEANUP = 2;

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

function makeTransport(): SignalTransport {
  const signalState = createSignalState();
  const interrupt: ControlCells = new Int32Array(new SharedArrayBuffer(4));
  const requestedSignal: ControlCells = new Int32Array(new SharedArrayBuffer(4));
  const outcome = outcomeWord();
  const park = new Int32Array(new SharedArrayBuffer(4));
  return { signalState, interrupt, requestedSignal, outcome, park };
}

function makeSignalView(signals: SignalTransport): SignalView {
  return {
    physicalOutcome: signals.outcome,
    physicalInterrupt: signals.interrupt,
    signals,
    spawnDiagnostic: "",
  };
}

function makeRuntime() {
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
      processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
      preview1: new URL("../browser/preview1-worker.ts", import.meta.url),
      notification: new URL("../browser/notification-worker.ts", import.meta.url),
    },
  });
  cleanup.push(() => runtime.dispose());
  return runtime;
}

async function waitForOutputContains(
  chunks: Uint8Array[],
  needle: string,
  timeoutMs = 5000,
): Promise<void> {
  const decoder = new TextDecoder();
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const joined = chunks.map((chunk) => decoder.decode(chunk)).join("");
    if (joined.includes(needle)) return;
    if (performance.now() >= deadline) {
      throw new Error(`timed out waiting for output "${needle}", got "${joined}"`);
    }
    await Bun.sleep(5);
  }
}

describe("S1b SignalDispatcher & runInterruptibleImport", () => {
  test("no-dispatcher and deferred (criticalDepth > 0) return onInterrupted without looping", () => {
    const transport = makeTransport();
    const view = makeSignalView(transport);
    setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
    requestSignal(transport, Signal.SIGUSR1, true);

    const dispatcher = new SignalDispatcher({
      signalView: () => view,
      checkFatal: () => {},
    });

    // 1. Raw guest without __waffle_signal_dispatch returns immediately on first attempt.
    let attemptsNoDisp = 0;
    const rawRes = runInterruptibleImport(
      dispatcher,
      () => {
        attemptsNoDisp++;
        throw new RestartError(RestartClass.SYS);
      },
      () => -EINTR,
    );
    expect(rawRes).toBe(-EINTR);
    expect(attemptsNoDisp).toBe(1);

    // 2. Bound dispatcher inside critical section returns deferred -> onInterrupted without spinning.
    let invoked = 0;
    dispatcher.bind(() => {
      invoked++;
      return DispatchFlags.RAN | DispatchFlags.SA_RESTART;
    });
    dispatcher.enterCritical();
    let attemptsDeferred = 0;
    const deferredRes = runInterruptibleImport(
      dispatcher,
      () => {
        attemptsDeferred++;
        throw new RestartError(RestartClass.SYS);
      },
      () => -EINTR,
    );
    dispatcher.exitCritical();
    expect(deferredRes).toBe(-EINTR);
    expect(attemptsDeferred).toBe(1);
    expect(invoked).toBe(0);
  });

  test("SYS, NOINTR, NOHAND restart classes and mixed multi-handler SA_RESTART arbitration", () => {
    const transport = makeTransport();
    const view = makeSignalView(transport);
    setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
    setSignalDisposition(transport.signalState, Signal.SIGUSR2, SignalDisposition.HANDLE);

    const dispatcher = new SignalDispatcher({
      signalView: () => view,
      checkFatal: () => {},
    });

    // SYS + SA_RESTART -> restarts and commits result.
    let sysAttempts = 0;
    let queue: number[] = [DispatchFlags.RAN | DispatchFlags.SA_RESTART];
    requestSignal(transport, Signal.SIGUSR1, true);
    dispatcher.bind(() => {
      const next = queue.shift();
      if (next === undefined) return DispatchFlags.NONE;
      // Clear pending bit as claim_signal would.
      if (queue.length === 0) {
        setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.IGNORE);
        setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
      }
      return next;
    });
    const sysRestarted = runInterruptibleImport(
      dispatcher,
      () => {
        sysAttempts++;
        if (sysAttempts === 1) throw new RestartError(RestartClass.SYS);
        return 77;
      },
      () => -EINTR,
    );
    expect(sysRestarted).toBe(77);
    expect(sysAttempts).toBe(2);

    // SYS + mixed (handler 1 SA_RESTART, handler 2 no SA_RESTART) -> returns EINTR.
    queue = [DispatchFlags.RAN | DispatchFlags.SA_RESTART, DispatchFlags.RAN];
    requestSignal(transport, Signal.SIGUSR1, true);
    let mixedAttempts = 0;
    const mixedRes = runInterruptibleImport(
      dispatcher,
      () => {
        mixedAttempts++;
        throw new RestartError(RestartClass.SYS);
      },
      () => -EINTR,
    );
    expect(mixedRes).toBe(-EINTR);
    expect(mixedAttempts).toBe(1);

    // NOHAND + SA_RESTART -> still returns EINTR when any handler ran.
    queue = [DispatchFlags.RAN | DispatchFlags.SA_RESTART];
    requestSignal(transport, Signal.SIGUSR1, true);
    let nohandAttempts = 0;
    const nohandRes = runInterruptibleImport(
      dispatcher,
      () => {
        nohandAttempts++;
        throw new RestartError(RestartClass.NOHAND);
      },
      () => -EINTR,
    );
    expect(nohandRes).toBe(-EINTR);
    expect(nohandAttempts).toBe(1);

    // NOINTR + non-SA_RESTART -> still restarts.
    queue = [DispatchFlags.RAN];
    requestSignal(transport, Signal.SIGUSR1, true);
    let nointrAttempts = 0;
    const nointrRes = runInterruptibleImport(
      dispatcher,
      () => {
        nointrAttempts++;
        if (nointrAttempts === 1) throw new RestartError(RestartClass.NOINTR);
        return 99;
      },
      () => -EINTR,
    );
    expect(nointrRes).toBe(99);
    expect(nointrAttempts).toBe(2);
  });

  test("MAX_SIGNAL_NESTING cap and exception (longjmp) unwind restore dispatcher state", () => {
    const transport = makeTransport();
    const view = makeSignalView(transport);
    setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
    requestSignal(transport, Signal.SIGUSR1, true);

    let maxObservedDepth = 0;
    let depth = 0;
    const dispatcher = new SignalDispatcher({
      signalView: () => view,
      checkFatal: () => {},
    });
    dispatcher.bind(() => {
      // Simulate libc prelude exiting critical section before invoking user handler.
      dispatcher.exitCritical();
      depth++;
      if (depth > maxObservedDepth) maxObservedDepth = depth;
      if (depth < MAX_SIGNAL_NESTING) {
        dispatcher.dispatchPendingSignals();
      } else {
        // One extra nested attempt at the cap must be a no-op, then clear pending to unwind linearly.
        const capped = dispatcher.dispatchPendingSignals();
        expect(capped).toEqual({ kind: "dispatched", handlersRun: 0, allRestart: true });
        setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.IGNORE);
        setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
      }
      depth--;
      return DispatchFlags.RAN;
    });
    dispatcher.dispatchPendingSignals();
    expect(maxObservedDepth).toBe(MAX_SIGNAL_NESTING);
    expect(dispatcher.isInCriticalSection).toBe(false);

    // Exception unwind (longjmp/siglongjmp) out of handler restores criticalDepth & hostDispatchDepth.
    requestSignal(transport, Signal.SIGUSR1, true);
    const jumpSentinel = new Error("simulated longjmp");
    let throwOnce = true;
    dispatcher.bind(() => {
      dispatcher.exitCritical();
      if (throwOnce) {
        throwOnce = false;
        throw jumpSentinel;
      }
      setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.IGNORE);
      return DispatchFlags.RAN;
    });
    expect(() => dispatcher.dispatchPendingSignals()).toThrow(jumpSentinel);
    expect(dispatcher.isInCriticalSection).toBe(false);
    // Subsequent dispatch still works cleanly.
    const afterUnwind = dispatcher.dispatchPendingSignals();
    expect(afterUnwind).toEqual({ kind: "dispatched", handlersRun: 1, allRestart: false });
  });

  test("CRITICAL_EXIT_DISPATCH preserves deferred RestartClass and isolates nested handlers", () => {
    const transport = makeTransport();
    const view = makeSignalView(transport);
    setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
    setSignalDisposition(transport.signalState, Signal.SIGUSR2, SignalDisposition.HANDLE);

    const dispatcher = new SignalDispatcher({
      signalView: () => view,
      checkFatal: () => {},
    });

    // 1. Deferred NOHAND (e.g. timed socket) never restarts even when handler has SA_RESTART.
    requestSignal(transport, Signal.SIGUSR1, true);
    dispatcher.bind(() => {
      dispatcher.exitCritical();
      setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.IGNORE);
      setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
      return DispatchFlags.RAN | DispatchFlags.SA_RESTART;
    });
    dispatcher.enterCritical();
    const interruptedNohand = runInterruptibleImport(
      dispatcher,
      () => {
        throw new RestartError(RestartClass.NOHAND);
      },
      () => -EINTR,
    );
    expect(interruptedNohand).toBe(-EINTR);
    expect(dispatcher.exitCriticalAndDispatch()).toBe(0);

    // 2. Deferred SYS with top-level SA_RESTART restarts even if that handler synchronously
    //    dispatches a nested non-SA_RESTART signal.
    requestSignal(transport, Signal.SIGUSR1, true);
    let step = 0;
    dispatcher.bind(() => {
      dispatcher.exitCritical();
      step++;
      if (step === 1) {
        setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.IGNORE);
        setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
        // Raise & dispatch nested non-SA_RESTART SIGUSR2 inside SIGUSR1's SA_RESTART handler.
        requestSignal(transport, Signal.SIGUSR2, true);
        dispatcher.dispatchPendingSignals();
        return DispatchFlags.RAN | DispatchFlags.SA_RESTART;
      }
      setSignalDisposition(transport.signalState, Signal.SIGUSR2, SignalDisposition.IGNORE);
      setSignalDisposition(transport.signalState, Signal.SIGUSR2, SignalDisposition.HANDLE);
      return DispatchFlags.RAN;
    });
    dispatcher.enterCritical();
    const interruptedSys = runInterruptibleImport(
      dispatcher,
      () => {
        throw new RestartError(RestartClass.SYS);
      },
      () => -EINTR,
    );
    expect(interruptedSys).toBe(-EINTR);
    expect(dispatcher.exitCriticalAndDispatch()).toBe(1);
    expect(step).toBe(2);
  });

  test("dispatchAfterEffect enforces checkFatal and bypasses dispatch when fork landing is pending", () => {
    const transport = makeTransport();
    const view = makeSignalView(transport);
    setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
    requestSignal(transport, Signal.SIGUSR1, true);

    let pendingLanding = true;
    let fatalChecks = 0;
    let dispatched = 0;
    const dispatcher = new SignalDispatcher({
      signalView: () => view,
      hasPendingLanding: () => pendingLanding,
      checkFatal: () => {
        fatalChecks++;
      },
    });
    dispatcher.bind(() => {
      dispatched++;
      setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.IGNORE);
      return DispatchFlags.RAN;
    });

    dispatcher.dispatchAfterEffect();
    expect(fatalChecks).toBe(1);
    expect(dispatched).toBe(0);

    pendingLanding = false;
    dispatcher.dispatchAfterEffect();
    expect(fatalChecks).toBeGreaterThanOrEqual(2);
    expect(dispatched).toBe(1);
  });
});

describe("S1b ProcessABI signal imports (claim_signal, sigsuspend, SIGCHLD flags, NO_DISPATCH)", () => {
  function makeAbiFixture() {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const transport = makeTransport();
    const view = makeSignalView(transport);
    const dispatcher = new SignalDispatcher({
      signalView: () => view,
      checkFatal: () => {},
    });
    const service = {
      cwd: () => "/",
      spawn: () => -ENOSYS,
      wait: () => null,
      childExited: () => false,
      waitJob: () => null,
      jobEmpty: () => false,
      jobCleanupReady: () => false,
      kill: () => {},
      killJob: () => {},
      defaultSignal: () => {},
      startStatus: () => 0,
      jobOf: () => 1,
    };
    const abi = new ProcessABI({
      memory: () => memory,
      descriptors: new DescriptorTable(),
      fs: new TestVfs(),
      pid: 2,
      processIdentity: { pid: 2, parentPid: 1 },
      service,
      signals: transport,
      signalView: view,
      park: transport.park,
      signalDispatcher: dispatcher,
    });
    return { memory, transport, view, dispatcher, abi };
  }

  test("SIGCHLD flags validation, NO_DISPATCH mask flag, and claim_signal EFAULT-before-consume", () => {
    const { memory, transport, dispatcher, abi } = makeAbiFixture();
    const imports = abi.imports;
    const dataView = new DataView(memory.buffer);

    // SIGCHLD accepts SA_NOCLDSTOP/SA_NOCLDWAIT with DFL/IGN/HANDLE, rejects on RAISE & non-SIGCHLD.
    expect(imports.signal!(Signal.SIGCHLD, RuntimeSignalMode.DEFAULT | CHLD_FLAG_NOCLDSTOP)).toBe(
      0,
    );
    expect(imports.signal!(Signal.SIGCHLD, RuntimeSignalMode.IGNORE | CHLD_FLAG_NOCLDWAIT)).toBe(0);
    expect(
      imports.signal!(
        Signal.SIGCHLD,
        RuntimeSignalMode.HANDLE | CHLD_FLAG_NOCLDSTOP | CHLD_FLAG_NOCLDWAIT,
      ),
    ).toBe(0);
    expect(imports.signal!(Signal.SIGCHLD, RuntimeSignalMode.RAISE | CHLD_FLAG_NOCLDSTOP)).toBe(
      -EINVAL,
    );
    expect(imports.signal!(Signal.SIGUSR1, RuntimeSignalMode.HANDLE | CHLD_FLAG_NOCLDSTOP)).toBe(
      -EINVAL,
    );

    // Typed-thread member rejects both signal_mask and claim_signal with -ENOSYS.
    const threadAbi = new ProcessABI({
      memory: () => memory,
      descriptors: new DescriptorTable(),
      fs: new TestVfs(),
      pid: 3,
      processIdentity: { pid: 3, parentPid: 1 },
      service: {
        cwd: () => "/",
        spawn: () => -ENOSYS,
        wait: () => null,
        childExited: () => false,
        waitJob: () => null,
        jobEmpty: () => false,
        jobCleanupReady: () => false,
        kill: () => {},
        killJob: () => {},
        defaultSignal: () => {},
        startStatus: () => 0,
        jobOf: () => 1,
      },
      signals: transport,
      signalView: makeSignalView(transport),
      threadMember: true,
    });
    expect(threadAbi.imports.signal_mask!(SignalMaskHow.BLOCK, 0, 8)).toBe(-ENOSYS);
    expect(threadAbi.imports.claim_signal!(64)).toBe(-ENOSYS);
    expect(threadAbi.imports.sigsuspend!(0, 0)).toBe(-ENOSYS);
    expect(threadAbi.imports.sigsuspend!(64, SIGSET_BYTES)).toBe(-ENOSYS);

    // Prepare blocked pending handled SIGUSR1 (non-zero guest offsets; 0 is NULL).
    expect(imports.signal!(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)).toBe(0);
    const usr1Bit = 1n << BigInt(Signal.SIGUSR1 - 1);
    const setPtr = 256;
    const oldPtr = 264;
    dataView.setBigUint64(setPtr, usr1Bit, true);
    expect(imports.signal_mask!(SignalMaskHow.BLOCK, setPtr, oldPtr)).toBe(0);
    expect(imports.signal!(Signal.SIGUSR1, RuntimeSignalMode.RAISE)).toBe(0);

    let dispatches = 0;
    dispatcher.bind(() => {
      dispatches++;
      // Invoke claim_signal with bad pointer first to verify EFAULT does not consume the signal.
      const badPtr = memory.buffer.byteLength - RAW_SIGINFO_BYTES + 4;
      expect(imports.claim_signal!(badPtr)).toBe(-EFAULT);
      expect(signalPending(transport)).toBe(true);

      // Valid claim_signal writes zeroed 24-byte raw siginfo and returns SIGUSR1.
      const infoPtr = 64;
      new Uint8Array(memory.buffer, infoPtr, RAW_SIGINFO_BYTES).fill(0xaa);
      const claimed = imports.claim_signal!(infoPtr);
      expect(claimed).toBe(Signal.SIGUSR1);
      const zeroed = new Uint8Array(memory.buffer, infoPtr, RAW_SIGINFO_BYTES);
      expect(zeroed).toEqual(new Uint8Array(RAW_SIGINFO_BYTES));
      return DispatchFlags.RAN;
    });

    // Unblock with NO_DISPATCH suppresses synchronous host dispatch.
    expect(imports.signal_mask!(SignalMaskHow.UNBLOCK | SIGMASK_NO_DISPATCH, setPtr, oldPtr)).toBe(
      0,
    );
    expect(dispatches).toBe(0);
    expect(signalPending(transport)).toBe(true);

    // Re-block then unblock without NO_DISPATCH triggers synchronous host dispatch.
    expect(imports.signal_mask!(SignalMaskHow.BLOCK, setPtr, oldPtr)).toBe(0);
    expect(imports.signal_mask!(SignalMaskHow.UNBLOCK, setPtr, oldPtr)).toBe(0);
    expect(dispatches).toBe(1);
    expect(signalPending(transport)).toBe(false);
  });

  test("sigsuspend restores oldMask on normal return, skips restore on longjmp unwind, and validates args", () => {
    const { memory, transport, dispatcher, abi } = makeAbiFixture();
    const imports = abi.imports;
    const dataView = new DataView(memory.buffer);

    expect(imports.sigsuspend!(0, 4)).toBe(-EINVAL);
    expect(imports.sigsuspend!(memory.buffer.byteLength - 4, SIGSET_BYTES)).toBe(-EFAULT);

    // Block SIGUSR1, raise it while blocked, then sigsuspend with empty mask.
    expect(imports.signal!(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)).toBe(0);
    const usr1Bit = 1n << BigInt(Signal.SIGUSR1 - 1);
    const usr2Bit = 1n << BigInt(Signal.SIGUSR2 - 1);
    const setPtr = 256;
    const oldPtr = 264;
    dataView.setBigUint64(setPtr, usr1Bit, true);
    expect(imports.signal_mask!(SignalMaskHow.SETMASK, setPtr, oldPtr)).toBe(0);
    expect(imports.signal!(Signal.SIGUSR1, RuntimeSignalMode.RAISE)).toBe(0);

    let mode: "normal" | "longjmp" = "normal";
    const jumpErr = new Error("sigsuspend longjmp");
    dispatcher.bind(() => {
      dispatcher.exitCritical();
      const claimed = imports.claim_signal!(128);
      expect(claimed).toBe(Signal.SIGUSR1);
      if (mode === "longjmp") throw jumpErr;
      return DispatchFlags.RAN;
    });

    // Normal return: temp mask (usr2Bit) unblocks SIGUSR1, runs handler, restores usr1Bit, returns -EINTR.
    dataView.setBigUint64(16, usr2Bit, true);
    expect(imports.sigsuspend!(16, SIGSET_BYTES)).toBe(-EINTR);
    expect(signalMask(transport.signalState)).toBe(usr1Bit);

    // Longjmp unwind: temp mask (usr2Bit) stays active; oldMask (usr1Bit) is NOT restored.
    expect(imports.signal!(Signal.SIGUSR1, RuntimeSignalMode.RAISE)).toBe(0);
    mode = "longjmp";
    expect(() => imports.sigsuspend!(16, SIGSET_BYTES)).toThrow(jumpErr);
    expect(signalMask(transport.signalState)).toBe(usr2Bit);
    expect(dispatcher.isInCriticalSection).toBe(false);
  });

  test("wait_job(CLEANUP) bypasses pending handled signals", () => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const transport = makeTransport();
    const view = makeSignalView(transport);
    setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
    requestSignal(transport, Signal.SIGUSR1, true);

    let waitJobCalls = 0;
    const dispatcher = new SignalDispatcher({
      signalView: () => view,
      checkFatal: () => {},
    });
    let dispatches = 0;
    dispatcher.bind(() => {
      dispatches++;
      // Dequeue SIGUSR1 like libc's claim_signal does so dispatchPendingSignals terminates.
      setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.IGNORE);
      setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
      return DispatchFlags.RAN;
    });
    const sharedWake = new Int32Array(new SharedArrayBuffer(4));
    const abi = new ProcessABI({
      memory: () => memory,
      descriptors: new DescriptorTable(),
      fs: new TestVfs(),
      pid: 2,
      processIdentity: { pid: 2, parentPid: 1 },
      service: {
        wake: sharedWake,
        cwd: () => "/",
        spawn: () => -ENOSYS,
        wait: () => null,
        childExited: () => false,
        waitJob: () => {
          waitJobCalls++;
          return waitJobCalls >= 2 ? { kind: "exited", code: 0, status: 0 } : null;
        },
        jobEmpty: () => {
          waitJobCalls++;
          return waitJobCalls >= 2;
        },
        jobCleanupReady: () => {
          waitJobCalls++;
          return waitJobCalls >= 2;
        },
        kill: () => {},
        killJob: () => {},
        defaultSignal: () => {},
        startStatus: () => 0,
        jobOf: () => 99,
      },
      signals: transport,
      signalView: view,
      wake: sharedWake,
      park: transport.park,
      signalDispatcher: dispatcher,
      wait: () => {},
    });

    // wait_job(0) is interruptible -> dispatches handled SIGUSR1 and returns -EINTR.
    expect(abi.imports.wait_job!(1, 0, 0)).toBe(-EINTR);
    expect(dispatches).toBe(1);

    // Re-publish SIGUSR1: wait_job(CLEANUP) must bypass handled SIGUSR1 and complete cleanup.
    requestSignal(transport, Signal.SIGUSR1, true);
    waitJobCalls = 0;
    dispatches = 0;
    expect(abi.imports.wait_job!(1, WAIT_JOB_CLEANUP, 0)).toBe(0);
    expect(dispatches).toBe(0);
    expect(waitJobCalls).toBe(3);
    expect(controlLoad(transport.signalState, Signal.SIGUSR1) & 4).toBe(4);
  });
});

describe("S1b real Worker delivery proofs (Delivery Points #1–#4 & raw no-dispatcher)", () => {
  test("Delivery Point #2: CPU-bound rewritten Wasm loop receives async SIGUSR1 at __waffle_fatal checkpoint", async () => {
    const wasm = await compileWat(
      "cpu-loop.wat",
      `
      (module
        (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (import "runtime_proc" "signal" (func $rp_signal (param i32 i32) (result i32)))
        (import "runtime_proc" "claim_signal" (func $claim_signal (param i32) (result i32)))
        (memory (export "memory") 1)
        (data (i32.const 100) "ready\\0a")
        ;; offset 0: volatile flag set by __waffle_signal_dispatch
        ;; offset 64..88: 24-byte raw siginfo
        (func (export "__waffle_signal_dispatch") (result i32)
          (local $sig i32)
          (local.set $sig (call $claim_signal (i32.const 64)))
          (if (i32.eq (local.get $sig) (i32.const 10))
            (then
              (i32.store (i32.const 0) (i32.const 42))
              (return (i32.const 1))
            )
          )
          (i32.const 0)
        )
        (func (export "_start")
          (drop (call $rp_signal (i32.const 10) (i32.const 2)))
          ;; write "ready\\n" to stdout (fd 1)
          (i32.store (i32.const 16) (i32.const 100))
          (i32.store (i32.const 20) (i32.const 6))
          (drop (call $fd_write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 24)))
          ;; Pure CPU spin loop with zero syscalls: only __waffle_fatal checkpoints run.
          (loop $spin
            (br_if $spin (i32.eqz (i32.load (i32.const 0))))
          )
          (call $proc_exit (i32.load (i32.const 0)))
        )
      )
    `,
    );
    const runtime = makeRuntime();
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "s1b-cpu-loop",
        programs: [{ path: "/bin/cpu-loop", source: async () => wasm }],
      }),
    ]);
    const stdoutChunks: Uint8Array[] = [];
    const handle = runtime.spawn("/bin/cpu-loop", [], {
      deadlineMs: 10_000,
      stdout: {
        onChunk: (chunk) => {
          stdoutChunks.push(Uint8Array.from(chunk));
        },
      },
    });
    await waitForOutputContains(stdoutChunks, "ready\n");
    await handle.signal(Signal.SIGUSR1);
    const result = await handle.result;
    expect(result.exit).toEqual({ kind: "exited", code: 42, status: 42 });
  });

  test("Raw Wasm guest without __waffle_signal_dispatch interrupts runtime_proc.poll without retry loop", async () => {
    const wasm = await compileWat(
      "raw-poll.wat",
      `
      (module
        (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (import "runtime_proc" "signal" (func $rp_signal (param i32 i32) (result i32)))
        (import "runtime_proc" "poll" (func $rp_poll (param i32 i32 i32 i32) (result i32)))
        (memory (export "memory") 1)
        (data (i32.const 100) "waiting\\0a")
        (func (export "_start")
          (local $ready i32)
          (local $taken i32)
          (drop (call $rp_signal (i32.const 10) (i32.const 2)))
          (i32.store (i32.const 16) (i32.const 100))
          (i32.store (i32.const 20) (i32.const 8))
          (drop (call $fd_write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 24)))
          ;; Poll with 0 subscriptions and infinite timeout: wakes on SIGUSR1 -> returns 0.
          (local.set $ready (call $rp_poll (i32.const 64) (i32.const 0) (i32.const -1) (i32.const 128)))
          (local.set $taken (call $rp_signal (i32.const 0) (i32.const 0)))
          (if (i32.and (i32.eq (local.get $ready) (i32.const 0)) (i32.eq (local.get $taken) (i32.const 10)))
            (then (call $proc_exit (i32.const 0)))
          )
          (call $proc_exit (i32.const 9))
        )
      )
    `,
    );
    const runtime = makeRuntime();
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "s1b-raw-poll",
        programs: [{ path: "/bin/raw-poll", source: async () => wasm }],
      }),
    ]);
    const stdoutChunks: Uint8Array[] = [];
    const handle = runtime.spawn("/bin/raw-poll", [], {
      deadlineMs: 10_000,
      stdout: {
        onChunk: (chunk) => {
          stdoutChunks.push(Uint8Array.from(chunk));
        },
      },
    });
    await waitForOutputContains(stdoutChunks, "waiting\n");
    await handle.signal(Signal.SIGUSR1);
    const result = await handle.result;
    expect(result.exit).toEqual({ kind: "exited", code: 0, status: 0 });
  });

  test("Delivery Point #4: real Worker sigsuspend wakes on async SIGUSR1, runs handler, restores mask", async () => {
    const wasm = await compileWat(
      "sigsuspend.wat",
      `
      (module
        (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (import "runtime_proc" "signal" (func $rp_signal (param i32 i32) (result i32)))
        (import "runtime_proc" "signal_mask" (func $rp_mask (param i32 i32 i32) (result i32)))
        (import "runtime_proc" "claim_signal" (func $claim_signal (param i32) (result i32)))
        (import "runtime_proc" "sigsuspend" (func $rp_sigsuspend (param i32 i32) (result i32)))
        (memory (export "memory") 1)
        (data (i32.const 100) "parked\\0a")
        (func (export "__waffle_signal_dispatch") (result i32)
          (local $sig i32)
          (local.set $sig (call $claim_signal (i32.const 64)))
          (if (i32.eq (local.get $sig) (i32.const 10))
            (then
              (i32.store (i32.const 0) (i32.add (i32.load (i32.const 0)) (i32.const 1)))
              (return (i32.const 1))
            )
          )
          (i32.const 0)
        )
        (func (export "_start")
          (local $rc i32)
          (drop (call $rp_signal (i32.const 10) (i32.const 2)))
          ;; Block SIGUSR1 (bit 9 = 512)
          (i64.store (i32.const 32) (i64.const 512))
          (drop (call $rp_mask (i32.const 0) (i32.const 32) (i32.const 40)))
          (i32.store (i32.const 16) (i32.const 100))
          (i32.store (i32.const 20) (i32.const 7))
          (drop (call $fd_write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 24)))
          ;; sigsuspend with empty mask at offset 48 (8 bytes)
          (i64.store (i32.const 48) (i64.const 0))
          (local.set $rc (call $rp_sigsuspend (i32.const 48) (i32.const 8)))
          ;; Query current mask into offset 56: must be restored to 512.
          (drop (call $rp_mask (i32.const 0) (i32.const 0) (i32.const 56)))
          (if (i32.and
                (i32.eq (local.get $rc) (i32.const -27))
                (i32.and
                  (i32.eq (i32.load (i32.const 0)) (i32.const 1))
                  (i64.eq (i64.load (i32.const 56)) (i64.const 512))))
            (then (call $proc_exit (i32.const 0)))
          )
          (call $proc_exit (i32.const 7))
        )
      )
    `,
    );
    const runtime = makeRuntime();
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "s1b-sigsuspend",
        programs: [{ path: "/bin/sigsuspend", source: async () => wasm }],
      }),
    ]);
    const stdoutChunks: Uint8Array[] = [];
    const handle = runtime.spawn("/bin/sigsuspend", [], {
      deadlineMs: 10_000,
      stdout: {
        onChunk: (chunk) => {
          stdoutChunks.push(Uint8Array.from(chunk));
        },
      },
    });
    await waitForOutputContains(stdoutChunks, "parked\n");
    await handle.signal(Signal.SIGUSR1);
    const result = await handle.result;
    expect(result.exit).toEqual({ kind: "exited", code: 0, status: 0 });
  });
});
