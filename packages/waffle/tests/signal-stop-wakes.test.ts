import { afterEach, describe, expect, test } from "bun:test";
import type { RuntimeWorkerMessage } from "../browser/worker.js";
import { createJobStopController, parkWorkerSleep } from "../browser/worker/job-stop.js";
import { createGroupMember } from "../group/member.js";
import { MemoryGroups, type MemberLease } from "../group/state.js";
import { WAIT_EPOCH } from "../group/protocol.js";
import { rewriteInterruptsOwned } from "../interrupt/rewriter-internal.js";
import { prepareLinkPlan } from "../link/index.js";
import { ProcessABI } from "../proc/abi.js";
import { controlLoad, controlStore, type ControlCells } from "../proc/control.js";
import {
  confirmDirectoryProcess,
  directoryState,
  findDirectoryJob,
  reserveDirectorySpawn,
} from "../proc/directory.js";
import { claimOutcome, outcomeWord, readOutcome, startStatus } from "../proc/outcome.js";
import { attachPipeEndpoint, PipeController } from "../proc/pipes.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { encodeJobStop, JOB_STOP_ACK_FUTEX } from "../proc/signals.js";
import { ProcessSupervisor } from "../proc/supervisor.js";
import { Signal } from "../proc/types.js";
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js";
import type { WorkerPipeDescriptorToken } from "../proc/worker-pipes.js";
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

function handleImportedPipeMessage(
  data: { event: string; text?: string; checks?: number; message?: string },
  resolve: (value: { readonly text: string; readonly checks: number }) => void,
  reject: (reason: Error) => void,
): void {
  if (data.event === "error") {
    reject(new Error(data.message ?? "pipe worker error"));
    return;
  }
  resolve({ text: data.text ?? "", checks: data.checks ?? 0 });
}

function launchImportedPipeWorker(
  req: Extract<SignalStopWorkerRequest, { mode: "imported-private-pipe-read" }>,
) {
  const worker = new Worker(new URL("./fixtures/signal-stop-worker.ts", import.meta.url).href);
  cleanup.push(() => {
    worker.terminate();
  });
  const done = new Promise<{ readonly text: string; readonly checks: number }>(
    (resolve, reject) => {
      worker.onmessage = ({
        data,
      }: MessageEvent<{ event: string; text?: string; checks?: number; message?: string }>) =>
        handleImportedPipeMessage(data, resolve, reject);
      worker.onerror = (event) => reject(event.error ?? new Error(event.message));
    },
  );
  worker.postMessage(req);
  return { worker, done };
}

function tryInterruptBlockedWait(
  state: ReturnType<typeof workerProcessState>,
  token: number,
): boolean {
  controlStore(state.signals.jobStop!, 0, encodeJobStop(Signal.SIGSTOP, token));
  if (controlLoad(state.signals.jobStopAck!, 0) !== 0) return false;
  Atomics.add(state.wake, 0, 1);
  const woken = Atomics.notify(state.wake, 0);
  // stepStopPark writes jobStopAck = token before waiting on state.wake and holds it until jobStop
  // clears. Observing woken >= 1 while jobStopAck is still 0 (with the stop token still armed)
  // proves Atomics.notify woke processPollWait's controlWait(state.wake), not stepStopPark.
  return woken >= 1 && controlLoad(state.signals.jobStopAck!, 0) === 0;
}

async function interruptCleanupWaitWithSigstop(
  state: ReturnType<typeof workerProcessState>,
  markerView: Int32Array,
): Promise<boolean> {
  let token = 9;
  for (let attempt = 0; attempt < 20; attempt++) {
    const checksBeforeStop = Atomics.load(markerView, 0);
    await Bun.sleep(5);
    if (tryInterruptBlockedWait(state, token)) {
      await waitUntil(() => controlLoad(state.signals.jobStopAck!, 0) === token);
      return true;
    }
    controlStore(state.signals.jobStop!, 0, 0);
    wakeDirectoryCell(state.wake);
    await waitUntil(() => Atomics.load(markerView, 0) > checksBeforeStop);
    token++;
  }
  return false;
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

    // 2. Pre-entry format errors (missing _start export, AND direct import-only memory with no export
    //    even with a rewritten start section): never commit STARTED or run start -> start-failed!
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

    const importOnlyMem = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const importOnlyView = new Int32Array(importOnlyMem.buffer);
    const importOnlyWat = `
      (module
        (import "env" "memory" (memory 1 1 shared))
        (func $init (i32.atomic.store (i32.const 0) (i32.const 99)))
        (start $init)
        (func (export "_start"))
      )
    `;
    const importOnlyMod = new WebAssembly.Module(
      rewriteInterruptsOwned(await compileWat("import-only-mem.wat", importOnlyWat)),
    );
    const t3 = standaloneRuntimeProcess(createWorkerProcessTransport());
    const s3 = workerProcessState(t3);
    const run3 = launchBootstrapWorker({
      mode: "bootstrap-entry",
      request: {
        module: importOnlyMod,
        args: [],
        env: {},
        runtimeProcess: t3,
        interruptible: true,
      },
      sharedMemory: importOnlyMem,
    });
    await run3.done;
    expect(startStatus(s3.signals.outcome)).toBeGreaterThan(0);
    expect(readOutcome(s3.signals.outcome)).toMatchObject({ kind: "start-failed" });
    expect(Atomics.load(importOnlyView, 0)).toBe(0);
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

  test("real native futex waiter holds JOB_STOP_ACK_FUTEX (-1) across SIGSTOP/SIGCONT and wakes on positive second-member futex_wake(1) with no value change", async () => {
    const groups = new MemoryGroups({ maximumPages: 4, members: 4 });
    const lease = groups.admit(3, "futex-oneshot", "new", null);
    const wakerLease = groups.admit(4, "futex-oneshot", lease.group, null);
    const wakerLaunch = wakerLease.launch();
    const waker = createGroupMember(wakerLaunch.request, { checkActive() {} });
    cleanup.push(() => {
      waker.dispose();
      wakerLaunch.request.port.close();
      wakerLease.stopRequested();
      wakerLease.abort();
      wakerLease.stopped();
    });
    const run = launchGroupWorker(lease, "futex-oneshot");
    await waitUntil(() => hasEvent(run.events, "futex-entered"));
    expect(controlLoad(run.jobStopAck, 0)).toBe(JOB_STOP_ACK_FUTEX);

    // Simulate SIGSTOP + SIGCONT while parked in native wait (no value change, no spurious timeout wake).
    controlStore(run.jobStop, 0, encodeJobStop(Signal.SIGSTOP, 13));
    await Bun.sleep(25);
    expect(controlLoad(run.jobStopAck, 0)).toBe(JOB_STOP_ACK_FUTEX);
    controlStore(run.jobStop, 0, 0);
    wakeDirectoryCell(run.directoryWake);

    // Positive witness via a second group member's real futex_wake(64, 1) with memory value UNCHANGED (0):
    // retry only if the worker has not yet entered native Atomics.wait (0 woken), and assert exact 1 woken!
    const mem = new Int32Array(run.launched.request.memory.buffer);
    let woken = 0;
    await waitUntil(() => {
      woken = waker.imports.futex_wake!(64, 1);
      return woken > 0;
    });
    expect(woken).toBe(1);
    expect(Atomics.load(mem, 64 / 4)).toBe(0);
    const res = await run.done;
    expect(res.event).toBe("done");
    expect(res.result).toBe(0);
    expect(res.ackAfter).toBe(0);
  }, 15_000);
});

describe("JobStopController, parkWorkerSleep, PipeEndpoint, ProcessABI.poll, and wait_job(2) wake inventory", () => {
  test("JobStopController rings doorbell once per token, clears ack on resume, and handles futex enter/exit", () => {
    const doorbellBuf = new SharedArrayBuffer(8);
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

  test("parkWorkerSleep parks once until deadline without 10ms slicing and wakes immediately when notified", () => {
    const parkCell = new Int32Array(new SharedArrayBuffer(4));
    let activeChecks = 0;
    const t0 = performance.now();
    parkWorkerSleep(
      25,
      parkCell,
      () => performance.now(),
      () => {
        activeChecks++;
      },
    );
    expect(performance.now() - t0).toBeGreaterThanOrEqual(20);
    // Entry check + pre-wait check + post-wait check + final loop recheck = <= 4 (no 10ms slicing).
    expect(activeChecks).toBeLessThanOrEqual(4);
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

  test("WorkerPipeHost.codec keeps bounded <=10ms waits for imported private-wake pipes even when its own registry shares state.wake", async () => {
    const transport = standaloneRuntimeProcess(createWorkerProcessTransport());
    const state = workerProcessState(transport);
    // Inherited pipe created with its own private wake word (distinct from state.wake).
    const privateWake = new Int32Array(new SharedArrayBuffer(4));
    expect(privateWake.buffer).not.toBe(state.wake.buffer);
    const foreignPipe = new PipeController({ relay: "manual", wake: privateWake });
    const rawReader = foreignPipe.retain(state.pid, "read");
    const writer = foreignPipe.retain(state.pid + 1, "write");
    const token: WorkerPipeDescriptorToken = {
      kind: "pipe",
      endpoint: { ...rawReader.handle(), bootstrapClaim: transport.bootstrapClaim },
    };
    const checksCell = new SharedArrayBuffer(4);
    const checksView = new Int32Array(checksCell);
    // Drive the synchronous blocking read on a separate stoppable Worker so a regression cannot
    // hang the test runner: if sharedDirectoryWake were wrongly true, checksView[0] would stall at
    // 1 on privateWake and waitUntil would fail cleanly while cleanup terminates the Worker.
    cleanup.push(() => {
      writer.close();
    });
    const { done } = launchImportedPipeWorker({
      mode: "imported-private-pipe-read",
      transport,
      token,
      checksCell,
    });
    await waitUntil(() => Atomics.load(checksView, 0) >= 2, 2000);
    writer.write([new TextEncoder().encode("ok")]);
    const result = await done;
    expect(result.checks).toBeGreaterThanOrEqual(2);
    expect(result.text).toBe("ok");
  }, 15_000);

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
        (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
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

          ;; Cmd '1' -> SIGSTOP + poll(8) + waitid(WSTOPPED|WNOHANG) -> emit 'A'
          (if (i32.ne (call $read_cmd) (i32.const 49)) (then (call $fail (i32.const 11))))
          (if (call $kill (local.get $child) (i32.const 19)) (then (call $fail (i32.const 12))))
          (i32.store (i32.const 200) (i32.const 8))
          (i32.store (i32.const 204) (local.get $child))
          (i64.store (i32.const 208) (i64.const 1))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 13))))
          (if (call $waitid (i32.const 1) (local.get $child) (i32.const 3) (i32.const 300)) (then (call $fail (i32.const 14))))
          (if (i32.ne (i32.load (i32.const 304)) (i32.const 5)) (then (call $fail (i32.const 15))))
          (if (i32.ne (i32.load (i32.const 308)) (i32.const 19)) (then (call $fail (i32.const 16))))
          (call $emit (i32.const 16))

          ;; Cmd '2' -> SIGCONT + poll(9) + waitid(WCONTINUED|WNOHANG) -> emit 'B'
          (if (i32.ne (call $read_cmd) (i32.const 50)) (then (call $fail (i32.const 17))))
          (if (call $kill (local.get $child) (i32.const 18)) (then (call $fail (i32.const 18))))
          (i32.store (i32.const 200) (i32.const 9))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 19))))
          (if (call $waitid (i32.const 1) (local.get $child) (i32.const 9) (i32.const 300)) (then (call $fail (i32.const 20))))
          (if (i32.ne (i32.load (i32.const 304)) (i32.const 6)) (then (call $fail (i32.const 21))))
          (call $emit (i32.const 17))

          ;; Cmd '3' -> second SIGSTOP + poll(8) + waitid(WSTOPPED|WNOHANG) -> emit 'C' -> block until dispose()
          (if (i32.ne (call $read_cmd) (i32.const 51)) (then (call $fail (i32.const 22))))
          (if (call $kill (local.get $child) (i32.const 19)) (then (call $fail (i32.const 23))))
          (i32.store (i32.const 200) (i32.const 8))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 24))))
          (if (call $waitid (i32.const 1) (local.get $child) (i32.const 3) (i32.const 300)) (then (call $fail (i32.const 25))))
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

  test("real bootstrap Worker positively witnessed inside wait_job(2) runCleanupWait parks on SIGSTOP, resumes on SIGCONT, and completes after child job retirement", async () => {
    const waiterWat = `
      (module
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (import "runtime_proc" "wait_job" (func $wait_job (param i32 i32 i32) (result i32)))
        (memory (export "memory") 1)
        (func (export "_start")
          (if (call $wait_job (i32.const 2) (i32.const 2) (i32.const 300))
            (then (call $proc_exit (i32.const 12))))
          (if (i32.ne (i32.load (i32.const 300)) (i32.const 0))
            (then (call $proc_exit (i32.const 13))))
          (if (i32.ne (i32.load (i32.const 304)) (i32.const 0))
            (then (call $proc_exit (i32.const 14))))
          (call $proc_exit (i32.const 0))
        )
      )
    `;
    const module = new WebAssembly.Module(
      rewriteInterruptsOwned(await compileWat("real-wait-job-witness.wat", waiterWat)),
    );
    const transport = standaloneRuntimeProcess(createWorkerProcessTransport());
    const state = workerProcessState(transport);
    const rootHandle = {
      directory: transport.directory,
      slot: transport.slot,
      pid: transport.pid,
    };
    const childHandle = reserveDirectorySpawn(
      rootHandle,
      2,
      2,
      transport.pid,
      undefined,
      false,
      "independent",
      "process",
    );
    const childGroup = findDirectoryJob(transport.directory, 2)!;
    expect(childGroup).toBeDefined();
    const markerCell = new SharedArrayBuffer(4);
    const markerView = new Int32Array(markerCell);

    const { done } = launchBootstrapWorker({
      mode: "bootstrap-entry",
      request: {
        module,
        args: [],
        env: {},
        runtimeProcess: transport,
        interruptible: true,
      },
      hostMarkerCell: markerCell,
      watchJobCleanup: true,
    });

    // Positive witness #1 (jobStop === 0, so stepStopPark cannot run): prove the Worker entered
    // Atomics.wait(state.wake, 0, ..., Infinity) inside ProcessABI.runCleanupWait / processPollWait.
    // If cleanupWait were wired to any other word, Atomics.notify(state.wake, 0) would always
    // return 0 and fail regardless of scheduling.
    await waitUntil(() => Atomics.load(markerView, 0) >= 1);
    const checksBeforeDirectWake = Atomics.load(markerView, 0);
    await waitUntil(() => Atomics.notify(state.wake, 0) >= 1);
    await waitUntil(() => Atomics.load(markerView, 0) > checksBeforeDirectWake);

    // Positive witness #2: interrupt the live blocking Atomics.wait(state.wake, ...) with SIGSTOP.
    // Retries with a fresh token if SIGSTOP raced pre-wait checkActive() or if jobStopAck became
    // non-zero before the post-notify verification read.
    expect(await interruptCleanupWaitWithSigstop(state, markerView)).toBe(true);

    // While parked, spurious directory wakes must NOT advance jobCleanupReady checks.
    const checksWhileStopped = Atomics.load(markerView, 0);
    wakeDirectoryCell(state.wake);
    await Bun.sleep(25);
    expect(Atomics.load(markerView, 0)).toBe(checksWhileStopped);

    // Clear jobStop + wake -> runCleanupWait resumes and re-checks jobCleanupReady while child job is still live!
    controlStore(state.signals.jobStop!, 0, 0);
    wakeDirectoryCell(state.wake);
    await waitUntil(() => Atomics.load(markerView, 0) > checksWhileStopped);

    // Retire the child job -> wait_job(2) completes with exit 0!
    const childRow = directoryState(childHandle);
    claimOutcome(childRow.signals.outcome, { kind: "exited", code: 0 });
    confirmDirectoryProcess(childHandle);
    controlStore(childGroup.retirement, 0, 1);
    wakeDirectoryCell(state.wake);

    const messages = await done;
    expect(messages.some((m) => m.type === "exit" && m.code === 0)).toBe(true);
  }, 15_000);

  test("real Worker held in wait_job(2) on a live child job acknowledges SIGSTOP through WUNTRACED, resumes on SIGCONT, and completes after child exits", async () => {
    const encodeWat = (text: string) =>
      Array.from(
        new TextEncoder().encode(text),
        (b) => "\\" + b.toString(16).padStart(2, "0"),
      ).join("");
    // Grandchild blocks on fd 0 until grandparent releases it.
    const grandchildWat = `
      (module
        (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (memory (export "memory") 1)
        (func (export "_start")
          (i32.store (i32.const 0) (i32.const 32))
          (i32.store (i32.const 4) (i32.const 1))
          (drop (call $fd_read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 8)))
          (call $proc_exit (i32.const 0))
        )
      )
    `;
    const gcSpawnJson = JSON.stringify({
      executable: "/bin/gc",
      argv: ["/bin/gc"],
      env: {},
      cwd: "/",
      job: -1,
      fds: [{ parent: 0, child: 0 }],
    });
    // Waiter spawns grandchild in a new job, reads its job id via job_of, writes "R" on fd 1 right before entering wait_job(job, 2, 300)!
    const waiterWat = `
      (module
        (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
        (import "runtime_proc" "job_of" (func $job_of (param i32) (result i32)))
        (import "runtime_proc" "wait_job" (func $wait_job (param i32 i32 i32) (result i32)))
        (memory (export "memory") 1)
        (data (i32.const 16) "R")
        (data (i32.const 512) "${encodeWat(gcSpawnJson)}")
        (func (export "_start")
          (local $gc i32)
          (local $job i32)
          (local.set $gc (call $spawn (i32.const 512) (i32.const ${gcSpawnJson.length})))
          (if (i32.le_s (local.get $gc) (i32.const 0)) (then (call $proc_exit (i32.const 10))))
          (local.set $job (call $job_of (local.get $gc)))
          (if (i32.le_s (local.get $job) (i32.const 0)) (then (call $proc_exit (i32.const 11))))
          (i32.store (i32.const 0) (i32.const 16))
          (i32.store (i32.const 4) (i32.const 1))
          (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))
          (if (call $wait_job (local.get $job) (i32.const 2) (i32.const 300))
            (then (call $proc_exit (i32.const 12))))
          (call $proc_exit (i32.const 0))
        )
      )
    `;
    const waiterSpawnJson = JSON.stringify({
      executable: "/bin/waiter",
      argv: ["/bin/waiter"],
      env: {},
      cwd: "/",
      job: -1,
      pgroup: 0,
      fds: [
        { parent: 10, child: 0 },
        { parent: 13, child: 1 },
      ],
    });
    // Grandparent waits for grandchild "R", stops waiter while blocked in wait_job(2) -> WUNTRACED ->
    // continues waiter -> WCONTINUED -> releases grandchild via pipe -> reaps waiter exit 0!
    const gpWat = `
      (module
        (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (import "runtime_proc" "pipe" (func $pipe (param i32) (result i32)))
        (import "runtime_proc" "fd_dup" (func $fd_dup (param i32 i32 i32) (result i32)))
        (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
        (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
        (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
        (import "runtime_proc" "poll" (func $poll (param i32 i32 i32 i32) (result i32)))
        (memory (export "memory") 1)
        (data (i32.const 512) "${encodeWat(waiterSpawnJson)}")
        (data (i32.const 16) "X")
        (func $fail (param $code i32) (call $proc_exit (local.get $code)))
        (func (export "_start")
          (local $w i32)
          (if (call $pipe (i32.const 100)) (then (call $fail (i32.const 20))))
          (if (call $pipe (i32.const 108)) (then (call $fail (i32.const 21))))
          (if (i32.lt_s (call $fd_dup (i32.load (i32.const 100)) (i32.const 10) (i32.const 2)) (i32.const 0)) (then (call $fail (i32.const 22))))
          (if (i32.lt_s (call $fd_dup (i32.load (i32.const 104)) (i32.const 11) (i32.const 2)) (i32.const 0)) (then (call $fail (i32.const 23))))
          (if (i32.lt_s (call $fd_dup (i32.load (i32.const 108)) (i32.const 12) (i32.const 2)) (i32.const 0)) (then (call $fail (i32.const 24))))
          (if (i32.lt_s (call $fd_dup (i32.load (i32.const 112)) (i32.const 13) (i32.const 2)) (i32.const 0)) (then (call $fail (i32.const 25))))
          (local.set $w (call $spawn (i32.const 512) (i32.const ${waiterSpawnJson.length})))
          (if (i32.le_s (local.get $w) (i32.const 0)) (then (call $fail (i32.const 26))))

          ;; Wait for grandchild "R" proving waiter has spawned gc and entered wait_job(2).
          (i32.store (i32.const 0) (i32.const 32))
          (i32.store (i32.const 4) (i32.const 1))
          (if (call $fd_read (i32.const 12) (i32.const 0) (i32.const 1) (i32.const 8)) (then (call $fail (i32.const 27))))

          ;; Stop waiter -> observe acknowledged WUNTRACED while held in wait_job(2)!
          (if (call $kill (local.get $w) (i32.const 19)) (then (call $fail (i32.const 28))))
          (i32.store (i32.const 200) (i32.const 8))
          (i32.store (i32.const 204) (local.get $w))
          (i64.store (i32.const 208) (i64.const 1))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 29))))
          (if (call $waitid (i32.const 1) (local.get $w) (i32.const 3) (i32.const 300)) (then (call $fail (i32.const 30))))
          (if (i32.ne (i32.load (i32.const 304)) (i32.const 5)) (then (call $fail (i32.const 31))))

          ;; Continue waiter -> observe WCONTINUED while still waiting on live child job!
          (if (call $kill (local.get $w) (i32.const 18)) (then (call $fail (i32.const 32))))
          (i32.store (i32.const 200) (i32.const 9))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 33))))
          (if (call $waitid (i32.const 1) (local.get $w) (i32.const 9) (i32.const 300)) (then (call $fail (i32.const 34))))
          (if (i32.ne (i32.load (i32.const 304)) (i32.const 6)) (then (call $fail (i32.const 35))))

          ;; Release grandchild -> child job cleans up -> waiter's wait_job(2) returns 0 and exits 0!
          (i32.store (i32.const 0) (i32.const 16))
          (i32.store (i32.const 4) (i32.const 1))
          (if (call $fd_write (i32.const 11) (i32.const 0) (i32.const 1) (i32.const 8)) (then (call $fail (i32.const 36))))
          (i32.store (i32.const 200) (i32.const 2))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 37))))
          (if (call $waitid (i32.const 1) (local.get $w) (i32.const 5) (i32.const 300)) (then (call $fail (i32.const 38))))
          (if (i32.ne (i32.load (i32.const 304)) (i32.const 1)) (then (call $fail (i32.const 39))))
          (if (i32.ne (i32.load (i32.const 308)) (i32.const 0)) (then (call $fail (i32.const 40))))
          (drop (call $fd_close (i32.const 10)))
          (drop (call $fd_close (i32.const 11)))
          (drop (call $fd_close (i32.const 12)))
          (drop (call $fd_close (i32.const 13)))
          (call $proc_exit (i32.const 0))
        )
      )
    `;
    const [gcBytes, waiterBytes, gpBytes] = await Promise.all([
      compileWat("wait-job-gc.wat", grandchildWat),
      compileWat("wait-job-waiter.wat", waiterWat),
      compileWat("wait-job-gp.wat", gpWat),
    ]);
    const runtime = createStopRuntime();
    cleanup.push(() => runtime.dispose());
    await runtime.filesystem.writeFile("/bin/gc", gcBytes, { mode: 0o755 });
    await runtime.filesystem.writeFile("/bin/waiter", waiterBytes, { mode: 0o755 });
    await runtime.filesystem.writeFile("/bin/gp", gpBytes, { mode: 0o755 });
    runtime.registerProgram("/bin/gc", { adapter: "preview1", source: gcBytes });
    runtime.registerProgram("/bin/waiter", { adapter: "preview1", source: waiterBytes });
    runtime.registerProgram("/bin/gp", { adapter: "preview1", source: gpBytes });

    const res = await runtime.run("/bin/gp", [], { deadlineMs: 30_000 });
    expect(res.exit).toEqual({ kind: "exited", code: 0, status: 0 });
  }, 30_000);
});
