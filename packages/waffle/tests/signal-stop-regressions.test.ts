import { afterEach, describe, expect, test } from "bun:test";
import { EINTR, EIO } from "../core/control/errno.ts";
import { DescriptorTable } from "../core/descriptors.ts";
import { controlLoad, controlStore } from "../proc/control.ts";
import {
  collectDirectoryProcess,
  confirmDirectoryProcess,
  directoryState,
  reserveDirectoryProcess,
  reserveDirectorySpawn,
} from "../proc/directory.ts";
import { claimOutcome, hasWaitStopEvent } from "../proc/outcome.ts";
import { ProcessABI } from "../proc/abi.ts";
import {
  deliverTtyGroupSignal,
  reconcileOwnerGroupLifecycles,
  serveGuestSetpgid,
} from "../proc/owner/groups.ts";
import { allocateOwnerRequestArea, OwnerRequestLane } from "../proc/owner/lane.ts";
import { serveForkExec, serveForkReserve } from "../proc/owner/fork.ts";
import type { OwnerLaunchPayload, OwnerRoot } from "../proc/owner/spawn.ts";
import {
  encodeOwnerDefaultStop,
  encodeOwnerSetpgid,
  encodeOwnerTtyIoctl,
  encodeOwnerTtyOpenPeer,
  encodeOwnerTtyOpenpt,
  encodeOwnerTtyWrite,
  writeOwnerForkReserveFixed,
} from "../proc/owner/request-codec.ts";
import { deliverOwnerGroupTargets } from "../proc/owner/signals.ts";
import {
  addLogicalMember,
  deliverLogicalJobControlSignal,
  hasCompletedLogicalStop,
  isLogicalProcessStopped,
  reconcilePendingLogicalStops,
  serveGuestSignalDisposition,
} from "../proc/owner/stop.ts";
import {
  changeSignalMask,
  copyForkChildSignals,
  createLocalSignalTransport,
  jobStopToken,
  publishSignal,
  SIGNAL_BLOCKED,
  SIGNAL_PENDING,
  SignalDisposition,
  SignalMaskHow,
  signalPending,
  takeSignal,
} from "../proc/signals.ts";
import { bindWorkerTtyTransport } from "../proc/tty/client.ts";
import { decodeTtyEndpointReply } from "../proc/tty/endpoint.ts";
import {
  decodeTermios,
  encodeTermios,
  TERMIOS_BYTES,
  TermiosLFlag,
  TtyIoctl,
} from "../proc/tty/table.ts";
import { createWorkerSignalView } from "../browser/worker/fork-controller.ts";
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.ts";
import { checkedWaitFlags, ProcessErrno, ProcessError, Signal } from "../proc/types.ts";
import type { SignalStopWorkerRequest } from "./fixtures/signal-stop-worker.ts";
import { compileWat, createStopRuntime } from "./fixtures/stop-runtime.ts";
import { makeS2a2OwnerEnv, mountS2a2OwnerService } from "./fixtures/s2a2-harness.ts";
import { TestVfs } from "./vfs-test-fs.ts";

const cleanup: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

function bit(sig: number): bigint {
  return 1n << BigInt(sig - 1);
}

function expectProcessErrorErrno(fn: () => unknown, expectedErrno: number): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ProcessError);
  expect((caught as ProcessError).errno).toBe(expectedErrno);
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error("timed out waiting for condition");
    await Bun.sleep(2);
  }
}

function mountRegressionOwner(capacity: number) {
  const env = makeS2a2OwnerEnv({ capacity });
  const { service } = mountS2a2OwnerService(env, { includeTtyTable: true });
  cleanup.push(() => {
    service.stop();
  });
  const root = (Reflect.get(service, "roots") as Map<number, OwnerRoot>).get(1)!;
  const sendFrame = async (bytes: Uint8Array) => {
    const id = env.guestLane.publish(bytes);
    await waitUntil(() => env.guestLane.result(id) !== undefined);
    return { res: env.guestLane.result(id)!, payload: env.guestLane.reply(id) };
  };
  return { env, service, root, sendFrame };
}

function spawnStopWorker<T>(req: SignalStopWorkerRequest): {
  readonly worker: Worker;
  readonly result: Promise<T>;
} {
  const worker = new Worker(new URL("./fixtures/signal-stop-worker.ts", import.meta.url).href);
  cleanup.push(() => {
    worker.terminate();
  });
  const result = new Promise<T>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<T>) => resolve(data);
    worker.onerror = (event) => reject(event.error ?? new Error(event.message));
  });
  worker.postMessage(req);
  return { worker, result };
}

describe("P1 #1: real same-PID exec with pending caught SIGTSTP at commit boundary", () => {
  test("outgoing worker exits cleanly without parking, successor stops on reset default, pipe barrier serializes WCONTINUED before exit, and refused exec returns -ENOENT", async () => {
    // Successor blocks on inherited pipe fd 0 until parent consumes WUNTRACED + WCONTINUED and writes "G".
    const succWat = `
      (module
        (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (memory (export "memory") 1)
        (func (export "_start")
          (i32.store (i32.const 0) (i32.const 32))
          (i32.store (i32.const 4) (i32.const 1))
          (if (call $fd_read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 8))
            (then (call $proc_exit (i32.const 93))))
          (if (i32.ne (i32.load8_u (i32.const 32)) (i32.const 71))
            (then (call $proc_exit (i32.const 94))))
          (call $proc_exit (i32.const 42))
        )
      )
    `;
    const missingJson = JSON.stringify({
      executable: "/bin/missing",
      argv: ["/bin/missing"],
      env: {},
      cwd: "/",
      fds: [{ parent: 0, child: 0 }],
    });
    const execJson = JSON.stringify({
      executable: "/bin/succ",
      argv: ["/bin/succ"],
      env: {},
      cwd: "/",
      fds: [{ parent: 0, child: 0 }],
    });
    const encodeWatString = (text: string) =>
      Array.from(
        new TextEncoder().encode(text),
        (b) => "\\" + b.toString(16).padStart(2, "0"),
      ).join("");
    const execerWat = `
      (module
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (import "runtime_proc" "getpid" (func $getpid (result i32)))
        (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
        (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
        (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
        (memory (export "memory") 1)
        (data (i32.const 256) "${encodeWatString(missingJson)}")
        (data (i32.const 512) "${encodeWatString(execJson)}")
        (func (export "_start")
          ;; First verify refused exec (/bin/missing) returns -ENOENT (-44) cleanly.
          (if (i32.ne (call $exec (i32.const 256) (i32.const ${missingJson.length})) (i32.const -44))
            (then (call $proc_exit (i32.const 89))))
          ;; Catch SIGTSTP (20), send SIGTSTP to self (pending caught), then immediately exec!
          (if (call $signal (i32.const 20) (i32.const 2)) (then (call $proc_exit (i32.const 90))))
          (if (call $kill (call $getpid) (i32.const 20)) (then (call $proc_exit (i32.const 91))))
          (drop (call $exec (i32.const 512) (i32.const ${execJson.length})))
          (call $proc_exit (i32.const 92))
        )
      )
    `;
    const spawnJson = JSON.stringify({
      executable: "/bin/execer",
      argv: ["/bin/execer"],
      env: {},
      cwd: "/",
      job: -1,
      pgroup: 0,
      fds: [{ parent: 10, child: 0 }],
    });
    const parentWat = `
      (module
        (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (import "runtime_proc" "pipe" (func $pipe (param i32) (result i32)))
        (import "runtime_proc" "fd_dup" (func $fd_dup (param i32 i32 i32) (result i32)))
        (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
        (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
        (import "runtime_proc" "wait_pid" (func $wait_pid (param i32 i32 i32) (result i32)))
        (import "runtime_proc" "poll" (func $poll (param i32 i32 i32 i32) (result i32)))
        (memory (export "memory") 1)
        (data (i32.const 512) "${encodeWatString(spawnJson)}")
        (data (i32.const 16) "G")
        (func $fail (param $code i32)
          (call $proc_exit (local.get $code))
        )
        (func (export "_start")
          (local $child i32)
          (local $pr i32)
          (local $pw i32)
          (if (call $pipe (i32.const 100)) (then (call $fail (i32.const 7))))
          (local.set $pr (i32.load (i32.const 100)))
          (local.set $pw (i32.load (i32.const 104)))
          (if (i32.lt_s (call $fd_dup (local.get $pr) (i32.const 10) (i32.const 2)) (i32.const 0)) (then (call $fail (i32.const 8))))
          (if (i32.lt_s (call $fd_dup (local.get $pw) (i32.const 11) (i32.const 2)) (i32.const 0)) (then (call $fail (i32.const 9))))

          (local.set $child (call $spawn (i32.const 512) (i32.const ${spawnJson.length})))
          (if (i32.le_s (local.get $child) (i32.const 0)) (then (call $fail (i32.const 10))))

          ;; Successor must stop on reset default SIGTSTP without deadlocking the outgoing worker!
          (i32.store (i32.const 200) (i32.const 8))
          (i32.store (i32.const 204) (local.get $child))
          (i64.store (i32.const 208) (i64.const 1))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 11))))
          (if (call $wait_pid (local.get $child) (i32.const 2) (i32.const 300)) (then (call $fail (i32.const 12))))
          (if (i32.ne (i32.load (i32.const 300)) (i32.const 3)) (then (call $fail (i32.const 13))))
          (if (i32.ne (i32.load (i32.const 304)) (i32.const 20)) (then (call $fail (i32.const 14))))

          ;; Continue successor; successor stays blocked on pipe fd 0 until we claim WCONTINUED!
          (if (call $kill (local.get $child) (i32.const 18)) (then (call $fail (i32.const 15))))
          (i32.store (i32.const 200) (i32.const 9))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 16))))
          (if (call $wait_pid (local.get $child) (i32.const 8) (i32.const 300)) (then (call $fail (i32.const 17))))
          (if (i32.ne (i32.load (i32.const 300)) (i32.const 4)) (then (call $fail (i32.const 18))))

          ;; Release barrier byte "G" so successor exits 42 cleanly after WCONTINUED was claimed.
          (i32.store (i32.const 0) (i32.const 16))
          (i32.store (i32.const 4) (i32.const 1))
          (if (call $fd_write (i32.const 11) (i32.const 0) (i32.const 1) (i32.const 8)) (then (call $fail (i32.const 23))))
          (i32.store (i32.const 200) (i32.const 2))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 19))))
          (if (call $wait_pid (local.get $child) (i32.const 0) (i32.const 300)) (then (call $fail (i32.const 20))))
          (if (i32.ne (i32.load (i32.const 300)) (i32.const 0)) (then (call $fail (i32.const 21))))
          (if (i32.ne (i32.load (i32.const 304)) (i32.const 42)) (then (call $fail (i32.const 22))))
          (drop (call $fd_close (i32.const 10)))
          (drop (call $fd_close (i32.const 11)))
          (call $proc_exit (i32.const 0))
        )
      )
    `;
    const [succBytes, execerBytes, parentBytes] = await Promise.all([
      compileWat("s5-r3-succ.wat", succWat),
      compileWat("s5-r3-execer.wat", execerWat),
      compileWat("s5-r3-parent.wat", parentWat),
    ]);
    const runtime = createStopRuntime();
    cleanup.push(() => runtime.dispose());
    await runtime.filesystem.writeFile("/bin/succ", succBytes, { mode: 0o755 });
    await runtime.filesystem.writeFile("/bin/execer", execerBytes, { mode: 0o755 });
    await runtime.filesystem.writeFile("/bin/parent", parentBytes, { mode: 0o755 });
    runtime.registerProgram("/bin/succ", { adapter: "preview1", source: succBytes });
    runtime.registerProgram("/bin/execer", { adapter: "preview1", source: execerBytes });
    runtime.registerProgram("/bin/parent", { adapter: "preview1", source: parentBytes });

    const handle = await runtime.spawn("/bin/parent", []);
    const outcome = await handle.result;
    expect(outcome.exit).toMatchObject({ kind: "exited", code: 0 });
  }, 30_000);
});

describe("P1 #2 & R2 P1 #1: Phase 1 fork-child TTY isolation, parked stop/WUNTRACED, and positive PARKED witness", () => {
  test("parked Phase 1 fork-child TTY read acknowledges physical-parent SIGSTOP through WUNTRACED and resumes under parent-only SIGCONT handler without false EINTR", async () => {
    const { env, service, root, sendFrame } = mountRegressionOwner(8);

    const hostCaller = {
      imageKey: 0,
      pid: 0,
      logicalPid: 0,
      pgid: 0,
      sid: 0,
      uid: 0,
      gid: 0,
    };
    const master = root.ttys.openPtmx(hostCaller, 0);
    root.ttys.ioctl(hostCaller, master.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0));
    const slave = root.ttys.openSlaveBySlot(
      {
        imageKey: 2,
        pid: env.root.pid,
        logicalPid: env.root.pid,
        pgid: env.root.pid,
        sid: env.root.pid,
        uid: 0,
        gid: 0,
      },
      master.slot,
      master.generation,
      0,
    );
    const writeMaster = (text: string) => {
      const res = root.ttys.write(
        hostCaller,
        master.endpointId,
        new TextEncoder().encode(text),
        true,
      );
      expect(res).toEqual({ kind: "done", result: text.length });
    };

    // Put slave in raw (non-canonical) mode so 2-byte writes complete read immediately.
    const gotTermios = await sendFrame(
      encodeOwnerTtyIoctl(slave.endpointId, TtyIoctl.TCGETS, 0, new Uint8Array(0)),
    );
    const rawTermios = new Uint8Array(TERMIOS_BYTES);
    const decoded = decodeTermios(gotTermios.payload);
    encodeTermios({ ...decoded, lflag: decoded.lflag & ~TermiosLFlag.ICANON }, rawTermios);
    expect(
      (await sendFrame(encodeOwnerTtyIoctl(slave.endpointId, TtyIoctl.TCSETS, 0, rawTermios))).res,
    ).toBe(0);

    const parentRow = directoryState(env.image.handle);
    const laneState = new Int32Array(env.area.lane);
    const wakeBuf = env.root.directory.slice(0, 4); // directory wake is at byte 0 of directory SAB? Use real directory wake!
    void wakeBuf;
    const dirWake = env.root.directory;

    // 1. Fork child enters real blocking ttyClient.read() -> wait for POSITIVE owner-side PARKED witness!
    const run1 = spawnStopWorker<{ ok: boolean; text?: string; errno?: number }>({
      mode: "tty-parked-read",
      handle: env.image.handle,
      lane: env.area.lane,
      body: env.area.body,
      doorbell: env.doorbell,
      ttyTable: root.ttyTable,
      wake: dirWake,
      slaveId: slave.endpointId,
      forkChild: true,
    });
    const ownerImageKey = 2;
    await Promise.race([
      waitUntil(
        () =>
          root.ttys.parkedImageKeysForLogical(env.root.pid).includes(ownerImageKey) &&
          (Atomics.load(laneState, 0) & 0xff) === 5,
        2000,
      ),
      run1.result.then((r) => {
        throw new Error(`run1 finished before parking: ${JSON.stringify(r)}`);
      }),
    ]);

    // Send external SIGSTOP to physical parent -> worker cancels parked via physicalSignals,
    // parks & acks jobStopAck, and owner publishes WUNTRACED!
    deliverLogicalJobControlSignal(root, env.root.pid, [parentRow], Signal.SIGSTOP);
    await waitUntil(() => hasWaitStopEvent(parentRow.signals.outcome));
    expect(hasCompletedLogicalStop(root, env.root.pid)).toBe(true);

    // Install parent-only SIGCONT handler (child kept DEFAULT), write "hi" to master, send SIGCONT.
    controlStore(parentRow.signals.signalState, Signal.SIGCONT, SignalDisposition.HANDLE);
    writeMaster("hi");
    deliverLogicalJobControlSignal(root, env.root.pid, [parentRow], Signal.SIGCONT);

    // Fork child resumes and reads "hi" intact with ZERO false EINTR!
    expect(await run1.result).toEqual({ ok: true, text: "hi" });
    run1.worker.terminate();

    // 2. Bare SIGCONT (no stop) while fork child is positively PARKED with parent-only SIGCONT handler:
    //    onProcessContinued must NOT latch waiter.interrupted onto the fork child waiter!
    const run2 = spawnStopWorker<{ ok: boolean; text?: string; errno?: number }>({
      mode: "tty-parked-read",
      handle: env.image.handle,
      lane: env.area.lane,
      body: env.area.body,
      doorbell: env.doorbell,
      ttyTable: root.ttyTable,
      wake: dirWake,
      slaveId: slave.endpointId,
      forkChild: true,
    });
    await waitUntil(
      () =>
        root.ttys.parkedImageKeysForLogical(env.root.pid).includes(ownerImageKey) &&
        (Atomics.load(laneState, 0) & 0xff) === 5,
    );
    deliverLogicalJobControlSignal(root, env.root.pid, [parentRow], Signal.SIGCONT);
    // Give owner a tick; waiter must remain parked (NOT interrupted with EINTR).
    await Bun.sleep(10);
    expect(root.ttys.parkedImageKeysForLogical(env.root.pid)).toContain(ownerImageKey);
    writeMaster("ok");
    expect(await run2.result).toEqual({ ok: true, text: "ok" });
    run2.worker.terminate();

    // 3. Non-fork foreground process positively PARKED -> SIGSTOP through WUNTRACED -> buffer "ok!\n"
    //    while stopped -> caught SIGCONT -> read throws ProcessError(EINTR) WITHOUT consuming bytes,
    //    and next read receives "ok!\n" intact!
    (Reflect.get(service, "images") as Map<number, { forkReservation?: number }>).get(
      ownerImageKey,
    )!.forkReservation = undefined;
    takeSignal(parentRow.signals.signalState, parentRow.signals.interrupt);
    const run3 = spawnStopWorker<{
      ok: boolean;
      text?: string;
      errno?: number;
      secondText?: string;
    }>({
      mode: "tty-parked-read",
      handle: env.image.handle,
      lane: env.area.lane,
      body: env.area.body,
      doorbell: env.doorbell,
      ttyTable: root.ttyTable,
      wake: dirWake,
      slaveId: slave.endpointId,
      forkChild: false,
      secondRead: true,
    });
    await waitUntil(
      () =>
        root.ttys.parkedImageKeysForLogical(env.root.pid).includes(ownerImageKey) &&
        (Atomics.load(laneState, 0) & 0xff) === 5,
    );
    deliverLogicalJobControlSignal(root, env.root.pid, [parentRow], Signal.SIGSTOP);
    await waitUntil(() => hasWaitStopEvent(parentRow.signals.outcome));
    writeMaster("ok!\n");
    deliverLogicalJobControlSignal(root, env.root.pid, [parentRow], Signal.SIGCONT);
    expect(await run3.result).toEqual({ ok: false, errno: EINTR, secondText: "ok!\n" });
    run3.worker.terminate();
  }, 20_000);

  test("opposite parent/child SIGTTIN & SIGTTOU dispositions isolate child from parent row and throw ProcessError(EINTR)", async () => {
    const { env, root, sendFrame } = mountRegressionOwner(8);

    const empty = new Uint8Array(0);
    const enc = new TextEncoder();
    const masterOpen = await sendFrame(encodeOwnerTtyOpenpt(0));
    expect(masterOpen.res).toBe(0);
    const master = decodeTtyEndpointReply(masterOpen.payload);
    expect(
      (await sendFrame(encodeOwnerTtyIoctl(master.endpointId, TtyIoctl.TIOCSPTLCK, 0, empty))).res,
    ).toBe(0);
    const slaveOpen = await sendFrame(encodeOwnerTtyOpenPeer(master.endpointId, 0));
    expect(slaveOpen.res).toBe(0);
    const slave = decodeTtyEndpointReply(slaveOpen.payload);

    const gotTermios = await sendFrame(
      encodeOwnerTtyIoctl(slave.endpointId, TtyIoctl.TCGETS, 0, empty),
    );
    const termios = decodeTermios(gotTermios.payload);
    const withTostop = new Uint8Array(TERMIOS_BYTES);
    encodeTermios({ ...termios, lflag: termios.lflag | TermiosLFlag.TOSTOP }, withTostop);
    expect(
      (await sendFrame(encodeOwnerTtyIoctl(slave.endpointId, TtyIoctl.TCSETS, 0, withTostop))).res,
    ).toBe(0);

    const fgPid = env.identities.pid();
    reserveDirectoryProcess(
      env.root,
      fgPid,
      env.root.pid,
      directoryState(env.root).job,
      env.root.pid,
    );
    expect((await sendFrame(encodeOwnerSetpgid(fgPid, fgPid))).res).toBe(0);
    expect(
      (await sendFrame(encodeOwnerTtyIoctl(slave.endpointId, TtyIoctl.TIOCSPGRP, fgPid, empty)))
        .res,
    ).toBe(0);

    const parentSignals = directoryState(env.image.handle).signals;
    const childSignals = createLocalSignalTransport();
    const signalView = createWorkerSignalView(parentSignals)!;
    const reserveId = env.guestLane.publishFixed(
      writeOwnerForkReserveFixed(env.guestLane.scratch),
      false,
    );
    await waitUntil(() => env.guestLane.result(reserveId) !== undefined);
    expect(env.guestLane.result(reserveId)!).toBeGreaterThan(0);
    copyForkChildSignals(parentSignals.signalState, childSignals.signalState);
    signalView.signals = childSignals;

    const clientTransport = createWorkerProcessTransport({ capacity: 4 });
    clientTransport.data = { ttyTable: { buffer: root.ttyTable } };
    const clientState = workerProcessState(clientTransport);
    let capturedFrame = new Uint8Array(0);
    let nextResult = 0;
    let nextId = 1;
    const ttyClient = bindWorkerTtyTransport(
      clientTransport,
      {
        lane: env.area.lane,
        body: env.area.body,
        doorbell: env.doorbell,
        fault: new SharedArrayBuffer(4),
        attachments: { postMessage() {} },
      },
      () => ({
        checkIdle() {},
        publish: (body) => ((capturedFrame = body.slice()), nextId++),
        result: () => nextResult,
        reply: () => new Uint8Array(0),
        cancel: () => false,
        cancelParked: () => false,
      }),
      clientState.imageAdmission,
      clientState.wake,
      () => signalView.signals,
      () => {},
      undefined,
      undefined,
      parentSignals,
    );

    const host = Reflect.get(root.ttys, "host") as {
      isOrphanedProcessGroup?: () => boolean;
      isCallerInterrupted?: (caller: import("../proc/tty/controller.js").TtyCaller) => boolean;
    };
    host.isOrphanedProcessGroup = () => false;

    // Case A: Parent ignores SIGTTOU, child has SIGTTOU default/unblocked -> -EIO (parent not stopped).
    controlStore(parentSignals.signalState, Signal.SIGTTOU, SignalDisposition.IGNORE);
    controlStore(childSignals.signalState, Signal.SIGTTOU, SignalDisposition.DEFAULT);
    nextResult = 0;
    ttyClient.write(slave.endpointId, enc.encode("x"), false);
    const writeRes = await sendFrame(capturedFrame);
    expect(writeRes.res).toBe(-EIO);
    expect(isLogicalProcessStopped(root, env.root.pid)).toBe(false);

    // Case B: Parent blocks SIGTTIN, child has SIGTTIN default/unblocked -> -EIO (parent untouched).
    changeSignalMask(parentSignals.signalState, SignalMaskHow.BLOCK, bit(Signal.SIGTTIN));
    controlStore(childSignals.signalState, Signal.SIGTTIN, SignalDisposition.DEFAULT);
    ttyClient.read(slave.endpointId, 16, false);
    const readRes = await sendFrame(capturedFrame);
    expect(readRes.res).toBe(-EIO);
    expect(isLogicalProcessStopped(root, env.root.pid)).toBe(false);

    // Case C: Child installs SIGTTIN/SIGTTOU handlers while parent keeps default -> exact ProcessError(EINTR)!
    controlStore(parentSignals.signalState, Signal.SIGTTIN, SignalDisposition.DEFAULT);
    controlStore(parentSignals.signalState, Signal.SIGTTOU, SignalDisposition.DEFAULT);
    controlStore(childSignals.signalState, Signal.SIGTTIN, SignalDisposition.HANDLE);
    controlStore(childSignals.signalState, Signal.SIGTTOU, SignalDisposition.HANDLE);

    ttyClient.read(slave.endpointId, 16, false);
    const handledReadReply = await sendFrame(capturedFrame);
    expect(handledReadReply.res).toBe(-1025);
    expect(signalPending(parentSignals)).toBe(false);
    nextResult = handledReadReply.res;
    expectProcessErrorErrno(() => ttyClient.read(slave.endpointId, 16, false), EINTR);
    expect(takeSignal(childSignals.signalState, childSignals.interrupt)).toBe(Signal.SIGTTIN);
    expect(signalPending(parentSignals)).toBe(false);

    nextResult = 0;
    ttyClient.write(slave.endpointId, enc.encode("y"), false);
    const handledWriteReply = await sendFrame(capturedFrame);
    expect(handledWriteReply.res).toBe(-1026);
    nextResult = handledWriteReply.res;
    expectProcessErrorErrno(() => ttyClient.write(slave.endpointId, enc.encode("y"), false), EINTR);
    expect(takeSignal(childSignals.signalState, childSignals.interrupt)).toBe(Signal.SIGTTOU);
    expect(signalPending(parentSignals)).toBe(false);

    // Case D: Parent has a pending handled SIGUSR1 -> isCallerInterrupted returns false for forkChild!
    controlStore(parentSignals.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
    publishSignal(parentSignals.signalState, Signal.SIGUSR1);
    expect(signalPending(parentSignals)).toBe(true);
    expect(
      host.isCallerInterrupted?.({
        imageKey: env.image.key,
        pid: env.root.pid,
        logicalPid: env.root.pid,
        pgid: env.root.pid,
        sid: env.root.pid,
        uid: 0,
        gid: 0,
        forkChild: true,
      }),
    ).toBe(false);
    expect(
      (await sendFrame(encodeOwnerTtyWrite(slave.endpointId, enc.encode("z"), false, true))).res,
    ).toBe(1);
  });
});

describe("P1 #3..#7, R2 P1 #2 & P2 #8: FORK_EXEC launch ordering, collection-safe orphan delivery, controlling terminal, sibling dispositions, and forced stops", () => {
  test("P1 #3: FORK_EXEC arms jobStop BEFORE host.launch for unblocked pending SIGTSTP, suppresses orphaned, and preserves blocked pending", async () => {
    const env = makeS2a2OwnerEnv({ capacity: 12 });
    const root = env.image.root;
    const parentPid = env.identities.pid();
    const pRes = reserveDirectorySpawn(
      env.root,
      parentPid,
      directoryState(env.root).job,
      env.root.pid,
      undefined,
      false,
      "independent",
      "process",
      { pgid: parentPid, sid: env.root.pid },
    );
    const parentRow = directoryState(pRes);
    addLogicalMember(root, parentPid, pRes.slot, parentPid, 1, parentRow);
    const parentImage = {
      ...env.image,
      key: 2,
      handle: { directory: pRes.directory, slot: pRes.slot, pid: parentPid },
    };

    const launchObservations: {
      readonly pid: number;
      readonly slot: number;
      readonly jobStopAtLaunch: number;
      readonly pendingAtLaunch: number;
    }[] = [];
    const host = {
      launch(payload: OwnerLaunchPayload) {
        if (!("transport" in payload)) return;
        const row = directoryState({
          directory: env.root.directory,
          slot: payload.transport.slot,
          pid: payload.transport.pid,
        });
        launchObservations.push({
          pid: payload.transport.pid,
          slot: payload.transport.slot,
          jobStopAtLaunch: controlLoad(row.signals.jobStop!, 0),
          pendingAtLaunch: controlLoad(row.signals.signalState, Signal.SIGTSTP),
        });
      },
      report(error: unknown) {
        throw error;
      },
      fault(error: unknown): never {
        throw error instanceof Error ? error : new Error(String(error));
      },
    };
    const execReq = {
      executable: "/bin/x",
      argv: ["/bin/x"],
      env: {},
      cwd: "/",
      job: 0,
      fds: [],
      bindings: [],
      resources: [],
      launchData: false,
    };

    // 1. Unblocked pending SIGTSTP in non-orphaned group -> jobStop is ALREADY armed AT host.launch!
    const child1 = await serveForkReserve(parentImage, host);
    expect(
      await serveForkExec(
        parentImage,
        child1,
        { signalMask: 0n, signalIgnore: 0n, signalPending: bit(Signal.SIGTSTP) },
        execReq,
        host,
        { id: 1 },
      ),
    ).toBe(child1);
    expect(launchObservations[0]!.jobStopAtLaunch & 0x7f).toBe(Signal.SIGTSTP);
    expect(launchObservations[0]!.pendingAtLaunch & SIGNAL_PENDING).toBe(0);
    expect(isLogicalProcessStopped(root, child1)).toBe(true);

    // 2. Blocked pending SIGTSTP -> stays blocked & pending at host.launch, no stop!
    const child2 = await serveForkReserve(parentImage, host);
    expect(
      await serveForkExec(
        parentImage,
        child2,
        { signalMask: bit(Signal.SIGTSTP), signalIgnore: 0n, signalPending: bit(Signal.SIGTSTP) },
        execReq,
        host,
        { id: 2 },
      ),
    ).toBe(child2);
    expect(launchObservations[1]!.jobStopAtLaunch).toBe(0);
    expect(launchObservations[1]!.pendingAtLaunch).toBe(
      SignalDisposition.DEFAULT | SIGNAL_BLOCKED | SIGNAL_PENDING,
    );

    // 3. Unblocked pending SIGTSTP in orphaned group -> suppressed at host.launch!
    const child3 = await serveForkReserve(env.image, host);
    expect(
      await serveForkExec(
        env.image,
        child3,
        { signalMask: 0n, signalIgnore: 0n, signalPending: bit(Signal.SIGTSTP) },
        execReq,
        host,
        { id: 3 },
      ),
    ).toBe(child3);
    expect(launchObservations[2]!.jobStopAtLaunch).toBe(0);
    expect(launchObservations[2]!.pendingAtLaunch & SIGNAL_PENDING).toBe(0);
  });

  test("P1 #4 & R2 P1 #2: orphan transition delivers one ordered SIGHUP+SIGCONT pair even when a sibling zombie in the group is collected mid-delivery", () => {
    const env = makeS2a2OwnerEnv({ capacity: 12 });
    const root = env.image.root;
    const job = directoryState(env.root).job;
    const leaderPid = env.root.pid;

    const parentPid = env.identities.pid();
    const pHandle = reserveDirectorySpawn(
      env.root,
      parentPid,
      job,
      leaderPid,
      undefined,
      false,
      "independent",
      "process",
      { pgid: leaderPid, sid: leaderPid },
    );
    const pRow = directoryState(pHandle);
    addLogicalMember(root, parentPid, pHandle.slot, parentPid, 1, pRow);

    // Zombie member Z and surviving stopped member C both live in group (L, L).
    const zombiePid = env.identities.pid();
    const zHandle = reserveDirectorySpawn(
      pHandle,
      zombiePid,
      job,
      leaderPid,
      undefined,
      false,
      "independent",
      "process",
      { pgid: leaderPid, sid: leaderPid },
    );
    const zRow = directoryState(zHandle);
    addLogicalMember(root, zombiePid, zHandle.slot, zombiePid, 1, zRow);

    const childPid = env.identities.pid();
    const cHandle = reserveDirectorySpawn(
      pHandle,
      childPid,
      job,
      leaderPid,
      undefined,
      false,
      "independent",
      "process",
      { pgid: leaderPid, sid: leaderPid },
    );
    const cRow = directoryState(cHandle);
    addLogicalMember(root, childPid, cHandle.slot, childPid, 1, cRow);

    // Move P out of (L, L) into (L, P): (L, L) becomes non-orphaned!
    const pImage = { ...env.image, key: 2, handle: pHandle };
    expect(serveGuestSetpgid(pImage, 0, 0).result).toBe(0);
    expect(root.jobControl.nonOrphanedGroups.has(`${leaderPid}:${leaderPid}`)).toBe(true);

    // Zombie Z exits (unreaped zombie in directoryGroupMembers); survivor C stops & acks.
    claimOutcome(zRow.signals.outcome, { kind: "exited", code: 0 });
    confirmDirectoryProcess(zHandle);
    deliverLogicalJobControlSignal(root, childPid, [cRow], Signal.SIGSTOP);
    controlStore(cRow.signals.jobStopAck!, 0, jobStopToken(controlLoad(cRow.signals.jobStop!, 0)));
    reconcilePendingLogicalStops(root);
    expect(hasCompletedLogicalStop(root, childPid)).toBe(true);
    controlStore(cRow.signals.signalState, Signal.SIGHUP, SignalDisposition.HANDLE);
    controlStore(cRow.signals.signalState, Signal.SIGCONT, SignalDisposition.HANDLE);

    // Parent P exits -> collect Z right between SIGHUP and SIGCONT inside onSignalNotice!
    claimOutcome(pRow.signals.outcome, { kind: "exited", code: 0 });
    const notices: { signal: number; pids: readonly number[] }[] = [];
    let collectedZombie = false;
    reconcileOwnerGroupLifecycles(root, (outcome) => {
      notices.push({ signal: outcome.signal, pids: outcome.pids });
      if (!collectedZombie) {
        collectedZombie = true;
        collectDirectoryProcess(zHandle);
      }
    });
    expect(collectedZombie).toBe(true);
    const childSignals = notices.filter((n) => n.pids.includes(childPid)).map((n) => n.signal);
    expect(childSignals).toEqual([Signal.SIGHUP, Signal.SIGCONT]);
    expect(isLogicalProcessStopped(root, childPid)).toBe(false);

    // Also prove deliverOwnerGroupTargets & deliverTtyGroupSignal handle an already-collected row
    // right alongside a live surviving member without aborting delivery!
    const directRes = deliverOwnerGroupTargets(
      root,
      [
        { primary: zRow, members: [zRow] },
        { primary: cRow, members: [cRow] },
      ],
      Signal.SIGCONT,
      [],
    );
    expect(directRes.delivered).toBe(true);
    expect(directRes.pids).toContain(childPid);
    expect(deliverTtyGroupSignal(root, leaderPid, leaderPid, Signal.SIGCONT).pids).toContain(
      childPid,
    );
  });

  test("P1 #5: controlling terminal survives leader exit in both notice orders and retire-image, then emits exactly one SIGHUP and one SIGCONT on last member exit", async () => {
    const { env, service, root, sendFrame } = mountRegressionOwner(12);
    const job = directoryState(env.root).job;

    const mOpen = await sendFrame(encodeOwnerTtyOpenpt(0));
    const master = decodeTtyEndpointReply(mOpen.payload);
    await sendFrame(
      encodeOwnerTtyIoctl(master.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0)),
    );
    await sendFrame(encodeOwnerTtyOpenPeer(master.endpointId, 0));
    expect(root.ttys.attachedSessionIds()).toContain(env.root.pid);

    const threadPid = env.identities.pid();
    const tHandle = reserveDirectorySpawn(
      env.root,
      threadPid,
      job,
      env.root.pid,
      undefined,
      false,
      "independent",
      "thread",
      { pgid: env.root.pid, sid: env.root.pid },
    );
    const tRow = directoryState(tHandle);
    addLogicalMember(root, env.root.pid, tHandle.slot, threadPid, 1, tRow);

    let hupCount = 0;
    let contCount = 0;
    const origSignalGroup = Reflect.get(root.ttys, "host").signalGroup;
    Reflect.get(root.ttys, "host").signalGroup = (
      sid: number,
      pgid: number,
      sig: number,
      caller?: import("../proc/tty/controller.js").TtyCaller,
    ) => {
      if (sig === Signal.SIGHUP) hupCount++;
      if (sig === Signal.SIGCONT) contCount++;
      return origSignalGroup(sid, pgid, sig, caller);
    };

    // Leader row exits, reverse notice order (tty-process-exit FIRST, then tty-session-leader-exit),
    // PLUS actual retire-image on leader key while thread sibling T is STILL LIVE!
    const leaderRow = directoryState(env.root);
    claimOutcome(leaderRow.signals.outcome, { kind: "exited", code: 0 });
    service.handle({ type: "tty-process-exit", root: 1, logicalPid: env.root.pid });
    service.handle({ type: "tty-session-leader-exit", root: 1, sessionId: env.root.pid });
    service.handle({ type: "retire-image", key: env.image.key });
    expect(root.ttys.attachedSessionIds()).toContain(env.root.pid);
    expect(hupCount).toBe(0);
    expect(contCount).toBe(0);

    // Now last thread sibling T exits -> controlling terminal detaches with EXACTLY 1 SIGHUP & 1 SIGCONT!
    claimOutcome(tRow.signals.outcome, { kind: "exited", code: 0 });
    service.handle({ type: "tty-process-exit", root: 1, logicalPid: env.root.pid });
    expect(root.ttys.attachedSessionIds()).not.toContain(env.root.pid);
    expect(hupCount).toBe(1);
    expect(contCount).toBe(1);

    // Duplicate notice is idempotent.
    service.handle({ type: "tty-session-leader-exit", root: 1, sessionId: env.root.pid });
    expect(hupCount).toBe(1);
    expect(contCount).toBe(1);
  });

  test("P1 #6: sibling restoring SIG_DFL consumes pending SIGTSTP on another row and stops the logical process", () => {
    const env = makeS2a2OwnerEnv({ capacity: 10 });
    const root = env.image.root;
    const job = directoryState(env.root).job;
    const leaderPid = env.identities.pid();
    const aHandle = reserveDirectorySpawn(
      env.root,
      leaderPid,
      job,
      env.root.pid,
      undefined,
      false,
      "independent",
      "process",
      { pgid: leaderPid, sid: env.root.pid },
    );
    const aRow = directoryState(aHandle);
    addLogicalMember(root, leaderPid, aHandle.slot, leaderPid, 1, aRow);
    const bPid = env.identities.pid();
    const bHandle = reserveDirectorySpawn(
      aHandle,
      bPid,
      job,
      env.root.pid,
      undefined,
      false,
      "independent",
      "thread",
      { pgid: leaderPid, sid: env.root.pid },
    );
    const bRow = directoryState(bHandle);
    addLogicalMember(root, leaderPid, bHandle.slot, bPid, 1, bRow);

    controlStore(aRow.signals.signalState, Signal.SIGTSTP, SignalDisposition.HANDLE);
    controlStore(bRow.signals.signalState, Signal.SIGTSTP, SignalDisposition.HANDLE);
    expect(publishSignal(aRow.signals.signalState, Signal.SIGTSTP)).toBe("handled");

    const bImage = { ...env.image, key: 3, handle: bHandle };
    serveGuestSignalDisposition(bImage, Signal.SIGTSTP, SignalDisposition.DEFAULT);
    expect(isLogicalProcessStopped(root, leaderPid)).toBe(true);

    deliverLogicalJobControlSignal(root, leaderPid, [aRow, bRow], Signal.SIGCONT);
    expect(isLogicalProcessStopped(root, leaderPid)).toBe(false);
    controlStore(aRow.signals.signalState, Signal.SIGTSTP, SignalDisposition.HANDLE);
    controlStore(bRow.signals.signalState, Signal.SIGTSTP, SignalDisposition.HANDLE);
    expect(publishSignal(aRow.signals.signalState, Signal.SIGTSTP)).toBe("handled");
    deliverLogicalJobControlSignal(root, leaderPid, [aRow, bRow], Signal.SIGCONT);
    serveGuestSignalDisposition(bImage, Signal.SIGTSTP, SignalDisposition.DEFAULT);
    expect(isLogicalProcessStopped(root, leaderPid)).toBe(false);
  });

  test("P1 #7: incomplete SIGTSTP upgraded by SIGSTOP survives orphan edge while catchable-only SIGTSTP control is cancelled", () => {
    const env = makeS2a2OwnerEnv({ capacity: 12 });
    const root = env.image.root;
    const job = directoryState(env.root).job;
    const pPid = env.identities.pid();
    const pHandle = reserveDirectorySpawn(
      env.root,
      pPid,
      job,
      env.root.pid,
      undefined,
      false,
      "independent",
      "process",
      { pgid: pPid, sid: env.root.pid },
    );
    const pRow = directoryState(pHandle);
    addLogicalMember(root, pPid, pHandle.slot, pPid, 1, pRow);

    // Group 1 (cPid): incomplete SIGTSTP upgraded by SIGSTOP -> survives orphan edge!
    const cPid = env.identities.pid();
    const cHandle = reserveDirectorySpawn(
      pHandle,
      cPid,
      job,
      env.root.pid,
      undefined,
      false,
      "independent",
      "process",
      { pgid: cPid, sid: env.root.pid },
    );
    const cRow = directoryState(cHandle);
    addLogicalMember(root, cPid, cHandle.slot, cPid, 1, cRow);
    root.jobControl.nonOrphanedGroups.add(`${env.root.pid}:${cPid}`);

    // Group 2 (dPid): catchable-only incomplete SIGTSTP control at the exact same orphan edge -> cancelled!
    const dPid = env.identities.pid();
    const dHandle = reserveDirectorySpawn(
      pHandle,
      dPid,
      job,
      env.root.pid,
      undefined,
      false,
      "independent",
      "process",
      { pgid: dPid, sid: env.root.pid },
    );
    const dRow = directoryState(dHandle);
    addLogicalMember(root, dPid, dHandle.slot, dPid, 1, dRow);
    root.jobControl.nonOrphanedGroups.add(`${env.root.pid}:${dPid}`);

    deliverLogicalJobControlSignal(root, cPid, [cRow], Signal.SIGTSTP);
    deliverLogicalJobControlSignal(root, cPid, [cRow], Signal.SIGSTOP);
    deliverLogicalJobControlSignal(root, dPid, [dRow], Signal.SIGTSTP);

    // Orphan both groups at the exact same parent exit!
    claimOutcome(pRow.signals.outcome, { kind: "exited", code: 0 });
    reconcileOwnerGroupLifecycles(root);

    // Control (catchable-only SIGTSTP) was cancelled cleanly.
    expect(isLogicalProcessStopped(root, dPid)).toBe(false);
    expect(controlLoad(dRow.signals.jobStop!, 0)).toBe(0);
    expect(hasWaitStopEvent(dRow.signals.outcome)).toBe(false);

    // Upgraded (SIGTSTP + SIGSTOP) survived and completes to WUNTRACED once acked!
    expect(isLogicalProcessStopped(root, cPid)).toBe(true);
    const tok = jobStopToken(controlLoad(cRow.signals.jobStop!, 0));
    expect(tok).toBeGreaterThan(0);
    controlStore(cRow.signals.jobStopAck!, 0, tok);
    reconcilePendingLogicalStops(root);
    expect(hasCompletedLogicalStop(root, cPid)).toBe(true);
    expect(hasWaitStopEvent(cRow.signals.outcome)).toBe(true);
  });

  test("P2 #8 & wait flags: guest-to-owner DEFAULT_STOP ignores mask/ignore, respects orphan suppression for catchable stops, Phase 1 child rejects SIGSTOP, and checkedWaitFlags rejects >32-bit", async () => {
    const { env, service, root, sendFrame } = mountRegressionOwner(12);
    const sendResult = async (bytes: Uint8Array) => (await sendFrame(bytes)).res;

    // 1. Orphaned group (root is session leader in its own group): guest-to-owner DEFAULT_STOP(SIGTSTP)
    //    is suppressed even though SIGTSTP is ignored+blocked, whereas DEFAULT_STOP(SIGSTOP) STILL stops!
    const rootRow = directoryState(env.root);
    controlStore(
      rootRow.signals.signalState,
      Signal.SIGTSTP,
      SignalDisposition.IGNORE | SIGNAL_BLOCKED,
    );
    expect(await sendResult(encodeOwnerDefaultStop(Signal.SIGTSTP))).toBe(0);
    expect(isLogicalProcessStopped(root, env.root.pid)).toBe(false);
    expect(await sendResult(encodeOwnerDefaultStop(Signal.SIGSTOP))).toBe(0);
    expect(isLogicalProcessStopped(root, env.root.pid)).toBe(true);
    deliverLogicalJobControlSignal(root, env.root.pid, [rootRow], Signal.SIGCONT);
    expect(isLogicalProcessStopped(root, env.root.pid)).toBe(false);

    // 2. Non-orphaned child image over the real guest lane: DEFAULT_STOP(SIGTSTP) stops despite IGNORE|BLOCKED!
    const childPid = env.identities.pid();
    const cHandle = reserveDirectorySpawn(
      env.root,
      childPid,
      directoryState(env.root).job,
      env.root.pid,
      undefined,
      false,
      "independent",
      "process",
      { pgid: childPid, sid: env.root.pid },
    );
    const cRow = directoryState(cHandle);
    addLogicalMember(root, childPid, cHandle.slot, childPid, 1, cRow);
    const childLaneArea = allocateOwnerRequestArea();
    const childGuestLane = new OwnerRequestLane(childLaneArea, env.doorbell);
    service.handle({
      type: "image",
      root: 1,
      key: 99,
      directory: env.root.directory,
      slot: cHandle.slot,
      pid: childPid,
      generation: 1,
      vfsPid: childPid,
      caller: { pid: childPid, uid: 0, gid: 0, umask: 0o022 },
      lane: childLaneArea.lane,
      body: childLaneArea.body,
    });
    controlStore(
      cRow.signals.signalState,
      Signal.SIGTSTP,
      SignalDisposition.IGNORE | SIGNAL_BLOCKED,
    );
    const stopReqId = childGuestLane.publish(encodeOwnerDefaultStop(Signal.SIGTSTP));
    await waitUntil(() => childGuestLane.result(stopReqId) !== undefined);
    expect(childGuestLane.result(stopReqId)).toBe(0);
    expect(isLogicalProcessStopped(root, childPid)).toBe(true);

    // 3. Phase 1 child mode rejects self SIGSTOP with -ENOTSUP.
    const memory = new WebAssembly.Memory({ initial: 1 });
    const parentSignals = directoryState(env.root).signals;
    const childSignals = createLocalSignalTransport();
    const signalView = createWorkerSignalView(parentSignals)!;
    signalView.signals = childSignals;
    signalView.onTerminalSignal = () => 1;
    const abi = new ProcessABI({
      processIdentity: { pid: env.root.pid, parentPid: 0 },
      memory,
      descriptors: new DescriptorTable(),
      fs: new TestVfs(),
      pid: env.root.pid,
      service: {
        cwd: () => "/",
        spawn: () => 0,
        wait: () => null,
        childExited: () => false,
        waitJob: () => null,
        jobEmpty: () => true,
        jobCleanupReady: () => true,
        jobOf: () => 1,
        kill: () => {},
        killJob: () => {},
        defaultSignal: () => {},
        startStatus: () => 0,
      },
      signals: parentSignals,
      signalView,
    });
    abi.enterChildMode({ childPid: 99, parentLogicalPid: env.root.pid, exec: () => 0 });
    expect(abi.imports.signal!(Signal.SIGSTOP, 3)).toBe(-ProcessErrno.NOTSUP);
    expect(abi.imports.kill!(99, Signal.SIGSTOP)).toBe(-ProcessErrno.NOTSUP);
    expect(abi.imports.default_signal!(Signal.SIGSTOP)).toBe(-ProcessErrno.NOTSUP);

    // 4. checkedWaitFlags rejects values above 32 bits and negative integers.
    expect(() => checkedWaitFlags(0x1_0000_0000)).toThrow();
    expect(() => checkedWaitFlags(0x1_0000_0002)).toThrow();
    expect(() => checkedWaitFlags(-1)).toThrow();
    expect(checkedWaitFlags(0)).toBe(0);
    expect(checkedWaitFlags(2 | 8)).toBe(10);
  });
});
