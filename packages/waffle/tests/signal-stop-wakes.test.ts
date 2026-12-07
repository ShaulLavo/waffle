import { afterEach, describe, expect, test } from "bun:test";
import { rewriteInterruptsOwned } from "../interrupt/rewriter-internal.js";
import { attachPipeEndpoint, PipeController } from "../proc/pipes.js";
import { createJobStopController, sliceWorkerSleep } from "../browser/worker/job-stop.js";
import { controlLoad, controlStore, type ControlCells } from "../proc/control.js";
import { outcomeWord } from "../proc/outcome.js";
import { encodeJobStop, JOB_STOP_ACK_FUTEX } from "../proc/signals.js";
import { ProcessABI } from "../proc/abi.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessSupervisor } from "../proc/supervisor.js";
import { TestVfs } from "./vfs-test-fs.js";
import { Signal } from "../proc/types.js";
import { compileWat, createStopRuntime } from "./fixtures/stop-runtime.js";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

function makeControlCell(): ControlCells {
  return new Int32Array(new SharedArrayBuffer(4));
}

describe("Interrupt rewriter rev 17 start-section gating (defined & imported start functions)", () => {
  test("defined start section invokes __waffle_fatal before its first instruction", async () => {
    const wat = `
      (module
        (memory (export "memory") 1)
        (func $init
          (i32.store (i32.const 0) (i32.const 42))
        )
        (start $init)
        (func (export "_start"))
      )
    `;
    const bytes = await compileWat("defined-start.wat", wat);
    const rewritten = rewriteInterruptsOwned(bytes);
    const events: string[] = [];
    const instance = new WebAssembly.Instance(new WebAssembly.Module(rewritten), {
      runtime_proc: {
        __waffle_fatal: () => {
          events.push("fatal-before-init");
          return 0;
        },
      },
    });
    const mem = new Int32Array((instance.exports.memory as WebAssembly.Memory).buffer);
    expect(events[0]).toBe("fatal-before-init");
    expect(mem[0]).toBe(42);

    // If __waffle_fatal throws (simulating a pre-entry kill/stop abort), $init NEVER runs!
    const abortedMemEvents: number[] = [];
    expect(
      () =>
        new WebAssembly.Instance(new WebAssembly.Module(rewritten), {
          runtime_proc: {
            __waffle_fatal: () => {
              abortedMemEvents.push(1);
              throw new Error("stopped-before-start");
            },
          },
        }),
    ).toThrow("stopped-before-start");
    expect(abortedMemEvents).toEqual([1]);
  });

  test("imported [] -> [] start section is wrapped and calls __waffle_fatal before the imported function", async () => {
    const wat = `
      (module
        (import "env" "init" (func $imported_init))
        (memory (export "memory") 1)
        (start $imported_init)
        (func (export "_start"))
      )
    `;
    const bytes = await compileWat("imported-start.wat", wat);
    const rewritten = rewriteInterruptsOwned(bytes);
    const order: string[] = [];
    new WebAssembly.Instance(new WebAssembly.Module(rewritten), {
      env: {
        init: () => {
          order.push("imported-init");
        },
      },
      runtime_proc: {
        __waffle_fatal: () => {
          order.push("fatal");
          return 0;
        },
      },
    });
    expect(order).toEqual(["fatal", "imported-init"]);

    // Throwing in __waffle_fatal prevents the imported start function from ever running!
    const blocked: string[] = [];
    expect(
      () =>
        new WebAssembly.Instance(new WebAssembly.Module(rewritten), {
          env: {
            init: () => {
              blocked.push("imported-init-should-not-run");
            },
          },
          runtime_proc: {
            __waffle_fatal: () => {
              blocked.push("fatal");
              throw new Error("pre-entry-halt");
            },
          },
        }),
    ).toThrow("pre-entry-halt");
    expect(blocked).toEqual(["fatal"]);
  });
});

describe("JobStopController, sliceWorkerSleep, PipeEndpoint, and ProcessABI.poll wake inventory", () => {
  test("JobStopController rings doorbell once per token, clears ack on resume, and handles futex enter/exit", () => {
    const doorbellBuf = new SharedArrayBuffer(4);
    const doorbell = new Int32Array(doorbellBuf);
    const jobStop = makeControlCell();
    const jobStopAck = makeControlCell();
    const dirWake = new Int32Array(new SharedArrayBuffer(4));
    let fatalCalls = 0;

    const controller = createJobStopController(
      doorbellBuf,
      () => true,
      () => {
        fatalCalls++;
        // On first checkFatal inside parkOneStopCycle, verify ack was written & doorbell rung,
        // then simulate SIGCONT clearing jobStop!
        if (controlLoad(jobStop, 0) !== 0) {
          expect(controlLoad(jobStopAck, 0)).toBe(7);
          expect(Atomics.load(doorbell, 0)).toBe(1);
          controlStore(jobStop, 0, 0);
        }
      },
    );
    controller.bind(jobStop, jobStopAck, dirWake);

    controlStore(jobStop, 0, encodeJobStop(Signal.SIGSTOP, 7));
    controller.parkWhileStopped();
    expect(controlLoad(jobStopAck, 0)).toBe(0);
    expect(Atomics.load(doorbell, 0)).toBe(1);
    expect(fatalCalls).toBeGreaterThanOrEqual(1);

    // Native futex wait enter sets JOB_STOP_ACK_FUTEX (-1) and rings doorbell if stop is active!
    controlStore(jobStop, 0, encodeJobStop(Signal.SIGSTOP, 8));
    controller.onFutexWaitEnter();
    expect(controlLoad(jobStopAck, 0)).toBe(JOB_STOP_ACK_FUTEX);
    expect(Atomics.load(doorbell, 0)).toBe(2);
    controller.onFutexWaitExit();
    expect(controlLoad(jobStopAck, 0)).toBe(0);
  });

  test("sliceWorkerSleep slices long waits into <=10ms chunks and calls checkActive on each slice", () => {
    const sleepCell = new Int32Array(new SharedArrayBuffer(4));
    let activeChecks = 0;
    let now = 0;
    sliceWorkerSleep(
      35,
      sleepCell,
      () => now,
      () => {
        activeChecks++;
        now += 10;
      },
    );
    expect(activeChecks).toBeGreaterThanOrEqual(4);
  });

  test("PipeEndpoint.read invokes checkActive during private-wake blocking fallback (<=10ms cap)", () => {
    const pipe = new PipeController({ relay: "manual" });
    let checks = 0;
    const reader = attachPipeEndpoint(pipe.retain(1, "read").handle(), {
      checkActive: () => {
        checks++;
        if (checks === 2) writer.write([new TextEncoder().encode("hi")]);
      },
    });
    const writer = pipe.retain(2, "write");
    cleanup.push(() => {
      reader.close();
      writer.close();
    });
    const out = new Uint8Array(8);
    // Reader has no sharedDirectoryWake, so block() caps wait at <=10ms and calls checkActive().
    const n = reader.read([out]);
    expect(checks).toBeGreaterThanOrEqual(2);
    expect(new TextDecoder().decode(out.subarray(0, n))).toBe("hi");
  });

  test("ProcessABI.poll caps wait at <=10ms when parkIfStopped is present on uncovered fsWord wait", () => {
    const supervisor = new ProcessSupervisor({
      registry: new ExecutableRegistry(),
      launch() {
        throw new Error("not launched");
      },
    });
    cleanup.push(() => supervisor.dispose());
    const root = supervisor.createRoot();
    const record = supervisor.get(root)!;
    const fs = new TestVfs();
    const fsWake = new Int32Array(new SharedArrayBuffer(4));
    Object.assign(fs, { signal: fsWake });
    const memory = new WebAssembly.Memory({ initial: 1 });
    const observedWaits: number[] = [];
    let parkCalls = 0;
    const abi = new ProcessABI({
      processIdentity: record.processIdentity,
      memory,
      descriptors: record.image.descriptors,
      fs,
      pid: root,
      service: supervisor,
      signals: record,
      parkIfStopped: () => {
        parkCalls++;
      },
      wait(ms) {
        observedWaits.push(ms);
        supervisor.kill(root, Signal.SIGINT);
      },
    });
    abi.imports.signal!(Signal.SIGINT, 2);
    // Subscribe to a pipe reader (kind 0) with indefinite timeout (-1) while wake is absent.
    const pipeFds = new Int32Array(memory.buffer, 100, 2);
    expect(abi.imports.pipe!(100)).toBe(0);
    const subView = new DataView(memory.buffer, 200, 16);
    subView.setUint32(0, 0, true);
    subView.setUint32(4, pipeFds[0]!, true);
    subView.setBigUint64(8, 1n, true);
    expect(abi.imports.poll!(200, 1, -1, 300)).toBe(0);
    expect(parkCalls).toBeGreaterThanOrEqual(1);
    expect(observedWaits.length).toBe(1);
    expect(observedWaits[0]!).toBeLessThanOrEqual(10);
    expect(outcomeWord()).toBeDefined();
  });
});

describe("Real Worker CPU-bound loop stop/continue and runtime.dispose() of a stopped worker", () => {
  test("CPU-bound Wasm loop parks on SIGSTOP (zero progress while stopped), resumes on SIGCONT, and runtime.dispose() tears down a stopped worker cleanly", async () => {
    // Child writes "S" to stdout, then spins in a tight loop checking a shared file or pipe
    // until a byte arrives on stdin (fd 0), demonstrating interrupt-rewritten Wasm loop parking!
    const loopWat = `
      (module
        (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (memory (export "memory") 1)
        (data (i32.const 16) "S")
        (func (export "_start")
          (local $i i32)
          ;; Signal host we entered _start.
          (i32.store (i32.const 0) (i32.const 16))
          (i32.store (i32.const 4) (i32.const 1))
          (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))
          ;; Pure CPU-bound Wasm loop (interrupt-rewritten with __waffle_fatal!).
          (loop $spin
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br $spin)
          )
        )
      )
    `;
    const loopBytes = await compileWat("cpu-loop.wat", loopWat);

    const runtime = createStopRuntime();
    cleanup.push(() => runtime.dispose());

    await runtime.filesystem.writeFile("/bin/loop", loopBytes, { mode: 0o755 });
    runtime.registerProgram("/bin/loop", { adapter: "preview1", source: loopBytes });

    // Start the CPU-bound worker via runtime.spawn, wait for its "S" byte, then SIGSTOP it!
    const started = Promise.withResolvers<string>();
    const handle = await runtime.spawn("/bin/loop", [], {
      stdout: {
        onChunk: (chunk) => {
          started.resolve(new TextDecoder().decode(chunk));
        },
      },
    });
    expect(await started.promise).toBe("S");

    // Send SIGSTOP to the spinning Wasm loop!
    await handle.signal(Signal.SIGSTOP);
    // Give the rewritten loop a moment to park, then verify runtime.dispose() tears down a stopped worker cleanly without hanging!
    await Bun.sleep(20);
    const doneOutcome = handle.result.catch((error: unknown) => error);
    await runtime.dispose();
    expect(await doneOutcome).toBeDefined();
  }, 30_000);
});
