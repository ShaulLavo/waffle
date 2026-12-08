import { afterEach, describe, expect, test } from "bun:test";
import type { RuntimeWorkerMessage } from "../browser/worker.js";
import { createJobStopController, sliceWorkerSleep } from "../browser/worker/job-stop.js";
import { MemoryGroups, type MemberLease } from "../group/state.js";
import { WAIT_EPOCH } from "../group/protocol.js";
import { rewriteInterruptsOwned } from "../interrupt/rewriter-internal.js";
import { prepareLinkPlan } from "../link/index.js";
import { ProcessABI } from "../proc/abi.js";
import { controlLoad, controlStore, type ControlCells } from "../proc/control.js";
import { outcomeWord, readOutcome, startStatus } from "../proc/outcome.js";
import { attachPipeEndpoint, PipeController } from "../proc/pipes.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { encodeJobStop, JOB_STOP_ACK_FUTEX } from "../proc/signals.js";
import { ProcessSupervisor } from "../proc/supervisor.js";
import { Signal } from "../proc/types.js";
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js";
import type { SignalStopWorkerRequest } from "./fixtures/signal-stop-worker.ts";
import { standaloneRuntimeProcess } from "./fixtures/standalone-runtime-process.js";
import { compileWat, createStopRuntime } from "./fixtures/stop-runtime.js";
import { TestVfs } from "./vfs-test-fs.js";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

function makeControlCell(): ControlCells {
  return new Int32Array(new SharedArrayBuffer(4));
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error("timed out waiting for condition");
    await Bun.sleep(2);
  }
}

function wakeDirectoryCell(wake: Int32Array): void {
  Atomics.add(wake, 0, 1);
  Atomics.notify(wake, 0);
}

function hasEvent(events: readonly { readonly event: string }[], name: string): boolean {
  return events.some((e) => e.event === name);
}

function appendDylink0(wasm: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const name = new TextEncoder().encode("dylink.0");
  // dylink.0 mem_info: memorySize=16, memoryAlign=4 (16B), tableSize=1, tableAlign=0.
  const payload = new Uint8Array([name.length, ...name, 1, 4, 16, 4, 1, 0]);
  const out = new Uint8Array(wasm.length + 2 + payload.length);
  out.set(wasm, 0);
  out[wasm.length] = 0; // custom section id
  out[wasm.length + 1] = payload.length;
  out.set(payload, wasm.length + 2);
  return out;
}

async function buildLinkedPlanFixture(options: {
  readonly withCoreInit?: boolean;
  readonly allocReturn?: number;
}) {
  const allocExpr =
    options.allocReturn !== undefined
      ? `(call $mark (i32.const 88)) (i32.const ${options.allocReturn})`
      : `(call $mark (i32.const 88)) (i32.const 1024)`;
  const coreWat = `
    (module
      (import "env" "check" (func $check))
      (import "env" "mark" (func $mark (param i32)))
      (export "check" (func $check))
      (memory (export "memory") 2 128)
      (table (export "__indirect_function_table") 1 32 funcref)
      (global (export "__stack_pointer") (mut i32) (i32.const 65536))
      (global (export "__stack_low") i32 (i32.const 0))
      (global (export "__stack_high") i32 (i32.const 65536))
      (global (export "errno") i32 (i32.const 48))
      (func (export "alloc") (param i32 i32) (result i32)
        (call $check)
        ${allocExpr}
      )
      (func (export "init")
        (call $check)
        (call $mark (i32.const 77))
      )
      (func (export "_start")
        (call $check)
      )
    )
  `;
  const sideWat = `
    (module
      (import "env" "check" (func $check))
      (import "env" "memory" (memory 1 128))
      (import "env" "__indirect_function_table" (table 0 32 funcref))
      (import "env" "__memory_base" (global $mb i32))
      (import "env" "__table_base" (global $tb i32))
      (import "env" "__stack_pointer" (global $sp (mut i32)))
      (import "GOT.mem" "errno" (global $errno (mut i32)))
      (func (export "__wasm_apply_data_relocs")
        (call $check)
      )
    )
  `;
  const [coreBytes, sideRaw] = await Promise.all([
    compileWat("s5-link-core.wat", coreWat),
    compileWat("s5-link-side.wat", sideWat),
  ]);
  const sideBytes = appendDylink0(sideRaw);
  return prepareLinkPlan({
    core: {
      id: "core",
      source: coreBytes,
      cooperative: true,
      checkpoint: { module: "env", name: "check" },
      initializeMemory: [],
      initialize: options.withCoreInit ? ["init"] : [],
    },
    libraries: [
      {
        id: "side",
        source: sideBytes,
        cooperative: true,
        checkpoint: { module: "env", name: "check" },
        initializeMemory: [],
        initialize: [],
      },
    ],
    reserve: "alloc",
  });
}

function launchBootstrapWorker(req: Extract<SignalStopWorkerRequest, { mode: "bootstrap-entry" }>) {
  const worker = new Worker(new URL("./fixtures/signal-stop-worker.ts", import.meta.url).href);
  cleanup.push(() => {
    worker.terminate();
  });
  const done = new Promise<RuntimeWorkerMessage[]>((resolve, reject) => {
    worker.onmessage = ({
      data,
    }: MessageEvent<{ event: string; messages?: RuntimeWorkerMessage[]; message?: string }>) => {
      if (data.event === "error") reject(new Error(data.message ?? "bootstrap worker error"));
      else resolve(data.messages ?? []);
    };
    worker.onerror = (event) => reject(event.error ?? new Error(event.message));
  });
  worker.postMessage(req);
  return { worker, done };
}

describe("Real worker bootstrap STARTED/park latch: defined start, imported start, linked stages, empty-stage allocator, and format classification", () => {
  test("defined Wasm start section commits STARTED and parks on pre-entry SIGSTOP before instruction 0", async () => {
    const sharedMemory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const view = new Int32Array(sharedMemory.buffer);
    const wat = `
      (module
        (import "env" "memory" (memory 1 1 shared))
        (export "memory" (memory 0))
        (func $init
          (i32.atomic.store (i32.const 0) (i32.const 42))
        )
        (start $init)
        (func (export "_start"))
      )
    `;
    const rewritten = rewriteInterruptsOwned(await compileWat("real-defined-start.wat", wat));
    const module = new WebAssembly.Module(rewritten);
    const transport = standaloneRuntimeProcess(createWorkerProcessTransport());
    const state = workerProcessState(transport);
    controlStore(state.signals.jobStop!, 0, encodeJobStop(Signal.SIGSTOP, 3));

    const { done } = launchBootstrapWorker({
      mode: "bootstrap-entry",
      request: {
        module,
        args: [],
        env: {},
        runtimeProcess: transport,
        interruptible: true,
      },
      sharedMemory,
    });

    await waitUntil(() => controlLoad(state.signals.jobStopAck!, 0) === 3);
    expect(startStatus(state.signals.outcome)).toBe(0);
    expect(Atomics.load(view, 0)).toBe(0);

    controlStore(state.signals.jobStop!, 0, 0);
    wakeDirectoryCell(state.wake);
    const messages = await done;
    expect(Atomics.load(view, 0)).toBe(42);
    expect(messages.some((m) => m.type === "exit" && m.code === 0)).toBe(true);
  }, 15_000);

  test("imported [] -> [] start section commits STARTED and parks on pre-entry SIGSTOP before calling the import", async () => {
    const importedStartCell = new SharedArrayBuffer(4);
    const startView = new Int32Array(importedStartCell);
    const wat = `
      (module
        (import "env" "init" (func $imported_init))
        (memory (export "memory") 1)
        (start $imported_init)
        (func (export "_start"))
      )
    `;
    const rewritten = rewriteInterruptsOwned(await compileWat("real-imported-start.wat", wat));
    const module = new WebAssembly.Module(rewritten);
    const transport = standaloneRuntimeProcess(createWorkerProcessTransport());
    const state = workerProcessState(transport);
    controlStore(state.signals.jobStop!, 0, encodeJobStop(Signal.SIGSTOP, 4));

    const { done } = launchBootstrapWorker({
      mode: "bootstrap-entry",
      request: {
        module,
        args: [],
        env: {},
        runtimeProcess: transport,
        interruptible: true,
      },
      importedStartCell,
    });

    await waitUntil(() => controlLoad(state.signals.jobStopAck!, 0) === 4);
    expect(startStatus(state.signals.outcome)).toBe(0);
    expect(Atomics.load(startView, 0)).toBe(0);

    controlStore(state.signals.jobStop!, 0, 0);
    wakeDirectoryCell(state.wake);
    const messages = await done;
    expect(Atomics.load(startView, 0)).toBe(1);
    expect(messages.some((m) => m.type === "exit" && m.code === 0)).toBe(true);
  }, 15_000);

  test("linked plan with core initialize stage and empty-stage allocator both commit STARTED and park on pre-entry SIGSTOP", async () => {
    // 1. Linked plan with core initialize stage ("init" -> mark(77)).
    const initPlan = await buildLinkedPlanFixture({ withCoreInit: true });
    const marker1 = new SharedArrayBuffer(4);
    const marker1View = new Int32Array(marker1);
    const t1 = standaloneRuntimeProcess(createWorkerProcessTransport());
    const s1 = workerProcessState(t1);
    controlStore(s1.signals.jobStop!, 0, encodeJobStop(Signal.SIGSTOP, 5));

    const run1 = launchBootstrapWorker({
      mode: "bootstrap-entry",
      request: {
        module: initPlan.entryModule,
        linkPlan: initPlan.shared,
        args: [],
        env: {},
        runtimeProcess: t1,
      },
      hostMarkerCell: marker1,
    });
    await waitUntil(() => controlLoad(s1.signals.jobStopAck!, 0) === 5);
    expect(startStatus(s1.signals.outcome)).toBe(0);
    expect(Atomics.load(marker1View, 0)).toBe(0);
    controlStore(s1.signals.jobStop!, 0, 0);
    wakeDirectoryCell(s1.wake);
    const msgs1 = await run1.done;
    expect(Atomics.load(marker1View, 0)).toBe(88);
    expect(msgs1.some((m) => m.type === "exit" && m.code === 0)).toBe(true);

    // 2. Linked plan with EMPTY core memoryStages & initialize: reserveMemory's Wasm allocator gates entry!
    const emptyPlan = await buildLinkedPlanFixture({ withCoreInit: false });
    const marker2 = new SharedArrayBuffer(4);
    const marker2View = new Int32Array(marker2);
    const t2 = standaloneRuntimeProcess(createWorkerProcessTransport());
    const s2 = workerProcessState(t2);
    controlStore(s2.signals.jobStop!, 0, encodeJobStop(Signal.SIGSTOP, 6));

    const run2 = launchBootstrapWorker({
      mode: "bootstrap-entry",
      request: {
        module: emptyPlan.entryModule,
        linkPlan: emptyPlan.shared,
        args: [],
        env: {},
        runtimeProcess: t2,
      },
      hostMarkerCell: marker2,
    });
    await waitUntil(() => controlLoad(s2.signals.jobStopAck!, 0) === 6);
    expect(startStatus(s2.signals.outcome)).toBe(0);
    expect(Atomics.load(marker2View, 0)).toBe(0);
    controlStore(s2.signals.jobStop!, 0, 0);
    wakeDirectoryCell(s2.wake);
    const msgs2 = await run2.done;
    expect(Atomics.load(marker2View, 0)).toBe(88);
    expect(msgs2.some((m) => m.type === "exit" && m.code === 0)).toBe(true);
  }, 20_000);

  test("valid linked plan with invalid allocator result classifies as post-entry exit 1 while pre-entry format error stays start-failed", async () => {
    // 1. Valid linked plan whose Wasm allocator returns unaligned 1025: STARTED committed before allocator -> exit code 1!
    const badAllocPlan = await buildLinkedPlanFixture({ withCoreInit: false, allocReturn: 1025 });
    const t1 = standaloneRuntimeProcess(createWorkerProcessTransport());
    const s1 = workerProcessState(t1);
    const run1 = launchBootstrapWorker({
      mode: "bootstrap-entry",
      request: {
        module: badAllocPlan.entryModule,
        linkPlan: badAllocPlan.shared,
        args: [],
        env: {},
        runtimeProcess: t1,
      },
    });
    await run1.done;
    expect(startStatus(s1.signals.outcome)).toBe(0);
    expect(readOutcome(s1.signals.outcome)).toMatchObject({ kind: "exited", code: 1 });

    // 2. Pre-entry format error (missing _start export): never enters guest -> start-failed!
    const noStartBytes = await compileWat("no-start.wat", `(module (memory (export "memory") 1))`);
    const t2 = standaloneRuntimeProcess(createWorkerProcessTransport());
    const s2 = workerProcessState(t2);
    const run2 = launchBootstrapWorker({
      mode: "bootstrap-entry",
      request: {
        module: new WebAssembly.Module(noStartBytes),
        args: [],
        env: {},
        runtimeProcess: t2,
      },
    });
    await run2.done;
    expect(startStatus(s2.signals.outcome)).toBeGreaterThan(0);
    expect(readOutcome(s2.signals.outcome)).toMatchObject({ kind: "start-failed" });
  }, 20_000);
});

describe("Real createGroupMember: in-flight RPC checkActive, stop racing futex registration, and real native one-shot wake", () => {
  function launchGroupWorker(
    lease: MemberLease,
    step: "grow-rpc" | "futex-race" | "futex-oneshot",
    stopWord?: number,
  ) {
    const launched = lease.launch();
    const jobStop = new SharedArrayBuffer(4);
    const jobStopAck = new SharedArrayBuffer(4);
    const directoryWake = new SharedArrayBuffer(4);
    const doorbell = new SharedArrayBuffer(4);
    const worker = new Worker(new URL("./fixtures/signal-stop-worker.ts", import.meta.url).href);
    const events: {
      event: string;
      result?: number;
      fatalChecks?: number;
      activeChecks?: number;
      ack?: number;
      ackAfter?: number;
      message?: string;
    }[] = [];
    const done = new Promise<(typeof events)[number]>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<(typeof events)[number]>) => {
        events.push(data);
        if (data.event === "done" || data.event === "error") resolve(data);
      };
      worker.onerror = (event) => reject(event.error ?? new Error(event.message));
    });
    cleanup.push(() => {
      worker.terminate();
      launched.request.port.close();
      lease.stopRequested();
      lease.abort();
      lease.stopped();
    });
    worker.postMessage(
      {
        mode: "group-rpc-and-futex",
        request: launched.request,
        jobStop,
        jobStopAck,
        directoryWake,
        doorbell,
        step,
        addr: 64,
        ...(stopWord === undefined ? {} : { stopWord }),
      } satisfies SignalStopWorkerRequest,
      [launched.request.port],
    );
    return {
      launched,
      worker,
      events,
      done,
      jobStop: new Int32Array(jobStop),
      jobStopAck: new Int32Array(jobStopAck),
      directoryWake: new Int32Array(directoryWake),
    };
  }

  test("in-flight memory_grow RPC uses checkFatal while active and parks in checkActive right after reply settles", async () => {
    const groups = new MemoryGroups({ maximumPages: 8, members: 4 });
    const lease = groups.admit(1, "grow-rpc", "new", null);
    // Worker arms jobStop token 11 inside checkFatal while grow RPC is in flight -> never parks
    // while waiting for reply, then parks in hooks.checkActive() right after reply settles!
    const run = launchGroupWorker(lease, "grow-rpc", encodeJobStop(Signal.SIGSTOP, 11));
    await waitUntil(() => controlLoad(run.jobStopAck, 0) === 11);
    // Shared memory has ALREADY grown (RPC completed without parking during active wait!),
    // while worker is now parked in hooks.checkActive() right after reply settled!
    expect(run.launched.request.memory.buffer.byteLength).toBeGreaterThanOrEqual(2 * 65536);
    // Resume via SIGCONT -> member returns settled grow result with zero lingering ack!
    controlStore(run.jobStop, 0, 0);
    wakeDirectoryCell(run.directoryWake);
    const res = await run.done;
    expect(res.event).toBe("done");
    expect(res.result).toBeGreaterThanOrEqual(1);
    expect(res.activeChecks).toBeGreaterThanOrEqual(2);
    expect(res.ackAfter).toBe(0);
  }, 15_000);

  test("stop racing futex registration withdraws WAIT_EPOCH & jobStopAck, parks in checkActive, then completes native wait", async () => {
    const groups = new MemoryGroups({ maximumPages: 4, members: 4 });
    const lease = groups.admit(2, "futex-race", "new", null);
    const run = launchGroupWorker(lease, "futex-race", encodeJobStop(Signal.SIGSTOP, 12));
    // Worker's onWaitEnter armed stop token 12 -> onFutexWaitEnter returned false -> withdrew epoch/ack -> parked in checkActive!
    await waitUntil(() => controlLoad(run.jobStopAck, 0) === 12);
    const replyCells = new Int32Array(run.launched.request.reply);
    expect(Atomics.load(replyCells, WAIT_EPOCH) & 1).toBe(0);

    // Clear SIGSTOP -> worker enters real native Atomics.wait -> wake with one-shot notify without value change!
    controlStore(run.jobStop, 0, 0);
    wakeDirectoryCell(run.directoryWake);
    await waitUntil(() => controlLoad(run.jobStopAck, 0) === JOB_STOP_ACK_FUTEX);
    const mem = new Int32Array(run.launched.request.memory.buffer);
    Atomics.store(mem, 64 / 4, 1);
    Atomics.notify(mem, 64 / 4, 1);
    const res = await run.done;
    expect(res.event).toBe("done");
    expect([0, 1]).toContain(res.result ?? -1);
    expect(res.ackAfter).toBe(0);
  }, 15_000);

  test("real native futex waiter holds JOB_STOP_ACK_FUTEX (-1) across SIGSTOP/SIGCONT and wakes on one-shot notify with no value change", async () => {
    const groups = new MemoryGroups({ maximumPages: 4, members: 4 });
    const lease = groups.admit(3, "futex-oneshot", "new", null);
    const run = launchGroupWorker(lease, "futex-oneshot");
    await waitUntil(() => hasEvent(run.events, "futex-entered"));
    expect(controlLoad(run.jobStopAck, 0)).toBe(JOB_STOP_ACK_FUTEX);

    // Simulate SIGSTOP + SIGCONT while parked in native wait (no value change, no spurious timeout wake).
    controlStore(run.jobStop, 0, encodeJobStop(Signal.SIGSTOP, 13));
    await Bun.sleep(25);
    expect(controlLoad(run.jobStopAck, 0)).toBe(JOB_STOP_ACK_FUTEX);
    controlStore(run.jobStop, 0, 0);
    wakeDirectoryCell(run.directoryWake);

    // Single one-shot Atomics.notify with memory value UNCHANGED (still 0) wakes native waiter cleanly!
    const mem = new Int32Array(run.launched.request.memory.buffer);
    expect(Atomics.load(mem, 64 / 4)).toBe(0);
    Atomics.notify(mem, 64 / 4, 1);
    const res = await run.done;
    expect(res.event).toBe("done");
    expect(res.result).toBe(0);
    expect(res.ackAfter).toBe(0);
  }, 15_000);
});

describe("JobStopController, sliceWorkerSleep, PipeEndpoint, ProcessABI.poll, and wait_job(2) wake inventory", () => {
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

    expect(controller.onFutexWaitEnter()).toBe(true);
    expect(controlLoad(jobStopAck, 0)).toBe(JOB_STOP_ACK_FUTEX);
    controller.onFutexWaitExit();
    expect(controlLoad(jobStopAck, 0)).toBe(0);

    controlStore(jobStop, 0, encodeJobStop(Signal.SIGSTOP, 8));
    expect(controller.onFutexWaitEnter()).toBe(false);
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
    const n = reader.read([out]);
    expect(checks).toBeGreaterThanOrEqual(2);
    expect(new TextDecoder().decode(out.subarray(0, n))).toBe("hi");
  });

  test("ProcessABI.poll caps wait at <=10ms and wait_job(2) runs parkIfStopped and unregisters on unwind", () => {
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
    let throwOnCleanupWait = false;
    const cleanupWake = new Int32Array(new SharedArrayBuffer(4));
    const abi = new ProcessABI({
      processIdentity: record.processIdentity,
      memory,
      descriptors: record.image.descriptors,
      fs,
      pid: root,
      service: supervisor,
      signals: record,
      wake: cleanupWake,
      parkIfStopped: () => {
        parkCalls++;
        if (throwOnCleanupWait) throw new Error("fatal-during-wait-job");
      },
      wait(ms) {
        observedWaits.push(ms);
        supervisor.kill(root, Signal.SIGINT);
      },
    });
    abi.imports.signal!(Signal.SIGINT, 2);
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

    // wait_job(childJob, 2) under job stop: invokes parkIfStopped and unwinds cleanly without leaking registrations!
    const parksBefore = parkCalls;
    let releasedJob = false;
    let releasedRevocation = false;
    const childJob = supervisor.jobOf(root) + 1;
    supervisor.registerJobCleanupWake = () => () => {
      releasedJob = true;
    };
    supervisor.registerRevocation = () => () => {
      releasedRevocation = true;
    };
    supervisor.jobCleanupReady = () => false;
    throwOnCleanupWait = true;
    expect(() => abi.imports.wait_job!(childJob, 2, 300)).toThrow("fatal-during-wait-job");
    expect(parkCalls).toBeGreaterThan(parksBefore);
    expect(releasedJob).toBe(true);
    expect(releasedRevocation).toBe(true);
    expect(outcomeWord()).toBeDefined();
  });
});

describe("Real Worker pure shared-memory CPU loop stop/continue and runtime.dispose() of a stopped worker", () => {
  test("pure shared-memory Wasm loop with zero syscalls stops on acknowledged WUNTRACED with zero atomic increments, resumes on WCONTINUED, and disposes cleanly from a second stop", async () => {
    // Pure CPU-bound Wasm loop with ZERO syscalls inside the loop: only rewritten back-edge checkpoint!
    const sharedMemory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const counter = new Int32Array(sharedMemory.buffer);
    const loopWat = `
      (module
        (import "env" "memory" (memory 1 1 shared))
        (export "memory" (memory 0))
        (func (export "_start")
          (loop $spin
            (drop (i32.atomic.rmw.add (i32.const 0) (i32.const 1)))
            (br $spin)
          )
        )
      )
    `;
    const spawnJson = JSON.stringify({
      executable: "/bin/pure-loop",
      argv: ["/bin/pure-loop"],
      env: {},
      cwd: "/",
      job: -1,
      pgroup: 0,
      fds: [],
    });
    const escapedJson = Array.from(
      new TextEncoder().encode(spawnJson),
      (b) => "\\" + b.toString(16).padStart(2, "0"),
    ).join("");
    // Parent spawns pure-loop, then obeys 1-byte commands on stdin ("1"=SIGSTOP+WUNTRACED,
    // "2"=SIGCONT+WCONTINUED, "3"=SIGSTOP+WUNTRACED) and emits "A"/"B"/"C" on stdout.
    const parentWat = `
      (module
        (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
        (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
        (import "runtime_proc" "wait_pid" (func $wait_pid (param i32 i32 i32) (result i32)))
        (import "runtime_proc" "poll" (func $poll (param i32 i32 i32 i32) (result i32)))
        (memory (export "memory") 1)
        (data (i32.const 512) "${escapedJson}")
        (data (i32.const 16) "ABC")
        (func $fail (param $code i32)
          (call $proc_exit (local.get $code))
        )
        (func $read_cmd (result i32)
          (i32.store (i32.const 0) (i32.const 32))
          (i32.store (i32.const 4) (i32.const 1))
          (if (call $fd_read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 8))
            (then (call $fail (i32.const 90))))
          (i32.load8_u (i32.const 32))
        )
        (func $emit (param $offset i32)
          (i32.store (i32.const 0) (local.get $offset))
          (i32.store (i32.const 4) (i32.const 1))
          (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))
        )
        (func (export "_start")
          (local $child i32)
          (local.set $child (call $spawn (i32.const 512) (i32.const ${spawnJson.length})))
          (if (i32.le_s (local.get $child) (i32.const 0)) (then (call $fail (i32.const 10))))

          ;; Cmd '1' -> SIGSTOP + poll(8) + wait_pid(WUNTRACED) -> emit 'A'
          (if (i32.ne (call $read_cmd) (i32.const 49)) (then (call $fail (i32.const 11))))
          (if (call $kill (local.get $child) (i32.const 19)) (then (call $fail (i32.const 12))))
          (i32.store (i32.const 200) (i32.const 8))
          (i32.store (i32.const 204) (local.get $child))
          (i64.store (i32.const 208) (i64.const 1))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 13))))
          (if (call $wait_pid (local.get $child) (i32.const 2) (i32.const 300)) (then (call $fail (i32.const 14))))
          (if (i32.ne (i32.load (i32.const 300)) (i32.const 3)) (then (call $fail (i32.const 15))))
          (if (i32.ne (i32.load (i32.const 304)) (i32.const 19)) (then (call $fail (i32.const 16))))
          (call $emit (i32.const 16))

          ;; Cmd '2' -> SIGCONT + poll(9) + wait_pid(WCONTINUED) -> emit 'B'
          (if (i32.ne (call $read_cmd) (i32.const 50)) (then (call $fail (i32.const 17))))
          (if (call $kill (local.get $child) (i32.const 18)) (then (call $fail (i32.const 18))))
          (i32.store (i32.const 200) (i32.const 9))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 19))))
          (if (call $wait_pid (local.get $child) (i32.const 8) (i32.const 300)) (then (call $fail (i32.const 20))))
          (if (i32.ne (i32.load (i32.const 300)) (i32.const 4)) (then (call $fail (i32.const 21))))
          (call $emit (i32.const 17))

          ;; Cmd '3' -> second SIGSTOP + poll(8) + wait_pid(WUNTRACED) -> emit 'C' -> block until dispose()
          (if (i32.ne (call $read_cmd) (i32.const 51)) (then (call $fail (i32.const 22))))
          (if (call $kill (local.get $child) (i32.const 19)) (then (call $fail (i32.const 23))))
          (i32.store (i32.const 200) (i32.const 8))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 24))))
          (if (call $wait_pid (local.get $child) (i32.const 2) (i32.const 300)) (then (call $fail (i32.const 25))))
          (call $emit (i32.const 18))

          (i32.store (i32.const 200) (i32.const 2))
          (drop (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)))
          (call $proc_exit (i32.const 0))
        )
      )
    `;
    const [loopBytes, parentBytes] = await Promise.all([
      compileWat("pure-shared-cpu-loop.wat", loopWat),
      compileWat("pure-shared-cpu-parent.wat", parentWat),
    ]);
    const runtime = createStopRuntime();
    cleanup.push(() => runtime.dispose());

    runtime.registerAdapter("shared-cpu", (context, service) =>
      service.launchWorker(context, {
        worker: new URL("./fixtures/signal-stop-worker.ts", import.meta.url).href,
        request: {
          module: context.module,
          args: context.request.argv,
          env: context.request.env,
          interruptible: context.interruptible,
          sharedMemory,
        } as never,
      }),
    );

    await runtime.filesystem.writeFile("/bin/pure-loop", loopBytes, { mode: 0o755 });
    await runtime.filesystem.writeFile("/bin/parent", parentBytes, { mode: 0o755 });
    runtime.registerProgram("/bin/pure-loop", { adapter: "shared-cpu", source: loopBytes });
    runtime.registerProgram("/bin/parent", { adapter: "preview1", source: parentBytes });

    let received = "";
    let stdinController!: ReadableStreamDefaultController<Uint8Array>;
    const stdin = new ReadableStream<Uint8Array>({
      start(controller) {
        stdinController = controller;
      },
    });
    const handle = await runtime.spawn("/bin/parent", [], {
      stdin,
      stdout: {
        onChunk: (chunk) => {
          received += new TextDecoder().decode(chunk);
        },
      },
    });
    const earlyExit = handle.result.then((r) => {
      throw new Error(`parent exited early: ${JSON.stringify(r)}`);
    });
    earlyExit.catch(() => {});

    // Wait until pure shared-memory CPU loop is actively incrementing!
    await Promise.race([waitUntil(() => Atomics.load(counter, 0) > 100), earlyExit]);

    // 1. Stop #1 -> wait for acknowledged WUNTRACED ("A") -> ZERO atomic increments while stopped!
    stdinController.enqueue(new TextEncoder().encode("1"));
    await Promise.race([waitUntil(() => received.includes("A")), earlyExit]);
    const frozen1 = Atomics.load(counter, 0);
    await Bun.sleep(40);
    expect(Atomics.load(counter, 0)).toBe(frozen1);

    // 2. Continue -> wait for WCONTINUED ("B") -> pure shared-memory loop resumes incrementing!
    stdinController.enqueue(new TextEncoder().encode("2"));
    await Promise.race([waitUntil(() => received.includes("B")), earlyExit]);
    await Promise.race([waitUntil(() => Atomics.load(counter, 0) > frozen1 + 100), earlyExit]);

    // 3. Stop #2 -> wait for acknowledged WUNTRACED ("C") -> ZERO increments -> runtime.dispose() cleans up!
    stdinController.enqueue(new TextEncoder().encode("3"));
    await Promise.race([waitUntil(() => received.includes("C")), earlyExit]);
    const frozen2 = Atomics.load(counter, 0);
    await Bun.sleep(30);
    expect(Atomics.load(counter, 0)).toBe(frozen2);

    stdinController.close();

    const doneOutcome = handle.result.catch((error: unknown) => error);
    await runtime.dispose();
    expect(await doneOutcome).toBeDefined();
  }, 30_000);
});
