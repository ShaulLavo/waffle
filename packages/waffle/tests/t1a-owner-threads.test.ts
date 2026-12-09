import { afterEach, describe, expect, test } from "bun:test";
import { Worker } from "node:worker_threads";
import { controlCas, controlLoad } from "../core/control/cells.ts";
import { RuntimeSignalMode } from "../core/control/signal-restart.ts";
import { Wasi } from "../core/wasi.ts";
import { rewriteInterrupts } from "../interrupt/rewriter.ts";
import { bytes, declareSharedMemoryPlatform } from "../memory/platform.ts";
import { SharedMemoryLedger } from "../memory/reservations.ts";
import {
  ArbiterState,
  claimArbiterExecing,
  claimArbiterExiting,
  MAIN_THREAD_ID,
  readArbiter,
  releaseArbiterExecing,
} from "../proc/directory/arbiter.ts";
import { claimOutcome, outcomeWord, readOutcome } from "../proc/outcome.ts";
import { OwnerThreads, ThreadImagePhase } from "../proc/owner/threads.ts";
import {
  awaitStartPermit,
  PARK_LANE_BYTES,
  ParkLaneWord,
  PermitState,
  WAIT_REGISTRATION_WORDS,
} from "../core/control/park-lane.ts";
import { JOB_STOP_ACK_FUTEX } from "../proc/signals.ts";
import { ProcessErrno, ProcessError, Signal } from "../proc/types.ts";
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.ts";
import { defineProgramPackage, installPrograms } from "../programs/index.ts";
import { createRuntime } from "../runtime.ts";
import {
  AttachmentStep,
  DetachWitness,
  notifySupervisedWait,
  parkAttachment,
  ThreadAttachmentEpoch,
  type ThreadAttachmentProvider,
} from "../browser/process-broker/thread-attachments.ts";
import { ThreadParkHold } from "../browser/process-broker/thread-park.ts";
import { interruptWaitFixture } from "./fixtures/interrupt-wait-wasm.ts";
import type { WaitWorkerInput } from "./fixtures/interrupt-wait-worker.ts";
import { compileWat } from "./fixtures/stop-runtime.ts";
import { TestVfs } from "./vfs-test-fs.ts";

const cleanup: (() => void | Promise<unknown>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

function process() {
  const transport = createWorkerProcessTransport({ capacity: 4 });
  const row = workerProcessState(transport);
  return {
    row,
    handle: { directory: transport.directory, slot: transport.slot, pid: transport.pid },
    epoch: controlLoad(row.imageAdmission, 0),
  };
}
type Process = ReturnType<typeof process>;

function lane() {
  const buffer = new SharedArrayBuffer(PARK_LANE_BYTES);
  const words = new Int32Array(buffer);
  return {
    lane: buffer,
    permit: () => Atomics.load(words, ParkLaneWord.PERMIT),
    parks: () => Atomics.load(words, ParkLaneWord.PARK),
  };
}

function owner() {
  const gate = { stopped: false };
  return Object.assign(gate, { threads: new OwnerThreads({ jobStopped: () => gate.stopped }) });
}

function sealExec(p: Process): void {
  expect(claimArbiterExecing(p.row.signals.arbiter, MAIN_THREAD_ID)).toBe(true);
  expect(controlCas(p.row.imageAdmission, 0, p.epoch, -p.epoch)).toBe(p.epoch);
}

function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a refusal");
}

async function until(ready: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!ready()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(1);
  }
}

describe("process arbiter", () => {
  test("EXITING overrides EXECING and nothing overrides EXITING", () => {
    const arbiter = process().row.signals.arbiter;
    expect(readArbiter(arbiter)).toEqual({ kind: ArbiterState.RUNNING, tid: 0 });
    expect(claimArbiterExecing(arbiter, 3)).toBe(true);
    expect(readArbiter(arbiter)).toEqual({ kind: ArbiterState.EXECING, tid: 3 });
    expect(claimArbiterExecing(arbiter, MAIN_THREAD_ID)).toBe(false);
    expect(claimArbiterExiting(arbiter)).toBe(true);
    expect(claimArbiterExiting(arbiter)).toBe(false);
    expect(releaseArbiterExecing(arbiter, 3)).toBe(false);
    expect(claimArbiterExecing(arbiter, 3)).toBe(false);
    expect(readArbiter(arbiter).kind).toBe(ArbiterState.EXITING);
  });

  test("a released exec returns to RUNNING and thread ids stay below 2^29", () => {
    const arbiter = process().row.signals.arbiter;
    expect(claimArbiterExecing(arbiter, MAIN_THREAD_ID)).toBe(true);
    expect(releaseArbiterExecing(arbiter, MAIN_THREAD_ID)).toBe(true);
    expect(readArbiter(arbiter).kind).toBe(ArbiterState.RUNNING);
    expect(() => claimArbiterExecing(arbiter, 0)).toThrow(RangeError);
    expect(() => claimArbiterExecing(arbiter, 2 ** 29)).toThrow(RangeError);
  });

  test("every terminal outcome claim moves the row's arbiter to EXITING first", () => {
    for (const result of [
      { kind: "exited", code: 3 },
      { kind: "signaled", code: 9 },
    ] as const) {
      const { row } = process();
      expect(claimArbiterExecing(row.signals.arbiter, MAIN_THREAD_ID)).toBe(true);
      claimOutcome(row.signals.outcome, result);
      expect(readArbiter(row.signals.arbiter).kind).toBe(ArbiterState.EXITING);
      expect(readOutcome(row.signals.outcome)).toMatchObject(result);
    }
  });

  test("T-I9: proc_exit claims the arbiter before descriptors, locks and watches go", async () => {
    const { row } = process();
    const fs = new TestVfs();
    cleanup.push(() => fs.close());
    const guest = await compileWat(
      "exit.wat",
      `(module
        (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
        (memory (export "memory") 1)
        (func (export "_start") (call $exit (i32.const 7))))`,
    );
    const seen: { arbiter: number; preopen: boolean }[] = [];
    const wasi: Wasi = new Wasi({
      args: [],
      env: {},
      fs,
      preopens: { "/": "/" },
      stdout() {},
      stderr() {},
      sleep() {},
      exiting() {
        claimArbiterExiting(row.signals.arbiter);
        seen.push({
          arbiter: readArbiter(row.signals.arbiter).kind,
          preopen: wasi.descriptors.get(3) !== undefined,
        });
      },
    });
    const module = new WebAssembly.Module(guest);
    expect(wasi.descriptors.get(3)).toBeDefined();
    expect(wasi.launch(new WebAssembly.Instance(module, wasi.imports(module)))).toBe(7);
    expect(seen).toEqual([{ arbiter: ArbiterState.EXITING, preopen: true }]);
    expect(wasi.descriptors.get(3)).toBeUndefined();
    // A sibling image racing this exit can no longer seal an exec.
    expect(claimArbiterExecing(row.signals.arbiter, 2)).toBe(false);
  });
});

describe("T-I2: owner-granted start permits", () => {
  test("the main image is granted in its registration turn and joins the stop quorum", () => {
    const p = process();
    const { threads } = owner();
    const l = lane();
    const parked = l.parks();
    const ack = p.row.signals.jobStopAck;
    const image = threads.registerMain({
      key: 10,
      handle: p.handle,
      generation: p.epoch,
      parkLane: l.lane,
      ack,
    });
    expect(image.tid).toBe(MAIN_THREAD_ID);
    expect(l.permit()).toBe(PermitState.GRANTED);
    expect(l.parks()).not.toBe(parked);
    expect(threads.mainImage(p.handle.pid)?.key).toBe(10);
    expect(threads.quorumAcked(p.handle.pid, p.epoch, 5)).toBe(false);
    ack.store(0, 5);
    expect(threads.quorumAcked(p.handle.pid, p.epoch, 5)).toBe(true);
    ack.store(0, JOB_STOP_ACK_FUTEX);
    expect(threads.quorumAcked(p.handle.pid, p.epoch, 6)).toBe(true);
    expect(threads.quorumAcked(p.handle.pid, p.epoch + 1, 6)).toBeUndefined();
  });

  test("a job stop defers the grant until continue, and a pending image is outside the quorum", () => {
    const p = process();
    const state = owner();
    state.stopped = true;
    const l = lane();
    state.threads.registerMain({
      key: 11,
      handle: p.handle,
      generation: p.epoch,
      parkLane: l.lane,
      ack: p.row.signals.jobStopAck,
    });
    expect(l.permit()).toBe(PermitState.PENDING);
    expect(state.threads.quorumAcked(p.handle.pid, p.epoch, 1)).toBe(true);
    state.threads.settleLogical(p.row.processIdentity.pid);
    expect(l.permit()).toBe(PermitState.PENDING);
    state.stopped = false;
    state.threads.settleLogical(p.row.processIdentity.pid);
    expect(l.permit()).toBe(PermitState.GRANTED);
    expect(state.threads.quorumAcked(p.handle.pid, p.epoch, 1)).toBe(false);
  });

  test("an exit while the image is parked on its permit is never followed by a grant", () => {
    const p = process();
    const state = owner();
    state.stopped = true;
    const l = lane();
    state.threads.registerMain({
      key: 12,
      handle: p.handle,
      generation: p.epoch,
      parkLane: l.lane,
    });
    claimOutcome(p.row.signals.outcome, { kind: "signaled", code: 9 });
    state.threads.settlePermits(p.handle.pid);
    expect(l.permit()).toBe(PermitState.REVOKED);
    state.stopped = false;
    state.threads.settleLogical(p.row.processIdentity.pid);
    expect(l.permit()).toBe(PermitState.REVOKED);
    expect(state.threads.image(12)?.phase).toBe(ThreadImagePhase.REVOKED);
  });

  test("an exec seal revokes a parked thread's permit and admission refuses later threads", () => {
    const p = process();
    const state = owner();
    state.threads.registerMain({
      key: 13,
      handle: p.handle,
      generation: p.epoch,
      parkLane: lane().lane,
    });
    state.stopped = true;
    const sibling = lane();
    const ack = p.row.signals.jobStopAck;
    const thread = state.threads.admitThread(p.handle, p.epoch, {
      key: 14,
      parkLane: sibling.lane,
      ack,
    });
    expect(thread.tid).toBe(MAIN_THREAD_ID + 1);
    state.threads.settlePermits(p.handle.pid);
    expect(sibling.permit()).toBe(PermitState.PENDING);
    sealExec(p);
    state.stopped = false;
    state.threads.settlePermits(p.handle.pid);
    expect(sibling.permit()).toBe(PermitState.REVOKED);
    const refused = caught(() =>
      state.threads.admitThread(p.handle, p.epoch, { key: 15, parkLane: lane().lane, ack }),
    );
    expect(refused).toBeInstanceOf(ProcessError);
    expect((refused as ProcessError).errno).toBe(ProcessErrno.AGAIN);
  });

  test("tids count up and are never reused within an epoch, and the cap refuses with EAGAIN", () => {
    const p = process();
    const { threads } = owner();
    threads.registerMain({ key: 20, handle: p.handle, generation: p.epoch, parkLane: lane().lane });
    const ack = p.row.signals.jobStopAck;
    const admit = (key: number) =>
      threads.admitThread(p.handle, p.epoch, { key, parkLane: lane().lane, ack });
    expect(admit(21).tid).toBe(2);
    threads.imageStopped(21);
    expect([admit(22).tid, admit(23).tid, admit(24).tid, admit(25).tid]).toEqual([3, 4, 5, 6]);
    const refused = caught(() => admit(26));
    expect(refused).toBeInstanceOf(ProcessError);
    expect((refused as ProcessError).errno).toBe(ProcessErrno.AGAIN);
  });

  test("a late ready from a retired image or an older epoch is ignored", () => {
    const p = process();
    const { threads } = owner();
    threads.registerMain({ key: 30, handle: p.handle, generation: p.epoch, parkLane: lane().lane });
    const sibling = lane();
    threads.admitThread(p.handle, p.epoch, {
      key: 31,
      parkLane: sibling.lane,
      ack: p.row.signals.jobStopAck,
    });
    threads.settlePermits(p.handle.pid);
    expect(sibling.permit()).toBe(PermitState.GRANTED);
    expect(threads.ready(31, p.epoch - 1)).toBeUndefined();
    expect(threads.ready(31, p.epoch)?.tid).toBe(2);
    threads.imageStopped(31);
    expect(threads.ready(31, p.epoch)).toBeUndefined();
    expect(threads.ready(99, p.epoch)).toBeUndefined();
  });

  test("a retired image's pending permit is refused and its exec successor becomes main", () => {
    const p = process();
    const state = owner();
    state.stopped = true;
    const old = lane();
    state.threads.registerMain({
      key: 40,
      handle: p.handle,
      generation: p.epoch,
      parkLane: old.lane,
    });
    state.threads.retire(40);
    expect(old.permit()).toBe(PermitState.REVOKED);
    state.stopped = false;
    sealExec(p);
    expect(controlCas(p.row.imageAdmission, 0, -p.epoch, p.epoch + 1)).toBe(-p.epoch);
    expect(releaseArbiterExecing(p.row.signals.arbiter, MAIN_THREAD_ID)).toBe(true);
    const next = lane();
    state.threads.registerMain({
      key: 41,
      handle: p.handle,
      generation: p.epoch + 1,
      parkLane: next.lane,
    });
    expect(next.permit()).toBe(PermitState.GRANTED);
    expect(state.threads.mainImage(p.handle.pid)?.key).toBe(41);
  });

  test("a Worker parked on its permit runs only after a grant and never after a revoke", async () => {
    const parkAndDecide = async (decide: (permits: SharedArrayBuffer) => void) => {
      const l = lane();
      const worker = new Worker(new URL("./fixtures/t1a-permit-worker.ts", import.meta.url), {
        workerData: { lane: l.lane },
      });
      cleanup.push(() => worker.terminate());
      return new Promise<boolean>((resolve, reject) => {
        worker.once("error", reject);
        worker.on("message", (message: { kind: string; granted?: boolean }) => {
          if (message.kind === "parked") decide(l.lane);
          else resolve(message.granted!);
        });
      });
    };
    const register = (exiting: boolean) => (parkLane: SharedArrayBuffer) => {
      const p = process();
      if (exiting) claimArbiterExiting(p.row.signals.arbiter);
      owner().threads.registerMain({ key: 50, handle: p.handle, generation: p.epoch, parkLane });
    };
    expect(await parkAndDecide(register(false))).toBe(true);
    expect(await parkAndDecide(register(true))).toBe(false);
    expect(awaitStartPermit(lane().lane, () => true)).toBe(false);
  }, 20_000);
});

function waitInput(width: 4 | 8): WaitWorkerInput {
  return {
    bytes: rewriteInterrupts(interruptWaitFixture({ width }), {
      profile: "supervised-thread",
      interval: 1,
    }),
    memory: new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }),
    registration: new Int32Array(new SharedArrayBuffer(WAIT_REGISTRATION_WORDS * 4)),
    outcome: outcomeWord(),
    gate: new Int32Array(new SharedArrayBuffer(8)),
    address: 8,
    expected: width === 4 ? 0 : 0n,
    timeout: -1n,
    entry: "run",
    race: "before-native",
  };
}

describe("T-I7: supervised wait wake", () => {
  for (const width of [4, 8] as const) {
    test(`a notify loop started in the check-to-sleep window wakes wait${width * 8} without writing guest memory`, async () => {
      const config = waitInput(width);
      const worker = new Worker(new URL("./fixtures/interrupt-wait-worker.ts", import.meta.url), {
        workerData: config,
      });
      cleanup.push(() => worker.terminate());
      const reply = new Promise<{ kind: string; result?: number }>((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
      });
      // The guest published its registration and sits between its last check and the native wait.
      await until(() => Atomics.load(config.gate, 0) === 1, "the check-to-sleep window");
      let stopped = false;
      const shared = config.memory.buffer;
      if (!(shared instanceof SharedArrayBuffer)) throw new Error("guest memory is not shared");
      const loop = notifySupervisedWait(config.registration, shared, () => stopped);
      Atomics.store(config.gate, 1, 1);
      Atomics.notify(config.gate, 1);
      // Stop then continue: the waiter returns as a spurious wake; nothing wrote its value.
      expect(await reply).toEqual({ kind: "returned", result: 0, checks: 2 } as never);
      await loop;
      stopped = true;
      const words =
        width === 4
          ? Atomics.load(new Int32Array(config.memory.buffer), config.address / 4)
          : Atomics.load(new BigInt64Array(config.memory.buffer), config.address / 8);
      expect(words).toBe(config.expected);
    }, 20_000);
  }
});

interface FakeProvider {
  readonly provider: ThreadAttachmentProvider;
  live: number;
  closes: number;
  readonly detaches: DetachWitness[];
  witness?: () => void;
}

function fakeProvider(
  name: string,
  options: { readonly refuse?: boolean; readonly settle?: Promise<void> } = {},
): FakeProvider {
  const fake: Omit<FakeProvider, "provider"> = { live: 0, closes: 0, detaches: [] };
  const provider: ThreadAttachmentProvider = {
    name,
    attach: (_thread, witness) => {
      if (options.refuse) throw new Error(`${name} refused`);
      fake.live++;
      fake.witness = () => witness.noMoreAccess();
      return name;
    },
    revoke: () => options.settle,
    detach: (_thread, witness) => {
      fake.live--;
      fake.detaches.push(witness);
    },
    close: () => {
      fake.closes++;
    },
  };
  return Object.assign(fake, { provider });
}

describe("thread attachment lifecycle", () => {
  test("I13: a refusal at each attach step leaks no lane, park, wait word or ticket", () => {
    const names = ["park", "wait", "socket", "fs", "owner"];
    for (let refuseAt = 0; refuseAt < names.length; refuseAt++) {
      const fakes = names.map((name, at) => fakeProvider(name, { refuse: at === refuseAt }));
      const reports: unknown[] = [];
      const epoch = new ThreadAttachmentEpoch(
        1,
        fakes.map((fake) => fake.provider),
        (error) => reports.push(error),
      );
      expect(String(caught(() => epoch.attach({ tid: 2 })))).toContain(
        `${names[refuseAt]} refused`,
      );
      for (const fake of fakes) expect(fake.live).toBe(0);
      for (const fake of fakes.slice(0, refuseAt))
        expect(fake.detaches).toEqual([DetachWitness.UNPOSTED]);
      expect(reports).toEqual([]);
    }
  });

  test("I13: the real park lane returns its reservation when a later attach step refuses", () => {
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(1024 * 1024),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
    });
    const reservations = new SharedMemoryLedger(platform).openRuntime(platform);
    const baseline = reservations.snapshot().reservedBytes;
    const hold = new ThreadParkHold(reservations, 7, false);
    expect(reservations.snapshot().reservedBytes).toBe(baseline + PARK_LANE_BYTES);
    let unbound = 0;
    const epoch = new ThreadAttachmentEpoch(
      1,
      [parkAttachment(hold, () => () => unbound++), fakeProvider("fs", { refuse: true }).provider],
      () => {},
    );
    expect(() => epoch.attach({ tid: MAIN_THREAD_ID })).toThrow("fs refused");
    expect(unbound).toBe(1);
    expect(hold.isReleased).toBe(true);
    expect(reservations.snapshot().reservedBytes).toBe(baseline);
  });

  test("T-I6: revoke waits for a delayed settlement, and a repeat rejoins it", async () => {
    const settled = Promise.withResolvers<void>();
    const slow = fakeProvider("graphics", { settle: settled.promise });
    const epoch = new ThreadAttachmentEpoch(1, [slow.provider], () => {});
    epoch.attach({ tid: 1 });
    let done = false;
    const revoked = epoch.revoke({ tid: 1 });
    expect(epoch.revoke({ tid: 1 })).toBe(revoked);
    void revoked.then(() => {
      done = true;
    });
    await Bun.sleep(5);
    expect(done).toBe(false);
    expect(epoch.step("graphics", 1)).toBe(AttachmentStep.REVOKED);
    settled.resolve();
    await revoked;
    expect(done).toBe(true);
    epoch.detach({ tid: 1 }, DetachWitness.STOPPED);
    epoch.retire();
    expect(slow.closes).toBe(1);
  });

  test("T-I6: a provider's no-more-access witness while a CPU thread is live closes it exactly once", () => {
    const graphics = fakeProvider("graphics");
    const lanes = fakeProvider("fs");
    const epoch = new ThreadAttachmentEpoch(4, [lanes.provider, graphics.provider], () => {});
    epoch.attach({ tid: 1 });
    epoch.attach({ tid: 2 });
    graphics.witness!();
    graphics.witness!();
    expect(graphics.live).toBe(0);
    expect(graphics.detaches).toEqual([DetachWitness.PROVIDER, DetachWitness.PROVIDER]);
    expect(graphics.closes).toBe(1);
    expect(lanes.live).toBe(2);
    expect(lanes.closes).toBe(0);
    epoch.detach({ tid: 2 }, DetachWitness.STOPPED);
    epoch.detach({ tid: 1 }, DetachWitness.STOPPED);
    epoch.retire();
    expect(graphics.closes).toBe(1);
    expect(lanes.closes).toBe(1);
    expect(lanes.live).toBe(0);
  });

  test("T-I6: close runs once on exit, after the epoch's last detach", () => {
    const provider = fakeProvider("graphics");
    const epoch = new ThreadAttachmentEpoch(2, [provider.provider], () => {});
    epoch.attach({ tid: 1 });
    epoch.attach({ tid: 2 });
    epoch.retire();
    expect(provider.closes).toBe(0);
    expect((caught(() => epoch.attach({ tid: 3 })) as ProcessError).errno).toBe(ProcessErrno.AGAIN);
    epoch.detach({ tid: 1 }, DetachWitness.STOPPED);
    expect(provider.closes).toBe(0);
    epoch.detach({ tid: 2 }, DetachWitness.UNPROVEN);
    epoch.detach({ tid: 2 }, DetachWitness.STOPPED);
    epoch.retire();
    expect(provider.closes).toBe(1);
    expect(provider.detaches).toEqual([DetachWitness.STOPPED, DetachWitness.UNPROVEN]);
  });

  test("a synchronous revoke refusal is rethrown after every provider was revoked", () => {
    const revoked: string[] = [];
    const provider = (name: string, refuse: boolean): ThreadAttachmentProvider => ({
      name,
      attach: () => name,
      revoke: () => {
        revoked.push(name);
        if (refuse) throw new Error(`${name} revoke failed`);
      },
      detach: () => {},
    });
    const epoch = new ThreadAttachmentEpoch(
      1,
      [provider("fs", true), provider("owner", false)],
      () => {},
    );
    epoch.attach({ tid: 1 });
    expect(() => epoch.revoke({ tid: 1 })).toThrow("fs revoke failed");
    expect(revoked).toEqual(["fs", "owner"]);
  });
});

describe("ABORT signal mode", () => {
  function abortRuntime() {
    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      workers: {
        fs: new URL("../browser/fs-worker.ts", import.meta.url),
        processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
        preview1: new URL("../browser/preview1-worker.ts", import.meta.url),
      },
    });
    cleanup.push(() => runtime.dispose());
    return runtime;
  }

  const guest = (body: string) =>
    compileWat(
      "abort.wat",
      `(module
        (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
        (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
        (import "runtime_proc" "signal_mask" (func $mask (param i32 i32 i32) (result i32)))
        (import "runtime_proc" "claim_signal" (func $claim (param i32) (result i32)))
        (memory (export "memory") 1)
        (func (export "__waffle_signal_dispatch") (result i32)
          (drop (call $claim (i32.const 64)))
          (i32.const 1))
        (func (export "_start") ${body}))`,
    );

  async function run(wasm: Uint8Array<ArrayBuffer>) {
    const runtime = abortRuntime();
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "abort-mode",
        programs: [{ path: "/bin/abort", source: async () => wasm }],
      }),
    ]);
    return (await runtime.spawn("/bin/abort", [], { deadlineMs: 10_000 }).result).exit;
  }

  test("terminates by SIGABRT with a handler installed and SIGABRT blocked", async () => {
    const wasm = await guest(`
      (if (call $signal (i32.const ${Signal.SIGABRT}) (i32.const ${RuntimeSignalMode.HANDLE}))
        (then (call $exit (i32.const 2))))
      ;; Block SIGABRT: bit 5 of the 64-bit set at offset 32.
      (i64.store (i32.const 32) (i64.const 32))
      (if (call $mask (i32.const 0) (i32.const 32) (i32.const 0))
        (then (call $exit (i32.const 3))))
      (drop (call $signal (i32.const ${Signal.SIGABRT}) (i32.const ${RuntimeSignalMode.ABORT})))
      (call $exit (i32.const 4))`);
    expect(await run(wasm)).toMatchObject({ kind: "signaled", code: Signal.SIGABRT });
  }, 30_000);

  test("refuses any other signal with EINVAL and leaves the process running", async () => {
    const wasm = await guest(`
      (if (i32.eq
            (call $signal (i32.const ${Signal.SIGUSR1}) (i32.const ${RuntimeSignalMode.ABORT}))
            (i32.const -28))
        (then (call $exit (i32.const 0))))
      (call $exit (i32.const 1))`);
    expect(await run(wasm)).toMatchObject({ kind: "exited", code: 0 });
  }, 30_000);
});
