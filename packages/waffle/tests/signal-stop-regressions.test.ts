import { afterEach, describe, expect, test } from "bun:test";
import { EINTR, EIO } from "../core/control/errno.ts";
import { DescriptorTable } from "../core/descriptors.ts";
import { controlLoad, controlStore } from "../proc/control.ts";
import {
  directoryState,
  reserveDirectoryProcess,
  reserveDirectorySpawn,
} from "../proc/directory.ts";
import { claimOutcome, hasWaitStopEvent } from "../proc/outcome.ts";
import { ProcessABI } from "../proc/abi.ts";
import { reconcileOwnerGroupLifecycles, serveGuestSetpgid } from "../proc/owner/groups.ts";
import { serveForkExec, serveForkReserve } from "../proc/owner/fork.ts";
import {
  encodeOwnerSetpgid,
  encodeOwnerTtyIoctl,
  encodeOwnerTtyOpenPeer,
  encodeOwnerTtyOpenpt,
  encodeOwnerTtyWrite,
  writeOwnerForkReserveFixed,
} from "../proc/owner/request-codec.ts";
import {
  addLogicalMember,
  deliverLogicalJobControlSignal,
  hasCompletedLogicalStop,
  isLogicalProcessStopped,
  reconcilePendingLogicalStops,
  serveGuestDefaultStop,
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
import { checkedWaitFlags, ProcessErrno, Signal } from "../proc/types.ts";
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

describe("P1 #1: real same-PID exec with pending caught SIGTSTP at commit boundary", () => {
  test("outgoing worker exits cleanly without parking, successor stops on reset default, and SIGCONT finishes exec", async () => {
    const succWat = `
      (module
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (memory (export "memory") 1)
        (func (export "_start")
          (call $proc_exit (i32.const 42))
        )
      )
    `;
    const execJson = JSON.stringify({
      executable: "/bin/succ",
      argv: ["/bin/succ"],
      env: {},
      cwd: "/",
      fds: [],
    });
    const escapedExec = Array.from(
      new TextEncoder().encode(execJson),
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
        (data (i32.const 256) "${escapedExec}")
        (func (export "_start")
          ;; Catch SIGTSTP (20), send SIGTSTP to self (pending caught), then immediately exec!
          (if (call $signal (i32.const 20) (i32.const 2)) (then (call $proc_exit (i32.const 90))))
          (if (call $kill (call $getpid) (i32.const 20)) (then (call $proc_exit (i32.const 91))))
          (drop (call $exec (i32.const 256) (i32.const ${execJson.length})))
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
      fds: [],
    });
    const escapedSpawn = Array.from(
      new TextEncoder().encode(spawnJson),
      (b) => "\\" + b.toString(16).padStart(2, "0"),
    ).join("");
    const parentWat = `
      (module
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
        (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
        (import "runtime_proc" "wait_pid" (func $wait_pid (param i32 i32 i32) (result i32)))
        (import "runtime_proc" "poll" (func $poll (param i32 i32 i32 i32) (result i32)))
        (memory (export "memory") 1)
        (data (i32.const 512) "${escapedSpawn}")
        (func $fail (param $code i32)
          (call $proc_exit (local.get $code))
        )
        (func (export "_start")
          (local $child i32)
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

          ;; Continue successor and verify WCONTINUED + exit 42!
          (if (call $kill (local.get $child) (i32.const 18)) (then (call $fail (i32.const 15))))
          (i32.store (i32.const 200) (i32.const 9))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 16))))
          (if (call $wait_pid (local.get $child) (i32.const 8) (i32.const 300)) (then (call $fail (i32.const 17))))
          (if (i32.ne (i32.load (i32.const 300)) (i32.const 4)) (then (call $fail (i32.const 18))))

          (i32.store (i32.const 200) (i32.const 2))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 19))))
          (if (call $wait_pid (local.get $child) (i32.const 0) (i32.const 300)) (then (call $fail (i32.const 20))))
          (if (i32.ne (i32.load (i32.const 300)) (i32.const 0)) (then (call $fail (i32.const 21))))
          (if (i32.ne (i32.load (i32.const 304)) (i32.const 42)) (then (call $fail (i32.const 22))))
          (call $proc_exit (i32.const 0))
        )
      )
    `;
    const [succBytes, execerBytes, parentBytes] = await Promise.all([
      compileWat("s5-r2-succ.wat", succWat),
      compileWat("s5-r2-execer.wat", execerWat),
      compileWat("s5-r2-parent.wat", parentWat),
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

describe("P1 #2: Phase 1 fork-child TTY isolation against non-orphaned background groups", () => {
  test("opposite parent/child SIGTTIN & SIGTTOU dispositions and handlers isolate child from parent row", async () => {
    const env = makeS2a2OwnerEnv({ capacity: 8 });
    const { service } = mountS2a2OwnerService(env, { includeTtyTable: true });
    cleanup.push(() => {
      service.stop();
    });
    const root = (
      Reflect.get(service, "roots") as Map<number, import("../proc/owner/spawn.js").OwnerRoot>
    ).get(1)!;
    const sendFrame = async (bytes: Uint8Array) => {
      const id = env.guestLane.publish(bytes);
      while (env.guestLane.result(id) === undefined) await Bun.sleep(2);
      return { res: env.guestLane.result(id)!, payload: env.guestLane.reply(id) };
    };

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

    // Enable TOSTOP and put another group in foreground so root's group is background.
    const gotTermios = await sendFrame(
      encodeOwnerTtyIoctl(slave.endpointId, TtyIoctl.TCGETS, 0, empty),
    );
    const termios = decodeTermios(gotTermios.payload);
    const withTostop = new Uint8Array(TERMIOS_BYTES);
    encodeTermios({ ...termios, lflag: termios.lflag | TermiosLFlag.TOSTOP }, withTostop);
    expect(
      (await sendFrame(encodeOwnerTtyIoctl(slave.endpointId, TtyIoctl.TCSETS, 0, withTostop))).res,
    ).toBe(0);

    // Create a live non-orphaned parent/child structure: spawn fgPid in its own group and make it foreground,
    // AND make root's group non-orphaned by giving root a fake live parent in another group? Simpler:
    // keep root as session leader and also test non-orphaned background group via direct TtyController + service!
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

    // Enter fork child mode on root image.
    const parentSignals = directoryState(env.image.handle).signals;
    const childSignals = createLocalSignalTransport();
    const signalView = createWorkerSignalView(parentSignals)!;
    const reserveId = env.guestLane.publishFixed(
      writeOwnerForkReserveFixed(env.guestLane.scratch),
      false,
    );
    while (env.guestLane.result(reserveId) === undefined) await Bun.sleep(2);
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
    );

    // Override isOrphanedProcessGroup on this test root's TtyController so the group behaves as non-orphaned!
    const host = Reflect.get(root.ttys, "host") as {
      isOrphanedProcessGroup?: () => boolean;
      isCallerInterrupted?: (caller: import("../proc/tty/controller.js").TtyCaller) => boolean;
    };
    host.isOrphanedProcessGroup = () => false;

    // Case A: Parent ignores SIGTTOU, child has SIGTTOU default/unblocked -> -EIO (no retry loop, parent not stopped).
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

    // Case C: Child installs SIGTTIN and SIGTTOU handlers while parent keeps default ->
    // owner returns fork-child sentinel (parent untouched), client publishes onto childSignals & throws EINTR!
    controlStore(parentSignals.signalState, Signal.SIGTTIN, SignalDisposition.DEFAULT);
    controlStore(parentSignals.signalState, Signal.SIGTTOU, SignalDisposition.DEFAULT);
    controlStore(childSignals.signalState, Signal.SIGTTIN, SignalDisposition.HANDLE);
    controlStore(childSignals.signalState, Signal.SIGTTOU, SignalDisposition.HANDLE);

    ttyClient.read(slave.endpointId, 16, false);
    const handledReadReply = await sendFrame(capturedFrame);
    expect(handledReadReply.res).toBe(-1025);
    expect(signalPending(parentSignals)).toBe(false);
    nextResult = handledReadReply.res;
    expect(() => ttyClient.read(slave.endpointId, 16, false)).toThrow();
    expect(takeSignal(childSignals.signalState, childSignals.interrupt)).toBe(Signal.SIGTTIN);
    expect(signalPending(parentSignals)).toBe(false);

    nextResult = 0;
    ttyClient.write(slave.endpointId, enc.encode("y"), false);
    const handledWriteReply = await sendFrame(capturedFrame);
    expect(handledWriteReply.res).toBe(-1026);
    nextResult = handledWriteReply.res;
    expect(() => ttyClient.write(slave.endpointId, enc.encode("y"), false)).toThrow();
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
    expect(EINTR).toBe(27);
  });
});

describe("P1 #3..#7 & P2 #8: owner logical stop, FORK_EXEC, orphan transitions, sibling dispositions, and forced stops", () => {
  test("P1 #3: FORK_EXEC consumes unblocked pending SIGTSTP to stop non-orphaned child, suppresses orphaned, and preserves blocked pending", async () => {
    const env = makeS2a2OwnerEnv({ capacity: 12 });
    const root = env.image.root;
    // Create non-orphaned parent P in its own group (pgid = P, sid = root.pid).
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

    const launched: unknown[] = [];
    const host = {
      launch(payload: unknown) {
        launched.push(payload);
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

    // 1. Unblocked pending SIGTSTP in non-orphaned group -> stops newly exec'd child before launch!
    const child1 = await serveForkReserve(parentImage, host);
    expect(child1).toBeGreaterThan(0);
    const res1 = await serveForkExec(
      parentImage,
      child1,
      { signalMask: 0n, signalIgnore: 0n, signalPending: bit(Signal.SIGTSTP) },
      execReq,
      host,
      { id: 1 },
    );
    expect(res1).toBe(child1);
    const child1Row = directoryState({
      directory: env.root.directory,
      slot: (launched[0] as { transport: { slot: number } }).transport.slot,
      pid: child1,
    });
    expect(controlLoad(child1Row.signals.jobStop!, 0) & 0x7f).toBe(Signal.SIGTSTP);
    expect(controlLoad(child1Row.signals.signalState, Signal.SIGTSTP) & SIGNAL_PENDING).toBe(0);
    expect(isLogicalProcessStopped(root, child1)).toBe(true);

    // 2. Blocked pending SIGTSTP -> stays blocked & pending across FORK_EXEC, no stop!
    const child2 = await serveForkReserve(parentImage, host);
    const res2 = await serveForkExec(
      parentImage,
      child2,
      { signalMask: bit(Signal.SIGTSTP), signalIgnore: 0n, signalPending: bit(Signal.SIGTSTP) },
      execReq,
      host,
      { id: 2 },
    );
    expect(res2).toBe(child2);
    const child2Row = directoryState({
      directory: env.root.directory,
      slot: (launched[1] as { transport: { slot: number } }).transport.slot,
      pid: child2,
    });
    expect(controlLoad(child2Row.signals.jobStop!, 0)).toBe(0);
    expect(controlLoad(child2Row.signals.signalState, Signal.SIGTSTP)).toBe(
      SignalDisposition.DEFAULT | SIGNAL_BLOCKED | SIGNAL_PENDING,
    );

    // 3. Unblocked pending SIGTSTP in orphaned group (root's session-leader group) -> suppressed!
    const child3 = await serveForkReserve(env.image, host);
    const res3 = await serveForkExec(
      env.image,
      child3,
      { signalMask: 0n, signalIgnore: 0n, signalPending: bit(Signal.SIGTSTP) },
      execReq,
      host,
      { id: 3 },
    );
    expect(res3).toBe(child3);
    const child3Row = directoryState({
      directory: env.root.directory,
      slot: (launched[2] as { transport: { slot: number } }).transport.slot,
      pid: child3,
    });
    expect(controlLoad(child3Row.signals.jobStop!, 0)).toBe(0);
    expect(controlLoad(child3Row.signals.signalState, Signal.SIGTSTP) & SIGNAL_PENDING).toBe(0);
  });

  test("P1 #4: orphan -> non-orphan (via parent setpgid) -> orphan delivers one ordered SIGHUP+SIGCONT pair", () => {
    const env = makeS2a2OwnerEnv({ capacity: 10 });
    const root = env.image.root;
    const job = directoryState(env.root).job;
    const leaderPid = env.root.pid; // Independently living session leader L in group (L, L).

    // Non-leader parent P and child C both start in L's orphaned group (L, L).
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

    // Move P out of (L, L) into its own group (L, P): (L, L) becomes non-orphaned!
    const pImage = { ...env.image, key: 2, handle: pHandle };
    expect(serveGuestSetpgid(pImage, 0, 0).result).toBe(0);
    expect(root.jobControl.nonOrphanedGroups.has(`${leaderPid}:${leaderPid}`)).toBe(true);

    // Stop child C via SIGSTOP and acknowledge it so C has a completed stop.
    deliverLogicalJobControlSignal(root, childPid, [cRow], Signal.SIGSTOP);
    const tok = jobStopToken(controlLoad(cRow.signals.jobStop!, 0));
    controlStore(cRow.signals.jobStopAck!, 0, tok);
    reconcilePendingLogicalStops(root);
    expect(hasCompletedLogicalStop(root, childPid)).toBe(true);

    // Let child C catch SIGHUP so we can observe the ordered SIGHUP then SIGCONT pair cleanly.
    controlStore(cRow.signals.signalState, Signal.SIGHUP, SignalDisposition.HANDLE);
    controlStore(cRow.signals.signalState, Signal.SIGCONT, SignalDisposition.HANDLE);

    // Parent P exits while session leader L stays alive -> (L, L) becomes orphaned again!
    claimOutcome(pRow.signals.outcome, { kind: "exited", code: 0 });
    const notices: { signal: number; pids: readonly number[] }[] = [];
    reconcileOwnerGroupLifecycles(root, (o) => notices.push({ signal: o.signal, pids: o.pids }));
    const childSignals = notices.filter((n) => n.pids.includes(childPid)).map((n) => n.signal);
    expect(childSignals).toEqual([Signal.SIGHUP, Signal.SIGCONT]);
    expect(isLogicalProcessStopped(root, childPid)).toBe(false);
  });

  test("P1 #5: controlling terminal survives leader exit while typed-thread sibling lives, then hangs up once on last member exit", async () => {
    const env = makeS2a2OwnerEnv({ capacity: 10 });
    const { service } = mountS2a2OwnerService(env, { includeTtyTable: true });
    cleanup.push(() => {
      service.stop();
    });
    const roots = Reflect.get(service, "roots") as Map<
      number,
      import("../proc/owner/spawn.js").OwnerRoot
    >;
    const root = roots.get(1)!;
    const job = directoryState(env.root).job;

    // Attach controlling terminal to session leader (env.root.pid).
    const awaitGuest = async (id: number) => {
      while (env.guestLane.result(id) === undefined) await new Promise((r) => setTimeout(r, 2));
      return env.guestLane.result(id)!;
    };
    const sendFrame = async (bytes: Uint8Array) => {
      const id = env.guestLane.publish(bytes);
      const res = await awaitGuest(id);
      return { res, payload: env.guestLane.reply(id) };
    };
    const mOpen = await sendFrame(encodeOwnerTtyOpenpt(0));
    const master = decodeTtyEndpointReply(mOpen.payload);
    await sendFrame(
      encodeOwnerTtyIoctl(master.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0)),
    );
    await sendFrame(encodeOwnerTtyOpenPeer(master.endpointId, 0));
    expect(root.ttys.attachedSessionIds()).toContain(env.root.pid);

    // Spawn a typed-thread sibling T sharing logicalPid === env.root.pid.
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

    // Track session hangup signalGroup deliveries via spy.
    let hupCount = 0;
    const origSignalGroup = Reflect.get(root.ttys, "host").signalGroup;
    Reflect.get(root.ttys, "host").signalGroup = (
      sid: number,
      pgid: number,
      sig: number,
      caller?: import("../proc/tty/controller.js").TtyCaller,
    ) => {
      if (sig === Signal.SIGHUP) hupCount++;
      return origSignalGroup(sid, pgid, sig, caller);
    };

    // Leader row exits and BOTH notices arrive while thread sibling T is STILL LIVE!
    const leaderRow = directoryState(env.root);
    claimOutcome(leaderRow.signals.outcome, { kind: "exited", code: 0 });
    service.handle({ type: "tty-session-leader-exit", root: 1, sessionId: env.root.pid });
    service.handle({ type: "tty-process-exit", root: 1, logicalPid: env.root.pid });
    expect(root.ttys.attachedSessionIds()).toContain(env.root.pid);
    expect(hupCount).toBe(0);

    // Now last thread sibling T exits -> controlling terminal detaches with EXACTLY ONE SIGHUP!
    claimOutcome(tRow.signals.outcome, { kind: "exited", code: 0 });
    service.handle({ type: "tty-process-exit", root: 1, logicalPid: env.root.pid });
    expect(root.ttys.attachedSessionIds()).not.toContain(env.root.pid);
    expect(hupCount).toBe(1);

    // Duplicate notice is idempotent (no second hangup).
    service.handle({ type: "tty-session-leader-exit", root: 1, sessionId: env.root.pid });
    expect(hupCount).toBe(1);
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

    // Member A catches SIGTSTP and receives an unblocked delivery.
    controlStore(aRow.signals.signalState, Signal.SIGTSTP, SignalDisposition.HANDLE);
    controlStore(bRow.signals.signalState, Signal.SIGTSTP, SignalDisposition.HANDLE);
    expect(publishSignal(aRow.signals.signalState, Signal.SIGTSTP)).toBe("handled");

    // Member B restores SIGTSTP to SIG_DFL -> A's pending delivery triggers logical stop!
    const bImage = { ...env.image, key: 3, handle: bHandle };
    serveGuestSignalDisposition(bImage, Signal.SIGTSTP, SignalDisposition.DEFAULT);
    expect(isLogicalProcessStopped(root, leaderPid)).toBe(true);

    // Clear with SIGCONT; now queue SIGTSTP on A, deliver SIGCONT first, then B sets SIG_DFL -> no stop!
    deliverLogicalJobControlSignal(root, leaderPid, [aRow, bRow], Signal.SIGCONT);
    expect(isLogicalProcessStopped(root, leaderPid)).toBe(false);
    controlStore(aRow.signals.signalState, Signal.SIGTSTP, SignalDisposition.HANDLE);
    controlStore(bRow.signals.signalState, Signal.SIGTSTP, SignalDisposition.HANDLE);
    expect(publishSignal(aRow.signals.signalState, Signal.SIGTSTP)).toBe("handled");
    deliverLogicalJobControlSignal(root, leaderPid, [aRow, bRow], Signal.SIGCONT);
    serveGuestSignalDisposition(bImage, Signal.SIGTSTP, SignalDisposition.DEFAULT);
    expect(isLogicalProcessStopped(root, leaderPid)).toBe(false);
  });

  test("P1 #7: incomplete SIGTSTP upgraded by SIGSTOP survives orphan edge and completes to WUNTRACED", () => {
    const env = makeS2a2OwnerEnv({ capacity: 10 });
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

    // Start incomplete SIGTSTP (do NOT ack yet), then deliver SIGSTOP, then orphan cPid's group!
    deliverLogicalJobControlSignal(root, cPid, [cRow], Signal.SIGTSTP);
    deliverLogicalJobControlSignal(root, cPid, [cRow], Signal.SIGSTOP);
    claimOutcome(pRow.signals.outcome, { kind: "exited", code: 0 });
    reconcileOwnerGroupLifecycles(root);

    // Uncatchable SIGSTOP obligation survived orphaning! Releasing ack barrier completes WUNTRACED!
    expect(isLogicalProcessStopped(root, cPid)).toBe(true);
    const tok = jobStopToken(controlLoad(cRow.signals.jobStop!, 0));
    expect(tok).toBeGreaterThan(0);
    controlStore(cRow.signals.jobStopAck!, 0, tok);
    reconcilePendingLogicalStops(root);
    expect(hasCompletedLogicalStop(root, cPid)).toBe(true);
    expect(hasWaitStopEvent(cRow.signals.outcome)).toBe(true);
  });

  test("P2 #8 & wait flags: forced DEFAULT_STOP ignores mask/ignore, Phase 1 child rejects SIGSTOP, and checkedWaitFlags rejects >32-bit", () => {
    const env = makeS2a2OwnerEnv({ capacity: 10 });
    const root = env.image.root;
    const job = directoryState(env.root).job;
    const cPid = env.identities.pid();
    const cHandle = reserveDirectorySpawn(
      env.root,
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
    const cImage = { ...env.image, key: 4, handle: cHandle };

    // Ignore AND block SIGTSTP on cRow -> forced DEFAULT_STOP still initiates stop in non-orphaned group!
    controlStore(
      cRow.signals.signalState,
      Signal.SIGTSTP,
      SignalDisposition.IGNORE | SIGNAL_BLOCKED,
    );
    serveGuestDefaultStop(cImage, Signal.SIGTSTP);
    expect(isLogicalProcessStopped(root, cPid)).toBe(true);

    // Phase 1 child mode rejects self SIGSTOP with -ENOTSUP.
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

    // checkedWaitFlags rejects values above 32 bits and negative integers.
    expect(() => checkedWaitFlags(0x1_0000_0000)).toThrow();
    expect(() => checkedWaitFlags(0x1_0000_0002)).toThrow();
    expect(() => checkedWaitFlags(-1)).toThrow();
    expect(checkedWaitFlags(0)).toBe(0);
    expect(checkedWaitFlags(2 | 8)).toBe(10);
  });
});
